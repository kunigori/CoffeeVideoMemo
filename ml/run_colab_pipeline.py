#!/usr/bin/env python3
"""
CoffeeVideoMemo — Colab / ローカル一括学習ワークフロー（第5回レビュー §11）

収録済み ZIP（複数指定可）から以下を 1 コマンドで完結実行する:
  1. ZIP 展開 & 複数エクスポート統合（リークゼロ split_registry.json 保存）
  2. クラス別・分割別・ファイル正常性・ライセンス品質監査
  3. 画像状態認識 (`visual_state`) および／または音響イベント (`audio_event`, Log-Mel DS-CNN) の独立学習
     ※ 一方のモダリティがデータ不足でも安全にスキップ／失敗報告し、独立実行可能な他方を継続
  4. 独立テストデータ評価・TFLite 変換・TF vs TFLite 数値比較
  5. 学習実行ログ・run_manifest.json・metrics.json・成果物 ZIP の出力
  ※ 実データがない状態で架空の学習精度を生成することを厳禁とする。

Usage:
  python3 ml/run_colab_pipeline.py \
    --inputs export_day1.zip export_day2.zip \
    --tasks both \
    --dataset-version kitchen-2026-v1 \
    --mode production_full \
    --work-dir /tmp/cvm_colab_work \
    --runs-dir ml/runs \
    --out-zip /tmp/cvm_trained_artifacts.zip
"""

from __future__ import annotations

import argparse
import datetime
import json
import sys
import zipfile
from pathlib import Path
from typing import Any, Dict, List

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from ml.train_coffee_models import (
    merge_training_exports,
    train_audio_event_model,
    train_visual_state_model,
    validate_dataset_quality,
)


