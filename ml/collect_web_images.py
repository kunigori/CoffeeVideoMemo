#!/usr/bin/env python3
"""
COFFEE VIDEO MEMO — Web画像自動収集・クレンジング・重複排除スクリプト

各器具クラスごとに検索クエリから Web 画像を収集し、以下を自動適用します:
  1. PIL で開ける有効な画像のみ残す（破損・HTML誤取得を自動除外）
  2. 極小画像 (< 120px) やバナー状の極端な縦横比を除外
  3. 64bit dHash による重複・酷似画像の自動排除
  4. RGB JPEG（最大辺 640px）へ正規化保存

注意: Web収集画像は個人検証・プロトタイプ学習用途を想定しています。
商用配布時は自前撮影画像または利用許諾済み画像へ差し替え・追加学習してください。
"""

from __future__ import annotations

import argparse
import json
import shutil
import tempfile
from pathlib import Path
from typing import Dict, List, Set

CLASS_SEARCH_QUERIES: Dict[str, Dict[str, List[str]]] = {
    "mill": {
        "comandante": [
            "Comandante C40 coffee grinder",
            "Comandante C40 MK4 hand coffee grinder",
            "Comandante manual coffee grinder wood",
        ],
        "timemore": [
            "Timemore Chestnut C2 C3 hand coffee grinder",
            "Timemore S3 manual coffee grinder",
            "Timemore Chestnut X C3S coffee grinder",
        ],
        "1zpresso": [
            "1Zpresso ZP6 K-Ultra hand coffee grinder",
            "1Zpresso JX Q2 manual coffee grinder",
            "1Zpresso J-Ultra X-Pro coffee grinder",
        ],
        "none_or_other": [
            "empty wooden table cafe interior",
            "pour over gooseneck kettle on table",
            "coffee ceramic mug on wooden desk",
        ],
    },
    "dripper": {
        "hario_v60": [
            "Hario V60 coffee dripper clear plastic glass",
            "Hario V60 02 ceramic pour over dripper",
            "Hario V60 coffee dripper side view",
        ],
        "hario_switch": [
            "Hario V60 Immersion Dripper Switch",
            "Hario Switch glass coffee dripper",
            "Hario Switch 02 pour over coffee",
        ],
        "kalita_wave": [
            "Kalita Wave 185 stainless coffee dripper",
            "Kalita Wave 155 glass pour over dripper",
            "Kalita Wave coffee dripper",
        ],
        "timemore_b75": [
            "Timemore B75 crystal eye coffee dripper",
            "Timemore B75 flat bottom coffee dripper",
            "Timemore B75 pour over brewer",
        ],
        "cafec_flower": [
            "CAFEC Flower Dripper coffee",
            "CAFEC Tritan Flower Dripper pour over",
            "CAFEC フラワードリッパー コーヒー",
        ],
        "april_plastic_brewer": [
            "April Plastic Coffee Brewer dripper",
            "April Coffee Brewer plastic pour over",
            "April coffee dripper brewer",
        ],
        "none_or_other": [
            "empty glass coffee server carafe on table",
            "coffee scale empty on wooden desk",
            "empty wooden kitchen counter coffee bar",
        ],
    },
}

IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".webp", ".bmp"}


def compute_dhash(pil_img) -> int:
    """9x8 グレースケール差分ハッシュ (64bit) で重複・酷似画像を検出する"""
    gray = pil_img.convert("L").resize((9, 8))
    pixels = list(gray.getdata())
    bits = 0
    for row in range(8):
        row_start = row * 9
        for col in range(8):
            if pixels[row_start + col] > pixels[row_start + col + 1]:
                bits |= 1 << (row * 8 + col)
    return bits


def hamming_distance(a: int, b: int) -> int:
    return (a ^ b).bit_count()


