import {
  createInitialPourStateMachineState,
  DEFAULT_POUR_STATE_MACHINE_CONFIG,
  finalizePourStateMachine,
  PourMachineSample,
  stepPourStateMachine,
} from '../src/domain/pourStateMachine';

function feedSamples(samples: PourMachineSample[]) {
  let state = createInitialPourStateMachineState();
  for (const sample of samples) {
    state = stepPourStateMachine(
      state,
      sample,
      DEFAULT_POUR_STATE_MACHINE_CONFIG,
    );
  }
  return state;
}

describe('pourStateMachine (抽出イベント・投数自動判定)', () => {
  it('detects bloom (1st pour), pause, 2nd pour, and finalizes on recording stop', () => {
    const state = feedSamples([
      { timestampMs: 1000, weightGrams: 0.0, flowRateGramsPerSec: 0.0 },
      // 1投目開始 (t=4000..4400 で 300ms以上継続)
      { timestampMs: 4000, weightGrams: 1.0, flowRateGramsPerSec: 2.5 },
      { timestampMs: 4400, weightGrams: 2.5, flowRateGramsPerSec: 3.0 },
      { timestampMs: 7000, weightGrams: 20.0, flowRateGramsPerSec: 2.8 },
      { timestampMs: 10000, weightGrams: 35.0, flowRateGramsPerSec: 2.4 },
      { timestampMs: 12000, weightGrams: 42.0, flowRateGramsPerSec: 2.2 },
      // 1投目休止 (t=13000..13700 で 600ms以上低流速)
      { timestampMs: 13000, weightGrams: 45.0, flowRateGramsPerSec: 0.1 },
      { timestampMs: 13700, weightGrams: 45.1, flowRateGramsPerSec: 0.0 },
      // 2投目開始 (t=35000..35400)
      { timestampMs: 35000, weightGrams: 47.0, flowRateGramsPerSec: 3.2 },
      { timestampMs: 35400, weightGrams: 49.0, flowRateGramsPerSec: 3.5 },
      { timestampMs: 38000, weightGrams: 60.0, flowRateGramsPerSec: 3.1 },
      { timestampMs: 41000, weightGrams: 72.0, flowRateGramsPerSec: 2.8 },
    ]);

    expect(state.phase).toBe('pouring');
    expect(state.currentPourIndex).toBe(2);
    expect(state.brewStartOffsetMs).toBe(4000);
    expect(state.pours).toHaveLength(2);
    expect(state.pours[0]?.endMs).toBe(13000);
    expect(state.pours[0]?.pouredGrams).toBe(44.0);

    const finalized = finalizePourStateMachine(state, 45000);
    expect(finalized.phase).toBe('finished');
    expect(finalized.pours[1]?.endMs).toBe(45000);
    expect(finalized.events.some(e => e.type === 'brew-start')).toBe(true);
    expect(finalized.events.some(e => e.type === 'bloom-start')).toBe(true);
    expect(finalized.events.some(e => e.type === 'brew-end')).toBe(true);
  });

  it('ignores single short spike noise below minPourConfirmMs', () => {
    const state = feedSamples([
      { timestampMs: 1000, weightGrams: 0.0, flowRateGramsPerSec: 0.0 },
      { timestampMs: 2000, weightGrams: 0.4, flowRateGramsPerSec: 1.5 }, // 150msだけのノイズ
      { timestampMs: 2150, weightGrams: 0.4, flowRateGramsPerSec: 0.1 },
      { timestampMs: 3000, weightGrams: 0.4, flowRateGramsPerSec: 0.0 },
    ]);

    expect(state.phase).toBe('idle');
    expect(state.currentPourIndex).toBe(0);
    expect(state.pours).toHaveLength(0);
  });

  it('resists brief flow-rate chattering during continuous pouring without splitting pour index', () => {
    const state = feedSamples([
      { timestampMs: 1000, weightGrams: 0.0, flowRateGramsPerSec: 2.4 },
      { timestampMs: 1400, weightGrams: 2.0, flowRateGramsPerSec: 2.8 },
      // 300msだけ流速が0.2に落ちる（600ms未満のチャタリング）
      { timestampMs: 5000, weightGrams: 20.0, flowRateGramsPerSec: 0.2 },
      { timestampMs: 5300, weightGrams: 20.5, flowRateGramsPerSec: 2.5 },
      { timestampMs: 8000, weightGrams: 35.0, flowRateGramsPerSec: 2.6 },
    ]);

    expect(state.currentPourIndex).toBe(1);
    expect(state.phase).toBe('bloom');
    expect(state.pours).toHaveLength(1);
  });

  it('ignores out-of-order, duplicate, negative, and NaN timestamps safely', () => {
    const state = feedSamples([
      { timestampMs: 2000, weightGrams: 0.0, flowRateGramsPerSec: 2.0 },
      { timestampMs: 2000, weightGrams: 1.0, flowRateGramsPerSec: 2.0 }, // 重複
      { timestampMs: 1500, weightGrams: 2.0, flowRateGramsPerSec: 2.0 }, // 逆転
      { timestampMs: -100, weightGrams: 3.0, flowRateGramsPerSec: 2.0 }, // 負時刻
      { timestampMs: Number.NaN, weightGrams: 4.0, flowRateGramsPerSec: 2.0 }, // NaN
      { timestampMs: 2400, weightGrams: 5.0, flowRateGramsPerSec: 2.5 }, // 正常継続
    ]);

    expect(state.ignoredOutOfOrderCount).toBe(4);
    expect(state.currentPourIndex).toBe(1);
    expect(state.lastTimestampMs).toBe(2400);
  });

  it('safely closes an active pour on large sample gap and resumes on next pour', () => {
    const state = feedSamples([
      { timestampMs: 1000, weightGrams: 0.0, flowRateGramsPerSec: 2.5 },
      { timestampMs: 1400, weightGrams: 2.0, flowRateGramsPerSec: 2.8 },
      { timestampMs: 4000, weightGrams: 30.0, flowRateGramsPerSec: 2.5 },
      // 6秒欠落 (maxSampleGapMs = 4000ms を超過)
      { timestampMs: 10000, weightGrams: 30.5, flowRateGramsPerSec: 2.2 },
      { timestampMs: 10400, weightGrams: 33.0, flowRateGramsPerSec: 2.6 },
    ]);

    expect(state.gapDetectedCount).toBe(1);
    expect(state.currentPourIndex).toBe(2);
    expect(state.pours[0]?.endMs).toBe(4000);
    expect(state.pours[1]?.startMs).toBe(10000);
  });

  it('records tare events explicitly', () => {
    const state = feedSamples([
      { timestampMs: 1000, weightGrams: 120.0, flowRateGramsPerSec: 0.0 },
      {
        timestampMs: 1500,
        weightGrams: 0.0,
        flowRateGramsPerSec: 0.0,
        isTare: true,
      },
    ]);

    expect(state.events).toHaveLength(1);
    expect(state.events[0]?.type).toBe('tare');
    expect(state.lastWeightGrams).toBe(0);
  });
});
