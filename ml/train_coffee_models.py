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
import os
import platform
import sys
from collections import Counter, defaultdict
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
) -> Tuple[Optional[Path], bool]:
    """
    相対パスを export_dir 基準で解決する。
    旧形式（v1.0.0 端末絶対パス）の場合は frames/ または audio/ 以下を抽出してフォールバック解決し、
    migrated=True を返す（別端末・別ディレクトリへコピー後も学習可能）。
    """
    if not raw_path or not isinstance(raw_path, str):
        return None, False
    cleaned = raw_path.strip().replace("\\", "/")
    if cleaned.startswith("file://"):
        cleaned = cleaned[len("file://") :]

    # ポータブル相対パス（推奨形式）
    if not cleaned.startswith("/") and "://" not in cleaned:
        rel = cleaned.lstrip("./")
        return export_dir / rel, False

    # 旧形式（絶対パス）の安全な相対マイグレーション解決
    for marker in ("/frames/", "/audio/"):
        idx = cleaned.rfind(marker)
        if idx >= 0:
            rel = cleaned[idx + 1 :]
            return export_dir / rel, True
    basename = os.path.basename(cleaned)
    if basename:
        return export_dir / default_subdir / basename, True
    return None, False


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
) -> Dict[str, Any]:
    """
    学習前品質監査（第4回レビュー §1・§3）:
    - ポータブル相対パス解決 & 旧形式自動移行件数
    - sessionId リーク検証
    - sampleId 重複検出
    - 未確定候補ラベル・存在しないファイル・クラス不足・空分割の網羅報告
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

    issues: List[str] = []
    if not (vis_leak_ok and aud_leak_ok and all_leak_ok):
        issues.append(
            f"SESSION_SPLIT_LEAK: visual={vis_leaks}, audio={aud_leaks}, cross={all_leaks}"
        )

    def audit_modality(
        rows: List[Dict[str, Any]],
        label_field: str,
        valid_labels: List[str],
        primary_path_field: str,
        fallback_path_field: Optional[str],
        default_subdir: str,
    ) -> Dict[str, Any]:
        seen_ids = set()
        duplicate_ids: List[str] = []
        missing_files: List[str] = []
        unconfirmed_rows: List[str] = []
        migrated_legacy_paths = 0
        valid_rows: List[Dict[str, Any]] = []

        for r in rows:
            sid_sample = str(r.get("sampleId") or r.get("sampleKey") or "")
            if sid_sample:
                if sid_sample in seen_ids:
                    duplicate_ids.append(sid_sample)
                    continue
                seen_ids.add(sid_sample)

            # 確定状態の判定（v2 は groundTruthConfirmed / annotationStatus、旧 v1 はラベル存在時のみ候補扱い）
            is_confirmed = bool(
                r.get("groundTruthConfirmed") is True
                or r.get("annotationStatus") == "confirmed"
            )
            lbl = r.get(label_field)
            if lbl not in valid_labels or (require_confirmed and not is_confirmed):
                unconfirmed_rows.append(sid_sample)
                continue

            raw_p = r.get(primary_path_field) or (
                r.get(fallback_path_field) if fallback_path_field else None
            )
            resolved_p, was_migrated = resolve_portable_path(
                export_dir, raw_p, default_subdir
            )
            if was_migrated:
                migrated_legacy_paths += 1
            if resolved_p is None or not resolved_p.exists():
                missing_files.append(str(raw_p))
                continue

            enriched = dict(r)
            enriched["_resolvedPath"] = str(resolved_p)
            valid_rows.append(enriched)

        split_counts = Counter(r.get("split", "train") for r in valid_rows)
        empty_splits = [s for s in SPLITS if split_counts.get(s, 0) == 0]
        by_class_split = summarize_class_by_split(valid_rows, label_field)
        missing_classes = [c for c in valid_labels if c not in by_class_split]

        return {
            "valid_rows": valid_rows,
            "valid_count": len(valid_rows),
            "split_counts": {s: split_counts.get(s, 0) for s in SPLITS},
            "empty_splits": empty_splits,
            "duplicate_ids": duplicate_ids,
            "missing_files": missing_files,
            "unconfirmed_count": len(unconfirmed_rows),
            "migrated_legacy_paths": migrated_legacy_paths,
            "class_by_split": by_class_split,
            "missing_classes": missing_classes,
        }

    visual_audit = audit_modality(
        visual_raw,
        label_field="visualStateLabel",
        valid_labels=DRIPPER_VISUAL_STATES,
        primary_path_field="roiCropPath",
        fallback_path_field="framePath",
        default_subdir="frames",
    )
    audio_audit = audit_modality(
        audio_raw,
        label_field="audioEventLabel",
        valid_labels=AUDIO_EVENT_CLASSES,
        primary_path_field="audioClipPath",
        fallback_path_field=None,
        default_subdir="audio",
    )

    if visual_audit["duplicate_ids"]:
        issues.append(f"VISUAL_DUPLICATES: {len(visual_audit['duplicate_ids'])}")
    if audio_audit["duplicate_ids"]:
        issues.append(f"AUDIO_DUPLICATES: {len(audio_audit['duplicate_ids'])}")
    if visual_audit["missing_files"]:
        issues.append(f"VISUAL_MISSING_FILES: {len(visual_audit['missing_files'])}")
    if audio_audit["missing_files"]:
        issues.append(f"AUDIO_MISSING_FILES: {len(audio_audit['missing_files'])}")
    if visual_audit["unconfirmed_count"] > 0:
        issues.append(
            f"VISUAL_UNCONFIRMED_CANDIDATES: {visual_audit['unconfirmed_count']}"
        )
    if audio_audit["unconfirmed_count"] > 0:
        issues.append(
            f"AUDIO_UNCONFIRMED_CANDIDATES: {audio_audit['unconfirmed_count']}"
        )
    if visual_audit["empty_splits"]:
        issues.append(f"VISUAL_EMPTY_SPLITS: {visual_audit['empty_splits']}")
    if audio_audit["empty_splits"]:
        issues.append(f"AUDIO_EMPTY_SPLITS: {audio_audit['empty_splits']}")

    return {
        "manifest": manifest,
        "exportDir": str(export_dir),
        "splitLeakVerified": vis_leak_ok and aud_leak_ok and all_leak_ok,
        "issues": issues,
        "visual": visual_audit,
        "audio": audio_audit,
    }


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
) -> Dict[str, Any]:
    num_classes = len(labels)
    cm = [[0 for _ in range(num_classes)] for _ in range(num_classes)]
    for t, p in zip(y_true, y_pred):
        cm[t][p] += 1

    per_class: Dict[str, Dict[str, float]] = {}
    f1s: List[float] = []
    correct = sum(cm[i][i] for i in range(num_classes))
    total = max(1, len(y_true))

    for i, name in enumerate(labels):
        tp = cm[i][i]
        fp = sum(cm[r][i] for r in range(num_classes) if r != i)
        fn = sum(cm[i][c] for c in range(num_classes) if c != i)
        prec = tp / (tp + fp) if (tp + fp) > 0 else 0.0
        rec = tp / (tp + fn) if (tp + fn) > 0 else 0.0
        f1 = (2 * prec * rec / (prec + rec)) if (prec + rec) > 0 else 0.0
        per_class[name] = {
            "precision": round(prec, 4),
            "recall": round(rec, 4),
            "f1": round(f1, 4),
            "support": tp + fn,
        }
        if (tp + fn) > 0:
            f1s.append(f1)

    result: Dict[str, Any] = {
        "accuracy": round(correct / total, 4),
        "macro_f1": round(sum(f1s) / max(1, len(f1s)), 4),
        "per_class": per_class,
        "confusion_matrix": cm,
        "labels": labels,
    }

    # 負例（会話・音楽・換気扇・ケトル・その他生活音）に対する偽陽性率（FPR）算出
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


def train_visual_state_model(
    export_dir: Path,
    run_dir: Path,
    epochs: int,
    batch_size: int,
    execution_env: str,
    require_confirmed: bool,
) -> None:
    import numpy as np
    import tensorflow as tf

    audit = validate_dataset_quality(export_dir, require_confirmed=require_confirmed)
    if not audit["splitLeakVerified"]:
        raise RuntimeError(f"データ分割リークのため学習を中止: {audit['issues']}")

    vis = audit["visual"]
    rows = vis["valid_rows"]
    train_rows = [r for r in rows if r["split"] == "train"]
    val_rows = [r for r in rows if r["split"] == "val"]
    test_rows = [r for r in rows if r["split"] == "test"]

    if vis["empty_splits"] or len(train_rows) < 20 or len(val_rows) < 5 or len(test_rows) < 5:
        raise RuntimeError(
            f"実撮影学習データが不足または空分割あり "
            f"(train={len(train_rows)}, val={len(val_rows)}, test={len(test_rows)}, "
            f"empty_splits={vis['empty_splits']}, unconfirmed={vis['unconfirmed_count']}, "
            f"missing_files={len(vis['missing_files'])})."
        )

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
    preds = model.predict(test_ds)
    y_pred = [int(np.argmax(p)) for p in preds]
    test_loss, _ = model.evaluate(test_ds, verbose=0)
    metrics = compute_classification_metrics(y_true, y_pred, DRIPPER_VISUAL_STATES)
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

    # TF vs TFLite 推論数値一致チェック
    sample_batch = next(iter(test_ds))[0][:1].numpy()
    tf_out = model.predict(sample_batch, verbose=0)
    interp = tf.lite.Interpreter(model_path=str(tflite_path))
    interp.allocate_tensors()
    interp.set_tensor(interp.get_input_details()[0]["index"], sample_batch)
    interp.invoke()
    tflite_out = interp.get_tensor(interp.get_output_details()[0]["index"])
    max_abs_diff = float(np.max(np.abs(tf_out - tflite_out)))

    manifest = {
        "task": "visual_state",
        "execution_environment": execution_env,
        "executed_at_iso": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "python_version": platform.python_version(),
        "tensorflow_version": tf.__version__,
        "gpus": [d.name for d in tf.config.list_physical_devices("GPU")],
        "dataset_source": str(export_dir),
        "license_info": audit["manifest"].get("licenseInfo"),
        "split_policy": "grouped_by_session_id_no_leak",
        "split_counts": vis["split_counts"],
        "class_by_split": vis["class_by_split"],
        "labels": DRIPPER_VISUAL_STATES,
        "preprocessing_contract": {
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
    print(f"Saved visual state run artifacts to {run_dir} (tf_vs_tflite_diff={max_abs_diff:.6f})")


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

    if waveform.shape[0] < AUDIO_STFT_FRAME_LENGTH:
        return []

    windows: List[np.ndarray] = []
    # 全区間を 0.48s ホップでスライス（末尾はゼロパディング）
    total_len = waveform.shape[0]
    need_len = AUDIO_WINDOW_SAMPLES + (AUDIO_STFT_FRAME_LENGTH - AUDIO_STFT_FRAME_STEP)
    pos = 0
    while pos < total_len:
        chunk = waveform[pos : pos + need_len]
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


def train_audio_event_model(
    export_dir: Path,
    run_dir: Path,
    epochs: int,
    batch_size: int,
    backbone: str,
    execution_env: str,
    require_confirmed: bool,
) -> None:
    import numpy as np
    import tensorflow as tf

    audit = validate_dataset_quality(export_dir, require_confirmed=require_confirmed)
    if not audit["splitLeakVerified"]:
        raise RuntimeError(f"データ分割リークのため学習を中止: {audit['issues']}")

    aud = audit["audio"]
    rows = aud["valid_rows"]
    train_rows = [r for r in rows if r["split"] == "train"]
    val_rows = [r for r in rows if r["split"] == "val"]
    test_rows = [r for r in rows if r["split"] == "test"]

    if aud["empty_splits"] or len(train_rows) < 20 or len(val_rows) < 5 or len(test_rows) < 5:
        raise RuntimeError(
            f"実録音学習データが不足または空分割あり "
            f"(train={len(train_rows)}, val={len(val_rows)}, test={len(test_rows)}, "
            f"empty_splits={aud['empty_splits']}, unconfirmed={aud['unconfirmed_count']}, "
            f"missing_files={len(aud['missing_files'])})."
        )

    label_to_idx = {name: i for i, name in enumerate(AUDIO_EVENT_CLASSES)}

    def expand_windows(
        subset: List[Dict[str, Any]],
    ) -> Tuple[np.ndarray, np.ndarray, List[Optional[str]]]:
        xs: List[np.ndarray] = []
        ys: List[int] = []
        neg_cats: List[Optional[str]] = []
        for r in subset:
            lbl_idx = label_to_idx[r["audioEventLabel"]]
            patches = slice_waveform_to_logmel_windows(r["_resolvedPath"])
            for p in patches:
                xs.append(p)
                ys.append(lbl_idx)
                neg_cats.append(r.get("negativeCategory"))
        return np.stack(xs), np.array(ys, dtype=np.int32), neg_cats

    if backbone == "yamnet_end2end":
        # YAMNet を使用する場合はオンデバイスで単体完結するエンドツーエンド統合モデルのみ許可
        # （埋め込み抽出器なしの 1024次元ヘッド単体出力は禁止）
        import tensorflow_hub as hub  # type: ignore

        yamnet_layer = hub.KerasLayer(
            "https://tfhub.dev/google/yamnet/1", trainable=False
        )

        def load_raw_windows(
            subset: List[Dict[str, Any]],
        ) -> Tuple[np.ndarray, np.ndarray, List[Optional[str]]]:
            xs: List[np.ndarray] = []
            ys: List[int] = []
            neg_cats: List[Optional[str]] = []
            for r in subset:
                raw = tf.io.read_file(r["_resolvedPath"])
                audio, _ = tf.audio.decode_wav(raw, desired_channels=1)
                wf = tf.squeeze(audio, axis=-1).numpy().astype(np.float32)
                lbl_idx = label_to_idx[r["audioEventLabel"]]
                pos = 0
                while pos < wf.shape[0]:
                    chunk = wf[pos : pos + AUDIO_WINDOW_SAMPLES]
                    if chunk.shape[0] < AUDIO_STFT_FRAME_LENGTH:
                        break
                    if chunk.shape[0] < AUDIO_WINDOW_SAMPLES:
                        chunk = np.pad(chunk, (0, AUDIO_WINDOW_SAMPLES - chunk.shape[0]))
                    xs.append(chunk)
                    ys.append(lbl_idx)
                    neg_cats.append(r.get("negativeCategory"))
                    if pos + AUDIO_WINDOW_SAMPLES >= wf.shape[0]:
                        break
                    pos += AUDIO_HOP_SAMPLES
            return np.stack(xs), np.array(ys, dtype=np.int32), neg_cats

        x_train, y_train, _ = load_raw_windows(train_rows)
        x_val, y_val, _ = load_raw_windows(val_rows)
        x_test, y_test, test_neg_cats = load_raw_windows(test_rows)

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
        x_train, y_train, _ = expand_windows(train_rows)
        x_val, y_val, _ = expand_windows(val_rows)
        x_test, y_test, test_neg_cats = expand_windows(test_rows)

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
    test_loss, _ = model.evaluate(x_test, y_test, verbose=0)
    metrics = compute_classification_metrics(
        y_test.tolist(), y_pred, AUDIO_EVENT_CLASSES, negative_categories=test_neg_cats
    )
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

    manifest = {
        "task": "audio_event",
        "backbone": backbone,
        "execution_environment": execution_env,
        "executed_at_iso": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "python_version": platform.python_version(),
        "tensorflow_version": tf.__version__,
        "gpus": [d.name for d in tf.config.list_physical_devices("GPU")],
        "dataset_source": str(export_dir),
        "license_info": audit["manifest"].get("licenseInfo"),
        "split_policy": "grouped_by_session_id_no_leak",
        "clip_split_counts": aud["split_counts"],
        "window_split_counts": metrics["window_counts"],
        "class_by_split": aud["class_by_split"],
        "labels": AUDIO_EVENT_CLASSES,
        "input_spec": input_spec,
        "output_spec": {
            "shape": [1, len(AUDIO_EVENT_CLASSES)],
            "dtype": "FLOAT32",
            "activation": "SOFTMAX",
        },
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
    print(f"Saved audio event run artifacts to {run_dir}")


def main() -> int:
    parser = argparse.ArgumentParser(
        description="CoffeeVideoMemo 9-state Visual & 8-class Audio Quality Audit & Training Pipeline"
    )
    parser.add_argument(
        "--task",
        choices=["inspect", "visual_state", "audio_event"],
        required=True,
    )
    parser.add_argument("--export-dir", type=Path, required=True)
    parser.add_argument("--runs-dir", type=Path, default=Path("ml/runs"))
    parser.add_argument("--epochs", type=int, default=20)
    parser.add_argument("--batch-size", type=int, default=16)
    parser.add_argument(
        "--backbone",
        choices=["logmel_dscnn", "yamnet_end2end"],
        default="logmel_dscnn",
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

    if args.task == "inspect":
        audit = validate_dataset_quality(
            args.export_dir, require_confirmed=not args.allow_unconfirmed
        )
        print(
            json.dumps(
                {
                    "exportId": audit["manifest"].get("exportId"),
                    "pathMode": audit["manifest"].get("pathMode", "legacy_v1"),
                    "splitLeakVerified": audit["splitLeakVerified"],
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
        return 0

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
        )
    return 0


if __name__ == "__main__":
    sys.exit(main())
