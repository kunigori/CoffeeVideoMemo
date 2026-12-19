#!/usr/bin/env python3
"""
COFFEE VIDEO MEMO — コーヒー器具 TFLite 転移学習スクリプト (MobileNetV2)

学習対象:
  1. mill_classifier.tflite (4クラス):
     comandante / timemore / 1zpresso / none_or_other
  2. dripper_classifier.tflite (7クラス):
     hario_v60 / hario_switch / kalita_wave / timemore_b75 /
     cafec_flower / april_plastic_brewer / none_or_other

ネイティブ推論契約 (iOS CameraViewManager.swift / Android CameraViewModule.kt と厳密一致):
  - 入力テンソル: [1, 224, 224, 3] float32, 値域 [-1.0, 1.0] ((rgb - 127.5) / 127.5)
  - 出力テンソル: [1, num_classes] float32, softmax 確率分布 (合計 1.0)

使い方:
  python3 ml/train_equipment_models.py \
    --dataset-root ./dataset \
    --output-dir ./ml/output \
    --target all
"""

from __future__ import annotations

import argparse
import json
import math
import os
from pathlib import Path
from typing import Dict, List, Sequence, Tuple

IMAGE_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp", ".bmp"}
IMG_SIZE = 224


def load_label_spec(labels_json_path: Path) -> Dict:
    with labels_json_path.open("r", encoding="utf-8") as f:
        return json.load(f)


def ensure_dataset_skeleton(dataset_root: Path, spec: Dict) -> None:
    """データセットのフォルダ雛形を生成する"""
    for model_key, model_cfg in spec["models"].items():
        for label in model_cfg["labels"]:
            (dataset_root / model_key / label).mkdir(parents=True, exist_ok=True)


def audit_dataset_folder(
    model_dir: Path,
    expected_labels: Sequence[str],
    min_images_per_class: int = 8,
) -> Dict[str, int]:
    """各クラスフォルダの存在・画像枚数・破損チェックを行う"""
    from PIL import Image

    counts: Dict[str, int] = {}
    corrupt_files: List[Path] = []

    for label in expected_labels:
        class_dir = model_dir / label
        if not class_dir.exists():
            raise FileNotFoundError(
                f"クラスフォルダが見つかりません: {class_dir}\n"
                f"先に `--init-skeleton` でフォルダ雛形を作成し、画像を配置してください。"
            )
        valid_count = 0
        for p in sorted(class_dir.iterdir()):
            if not p.is_file() or p.suffix.lower() not in IMAGE_EXTENSIONS:
                continue
            try:
                with Image.open(p) as img:
                    img.verify()
                valid_count += 1
            except Exception:
                corrupt_files.append(p)
        counts[label] = valid_count

    if corrupt_files:
        joined = "\n  - ".join(str(p) for p in corrupt_files[:10])
        raise ValueError(
            f"破損している画像が {len(corrupt_files)} 件あります。削除または差し替えてください:\n  - {joined}"
        )

    insufficient = [
        f"{lbl} ({cnt}枚)" for lbl, cnt in counts.items() if cnt < min_images_per_class
    ]
    if insufficient:
        raise ValueError(
            f"学習に必要な最小枚数 ({min_images_per_class}枚/クラス) に達していないクラスがあります:\n"
            + ", ".join(insufficient)
            + "\n※実用精度の推奨は 30〜50枚/クラス（横アングル・照明違い）です。"
        )
    return counts


def compute_balanced_class_weights(counts: Dict[str, int], labels: Sequence[str]) -> Dict[int, float]:
    """クラス間の枚数偏りを補正する重みを算出する"""
    total = sum(counts[lbl] for lbl in labels)
    num_classes = len(labels)
    weights: Dict[int, float] = {}
    for idx, lbl in enumerate(labels):
        c = max(1, counts[lbl])
        weights[idx] = float(total) / (num_classes * c)
    return weights


