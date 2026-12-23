import { NativeModules } from 'react-native';
import {
  applyCustomBeanToSession,
  createBrewSessionFromCapture,
  deleteProcessEventByUser,
  updateSessionRecipe,
} from '../src/domain/brewSession';
import {
  applyPostCaptureReanalysis,
  MULTIMODAL_ENGINE_VERSION,
  runMultimodalTimelineFusion,
} from '../src/domain/multimodalTimelineEngine';
import {
  AUDIO_EVENT_CLASSES,
  createEmptyObservationsBundle,
  DRIPPER_VISUAL_STATES,
  SessionObservationsBundle,
} from '../src/domain/recognitionObservations';
import {
  checkPatternAEquipmentModels,
  setEquipmentInferenceAdapter,
} from '../src/features/camera/services/equipmentInferenceService';
import {
  createMemoryBrewSessionStorageAdapter,
  readSessionObservationsJson,
  saveSessionObservationsJson,
  setBrewSessionStorageAdapter,
} from '../src/repositories/brewSessionRepository';

describe('Phase D: 4系統オンデバイス認識・マルチモーダル工程統合・observations.json 永続化', () => {
  afterEach(() => {
    setBrewSessionStorageAdapter(null);
    setEquipmentInferenceAdapter(null);
  });

  it('defines all 9 visual states and 8 audio classes per RECOGNITION.md §2', () => {
    expect(DRIPPER_VISUAL_STATES).toHaveLength(9);
    expect(AUDIO_EVENT_CLASSES).toHaveLength(8);
  });

  it('does not turn an interrupted or unknown pour into a measured total during reanalysis', () => {
    const observations = createEmptyObservationsBundle('ble-gap');
    const fusion = runMultimodalTimelineFusion({
      observations,
      scaleConnected: true,
      scaleSamples: [],
      recordingDurationMs: 10000,
      dataGaps: [{startMs: 2500, endMs: 5000, reason: 'packet_timeout'}],
      pourIntervals: [
        {pourIndex: 1, startMs: 1000, endMs: 2500, startWeightGrams: 0, endWeightGrams: 25, pouredGrams: 25},
        {pourIndex: 2, startMs: 6000, endMs: 7000, startWeightGrams: 72, endWeightGrams: null, pouredGrams: null},
      ],
    });
    expect(fusion.processEvents.filter(event =>
      event.eventType === 'bloom_pour' || event.eventType === 'brew_pour',
    ).map(event => event.metrics.deltaWeightGrams)).toEqual([null, null]);
  });

  it('[Cases 1, 4, 6, 7, 12] fuses visual + audio + BLE telemetry for concurrent grind/rinse, 5-pour, immersion, and post-drawdown exclusion', () => {
    const observations: SessionObservationsBundle = {
      schemaVersion: '1.0.0',
      sessionId: 'brew_mm_001',
      generatedAtIso: '2026-12-19T12:00:00.000Z',
      audioStatus: 'available',
      equipmentObservations: [
        {
          observationId: 'obs_eq_mill',
          timestampMs: 0,
          zone: 'left-mill',
          presence: 'present',
          modelLabel: 'comandante',
          displayName: 'Comandante',
          confidence: 0.92,
          modelVersion: 'mill-v1',
        },
        {
          observationId: 'obs_eq_dripper',
          timestampMs: 0,
          zone: 'center-dripper',
          presence: 'present',
          modelLabel: 'hario_switch',
          displayName: 'HARIO Switch',
          confidence: 0.89,
          modelVersion: 'dripper-v1',
        },
      ],
      visualStateObservations: [
        {
          observationId: 'obs_vis_beans',
          startMs: 1000,
          endMs: 6000,
          state: 'whole_beans',
          confidence: 0.86,
          modelVersion: 'state-v1',
        },
        {
          observationId: 'obs_vis_dry_paper',
          startMs: 7000,
          endMs: 12000,
          state: 'dry_paper',
          confidence: 0.88,
          modelVersion: 'state-v1',
        },
        {
          observationId: 'obs_vis_wet_paper',
          startMs: 12000,
          endMs: 22000,
          state: 'wet_paper',
          confidence: 0.9,
          modelVersion: 'state-v1',
        },
        {
          observationId: 'obs_vis_dry_grounds',
          startMs: 26000,
          endMs: 32000,
          state: 'dry_grounds',
          confidence: 0.85,
          modelVersion: 'state-v1',
        },
        {
          observationId: 'obs_vis_no_dripper',
          startMs: 195000,
          endMs: 240000,
          state: 'no_dripper',
          confidence: 0.93,
          modelVersion: 'state-v1',
        },
      ],
      audioObservations: [
        // グラインド(10s..25s)とリンス(12s..20s)が同時進行
        {
          observationId: 'obs_aud_grind',
          startMs: 10000,
          endMs: 25000,
          eventClass: 'hand_grinder',
          featureMethod: 'mel_spectrogram_classifier',
          confidence: 0.91,
          modelVersion: 'audio-v1',
        },
        {
          observationId: 'obs_aud_discard',
          startMs: 21000,
          endMs: 24000,
          eventClass: 'liquid_discard',
          featureMethod: 'mel_spectrogram_classifier',
          confidence: 0.84,
          modelVersion: 'audio-v1',
        },
      ],
      ocrObservations: [],
    };

    const output = runMultimodalTimelineFusion({
      observations,
      scaleConnected: true,
      scaleSamples: [
        { timestampMs: 4000, weight: 15.0, flowRate: 0, isStable: true, weighingPurpose: 'beans' },
      ],
      rinsePours: [
        { startMs: 12000, endMs: 20000, startWeightGrams: 0, endWeightGrams: 120, rinsedGrams: 120 },
      ],
      pourIntervals: [
        { pourIndex: 1, startMs: 35000, endMs: 47000, startWeightGrams: 0, endWeightGrams: 50, pouredGrams: 50 },
        { pourIndex: 2, startMs: 65000, endMs: 80000, startWeightGrams: 50, endWeightGrams: 100, pouredGrams: 50 },
        { pourIndex: 3, startMs: 95000, endMs: 110000, startWeightGrams: 100, endWeightGrams: 150, pouredGrams: 50 },
        { pourIndex: 4, startMs: 125000, endMs: 140000, startWeightGrams: 150, endWeightGrams: 200, pouredGrams: 50 },
        { pourIndex: 5, startMs: 155000, endMs: 170000, startWeightGrams: 200, endWeightGrams: 250, pouredGrams: 50 },
      ],
      immersions: [
        { startMs: 35000, endMs: 120000, weightAtStartGrams: 0, weightAtReleaseGrams: 150 },
      ],
      recordingDurationMs: 250000, // 抽出終了(195s)後も55秒撮影継続
      dripperModelLabel: 'hario_switch',
    });

    expect(output.engineVersion).toBe(MULTIMODAL_ENGINE_VERSION);
    expect(output.totalBrewWaterGrams).toBe(250);
    expect(output.rinseWaterGrams).toBe(120);
    expect(output.timing.grindDurationMs).toBe(15000);
    expect(output.timing.brewStartOffsetMs).toBe(35000);
    expect(output.timing.brewEndOffsetMs).toBe(195000);
    expect(output.timing.brewDurationMs).toBe(160000); // 195s - 35s（250sまで含めない）

    const types = output.processEvents.map(e => e.eventType);
    expect(types).toEqual(
      expect.arrayContaining([
        'weigh_beans',
        'set_filter',
        'grinding',
        'paper_rinse',
        'discard_rinse_water',
        'add_grounds',
        'bloom_pour',
        'bloom_wait',
        'brew_pour',
        'brew_wait',
        'immersion',
        'release_valve',
        'drawdown',
        'remove_dripper',
      ]),
    );
  });

  it('[Case 10] handles unavailable audio (no mic permission) gracefully without fabricating audio events', () => {
    const bundle = createEmptyObservationsBundle('brew_no_mic', {
      audioStatus: 'unavailable',
      audioUnavailableReason: 'microphone-permission-denied',
    });

    const out = runMultimodalTimelineFusion({
      observations: bundle,
      scaleConnected: true,
      scaleSamples: [],
      pourIntervals: [
        { pourIndex: 1, startMs: 5000, endMs: 20000, startWeightGrams: 0, endWeightGrams: 50, pouredGrams: 50 },
      ],
      recordingDurationMs: 60000,
    });

    expect(out.warnings.length).toBeGreaterThan(0);
    expect(out.processEvents.some(e => e.eventType === 'grinding')).toBe(false);
    expect(out.totalBrewWaterGrams).toBe(50);
  });

  it('[Case 13] applyPostCaptureReanalysis preserves user edits & deleted events while persisting observations.json', async () => {
    let session = createBrewSessionFromCapture({
      sessionId: 'brew_reanalyze_mm',
      recordedAtEpochMs: Date.parse('2026-12-19T12:30:00.000Z'),
      videoPath: 'ph://mm-reanalyze',
      storageStatus: 'persisted',
      width: 3840,
      height: 2160,
      fps: 30,
      durationMs: 180000,
      matchedBean: null,
      ocrConfidence: null,
      scaleConnected: true,
      scaleSamples: [],
      pourIntervals: [
        { pourIndex: 1, startMs: 5000, endMs: 18000, startWeightGrams: 0, endWeightGrams: 45, pouredGrams: 45 },
        { pourIndex: 2, startMs: 40000, endMs: 75000, startWeightGrams: 45, endWeightGrams: 160, pouredGrams: 115 },
      ],
    });

    session = applyCustomBeanToSession(session, {
      roasterName: 'SAZA COFFEE',
      beanName: 'Panama Geisha',
      country: 'Panama',
    });
    session = updateSessionRecipe(session, {
      doseGrams: 14,
      totalWaterGrams: 220,
      waterTempC: 90,
    });
    const delId = session.processEvents?.find(
      e => e.eventType === 'brew_pour' && e.pourIndex === 2,
    )?.eventId!;
    session = deleteProcessEventByUser(session, delId);

    const obs: SessionObservationsBundle = {
      ...createEmptyObservationsBundle(session.sessionId, { audioStatus: 'available' }),
      audioObservations: [
        {
          observationId: 'obs_aud_1',
          startMs: 1000,
          endMs: 4500,
          eventClass: 'electric_grinder',
          featureMethod: 'mel_spectrogram_classifier',
          confidence: 0.9,
          modelVersion: 'audio-v1',
        },
      ],
    };

    const { session: reanalyzed } = applyPostCaptureReanalysis(session, {
      observations: obs,
      scaleConnected: true,
      scaleSamples: [],
      pourIntervals: [
        { pourIndex: 1, startMs: 5000, endMs: 18000, startWeightGrams: 0, endWeightGrams: 45, pouredGrams: 45 },
        { pourIndex: 2, startMs: 40500, endMs: 74000, startWeightGrams: 45, endWeightGrams: 160, pouredGrams: 115 },
      ],
      recordingDurationMs: 180000,
    });

    expect(reanalyzed.roaster.name).toBe('SAZA COFFEE');
    expect(reanalyzed.recipe.doseGrams).toBe(14);
    expect(reanalyzed.recipe.waterTempC).toBe(90);
    // 削除された 2投目時間帯(40000..75000) の brew_pour は復活しない
    expect(
      reanalyzed.processEvents?.filter(
        e => e.eventType === 'brew_pour' && !e.deletedByUser,
      ),
    ).toHaveLength(0);
    // 未確定の新規グラインドイベントは追加される
    expect(
      reanalyzed.processEvents?.some(e => e.eventType === 'grinding'),
    ).toBe(true);

    // observations.json の保存・読込ラウンドトリップ
    setBrewSessionStorageAdapter(createMemoryBrewSessionStorageAdapter());
    const savedPath = await saveSessionObservationsJson(session.sessionId, obs);
    expect(savedPath).toBe('BrewSessions/brew_reanalyze_mm/observations.json');
    const loadedObs = await readSessionObservationsJson(session.sessionId);
    expect(loadedObs?.audioObservations).toHaveLength(1);
  });

  it('prefers iOS app-target EquipmentTFLiteBridge native module when present', async () => {
    const mods = NativeModules as Record<string, unknown>;
    const prevBridge = mods.EquipmentTFLiteBridge;
    const statusSpy = jest.fn(async () => ({
      millModelBundled: true,
      dripperModelBundled: true,
    }));
    mods.EquipmentTFLiteBridge = {
      getEquipmentModelStatus: statusSpy,
      classifyEquipmentInRegions: jest.fn(),
    };
    setEquipmentInferenceAdapter(null);

    const snap = await checkPatternAEquipmentModels();
    expect(statusSpy).toHaveBeenCalledTimes(1);
    expect(snap.readiness).toBe('ready');
    expect(snap.millModelBundled).toBe(true);
    expect(snap.dripperModelBundled).toBe(true);

    if (prevBridge === undefined) {
      delete mods.EquipmentTFLiteBridge;
    } else {
      mods.EquipmentTFLiteBridge = prevBridge;
    }
  });
});
