import {touchesScaleDataGap} from './timemoreScaleProtocol';
import {
  BrewProcessEventType,
  BrewSession,
  computeRinseWaterGrams,
  computeTimingMetricsFromProcessEvents,
  computeTotalBrewWaterGrams,
  mergeReanalysisIntoSession,
  ProcessEvent,
  resolveExtractionPourEventType,
  SessionAnalysisMeta,
} from './brewSession';
import type {
  ImmersionIntervalRecord,
  PourIntervalRecord,
  PurposeWeighingRecord,
  RinseIntervalRecord,
  UnclassifiedWeightChangeRecord,
} from './pourStateMachine';
import type {
  AudioEventObservation,
  SessionObservationsBundle,
  VisualStateObservation,
} from './recognitionObservations';
import type {
  VideoSyncedDataGap,
  VideoSyncedScaleSample,
} from './timemoreScaleProtocol';

/**
 * 系統4：オンデバイス・マルチモーダル工程統合エンジン（RECOGNITION.md §2.4・Phase D-4）
 *
 * - 外部AI APIを一切使用せず、端末内の画像観測・音響観測・BLEテレメトリ・時系列コンテキストを
 *   純粋TypeScriptで統合し、24種工程イベント（ProcessEvent[]）候補を生成する。
 * - 固定順序を強制しない：同時進行（例: グラインド＋リンス）、リンス省略、1〜N投、浸漬型ドリッパー、
 *   音声なし（マイク権限拒否）、認識未取得（空観測）のすべてを安全に処理する。
 * - 再解析適用時は `mergeReanalysisIntoSession` を経由し、ユーザー確定/修正値・論理削除イベントを絶対保護する。
 */
export const MULTIMODAL_ENGINE_VERSION = 'multimodal-local-v1.2.0' as const;

export interface MultimodalFusionInput {
  readonly observations: SessionObservationsBundle;
  readonly scaleConnected: boolean;
  readonly scaleSamples: readonly VideoSyncedScaleSample[];
  readonly pourIntervals: readonly PourIntervalRecord[];
  readonly rinsePours?: readonly RinseIntervalRecord[];
  readonly immersions?: readonly ImmersionIntervalRecord[];
  readonly purposeWeighings?: readonly PurposeWeighingRecord[];
  readonly unclassifiedWeightChanges?: readonly UnclassifiedWeightChangeRecord[];
  /** BLE テレメトリから検出された Tare 実行時刻列（手動計量用途選択なしでも自動記録） */
  readonly tareTimestampsMs?: readonly number[];
  readonly dataGaps?: readonly VideoSyncedDataGap[];
  readonly recordingDurationMs: number;
  readonly dripperModelLabel?: string | null;
  readonly minConfidenceThreshold?: number;
  readonly scope?: 'full' | 'partial';
  readonly reanalyzedEventTypes?: readonly BrewProcessEventType[];
  readonly analysisMeta?: SessionAnalysisMeta;
}

export interface MultimodalFusionOutput {
  readonly engineVersion: string;
  readonly processEvents: readonly ProcessEvent[];
  readonly totalBrewWaterGrams: number | null;
  readonly rinseWaterGrams: number | null;
  readonly timing: {
    readonly brewStartOffsetMs: number | null;
    readonly brewEndOffsetMs: number | null;
    readonly brewDurationMs: number | null;
    readonly grindDurationMs: number | null;
    readonly bloomDurationMs: number | null;
  };
  readonly warnings: readonly string[];
}

function intervalsOverlap(
  aStart: number,
  aEnd: number,
  bStart: number,
  bEnd: number,
  marginMs: number = 0,
): boolean {
  return aStart - marginMs <= bEnd && bStart - marginMs <= aEnd;
}

function findOverlappingAudio(
  audioObs: readonly AudioEventObservation[],
  startMs: number,
  endMs: number,
  classes: readonly AudioEventObservation['eventClass'][],
  marginMs: number = 2000,
): AudioEventObservation[] {
  return audioObs.filter(
    a =>
      classes.includes(a.eventClass) &&
      intervalsOverlap(a.startMs, a.endMs, startMs, endMs, marginMs),
  );
}

function findOverlappingVisual(
  visualObs: readonly VisualStateObservation[],
  startMs: number,
  endMs: number,
  states: readonly VisualStateObservation['state'][],
  marginMs: number = 2000,
): VisualStateObservation[] {
  return visualObs.filter(
    v =>
      states.includes(v.state) &&
      intervalsOverlap(v.startMs, v.endMs, startMs, endMs, marginMs),
  );
}

