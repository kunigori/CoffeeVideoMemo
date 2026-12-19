#!/usr/bin/env python3
"""
CoffeeVideoMemo — 状態認識（9状態）・音響イベント（8クラス）転移学習スクリプト（Colab / ローカル対応）

第3回レビュー §3・§4 / RECOGNITION.md §2.2・§2.3・§4 準拠:
- アプリ開発者モードから出力した `TrainingExports/<exportId>/`（`dataset_manifest.json` /
  `visual_frames.jsonl` / `audio_clips.jsonl`）を直接読み込む。
- 同一 `sessionId` のデータが train / val / test に跨らないことを学習前に必ず検証する。
- 学習実行時は `ml/runs/<YYYYMMDD_HHMMSS>_<task>/` へ `run_manifest.json`, `metrics.json`,
  混同行列, `train.log`, SHA-256, 書き出し済み `.tflite` を自動保存する。
- 注意: 本スクリプトは学習パイプライン定義であり、実撮影・実録音データ収集後に実行すること。
  未実行のまま学習済みとして扱ってはならない。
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
from typing import Any, Dict, List, Tuple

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


def verify_no_session_leak(records: List[Dict[str, Any]]) -> Tuple[bool, List[str]]:
    by_session: Dict[str, set] = defaultdict(set)
    for r in records:
        sid = r.get("sessionId")
        split = r.get("split")
        if sid and split:
            by_session[sid].add(split)
    leaked = [sid for sid, splits in by_session.items() if len(splits) > 1]
    return len(leaked) == 0, leaked


def inspect_export_dataset(export_dir: Path) -> Dict[str, Any]:
    manifest_path = export_dir / "dataset_manifest.json"
    if not manifest_path.exists():
        raise FileNotFoundError(f"dataset_manifest.json not found in {export_dir}")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    visual_rows = load_jsonl(export_dir / "visual_frames.jsonl")
    audio_rows = load_jsonl(export_dir / "audio_clips.jsonl")

    vis_ok, vis_leaks = verify_no_session_leak(visual_rows)
    aud_ok, aud_leaks = verify_no_session_leak(audio_rows)
    if not vis_ok or not aud_ok:
        raise RuntimeError(
            f"Session split leak detected! visual={vis_leaks}, audio={aud_leaks}"
        )

    vis_labeled = [
        r for r in visual_rows if r.get("visualStateLabel") in DRIPPER_VISUAL_STATES
    ]
    aud_labeled = [
        r for r in audio_rows if r.get("audioEventLabel") in AUDIO_EVENT_CLASSES
    ]

    return {
        "manifest": manifest,
        "visual_rows": vis_labeled,
        "audio_rows": aud_labeled,
        "visual_class_counts": dict(
            Counter(r["visualStateLabel"] for r in vis_labeled)
        ),
        "audio_class_counts": dict(
            Counter(r["audioEventLabel"] for r in aud_labeled)
        ),
    }


def compute_classification_metrics(
    y_true: List[int], y_pred: List[int], labels: List[str]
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

    return {
        "accuracy": round(correct / total, 4),
        "macro_f1": round(sum(f1s) / max(1, len(f1s)), 4),
        "per_class": per_class,
        "confusion_matrix": cm,
        "labels": labels,
    }


def train_visual_state_model(
    export_dir: Path,
    run_dir: Path,
    epochs: int,
    batch_size: int,
    execution_env: str,
) -> None:
    import numpy as np
    import tensorflow as tf

    info = inspect_export_dataset(export_dir)
    rows = [
        r
        for r in info["visual_rows"]
        if (r.get("roiCropPath") or r.get("framePath"))
        and Path(r.get("roiCropPath") or r["framePath"]).exists()
    ]
    train_rows = [r for r in rows if r["split"] == "train"]
    val_rows = [r for r in rows if r["split"] == "val"]
    test_rows = [r for r in rows if r["split"] == "test"]
    if len(train_rows) < 20 or len(val_rows) < 5 or len(test_rows) < 5:
        raise RuntimeError(
            f"実撮影学習データが不足しています (train={len(train_rows)}, val={len(val_rows)}, test={len(test_rows)}). "
            "各クラス十分な実機横画面データを収集してから実行してください。"
        )

    label_to_idx = {name: i for i, name in enumerate(DRIPPER_VISUAL_STATES)}

    def make_ds(subset: List[Dict[str, Any]], shuffle: bool) -> tf.data.Dataset:
        paths = [r.get("roiCropPath") or r["framePath"] for r in subset]
        ys = [label_to_idx[r["visualStateLabel"]] for r in subset]
        ds = tf.data.Dataset.from_tensor_slices((paths, ys))
        if shuffle:
            ds = ds.shuffle(len(paths), seed=42)

        def _load(path: tf.Tensor, label: tf.Tensor):
            raw = tf.io.read_file(path)
            img = tf.image.decode_jpeg(raw, channels=3)
            img = tf.image.resize(img, [224, 224])
            img = (tf.cast(img, tf.float32) - 127.5) / 127.5
            return img, label

        return ds.map(_load, num_parallel_calls=tf.data.AUTOTUNE).batch(batch_size).prefetch(tf.data.AUTOTUNE)

    train_ds = make_ds(train_rows, shuffle=True)
    val_ds = make_ds(val_rows, shuffle=False)
    test_ds = make_ds(test_rows, shuffle=False)

    base = tf.keras.applications.MobileNetV3Small(
        input_shape=(224, 224, 3),
        include_top=False,
        weights="imagenet",
        pooling="avg",
        minimalistic=False,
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

    manifest = {
        "task": "visual_state",
        "execution_environment": execution_env,
        "executed_at_iso": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "python_version": platform.python_version(),
        "tensorflow_version": tf.__version__,
        "gpus": [d.name for d in tf.config.list_physical_devices("GPU")],
        "dataset_source": str(export_dir),
        "license_info": info["manifest"].get("licenseInfo"),
        "split_policy": "grouped_by_session_id_no_leak",
        "split_counts": {
            "train": len(train_rows),
            "val": len(val_rows),
            "test": len(test_rows),
        },
        "class_counts": info["visual_class_counts"],
        "labels": DRIPPER_VISUAL_STATES,
        "input_spec": {
            "shape": [1, 224, 224, 3],
            "dtype": "FLOAT32",
            "color_order": "RGB",
            "normalization": "(pixel - 127.5) / 127.5",
        },
        "output_spec": {
            "shape": [1, len(DRIPPER_VISUAL_STATES)],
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
    print(f"Saved visual state run artifacts to {run_dir}")


def train_audio_event_model(
    export_dir: Path,
    run_dir: Path,
    epochs: int,
    batch_size: int,
    use_yamnet: bool,
    execution_env: str,
) -> None:
    import numpy as np
    import tensorflow as tf

    info = inspect_export_dataset(export_dir)
    rows = [
        r
        for r in info["audio_rows"]
        if r.get("audioClipPath") and Path(r["audioClipPath"]).exists()
    ]
    train_rows = [r for r in rows if r["split"] == "train"]
    val_rows = [r for r in rows if r["split"] == "val"]
    test_rows = [r for r in rows if r["split"] == "test"]
    if len(train_rows) < 20 or len(val_rows) < 5 or len(test_rows) < 5:
        raise RuntimeError(
            f"実録音学習データが不足しています (train={len(train_rows)}, val={len(val_rows)}, test={len(test_rows)}). "
            "複数グラインダー・注湯・廃棄・会話/環境音の実録音データを収集してから実行してください。"
        )

    label_to_idx = {name: i for i, name in enumerate(AUDIO_EVENT_CLASSES)}

    def wav_to_log_mel(path_str: str) -> np.ndarray:
        raw = tf.io.read_file(path_str)
        audio, _ = tf.audio.decode_wav(raw, desired_channels=1, desired_samples=16000)
        waveform = tf.squeeze(audio, axis=-1)
        stft = tf.signal.stft(waveform, frame_length=400, frame_step=160, fft_length=512)
        mag = tf.abs(stft)
        mel_w = tf.signal.linear_to_mel_weight_matrix(
            num_mel_bins=64,
            num_spectrogram_bins=257,
            sample_rate=16000,
            lower_edge_hertz=80.0,
            upper_edge_hertz=7600.0,
        )
        mel = tf.tensordot(tf.square(mag), mel_w, 1)
        log_mel = tf.math.log(mel + 1e-6)
        return tf.expand_dims(log_mel, axis=-1).numpy().astype(np.float32)

    if use_yamnet:
        # YAMNet (TF-Hub / Kaggle Models) の 1024次元埋め込みに対する軽量転移学習ヘッド
        import tensorflow_hub as hub  # type: ignore

        yamnet = hub.load("https://tfhub.dev/google/yamnet/1")

        def extract_yamnet_embed(path_str: str) -> np.ndarray:
            raw = tf.io.read_file(path_str)
            audio, _ = tf.audio.decode_wav(raw, desired_channels=1)
            waveform = tf.squeeze(audio, axis=-1)
            _, embeddings, _ = yamnet(waveform)
            return tf.reduce_mean(embeddings, axis=0).numpy().astype(np.float32)

        x_train = np.stack([extract_yamnet_embed(r["audioClipPath"]) for r in train_rows])
        x_val = np.stack([extract_yamnet_embed(r["audioClipPath"]) for r in val_rows])
        x_test = np.stack([extract_yamnet_embed(r["audioClipPath"]) for r in test_rows])
        model = tf.keras.Sequential(
            [
                tf.keras.Input(shape=(1024,), name="yamnet_embedding"),
                tf.keras.layers.Dense(128, activation="relu"),
                tf.keras.layers.Dropout(0.3),
                tf.keras.layers.Dense(len(AUDIO_EVENT_CLASSES), activation="softmax"),
            ],
            name="coffee_audio_yamnet_head",
        )
        input_spec = {"shape": [1, 1024], "dtype": "FLOAT32", "feature": "yamnet_embedding_16khz"}
    else:
        # 完全オンデバイス完結 64-bin Log-Mel 軽量 DS-CNN
        x_train = np.stack([wav_to_log_mel(r["audioClipPath"]) for r in train_rows])
        x_val = np.stack([wav_to_log_mel(r["audioClipPath"]) for r in val_rows])
        x_test = np.stack([wav_to_log_mel(r["audioClipPath"]) for r in test_rows])
        in_shape = x_train.shape[1:]
        model = tf.keras.Sequential(
            [
                tf.keras.Input(shape=in_shape, name="log_mel_64"),
                tf.keras.layers.Conv2D(24, (3, 3), padding="same", activation="relu"),
                tf.keras.layers.MaxPool2D((2, 2)),
                tf.keras.layers.SeparableConv2D(48, (3, 3), padding="same", activation="relu"),
                tf.keras.layers.MaxPool2D((2, 2)),
                tf.keras.layers.SeparableConv2D(96, (3, 3), padding="same", activation="relu"),
                tf.keras.layers.GlobalAveragePooling2D(),
                tf.keras.layers.Dropout(0.25),
                tf.keras.layers.Dense(len(AUDIO_EVENT_CLASSES), activation="softmax"),
            ],
            name="coffee_audio_logmel_dscnn",
        )
        input_spec = {
            "shape": [1, int(in_shape[0]), int(in_shape[1]), 1],
            "dtype": "FLOAT32",
            "feature": "log_mel_64bin_16khz_1s",
        }

    y_train = np.array([label_to_idx[r["audioEventLabel"]] for r in train_rows])
    y_val = np.array([label_to_idx[r["audioEventLabel"]] for r in val_rows])
    y_test = [label_to_idx[r["audioEventLabel"]] for r in test_rows]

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
    test_loss, _ = model.evaluate(x_test, np.array(y_test), verbose=0)
    metrics = compute_classification_metrics(y_test, y_pred, AUDIO_EVENT_CLASSES)
    metrics["test_loss"] = round(float(test_loss), 4)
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
        "backbone": "yamnet_transfer_head" if use_yamnet else "logmel_64_dscnn",
        "execution_environment": execution_env,
        "executed_at_iso": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "python_version": platform.python_version(),
        "tensorflow_version": tf.__version__,
        "gpus": [d.name for d in tf.config.list_physical_devices("GPU")],
        "dataset_source": str(export_dir),
        "license_info": info["manifest"].get("licenseInfo"),
        "split_policy": "grouped_by_session_id_no_leak",
        "split_counts": {
            "train": len(train_rows),
            "val": len(val_rows),
            "test": len(test_rows),
        },
        "class_counts": info["audio_class_counts"],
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
        description="CoffeeVideoMemo 9-state Visual & 8-class Audio Training Pipeline"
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
    parser.add_argument("--use-yamnet", action="store_true")
    parser.add_argument(
        "--env",
        default="colab" if "COLAB_GPU" in os.environ else "local",
    )
    args = parser.parse_args()

    if args.task == "inspect":
        info = inspect_export_dataset(args.export_dir)
        print(
            json.dumps(
                {
                    "exportId": info["manifest"].get("exportId"),
                    "splitLeakVerified": True,
                    "visualLabeledCount": len(info["visual_rows"]),
                    "visualClassCounts": info["visual_class_counts"],
                    "audioLabeledCount": len(info["audio_rows"]),
                    "audioClassCounts": info["audio_class_counts"],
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
            args.export_dir, run_dir, args.epochs, args.batch_size, args.env
        )
    else:
        train_audio_event_model(
            args.export_dir,
            run_dir,
            args.epochs,
            args.batch_size,
            args.use_yamnet,
            args.env,
        )
    return 0


if __name__ == "__main__":
    sys.exit(main())
