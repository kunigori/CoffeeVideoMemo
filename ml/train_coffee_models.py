#!/usr/bin/env python3
"""
CoffeeVideoMemo — 状態認識（9状態）・音響イベント（8クラス）品質検証＆転移学習スクリプト（Colab / ローカル対応）

第4回レビュー §1・§3・§4・§5 準拠:
1. ポータビリティ（§1）:
   - `visual_frames.jsonl` / `audio_clips.jsonl` 内の相対パスを `export_dir` 基準で解決。
   - 旧形式（v1.0.0 端末固有絶対パス）も `frames/`・`audio/` 以下へ自動マイグレーション解決。
2. 品質管理ゲート（§3）:
   - 同一 `sessionId` の Train / Val / Test 混在ゼロを検証。
   - `sampleId` 重複・ファイル不在・未確定候補ラベル・クラス不足・少数セッションの空分割を学習前に一覧報告。
   - クラス別×分割別のサンプル数・セッション数を出力。
3. 画像前処理統一（§4）:
   - MobileNetV3Small で `include_preprocessing=False` を明示指定し二重正規化を完全解消。
   - 学習・TF推論・TFLite変換・iOS・Android で「表示向き正規化 -> 正規化ROI -> 224x224 Bilinear RGB -> (pixel-127.5)/127.5 Float32」を完全統一。
4. 音響入力仕様統一（§5）:
   - 採用オンデバイス形式: `log_mel_64_window_v1`（16kHz mono PCM, 0.96s窓/0.48sホップ, STFT 400/160/512, 64-bin Mel 80-7600Hz, `log(mel + 1e-6)`, 入力 `[1, 96, 64, 1]`）。
   - 長時間音声クリップの最初の1秒だけでなく、全区間を 0.96s/0.48s 重複窓へ分割して学習・推論。
   - YAMNet 利用時は埋め込み抽出部と分類ヘッドを単一オンデバイス TFLite グラフへ結合する `yamnet_end2end` 方式のみを許可（埋め込み専用ヘッド単体出力を禁止）。
   - 会話・音楽・換気扇・ケトル・その他生活音（負例）の誤検出率（FPR）を評価指標に含める。
"""

import argparse
import datetime
import hashlib
import json
import math
import os
import platform
import shutil
import struct
import subprocess
import sys
import tempfile
import wave
import zipfile
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple

COMMERCIAL_OK_LICENSE_TYPES = frozenset(
    {"self-captured-commercial-ok", "licensed-partner-dataset", "commercial_ok"}
)
RESEARCH_ONLY_LICENSE_TYPES = frozenset(
    {"self-captured-research-only", "research_only", "research-only", "non-commercial"}
)

# 第6〜7回レビュー: 採用ティア別の品質基準（少数データ基準を一般公開品質と混同しない・必須評価値未取得時は通過不可）
ADOPTION_TIER_THRESHOLDS: Dict[str, Dict[str, Any]] = {
    "experimental": {
        "require_all_classes": False,
        "require_mandatory_metrics": False,
        "min_macro_f1": 0.0,
        "min_per_class_f1": 0.0,
        "min_test_sessions_per_class": 0,
        "max_grinder_fpr": 1.0,
        "max_ambient_fpr": 1.0,
        "max_rinse_brew_confusion": 1.0,
        "max_grind_boundary_error_ms": 10000.0,
        "min_grind_interval_detection_rate": 0.0,
        "max_tf_tflite_diff": 0.05,
        "max_tf_tflite_mean_diff": 0.02,
        "min_tf_tflite_agreement_rate": 0.0,
        "deployable_to_production": False,
    },
    "personal_kitchen": {
        "require_all_classes": True,
        "require_mandatory_metrics": True,
        "min_macro_f1": 0.70,
        "min_per_class_f1": 0.55,
        "min_test_sessions_per_class": 1,
        "max_grinder_fpr": 0.12,
        "max_ambient_fpr": 0.12,
        "max_rinse_brew_confusion": 0.10,
        "max_grind_boundary_error_ms": 1500.0,
        "min_grind_interval_detection_rate": 0.75,
        "max_tf_tflite_diff": 0.01,
        "max_tf_tflite_mean_diff": 0.005,
        "min_tf_tflite_agreement_rate": 0.98,
        "deployable_to_production": True,
    },
    "public_release": {
        "require_all_classes": True,
        "require_mandatory_metrics": True,
        "min_macro_f1": 0.85,
        "min_per_class_f1": 0.75,
        "min_test_sessions_per_class": 5,
        "max_grinder_fpr": 0.03,
        "max_ambient_fpr": 0.03,
        "max_rinse_brew_confusion": 0.02,
        "max_grind_boundary_error_ms": 800.0,
        "min_grind_interval_detection_rate": 0.90,
        "min_occlusion_recall": 0.75,
        "min_unknown_equipment_recall": 0.75,
        "max_tf_tflite_diff": 0.005,
        "max_tf_tflite_mean_diff": 0.002,
        "min_tf_tflite_agreement_rate": 0.99,
        "deployable_to_production": True,
    },
}

LABEL_SCHEMA_VERSION_VISUAL = "dripper-visual-state-9cls-v1"
LABEL_SCHEMA_VERSION_AUDIO = "coffee-audio-event-8cls-v1"
PREPROCESSING_VERSION_VISUAL = "visual-rgb-bilinear-224-norm-v1"
PREPROCESSING_VERSION_AUDIO = "log-mel-64-16khz-096s-periodic-hann-v1"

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

SPLITS = ("train", "val", "test")

