/**
 * 抽出イベント・投数自動判定 状態マシン（純粋ドメインロジック）
 *
 * 設計書 §5.3（抽出イベントの記録）および AGENTS.md §4・§5 準拠:
 * - 重量および流速の時系列サンプルから、抽出開始・蒸らし(1投目)・注湯開始/終了・
 *   投数の切り替わり・抽出終了・風袋引きをヒステリシス付きで自動判定する。
 * - ReactやBLEライブラリに一切依存しない純粋関数として実装し、単体テストで全境界を検証する。
 */

import type {
  VideoSyncedDataGap,
  WeighingPurpose,
} from './timemoreScaleProtocol';

export type PourPhase =
  | 'idle'
  | 'rinse'
  | 'bloom'
  | 'pouring'
  | 'immersion'
  | 'paused'
  | 'drawdown'
  | 'finished';

export type PourEventType =
  | 'rinse-start'
  | 'rinse-end'
  | 'rinse-discard'
  | 'brew-start'
  | 'bloom-start'
  | 'pour-start'
  | 'pour-end'
  | 'pause-start'
  | 'pause-end'
  | 'immersion-start'
  | 'release-valve'
  | 'drawdown-end'
  | 'remove-dripper'
  | 'brew-end'
  | 'tare';

export interface PourMachineSample {
  /** 録画開始 (t = 0) を基準とした単調増加経過ミリ秒 */
  readonly timestampMs: number;
  /** 現在重量 (g) */
  readonly weightGrams: number;
  /** 移動平均流速 (g/s) */
  readonly flowRateGramsPerSec: number;
  /** 風袋引き完了フレームか */
  readonly isTare?: boolean;
  /** スケール報告の重量安定フラグ */
  readonly isStable?: boolean | null;
  /** 計量用途（指定時はリンス水・豆計量などを抽出注湯から分離） */
  readonly weighingPurpose?: WeighingPurpose;
  /** リンス工程コンテキスト中か */
  readonly isRinseContext?: boolean;
  /** 浸漬型ドリッパーの弁状態（closed=浸漬中, open=開放） */
  readonly valveState?: 'open' | 'closed' | null;
  /** ドリッパーが取り外されたか（抽出終了の確定シグナル） */
  readonly dripperRemoved?: boolean;
}

export interface PourEventRecord {
  readonly type: PourEventType;
  /** 録画開始基準の相対時刻 (ms) */
  readonly elapsedMs: number;
  /** 対象投数 (1始まり。tare・rinseなど抽出投数非依存イベントは null) */
  readonly pourIndex: number | null;
  /** イベント時点の重量 (g) */
  readonly weightGrams: number;
  /** 必要に応じた補足重量差分（例: Tare直前重量・リンス量） */
  readonly deltaWeightGrams?: number | null;
}

export interface PourIntervalRecord {
  /** 投数 (1 = 1投目, 2 = 2投目, 3 = 3投目... 上限なし) */
  readonly pourIndex: number;
  readonly startMs: number;
  readonly endMs: number | null;
  readonly startWeightGrams: number;
  readonly endWeightGrams: number | null;
  readonly pouredGrams: number | null;
  /** 2投以上または蒸らし待機を伴う1投目の場合のみ true（1投式を無条件で蒸らしとみなさない） */
  readonly isBloom?: boolean;
}

export interface RinseIntervalRecord {
  readonly startMs: number;
  readonly endMs: number | null;
  readonly startWeightGrams: number;
  readonly endWeightGrams: number | null;
  readonly rinsedGrams: number;
}

/**
 * 豆・粉・器具・抽出液など抽出注湯以外の明示計量エピソード（抽出湯量から完全分離）
 */
export interface PurposeWeighingRecord {
  readonly purpose: 'beans' | 'grounds' | 'equipment' | 'beverage';
  readonly startMs: number;
  readonly endMs: number | null;
  readonly startWeightGrams: number;
  readonly endWeightGrams: number | null;
  readonly deltaWeightGrams: number;
  readonly isStableAtEnd: boolean | null;
}

/**
 * 計量用途が unknown のまま検出された重量変化エピソード。
 * 本抽出（pours）としては確定せず、未確定の観測データとして非破壊に保持する。
 */
export interface UnclassifiedWeightChangeRecord {
  readonly startMs: number;
  readonly endMs: number | null;
  readonly startWeightGrams: number;
  readonly endWeightGrams: number | null;
  readonly deltaWeightGrams: number;
  readonly peakFlowRateGramsPerSec: number;
  readonly isStableAtEnd: boolean | null;
}

export interface ImmersionIntervalRecord {
  readonly startMs: number;
  readonly endMs: number | null;
  readonly weightAtStartGrams: number;
  readonly weightAtReleaseGrams: number | null;
}

export interface PourStateMachineConfig {
  /** 注湯開始とみなす最低流速 (g/s) */
  readonly pourStartFlowRate: number;
  /** 注湯終了とみなす最高流速 (g/s)（ヒステリシス下限） */
  readonly pourStopFlowRate: number;
  /** 短いノイズを弾くための注湯開始確定時間 (ms) */
  readonly minPourConfirmMs: number;
  /** チャタリングを弾くための注湯停止確定時間 (ms) */
  readonly minPauseConfirmMs: number;
  /** 欠落サンプルとみなす最大許容ギャップ (ms) */
  readonly maxSampleGapMs: number;
  /** ドリッパー取り外し検知の急激な重量減少 (g) */
  readonly dripperRemovalDropGrams?: number;
}

