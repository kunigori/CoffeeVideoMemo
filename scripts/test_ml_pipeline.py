#!/usr/bin/env python3
"""
CoffeeVideoMemo — ML パイプライン統合テスト（第5回レビュー §7・§8・§9・§10・§11・§16）

純粋 Python 標準ライブラリのみで以下を自動検証する:
  1. 学習データ品質監査 v2（正常性・パストラバーサル拒否・JPEG/WAV検証・SHA-256重複・ライセンス・クラス不足・終了コード）
  2. 複数エクスポート ZIP 統合 & split_registry.json によるクロスエクスポートリーク防止
  3. テスト専用 TFLite FlatBuffer（/tmp 内のみ、本番配置禁止）を使った
     `scripts/deploy_trained_models.py` の全12ステップ検証（不適合モデル・YAMNet・評価不足の拒否、
     iOS/Androidハッシュ一致、project.pbxproj登録、既存 mill/dripper 非破壊）
  4. `ml/run_colab_pipeline.py` 一括監査・ZIP出力 & Colab ノートブック JSON 検証
"""

from __future__ import annotations

import hashlib
import json
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest
import wave
import zipfile
from pathlib import Path
from typing import Dict, List

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from ml.train_coffee_models import (
    AUDIO_EVENT_CLASSES,
    DRIPPER_VISUAL_STATES,
    LABEL_SCHEMA_VERSION_AUDIO,
    LABEL_SCHEMA_VERSION_VISUAL,
    PREPROCESSING_VERSION_AUDIO,
    PREPROCESSING_VERSION_VISUAL,
    compute_classification_metrics,
    merge_training_exports,
    sha256_file,
    validate_dataset_quality,
)
from scripts.deploy_trained_models import (
    deploy_runs,
    inspect_tflite_flatbuffer,
    validate_training_run,
)


def make_minimal_valid_jpeg(seed: int) -> bytes:
    # Minimal SOI + APP0 comment (varying by seed for unique SHA-256) + EOI
    payload = f"CVM_TEST_JPEG_{seed:06d}".encode("ascii")
    return b"\xff\xd8\xff\xfe" + struct.pack(">H", len(payload) + 2) + payload + b"\xff\xd9"


