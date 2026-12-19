#!/usr/bin/env python3
"""
CoffeeVideoMemo — Colab / ローカル一括学習ワークフロー（第5回レビュー §11 + 第6回レビュー §7）

収録済み ZIP（複数指定可）から以下を 1 コマンドで完結実行する:
  1. ZIP 展開 & 複数エクスポート統合（リビジョン優先・順序不変・リークゼロ split_registry.json 保存）
  2. クラス別・分割別・実ファイルデコード・ライセンス品質監査
  3. 画像状態認識 (`visual_state`) および／または音響イベント (`audio_event`, Log-Mel DS-CNN) の独立学習
     ※ 一方のモダリティが失敗／データ不足でも、共通重大違反がない限り独立実行可能な他方を継続
  4. 採用ティア別品質ゲート評価・TFLite 変換・TF vs TFLite 数値比較
  5. 配置可能成果物検証・pipeline_summary.json・成果物 ZIP の出力

明確に分離された終了状態（pipelineStatus / exitCode）:
  - all_succeeded             (exit 0)  : 全要求タスクが学習＆採用ゲート合格
  - audit_passed              (exit 0)  : --audit-only で重大問題なし
  - partial_success           (exit 10) : 一部タスクのみ成功（全成功とは明確に区別）
  - skipped_insufficient_data (exit 20) : 全要求タスクがデータ不足でスキップ
  - evaluation_gate_failed    (exit 21) : 学習は完了したが採用評価基準未達
  - training_failed           (exit 22) : 学習・変換処理のエラーにより失敗
  - audit_failed              (exit 2)  : 共通品質監査違反または --audit-only 不合格
"""

from __future__ import annotations

import argparse
import datetime
import json
import sys
import zipfile
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Set

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from ml.train_coffee_models import (
    merge_training_exports,
    train_audio_event_model,
    train_visual_state_model,
    validate_dataset_quality,
)

PIPELINE_EXIT_CODES = {
    "all_succeeded": 0,
    "audit_passed": 0,
    "partial_success": 10,
    "skipped_insufficient_data": 20,
    "evaluation_gate_failed": 21,
    "training_failed": 22,
    "audit_failed": 2,
}


def package_runs_to_zip(
    run_dirs: List[Path], summary_path: Path, out_zip: Path
) -> Dict[str, Any]:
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


