/**
 * 抽出イベント・投数自動判定 状態マシン（純粋ドメインロジック）
 *
 * 設計書 §5.3（抽出イベントの記録）および AGENTS.md §4・§5 準拠:
 * - 重量および流速の時系列サンプルから、抽出開始・蒸らし(1投目)・注湯開始/終了・
 *   投数の切り替わり・抽出終了・風袋引きをヒステリシス付きで自動判定する。
 * - ReactやBLEライブラリに一切依存しない純粋関数として実装し、単体テストで全境界を検証する。
 */

export type PourPhase = 'idle' | 'bloom' | 'pouring' | 'paused' | 'finished';

export type PourEventType =
  | 'brew-start'
  | 'bloom-start'
  | 'pour-start'
  | 'pour-end'
  | 'pause-start'
  | 'pause-end'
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
}

export interface PourEventRecord {
  readonly type: PourEventType;
  /** 録画開始基準の相対時刻 (ms) */
  readonly elapsedMs: number;
  /** 対象投数 (1始まり。tareなど投数非依存イベントは null) */
  readonly pourIndex: number | null;
  /** イベント時点の重量 (g) */
  readonly weightGrams: number;
}

export interface PourIntervalRecord {
  /** 投数 (1 = 1投目/蒸らし, 2 = 2投目, 3 = 3投目...) */
  readonly pourIndex: number;
  readonly startMs: number;
  readonly endMs: number | null;
  readonly startWeightGrams: number;
  readonly endWeightGrams: number | null;
  readonly pouredGrams: number;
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
}

export const DEFAULT_POUR_STATE_MACHINE_CONFIG: PourStateMachineConfig = {
  pourStartFlowRate: 0.8,
  pourStopFlowRate: 0.3,
  minPourConfirmMs: 300,
  minPauseConfirmMs: 600,
  maxSampleGapMs: 4000,
};

export interface PourStateMachineState {
  readonly phase: PourPhase;
  readonly currentPourIndex: number;
  readonly brewStartOffsetMs: number | null;
  readonly lastTimestampMs: number | null;
  readonly lastWeightGrams: number;
  readonly pendingPourStartMs: number | null;
  readonly pendingPourStartWeight: number | null;
  readonly pendingPauseStartMs: number | null;
  readonly pendingPauseStartWeight: number | null;
  readonly events: readonly PourEventRecord[];
  readonly pours: readonly PourIntervalRecord[];
  readonly ignoredOutOfOrderCount: number;
  readonly gapDetectedCount: number;
}

export function createInitialPourStateMachineState(): PourStateMachineState {
  return {
    phase: 'idle',
    currentPourIndex: 0,
    brewStartOffsetMs: null,
    lastTimestampMs: null,
    lastWeightGrams: 0,
    pendingPourStartMs: null,
    pendingPourStartWeight: null,
    pendingPauseStartMs: null,
    pendingPauseStartWeight: null,
    events: [],
    pours: [],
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

  // 風袋引きイベント処理
  if (sample.isTare) {
    const events = [
      ...state.events,
      {
        type: 'tare' as const,
        elapsedMs: ts,
        pourIndex: null,
        weightGrams: 0,
      },
    ];
    return {
      ...state,
      lastTimestampMs: ts,
      lastWeightGrams: 0,
      pendingPourStartMs: null,
      pendingPourStartWeight: null,
      events,
    };
  }

  // 長時間のサンプル欠落を検出した場合、開いていた注湯は直前の最終正常時刻で安全に閉じる
  if (
    state.lastTimestampMs !== null &&
    ts - state.lastTimestampMs > config.maxSampleGapMs
  ) {
    const gapTime = state.lastTimestampMs;
    const gapWeight = state.lastWeightGrams;
    let nextPours = state.pours;
    let nextEvents = [...state.events];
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
    }

    state = {
      ...state,
      phase: nextPhase,
      pours: nextPours,
      events: nextEvents,
      pendingPourStartMs: null,
      pendingPourStartWeight: null,
      pendingPauseStartMs: null,
      pendingPauseStartWeight: null,
      gapDetectedCount: state.gapDetectedCount + 1,
    };
  }

  // IDLE または PAUSED からの注湯開始判定
  if (state.phase === 'idle' || state.phase === 'paused') {
    if (flow >= config.pourStartFlowRate) {
      const startCandidateMs = state.pendingPourStartMs ?? ts;
      const startCandidateWeight = state.pendingPourStartWeight ?? weight;

      if (ts - startCandidateMs >= config.minPourConfirmMs) {
        const nextPourIndex = state.currentPourIndex + 1;
        const isFirstPour = nextPourIndex === 1;
        const nextPhase: PourPhase = isFirstPour ? 'bloom' : 'pouring';
        const nextEvents: PourEventRecord[] = [...state.events];

        if (isFirstPour) {
          nextEvents.push(
            {
              type: 'brew-start',
              elapsedMs: startCandidateMs,
              pourIndex: 1,
              weightGrams: startCandidateWeight,
            },
            {
              type: 'bloom-start',
              elapsedMs: startCandidateMs,
              pourIndex: 1,
              weightGrams: startCandidateWeight,
            },
          );
        } else {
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
          ...state.pours,
          {
            pourIndex: nextPourIndex,
            startMs: startCandidateMs,
            endMs: null,
            startWeightGrams: startCandidateWeight,
            endWeightGrams: null,
            pouredGrams: Math.max(0, round1(weight - startCandidateWeight)),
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
        phase: 'paused',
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
 * 録画終了時に開いている注湯と抽出セッションを確定する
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
  const nextEvents = [...prev.events];

  if (prev.phase === 'bloom' || prev.phase === 'pouring') {
    nextPours = closeOpenPour(nextPours, safeEndMs, finalWeight);
    nextEvents.push({
      type: 'pour-end',
      elapsedMs: safeEndMs,
      pourIndex: prev.currentPourIndex,
      weightGrams: finalWeight,
    });
  }

  if (prev.currentPourIndex > 0) {
    nextEvents.push({
      type: 'brew-end',
      elapsedMs: safeEndMs,
      pourIndex: prev.currentPourIndex,
      weightGrams: finalWeight,
    });
  }

  return {
    ...prev,
    phase: 'finished',
    lastTimestampMs: safeEndMs,
    pendingPourStartMs: null,
    pendingPourStartWeight: null,
    pendingPauseStartMs: null,
    pendingPauseStartWeight: null,
    pours: nextPours,
    events: nextEvents,
  };
}
