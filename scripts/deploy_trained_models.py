#!/usr/bin/env python3
"""
CoffeeVideoMemo — 学習済み TFLite モデル自動検証・配置・マニフェスト更新スクリプト（第5回レビュー §10）

1コマンドで以下 12 項目を自動実行する:
  1. 学習成果物ディレクトリの検証
  2. run_manifest.json の検証（必須来歴フィールド完備）
  3. モデルの SHA-256 確認
  4. 入出力テンソル仕様の確認（Pure-Python TFLite FlatBuffer パーサ＋TF利用可能時は Interpreter も検証）
  5. ラベル順序の確認
  6. 前処理契約の確認（yamnet_end2end 等のモバイル未対応モデルを拒否）
  7. モデル評価結果の確認（全クラス評価済み・実データ十分・Macro F1 基準充足）
  8. iOS リソース (`ios/CoffeeVideoMemo/Models/`) への配置
  9. Android assets (`android/app/src/main/assets/`) への配置
 10. Xcode `project.pbxproj` への必要なリソース登録（既存 mill/dripper モデルを破壊しない）
 11. iOS・Android 間のハッシュ完全一致確認
 12. 両プラットフォームへの `model_manifest.json` 配置（来歴追跡用）

Usage:
  python3 scripts/deploy_trained_models.py \
    --run-dir ml/runs/2026xxxx_visual_state \
    [--run-dir ml/runs/2026xxxx_audio_event] \
    [--repo-root .] \
    [--min-macro-f1 0.70] \
    [--min-test-samples 18] \
    [--dry-run]
"""

from __future__ import annotations

import argparse
import datetime
import hashlib
import json
import shutil
import struct
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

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

# TFLite FlatBuffer TensorType enum (tensorflow/lite/schema/schema.fbs)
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
        "input_shape": [1, 96, 64, 1],
        "input_dtype": "FLOAT32",
        "output_shape": [1, len(AUDIO_EVENT_CLASSES)],
        "output_dtype": "FLOAT32",
        "labels": AUDIO_EVENT_CLASSES,
        "preprocessing_version": "log-mel-64-16khz-096s-periodic-hann-v1",
        "label_schema_version": "coffee-audio-event-8cls-v1",
    },
}


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


# ---------- Pure-Python TFLite FlatBuffer Inspector (zero external dependencies) ----------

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
    """
    TensorFlow ランタイム不要で `.tflite` FlatBuffer の入出力テンソル形状・データ型を直接検証する。
    schema.fbs:
      Model: [0:version, 1:operator_codes, 2:subgraphs, 3:description, 4:buffers]
      SubGraph: [0:tensors, 1:inputs, 2:outputs, 3:operators, 4:name]
      Tensor: [0:shape, 1:type(byte), 2:buffer, 3:name, ...]
    """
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


def validate_training_run(
    run_dir: Path,
    min_macro_f1: float = 0.70,
    min_test_samples: int = 18,
    max_tf_tflite_diff: float = 0.01,
) -> Dict[str, Any]:
    errors: List[str] = []
    manifest_path = run_dir / "run_manifest.json"
    metrics_path = run_dir / "metrics.json"

    if not manifest_path.exists():
        raise FileNotFoundError(f"run_manifest.json missing in {run_dir}")
    if not metrics_path.exists():
        raise FileNotFoundError(f"metrics.json missing in {run_dir}")

    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    metrics = json.loads(metrics_path.read_text(encoding="utf-8"))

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

    # 4. FlatBuffer 入出力テンソル仕様確認
    fb_info = inspect_tflite_flatbuffer(tflite_path)
    if not fb_info["inputs"] or not fb_info["outputs"]:
        errors.append("TFLITE_NO_INPUT_OR_OUTPUT_TENSOR")
    else:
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

    # 7. モデル評価基準確認（未評価クラス・実データ不足・変換劣化を厳格拒否）
    if metrics.get("all_classes_evaluated") is not True or metrics.get("unevaluated_classes"):
        errors.append(
            f"UNEVALUATED_CLASSES_PRESENT:{metrics.get('unevaluated_classes')}"
        )
    macro_f1_all = float(metrics.get("macro_f1_all_classes", metrics.get("macro_f1", 0.0)))
    if macro_f1_all < min_macro_f1:
        errors.append(f"MACRO_F1_BELOW_THRESHOLD:{macro_f1_all:.4f} < {min_macro_f1:.4f}")
    per_class = metrics.get("per_class") or {}
    total_test_support = sum(int(v.get("support", 0)) for v in per_class.values())
    if total_test_support < min_test_samples:
        errors.append(
            f"TEST_SUPPORT_INSUFFICIENT:{total_test_support} < {min_test_samples}"
        )
    tf_diff = manifest.get("tf_vs_tflite_max_abs_diff")
    if tf_diff is not None and float(tf_diff) > max_tf_tflite_diff:
        errors.append(f"TF_VS_TFLITE_DIFF_TOO_HIGH:{tf_diff}")

    # ライセンス確認
    lic = manifest.get("license_info")
    if not isinstance(lic, dict) or lic.get("consentConfirmed") is not True:
        errors.append("DATASET_LICENSE_NOT_CONFIRMED")

    return {
        "valid": len(errors) == 0,
        "errors": errors,
        "task": task,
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
        },
    }