def build_training_datasets(
    model_dir: Path,
    labels: Sequence[str],
    batch_size: int,
    val_split: float,
    seed: int,
):
    import tensorflow as tf

    common_kwargs = dict(
        directory=str(model_dir),
        labels="inferred",
        label_mode="categorical",
        class_names=list(labels),  # labels.json のインデックス順序を厳密に固定
        image_size=(IMG_SIZE, IMG_SIZE),
        batch_size=batch_size,
        shuffle=True,
        seed=seed,
        validation_split=val_split,
    )

    train_raw = tf.keras.utils.image_dataset_from_directory(
        subset="training",
        **common_kwargs,
    )
    val_raw = tf.keras.utils.image_dataset_from_directory(
        subset="validation",
        **common_kwargs,
    )

    # サイドビュー撮影を想定したデータ拡張（照明変動・わずかな傾き・カメラ距離違い）
    augmentation = tf.keras.Sequential(
        [
            tf.keras.layers.RandomFlip("horizontal"),
            tf.keras.layers.RandomRotation(0.08),
            tf.keras.layers.RandomZoom((-0.12, 0.15)),
            tf.keras.layers.RandomTranslation(0.08, 0.08),
            tf.keras.layers.RandomBrightness(factor=0.18),
            tf.keras.layers.RandomContrast(factor=0.18),
        ],
        name="side_view_augmentation",
    )

    def normalize_to_minus1_plus1(image, label):
        # ネイティブ iOS/Android の (rgb - 127.5) / 127.5 と完全に一致させる
        image = tf.cast(image, tf.float32)
        image = (image - 127.5) / 127.5
        return image, label

    def augment_and_normalize(image, label):
        image = augmentation(image, training=True)
        image = tf.clip_by_value(image, 0.0, 255.0)
        return normalize_to_minus1_plus1(image, label)

    autotune = tf.data.AUTOTUNE
    train_ds = (
        train_raw.map(augment_and_normalize, num_parallel_calls=autotune)
        .prefetch(autotune)
    )
    val_ds = (
        val_raw.map(normalize_to_minus1_plus1, num_parallel_calls=autotune)
        .prefetch(autotune)
    )
    return train_ds, val_ds


def build_classifier_model(num_classes: int, dropout_rate: float = 0.25):
    """
    MobileNetV2 転移学習モデルを構築する。
    重要: 入力は既に [-1.0, 1.0] 正規化済み float32 テンソルを受け取るため、
    グラフ内部での二重 preprocess_input を避け、モバイルネイティブ実装と完全一致させる。
    """
    import tensorflow as tf

    inputs = tf.keras.Input(shape=(IMG_SIZE, IMG_SIZE, 3), dtype=tf.float32, name="rgb_normalized")
    base_model = tf.keras.applications.MobileNetV2(
        input_shape=(IMG_SIZE, IMG_SIZE, 3),
        include_top=False,
        weights="imagenet",
    )
    base_model.trainable = False

    x = base_model(inputs, training=False)
    x = tf.keras.layers.GlobalAveragePooling2D(name="gap")(x)
    x = tf.keras.layers.Dropout(dropout_rate, name="head_dropout")(x)
    outputs = tf.keras.layers.Dense(
        num_classes,
        activation="softmax",
        dtype="float32",
        name="probabilities",
    )(x)

    model = tf.keras.Model(inputs=inputs, outputs=outputs, name="equipment_mobilenetv2")
    return model, base_model


