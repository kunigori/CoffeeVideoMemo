#!/usr/bin/env python3
"""
学習済み mill_classifier.tflite / dripper_classifier.tflite の契約検証 & 配置整合チェックツール。

アプリ配置前後で以下を自動確認します（RECOGNITION.md §1・§4 準拠）:
  1. ml/output/ ・ ios/CoffeeVideoMemo/Models/ ・ android/app/src/main/assets/ の SHA-256 完全一致
  2. 入力テンソル形状 [1, 224, 224, 3] および dtype (float32)
  3. 出力クラス数（mill=4, dripper=7）および softmax 合計 ≈ 1.0 の確認
  4. 任意のテスト画像での Top-3 推論結果表示
"""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
from typing import List, Optional


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def verify_cross_platform_parity(
    repo_root: Path,
    models_dir: Path,
    file_name: str,
) -> str:
    src = models_dir / file_name
    ios_dst = repo_root / "ios" / "CoffeeVideoMemo" / "Models" / file_name
    android_dst = repo_root / "android" / "app" / "src" / "main" / "assets" / file_name

    if not src.exists():
        raise FileNotFoundError(f"モデルファイルが見つかりません: {src}")
    src_hash = sha256_file(src)
    print(f"\n[PARITY] {file_name} ({src.stat().st_size:,} bytes) sha256={src_hash}")

    for label, target in [("iOS", ios_dst), ("Android", android_dst)]:
        if not target.exists():
            raise FileNotFoundError(f"{label} 配置先が存在しません: {target}")
        target_hash = sha256_file(target)
        if target_hash != src_hash:
            raise ValueError(
                f"{label} モデル SHA-256 不一致: expected={src_hash}, actual={target_hash} ({target})"
            )
        print(f"  - {label:7s}: OK ({target.relative_to(repo_root)})")

    pbxproj = repo_root / "ios" / "CoffeeVideoMemo.xcodeproj" / "project.pbxproj"
    if pbxproj.exists():
        pbx_text = pbxproj.read_text(encoding="utf-8")
        if f"{file_name} in Resources" not in pbx_text:
            raise ValueError(
                f"Xcode project.pbxproj の Copy Bundle Resources に {file_name} が未登録です。"
            )
        print("  - Xcode  : Copy Bundle Resources 登録済み")

    return src_hash


def load_interpreter(model_path: Path):
    try:
        import tensorflow as tf

        return tf.lite.Interpreter(model_path=str(model_path))
    except ImportError:
        from tflite_runtime.interpreter import Interpreter

        return Interpreter(model_path=str(model_path))


def verify_model_runtime(
    model_path: Path,
    labels: List[str],
    sample_image: Optional[Path] = None,
) -> None:
    import numpy as np

    interpreter = load_interpreter(model_path)
    interpreter.allocate_tensors()

    in_det = interpreter.get_input_details()[0]
    out_det = interpreter.get_output_details()[0]
    in_shape = list(in_det["shape"])
    out_shape = list(out_det["shape"])

    print(f"[RUNTIME] {model_path.name}")
    print(f"  input : shape={in_shape}, dtype={in_det['dtype']}")
    print(f"  output: shape={out_shape}, dtype={out_det['dtype']}")

    if in_shape != [1, 224, 224, 3]:
        raise ValueError(f"入力形状が不正です: {in_shape} (期待値: [1, 224, 224, 3])")
    if in_det["dtype"] != np.float32:
        raise ValueError(f"入力 dtype が不正です: {in_det['dtype']} (期待値: float32)")
    if out_shape != [1, len(labels)]:
        raise ValueError(
            f"出力クラス数が一致しません: {out_shape} (期待値: [1, {len(labels)}])"
        )

    # 合成入力テンソルで softmax 確率合計 ≈ 1.0 を検証
    synthetic = np.zeros((1, 224, 224, 3), dtype=np.float32)
    interpreter.set_tensor(in_det["index"], synthetic)
    interpreter.invoke()
    syn_out = interpreter.get_tensor(out_det["index"])[0].astype(np.float32)
    prob_sum = float(np.sum(syn_out))
    if not (0.98 <= prob_sum <= 1.02):
        raise ValueError(f"出力確率合計が 1.0 から逸脱しています: sum={prob_sum:.4f}")
    print(f"  softmax: sum={prob_sum:.4f} (OK)")

    if sample_image is not None:
        from PIL import Image

        with Image.open(sample_image) as img:
            rgb = img.convert("RGB").resize((224, 224))
            arr = np.asarray(rgb, dtype=np.float32)

        tensor = np.expand_dims((arr - 127.5) / 127.5, axis=0).astype(np.float32)
        interpreter.set_tensor(in_det["index"], tensor)
        interpreter.invoke()
        scores = interpreter.get_tensor(out_det["index"])[0].astype(np.float32)
        ranked = sorted(
            zip(labels, scores.tolist()), key=lambda x: x[1], reverse=True
        )
        print(f"  sample inference ({sample_image.name}):")
        for lbl, sc in ranked[:3]:
            print(f"    - {lbl:22s}: {sc * 100:5.1f}%")
    print(f"[PASS] {model_path.name} は COFFEE VIDEO MEMO のネイティブ推論契約に適合しています。")


def main() -> None:
    parser = argparse.ArgumentParser(description="TFLite モデル契約＆配置整合検証ツール")
    parser.add_argument("--models-dir", type=Path, default=Path("ml/output"))
    parser.add_argument(
        "--labels-json",
        type=Path,
        default=Path(__file__).resolve().parent / "labels.json",
    )
    parser.add_argument(
        "--check-parity-only",
        action="store_true",
        help="TensorFlow 未導入環境向けに SHA-256 一致と Xcode リソース登録のみ検証する",
    )
    parser.add_argument("--mill-image", type=Path, default=None)
    parser.add_argument("--dripper-image", type=Path, default=None)
    args = parser.parse_args()

    repo_root = Path(__file__).resolve().parent.parent
    spec = json.loads(args.labels_json.read_text(encoding="utf-8"))

    for key, img_arg in [("mill", args.mill_image), ("dripper", args.dripper_image)]:
        model_spec = spec["models"][key]
        file_name = model_spec["fileName"]
        verify_cross_platform_parity(repo_root, args.models_dir, file_name)
        if not args.check_parity_only:
            verify_model_runtime(
                args.models_dir / file_name,
                model_spec["labels"],
                sample_image=img_arg,
            )


if __name__ == "__main__":
    main()