# 統一音響窓パラメータ（iOS MediaAnalysisCore.swift / Android MediaAnalysisModule.kt と厳密一致）
AUDIO_SAMPLE_RATE = 16000
AUDIO_WINDOW_SAMPLES = 15360  # 0.96s -> 96 STFT frames (frame_step=160)
AUDIO_HOP_SAMPLES = 7680      # 0.48s (50% overlap)
AUDIO_STFT_FRAME_LENGTH = 400
AUDIO_STFT_FRAME_STEP = 160
AUDIO_STFT_FFT_LENGTH = 512
AUDIO_NUM_MEL_BINS = 64
AUDIO_MEL_LOWER_HZ = 80.0
AUDIO_MEL_UPPER_HZ = 7600.0


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def load_jsonl(path: Path) -> List[Dict[str, Any]]:
    rows: List[Dict[str, Any]] = []
    if not path.exists():
        return rows
    with path.open("r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if line:
                rows.append(json.loads(line))
    return rows


def resolve_portable_path(
    export_dir: Path, raw_path: Optional[str], default_subdir: str
) -> Tuple[Optional[Path], bool, Optional[str]]:
    """
    相対パスを export_dir 基準で解決する。
    - `..` によるパストラバーサルや export_dir 外へのシンボリックリンク脱出を厳格拒否する（第5回レビュー §7）。
    - 旧形式（v1.0.0 端末絶対パス）の場合は frames/ または audio/ 以下を抽出してフォールバック解決し、
      migrated=True を返す（別端末・別ディレクトリへコピー後も学習可能）。
    """
    if not raw_path or not isinstance(raw_path, str):
        return None, False, None
    cleaned = raw_path.strip().replace("\\", "/")
    if cleaned.startswith("file://"):
        cleaned = cleaned[len("file://") :]

    export_root_resolved = export_dir.resolve()

    def _safe_join(rel: str) -> Tuple[Optional[Path], Optional[str]]:
        parts = [p for p in rel.split("/") if p not in ("", ".")]
        if any(p == ".." for p in parts):
            return None, f"PATH_ESCAPE:{raw_path}"
        candidate = export_dir.joinpath(*parts)
        try:
            resolved = candidate.resolve()
        except OSError:
            return None, f"PATH_UNRESOLVABLE:{raw_path}"
        if not resolved.is_relative_to(export_root_resolved):
            return None, f"PATH_ESCAPE:{raw_path}"
        return candidate, None

    # ポータブル相対パス（推奨形式）
    if not cleaned.startswith("/") and "://" not in cleaned:
        cand, err = _safe_join(cleaned)
        return cand, False, err

    # 旧形式（絶対パス）の安全な相対マイグレーション解決
    for marker in ("/frames/", "/audio/"):
        idx = cleaned.rfind(marker)
        if idx >= 0:
            rel = cleaned[idx + 1 :]
            cand, err = _safe_join(rel)
            return cand, True, err
    basename = os.path.basename(cleaned)
    if basename:
        cand, err = _safe_join(f"{default_subdir}/{basename}")
        return cand, True, err
    return None, False, None


def _parse_jpeg_structure(data: bytes) -> Tuple[bool, Optional[str], Tuple[int, int]]:
    """
    JPEG バイナリ構造を走査し、SOI・SOF0/1/2（実ピクセル幅高さ）・SOS・EOI を検証する。
    ヘッダーと EOI だけの偽 JPEG を即座に拒否する。
    """
    if len(data) < 32:
        return False, "jpeg-too-small", (0, 0)
    if not (data[0] == 0xFF and data[1] == 0xD8):
        return False, "jpeg-missing-soi", (0, 0)
    idx = 2
    n = len(data)
    width = 0
    height = 0
    saw_sof = False
    saw_sos = False
    saw_eoi = False
    while idx < n - 1:
        if data[idx] != 0xFF:
            idx += 1
            continue
        while idx < n and data[idx] == 0xFF:
            idx += 1
        if idx >= n:
            break
        marker = data[idx]
        idx += 1
        if marker == 0xD9:  # EOI
            saw_eoi = True
            break
        if marker == 0xD8 or (0xD0 <= marker <= 0xD7) or marker == 0x01:
            continue
        if idx + 2 > n:
            return False, "jpeg-truncated-segment", (0, 0)
        seg_len = struct.unpack_from(">H", data, idx)[0]
        if seg_len < 2 or idx + seg_len > n:
            return False, "jpeg-invalid-segment-length", (0, 0)
        if marker in (0xC0, 0xC1, 0xC2):  # SOF0 / SOF1 / SOF2
            if seg_len < 7:
                return False, "jpeg-truncated-sof", (0, 0)
            height, width = struct.unpack_from(">HH", data, idx + 3)
            saw_sof = True
        elif marker == 0xDA:  # SOS (entropy-coded scan starts after header)
            saw_sos = True
            # After SOS, scan for final EOI
            if b"\xff\xd9" in data[idx + seg_len :]:
                saw_eoi = True
            break
        idx += seg_len

    if not saw_sof or width <= 0 or height <= 0:
        return False, "jpeg-missing-or-invalid-sof", (0, 0)
    if not saw_sos:
        return False, "jpeg-missing-sos-scan-data", (0, 0)
    if not saw_eoi:
        return False, "jpeg-missing-eoi", (0, 0)
    return True, None, (width, height)


def verify_jpeg_integrity(path: Path) -> Tuple[bool, Optional[str]]:
    """
    第6回レビュー §3: ヘッダー/終端マーカーだけでなく実際にデコード可能であることを確認する。
    優先順: Pillow (Image.open + load) -> macOS sips / ffmpeg 実デコード -> 厳格構造検証。
    """
    try:
        data = path.read_bytes()
    except OSError as exc:
        return False, f"jpeg-read-error:{exc}"

    ok_struct, struct_err, (w, h) = _parse_jpeg_structure(data)
    if not ok_struct:
        return False, struct_err

    # 1. Pillow がある環境では実ピクセルデコード
    try:
        from PIL import Image  # type: ignore

        with Image.open(path) as img:
            img.load()
            if img.size[0] <= 0 or img.size[1] <= 0:
                return False, "jpeg-decoded-empty-size"
            return True, None
    except ImportError:
        pass
    except Exception as exc:
        return False, f"jpeg-pil-decode-failed:{exc}"

    # 2. ffmpeg がある環境では実ストリームデコード検証
    if shutil.which("ffmpeg"):
        proc = subprocess.run(
            ["ffmpeg", "-v", "error", "-i", str(path), "-f", "null", "-"],
            capture_output=True,
            text=True,
        )
        if proc.returncode != 0 or proc.stderr.strip():
            return False, f"jpeg-ffmpeg-decode-failed:{proc.stderr.strip()[:120]}"
        return True, None

    # 3. macOS CoreGraphics (sips) 実デコード検証
    if sys.platform == "darwin" and shutil.which("sips"):
        proc = subprocess.run(
            ["sips", "-g", "pixelWidth", "-g", "pixelHeight", str(path)],
            capture_output=True,
            text=True,
        )
        if proc.returncode != 0 or "pixelWidth" not in proc.stdout:
            return False, "jpeg-sips-decode-failed"
        return True, None

    return (w > 0 and h > 0), None


def verify_wav_integrity(path: Path) -> Tuple[bool, Optional[str], Dict[str, int]]:
    """
    第6回レビュー §3: WAV ヘッダーだけでなく PCM データ実長・破損・空データ・サンプルレート・チャンネル数を確認する。
    """
    try:
        with wave.open(str(path), "rb") as wf:
            ch = wf.getnchannels()
            sw = wf.getsampwidth()
            sr = wf.getframerate()
            nf = wf.getnframes()
            raw_pcm = wf.readframes(nf)
        expected_bytes = nf * ch * sw
        actual_bytes = len(raw_pcm)
        meta = {
            "channels": ch,
            "sampwidth": sw,
            "sampleRateHz": sr,
            "frames": nf,
            "pcmBytes": actual_bytes,
        }
        if nf <= 0 or actual_bytes <= 0:
            return False, "wav-empty-pcm", meta
        if actual_bytes != expected_bytes:
            return (
                False,
                f"wav-pcm-truncated:expected={expected_bytes},actual={actual_bytes}",
                meta,
            )
        if ch != 1:
            return False, f"wav-not-mono:{ch}ch", meta
        if sr != AUDIO_SAMPLE_RATE:
            return False, f"wav-sample-rate-mismatch:{sr}Hz", meta
        if sw != 2:
            return False, f"wav-sampwidth-not-16bit:{sw * 8}bit", meta
        return True, None, meta
    except Exception as exc:
        return False, f"wav-invalid:{exc}", {}


def classify_license_status(
    license_info: Optional[Dict[str, Any]],
    revoked_exports: Optional[Set[str]] = None,
    revoked_sessions: Optional[Set[str]] = None,
    source_export_id: Optional[str] = None,
    session_id: Optional[str] = None,
) -> Tuple[str, Optional[str]]:
    """
    第6回レビュー §2: 利用許諾を commercial_ok / research_only / revoked / unknown に厳格分類する。
    """
    if source_export_id and revoked_exports and source_export_id in revoked_exports:
        return "revoked", f"export-revoked:{source_export_id}"
    if session_id and revoked_sessions and session_id in revoked_sessions:
        return "revoked", f"session-revoked:{session_id}"
    if not isinstance(license_info, dict):
        return "unknown", "license-missing"
    if license_info.get("revoked") is True:
        return "revoked", "license-flag-revoked"
    if license_info.get("consentConfirmed") is not True:
        return "unknown", "consent-not-confirmed"
    ltype = str(license_info.get("licenseType") or "").strip()
    if ltype in COMMERCIAL_OK_LICENSE_TYPES:
        return "commercial_ok", None
    if ltype in RESEARCH_ONLY_LICENSE_TYPES:
        return "research_only", "research-only-not-for-commercial-production"
    return "unknown", f"unknown-license-type:{ltype or 'empty'}"


def verify_no_session_leak(records: List[Dict[str, Any]]) -> Tuple[bool, List[str]]:
    by_session: Dict[str, set] = defaultdict(set)
    for r in records:
        sid = r.get("sessionId")
        split = r.get("split")
        if sid and split:
            by_session[sid].add(split)
    leaked = [sid for sid, splits in by_session.items() if len(splits) > 1]
    return len(leaked) == 0, leaked


def summarize_class_by_split(
    rows: List[Dict[str, Any]], label_field: str
) -> Dict[str, Dict[str, Dict[str, int]]]:
    samples: Dict[str, Dict[str, int]] = {}
    sessions: Dict[str, Dict[str, set]] = {}
    for r in rows:
        lbl = r.get(label_field)
        sp = r.get("split", "train")
        sid = r.get("sessionId", "unknown")
        if not lbl or sp not in SPLITS:
            continue
        if lbl not in samples:
            samples[lbl] = {s: 0 for s in SPLITS}
            sessions[lbl] = {s: set() for s in SPLITS}
        samples[lbl][sp] += 1
        sessions[lbl][sp].add(sid)

    out: Dict[str, Dict[str, Dict[str, int]]] = {}
    for lbl in sorted(samples.keys()):
        out[lbl] = {
            s: {"samples": samples[lbl][s], "sessions": len(sessions[lbl][s])}
            for s in SPLITS
        }
    return out


def validate_dataset_quality(
    export_dir: Path,
    require_confirmed: bool = True,
    mode: str = "production_full",
    min_samples_per_class_train: int = 5,
    min_samples_per_class_eval: int = 1,
    min_sessions_per_class_train: int = 1,
    min_sessions_per_class_eval: int = 1,
    revoked_exports: Optional[Set[str]] = None,
    revoked_sessions: Optional[Set[str]] = None,
    allow_synthetic_in_test: bool = False,
) -> Dict[str, Any]:
    """
    学習前品質監査 v3（第5回 §7 / 第6回 §1・§2・§3）:
    - 共通重大問題 (sharedCriticalIssues) とモダリティ固有重大問題 (visual/audio critical_issues) を分離
      ※ 画像側だけの破損で安全な音声側の学習まで止めない。共通リーク・許諾違反は双方を停止。
    - 実ファイルデコード検証（JPEG実デコード・WAV PCM実長検証）
    - 確認済み画像・音声の SHA-256 ハッシュ一致＆reconfirmationRequired 検証
    - 商用可・研究限定・許諾撤回・許諾不明のサンプル単位区別（production_full では商用可のみ許可）
    - 合成テストデータ (`dataOrigin == 'synthetic_test'`) の製品学習混入防止
    - 統合時のラベル競合 (`conflicts`) を該当モダリティの重大問題としてブロック
    """
    manifest_path = export_dir / "dataset_manifest.json"
    if not manifest_path.exists():
        raise FileNotFoundError(f"dataset_manifest.json not found in {export_dir}")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))

    visual_raw = load_jsonl(export_dir / "visual_frames.jsonl")
    audio_raw = load_jsonl(export_dir / "audio_clips.jsonl")

    vis_leak_ok, vis_leaks = verify_no_session_leak(visual_raw)
    aud_leak_ok, aud_leaks = verify_no_session_leak(audio_raw)
    all_leak_ok, all_leaks = verify_no_session_leak(visual_raw + audio_raw)

    shared_critical_issues: List[str] = []
    warnings: List[str] = []

    manifest_license = manifest.get("licenseInfo")
    source_licenses = manifest.get("sourceLicenses") or {}
    # 統合マニフェストまたは単一エクスポートの共通ライセンス確認
    if not source_licenses:
        m_status, m_reason = classify_license_status(
            manifest_license,
            revoked_exports=revoked_exports,
            source_export_id=str(manifest.get("exportId") or ""),
        )
        if m_status == "revoked":
            shared_critical_issues.append(f"LICENSE_REVOKED: {m_reason}")
        elif m_status == "unknown":
            shared_critical_issues.append(f"LICENSE_UNCONFIRMED: {m_reason}")
        elif m_status == "research_only" and mode == "production_full":
            shared_critical_issues.append(
                "LICENSE_NON_COMMERCIAL_IN_PRODUCTION: self-captured-research-only"
            )
    else:
        for exp_id, lic in sorted(source_licenses.items()):
            s_status, s_reason = classify_license_status(
                lic, revoked_exports=revoked_exports, source_export_id=exp_id
            )
            if s_status == "revoked":
                shared_critical_issues.append(f"SOURCE_LICENSE_REVOKED:{exp_id}:{s_reason}")
            elif s_status == "unknown":
                shared_critical_issues.append(f"SOURCE_LICENSE_UNKNOWN:{exp_id}:{s_reason}")
            elif s_status == "research_only" and mode == "production_full":
                shared_critical_issues.append(
                    f"SOURCE_LICENSE_NON_COMMERCIAL:{exp_id}:research_only"
                )

    if not (vis_leak_ok and aud_leak_ok and all_leak_ok):
        shared_critical_issues.append(
            f"SESSION_SPLIT_LEAK: visual={vis_leaks}, audio={aud_leaks}, cross={all_leaks}"
        )

    merge_conflicts = manifest.get("conflicts") or []
    merge_invalid_paths = manifest.get("invalidPaths") or []

    def audit_modality(
        rows: List[Dict[str, Any]],
        modality: str,
        label_field: str,
        valid_labels: List[str],
        primary_path_field: str,
        fallback_path_field: Optional[str],
        default_subdir: str,
    ) -> Dict[str, Any]:
        seen_ids = set()
        seen_hashes: Dict[str, Tuple[str, str]] = {}
        duplicate_ids: List[str] = []
        content_duplicates: List[Dict[str, str]] = []
        hash_label_conflicts: List[Dict[str, Any]] = []
        path_escapes: List[str] = []
        missing_files: List[str] = []
        invalid_media_files: List[Dict[str, str]] = []
        confirmed_hash_mismatches: List[Dict[str, str]] = []
        reconfirmation_required_rows: List[str] = []
        license_violations: List[Dict[str, str]] = []
        synthetic_violations: List[str] = []
        unconfirmed_rows: List[str] = []
        excluded_rows: List[str] = []
        migrated_legacy_paths = 0
        valid_rows: List[Dict[str, Any]] = []
        license_breakdown: Counter = Counter()

        for r in rows:
            sid_sample = str(r.get("sampleId") or r.get("sampleKey") or "")
            ann_status = r.get("annotationStatus")
            if ann_status in ("excluded", "deleted") or r.get("tombstone") is True:
                excluded_rows.append(sid_sample)
                continue
            if sid_sample:
                if sid_sample in seen_ids:
                    duplicate_ids.append(sid_sample)
                    continue
                seen_ids.add(sid_sample)

            if r.get("reconfirmationRequired") is True:
                reconfirmation_required_rows.append(sid_sample)
                continue

            is_confirmed = bool(
                r.get("groundTruthConfirmed") is True
                or ann_status == "confirmed"
            )
            lbl = r.get(label_field)
            if lbl not in valid_labels or (require_confirmed and not is_confirmed):
                unconfirmed_rows.append(sid_sample)
                continue

            # §2: サンプル単位の利用許諾チェック
            row_lic = r.get("licenseInfo") if isinstance(r.get("licenseInfo"), dict) else manifest_license
            src_exp = str(r.get("sourceExportId") or manifest.get("exportId") or "")
            lic_status, lic_reason = classify_license_status(
                row_lic,
                revoked_exports=revoked_exports,
                revoked_sessions=revoked_sessions,
                source_export_id=src_exp,
                session_id=str(r.get("sessionId") or ""),
            )
            license_breakdown[lic_status] += 1
            if lic_status in ("revoked", "unknown") or (
                lic_status == "research_only" and mode == "production_full"
            ):
                license_violations.append(
                    {
                        "sampleId": sid_sample,
                        "licenseStatus": lic_status,
                        "reason": lic_reason or lic_status,
                    }
                )
                continue

            # §3: 合成テストデータの製品学習混入防止
            data_origin = str(r.get("dataOrigin") or "real_device_capture")
            if (
                data_origin == "synthetic_test"
                and mode == "production_full"
                and not allow_synthetic_in_test
            ):
                synthetic_violations.append(sid_sample)
                continue

            raw_p = r.get(primary_path_field) or (
                r.get(fallback_path_field) if fallback_path_field else None
            )
            resolved_p, was_migrated, path_err = resolve_portable_path(
                export_dir, raw_p, default_subdir
            )
            if path_err:
                path_escapes.append(path_err)
                continue
            if was_migrated:
                migrated_legacy_paths += 1
            if resolved_p is None or not resolved_p.exists() or not resolved_p.is_file():
                missing_files.append(str(raw_p))
                continue

            # §3: 実ファイルデコード検証（JPEG / WAV 16kHz mono 16-bit PCM実長）
            if modality == "visual":
                ok_media, media_err = verify_jpeg_integrity(resolved_p)
            else:
                ok_media, media_err, _ = verify_wav_integrity(resolved_p)
            if not ok_media:
                invalid_media_files.append(
                    {"sampleId": sid_sample, "path": str(raw_p), "reason": media_err or "invalid"}
                )
                continue

            file_sha = sha256_file(resolved_p)
            # §3: アノテーション時確認済みハッシュと実ファイルハッシュの一致検証
            expected_sha = (
                r.get("confirmedImageSha256")
                or r.get("imageSha256")
                if modality == "visual"
                else r.get("audioSha256")
            )
            if (
                isinstance(expected_sha, str)
                and len(expected_sha) >= 16
                and expected_sha.lower() != file_sha.lower()
            ):
                confirmed_hash_mismatches.append(
                    {
                        "sampleId": sid_sample,
                        "expectedSha256": expected_sha,
                        "actualSha256": file_sha,
                    }
                )
                continue

            if file_sha in seen_hashes:
                prev_id, prev_lbl = seen_hashes[file_sha]
                if prev_lbl != lbl:
                    hash_label_conflicts.append(
                        {
                            "sha256": file_sha,
                            "sampleA": prev_id,
                            "labelA": prev_lbl,
                            "sampleB": sid_sample,
                            "labelB": lbl,
                        }
                    )
                else:
                    content_duplicates.append(
                        {
                            "sampleId": sid_sample,
                            "duplicateOf": prev_id,
                            "sha256": file_sha,
                        }
                    )
                continue
            seen_hashes[file_sha] = (sid_sample or str(raw_p), str(lbl))

            enriched = dict(r)
            enriched["_resolvedPath"] = str(resolved_p)
            enriched["_contentSha256"] = file_sha
            enriched["_licenseStatus"] = lic_status
            valid_rows.append(enriched)

        split_counts = Counter(r.get("split", "train") for r in valid_rows)
        empty_splits = [s for s in SPLITS if split_counts.get(s, 0) == 0]
        by_class_split = summarize_class_by_split(valid_rows, label_field)
        missing_classes = [c for c in valid_labels if c not in by_class_split]

        class_total_sessions: Dict[str, int] = {}
        class_split_shortages: List[Dict[str, Any]] = []
        for cls in valid_labels:
            cls_rows = [r for r in valid_rows if r.get(label_field) == cls]
            class_total_sessions[cls] = len({r.get("sessionId") for r in cls_rows})
            cls_sp = by_class_split.get(
                cls, {s: {"samples": 0, "sessions": 0} for s in SPLITS}
            )
            for sp in SPLITS:
                req_samples = (
                    min_samples_per_class_train if sp == "train" else min_samples_per_class_eval
                )
                req_sessions = (
                    min_sessions_per_class_train if sp == "train" else min_sessions_per_class_eval
                )
                act_samples = cls_sp[sp]["samples"]
                act_sessions = cls_sp[sp]["sessions"]
                if act_samples < req_samples or act_sessions < req_sessions:
                    class_split_shortages.append(
                        {
                            "class": cls,
                            "split": sp,
                            "requiredSamples": req_samples,
                            "actualSamples": act_samples,
                            "requiredSessions": req_sessions,
                            "actualSessions": act_sessions,
                        }
                    )

        # マージ段階で検出されたモダリティ固有競合・不正パスを取り込む
        mod_merge_conflicts = [c for c in merge_conflicts if c.get("modality") == modality]
        mod_merge_invalid_paths = [
            p for p in merge_invalid_paths if p.get("modality") == modality
        ]

        mod_critical: List[str] = []
        mod_warnings: List[str] = []
        tag = modality.upper()
        if path_escapes or mod_merge_invalid_paths:
            mod_critical.append(
                f"{tag}_PATH_ESCAPE: {len(path_escapes) + len(mod_merge_invalid_paths)}"
            )
        if invalid_media_files:
            mod_critical.append(f"{tag}_INVALID_MEDIA_FILES: {len(invalid_media_files)}")
        if missing_files:
            mod_critical.append(f"{tag}_MISSING_FILES: {len(missing_files)}")
        if confirmed_hash_mismatches:
            mod_critical.append(
                f"{tag}_CONFIRMED_HASH_MISMATCH: {len(confirmed_hash_mismatches)}"
            )
        if hash_label_conflicts or mod_merge_conflicts:
            mod_critical.append(
                f"{tag}_LABEL_CONFLICTS: {len(hash_label_conflicts) + len(mod_merge_conflicts)}"
            )
        if license_violations:
            mod_critical.append(f"{tag}_LICENSE_VIOLATIONS: {len(license_violations)}")
        if synthetic_violations:
            mod_critical.append(
                f"{tag}_SYNTHETIC_DATA_IN_PRODUCTION: {len(synthetic_violations)}"
            )
        if reconfirmation_required_rows:
            mod_warnings.append(
                f"{tag}_RECONFIRMATION_REQUIRED: {len(reconfirmation_required_rows)}"
            )
        if duplicate_ids:
            mod_warnings.append(f"{tag}_DUPLICATE_IDS: {len(duplicate_ids)}")
        if content_duplicates:
            mod_warnings.append(
                f"{tag}_CONTENT_SHA256_DUPLICATES: {len(content_duplicates)}"
            )
        if unconfirmed_rows:
            mod_warnings.append(f"{tag}_UNCONFIRMED_CANDIDATES: {len(unconfirmed_rows)}")
        if empty_splits:
            if mode == "production_full":
                mod_critical.append(f"{tag}_EMPTY_SPLITS: {empty_splits}")
            else:
                mod_warnings.append(f"{tag}_EMPTY_SPLITS: {empty_splits}")
        if missing_classes and mode == "production_full":
            mod_critical.append(f"{tag}_MISSING_CLASSES: {missing_classes}")
        if class_split_shortages and mode == "production_full":
            mod_critical.append(
                f"{tag}_CLASS_SPLIT_SHORTAGES: {len(class_split_shortages)}"
            )

        return {
            "valid_rows": valid_rows,
            "valid_count": len(valid_rows),
            "split_counts": {s: split_counts.get(s, 0) for s in SPLITS},
            "empty_splits": empty_splits,
            "duplicate_ids": duplicate_ids,
            "content_duplicates": content_duplicates,
            "hash_label_conflicts": hash_label_conflicts + mod_merge_conflicts,
            "path_escapes": path_escapes,
            "missing_files": missing_files,
            "invalid_media_files": invalid_media_files,
            "confirmed_hash_mismatches": confirmed_hash_mismatches,
            "reconfirmation_required": reconfirmation_required_rows,
            "license_violations": license_violations,
            "license_breakdown": dict(license_breakdown),
            "synthetic_violations": synthetic_violations,
            "unconfirmed_count": len(unconfirmed_rows),
            "excluded_count": len(excluded_rows),
            "migrated_legacy_paths": migrated_legacy_paths,
            "class_by_split": by_class_split,
            "class_total_sessions": class_total_sessions,
            "missing_classes": missing_classes,
            "class_split_shortages": class_split_shortages,
            "critical_issues": mod_critical,
            "warnings": mod_warnings,
            "ready_for_training": len(shared_critical_issues) == 0 and len(mod_critical) == 0,
        }

    visual_audit = audit_modality(
        visual_raw,
        modality="visual",
        label_field="visualStateLabel",
        valid_labels=DRIPPER_VISUAL_STATES,
        primary_path_field="roiCropPath",
        fallback_path_field=None,
        default_subdir="frames",
    )
    audio_audit = audit_modality(
        audio_raw,
        modality="audio",
        label_field="audioEventLabel",
        valid_labels=AUDIO_EVENT_CLASSES,
        primary_path_field="audioClipPath",
        fallback_path_field=None,
        default_subdir="audio",
    )

    critical_issues = (
        shared_critical_issues
        + visual_audit["critical_issues"]
        + audio_audit["critical_issues"]
    )
    warnings = warnings + visual_audit["warnings"] + audio_audit["warnings"]
    issues = critical_issues + warnings

    return {
        "manifest": manifest,
        "exportDir": str(export_dir),
        "mode": mode,
        "splitLeakVerified": vis_leak_ok and aud_leak_ok and all_leak_ok,
        "hasCriticalIssues": len(critical_issues) > 0,
        "sharedCriticalIssues": shared_critical_issues,
        "criticalIssues": critical_issues,
        "warnings": warnings,
        "issues": issues,
        "visual": visual_audit,
        "audio": audio_audit,
    }


