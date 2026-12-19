#!/usr/bin/env python3
"""
CoffeeVideoMemo — ML パイプライン統合テスト（第5回レビュー §7〜§16 + 第6回レビュー §1〜§7）

純粋 Python 標準ライブラリのみで以下を自動検証する:
  1. §1 アノテーションのリビジョン管理・順序不変マージ・Tombstoneによる復活防止・同一ハッシュ/同リビジョン競合検出・旧互換
  2. §2 エクスポート/サンプル単位ライセンス維持・商用不可/不明/撤回の拒否・モダリティ分離（視覚破損で音声を止めない）vs 共通違反（双方停止）
  3. §3 実JPEGデコード（偽ヘッダのみJPEG拒否）・WAV実長/破損/空データ検証・synthetic_test隔離・confirmedImageSha256照合/reconfirmationRequired
  4. §5 deploy_trained_models.py の厳格検証（NaN/Inf・変換差欠落・重複model_id拒否・dry-run・途中失敗時ロールバック・既存mill/dripper非破壊）
  5. §6 採用ティア別品質ゲート（experimental / personal_kitchen / public_release）と拡張評価指標
  6. §7 run_colab_pipeline.py の終了状態分離（all_succeeded / partial_success / skipped_insufficient_data / evaluation_gate_failed / training_failed / audit_failed）と Colab ノートブック検証
"""

from __future__ import annotations

import base64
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
from typing import Any, Dict, List, Optional

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from ml.run_colab_pipeline import PIPELINE_EXIT_CODES, run_pipeline
from ml.train_coffee_models import (
    AUDIO_EVENT_CLASSES,
    DRIPPER_VISUAL_STATES,
    LABEL_SCHEMA_VERSION_AUDIO,
    LABEL_SCHEMA_VERSION_VISUAL,
    PREPROCESSING_VERSION_AUDIO,
    PREPROCESSING_VERSION_VISUAL,
    check_training_preconditions,
    compute_classification_metrics,
    evaluate_adoption_gate,
    evaluate_grind_intervals,
    merge_training_exports,
    reconstruct_audio_event_intervals,
    sha256_file,
    validate_dataset_quality,
    verify_jpeg_integrity,
    verify_wav_integrity,
)
from scripts.deploy_trained_models import (
    deploy_runs,
    inspect_tflite_flatbuffer,
    validate_training_run,
)
from scripts.evaluate_brew_session import evaluate_multimodal_sessions

# Genuine 8x8 baseline JPEG (219 bytes, decodable by Pillow / ffmpeg / sips / TensorFlow)
GENUINE_8X8_JPEG = base64.b64decode(
    "/9j/4AAQSkZJRgABAgAAAQABAAD//gAPTGF2YzYzLjEuMTAyAP/bAEMACAQEBAQEBQUFBQUFBgYGBgYGBgYGBgYGBgcHBwgICAcHBwYGBwcICAgICQkJCAgICAkJCgoKDAwLCw4ODhERFP/EAEoAAQAAAAAAAAAAAAAAAAAAAAABAQAAAAAAAAAAAAAAAAAAAAAQAQAAAAAAAAAAAAAAAAAAAAARAQAAAAAAAAAAAAAAAAAAAAD/wAARCAAIAAgDASIAAhEAAxEA/9oADAMBAAIRAxEAPwAAD//Z"
)


def make_genuine_valid_jpeg(seed: int) -> bytes:
    """Insert a unique JPEG COM segment right after SOI into a genuinely decodable 8x8 JPEG."""
    payload = f"CVM_REAL_TEST_JPEG_{seed:06d}".encode("ascii")
    com_seg = b"\xff\xfe" + struct.pack(">H", len(payload) + 2) + payload
    return GENUINE_8X8_JPEG[:2] + com_seg + GENUINE_8X8_JPEG[2:]


def make_minimal_valid_wav(
    path: Path, sample_rate: int = 16000, channels: int = 1, seed: int = 0
) -> None:
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(channels)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        n = max(160, sample_rate // 20)
        samples = [((i * 17 + seed * 131) % 2000) - 1000 for i in range(n * channels)]
        wf.writeframes(struct.pack(f"<{len(samples)}h", *samples))


def build_test_only_tflite_flatbuffer(
    in_shape: List[int],
    out_shape: List[int],
    in_dtype: int = 0,
    out_dtype: int = 0,
    extra_input: bool = False,
) -> bytes:
    """テスト専用最小 TFLite FlatBuffer（/tmp 内テスト限定、本番配置禁止）。"""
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

    m_vt = align4()
    buf.extend(struct.pack("<HHHHH", 10, 8, 0, 0, 4))
    m_tbl = align4()
    buf.extend(struct.pack("<i", m_tbl - m_vt))
    m_sg_slot = len(buf)
    buf.extend(struct.pack("<I", 0))
    struct.pack_into("<I", buf, 0, m_tbl)

    sg_vec = align4()
    struct.pack_into("<I", buf, m_sg_slot, sg_vec - m_sg_slot)
    buf.extend(struct.pack("<I", 1))
    sg_elem_slot = len(buf)
    buf.extend(struct.pack("<I", 0))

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

    n_tensors = 3 if extra_input else 2
    t_vec = align4()
    struct.pack_into("<I", buf, sg_tensors_slot, t_vec - sg_tensors_slot)
    buf.extend(struct.pack("<I", n_tensors))
    t_slots = []
    for _ in range(n_tensors):
        t_slots.append(len(buf))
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

    write_tensor_into(t_slots[0], in_shape, in_dtype)
    write_tensor_into(t_slots[1], out_shape, out_dtype)
    if extra_input:
        write_tensor_into(t_slots[2], [1, 4], 0)

    in_vec = write_i32_vec([0, 2] if extra_input else [0])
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
    license_type: str = "self-captured-commercial-ok",
    samples_per_train_class: int = 5,
    revision: int = 1,
    updated_at_iso: str = "2026-12-19T10:00:00Z",
    data_origin: str = "real_device_capture",
    tombstones: Optional[List[Dict[str, Any]]] = None,
) -> Path:
    root.mkdir(parents=True, exist_ok=True)
    (root / "frames").mkdir(exist_ok=True)
    (root / "audio").mkdir(exist_ok=True)

    lic_info = {
        "consentConfirmed": consent_confirmed,
        "licenseType": license_type,
        "ownerLabel": "test-owner",
        "externalUploadAllowed": False,
        "revoked": False,
    }

    vis_rows: List[Dict[str, Any]] = []
    aud_rows: List[Dict[str, Any]] = []
    seq = seed_offset

    for sid, sp in session_splits.items():
        n_rep = samples_per_train_class if sp == "train" else 1
        for cls in DRIPPER_VISUAL_STATES:
            for r in range(n_rep):
                seq += 1
                fname = f"{sid}_{cls}_{r}_roi.jpg"
                fpath = root / "frames" / fname
                fpath.write_bytes(make_genuine_valid_jpeg(seq))
                fsha = sha256_file(fpath)
                vis_rows.append(
                    {
                        "sampleId": f"vis_{sid}_{cls}_{r}",
                        "sampleKey": f"{sid}::{cls}::t{r * 1000}",
                        "sessionId": sid,
                        "split": sp,
                        "timestampMs": r * 1000,
                        "framePath": f"frames/{fname}",
                        "roiCropPath": f"frames/{fname}",
                        "imageSha256": fsha,
                        "confirmedImageSha256": fsha,
                        "reconfirmationRequired": False,
                        "visualStateLabel": cls,
                        "annotationStatus": "confirmed",
                        "annotationRevision": revision,
                        "annotationUpdatedAtIso": updated_at_iso,
                        "groundTruthConfirmed": True,
                        "dataOrigin": data_origin,
                        "licenseInfo": lic_info,
                    }
                )
        for cls in AUDIO_EVENT_CLASSES:
            for r in range(n_rep):
                seq += 1
                aname = f"{sid}_{cls}_{r}.wav"
                apath = root / "audio" / aname
                make_minimal_valid_wav(apath, 16000, 1, seed=seq)
                asha = sha256_file(apath)
                aud_rows.append(
                    {
                        "sampleId": f"aud_{sid}_{cls}_{r}",
                        "sampleKey": f"{sid}::aud_{cls}_{r}",
                        "sessionId": sid,
                        "split": sp,
                        "startMs": r * 1000,
                        "endMs": (r + 1) * 1000,
                        "audioClipPath": f"audio/{aname}",
                        "audioSha256": asha,
                        "audioEventLabel": cls,
                        "annotationStatus": "confirmed",
                        "annotationRevision": revision,
                        "annotationUpdatedAtIso": updated_at_iso,
                        "groundTruthConfirmed": True,
                        "dataOrigin": data_origin,
                        "licenseInfo": lic_info,
                    }
                )

    (root / "visual_frames.jsonl").write_text(
        "\n".join(json.dumps(x) for x in vis_rows) + "\n", encoding="utf-8"
    )
    (root / "audio_clips.jsonl").write_text(
        "\n".join(json.dumps(x) for x in aud_rows) + "\n", encoding="utf-8"
    )
    (root / "process_segments.jsonl").write_text("", encoding="utf-8")
    if tombstones is not None:
        (root / "annotation_tombstones.jsonl").write_text(
            "\n".join(json.dumps(x) for x in tombstones) + ("\n" if tombstones else ""),
            encoding="utf-8",
        )
    manifest = {
        "schemaVersion": "2.1.0",
        "exportId": export_id,
        "exportDir": ".",
        "pathMode": "relative_to_export_root",
        "dataOrigin": data_origin,
        "licenseInfo": lic_info,
        "sessionSplits": session_splits,
    }
    (root / "dataset_manifest.json").write_text(
        json.dumps(manifest, indent=2), encoding="utf-8"
    )
    return root


