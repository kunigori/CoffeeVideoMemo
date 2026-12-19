import {
  createInitialPourStateMachineState,
  DEFAULT_POUR_STATE_MACHINE_CONFIG,
  finalizePourStateMachine,
  PourMachineSample,
  stepPourStateMachine,
  sumBrewPourWaterGrams,
} from '../src/domain/pourStateMachine';

function feedSamples(
  samples: PourMachineSample[],
  defaultPurpose?: PourMachineSample['weighingPurpose'],
) {
  let state = createInitialPourStateMachineState();
  for (const sample of samples) {
    state = stepPourStateMachine(
      state,
      defaultPurpose !== undefined && sample.weighingPurpose === undefined
        ? { ...sample, weighingPurpose: defaultPurpose }
        : sample,
      DEFAULT_POUR_STATE_MACHINE_CONFIG,
    );
  }
  return state;
}

describe('pourStateMachine (抽出イベント・投数自動判定)', () => {
  it('detects bloom (1st pour), pause, 2nd pour, and finalizes on recording stop', () => {
    const state = feedSamples(
      [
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
      ],
      'brew_water',
    );

    expect(state.phase).toBe('pouring');
    expect(state.currentPourIndex).toBe(2);
    expect(state.brewStartOffsetMs).toBe(4000);
    expect(state.pours).toHaveLength(2);
    expect(state.pours[0]?.endMs).toBe(13000);
    expect(state.pours[0]?.pouredGrams).toBe(44.0);
    expect(state.pours[0]?.isBloom).toBe(true);

    const finalized = finalizePourStateMachine(state, 45000);
    expect(finalized.phase).toBe('finished');
    expect(finalized.pours[1]?.endMs).toBe(45000);
    expect(finalized.events.some(e => e.type === 'brew-start')).toBe(true);
    expect(finalized.events.some(e => e.type === 'bloom-start')).toBe(true);
    expect(finalized.events.some(e => e.type === 'brew-end')).toBe(true);
  });

  it('ignores single short spike noise below minPourConfirmMs', () => {
    const state = feedSamples(
      [
        { timestampMs: 1000, weightGrams: 0.0, flowRateGramsPerSec: 0.0 },
        { timestampMs: 2000, weightGrams: 0.4, flowRateGramsPerSec: 1.5 }, // 150msだけのノイズ
        { timestampMs: 2150, weightGrams: 0.4, flowRateGramsPerSec: 0.1 },
        { timestampMs: 3000, weightGrams: 0.4, flowRateGramsPerSec: 0.0 },
      ],
      'brew_water',
    );

    expect(state.phase).toBe('idle');
    expect(state.currentPourIndex).toBe(0);
    expect(state.pours).toHaveLength(0);
  });

  it('resists brief flow-rate chattering during continuous pouring without splitting pour index', () => {
    const state = feedSamples(
      [
        { timestampMs: 1000, weightGrams: 0.0, flowRateGramsPerSec: 2.4 },
        { timestampMs: 1400, weightGrams: 2.0, flowRateGramsPerSec: 2.8 },
        // 300msだけ流速が0.2に落ちる（600ms未満のチャタリング）
        { timestampMs: 5000, weightGrams: 20.0, flowRateGramsPerSec: 0.2 },
        { timestampMs: 5300, weightGrams: 20.5, flowRateGramsPerSec: 2.5 },
        { timestampMs: 8000, weightGrams: 35.0, flowRateGramsPerSec: 2.6 },
      ],
      'brew_water',
    );

    expect(state.currentPourIndex).toBe(1);
    expect(state.phase).toBe('pouring');
    expect(state.pours).toHaveLength(1);
    expect(state.pours[0]?.isBloom).toBe(false);
  });

  it('ignores out-of-order, duplicate, negative, and NaN timestamps safely', () => {
    const state = feedSamples(
      [
        { timestampMs: 2000, weightGrams: 0.0, flowRateGramsPerSec: 2.0 },
        { timestampMs: 2000, weightGrams: 1.0, flowRateGramsPerSec: 2.0 }, // 重複
        { timestampMs: 1500, weightGrams: 2.0, flowRateGramsPerSec: 2.0 }, // 逆転
        { timestampMs: -100, weightGrams: 3.0, flowRateGramsPerSec: 2.0 }, // 負時刻
        { timestampMs: Number.NaN, weightGrams: 4.0, flowRateGramsPerSec: 2.0 }, // NaN
        { timestampMs: 2400, weightGrams: 5.0, flowRateGramsPerSec: 2.5 }, // 正常継続
      ],
      'brew_water',
    );

    expect(state.ignoredOutOfOrderCount).toBe(4);
    expect(state.currentPourIndex).toBe(1);
    expect(state.lastTimestampMs).toBe(2400);
  });

  it('safely closes an active pour on large sample gap and resumes on next pour', () => {
    const state = feedSamples(
      [
        { timestampMs: 1000, weightGrams: 0.0, flowRateGramsPerSec: 2.5 },
        { timestampMs: 1400, weightGrams: 2.0, flowRateGramsPerSec: 2.8 },
        { timestampMs: 4000, weightGrams: 30.0, flowRateGramsPerSec: 2.5 },
        // 6秒欠落 (maxSampleGapMs = 4000ms を超過)
        { timestampMs: 10000, weightGrams: 30.5, flowRateGramsPerSec: 2.2 },
        { timestampMs: 10400, weightGrams: 33.0, flowRateGramsPerSec: 2.6 },
      ],
      'brew_water',
    );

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

function makeContinuousPourSamples(params: {
  startMs: number;
  endMs: number;
  startWeight: number;
  endWeight: number;
  stepMs?: number;
  weighingPurpose?: PourMachineSample['weighingPurpose'];
  valveState?: PourMachineSample['valveState'];
}): PourMachineSample[] {
  const stepMs = params.stepMs ?? 1000;
  const durationSec = Math.max(0.1, (params.endMs - params.startMs) / 1000);
  const flow =
    Math.round(((params.endWeight - params.startWeight) / durationSec) * 10) /
    10;
  const out: PourMachineSample[] = [];
  for (let t = params.startMs; t <= params.endMs; t += stepMs) {
    const ratio = (t - params.startMs) / Math.max(1, params.endMs - params.startMs);
    const w =
      Math.round(
        (params.startWeight + (params.endWeight - params.startWeight) * ratio) *
          10,
      ) / 10;
    out.push({
      timestampMs: t,
      weightGrams: w,
      flowRateGramsPerSec: flow,
      weighingPurpose: params.weighingPurpose,
      valveState: params.valveState,
    });
  }
  if (out[out.length - 1]?.timestampMs !== params.endMs) {
    out.push({
      timestampMs: params.endMs,
      weightGrams: params.endWeight,
      flowRateGramsPerSec: flow,
      weighingPurpose: params.weighingPurpose,
      valveState: params.valveState,
    });
  }
  return out;
}

function makeHoldSamples(params: {
  startMs: number;
  endMs: number;
  weight: number;
  stepMs?: number;
  weighingPurpose?: PourMachineSample['weighingPurpose'];
  valveState?: PourMachineSample['valveState'];
}): PourMachineSample[] {
  const stepMs = params.stepMs ?? 1000;
  const out: PourMachineSample[] = [];
  for (let t = params.startMs; t <= params.endMs; t += stepMs) {
    out.push({
      timestampMs: t,
      weightGrams: params.weight,
      flowRateGramsPerSec: 0.0,
      weighingPurpose: params.weighingPurpose,
      valveState: params.valveState,
    });
  }
  return out;
}

  it('[Case 1 & 8] excludes 120g paper rinse + tare and totals exactly 250g brew water', () => {
    const state = feedSamples([
      // リンス開始〜120g注水 (0g -> 120g)
      { timestampMs: 1000, weightGrams: 0, flowRateGramsPerSec: 0, weighingPurpose: 'rinse_water' },
      ...makeContinuousPourSamples({
        startMs: 2000,
        endMs: 10000,
        startWeight: 0,
        endWeight: 120,
        weighingPurpose: 'rinse_water',
      }),
      ...makeHoldSamples({
        startMs: 11000,
        endMs: 13000,
        weight: 120,
        weighingPurpose: 'rinse_water',
      }),
      // リンス水廃棄 & Tare
      { timestampMs: 15000, weightGrams: 0, flowRateGramsPerSec: 0.0, isTare: true, weighingPurpose: 'brew_water' },
      ...makeHoldSamples({ startMs: 17000, endMs: 19000, weight: 0, weighingPurpose: 'brew_water' }),
      // 本抽出 1投目: 50g
      ...makeContinuousPourSamples({
        startMs: 20000,
        endMs: 32000,
        startWeight: 0,
        endWeight: 50,
        weighingPurpose: 'brew_water',
      }),
      ...makeHoldSamples({ startMs: 33000, endMs: 49000, weight: 50, weighingPurpose: 'brew_water' }),
      // 本抽出 2投目: +100g (累計150g)
      ...makeContinuousPourSamples({
        startMs: 50000,
        endMs: 75000,
        startWeight: 50,
        endWeight: 150,
        weighingPurpose: 'brew_water',
      }),
      ...makeHoldSamples({ startMs: 76000, endMs: 89000, weight: 150, weighingPurpose: 'brew_water' }),
      // 本抽出 3投目: +100g (累計250g)
      ...makeContinuousPourSamples({
        startMs: 90000,
        endMs: 115000,
        startWeight: 150,
        endWeight: 250,
        weighingPurpose: 'brew_water',
      }),
      ...makeHoldSamples({ startMs: 116000, endMs: 118000, weight: 250, weighingPurpose: 'brew_water' }),
    ]);

    expect(state.rinsePours).toHaveLength(1);
    expect(state.rinsePours[0]?.rinsedGrams).toBe(120);
    expect(state.pours).toHaveLength(3);
    expect(sumBrewPourWaterGrams(state.pours)).toBe(250);
  });

  it('[Case 4 & 5] supports 1-pour (not forced to bloom), 3-pour, and 5-pour (4:6 method) recipes without rinse', () => {
    // 1投式（リンス省略・無条件に蒸らし扱いしない）
    const onePour = feedSamples(
      [
        ...makeContinuousPourSamples({
          startMs: 2000,
          endMs: 60000,
          startWeight: 0,
          endWeight: 240,
        }),
        ...makeHoldSamples({ startMs: 61000, endMs: 63000, weight: 240 }),
      ],
      'brew_water',
    );
    expect(onePour.rinsePours).toHaveLength(0);
    expect(onePour.pours).toHaveLength(1);
    expect(onePour.pours[0]?.isBloom).toBe(false);
    expect(onePour.events.some(e => e.type === 'bloom-start')).toBe(false);
    expect(sumBrewPourWaterGrams(onePour.pours)).toBe(240);

    // 5投式（4:6メソッド: 各60g × 5投 = 300g）
    const samples5: PourMachineSample[] = [];
    for (let i = 0; i < 5; i++) {
      const baseMs = 5000 + i * 35000;
      const startW = i * 60;
      const endW = (i + 1) * 60;
      samples5.push(
        ...makeContinuousPourSamples({
          startMs: baseMs,
          endMs: baseMs + 15000,
          startWeight: startW,
          endWeight: endW,
        }),
        ...makeHoldSamples({
          startMs: baseMs + 16000,
          endMs: baseMs + 34000,
          weight: endW,
        }),
      );
    }
    const fivePour = feedSamples(samples5, 'brew_water');
    expect(fivePour.pours).toHaveLength(5);
    expect(fivePour.pours[0]?.isBloom).toBe(true);
    expect(fivePour.pours.map(p => p.pourIndex)).toEqual([1, 2, 3, 4, 5]);
    expect(sumBrewPourWaterGrams(fivePour.pours)).toBe(300);
  });

  it('[Case 7] records immersion dripper (valve closed -> open) intervals and release_valve event', () => {
    const state = feedSamples(
      [
        ...makeContinuousPourSamples({
          startMs: 5000,
          endMs: 20000,
          startWeight: 0,
          endWeight: 240,
          valveState: 'closed',
        }),
        ...makeHoldSamples({
          startMs: 21000,
          endMs: 119000,
          weight: 240,
          valveState: 'closed',
        }),
        // 2分間浸漬ののち弁開放
        ...makeHoldSamples({
          startMs: 120000,
          endMs: 154000,
          weight: 240,
          valveState: 'open',
        }),
        // ドリッパー取り外し（抽出終了確定）
        {
          timestampMs: 155000,
          weightGrams: 210,
          flowRateGramsPerSec: 0.0,
          dripperRemoved: true,
        },
      ],
      'brew_water',
    );

    expect(state.immersions).toHaveLength(1);
    expect(state.immersions[0]?.endMs).toBe(120000);
    expect(state.events.some(e => e.type === 'immersion-start')).toBe(true);
    expect(state.events.some(e => e.type === 'release-valve')).toBe(true);
    expect(state.brewEndOffsetMs).toBe(155000);
  });

  it('[Case 8] preserves pouredGrams when Tare occurs mid-pour', () => {
    const state = feedSamples(
      [
        ...makeContinuousPourSamples({
          startMs: 5000,
          endMs: 15000,
          startWeight: 0,
          endWeight: 48,
        }),
        // 注湯途中で誤ってまたは意図的に Tare
        { timestampMs: 15500, weightGrams: 0, flowRateGramsPerSec: 0.0, isTare: true },
        ...makeHoldSamples({ startMs: 17000, endMs: 24000, weight: 0 }),
        // Tare後の2投目: 100g
        ...makeContinuousPourSamples({
          startMs: 25000,
          endMs: 50000,
          startWeight: 0,
          endWeight: 100,
        }),
        ...makeHoldSamples({ startMs: 51000, endMs: 53000, weight: 100 }),
      ],
      'brew_water',
    );

    expect(state.pours).toHaveLength(2);
    expect(state.pours[0]?.pouredGrams).toBe(48);
    expect(state.pours[1]?.pouredGrams).toBe(100);
    expect(sumBrewPourWaterGrams(state.pours)).toBe(148);
  });

  it('[Case 9 & 12] records BLE packet gap in dataGaps and excludes post-drawdown footage after dripper removal', () => {
    const state = feedSamples(
      [
        ...makeContinuousPourSamples({
          startMs: 5000,
          endMs: 20000,
          startWeight: 0,
          endWeight: 60,
        }),
        // 8秒のBLE切断ギャップ（20000ms -> 28000ms）
        ...makeHoldSamples({ startMs: 28000, endMs: 34000, weight: 65 }),
        ...makeContinuousPourSamples({
          startMs: 35000,
          endMs: 65000,
          startWeight: 65,
          endWeight: 240,
        }),
        ...makeHoldSamples({ startMs: 66000, endMs: 139000, weight: 240 }),
        // 140秒時点でドリッパー取り外し（重量が240g -> 110gへ急減）
        ...makeHoldSamples({ startMs: 140000, endMs: 200000, weight: 110 }),
      ],
      'brew_water',
    );

    expect(state.dataGaps).toHaveLength(1);
    expect(state.dataGaps[0]).toEqual({
      startMs: 20000,
      endMs: 28000,
      reason: 'packet_timeout',
    });
    expect(state.brewStartOffsetMs).toBe(5000);
    expect(state.brewEndOffsetMs).toBe(140000);

    const finalized = finalizePourStateMachine(state, 200000);
    // 200秒まで撮影しても brewEndOffsetMs は 140秒のまま維持される
    expect(finalized.brewEndOffsetMs).toBe(140000);
  });

  it('[Review2 §1] never confirms unknown or beans weighing as extraction pours and preserves raw observations', () => {
    const unknownState = feedSamples([
      { timestampMs: 1000, weightGrams: 0, flowRateGramsPerSec: 0, weighingPurpose: 'unknown' },
      ...makeContinuousPourSamples({
        startMs: 2000,
        endMs: 10000,
        startWeight: 0,
        endWeight: 80,
        weighingPurpose: 'unknown',
      }),
      { timestampMs: 11000, weightGrams: 80, flowRateGramsPerSec: 0, isStable: true, weighingPurpose: 'unknown' },
    ]);
    expect(unknownState.pours).toHaveLength(0);
    expect(unknownState.unclassifiedWeightChanges).toHaveLength(1);
    expect(unknownState.unclassifiedWeightChanges[0]?.deltaWeightGrams).toBe(80);

    const beansState = feedSamples([
      { timestampMs: 1000, weightGrams: 0, flowRateGramsPerSec: 0, weighingPurpose: 'beans' },
      ...makeContinuousPourSamples({
        startMs: 2000,
        endMs: 6000,
        startWeight: 0,
        endWeight: 15.2,
        weighingPurpose: 'beans',
      }),
      { timestampMs: 7000, weightGrams: 15.2, flowRateGramsPerSec: 0, isStable: true, weighingPurpose: 'beans' },
    ]);
    expect(beansState.pours).toHaveLength(0);
    expect(beansState.purposeWeighings).toHaveLength(1);
    expect(beansState.purposeWeighings[0]?.purpose).toBe('beans');
    expect(beansState.purposeWeighings[0]?.deltaWeightGrams).toBe(15.2);
  });
});