def collect_for_class(
    out_dir: Path,
    queries: List[str],
    target_count: int,
    per_query_limit: int,
) -> int:
    from icrawler.builtin import BingImageCrawler
    from PIL import Image, ImageOps

    out_dir.mkdir(parents=True, exist_ok=True)

    # 既存画像があればハッシュを取り込んで追記モードにする
    seen_hashes: List[int] = []
    existing = sorted(
        p for p in out_dir.iterdir() if p.is_file() and p.suffix.lower() in IMAGE_EXTS
    )
    for p in existing:
        try:
            with Image.open(p) as im:
                seen_hashes.append(compute_dhash(im))
        except Exception:
            p.unlink(missing_ok=True)

    saved_count = len(seen_hashes)
    if saved_count >= target_count:
        print(f"  [SKIP] {out_dir.name}: already has {saved_count} clean images")
        return saved_count

    with tempfile.TemporaryDirectory() as tmp:
        tmp_root = Path(tmp)
        for q_idx, query in enumerate(queries):
            if saved_count >= target_count:
                break
            q_dir = tmp_root / f"q_{q_idx}"
            q_dir.mkdir(parents=True, exist_ok=True)
            try:
                crawler = BingImageCrawler(
                    feeder_threads=1,
                    parser_threads=2,
                    downloader_threads=4,
                    storage={"root_dir": str(q_dir)},
                    log_level=40,  # ERROR のみ出力
                )
                crawler.crawl(
                    keyword=query,
                    max_num=per_query_limit,
                    min_size=(140, 140),
                )
            except Exception as exc:
                print(f"    [WARN] query '{query}' failed: {exc}")
                continue

            for raw_file in sorted(q_dir.iterdir()):
                if saved_count >= target_count:
                    break
                if not raw_file.is_file():
                    continue
                try:
                    with Image.open(raw_file) as im:
                        im = ImageOps.exif_transpose(im).convert("RGB")
                        w, h = im.size
                        if w < 120 or h < 120:
                            continue
                        aspect = max(w / h, h / w)
                        if aspect > 3.2:
                            continue
                        hval = compute_dhash(im)
                        if any(hamming_distance(hval, prev) <= 4 for prev in seen_hashes):
                            continue
                        seen_hashes.append(hval)

                        im.thumbnail((640, 640))
                        saved_count += 1
                        dest = out_dir / f"{out_dir.name}_{saved_count:03d}.jpg"
                        im.save(dest, format="JPEG", quality=88)
                except Exception:
                    continue

    print(f"  [OK] {out_dir.parent.name}/{out_dir.name}: {saved_count} clean images")
    return saved_count


def main() -> None:
    parser = argparse.ArgumentParser(description="COFFEE VIDEO MEMO Web画像自動収集ツール")
    parser.add_argument("--dataset-root", type=Path, default=Path("ml/dataset"))
    parser.add_argument("--target", choices=["all", "mill", "dripper"], default="all")
    parser.add_argument("--images-per-class", type=int, default=40)
    parser.add_argument("--per-query-limit", type=int, default=28)
    parser.add_argument(
        "--labels-json",
        type=Path,
        default=Path(__file__).resolve().parent / "labels.json",
    )
    args = parser.parse_args()

    spec = json.loads(args.labels_json.read_text(encoding="utf-8"))
    targets = ["mill", "dripper"] if args.target == "all" else [args.target]

    summary: Dict[str, Dict[str, int]] = {}
    for model_key in targets:
        summary[model_key] = {}
        print(f"\n=== Collecting Web images for [{model_key}] ===")
        for label in spec["models"][model_key]["labels"]:
            queries = CLASS_SEARCH_QUERIES[model_key][label]
            count = collect_for_class(
                out_dir=args.dataset_root / model_key / label,
                queries=queries,
                target_count=args.images_per_class,
                per_query_limit=args.per_query_limit,
            )
            summary[model_key][label] = count

    print("\n=== Collection Summary ===")
    print(json.dumps(summary, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