def zip_dir(src: Path, out_zip: Path) -> Path:
    with zipfile.ZipFile(out_zip, "w") as zf:
        for p in sorted(src.rglob("*")):
            if p.is_file():
                zf.write(p, arcname=p.relative_to(src).as_posix())
    return out_zip


class MlPipelineTestSuite(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="cvm_ml_pipeline_test_"))

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp, ignore_errors=True)

    # ---------- §3: Real File Decoding & Synthetic Separation ----------

    def test_real_jpeg_and_wav_integrity_rejects_fake_headers_and_truncation(self) -> None:
        # Genuine 8x8 JPEG passes real decoding
        good_jpg = self.tmp / "good.jpg"
        good_jpg.write_bytes(make_genuine_valid_jpeg(1))
        ok, reason = verify_jpeg_integrity(good_jpg)
        self.assertTrue(ok, msg=reason)

        # Fake SOI + COM + EOI without SOF/SOS/pixel scan MUST be rejected (§3)
        fake_jpg = self.tmp / "fake_header_only.jpg"
        fake_jpg.write_bytes(b"\xff\xd8\xff\xfe\x00\x08FAKE!!\xff\xd9")
        ok_fake, reason_fake = verify_jpeg_integrity(fake_jpg)
        self.assertFalse(ok_fake)
        self.assertIsNotNone(reason_fake)

        # Truncated WAV (header claims 1600 samples but file truncated mid-PCM) MUST be rejected
        trunc_wav = self.tmp / "trunc.wav"
        make_minimal_valid_wav(trunc_wav, 16000, 1, seed=5)
        raw_wav = trunc_wav.read_bytes()
        trunc_wav.write_bytes(raw_wav[:-200])
        ok_tw, reason_tw, _ = verify_wav_integrity(trunc_wav)
        self.assertFalse(ok_tw)
        self.assertIn("truncated", (reason_tw or "").lower())

        # Empty 0-sample WAV MUST be rejected
        empty_wav = self.tmp / "empty.wav"
        with wave.open(str(empty_wav), "wb") as wf:
            wf.setnchannels(1)
            wf.setsampwidth(2)
            wf.setframerate(16000)
            wf.writeframes(b"")
        ok_ew, reason_ew, _ = verify_wav_integrity(empty_wav)
        self.assertFalse(ok_ew)
        self.assertIn("empty", (reason_ew or "").lower())

    def test_quality_audit_passes_for_complete_production_dataset_and_portable_copy(self) -> None:
        exp = create_complete_portable_export(
            self.tmp / "exp_ok",
            "exp_ok",
            {"sess_train_1": "train", "sess_val_1": "val", "sess_test_1": "test"},
        )
        copied = self.tmp / "moved_env" / "exp_ok"
        shutil.copytree(exp, copied)

        audit = validate_dataset_quality(copied, require_confirmed=True, mode="production_full")
        self.assertFalse(audit["hasCriticalIssues"], msg=audit["criticalIssues"])
        self.assertTrue(audit["splitLeakVerified"])
        self.assertEqual(audit["visual"]["missing_classes"], [])
        self.assertEqual(audit["audio"]["missing_classes"], [])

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

    def test_synthetic_data_and_confirmed_sha_mismatch_rejected_in_production(self) -> None:
        # Synthetic data blocked in production_full
        exp_syn = create_complete_portable_export(
            self.tmp / "exp_syn",
            "exp_syn",
            {"s1": "train", "s2": "val", "s3": "test"},
            data_origin="synthetic_test",
        )
        audit_syn = validate_dataset_quality(exp_syn, mode="production_full")
        self.assertTrue(audit_syn["hasCriticalIssues"])
        self.assertTrue(any("SYNTHETIC_DATA" in c for c in audit_syn["criticalIssues"]))

        # Allowed only when explicitly flagged allow_synthetic_in_test=True
        audit_syn_test = validate_dataset_quality(
            exp_syn, mode="production_full", allow_synthetic_in_test=True
        )
        self.assertFalse(audit_syn_test["hasCriticalIssues"], msg=audit_syn_test["criticalIssues"])

        # Confirmed SHA-256 mismatch & reconfirmationRequired rejected
        exp_hash = create_complete_portable_export(
            self.tmp / "exp_hash",
            "exp_hash",
            {"s1": "train", "s2": "val", "s3": "test"},
        )
        v_lines = (exp_hash / "visual_frames.jsonl").read_text(encoding="utf-8").splitlines()
        r0 = json.loads(v_lines[0])
        r0["confirmedImageSha256"] = "0" * 64
        v_lines[0] = json.dumps(r0)
        r1 = json.loads(v_lines[1])
        r1["reconfirmationRequired"] = True
        v_lines[1] = json.dumps(r1)
        (exp_hash / "visual_frames.jsonl").write_text("\n".join(v_lines) + "\n", encoding="utf-8")

        audit_h = validate_dataset_quality(exp_hash, mode="production_full")
        self.assertTrue(audit_h["hasCriticalIssues"])
        self.assertEqual(len(audit_h["visual"]["confirmed_hash_mismatches"]), 1)
        self.assertEqual(len(audit_h["visual"]["reconfirmation_required"]), 1)

    # ---------- §1: Revision Management, Order-Independent Merge, Tombstones & Conflicts ----------

    def test_merge_is_order_independent_respects_revisions_tombstones_and_reports_conflicts(self) -> None:
        # Export A (rev 1, older) vs Export B (rev 2, newer):
        # - sample 0 updated from no_dripper -> dripper_only in rev 2
        # - sample 1 excluded via tombstone in rev 2 (MUST NOT be resurrected regardless of ZIP order!)
        # - audio sample 0 updated from electric_grinder -> hand_grinder in rev 2
        # - audio sample 1 deleted via tombstone in rev 2
        exp_old = create_complete_portable_export(
            self.tmp / "exp_old",
            "exp_old",
            {"s1": "train", "s2": "val", "s3": "test"},
            seed_offset=100,
            revision=1,
            updated_at_iso="2026-12-18T10:00:00Z",
        )
        exp_new = self.tmp / "exp_new"
        shutil.copytree(exp_old, exp_new)
        man_new = json.loads((exp_new / "dataset_manifest.json").read_text(encoding="utf-8"))
        man_new["exportId"] = "exp_new"
        (exp_new / "dataset_manifest.json").write_text(json.dumps(man_new, indent=2), encoding="utf-8")

        # Update visual rows in exp_new to rev 2
        v_rows = [
            json.loads(ln)
            for ln in (exp_new / "visual_frames.jsonl").read_text(encoding="utf-8").splitlines()
            if ln.strip()
        ]
        target_vis_update_id = v_rows[0]["sampleId"]
        target_vis_tombstone_id = v_rows[1]["sampleId"]
        v_rows[0]["visualStateLabel"] = "dripper_only"
        v_rows[0]["annotationRevision"] = 2
        v_rows[0]["annotationUpdatedAtIso"] = "2026-12-19T12:00:00Z"
        # Remove sample 1 from active list and put tombstone
        v_rows_kept = [r for r in v_rows if r["sampleId"] != target_vis_tombstone_id]
        (exp_new / "visual_frames.jsonl").write_text(
            "\n".join(json.dumps(r) for r in v_rows_kept) + "\n", encoding="utf-8"
        )

        # Update audio rows in exp_new to rev 2
        a_rows = [
            json.loads(ln)
            for ln in (exp_new / "audio_clips.jsonl").read_text(encoding="utf-8").splitlines()
            if ln.strip()
        ]
        target_aud_update_id = a_rows[0]["sampleId"]
        target_aud_tombstone_id = a_rows[1]["sampleId"]
        a_rows[0]["audioEventLabel"] = "hand_grinder"
        a_rows[0]["annotationRevision"] = 2
        a_rows[0]["annotationUpdatedAtIso"] = "2026-12-19T12:00:00Z"
        a_rows_kept = [r for r in a_rows if r["sampleId"] != target_aud_tombstone_id]
        (exp_new / "audio_clips.jsonl").write_text(
            "\n".join(json.dumps(r) for r in a_rows_kept) + "\n", encoding="utf-8"
        )

        tombstones = [
            {
                "modality": "visual",
                "sampleId": target_vis_tombstone_id,
                "sessionId": "s1",
                "status": "excluded",
                "revision": 2,
                "updatedAtIso": "2026-12-19T12:00:00Z",
            },
            {
                "modality": "audio",
                "sampleId": target_aud_tombstone_id,
                "sessionId": "s1",
                "status": "deleted",
                "revision": 2,
                "updatedAtIso": "2026-12-19T12:00:00Z",
            },
        ]
        (exp_new / "annotation_tombstones.jsonl").write_text(
            "\n".join(json.dumps(t) for t in tombstones) + "\n", encoding="utf-8"
        )

        z_old = zip_dir(exp_old, self.tmp / "z_old.zip")
        z_new = zip_dir(exp_new, self.tmp / "z_new.zip")

        # Merge in BOTH orders: [old, new] vs [new, old]
        m_ab_dir = self.tmp / "merged_ab"
        m_ba_dir = self.tmp / "merged_ba"
        res_ab = merge_training_exports([z_old, z_new], m_ab_dir, dataset_version="v-order")
        res_ba = merge_training_exports([z_new, z_old], m_ba_dir, dataset_version="v-order")

        # Verify order invariance across BOTH visual and audio!
        vis_ab = [
            (r["sampleId"], r["visualStateLabel"], r["annotationRevision"])
            for r in (json.loads(l) for l in (m_ab_dir / "visual_frames.jsonl").read_text().splitlines() if l)
        ]
        vis_ba = [
            (r["sampleId"], r["visualStateLabel"], r["annotationRevision"])
            for r in (json.loads(l) for l in (m_ba_dir / "visual_frames.jsonl").read_text().splitlines() if l)
        ]
        self.assertEqual(vis_ab, vis_ba)

        aud_ab = [
            (r["sampleId"], r["audioEventLabel"], r["annotationRevision"])
            for r in (json.loads(l) for l in (m_ab_dir / "audio_clips.jsonl").read_text().splitlines() if l)
        ]
        aud_ba = [
            (r["sampleId"], r["audioEventLabel"], r["annotationRevision"])
            for r in (json.loads(l) for l in (m_ba_dir / "audio_clips.jsonl").read_text().splitlines() if l)
        ]
        self.assertEqual(aud_ab, aud_ba)

        # Latest revision won & tombstones prevented resurrection
        vis_map = {sid: lbl for sid, lbl, _ in vis_ab}
        self.assertEqual(vis_map[target_vis_update_id], "dripper_only")
        self.assertNotIn(target_vis_tombstone_id, vis_map)

        aud_map = {sid: lbl for sid, lbl, _ in aud_ab}
        self.assertEqual(aud_map[target_aud_update_id], "hand_grinder")
        self.assertNotIn(target_aud_tombstone_id, aud_map)
        self.assertEqual(res_ab["conflicts"], [])
        self.assertEqual(res_ba["conflicts"], [])

        # Same content SHA-256 with DIFFERENT labels under different sampleIds -> conflict reported!
        exp_conflict = self.tmp / "exp_conflict"
        shutil.copytree(exp_old, exp_conflict)
        mc = json.loads((exp_conflict / "dataset_manifest.json").read_text(encoding="utf-8"))
        mc["exportId"] = "exp_conflict"
        (exp_conflict / "dataset_manifest.json").write_text(json.dumps(mc, indent=2), encoding="utf-8")
        vc_rows = [
            json.loads(l)
            for l in (exp_conflict / "visual_frames.jsonl").read_text().splitlines()
            if l.strip()
        ]
        vc_rows[0]["sampleId"] = "vis_different_id_same_image"
        vc_rows[0]["visualStateLabel"] = "pouring"
        (exp_conflict / "visual_frames.jsonl").write_text(
            "\n".join(json.dumps(r) for r in vc_rows) + "\n", encoding="utf-8"
        )
        merged_c = merge_training_exports(
            [exp_old, exp_conflict], self.tmp / "merged_conflict", dataset_version="v-conf"
        )
        self.assertTrue(
            any(c["type"] == "CONTENT_HASH_LABEL_CONFLICT" for c in merged_c["conflicts"]),
            msg=merged_c["conflicts"],
        )

    # ---------- §2: Granular License, Revocation & Modality Isolation ----------

    def test_license_per_export_revocation_and_modality_isolated_training_halt(self) -> None:
        # Export 1 commercial_ok, Export 2 research_only -> merged MUST NOT silently overwrite to commercial_ok!
        e_comm = create_complete_portable_export(
            self.tmp / "e_comm",
            "exp_comm",
            {"s1": "train", "s2": "val"},
            seed_offset=10,
            license_type="self-captured-commercial-ok",
        )
        e_res = create_complete_portable_export(
            self.tmp / "e_res",
            "exp_res",
            {"s3": "test"},
            seed_offset=2000,
            license_type="research_only",
        )
        merged_dir = self.tmp / "merged_lic"
        merged = merge_training_exports([e_comm, e_res], merged_dir, dataset_version="v-lic")
        self.assertEqual(len(merged["sourceLicenses"]), 2)
        audit_lic = validate_dataset_quality(merged_dir, mode="production_full")
        self.assertTrue(audit_lic["hasCriticalIssues"])
        self.assertTrue(
            any("RESEARCH_ONLY" in c or "COMMERCIAL" in c for c in audit_lic["criticalIssues"]),
            msg=audit_lic["criticalIssues"],
        )

        # License revocation via revoked_exports blocks training
        exp_rev = create_complete_portable_export(
            self.tmp / "exp_rev",
            "exp_to_revoke",
            {"s1": "train", "s2": "val", "s3": "test"},
        )
        with self.assertRaises(RuntimeError) as rev_ctx:
            check_training_preconditions(
                exp_rev, modality="audio", mode="production_full", revoked_exports={"exp_to_revoke"}
            )
        self.assertIn("REVOKED", str(rev_ctx.exception))

        # Modality Isolation (§2): Corrupt ONLY visual JPEG -> visual halts, clean audio PASSES!
        exp_iso = create_complete_portable_export(
            self.tmp / "exp_iso",
            "exp_iso",
            {"s1": "train", "s2": "val", "s3": "test"},
            seed_offset=3000,
        )
        v_lines = (exp_iso / "visual_frames.jsonl").read_text(encoding="utf-8").splitlines()
        first_v = json.loads(v_lines[0])
        (exp_iso / first_v["roiCropPath"]).write_bytes(b"CORRUPT_JPEG_BYTES")
        with self.assertRaises(RuntimeError) as vis_ctx:
            check_training_preconditions(exp_iso, modality="visual", mode="production_full")
        self.assertIn("visual", str(vis_ctx.exception))
        # Audio MUST still pass preconditions!
        aud_ok = check_training_preconditions(exp_iso, modality="audio", mode="production_full")
        self.assertEqual(aud_ok["audio"]["critical_issues"], [])

        # Shared violation (split leak across train & test) MUST halt BOTH visual AND audio!
        exp_leak = create_complete_portable_export(
            self.tmp / "exp_leak_iso",
            "exp_leak_iso",
            {"s1": "train", "s2": "val", "s3": "test"},
            seed_offset=4000,
        )
        # Inject session s1 into test split as well
        a_lines = (exp_leak / "audio_clips.jsonl").read_text(encoding="utf-8").splitlines()
        leaked_row = json.loads(a_lines[0])
        leaked_row["sampleId"] = "aud_leaked_s1_in_test"
        leaked_row["split"] = "test"
        a_lines.append(json.dumps(leaked_row))
        (exp_leak / "audio_clips.jsonl").write_text("\n".join(a_lines) + "\n", encoding="utf-8")
        for mod in ("visual", "audio"):
            with self.assertRaises(RuntimeError) as leak_ctx:
                check_training_preconditions(exp_leak, modality=mod, mode="production_full")
            self.assertIn("SPLIT_LEAK", str(leak_ctx.exception))

    # ---------- §6: Rich Metrics & 3-Tier Adoption Gate ----------

    def test_adoption_tiers_and_extended_quality_metrics(self) -> None:
        # Audio 8 classes with 3 test sessions each, perfect predictions
        y_true = []
        y_pred = []
        sids = []
        for idx in range(len(AUDIO_EVENT_CLASSES)):
            for s in range(3):
                y_true.append(idx)
                y_pred.append(idx)
                sids.append(f"sess_t_{s}")
        metrics = compute_classification_metrics(
            y_true,
            y_pred,
            AUDIO_EVENT_CLASSES,
            session_ids=sids,
            grind_boundary_pairs_ms=[(1000, 5000, 1100, 5150)],
            occluded_flags=[True] * 4 + [False] * (len(y_true) - 4),
            unknown_equipment_flags=[True] * 4 + [False] * (len(y_true) - 4),
        )
        self.assertTrue(metrics["all_classes_evaluated"])
        self.assertEqual(metrics["evaluation_scope"], "single_modality_classifier")
        self.assertEqual(metrics["grinder_false_positive_rate"], 0.0)
        self.assertEqual(metrics["ambient_false_positive_rate"], 0.0)
        self.assertEqual(metrics["classifier_discard_vs_pour_confusion_rate"], 0.0)
        self.assertIsNone(metrics["multimodal_process_rinse_vs_brew_misclassification_rate"])
        self.assertEqual(metrics["grind_boundary_error_ms"], 125.0)

        metrics["grind_interval_evaluation"] = {
            "status": "evaluated",
            "gt_count": 3,
            "pred_count": 3,
            "matched_count": 3,
            "missed_count": 0,
            "false_positive_count": 0,
            "interval_detection_rate": 1.0,
            "start_error_ms_mae": 100.0,
            "end_error_ms_mae": 150.0,
            "boundary_error_ms_mae": 125.0,
        }
        full_comp = {
            "sample_count": len(AUDIO_EVENT_CLASSES) * 3,
            "classes_covered": list(AUDIO_EVENT_CLASSES),
            "missing_classes": [],
            "all_classes_covered": True,
            "max_abs_diff": 0.0005,
            "mean_abs_diff": 0.0001,
            "classification_agreement_rate": 1.0,
        }

        g_exp = evaluate_adoption_gate(
            metrics, "audio_event", "experimental", 0.0005, tf_vs_tflite_comparison=full_comp
        )
        self.assertTrue(g_exp["passed"])
        self.assertFalse(g_exp["deployableToProduction"])  # experimental is NEVER prod-deployable

        g_pk = evaluate_adoption_gate(
            metrics, "audio_event", "personal_kitchen", 0.0005, tf_vs_tflite_comparison=full_comp
        )
        self.assertTrue(g_pk["passed"], msg=g_pk)
        self.assertTrue(g_pk["deployableToProduction"])

        # Only 3 sessions/class -> fails public_release (requires >= 5 sessions/class)
        g_pub = evaluate_adoption_gate(
            metrics, "audio_event", "public_release", 0.0005, tf_vs_tflite_comparison=full_comp
        )
        self.assertFalse(g_pub["passed"])
        self.assertTrue(any("CLASS_TEST_SESSIONS_SHORTAGE" in r for r in g_pub["reasons"]))

        # NaN metric rejected immediately
        bad_metrics = {**metrics, "macro_f1_all_classes": float("nan")}
        g_nan = evaluate_adoption_gate(
            bad_metrics, "audio_event", "personal_kitchen", 0.0005, tf_vs_tflite_comparison=full_comp
        )
        self.assertFalse(g_nan["passed"])
        self.assertTrue(any("MISSING_OR_INVALID_METRIC" in r for r in g_nan["reasons"]))

    # ---------- §5: Deployment Validation, Dry-Run, Duplicate Conflict & Rollback ----------

    def _make_staging_repo_and_valid_runs(self):
        stage = self.tmp / "staged_repo"
        ios_models = stage / "ios" / "CoffeeVideoMemo" / "Models"
        and_assets = stage / "android" / "app" / "src" / "main" / "assets"
        pbx_dir = stage / "ios" / "CoffeeVideoMemo.xcodeproj"
        ios_models.mkdir(parents=True)
        and_assets.mkdir(parents=True)
        pbx_dir.mkdir(parents=True)

        for existing in ("mill_classifier.tflite", "dripper_classifier.tflite"):
            shutil.copy2(REPO_ROOT / "ios/CoffeeVideoMemo/Models" / existing, ios_models / existing)
            shutil.copy2(REPO_ROOT / "android/app/src/main/assets" / existing, and_assets / existing)
        shutil.copy2(
            REPO_ROOT / "ios/CoffeeVideoMemo.xcodeproj/project.pbxproj",
            pbx_dir / "project.pbxproj",
        )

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
                    "tf_vs_tflite_comparison": {
                        "sample_count": 27,
                        "classes_covered": list(DRIPPER_VISUAL_STATES),
                        "missing_classes": [],
                        "all_classes_covered": True,
                        "max_abs_diff": 0.0004,
                        "mean_abs_diff": 0.0001,
                        "classification_agreement_rate": 1.0,
                    },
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
                    "evaluation_scope": "single_modality_classifier",
                    "accuracy": 0.88,
                    "macro_f1": 0.86,
                    "macro_f1_all_classes": 0.86,
                    "min_per_class_f1": 0.82,
                    "all_classes_evaluated": True,
                    "unevaluated_classes": [],
                    "classifier_paper_vs_grounds_confusion_rate": 0.02,
                    "per_class": {
                        c: {"support": 3, "f1": 0.86, "test_sessions": 2}
                        for c in DRIPPER_VISUAL_STATES
                    },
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
                    "tf_vs_tflite_comparison": {
                        "sample_count": 24,
                        "classes_covered": list(AUDIO_EVENT_CLASSES),
                        "missing_classes": [],
                        "all_classes_covered": True,
                        "max_abs_diff": 0.0002,
                        "mean_abs_diff": 0.00005,
                        "classification_agreement_rate": 1.0,
                    },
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
                    "evaluation_scope": "single_modality_classifier",
                    "accuracy": 0.85,
                    "macro_f1": 0.84,
                    "macro_f1_all_classes": 0.84,
                    "min_per_class_f1": 0.80,
                    "all_classes_evaluated": True,
                    "unevaluated_classes": [],
                    "grinder_false_positive_rate": 0.02,
                    "ambient_false_positive_rate": 0.03,
                    "classifier_discard_vs_pour_confusion_rate": 0.02,
                    "grind_boundary_error_ms": 220.0,
                    "grind_interval_evaluation": {
                        "status": "evaluated",
                        "gt_count": 4,
                        "pred_count": 4,
                        "matched_count": 4,
                        "missed_count": 0,
                        "false_positive_count": 0,
                        "interval_detection_rate": 1.0,
                        "start_error_ms_mae": 200.0,
                        "end_error_ms_mae": 240.0,
                        "boundary_error_ms_mae": 220.0,
                    },
                    "per_class": {
                        c: {"support": 3, "f1": 0.84, "test_sessions": 2}
                        for c in AUDIO_EVENT_CLASSES
                    },
                }
            ),
            encoding="utf-8",
        )
        return stage, vis_run, aud_run

    def test_deploy_safety_dry_run_rejections_and_full_rollback_on_mid_deploy_failure(self) -> None:
        stage, vis_run, aud_run = self._make_staging_repo_and_valid_runs()
        ios_models = stage / "ios/CoffeeVideoMemo/Models"
        and_assets = stage / "android/app/src/main/assets"
        pbx_path = stage / "ios/CoffeeVideoMemo.xcodeproj/project.pbxproj"

        pbx_before = pbx_path.read_text(encoding="utf-8")
        mill_before = sha256_file(ios_models / "mill_classifier.tflite")
        drip_before = sha256_file(ios_models / "dripper_classifier.tflite")

        # 1. Dry-run checks writability & pbxproj without writing any file
        dry = deploy_runs([vis_run, aud_run], repo_root=stage, dry_run=True)
        self.assertFalse(dry["deployed"])
        self.assertEqual(dry["errors"], [])
        self.assertTrue(dry["targetChecks"]["pbxprojRegistrable"])
        self.assertTrue(dry["rebuildRequired"]["ios"])
        self.assertFalse((ios_models / "dripper_state_classifier.tflite").exists())
        self.assertEqual(pbx_path.read_text(encoding="utf-8"), pbx_before)

        # 2. Mid-deploy failure AFTER iOS copy and AFTER manifest write -> FULL ROLLBACK!
        for fail_step in ("after_ios_copy", "after_manifest_write"):
            rb = deploy_runs(
                [vis_run, aud_run],
                repo_root=stage,
                _inject_failure_after_step=fail_step,
            )
            self.assertFalse(rb["deployed"])
            self.assertTrue(rb["rolledBack"])
            self.assertFalse((ios_models / "dripper_state_classifier.tflite").exists())
            self.assertFalse((and_assets / "dripper_state_classifier.tflite").exists())
            self.assertFalse((ios_models / "model_manifest.json").exists())
            self.assertEqual(pbx_path.read_text(encoding="utf-8"), pbx_before)
            self.assertEqual(sha256_file(ios_models / "mill_classifier.tflite"), mill_before)
            self.assertEqual(sha256_file(ios_models / "dripper_classifier.tflite"), drip_before)

        # 3. Actual deploy succeeds & preserves existing equipment models
        dep = deploy_runs([vis_run, aud_run], repo_root=stage, adoption_tier="personal_kitchen")
        self.assertTrue(dep["deployed"], msg=dep)
        self.assertTrue(dep["rebuildRequired"]["ios"])
        self.assertTrue(dep["rebuildRequired"]["android"])
        self.assertEqual(
            sha256_file(ios_models / "model_manifest.json"),
            sha256_file(and_assets / "model_manifest.json"),
        )
        self.assertEqual(sha256_file(ios_models / "mill_classifier.tflite"), mill_before)

        # 4. Reject NaN metrics, missing tf_vs_tflite_diff, extra input tensor, duplicate model_id conflict
        bad_nan = self.tmp / "runs" / "bad_nan"
        shutil.copytree(vis_run, bad_nan)
        (bad_nan / "metrics.json").write_text(
            (bad_nan / "metrics.json").read_text().replace("0.86", "NaN", 1), encoding="utf-8"
        )
        v_nan = validate_training_run(bad_nan)
        self.assertFalse(v_nan["valid"])
        self.assertTrue(any("NON_FINITE_METRIC" in e for e in v_nan["errors"]))

        bad_nodiff = self.tmp / "runs" / "bad_nodiff"
        shutil.copytree(vis_run, bad_nodiff)
        m_nd = json.loads((bad_nodiff / "run_manifest.json").read_text())
        del m_nd["tf_vs_tflite_max_abs_diff"]
        m_nd.pop("tf_vs_tflite_comparison", None)
        (bad_nodiff / "run_manifest.json").write_text(json.dumps(m_nd), encoding="utf-8")
        v_nd = validate_training_run(bad_nodiff)
        self.assertFalse(v_nd["valid"])
        self.assertTrue(any("MISSING_TF_VS_TFLITE_DIFF" in e for e in v_nd["errors"]))

        bad_2in = self.tmp / "runs" / "bad_2in"
        shutil.copytree(vis_run, bad_2in)
        t2 = bad_2in / "dripper_state_classifier.tflite"
        t2.write_bytes(build_test_only_tflite_flatbuffer([1, 224, 224, 3], [1, 9], extra_input=True))
        m2 = json.loads((bad_2in / "run_manifest.json").read_text())
        m2["model_sha256"] = sha256_file(t2)
        (bad_2in / "run_manifest.json").write_text(json.dumps(m2), encoding="utf-8")
        v_2in = validate_training_run(bad_2in)
        self.assertFalse(v_2in["valid"])
        self.assertTrue(any("INPUT_TENSOR_COUNT_MISMATCH" in e for e in v_2in["errors"]))

        # Duplicate model_id with different file content rejected
        vis_run2 = self.tmp / "runs" / "vis_run2"
        shutil.copytree(vis_run, vis_run2)
        # Slightly alter bytes at end so SHA differs while FlatBuffer remains valid
        vt2 = vis_run2 / "dripper_state_classifier.tflite"
        vt2.write_bytes(vt2.read_bytes() + b"\x00\x00\x00\x00")
        m_v2 = json.loads((vis_run2 / "run_manifest.json").read_text())
        m_v2["model_sha256"] = sha256_file(vt2)
        (vis_run2 / "run_manifest.json").write_text(json.dumps(m_v2), encoding="utf-8")
        dup_res = deploy_runs([vis_run, vis_run2], repo_root=stage)
        self.assertFalse(dup_res["deployed"])
        self.assertTrue(any("DUPLICATE_MODEL_ID_CONFLICT" in e for e in dup_res["errors"]))

    # ---------- §7: Colab Pipeline Distinct Exit Statuses & End-to-End Test-Only Pipeline ----------

    def test_colab_pipeline_distinguishes_all_exit_statuses_and_notebook_valid(self) -> None:
        nb_path = REPO_ROOT / "ml/CoffeeVideoMemo_StateAndAudio_Colab.ipynb"
        nb = json.loads(nb_path.read_text(encoding="utf-8"))
        self.assertEqual(nb["nbformat"], 4)
        src_joined = "\n".join("".join(c.get("source", [])) for c in nb["cells"])
        self.assertIn("USER_UPLOAD_CONSENT = False", src_joined)
        self.assertIn("pipelineStatus", src_joined)
        self.assertIn("hasDeployableArtifacts", src_joined)

        exp = create_complete_portable_export(
            self.tmp / "colab_e1",
            "colab_e1",
            {"cs1": "train", "cs2": "val", "cs3": "test"},
        )

        def _ok_trainer(**kwargs):
            rd = kwargs["run_dir"]
            rd.mkdir(parents=True, exist_ok=True)
            (rd / "run_manifest.json").write_text("{}", encoding="utf-8")
            return {"adoption_gate": {"passed": True, "deployableToProduction": True, "reasons": []}}

        def _gate_fail_trainer(**kwargs):
            rd = kwargs["run_dir"]
            rd.mkdir(parents=True, exist_ok=True)
            return {
                "adoption_gate": {
                    "passed": False,
                    "deployableToProduction": False,
                    "reasons": ["MACRO_F1_BELOW_TIER"],
                }
            }

        def _insuff_trainer(**kwargs):
            raise RuntimeError("INSUFFICIENT_DATA: not enough samples")

        def _crash_trainer(**kwargs):
            raise RuntimeError("CUDA_OOM_SIMULATED")

        # 1. all_succeeded (exit 0, hasDeployableArtifacts=True in real mode, False in test_only_pipeline)
        r_all = run_pipeline(
            inputs=[exp],
            tasks="both",
            dataset_version="ds-all",
            mode="production_full",
            epochs=1,
            batch_size=8,
            work_dir=self.tmp / "w_all",
            runs_dir=self.tmp / "r_all",
            out_zip=self.tmp / "z_all.zip",
            env="test",
            _visual_trainer=_ok_trainer,
            _audio_trainer=_ok_trainer,
        )
        self.assertEqual(r_all["pipelineStatus"], "all_succeeded")
        self.assertEqual(r_all["exitCode"], PIPELINE_EXIT_CODES["all_succeeded"])
        self.assertTrue(r_all["hasDeployableArtifacts"])

        # 2. partial_success (exit 10 != 0! Never conflated with all_succeeded!)
        r_part = run_pipeline(
            inputs=[exp],
            tasks="both",
            dataset_version="ds-part",
            mode="production_full",
            epochs=1,
            batch_size=8,
            work_dir=self.tmp / "w_part",
            runs_dir=self.tmp / "r_part",
            out_zip=self.tmp / "z_part.zip",
            env="test",
            _visual_trainer=_insuff_trainer,
            _audio_trainer=_ok_trainer,
        )
        self.assertEqual(r_part["pipelineStatus"], "partial_success")
        self.assertEqual(r_part["exitCode"], PIPELINE_EXIT_CODES["partial_success"])
        self.assertTrue(r_part["hasDeployableArtifacts"])
        self.assertEqual(r_part["taskResults"]["visual_state"]["status"], "skipped_insufficient_data")
        self.assertEqual(r_part["taskResults"]["audio_event"]["status"], "succeeded")

        # 3. skipped_insufficient_data (exit 20)
        r_skip = run_pipeline(
            inputs=[exp],
            tasks="both",
            dataset_version="ds-skip",
            mode="production_full",
            epochs=1,
            batch_size=8,
            work_dir=self.tmp / "w_skip",
            runs_dir=self.tmp / "r_skip",
            out_zip=self.tmp / "z_skip.zip",
            env="test",
            _visual_trainer=_insuff_trainer,
            _audio_trainer=_insuff_trainer,
        )
        self.assertEqual(r_skip["pipelineStatus"], "skipped_insufficient_data")
        self.assertEqual(r_skip["exitCode"], PIPELINE_EXIT_CODES["skipped_insufficient_data"])
        self.assertFalse(r_skip["hasDeployableArtifacts"])

        # 4. evaluation_gate_failed (exit 21)
        r_gate = run_pipeline(
            inputs=[exp],
            tasks="visual",
            dataset_version="ds-gate",
            mode="production_full",
            epochs=1,
            batch_size=8,
            work_dir=self.tmp / "w_gate",
            runs_dir=self.tmp / "r_gate",
            out_zip=self.tmp / "z_gate.zip",
            env="test",
            _visual_trainer=_gate_fail_trainer,
        )
        self.assertEqual(r_gate["pipelineStatus"], "evaluation_gate_failed")
        self.assertEqual(r_gate["exitCode"], PIPELINE_EXIT_CODES["evaluation_gate_failed"])
        self.assertFalse(r_gate["hasDeployableArtifacts"])

        # 5. training_failed (exit 22)
        r_fail = run_pipeline(
            inputs=[exp],
            tasks="audio",
            dataset_version="ds-fail",
            mode="production_full",
            epochs=1,
            batch_size=8,
            work_dir=self.tmp / "w_fail",
            runs_dir=self.tmp / "r_fail",
            out_zip=self.tmp / "z_fail.zip",
            env="test",
            _audio_trainer=_crash_trainer,
        )
        self.assertEqual(r_fail["pipelineStatus"], "training_failed")
        self.assertEqual(r_fail["exitCode"], PIPELINE_EXIT_CODES["training_failed"])
        self.assertFalse(r_fail["hasDeployableArtifacts"])

        # 6. test_only_pipeline flag marks pipelineType & never marks artifacts production-deployable
        r_test_only = run_pipeline(
            inputs=[exp],
            tasks="both",
            dataset_version="ds-test-only",
            mode="production_full",
            epochs=1,
            batch_size=8,
            work_dir=self.tmp / "w_to",
            runs_dir=self.tmp / "r_to",
            out_zip=self.tmp / "z_to.zip",
            env="test",
            test_only_pipeline=True,
            _visual_trainer=_ok_trainer,
            _audio_trainer=_ok_trainer,
        )
        self.assertEqual(r_test_only["pipelineType"], "test_only_pipeline")
        self.assertFalse(r_test_only["hasDeployableArtifacts"])

    # ---------- 第7回レビュー §1: グラインド区間再構築・評価＆必須指標未取得時の fail-closed ゲート ----------

    def test_review7_grind_interval_reconstruction_and_fail_closed_gate(self) -> None:
        win_preds = [
            # Session s1: 2 consecutive overlapping windows -> merged [1000, 2440]
            {"sessionId": "s1", "startMs": 1000, "endMs": 1960, "eventClass": "electric_grinder", "confidence": 0.90},
            {"sessionId": "s1", "startMs": 1480, "endMs": 2440, "eventClass": "electric_grinder", "confidence": 0.85},
            # Low confidence window must be ignored
            {"sessionId": "s1", "startMs": 5000, "endMs": 5960, "eventClass": "electric_grinder", "confidence": 0.30},
            # False positive window in s1 (no GT at 9000..9960)
            {"sessionId": "s1", "startMs": 9000, "endMs": 9960, "eventClass": "hand_grinder", "confidence": 0.80},
            # Ambient noise ignored
            {"sessionId": "s1", "startMs": 12000, "endMs": 12960, "eventClass": "ambient_noise", "confidence": 0.99},
        ]
        pred_intervals = reconstruct_audio_event_intervals(
            win_preds, target_classes={"electric_grinder", "hand_grinder"}
        )
        self.assertEqual(len(pred_intervals), 2)
        self.assertEqual((pred_intervals[0]["startMs"], pred_intervals[0]["endMs"]), (1000, 2440))

        gt_intervals = [
            {"sessionId": "s1", "eventClass": "electric_grinder", "startMs": 900, "endMs": 2640},
            {"sessionId": "s2", "eventClass": "hand_grinder", "startMs": 3000, "endMs": 6000},  # missed!
        ]
        ev = evaluate_grind_intervals(gt_intervals, pred_intervals)
        self.assertEqual(ev["status"], "evaluated")
        self.assertEqual(ev["matched_count"], 1)
        self.assertEqual(ev["missed_count"], 1)
        self.assertEqual(ev["false_positive_count"], 1)
        self.assertEqual(ev["interval_detection_rate"], 0.5)
        self.assertEqual(ev["start_error_ms_mae"], 100.0)
        self.assertEqual(ev["end_error_ms_mae"], 200.0)
        self.assertEqual(ev["boundary_error_ms_mae"], 150.0)

        # Empty GT -> explicitly unevaluable (never fakes 0ms!)
        ev_empty = evaluate_grind_intervals([], pred_intervals)
        self.assertEqual(ev_empty["status"], "unevaluable")
        self.assertIsNone(ev_empty["boundary_error_ms_mae"])

        # Fail-closed gate: missing grind_boundary_error_ms / grind_interval_evaluation MUST FAIL personal_kitchen!
        incomplete_metrics = {
            "accuracy": 0.95,
            "macro_f1_all_classes": 0.95,
            "min_per_class_f1": 0.90,
            "all_classes_evaluated": True,
            "unevaluated_classes": [],
            "grinder_false_positive_rate": 0.01,
            "ambient_false_positive_rate": 0.01,
            "classifier_discard_vs_pour_confusion_rate": 0.01,
            "grind_boundary_error_ms": None,
            "per_class": {c: {"support": 3, "f1": 0.95, "test_sessions": 2} for c in AUDIO_EVENT_CLASSES},
        }
        g_missing = evaluate_adoption_gate(
            incomplete_metrics,
            task="audio_event",
            tier="personal_kitchen",
            tf_vs_tflite_max_abs_diff=0.0002,
            tf_vs_tflite_comparison={
                "sample_count": 24,
                "all_classes_covered": True,
                "max_abs_diff": 0.0002,
                "mean_abs_diff": 0.0001,
                "classification_agreement_rate": 1.0,
            },
        )
        self.assertFalse(g_missing["passed"])
        self.assertTrue(any("MISSING_MANDATORY_METRIC:grind_boundary_error_ms" in r for r in g_missing["reasons"]))

    # ---------- 第7回レビュー §2: デプロイ許可リスト・既定 personal_kitchen ゲート・全クラス TF/TFLite 比較 ----------

    def test_review7_deploy_allowlist_mandatory_tier_and_full_tflite_comparison(self) -> None:
        stage, vis_run, aud_run = self._make_staging_repo_and_valid_runs()

        # 1. Non-allowlisted custom license MUST be rejected (even though not in old denylist)
        bad_lic = self.tmp / "runs" / "bad_custom_lic"
        shutil.copytree(vis_run, bad_lic)
        m = json.loads((bad_lic / "run_manifest.json").read_text(encoding="utf-8"))
        m["license_info"] = {"consentConfirmed": True, "licenseType": "cc-by-nc-custom"}
        (bad_lic / "run_manifest.json").write_text(json.dumps(m), encoding="utf-8")
        v_lic = validate_training_run(bad_lic)
        self.assertFalse(v_lic["valid"])
        self.assertTrue(any("DATASET_LICENSE_NOT_ALLOWED" in e for e in v_lic["errors"]))

        # 2. adoption_tier='experimental' MUST be rejected for production deployment
        v_exp = validate_training_run(vis_run, adoption_tier="experimental")
        self.assertFalse(v_exp["valid"])
        self.assertTrue(any("INVALID_OR_UNDEPLOYABLE_ADOPTION_TIER" in e for e in v_exp["errors"]))

        # 3. Default adoption_tier='personal_kitchen' cannot be bypassed — missing tf_vs_tflite_comparison fails!
        bad_comp = self.tmp / "runs" / "bad_no_full_comp"
        shutil.copytree(vis_run, bad_comp)
        mc = json.loads((bad_comp / "run_manifest.json").read_text(encoding="utf-8"))
        del mc["tf_vs_tflite_comparison"]
        (bad_comp / "run_manifest.json").write_text(json.dumps(mc), encoding="utf-8")
        v_comp = validate_training_run(bad_comp)
        self.assertFalse(v_comp["valid"])
        self.assertTrue(any("MISSING_FULL_TEST_TF_VS_TFLITE_COMPARISON" in e for e in v_comp["errors"]))

        # 4. Partial-class TF/TFLite comparison rejected
        bad_partial = self.tmp / "runs" / "bad_partial_comp"
        shutil.copytree(aud_run, bad_partial)
        mp = json.loads((bad_partial / "run_manifest.json").read_text(encoding="utf-8"))
        mp["tf_vs_tflite_comparison"]["all_classes_covered"] = False
        (bad_partial / "run_manifest.json").write_text(json.dumps(mp), encoding="utf-8")
        v_part = validate_training_run(bad_partial)
        self.assertFalse(v_part["valid"])
        self.assertTrue(any("NOT_ALL_CLASSES_COVERED" in e for e in v_part["errors"]))

        # 5. Default deploy_runs(repo_root=stage) without specifying adoption_tier enforces personal_kitchen cleanly
        ok_dry = deploy_runs([vis_run, aud_run], repo_root=stage, dry_run=True)
        self.assertEqual(ok_dry["errors"], [])

    # ---------- 第7回レビュー §1: マルチモーダル工程認識＆抽出数値 評価スクリプト ----------

    def test_review7_multimodal_brew_session_evaluator(self) -> None:
        # 1. No real data -> explicit unevaluable
        empty_eval = evaluate_multimodal_sessions([])
        self.assertEqual(empty_eval["evaluation_scope"], "multimodal_process_recognition")
        self.assertEqual(empty_eval["status"], "unevaluable")
        self.assertIsNone(empty_eval["rinse_vs_brew_process_evaluation"]["misclassification_rate"])

        # 2. Predicted vs GT BrewSession with 1 rinse (misclassified as bloom_pour) + 2 brew pours (correct)
        gt_sess = {
            "sessionId": "eval_s1",
            "processEvents": [
                {"eventType": "grinding", "startMs": 2000, "endMs": 10000},
                {"eventType": "paper_rinse", "startMs": 12000, "endMs": 20000},
                {"eventType": "bloom_pour", "startMs": 30000, "endMs": 40000},
                {"eventType": "brew_pour", "startMs": 60000, "endMs": 80000},
            ],
            "brewSummary": {
                "coffeeBeansGrams": 15.0,
                "rinseWaterGrams": 120.0,
                "totalBrewWaterGrams": 250.0,
                "totalBrewTimeMs": 150000,
                "pourCount": 2,
            },
        }
        pred_sess = {
            "sessionId": "eval_s1",
            "processEvents": [
                {"eventType": "grinding", "startMs": 2200, "endMs": 9700},
                {"eventType": "bloom_pour", "startMs": 12500, "endMs": 19500},  # rinse misclassified as brew!
                {"eventType": "bloom_pour", "startMs": 30000, "endMs": 40000},
                {"eventType": "brew_pour", "startMs": 60000, "endMs": 80000},
            ],
            "brewSummary": {
                "coffeeBeansGrams": 15.2,
                "rinseWaterGrams": 0.0,
                "totalBrewWaterGrams": 370.0,
                "totalBrewTimeMs": 152000,
                "pourCount": 3,
            },
        }
        res = evaluate_multimodal_sessions([(pred_sess, gt_sess)])
        self.assertEqual(res["status"], "evaluated")
        rb = res["rinse_vs_brew_process_evaluation"]
        self.assertEqual(rb["rinse_misclassified_as_brew"], 1)
        self.assertEqual(rb["brew_misclassified_as_rinse"], 0)
        self.assertAlmostEqual(rb["misclassification_rate"], 1 / 3, places=3)
        self.assertEqual(res["grind_interval_evaluation"]["start_error_ms_mae"], 200.0)
        self.assertEqual(res["grind_interval_evaluation"]["end_error_ms_mae"], 300.0)
        self.assertEqual(res["brew_metrics_evaluation"]["beans_weight_g"]["mae"], 0.2)
        self.assertEqual(res["brew_metrics_evaluation"]["rinse_water_g"]["mae"], 120.0)
        self.assertEqual(res["brew_metrics_evaluation"]["brew_water_g"]["mae"], 120.0)
        self.assertEqual(res["brew_metrics_evaluation"]["brew_time_ms"]["mae"], 2000.0)
        self.assertEqual(res["brew_metrics_evaluation"]["pour_count"]["exact_match_rate"], 0.0)

    # ---------- 第7回レビュー §3: verify_logmel_parity.py --require-platforms 失敗検証 ----------

    def test_review7_logmel_parity_required_platforms_and_report_output(self) -> None:
        report_path = self.tmp / "logmel_report.json"
        res_ok = subprocess.run(
            [
                sys.executable,
                str(REPO_ROOT / "scripts/verify_logmel_parity.py"),
                "--require-platforms",
                "python_reference",
                "--report-out",
                str(report_path),
            ],
            capture_output=True,
            text=True,
        )
        self.assertEqual(res_ok.returncode, 0, msg=res_ok.stderr + res_ok.stdout)
        self.assertTrue(report_path.exists())
        rep = json.loads(report_path.read_text(encoding="utf-8"))
        self.assertIn("tensorflow_training_fn", rep["platformNumericalSummaries"])
        self.assertIn("swift_ios_core", rep["platformNumericalSummaries"])
        self.assertIn("kotlin_android_extractor", rep["platformNumericalSummaries"])

        # If a platform is SKIPPED (e.g., tensorflow_training_fn when TF absent), requiring it MUST fail!
        if rep["platforms"]["tensorflow_training_fn"]["status"] == "SKIPPED":
            res_fail = subprocess.run(
                [
                    sys.executable,
                    str(REPO_ROOT / "scripts/verify_logmel_parity.py"),
                    "--require-platforms",
                    "python_reference",
                    "tensorflow_training_fn",
                ],
                capture_output=True,
                text=True,
            )
            self.assertEqual(res_fail.returncode, 1)
            fail_rep = json.loads(res_fail.stdout)
            self.assertEqual(fail_rep["overallStatus"], "FAILED")
            self.assertIn("tensorflow_training_fn", fail_rep["missingRequiredPlatforms"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
