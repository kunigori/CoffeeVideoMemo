import {
  AnalysisDataCompleteness,
  BrewSession,
  PostCaptureAnalysisStatus,
  SessionAnalysisMeta,
} from '../../../domain/brewSession';
import {
  applyPostCaptureReanalysis,
  MULTIMODAL_ENGINE_VERSION,
} from '../../../domain/multimodalTimelineEngine';
import {
  createInitialPourStateMachineState,
  finalizePourStateMachine,
  ImmersionIntervalRecord,
  PourIntervalRecord,
  PurposeWeighingRecord,
  RinseIntervalRecord,
  stepPourStateMachine,
  UnclassifiedWeightChangeRecord,
} from '../../../domain/pourStateMachine';
import {
  AudioEventObservation,
  EquipmentObservation,
  OBSERVATIONS_SCHEMA_VERSION,
  SessionObservationsBundle,
  UnclassifiedWeightObservation,
  VisualStateObservation,
} from '../../../domain/recognitionObservations';
import type {
  TelemetryRecord,
  VideoSyncedScaleSample,
} from '../../../domain/timemoreScaleProtocol';
import {
  classifyAudioEventsFromSpectralFrames,
  getMediaAnalysisAdapter,
  verifyTimelineSynchronization,
} from '../../../platform/mediaAnalysisService';
import {
  patchBrewSession,
  readBrewSessionById,
  readSessionTelemetryJsonl,
  saveSessionAnalysisJobJson,
  saveSessionObservationsJson,
} from '../../../repositories/brewSessionRepository';
import { logDiagnostic } from '../../../shared/diagnostics/diagnosticLogger';
import {
  checkPatternAEquipmentModels,
  runPatternAEquipmentInference,
} from '../../camera/services/equipmentInferenceService';

/**
 * 撮影後オンデバイスAI解析パイプライン（第2回レビュー §2）
 *
 * 接続する12ステップ:
 * 1. 元動画参照の確認 -> 2. 動画フレーム取得 -> 3. 音声トラック取得
 * -> 4. 画像状態認識・器具確認 -> 5. 音響イベント認識 -> 6. 観測データ生成
 * -> 7. observations.json 保存 -> 8. BLEテレメトリ統合 -> 9. 工程イベント生成
 * -> 10. 集計値再計算 -> 11. 最新セッションへの安全マージ保存 -> 12. MEDIA/RECORD反映
 *
 * 厳格ルール:
 * - 未実装・未配置モデルについてダミー観測結果を一切生成しない。
 * - 解析失敗・中断時も元動画と既存セッションを破壊せず、進捗・失敗理由・再試行・再起動後再開を管理する。
 * - 保存・解析中にユーザーが編集した最新セッションを `patchBrewSession` で確実に保護する。
 */

export const POST_CAPTURE_ANALYSIS_VERSION =
  `post-capture-pipeline-v1.0.0+${MULTIMODAL_ENGINE_VERSION}` as const;

export interface PostCaptureAnalysisProgress {
  readonly sessionId: string;
  readonly status: PostCaptureAnalysisStatus;
  readonly step: string;
  readonly progress: number;
  readonly errorMessage: string | null;
}

export interface PersistedAnalysisJobRecord {
  readonly jobId: string;
  readonly sessionId: string;
  readonly status: PostCaptureAnalysisStatus;
  readonly step: string | null;
  readonly progress: number;
  readonly attemptCount: number;
  readonly startedAtIso: string;
  readonly updatedAtIso: string;
  readonly completedAtIso: string | null;
  readonly errorMessage: string | null;
}

export interface PostCaptureAnalysisOptions {
  readonly telemetryRecords?: readonly TelemetryRecord[];
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: PostCaptureAnalysisProgress) => void;
  readonly onSessionUpdated?: (session: BrewSession) => void;
}

export interface PostCaptureAnalysisResult {
  readonly session: BrewSession;
  readonly observations: SessionObservationsBundle | null;
  readonly observationsSaved: boolean;
  readonly status: PostCaptureAnalysisStatus;
  readonly errorMessage: string | null;
}

const activeAnalysisJobs = new Map<string, AbortController>();