export const DEFAULT_POUR_STATE_MACHINE_CONFIG: PourStateMachineConfig = {
  pourStartFlowRate: 0.8,
  pourStopFlowRate: 0.3,
  minPourConfirmMs: 300,
  minPauseConfirmMs: 600,
  maxSampleGapMs: 4000,
  dripperRemovalDropGrams: 40,
};

export interface PourStateMachineState {
  readonly phase: PourPhase;
  readonly currentPourIndex: number;
  readonly brewStartOffsetMs: number | null;
  /** 抽出終了確定時刻（ドリッパー取外し・落ち切り完了）。未確定なら null */
  readonly brewEndOffsetMs: number | null;
  readonly lastTimestampMs: number | null;
  readonly lastWeightGrams: number;
  readonly pendingPourStartMs: number | null;
  readonly pendingPourStartWeight: number | null;
  readonly pendingPauseStartMs: number | null;
  readonly pendingPauseStartWeight: number | null;
  readonly lastValveState: 'open' | 'closed' | null;
  readonly events: readonly PourEventRecord[];
  readonly pours: readonly PourIntervalRecord[];
  readonly rinsePours: readonly RinseIntervalRecord[];
  readonly immersions: readonly ImmersionIntervalRecord[];
  readonly purposeWeighings: readonly PurposeWeighingRecord[];
  readonly unclassifiedWeightChanges: readonly UnclassifiedWeightChangeRecord[];
  readonly dataGaps: readonly VideoSyncedDataGap[];
  readonly ignoredOutOfOrderCount: number;
  readonly gapDetectedCount: number;
}