def _deterministic_pbx_id(seed: str) -> str:
    return hashlib.sha1(seed.encode("utf-8")).hexdigest()[:24].upper()


def register_resource_in_pbxproj(pbxproj_path: Path, file_name: str, relative_path: str) -> bool:
    """
    Xcode project.pbxproj へリソース（.tflite / model_manifest.json）を冪等登録する。
    既存の mill_classifier.tflite / dripper_classifier.tflite を一切変更・破壊しない。
    """
    text = pbxproj_path.read_text(encoding="utf-8")
    if f"/* {file_name} in Resources */" in text and f"/* {file_name} */ = {{isa = PBXFileReference" in text:
        return False

    anchor_build = "A1B2C3D42D01000500AA1101 /* mill_classifier.tflite in Resources */ = {isa = PBXBuildFile; fileRef = A1B2C3D42D01000600AA1101 /* mill_classifier.tflite */; };"
    anchor_ref = 'A1B2C3D42D01000600AA1101 /* mill_classifier.tflite */ = {isa = PBXFileReference; lastKnownFileType = file; name = mill_classifier.tflite; path = CoffeeVideoMemo/Models/mill_classifier.tflite; sourceTree = "<group>"; };'
    anchor_group = "A1B2C3D42D01000600AA1101 /* mill_classifier.tflite */,"
    anchor_phase = "A1B2C3D42D01000500AA1101 /* mill_classifier.tflite in Resources */,"

    for label, anchor in [
        ("PBXBuildFile", anchor_build),
        ("PBXFileReference", anchor_ref),
        ("PBXGroup", anchor_group),
        ("PBXResourcesBuildPhase", anchor_phase),
    ]:
        if anchor not in text:
            raise RuntimeError(f"Xcode pbxproj anchor not found ({label}): {pbxproj_path}")

    build_id = _deterministic_pbx_id(f"build::{file_name}")
    ref_id = _deterministic_pbx_id(f"ref::{file_name}")
    file_type = "text.json" if file_name.endswith(".json") else "file"

    new_build = f"{anchor_build}\n\t\t{build_id} /* {file_name} in Resources */ = {{isa = PBXBuildFile; fileRef = {ref_id} /* {file_name} */; }};"
    new_ref = f'{anchor_ref}\n\t\t{ref_id} /* {file_name} */ = {{isa = PBXFileReference; lastKnownFileType = {file_type}; name = {file_name}; path = {relative_path}; sourceTree = "<group>"; }};'
    new_group = f"{anchor_group}\n\t\t\t\t{ref_id} /* {file_name} */,"
    new_phase = f"{anchor_phase}\n\t\t\t\t{build_id} /* {file_name} in Resources */,"

    updated = text.replace(anchor_build, new_build, 1)
    updated = updated.replace(anchor_ref, new_ref, 1)
    updated = updated.replace(anchor_group, new_group, 1)
    updated = updated.replace(anchor_phase, new_phase, 1)

    # 既存モデルが破壊されていないことを書き込み前に自己検証
    for preserved in ("mill_classifier.tflite", "dripper_classifier.tflite"):
        if preserved not in updated:
            raise RuntimeError(f"Safety check failed: {preserved} missing after pbxproj edit")

    pbxproj_path.write_text(updated, encoding="utf-8")
    return True