/**
 * 4系統のローカル観測＋BLE時系列を統合して24種工程イベント候補を生成する純粋関数。
 */
export function runMultimodalTimelineFusion(
  input: MultimodalFusionInput,
): MultimodalFusionOutput {
  const minConf = input.minConfidenceThreshold ?? 0.5;
  const warnings: string[] = [];
  const events: ProcessEvent[] = [];

  const visualObs = input.observations.visualStateObservations.filter(
    v => (v.confidence ?? 1) >= minConf,
  );
  const audioObs =
    input.observations.audioStatus === 'available'
      ? input.observations.audioObservations.filter(
          a => (a.confidence ?? 1) >= minConf,
        )
      : [];

  if (input.observations.audioStatus === 'unavailable') {
    warnings.push(
      '音声トラック未取得のため音響イベント認識をスキップしました（映像・スケールのみで統合）。',
    );
  }

  // 1. 豆計量候補 (whole_beans 視覚観測 + 安定重量)
  for (const [idx, obs] of visualObs
    .filter(v => v.state === 'whole_beans')
    .entries()) {
    const windowSamples = input.scaleSamples.filter(
      s => s.timestampMs >= obs.startMs && s.timestampMs <= obs.endMs,
    );
    const stableSample = [...windowSamples]
      .reverse()
      .find(s => s.isStable && s.weight > 0);
    events.push({
      eventId: `mm_weigh_beans_${idx + 1}_${obs.startMs}`,
      eventType: 'weigh_beans',
      startMs: obs.startMs,
      endMs: obs.endMs,
      pourIndex: null,
      metrics: {
        endWeightGrams: stableSample?.weight ?? null,
        deltaWeightGrams: stableSample?.weight ?? null,
        weighingPurpose: 'beans',
      },
      source: stableSample ? 'measured' : 'estimated',
      confidence: obs.confidence,
      evidenceIds: [obs.observationId],
      recognitionModelVersion: MULTIMODAL_ENGINE_VERSION,
      confirmationStatus: 'unconfirmed',
      revision: 1,
    });
  }

  // 2. グラインド候補（電動/手挽きグラインダー音響観測 — 同時進行リンスとも独立両立）
  for (const [idx, obs] of audioObs
    .filter(
      a =>
        a.eventClass === 'electric_grinder' || a.eventClass === 'hand_grinder',
    )
    .entries()) {
    events.push({
      eventId: `mm_grinding_${idx + 1}_${obs.startMs}`,
      eventType: 'grinding',
      startMs: obs.startMs,
      endMs: obs.endMs,
      pourIndex: null,
      metrics: {},
      source: 'estimated',
      confidence: obs.confidence,
      evidenceIds: [obs.observationId],
      recognitionModelVersion: MULTIMODAL_ENGINE_VERSION,
      confirmationStatus: 'unconfirmed',
      revision: 1,
    });
  }

  // 3. 湯沸かし候補（ケトル沸騰音）
  for (const [idx, obs] of audioObs
    .filter(a => a.eventClass === 'kettle_boiling')
    .entries()) {
    events.push({
      eventId: `mm_heat_water_${idx + 1}_${obs.startMs}`,
      eventType: 'heat_water',
      startMs: obs.startMs,
      endMs: obs.endMs,
      pourIndex: null,
      metrics: {},
      source: 'estimated',
      confidence: obs.confidence,
      evidenceIds: [obs.observationId],
      recognitionModelVersion: MULTIMODAL_ENGINE_VERSION,
      confirmationStatus: 'unconfirmed',
      revision: 1,
    });
  }

  // 4. ペーパーセット候補 (dry_paper 観測)
  const firstDryPaper = visualObs.find(v => v.state === 'dry_paper');
  if (firstDryPaper) {
    events.push({
      eventId: `mm_set_filter_${firstDryPaper.startMs}`,
      eventType: 'set_filter',
      startMs: firstDryPaper.startMs,
      endMs: firstDryPaper.endMs,
      pourIndex: null,
      metrics: {},
      source: 'estimated',
      confidence: firstDryPaper.confidence,
      evidenceIds: [firstDryPaper.observationId],
      recognitionModelVersion: MULTIMODAL_ENGINE_VERSION,
      confirmationStatus: 'unconfirmed',
      revision: 1,
    });
  }

  // 5. リンス候補（BLE リンス区間優先、なければ wet_paper 観測 + 注湯音）
  const rinsePours = input.rinsePours ?? [];
  let lastRinseEndMs: number | null = null;
  if (rinsePours.length > 0) {
    for (const [idx, r] of rinsePours.entries()) {
      const endMs = r.endMs ?? r.startMs;
      lastRinseEndMs = Math.max(lastRinseEndMs ?? 0, endMs);
      const visEv = findOverlappingVisual(visualObs, r.startMs, endMs, [
        'dry_paper',
        'wet_paper',
        'pouring',
      ]);
      const audEv = findOverlappingAudio(audioObs, r.startMs, endMs, [
        'water_pouring',
      ]);
      events.push({
        eventId: `mm_rinse_${idx + 1}_${r.startMs}`,
        eventType: 'paper_rinse',
        startMs: r.startMs,
        endMs: r.endMs,
        pourIndex: null,
        metrics: {
          startWeightGrams: r.startWeightGrams,
          endWeightGrams: r.endWeightGrams,
          deltaWeightGrams: r.rinsedGrams,
          weighingPurpose: 'rinse_water',
        },
        source: input.scaleConnected ? 'measured' : 'estimated',
        confidence: input.scaleConnected ? 0.95 : 0.75,
        evidenceIds: [
          ...visEv.map(v => v.observationId),
          ...audEv.map(a => a.observationId),
        ],
        recognitionModelVersion: MULTIMODAL_ENGINE_VERSION,
        confirmationStatus: 'unconfirmed',
        revision: 1,
      });
    }
  } else {
    const wetPaperObs = visualObs.filter(v => v.state === 'wet_paper');
    for (const [idx, obs] of wetPaperObs.entries()) {
      const pourAudio = findOverlappingAudio(
        audioObs,
        obs.startMs,
        obs.endMs,
        ['water_pouring'],
      );
      if (pourAudio.length > 0) {
        lastRinseEndMs = Math.max(lastRinseEndMs ?? 0, obs.endMs);
        events.push({
          eventId: `mm_rinse_vis_${idx + 1}_${obs.startMs}`,
          eventType: 'paper_rinse',
          startMs: obs.startMs,
          endMs: obs.endMs,
          pourIndex: null,
          metrics: { weighingPurpose: 'rinse_water' },
          source: 'estimated',
          confidence: obs.confidence,
          evidenceIds: [
            obs.observationId,
            ...pourAudio.map(a => a.observationId),
          ],
          recognitionModelVersion: MULTIMODAL_ENGINE_VERSION,
          confirmationStatus: 'unconfirmed',
          revision: 1,
        });
      }
    }
  }

  // 6. リンス水廃棄候補（リンス後、または手動選択なしでも liquid_discard 音が検出された場合）
  const discardCandidates = audioObs.filter(
    a =>
      a.eventClass === 'liquid_discard' &&
      (lastRinseEndMs === null || a.startMs >= lastRinseEndMs - 1000),
  );
  for (const [idx, discardObs] of discardCandidates.entries()) {
    events.push({
      eventId: `mm_discard_rinse_${idx + 1}_${discardObs.startMs}`,
      eventType: 'discard_rinse_water',
      startMs: discardObs.startMs,
      endMs: discardObs.endMs,
      pourIndex: null,
      metrics: {},
      source: 'estimated',
      confidence: discardObs.confidence,
      evidenceIds: [discardObs.observationId],
      recognitionModelVersion: MULTIMODAL_ENGINE_VERSION,
      confirmationStatus: 'unconfirmed',
      revision: 1,
    });
  }

  // 6b. BLE Tare イベント（手動の計量用途切替なしでも実測 Tare をタイムラインへ自動記録）
  const uniqueTares = Array.from(
    new Set(
      (input.tareTimestampsMs ?? [])
        .filter(t => Number.isFinite(t) && t >= 0)
        .map(t => Math.round(t)),
    ),
  ).sort((a, b) => a - b);
  for (const [idx, tareMs] of uniqueTares.entries()) {
    events.push({
      eventId: `mm_tare_${idx + 1}_${tareMs}`,
      eventType: 'tare',
      startMs: tareMs,
      endMs: tareMs,
      pourIndex: null,
      metrics: {},
      source: 'measured',
      confidence: 0.98,
      evidenceIds: [],
      recognitionModelVersion: MULTIMODAL_ENGINE_VERSION,
      confirmationStatus: 'unconfirmed',
      revision: 1,
    });
  }

  // 7. 粉投入候補（dry_grounds 視覚観測）
  const firstDryGrounds = visualObs.find(v => v.state === 'dry_grounds');
  if (firstDryGrounds) {
    events.push({
      eventId: `mm_add_grounds_${firstDryGrounds.startMs}`,
      eventType: 'add_grounds',
      startMs: firstDryGrounds.startMs,
      endMs: firstDryGrounds.endMs,
      pourIndex: null,
      metrics: { weighingPurpose: 'grounds' },
      source: 'estimated',
      confidence: firstDryGrounds.confidence,
      evidenceIds: [firstDryGrounds.observationId],
      recognitionModelVersion: MULTIMODAL_ENGINE_VERSION,
      confirmationStatus: 'unconfirmed',
      revision: 1,
    });
  }

  // 8. 本抽出注湯（1投式は brew_pour、2投以上の1投目は bloom_pour）+ 待機区間（bloom_wait / brew_wait）
  const sortedPours = [...input.pourIntervals].sort(
    (a, b) => a.startMs - b.startMs,
  );
  for (let i = 0; i < sortedPours.length; i++) {
    const p = sortedPours[i]!;
    const pourIndex = p.pourIndex || i + 1;
    const endMs = p.endMs ?? p.startMs;
    const audEv = findOverlappingAudio(audioObs, p.startMs, endMs, [
      'water_pouring',
    ]);
    const visEv = findOverlappingVisual(visualObs, p.startMs, endMs, [
      'pouring',
      'wet_grounds',
    ]);
    const pourEventType = resolveExtractionPourEventType(
      pourIndex,
      sortedPours.length,
      p.isBloom,
    );

    events.push({
      eventId: `mm_pour_${pourIndex}_${p.startMs}`,
      eventType: pourEventType,
      startMs: p.startMs,
      endMs: p.endMs,
      pourIndex,
      metrics: {
        startWeightGrams: p.startWeightGrams,
        endWeightGrams: p.endWeightGrams,
        deltaWeightGrams: touchesScaleDataGap(p.startMs, p.endMs, input.dataGaps)
          ? null
          : p.pouredGrams,
        weighingPurpose: 'brew_water',
        purposeClassification: {
          purpose: 'brew_water',
          source: input.scaleConnected ? 'measured' : 'estimated',
          confidence: input.scaleConnected
            ? 0.96
            : audEv.length > 0 || visEv.length > 0
              ? 0.8
              : 0.6,
          modelVersion: MULTIMODAL_ENGINE_VERSION,
          evidenceIds: [
            ...visEv.map(v => v.observationId),
            ...audEv.map(a => a.observationId),
          ],
        },
      },
      source: input.scaleConnected ? 'measured' : 'estimated',
      confidence: input.scaleConnected
        ? 0.96
        : audEv.length > 0 || visEv.length > 0
          ? 0.8
          : 0.6,
      evidenceIds: [
        ...visEv.map(v => v.observationId),
        ...audEv.map(a => a.observationId),
      ],
      recognitionModelVersion: MULTIMODAL_ENGINE_VERSION,
      confirmationStatus: 'unconfirmed',
      revision: 1,
    });

    const nextPour = sortedPours[i + 1];
    if (p.endMs !== null && nextPour && nextPour.startMs > p.endMs) {
      events.push({
        eventId: `mm_wait_${pourIndex}_${p.endMs}`,
        eventType: pourEventType === 'bloom_pour' ? 'bloom_wait' : 'brew_wait',
        startMs: p.endMs,
        endMs: nextPour.startMs,
        pourIndex: null,
        metrics: {},
        source: input.scaleConnected ? 'measured' : 'estimated',
        confidence: input.scaleConnected ? 0.9 : 0.65,
        evidenceIds: [],
        recognitionModelVersion: MULTIMODAL_ENGINE_VERSION,
        confirmationStatus: 'unconfirmed',
        revision: 1,
      });
    }
  }

  // 8b. 明示計量エピソード（豆・粉・抽出液）および用途不明重量変化の非破壊保持
  for (const [idx, pw] of (input.purposeWeighings ?? []).entries()) {
    if (pw.deltaWeightGrams <= 0) {
      continue;
    }
    const eventType =
      pw.purpose === 'beans'
        ? 'weigh_beans'
        : pw.purpose === 'grounds'
          ? 'weigh_grounds'
          : pw.purpose === 'beverage'
            ? 'weigh_beverage'
            : null;
    if (!eventType) {
      continue;
    }
    const alreadyExists = events.some(
      ev =>
        ev.eventType === eventType &&
        intervalsOverlap(
          ev.startMs,
          ev.endMs ?? ev.startMs,
          pw.startMs,
          pw.endMs ?? pw.startMs,
          2000,
        ),
    );
    if (!alreadyExists) {
      events.push({
        eventId: `mm_weigh_${pw.purpose}_${idx + 1}_${pw.startMs}`,
        eventType,
        startMs: pw.startMs,
        endMs: pw.endMs,
        pourIndex: null,
        metrics: {
          startWeightGrams: pw.startWeightGrams,
          endWeightGrams: pw.endWeightGrams,
          deltaWeightGrams: pw.deltaWeightGrams,
          weighingPurpose: pw.purpose,
          purposeClassification: {
            purpose: pw.purpose,
            source: 'user_entered',
            confidence: null,
            modelVersion: MULTIMODAL_ENGINE_VERSION,
          },
        },
        source: input.scaleConnected ? 'measured' : 'estimated',
        confidence: input.scaleConnected ? 0.95 : null,
        evidenceIds: [],
        recognitionModelVersion: MULTIMODAL_ENGINE_VERSION,
        confirmationStatus: 'unconfirmed',
        revision: 1,
      });
    }
  }

  // 視覚根拠（wet_grounds / pouring）により手動選択なしでも本抽出候補を識別できた件数を先読み（1投 vs 複数投の蒸らし判定用）
  const visualConfirmedExtractionIndices: number[] = [];
  const rawUnclassified = (input.unclassifiedWeightChanges ?? []).filter(
    uw => uw.deltaWeightGrams > 0,
  );
  const firstGroundsTimestampMs = firstDryGrounds?.startMs ?? null;
  for (let idx = 0; idx < rawUnclassified.length; idx++) {
    const uw = rawUnclassified[idx]!;
    const endMs = uw.endMs ?? uw.startMs;
    const wetGroundsVis = findOverlappingVisual(visualObs, uw.startMs, endMs, [
      'wet_grounds',
    ]);
    const pouringVisAfterGrounds =
      firstGroundsTimestampMs !== null && uw.startMs >= firstGroundsTimestampMs
        ? findOverlappingVisual(visualObs, uw.startMs, endMs, ['pouring'])
        : [];
    if (wetGroundsVis.length > 0 || pouringVisAfterGrounds.length > 0) {
      visualConfirmedExtractionIndices.push(idx);
    }
  }

  let inferredPourCounter = sortedPours.length;
  for (const [idx, uw] of rawUnclassified.entries()) {
    // 視覚観測・音響観測の確かな根拠がある場合のみ候補へ分類し、
    // 根拠が不十分な unknown 重量増加は絶対に本抽出 (brew_pour) へ捏造昇格させず unknown のまま保持する
    const endMs = uw.endMs ?? uw.startMs;
    const beanVis = findOverlappingVisual(visualObs, uw.startMs, endMs, [
      'whole_beans',
    ]);
    const groundsVis = findOverlappingVisual(visualObs, uw.startMs, endMs, [
      'dry_grounds',
    ]);
    const paperVis = findOverlappingVisual(visualObs, uw.startMs, endMs, [
      'dry_paper',
      'wet_paper',
    ]);
    const wetGroundsVis = findOverlappingVisual(visualObs, uw.startMs, endMs, [
      'wet_grounds',
    ]);
    const pouringVisAfterGrounds =
      firstGroundsTimestampMs !== null && uw.startMs >= firstGroundsTimestampMs
        ? findOverlappingVisual(visualObs, uw.startMs, endMs, ['pouring'])
        : [];
    const pourAudio = findOverlappingAudio(audioObs, uw.startMs, endMs, [
      'water_pouring',
    ]);
    const followingDiscardAudio = audioObs.find(
      a =>
        a.eventClass === 'liquid_discard' &&
        a.startMs >= endMs - 1500 &&
        a.startMs <= endMs + 12000,
    );

    let classifiedType: BrewProcessEventType = 'unknown';
    let classifiedPurpose:
      | 'beans'
      | 'grounds'
      | 'rinse_water'
      | 'brew_water'
      | 'unknown' = 'unknown';
    let pourIndex: number | null = null;
    let evIds: string[] = [];
    let conf: number | null = null;

    if (beanVis.length > 0) {
      classifiedType = 'weigh_beans';
      classifiedPurpose = 'beans';
      evIds = beanVis.map(v => v.observationId);
      conf = beanVis[0]?.confidence ?? null;
    } else if (groundsVis.length > 0) {
      classifiedType = 'weigh_grounds';
      classifiedPurpose = 'grounds';
      evIds = groundsVis.map(v => v.observationId);
      conf = groundsVis[0]?.confidence ?? null;
    } else if (paperVis.length > 0) {
      classifiedType = 'paper_rinse';
      classifiedPurpose = 'rinse_water';
      evIds = [
        ...paperVis.map(v => v.observationId),
        ...pourAudio.map(a => a.observationId),
      ];
      conf = paperVis[0]?.confidence ?? null;
    } else if (pourAudio.length > 0 && followingDiscardAudio) {
      // 手動選択なし＋視覚モデル未配置でも、注湯音＋直後の液体廃棄音が揃えばリンス候補として識別（抽出湯量には含めない）
      classifiedType = 'paper_rinse';
      classifiedPurpose = 'rinse_water';
      evIds = [
        ...pourAudio.map(a => a.observationId),
        followingDiscardAudio.observationId,
      ];
      conf = Math.min(
        pourAudio[0]?.confidence ?? 0.72,
        followingDiscardAudio.confidence ?? 0.72,
      );
    } else if (
      wetGroundsVis.length > 0 ||
      pouringVisAfterGrounds.length > 0
    ) {
      // 視覚状態認識で濡れた粉/粉投入後の注湯が確認できた場合のみ本抽出候補へ昇格
      inferredPourCounter += 1;
      pourIndex = inferredPourCounter;
      const totalExtractionPours =
        sortedPours.length + visualConfirmedExtractionIndices.length;
      classifiedType = resolveExtractionPourEventType(
        pourIndex,
        totalExtractionPours,
        pourIndex === 1 && totalExtractionPours >= 2,
      );
      classifiedPurpose = 'brew_water';
      evIds = [
        ...wetGroundsVis.map(v => v.observationId),
        ...pouringVisAfterGrounds.map(v => v.observationId),
        ...pourAudio.map(a => a.observationId),
      ];
      conf =
        wetGroundsVis[0]?.confidence ??
        pouringVisAfterGrounds[0]?.confidence ??
        0.75;
    } else {
      // 判定不能な重量増加は unknown のまま保持し、重なった音響根拠IDのみ記録（RECORDで1タップ確定可能）
      evIds = pourAudio.map(a => a.observationId);
    }

    events.push({
      eventId: `mm_unclassified_${idx + 1}_${uw.startMs}`,
      eventType: classifiedType,
      startMs: uw.startMs,
      endMs: uw.endMs,
      pourIndex,
      metrics: {
        startWeightGrams: uw.startWeightGrams,
        endWeightGrams: uw.endWeightGrams,
        deltaWeightGrams: touchesScaleDataGap(uw.startMs, uw.endMs, input.dataGaps)
          ? null
          : uw.deltaWeightGrams,
        maxFlowRateGramsPerSec: uw.peakFlowRateGramsPerSec,
        weighingPurpose: classifiedPurpose,
        purposeClassification: {
          purpose: classifiedPurpose,
          source: classifiedType === 'unknown' ? 'unknown' : 'estimated',
          confidence: conf,
          modelVersion:
            classifiedType === 'unknown' ? null : MULTIMODAL_ENGINE_VERSION,
          evidenceIds: evIds,
        },
      },
      source: input.scaleConnected ? 'measured' : 'estimated',
      confidence: conf,
      evidenceIds: evIds,
      recognitionModelVersion: MULTIMODAL_ENGINE_VERSION,
      confirmationStatus: 'unconfirmed',
      revision: 1,
    });
  }

  // 9. 浸漬型ドリッパー区間（immersion + release_valve）
  for (const [idx, imm] of (input.immersions ?? []).entries()) {
    events.push({
      eventId: `mm_immersion_${idx + 1}_${imm.startMs}`,
      eventType: 'immersion',
      startMs: imm.startMs,
      endMs: imm.endMs,
      pourIndex: null,
      metrics: {
        startWeightGrams: imm.weightAtStartGrams,
        endWeightGrams: imm.weightAtReleaseGrams,
      },
      source: input.scaleConnected ? 'measured' : 'estimated',
      confidence: input.dripperModelLabel === 'hario_switch' ? 0.92 : 0.78,
      evidenceIds: [],
      recognitionModelVersion: MULTIMODAL_ENGINE_VERSION,
      confirmationStatus: 'unconfirmed',
      revision: 1,
    });
    if (imm.endMs !== null) {
      events.push({
        eventId: `mm_release_valve_${idx + 1}_${imm.endMs}`,
        eventType: 'release_valve',
        startMs: imm.endMs,
        endMs: imm.endMs,
        pourIndex: null,
        metrics: {
          endWeightGrams: imm.weightAtReleaseGrams,
        },
        source: input.scaleConnected ? 'measured' : 'estimated',
        confidence: input.dripperModelLabel === 'hario_switch' ? 0.92 : 0.78,
        evidenceIds: [],
        recognitionModelVersion: MULTIMODAL_ENGINE_VERSION,
        confirmationStatus: 'unconfirmed',
        revision: 1,
      });
    }
  }

  // 10. 抽出終了・ドリッパー取り外し候補（最終注湯後の no_dripper 視覚観測）
  const lastPour = sortedPours[sortedPours.length - 1];
  if (lastPour) {
    const afterLastPourMs = lastPour.endMs ?? lastPour.startMs;
    const removalObs = visualObs.find(
      v => v.state === 'no_dripper' && v.startMs > afterLastPourMs,
    );
    if (removalObs) {
      events.push({
        eventId: `mm_drawdown_${afterLastPourMs}`,
        eventType: 'drawdown',
        startMs: afterLastPourMs,
        endMs: removalObs.startMs,
        pourIndex: null,
        metrics: {},
        source: 'estimated',
        confidence: removalObs.confidence,
        evidenceIds: [removalObs.observationId],
        recognitionModelVersion: MULTIMODAL_ENGINE_VERSION,
        confirmationStatus: 'unconfirmed',
        revision: 1,
      });
      events.push({
        eventId: `mm_remove_dripper_${removalObs.startMs}`,
        eventType: 'remove_dripper',
        startMs: removalObs.startMs,
        endMs: removalObs.startMs,
        pourIndex: null,
        metrics: {},
        source: 'estimated',
        confidence: removalObs.confidence,
        evidenceIds: [removalObs.observationId],
        recognitionModelVersion: MULTIMODAL_ENGINE_VERSION,
        confirmationStatus: 'unconfirmed',
        revision: 1,
      });
    }
  }

  const sortedEvents = events.sort((a, b) => a.startMs - b.startMs);
  const totalBrewWaterGrams = computeTotalBrewWaterGrams(sortedEvents);
  const rinseWaterGrams = computeRinseWaterGrams(sortedEvents);
  const timing = computeTimingMetricsFromProcessEvents(
    sortedEvents,
    input.recordingDurationMs,
  );

  return {
    engineVersion: MULTIMODAL_ENGINE_VERSION,
    processEvents: sortedEvents,
    totalBrewWaterGrams,
    rinseWaterGrams,
    timing: {
      brewStartOffsetMs: timing.brewStartOffsetMs,
      brewEndOffsetMs: timing.brewEndOffsetMs,
      brewDurationMs: timing.brewDurationMs,
      grindDurationMs: timing.grindDurationMs,
      bloomDurationMs: timing.bloomDurationMs,
    },
    warnings,
  };
}

/**
 * 撮影後のローカル再解析を実行し、ユーザーの確定・修正値および論理削除イベントを
 * 絶対に保護したまま既存 BrewSession へ安全マージする。
 */
export function applyPostCaptureReanalysis(
  existingSession: BrewSession,
  input: MultimodalFusionInput,
): {
  readonly session: BrewSession;
  readonly fusion: MultimodalFusionOutput;
} {
  const fusion = runMultimodalTimelineFusion(input);
  const merged = mergeReanalysisIntoSession(existingSession, {
    modelVersion: fusion.engineVersion,
    scope: input.scope,
    reanalyzedEventTypes: input.reanalyzedEventTypes,
    processEvents: fusion.processEvents,
    analysisMeta: input.analysisMeta,
  });
  return { session: merged, fusion };
}
