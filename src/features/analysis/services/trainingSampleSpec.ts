import type { BrewProcessEventType, ProcessEvent } from '../../../domain/brewSession';
import {
  NormalizedRect,
  PLACEMENT_GUIDE_ZONES,
  PlacementZoneId,
} from '../../camera/constants';

/**
 * アノテーション・学習データ書き出し・オンデバイス推論で完全共有する
 * 統一 ROI・前処理契約・ドリフト検出仕様（第5回レビュー §5）。
 *
 * - ドリッパー状態認識（9状態）は常に `center-dripper` ROI を使用する。
 *   グラインダー領域 (`left-mill`) や豆袋領域 (`right-beans`) と混同しない。
 * - ROI 切り出しに失敗した場合、全体画像を無条件でドリッパー状態モデルの学習データへ使用しない。
 */

export const VISUAL_STATE_PREPROCESSING_VERSION =
  'visual-rgb-bilinear-224-norm-v1' as const;

export const AUDIO_LOGMEL_PREPROCESSING_VERSION =
  'log-mel-64-16khz-096s-periodic-hann-v1' as const;

export type TrainingRoiTask =
  | 'dripper_visual_state'
  | 'equipment_mill'
  | 'equipment_beans';

export interface ResolvedTrainingRoiSpec {
  readonly task: TrainingRoiTask;
  readonly roiZone: PlacementZoneId;
  readonly roiRect: NormalizedRect;
  readonly preprocessingVersion: typeof VISUAL_STATE_PREPROCESSING_VERSION;
}

const DEFAULT_CENTER_DRIPPER_ROI: NormalizedRect = {
  x: 0.33,
  y: 0.14,
  width: 0.34,
  height: 0.64,
};

export function resolveTrainingRoiSpec(
  task: TrainingRoiTask,
): ResolvedTrainingRoiSpec {
  const roiZone: PlacementZoneId =
    task === 'equipment_mill'
      ? 'left-mill'
      : task === 'equipment_beans'
        ? 'right-beans'
        : 'center-dripper';

  const found = PLACEMENT_GUIDE_ZONES.find(z => z.id === roiZone);
  return {
    task,
    roiZone,
    roiRect: found?.normalizedRect ?? DEFAULT_CENTER_DRIPPER_ROI,
    preprocessingVersion: VISUAL_STATE_PREPROCESSING_VERSION,
  };
}

export interface EventSnapshotRef {
  readonly eventType: BrewProcessEventType;
  readonly startMs: number;
  readonly endMs: number | null;
}

/**
 * 工程イベントの種別変更・削除・大幅な時間移動によって、旧アノテーションが別内容へ
 * 誤適用されないようドリフトを検出する（第5回レビュー §4）。
 */
export function isEventSnapshotDrifted(
  snapshot: EventSnapshotRef | null | undefined,
  currentEvent: ProcessEvent | null | undefined,
  toleranceMs: number = 1500,
): boolean {
  if (!snapshot) {
    return false;
  }
  if (!currentEvent || currentEvent.deletedByUser) {
    return true;
  }
  if (snapshot.eventType !== currentEvent.eventType) {
    return true;
  }
  if (Math.abs(snapshot.startMs - currentEvent.startMs) > toleranceMs) {
    return true;
  }
  if (
    snapshot.endMs !== null &&
    currentEvent.endMs !== null &&
    Math.abs(snapshot.endMs - currentEvent.endMs) > toleranceMs
  ) {
    return true;
  }
  return false;
}