def export_and_verify_tflite(
    model,
    output_path: Path,
    expected_num_classes: int,
    float16_weights: bool = False,
) -> None:
    import numpy as np
    import tensorflow as tf

    output_path.parent.mkdir(parents=True, exist_ok=True)
    converter = tf.lite.TFLiteConverter.from_keras_model(model)
    if float16_weights:
        converter.optimizations = [tf.lite.Optimize.DEFAULT]
        converter.target_spec.supported_types = [tf.float16]

    tflite_bytes = converter.convert()
    output_path.write_bytes(tflite_bytes)

    # 書き出し直後にネイティブ契約どおり推論できるか検証
    interpreter = tf.lite.Interpreter(model_content=tflite_bytes)
    interpreter.allocate_tensors()
    in_det = interpreter.get_input_details()[0]
    out_det = interpreter.get_output_details()[0]

    assert list(in_det["shape"]) == [1, IMG_SIZE, IMG_SIZE, 3], f"Unexpected input shape: {in_det['shape']}"
    assert in_det["dtype"] == np.float32, f"Unexpected input dtype: {in_det['dtype']}"
    assert list(out_det["shape"]) == [1, expected_num_classes], f"Unexpected output shape: {out_det['shape']}"
    assert out_det["dtype"] == np.float32, f"Unexpected output dtype: {out_det['dtype']}"

    dummy = np.zeros((1, IMG_SIZE, IMG_SIZE, 3), dtype=np.float32)
    interpreter.set_tensor(in_det["index"], dummy)
    interpreter.invoke()
    probs = interpreter.get_tensor(out_det["index"])[0]
    prob_sum = float(np.sum(probs))
    if not math.isclose(prob_sum, 1.0, rel_tol=1e-2, abs_tol=1e-2):
        raise RuntimeError(f"Softmax 出力の合計が 1.0 ではありません: {prob_sum}")

    size_mb = len(tflite_bytes) / (1024 * 1024)
    print(f"[OK] Exported & verified: {output_path} ({size_mb:.2f} MB, classes={expected_num_classes})")


def evaluate_confusion_matrix(model, val_ds, labels: Sequence[str]) -> Tuple[float, List[List[int]]]:
    import numpy as np

    y_true: List[int] = []
    y_pred: List[int] = []
    for batch_x, batch_y in val_ds:
        preds = model.predict(batch_x, verbose=0)
        y_true.extend(np.argmax(batch_y.numpy(), axis=1).tolist())
        y_pred.extend(np.argmax(preds, axis=1).tolist())

    n = len(labels)
    cm = [[0 for _ in range(n)] for _ in range(n)]
    correct = 0
    for t, p in zip(y_true, y_pred):
        cm[t][p] += 1
        if t == p:
            correct += 1

    acc = correct / max(1, len(y_true))
    print(f"\n=== Validation Accuracy: {acc * 100:.1f}% ({correct}/{len(y_true)}) ===")
    header = "actual \\ pred".ljust(22) + " ".join(lbl[:8].rjust(9) for lbl in labels)
    print(header)
    for idx, lbl in enumerate(labels):
        row = lbl[:20].ljust(22) + " ".join(str(v).rjust(9) for v in cm[idx])
        print(row)
    return acc, cm