def _annotation_version_key(row: Dict[str, Any], export_created_iso: str) -> Tuple[int, str]:
    rev = row.get("annotationRevision")
    if rev is None:
        rev = row.get("revision", 0)
    try:
        rev_int = int(rev)
    except (TypeError, ValueError):
        rev_int = 0
    upd = str(
        row.get("annotationUpdatedAtIso")
        or row.get("updatedAtIso")
        or export_created_iso
        or ""
    )
    return (rev_int, upd)


def merge_training_exports(
    source_paths: List[Path],
    merged_out: Path,
    dataset_version: str,
    split_registry_path: Optional[Path] = None,
    revoked_exports: Optional[Set[str]] = None,
    revoked_sessions: Optional[Set[str]] = None,
) -> Dict[str, Any]:
    """
    複数エクスポート／ZIPの順序非依存リビジョン統合（第6回レビュー §1・§2）:
    - 入力順序に依存せず、`(annotationRevision, annotationUpdatedAtIso)` が最新のバージョンを採用。
    - 最新のバージョンが `excluded` / `deleted` / `candidate`（確定解除）であれば古い確定結果を復活させない。
    - 同一リビジョン＆同時刻で異なる確定ラベル、または同一コンテンツ SHA-256 で異なる確定ラベルが
      存在する場合は入力順序で黙殺せず `conflicts` へ明示記録する。
    - エクスポート単位 (`sourceLicenses`) およびサンプル単位 (`licenseInfo`) の利用許諾を保持し、
      最初のエクスポートのライセンスで全体を上書きしない。
    - 不正なパスや利用許諾不明データを黙って正常化せず `invalidPaths` / `sourceLicenses` へ記録する。
    """
    existing_splits: Dict[str, str] = {}
    if split_registry_path and split_registry_path.exists():
        reg = json.loads(split_registry_path.read_text(encoding="utf-8"))
        existing_splits = dict(reg.get("sessionSplits", {}))

    tmp_dirs: List[Path] = []
    loaded_sources: List[Tuple[str, str, Path, Dict[str, Any]]] = []
    try:
        for src in source_paths:
            if src.is_file() and src.suffix.lower() == ".zip":
                td = Path(tempfile.mkdtemp(prefix="cvm_merge_unzip_"))
                tmp_dirs.append(td)
                with zipfile.ZipFile(src, "r") as zf:
                    for member in zf.infolist():
                        target = (td / member.filename).resolve()
                        if not target.is_relative_to(td.resolve()):
                            raise RuntimeError(f"ZIP_PATH_ESCAPE: {member.filename}")
                    zf.extractall(td)
                if (td / "dataset_manifest.json").exists():
                    src_dir = td
                else:
                    found = list(td.rglob("dataset_manifest.json"))
                    if not found:
                        raise FileNotFoundError(f"dataset_manifest.json not found in ZIP: {src}")
                    src_dir = found[0].parent
            elif src.is_dir():
                src_dir = src
            else:
                raise FileNotFoundError(f"Export source not found: {src}")

            man_path = src_dir / "dataset_manifest.json"
            if not man_path.exists():
                raise FileNotFoundError(f"dataset_manifest.json missing in {src_dir}")
            man = json.loads(man_path.read_text(encoding="utf-8"))
            exp_id = str(man.get("exportId") or src_dir.name)
            created_iso = str(man.get("createdAtIso") or "")
            loaded_sources.append((exp_id, created_iso, src_dir, man))

        # 入力順序に依存しないよう exportId + createdAtIso で決定論的ソート
        loaded_sources.sort(key=lambda x: (x[0], x[1]))

        merged_out.mkdir(parents=True, exist_ok=True)
        (merged_out / "frames").mkdir(exist_ok=True)
        (merged_out / "audio").mkdir(exist_ok=True)

        session_splits: Dict[str, str] = dict(existing_splits)
        source_export_ids: List[str] = []
        source_licenses: Dict[str, Any] = {}
        conflicts: List[Dict[str, Any]] = []
        invalid_paths: List[Dict[str, Any]] = []

        # sampleId -> List of candidate versions across all exports
        vis_versions: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
        aud_versions: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
        seg_by_id: Dict[str, Dict[str, Any]] = {}

        for exp_id, created_iso, src_dir, man in loaded_sources:
            source_export_ids.append(exp_id)
            exp_lic = man.get("licenseInfo")
            if isinstance(exp_lic, dict):
                exp_lic_copy = dict(exp_lic)
                if revoked_exports and exp_id in revoked_exports:
                    exp_lic_copy["revoked"] = True
                source_licenses[exp_id] = exp_lic_copy
            else:
                source_licenses[exp_id] = {"consentConfirmed": False, "licenseType": "unknown"}

            for sid, sp in sorted((man.get("sessionSplits") or {}).items()):
                if sid in session_splits and session_splits[sid] != sp:
                    raise RuntimeError(
                        f"CROSS_EXPORT_SPLIT_LEAK: session '{sid}' was '{session_splits[sid]}' "
                        f"but source '{exp_id}' assigns '{sp}'"
                    )
                session_splits[sid] = sp

            def _copy_asset(
                rel_raw: Optional[str], subdir: str, modality: str, sample_id: str
            ) -> Tuple[Optional[str], Optional[str]]:
                if not rel_raw:
                    return None, None
                rp, _, err = resolve_portable_path(src_dir, rel_raw, subdir)
                if err:
                    invalid_paths.append(
                        {
                            "modality": modality,
                            "sampleId": sample_id,
                            "sourceExportId": exp_id,
                            "rawPath": rel_raw,
                            "reason": err,
                        }
                    )
                    return None, None
                if rp is None or not rp.exists():
                    return None, None
                h = sha256_file(rp)
                dst_name = f"{h[:12]}_{rp.name}"
                dst = merged_out / subdir / dst_name
                if not dst.exists():
                    shutil.copy2(rp, dst)
                return f"{subdir}/{dst_name}", h

            for row in load_jsonl(src_dir / "visual_frames.jsonl"):
                sid = row.get("sessionId")
                sp = row.get("split")
                if sid and sp:
                    if sid in session_splits and session_splits[sid] != sp:
                        raise RuntimeError(f"CROSS_EXPORT_SPLIT_LEAK: {sid}")
                    session_splits[sid] = sp
                sample_id = str(row.get("sampleId") or row.get("sampleKey") or "")
                new_roi, roi_h = _copy_asset(row.get("roiCropPath"), "frames", "visual", sample_id)
                new_frame, frame_h = _copy_asset(row.get("framePath"), "frames", "visual", sample_id)
                content_h = roi_h or frame_h or row.get("imageSha256")
                copied = dict(row)
                copied["roiCropPath"] = new_roi
                copied["framePath"] = new_frame or new_roi
                copied["imageSha256"] = content_h
                copied["sourceExportId"] = exp_id
                copied["licenseInfo"] = (
                    dict(row["licenseInfo"])
                    if isinstance(row.get("licenseInfo"), dict)
                    else dict(source_licenses[exp_id])
                )
                if revoked_sessions and sid in revoked_sessions:
                    copied["licenseInfo"]["revoked"] = True
                if revoked_exports and exp_id in revoked_exports:
                    copied["licenseInfo"]["revoked"] = True
                rev_num, upd_iso = _annotation_version_key(copied, created_iso)
                copied["annotationRevision"] = rev_num
                copied["annotationUpdatedAtIso"] = upd_iso
                vis_versions[sample_id].append(copied)

            for row in load_jsonl(src_dir / "audio_clips.jsonl"):
                sid = row.get("sessionId")
                sp = row.get("split")
                if sid and sp:
                    if sid in session_splits and session_splits[sid] != sp:
                        raise RuntimeError(f"CROSS_EXPORT_SPLIT_LEAK: {sid}")
                    session_splits[sid] = sp
                sample_id = str(row.get("sampleId") or row.get("sampleKey") or "")
                new_aud, aud_h = _copy_asset(row.get("audioClipPath"), "audio", "audio", sample_id)
                copied = dict(row)
                copied["audioClipPath"] = new_aud
                copied["audioSha256"] = aud_h or row.get("audioSha256")
                copied["sourceExportId"] = exp_id
                copied["licenseInfo"] = (
                    dict(row["licenseInfo"])
                    if isinstance(row.get("licenseInfo"), dict)
                    else dict(source_licenses[exp_id])
                )
                if revoked_sessions and sid in revoked_sessions:
                    copied["licenseInfo"]["revoked"] = True
                if revoked_exports and exp_id in revoked_exports:
                    copied["licenseInfo"]["revoked"] = True
                rev_num, upd_iso = _annotation_version_key(copied, created_iso)
                copied["annotationRevision"] = rev_num
                copied["annotationUpdatedAtIso"] = upd_iso
                aud_versions[sample_id].append(copied)

            # 除外・削除トゥームストーンを取り込み、古いエクスポートからの復活を遮断（§1）
            for tomb in load_jsonl(src_dir / "annotation_tombstones.jsonl"):
                mod = tomb.get("modality")
                sample_id = str(tomb.get("sampleId") or tomb.get("sampleKey") or "")
                rev_num, upd_iso = _annotation_version_key(tomb, created_iso)
                t_row = dict(tomb)
                t_row["tombstone"] = True
                t_row["groundTruthConfirmed"] = False
                t_row["sourceExportId"] = exp_id
                t_row["annotationRevision"] = rev_num
                t_row["annotationUpdatedAtIso"] = upd_iso
                if mod == "visual":
                    t_row["visualStateLabel"] = None
                    vis_versions[sample_id].append(t_row)
                elif mod == "audio":
                    t_row["audioEventLabel"] = None
                    aud_versions[sample_id].append(t_row)

            for seg in load_jsonl(src_dir / "process_segments.jsonl"):
                seg_id = str(seg.get("sampleId") or f"{seg.get('sessionId')}_{seg.get('eventId')}")
                seg_by_id[seg_id] = seg

        def _resolve_modality_versions(
            versions_map: Dict[str, List[Dict[str, Any]]],
            modality: str,
            label_field: str,
            hash_field: str,
        ) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]], int]:
            winners: List[Dict[str, Any]] = []
            tombstone_out: List[Dict[str, Any]] = []
            dedup_cnt = 0

            for sample_id in sorted(versions_map.keys()):
                candidates = versions_map[sample_id]
                if len(candidates) > 1:
                    dedup_cnt += len(candidates) - 1
                best_ver = max(
                    (c.get("annotationRevision", 0), c.get("annotationUpdatedAtIso", ""))
                    for c in candidates
                )
                tied = [
                    c
                    for c in candidates
                    if (c.get("annotationRevision", 0), c.get("annotationUpdatedAtIso", ""))
                    == best_ver
                ]
                # 同一リビジョン＆同時刻で異なる確定結果が存在する場合は順序解決せず競合報告
                distinct_outcomes = {
                    (
                        c.get("annotationStatus"),
                        bool(c.get("groundTruthConfirmed")),
                        c.get(label_field),
                    )
                    for c in tied
                }
                if len(distinct_outcomes) > 1:
                    conflicts.append(
                        {
                            "type": "REVISION_TIE_LABEL_CONFLICT",
                            "modality": modality,
                            "sampleId": sample_id,
                            "revision": best_ver[0],
                            "updatedAtIso": best_ver[1],
                            "candidates": [
                                {
                                    "sourceExportId": c.get("sourceExportId"),
                                    "status": c.get("annotationStatus"),
                                    "label": c.get(label_field),
                                }
                                for c in sorted(tied, key=lambda x: str(x.get("sourceExportId")))
                            ],
                        }
                    )
                    # 競合サンプルは確定扱いせず未確定として残す（順序依存解決禁止）
                    base = dict(sorted(tied, key=lambda x: str(x.get("sourceExportId")))[0])
                    base[label_field] = None
                    base["groundTruthConfirmed"] = False
                    base["annotationStatus"] = "candidate"
                    base["conflictDetected"] = True
                    winners.append(base)
                    continue

                winner = sorted(tied, key=lambda x: str(x.get("sourceExportId")))[0]
                if winner.get("annotationStatus") in ("excluded", "deleted") or winner.get("tombstone") is True:
                    tombstone_out.append(winner)
                else:
                    winners.append(winner)

            # 同一コンテンツ SHA-256 で異なる確定ラベルが存在する場合は競合報告（順序非依存）
            by_hash: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
            for w in winners:
                h = w.get(hash_field)
                if (
                    h
                    and (w.get("groundTruthConfirmed") is True or w.get("annotationStatus") == "confirmed")
                    and w.get(label_field)
                ):
                    by_hash[str(h)].append(w)

            conflicting_hashes: Set[str] = set()
            for h, group in sorted(by_hash.items()):
                labels = sorted({str(g.get(label_field)) for g in group})
                if len(labels) > 1:
                    conflicting_hashes.add(h)
                    conflicts.append(
                        {
                            "type": "CONTENT_HASH_LABEL_CONFLICT",
                            "modality": modality,
                            "sha256": h,
                            "labels": labels,
                            "sampleIds": sorted(str(g.get("sampleId")) for g in group),
                        }
                    )

            # 同一ハッシュ重複排除（競合ハッシュは両方残さず未確定衝突マーク、同ラベルは最新リビジョン採用）
            final_rows: List[Dict[str, Any]] = []
            seen_same_label_hash: Set[str] = set()
            # 最新リビジョン優先、同値なら sampleId 順で決定論的
            ordered_winners = sorted(
                winners,
                key=lambda x: (
                    -int(x.get("annotationRevision", 0)),
                    str(x.get("annotationUpdatedAtIso", "")),
                    str(x.get("sampleId", "")),
                ),
            )
            # ISO 降順にしたいためリビジョン比較を明示キーで処理
            ordered_winners.sort(
                key=lambda x: (str(x.get("sessionId", "")), str(x.get("sampleId", "")))
            )
            # 先に同ラベル・同一ハッシュの勝者 sampleId を決定
            hash_winner_id: Dict[str, str] = {}
            for h, group in by_hash.items():
                if h in conflicting_hashes:
                    continue
                best = max(
                    group,
                    key=lambda x: (
                        int(x.get("annotationRevision", 0)),
                        str(x.get("annotationUpdatedAtIso", "")),
                        str(x.get("sampleId", "")),
                    ),
                )
                hash_winner_id[h] = str(best.get("sampleId"))

            for w in ordered_winners:
                h = w.get(hash_field)
                if h and str(h) in conflicting_hashes:
                    w_copy = dict(w)
                    w_copy[label_field] = None
                    w_copy["groundTruthConfirmed"] = False
                    w_copy["annotationStatus"] = "candidate"
                    w_copy["conflictDetected"] = True
                    final_rows.append(w_copy)
                    continue
                if h and str(h) in hash_winner_id:
                    if str(w.get("sampleId")) != hash_winner_id[str(h)]:
                        dedup_cnt += 1
                        continue
                    if str(h) in seen_same_label_hash:
                        dedup_cnt += 1
                        continue
                    seen_same_label_hash.add(str(h))
                final_rows.append(w)

            final_rows.sort(
                key=lambda x: (str(x.get("sessionId", "")), str(x.get("sampleId", "")))
            )
            tombstone_out.sort(
                key=lambda x: (str(x.get("sessionId", "")), str(x.get("sampleId", "")))
            )
            return final_rows, tombstone_out, dedup_cnt

        merged_vis, vis_tombs, vis_dedup = _resolve_modality_versions(
            vis_versions, "visual", "visualStateLabel", "imageSha256"
        )
        merged_aud, aud_tombs, aud_dedup = _resolve_modality_versions(
            aud_versions, "audio", "audioEventLabel", "audioSha256"
        )
        merged_tombstones = vis_tombs + aud_tombs
        merged_seg = [seg_by_id[k] for k in sorted(seg_by_id.keys())]
        dedup_count = vis_dedup + aud_dedup

        # 統合ライセンスサマリー（全ソースが commercial_ok のみ commercial_ok）
        all_lic_statuses = [
            classify_license_status(lic, revoked_exports=revoked_exports, source_export_id=eid)[0]
            for eid, lic in source_licenses.items()
        ]
        if any(s == "revoked" for s in all_lic_statuses):
            aggregate_license = {
                "consentConfirmed": False,
                "licenseType": "unknown",
                "revoked": True,
                "externalUploadAllowed": False,
            }
        elif any(s == "unknown" for s in all_lic_statuses) or not all_lic_statuses:
            aggregate_license = {
                "consentConfirmed": False,
                "licenseType": "unknown",
                "externalUploadAllowed": False,
            }
        elif any(s == "research_only" for s in all_lic_statuses):
            aggregate_license = {
                "consentConfirmed": True,
                "licenseType": "self-captured-research-only",
                "externalUploadAllowed": False,
            }
        else:
            aggregate_license = {
                "consentConfirmed": True,
                "licenseType": "self-captured-commercial-ok",
                "externalUploadAllowed": False,
            }

        (merged_out / "visual_frames.jsonl").write_text(
            "\n".join(json.dumps(r, ensure_ascii=False, sort_keys=True) for r in merged_vis)
            + ("\n" if merged_vis else ""),
            encoding="utf-8",
        )
        (merged_out / "audio_clips.jsonl").write_text(
            "\n".join(json.dumps(r, ensure_ascii=False, sort_keys=True) for r in merged_aud)
            + ("\n" if merged_aud else ""),
            encoding="utf-8",
        )
        (merged_out / "process_segments.jsonl").write_text(
            "\n".join(json.dumps(r, ensure_ascii=False, sort_keys=True) for r in merged_seg)
            + ("\n" if merged_seg else ""),
            encoding="utf-8",
        )
        (merged_out / "annotation_tombstones.jsonl").write_text(
            "\n".join(
                json.dumps(r, ensure_ascii=False, sort_keys=True)
                for r in merged_tombstones
            )
            + ("\n" if merged_tombstones else ""),
            encoding="utf-8",
        )

        now_iso = datetime.datetime.now(datetime.timezone.utc).isoformat()
        sorted_splits = dict(sorted(session_splits.items()))
        split_registry = {
            "datasetVersion": dataset_version,
            "updatedAtIso": now_iso,
            "sourceExports": source_export_ids,
            "sessionSplits": sorted_splits,
        }
        (merged_out / "split_registry.json").write_text(
            json.dumps(split_registry, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )

        merged_manifest = {
            "schemaVersion": "2.1.0",
            "exportId": f"merged_{dataset_version}",
            "datasetVersion": dataset_version,
            "exportDir": ".",
            "pathMode": "relative_to_export_root",
            "createdAtIso": now_iso,
            "colabCompatible": True,
            "sourceExports": source_export_ids,
            "sourceLicenses": source_licenses,
            "licenseInfo": aggregate_license,
            "conflicts": conflicts,
            "invalidPaths": invalid_paths,
            "splitPolicy": "grouped_by_session_id_no_leak",
            "sessionSplits": sorted_splits,
            "splitLeakVerified": True,
            "counts": {
                "sessions": len(sorted_splits),
                "processSegments": len(merged_seg),
                "visualFrames": len(merged_vis),
                "audioClips": len(merged_aud),
                "tombstones": len(merged_tombstones),
                "conflicts": len(conflicts),
                "deduplicatedCount": dedup_count,
            },
            "files": {
                "manifest": "dataset_manifest.json",
                "splitRegistry": "split_registry.json",
                "visualFramesJsonl": "visual_frames.jsonl",
                "audioClipsJsonl": "audio_clips.jsonl",
                "processSegmentsJsonl": "process_segments.jsonl",
                "annotationTombstonesJsonl": "annotation_tombstones.jsonl",
            },
        }
        (merged_out / "dataset_manifest.json").write_text(
            json.dumps(merged_manifest, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        return merged_manifest
    finally:
        for td in tmp_dirs:
            shutil.rmtree(td, ignore_errors=True)


def merge_window_predictions_to_events(
    window_preds: List[Tuple[int, int, str, float]],
    gap_bridge_ms: int = 600,
    min_confidence: float = 0.45,
) -> List[Dict[str, Any]]:
    """
    時間窓（0.96s / 0.48s hop）ごとの推論結果から連続音響イベント区間（startMs, endMs）を生成する。
    """
    filtered = [
        w
        for w in sorted(window_preds, key=lambda x: x[0])
        if w[2] not in ("ambient_noise", "unknown") and w[3] >= min_confidence
    ]
    merged: List[Dict[str, Any]] = []
    for start_ms, end_ms, cls_name, conf in filtered:
        if (
            merged
            and merged[-1]["eventClass"] == cls_name
            and start_ms <= merged[-1]["endMs"] + gap_bridge_ms
        ):
            merged[-1]["endMs"] = max(merged[-1]["endMs"], end_ms)
            merged[-1]["_confSum"] += conf
            merged[-1]["_count"] += 1
        else:
            merged.append(
                {
                    "eventClass": cls_name,
                    "startMs": start_ms,
                    "endMs": end_ms,
                    "_confSum": conf,
                    "_count": 1,
                }
            )

    events: List[Dict[str, Any]] = []
    for idx, seg in enumerate(merged):
        events.append(
            {
                "observationId": f"obs_aud_tflite_{seg['eventClass']}_{idx + 1}_{seg['startMs']}",
                "startMs": seg["startMs"],
                "endMs": seg["endMs"],
                "eventClass": seg["eventClass"],
                "confidence": round(seg["_confSum"] / seg["_count"], 4),
            }
        )
    return events


def compute_classification_metrics(
    y_true: List[int],
    y_pred: List[int],
    labels: List[str],
    negative_categories: Optional[List[Optional[str]]] = None,
    session_ids: Optional[List[str]] = None,
    occluded_flags: Optional[List[bool]] = None,
    unknown_equipment_flags: Optional[List[bool]] = None,
    grind_boundary_pairs_ms: Optional[List[Tuple[int, int, int, int]]] = None,
) -> Dict[str, Any]:
    """
    第6回レビュー §6: 全クラス Precision/Recall/F1、クラス別独立テストセッション数、
    グラインダー誤検出率、グラインド境界誤差(ms)、リンス vs 本抽出誤分類率、環境音誤検出率、
    遮蔽・未知器具サブセット精度を網羅算出する。
    """
    num_classes = len(labels)
    cm = [[0 for _ in range(num_classes)] for _ in range(num_classes)]
    for t, p in zip(y_true, y_pred):
        cm[t][p] += 1

    per_class: Dict[str, Dict[str, Any]] = {}
    f1s_eval: List[float] = []
    f1s_all: List[float] = []
    unevaluated_classes: List[str] = []
    correct = sum(cm[i][i] for i in range(num_classes))
    total = max(1, len(y_true))

    sessions_by_class: Dict[int, Set[str]] = defaultdict(set)
    if session_ids is not None:
        for t, sid in zip(y_true, session_ids):
            if sid:
                sessions_by_class[t].add(sid)

    for i, name in enumerate(labels):
        tp = cm[i][i]
        fp = sum(cm[r][i] for r in range(num_classes) if r != i)
        fn = sum(cm[i][c] for c in range(num_classes) if c != i)
        support = tp + fn
        prec = tp / (tp + fp) if (tp + fp) > 0 else 0.0
        rec = tp / (tp + fn) if (tp + fn) > 0 else 0.0
        f1 = (2 * prec * rec / (prec + rec)) if (prec + rec) > 0 else 0.0
        per_class[name] = {
            "precision": round(prec, 4),
            "recall": round(rec, 4),
            "f1": round(f1, 4),
            "support": support,
            "test_sessions": len(sessions_by_class[i]) if session_ids is not None else None,
            "evaluated": support > 0,
        }
        f1s_all.append(f1)
        if support > 0:
            f1s_eval.append(f1)
        else:
            unevaluated_classes.append(name)

    macro_f1_all = round(sum(f1s_all) / max(1, len(f1s_all)), 4)
    macro_f1_eval = round(sum(f1s_eval) / max(1, len(f1s_eval)), 4)
    min_per_class_f1 = round(min(f1s_all) if f1s_all else 0.0, 4)

    result: Dict[str, Any] = {
        "evaluation_scope": "single_modality_classifier",
        "accuracy": round(correct / total, 4),
        "macro_f1": macro_f1_all,
        "macro_f1_all_classes": macro_f1_all,
        "macro_f1_evaluated_only": macro_f1_eval,
        "min_per_class_f1": min_per_class_f1,
        "all_classes_evaluated": len(unevaluated_classes) == 0,
        "unevaluated_classes": unevaluated_classes,
        "per_class": per_class,
        "confusion_matrix": cm,
        "labels": labels,
    }

    # 音響: グラインダー誤検出率 (non-grinder -> electric_grinder / hand_grinder)
    if "electric_grinder" in labels and "hand_grinder" in labels:
        g_idxs = {labels.index("electric_grinder"), labels.index("hand_grinder")}
        non_g_total = sum(1 for t in y_true if t not in g_idxs)
        non_g_fp = sum(1 for t, p in zip(y_true, y_pred) if t not in g_idxs and p in g_idxs)
        result["grinder_false_positive_rate"] = round(
            non_g_fp / non_g_total, 4
        ) if non_g_total > 0 else None

    # 音響: 環境音誤検出率 (ambient_noise -> non-ambient)
    if "ambient_noise" in labels:
        amb_idx = labels.index("ambient_noise")
        amb_total = sum(1 for t in y_true if t == amb_idx)
        amb_fp = sum(1 for t, p in zip(y_true, y_pred) if t == amb_idx and p != amb_idx)
        result["ambient_false_positive_rate"] = round(
            amb_fp / amb_total, 4
        ) if amb_total > 0 else None

    # 第7回レビュー §1: 単一モダリティ分類器のクラス混同指標と、
    # マルチモーダル工程認識のリンス/本抽出誤分類率を明確に分離する。
    if "wet_paper" in labels and "pouring" in labels:
        rinse_idxs = {labels.index("dry_paper"), labels.index("wet_paper")}
        brew_idxs = {labels.index("dry_grounds"), labels.index("wet_grounds"), labels.index("pouring")}
        rb_total = sum(1 for t in y_true if t in rinse_idxs or t in brew_idxs)
        rb_confused = sum(
            1
            for t, p in zip(y_true, y_pred)
            if (t in rinse_idxs and p in brew_idxs) or (t in brew_idxs and p in rinse_idxs)
        )
        result["classifier_paper_vs_grounds_confusion_rate"] = (
            round(rb_confused / rb_total, 4) if rb_total > 0 else None
        )
        result["multimodal_process_rinse_vs_brew_misclassification_rate"] = None
    elif "liquid_discard" in labels and "water_pouring" in labels:
        d_idx = labels.index("liquid_discard")
        p_idx = labels.index("water_pouring")
        rb_total = sum(1 for t in y_true if t in (d_idx, p_idx))
        rb_confused = sum(
            1
            for t, p in zip(y_true, y_pred)
            if (t == d_idx and p == p_idx) or (t == p_idx and p == d_idx)
        )
        result["classifier_discard_vs_pour_confusion_rate"] = (
            round(rb_confused / rb_total, 4) if rb_total > 0 else None
        )
        result["multimodal_process_rinse_vs_brew_misclassification_rate"] = None

    # グラインド開始・終了時刻誤差 MAE (ms)（後方互換引数。実評価は evaluate_grind_intervals を使用）
    if grind_boundary_pairs_ms:
        start_errs = [abs(ts - ps) for ts, _te, ps, _pe in grind_boundary_pairs_ms]
        end_errs = [abs(te - pe) for _ts, te, _ps, pe in grind_boundary_pairs_ms]
        errs = [(s + e) / 2.0 for s, e in zip(start_errs, end_errs)]
        result["grind_start_error_ms_mae"] = round(sum(start_errs) / len(start_errs), 1)
        result["grind_end_error_ms_mae"] = round(sum(end_errs) / len(end_errs), 1)
        result["grind_boundary_error_ms"] = round(sum(errs) / len(errs), 1)
    else:
        result["grind_start_error_ms_mae"] = None
        result["grind_end_error_ms_mae"] = None
        result["grind_boundary_error_ms"] = None

    # 遮蔽物・未知器具サブセット精度
    if occluded_flags is not None:
        occ_pairs = [(t, p) for t, p, f in zip(y_true, y_pred, occluded_flags) if f]
        if occ_pairs:
            occ_ok = sum(1 for t, p in occ_pairs if t == p)
            result["occlusion_subset_metrics"] = {
                "count": len(occ_pairs),
                "accuracy": round(occ_ok / len(occ_pairs), 4),
            }
    if unknown_equipment_flags is not None:
        unk_pairs = [(t, p) for t, p, f in zip(y_true, y_pred, unknown_equipment_flags) if f]
        if unk_pairs:
            unk_ok = sum(1 for t, p in unk_pairs if t == p)
            result["unknown_equipment_metrics"] = {
                "count": len(unk_pairs),
                "accuracy": round(unk_ok / len(unk_pairs), 4),
            }

    # 負例細分類別（会話・音楽・換気扇・ケトル・その他生活音）偽陽性率
    if negative_categories is not None and "ambient_noise" in labels:
        ambient_idx = labels.index("ambient_noise")
        by_neg: Dict[str, Dict[str, int]] = defaultdict(lambda: {"total": 0, "fp": 0})
        for t, p, cat in zip(y_true, y_pred, negative_categories):
            if t == ambient_idx:
                key = cat or "other_ambient"
                by_neg[key]["total"] += 1
                if p != ambient_idx:
                    by_neg[key]["fp"] += 1
        result["negative_false_positive_rate"] = {
            cat: {
                "total": v["total"],
                "false_positives": v["fp"],
                "fpr": round(v["fp"] / max(1, v["total"]), 4),
            }
            for cat, v in by_neg.items()
        }

    return result


GRINDER_AUDIO_CLASSES = frozenset({"electric_grinder", "hand_grinder"})


def reconstruct_audio_event_intervals(
    window_predictions: List[Dict[str, Any]],
    target_classes: Optional[Set[str]] = None,
    max_gap_ms: int = 600,
    min_confidence: float = 0.45,
) -> List[Dict[str, Any]]:
    """
    第7回レビュー §1: 音響モデルの時間窓ごとの推論結果からイベント区間 [startMs, endMs] を生成する。
    iOS MediaAnalysisBridge.swift / Android MediaAnalysisModule.kt と同一の結合規則（600msギャップ・信頼度0.45以上）を使用。
    """
    filtered = [
        w
        for w in window_predictions
        if float(w.get("confidence", 0.0)) >= min_confidence
        and (target_classes is None or w.get("eventClass") in target_classes)
        and w.get("eventClass") not in ("ambient_noise", "unknown", None)
    ]
    by_session: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
    for w in filtered:
        by_session[str(w.get("sessionId") or "")].append(w)

    intervals: List[Dict[str, Any]] = []
    for sid in sorted(by_session.keys()):
        wins = sorted(by_session[sid], key=lambda x: (int(x["startMs"]), int(x["endMs"])))
        for w in wins:
            st = int(w["startMs"])
            en = int(w["endMs"])
            cls = str(w["eventClass"])
            conf = float(w.get("confidence", 0.0))
            if (
                intervals
                and intervals[-1]["sessionId"] == sid
                and intervals[-1]["eventClass"] == cls
                and st <= intervals[-1]["endMs"] + max_gap_ms
            ):
                prev = intervals[-1]
                prev["endMs"] = max(prev["endMs"], en)
                prev["_confSum"] += conf
                prev["_count"] += 1
            else:
                intervals.append(
                    {
                        "sessionId": sid,
                        "eventClass": cls,
                        "startMs": st,
                        "endMs": en,
                        "_confSum": conf,
                        "_count": 1,
                    }
                )
    out: List[Dict[str, Any]] = []
    for seg in intervals:
        out.append(
            {
                "sessionId": seg["sessionId"],
                "eventClass": seg["eventClass"],
                "startMs": seg["startMs"],
                "endMs": seg["endMs"],
                "confidence": round(seg["_confSum"] / max(1, seg["_count"]), 4),
            }
        )
    return out


def _interval_iou_ms(a_start: int, a_end: int, b_start: int, b_end: int) -> float:
    inter = max(0, min(a_end, b_end) - max(a_start, b_start))
    if inter <= 0:
        return 0.0
    union = max(a_end, b_end) - min(a_start, b_start)
    return inter / union if union > 0 else 0.0


def evaluate_grind_intervals(
    gt_intervals: List[Dict[str, Any]],
    pred_intervals: List[Dict[str, Any]],
    iou_threshold: float = 0.25,
) -> Dict[str, Any]:
    """
    第7回レビュー §1: 予測グラインド区間と正解グラインド区間を比較し、
    開始時刻誤差・終了時刻誤差・区間検出率・未検出・誤検出を評価する。
    正解データが存在しない場合は評価不能 (status='unevaluable') を返す。
    """
    gt_grind = [
        g
        for g in gt_intervals
        if g.get("eventClass") in GRINDER_AUDIO_CLASSES or g.get("eventType") == "grinding"
    ]
    pred_grind = [
        p
        for p in pred_intervals
        if p.get("eventClass") in GRINDER_AUDIO_CLASSES or p.get("eventType") == "grinding"
    ]

    if not gt_grind:
        return {
            "status": "unevaluable",
            "reason": "no_ground_truth_grind_intervals",
            "gt_count": 0,
            "pred_count": len(pred_grind),
            "matched_count": 0,
            "missed_count": 0,
            "false_positive_count": len(pred_grind),
            "interval_detection_rate": None,
            "start_error_ms_mae": None,
            "end_error_ms_mae": None,
            "boundary_error_ms_mae": None,
        }

    # セッション単位で IoU 最大の1対1貪欲マッチングを実施
    gt_by_sess: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
    pred_by_sess: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
    for g in gt_grind:
        gt_by_sess[str(g.get("sessionId") or "")].append(g)
    for p in pred_grind:
        pred_by_sess[str(p.get("sessionId") or "")].append(p)

    start_errors: List[float] = []
    end_errors: List[float] = []
    matched_count = 0
    missed_count = 0
    fp_count = 0

    all_sids = sorted(set(gt_by_sess.keys()) | set(pred_by_sess.keys()))
    for sid in all_sids:
        gts = gt_by_sess.get(sid, [])
        preds = pred_by_sess.get(sid, [])
        cand_pairs: List[Tuple[float, int, int]] = []
        for gi, g in enumerate(gts):
            for pi, p in enumerate(preds):
                iou = _interval_iou_ms(
                    int(g["startMs"]), int(g["endMs"]), int(p["startMs"]), int(p["endMs"])
                )
                if iou >= iou_threshold:
                    cand_pairs.append((iou, gi, pi))
        cand_pairs.sort(reverse=True)
        used_g: Set[int] = set()
        used_p: Set[int] = set()
        for _iou, gi, pi in cand_pairs:
            if gi in used_g or pi in used_p:
                continue
            used_g.add(gi)
            used_p.add(pi)
            matched_count += 1
            start_errors.append(abs(int(gts[gi]["startMs"]) - int(preds[pi]["startMs"])))
            end_errors.append(abs(int(gts[gi]["endMs"]) - int(preds[pi]["endMs"])))
        missed_count += len(gts) - len(used_g)
        fp_count += len(preds) - len(used_p)

    det_rate = round(matched_count / len(gt_grind), 4)
    start_mae = round(sum(start_errors) / len(start_errors), 1) if start_errors else None
    end_mae = round(sum(end_errors) / len(end_errors), 1) if end_errors else None
    boundary_mae = (
        round((start_mae + end_mae) / 2.0, 1)
        if start_mae is not None and end_mae is not None
        else None
    )
    return {
        "status": "evaluated",
        "reason": None,
        "gt_count": len(gt_grind),
        "pred_count": len(pred_grind),
        "matched_count": matched_count,
        "missed_count": missed_count,
        "false_positive_count": fp_count,
        "interval_detection_rate": det_rate,
        "start_error_ms_mae": start_mae,
        "end_error_ms_mae": end_mae,
        "boundary_error_ms_mae": boundary_mae,
    }


def evaluate_adoption_gate(
    metrics: Dict[str, Any],
    task: str,
    tier: str = "personal_kitchen",
    tf_vs_tflite_max_abs_diff: Optional[float] = None,
    tf_vs_tflite_comparison: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """
    第6〜7回レビュー: 採用ティア別（experimental / personal_kitchen / public_release）に
    製品品質ゲートを厳格判定する。
    - NaN / Infinity は即座に拒否
    - 本番ティア（personal_kitchen / public_release）では必須評価値が未取得（None）の場合も通過させない（fail-closed）
    - TF vs TFLite 変換比較は全クラス含む独立テストデータでの最大誤差・平均誤差・分類一致率を検証
    """
    if tier not in ADOPTION_TIER_THRESHOLDS:
        raise ValueError(f"Unknown adoption tier: {tier}")
    cfg = ADOPTION_TIER_THRESHOLDS[tier]
    require_mandatory = bool(cfg.get("require_mandatory_metrics", True))
    reasons: List[str] = []

    def _is_bad_num(val: Any) -> bool:
        return isinstance(val, bool) or (
            isinstance(val, (int, float)) and (math.isnan(val) or math.isinf(val))
        )

    def _is_valid_num(val: Any) -> bool:
        return isinstance(val, (int, float)) and not isinstance(val, bool) and not math.isnan(val) and not math.isinf(val)

    for k in ("accuracy", "macro_f1_all_classes", "min_per_class_f1"):
        v = metrics.get(k)
        if not _is_valid_num(v):
            reasons.append(f"MISSING_OR_INVALID_METRIC:{k}={v}")

    # TF vs TFLite 変換前後比較（§2: 全クラス含む独立テストでの最大誤差・平均誤差・分類一致率）
    comp = tf_vs_tflite_comparison or metrics.get("tf_vs_tflite_comparison")
    eff_max_diff = (
        comp.get("max_abs_diff")
        if isinstance(comp, dict) and comp.get("max_abs_diff") is not None
        else tf_vs_tflite_max_abs_diff
    )
    if not _is_valid_num(eff_max_diff):
        reasons.append("MISSING_OR_INVALID_TF_VS_TFLITE_DIFF")
    elif float(eff_max_diff) > float(cfg["max_tf_tflite_diff"]):
        reasons.append(
            f"TF_VS_TFLITE_DIFF_EXCEEDED:{eff_max_diff}>{cfg['max_tf_tflite_diff']}"
        )

    if require_mandatory:
        if not isinstance(comp, dict):
            reasons.append("MISSING_FULL_TEST_TF_VS_TFLITE_COMPARISON")
        else:
            if comp.get("all_classes_covered") is not True:
                reasons.append("TF_VS_TFLITE_COMPARISON_NOT_ALL_CLASSES_COVERED")
            mean_d = comp.get("mean_abs_diff")
            agree = comp.get("classification_agreement_rate")
            if not _is_valid_num(mean_d):
                reasons.append("MISSING_OR_INVALID_TF_VS_TFLITE_MEAN_DIFF")
            elif float(mean_d) > float(cfg["max_tf_tflite_mean_diff"]):
                reasons.append(
                    f"TF_VS_TFLITE_MEAN_DIFF_EXCEEDED:{mean_d}>{cfg['max_tf_tflite_mean_diff']}"
                )
            if not _is_valid_num(agree):
                reasons.append("MISSING_OR_INVALID_TF_VS_TFLITE_AGREEMENT_RATE")
            elif float(agree) < float(cfg["min_tf_tflite_agreement_rate"]):
                reasons.append(
                    f"TF_VS_TFLITE_AGREEMENT_BELOW_TIER:{agree}<{cfg['min_tf_tflite_agreement_rate']}"
                )

    if cfg["require_all_classes"]:
        if metrics.get("all_classes_evaluated") is not True or metrics.get("unevaluated_classes"):
            reasons.append(f"UNEVALUATED_CLASSES:{metrics.get('unevaluated_classes')}")

    macro_f1 = float(metrics.get("macro_f1_all_classes")) if _is_valid_num(metrics.get("macro_f1_all_classes")) else -1.0
    if macro_f1 < float(cfg["min_macro_f1"]):
        reasons.append(f"MACRO_F1_BELOW_TIER:{macro_f1:.4f}<{cfg['min_macro_f1']}")

    min_cls_f1 = float(metrics.get("min_per_class_f1")) if _is_valid_num(metrics.get("min_per_class_f1")) else -1.0
    if min_cls_f1 < float(cfg["min_per_class_f1"]):
        reasons.append(f"MIN_PER_CLASS_F1_BELOW_TIER:{min_cls_f1:.4f}<{cfg['min_per_class_f1']}")

    min_sess = int(cfg["min_test_sessions_per_class"])
    if min_sess > 0:
        per_cls = metrics.get("per_class")
        if not isinstance(per_cls, dict) or not per_cls:
            reasons.append("MISSING_PER_CLASS_METRICS")
        else:
            for cls_name, cinfo in per_cls.items():
                ts = cinfo.get("test_sessions") if isinstance(cinfo, dict) else None
                if ts is None or not isinstance(ts, int) or ts < min_sess:
                    reasons.append(f"CLASS_TEST_SESSIONS_SHORTAGE:{cls_name}={ts}<{min_sess}")

    if task == "audio_event":
        gfpr = metrics.get("grinder_false_positive_rate")
        if gfpr is None:
            if require_mandatory:
                reasons.append("MISSING_MANDATORY_METRIC:grinder_false_positive_rate")
        elif _is_bad_num(gfpr) or float(gfpr) > float(cfg["max_grinder_fpr"]):
            reasons.append(f"GRINDER_FPR_EXCEEDED:{gfpr}>{cfg['max_grinder_fpr']}")

        afpr = metrics.get("ambient_false_positive_rate")
        if afpr is None:
            if require_mandatory:
                reasons.append("MISSING_MANDATORY_METRIC:ambient_false_positive_rate")
        elif _is_bad_num(afpr) or float(afpr) > float(cfg["max_ambient_fpr"]):
            reasons.append(f"AMBIENT_FPR_EXCEEDED:{afpr}>{cfg['max_ambient_fpr']}")

        g_eval = metrics.get("grind_interval_evaluation")
        gerr = (
            g_eval.get("boundary_error_ms_mae")
            if isinstance(g_eval, dict) and g_eval.get("boundary_error_ms_mae") is not None
            else metrics.get("grind_boundary_error_ms")
        )
        if gerr is None:
            if require_mandatory:
                reasons.append("MISSING_MANDATORY_METRIC:grind_boundary_error_ms")
        elif _is_bad_num(gerr) or float(gerr) > float(cfg["max_grind_boundary_error_ms"]):
            reasons.append(
                f"GRIND_BOUNDARY_ERROR_EXCEEDED:{gerr}ms>{cfg['max_grind_boundary_error_ms']}ms"
            )

        if require_mandatory:
            if not isinstance(g_eval, dict) or g_eval.get("status") != "evaluated":
                reasons.append("MISSING_MANDATORY_METRIC:grind_interval_evaluation")
            else:
                det_rate = g_eval.get("interval_detection_rate")
                if not _is_valid_num(det_rate):
                    reasons.append("MISSING_MANDATORY_METRIC:grind_interval_detection_rate")
                elif float(det_rate) < float(cfg["min_grind_interval_detection_rate"]):
                    reasons.append(
                        f"GRIND_INTERVAL_DETECTION_BELOW_TIER:{det_rate}<{cfg['min_grind_interval_detection_rate']}"
                    )

    # 単一モダリティ分類器のクラス混同（マルチモーダル工程認識とは区別してチェック）
    cls_rb = metrics.get(
        "classifier_paper_vs_grounds_confusion_rate",
        metrics.get("classifier_discard_vs_pour_confusion_rate"),
    )
    if cls_rb is None:
        if require_mandatory:
            reasons.append("MISSING_MANDATORY_METRIC:classifier_rinse_brew_proxy_confusion")
    elif _is_bad_num(cls_rb) or float(cls_rb) > float(cfg["max_rinse_brew_confusion"]):
        reasons.append(f"CLASSIFIER_RINSE_BREW_CONFUSION_EXCEEDED:{cls_rb}>{cfg['max_rinse_brew_confusion']}")

    if tier == "public_release":
        occ = metrics.get("occlusion_subset_metrics")
        if not occ or not _is_valid_num(occ.get("accuracy")) or float(occ.get("accuracy", 0.0)) < float(cfg["min_occlusion_recall"]):
            reasons.append("PUBLIC_RELEASE_OCCLUSION_BENCHMARK_MISSING_OR_BELOW_THRESHOLD")
        unk = metrics.get("unknown_equipment_metrics")
        if not unk or not _is_valid_num(unk.get("accuracy")) or float(unk.get("accuracy", 0.0)) < float(cfg["min_unknown_equipment_recall"]):
            reasons.append("PUBLIC_RELEASE_UNKNOWN_EQUIPMENT_BENCHMARK_MISSING_OR_BELOW_THRESHOLD")

    passed = len(reasons) == 0
    return {
        "tier": tier,
        "passed": passed,
        "deployableToProduction": bool(passed and cfg["deployable_to_production"]),
        "reasons": reasons,
    }


def check_training_preconditions(
    export_dir: Path,
    modality: str,
    require_confirmed: bool = True,
    mode: str = "production_full",
    revoked_exports: Optional[Set[str]] = None,
    revoked_sessions: Optional[Set[str]] = None,
    allow_synthetic_in_test: bool = False,
) -> Dict[str, Any]:
    """
    第6回レビュー §2: 品質監査を実際の学習開始条件として強制する。
    - 共通重大問題（利用許諾違反・セッション分割リーク）は画像・音声双方の学習を中止。
    - 画像側だけの問題（破損JPEG等）は画像学習のみ中止し、安全な音声側の学習は止めない。
    """
    audit = validate_dataset_quality(
        export_dir,
        require_confirmed=require_confirmed,
        mode=mode,
        revoked_exports=revoked_exports,
        revoked_sessions=revoked_sessions,
        allow_synthetic_in_test=allow_synthetic_in_test,
    )
    if audit["sharedCriticalIssues"]:
        raise RuntimeError(
            f"共通品質監査違反のため {modality} 学習を中止: {audit['sharedCriticalIssues']}"
        )
    mod_audit = audit[modality]
    if mod_audit["critical_issues"]:
        raise RuntimeError(
            f"{modality} 品質監査違反のため学習を中止: {mod_audit['critical_issues']}"
        )
    return audit


def compare_tf_vs_tflite_on_test_set(
    tf_model: Any,
    tflite_path: Path,
    x_test: Any,
    y_true: List[int],
    labels: List[str],
) -> Dict[str, Any]:
    """
    第7回レビュー §2: 全クラスを含む独立テストデータ全体で TensorFlow と TFLite の推論を比較し、
    最大誤差・平均誤差・分類結果一致率・クラスカバレッジを算出・保存する。
    """
    import numpy as np
    import tensorflow as tf

    x_arr = np.asarray(x_test, dtype=np.float32)
    n = int(x_arr.shape[0])
    if n == 0:
        return {
            "sample_count": 0,
            "classes_covered": [],
            "missing_classes": list(labels),
            "all_classes_covered": False,
            "max_abs_diff": None,
            "mean_abs_diff": None,
            "classification_agreement_rate": None,
        }

    tf_probs = np.asarray(tf_model.predict(x_arr, verbose=0), dtype=np.float32)
    interp = tf.lite.Interpreter(model_path=str(tflite_path))
    interp.allocate_tensors()
    in_idx = interp.get_input_details()[0]["index"]
    out_idx = interp.get_output_details()[0]["index"]

    tflite_rows: List[np.ndarray] = []
    for i in range(n):
        interp.set_tensor(in_idx, x_arr[i : i + 1])
        interp.invoke()
        tflite_rows.append(np.asarray(interp.get_tensor(out_idx)[0], dtype=np.float32))
    tflite_probs = np.stack(tflite_rows, axis=0)

    diffs = np.abs(tf_probs - tflite_probs)
    max_diff = float(np.max(diffs))
    mean_diff = float(np.mean(diffs))
    tf_pred = np.argmax(tf_probs, axis=1)
    tfl_pred = np.argmax(tflite_probs, axis=1)
    agreement = float(np.mean(tf_pred == tfl_pred))

    covered_idx = sorted(set(int(y) for y in y_true if 0 <= int(y) < len(labels)))
    covered_names = [labels[i] for i in covered_idx]
    missing_names = [c for c in labels if c not in covered_names]

    return {
        "sample_count": n,
        "classes_covered": covered_names,
        "missing_classes": missing_names,
        "all_classes_covered": len(missing_names) == 0,
        "max_abs_diff": round(max_diff, 6),
        "mean_abs_diff": round(mean_diff, 6),
        "classification_agreement_rate": round(agreement, 4),
    }


def train_visual_state_model(
    export_dir: Path,
    run_dir: Path,
    epochs: int,
    batch_size: int,
    execution_env: str,
    require_confirmed: bool,
    mode: str = "production_full",
    adoption_tier: str = "personal_kitchen",
    revoked_exports: Optional[Set[str]] = None,
    revoked_sessions: Optional[Set[str]] = None,
) -> Dict[str, Any]:
    # 学習開始前に必ず品質監査ゲートを強制実行（TensorFlow 未導入でも監査エラーが先に発火する）
    audit = check_training_preconditions(
        export_dir,
        modality="visual",
        require_confirmed=require_confirmed,
        mode=mode,
        revoked_exports=revoked_exports,
        revoked_sessions=revoked_sessions,
    )
    vis = audit["visual"]
    rows = vis["valid_rows"]
    train_rows = [r for r in rows if r["split"] == "train"]
    val_rows = [r for r in rows if r["split"] == "val"]
    test_rows = [r for r in rows if r["split"] == "test"]

    if vis["empty_splits"] or len(train_rows) < 20 or len(val_rows) < 5 or len(test_rows) < 5:
        raise RuntimeError(
            f"INSUFFICIENT_DATA: 実撮影学習データが不足または空分割あり "
            f"(train={len(train_rows)}, val={len(val_rows)}, test={len(test_rows)}, "
            f"empty_splits={vis['empty_splits']}, unconfirmed={vis['unconfirmed_count']}, "
            f"missing_files={len(vis['missing_files'])})."
        )

    import numpy as np
    import tensorflow as tf

    label_to_idx = {name: i for i, name in enumerate(DRIPPER_VISUAL_STATES)}

    def make_ds(subset: List[Dict[str, Any]], shuffle: bool) -> tf.data.Dataset:
        paths = [r["_resolvedPath"] for r in subset]
        ys = [label_to_idx[r["visualStateLabel"]] for r in subset]
        ds = tf.data.Dataset.from_tensor_slices((paths, ys))
        if shuffle:
            ds = ds.shuffle(len(paths), seed=42)

        def _load(path: tf.Tensor, label: tf.Tensor):
            raw = tf.io.read_file(path)
            img = tf.image.decode_jpeg(raw, channels=3)
            # 統一前処理（第4回レビュー §4）: Bilinear 224x224 RGB -> (pixel - 127.5) / 127.5
            img = tf.image.resize(img, [224, 224], method="bilinear")
            img = (tf.cast(img, tf.float32) - 127.5) / 127.5
            return img, label

        return (
            ds.map(_load, num_parallel_calls=tf.data.AUTOTUNE)
            .batch(batch_size)
            .prefetch(tf.data.AUTOTUNE)
        )

    train_ds = make_ds(train_rows, shuffle=True)
    val_ds = make_ds(val_rows, shuffle=False)
    test_ds = make_ds(test_rows, shuffle=False)

    # 第4回レビュー §4: 二重正規化を防ぐため include_preprocessing=False を明示指定！
    base = tf.keras.applications.MobileNetV3Small(
        input_shape=(224, 224, 3),
        include_top=False,
        weights="imagenet",
        pooling="avg",
        minimalistic=False,
        include_preprocessing=False,
    )
    base.trainable = False
    inputs = tf.keras.Input(shape=(224, 224, 3), name="rgb_normalized")
    x = base(inputs, training=False)
    x = tf.keras.layers.Dropout(0.25)(x)
    outputs = tf.keras.layers.Dense(
        len(DRIPPER_VISUAL_STATES), activation="softmax", name="probabilities"
    )(x)
    model = tf.keras.Model(inputs, outputs, name="dripper_state_mobilenetv3_small")
    model.compile(
        optimizer=tf.keras.optimizers.Adam(1e-3),
        loss="sparse_categorical_crossentropy",
        metrics=["accuracy"],
    )

    hist = model.fit(
        train_ds,
        validation_data=val_ds,
        epochs=epochs,
        callbacks=[
            tf.keras.callbacks.EarlyStopping(
                monitor="val_loss", patience=4, restore_best_weights=True
            )
        ],
    )

    y_true = [label_to_idx[r["visualStateLabel"]] for r in test_rows]
    test_sessions = [str(r.get("sessionId") or "") for r in test_rows]
    occ_flags = [
        bool(r.get("occluded")) or (r.get("captureCondition") == "occluded")
        for r in test_rows
    ]
    unk_eq_flags = [
        bool(r.get("unknownEquipment")) or not bool(r.get("equipmentModel"))
        for r in test_rows
    ]
    preds = model.predict(test_ds)
    y_pred = [int(np.argmax(p)) for p in preds]
    test_loss, _ = model.evaluate(test_ds, verbose=0)
    metrics = compute_classification_metrics(
        y_true,
        y_pred,
        DRIPPER_VISUAL_STATES,
        session_ids=test_sessions,
        occluded_flags=occ_flags,
        unknown_equipment_flags=unk_eq_flags,
    )
    metrics["test_loss"] = round(float(test_loss), 4)
    metrics["history"] = {
        k: [round(float(v), 4) for v in vals] for k, vals in hist.history.items()
    }

    run_dir.mkdir(parents=True, exist_ok=True)
    tflite_path = run_dir / "dripper_state_classifier.tflite"
    converter = tf.lite.TFLiteConverter.from_keras_model(model)
    converter.optimizations = [tf.lite.Optimize.DEFAULT]
    converter.target_spec.supported_types = [tf.float16]
    tflite_bytes = converter.convert()
    tflite_path.write_bytes(tflite_bytes)

    # 第7回レビュー §2: 全クラスを含む独立テストデータ全体で TF vs TFLite 変換前後を比較
    test_x_all = np.concatenate([batch_x.numpy() for batch_x, _ in test_ds], axis=0).astype(
        np.float32
    )
    tf_vs_tflite_comp = compare_tf_vs_tflite_on_test_set(
        model, tflite_path, test_x_all, y_true, DRIPPER_VISUAL_STATES
    )
    max_abs_diff = float(tf_vs_tflite_comp["max_abs_diff"])
    metrics["tf_vs_tflite_comparison"] = tf_vs_tflite_comp

    adoption_gate = evaluate_adoption_gate(
        metrics,
        task="visual_state",
        tier=adoption_tier,
        tf_vs_tflite_max_abs_diff=max_abs_diff,
        tf_vs_tflite_comparison=tf_vs_tflite_comp,
    )
    adoption_gates_by_tier = {
        t: evaluate_adoption_gate(
            metrics,
            task="visual_state",
            tier=t,
            tf_vs_tflite_max_abs_diff=max_abs_diff,
            tf_vs_tflite_comparison=tf_vs_tflite_comp,
        )
        for t in ("experimental", "personal_kitchen", "public_release")
    }
    metrics["adoption_gate"] = adoption_gate
    metrics["adoption_gates_by_tier"] = adoption_gates_by_tier

    now_iso = datetime.datetime.now(datetime.timezone.utc).isoformat()
    ds_version = str(
        audit["manifest"].get("datasetVersion")
        or audit["manifest"].get("exportId")
        or export_dir.name
    )
    manifest = {
        "task": "visual_state",
        "training_mode": mode,
        "adoption_tier": adoption_tier,
        "adoption_gate": adoption_gate,
        "adoption_gates_by_tier": adoption_gates_by_tier,
        "mobile_runtime_compatible": True,
        "model_id": "dripper_state_classifier",
        "model_version": f"dripper_state_classifier@{run_dir.name}",
        "training_run_id": run_dir.name,
        "label_schema_version": LABEL_SCHEMA_VERSION_VISUAL,
        "preprocessing_version": PREPROCESSING_VERSION_VISUAL,
        "dataset_version": ds_version,
        "trained_at_iso": now_iso,
        "execution_environment": execution_env,
        "executed_at_iso": now_iso,
        "python_version": platform.python_version(),
        "tensorflow_version": tf.__version__,
        "gpus": [d.name for d in tf.config.list_physical_devices("GPU")],
        "dataset_source": str(export_dir),
        "license_info": audit["manifest"].get("licenseInfo"),
        "source_licenses": audit["manifest"].get("sourceLicenses"),
        "split_policy": "grouped_by_session_id_no_leak",
        "split_counts": vis["split_counts"],
        "class_by_split": vis["class_by_split"],
        "labels": DRIPPER_VISUAL_STATES,
        "all_classes_evaluated": metrics["all_classes_evaluated"],
        "unevaluated_classes": metrics["unevaluated_classes"],
        "evaluation_summary": {
            "evaluation_scope": "single_modality_classifier",
            "accuracy": metrics["accuracy"],
            "macro_f1_all_classes": metrics["macro_f1_all_classes"],
            "macro_f1_evaluated_only": metrics["macro_f1_evaluated_only"],
            "min_per_class_f1": metrics["min_per_class_f1"],
            "classifier_paper_vs_grounds_confusion_rate": metrics.get(
                "classifier_paper_vs_grounds_confusion_rate"
            ),
            "occlusion_subset_metrics": metrics.get("occlusion_subset_metrics"),
            "unknown_equipment_metrics": metrics.get("unknown_equipment_metrics"),
        },
        "preprocessing_contract": {
            "preprocessing_version": PREPROCESSING_VERSION_VISUAL,
            "include_preprocessing_in_backbone": False,
            "resize_method": "bilinear",
            "shape": [1, 224, 224, 3],
            "dtype": "FLOAT32",
            "color_order": "RGB",
            "normalization": "(pixel - 127.5) / 127.5",
            "default_roi": {"x": 0.33, "y": 0.14, "width": 0.34, "height": 0.64},
        },
        "output_spec": {
            "shape": [1, len(DRIPPER_VISUAL_STATES)],
            "dtype": "FLOAT32",
            "activation": "SOFTMAX",
        },
        "tf_vs_tflite_max_abs_diff": round(max_abs_diff, 6),
        "tf_vs_tflite_comparison": tf_vs_tflite_comp,
        "quantization": "float16_weights_float32_io",
        "model_file": tflite_path.name,
        "model_sha256": sha256_file(tflite_path),
    }
    (run_dir / "run_manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    (run_dir / "metrics.json").write_text(
        json.dumps(metrics, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    print(
        f"Saved visual state run artifacts to {run_dir} "
        f"(tf_vs_tflite_diff={max_abs_diff:.6f}, gate_passed={adoption_gate['passed']})"
    )
    return {
        "run_dir": str(run_dir),
        "manifest": manifest,
        "metrics": metrics,
        "adoption_gate": adoption_gate,
    }


def compute_tf_logmel_windows_from_pcm(waveform: Any) -> List[Any]:
    """
    第6回レビュー §4: TensorFlow学習時に使用する実際の前処理関数。
    verify_logmel_parity.py からも同一関数を直接呼び出して数値比較を行う。
    入力: 16kHz mono float32 1D numpy配列。
    出力: List[np.ndarray] 各要素 shape=(96, 64, 1) float32。
    """
    import numpy as np
    import tensorflow as tf

    wf = np.asarray(waveform, dtype=np.float32).reshape(-1)
    if wf.shape[0] < AUDIO_STFT_FRAME_LENGTH:
        return []

    windows: List[np.ndarray] = []
    total_len = wf.shape[0]
    need_len = AUDIO_WINDOW_SAMPLES + (AUDIO_STFT_FRAME_LENGTH - AUDIO_STFT_FRAME_STEP)
    pos = 0
    while pos < total_len:
        chunk = wf[pos : pos + need_len]
        if chunk.shape[0] < AUDIO_STFT_FRAME_LENGTH:
            break
        if chunk.shape[0] < need_len:
            chunk = np.pad(chunk, (0, need_len - chunk.shape[0]))
        windows.append(chunk)
        if pos + need_len >= total_len:
            break
        pos += AUDIO_HOP_SAMPLES

    mel_w = tf.signal.linear_to_mel_weight_matrix(
        num_mel_bins=AUDIO_NUM_MEL_BINS,
        num_spectrogram_bins=AUDIO_STFT_FFT_LENGTH // 2 + 1,
        sample_rate=AUDIO_SAMPLE_RATE,
        lower_edge_hertz=AUDIO_MEL_LOWER_HZ,
        upper_edge_hertz=AUDIO_MEL_UPPER_HZ,
    )

    patches: List[np.ndarray] = []
    for chunk in windows:
        stft = tf.signal.stft(
            tf.convert_to_tensor(chunk, dtype=tf.float32),
            frame_length=AUDIO_STFT_FRAME_LENGTH,
            frame_step=AUDIO_STFT_FRAME_STEP,
            fft_length=AUDIO_STFT_FFT_LENGTH,
        )
        power = tf.square(tf.abs(stft))[:96, :]
        mel = tf.tensordot(power, mel_w, 1)
        log_mel = tf.math.log(mel + 1e-6)
        patches.append(tf.expand_dims(log_mel, axis=-1).numpy().astype(np.float32))
    return patches


def slice_waveform_to_logmel_windows(wav_path: str) -> List[Any]:
    """
    長時間音声クリップを最初の1秒で切り捨てず、全区間を 0.96s窓 (15360サンプル) /
    0.48sホップ (7680サンプル) へ分割し、統一契約の 64-bin Log-Mel [96, 64, 1] 配列を返す。
    """
    import numpy as np
    import tensorflow as tf

    raw = tf.io.read_file(wav_path)
    audio, _ = tf.audio.decode_wav(raw, desired_channels=1)
    waveform = tf.squeeze(audio, axis=-1).numpy().astype(np.float32)
    return compute_tf_logmel_windows_from_pcm(waveform)


def train_audio_event_model(
    export_dir: Path,
    run_dir: Path,
    epochs: int,
    batch_size: int,
    backbone: str,
    execution_env: str,
    require_confirmed: bool,
    mode: str = "production_full",
    adoption_tier: str = "personal_kitchen",
    revoked_exports: Optional[Set[str]] = None,
    revoked_sessions: Optional[Set[str]] = None,
) -> Dict[str, Any]:
    if backbone == "yamnet_end2end" and mode == "production_full":
        raise RuntimeError(
            "初期製品版オンデバイス推論は logmel_dscnn ([1,96,64,1] -> [1,8]) に統一されています。"
            "yamnet_end2end は --mode experimental_partial のみで実験実行できます。"
        )

    # 学習開始前に必ず品質監査ゲートを強制実行（TensorFlow 未導入でも監査エラーが先に発火する）
    audit = check_training_preconditions(
        export_dir,
        modality="audio",
        require_confirmed=require_confirmed,
        mode=mode,
        revoked_exports=revoked_exports,
        revoked_sessions=revoked_sessions,
    )
    aud = audit["audio"]
    rows = aud["valid_rows"]
    train_rows = [r for r in rows if r["split"] == "train"]
    val_rows = [r for r in rows if r["split"] == "val"]
    test_rows = [r for r in rows if r["split"] == "test"]

    if aud["empty_splits"] or len(train_rows) < 20 or len(val_rows) < 5 or len(test_rows) < 5:
        raise RuntimeError(
            f"INSUFFICIENT_DATA: 実録音学習データが不足または空分割あり "
            f"(train={len(train_rows)}, val={len(val_rows)}, test={len(test_rows)}, "
            f"empty_splits={aud['empty_splits']}, unconfirmed={aud['unconfirmed_count']}, "
            f"missing_files={len(aud['missing_files'])})."
        )

    import numpy as np
    import tensorflow as tf

    label_to_idx = {name: i for i, name in enumerate(AUDIO_EVENT_CLASSES)}

    def expand_windows(
        subset: List[Dict[str, Any]],
    ) -> Tuple[np.ndarray, np.ndarray, List[Optional[str]], List[str], List[Dict[str, Any]]]:
        xs: List[np.ndarray] = []
        ys: List[int] = []
        neg_cats: List[Optional[str]] = []
        sess_ids: List[str] = []
        win_metas: List[Dict[str, Any]] = []
        for r in subset:
            lbl_idx = label_to_idx[r["audioEventLabel"]]
            clip_start_ms = int(r.get("startMs", 0) or 0)
            clip_end_ms = int(r.get("endMs", clip_start_ms + 960) or (clip_start_ms + 960))
            patches = slice_waveform_to_logmel_windows(r["_resolvedPath"])
            for w_idx, p in enumerate(patches):
                w_start = clip_start_ms + w_idx * 480
                w_end = min(clip_end_ms, w_start + 960) if clip_end_ms > w_start else (w_start + 960)
                xs.append(p)
                ys.append(lbl_idx)
                neg_cats.append(r.get("negativeCategory"))
                sess_ids.append(str(r.get("sessionId") or ""))
                win_metas.append(
                    {
                        "sessionId": str(r.get("sessionId") or ""),
                        "startMs": w_start,
                        "endMs": w_end,
                    }
                )
        return np.stack(xs), np.array(ys, dtype=np.int32), neg_cats, sess_ids, win_metas

    if backbone == "yamnet_end2end":
        # YAMNet を使用する場合はオンデバイスで単体完結するエンドツーエンド統合モデルのみ許可
        # （埋め込み抽出器なしの 1024次元ヘッド単体出力は禁止）
        import tensorflow_hub as hub  # type: ignore

        yamnet_layer = hub.KerasLayer(
            "https://tfhub.dev/google/yamnet/1", trainable=False
        )

        def load_raw_windows(
            subset: List[Dict[str, Any]],
        ) -> Tuple[np.ndarray, np.ndarray, List[Optional[str]], List[str], List[Dict[str, Any]]]:
            xs: List[np.ndarray] = []
            ys: List[int] = []
            neg_cats: List[Optional[str]] = []
            sess_ids: List[str] = []
            win_metas: List[Dict[str, Any]] = []
            for r in subset:
                raw = tf.io.read_file(r["_resolvedPath"])
                audio, _ = tf.audio.decode_wav(raw, desired_channels=1)
                wf = tf.squeeze(audio, axis=-1).numpy().astype(np.float32)
                lbl_idx = label_to_idx[r["audioEventLabel"]]
                clip_start_ms = int(r.get("startMs", 0) or 0)
                clip_end_ms = int(r.get("endMs", clip_start_ms + 960) or (clip_start_ms + 960))
                pos = 0
                w_idx = 0
                while pos < wf.shape[0]:
                    chunk = wf[pos : pos + AUDIO_WINDOW_SAMPLES]
                    if chunk.shape[0] < AUDIO_STFT_FRAME_LENGTH:
                        break
                    if chunk.shape[0] < AUDIO_WINDOW_SAMPLES:
                        chunk = np.pad(chunk, (0, AUDIO_WINDOW_SAMPLES - chunk.shape[0]))
                    w_start = clip_start_ms + w_idx * 480
                    w_end = min(clip_end_ms, w_start + 960) if clip_end_ms > w_start else (w_start + 960)
                    xs.append(chunk)
                    ys.append(lbl_idx)
                    neg_cats.append(r.get("negativeCategory"))
                    sess_ids.append(str(r.get("sessionId") or ""))
                    win_metas.append(
                        {
                            "sessionId": str(r.get("sessionId") or ""),
                            "startMs": w_start,
                            "endMs": w_end,
                        }
                    )
                    w_idx += 1
                    if pos + AUDIO_WINDOW_SAMPLES >= wf.shape[0]:
                        break
                    pos += AUDIO_HOP_SAMPLES
            return np.stack(xs), np.array(ys, dtype=np.int32), neg_cats, sess_ids, win_metas

        x_train, y_train, _, _, _ = load_raw_windows(train_rows)
        x_val, y_val, _, _, _ = load_raw_windows(val_rows)
        x_test, y_test, test_neg_cats, test_sess_ids, test_win_metas = load_raw_windows(test_rows)

        wf_in = tf.keras.Input(shape=(AUDIO_WINDOW_SAMPLES,), name="pcm_16khz_096s")
        # バッチ単位でYAMNet埋め込みを抽出して1グラフへ統合
        def _embed_batch(batch_wf):
            return tf.map_fn(
                lambda w: tf.reduce_mean(yamnet_layer(w)[1], axis=0),
                batch_wf,
                fn_output_signature=tf.float32,
            )

        emb = tf.keras.layers.Lambda(_embed_batch, name="yamnet_embed")(wf_in)
        h = tf.keras.layers.Dense(128, activation="relu")(emb)
        h = tf.keras.layers.Dropout(0.3)(h)
        out = tf.keras.layers.Dense(
            len(AUDIO_EVENT_CLASSES), activation="softmax", name="probabilities"
        )(h)
        model = tf.keras.Model(wf_in, out, name="coffee_audio_yamnet_end2end")
        input_spec = {
            "format": "pcm_16khz_096s_yamnet_end2end",
            "shape": [1, AUDIO_WINDOW_SAMPLES],
            "dtype": "FLOAT32",
            "window_ms": 960,
            "hop_ms": 480,
        }
    else:
        # 採用標準オンデバイス形式: log_mel_64_window_v1 ([1, 96, 64, 1] -> [1, 8])
        x_train, y_train, _, _, _ = expand_windows(train_rows)
        x_val, y_val, _, _, _ = expand_windows(val_rows)
        x_test, y_test, test_neg_cats, test_sess_ids, test_win_metas = expand_windows(test_rows)

        model = tf.keras.Sequential(
            [
                tf.keras.Input(shape=(96, 64, 1), name="log_mel_64"),
                tf.keras.layers.Conv2D(24, (3, 3), padding="same", activation="relu"),
                tf.keras.layers.BatchNormalization(),
                tf.keras.layers.MaxPool2D((2, 2)),
                tf.keras.layers.SeparableConv2D(48, (3, 3), padding="same", activation="relu"),
                tf.keras.layers.BatchNormalization(),
                tf.keras.layers.MaxPool2D((2, 2)),
                tf.keras.layers.SeparableConv2D(96, (3, 3), padding="same", activation="relu"),
                tf.keras.layers.GlobalAveragePooling2D(),
                tf.keras.layers.Dropout(0.25),
                tf.keras.layers.Dense(
                    len(AUDIO_EVENT_CLASSES), activation="softmax", name="probabilities"
                ),
            ],
            name="coffee_audio_logmel_dscnn",
        )
        input_spec = {
            "format": "log_mel_64_window_v1",
            "shape": [1, 96, 64, 1],
            "dtype": "FLOAT32",
            "sample_rate_hz": AUDIO_SAMPLE_RATE,
            "window_ms": 960,
            "hop_ms": 480,
            "stft": {
                "frame_length": AUDIO_STFT_FRAME_LENGTH,
                "frame_step": AUDIO_STFT_FRAME_STEP,
                "fft_length": AUDIO_STFT_FFT_LENGTH,
            },
            "mel": {
                "num_bins": AUDIO_NUM_MEL_BINS,
                "lower_hz": AUDIO_MEL_LOWER_HZ,
                "upper_hz": AUDIO_MEL_UPPER_HZ,
                "log_offset": 1e-6,
            },
        }

    model.compile(
        optimizer=tf.keras.optimizers.Adam(1e-3),
        loss="sparse_categorical_crossentropy",
        metrics=["accuracy"],
    )
    hist = model.fit(
        x_train,
        y_train,
        validation_data=(x_val, y_val),
        epochs=epochs,
        batch_size=batch_size,
        callbacks=[
            tf.keras.callbacks.EarlyStopping(
                monitor="val_loss", patience=5, restore_best_weights=True
            )
        ],
    )

    preds = model.predict(x_test)
    y_pred = [int(np.argmax(p)) for p in preds]
    y_conf = [float(np.max(p)) for p in preds]
    test_loss, _ = model.evaluate(x_test, y_test, verbose=0)
    metrics = compute_classification_metrics(
        y_test.tolist(),
        y_pred,
        AUDIO_EVENT_CLASSES,
        negative_categories=test_neg_cats,
        session_ids=test_sess_ids,
    )
    # 第7回レビュー §1: 時間窓ごとの推論結果からグラインド区間を再構築し、正解区間と比較評価
    window_preds_for_intervals = [
        {
            "sessionId": meta["sessionId"],
            "startMs": meta["startMs"],
            "endMs": meta["endMs"],
            "eventClass": AUDIO_EVENT_CLASSES[p_idx],
            "confidence": conf,
        }
        for meta, p_idx, conf in zip(test_win_metas, y_pred, y_conf)
    ]
    pred_grind_intervals = reconstruct_audio_event_intervals(
        window_preds_for_intervals, target_classes=set(GRINDER_AUDIO_CLASSES)
    )
    gt_grind_intervals = [
        {
            "sessionId": str(r.get("sessionId") or ""),
            "eventClass": str(r.get("audioEventLabel") or ""),
            "startMs": int(r.get("startMs", 0) or 0),
            "endMs": int(r.get("endMs", 0) or 0),
        }
        for r in test_rows
        if r.get("audioEventLabel") in GRINDER_AUDIO_CLASSES
    ]
    grind_eval = evaluate_grind_intervals(gt_grind_intervals, pred_grind_intervals)
    metrics["grind_interval_evaluation"] = grind_eval
    metrics["grind_start_error_ms_mae"] = grind_eval.get("start_error_ms_mae")
    metrics["grind_end_error_ms_mae"] = grind_eval.get("end_error_ms_mae")
    metrics["grind_boundary_error_ms"] = grind_eval.get("boundary_error_ms_mae")

    metrics["test_loss"] = round(float(test_loss), 4)
    metrics["window_counts"] = {
        "train": int(x_train.shape[0]),
        "val": int(x_val.shape[0]),
        "test": int(x_test.shape[0]),
    }
    metrics["history"] = {
        k: [round(float(v), 4) for v in vals] for k, vals in hist.history.items()
    }

    run_dir.mkdir(parents=True, exist_ok=True)
    tflite_path = run_dir / "coffee_audio_classifier.tflite"
    converter = tf.lite.TFLiteConverter.from_keras_model(model)
    converter.optimizations = [tf.lite.Optimize.DEFAULT]
    converter.target_spec.supported_types = [tf.float16]
    tflite_path.write_bytes(converter.convert())

    # 第7回レビュー §2: 全クラスを含む独立テストデータ全体で TF vs TFLite 変換前後を比較
    tf_vs_tflite_comp = compare_tf_vs_tflite_on_test_set(
        model, tflite_path, x_test, y_test.tolist(), AUDIO_EVENT_CLASSES
    )
    max_abs_diff = float(tf_vs_tflite_comp["max_abs_diff"])
    metrics["tf_vs_tflite_comparison"] = tf_vs_tflite_comp

    adoption_gate = evaluate_adoption_gate(
        metrics,
        task="audio_event",
        tier=adoption_tier,
        tf_vs_tflite_max_abs_diff=max_abs_diff,
        tf_vs_tflite_comparison=tf_vs_tflite_comp,
    )
    adoption_gates_by_tier = {
        t: evaluate_adoption_gate(
            metrics,
            task="audio_event",
            tier=t,
            tf_vs_tflite_max_abs_diff=max_abs_diff,
            tf_vs_tflite_comparison=tf_vs_tflite_comp,
        )
        for t in ("experimental", "personal_kitchen", "public_release")
    }
    metrics["adoption_gate"] = adoption_gate
    metrics["adoption_gates_by_tier"] = adoption_gates_by_tier

    now_iso = datetime.datetime.now(datetime.timezone.utc).isoformat()
    ds_version = str(
        audit["manifest"].get("datasetVersion")
        or audit["manifest"].get("exportId")
        or export_dir.name
    )
    manifest = {
        "task": "audio_event",
        "training_mode": mode,
        "adoption_tier": adoption_tier,
        "adoption_gate": adoption_gate,
        "adoption_gates_by_tier": adoption_gates_by_tier,
        "backbone": backbone,
        "mobile_runtime_compatible": backbone == "logmel_dscnn",
        "model_id": "coffee_audio_classifier",
        "model_version": f"coffee_audio_classifier@{run_dir.name}",
        "training_run_id": run_dir.name,
        "label_schema_version": LABEL_SCHEMA_VERSION_AUDIO,
        "preprocessing_version": (
            PREPROCESSING_VERSION_AUDIO
            if backbone == "logmel_dscnn"
            else "experimental_yamnet_pcm_16khz_096s"
        ),
        "dataset_version": ds_version,
        "trained_at_iso": now_iso,
        "execution_environment": execution_env,
        "executed_at_iso": now_iso,
        "python_version": platform.python_version(),
        "tensorflow_version": tf.__version__,
        "gpus": [d.name for d in tf.config.list_physical_devices("GPU")],
        "dataset_source": str(export_dir),
        "license_info": audit["manifest"].get("licenseInfo"),
        "source_licenses": audit["manifest"].get("sourceLicenses"),
        "split_policy": "grouped_by_session_id_no_leak",
        "clip_split_counts": aud["split_counts"],
        "window_split_counts": metrics["window_counts"],
        "class_by_split": aud["class_by_split"],
        "labels": AUDIO_EVENT_CLASSES,
        "all_classes_evaluated": metrics["all_classes_evaluated"],
        "unevaluated_classes": metrics["unevaluated_classes"],
        "evaluation_summary": {
            "evaluation_scope": "single_modality_classifier",
            "accuracy": metrics["accuracy"],
            "macro_f1_all_classes": metrics["macro_f1_all_classes"],
            "macro_f1_evaluated_only": metrics["macro_f1_evaluated_only"],
            "min_per_class_f1": metrics["min_per_class_f1"],
            "grinder_false_positive_rate": metrics.get("grinder_false_positive_rate"),
            "ambient_false_positive_rate": metrics.get("ambient_false_positive_rate"),
            "classifier_discard_vs_pour_confusion_rate": metrics.get(
                "classifier_discard_vs_pour_confusion_rate"
            ),
            "grind_interval_evaluation": grind_eval,
            "grind_boundary_error_ms": metrics.get("grind_boundary_error_ms"),
            "negative_false_positive_rate": metrics.get("negative_false_positive_rate"),
        },
        "input_spec": input_spec,
        "output_spec": {
            "shape": [1, len(AUDIO_EVENT_CLASSES)],
            "dtype": "FLOAT32",
            "activation": "SOFTMAX",
        },
        "tf_vs_tflite_max_abs_diff": round(max_abs_diff, 6),
        "tf_vs_tflite_comparison": tf_vs_tflite_comp,
        "quantization": "float16_weights_float32_io",
        "model_file": tflite_path.name,
        "model_sha256": sha256_file(tflite_path),
    }
    (run_dir / "run_manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    (run_dir / "metrics.json").write_text(
        json.dumps(metrics, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    print(
        f"Saved audio event run artifacts to {run_dir} "
        f"(tf_vs_tflite_diff={max_abs_diff:.6f}, gate_passed={adoption_gate['passed']})"
    )
    return {
        "run_dir": str(run_dir),
        "manifest": manifest,
        "metrics": metrics,
        "adoption_gate": adoption_gate,
    }


def main() -> int:
    parser = argparse.ArgumentParser(
        description="CoffeeVideoMemo 9-state Visual & 8-class Audio Quality Audit, Merge & Training Pipeline"
    )
    parser.add_argument(
        "--task",
        choices=["inspect", "merge", "visual_state", "audio_event"],
        required=True,
    )
    parser.add_argument("--export-dir", type=Path, required=False)
    parser.add_argument("--merge-exports", type=Path, nargs="+", default=[])
    parser.add_argument("--merged-out", type=Path, required=False)
    parser.add_argument("--dataset-version", type=str, default="dataset-v1")
    parser.add_argument("--split-registry", type=Path, required=False)
    parser.add_argument("--runs-dir", type=Path, default=Path("ml/runs"))
    parser.add_argument("--epochs", type=int, default=20)
    parser.add_argument("--batch-size", type=int, default=16)
    parser.add_argument(
        "--mode",
        choices=["production_full", "experimental_partial"],
        default="production_full",
        help="production_full は全クラス＆全分割充足を要求、experimental_partial は実験用部分監査/学習",
    )
    parser.add_argument(
        "--adoption-tier",
        choices=["experimental", "personal_kitchen", "public_release"],
        default="personal_kitchen",
        help="採用基準ティア: experimental / personal_kitchen / public_release",
    )
    parser.add_argument(
        "--backbone",
        choices=["logmel_dscnn", "yamnet_end2end"],
        default="logmel_dscnn",
    )
    parser.add_argument(
        "--revoked-exports",
        type=str,
        nargs="*",
        default=[],
        help="利用許諾を撤回した exportId のリスト",
    )
    parser.add_argument(
        "--revoked-sessions",
        type=str,
        nargs="*",
        default=[],
        help="利用許諾を撤回した sessionId のリスト",
    )
    parser.add_argument(
        "--allow-unconfirmed",
        action="store_true",
        help="未確定の候補ラベルも監査対象に含める場合のみ指定（既定は個別確定済みのみ）",
    )
    parser.add_argument(
        "--env",
        default="colab" if "COLAB_GPU" in os.environ else "local",
    )
    args = parser.parse_args()

    revoked_exports = set(args.revoked_exports or [])
    revoked_sessions = set(args.revoked_sessions or [])

    if args.task == "merge":
        if not args.merge_exports or not args.merged_out:
            parser.error("--task merge requires --merge-exports and --merged-out")
        merged = merge_training_exports(
            source_paths=args.merge_exports,
            merged_out=args.merged_out,
            dataset_version=args.dataset_version,
            split_registry_path=args.split_registry,
            revoked_exports=revoked_exports,
            revoked_sessions=revoked_sessions,
        )
        print(json.dumps(merged, ensure_ascii=False, indent=2))
        return 0

    if not args.export_dir:
        parser.error("--export-dir is required for inspect / visual_state / audio_event")

    if args.task == "inspect":
        audit = validate_dataset_quality(
            args.export_dir,
            require_confirmed=not args.allow_unconfirmed,
            mode=args.mode,
            revoked_exports=revoked_exports,
            revoked_sessions=revoked_sessions,
        )
        print(
            json.dumps(
                {
                    "exportId": audit["manifest"].get("exportId"),
                    "datasetVersion": audit["manifest"].get("datasetVersion"),
                    "mode": audit["mode"],
                    "pathMode": audit["manifest"].get("pathMode", "legacy_v1"),
                    "splitLeakVerified": audit["splitLeakVerified"],
                    "hasCriticalIssues": audit["hasCriticalIssues"],
                    "sharedCriticalIssues": audit["sharedCriticalIssues"],
                    "criticalIssues": audit["criticalIssues"],
                    "warnings": audit["warnings"],
                    "issues": audit["issues"],
                    "visual": {
                        k: v for k, v in audit["visual"].items() if k != "valid_rows"
                    },
                    "audio": {
                        k: v for k, v in audit["audio"].items() if k != "valid_rows"
                    },
                },
                ensure_ascii=False,
                indent=2,
            )
        )
        return 2 if audit["hasCriticalIssues"] else 0

    stamp = datetime.datetime.now().strftime("%Y%m%d_%H%M%S")
    run_dir = args.runs_dir / f"{stamp}_{args.task}"
    if args.task == "visual_state":
        train_visual_state_model(
            args.export_dir,
            run_dir,
            args.epochs,
            args.batch_size,
            args.env,
            require_confirmed=not args.allow_unconfirmed,
            mode=args.mode,
            adoption_tier=args.adoption_tier,
            revoked_exports=revoked_exports,
            revoked_sessions=revoked_sessions,
        )
    else:
        train_audio_event_model(
            args.export_dir,
            run_dir,
            args.epochs,
            args.batch_size,
            args.backbone,
            args.env,
            require_confirmed=not args.allow_unconfirmed,
            mode=args.mode,
            adoption_tier=args.adoption_tier,
            revoked_exports=revoked_exports,
            revoked_sessions=revoked_sessions,
        )
    return 0


if __name__ == "__main__":
    sys.exit(main())
