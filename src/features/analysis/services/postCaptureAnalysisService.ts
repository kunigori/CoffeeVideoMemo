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
  InferenceRuntimeStatus,
  ModelProvenanceRecord,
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
  DEFAULT_ADAPTIVE_MAX_FRAMES,
  getMediaAnalysisAdapter,
  SPECTRAL_AUDIO_HEURISTIC_VERSION,
  verifyTimelineSynchronization,
} from '../../../platform/mediaAnalysisService';
import { PLACEMENT_GUIDE_ZONES } from '../../camera/constants';
import {
  BrewSessionPersistenceError,
  patchBrewSession,
  readBrewSessionById,
  readSessionAnalysisJobJson,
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
 * 撮影後オンデバイスAI解析パイプライン（第2回レビュー §2 / 第3回レビュー §1・§2・§5）
 *
 * 接続する12ステップ:
 * 1. 元動画参照の確認 -> 2. 動画フレーム取得（適応間隔・長時間対応） -> 3. 音声トラック取得
 * -> 4. 画像状態認識・器具確認 -> 5. 音響イベント認識 -> 6. 観測データ生成
 * -> 7. observations.json 保存 -> 8. BLEテレメトリ統合 -> 9. 工程イベント生成
 * -> 10. 集計値再計算 -> 11. 最新セッションへの安全マージ保存 -> 12. MEDIA/RECORD反映
 *
 * 競合・障害保護（第3回レビュー §5）:
 * - 同一 sessionId に対する重複解析を排他制御（reuse / restart）
 * - 解析中にユーザーがセッションを削除した場合、絶対に復活させず安全終了する
 * - analysis_job.json の永続化失敗を握りつぶさず `recoverable: false` / `jobPersistenceError` へ反映
 * - 抽出フレーム一時ファイルは成功・失敗・中断のいずれでも `finally` で確実に削除
 * - 未配置モデルについてダミー観測結果を一切生成しない
 */

export const POST_CAPTURE_ANALYSIS_VERSION =
  `post-capture-pipeline-v1.1.0+${MULTIMODAL_ENGINE_VERSION}` as const;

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
  /** 同一 sessionId の解析が既に実行中の場合の挙動（既定: 'reuse' で重複実行を防止） */
  readonly onDuplicate?: 'reuse' | 'restart';
  readonly onProgress?: (progress: PostCaptureAnalysisProgress) => void;
  readonly onSessionUpdated?: (session: BrewSession) => void;
}

export interface PostCaptureAnalysisResult {
  readonly session: BrewSession | null;
  readonly observations: SessionObservationsBundle | null;
  readonly observationsSaved: boolean;
  readonly status: PostCaptureAnalysisStatus;
  readonly errorMessage: string | null;
  readonly deletedDuringAnalysis?: boolean;
  readonly jobPersisted?: boolean;
}

const activeAnalysisControllers = new Map<string, AbortController>();
const activeAnalysisPromises = new Map<
  string,
  Promise<PostCaptureAnalysisResult>
>();
const deletedSessionIds = new Set<string>();

export function cancelPostCaptureAnalysis(sessionId: string): void {
  const ctrl = activeAnalysisControllers.get(sessionId);
  if (ctrl) {
    ctrl.abort();
  }
  const adapter = getMediaAnalysisAdapter();
  adapter.cancelMediaExtraction?.(sessionId).catch(() => {});
}

/**
 * セッション削除時に呼び出し、実行中の解析を即座に中断し復活書き込みを遮断する（第3回レビュー §5）。
 */
export function notifySessionDeletedForAnalysis(sessionId: string): void {
  deletedSessionIds.add(sessionId);
  cancelPostCaptureAnalysis(sessionId);
}

export function isAnalysisRunningForSession(sessionId: string): boolean {
  return activeAnalysisPromises.has(sessionId);
}

