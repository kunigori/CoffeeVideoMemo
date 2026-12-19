import React from 'react';
import ReactTestRenderer, { act } from 'react-test-renderer';
import {
  BrewSession,
  createBrewSessionFromCapture,
  ProcessEvent,
} from '../src/domain/brewSession';
import { runPostCaptureAnalysisPipeline } from '../src/features/analysis/services/postCaptureAnalysisService';
import { exportConfirmedSessionsForTraining } from '../src/features/analysis/services/trainingDatasetExportService';
import {
  isEventSnapshotDrifted,
  resolveTrainingRoiSpec,
  VISUAL_STATE_PREPROCESSING_VERSION,
} from '../src/features/analysis/services/trainingSampleSpec';
import {
  buildDeviceVerificationPreflightSummary,
  exportSessionVerificationBundle,
} from '../src/features/analysis/services/verificationBundleExportService';
import { DeveloperAnnotationPanel } from '../src/features/settings/components/DeveloperAnnotationPanel';
import {
  MediaAnalysisAdapter,
  setMediaAnalysisAdapter,
} from '../src/platform/mediaAnalysisService';
import {
  createMemoryBrewSessionStorageAdapter,
  deleteBrewSession,
  readBrewSessionById,
  readSessionObservationsJson,
  saveBrewSession,
  saveSessionObservationsJson,
  setBrewSessionStorageAdapter,
} from '../src/repositories/brewSessionRepository';
import {
  buildVisualSampleKey,
  createEmptySessionTrainingAnnotations,
  createManualAudioSampleAnnotation,
  createManualVisualSampleAnnotation,
  loadAnnotationWorkspaceState,
  loadSessionTrainingAnnotations,
  saveAnnotationWorkspaceState,
  saveSessionTrainingAnnotations,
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

function makeMockAdapter(
  overrides?: Partial<MediaAnalysisAdapter>,
): MediaAnalysisAdapter {
  const writtenFiles: Record<string, string> = {};
  return {
    extractSampledVideoFrames: jest.fn(async () => ({
      available: true,
      frames: [
        { timestampMs: 1000, filePath: '/tmp/f1.jpg', width: 960, height: 540 },
        { timestampMs: 3000, filePath: '/tmp/f2.jpg', width: 960, height: 540 },
      ],
      firstFramePtsMs: 33,
      durationMs: 60000,
      reason: null,
    })),
    extractAudioSpectralFeatures: jest.fn(async () => ({
      available: true,
      audioTrackPresent: true,
      spectralFrames: [],
      sampleRateHz: 16000,
      durationMs: 60000,
      reason: null,
    })),
    classifyVisualStatesFromFrames: jest.fn(async () => ({
      status: 'model-not-bundled' as const,
      modelAvailable: false,
      modelVersion: null,
      modelProvenance: null,
      observations: [],
      attemptedCount: 0,
      failedCount: 0,
      reason: 'visual-state-model-not-bundled',
    })),
    classifyAudioWithModel: jest.fn(async () => ({
      status: 'model-not-bundled' as const,
      modelAvailable: false,
      modelVersion: null,
      modelProvenance: null,
      observations: [],
      attemptedCount: 0,
      failedCount: 0,
      reason: 'audio-event-model-not-bundled',
    })),
    cleanupSessionAnalysisTempFiles: jest.fn(async () => 4),
    getTrainingExportsRootDirectory: jest.fn(async () => '/docs/TrainingExports'),
    getVerificationBundlesRootDirectory: jest.fn(
      async () => '/docs/VerificationBundles',
    ),
    extractTrainingFrameWithRoi: jest.fn(
      async (_vp, tsMs, outDir, baseName) => ({
        timestampMs: tsMs,
        framePath: `${outDir}/${baseName}_full.jpg`,
        roiCropPath: `${outDir}/${baseName}_roi.jpg`,
        frameSha256: `fsha_${baseName}_${tsMs}`,
        roiSha256: `rsha_${baseName}_${tsMs}`,
        preprocessingVersion: VISUAL_STATE_PREPROCESSING_VERSION,
        width: 1920,
        height: 1080,
        roiWidth: 652,
        roiHeight: 691,
        orientation: 'landscape' as const,
      }),
    ),
    extractTrainingAudioClipWav: jest.fn(
      async (_vp, startMs, endMs, outDir, baseName) => ({
        audioTrackPresent: true,
        audioClipPath: `${outDir}/${baseName}.wav`,
        sampleRateHz: 16000,
        durationMs: endMs - startMs,
        reason: null,
      }),
    ),
    writeTrainingDatasetFile: jest.fn(async (p, c) => {
      writtenFiles[p] = c;
      return p;
    }),
    createZipArchive: jest.fn(async (_src, dst) => ({
      zipPath: dst,
      sizeBytes: 2048,
    })),
    copyConfirmedImageToExport: jest.fn(async (_src, dst, expectedSha) => ({
      copied: true,
      copiedPath: dst,
      sha256: expectedSha ?? 'verified_sha_123',
      reason: null,
    })),
    getBundledModelsStatus: jest.fn(async () => ({
      platform: 'ios',
      manifestPresent: true,
      models: [
        {
          modelName: 'mill_classifier',
          bundled: true,
          compatible: true,
          incompatibilityReason: null,
          provenance: {
            modelId: 'mill_classifier',
            modelVersion: 'mill_classifier.tflite@bundled',
            trainingRunId: null,
            modelSha256: '1510b00',
            labelSchemaVersion: null,
            preprocessingVersion: null,
            datasetVersion: null,
            trainedAtIso: null,
          },
        },
        {
          modelName: 'dripper_state_classifier',
          bundled: false,
          compatible: false,
          incompatibilityReason: 'not-bundled',
          provenance: null,
        },
      ],
    })),
    ...overrides,
  };
}

describe('Review 5 Autonomous Audit — Annotation, Unified ROI, Negative Sampling, 4-State Runtime & Provenance', () => {
  beforeEach(() => {
    setBrewSessionStorageAdapter(createMemoryBrewSessionStorageAdapter());
    setMediaAnalysisAdapter(makeMockAdapter());
  });

  afterEach(() => {
    setBrewSessionStorageAdapter(null);
    setMediaAnalysisAdapter(null);
  });

  it('removes 8-session cap via pagination, persists workspace state, and blocks unverified visual/audio confirms (§4)', async () => {
    const twelveSessions = Array.from({ length: 12 }, (_, idx) =>
      makeSession(`sess_page_${String(idx + 1).padStart(2, '0')}`),
    );

    await saveAnnotationWorkspaceState({
      selectedSessionId: 'sess_page_09',
      tab: 'visual',
      statusFilter: 'candidate',
      sessionPage: 1,
      samplePage: 0,
    });
    const restoredWs = await loadAnnotationWorkspaceState();
    expect(restoredWs?.selectedSessionId).toBe('sess_page_09');
    expect(restoredWs?.sessionPage).toBe(1);

    let renderer: ReactTestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = ReactTestRenderer.create(
        <DeveloperAnnotationPanel sessions={twelveSessions} />,
      );
      await Promise.resolve();
    });

    const collectText = (node: unknown): string => {
      if (typeof node === 'string' || typeof node === 'number') {
        return String(node);
      }
      if (Array.isArray(node)) {
        return node.map(collectText).join('');
      }
      if (node && typeof node === 'object' && 'children' in node) {
        return collectText((node as { children?: unknown }).children);
      }
      return '';
    };
    const textDump = collectText(renderer!.toJSON());
    // Page 2 (index 1) shows sessions 7..12, proving >8 sessions are accessible
    expect(textDump).toContain('全 12 セッション');
    expect(textDump).toContain('ss_page_09');
    expect(textDump).toContain('ss_page_12');

    // Attempt to confirm a visual sample whose ROI preview has NOT been extracted -> must remain candidate!
    const confirmBtn = renderer!.root.findAll(
      node =>
        node.props?.accessibilityRole === 'button' &&
        typeof node.props?.accessibilityLabel === 'string' &&
        node.props.accessibilityLabel.includes('注湯中 で確定'),
    )[0];
    expect(confirmBtn).toBeDefined();
    await act(async () => {
      confirmBtn.props.onPress();
      await Promise.resolve();
    });
    const afterBlockedConfirm = await loadSessionTrainingAnnotations('sess_page_09');
    expect(
      Object.values(afterBlockedConfirm.visualAnnotations).filter(
        v => v.status === 'confirmed',
      ).length,
    ).toBe(0);

    // Switch to audio tab: confirming BEFORE playing must also be blocked; playing then confirming succeeds
    const audioTabBtn = renderer!.root.find(
      node => node.props?.accessibilityLabel === '音声クリップタブ',
    );
    await act(async () => {
      audioTabBtn.props.onPress();
      await Promise.resolve();
    });

    const audioConfirmBtn = renderer!.root.findAll(
      node =>
        node.props?.accessibilityRole === 'button' &&
        typeof node.props?.accessibilityLabel === 'string' &&
        node.props.accessibilityLabel.includes('電動ミル で確定'),
    )[0];
    await act(async () => {
      audioConfirmBtn.props.onPress();
      await Promise.resolve();
    });
    const afterBlockedAudio = await loadSessionTrainingAnnotations('sess_page_09');
    expect(
      Object.values(afterBlockedAudio.audioAnnotations).filter(
        a => a.status === 'confirmed',
      ).length,
    ).toBe(0);

    // Tap ▶ 再生確認 then confirm -> succeeds!
    const playBtn = renderer!.root.findAll(
      node => node.props?.accessibilityLabel === '音声区間を再生',
    )[0];
    await act(async () => {
      playBtn.props.onPress();
      await Promise.resolve();
    });
    const audioConfirmBtnAfterPlay = renderer!.root.findAll(
      node =>
        node.props?.accessibilityRole === 'button' &&
        typeof node.props?.accessibilityLabel === 'string' &&
        node.props.accessibilityLabel.includes('電動ミル で確定'),
    )[0];
    await act(async () => {
      audioConfirmBtnAfterPlay.props.onPress();
      await Promise.resolve();
    });
    const afterVerifiedAudio = await loadSessionTrainingAnnotations('sess_page_09');
    expect(
      Object.values(afterVerifiedAudio.audioAnnotations).filter(
        a => a.status === 'confirmed' && a.confirmedLabel === 'electric_grinder',
      ).length,
    ).toBe(1);
  });

  it('unifies center-dripper ROI across all visual_state exports, reuses confirmed preview ROI image, and rejects full-frame fallback (§5)', async () => {
    expect(resolveTrainingRoiSpec('dripper_visual_state').roiZone).toBe(
      'center-dripper',
    );
    expect(resolveTrainingRoiSpec('equipment_mill').roiZone).toBe('left-mill');

    const sess = makeSession('sess_roi_unified');
    const grindEv = sess.processEvents![0]!;
    // First timestamp of grinding [2000..8000] = 3200ms
    const key = buildVisualSampleKey(sess.sessionId, grindEv.eventId, 3200);
    let ann = createEmptySessionTrainingAnnotations(sess.sessionId);
    ann = upsertVisualAnnotation(ann, {
      sampleKey: key,
      eventId: grindEv.eventId,
      sourceKind: 'process_event',
      timestampMs: 3200,
      candidateLabel: null,
      confirmedLabel: 'dry_paper',
      status: 'confirmed',
      occludedByHandOrKettle: false,
      excludeReason: null,
      previewImagePath: '/docs/TrainingExports/_annotation_previews/sess_roi_unified/prev_ok_roi.jpg',
      imageSha256: 'abc123sha',
      roiZone: 'center-dripper',
      eventSnapshot: {
        eventType: grindEv.eventType,
        startMs: grindEv.startMs,
        endMs: grindEv.endMs,
      },
    });
    await saveSessionTrainingAnnotations(ann);

    const copyMock = jest.fn(async (_src: string, dst: string, sha?: string | null) => ({
      copied: true,
      copiedPath: dst,
      sha256: sha ?? 'abc123sha',
      reason: null,
    }));
    const adapter = makeMockAdapter({
      copyConfirmedImageToExport: copyMock,
      // Simulate ROI crop failure on non-preview samples: must NOT fall back to full frame!
      extractTrainingFrameWithRoi: jest.fn(async (_vp, tsMs, outDir, baseName) => ({
        timestampMs: tsMs,
        framePath: `${outDir}/${baseName}_full.jpg`,
        roiCropPath: tsMs === 3200 ? `${outDir}/${baseName}_roi.jpg` : null,
        width: 1920,
        height: 1080,
        roiWidth: 0,
        roiHeight: 0,
        orientation: 'landscape' as const,
      })),
    });

    const exported = await exportConfirmedSessionsForTraining([sess], {
      consentConfirmed: true,
      adapter,
    });

    // Only the confirmed ROI preview sample succeeded; all roiCropPath=null samples were rejected!
    expect(exported.visualFrames.length).toBe(1);
    expect(exported.visualFrames[0]!.roiZone).toBe('center-dripper');
    expect(exported.visualFrames[0]!.reusedConfirmedPreviewImage).toBe(true);
    expect(exported.visualFrames[0]!.imageSha256).toBe('abc123sha');
    expect(exported.visualFrames[0]!.preprocessingVersion).toBe(
      VISUAL_STATE_PREPROCESSING_VERSION,
    );
    expect(copyMock).toHaveBeenCalledTimes(1);
    expect(
      exported.manifest.qualityReport.failedExtractions.some(
        f => f.reason === 'roi-crop-failed-no-fullframe-fallback',
      ),
    ).toBe(true);
  });

  it('invalidates stale annotations when underlying ProcessEvent changes or shifts (§4) and exports arbitrary manual/negative samples (§6)', async () => {
    const sess = makeSession('sess_drift_and_manual', [
      {
        eventId: 'ev_1',
        eventType: 'paper_rinse', // Changed from brew_pour -> paper_rinse!
        startMs: 20000,
        endMs: 24000,
        pourIndex: null,
        metrics: {},
        source: 'user_entered',
        confidence: null,
        evidenceIds: [],
        recognitionModelVersion: null,
        confirmationStatus: 'edited',
        revision: 2,
      },
    ]);

    expect(
      isEventSnapshotDrifted(
        { eventType: 'brew_pour', startMs: 20000, endMs: 24000 },
        sess.processEvents![0],
      ),
    ).toBe(true);

    // Save stale confirmed annotation under old eventType 'brew_pour' + manual negative samples
    let ann = createEmptySessionTrainingAnnotations(sess.sessionId);
    const staleKey = buildVisualSampleKey(sess.sessionId, 'ev_1', 21000);
    ann = upsertVisualAnnotation(ann, {
      sampleKey: staleKey,
      eventId: 'ev_1',
      sourceKind: 'process_event',
      timestampMs: 21000,
      candidateLabel: 'pouring',
      confirmedLabel: 'pouring',
      status: 'confirmed',
      occludedByHandOrKettle: false,
      excludeReason: null,
      eventSnapshot: { eventType: 'brew_pour', startMs: 20000, endMs: 24000 },
    });
    const manualVis = createManualVisualSampleAnnotation({
      sessionId: sess.sessionId,
      timestampMs: 500,
      candidateLabel: 'no_dripper',
      isHardNegative: true,
    });
    ann = upsertVisualAnnotation(ann, {
      ...manualVis,
      confirmedLabel: 'no_dripper',
      status: 'confirmed',
    });
    const manualAud = createManualAudioSampleAnnotation({
      sessionId: sess.sessionId,
      startMs: 30000,
      endMs: 36000,
      candidateLabel: 'ambient_noise',
      negativeCategory: 'exhaust_fan',
      overlappingClasses: ['ambient_noise', 'equipment_handling'],
      isHardNegative: true,
    });
    ann = {
      ...ann,
      audioAnnotations: {
        ...ann.audioAnnotations,
        [manualAud.sampleKey]: {
          ...manualAud,
          confirmedLabel: 'ambient_noise',
          status: 'confirmed',
          playbackVerified: true,
          updatedAtIso: new Date().toISOString(),
        },
      },
    };
    await saveSessionTrainingAnnotations(ann);

    const exported = await exportConfirmedSessionsForTraining([sess], {
      consentConfirmed: true,
      adapter: makeMockAdapter(),
    });

    // Stale event annotation was NOT misapplied as confirmed!
    const evFrame = exported.visualFrames.find(v => v.sampleKey === staleKey);
    expect(evFrame?.groundTruthConfirmed).toBe(false);
    expect(evFrame?.visualStateLabel).toBeNull();
    expect(
      exported.warnings.some(w => w.includes('工程変更により旧画像アノテーション')),
    ).toBe(true);

    // Manual negative visual & audio samples WERE exported cleanly!
    const manualVisOut = exported.visualFrames.find(
      v => v.sourceKind === 'manual_timestamp',
    );
    expect(manualVisOut?.visualStateLabel).toBe('no_dripper');
    expect(manualVisOut?.groundTruthConfirmed).toBe(true);
    expect(manualVisOut?.isHardNegative).toBe(true);

    const manualAudOut = exported.audioClips.find(
      a => a.sourceKind === 'manual_range',
    );
    expect(manualAudOut?.audioEventLabel).toBe('ambient_noise');
    expect(manualAudOut?.negativeCategory).toBe('exhaust_fan');
    expect(manualAudOut?.overlappingClasses).toEqual([
      'ambient_noise',
      'equipment_handling',
    ]);
    expect(manualAudOut?.isHardNegative).toBe(true);
  });

  it('distinguishes incompatible-model and inference-failed from empty inferred, and tracks full ModelProvenance (§9, §10)', async () => {
    const sessFail = makeSession('sess_runtime_fail');
    await saveBrewSession(sessFail);

    setMediaAnalysisAdapter(
      makeMockAdapter({
        classifyVisualStatesFromFrames: jest.fn(async () => ({
          status: 'inference-failed' as const,
          modelAvailable: true,
          modelVersion: 'dripper_state_classifier@run_bad',
          modelProvenance: null,
          observations: [],
          attemptedCount: 2,
          failedCount: 2,
          reason: 'all-frames-inference-failed',
        })),
        classifyAudioWithModel: jest.fn(async () => ({
          status: 'incompatible-model' as const,
          modelAvailable: false,
          modelVersion: 'coffee_audio_classifier@yamnet',
          modelProvenance: null,
          observations: [],
          attemptedCount: 0,
          failedCount: 0,
          reason: 'unsupported-audio-backbone:yamnet_end2end',
        })),
      }),
    );

    const failRes = await runPostCaptureAnalysisPipeline(sessFail);
    expect(failRes.status).toBe('partial');
    expect(failRes.session?.analysisMeta?.runtimeStatus?.visualState).toBe(
      'inference-failed',
    );
    expect(failRes.session?.analysisMeta?.runtimeStatus?.audioEvent).toBe(
      'incompatible-model',
    );
    expect(
      failRes.session?.analysisMeta?.completeness.missingComponents,
    ).toContain('all-frames-inference-failed');
    expect(
      failRes.session?.analysisMeta?.completeness.missingComponents,
    ).toContain('unsupported-audio-backbone:yamnet_end2end');

    // Now test full provenance propagation when both models succeed
    const sessOk = makeSession('sess_runtime_ok');
    await saveBrewSession(sessOk);
    const visProv = {
      modelId: 'dripper_state_classifier',
      modelVersion: 'dripper_state_classifier@20261219_vis',
      trainingRunId: '20261219_vis',
      modelSha256: 'deadbeef01',
      labelSchemaVersion: 'dripper-visual-state-9cls-v1',
      preprocessingVersion: VISUAL_STATE_PREPROCESSING_VERSION,
      datasetVersion: 'kitchen-v1',
      trainedAtIso: '2026-12-19T00:00:00Z',
    };
    setMediaAnalysisAdapter(
      makeMockAdapter({
        classifyVisualStatesFromFrames: jest.fn(async () => ({
          status: 'inferred' as const,
          modelAvailable: true,
          modelVersion: visProv.modelVersion,
          modelProvenance: visProv,
          observations: [],
          attemptedCount: 2,
          failedCount: 0,
          reason: null,
        })),
      }),
    );

    const okRes = await runPostCaptureAnalysisPipeline(sessOk);
    expect(okRes.session?.analysisMeta?.modelProvenance?.visualState?.modelSha256).toBe(
      'deadbeef01',
    );
    const savedObs = await readSessionObservationsJson(sessOk.sessionId);
    expect(savedObs?.modelProvenance?.visualState?.trainingRunId).toBe(
      '20261219_vis',
    );

    const bundle = await exportSessionVerificationBundle(okRes.session!, {
      createZip: true,
    });
    expect(bundle.report.modelProvenance?.visualState?.modelSha256).toBe(
      'deadbeef01',
    );
    expect(bundle.report.syncInfo?.syncPrecision).toBe('pts_aligned');
  });

  it('cleans up all aux files & analysis temp files on deleteBrewSession and builds 12-item preflight summary (§13, §15)', async () => {
    const cleanupMock = jest.fn(async () => 7);
    const adapter = makeMockAdapter({
      cleanupSessionAnalysisTempFiles: cleanupMock,
    });
    setMediaAnalysisAdapter(adapter);

    const s1 = makeSession('sess_del_1');
    const s2 = makeSession('sess_concurrent_2');
    await saveBrewSession(s1);
    await saveBrewSession(s2);
    await saveSessionObservationsJson(s1.sessionId, {
      schemaVersion: '1.0.0',
      sessionId: s1.sessionId,
      generatedAtIso: new Date().toISOString(),
      audioStatus: 'available',
      equipmentObservations: [],
      visualStateObservations: [],
      audioObservations: [],
      ocrObservations: [],
    });

    // Run parallel analyses on 2 sessions without cross-contamination
    const [r1, r2] = await Promise.all([
      runPostCaptureAnalysisPipeline(s1),
      runPostCaptureAnalysisPipeline(s2),
    ]);
    expect(r1.session?.sessionId).toBe(s1.sessionId);
    expect(r2.session?.sessionId).toBe(s2.sessionId);

    // Delete s1 -> cleans up session.json, observations.json, and calls native temp cleanup
    await deleteBrewSession(s1.sessionId);
    expect(await readBrewSessionById(s1.sessionId)).toBeNull();
    expect(await readSessionObservationsJson(s1.sessionId)).toBeNull();
    expect(cleanupMock).toHaveBeenCalledWith(s1.sessionId);
    // s2 remains intact
    expect((await readBrewSessionById(s2.sessionId))?.sessionId).toBe(
      s2.sessionId,
    );

    const preflight = buildDeviceVerificationPreflightSummary({
      cameraFormatLabel: '3840x2160 @ 30fps',
      recordAudioEnabled: true,
      aeLockState: 'locked',
      scaleConnectionState: 'connected',
      storageBackend: 'native-documents-json',
      availableStorageLabel: '18.4 GB',
      equipmentModelReadiness: 'ready',
      bundledModels: await adapter.getBundledModelsStatus!(),
      latestSession: r2.session,
    });
    expect(preflight.appVersion).toBe('0.0.1');
    expect(preflight.aiModelsSummary).toContain('mill:OK');
    expect(preflight.aiModelsSummary).toContain('dripper_state:未配置');
    expect(preflight.syncInfoLabel).toContain('pts_aligned');
  });
});
