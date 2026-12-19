#!/usr/bin/env python3
"""
CoffeeVideoMemo — 学習済み TFLite モデル自動検証・ステージング配置・ロールバック付き更新スクリプト
（第5回レビュー §10 + 第6回レビュー §5）

全モデル事前検証 -> 重複 model_id 拒否 -> NaN/Inf・必須評価値/TF-TFLite比較値欠落の拒否
-> バックアップ取得 -> 一時ステージング検証 -> 本配置 -> iOS/Android 完全整合検証
-> 途中失敗時の完全ロールバック を保証する。

Usage:
  python3 scripts/deploy_trained_models.py \
    --run-dir ml/runs/2026xxxx_visual_state \
    [--run-dir ml/runs/2026xxxx_audio_event] \
    [--repo-root .] \
    [--adoption-tier personal_kitchen] \
    [--min-macro-f1 0.70] \
    [--min-test-samples 18] \
    [--dry-run]
"""

from __future__ import annotations

import argparse
import datetime
import hashlib
import json
import math
import os
import shutil
import struct
import sys
import tempfile
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

DRIPPER_VISUAL_STATES = [
    "no_dripper",
    "dripper_only",
    "dry_paper",
    "wet_paper",
    "whole_beans",
    "dry_grounds",
    "wet_grounds",
    "pouring",
    "unknown",
]

AUDIO_EVENT_CLASSES = [
    "electric_grinder",
    "hand_grinder",
    "kettle_boiling",
    "water_pouring",
    "liquid_discard",
    "equipment_handling",
    "ambient_noise",
    "unknown",
]

TFLITE_TENSOR_TYPES = {
    0: "FLOAT32",
    1: "FLOAT16",
    2: "INT32",
    3: "UINT8",
    4: "INT64",
    5: "STRING",
    6: "BOOL",
    7: "INT16",
    8: "COMPLEX64",
    9: "INT8",
    10: "FLOAT64",
    11: "COMPLEX128",
    12: "UINT64",
    13: "RESOURCE",
    14: "VARIANT",
    15: "UINT32",
    16: "UINT16",
    17: "INT4",
}

EXPECTED_CONTRACTS = {
    "visual_state": {
        "model_id": "dripper_state_classifier",
        "model_file": "dripper_state_classifier.tflite",
        "input_count": 1,
        "output_count": 1,
        "input_shape": [1, 224, 224, 3],
        "input_dtype": "FLOAT32",
        "output_shape": [1, len(DRIPPER_VISUAL_STATES)],
        "output_dtype": "FLOAT32",
        "labels": DRIPPER_VISUAL_STATES,
        "preprocessing_version": "visual-rgb-bilinear-224-norm-v1",
        "label_schema_version": "dripper-visual-state-9cls-v1",
    },
    "audio_event": {
        "model_id": "coffee_audio_classifier",
        "model_file": "coffee_audio_classifier.tflite",
        "input_count": 1,
        "output_count": 1,
        "input_shape": [1, 96, 64, 1],
        "input_dtype": "FLOAT32",
        "output_shape": [1, len(AUDIO_EVENT_CLASSES)],
        "output_dtype": "FLOAT32",
        "labels": AUDIO_EVENT_CLASSES,
        "preprocessing_version": "log-mel-64-16khz-096s-periodic-hann-v1",
        "label_schema_version": "coffee-audio-event-8cls-v1",
    },
}

ALLOWED_PRODUCTION_LICENSES = frozenset(
    {"self-captured-commercial-ok", "licensed-partner-dataset", "commercial_ok"}
)
DEPLOYABLE_ADOPTION_TIERS = ("personal_kitchen", "public_release")

PBX_ANCHOR_BUILD = "A1B2C3D42D01000500AA1101 /* mill_classifier.tflite in Resources */ = {isa = PBXBuildFile; fileRef = A1B2C3D42D01000600AA1101 /* mill_classifier.tflite */; };"
PBX_ANCHOR_REF = 'A1B2C3D42D01000600AA1101 /* mill_classifier.tflite */ = {isa = PBXFileReference; lastKnownFileType = file; name = mill_classifier.tflite; path = CoffeeVideoMemo/Models/mill_classifier.tflite; sourceTree = "<group>"; };'
PBX_ANCHOR_GROUP = "A1B2C3D42D01000600AA1101 /* mill_classifier.tflite */,"
PBX_ANCHOR_PHASE = "A1B2C3D42D01000500AA1101 /* mill_classifier.tflite in Resources */,"


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def _find_non_finite_numbers(obj: Any, prefix: str = "") -> List[str]:
    bad: List[str] = []
    if isinstance(obj, bool):
        return bad
    if isinstance(obj, (int, float)):
        if math.isnan(obj) or math.isinf(obj):
            bad.append(f"{prefix}={obj}")
    elif isinstance(obj, dict):
        for k, v in obj.items():
            bad.extend(_find_non_finite_numbers(v, f"{prefix}.{k}" if prefix else str(k)))
    elif isinstance(obj, list):
        for i, v in enumerate(obj):
            bad.extend(_find_non_finite_numbers(v, f"{prefix}[{i}]"))
    return bad