export function createInitialPourStateMachineState(): PourStateMachineState {
  return {
    phase: 'idle',
    currentPourIndex: 0,
    brewStartOffsetMs: null,
    brewEndOffsetMs: null,
    lastTimestampMs: null,
    lastWeightGrams: 0,
    pendingPourStartMs: null,
    pendingPourStartWeight: null,
    pendingPauseStartMs: null,
    pendingPauseStartWeight: null,
    lastValveState: null,
    events: [],
    pours: [],
    rinsePours: [],
    immersions: [],
    purposeWeighings: [],
    unclassifiedWeightChanges: [],
    dataGaps: [],
    ignoredOutOfOrderCount: 0,
    gapDetectedCount: 0,
  };
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function closeOpenPour(
  pours: readonly PourIntervalRecord[],
  endMs: number,
  endWeightGrams: number,
): readonly PourIntervalRecord[] {
  if (pours.length === 0) {
    return pours;
  }
  const lastIdx = pours.length - 1;
  const last = pours[lastIdx];
  if (!last || last.endMs !== null) {
    return pours;
  }
  const poured = Math.max(0, round1(endWeightGrams - last.startWeightGrams));
  const updated = [...pours];
  updated[lastIdx] = {
    ...last,
    endMs,
    endWeightGrams: round1(endWeightGrams),
    pouredGrams: poured,
  };
  return updated;
}

function updateOpenPourProgress(
  pours: readonly PourIntervalRecord[],
  currentWeightGrams: number,
): readonly PourIntervalRecord[] {
  if (pours.length === 0) {
    return pours;
  }
  const lastIdx = pours.length - 1;
  const last = pours[lastIdx];
  if (!last || last.endMs !== null) {
    return pours;
  }
  const poured = Math.max(0, round1(currentWeightGrams - last.startWeightGrams));
  if (poured === last.pouredGrams) {
    return pours;
  }
  const updated = [...pours];
  updated[lastIdx] = {
    ...last,
    pouredGrams: poured,
  };
  return updated;
}

function closeOpenRinse(
  rinsePours: readonly RinseIntervalRecord[],
  endMs: number,
  endWeightGrams: number,
): readonly RinseIntervalRecord[] {
  if (rinsePours.length === 0) {
    return rinsePours;
  }
  const lastIdx = rinsePours.length - 1;
  const last = rinsePours[lastIdx];
  if (!last || last.endMs !== null) {
    return rinsePours;
  }
  const rinsed = Math.max(0, round1(endWeightGrams - last.startWeightGrams));
  const updated = [...rinsePours];
  updated[lastIdx] = {
    ...last,
    endMs,
    endWeightGrams: round1(endWeightGrams),
    rinsedGrams: rinsed,
  };
  return updated;
}

function updateOpenRinseProgress(
  rinsePours: readonly RinseIntervalRecord[],
  currentWeightGrams: number,
): readonly RinseIntervalRecord[] {
  if (rinsePours.length === 0) {
    return rinsePours;
  }
  const lastIdx = rinsePours.length - 1;
  const last = rinsePours[lastIdx];
  if (!last || last.endMs !== null) {
    return rinsePours;
  }
  const rinsed = Math.max(0, round1(currentWeightGrams - last.startWeightGrams));
  if (rinsed === last.rinsedGrams) {
    return rinsePours;
  }
  const updated = [...rinsePours];
  updated[lastIdx] = {
    ...last,
    rinsedGrams: rinsed,
  };
  return updated;
}

function closeOpenImmersion(
  immersions: readonly ImmersionIntervalRecord[],
  endMs: number,
  weightAtReleaseGrams: number,
): readonly ImmersionIntervalRecord[] {
  if (immersions.length === 0) {
    return immersions;
  }
  const lastIdx = immersions.length - 1;
  const last = immersions[lastIdx];
  if (!last || last.endMs !== null) {
    return immersions;
  }
  const updated = [...immersions];
  updated[lastIdx] = {
    ...last,
    endMs,
    weightAtReleaseGrams: round1(weightAtReleaseGrams),
  };
  return updated;
}

function closeOpenPurposeWeighing(
  records: readonly PurposeWeighingRecord[],
  endMs: number,
  endWeightGrams: number,
  isStableAtEnd: boolean | null,
): readonly PurposeWeighingRecord[] {
  if (records.length === 0) {
    return records;
  }
  const lastIdx = records.length - 1;
  const last = records[lastIdx];
  if (!last || last.endMs !== null) {
    return records;
  }
  const updated = [...records];
  updated[lastIdx] = {
    ...last,
    endMs,
    endWeightGrams: round1(endWeightGrams),
    deltaWeightGrams: Math.max(0, round1(endWeightGrams - last.startWeightGrams)),
    isStableAtEnd,
  };
  return updated;
}

function stepPurposeWeighing(
  records: readonly PurposeWeighingRecord[],
  purpose: PurposeWeighingRecord['purpose'],
  ts: number,
  weight: number,
  lastWeight: number,
  flow: number,
  isStable: boolean | null,
): readonly PurposeWeighingRecord[] {
  const lastIdx = records.length - 1;
  const last = lastIdx >= 0 ? records[lastIdx] : undefined;

  if (last && last.endMs === null && last.purpose !== purpose) {
    const closed = closeOpenPurposeWeighing(records, ts, lastWeight, isStable);
    return stepPurposeWeighing(
      closed,
      purpose,
      ts,
      weight,
      lastWeight,
      flow,
      isStable,
    );
  }

  const weightIncreased = weight - lastWeight >= 0.3 || flow >= 0.3;
  if (last && last.endMs === null && last.purpose === purpose) {
    const delta = Math.max(0, round1(weight - last.startWeightGrams));
    const updated = [...records];
    // 重量が安定または減少した場合に区間を閉じる
    if (lastWeight - weight >= 1.0) {
      updated[lastIdx] = {
        ...last,
        endMs: ts,
        endWeightGrams: round1(lastWeight),
        deltaWeightGrams: Math.max(
          0,
          round1(lastWeight - last.startWeightGrams),
        ),
        isStableAtEnd: true,
      };
      return updated;
    }
    updated[lastIdx] = {
      ...last,
      endWeightGrams: round1(weight),
      deltaWeightGrams: delta,
      isStableAtEnd: isStable,
    };
    return updated;
  }

  if (weightIncreased || (weight >= 0.5 && isStable === true && !last)) {
    const startW = weight - lastWeight >= 0.3 ? lastWeight : 0;
    return [
      ...records,
      {
        purpose,
        startMs: ts,
        endMs: null,
        startWeightGrams: round1(startW),
        endWeightGrams: round1(weight),
        deltaWeightGrams: Math.max(0, round1(weight - startW)),
        isStableAtEnd: isStable,
      },
    ];
  }

  return records;
}

function closeOpenUnclassifiedWeightChange(
  records: readonly UnclassifiedWeightChangeRecord[],
  endMs: number,
  endWeightGrams: number,
  isStableAtEnd: boolean | null,
): readonly UnclassifiedWeightChangeRecord[] {
  if (records.length === 0) {
    return records;
  }
  const lastIdx = records.length - 1;
  const last = records[lastIdx];
  if (!last || last.endMs !== null) {
    return records;
  }
  const updated = [...records];
  updated[lastIdx] = {
    ...last,
    endMs,
    endWeightGrams: round1(endWeightGrams),
    deltaWeightGrams: Math.max(0, round1(endWeightGrams - last.startWeightGrams)),
    isStableAtEnd,
  };
  return updated;
}

function stepUnclassifiedWeightChange(
  records: readonly UnclassifiedWeightChangeRecord[],
  ts: number,
  weight: number,
  lastWeight: number,
  flow: number,
  isStable: boolean | null,
  config: PourStateMachineConfig,
): readonly UnclassifiedWeightChangeRecord[] {
  const lastIdx = records.length - 1;
  const last = lastIdx >= 0 ? records[lastIdx] : undefined;
  const weightDelta = weight - lastWeight;

  if (last && last.endMs === null) {
    if (lastWeight - weight >= 1.0) {
      return closeOpenUnclassifiedWeightChange(records, ts, lastWeight, isStable);
    }
    const updated = [...records];
    const nextDelta = Math.max(0, round1(weight - last.startWeightGrams));
    const nextPeakFlow = Math.max(last.peakFlowRateGramsPerSec, Math.max(0, flow));
    if (flow <= config.pourStopFlowRate && isStable === true && weightDelta <= 0.1) {
      updated[lastIdx] = {
        ...last,
        endMs: ts,
        endWeightGrams: round1(weight),
        deltaWeightGrams: nextDelta,
        peakFlowRateGramsPerSec: round1(nextPeakFlow),
        isStableAtEnd: true,
      };
      return updated;
    }
    updated[lastIdx] = {
      ...last,
      endWeightGrams: round1(weight),
      deltaWeightGrams: nextDelta,
      peakFlowRateGramsPerSec: round1(nextPeakFlow),
      isStableAtEnd: isStable,
    };
    return updated;
  }

  if (flow >= config.pourStartFlowRate || weightDelta >= 0.5) {
    const startW = weightDelta >= 0.5 ? lastWeight : weight;
    return [
      ...records,
      {
        startMs: ts,
        endMs: null,
        startWeightGrams: round1(startW),
        endWeightGrams: round1(weight),
        deltaWeightGrams: Math.max(0, round1(weight - startW)),
        peakFlowRateGramsPerSec: round1(Math.max(0, flow)),
        isStableAtEnd: isStable,
      },
    ];
  }

  return records;
}

/**
 * 確定した抽出用注湯区間のみから総抽出湯量 (g) を算出する。
 * リンス水・Tare前重量・器具重量は一切含めない。
 */
export function sumBrewPourWaterGrams(
  pours: readonly PourIntervalRecord[],
): number {
  const sum = pours.reduce((acc, p) => acc + Math.max(0, p.pouredGrams ?? 0), 0);
  return round1(sum);
}

/**
 * 1サンプルを投入して次の状態とイベント履歴を返す純粋関数
 */
export function stepPourStateMachine(
  prev: PourStateMachineState,
  sample: PourMachineSample,
  config: PourStateMachineConfig = DEFAULT_POUR_STATE_MACHINE_CONFIG,
): PourStateMachineState {
  if (prev.phase === 'finished') {
    return prev;
  }

  // 時刻異常・NaN・負値の防御
  if (
    !Number.isFinite(sample.timestampMs) ||
    !Number.isFinite(sample.weightGrams) ||
    !Number.isFinite(sample.flowRateGramsPerSec) ||
    sample.timestampMs < 0
  ) {
    return {
      ...prev,
      ignoredOutOfOrderCount: prev.ignoredOutOfOrderCount + 1,
    };
  }

  // 重複・順序逆転サンプルの破棄
  if (
    prev.lastTimestampMs !== null &&
    sample.timestampMs <= prev.lastTimestampMs
  ) {
    return {
      ...prev,
      ignoredOutOfOrderCount: prev.ignoredOutOfOrderCount + 1,
    };
  }

  const ts = Math.round(sample.timestampMs);
  const weight = round1(sample.weightGrams);
  const flow = round1(sample.flowRateGramsPerSec);

  let state: PourStateMachineState = prev;

  // 風袋引きイベント処理（開いている注湯・リンス区間を Tare 直前重量で安全に閉じてから 0g へリセット）
  if (sample.isTare) {
    const preTareWeight = state.lastWeightGrams;
    let nextPours = state.pours;
    let nextRinsePours = state.rinsePours;
    let nextPhase = state.phase;
    const nextEvents: PourEventRecord[] = [...state.events];

    if (state.phase === 'bloom' || state.phase === 'pouring') {
      nextPours = closeOpenPour(nextPours, ts, preTareWeight);
      nextEvents.push({
        type: 'pour-end',
        elapsedMs: ts,
        pourIndex: state.currentPourIndex,
        weightGrams: preTareWeight,
      });
      nextPhase = 'paused';
    } else if (state.phase === 'rinse') {
      nextRinsePours = closeOpenRinse(nextRinsePours, ts, preTareWeight);
      nextEvents.push({
        type: 'rinse-end',
        elapsedMs: ts,
        pourIndex: null,
        weightGrams: preTareWeight,
      });
      nextPhase = state.currentPourIndex > 0 ? 'paused' : 'idle';
    }

    const nextPurposeWeighings = closeOpenPurposeWeighing(
      state.purposeWeighings,
      ts,
      preTareWeight,
      sample.isStable ?? null,
    );
    const nextUnclassified = closeOpenUnclassifiedWeightChange(
      state.unclassifiedWeightChanges,
      ts,
      preTareWeight,
      sample.isStable ?? null,
    );

    nextEvents.push({
      type: 'tare',
      elapsedMs: ts,
      pourIndex: null,
      weightGrams: 0,
      deltaWeightGrams: preTareWeight,
    });

    return {
      ...state,
      phase: nextPhase,
      lastTimestampMs: ts,
      lastWeightGrams: 0,
      pendingPourStartMs: null,
      pendingPourStartWeight: null,
      pendingPauseStartMs: null,
      pendingPauseStartWeight: null,
      pours: nextPours,
      rinsePours: nextRinsePours,
      purposeWeighings: nextPurposeWeighings,
      unclassifiedWeightChanges: nextUnclassified,
      events: nextEvents,
    };
  }

  // 長時間のサンプル欠落を検出した場合、開いていた注湯を直前正常時刻で閉じ、欠損区間を記録する
  if (
    state.lastTimestampMs !== null &&
    ts - state.lastTimestampMs > config.maxSampleGapMs
  ) {
    const gapTime = state.lastTimestampMs;
    const gapWeight = state.lastWeightGrams;
    let nextPours = state.pours;
    let nextRinsePours = state.rinsePours;
    const nextEvents = [...state.events];
    let nextPhase = state.phase;

    if (state.phase === 'bloom' || state.phase === 'pouring') {
      nextPours = closeOpenPour(nextPours, gapTime, gapWeight);
      nextEvents.push(
        {
          type: 'pour-end',
          elapsedMs: gapTime,
          pourIndex: state.currentPourIndex,
          weightGrams: gapWeight,
        },
        {
          type: 'pause-start',
          elapsedMs: gapTime,
          pourIndex: state.currentPourIndex,
          weightGrams: gapWeight,
        },
      );
      nextPhase = 'paused';
    } else if (state.phase === 'rinse') {
      nextRinsePours = closeOpenRinse(nextRinsePours, gapTime, gapWeight);
      nextEvents.push({
        type: 'rinse-end',
        elapsedMs: gapTime,
        pourIndex: null,
        weightGrams: gapWeight,
      });
      nextPhase = state.currentPourIndex > 0 ? 'paused' : 'idle';
    }

    state = {
      ...state,
      phase: nextPhase,
      pours: nextPours,
      rinsePours: nextRinsePours,
      events: nextEvents,
      lastTimestampMs: ts,
      lastWeightGrams: weight,
      purposeWeighings: closeOpenPurposeWeighing(state.purposeWeighings, gapTime, gapWeight, null),
      unclassifiedWeightChanges: closeOpenUnclassifiedWeightChange(
        state.unclassifiedWeightChanges, gapTime, gapWeight, null,
      ),
      dataGaps: [
        ...state.dataGaps,
        {
          startMs: gapTime,
          endMs: ts,
          reason: 'packet_timeout',
        },
      ],
      pendingPourStartMs: null,
      pendingPourStartWeight: null,
      pendingPauseStartMs: null,
      pendingPauseStartWeight: null,
      gapDetectedCount: state.gapDetectedCount + 1,
    };
  }

  // ドリッパー取り外し検知（明示フラグまたは抽出後の大きな重量減少）→ 抽出終了時刻を確定し、以降の映像を抽出時間へ含めない
  const removalDrop = config.dripperRemovalDropGrams ?? 40;
  const inferredRemoval =
    state.currentPourIndex > 0 &&
    state.phase !== 'bloom' &&
    state.phase !== 'pouring' &&
    state.lastWeightGrams - weight >= removalDrop &&
    sample.weighingPurpose !== 'rinse_water';

  if (
    state.currentPourIndex > 0 &&
    state.brewEndOffsetMs === null &&
    (sample.dripperRemoved === true || inferredRemoval)
  ) {
    const closedPours = closeOpenPour(state.pours, ts, state.lastWeightGrams);
    const closedImmersions = closeOpenImmersion(
      state.immersions,
      ts,
      state.lastWeightGrams,
    );
    const nextEvents: PourEventRecord[] = [
      ...state.events,
      {
        type: 'remove-dripper',
        elapsedMs: ts,
        pourIndex: state.currentPourIndex,
        weightGrams: weight,
        deltaWeightGrams: round1(weight - state.lastWeightGrams),
      },
      {
        type: 'brew-end',
        elapsedMs: ts,
        pourIndex: state.currentPourIndex,
        weightGrams: state.lastWeightGrams,
      },
    ];
    return {
      ...state,
      phase: 'drawdown',
      brewEndOffsetMs: ts,
      lastTimestampMs: ts,
      lastWeightGrams: weight,
      pours: closedPours,
      immersions: closedImmersions,
      events: nextEvents,
      pendingPourStartMs: null,
      pendingPourStartWeight: null,
      pendingPauseStartMs: null,
      pendingPauseStartWeight: null,
    };
  }

  // 浸漬型ドリッパーの弁状態変化（closed -> immersion 開始、closed -> open で release-valve）
  if (sample.valveState === 'closed' && state.lastValveState !== 'closed') {
    const nextImmersions: ImmersionIntervalRecord[] = [
      ...state.immersions,
      {
        startMs: ts,
        endMs: null,
        weightAtStartGrams: weight,
        weightAtReleaseGrams: null,
      },
    ];
    state = {
      ...state,
      lastValveState: 'closed',
      immersions: nextImmersions,
      events: [
        ...state.events,
        {
          type: 'immersion-start',
          elapsedMs: ts,
          pourIndex: state.currentPourIndex > 0 ? state.currentPourIndex : null,
          weightGrams: weight,
        },
      ],
    };
  } else if (sample.valveState === 'open' && state.lastValveState === 'closed') {
    const closedImmersions = closeOpenImmersion(state.immersions, ts, weight);
    state = {
      ...state,
      lastValveState: 'open',
      phase: state.phase === 'immersion' ? 'paused' : state.phase,
      immersions: closedImmersions,
      events: [
        ...state.events,
        {
          type: 'release-valve',
          elapsedMs: ts,
          pourIndex: state.currentPourIndex > 0 ? state.currentPourIndex : null,
          weightGrams: weight,
        },
      ],
    };
  }

  // 抽出終了確定後のサンプル（落ち切り後の映像）は重量のみ追跡し、新規注湯として扱わない
  if (state.brewEndOffsetMs !== null) {
    if (sample.weighingPurpose === 'beverage') {
      const nextPurposeWeighings = stepPurposeWeighing(
        state.purposeWeighings,
        'beverage',
        ts,
        weight,
        state.lastWeightGrams,
        flow,
        sample.isStable ?? null,
      );
      return {
        ...state,
        lastTimestampMs: ts,
        lastWeightGrams: weight,
        purposeWeighings: nextPurposeWeighings,
      };
    }
    return {
      ...state,
      lastTimestampMs: ts,
      lastWeightGrams: weight,
    };
  }

  // 計量用途の解決（明示されない場合や unknown は本抽出注湯として確定してはならない — 第2回レビュー §1）
  const resolvedPurpose: WeighingPurpose =
    sample.isRinseContext === true
      ? 'rinse_water'
      : (sample.weighingPurpose ?? 'unknown');

  // 豆・粉・器具・抽出液の計量用途では抽出注湯として誤判定せず、用途別計量エピソードとして記録
  if (
    resolvedPurpose === 'beans' ||
    resolvedPurpose === 'grounds' ||
    resolvedPurpose === 'equipment' ||
    resolvedPurpose === 'beverage'
  ) {
    const closedUnclassified = closeOpenUnclassifiedWeightChange(
      state.unclassifiedWeightChanges,
      state.lastTimestampMs ?? ts,
      state.lastWeightGrams,
      sample.isStable ?? null,
    );
    const nextPurposeWeighings = stepPurposeWeighing(
      state.purposeWeighings,
      resolvedPurpose,
      ts,
      weight,
      state.lastWeightGrams,
      flow,
      sample.isStable ?? null,
    );
    return {
      ...state,
      lastTimestampMs: ts,
      lastWeightGrams: weight,
      pendingPourStartMs: null,
      pendingPourStartWeight: null,
      purposeWeighings: nextPurposeWeighings,
      unclassifiedWeightChanges: closedUnclassified,
    };
  }

  // 用途不明 (unknown) の重量増加は本抽出として確定せず、未確定の重量変化観測データとして保持
  if (resolvedPurpose === 'unknown') {
    const closedPurpose = closeOpenPurposeWeighing(
      state.purposeWeighings,
      state.lastTimestampMs ?? ts,
      state.lastWeightGrams,
      sample.isStable ?? null,
    );
    let nextPours = state.pours;
    let nextRinsePours = state.rinsePours;
    let nextPhase = state.phase;
    const nextEvents = [...state.events];
    if (state.phase === 'bloom' || state.phase === 'pouring') {
      nextPours = closeOpenPour(
        nextPours,
        state.lastTimestampMs ?? ts,
        state.lastWeightGrams,
      );
      nextEvents.push({
        type: 'pour-end',
        elapsedMs: state.lastTimestampMs ?? ts,
        pourIndex: state.currentPourIndex,
        weightGrams: state.lastWeightGrams,
      });
      nextPhase = 'paused';
    } else if (state.phase === 'rinse') {
      nextRinsePours = closeOpenRinse(
        nextRinsePours,
        state.lastTimestampMs ?? ts,
        state.lastWeightGrams,
      );
      nextEvents.push({
        type: 'rinse-end',
        elapsedMs: state.lastTimestampMs ?? ts,
        pourIndex: null,
        weightGrams: state.lastWeightGrams,
      });
      nextPhase = state.currentPourIndex > 0 ? 'paused' : 'idle';
    }
    const nextUnclassified = stepUnclassifiedWeightChange(
      state.unclassifiedWeightChanges,
      ts,
      weight,
      state.lastWeightGrams,
      flow,
      sample.isStable ?? null,
      config,
    );
    return {
      ...state,
      phase: nextPhase,
      lastTimestampMs: ts,
      lastWeightGrams: weight,
      pendingPourStartMs: null,
      pendingPourStartWeight: null,
      pendingPauseStartMs: null,
      pendingPauseStartWeight: null,
      pours: nextPours,
      rinsePours: nextRinsePours,
      purposeWeighings: closedPurpose,
      unclassifiedWeightChanges: nextUnclassified,
      events: nextEvents,
    };
  }

  // リンス水または本抽出へ移行した時点で、開いていた別用途・未分類重量変化を閉じる
  if (
    state.purposeWeighings.some(r => r.endMs === null) ||
    state.unclassifiedWeightChanges.some(r => r.endMs === null)
  ) {
    state = {
      ...state,
      purposeWeighings: closeOpenPurposeWeighing(
        state.purposeWeighings,
        state.lastTimestampMs ?? ts,
        state.lastWeightGrams,
        sample.isStable ?? null,
      ),
      unclassifiedWeightChanges: closeOpenUnclassifiedWeightChange(
        state.unclassifiedWeightChanges,
        state.lastTimestampMs ?? ts,
        state.lastWeightGrams,
        sample.isStable ?? null,
      ),
    };
  }

  // リンス水コンテキスト処理（総抽出湯量・投数カウントから完全に分離）
  const isRinse = resolvedPurpose === 'rinse_water';

  if (isRinse) {
    // リンス水の廃棄検知（急な重量減少）
    if (state.lastWeightGrams - weight >= 15) {
      const closedRinse = closeOpenRinse(
        state.rinsePours,
        ts,
        state.lastWeightGrams,
      );
      const nextEvents: PourEventRecord[] = [...state.events];
      if (state.phase === 'rinse') {
        nextEvents.push({
          type: 'rinse-end',
          elapsedMs: ts,
          pourIndex: null,
          weightGrams: state.lastWeightGrams,
        });
      }
      nextEvents.push({
        type: 'rinse-discard',
        elapsedMs: ts,
        pourIndex: null,
        weightGrams: weight,
        deltaWeightGrams: round1(weight - state.lastWeightGrams),
      });
      return {
        ...state,
        phase: state.currentPourIndex > 0 ? 'paused' : 'idle',
        lastTimestampMs: ts,
        lastWeightGrams: weight,
        rinsePours: closedRinse,
        events: nextEvents,
        pendingPourStartMs: null,
        pendingPourStartWeight: null,
        pendingPauseStartMs: null,
        pendingPauseStartWeight: null,
      };
    }

    if (state.phase === 'rinse') {
      const progressedRinse = updateOpenRinseProgress(state.rinsePours, weight);
      if (flow <= config.pourStopFlowRate) {
        const pauseCandidateMs = state.pendingPauseStartMs ?? ts;
        const pauseCandidateWeight = state.pendingPauseStartWeight ?? weight;
        if (ts - pauseCandidateMs >= config.minPauseConfirmMs) {
          const closedRinse = closeOpenRinse(
            progressedRinse,
            pauseCandidateMs,
            pauseCandidateWeight,
          );
          return {
            ...state,
            phase: state.currentPourIndex > 0 ? 'paused' : 'idle',
            lastTimestampMs: ts,
            lastWeightGrams: weight,
            rinsePours: closedRinse,
            events: [
              ...state.events,
              {
                type: 'rinse-end',
                elapsedMs: pauseCandidateMs,
                pourIndex: null,
                weightGrams: pauseCandidateWeight,
              },
            ],
            pendingPauseStartMs: null,
            pendingPauseStartWeight: null,
          };
        }
        return {
          ...state,
          lastTimestampMs: ts,
          lastWeightGrams: weight,
          rinsePours: progressedRinse,
          pendingPauseStartMs: pauseCandidateMs,
          pendingPauseStartWeight: pauseCandidateWeight,
        };
      }
      return {
        ...state,
        lastTimestampMs: ts,
        lastWeightGrams: weight,
        rinsePours: progressedRinse,
        pendingPauseStartMs: null,
        pendingPauseStartWeight: null,
      };
    }

    // リンス注湯開始判定
    if (flow >= config.pourStartFlowRate) {
      const startCandidateMs = state.pendingPourStartMs ?? ts;
      const startCandidateWeight = state.pendingPourStartWeight ?? weight;
      if (ts - startCandidateMs >= config.minPourConfirmMs) {
        return {
          ...state,
          phase: 'rinse',
          lastTimestampMs: ts,
          lastWeightGrams: weight,
          rinsePours: [
            ...state.rinsePours,
            {
              startMs: startCandidateMs,
              endMs: null,
              startWeightGrams: startCandidateWeight,
              endWeightGrams: null,
              rinsedGrams: Math.max(0, round1(weight - startCandidateWeight)),
            },
          ],
          events: [
            ...state.events,
            {
              type: 'rinse-start',
              elapsedMs: startCandidateMs,
              pourIndex: null,
              weightGrams: startCandidateWeight,
            },
          ],
          pendingPourStartMs: null,
          pendingPourStartWeight: null,
          pendingPauseStartMs: null,
          pendingPauseStartWeight: null,
        };
      }
      return {
        ...state,
        lastTimestampMs: ts,
        lastWeightGrams: weight,
        pendingPourStartMs: startCandidateMs,
        pendingPourStartWeight: startCandidateWeight,
      };
    }

    return {
      ...state,
      lastTimestampMs: ts,
      lastWeightGrams: weight,
      pendingPourStartMs: null,
      pendingPourStartWeight: null,
    };
  }

  // リンス状態から抽出コンテキストへ切り替わった場合は開いたリンスを閉じる
  if (state.phase === 'rinse') {
    const closedRinse = closeOpenRinse(
      state.rinsePours,
      state.lastTimestampMs ?? ts,
      state.lastWeightGrams,
    );
    state = {
      ...state,
      phase: state.currentPourIndex > 0 ? 'paused' : 'idle',
      rinsePours: closedRinse,
      events: [
        ...state.events,
        {
          type: 'rinse-end',
          elapsedMs: state.lastTimestampMs ?? ts,
          pourIndex: null,
          weightGrams: state.lastWeightGrams,
        },
      ],
    };
  }

  // IDLE / PAUSED / IMMERSION からの抽出注湯開始判定（投数上限なし: 1投〜5投以上）
  if (
    state.phase === 'idle' ||
    state.phase === 'paused' ||
    state.phase === 'immersion'
  ) {
    if (flow >= config.pourStartFlowRate) {
      const startCandidateMs = state.pendingPourStartMs ?? ts;
      const startCandidateWeight = state.pendingPourStartWeight ?? weight;

      if (ts - startCandidateMs >= config.minPourConfirmMs) {
        const nextPourIndex = state.currentPourIndex + 1;
        const isFirstPour = nextPourIndex === 1;
        // 1投式を無条件で蒸らし扱いしない：1投目開始時点は 'pouring' / isBloom: false とし、
        // 2投目以降の注湯が開始された時点で1投目を蒸らし (bloom) と確定する（第2回レビュー §1）
        const nextPhase: PourPhase = 'pouring';
        const nextEvents: PourEventRecord[] = [...state.events];
        let basePours: PourIntervalRecord[] = [...state.pours];

        if (isFirstPour) {
          nextEvents.push({
            type: 'brew-start',
            elapsedMs: startCandidateMs,
            pourIndex: 1,
            weightGrams: startCandidateWeight,
          });
        } else {
          if (
            nextPourIndex === 2 &&
            basePours.length >= 1 &&
            basePours[0] &&
            !basePours[0].isBloom
          ) {
            basePours = basePours.map((p, i) =>
              i === 0 ? { ...p, isBloom: true } : p,
            );
            nextEvents.push({
              type: 'bloom-start',
              elapsedMs: basePours[0].startMs,
              pourIndex: 1,
              weightGrams: basePours[0].startWeightGrams,
            });
          }
          nextEvents.push({
            type: 'pause-end',
            elapsedMs: startCandidateMs,
            pourIndex: state.currentPourIndex,
            weightGrams: startCandidateWeight,
          });
        }

        nextEvents.push({
          type: 'pour-start',
          elapsedMs: startCandidateMs,
          pourIndex: nextPourIndex,
          weightGrams: startCandidateWeight,
        });

        const nextPours: PourIntervalRecord[] = [
          ...basePours,
          {
            pourIndex: nextPourIndex,
            startMs: startCandidateMs,
            endMs: null,
            startWeightGrams: startCandidateWeight,
            endWeightGrams: null,
            pouredGrams: Math.max(0, round1(weight - startCandidateWeight)),
            isBloom: false,
          },
        ];

        return {
          ...state,
          phase: nextPhase,
          currentPourIndex: nextPourIndex,
          brewStartOffsetMs: state.brewStartOffsetMs ?? startCandidateMs,
          lastTimestampMs: ts,
          lastWeightGrams: weight,
          pendingPourStartMs: null,
          pendingPourStartWeight: null,
          pendingPauseStartMs: null,
          pendingPauseStartWeight: null,
          events: nextEvents,
          pours: nextPours,
        };
      }

      // まだ確定時間未満 → 候補時刻を保持
      return {
        ...state,
        lastTimestampMs: ts,
        lastWeightGrams: weight,
        pendingPourStartMs: startCandidateMs,
        pendingPourStartWeight: startCandidateWeight,
      };
    }

    // 流速がしきい値未満なら開始候補をリセット（単発ノイズ除去）
    return {
      ...state,
      lastTimestampMs: ts,
      lastWeightGrams: weight,
      pendingPourStartMs: null,
      pendingPourStartWeight: null,
    };
  }

  // BLOOM または POURING 中の休止判定
  const progressedPours = updateOpenPourProgress(state.pours, weight);

  if (flow <= config.pourStopFlowRate) {
    const pauseCandidateMs = state.pendingPauseStartMs ?? ts;
    const pauseCandidateWeight = state.pendingPauseStartWeight ?? weight;

    if (ts - pauseCandidateMs >= config.minPauseConfirmMs) {
      const closedPours = closeOpenPour(
        progressedPours,
        pauseCandidateMs,
        pauseCandidateWeight,
      );
      const nextEvents: PourEventRecord[] = [
        ...state.events,
        {
          type: 'pour-end',
          elapsedMs: pauseCandidateMs,
          pourIndex: state.currentPourIndex,
          weightGrams: pauseCandidateWeight,
        },
        {
          type: 'pause-start',
          elapsedMs: pauseCandidateMs,
          pourIndex: state.currentPourIndex,
          weightGrams: pauseCandidateWeight,
        },
      ];

      return {
        ...state,
        phase: state.lastValveState === 'closed' ? 'immersion' : 'paused',
        lastTimestampMs: ts,
        lastWeightGrams: weight,
        pendingPauseStartMs: null,
        pendingPauseStartWeight: null,
        pendingPourStartMs: null,
        pendingPourStartWeight: null,
        events: nextEvents,
        pours: closedPours,
      };
    }

    return {
      ...state,
      lastTimestampMs: ts,
      lastWeightGrams: weight,
      pendingPauseStartMs: pauseCandidateMs,
      pendingPauseStartWeight: pauseCandidateWeight,
      pours: progressedPours,
    };
  }

  // 注湯継続中 → 停止候補をクリア（チャタリング耐性）
  return {
    ...state,
    lastTimestampMs: ts,
    lastWeightGrams: weight,
    pendingPauseStartMs: null,
    pendingPauseStartWeight: null,
    pours: progressedPours,
  };
}

/**
 * 録画終了時に開いている注湯・リンス・浸漬と抽出セッションを確定する。
 * 既にドリッパー取り外し等で brewEndOffsetMs が確定済みの場合は、
 * 抽出終了後の映像時間を抽出時間へ含めない。
 */
export function finalizePourStateMachine(
  prev: PourStateMachineState,
  endTimestampMs: number,
): PourStateMachineState {
  if (prev.phase === 'finished') {
    return prev;
  }

  const safeEndMs = Math.max(
    prev.lastTimestampMs ?? 0,
    Number.isFinite(endTimestampMs) ? Math.round(endTimestampMs) : 0,
  );
  const finalWeight = prev.lastWeightGrams;
  let nextPours = prev.pours;
  let nextRinsePours = prev.rinsePours;
  let nextImmersions = prev.immersions;
  const nextEvents = [...prev.events];

  if (prev.phase === 'bloom' || prev.phase === 'pouring') {
    nextPours = closeOpenPour(nextPours, safeEndMs, finalWeight);
    nextEvents.push({
      type: 'pour-end',
      elapsedMs: safeEndMs,
      pourIndex: prev.currentPourIndex,
      weightGrams: finalWeight,
    });
  } else if (prev.phase === 'rinse') {
    nextRinsePours = closeOpenRinse(nextRinsePours, safeEndMs, finalWeight);
    nextEvents.push({
      type: 'rinse-end',
      elapsedMs: safeEndMs,
      pourIndex: null,
      weightGrams: finalWeight,
    });
  }

  nextImmersions = closeOpenImmersion(nextImmersions, safeEndMs, finalWeight);
  const nextPurposeWeighings = closeOpenPurposeWeighing(
    prev.purposeWeighings,
    safeEndMs,
    finalWeight,
    null,
  );
  const nextUnclassified = closeOpenUnclassifiedWeightChange(
    prev.unclassifiedWeightChanges,
    safeEndMs,
    finalWeight,
    null,
  );

  let resolvedBrewEndMs = prev.brewEndOffsetMs;
  if (prev.currentPourIndex > 0 && resolvedBrewEndMs === null) {
    // ドリッパー取り外しが未観測でも、録画停止時刻を無条件に抽出終了とするのではなく
    // 開いていた最終注湯があればそこ、閉じていれば最終注湯終了または停止時刻を暫定終了として記録
    resolvedBrewEndMs = safeEndMs;
    nextEvents.push({
      type: 'brew-end',
      elapsedMs: resolvedBrewEndMs,
      pourIndex: prev.currentPourIndex,
      weightGrams: finalWeight,
    });
  }

  return {
    ...prev,
    phase: 'finished',
    brewEndOffsetMs: resolvedBrewEndMs,
    lastTimestampMs: safeEndMs,
    pendingPourStartMs: null,
    pendingPourStartWeight: null,
    pendingPauseStartMs: null,
    pendingPauseStartWeight: null,
    pours: nextPours,
    rinsePours: nextRinsePours,
    immersions: nextImmersions,
    purposeWeighings: nextPurposeWeighings,
    unclassifiedWeightChanges: nextUnclassified,
    events: nextEvents,
  };
}