export function isResumableStatus(
  status: PostCaptureAnalysisStatus | undefined | null,
): boolean {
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

export function isSessionAnalysisResumable(session: BrewSession): boolean {
  return isResumableStatus(session.analysisMeta?.status);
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
  readonly tareTimestampsMs: readonly number[];
  readonly dataGaps: NonNullable<BrewSession['telemetryMeta']>['dataGaps'];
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
        pouredGrams: ev.metrics.deltaWeightGrams ?? null,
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
    const tareTimestampsMs = existingEvents
      .filter(ev => ev.eventType === 'tare')
      .map(ev => ev.startMs);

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
      tareTimestampsMs,
      dataGaps: session.telemetryMeta?.dataGaps ?? [],
    };
  }

  let machine = createInitialPourStateMachineState();
  const samples: VideoSyncedScaleSample[] = [];
  const tareTimestampsMs: number[] = [];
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
      tareTimestampsMs.push(rec.videoOffsetMs);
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
    tareTimestampsMs,
    dataGaps: [
      ...(session.telemetryMeta?.dataGaps ?? []),
      ...finalized.dataGaps,
      ...telemetryRecords.flatMap(rec => rec.kind === 'data_gap'
        ? [{startMs: rec.startVideoOffsetMs, endMs: rec.endVideoOffsetMs, reason: rec.reason}]
        : []),
    ],
  };
}

function checkAbortedOrDeleted(sessionId: string, signal?: AbortSignal): void {
  if (deletedSessionIds.has(sessionId)) {
    const err = new BrewSessionPersistenceError(
      'session/deleted',
      `セッション (${sessionId}) が解析中に削除されました。`,
    );
    throw err;
  }
  if (signal?.aborted) {
    const err = new Error('撮影後解析が中断されました。');
    err.name = 'AbortError';
    throw err;
  }
}

function isDeletedSessionError(err: unknown): boolean {
  return (
    err instanceof BrewSessionPersistenceError && err.code === 'session/deleted'
  );
}

/**
 * 撮影後オンデバイスAI解析パイプラインを実行し、observations.json および最新 BrewSession を更新する。
 * 同一 sessionId に対する重複実行を排他保護する（第3回レビュー §5）。
 */
export async function runPostCaptureAnalysisPipeline(
  initialSession: BrewSession,
  options?: PostCaptureAnalysisOptions,
): Promise<PostCaptureAnalysisResult> {
  const sessionId = initialSession.sessionId;
  deletedSessionIds.delete(sessionId);

  const existingPromise = activeAnalysisPromises.get(sessionId);
  if (existingPromise) {
    if (options?.onDuplicate === 'restart') {
      cancelPostCaptureAnalysis(sessionId);
      await existingPromise.catch(() => undefined);
    } else {
      return existingPromise;
    }
  }

  const taskPromise = executePostCaptureAnalysisInternal(
    initialSession,
    options,
  );
  activeAnalysisPromises.set(sessionId, taskPromise);
  try {
    return await taskPromise;
  } finally {
    if (activeAnalysisPromises.get(sessionId) === taskPromise) {
      activeAnalysisPromises.delete(sessionId);
    }
  }
}