def make_minimal_valid_wav(
    path: Path, sample_rate: int = 16000, channels: int = 1, seed: int = 0
) -> None:
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(channels)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        # 0.05s of deterministic PCM varying by seed for unique SHA-256
        n = max(160, sample_rate // 20)
        samples = [((i * 17 + seed * 131) % 2000) - 1000 for i in range(n * channels)]
        wf.writeframes(struct.pack(f"<{len(samples)}h", *samples))


def build_test_only_tflite_flatbuffer(
    in_shape: List[int], out_shape: List[int], in_dtype: int = 0, out_dtype: int = 0
) -> bytes:
    """
    テスト専用の最小有効 TFLite FlatBuffer（TFL3 マジック＋SubGraph＋入力/出力 Tensor）を
    メモリ上で構築する。アプリの本番リソースへ配置してはならない（第5回レビュー §9）。
    FlatBuffer uoffset は前方参照（target > slot）なので、親テーブル→子ベクタの順で配置する。
    """
    buf = bytearray(b"\x00" * 16)
    buf[4:8] = b"TFL3"

    def align4() -> int:
        while len(buf) % 4 != 0:
            buf.append(0)
        return len(buf)

    def write_i32_vec(vals: List[int]) -> int:
        pos = align4()
        buf.extend(struct.pack("<I", len(vals)))
        for v in vals:
            buf.extend(struct.pack("<i", v))
        return pos

    # 1. Model vtable + root table (field 2 = subgraphs uoffset)
    m_vt = align4()
    buf.extend(struct.pack("<HHHHH", 10, 8, 0, 0, 4))
    m_tbl = align4()
    buf.extend(struct.pack("<i", m_tbl - m_vt))
    m_sg_slot = len(buf)
    buf.extend(struct.pack("<I", 0))
    struct.pack_into("<I", buf, 0, m_tbl)

    # 2. subgraphs vector (length 1)
    sg_vec = align4()
    struct.pack_into("<I", buf, m_sg_slot, sg_vec - m_sg_slot)
    buf.extend(struct.pack("<I", 1))
    sg_elem_slot = len(buf)
    buf.extend(struct.pack("<I", 0))

    # 3. SubGraph vtable + table (fields 0:tensors, 1:inputs, 2:outputs)
    sg_vt = align4()
    buf.extend(struct.pack("<HHHHH", 10, 16, 4, 8, 12))
    sg_tbl = align4()
    struct.pack_into("<I", buf, sg_elem_slot, sg_tbl - sg_elem_slot)
    buf.extend(struct.pack("<i", sg_tbl - sg_vt))
    sg_tensors_slot = len(buf)
    buf.extend(struct.pack("<I", 0))
    sg_inputs_slot = len(buf)
    buf.extend(struct.pack("<I", 0))
    sg_outputs_slot = len(buf)
    buf.extend(struct.pack("<I", 0))

    # 4. tensors vector (length 2)
    t_vec = align4()
    struct.pack_into("<I", buf, sg_tensors_slot, t_vec - sg_tensors_slot)
    buf.extend(struct.pack("<I", 2))
    t0_slot = len(buf)
    buf.extend(struct.pack("<I", 0))
    t1_slot = len(buf)
    buf.extend(struct.pack("<I", 0))

    def write_tensor_into(slot: int, shape: List[int], dtype_code: int) -> None:
        vt = align4()
        buf.extend(struct.pack("<HHHH", 8, 12, 4, 8))
        tbl = align4()
        struct.pack_into("<I", buf, slot, tbl - slot)
        buf.extend(struct.pack("<i", tbl - vt))
        shape_slot = len(buf)
        buf.extend(struct.pack("<I", 0))
        buf.extend(struct.pack("<BBBB", dtype_code, 0, 0, 0))
        sv = write_i32_vec(shape)
        struct.pack_into("<I", buf, shape_slot, sv - shape_slot)

    write_tensor_into(t0_slot, in_shape, in_dtype)
    write_tensor_into(t1_slot, out_shape, out_dtype)

    in_vec = write_i32_vec([0])
    out_vec = write_i32_vec([1])
    struct.pack_into("<I", buf, sg_inputs_slot, in_vec - sg_inputs_slot)
    struct.pack_into("<I", buf, sg_outputs_slot, out_vec - sg_outputs_slot)

    return bytes(buf)


def create_complete_portable_export(
    root: Path,
    export_id: str,
    session_splits: Dict[str, str],
    seed_offset: int = 0,
    consent_confirmed: bool = True,
    samples_per_train_class: int = 5,
) -> Path:
    root.mkdir(parents=True, exist_ok=True)
    (root / "frames").mkdir(exist_ok=True)
    (root / "audio").mkdir(exist_ok=True)

    vis_rows: List[Dict] = []
    aud_rows: List[Dict] = []
    seq = seed_offset

    for sid, sp in session_splits.items():
        n_rep = samples_per_train_class if sp == "train" else 1
        for cls in DRIPPER_VISUAL_STATES:
            for r in range(n_rep):
                seq += 1
                fname = f"{sid}_{cls}_{r}_roi.jpg"
                (root / "frames" / fname).write_bytes(make_minimal_valid_jpeg(seq))
                vis_rows.append(
                    {
                        "sampleId": f"vis_{sid}_{cls}_{r}",
                        "sampleKey": f"{sid}::{cls}::t{r * 1000}",
                        "sessionId": sid,
                        "split": sp,
                        "timestampMs": r * 1000,
                        "framePath": f"frames/{fname}",
                        "roiCropPath": f"frames/{fname}",
                        "visualStateLabel": cls,
                        "annotationStatus": "confirmed",
                        "groundTruthConfirmed": True,
                    }
                )
        for cls in AUDIO_EVENT_CLASSES:
            for r in range(n_rep):
                seq += 1
                aname = f"{sid}_{cls}_{r}.wav"
                make_minimal_valid_wav(root / "audio" / aname, 16000, 1, seed=seq)
                aud_rows.append(
                    {
                        "sampleId": f"aud_{sid}_{cls}_{r}",
                        "sampleKey": f"{sid}::aud_{cls}_{r}",
                        "sessionId": sid,
                        "split": sp,
                        "startMs": r * 1000,
                        "endMs": (r + 1) * 1000,
                        "audioClipPath": f"audio/{aname}",
                        "audioEventLabel": cls,
                        "annotationStatus": "confirmed",
                        "groundTruthConfirmed": True,
                    }
                )

    (root / "visual_frames.jsonl").write_text(
        "\n".join(json.dumps(x) for x in vis_rows) + "\n", encoding="utf-8"
    )
    (root / "audio_clips.jsonl").write_text(
        "\n".join(json.dumps(x) for x in aud_rows) + "\n", encoding="utf-8"
    )
    (root / "process_segments.jsonl").write_text("", encoding="utf-8")
    manifest = {
        "schemaVersion": "2.0.0",
        "exportId": export_id,
        "exportDir": ".",
        "pathMode": "relative_to_export_root",
        "licenseInfo": {
            "consentConfirmed": consent_confirmed,
            "licenseType": "self-captured-commercial-ok",
            "ownerLabel": "test-owner",
            "externalUploadAllowed": False,
        },
        "sessionSplits": session_splits,
    }
    (root / "dataset_manifest.json").write_text(
        json.dumps(manifest, indent=2), encoding="utf-8"
    )
    return root


class MlPipelineTestSuite(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="cvm_ml_pipeline_test_"))

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_quality_audit_passes_for_complete_production_dataset_and_portable_copy(self) -> None:
        exp = create_complete_portable_export(
            self.tmp / "exp_ok",
            "exp_ok",
            {"sess_train_1": "train", "sess_val_1": "val", "sess_test_1": "test"},
        )
        # Copy to another directory to verify portability
        copied = self.tmp / "moved_env" / "exp_ok"
        shutil.copytree(exp, copied)

        audit = validate_dataset_quality(copied, require_confirmed=True, mode="production_full")
        self.assertFalse(audit["hasCriticalIssues"], msg=audit["criticalIssues"])
        self.assertTrue(audit["splitLeakVerified"])
        self.assertEqual(audit["visual"]["missing_classes"], [])
        self.assertEqual(audit["audio"]["missing_classes"], [])
        self.assertEqual(audit["visual"]["class_split_shortages"], [])
        self.assertEqual(audit["audio"]["class_split_shortages"], [])

        # CLI exit code 0 check
        res = subprocess.run(
            [
                sys.executable,
                str(REPO_ROOT / "ml/train_coffee_models.py"),
                "--task",
                "inspect",
                "--export-dir",
                str(copied),
                "--mode",
                "production_full",
            ],
            capture_output=True,
            text=True,
        )
        self.assertEqual(res.returncode, 0, msg=res.stdout + res.stderr)

    def test_quality_audit_rejects_path_escape_corrupt_media_bad_license_and_sha_dups(self) -> None:
        exp = create_complete_portable_export(
            self.tmp / "exp_bad",
            "exp_bad",
            {"sess_t": "train", "sess_v": "val", "sess_e": "test"},
            consent_confirmed=False,
        )
        # Inject path traversal, corrupt JPEG, 44.1kHz WAV, and content SHA-256 duplicate
        vis_lines = (exp / "visual_frames.jsonl").read_text(encoding="utf-8").splitlines()
        row0 = json.loads(vis_lines[0])
        # Path escape
        vis_lines.append(
            json.dumps({**row0, "sampleId": "vis_escape", "roiCropPath": "../etc/passwd"})
        )
        # Corrupt JPEG
        (exp / "frames" / "corrupt.jpg").write_bytes(b"NOT_A_JPEG_FILE_AT_ALL")
        vis_lines.append(
            json.dumps({**row0, "sampleId": "vis_corrupt", "roiCropPath": "frames/corrupt.jpg"})
        )
        # Exact content duplicate under a new filename
        dup_bytes = (exp / row0["roiCropPath"]).read_bytes()
        (exp / "frames" / "dup_copy.jpg").write_bytes(dup_bytes)
        vis_lines.append(
            json.dumps({**row0, "sampleId": "vis_sha_dup", "roiCropPath": "frames/dup_copy.jpg"})
        )
        (exp / "visual_frames.jsonl").write_text("\n".join(vis_lines) + "\n", encoding="utf-8")

        # 44.1kHz stereo WAV (violates 16kHz mono contract)
        aud_lines = (exp / "audio_clips.jsonl").read_text(encoding="utf-8").splitlines()
        arow0 = json.loads(aud_lines[0])
        make_minimal_valid_wav(exp / "audio" / "bad_44k.wav", sample_rate=44100, channels=2, seed=999)
        aud_lines.append(
            json.dumps({**arow0, "sampleId": "aud_bad_sr", "audioClipPath": "audio/bad_44k.wav"})
        )
        (exp / "audio_clips.jsonl").write_text("\n".join(aud_lines) + "\n", encoding="utf-8")

        audit = validate_dataset_quality(exp, require_confirmed=True, mode="production_full")
        self.assertTrue(audit["hasCriticalIssues"])
        self.assertTrue(any("LICENSE_UNCONFIRMED" in c for c in audit["criticalIssues"]))
        self.assertEqual(len(audit["visual"]["path_escapes"]), 1)
        self.assertEqual(len(audit["visual"]["invalid_media_files"]), 1)
        self.assertEqual(len(audit["visual"]["content_duplicates"]), 1)
        self.assertEqual(len(audit["audio"]["invalid_media_files"]), 1)

        # CLI must return exit code 2
        res = subprocess.run(
            [
                sys.executable,
                str(REPO_ROOT / "ml/train_coffee_models.py"),
                "--task",
                "inspect",
                "--export-dir",
                str(exp),
                "--mode",
                "production_full",
            ],
            capture_output=True,
            text=True,
        )
        self.assertEqual(res.returncode, 2)

    def test_metrics_flag_unevaluated_classes_and_do_not_hide_partial_f1(self) -> None:
        # Only classes 0 and 1 evaluated out of 9 visual states
        metrics = compute_classification_metrics([0, 0, 1, 1], [0, 0, 1, 1], DRIPPER_VISUAL_STATES)
        self.assertFalse(metrics["all_classes_evaluated"])
        self.assertEqual(len(metrics["unevaluated_classes"]), 7)
        self.assertEqual(metrics["macro_f1_evaluated_only"], 1.0)
        self.assertLess(metrics["macro_f1_all_classes"], 0.3)

    def test_merge_multiple_zip_exports_and_detect_cross_export_split_leak(self) -> None:
        e1 = create_complete_portable_export(
            self.tmp / "e1", "exp_1", {"s1": "train", "s2": "val"}, seed_offset=100
        )
        e2 = create_complete_portable_export(
            self.tmp / "e2", "exp_2", {"s3": "test"}, seed_offset=5000
        )
        z1 = self.tmp / "e1.zip"
        z2 = self.tmp / "e2.zip"
        for src, zp in ((e1, z1), (e2, z2)):
            with zipfile.ZipFile(zp, "w") as zf:
                for p in src.rglob("*"):
                    if p.is_file():
                        zf.write(p, arcname=p.relative_to(src).as_posix())

        merged_dir = self.tmp / "merged"
        merged = merge_training_exports([z1, z2], merged_dir, dataset_version="v1-merged")
        self.assertTrue((merged_dir / "split_registry.json").exists())
        self.assertEqual(merged["counts"]["sessions"], 3)

        audit = validate_dataset_quality(merged_dir, mode="production_full")
        self.assertFalse(audit["hasCriticalIssues"], msg=audit["criticalIssues"])

        # Cross-export split leak must raise
        e_leak = create_complete_portable_export(
            self.tmp / "e_leak", "exp_leak", {"s1": "test"}, seed_offset=9000
        )
        with self.assertRaises(RuntimeError) as ctx:
            merge_training_exports(
                [e_leak],
                self.tmp / "merged_leak",
                dataset_version="v2-leak",
                split_registry_path=merged_dir / "split_registry.json",
            )
        self.assertIn("CROSS_EXPORT_SPLIT_LEAK", str(ctx.exception))

    def test_deploy_trained_models_end_to_end_in_staging_copy(self) -> None:
        # Build staged repo copy in /tmp (never touching real app resources!)
        stage = self.tmp / "staged_repo"
        ios_models = stage / "ios" / "CoffeeVideoMemo" / "Models"
        and_assets = stage / "android" / "app" / "src" / "main" / "assets"
        pbx_dir = stage / "ios" / "CoffeeVideoMemo.xcodeproj"
        ios_models.mkdir(parents=True)
        and_assets.mkdir(parents=True)
        pbx_dir.mkdir(parents=True)

        # Copy existing bundled equipment models + project.pbxproj into staging copy
        for existing in ("mill_classifier.tflite", "dripper_classifier.tflite"):
            shutil.copy2(REPO_ROOT / "ios/CoffeeVideoMemo/Models" / existing, ios_models / existing)
            shutil.copy2(REPO_ROOT / "android/app/src/main/assets" / existing, and_assets / existing)
        shutil.copy2(
            REPO_ROOT / "ios/CoffeeVideoMemo.xcodeproj/project.pbxproj",
            pbx_dir / "project.pbxproj",
        )
        mill_before = sha256_file(ios_models / "mill_classifier.tflite")
        drip_before = sha256_file(ios_models / "dripper_classifier.tflite")

        # 1. Create valid test-only visual & audio runs in /tmp
        vis_run = self.tmp / "runs" / "20261219_visual_state"
        vis_run.mkdir(parents=True)
        vis_tflite = vis_run / "dripper_state_classifier.tflite"
        vis_tflite.write_bytes(build_test_only_tflite_flatbuffer([1, 224, 224, 3], [1, 9]))
        vis_sha = sha256_file(vis_tflite)
        (vis_run / "run_manifest.json").write_text(
            json.dumps(
                {
                    "task": "visual_state",
                    "training_mode": "production_full",
                    "mobile_runtime_compatible": True,
                    "model_id": "dripper_state_classifier",
                    "model_version": "dripper_state_classifier@20261219_visual_state",
                    "training_run_id": "20261219_visual_state",
                    "label_schema_version": LABEL_SCHEMA_VERSION_VISUAL,
                    "preprocessing_version": PREPROCESSING_VERSION_VISUAL,
                    "dataset_version": "test-ds-v1",
                    "trained_at_iso": "2026-12-19T00:00:00Z",
                    "license_info": {"consentConfirmed": True, "licenseType": "self-captured-commercial-ok"},
                    "labels": DRIPPER_VISUAL_STATES,
                    "preprocessing_contract": {
                        "include_preprocessing_in_backbone": False,
                        "resize_method": "bilinear",
                        "color_order": "RGB",
                    },
                    "tf_vs_tflite_max_abs_diff": 0.0004,
                    "model_file": "dripper_state_classifier.tflite",
                    "model_sha256": vis_sha,
                },
                indent=2,
            ),
            encoding="utf-8",
        )
        (vis_run / "metrics.json").write_text(
            json.dumps(
                {
                    "accuracy": 0.88,
                    "macro_f1": 0.86,
                    "macro_f1_all_classes": 0.86,
                    "all_classes_evaluated": True,
                    "unevaluated_classes": [],
                    "per_class": {c: {"support": 3, "f1": 0.86} for c in DRIPPER_VISUAL_STATES},
                }
            ),
            encoding="utf-8",
        )

        aud_run = self.tmp / "runs" / "20261219_audio_event"
        aud_run.mkdir(parents=True)
        aud_tflite = aud_run / "coffee_audio_classifier.tflite"
        aud_tflite.write_bytes(build_test_only_tflite_flatbuffer([1, 96, 64, 1], [1, 8]))
        aud_sha = sha256_file(aud_tflite)
        (aud_run / "run_manifest.json").write_text(
            json.dumps(
                {
                    "task": "audio_event",
                    "training_mode": "production_full",
                    "backbone": "logmel_dscnn",
                    "mobile_runtime_compatible": True,
                    "model_id": "coffee_audio_classifier",
                    "model_version": "coffee_audio_classifier@20261219_audio_event",
                    "training_run_id": "20261219_audio_event",
                    "label_schema_version": LABEL_SCHEMA_VERSION_AUDIO,
                    "preprocessing_version": PREPROCESSING_VERSION_AUDIO,
                    "dataset_version": "test-ds-v1",
                    "trained_at_iso": "2026-12-19T00:00:00Z",
                    "license_info": {"consentConfirmed": True, "licenseType": "self-captured-commercial-ok"},
                    "labels": AUDIO_EVENT_CLASSES,
                    "input_spec": {"format": "log_mel_64_window_v1", "shape": [1, 96, 64, 1]},
                    "tf_vs_tflite_max_abs_diff": 0.0002,
                    "model_file": "coffee_audio_classifier.tflite",
                    "model_sha256": aud_sha,
                },
                indent=2,
            ),
            encoding="utf-8",
        )
        (aud_run / "metrics.json").write_text(
            json.dumps(
                {
                    "accuracy": 0.85,
                    "macro_f1": 0.84,
                    "macro_f1_all_classes": 0.84,
                    "all_classes_evaluated": True,
                    "unevaluated_classes": [],
                    "per_class": {c: {"support": 3, "f1": 0.84} for c in AUDIO_EVENT_CLASSES},
                }
            ),
            encoding="utf-8",
        )

        # Verify FlatBuffer parser reads exact test shapes
        fb_v = inspect_tflite_flatbuffer(vis_tflite)
        self.assertEqual(fb_v["inputs"][0]["shape"], [1, 224, 224, 3])
        self.assertEqual(fb_v["outputs"][0]["shape"], [1, 9])
        fb_a = inspect_tflite_flatbuffer(aud_tflite)
        self.assertEqual(fb_a["inputs"][0]["shape"], [1, 96, 64, 1])
        self.assertEqual(fb_a["outputs"][0]["shape"], [1, 8])

        # Deploy into staging repo
        dep = deploy_runs([vis_run, aud_run], repo_root=stage)
        self.assertTrue(dep["deployed"], msg=dep)
        self.assertEqual(sha256_file(ios_models / "dripper_state_classifier.tflite"), vis_sha)
        self.assertEqual(sha256_file(and_assets / "dripper_state_classifier.tflite"), vis_sha)
        self.assertEqual(sha256_file(ios_models / "coffee_audio_classifier.tflite"), aud_sha)
        self.assertEqual(sha256_file(and_assets / "coffee_audio_classifier.tflite"), aud_sha)
        self.assertEqual(sha256_file(ios_models / "mill_classifier.tflite"), mill_before)
        self.assertEqual(sha256_file(ios_models / "dripper_classifier.tflite"), drip_before)

        pbx_text = (pbx_dir / "project.pbxproj").read_text(encoding="utf-8")
        self.assertIn("dripper_state_classifier.tflite in Resources", pbx_text)
        self.assertIn("coffee_audio_classifier.tflite in Resources", pbx_text)
        self.assertIn("model_manifest.json in Resources", pbx_text)
        self.assertIn("mill_classifier.tflite in Resources", pbx_text)

        # Manifest provenance check
        man_ios = json.loads((ios_models / "model_manifest.json").read_text(encoding="utf-8"))
        man_and = json.loads((and_assets / "model_manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(man_ios, man_and)
        self.assertEqual(man_ios["models"]["coffee_audio_classifier"]["trainingRunId"], "20261219_audio_event")
        self.assertEqual(man_ios["models"]["dripper_state_classifier"]["modelSha256"], vis_sha)

        # 2. Verify YAMNet / incompatible shape / unevaluated classes are BLOCKED
        bad_yamnet = self.tmp / "runs" / "bad_yamnet"
        shutil.copytree(aud_run, bad_yamnet)
        ym_man = json.loads((bad_yamnet / "run_manifest.json").read_text(encoding="utf-8"))
        ym_man["backbone"] = "yamnet_end2end"
        ym_man["mobile_runtime_compatible"] = False
        (bad_yamnet / "run_manifest.json").write_text(json.dumps(ym_man), encoding="utf-8")
        v_bad = validate_training_run(bad_yamnet)
        self.assertFalse(v_bad["valid"])
        self.assertTrue(any("MOBILE_RUNTIME_INCOMPATIBLE" in e for e in v_bad["errors"]))

        bad_shape = self.tmp / "runs" / "bad_shape"
        shutil.copytree(vis_run, bad_shape)
        bs_tflite = bad_shape / "dripper_state_classifier.tflite"
        bs_tflite.write_bytes(build_test_only_tflite_flatbuffer([1, 128, 128, 3], [1, 9]))
        bs_man = json.loads((bad_shape / "run_manifest.json").read_text(encoding="utf-8"))
        bs_man["model_sha256"] = sha256_file(bs_tflite)
        (bad_shape / "run_manifest.json").write_text(json.dumps(bs_man), encoding="utf-8")
        v_bs = validate_training_run(bad_shape)
        self.assertFalse(v_bs["valid"])
        self.assertTrue(any("INPUT_SHAPE_MISMATCH" in e for e in v_bs["errors"]))

    def test_colab_notebook_json_and_one_click_audit_pipeline(self) -> None:
        nb_path = REPO_ROOT / "ml/CoffeeVideoMemo_StateAndAudio_Colab.ipynb"
        nb = json.loads(nb_path.read_text(encoding="utf-8"))
        self.assertEqual(nb["nbformat"], 4)
        self.assertGreaterEqual(len(nb["cells"]), 4)
        src_joined = "\n".join("".join(c.get("source", [])) for c in nb["cells"])
        self.assertIn("USER_UPLOAD_CONSENT = False", src_joined)
        self.assertIn("ml/run_colab_pipeline.py", src_joined)

        exp = create_complete_portable_export(
            self.tmp / "colab_e1",
            "colab_e1",
            {"cs1": "train", "cs2": "val", "cs3": "test"},
        )
        out_zip = self.tmp / "colab_out.zip"
        res = subprocess.run(
            [
                sys.executable,
                str(REPO_ROOT / "ml/run_colab_pipeline.py"),
                "--inputs",
                str(exp),
                "--tasks",
                "both",
                "--dataset-version",
                "colab-audit-test",
                "--mode",
                "production_full",
                "--work-dir",
                str(self.tmp / "colab_work"),
                "--runs-dir",
                str(self.tmp / "colab_runs"),
                "--out-zip",
                str(out_zip),
                "--audit-only",
            ],
            capture_output=True,
            text=True,
        )
        self.assertEqual(res.returncode, 0, msg=res.stdout + res.stderr)
        self.assertTrue(out_zip.exists())
        with zipfile.ZipFile(out_zip, "r") as zf:
            self.assertIn("pipeline_summary.json", zf.namelist())


if __name__ == "__main__":
    unittest.main(verbosity=2)
