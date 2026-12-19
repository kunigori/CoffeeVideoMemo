import {
  BrewSession,
  createBrewSessionFromCapture,
  ProcessEvent,
} from '../src/domain/brewSession';
import { exportConfirmedSessionsForTraining } from '../src/features/analysis/services/trainingDatasetExportService';
import {
  MediaAnalysisAdapter,
  setMediaAnalysisAdapter,
} from '../src/platform/mediaAnalysisService';
import {
  createMemoryBrewSessionStorageAdapter,
  setBrewSessionStorageAdapter,
} from '../src/repositories/brewSessionRepository';
import {
  buildAudioSampleKey,
  buildVisualSampleKey,
  bulkUpdateAudioAnnotations,
  bulkUpdateVisualAnnotations,
  createEmptySessionTrainingAnnotations,
  saveSessionTrainingAnnotations,
  upsertAudioAnnotation,
  upsertVisualAnnotation,
} from '../src/repositories/trainingAnnotationRepository';

function makeSession(
  sessionId: string,
  events?: readonly ProcessEvent[],
): BrewSession {
  const base = createBrewSessionFromCapture({
    sessionId,
    recordedAtEpochMs: Date.parse('2026-12-19T08:00:00.000Z'),
    videoPath: `file:///docs/${sessionId}.mp4`,
    durationMs: 60000,
    width: 1920,
    height: 1080,
    fps: 30,
    storageStatus: 'persisted',
    matchedBean: null,
    ocrConfidence: null,
    scaleConnected: true,
    scaleSamples: [],
    pourIntervals: [],
    rinsePours: [],
    recordingSync: {
      recButtonPressedMonotonicMs: 1000,
      nativeRecordingStartedMonotonicMs: 1120,
      videoFirstFramePtsMs: 33,
      syncPrecision: 'pts_aligned',
      recordingMode: 'auto-vision-ae-locked',
      aeLocked: true,
      audioRecorded: true,
      audioUnavailableReason: null,
    },
  });
  return {
    ...base,
    processEvents: events ?? [
      {
        eventId: `ev_${sessionId}_grind`,
        eventType: 'grinding',
        startMs: 2000,
        endMs: 8000,
        pourIndex: null,
        metrics: {},
        source: 'user_entered',
        confidence: null,
        evidenceIds: [],
        recognitionModelVersion: null,
        confirmationStatus: 'confirmed',
        revision: 1,
      },
      {
        eventId: `ev_${sessionId}_pour`,
        eventType: 'brew_pour',
        startMs: 15000,
        endMs: 25000,
        pourIndex: 1,
        metrics: { deltaWeightGrams: 120 },
        source: 'user_entered',
        confidence: null,
        evidenceIds: [],
        recognitionModelVersion: null,
        confirmationStatus: 'confirmed',
        revision: 1,
      },
    ],
  };
}