async function executePostCaptureAnalysisInternal(
  initialSession: BrewSession,
  options?: PostCaptureAnalysisOptions,
): Promise<PostCaptureAnalysisResult> {
  const sessionId = initialSession.sessionId;
  const internalController = new AbortController();
  const externalSignal = options?.signal;
  const onExternalAbort = () => {
    internalController.abort();
    getMediaAnalysisAdapter().cancelMediaExtraction?.(sessionId).catch(() => {});
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      onExternalAbort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  activeAnalysisControllers.set(sessionId, internalController);

  const startedAtEpochMs = Date.now();
  const startedAtIso = new Date(startedAtEpochMs).toISOString();
  const previousAttempts = initialSession.analysisMeta?.attemptCount ?? 0;
  const attemptCount = previousAttempts + 1;
  const jobId = `job_${sessionId}_${attemptCount}`;
  let jobPersisted = true;
  let jobPersistenceError: string | null = null;

  const reportStage = async (
    status: PostCaptureAnalysisStatus,
    step: string,
    progress: number,
    errorMessage: string | null = null,
  ): Promise<void> => {
    if (deletedSessionIds.has(sessionId)) {
      return;
    }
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
    try {
      await saveSessionAnalysisJobJson(sessionId, jobRecord);
    } catch (jobErr) {
      // 第3回レビュー §5: analysis_job.json の永続化失敗を握りつぶさず復旧可能性へ反映する
      jobPersisted = false;
      jobPersistenceError =
        jobErr instanceof Error
          ? jobErr.message
          : 'analysis_job.json の保存に失敗しました。';
      logDiagnostic({
        category: 'session',
        level: 'warn',
        code: 'analysis/job-persist-failed',
        message: `セッション (${sessionId}) の解析ジョブ状態永続化に失敗しました（再起動後の自動復旧不可）: ${jobPersistenceError}`,
      });
    }
  };

  try {
    checkAbortedOrDeleted(sessionId, internalController.signal);

    // ステップ 0: ディスク上の存在を確認（削除済みセッションを復活させない）
    const existingOnDisk = await readBrewSessionById(sessionId);
    if (!existingOnDisk) {
      throw new BrewSessionPersistenceError(
        'session/deleted',
        `セッション (${sessionId}) は既に削除されているため解析を中止しました。`,
      );
    }

    await reportStage('queued', '解析ジョブを準備しています', 0.05);
    const queuedSession = await patchBrewSession(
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
          recoverable: jobPersisted,
          jobPersistenceError,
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
      undefined,
      { requireExistingOnDisk: true },
    );
    options?.onSessionUpdated?.(queuedSession);

    checkAbortedOrDeleted(sessionId, internalController.signal);

    // ステップ 1-3: 最新セッションから元動画パスを取得し、適応間隔フレーム抽出 & 音声特徴抽出
    const latestBeforeExtract = await readBrewSessionById(sessionId);
    if (!latestBeforeExtract) {
      throw new BrewSessionPersistenceError(
        'session/deleted',
        `セッション (${sessionId}) がメディア抽出前に削除されました。`,
      );
    }
    const videoPath = latestBeforeExtract.video.localPath;
    const adapter = getMediaAnalysisAdapter();

    await reportStage('extracting_media', '動画フレームと音声を取得中', 0.2);

    const frameExtraction = await adapter
      .extractSampledVideoFrames(videoPath, sessionId, {
        intervalMs: 2000,
        maxFrames: DEFAULT_ADAPTIVE_MAX_FRAMES,
      })
      .catch(err => {
        if (
          err instanceof Error &&
          (err.name === 'AbortError' || err.message.includes('中断'))
        ) {
          throw err;
        }
        return {
          available: false,
          frames: [] as const,
          firstFramePtsMs: null,
          durationMs: null,
          reason:
            err instanceof Error
              ? err.message
              : 'video-frame-extraction-failed',
        };
      });

    checkAbortedOrDeleted(sessionId, internalController.signal);

    const audioRecorded =
      latestBeforeExtract.recordingSync?.audioRecorded ?? true;
    const audioExtraction = !audioRecorded
      ? {
          available: false,
          audioTrackPresent: false,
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
          .catch(err => {
            if (
              err instanceof Error &&
              (err.name === 'AbortError' || err.message.includes('中断'))
            ) {
              throw err;
            }
            return {
              available: false,
              audioTrackPresent: false,
              spectralFrames: [] as const,
              sampleRateHz: null,
              durationMs: null,
              reason:
                err instanceof Error
                  ? err.message
                  : 'audio-extraction-failed',
            };
          });

    checkAbortedOrDeleted(sessionId, internalController.signal);

    // ステップ 4: 器具確認 + 画像状態認識（未配置モデルについてダミー生成しない）
    await reportStage('analyzing_visual', '映像から器具・状態を解析中', 0.4);
    const equipModelStatus = await checkPatternAEquipmentModels().catch(
      () => null,
    );
    const equipmentObservations: EquipmentObservation[] = [];

    if (
      frameExtraction.available &&
      frameExtraction.frames.length > 0 &&
      equipModelStatus &&
      (equipModelStatus.millModelBundled ||
        equipModelStatus.dripperModelBundled)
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

    const centerDripperRoi =
      PLACEMENT_GUIDE_ZONES.find(z => z.id === 'center-dripper')
        ?.normalizedRect ?? { x: 0.33, y: 0.14, width: 0.34, height: 0.64 };
    const visualStateRes = await adapter
      .classifyVisualStatesFromFrames(
        frameExtraction.frames,
        centerDripperRoi,
        sessionId,
      )
      .catch(err => ({
        status: 'inference-failed' as InferenceRuntimeStatus,
        modelAvailable: true,
        modelVersion: null,
        modelProvenance: null as ModelProvenanceRecord | null,
        observations: [] as readonly VisualStateObservation[],
        attemptedCount: frameExtraction.frames.length,
        failedCount: frameExtraction.frames.length,
        reason:
          err instanceof Error
            ? err.message
            : 'visual-state-inference-failed',
      }));

    const visualRuntimeStatus: InferenceRuntimeStatus =
      visualStateRes.status ??
      (visualStateRes.modelAvailable ? 'inferred' : 'model-not-bundled');
    const visualModelUsable =
      visualRuntimeStatus === 'inferred' && visualStateRes.modelAvailable;

    checkAbortedOrDeleted(sessionId, internalController.signal);

    // ステップ 5: 音響イベント認識（TFLiteモデル優先、未配置時は音声取得時のみスペクトル分類、ダミー禁止）
    await reportStage('analyzing_audio', '音響イベントを解析中', 0.6);
    let audioObservations: readonly AudioEventObservation[] = [];
    let audioModelAvailable = false;
    let audioModelVersion: string | null = null;
    let audioModelProvenance: ModelProvenanceRecord | null = null;
    let audioRuntimeStatus: InferenceRuntimeStatus = 'model-not-bundled';
    let audioRuntimeReason: string | null = null;

    if (audioRecorded) {
      if (adapter.classifyAudioWithModel) {
        const modelRes = await adapter
          .classifyAudioWithModel(audioExtraction.spectralFrames, {
            videoPath,
            sessionId,
          })
          .catch(err => ({
            status: 'inference-failed' as InferenceRuntimeStatus,
            modelAvailable: true,
            modelVersion: null,
            modelProvenance: null as ModelProvenanceRecord | null,
            observations: [] as readonly AudioEventObservation[],
            reason:
              err instanceof Error
                ? err.message
                : 'audio-tflite-inference-failed',
          }));
        if (modelRes) {
          audioRuntimeStatus =
            modelRes.status ??
            (modelRes.modelAvailable ? 'inferred' : 'model-not-bundled');
          audioRuntimeReason = modelRes.reason ?? null;
          audioModelProvenance = modelRes.modelProvenance ?? null;
          if (audioRuntimeStatus === 'inferred' && modelRes.modelAvailable) {
            audioModelAvailable = true;
            audioModelVersion =
              modelRes.modelVersion ?? 'coffee_audio_classifier.tflite';
            audioObservations = modelRes.observations;
          }
        }
      }
      if (
        !audioModelAvailable &&
        audioExtraction.available &&
        audioExtraction.spectralFrames.length > 0
      ) {
        audioModelVersion = SPECTRAL_AUDIO_HEURISTIC_VERSION;
        audioObservations = classifyAudioEventsFromSpectralFrames(
          audioExtraction.spectralFrames,
        );
      }
    }

    checkAbortedOrDeleted(sessionId, internalController.signal);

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
        equipmentDripperBundled: Boolean(
          equipModelStatus?.dripperModelBundled,
        ),
        visualStateModelBundled: visualModelUsable,
        audioClassifierBundled: audioModelAvailable,
        audioExtractorAvailable: audioExtraction.available,
        videoFrameExtractorAvailable: frameExtraction.available,
        visualStateRuntimeStatus: visualRuntimeStatus,
        audioModelRuntimeStatus: audioRuntimeStatus,
      },
      modelVersions: {
        visualStateModelVersion: visualModelUsable
          ? (visualStateRes.modelVersion ?? 'dripper_state_classifier.tflite')
          : null,
        audioModelVersion,
      },
      modelProvenance: {
        visualState: visualStateRes.modelProvenance ?? null,
        audioEvent: audioModelProvenance,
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

    checkAbortedOrDeleted(sessionId, internalController.signal);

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

    checkAbortedOrDeleted(sessionId, internalController.signal);

    // ステップ 9-12: マルチモーダル統合・集計再計算・最新セッションへの安全マージ保存
    await reportStage('saving_results', '解析結果をセッションへ反映中', 0.9);

    const missingComponents: string[] = [];
    if (!frameExtraction.available) {
      missingComponents.push(
        frameExtraction.reason ?? 'video_frames_unavailable',
      );
    }
    if (visualRuntimeStatus === 'inference-failed') {
      missingComponents.push(
        visualStateRes.reason ?? 'visual_state_inference_failed',
      );
    } else if (visualRuntimeStatus === 'incompatible-model') {
      missingComponents.push(
        visualStateRes.reason ?? 'visual_state_model_incompatible',
      );
    } else if (!visualModelUsable) {
      missingComponents.push(
        visualStateRes.reason ?? 'visual_state_model_not_bundled',
      );
    }
    if (!audioExtraction.available) {
      missingComponents.push(audioExtraction.reason ?? 'audio_unavailable');
    } else if (audioRuntimeStatus === 'inference-failed') {
      missingComponents.push(
        audioRuntimeReason ?? 'audio_tflite_inference_failed',
      );
    } else if (audioRuntimeStatus === 'incompatible-model') {
      missingComponents.push(
        audioRuntimeReason ?? 'audio_tflite_model_incompatible',
      );
    } else if (!audioModelAvailable) {
      missingComponents.push('audio_tflite_model_not_bundled');
    }
    if (reconstructed.scaleSamples.length === 0) {
      missingComponents.push('ble_telemetry_empty');
    }
    if (!observationsSaved) {
      missingComponents.push('observations_json_save_failed');
    }
    if (!jobPersisted) {
      missingComponents.push('analysis_job_persist_failed');
    }
    if (syncVerification.driftWarning) {
      missingComponents.push('timeline_sync_warning');
    }

    const finalStatus: PostCaptureAnalysisStatus =
      missingComponents.length === 0 ? 'completed' : 'partial';
    const completedAtEpochMs = Date.now();
    const completedAtIso = new Date(completedAtEpochMs).toISOString();
    const analysisDurationMs = Math.max(
      0,
      completedAtEpochMs - startedAtEpochMs,
    );

    const updatedSession = await patchBrewSession(
      sessionId,
      latest => {
        const completeness: AnalysisDataCompleteness = {
          videoFramesExtracted: frameExtraction.available,
          audioTrackExtracted: audioExtraction.available,
          visualStateModelAvailable: visualModelUsable,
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
          durationMs: analysisDurationMs,
          modelVersions: {
            visualState: visualModelUsable
              ? (visualStateRes.modelVersion ??
                'dripper_state_classifier.tflite')
              : null,
            audioEvent: audioModelVersion,
            multimodal: MULTIMODAL_ENGINE_VERSION,
          },
          modelProvenance: {
            visualState: visualStateRes.modelProvenance ?? null,
            audioEvent: audioModelProvenance,
          },
          runtimeStatus: {
            visualState: visualRuntimeStatus,
            audioEvent: audioRuntimeStatus,
          },
          errorMessage: syncVerification.driftWarning,
          recoverable: jobPersisted,
          jobPersistenceError,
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
          tareTimestampsMs: reconstructed.tareTimestampsMs,
          dataGaps: reconstructed.dataGaps,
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
      undefined,
      { requireExistingOnDisk: true },
    );

    await reportStage(
      finalStatus,
      finalStatus === 'completed'
        ? '解析完了'
        : '解析完了（未配置モデルあり・ダミー未生成）',
      1,
      syncVerification.driftWarning,
    );
    if (!deletedSessionIds.has(sessionId)) {
      options?.onSessionUpdated?.(updatedSession);
    }

    return {
      session: updatedSession,
      observations: observationsBundle,
      observationsSaved,
      status: finalStatus,
      errorMessage: syncVerification.driftWarning,
      deletedDuringAnalysis: false,
      jobPersisted,
    };
  } catch (err) {
    if (isDeletedSessionError(err) || deletedSessionIds.has(sessionId)) {
      logDiagnostic({
        category: 'session',
        level: 'info',
        code: 'analysis/aborted-session-deleted',
        message: `セッション (${sessionId}) が削除されたため解析を終了しました（復活書き込みなし）。`,
      });
      return {
        session: null,
        observations: null,
        observationsSaved: false,
        status: 'interrupted',
        errorMessage: 'セッションが削除されたため解析を終了しました。',
        deletedDuringAnalysis: true,
        jobPersisted,
      };
    }

    const isAborted =
      (err instanceof Error && err.name === 'AbortError') ||
      internalController.signal.aborted;
    const failStatus: PostCaptureAnalysisStatus = isAborted
      ? 'interrupted'
      : 'failed';
    const errMsg =
      err instanceof Error
        ? err.message
        : '撮影後解析でエラーが発生しました。';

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

    let failedSession: BrewSession | null = null;
    try {
      failedSession = await patchBrewSession(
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
            recoverable: jobPersisted,
            jobPersistenceError,
            completeness: latest.analysisMeta?.completeness ?? {
              videoFramesExtracted: false,
              audioTrackExtracted: false,
              visualStateModelAvailable: false,
              audioModelAvailable: false,
              bleTelemetryAvailable: latest.weightSamples.length > 0,
              syncVerified: false,
              hasUnknownPourVolume: false,
              missingComponents: [
                ...(jobPersisted ? [] : ['analysis_job_persist_failed']),
                'analysis_failed',
              ],
            },
          },
        }),
        undefined,
        { requireExistingOnDisk: true },
      );
      options?.onSessionUpdated?.(failedSession);
    } catch (patchErr) {
      if (isDeletedSessionError(patchErr)) {
        return {
          session: null,
          observations: null,
          observationsSaved: false,
          status: 'interrupted',
          errorMessage: 'セッションが削除されたため解析を終了しました。',
          deletedDuringAnalysis: true,
          jobPersisted,
        };
      }
      failedSession = initialSession;
    }

    return {
      session: failedSession,
      observations: null,
      observationsSaved: false,
      status: failStatus,
      errorMessage: errMsg,
      deletedDuringAnalysis: false,
      jobPersisted,
    };
  } finally {
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
    if (activeAnalysisControllers.get(sessionId) === internalController) {
      activeAnalysisControllers.delete(sessionId);
    }
    // 抽出した一時フレームJPEGを成功・失敗・中断のいずれでも確実に削除（第3回レビュー §1）
    getMediaAnalysisAdapter()
      .cleanupSessionAnalysisTempFiles?.(sessionId)
      .catch(() => {});
  }
}

/**
 * アプリ再起動時に、中断または待機中だった撮影後解析ジョブ（session.analysisMeta または analysis_job.json）
 * を検出して安全に再開する（第2回レビュー §2 / 第3回レビュー §5）。
 */
export async function resumeIncompletePostCaptureAnalyses(
  sessions: readonly BrewSession[],
  callbacks?: {
    readonly onSessionUpdated?: (session: BrewSession) => void;
    readonly onProgress?: (progress: PostCaptureAnalysisProgress) => void;
  },
): Promise<number> {
  let resumedCount = 0;
  for (const session of sessions) {
    if (activeAnalysisPromises.has(session.sessionId)) {
      continue;
    }
    let shouldResume = isSessionAnalysisResumable(session);
    if (!shouldResume) {
      const persistedJob = await readSessionAnalysisJobJson<PersistedAnalysisJobRecord>(
        session.sessionId,
      ).catch(() => null);
      if (persistedJob && isResumableStatus(persistedJob.status)) {
        shouldResume = true;
      }
    }
    if (!shouldResume) {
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