def package_runs_to_zip(run_dirs: List[Path], summary_path: Path, out_zip: Path) -> Dict[str, Any]:
    out_zip.parent.mkdir(parents=True, exist_ok=True)
    if out_zip.exists():
        out_zip.unlink()
    file_count = 0
    with zipfile.ZipFile(out_zip, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.write(summary_path, arcname="pipeline_summary.json")
        file_count += 1
        for rd in run_dirs:
            if not rd.exists():
                continue
            for p in rd.rglob("*"):
                if p.is_file():
                    arc = f"{rd.name}/{p.relative_to(rd).as_posix()}"
                    zf.write(p, arcname=arc)
                    file_count += 1
    return {
        "zipPath": str(out_zip),
        "sizeBytes": out_zip.stat().st_size,
        "fileCount": file_count,
    }


def run_pipeline(
    inputs: List[Path],
    tasks: str,
    dataset_version: str,
    mode: str,
    epochs: int,
    batch_size: int,
    work_dir: Path,
    runs_dir: Path,
    out_zip: Path,
    env: str,
    split_registry: Path | None = None,
    audit_only: bool = False,
) -> Dict[str, Any]:
    work_dir.mkdir(parents=True, exist_ok=True)
    merged_dir = work_dir / f"merged_{dataset_version}"

    merged_manifest = merge_training_exports(
        source_paths=inputs,
        merged_out=merged_dir,
        dataset_version=dataset_version,
        split_registry_path=split_registry,
    )

    audit = validate_dataset_quality(
        merged_dir,
        require_confirmed=True,
        mode=mode,
    )

    want_visual = tasks in ("both", "visual")
    want_audio = tasks in ("both", "audio")
    stamp = datetime.datetime.now().strftime("%Y%m%d_%H%M%S")
    created_run_dirs: List[Path] = []
    task_results: Dict[str, Any] = {}

    if not audit_only and want_visual:
        v_dir = runs_dir / f"{stamp}_visual_state"
        try:
            train_visual_state_model(
                export_dir=merged_dir,
                run_dir=v_dir,
                epochs=epochs,
                batch_size=batch_size,
                execution_env=env,
                require_confirmed=True,
                mode=mode,
            )
            created_run_dirs.append(v_dir)
            task_results["visual_state"] = {"status": "trained", "runDir": str(v_dir)}
        except Exception as exc:
            # 一方のモダリティがデータ不足・環境不足でも独立した他方の学習を継続する（§11）
            task_results["visual_state"] = {
                "status": "skipped_or_failed",
                "reason": str(exc),
            }

    if not audit_only and want_audio:
        a_dir = runs_dir / f"{stamp}_audio_event"
        try:
            train_audio_event_model(
                export_dir=merged_dir,
                run_dir=a_dir,
                epochs=epochs,
                batch_size=batch_size,
                backbone="logmel_dscnn",
                execution_env=env,
                require_confirmed=True,
                mode=mode,
            )
            created_run_dirs.append(a_dir)
            task_results["audio_event"] = {"status": "trained", "runDir": str(a_dir)}
        except Exception as exc:
            task_results["audio_event"] = {
                "status": "skipped_or_failed",
                "reason": str(exc),
            }

    summary = {
        "executedAtIso": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "environment": env,
        "datasetVersion": dataset_version,
        "mode": mode,
        "tasksRequested": tasks,
        "auditOnly": audit_only,
        "mergedManifest": merged_manifest,
        "audit": {
            "splitLeakVerified": audit["splitLeakVerified"],
            "hasCriticalIssues": audit["hasCriticalIssues"],
            "criticalIssues": audit["criticalIssues"],
            "warnings": audit["warnings"],
            "visualSummary": {
                k: v for k, v in audit["visual"].items() if k != "valid_rows"
            },
            "audioSummary": {
                k: v for k, v in audit["audio"].items() if k != "valid_rows"
            },
        },
        "taskResults": task_results,
    }

    summary_path = work_dir / "pipeline_summary.json"
    summary_path.write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")
    zip_info = package_runs_to_zip(created_run_dirs, summary_path, out_zip)
    summary["artifactZip"] = zip_info
    summary_path.write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")
    return summary


def main() -> int:
    parser = argparse.ArgumentParser(
        description="CoffeeVideoMemo One-Click Colab / Local Training Pipeline"
    )
    parser.add_argument("--inputs", type=Path, nargs="+", required=True)
    parser.add_argument("--tasks", choices=["both", "visual", "audio"], default="both")
    parser.add_argument("--dataset-version", default="kitchen-v1")
    parser.add_argument(
        "--mode",
        choices=["production_full", "experimental_partial"],
        default="production_full",
    )
    parser.add_argument("--epochs", type=int, default=20)
    parser.add_argument("--batch-size", type=int, default=16)
    parser.add_argument("--work-dir", type=Path, default=Path("/tmp/cvm_colab_work"))
    parser.add_argument("--runs-dir", type=Path, default=Path("ml/runs"))
    parser.add_argument("--out-zip", type=Path, default=Path("/tmp/cvm_trained_artifacts.zip"))
    parser.add_argument("--split-registry", type=Path, required=False)
    parser.add_argument("--env", default="colab")
    parser.add_argument("--audit-only", action="store_true")
    args = parser.parse_args()

    res = run_pipeline(
        inputs=args.inputs,
        tasks=args.tasks,
        dataset_version=args.dataset_version,
        mode=args.mode,
        epochs=args.epochs,
        batch_size=args.batch_size,
        work_dir=args.work_dir,
        runs_dir=args.runs_dir,
        out_zip=args.out_zip,
        env=args.env,
        split_registry=args.split_registry,
        audit_only=args.audit_only,
    )
    print(json.dumps(res, ensure_ascii=False, indent=2))
    if args.audit_only:
        return 2 if res["audit"]["hasCriticalIssues"] else 0
    any_trained = any(
        t.get("status") == "trained" for t in res["taskResults"].values()
    )
    return 0 if any_trained else 2


if __name__ == "__main__":
    sys.exit(main())
