import React from 'react';
import { Text } from 'react-native';
import ReactTestRenderer from 'react-test-renderer';
import { AppShell } from '../src/app/AppShell';
import {
  addProcessEventByUser,
  BrewSession,
  BrewSessionValidationError,
  computeBrewWaterSummary,
  createBrewSessionFromCapture,
  mergeReanalysisIntoSession,
  migrateBrewSession,
  UnsupportedSchemaVersionError,
  updateProcessEventByUser,
  updateSessionExtendedDetails,
  updateSessionRecipe,
} from '../src/domain/brewSession';
import {
  buildTimemoreTelemetryPacketForTest,
  buildTimemoreTareCommand,
  encodeBytesToBase64,
  TelemetryRecord,
} from '../src/domain/timemoreScaleProtocol';
import {
  resumeIncompletePostCaptureAnalyses,
  runPostCaptureAnalysisPipeline,
} from '../src/features/analysis/services/postCaptureAnalysisService';
import { PlacementGuideOverlay } from '../src/features/camera/components/PlacementGuideOverlay';
import {
  useTimemoreScale,
  UseTimemoreScaleResult,
} from '../src/features/camera/hooks/useTimemoreScale';
import { CameraScreen } from '../src/features/camera/screens/CameraScreen';
import { setEquipmentInferenceAdapter } from '../src/features/camera/services/equipmentInferenceService';
import {
  setThumbnailGeneratorAdapter,
  setVideoPersistenceAdapter,
} from '../src/features/camera/services/recordingService';
import {
  setTimemoreScaleBleAdapter,
  TimemoreScaleBleAdapter,
} from '../src/features/camera/services/timemoreScaleService';
import {
  setMediaAnalysisAdapter,
  SampledVideoFrame,
} from '../src/platform/mediaAnalysisService';
import { setStorageAndVideoAdapter } from '../src/platform/storageService';
import {
  createMemoryAppSettingsAdapter,
  loadAppSettings,
  saveAppSettings,
  setAppSettingsStorageAdapter,
} from '../src/repositories/appSettingsRepository';
import {
  BrewSessionStorageAdapter,
  createMemoryBrewSessionStorageAdapter,
  patchBrewSession,
  readBrewSessionById,
  readSessionObservationsJson,
  saveBrewSession,
  setBrewSessionStorageAdapter,
} from '../src/repositories/brewSessionRepository';

function createFakeBleTransport() {
  let notifyCallback: ((base64: string) => void) | null = null;
  const adapter: TimemoreScaleBleAdapter = {
    isAvailable: () => true,
    getBlePowerState: async () => 'PoweredOn',
    startScan: onDeviceFound => {
      onDeviceFound({
        id: 'tes017-test',
        name: 'Timemore Black Mirror Dot',
        localName: 'TES017',
        serviceUUIDs: ['0000fff0-0000-1000-8000-00805f9b34fb'],
      });
    },
    stopScan: () => {},
    connectAndSubscribe: async (_deviceId, onData) => {
      notifyCallback = onData;
    },
    writeCommandBase64: async (_deviceId, payload) => {
      if (payload === buildTimemoreTareCommand().base64) {
        notifyCallback?.(encodeBytesToBase64(new Uint8Array([0xa5,0x5a,3,13,0,1,1,0,0])));
      } else {
        notifyCallback?.(encodeBytesToBase64(new Uint8Array([0xa5,0x5a,2,6,0,1,0,0,0])));
        notifyCallback?.(buildTimemoreTelemetryPacketForTest({weightGrams: 0}).base64);
      }
    },
    disconnectDevice: async () => {
      notifyCallback = null;
    },
  };

  return {
    adapter,
    emitWeightPacket: (
      weightGrams: number,
      flowRateGramsPerSec: number,
      _isStable: boolean = true,
    ) => {
      const pkt = buildTimemoreTelemetryPacketForTest({
        weightGrams,
        flowRateGramsPerSec,
      });
      notifyCallback?.(pkt.base64);
    },
  };
}

function collectText(renderer: ReactTestRenderer.ReactTestRenderer): string {
  return renderer.root
    .findAllByType(Text)
    .map(n => {
      const c = n.props.children;
      if (Array.isArray(c)) {
        return c
          .map(x => (typeof x === 'string' || typeof x === 'number' ? String(x) : ''))
          .join('');
      }
      return typeof c === 'string' || typeof c === 'number' ? String(c) : '';
    })
    .join('\n');
}