# ---------- Pure-Python TFLite FlatBuffer Inspector ----------

def _u16(buf: bytes, off: int) -> int:
    return struct.unpack_from("<H", buf, off)[0]


def _i32(buf: bytes, off: int) -> int:
    return struct.unpack_from("<i", buf, off)[0]


def _u32(buf: bytes, off: int) -> int:
    return struct.unpack_from("<I", buf, off)[0]


def _field_offset(buf: bytes, table_pos: int, field_index: int) -> Optional[int]:
    vtable_pos = table_pos - _i32(buf, table_pos)
    vtable_len = _u16(buf, vtable_pos)
    slot = 4 + field_index * 2
    if slot >= vtable_len:
        return None
    rel = _u16(buf, vtable_pos + slot)
    return (table_pos + rel) if rel != 0 else None


def _read_vector_i32(buf: bytes, table_pos: int, field_index: int) -> List[int]:
    off = _field_offset(buf, table_pos, field_index)
    if off is None:
        return []
    vec_pos = off + _u32(buf, off)
    length = _u32(buf, vec_pos)
    return [_i32(buf, vec_pos + 4 + i * 4) for i in range(length)]


def _read_vector_tables(buf: bytes, table_pos: int, field_index: int) -> List[int]:
    off = _field_offset(buf, table_pos, field_index)
    if off is None:
        return []
    vec_pos = off + _u32(buf, off)
    length = _u32(buf, vec_pos)
    out: List[int] = []
    for i in range(length):
        elem_off = vec_pos + 4 + i * 4
        out.append(elem_off + _u32(buf, elem_off))
    return out


def inspect_tflite_flatbuffer(tflite_path: Path) -> Dict[str, Any]:
    buf = tflite_path.read_bytes()
    if len(buf) < 16:
        raise ValueError(f"TFLite file too small: {tflite_path}")
    magic = buf[4:8]
    if magic != b"TFL3":
        raise ValueError(f"Invalid TFLite magic bytes: {magic!r} (expected b'TFL3')")

    root_table = _u32(buf, 0)
    subgraphs = _read_vector_tables(buf, root_table, 2)
    if not subgraphs:
        raise ValueError("TFLite model has no subgraphs")

    sg = subgraphs[0]
    tensors = _read_vector_tables(buf, sg, 0)
    inputs_idx = _read_vector_i32(buf, sg, 1)
    outputs_idx = _read_vector_i32(buf, sg, 2)

    def _describe_tensor(t_idx: int) -> Dict[str, Any]:
        t_pos = tensors[t_idx]
        shape = _read_vector_i32(buf, t_pos, 0)
        type_off = _field_offset(buf, t_pos, 1)
        type_code = buf[type_off] if type_off is not None else 0
        return {
            "index": t_idx,
            "shape": shape,
            "dtype": TFLITE_TENSOR_TYPES.get(type_code, f"UNKNOWN({type_code})"),
        }

    return {
        "file": tflite_path.name,
        "sizeBytes": len(buf),
        "sha256": sha256_file(tflite_path),
        "inputs": [_describe_tensor(i) for i in inputs_idx],
        "outputs": [_describe_tensor(i) for i in outputs_idx],
    }


def _is_license_entry_allowed(lic: Any) -> Tuple[bool, str]:
    """第7回レビュー §2: 許可リストに基づく明示的な商用利用許諾判定。"""
    if not isinstance(lic, dict):
        return False, "missing_license_object"
    if lic.get("consentConfirmed") is not True:
        return False, "consent_not_confirmed"
    if lic.get("revoked") is True:
        return False, "license_revoked"
    ltype = str(lic.get("licenseType") or "").strip()
    if ltype not in ALLOWED_PRODUCTION_LICENSES:
        return False, f"license_not_in_allowlist:{ltype or 'empty'}"
    return True, "ok"


