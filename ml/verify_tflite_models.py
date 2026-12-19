#!/usr/bin/env python3
"""
学習済み mill_classifier.tflite / dripper_classifier.tflite の契約検証 & 単体推論プレビューツール。

アプリ配置前に以下を自動確認します:
  1. 入力テンソル形状 [1, 224, 224, 3] および dtype (float32 または uint8)
  2. 出力クラス数（mill=4, dripper=7）
  3. 任意のテスト画像での Top-3 推論結果表示
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
from typing import List, Optional


def load_interpreter(model_path: Path):
    try:
        import tensorflow as tf

        return tf.lite.Interpreter(model_path=str(model_path))
    except ImportError:
        from tflite_runtime.interpreter import Interpreter

        return Interpreter(model_path=str(model_path))


def verify_model(
    model_path: Path,
    labels: List[str],
    sample_image: Optional[Path] = None,
) -> None:
    import numpy as np

    if not model_path.exists():
        raise FileNotFoundError(f"モデルファイルが見つかりません: {model_path}")

    interpreter = load_interpreter(model_path)
    interpreter.allocate_tensors()

    in_det = interpreter.get_input_details()[0]
    out_det = interpreter.get_output_details()[0]
    in_shape = list(in_det["shape"])
    out_shape = list(out_det["shape"])

    print(f"\n[CHECK] {model_path.name}")
    print(f"  input : shape={in_shape}, dtype={in_det['dtype']}")
    print(f"  output: shape={out_shape}, dtype={out_det['dtype']}")

    if in_shape != [1, 224, 224, 3]:
        raise ValueError(f"入力形状が不正です: {in_shape} (期待値: [1, 224, 224, 3])")
    if out_shape != [1, len(labels)]:
        raise ValueError(
            f"出力クラス数が一致しません: {out_shape} (期待値: [1, {len(labels)}])"
        )

    if sample_image is not None:
        from PIL import Image

        with Image.open(sample_image) as img:
            rgb = img.convert("RGB").resize((224, 224))
            arr = np.asarray(rgb, dtype=np.float32)

        if in_det["dtype"] == np.uint8:
            tensor = np.expand_dims(arr.astype(np.uint8), axis=0)
        else:
            tensor = np.expand_dims((arr - 127.5) / 127.5, axis=0).astype(np.float32)

        interpreter.set_tensor(in_det["index"], tensor)
        interpreter.invoke()
        raw_out = interpreter.get_tensor(out_det["index"])[0]
        scores = (
            raw_out.astype(np.float32) / 255.0
            if out_det["dtype"] == np.uint8
            else raw_out.astype(np.float32)
        )
        ranked = sorted(
            zip(labels, scores.tolist()), key=lambda x: x[1], reverse=True
        )
        print(f"  sample inference ({sample_image.name}):")
        for lbl, sc in ranked[:3]:
            print(f"    - {lbl:22s}: {sc * 100:5.1f}%")
    print(f"[PASS] {model_path.name} は COFFEE VIDEO MEMO のネイティブ推論契約に適合しています。")


def main() -> None:
    parser = argparse.ArgumentParser(description="TFLite モデル契約検証ツール")
    parser.add_argument("--models-dir", type=Path, default=Path("ml/output"))
    parser.add_argument(
        "--labels-json",
        type=Path,
        default=Path(__file__).resolve().parent / "labels.json",
    )
    parser.add_argument("--mill-image", type=Path, default=None)
    parser.add_argument("--dripper-image", type=Path, default=None)
    args = parser.parse_args()

    spec = json.loads(args.labels_json.read_text(encoding="utf-8"))
    verify_model(
        args.models_dir / spec["models"]["mill"]["fileName"],
        spec["models"]["mill"]["labels"],
        sample_image=args.mill_image,
    )
    verify_model(
        args.models_dir / spec["models"]["dripper"]["fileName"],
        spec["models"]["dripper"]["labels"],
        sample_image=args.dripper_image,
    )


if __name__ == "__main__":
    main()