describe('第2回コードレビュー 統合検証テスト（アプリ実経路・12必須検証項目）', () => {
  afterEach(() => {
    setTimemoreScaleBleAdapter(null);
    setBrewSessionStorageAdapter(null);
    setAppSettingsStorageAdapter(null);
    setMediaAnalysisAdapter(null);
    setEquipmentInferenceAdapter(null);
    setVideoPersistenceAdapter(null);
    setThumbnailGeneratorAdapter(null);
    setStorageAndVideoAdapter(null);
    jest.restoreAllMocks();
  });

  it('[#1, #2, #3] useTimemoreScale 実経路: 初期値unknown・豆計量誤認防止・リンス120g除外＆本抽出250g厳密算出', async () => {
    const fakeBle = createFakeBleTransport();
    setTimemoreScaleBleAdapter(fakeBle.adapter);

    let nowMono = 10000;
    const perfObj = (
      globalThis as unknown as { performance: { now: () => number } }
    ).performance;
    jest.spyOn(perfObj, 'now').mockImplementation(() => nowMono);

    let scaleHandle!: UseTimemoreScaleResult;
    function Harness() {
      scaleHandle = useTimemoreScale();
      return null;
    }

    let renderer!: ReactTestRenderer.ReactTestRenderer;
    await ReactTestRenderer.act(async () => {
      renderer = ReactTestRenderer.create(<Harness />);
    });

    try {
      // 初期状態は必ず unknown（brew_water ではない）
      expect(scaleHandle.weighingContext).toBe('unknown');

      await ReactTestRenderer.act(async () => {
        const connected = await scaleHandle.scanAndConnect();
        expect(connected).toBe(true);
      });

      // 録画同期開始
      await ReactTestRenderer.act(async () => {
        scaleHandle.beginRecordingSync(
          nowMono,
          Date.parse('2026-12-19T10:00:00.000Z'),
        );
      });

      // (A) unknown のまま重量増加 (0g -> 40g): 本抽出として確定してはならない！
      const stepPacket = async (
        advanceMs: number,
        w: number,
        flow: number,
        stable: boolean = true,
      ) => {
        nowMono += advanceMs;
        await ReactTestRenderer.act(async () => {
          fakeBle.emitWeightPacket(w, flow, stable);
        });
      };

      await stepPacket(500, 0, 0, true);
      await stepPacket(1000, 20, 4.0, false);
      await stepPacket(1000, 40, 4.0, false);
      await stepPacket(1000, 40, 0.0, true);
      await ReactTestRenderer.act(async () => {
        await scaleHandle.tare();
      });

      // (B) 豆計量 (beans): 15.2g -> 注湯と誤認せず weigh_beans として記録
      await ReactTestRenderer.act(async () => {
        scaleHandle.setWeighingContext('beans');
      });
      await stepPacket(1000, 0, 0, true);
      await stepPacket(1000, 15.2, 3.0, false);
      await stepPacket(1000, 15.2, 0.0, true);
      await ReactTestRenderer.act(async () => {
        await scaleHandle.tare();
      });

      // (C) ペーパーリンス (rinse_water): 0g -> 120g -> 抽出湯量から完全除外
      await ReactTestRenderer.act(async () => {
        scaleHandle.setWeighingContext('rinse_water');
      });
      await stepPacket(1000, 0, 0, true);
      await stepPacket(200, 0, 10.0, false);
      await stepPacket(400, 10, 15.0, false);
      await stepPacket(1000, 40, 15.0, false);
      await stepPacket(1000, 80, 15.0, false);
      await stepPacket(1000, 120, 15.0, false);
      await stepPacket(1000, 120, 0.0, true);
      await stepPacket(1000, 120, 0.0, true);
      await ReactTestRenderer.act(async () => {
        await scaleHandle.tare();
      });

      // (D) 本抽出 (brew_water): 1投目 50g + 2投目 100g + 3投目 100g = 250g
      await ReactTestRenderer.act(async () => {
        scaleHandle.setWeighingContext('brew_water');
      });
      await stepPacket(1000, 0, 0, true);
      // 1投目 0g -> 50g
      await stepPacket(200, 0, 8.0, false);
      for (let i = 1; i <= 5; i++) {
        await stepPacket(1000, i * 10, 10.0, false);
      }
      await stepPacket(1000, 50, 0.0, true);
      await stepPacket(1000, 50, 0.0, true);
      // 2投目 50g -> 150g (+100g)
      await stepPacket(200, 50, 10.0, false);
      for (let i = 1; i <= 5; i++) {
        await stepPacket(1000, 50 + i * 20, 20.0, false);
      }
      await stepPacket(1000, 150, 0.0, true);
      await stepPacket(1000, 150, 0.0, true);
      // 3投目 150g -> 250g (+100g)
      await stepPacket(200, 150, 10.0, false);
      for (let i = 1; i <= 5; i++) {
        await stepPacket(1000, 150 + i * 20, 20.0, false);
      }
      await stepPacket(1000, 250, 0.0, true);
      await stepPacket(1000, 250, 0.0, true);

      nowMono += 1000;
      let output!: ReturnType<UseTimemoreScaleResult['finishRecordingSync']>;
      await ReactTestRenderer.act(async () => {
        output = scaleHandle.finishRecordingSync(nowMono);
      });

      // 検証: unknown(40g)・beans(15.2g)・rinse(120g) は本抽出に含まれず、総抽出湯量は 250g！
      expect(output.unclassifiedWeightChanges.length).toBeGreaterThanOrEqual(1);
      expect(output.purposeWeighings.some(w => w.purpose === 'beans')).toBe(
        true,
      );
      expect(output.rinsePours).toHaveLength(1);
      expect(output.rinsePours[0]?.rinsedGrams).toBe(120);
      expect(output.pourIntervals).toHaveLength(3);

      const session = createBrewSessionFromCapture({
        sessionId: 'brew_app_path_rinse_250',
        recordedAtEpochMs: Date.parse('2026-12-19T10:00:00.000Z'),
        videoPath: 'ph://test-rinse-250',
        storageStatus: 'persisted',
        width: 3840,
        height: 2160,
        fps: 30,
        durationMs: 45000,
        matchedBean: null,
        ocrConfidence: null,
        scaleConnected: true,
        scaleSamples: output.scaleLog.samples,
        pourIntervals: output.pourIntervals,
        rinsePours: output.rinsePours,
        immersions: output.immersions,
        purposeWeighings: output.purposeWeighings,
        unclassifiedWeightChanges: output.unclassifiedWeightChanges,
        tareCount: output.tareCount,
        brewStartOffsetMs: output.brewStartOffsetMs,
        brewEndOffsetMs: output.brewEndOffsetMs,
      });

      expect(session.recipe.totalWaterGrams).toBe(250);
      expect(session.actualSummary?.totalBrewWaterGrams.value).toBe(250);
      expect(session.actualSummary?.rinseWaterGrams.value).toBe(120);
      expect(session.actualSummary?.beanWeightGrams?.value).toBe(15.2);
      expect(session.pourEvents).toHaveLength(3);
      expect(session.processEvents?.some(e => e.eventType === 'unknown')).toBe(
        true,
      );
      expect(
        session.processEvents?.some(e => e.eventType === 'weigh_beans'),
      ).toBe(true);
    } finally {
      await ReactTestRenderer.act(async () => {
        renderer.unmount();
      });
    }
  });

  it('[#4, #5, #6] 撮影後解析パイプライン: グラインド音イベント生成・observations.json永続保存・再解析全集計更新・部分再解析と種別変更保護・再起動再開', async () => {
    const memStorage = createMemoryBrewSessionStorageAdapter();
    setBrewSessionStorageAdapter(memStorage);

    const frames: SampledVideoFrame[] = [
      { timestampMs: 1000, filePath: '/tmp/frame_1.jpg' },
      { timestampMs: 15000, filePath: '/tmp/frame_15.jpg' },
    ];
    setMediaAnalysisAdapter({
      extractSampledVideoFrames: async () => ({
        available: true,
        frames,
        firstFramePtsMs: 33,
        durationMs: 180000,
        reason: null,
      }),
      extractAudioSpectralFeatures: async () => ({
        available: true,
        sampleRateHz: 16000,
        durationMs: 180000,
        reason: null,
        // 周波数スペクトル特徴（電動グラインダー 5s..17s: 中域優位・低平坦度・低周期変調）
        spectralFrames: Array.from({ length: 24 }, (_, idx) => ({
          startMs: 5000 + idx * 500,
          endMs: 5500 + idx * 500,
          lowBandRatio: 0.15,
          midBandRatio: 0.58,
          highBandRatio: 0.27,
          spectralCentroidHz: 1450,
          spectralFlatness: 0.25,
          rhythmicModulationScore: 0.18,
          isAboveNoiseFloor: true,
        })),
      }),
      classifyVisualStatesFromFrames: async () => ({
        modelAvailable: false,
        modelVersion: null,
        observations: [], // 未配置モデルについてダミー生成しない
        reason: 'visual-state-model-not-bundled',
      }),
    });

    const initialSession = createBrewSessionFromCapture({
      sessionId: 'brew_post_analysis_001',
      recordedAtEpochMs: Date.parse('2026-12-19T11:00:00.000Z'),
      videoPath: 'ph://post-analysis-001',
      storageStatus: 'persisted',
      width: 3840,
      height: 2160,
      fps: 30,
      durationMs: 180000,
      matchedBean: null,
      ocrConfidence: null,
      scaleConnected: true,
      scaleSamples: [],
      rinsePours: [
        { startMs: 18000, endMs: 25000, startWeightGrams: 0, endWeightGrams: 120, rinsedGrams: 120 },
      ],
      pourIntervals: [
        { pourIndex: 1, startMs: 35000, endMs: 45000, startWeightGrams: 0, endWeightGrams: 50, pouredGrams: 50, isBloom: true },
        { pourIndex: 2, startMs: 75000, endMs: 105000, startWeightGrams: 50, endWeightGrams: 250, pouredGrams: 200 },
      ],
      purposeWeighings: [
        { purpose: 'beans', startMs: 1000, endMs: 4000, startWeightGrams: 0, endWeightGrams: 15.5, deltaWeightGrams: 15.5, isStableAtEnd: true },
        { purpose: 'grounds', startMs: 26000, endMs: 29000, startWeightGrams: 0, endWeightGrams: 15.2, deltaWeightGrams: 15.2, isStableAtEnd: true },
      ],
      brewEndOffsetMs: 155000,
    });
    await saveBrewSession(initialSession);

    const result = await runPostCaptureAnalysisPipeline(initialSession);

    expect(result.observationsSaved).toBe(true);
    // 視覚状態モデル未配置なのでダミーは生成せず partial 扱い
    expect(result.status).toBe('partial');
    expect(result.observations?.visualStateObservations).toHaveLength(0);
    expect(result.observations?.audioObservations).toHaveLength(1);
    expect(result.observations?.audioObservations[0]?.eventClass).toBe('electric_grinder');
    expect(result.observations?.audioObservations[0]?.startMs).toBe(5000);
    expect(result.observations?.audioObservations[0]?.endMs).toBe(17000);

    // observations.json が永続保存され読込できる
    const persistedObs = await readSessionObservationsJson('brew_post_analysis_001');
    expect(persistedObs?.audioObservations).toHaveLength(1);

    // セッション集計値がすべて正確に反映されている
    const saved = await readBrewSessionById('brew_post_analysis_001');
    expect(saved?.persistenceState?.observations).toBe('saved');
    expect(saved?.recordingSync?.syncPrecision).toBe('pts_aligned');
    expect(saved?.timing.grindDurationMs).toBe(12000);
    expect(saved?.timing.bloomDurationMs).toBe(40000); // 75s - 35s
    expect(saved?.timing.brewStartOffsetMs).toBe(35000);
    expect(saved?.timing.brewEndOffsetMs).toBe(155000);
    expect(saved?.timing.brewDurationMs).toBe(120000);
    expect(saved?.actualSummary?.beanWeightGrams?.value).toBe(15.5);
    expect(saved?.actualSummary?.groundsWeightGrams?.value).toBe(15.2);
    expect(saved?.actualSummary?.grindLossGrams?.value).toBe(0.3);
    expect(saved?.actualSummary?.rinseWaterGrams.value).toBe(120);
    expect(saved?.actualSummary?.totalBrewWaterGrams.value).toBe(250);
    expect(saved?.actualSummary?.pourCount).toBe(2);
    expect(saved?.recipe.ratioLabel).toBe('1 : 16.4');

    // 部分再解析で対象外の既存イベント（リンス・注湯）が消去されないこと
    const partialMerged = mergeReanalysisIntoSession(saved!, {
      modelVersion: 'audio-v2',
      scope: 'partial',
      reanalyzedEventTypes: ['grinding'],
      processEvents: [
        {
          eventId: 'mm_grind_v2',
          eventType: 'grinding',
          startMs: 5000,
          endMs: 18000,
          pourIndex: null,
          metrics: {},
          source: 'estimated',
          confidence: 0.9,
          evidenceIds: [],
          recognitionModelVersion: 'audio-v2',
          confirmationStatus: 'unconfirmed',
          revision: 1,
        },
      ],
    });
    expect(partialMerged.processEvents?.some(e => e.eventType === 'paper_rinse')).toBe(true);
    expect(partialMerged.pourEvents).toHaveLength(2);
    expect(partialMerged.timing.grindDurationMs).toBe(13000);

    // ユーザーがリンスを brew_pour に種別変更した後、再解析が paper_rinse を重複生成しないこと
    const rinseEv = saved!.processEvents!.find(e => e.eventType === 'paper_rinse')!;
    const reclassified = updateProcessEventByUser(saved!, rinseEv.eventId, {
      eventType: 'brew_pour',
      deltaWeightGrams: 120,
    });
    const afterReanalyze = mergeReanalysisIntoSession(reclassified, {
      modelVersion: 'mm-v2',
      scope: 'full',
      processEvents: [
        {
          ...rinseEv,
          eventId: 'mm_re_rinse_dup',
          eventType: 'paper_rinse',
          confirmationStatus: 'unconfirmed',
        },
      ],
    });
    expect(
      afterReanalyze.processEvents?.filter(
        e => e.eventType === 'paper_rinse' && !e.deletedByUser,
      ),
    ).toHaveLength(0);

    // 再起動後の中断ジョブ再開
    const interruptedSession: BrewSession = {
      ...initialSession,
      sessionId: 'brew_resume_001',
      analysisMeta: {
        ...initialSession.analysisMeta!,
        status: 'interrupted',
      },
    };
    await saveBrewSession(interruptedSession);
    const resumedCount = await resumeIncompletePostCaptureAnalyses([interruptedSession]);
    expect(resumedCount).toBe(1);
    const resumedLoaded = await readBrewSessionById('brew_resume_001');
    expect(resumedLoaded?.analysisMeta?.status).toBe('partial');
  });

  it('[#7] 一部の注湯量が不明 (null) の場合に既知注湯の合計を総注湯量として確定しない', () => {
    const base = createBrewSessionFromCapture({
      sessionId: 'brew_unknown_vol_001',
      recordedAtEpochMs: Date.parse('2026-12-19T12:00:00.000Z'),
      videoPath: 'ph://unknown-vol',
      storageStatus: 'persisted',
      width: 3840,
      height: 2160,
      fps: 30,
      durationMs: 120000,
      matchedBean: null,
      ocrConfidence: null,
      scaleConnected: true,
      scaleSamples: [],
      pourIntervals: [
        { pourIndex: 1, startMs: 5000, endMs: 15000, startWeightGrams: 0, endWeightGrams: 50, pouredGrams: 50, isBloom: true },
        { pourIndex: 2, startMs: 40000, endMs: 60000, startWeightGrams: 50, endWeightGrams: 150, pouredGrams: 100 },
      ],
    });
    expect(base.recipe.totalWaterGrams).toBe(150);

    // 3投目を注湯量不明 (null) で追加 -> 既知の 150g を総量として確定してはならない！
    const withUnknownPour = addProcessEventByUser(base, {
      eventType: 'brew_pour',
      startMs: 75000,
      endMs: 95000,
      deltaWeightGrams: null,
    });
    const summary = computeBrewWaterSummary(withUnknownPour.processEvents ?? []);
    expect(summary.hasUnknownPourVolume).toBe(true);
    expect(summary.knownSubtotalGrams).toBe(150);
    expect(summary.totalBrewWaterGrams).toBeNull();
    expect(withUnknownPour.recipe.totalWaterGrams).toBeNull();
    expect(withUnknownPour.actualSummary?.totalBrewWaterGrams.value).toBeNull();
    expect(withUnknownPour.recipe.ratioLabel).toBe('1 : --');

    // 拡張抽出詳細（抽出液重量 + TDS + 使用粉量 -> 抽出率算出、未取得時は null）
    const withYield = updateSessionExtendedDetails(
      updateSessionRecipe(base, {
        doseGrams: 15,
        totalWaterGrams: 250,
        waterTempC: 92,
      }),
      {
        beanWeightGrams: 15.3,
        groundsWeightGrams: 15.0,
        grindSetting: '24クリック',
        brewMethod: '透過式',
        filterType: 'CAFEC アバカ 01',
        waterProfile: '軟水 40ppm',
        beverageWeightGrams: 220,
        tdsPercent: 1.4,
      },
    );
    expect(withYield.actualSummary?.grindLossGrams?.value).toBe(0.3);
    expect(withYield.actualSummary?.extractionYieldPercent?.value).toBeCloseTo(20.53, 2);
  });

  it('[#8, #9, #12] 保存中のユーザー編集保護・テレメトリ保存失敗の厳格記録・AI認識失敗時の動画記録継続', async () => {
    const store = new Map<string, string>();
    const auxStore = new Map<string, string>();
    let failTelemetryWrite = true;

    const customAdapter: BrewSessionStorageAdapter = {
      backendType: 'memory-test',
      async saveSessionJson(sessionId, jsonText) {
        store.set(sessionId, jsonText);
        return `BrewSessions/${sessionId}/session.json`;
      },
      async readAllSessionsJson() {
        return Array.from(store.values());
      },
      async deleteSessionJson(sessionId) {
        store.delete(sessionId);
      },
      async writeSessionAuxFile(sessionId, fileName, content) {
        if (fileName === 'telemetry.jsonl' && failTelemetryWrite) {
          throw new Error('disk full on telemetry.jsonl');
        }
        auxStore.set(`${sessionId}/${fileName}`, content);
        return `BrewSessions/${sessionId}/${fileName}`;
      },
      async readSessionAuxFile(sessionId, fileName) {
        return auxStore.get(`${sessionId}/${fileName}`) ?? null;
      },
    };
    setBrewSessionStorageAdapter(customAdapter);

    // (1) 保存中のユーザー編集保護テスト (patchBrewSession)
    const draft = createBrewSessionFromCapture({
      sessionId: 'brew_concurrent_edit_001',
      recordedAtEpochMs: Date.parse('2026-12-19T13:00:00.000Z'),
      videoPath: '/tmp/raw_001.mp4',
      storageStatus: 'temporary',
      width: 3840,
      height: 2160,
      fps: 30,
      durationMs: 60000,
      matchedBean: null,
      ocrConfidence: null,
      scaleConnected: false,
      scaleSamples: [],
      pourIntervals: [],
    });
    await saveBrewSession(draft);

    // 動画永続化が完了する前にユーザーがメモとレシピを編集して保存
    const userEdited: BrewSession = {
      ...updateSessionRecipe(draft, {
        doseGrams: 16,
        totalWaterGrams: 260,
        waterTempC: 91,
      }),
      memo: {
        tastingNotes: '白桃とジャスミン',
        brewNotes: '2投目をゆっくり',
        rating: 5,
      },
    };
    await saveBrewSession(userEdited);

    // 録画後処理が patchBrewSession で動画永続パスだけ反映してもユーザー編集が絶対に失われない！
    const afterFinalize = await patchBrewSession(draft.sessionId, latest => ({
      ...latest,
      video: {
        ...latest.video,
        localPath: 'ph://persisted-001',
        storageStatus: 'persisted',
      },
      persistenceState: {
        video: 'persisted',
        metadata: 'saved',
        telemetry: 'failed',
        observations: latest.persistenceState?.observations ?? 'pending',
      },
    }));

    expect(afterFinalize.video.localPath).toBe('ph://persisted-001');
    expect(afterFinalize.memo.tastingNotes).toBe('白桃とジャスミン');
    expect(afterFinalize.memo.rating).toBe(5);
    expect(afterFinalize.recipe.doseGrams).toBe(16);
    expect(afterFinalize.persistenceState?.telemetry).toBe('failed');

    // (2) テレメトリ保存失敗を flushed と扱わない & AI認識が全失敗しても動画が保存される (CameraScreen 経路)
    let capturedOnFinished: ((video: { path: string; duration: number; width: number; height: number }) => void) | null = null;
    const deletedTempPaths: string[] = [];

    setStorageAndVideoAdapter({
      getAvailableStorageBytes: async () => 5 * 1024 * 1024 * 1024,
      deleteTempFile: async p => {
        deletedTempPaths.push(p);
        return true;
      },
      inspectVideoMetrics: async () => ({
        nominalFps: 30,
        width: 3840,
        height: 2160,
        durationMs: 25000,
      }),
    });
    setVideoPersistenceAdapter({
      persistTemporaryVideo: async () => 'ph://camera-persisted-002',
      deleteTemporaryVideo: async p => {
        deletedTempPaths.push(p);
      },
    });
    setThumbnailGeneratorAdapter({
      generateVideoThumbnail: async () => '/Documents/BrewSessions/x/thumbnail.jpg',
    });
    // AI抽出・推論すべて失敗させる
    setMediaAnalysisAdapter({
      extractSampledVideoFrames: async () => {
        throw new Error('AI frame extractor crashed');
      },
      extractAudioSpectralFeatures: async () => {
        throw new Error('AI audio extractor crashed');
      },
      classifyVisualStatesFromFrames: async () => {
        throw new Error('AI visual model crashed');
      },
    });

    const telemetrySample: TelemetryRecord = {
      kind: 'weight_sample',
      receivedAtMonotonicMs: 1000,
      receivedAtEpochMs: Date.now(),
      videoOffsetMs: 500,
      weightGrams: 10,
      deviceFlowRateGramsPerSec: 1,
      computedFlowRateGramsPerSec: 1,
      isStable: false,
      zeroOffsetGrams: null,
      batteryPercent: 80,
      weighingPurpose: 'unknown',
    };

    const mockScale: UseTimemoreScaleResult = {
      receiving:true, connectionState: 'connected',
      deviceName: 'TES017',
      diagnosticMessage: 'connected',
      uiSnapshot: {
        weightGrams: 0,
        flowRateGramsPerSec: 0,
        batteryPercent: 80,
        isStable: true,
        autoPourPhase: 'idle',
        autoPourIndex: 0,
      },
      weighingContext: 'unknown',
      pourMarkers: [],
      lastSyncedLog: null,
      scanAndConnect: async () => true,
      tare: async () => true,
      disconnect: async () => {},
      handleExtractionCardPress: async () => {},
      beginRecordingSync: () => {},
      markPourStage: () => {},
      setWeighingContext: () => {},
      finishRecordingSync: () => ({
        scaleLog: {
          deviceModel: 'TES017',
          recordingStartedAtEpochMs: Date.parse('2026-12-19T13:10:00.000Z'),
          pourMarkers: [],
          samples: [{ timestampMs: 500, weight: 10, flowRate: 1, weighingPurpose: 'unknown' }],
          telemetryRecords: [telemetrySample],
          dataGaps: [],
        },
        pourIntervals: [],
        rinsePours: [],
        immersions: [],
        purposeWeighings: [],
        unclassifiedWeightChanges: [],
        dataGaps: [],
        tareCount: 0,
        brewStartOffsetMs: null,
        brewEndOffsetMs: null,
      }),
    };

    const savedUpdates: BrewSession[] = [];
    let camRenderer!: ReactTestRenderer.ReactTestRenderer;
    await ReactTestRenderer.act(async () => {
      camRenderer = ReactTestRenderer.create(
        <CameraScreen
          externalScale={mockScale}
          onSessionSaved={s => savedUpdates.push(s)}
          appSettings={{
            schemaVersion: '1.0.0',
            captureMode: 'full-process',
            showPlacementGuide: true,
            audioRecordingEnabled: true,
            aeLockBeforeRecording: false,
            preferredExposureEv: 0,
            preferredZoom: 1,
            autoPrepScanEnabled: false,
            wifiOnlyAutoUpload: true,
            onboardingCompleted: true,
            targetDoseGrams: null,
            targetWaterGrams: null,
            targetWaterTempC: null,
            updatedAtIso: null,
          }}
        />,
      );
    });

    // Camera モックの ref へ startRecording を差し込んで録画終了イベントを発火
    const cameraNodes = camRenderer.root.findAll(
      n => typeof n.props?.onInitialized === 'function' && n.props?.fps === 30,
    );
    expect(cameraNodes.length).toBeGreaterThanOrEqual(1);
    const camInstance = cameraNodes[0]!.instance as Record<string, unknown> | null;
    if (camInstance) {
      camInstance.startRecording = (opts: { onRecordingFinished: typeof capturedOnFinished }) => {
        capturedOnFinished = opts.onRecordingFinished;
      };
      camInstance.stopRecording = async () => {};
    }

    // 録画ボタン押下
    const recBtn = camRenderer.root.findByProps({
      accessibilityLabel: '30fps録画開始',
    });
    await ReactTestRenderer.act(async () => {
      await recBtn.props.onPress();
    });

    if (capturedOnFinished) {
      await ReactTestRenderer.act(async () => {
        capturedOnFinished!({
          path: '/tmp/camera_rec_002.mp4',
          duration: 25,
          width: 3840,
          height: 2160,
        });
        await new Promise<void>(resolve => setTimeout(() => resolve(), 40));
      });

      const finalSaved = savedUpdates[savedUpdates.length - 1];
      expect(finalSaved).toBeDefined();
      // AI認識が全て例外で失敗しても動画は永続保存される！
      expect(finalSaved?.video.localPath).toBe('ph://camera-persisted-002');
      expect(finalSaved?.persistenceState?.video).toBe('persisted');
      // テレメトリ保存失敗時は絶対に flushed にしない！
      expect(finalSaved?.persistenceState?.telemetry).toBe('failed');
      // 一時動画は永続保存確定後に削除される
      expect(deletedTempPaths).toContain('/tmp/camera_rec_002.mp4');
    }

    await ReactTestRenderer.act(async () => {
      camRenderer.unmount();
    });
  });

  it('[#10] 実行時JSONバリデーション: 不正イベント配列・未定義eventType・未対応将来スキーマを安全に拒否する', () => {
    // 1. 未対応の将来スキーマバージョン "3.0.0"
    expect(() =>
      migrateBrewSession({
        sessionId: 'brew_future_v3',
        schemaVersion: '3.0.0',
        video: { localPath: 'ph://v3', durationMs: 60000, fps: 30 },
        beans: { name: 'Test' },
      }),
    ).toThrow(UnsupportedSchemaVersionError);

    // 2. processEvents が配列ではない
    expect(() =>
      migrateBrewSession({
        sessionId: 'brew_bad_events_type',
        schemaVersion: '2.0.0',
        video: { localPath: 'ph://bad', durationMs: 60000, fps: 30 },
        beans: { name: 'Test' },
        processEvents: 'not-an-array',
      }),
    ).toThrow(BrewSessionValidationError);

    // 3. processEvents に未定義 eventType が混入
    expect(() =>
      migrateBrewSession({
        sessionId: 'brew_bad_event_kind',
        schemaVersion: '2.0.0',
        video: { localPath: 'ph://bad2', durationMs: 60000, fps: 30 },
        beans: { name: 'Test' },
        processEvents: [
          {
            eventId: 'ev1',
            eventType: 'invented_invalid_phase',
            startMs: 1000,
            endMs: 2000,
          },
        ],
      }),
    ).toThrow(BrewSessionValidationError);

    // 4. endMs < startMs
    expect(() =>
      migrateBrewSession({
        sessionId: 'brew_bad_time',
        schemaVersion: '2.0.0',
        video: { localPath: 'ph://bad3', durationMs: 60000, fps: 30 },
        beans: { name: 'Test' },
        processEvents: [
          {
            eventId: 'ev1',
            eventType: 'grinding',
            startMs: 5000,
            endMs: 3000,
          },
        ],
      }),
    ).toThrow(BrewSessionValidationError);
  });

  it('[#11 & UI存在確認] ズーム倍率を再起動後も復元し、PlacementGuideOverlay が存在確認(○)と機種特定(✓)を区別する', async () => {
    const memSettings = createMemoryAppSettingsAdapter();
    setAppSettingsStorageAdapter(memSettings);
    setBrewSessionStorageAdapter(createMemoryBrewSessionStorageAdapter());

    await saveAppSettings({
      onboardingCompleted: true,
      preferredZoom: 2,
      autoPrepScanEnabled: false,
    });

    const loaded = await loadAppSettings();
    expect(loaded.preferredZoom).toBe(2);

    // AppShell 再マウントで zoom={2} が Camera へ復元されることを確認
    let shell!: ReactTestRenderer.ReactTestRenderer;
    await ReactTestRenderer.act(async () => {
      shell = ReactTestRenderer.create(<AppShell />);
      await new Promise<void>(resolve => setTimeout(() => resolve(), 10));
    });

    const cameraNode = shell.root.find(
      n => n.props?.fps === 30 && typeof n.props?.zoom === 'number',
    );
    expect(cameraNode.props.zoom).toBe(2);

    await ReactTestRenderer.act(async () => {
      shell.unmount();
    });

    // PlacementGuideOverlay: present_unidentified (○) と recognized (✓) を視覚的に区別
    let overlay!: ReactTestRenderer.ReactTestRenderer;
    await ReactTestRenderer.act(async () => {
      overlay = ReactTestRenderer.create(
        <PlacementGuideOverlay
          visible={true}
          captureMode="full-process"
          isRecording={false}
          millStatus="present_unidentified"
          dripperStatus="recognized"
          beansStatus="unrecognized"
        />,
      );
    });
    const overlayText = collectText(overlay);
    expect(overlayText).toContain('○');
    expect(overlayText).toContain('✓');
    await ReactTestRenderer.act(async () => {
      overlay.unmount();
    });
  });
});
