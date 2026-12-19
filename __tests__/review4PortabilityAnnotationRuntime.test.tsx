import React from 'react';
import { NativeModules } from 'react-native';
import ReactTestRenderer, { act } from 'react-test-renderer';
import {
  BrewSession,
  createBrewSessionFromCapture,
  CreateBrewSessionInput,
} from '../src/domain/brewSession';
import { runPostCaptureAnalysisPipeline } from '../src/features/analysis/services/postCaptureAnalysisService';
import {
  assignDatasetSplitsForSessions,
  exportConfirmedSessionsForTraining,
  migrateLegacyTrainingExportRecord,
  shareTrainingDatasetZip,
  toExportRelativePath,
} from '../src/features/analysis/services/trainingDatasetExportService';
import {
  exportSessionVerificationBundle,
  shareVerificationBundleZip,
} from '../src/features/analysis/services/verificationBundleExportService';
import { SettingsScreen } from '../src/features/settings/screens/SettingsScreen';
import {
  createNativeMediaAnalysisAdapter,
  MediaAnalysisAdapter,
  setMediaAnalysisAdapter,
} from '../src/platform/mediaAnalysisService';
import { DEFAULT_APP_SETTINGS } from '../src/repositories/appSettingsRepository';
import {
  createMemoryBrewSessionStorageAdapter,
  readSessionObservationsJson,
  saveBrewSession,
  saveSessionTelemetryJsonl,
  setBrewSessionStorageAdapter,
} from '../src/repositories/brewSessionRepository';
import {
  buildAudioSampleKey,
  buildVisualSampleKey,
  bulkUpdateVisualAnnotations,
  createEmptySessionTrainingAnnotations,
  loadSessionTrainingAnnotations,
  saveSessionTrainingAnnotations,
  summarizeTrainingAnnotationsAcrossSessions,
  upsertAudioAnnotation,
  upsertVisualAnnotation,
} from '../src/repositories/trainingAnnotationRepository';

function makeSession(
  overrides: Partial<CreateBrewSessionInput> & { readonly sessionId: string },
): BrewSession {
  return createBrewSessionFromCapture({
    recordedAtEpochMs: Date.now(),
    videoPath: 'file:///var/mobile/Containers/Data/Application/UUID-1/Documents/v.mp4',
    storageStatus: 'persisted',
    width: 1920,
    height: 1080,
    fps: 30,
    durationMs: 90000,
    matchedBean: null,
    ocrConfidence: null,
    scaleConnected: true,
    scaleSamples: [],
    pourIntervals: [],
    ...overrides,
  });
}

function makeConfirmedEventsSession(sessionId: string): BrewSession {
  const base = makeSession({ sessionId, millName: 'Comandante C40' });
  return {
    ...base,
    processEvents: [
      {
        eventId: 'ev_grind',
        eventType: 'grinding',
        startMs: 10000,
        endMs: 25000,
        pourIndex: null,
        metrics: {},
        source: 'user_entered',
        confidence: null,
        evidenceIds: [],
        recognitionModelVersion: null,
        confirmationStatus: 'confirmed',
        revision: 2,
      },
      {
        eventId: 'ev_bloom',
        eventType: 'bloom_pour',
        startMs: 40000,
        endMs: 52000,
        pourIndex: 1,
        metrics: { deltaWeightGrams: 50, weighingPurpose: 'brew_water' },
        source: 'measured',
        confidence: 0.95,
        evidenceIds: [],
        recognitionModelVersion: null,
        confirmationStatus: 'confirmed',
        revision: 2,
      },
    ],
  };
}