def train_single_model(
    model_key: str,
    model_cfg: Dict,
    dataset_root: Path,
    output_dir: Path,
    epochs_head: int,
    epochs_finetune: int,
    batch_size: int,
    val_split: float,
    seed: int,
    min_images: int,
    float16_weights: bool,
) -> Path:
    import tensorflow as tf

    labels: List[str] = model_cfg["labels"]
    file_name: str = model_cfg["fileName"]
    model_dir = dataset_root / model_key

    print(f"\n============================================================")
    print(f"Training [{model_key}] -> {file_name} ({len(labels)} classes)")
    print(f"Labels (fixed index order): {labels}")
    print(f"============================================================")

    counts = audit_dataset_folder(model_dir, labels, min_images_per_class=min_images)
    for lbl in labels:
        print(f"  - {lbl}: {counts[lbl]} images")

    class_weights = compute_balanced_class_weights(counts, labels)
    train_ds, val_ds = build_training_datasets(
        model_dir=model_dir,
        labels=labels,
        batch_size=batch_size,
        val_split=val_split,
        seed=seed,
    )

    model, base_model = build_classifier_model(num_classes=len(labels))

    # Stage 1: ヘッドのみ学習
    model.compile(
        optimizer=tf.keras.optimizers.Adam(learning_rate=1e-3),
        loss=tf.keras.losses.CategoricalCrossentropy(label_smoothing=0.05),
        metrics=["accuracy"],
    )
    callbacks_stage1 = [
        tf.keras.callbacks.EarlyStopping(
            monitor="val_loss", patience=4, restore_best_weights=True
        ),
    ]
    print("\n--- Stage 1: Training classification head (base frozen) ---")
    model.fit(
        train_ds,
        validation_data=val_ds,
        epochs=epochs_head,
        class_weight=class_weights,
        callbacks=callbacks_stage1,
    )

    # Stage 2: 上位30層のみ微調整 (Fine-tuning)
    if epochs_finetune > 0:
        base_model.trainable = True
        for layer in base_model.layers[:-30]:
            layer.trainable = False

        model.compile(
            optimizer=tf.keras.optimizers.Adam(learning_rate=1e-5),
            loss=tf.keras.losses.CategoricalCrossentropy(label_smoothing=0.05),
            metrics=["accuracy"],
        )
        callbacks_stage2 = [
            tf.keras.callbacks.EarlyStopping(
                monitor="val_loss", patience=5, restore_best_weights=True
            ),
            tf.keras.callbacks.ReduceLROnPlateau(
                monitor="val_loss", factor=0.5, patience=2, min_lr=1e-6
            ),
        ]
        print("\n--- Stage 2: Fine-tuning top 30 MobileNetV2 layers ---")
        model.fit(
            train_ds,
            validation_data=val_ds,
            epochs=epochs_finetune,
            class_weight=class_weights,
            callbacks=callbacks_stage2,
        )

    evaluate_confusion_matrix(model, val_ds, labels)

    output_path = output_dir / file_name
    export_and_verify_tflite(
        model=model,
        output_path=output_path,
        expected_num_classes=len(labels),
        float16_weights=float16_weights,
    )
    return output_path


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="COFFEE VIDEO MEMO 器具識別 TFLite モデル学習スクリプト"
    )
    parser.add_argument(
        "--dataset-root",
        type=Path,
        default=Path("ml/dataset"),
        help="データセットルートディレクトリ (配下に mill/ と dripper/ を配置)",
    )
    parser.add_argument(
        "--output-dir",
        type=Path,
        default=Path("ml/output"),
        help=".tflite 出力先ディレクトリ",
    )
    parser.add_argument(
        "--labels-json",
        type=Path,
        default=Path(__file__).resolve().parent / "labels.json",
        help="ラベル定義 JSON パス",
    )
    parser.add_argument(
        "--target",
        choices=["all", "mill", "dripper"],
        default="all",
        help="学習するモデル (all / mill / dripper)",
    )
    parser.add_argument(
        "--init-skeleton",
        action="store_true",
        help="学習を行わずデータセットフォルダ雛形のみ作成する",
    )
    parser.add_argument("--epochs-head", type=int, default=15)
    parser.add_argument("--epochs-finetune", type=int, default=12)
    parser.add_argument("--batch-size", type=int, default=16)
    parser.add_argument("--val-split", type=float, default=0.2)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--min-images", type=int, default=8)
    parser.add_argument(
        "--float16-weights",
        action="store_true",
        help="重みをfloat16量子化してモデルサイズを約半分に圧縮する（入出力はfloat32維持）",
    )
    return parser.parse_args()


def main() -> None:
    args = parse_args()
    spec = load_label_spec(args.labels_json)

    if args.init_skeleton:
        ensure_dataset_skeleton(args.dataset_root, spec)
        print(f"[OK] Created dataset folder skeleton under: {args.dataset_root.resolve()}")
        for model_key, cfg in spec["models"].items():
            print(f"  {model_key}/ -> {', '.join(cfg['labels'])}")
        return

    os.environ.setdefault("TF_CPP_MIN_LOG_LEVEL", "2")
    targets = ["mill", "dripper"] if args.target == "all" else [args.target]
    for model_key in targets:
        train_single_model(
            model_key=model_key,
            model_cfg=spec["models"][model_key],
            dataset_root=args.dataset_root,
            output_dir=args.output_dir,
            epochs_head=args.epochs_head,
            epochs_finetune=args.epochs_finetune,
            batch_size=args.batch_size,
            val_split=args.val_split,
            seed=args.seed,
            min_images=args.min_images,
            float16_weights=args.float16_weights,
        )


if __name__ == "__main__":
    main()