export function cancelPostCaptureAnalysis(sessionId: string): void {
  const ctrl = activeAnalysisJobs.get(sessionId);
  if (ctrl) {
    ctrl.abort();
    activeAnalysisJobs.delete(sessionId);
  }
}

export function isSessionAnalysisResumable(session: BrewSession): boolean {
  const status = session.analysisMeta?.status;
  return (
    status === 'queued' ||
    status === 'interrupted' ||
    status === 'extracting_media' ||
    status === 'analyzing_visual' ||
    status === 'analyzing_audio' ||
    status === 'fusing_timeline' ||
    status === 'saving_results'
  );
}

function reconstructScaleStateFromTelemetry(
  session: BrewSession,
  telemetryRecords: readonly TelemetryRecord[],
): {
  readonly scaleSamples: VideoSyncedScaleSample[];
  readonly pourIntervals: readonly PourIntervalRecord[];
  readonly rinsePours: readonly RinseIntervalRecord[];
  readonly immersions: readonly ImmersionIntervalRecord[];
  readonly purposeWeighings: readonly PurposeWeighingRecord[];
  readonly unclassifiedWeightChanges: readonly UnclassifiedWeightChangeRecord[];
} {
  if (telemetryRecords.length === 0) {
    // telemetry.jsonl が無い場合は既存の session.processEvents からのみ再構成（不明重量を勝手に抽出化しない）
    const existingEvents = (session.processEvents ?? []).filter(
      ev => !ev.deletedByUser,
    );
    const pourIntervals: PourIntervalRecord[] = existingEvents
      .filter(ev => ev.eventType === 'bloom_pour' || ev.eventType === 'brew_pour')
      .map((ev, idx) => ({
        pourIndex: ev.pourIndex ?? idx + 1,
        startMs: ev.startMs,
        endMs: ev.endMs,
        startWeightGrams: ev.metrics.startWeightGrams ?? 0,
        endWeightGrams: ev.metrics.endWeightGrams ?? null,
        pouredGrams: ev.metrics.deltaWeightGrams ?? 0,
        isBloom: ev.eventType === 'bloom_pour',
      }));
    const rinsePours: RinseIntervalRecord[] = existingEvents
      .filter(ev => ev.eventType === 'paper_rinse')
      .map(ev => ({
        startMs: ev.startMs,
        endMs: ev.endMs,
        startWeightGrams: ev.metrics.startWeightGrams ?? 0,
        endWeightGrams: ev.metrics.endWeightGrams ?? null,
        rinsedGrams: ev.metrics.deltaWeightGrams ?? 0,
      }));
    const unclassifiedWeightChanges: UnclassifiedWeightChangeRecord[] =
      existingEvents
        .filter(
          ev =>
            ev.eventType === 'unknown' &&
            typeof ev.metrics.deltaWeightGrams === 'number' &&
            ev.metrics.deltaWeightGrams > 0,
        )
        .map(ev => ({
          startMs: ev.startMs,
          endMs: ev.endMs,
          startWeightGrams: ev.metrics.startWeightGrams ?? 0,
          endWeightGrams: ev.metrics.endWeightGrams ?? null,
          deltaWeightGrams: ev.metrics.deltaWeightGrams ?? 0,
          peakFlowRateGramsPerSec: ev.metrics.maxFlowRateGramsPerSec ?? 0,
          isStableAtEnd: null,
        }));

    return {
      scaleSamples: session.weightSamples.map((w, idx) => ({
        timestampMs: w.t,
        weight: w.g,
        flowRate: session.flowSamples[idx]?.r ?? 0,
        weighingPurpose: 'unknown' as const,
      })),
      pourIntervals,
      rinsePours,
      immersions: [],
      purposeWeighings: [],
      unclassifiedWeightChanges,
    };
  }

  let machine = createInitialPourStateMachineState();
  const samples: VideoSyncedScaleSample[] = [];
  let maxOffsetMs = 0;

  for (const rec of telemetryRecords) {
    if (rec.kind === 'weight_sample' && rec.videoOffsetMs !== null) {
      const flow =
        rec.computedFlowRateGramsPerSec ??
        rec.deviceFlowRateGramsPerSec ??
        0;
      samples.push({
        timestampMs: rec.videoOffsetMs,
        weight: rec.weightGrams,
        flowRate: flow,
        receivedAtMonotonicMs: rec.receivedAtMonotonicMs,
        receivedAtEpochMs: rec.receivedAtEpochMs,
        isStable: rec.isStable,
        batteryPercent: rec.batteryPercent,
        zeroOffsetGrams: rec.zeroOffsetGrams,
        weighingPurpose: rec.weighingPurpose,
        purposeClassification: rec.purposeClassification,
      });
      machine = stepPourStateMachine(machine, {
        timestampMs: rec.videoOffsetMs,
        weightGrams: rec.weightGrams,
        flowRateGramsPerSec: flow,
        isStable: rec.isStable,
        weighingPurpose: rec.weighingPurpose,
      });
      maxOffsetMs = Math.max(maxOffsetMs, rec.videoOffsetMs);
    } else if (rec.kind === 'tare_ack' && rec.videoOffsetMs !== null) {
      machine = stepPourStateMachine(machine, {
        timestampMs: rec.videoOffsetMs,
        weightGrams: 0,
        flowRateGramsPerSec: 0,
        isTare: true,
      });
      maxOffsetMs = Math.max(maxOffsetMs, rec.videoOffsetMs);
    }
  }

  const finalized = finalizePourStateMachine(
    machine,
    Math.max(maxOffsetMs, session.video.durationMs),
  );

  return {
    scaleSamples: samples,
    pourIntervals: finalized.pours,
    rinsePours: finalized.rinsePours,
    immersions: finalized.immersions,
    purposeWeighings: finalized.purposeWeighings,
    unclassifiedWeightChanges: finalized.unclassifiedWeightChanges,
  };
}

function checkAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const err = new Error('撮影後解析が中断されました。');
    err.name = 'AbortError';
    throw err;
  }
}

/**
 * 撮影後オンデバイスAI解析パイプラインを実行し、observations.json および最新 BrewSession を更新する。
 */
export async function runPostCaptureAnalysisPipeline(
  initialSession: BrewSession,
  options?: PostCaptureAnalysisOptions,
): Promise<PostCaptureAnalysisResult> {
  const sessionId = initialSession.sessionId;
  const internalController = new AbortController();
  const externalSignal = options?.signal;
  if (externalSignal) {
    if (externalSignal.aborted) {
      internalController.abort();
    } else {
      externalSignal.addEventListener(
        'abort',
        () => internalController.abort(),
        { once: true },
      );
    }
  }
  activeAnalysisJobs.set(sessionId, internalController);

  const startedAtIso = new Date().toISOString();
  const previousAttempts = initialSession.analysisMeta?.attemptCount ?? 0;
  const attemptCount = previousAttempts + 1;
  const jobId = `job_${sessionId}_${attemptCount}`;

  const reportStage = async (
    status: PostCaptureAnalysisStatus,
    step: string,
    progress: number,
    errorMessage: string | null = null,
  ) => {
    const updatedAtIso = new Date().toISOString();
    options?.onProgress?.({
      sessionId,
      status,
      step,
      progress,
      errorMessage,
    });
    const jobRecord: PersistedAnalysisJobRecord = {
      jobId,
      sessionId,
      status,
      step,
      progress,
      attemptCount,
      startedAtIso,
      updatedAtIso,
      completedAtIso:
        status === 'completed' || status === 'partial' ? updatedAtIso : null,
      errorMessage,
    };
    await saveSessionAnalysisJobJson(sessionId, jobRecord).catch(() => {});
  };

  try {
    await reportStage('queued', '解析ジョブを準備しています', 0.05);
    await patchBrewSession(
      sessionId,
      latest => ({
        ...latest,
        analysisMeta: {
          analysisVersion: POST_CAPTURE_ANALYSIS_VERSION,
          status: 'extracting_media',
          step: '動画フレーム・音声トラックを確認中',
          progress: 0.1,
          attemptCount,
          startedAtIso,
          updatedAtIso: new Date().toISOString(),
          completedAtIso: null,
          errorMessage: null,
          completeness: latest.analysisMeta?.completeness ?? {
            videoFramesExtracted: false,
            audioTrackExtracted: false,
            visualStateModelAvailable: false,
            audioModelAvailable: false,
            bleTelemetryAvailable: latest.weightSamples.length > 0,
            syncVerified: false,
            hasUnknownPourVolume: false,
            missingComponents: [],
          },
        },
      }),
      initialSession,
    ).then(s => options?.onSessionUpdated?.(s));

    checkAborted(internalController.signal);

    // ステップ 1-3: 最新セッションから元動画パスを取得し、フレーム抽出 & 音声特徴抽出
    const latestBeforeExtract =
      (await readBrewSessionById(sessionId)) ?? initialSession;
    const videoPath = latestBeforeExtract.video.localPath;
    const adapter = getMediaAnalysisAdapter();

    await reportStage('extracting_media', '動画フレームと音声を取得中', 0.2);

    const frameExtraction = await adapter
      .extractSampledVideoFrames(videoPath, sessionId, {
        intervalMs: 2000,
        maxFrames: 60,
      })
      .catch(err => ({
        available: false,
        frames: [] as const,
        firstFramePtsMs: null,
        durationMs: null,
        reason:
          err instanceof Error
            ? err.message
            : 'video-frame-extraction-failed',
      }));

    checkAborted(internalController.signal);

    const audioRecorded =
      latestBeforeExtract.recordingSync?.audioRecorded ?? true;
    const audioExtraction = !audioRecorded
      ? {
          available: false,
          spectralFrames: [] as const,
          sampleRateHz: null,
          durationMs: null,
          reason:
            latestBeforeExtract.recordingSync?.audioUnavailableReason ??
            'audio-not-recorded',
        }
      : await adapter
          .extractAudioSpectralFeatures(videoPath, sessionId, {
            windowMs: 500,
          })
          .catch(err => ({
            available: false,
            spectralFrames: [] as const,
            sampleRateHz: null,
            durationMs: null,
            reason:
              err instanceof Error
                ? err.message
                : 'audio-extraction-failed',
          }));

    checkAborted(internalController.signal);

    // ステップ 4: 器具確認 + 画像状態認識（未配置モデルについてダミー生成しない）
    await reportStage('analyzing_visual', '映像から器具・状態を解析中', 0.4);
    const equipModelStatus = await checkPatternAEquipmentModels().catch(() => null);
    const equipmentObservations: EquipmentObservation[] = [];

    if (
      frameExtraction.available &&
      frameExtraction.frames.length > 0 &&
      equipModelStatus &&
      (equipModelStatus.millModelBundled || equipModelStatus.dripperModelBundled)
    ) {
      const sampleFrame = frameExtraction.frames[0];
      if (sampleFrame) {
        const inferred = await runPatternAEquipmentInference(
          sampleFrame.filePath,
        ).catch(() => null);
        if (inferred && inferred.readiness === 'inferred') {
          equipmentObservations.push(
            {
              observationId: `obs_eq_mill_${sampleFrame.timestampMs}`,
              timestampMs: sampleFrame.timestampMs,
              zone: 'left-mill',
              presence:
                inferred.resolvedMillName !== null
                  ? 'present'
                  : inferred.millLabel === 'none_or_other'
                    ? 'absent'
                    : 'unknown',
              modelLabel: inferred.millLabel,
              displayName: inferred.resolvedMillName,
              confidence: inferred.millConfidence,
              modelVersion: inferred.millModelFile,
            },
            {
              observationId: `obs_eq_dripper_${sampleFrame.timestampMs}`,
              timestampMs: sampleFrame.timestampMs,
              zone: 'center-dripper',
              presence:
                inferred.resolvedDripperName !== null
                  ? 'present'
                  : inferred.dripperLabel === 'none_or_other'
                    ? 'absent'
                    : 'unknown',
              modelLabel: inferred.dripperLabel,
              displayName: inferred.resolvedDripperName,
              confidence: inferred.dripperConfidence,
              modelVersion: inferred.dripperModelFile,
            },
          );
        }
      }
    }

    const visualStateRes = await adapter
      .classifyVisualStatesFromFrames(frameExtraction.frames)
      .catch(err => ({
        modelAvailable: false,
        modelVersion: null,
        observations: [] as readonly VisualStateObservation[],
        reason:
          err instanceof Error
            ? err.message
            : 'visual-state-inference-failed',
      }));

    checkAborted(internalController.signal);

    // ステップ 5: 音響イベント認識（音声取得時のみスペクトル分類/モデル実行、ダミー禁止）
    await reportStage('analyzing_audio', '音響イベントを解析中', 0.6);
    let audioObservations: readonly AudioEventObservation[] = [];
    let audioModelAvailable = false;

    if (audioExtraction.available && audioExtraction.spectralFrames.length > 0) {
      if (adapter.classifyAudioWithModel) {
        const modelRes = await adapter
          .classifyAudioWithModel(audioExtraction.spectralFrames)
          .catch(() => null);
        if (modelRes && modelRes.modelAvailable) {
          audioModelAvailable = true;
          audioObservations = modelRes.observations;
        }
      }
      if (!audioModelAvailable) {
        audioObservations = classifyAudioEventsFromSpectralFrames(
          audioExtraction.spectralFrames,
        );
      }
    }

    checkAborted(internalController.signal);

    // ステップ 6-8: BLEテレメトリ読込・時刻同期検証・observations.json 生成・保存
    await reportStage('fusing_timeline', 'BLE・映像・音響を統合中', 0.78);
    const telemetryRecords =
      options?.telemetryRecords && options.telemetryRecords.length > 0
        ? options.telemetryRecords
        : await readSessionTelemetryJsonl(sessionId);

    const reconstructed = reconstructScaleStateFromTelemetry(
      latestBeforeExtract,
      telemetryRecords,
    );

    const effectiveVideoDurationMs =
      frameExtraction.durationMs && frameExtraction.durationMs > 0
        ? frameExtraction.durationMs
        : latestBeforeExtract.video.durationMs;

    const syncVerification = verifyTimelineSynchronization({
      recordingSync: latestBeforeExtract.recordingSync,
      videoDurationMs: effectiveVideoDurationMs,
      firstFramePtsMs: frameExtraction.firstFramePtsMs,
      bleSamples: reconstructed.scaleSamples,
      audioDurationMs: audioExtraction.durationMs,
    });

    const unclassifiedWeightObservations: UnclassifiedWeightObservation[] =
      reconstructed.unclassifiedWeightChanges.map((u, idx) => ({
        observationId: `obs_unclassified_weight_${idx + 1}_${u.startMs}`,
        startMs: u.startMs,
        endMs: u.endMs,
        startWeightGrams: u.startWeightGrams,
        endWeightGrams: u.endWeightGrams,
        deltaWeightGrams: u.deltaWeightGrams,
        peakFlowRateGramsPerSec: u.peakFlowRateGramsPerSec,
        isStableAtEnd: u.isStableAtEnd,
      }));

    const observationsBundle: SessionObservationsBundle = {
      schemaVersion: OBSERVATIONS_SCHEMA_VERSION,
      sessionId,
      generatedAtIso: new Date().toISOString(),
      audioStatus: audioExtraction.available ? 'available' : 'unavailable',
      audioUnavailableReason: audioExtraction.available
        ? null
        : (audioExtraction.reason ?? 'audio-unavailable'),
      modelAvailability: {
        equipmentMillBundled: Boolean(equipModelStatus?.millModelBundled),
        equipmentDripperBundled: Boolean(equipModelStatus?.dripperModelBundled),
        visualStateModelBundled: visualStateRes.modelAvailable,
        audioClassifierBundled: audioModelAvailable,
        audioExtractorAvailable: audioExtraction.available,
        videoFrameExtractorAvailable: frameExtraction.available,
      },
      equipmentObservations,
      visualStateObservations: visualStateRes.observations,
      audioObservations,
      ocrObservations:
        latestBeforeExtract.beanSnapshot &&
        latestBeforeExtract.beanSnapshot.rawOcrLines.length > 0
          ? [
              {
                observationId: `obs_ocr_initial_${latestBeforeExtract.sessionId}`,
                timestampMs: 0,
                rawLines: latestBeforeExtract.beanSnapshot.rawOcrLines,
                matchedCatalogId: latestBeforeExtract.beans.catalogId,
                confidence: latestBeforeExtract.beans.ocrConfidence,
                engine: 'pre-capture-ocr',
              },
            ]
          : [],
      unclassifiedWeightObservations,
    };

    let observationsSaved = false;
    try {
      await saveSessionObservationsJson(sessionId, observationsBundle);
      observationsSaved = true;
    } catch (obsErr) {
      logDiagnostic({
        category: 'session',
        level: 'warn',
        code: 'analysis/observations-save-failed',
        message:
          obsErr instanceof Error
            ? obsErr.message
            : 'observations.json の保存に失敗しました。',
      });
    }

    checkAborted(internalController.signal);

    // ステップ 9-12: マルチモーダル統合・集計再計算・最新セッションへの安全マージ保存
    await reportStage('saving_results', '解析結果をセッションへ反映中', 0.9);

    const missingComponents: string[] = [];
    if (!frameExtraction.available) {
      missingComponents.push(
        frameExtraction.reason ?? 'video_frames_unavailable',
      );
    }
    if (!visualStateRes.modelAvailable) {
      missingComponents.push(
        visualStateRes.reason ?? 'visual_state_model_not_bundled',
      );
    }
    if (!audioExtraction.available) {
      missingComponents.push(audioExtraction.reason ?? 'audio_unavailable');
    } else if (!audioModelAvailable) {
      missingComponents.push('audio_tflite_model_not_bundled');
    }
    if (reconstructed.scaleSamples.length === 0) {
      missingComponents.push('ble_telemetry_empty');
    }
    if (!observationsSaved) {
      missingComponents.push('observations_json_save_failed');
    }
    if (syncVerification.driftWarning) {
      missingComponents.push('timeline_sync_warning');
    }

    const finalStatus: PostCaptureAnalysisStatus =
      missingComponents.length === 0 ? 'completed' : 'partial';
    const completedAtIso = new Date().toISOString();

    const updatedSession = await patchBrewSession(
      sessionId,
      latest => {
        const completeness: AnalysisDataCompleteness = {
          videoFramesExtracted: frameExtraction.available,
          audioTrackExtracted: audioExtraction.available,
          visualStateModelAvailable: visualStateRes.modelAvailable,
          audioModelAvailable,
          bleTelemetryAvailable: reconstructed.scaleSamples.length > 0,
          syncVerified: syncVerification.syncVerified,
          hasUnknownPourVolume:
            latest.analysisMeta?.completeness.hasUnknownPourVolume ?? false,
          missingComponents,
        };

        const analysisMeta: SessionAnalysisMeta = {
          analysisVersion: POST_CAPTURE_ANALYSIS_VERSION,
          status: finalStatus,
          step:
            finalStatus === 'completed'
              ? 'オンデバイス解析完了'
              : 'オンデバイス解析完了（一部モデル/素材未取得）',
          progress: 1,
          attemptCount,
          startedAtIso,
          updatedAtIso: completedAtIso,
          completedAtIso,
          errorMessage: syncVerification.driftWarning,
          completeness,
        };

        const { session: reanalyzed } = applyPostCaptureReanalysis(latest, {
          observations: observationsBundle,
          scaleConnected:
            latest.telemetryMeta?.scaleConnected ??
            reconstructed.scaleSamples.length > 0,
          scaleSamples: reconstructed.scaleSamples,
          pourIntervals: reconstructed.pourIntervals,
          rinsePours: reconstructed.rinsePours,
          immersions: reconstructed.immersions,
          purposeWeighings: reconstructed.purposeWeighings,
          unclassifiedWeightChanges: reconstructed.unclassifiedWeightChanges,
          dataGaps: latest.telemetryMeta?.dataGaps ?? [],
          recordingDurationMs: effectiveVideoDurationMs,
          scope: 'full',
          analysisMeta,
        });

        return {
          ...reanalyzed,
          recordingSync: latest.recordingSync
            ? {
                ...latest.recordingSync,
                videoFirstFramePtsMs: syncVerification.videoFirstFramePtsMs,
                syncPrecision: syncVerification.syncPrecision,
              }
            : undefined,
          persistenceState: {
            video:
              latest.persistenceState?.video ??
              (latest.video.storageStatus === 'persisted'
                ? 'persisted'
                : 'temporary'),
            metadata: 'saved',
            telemetry: latest.persistenceState?.telemetry ?? 'flushed',
            observations: observationsSaved ? 'saved' : 'failed',
          },
        };
      },
      initialSession,
    );

    await reportStage(
      finalStatus,
      finalStatus === 'completed'
        ? '解析完了'
        : '解析完了（未配置モデルあり・ダミー未生成）',
      1,
      syncVerification.driftWarning,
    );
    options?.onSessionUpdated?.(updatedSession);

    return {
      session: updatedSession,
      observations: observationsBundle,
      observationsSaved,
      status: finalStatus,
      errorMessage: syncVerification.driftWarning,
    };
  } catch (err) {
    const isAborted = err instanceof Error && err.name === 'AbortError';
    const failStatus: PostCaptureAnalysisStatus = isAborted
      ? 'interrupted'
      : 'failed';
    const errMsg =
      err instanceof Error ? err.message : '撮影後解析でエラーが発生しました。';

    logDiagnostic({
      category: 'session',
      level: isAborted ? 'warn' : 'error',
      code: isAborted ? 'analysis/interrupted' : 'analysis/failed',
      message: `セッション (${sessionId}) の撮影後解析が${isAborted ? '中断' : '失敗'}しました: ${errMsg}`,
    });

    await reportStage(
      failStatus,
      isAborted ? '解析中断（再試行可能）' : '解析失敗（再試行可能）',
      0,
      errMsg,
    );

    const failedSession = await patchBrewSession(
      sessionId,
      latest => ({
        ...latest,
        analysisMeta: {
          analysisVersion: POST_CAPTURE_ANALYSIS_VERSION,
          status: failStatus,
          step: isAborted ? '解析中断' : '解析失敗',
          progress: 0,
          attemptCount,
          startedAtIso,
          updatedAtIso: new Date().toISOString(),
          completedAtIso: null,
          errorMessage: errMsg,
          completeness: latest.analysisMeta?.completeness ?? {
            videoFramesExtracted: false,
            audioTrackExtracted: false,
            visualStateModelAvailable: false,
            audioModelAvailable: false,
            bleTelemetryAvailable: latest.weightSamples.length > 0,
            syncVerified: false,
            hasUnknownPourVolume: false,
            missingComponents: ['analysis_failed'],
          },
        },
      }),
      initialSession,
    ).catch(() => initialSession);

    options?.onSessionUpdated?.(failedSession);

    return {
      session: failedSession,
      observations: null,
      observationsSaved: false,
      status: failStatus,
      errorMessage: errMsg,
    };
  } finally {
    if (activeAnalysisJobs.get(sessionId) === internalController) {
      activeAnalysisJobs.delete(sessionId);
    }
  }
}

/**
 * アプリ再起動時に、中断または待機中だった撮影後解析ジョブを検出して安全に再開する（第2回レビュー §2）。
 */
export async function resumeIncompletePostCaptureAnalyses(
  sessions: readonly BrewSession[],
  callbacks?: {
    readonly onSessionUpdated?: (session: BrewSession) => void;
    readonly onProgress?: (progress: PostCaptureAnalysisProgress) => void;
  },
): Promise<number> {
  const resumable = sessions.filter(isSessionAnalysisResumable);
  let resumedCount = 0;
  for (const session of resumable) {
    if (activeAnalysisJobs.has(session.sessionId)) {
      continue;
    }
    resumedCount += 1;
    await runPostCaptureAnalysisPipeline(session, {
      onSessionUpdated: callbacks?.onSessionUpdated,
      onProgress: callbacks?.onProgress,
    });
  }
  return resumedCount;
}