def validate_training_run(
    run_dir: Path,
    min_macro_f1: float = 0.70,
    min_test_samples: int = 18,
    max_tf_tflite_diff: float = 0.01,
    adoption_tier: str = "personal_kitchen",
) -> Dict[str, Any]:
    errors: List[str] = []
    if adoption_tier not in DEPLOYABLE_ADOPTION_TIERS:
        errors.append(
            f"INVALID_OR_UNDEPLOYABLE_ADOPTION_TIER:{adoption_tier} (allowed={list(DEPLOYABLE_ADOPTION_TIERS)})"
        )
    manifest_path = run_dir / "run_manifest.json"
    metrics_path = run_dir / "metrics.json"

    if not manifest_path.exists():
        raise FileNotFoundError(f"run_manifest.json missing in {run_dir}")
    if not metrics_path.exists():
        raise FileNotFoundError(f"metrics.json missing in {run_dir}")

    # NaN/Infinity を含むJSONでもパースした後に明示エラーで拒否する
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    metrics = json.loads(metrics_path.read_text(encoding="utf-8"))

    # NaN / Infinity 厳格拒否（§5）
    bad_manifest_nums = _find_non_finite_numbers(manifest, "manifest")
    bad_metrics_nums = _find_non_finite_numbers(metrics, "metrics")
    for b in bad_manifest_nums + bad_metrics_nums:
        errors.append(f"NON_FINITE_METRIC:{b}")

    task = manifest.get("task")
    if task not in EXPECTED_CONTRACTS:
        raise ValueError(f"Unsupported task in run_manifest.json: {task}")
    contract = EXPECTED_CONTRACTS[task]

    # 2. 必須来歴フィールド確認
    required_manifest_keys = [
        "model_id",
        "model_version",
        "training_run_id",
        "model_sha256",
        "label_schema_version",
        "preprocessing_version",
        "dataset_version",
        "trained_at_iso",
        "model_file",
        "labels",
    ]
    for k in required_manifest_keys:
        if not manifest.get(k):
            errors.append(f"MISSING_MANIFEST_FIELD:{k}")

    if manifest.get("model_id") != contract["model_id"]:
        errors.append(f"MODEL_ID_MISMATCH:{manifest.get('model_id')} != {contract['model_id']}")

    if manifest.get("training_mode") != "production_full":
        errors.append(
            f"NON_PRODUCTION_TRAINING_MODE:{manifest.get('training_mode')} (must be production_full)"
        )
    if manifest.get("mobile_runtime_compatible") is not True:
        errors.append("MOBILE_RUNTIME_INCOMPATIBLE: model cannot run on iOS/Android runtime")

    # 3. モデル実体 & SHA-256 確認
    model_file = str(manifest.get("model_file") or contract["model_file"])
    if model_file != contract["model_file"]:
        errors.append(f"MODEL_FILENAME_MISMATCH:{model_file} != {contract['model_file']}")
    tflite_path = run_dir / model_file
    if not tflite_path.exists():
        raise FileNotFoundError(f"TFLite model not found: {tflite_path}")

    live_sha = sha256_file(tflite_path)
    if str(manifest.get("model_sha256", "")).lower() != live_sha.lower():
        errors.append(
            f"MODEL_SHA256_MISMATCH: manifest={manifest.get('model_sha256')} actual={live_sha}"
        )

    # 4. FlatBuffer 入出力テンソル数・型・形状の厳格検証（§5）
    fb_info = inspect_tflite_flatbuffer(tflite_path)
    if len(fb_info["inputs"]) != contract["input_count"]:
        errors.append(
            f"INPUT_TENSOR_COUNT_MISMATCH:{len(fb_info['inputs'])} != {contract['input_count']}"
        )
    if len(fb_info["outputs"]) != contract["output_count"]:
        errors.append(
            f"OUTPUT_TENSOR_COUNT_MISMATCH:{len(fb_info['outputs'])} != {contract['output_count']}"
        )
    if fb_info["inputs"] and fb_info["outputs"]:
        in0 = fb_info["inputs"][0]
        out0 = fb_info["outputs"][0]
        if in0["shape"] != contract["input_shape"]:
            errors.append(f"INPUT_SHAPE_MISMATCH:{in0['shape']} != {contract['input_shape']}")
        if in0["dtype"] != contract["input_dtype"]:
            errors.append(f"INPUT_DTYPE_MISMATCH:{in0['dtype']} != {contract['input_dtype']}")
        if out0["shape"] != contract["output_shape"]:
            errors.append(f"OUTPUT_SHAPE_MISMATCH:{out0['shape']} != {contract['output_shape']}")
        if out0["dtype"] != contract["output_dtype"]:
            errors.append(f"OUTPUT_DTYPE_MISMATCH:{out0['dtype']} != {contract['output_dtype']}")

    # 5. ラベル順序確認
    if manifest.get("labels") != contract["labels"]:
        errors.append("LABEL_ORDER_MISMATCH")
    if manifest.get("label_schema_version") != contract["label_schema_version"]:
        errors.append(
            f"LABEL_SCHEMA_VERSION_MISMATCH:{manifest.get('label_schema_version')}"
        )

    # 6. 前処理契約確認
    if manifest.get("preprocessing_version") != contract["preprocessing_version"]:
        errors.append(
            f"PREPROCESSING_VERSION_MISMATCH:{manifest.get('preprocessing_version')}"
        )
    if task == "visual_state":
        prep = manifest.get("preprocessing_contract") or {}
        if prep.get("include_preprocessing_in_backbone") is not False:
            errors.append("VISUAL_DOUBLE_NORMALIZATION_RISK")
        if prep.get("resize_method") != "bilinear" or prep.get("color_order") != "RGB":
            errors.append("VISUAL_RESIZE_OR_COLOR_MISMATCH")
    elif task == "audio_event":
        if manifest.get("backbone") != "logmel_dscnn":
            errors.append(
                f"AUDIO_BACKBONE_UNSUPPORTED:{manifest.get('backbone')} (expected logmel_dscnn)"
            )
        in_spec = manifest.get("input_spec") or {}
        if in_spec.get("format") != "log_mel_64_window_v1":
            errors.append(f"AUDIO_INPUT_FORMAT_MISMATCH:{in_spec.get('format')}")

    # 7. 必須評価結果と変換比較結果の存在・基準確認（§5: 欠落を拒否）
    required_metric_keys = ("accuracy", "macro_f1_all_classes", "per_class", "all_classes_evaluated")
    for mk in required_metric_keys:
        if mk not in metrics or metrics.get(mk) is None:
            errors.append(f"MISSING_REQUIRED_METRIC:{mk}")

    if metrics.get("all_classes_evaluated") is not True or metrics.get("unevaluated_classes"):
        errors.append(f"UNEVALUATED_CLASSES_PRESENT:{metrics.get('unevaluated_classes')}")

    raw_f1 = metrics.get("macro_f1_all_classes")
    macro_f1_all = float(raw_f1) if isinstance(raw_f1, (int, float)) and not math.isnan(raw_f1) and not math.isinf(raw_f1) else -1.0
    if macro_f1_all < min_macro_f1:
        errors.append(f"MACRO_F1_BELOW_THRESHOLD:{macro_f1_all:.4f} < {min_macro_f1:.4f}")

    per_class = metrics.get("per_class") or {}
    total_test_support = sum(int(v.get("support", 0)) for v in per_class.values() if isinstance(v, dict))
    if total_test_support < min_test_samples:
        errors.append(f"TEST_SUPPORT_INSUFFICIENT:{total_test_support} < {min_test_samples}")

    # TF vs TFLite 変換比較結果の必須検証（§2: 全クラス含む独立テストでの最大誤差・平均誤差・分類一致率）
    tf_comp = manifest.get("tf_vs_tflite_comparison") or metrics.get("tf_vs_tflite_comparison")
    tf_diff = (
        tf_comp.get("max_abs_diff")
        if isinstance(tf_comp, dict) and tf_comp.get("max_abs_diff") is not None
        else manifest.get("tf_vs_tflite_max_abs_diff")
    )
    if tf_diff is None or not isinstance(tf_diff, (int, float)) or isinstance(tf_diff, bool):
        errors.append("MISSING_TF_VS_TFLITE_DIFF")
    elif math.isnan(tf_diff) or math.isinf(tf_diff):
        errors.append(f"NON_FINITE_TF_VS_TFLITE_DIFF:{tf_diff}")
    elif float(tf_diff) > max_tf_tflite_diff:
        errors.append(f"TF_VS_TFLITE_DIFF_TOO_HIGH:{tf_diff}")

    if not isinstance(tf_comp, dict):
        errors.append("MISSING_FULL_TEST_TF_VS_TFLITE_COMPARISON")
    else:
        if tf_comp.get("all_classes_covered") is not True:
            errors.append("TF_VS_TFLITE_COMPARISON_NOT_ALL_CLASSES_COVERED")
        sc = tf_comp.get("sample_count")
        if not isinstance(sc, int) or sc < len(contract["labels"]):
            errors.append(f"TF_VS_TFLITE_SAMPLE_COUNT_INSUFFICIENT:{sc}<{len(contract['labels'])}")

    # 採用ティア別品質ゲートを常時強制（§2: 品質ゲートを省略して配置できない）
    if adoption_tier in DEPLOYABLE_ADOPTION_TIERS:
        from ml.train_coffee_models import evaluate_adoption_gate

        gate = evaluate_adoption_gate(
            metrics,
            task=task,
            tier=adoption_tier,
            tf_vs_tflite_max_abs_diff=tf_diff if isinstance(tf_diff, (int, float)) and not isinstance(tf_diff, bool) else None,
            tf_vs_tflite_comparison=tf_comp if isinstance(tf_comp, dict) else None,
        )
        if not gate["passed"] or not gate["deployableToProduction"]:
            for r in gate["reasons"]:
                errors.append(f"ADOPTION_GATE_FAILED({adoption_tier}):{r}")
            if not gate["deployableToProduction"]:
                errors.append(f"TIER_NOT_DEPLOYABLE:{adoption_tier}")

    # ライセンス確認（§2: 明示的許可リストのみ許可、source_licenses も全件確認）
    lic = manifest.get("license_info")
    lic_ok, lic_reason = _is_license_entry_allowed(lic)
    if not lic_ok:
        errors.append(f"DATASET_LICENSE_NOT_ALLOWED:{lic_reason}")
    src_licenses = manifest.get("source_licenses")
    if isinstance(src_licenses, dict):
        for exp_id, src_lic in sorted(src_licenses.items()):
            s_ok, s_reason = _is_license_entry_allowed(src_lic)
            if not s_ok:
                errors.append(f"SOURCE_LICENSE_NOT_ALLOWED({exp_id}):{s_reason}")

    return {
        "valid": len(errors) == 0,
        "errors": errors,
        "task": task,
        "adoptionTier": adoption_tier,
        "modelFile": model_file,
        "modelName": contract["model_id"],
        "tflitePath": str(tflite_path),
        "sha256": live_sha,
        "flatbuffer": fb_info,
        "manifest": manifest,
        "metricsSummary": {
            "accuracy": metrics.get("accuracy"),
            "macro_f1_all_classes": macro_f1_all,
            "total_test_support": total_test_support,
            "all_classes_evaluated": metrics.get("all_classes_evaluated"),
            "tf_vs_tflite_max_abs_diff": tf_diff,
            "tf_vs_tflite_comparison": tf_comp,
        },
    }