describe('第6回レビュー §1・§2・§3: アノテーションリビジョン・Tombstone・確認済みハッシュ照合・利用許諾', () => {
  beforeEach(() => {
    setBrewSessionStorageAdapter(createMemoryBrewSessionStorageAdapter());
  });

  afterEach(() => {
    setMediaAnalysisAdapter(null);
  });

  test('§1: upsert/bulkUpdate で revision が単調増加し deleted 状態が deletedAtIso と共に保存される', () => {
    let store = createEmptySessionTrainingAnnotations('sess_rev_1');
    const vKey = buildVisualSampleKey('sess_rev_1', 'ev_1', 3000);
    store = upsertVisualAnnotation(store, {
      sampleKey: vKey,
      eventId: 'ev_1',
      timestampMs: 3000,
      candidateLabel: 'pouring',
      confirmedLabel: 'pouring',
      status: 'confirmed',
      occludedByHandOrKettle: false,
      excludeReason: null,
    });
    expect(store.visualAnnotations[vKey].revision).toBe(1);

    const prevVis = store.visualAnnotations[vKey];
    store = upsertVisualAnnotation(store, {
      sampleKey: prevVis.sampleKey,
      eventId: prevVis.eventId,
      timestampMs: prevVis.timestampMs,
      candidateLabel: prevVis.candidateLabel,
      confirmedLabel: prevVis.confirmedLabel,
      occludedByHandOrKettle: prevVis.occludedByHandOrKettle,
      status: 'excluded',
      excludeReason: 'hand_occluded',
    });
    expect(store.visualAnnotations[vKey].revision).toBe(2);

    store = bulkUpdateVisualAnnotations(store, [vKey], {
      status: 'deleted',
    });
    expect(store.visualAnnotations[vKey].revision).toBe(3);
    expect(store.visualAnnotations[vKey].status).toBe('deleted');
    expect(store.visualAnnotations[vKey].deletedAtIso).toBeTruthy();

    const aKey = buildAudioSampleKey('sess_rev_1', 'ev_grind');
    store = upsertAudioAnnotation(store, {
      sampleKey: aKey,
      eventId: 'ev_grind',
      originalStartMs: 2000,
      originalEndMs: 8000,
      adjustedStartMs: 2200,
      adjustedEndMs: 7800,
      candidateLabel: 'electric_grinder',
      confirmedLabel: 'electric_grinder',
      negativeCategory: null,
      status: 'confirmed',
      excludeReason: null,
    });
    expect(store.audioAnnotations[aKey].revision).toBe(1);
    store = bulkUpdateAudioAnnotations(store, [aKey], { status: 'excluded' });
    expect(store.audioAnnotations[aKey].revision).toBe(2);
  });

  test('§1・§2・§3: エクスポートで Tombstone 出力・再抽出ハッシュ不一致時の再確認要求・per-sample licenseInfo と dataOrigin を記録する', async () => {
    const writtenFiles: Record<string, string> = {};
    const session = makeSession('sess_r6_exp');

    const vKeyConfirm = buildVisualSampleKey('sess_r6_exp', 'ev_sess_r6_exp_pour', 17000);
    const vKeyExcluded = buildVisualSampleKey('sess_r6_exp', 'ev_sess_r6_exp_pour', 20000);
    const aKeyExcluded = buildAudioSampleKey('sess_r6_exp', 'ev_sess_r6_exp_grind');

    let ann = createEmptySessionTrainingAnnotations('sess_r6_exp');
    ann = upsertVisualAnnotation(ann, {
      sampleKey: vKeyConfirm,
      eventId: 'ev_sess_r6_exp_pour',
      timestampMs: 17000,
      candidateLabel: 'pouring',
      confirmedLabel: 'pouring',
      status: 'confirmed',
      occludedByHandOrKettle: false,
      excludeReason: null,
      imageSha256: 'a'.repeat(64),
      previewImagePath: null,
    });
    ann = upsertVisualAnnotation(ann, {
      sampleKey: vKeyExcluded,
      eventId: 'ev_sess_r6_exp_pour',
      timestampMs: 20000,
      candidateLabel: 'pouring',
      confirmedLabel: null,
      status: 'excluded',
      occludedByHandOrKettle: true,
      excludeReason: 'kettle_blocked',
    });
    ann = upsertAudioAnnotation(ann, {
      sampleKey: aKeyExcluded,
      eventId: 'ev_sess_r6_exp_grind',
      originalStartMs: 2000,
      originalEndMs: 8000,
      adjustedStartMs: 2000,
      adjustedEndMs: 8000,
      candidateLabel: 'electric_grinder',
      confirmedLabel: null,
      negativeCategory: null,
      status: 'deleted',
      excludeReason: 'bad_clip',
      deletedAtIso: '2026-12-19T10:03:00.000Z',
    });
    await saveSessionTrainingAnnotations(ann);

    const mockAdapter: MediaAnalysisAdapter = {
      extractSampledVideoFrames: jest.fn().mockResolvedValue({
        available: false,
        frames: [],
        reason: null,
      }),
      extractAudioSpectralFeatures: jest.fn().mockResolvedValue({
        available: false,
        audioTrackPresent: false,
        spectralFrames: [],
        sampleRateHz: 16000,
        durationMs: 60000,
        reason: null,
      }),
      classifyVisualStatesFromFrames: jest.fn(),
      classifyAudioWithModel: jest.fn(),
      cancelMediaExtraction: jest.fn(),
      cleanupSessionAnalysisTempFiles: jest.fn(),
      getTrainingExportsRootDirectory: async () => '/sandbox/exports',
      getVerificationBundlesRootDirectory: async () => '/sandbox/bundles',
      extractTrainingFrameWithRoi: async (
        _videoPath,
        timestampMs,
        outputDir,
        baseName,
      ) => ({
        framePath: `${outputDir}/${baseName}_full.jpg`,
        roiCropPath: `${outputDir}/${baseName}_roi.jpg`,
        timestampMs,
        actualPtsMs: timestampMs,
        width: 1920,
        height: 1080,
        roiWidth: 224,
        roiHeight: 224,
        orientation: 'landscape',
        roiSha256: `${timestampMs === 17000 ? 'b' : 'c'}${'b'.repeat(63)}`,
      }),
      extractTrainingAudioClipWav: async (
        _videoPath,
        startMs,
        endMs,
        outputDir,
        baseName,
      ) => ({
        audioTrackPresent: true,
        audioClipPath: `${outputDir}/${baseName}.wav`,
        sampleRateHz: 16000,
        durationMs: endMs - startMs,
        reason: null,
      }),
      writeTrainingDatasetFile: async (filePath, content) => {
        writtenFiles[filePath] = content;
        return filePath;
      },
      createZipArchive: async (_src, zipPath) => ({ zipPath, sizeBytes: 1234 }),
      shareLocalFile: async (filePath) => ({ shared: true, filePath }),
    };
    setMediaAnalysisAdapter(mockAdapter);

    const result = await exportConfirmedSessionsForTraining([session], {
      consentConfirmed: true,
      licenseType: 'self-captured-commercial-ok',
      ownerLabel: 'barista-test',
      dataOrigin: 'real_device_capture',
      adapter: mockAdapter,
    });

    const tombstoneKey = Object.keys(writtenFiles).find((k) =>
      k.endsWith('annotation_tombstones.jsonl'),
    );
    expect(tombstoneKey).toBeDefined();
    const tombstones = writtenFiles[tombstoneKey!]
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    expect(
      tombstones.some(
        (t) => t.sampleKey === vKeyExcluded && t.annotationStatus === 'excluded',
      ),
    ).toBe(true);
    expect(
      tombstones.some(
        (t) => t.sampleKey === aKeyExcluded && t.annotationStatus === 'deleted',
      ),
    ).toBe(true);

    const visKey = Object.keys(writtenFiles).find((k) =>
      k.endsWith('visual_frames.jsonl'),
    );
    expect(visKey).toBeDefined();
    const visRecords = writtenFiles[visKey!]
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const reextracted = visRecords.find((r) => r.sampleKey === vKeyConfirm);
    expect(reextracted).toBeDefined();
    expect(reextracted.reconfirmationRequired).toBe(true);
    expect(reextracted.annotationStatus).toBe('candidate');
    expect(reextracted.groundTruthConfirmed).toBe(false);
    expect(reextracted.confirmedImageSha256).toBe('a'.repeat(64));
    expect(reextracted.imageSha256).toBe('b'.repeat(64));
    expect(reextracted.dataOrigin).toBe('real_device_capture');
    expect(reextracted.licenseInfo.licenseType).toBe('self-captured-commercial-ok');
    expect(result.manifest.schemaVersion).toBe('2.1.0');
  });
});