describe('第4回レビュー修正: ポータビリティ・個別アノテーション・品質管理・TFLiteランタイム・検証バンドル', () => {
  beforeEach(() => {
    setBrewSessionStorageAdapter(createMemoryBrewSessionStorageAdapter());
    setMediaAnalysisAdapter(null);
  });

  afterEach(() => {
    setMediaAnalysisAdapter(null);
    delete (NativeModules as Record<string, unknown>).MediaAnalysisBridge;
  });

  test('§1: 相対パス化・旧形式絶対パスの安全移行・ZIP作成＆OS共有呼び出し', async () => {
    expect(
      toExportRelativePath(
        '/var/mobile/Containers/Data/Application/ABC/Documents/TrainingExports/export_1/frames/img_roi.jpg',
        '/var/mobile/Containers/Data/Application/ABC/Documents/TrainingExports/export_1',
      ),
    ).toBe('frames/img_roi.jpg');

    const migrated = migrateLegacyTrainingExportRecord(
      {
        framePath:
          '/var/mobile/Containers/Data/Application/OLD/Documents/TrainingExports/old/frames/a_full.jpg',
        roiCropPath:
          '/var/mobile/Containers/Data/Application/OLD/Documents/TrainingExports/old/frames/a_roi.jpg',
        audioClipPath:
          '/var/mobile/Containers/Data/Application/OLD/Documents/TrainingExports/old/audio/a.wav',
      },
      '/var/mobile/Containers/Data/Application/OLD/Documents/TrainingExports/old',
    );
    expect(migrated.framePath).toBe('frames/a_full.jpg');
    expect(migrated.roiCropPath).toBe('frames/a_roi.jpg');
    expect(migrated.audioClipPath).toBe('audio/a.wav');

    const zipSpy = jest.fn(async (_src: string, dst: string) => ({
      zipPath: dst,
      sizeBytes: 123456,
    }));
    const shareSpy = jest.fn(async (p: string) => ({
      shared: true,
      filePath: p,
    }));
    const written = new Map<string, string>();
    const adapter: MediaAnalysisAdapter = {
      extractSampledVideoFrames: async () => ({
        available: true,
        frames: [],
        firstFramePtsMs: 0,
        durationMs: 90000,
        reason: null,
      }),
      extractAudioSpectralFeatures: async () => ({
        available: true,
        audioTrackPresent: true,
        spectralFrames: [],
        sampleRateHz: 16000,
        durationMs: 90000,
        reason: null,
      }),
      classifyVisualStatesFromFrames: async () => ({
        modelAvailable: false,
        modelVersion: null,
        observations: [],
        reason: null,
      }),
      getTrainingExportsRootDirectory: async () =>
        '/var/mobile/Containers/Data/Application/XYZ/Documents/TrainingExports',
      extractTrainingFrameWithRoi: async (_vp, tsMs, outDir, baseName) => ({
        timestampMs: tsMs,
        framePath: `${outDir}/${baseName}_full.jpg`,
        roiCropPath: `${outDir}/${baseName}_roi.jpg`,
        width: 1920,
        height: 1080,
        roiWidth: 652,
        roiHeight: 691,
        orientation: 'landscape',
      }),
      extractTrainingAudioClipWav: async (_vp, s, e, outDir, baseName) => ({
        audioTrackPresent: true,
        audioClipPath: `${outDir}/${baseName}.wav`,
        sampleRateHz: 16000,
        durationMs: e - s,
        reason: null,
      }),
      writeTrainingDatasetFile: async (p, c) => {
        written.set(p, c);
        return p;
      },
      createZipArchive: zipSpy,
      shareLocalFile: shareSpy,
    };

    const s1 = makeConfirmedEventsSession('sess_port_1');
    const res = await exportConfirmedSessionsForTraining([s1], {
      consentConfirmed: true,
      adapter,
    });

    // JSON内に端末固有の絶対パス (/var/mobile/...) が一切含まれないこと
    expect(res.manifest.exportDir).toBe('.');
    expect(res.manifest.pathMode).toBe('relative_to_export_root');
    expect(res.manifest.files.manifest).toBe('dataset_manifest.json');
    expect(res.visualFrames.length).toBeGreaterThan(0);
    for (const vf of res.visualFrames) {
      expect(vf.framePath.startsWith('frames/')).toBe(true);
      expect(vf.framePath).not.toContain('/var/mobile/');
      expect(vf.roiCropPath?.startsWith('frames/')).toBe(true);
    }
    for (const ac of res.audioClips) {
      expect(ac.audioClipPath.startsWith('audio/')).toBe(true);
      expect(ac.audioClipPath).not.toContain('/var/mobile/');
    }

    // ZIP が生成され OS 共有 API へ引き渡せること
    expect(zipSpy).toHaveBeenCalledTimes(1);
    expect(res.zipPath).toContain('.zip');
    const shared = await shareTrainingDatasetZip(
      res.zipPath!,
      res.manifest.exportId,
      adapter,
    );
    expect(shared.shared).toBe(true);
    expect(shareSpy).toHaveBeenCalledTimes(1);
  });

  test('§2: 工程確定とサンプル正解確定の分離・個別アノテーション永続化＆次回エクスポート再利用・一括設定・除外', async () => {
    const s1 = makeConfirmedEventsSession('sess_ann_1');
    await saveBrewSession(s1);

    // 事前アノテーションなし: 工程確定済みでもサンプルは未確定候補 (groundTruthConfirmed: false)
    const adapter: MediaAnalysisAdapter = {
      extractSampledVideoFrames: async () => ({
        available: true,
        frames: [],
        firstFramePtsMs: 0,
        durationMs: 90000,
        reason: null,
      }),
      extractAudioSpectralFeatures: async () => ({
        available: true,
        audioTrackPresent: true,
        spectralFrames: [],
        sampleRateHz: 16000,
        durationMs: 90000,
        reason: null,
      }),
      classifyVisualStatesFromFrames: async () => ({
        modelAvailable: false,
        modelVersion: null,
        observations: [],
        reason: null,
      }),
      getTrainingExportsRootDirectory: async () => '/TrainingExports',
      extractTrainingFrameWithRoi: async (_vp, tsMs, outDir, baseName) => ({
        timestampMs: tsMs,
        framePath: `${outDir}/${baseName}_full.jpg`,
        roiCropPath: `${outDir}/${baseName}_roi.jpg`,
        width: 1920,
        height: 1080,
        roiWidth: 652,
        roiHeight: 691,
        orientation: 'landscape',
      }),
      extractTrainingAudioClipWav: async (_vp, s, e, outDir, baseName) => ({
        audioTrackPresent: true,
        audioClipPath: `${outDir}/${baseName}.wav`,
        sampleRateHz: 16000,
        durationMs: e - s,
        reason: null,
      }),
      writeTrainingDatasetFile: async p => p,
    };

    const resBefore = await exportConfirmedSessionsForTraining([s1], {
      consentConfirmed: true,
      createZip: false,
      adapter,
    });
    expect(resBefore.manifest.qualityReport.visualConfirmedCount).toBe(0);
    expect(resBefore.manifest.qualityReport.audioConfirmedCount).toBe(0);
    expect(resBefore.visualFrames.every(v => v.visualStateLabel === null)).toBe(
      true,
    );
    expect(
      resBefore.visualFrames.some(v => v.candidateVisualStateLabel === 'pouring'),
    ).toBe(true);

    // 開発者が個別アノテーション（画像確定・遮蔽フラグ・一括除外・音声区間調整＋電動グラインダー確定）を永続保存
    const vis0 = resBefore.visualFrames.find(v => v.sourceProcessEventId === 'ev_bloom')!;
    const visExclude = resBefore.visualFrames.find(v => v.sourceProcessEventId === 'ev_grind')!;
    let ann = createEmptySessionTrainingAnnotations(s1.sessionId);
    ann = upsertVisualAnnotation(ann, {
      sampleKey: buildVisualSampleKey(s1.sessionId, vis0.sourceProcessEventId, vis0.timestampMs),
      eventId: vis0.sourceProcessEventId,
      timestampMs: vis0.timestampMs,
      candidateLabel: 'pouring',
      confirmedLabel: 'pouring',
      status: 'confirmed',
      occludedByHandOrKettle: true,
      excludeReason: null,
    });
    ann = upsertVisualAnnotation(ann, {
      sampleKey: buildVisualSampleKey(
        s1.sessionId,
        visExclude.sourceProcessEventId,
        visExclude.timestampMs,
      ),
      eventId: visExclude.sourceProcessEventId,
      timestampMs: visExclude.timestampMs,
      candidateLabel: null,
      confirmedLabel: null,
      status: 'candidate',
      occludedByHandOrKettle: false,
      excludeReason: null,
    });
    ann = bulkUpdateVisualAnnotations(ann, [visExclude.sampleKey], {
      status: 'excluded',
      excludeReason: 'hand_blocked_completely',
    });
    ann = upsertAudioAnnotation(ann, {
      sampleKey: buildAudioSampleKey(s1.sessionId, 'ev_grind'),
      eventId: 'ev_grind',
      originalStartMs: 10000,
      originalEndMs: 25000,
      adjustedStartMs: 10500,
      adjustedEndMs: 24500,
      candidateLabel: 'hand_grinder',
      confirmedLabel: 'electric_grinder',
      negativeCategory: null,
      status: 'confirmed',
      excludeReason: null,
    });
    await saveSessionTrainingAnnotations(ann);

    // 永続保存されたアノテーションの再読込・集計確認
    const reloaded = await loadSessionTrainingAnnotations(s1.sessionId);
    const summary = summarizeTrainingAnnotationsAcrossSessions([reloaded]);
    expect(summary.visualConfirmedCount).toBe(1);
    expect(summary.visualExcludedCount).toBe(1);
    expect(summary.audioConfirmedCount).toBe(1);
    expect(summary.audioByClass.electric_grinder).toEqual({
      samples: 1,
      sessions: 1,
    });

    // 次回エクスポート時に確定ラベル・調整済み区間・除外が自動再利用されること
    const resAfter = await exportConfirmedSessionsForTraining([s1], {
      consentConfirmed: true,
      createZip: false,
      adapter,
    });
    expect(resAfter.manifest.qualityReport.visualConfirmedCount).toBe(1);
    expect(resAfter.manifest.qualityReport.visualExcludedCount).toBe(1);
    expect(resAfter.manifest.qualityReport.audioConfirmedCount).toBe(1);
    const confirmedVis = resAfter.visualFrames.find(v => v.groundTruthConfirmed);
    expect(confirmedVis?.visualStateLabel).toBe('pouring');
    expect(confirmedVis?.occludedByHandOrKettle).toBe(true);
    const confirmedAud = resAfter.audioClips.find(a => a.groundTruthConfirmed);
    expect(confirmedAud?.audioEventLabel).toBe('electric_grinder');
    expect(confirmedAud?.startMs).toBe(10500);
    expect(confirmedAud?.endMs).toBe(24500);
  });

  test('§3: 少数セッション空分割検出・3セッション以上での3分割保証・重複排除・抽出失敗の除外集計', async () => {
    const smallPlan = assignDatasetSplitsForSessions(['s1', 's2']);
    expect(smallPlan.splitReadiness).toBe(
      'insufficient_sessions_for_3way_split',
    );
    expect(smallPlan.emptySplits).toContain('val');
    expect(smallPlan.emptySplits).toContain('test');

    const threePlan = assignDatasetSplitsForSessions(['s1', 's2', 's3']);
    expect(threePlan.splitReadiness).toBe('ready_3way_split');
    expect(threePlan.emptySplits).toEqual([]);
    expect(new Set(Object.values(threePlan.splits)).size).toBe(3);

    const s1 = makeConfirmedEventsSession('sess_q1');
    const s2 = makeConfirmedEventsSession('sess_q2');
    const s3 = makeConfirmedEventsSession('sess_q3');

    const failingAdapter: MediaAnalysisAdapter = {
      extractSampledVideoFrames: async () => ({
        available: true,
        frames: [],
        firstFramePtsMs: 0,
        durationMs: 90000,
        reason: null,
      }),
      extractAudioSpectralFeatures: async () => ({
        available: false,
        audioTrackPresent: false,
        spectralFrames: [],
        sampleRateHz: null,
        durationMs: null,
        reason: 'no-audio-track',
      }),
      classifyVisualStatesFromFrames: async () => ({
        modelAvailable: false,
        modelVersion: null,
        observations: [],
        reason: null,
      }),
      getTrainingExportsRootDirectory: async () => '/TrainingExports',
      extractTrainingFrameWithRoi: async (_vp, tsMs, outDir, baseName) => {
        // 特定セッションで抽出失敗をシミュレート
        if (baseName.startsWith('sess_q2')) {
          throw new Error('corrupt-frame');
        }
        return {
          timestampMs: tsMs,
          framePath: `${outDir}/${baseName}_full.jpg`,
          roiCropPath: `${outDir}/${baseName}_roi.jpg`,
          width: 1920,
          height: 1080,
          roiWidth: 652,
          roiHeight: 691,
          orientation: 'landscape',
        };
      },
      extractTrainingAudioClipWav: async () => ({
        audioTrackPresent: false,
        audioClipPath: null,
        sampleRateHz: null,
        durationMs: 0,
        reason: 'no-audio-track',
      }),
      writeTrainingDatasetFile: async p => p,
    };

    // 同一セッション s1 を重複入力しても重複サンプルが生成されない
    const res = await exportConfirmedSessionsForTraining([s1, s1, s2, s3], {
      consentConfirmed: true,
      createZip: false,
      visualStateOverrides: { ev_bloom: 'pouring' },
      adapter: failingAdapter,
    });
    expect(res.manifest.counts.sessions).toBe(3);
    expect(res.manifest.qualityReport.splitReadiness).toBe('ready_3way_split');
    // sess_q2 の抽出失敗は有効サンプルに含まれず failedExtractions へ記録される
    expect(res.visualFrames.some(v => v.sessionId === 'sess_q2')).toBe(false);
    expect(
      res.manifest.qualityReport.failedExtractions.some(
        f => f.sessionId === 'sess_q2' && f.mediaType === 'visual_frame',
      ),
    ).toBe(true);
    // 音声抽出失敗も有効カウントに含めない
    expect(res.audioClips.length).toBe(0);
    expect(res.manifest.qualityReport.visualByClassAndSplit.pouring).toBeDefined();
  });

  test('§6: ネイティブ TFLite 推論ランタイム (視覚状態 & 音響イベント) がモデル配置時に observations.json と modelVersions へ反映される', async () => {
    const visualSpy = jest.fn(async () => ({
      modelAvailable: true,
      modelVersion: 'dripper_state_classifier.tflite',
      observations: [
        {
          observationId: 'obs_vis_dry_paper_1_5000',
          startMs: 5000,
          endMs: 9000,
          state: 'dry_paper' as const,
          confidence: 0.91,
          modelVersion: 'dripper_state_classifier.tflite',
        },
        {
          observationId: 'obs_vis_no_dripper_2_65000',
          startMs: 65000,
          endMs: 70000,
          state: 'no_dripper' as const,
          confidence: 0.94,
          modelVersion: 'dripper_state_classifier.tflite',
        },
      ],
      reason: null,
    }));

    const audioTfliteSpy = jest.fn(async () => ({
      modelAvailable: true,
      modelVersion: 'coffee_audio_classifier.tflite',
      observations: [
        {
          observationId: 'obs_aud_tflite_electric_grinder_1_12000',
          startMs: 12000,
          endMs: 28000,
          eventClass: 'electric_grinder' as const,
          featureMethod: 'mel_spectrogram_classifier' as const,
          confidence: 0.89,
          modelVersion: 'coffee_audio_classifier.tflite',
        },
      ],
      reason: null,
    }));

    (NativeModules as Record<string, unknown>).MediaAnalysisBridge = {
      extractVideoFrames: jest.fn(async () => ({
        frames: [
          { timestampMs: 5000, filePath: '/tmp/f1.jpg', width: 960, height: 540 },
          { timestampMs: 65000, filePath: '/tmp/f2.jpg', width: 960, height: 540 },
        ],
        firstFramePtsMs: 0,
        durationMs: 75000,
        videoWidth: 1920,
        videoHeight: 1080,
        orientation: 'landscape',
      })),
      extractAudioSpectralFeatures: jest.fn(async () => ({
        audioTrackPresent: true,
        spectralFrames: [],
        sampleRateHz: 16000,
        durationMs: 75000,
        reason: null,
      })),
      classifyDripperVisualStates: visualSpy,
      classifyAudioEventsWithTFLite: audioTfliteSpy,
      cleanupSessionAnalysisTempFiles: jest.fn(async () => ({ removedCount: 2 })),
    };

    setMediaAnalysisAdapter(createNativeMediaAnalysisAdapter());
    const session = makeSession({ sessionId: 'sess_tflite_rt', durationMs: 75000 });
    await saveBrewSession(session);

    const res = await runPostCaptureAnalysisPipeline(session);
    // 統一 ROI (center-dripper) とキャンセル用 sessionId がネイティブ推論ブリッジへ渡されること
    expect(visualSpy).toHaveBeenCalledWith(
      ['/tmp/f1.jpg', '/tmp/f2.jpg'],
      [5000, 65000],
      { x: 0.33, y: 0.14, width: 0.34, height: 0.64 },
      'sess_tflite_rt',
    );
    expect(audioTfliteSpy).toHaveBeenCalledWith(
      session.video.localPath,
      'sess_tflite_rt',
    );
    expect(res.session?.analysisMeta?.modelVersions?.visualState).toBe(
      'dripper_state_classifier.tflite',
    );
    expect(res.session?.analysisMeta?.modelVersions?.audioEvent).toBe(
      'coffee_audio_classifier.tflite',
    );
    expect(typeof res.session?.analysisMeta?.durationMs).toBe('number');

    const savedObs = await readSessionObservationsJson('sess_tflite_rt');
    expect(savedObs?.modelVersions?.visualStateModelVersion).toBe(
      'dripper_state_classifier.tflite',
    );
    expect(savedObs?.modelVersions?.audioModelVersion).toBe(
      'coffee_audio_classifier.tflite',
    );
    expect(savedObs?.visualStateObservations.length).toBe(2);
    expect(savedObs?.audioObservations[0]?.featureMethod).toBe(
      'mel_spectrogram_classifier',
    );
    expect(
      res.session?.processEvents?.some(e => e.eventType === 'set_filter'),
    ).toBe(true);
    expect(
      res.session?.processEvents?.some(e => e.eventType === 'grinding'),
    ).toBe(true);
  });

  test('§7: 実機検証資料バンドルの一括出力（12項目網羅・元動画同意ガード・ZIP共有・通常画面非表示）', async () => {
    const s1 = makeConfirmedEventsSession('sess_verify_bundle');
    await saveBrewSession(s1);
    await saveSessionTelemetryJsonl(s1.sessionId, [
      {
        kind: 'ble_connection',
        state: 'connected',
        receivedAtMonotonicMs: 1000,
        videoOffsetMs: 0,
        deviceModel: 'TES017',
        deviceId: null,
        resolutionGrams: 0.1,
      },
    ]);

    const written = new Map<string, string>();
    const copySpy = jest.fn(async (_src: string, dst: string) => ({
      copiedPath: dst,
    }));
    const zipSpy = jest.fn(async (_src: string, dst: string) => ({
      zipPath: dst,
      sizeBytes: 54321,
    }));
    const shareSpy = jest.fn(async (p: string) => ({
      shared: true,
      filePath: p,
    }));

    const adapter: MediaAnalysisAdapter = {
      extractSampledVideoFrames: async () => ({
        available: false,
        frames: [],
        firstFramePtsMs: null,
        durationMs: null,
        reason: null,
      }),
      extractAudioSpectralFeatures: async () => ({
        available: false,
        spectralFrames: [],
        sampleRateHz: null,
        durationMs: null,
        reason: null,
      }),
      classifyVisualStatesFromFrames: async () => ({
        modelAvailable: false,
        modelVersion: null,
        observations: [],
        reason: null,
      }),
      getVerificationBundlesRootDirectory: async () => '/VerificationBundles',
      writeTrainingDatasetFile: async (p, c) => {
        written.set(p, c);
        return p;
      },
      copyMediaFileForExport: copySpy,
      createZipArchive: zipSpy,
      shareLocalFile: shareSpy,
    };

    // 元動画同梱は明示的同意がない限り必ず拒否
    await expect(
      exportSessionVerificationBundle(s1, {
        includeOriginalMedia: true,
        explicitMediaConsent: false,
        adapter,
      }),
    ).rejects.toThrow(/明示的な同意確認/);

    // 既定（元動画なし）で全診断資料が出力され ZIP 化される
    const resDefault = await exportSessionVerificationBundle(s1, { adapter });
    expect(resDefault.report.externalUploadAllowed).toBe(false);
    expect(resDefault.report.originalMediaIncluded).toBe(false);
    expect(resDefault.report.includedFiles).toEqual(
      expect.arrayContaining([
        'session.json',
        'telemetry.jsonl',
        'observations.json',
        'events.json',
        'analysis_job.json',
        'diagnostic_logs.json',
        'bundle_report.json',
      ]),
    );
    expect(resDefault.report.appVersion).toBeTruthy();
    expect(resDefault.report.gitCommitId).toBeTruthy();
    expect(copySpy).not.toHaveBeenCalled();
    expect(resDefault.zipPath).toContain('.zip');

    // 明示的選択＋同意ありの場合のみ元動画をローカル同梱
    const resWithMedia = await exportSessionVerificationBundle(s1, {
      includeOriginalMedia: true,
      explicitMediaConsent: true,
      adapter,
    });
    expect(resWithMedia.report.originalMediaIncluded).toBe(true);
    expect(copySpy).toHaveBeenCalledTimes(1);
    const shared = await shareVerificationBundleZip(
      resWithMedia.zipPath!,
      resWithMedia.bundleId,
      adapter,
    );
    expect(shared.shared).toBe(true);

    // SettingsScreen: 開発者モードを閉じた状態では検証バンドルUIもアノテーションUIも非表示
    let renderer!: ReactTestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = ReactTestRenderer.create(
        <SettingsScreen
          activeNavTab="settings"
          onSelectNavTab={() => {}}
          cameraStatus={{
            formatLabel: '4K 30fps',
            aeLockState: 'locked',
            scaleConnectionState: 'disconnected',
            scaleDiagnosticMessage: '未接続',
            equipmentModelReadiness: 'ready',
          }}
          storageBackend="memory-test"
          ownSessions={[s1]}
          appSettings={DEFAULT_APP_SETTINGS}
          wifiOnlyAutoUpload={true}
          onToggleWifiOnlyAutoUpload={() => {}}
          onOpenSessionDetail={() => {}}
        />,
      );
    });
    const closedJson = JSON.stringify(renderer.toJSON());
    expect(closedJson).not.toContain('実機検証資料バンドル出力');
    expect(closedJson).not.toContain('サンプル個別アノテーション');
    await act(async () => {
      renderer.unmount();
    });
  });
});