def _deterministic_pbx_id(seed: str) -> str:
    return hashlib.sha1(seed.encode("utf-8")).hexdigest()[:24].upper()


def check_pbxproj_registrable(pbxproj_path: Path) -> Tuple[bool, List[str]]:
    if not pbxproj_path.exists():
        return False, [f"pbxproj not found: {pbxproj_path}"]
    text = pbxproj_path.read_text(encoding="utf-8")
    missing: List[str] = []
    for label, anchor in [
        ("PBXBuildFile", PBX_ANCHOR_BUILD),
        ("PBXFileReference", PBX_ANCHOR_REF),
        ("PBXGroup", PBX_ANCHOR_GROUP),
        ("PBXResourcesBuildPhase", PBX_ANCHOR_PHASE),
    ]:
        if anchor not in text:
            missing.append(f"MISSING_PBX_ANCHOR:{label}")
    for preserved in ("mill_classifier.tflite", "dripper_classifier.tflite"):
        if preserved not in text:
            missing.append(f"MISSING_EXISTING_MODEL_IN_PBX:{preserved}")
    return len(missing) == 0, missing


def build_updated_pbxproj_text(text: str, file_name: str, relative_path: str) -> Tuple[str, bool]:
    if f"/* {file_name} in Resources */" in text and f"/* {file_name} */ = {{isa = PBXFileReference" in text:
        return text, False

    for label, anchor in [
        ("PBXBuildFile", PBX_ANCHOR_BUILD),
        ("PBXFileReference", PBX_ANCHOR_REF),
        ("PBXGroup", PBX_ANCHOR_GROUP),
        ("PBXResourcesBuildPhase", PBX_ANCHOR_PHASE),
    ]:
        if anchor not in text:
            raise RuntimeError(f"Xcode pbxproj anchor not found ({label})")

    build_id = _deterministic_pbx_id(f"build::{file_name}")
    ref_id = _deterministic_pbx_id(f"ref::{file_name}")
    file_type = "text.json" if file_name.endswith(".json") else "file"

    new_build = f"{PBX_ANCHOR_BUILD}\n\t\t{build_id} /* {file_name} in Resources */ = {{isa = PBXBuildFile; fileRef = {ref_id} /* {file_name} */; }};"
    new_ref = f'{PBX_ANCHOR_REF}\n\t\t{ref_id} /* {file_name} */ = {{isa = PBXFileReference; lastKnownFileType = {file_type}; name = {file_name}; path = {relative_path}; sourceTree = "<group>"; }};'
    new_group = f"{PBX_ANCHOR_GROUP}\n\t\t\t\t{ref_id} /* {file_name} */,"
    new_phase = f"{PBX_ANCHOR_PHASE}\n\t\t\t\t{build_id} /* {file_name} in Resources */,"

    updated = text.replace(PBX_ANCHOR_BUILD, new_build, 1)
    updated = updated.replace(PBX_ANCHOR_REF, new_ref, 1)
    updated = updated.replace(PBX_ANCHOR_GROUP, new_group, 1)
    updated = updated.replace(PBX_ANCHOR_PHASE, new_phase, 1)

    for preserved in ("mill_classifier.tflite", "dripper_classifier.tflite"):
        if preserved not in updated:
            raise RuntimeError(f"Safety check failed: {preserved} missing after pbxproj edit")
    return updated, True