def _classify_exception_status(exc: Exception) -> str:
    msg = str(exc)
    if (
        "INSUFFICIENT_DATA" in msg
        or "MISSING_CLASS" in msg
        or "EMPTY_SPLIT" in msg
        or "SHORTAGE" in msg
        or "不足" in msg
    ):
        return "skipped_insufficient_data"
    if "品質監査違反" in msg or "リーク" in msg or "LICENSE" in msg:
        return "audit_failed"
    return "training_failed"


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
    adoption_tier: str = "personal_kitchen",
    split_registry: Optional[Path] = None,
    revoked_exports: Optional[Set[str]] = None,
    revoked_sessions: Optional[Set[str]] = None,
    audit_only: bool = False,
    test_only_pipeline: bool = False,
    _visual_trainer: Optional[Callable[..., Dict[str, Any]]] = None,
    _audio_trainer: Optional[Callable[..., Dict[str, Any]]] = None,
) -> Dict[str, Any]:
    work_dir.mkdir(parents=True, exist_ok=True)
    merged_dir = work_dir / f"merged_{dataset_version}"

    merged_manifest = merge_training_exports(
        source_paths=inputs,
        merged_out=merged_dir,
        dataset_version=dataset_version,
        split_registry_path=split_registry,
        revoked_exports=revoked_exports,
        revoked_sessions=revoked_sessions,
    )

    audit = validate_dataset_quality(
        merged_dir,
        require_confirmed=True,
        mode=mode,
        revoked_exports=revoked_exports,
        revoked_sessions=revoked_sessions,
        allow_synthetic_in_test=test_only_pipeline,
    )

    want_visual = tasks in ("both", "visual")
    want_audio = tasks in ("both", "audio")
    requested_list: List[str] = []
    if want_visual:
        requested_list.append("visual_state")
    if want_audio:
        requested_list.append("audio_event")

    stamp = datetime.datetime.now().strftime("%Y%m%d_%H%M%S")
    created_run_dirs: List[Path] = []
    deployable_run_dirs: List[str] = []
    task_results: Dict[str, Any] = {}

    visual_fn = _visual_trainer or train_visual_state_model
    audio_fn = _audio_trainer or train_audio_event_model

    if audit_only:
        pipeline_status = "audit_failed" if audit["hasCriticalIssues"] else "audit_passed"
    elif audit["sharedCriticalIssues"]:
        # 共通重大違反（セッション分割リーク・共通ライセンス違反）は双方を即停止
        for tname in requested_list:
            task_results[tname] = {
                "status": "audit_failed",
                "deployable": False,
                "reason": f"Shared critical audit failure: {audit['sharedCriticalIssues']}",
            }
        pipeline_status = "audit_failed"
    else:
        if want_visual:
            v_dir = runs_dir / f"{stamp}_visual_state"
            try:
                res_v = visual_fn(
                    export_dir=merged_dir,
                    run_dir=v_dir,
                    epochs=epochs,
                    batch_size=batch_size,
                    execution_env=env,
                    require_confirmed=True,
                    mode=mode,
                    adoption_tier=adoption_tier,
                    revoked_exports=revoked_exports,
                    revoked_sessions=revoked_sessions,
                )
                created_run_dirs.append(v_dir)
                gate = (res_v or {}).get("adoption_gate") or {}
                gate_passed = bool(gate.get("passed", False))
                deployable = bool(gate.get("deployableToProduction", False)) and not test_only_pipeline
                if gate_passed:
                    task_results["visual_state"] = {
                        "status": "succeeded",
                        "runDir": str(v_dir),
                        "adoptionGate": gate,
                        "deployable": deployable,
                    }
                    if deployable:
                        deployable_run_dirs.append(str(v_dir))
                else:
                    task_results["visual_state"] = {
                        "status": "evaluation_gate_failed",
                        "runDir": str(v_dir),
                        "adoptionGate": gate,
                        "deployable": False,
                        "reason": f"Adoption gate ({adoption_tier}) not met: {gate.get('reasons')}",
                    }
            except Exception as exc:
                task_results["visual_state"] = {
                    "status": _classify_exception_status(exc),
                    "deployable": False,
                    "reason": str(exc),
                }

        if want_audio:
            a_dir = runs_dir / f"{stamp}_audio_event"
            try:
                res_a = audio_fn(
                    export_dir=merged_dir,
                    run_dir=a_dir,
                    epochs=epochs,
                    batch_size=batch_size,
                    backbone="logmel_dscnn",
                    execution_env=env,
                    require_confirmed=True,
                    mode=mode,
                    adoption_tier=adoption_tier,
                    revoked_exports=revoked_exports,
                    revoked_sessions=revoked_sessions,
                )
                created_run_dirs.append(a_dir)
                gate = (res_a or {}).get("adoption_gate") or {}
                gate_passed = bool(gate.get("passed", False))
                deployable = bool(gate.get("deployableToProduction", False)) and not test_only_pipeline
                if gate_passed:
                    task_results["audio_event"] = {
                        "status": "succeeded",
                        "runDir": str(a_dir),
                        "adoptionGate": gate,
                        "deployable": deployable,
                    }
                    if deployable:
                        deployable_run_dirs.append(str(a_dir))
                else:
                    task_results["audio_event"] = {
                        "status": "evaluation_gate_failed",
                        "runDir": str(a_dir),
                        "adoptionGate": gate,
                        "deployable": False,
                        "reason": f"Adoption gate ({adoption_tier}) not met: {gate.get('reasons')}",
                    }
            except Exception as exc:
                task_results["audio_event"] = {
                    "status": _classify_exception_status(exc),
                    "deployable": False,
                    "reason": str(exc),
                }

        statuses = [task_results[t]["status"] for t in requested_list]
        succeeded_count = sum(1 for s in statuses if s == "succeeded")
        if succeeded_count == len(requested_list):
            pipeline_status = "all_succeeded"
        elif succeeded_count > 0:
            pipeline_status = "partial_success"
        elif all(s == "skipped_insufficient_data" for s in statuses):
            pipeline_status = "skipped_insufficient_data"
        elif any(s == "evaluation_gate_failed" for s in statuses):
            pipeline_status = "evaluation_gate_failed"
        elif all(s == "audit_failed" for s in statuses):
            pipeline_status = "audit_failed"
        else:
            pipeline_status = "training_failed"

    exit_code = PIPELINE_EXIT_CODES[pipeline_status]
    has_deployable = len(deployable_run_dirs) > 0

    summary: Dict[str, Any] = {
        "pipelineType": "test_only_pipeline" if test_only_pipeline else "production_real_data_pipeline",
        "executedAtIso": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "environment": env,
        "datasetVersion": dataset_version,
        "mode": mode,
        "adoptionTier": adoption_tier,
        "tasksRequested": tasks,
        "auditOnly": audit_only,
        "pipelineStatus": pipeline_status,
        "exitCode": exit_code,
        "hasDeployableArtifacts": has_deployable,
        "deployableRunDirs": deployable_run_dirs,
        "mergedManifest": merged_manifest,
        "audit": {
            "splitLeakVerified": audit["splitLeakVerified"],
            "hasCriticalIssues": audit["hasCriticalIssues"],
            "sharedCriticalIssues": audit["sharedCriticalIssues"],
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
    summary_path.write_text(
        json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    zip_info = package_runs_to_zip(created_run_dirs, summary_path, out_zip)
    summary["artifactZip"] = zip_info
    summary_path.write_text(
        json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8"
    )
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
    parser.add_argument(
        "--adoption-tier",
        choices=["experimental", "personal_kitchen", "public_release"],
        default="personal_kitchen",
    )
    parser.add_argument("--epochs", type=int, default=20)
    parser.add_argument("--batch-size", type=int, default=16)
    parser.add_argument("--work-dir", type=Path, default=Path("/tmp/cvm_colab_work"))
    parser.add_argument("--runs-dir", type=Path, default=Path("ml/runs"))
    parser.add_argument("--out-zip", type=Path, default=Path("/tmp/cvm_trained_artifacts.zip"))
    parser.add_argument("--split-registry", type=Path, required=False)
    parser.add_argument("--revoked-exports", type=str, nargs="*", default=[])
    parser.add_argument("--revoked-sessions", type=str, nargs="*", default=[])
    parser.add_argument("--env", default="colab")
    parser.add_argument("--audit-only", action="store_true")
    parser.add_argument("--test-only-pipeline", action="store_true")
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
        adoption_tier=args.adoption_tier,
        split_registry=args.split_registry,
        revoked_exports=set(args.revoked_exports or []),
        revoked_sessions=set(args.revoked_sessions or []),
        audit_only=args.audit_only,
        test_only_pipeline=args.test_only_pipeline,
    )
    print(json.dumps(res, ensure_ascii=False, indent=2))
    return int(res["exitCode"])


if __name__ == "__main__":
    sys.exit(main())