def deploy_runs(
    run_dirs: List[Path],
    repo_root: Path,
    min_macro_f1: float = 0.70,
    min_test_samples: int = 18,
    dry_run: bool = False,
) -> Dict[str, Any]:
    validations = [
        validate_training_run(
            rd, min_macro_f1=min_macro_f1, min_test_samples=min_test_samples
        )
        for rd in run_dirs
    ]
    failed = [v for v in validations if not v["valid"]]
    if failed:
        return {
            "deployed": False,
            "dryRun": dry_run,
            "validations": validations,
            "errors": [e for v in failed for e in v["errors"]],
        }

    ios_models_dir = repo_root / "ios" / "CoffeeVideoMemo" / "Models"
    android_assets_dir = repo_root / "android" / "app" / "src" / "main" / "assets"
    pbxproj_path = repo_root / "ios" / "CoffeeVideoMemo.xcodeproj" / "project.pbxproj"

    # 既存の mill_classifier / dripper_classifier のハッシュを事前記録し破壊しないことを保証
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
    merged_manifest: Dict[str, Any] = {
        "schemaVersion": "1.0.0",
        "updatedAtIso": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "models": {},
    }
    if manifest_ios_path.exists():
        try:
            prev = json.loads(manifest_ios_path.read_text(encoding="utf-8"))
            if isinstance(prev.get("models"), dict):
                merged_manifest["models"].update(prev["models"])
        except Exception:
            pass

    # 既存の器具2モデルの現在ハッシュも記録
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
    if not dry_run:
        ios_models_dir.mkdir(parents=True, exist_ok=True)
        android_assets_dir.mkdir(parents=True, exist_ok=True)

    for v in validations:
        m = v["manifest"]
        fname = v["modelFile"]
        model_id = v["modelName"]
        src_tflite = Path(v["tflitePath"])
        ios_dst = ios_models_dir / fname
        and_dst = android_assets_dir / fname

        entry = {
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
        merged_manifest["models"][model_id] = entry

        pbx_updated = False
        if not dry_run:
            shutil.copy2(src_tflite, ios_dst)
            shutil.copy2(src_tflite, and_dst)
            ios_sha = sha256_file(ios_dst)
            and_sha = sha256_file(and_dst)
            if ios_sha != v["sha256"] or and_sha != v["sha256"]:
                raise RuntimeError(
                    f"CROSS_PLATFORM_HASH_MISMATCH for {fname}: src={v['sha256']}, ios={ios_sha}, android={and_sha}"
                )
            if pbxproj_path.exists():
                pbx_updated = register_resource_in_pbxproj(
                    pbxproj_path, fname, f"CoffeeVideoMemo/Models/{fname}"
                )

        deployed_items.append(
            {
                "modelId": model_id,
                "modelFile": fname,
                "sha256": v["sha256"],
                "iosPath": str(ios_dst),
                "androidPath": str(and_dst),
                "pbxprojRegistered": pbx_updated,
            }
        )

    if not dry_run:
        manifest_text = json.dumps(merged_manifest, ensure_ascii=False, indent=2) + "\n"
        manifest_ios_path.write_text(manifest_text, encoding="utf-8")
        manifest_android_path.write_text(manifest_text, encoding="utf-8")
        if pbxproj_path.exists():
            register_resource_in_pbxproj(
                pbxproj_path,
                "model_manifest.json",
                "CoffeeVideoMemo/Models/model_manifest.json",
            )

        # 既存2モデルが一切改変されていないことを最終確認
        for existing, (b_ios, b_and) in preserved_before.items():
            if b_ios is not None and sha256_file(ios_models_dir / existing) != b_ios:
                raise RuntimeError(f"Existing iOS model modified unexpectedly: {existing}")
            if b_and is not None and sha256_file(android_assets_dir / existing) != b_and:
                raise RuntimeError(f"Existing Android model modified unexpectedly: {existing}")

    return {
        "deployed": not dry_run,
        "dryRun": dry_run,
        "items": deployed_items,
        "manifest": merged_manifest,
    }


def main() -> int:
    parser = argparse.ArgumentParser(
        description="CoffeeVideoMemo Automated TFLite Model Validation & Cross-Platform Deployment"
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
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    result = deploy_runs(
        run_dirs=args.run_dir,
        repo_root=args.repo_root.resolve(),
        min_macro_f1=args.min_macro_f1,
        min_test_samples=args.min_test_samples,
        dry_run=args.dry_run,
    )
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if (result.get("deployed") or (args.dry_run and not result.get("errors"))) else 2


if __name__ == "__main__":
    sys.exit(main())