def deploy_runs(
    run_dirs: List[Path],
    repo_root: Path,
    min_macro_f1: float = 0.70,
    min_test_samples: int = 18,
    dry_run: bool = False,
    adoption_tier: str = "personal_kitchen",
    _inject_failure_after_step: Optional[str] = None,
) -> Dict[str, Any]:
    # 1. 全モデル事前検証
    validations: List[Dict[str, Any]] = []
    pre_errors: List[str] = []
    for rd in run_dirs:
        try:
            validations.append(
                validate_training_run(
                    rd,
                    min_macro_f1=min_macro_f1,
                    min_test_samples=min_test_samples,
                    adoption_tier=adoption_tier,
                )
            )
        except Exception as e:
            pre_errors.append(f"VALIDATION_EXCEPTION({rd}):{e}")

    # 同一 model_id に異なるファイルを同時指定した場合を拒否（§5）
    seen_model_id: Dict[str, Tuple[str, str]] = {}
    for v in validations:
        mid = v["modelName"]
        if mid in seen_model_id:
            prev_path, prev_sha = seen_model_id[mid]
            if prev_sha != v["sha256"] or prev_path != v["tflitePath"]:
                pre_errors.append(
                    f"DUPLICATE_MODEL_ID_CONFLICT:{mid} ({prev_path} vs {v['tflitePath']})"
                )
        else:
            seen_model_id[mid] = (v["tflitePath"], v["sha256"])

    failed = [v for v in validations if not v["valid"]]
    all_pre_errors = pre_errors + [e for v in failed for e in v["errors"]]
    if all_pre_errors:
        return {
            "deployed": False,
            "dryRun": dry_run,
            "rolledBack": False,
            "validations": validations,
            "errors": all_pre_errors,
            "rebuildRequired": {"ios": False, "android": False, "reason": "deployment rejected before write"},
        }

    ios_models_dir = repo_root / "ios" / "CoffeeVideoMemo" / "Models"
    android_assets_dir = repo_root / "android" / "app" / "src" / "main" / "assets"
    pbxproj_path = repo_root / "ios" / "CoffeeVideoMemo.xcodeproj" / "project.pbxproj"

    # 配置先ディレクトリと Xcode project.pbxproj 登録可否チェック（dry-run でも実施）
    target_checks: Dict[str, Any] = {
        "iosModelsDir": str(ios_models_dir),
        "iosDirExists": ios_models_dir.exists(),
        "iosDirWritable": os.access(ios_models_dir if ios_models_dir.exists() else repo_root, os.W_OK),
        "androidAssetsDir": str(android_assets_dir),
        "androidDirExists": android_assets_dir.exists(),
        "androidDirWritable": os.access(android_assets_dir if android_assets_dir.exists() else repo_root, os.W_OK),
        "pbxprojPresent": pbxproj_path.exists(),
        "pbxprojRegistrable": True,
        "pbxprojIssues": [],
    }
    if pbxproj_path.exists():
        pbx_ok, pbx_issues = check_pbxproj_registrable(pbxproj_path)
        target_checks["pbxprojRegistrable"] = pbx_ok
        target_checks["pbxprojIssues"] = pbx_issues
        if not pbx_ok:
            return {
                "deployed": False,
                "dryRun": dry_run,
                "rolledBack": False,
                "targetChecks": target_checks,
                "errors": pbx_issues,
                "rebuildRequired": {"ios": False, "android": False, "reason": "pbxproj check failed"},
            }

    # 既存器具モデルハッシュ記録
    preserved_before: Dict[str, Tuple[Optional[str], Optional[str]]] = {}
    for existing in ("mill_classifier.tflite", "dripper_classifier.tflite"):
        ios_p = ios_models_dir / existing
        and_p = android_assets_dir / existing
        preserved_before[existing] = (
            sha256_file(ios_p) if ios_p.exists() else None,
            sha256_file(and_p) if and_p.exists() else None,
        )

    manifest_ios_path = ios_models_dir / "model_manifest.json"
    manifest_android_path = android_assets_dir / "model_manifest.json"

    # 既存 manifest の整合確認（破損 JSON を黙って握りつぶさない）
    merged_manifest: Dict[str, Any] = {
        "schemaVersion": "1.0.0",
        "updatedAtIso": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "models": {},
    }
    for m_path in (manifest_ios_path, manifest_android_path):
        if m_path.exists():
            try:
                prev = json.loads(m_path.read_text(encoding="utf-8"))
                if not isinstance(prev, dict) or not isinstance(prev.get("models"), dict):
                    raise ValueError(f"Invalid existing model_manifest.json structure: {m_path}")
                merged_manifest["models"].update(prev["models"])
            except Exception as e:
                return {
                    "deployed": False,
                    "dryRun": dry_run,
                    "rolledBack": False,
                    "errors": [f"EXISTING_MANIFEST_CORRUPT({m_path}):{e}"],
                    "rebuildRequired": {"ios": False, "android": False, "reason": "existing manifest corrupt"},
                }

    for name in ("mill_classifier", "dripper_classifier"):
        fname = f"{name}.tflite"
        ios_h = preserved_before[fname][0]
        if ios_h and name not in merged_manifest["models"]:
            merged_manifest["models"][name] = {
                "modelId": name,
                "modelVersion": f"{fname}@bundled",
                "modelFile": fname,
                "modelSha256": ios_h,
                "deploymentApproved": True,
            }

    deployed_items: List[Dict[str, Any]] = []
    pbx_text_staged: Optional[str] = pbxproj_path.read_text(encoding="utf-8") if pbxproj_path.exists() else None
    pbx_any_changed = False

    for v in validations:
        m = v["manifest"]
        fname = v["modelFile"]
        model_id = v["modelName"]
        merged_manifest["models"][model_id] = {
            "modelId": m["model_id"],
            "modelVersion": m["model_version"],
            "trainingRunId": m["training_run_id"],
            "modelSha256": v["sha256"],
            "labelSchemaVersion": m["label_schema_version"],
            "preprocessingVersion": m["preprocessing_version"],
            "datasetVersion": m["dataset_version"],
            "trainedAtIso": m["trained_at_iso"],
            "modelFile": fname,
            "task": v["task"],
            "backbone": m.get("backbone"),
            "deploymentApproved": True,
            "evaluationSummary": v["metricsSummary"],
        }
        pbx_updated = False
        if pbx_text_staged is not None:
            pbx_text_staged, pbx_updated = build_updated_pbxproj_text(
                pbx_text_staged, fname, f"CoffeeVideoMemo/Models/{fname}"
            )
            if pbx_updated:
                pbx_any_changed = True
        deployed_items.append(
            {
                "modelId": model_id,
                "modelFile": fname,
                "sha256": v["sha256"],
                "iosPath": str(ios_models_dir / fname),
                "androidPath": str(android_assets_dir / fname),
                "pbxprojWouldRegister": pbx_updated,
            }
        )

    if pbx_text_staged is not None:
        pbx_text_staged, m_pbx_changed = build_updated_pbxproj_text(
            pbx_text_staged, "model_manifest.json", "CoffeeVideoMemo/Models/model_manifest.json"
        )
        if m_pbx_changed:
            pbx_any_changed = True

    manifest_text = json.dumps(merged_manifest, ensure_ascii=False, indent=2) + "\n"

    if dry_run:
        return {
            "deployed": False,
            "dryRun": True,
            "rolledBack": False,
            "targetChecks": target_checks,
            "items": deployed_items,
            "manifest": merged_manifest,
            "errors": [],
            "rebuildRequired": {
                "ios": True,
                "android": True,
                "pbxprojChanges": pbx_any_changed,
                "reason": "Dry-run passed. Actual deployment will require iOS Xcode and Android Gradle rebuild.",
            },
        }

    # 5-6. 一時ステージングで全ファイル＆整合性を先に検証
    staging_dir = Path(tempfile.mkdtemp(prefix="cvm_deploy_stage_"))
    backup_dir = Path(tempfile.mkdtemp(prefix="cvm_deploy_backup_"))
    backed_up_files: List[Tuple[Path, Optional[Path]]] = []  # (target_path, backup_copy_or_None_if_new)

    def _backup_target(target: Path) -> None:
        if any(t == target for t, _ in backed_up_files):
            return
        if target.exists():
            bkp = backup_dir / f"{len(backed_up_files)}_{target.name}"
            shutil.copy2(target, bkp)
            backed_up_files.append((target, bkp))
        else:
            backed_up_files.append((target, None))

    def _rollback() -> None:
        for target, bkp in reversed(backed_up_files):
            if bkp is not None and bkp.exists():
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(bkp, target)
            elif target.exists():
                target.unlink()

    try:
        # ステージング検証
        for v in validations:
            st_file = staging_dir / v["modelFile"]
            shutil.copy2(Path(v["tflitePath"]), st_file)
            if sha256_file(st_file) != v["sha256"]:
                raise RuntimeError(f"Staging SHA-256 mismatch for {v['modelFile']}")
            inspect_tflite_flatbuffer(st_file)
        st_manifest = staging_dir / "model_manifest.json"
        st_manifest.write_text(manifest_text, encoding="utf-8")
        json.loads(st_manifest.read_text(encoding="utf-8"))

        # バックアップ取得
        ios_models_dir.mkdir(parents=True, exist_ok=True)
        android_assets_dir.mkdir(parents=True, exist_ok=True)
        for v in validations:
            _backup_target(ios_models_dir / v["modelFile"])
            _backup_target(android_assets_dir / v["modelFile"])
        _backup_target(manifest_ios_path)
        _backup_target(manifest_android_path)
        if pbxproj_path.exists():
            _backup_target(pbxproj_path)

        # 本配置
        for v in validations:
            fname = v["modelFile"]
            shutil.copy2(staging_dir / fname, ios_models_dir / fname)
            if _inject_failure_after_step == "after_ios_copy":
                raise RuntimeError("INJECTED_FAILURE:after_ios_copy")
            shutil.copy2(staging_dir / fname, android_assets_dir / fname)

        manifest_ios_path.write_text(manifest_text, encoding="utf-8")
        manifest_android_path.write_text(manifest_text, encoding="utf-8")
        if _inject_failure_after_step == "after_manifest_write":
            raise RuntimeError("INJECTED_FAILURE:after_manifest_write")

        if pbxproj_path.exists() and pbx_text_staged is not None:
            pbxproj_path.write_text(pbx_text_staged, encoding="utf-8")

        # 配置後の iOS / Android 完全整合確認
        if sha256_file(manifest_ios_path) != sha256_file(manifest_android_path):
            raise RuntimeError("CROSS_PLATFORM_MANIFEST_MISMATCH")
        for v in validations:
            fname = v["modelFile"]
            ios_sha = sha256_file(ios_models_dir / fname)
            and_sha = sha256_file(android_assets_dir / fname)
            if ios_sha != v["sha256"] or and_sha != v["sha256"]:
                raise RuntimeError(
                    f"CROSS_PLATFORM_HASH_MISMATCH:{fname} ios={ios_sha} android={and_sha}"
                )

        # 既存2モデルが一切改変されていないことを最終確認
        for existing, (b_ios, b_and) in preserved_before.items():
            if b_ios is not None and sha256_file(ios_models_dir / existing) != b_ios:
                raise RuntimeError(f"Existing iOS model modified unexpectedly: {existing}")
            if b_and is not None and sha256_file(android_assets_dir / existing) != b_and:
                raise RuntimeError(f"Existing Android model modified unexpectedly: {existing}")

        return {
            "deployed": True,
            "dryRun": False,
            "rolledBack": False,
            "targetChecks": target_checks,
            "items": deployed_items,
            "manifest": merged_manifest,
            "errors": [],
            "rebuildRequired": {
                "ios": True,
                "android": True,
                "pbxprojUpdated": pbx_any_changed,
                "reason": "TFLite models and model_manifest.json updated in iOS bundle and Android assets. Rebuild both iOS and Android binaries.",
            },
        }
    except Exception as exc:
        _rollback()
        return {
            "deployed": False,
            "dryRun": False,
            "rolledBack": True,
            "targetChecks": target_checks,
            "errors": [f"DEPLOY_FAILED_AND_ROLLED_BACK:{exc}"],
            "rebuildRequired": {
                "ios": False,
                "android": False,
                "reason": "Deployment failed mid-way and all files were rolled back to prior state.",
            },
        }
    finally:
        shutil.rmtree(staging_dir, ignore_errors=True)
        shutil.rmtree(backup_dir, ignore_errors=True)


def main() -> int:
    parser = argparse.ArgumentParser(
        description="CoffeeVideoMemo Automated TFLite Model Validation, Staged Deployment & Rollback"
    )
    parser.add_argument(
        "--run-dir",
        type=Path,
        action="append",
        required=True,
        help="ml/runs/<run_id> directory (may be specified multiple times)",
    )
    parser.add_argument("--repo-root", type=Path, default=Path("."))
    parser.add_argument("--min-macro-f1", type=float, default=0.70)
    parser.add_argument("--min-test-samples", type=int, default=18)
    parser.add_argument(
        "--adoption-tier",
        choices=["personal_kitchen", "public_release"],
        default="personal_kitchen",
        help="必須の製品品質ゲート採用ティア（既定: personal_kitchen、品質ゲート省略不可）",
    )
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    result = deploy_runs(
        run_dirs=args.run_dir,
        repo_root=args.repo_root.resolve(),
        min_macro_f1=args.min_macro_f1,
        min_test_samples=args.min_test_samples,
        dry_run=args.dry_run,
        adoption_tier=args.adoption_tier,
    )
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if (result.get("deployed") or (args.dry_run and not result.get("errors"))) else 2


if __name__ == "__main__":
    sys.exit(main())
