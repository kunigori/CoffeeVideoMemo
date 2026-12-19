#!/usr/bin/env python3
"""
CoffeeVideoMemo — マルチモーダル工程認識＆抽出数値 評価スクリプト（第7回レビュー §1）

単一モダリティ（画像・音響）の分類精度とは明確に区別し、
実際のマルチモーダル工程認識結果（BrewSession JSON）と正解データ（ground_truth JSON）を比較評価する:
  1. リンス vs 本抽出 誤分類率（実際の認識工程 `paper_rinse` <-> `bloom_pour`/`brew_pour` に基づく）
  2. グラインド区間検出（開始/終了時刻誤差 MAE、区間検出率、未検出、誤検出）
  3. 豆重量 (g)・リンス水量 (g)・抽出湯量 (g)・抽出時間 (ms)・注湯回数の誤差
  4. 実データ・正解データが存在しない場合は明示的に `status: "unevaluable"` を記録（架空精度禁止）

Usage:
  python3 scripts/evaluate_brew_session.py \
    --pred-session path/to/predicted_session.json \
    --gt-session path/to/ground_truth_session.json

  # 複数セッション一括評価（<dir>/<sessionId>/session.json + ground_truth.json）
  python3 scripts/evaluate_brew_session.py --eval-dir path/to/eval_sessions
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from ml.train_coffee_models import evaluate_grind_intervals

RINSE_EVENT_TYPES = frozenset({"paper_rinse"})
BREW_POUR_EVENT_TYPES = frozenset({"bloom_pour", "brew_pour"})


def _overlap_ms(a_start: float, a_end: float, b_start: float, b_end: float) -> float:
    return max(0.0, min(a_end, b_end) - max(a_start, b_start))


def _active_events(session: Dict[str, Any]) -> List[Dict[str, Any]]:
    raw = session.get("processEvents") or []
    return [
        ev
        for ev in raw
        if isinstance(ev, dict) and ev.get("deleted") is not True
    ]


def _event_span(ev: Dict[str, Any]) -> Tuple[float, float]:
    st = float(ev.get("startMs") or 0.0)
    raw_en = ev.get("endMs")
    en = float(raw_en) if raw_en is not None and float(raw_en) >= st else (st + 1000.0)
    return st, en


def _extract_numeric_summary(session: Dict[str, Any]) -> Dict[str, Optional[float]]:
    summary = session.get("brewSummary") or {}
    ext = session.get("extendedDetails") or {}

    def _num(v: Any) -> Optional[float]:
        if isinstance(v, (int, float)) and not isinstance(v, bool):
            return float(v)
        return None

    beans = _num(summary.get("coffeeBeansGrams"))
    if beans is None:
        beans = _num(ext.get("beansWeightGrams"))
    rinse = _num(summary.get("rinseWaterGrams"))
    brew_water = _num(summary.get("totalBrewWaterGrams"))
    brew_time = _num(summary.get("totalBrewTimeMs"))
    pour_count = _num(summary.get("pourCount"))

    return {
        "beans_weight_g": beans,
        "rinse_water_g": rinse,
        "brew_water_g": brew_water,
        "brew_time_ms": brew_time,
        "pour_count": pour_count,
    }


def evaluate_multimodal_sessions(
    session_pairs: List[Tuple[Dict[str, Any], Dict[str, Any]]],
) -> Dict[str, Any]:
    """
    session_pairs: [(predicted_session_dict, ground_truth_session_dict), ...]
    """
    if not session_pairs:
        return {
            "evaluation_scope": "multimodal_process_recognition",
            "status": "unevaluable",
            "reason": "no_real_session_ground_truth_pairs",
            "session_count": 0,
            "rinse_vs_brew_process_evaluation": {
                "status": "unevaluable",
                "reason": "no_real_session_ground_truth_pairs",
                "misclassification_rate": None,
            },
            "grind_interval_evaluation": {
                "status": "unevaluable",
                "reason": "no_real_session_ground_truth_pairs",
                "interval_detection_rate": None,
                "start_error_ms_mae": None,
                "end_error_ms_mae": None,
                "boundary_error_ms_mae": None,
            },
            "brew_metrics_evaluation": {
                "beans_weight_g": {"status": "unevaluable", "mae": None, "evaluated_count": 0},
                "rinse_water_g": {"status": "unevaluable", "mae": None, "evaluated_count": 0},
                "brew_water_g": {"status": "unevaluable", "mae": None, "evaluated_count": 0},
                "brew_time_ms": {"status": "unevaluable", "mae": None, "evaluated_count": 0},
                "pour_count": {"status": "unevaluable", "exact_match_rate": None, "evaluated_count": 0},
            },
        }

    # 1. リンス vs 本抽出 誤分類率（実際の認識工程イベントに基づく）
    rb_total_gt = 0
    rinse_misclassified_as_brew = 0
    brew_misclassified_as_rinse = 0
    rb_missed = 0

    all_gt_grind: List[Dict[str, Any]] = []
    all_pred_grind: List[Dict[str, Any]] = []

    metric_errors: Dict[str, List[float]] = {
        "beans_weight_g": [],
        "rinse_water_g": [],
        "brew_water_g": [],
        "brew_time_ms": [],
    }
    metric_missing_pred: Dict[str, int] = {k: 0 for k in metric_errors}
    pour_count_matches: List[bool] = []
    per_session_reports: List[Dict[str, Any]] = []

    for idx, (pred_sess, gt_sess) in enumerate(session_pairs):
        sid = str(gt_sess.get("sessionId") or pred_sess.get("sessionId") or f"session_{idx + 1}")
        gt_evs = _active_events(gt_sess)
        pred_evs = _active_events(pred_sess)

        # グラインド区間収集
        for ev in gt_evs:
            if ev.get("eventType") == "grinding":
                st, en = _event_span(ev)
                all_gt_grind.append(
                    {"sessionId": sid, "eventType": "grinding", "startMs": int(st), "endMs": int(en)}
                )
        for ev in pred_evs:
            if ev.get("eventType") == "grinding":
                st, en = _event_span(ev)
                all_pred_grind.append(
                    {"sessionId": sid, "eventType": "grinding", "startMs": int(st), "endMs": int(en)}
                )

        # リンス / 本抽出工程の直接比較
        pred_pour_like = [
            ev
            for ev in pred_evs
            if ev.get("eventType") in RINSE_EVENT_TYPES or ev.get("eventType") in BREW_POUR_EVENT_TYPES
        ]
        for g_ev in gt_evs:
            g_type = g_ev.get("eventType")
            if g_type not in RINSE_EVENT_TYPES and g_type not in BREW_POUR_EVENT_TYPES:
                continue
            rb_total_gt += 1
            gs, ge = _event_span(g_ev)
            best_ov = 0.0
            best_pred_type: Optional[str] = None
            for p_ev in pred_pour_like:
                ps, pe = _event_span(p_ev)
                ov = _overlap_ms(gs, ge, ps, pe)
                if ov > best_ov:
                    best_ov = ov
                    best_pred_type = str(p_ev.get("eventType"))
            if best_pred_type is None:
                rb_missed += 1
            elif g_type in RINSE_EVENT_TYPES and best_pred_type in BREW_POUR_EVENT_TYPES:
                rinse_misclassified_as_brew += 1
            elif g_type in BREW_POUR_EVENT_TYPES and best_pred_type in RINSE_EVENT_TYPES:
                brew_misclassified_as_rinse += 1

        # 抽出数値比較
        gt_m = _extract_numeric_summary(gt_sess)
        pred_m = _extract_numeric_summary(pred_sess)
        sess_diffs: Dict[str, Optional[float]] = {}
        for k in metric_errors:
            gv, pv = gt_m[k], pred_m[k]
            if gv is not None and pv is not None:
                err = round(abs(pv - gv), 3)
                metric_errors[k].append(err)
                sess_diffs[k] = err
            elif gv is not None and pv is None:
                metric_missing_pred[k] += 1
                sess_diffs[k] = None
            else:
                sess_diffs[k] = None
        if gt_m["pour_count"] is not None and pred_m["pour_count"] is not None:
            pour_count_matches.append(int(round(gt_m["pour_count"])) == int(round(pred_m["pour_count"])))

        per_session_reports.append(
            {"sessionId": sid, "gtSummary": gt_m, "predSummary": pred_m, "absErrors": sess_diffs}
        )

    rb_confused = rinse_misclassified_as_brew + brew_misclassified_as_rinse
    if rb_total_gt > 0:
        rb_eval: Dict[str, Any] = {
            "status": "evaluated",
            "gt_pour_and_rinse_events": rb_total_gt,
            "rinse_misclassified_as_brew": rinse_misclassified_as_brew,
            "brew_misclassified_as_rinse": brew_misclassified_as_rinse,
            "missed_events": rb_missed,
            "misclassification_rate": round(rb_confused / rb_total_gt, 4),
        }
    else:
        rb_eval = {
            "status": "unevaluable",
            "reason": "no_ground_truth_rinse_or_brew_events",
            "gt_pour_and_rinse_events": 0,
            "misclassification_rate": None,
        }

    grind_eval = evaluate_grind_intervals(all_gt_grind, all_pred_grind)

    brew_eval: Dict[str, Any] = {}
    for k, errs in metric_errors.items():
        if errs:
            brew_eval[k] = {
                "status": "evaluated",
                "evaluated_count": len(errs),
                "missing_prediction_count": metric_missing_pred[k],
                "mae": round(sum(errs) / len(errs), 3),
                "max_abs_error": round(max(errs), 3),
            }
        else:
            brew_eval[k] = {
                "status": "unevaluable",
                "evaluated_count": 0,
                "missing_prediction_count": metric_missing_pred[k],
                "mae": None,
                "max_abs_error": None,
            }

    if pour_count_matches:
        brew_eval["pour_count"] = {
            "status": "evaluated",
            "evaluated_count": len(pour_count_matches),
            "exact_match_rate": round(
                sum(1 for m in pour_count_matches if m) / len(pour_count_matches), 4
            ),
        }
    else:
        brew_eval["pour_count"] = {
            "status": "unevaluable",
            "evaluated_count": 0,
            "exact_match_rate": None,
        }

    return {
        "evaluation_scope": "multimodal_process_recognition",
        "status": "evaluated",
        "session_count": len(session_pairs),
        "rinse_vs_brew_process_evaluation": rb_eval,
        "grind_interval_evaluation": grind_eval,
        "brew_metrics_evaluation": brew_eval,
        "sessions": per_session_reports,
    }


def main() -> int:
    parser = argparse.ArgumentParser(
        description="CoffeeVideoMemo Multimodal Brew Process & Recipe Metric Evaluator"
    )
    parser.add_argument("--pred-session", type=Path, required=False)
    parser.add_argument("--gt-session", type=Path, required=False)
    parser.add_argument("--eval-dir", type=Path, required=False)
    parser.add_argument("--out-json", type=Path, required=False)
    args = parser.parse_args()

    pairs: List[Tuple[Dict[str, Any], Dict[str, Any]]] = []
    if args.pred_session and args.gt_session:
        pairs.append(
            (
                json.loads(args.pred_session.read_text(encoding="utf-8")),
                json.loads(args.gt_session.read_text(encoding="utf-8")),
            )
        )
    elif args.eval_dir and args.eval_dir.exists():
        for gt_path in sorted(args.eval_dir.rglob("ground_truth.json")):
            pred_path = gt_path.parent / "session.json"
            if pred_path.exists():
                pairs.append(
                    (
                        json.loads(pred_path.read_text(encoding="utf-8")),
                        json.loads(gt_path.read_text(encoding="utf-8")),
                    )
                )

    report = evaluate_multimodal_sessions(pairs)
    text = json.dumps(report, ensure_ascii=False, indent=2)
    if args.out_json:
        args.out_json.parent.mkdir(parents=True, exist_ok=True)
        args.out_json.write_text(text + "\n", encoding="utf-8")
    print(text)
    return 0


if __name__ == "__main__":
    sys.exit(main())
