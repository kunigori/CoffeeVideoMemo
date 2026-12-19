import { NativeModules } from 'react-native';
import type { RecordingSyncInfo, RecordingSyncPrecision } from '../domain/brewSession';
import type {
  AudioEventClass,
  AudioEventObservation,
  AudioSpectralFrame,
  InferenceRuntimeStatus,
  ModelProvenanceRecord,
  VisualStateObservation,
} from '../domain/recognitionObservations';
import type { VideoSyncedScaleSample } from '../domain/timemoreScaleProtocol';
import type { NormalizedRect } from '../features/camera/constants';

/**
 * 撮影後オンデバイス解析用のメディア抽出・推論境界（第2回レビュー §2 / 第3回レビュー §1・§3）
 *
 * - 外部クラウドAI APIは一切使用しない（完全オンデバイス）。
 * - iOS: `MediaAnalysisBridge.swift` (AVAssetImageGenerator + AVAssetReader + Accelerate/vDSP)
 * - Android: `MediaAnalysisModule.kt` (MediaMetadataRetriever + MediaExtractor/MediaCodec + FFT)
 * - 未リンクのネイティブ抽出器や未配置モデルについてダミー結果を生成することを厳禁とする。
 * - 音響イベント判定は音量(RMS)のみでは行わず、周波数帯域比・スペクトル重心・平坦度・周期性を用いる。
 */

export const SPECTRAL_AUDIO_HEURISTIC_VERSION =
  'audio-spectral-local-v1.1.0' as const;

/** 長時間動画の後半を切り捨てないための既定サンプリング上限（適応間隔で全区間を均等カバー） */
export const DEFAULT_ADAPTIVE_MAX_FRAMES = 180 as const;

export interface SampledVideoFrame {
  readonly timestampMs: number;
  readonly filePath: string;
  readonly width?: number;
  readonly height?: number;
}

export interface VideoFrameExtractionResult {
  readonly available: boolean;
  readonly frames: readonly SampledVideoFrame[];
  readonly firstFramePtsMs: number | null;
  readonly durationMs: number | null;
  readonly videoWidth?: number | null;
  readonly videoHeight?: number | null;
  readonly orientation?: 'landscape' | 'portrait' | null;
  readonly effectiveIntervalMs?: number | null;
  readonly tempDirectory?: string | null;
  readonly reason: string | null;
}

export interface AudioExtractionResult {
  readonly available: boolean;
  readonly audioTrackPresent?: boolean;
  readonly spectralFrames: readonly AudioSpectralFrame[];
  readonly sampleRateHz: number | null;
  readonly durationMs: number | null;
  readonly reason: string | null;
}

export interface VisualStateInferenceResult {
  readonly status?: InferenceRuntimeStatus;
  readonly modelAvailable: boolean;
  readonly modelVersion: string | null;
  readonly modelProvenance?: ModelProvenanceRecord | null;
  readonly observations: readonly VisualStateObservation[];
  readonly attemptedCount?: number;
  readonly failedCount?: number;
  readonly reason: string | null;
}

export interface AudioModelInferenceResult {
  readonly status?: InferenceRuntimeStatus;
  readonly modelAvailable: boolean;
  readonly modelVersion: string | null;
  readonly modelProvenance?: ModelProvenanceRecord | null;
  readonly observations: readonly AudioEventObservation[];
  readonly attemptedCount?: number;
  readonly failedCount?: number;
  readonly reason: string | null;
}

export interface ExtractedTrainingFrameResult {
  readonly timestampMs: number;
  readonly framePath: string;
  readonly roiCropPath: string | null;
  readonly frameSha256?: string | null;
  readonly roiSha256?: string | null;
  readonly preprocessingVersion?: string | null;
  readonly width: number;
  readonly height: number;
  readonly roiWidth: number;
  readonly roiHeight: number;
  readonly orientation: 'landscape' | 'portrait';
}

export interface BundledModelStatusItem {
  readonly modelName: string;
  readonly bundled: boolean;
  readonly compatible: boolean;
  readonly incompatibilityReason: string | null;
  readonly provenance: ModelProvenanceRecord | null;
}

export interface BundledModelsStatusReport {
  readonly platform: string;
  readonly manifestPresent: boolean;
  readonly models: readonly BundledModelStatusItem[];
}

export interface CopyConfirmedImageResult {
  readonly copied: boolean;
  readonly copiedPath?: string | null;
  readonly sha256: string | null;
  readonly reason: string | null;
}

export interface ExtractedTrainingAudioClipResult {
  readonly audioTrackPresent: boolean;
  readonly audioClipPath: string | null;
  readonly sampleRateHz: number | null;
  readonly durationMs: number;
  readonly reason: string | null;
}

export interface MediaAnalysisAdapter {
  extractSampledVideoFrames: (
    videoPath: string,
    sessionId: string,
    options?: { readonly intervalMs?: number; readonly maxFrames?: number },
  ) => Promise<VideoFrameExtractionResult>;
  extractAudioSpectralFeatures: (
    videoPath: string,
    sessionId: string,
    options?: { readonly windowMs?: number },
  ) => Promise<AudioExtractionResult>;
  classifyVisualStatesFromFrames: (
    frames: readonly SampledVideoFrame[],
    roiRect?: NormalizedRect | null,
    sessionId?: string | null,
  ) => Promise<VisualStateInferenceResult>;
  classifyAudioWithModel?: (
    spectralFrames: readonly AudioSpectralFrame[],
    context?: { readonly videoPath?: string; readonly sessionId?: string },
  ) => Promise<AudioModelInferenceResult>;
  cancelMediaExtraction?: (sessionId: string) => Promise<void>;
  cleanupSessionAnalysisTempFiles?: (sessionId: string) => Promise<number>;
  getTrainingExportsRootDirectory?: () => Promise<string | null>;
  getVerificationBundlesRootDirectory?: () => Promise<string | null>;
  extractTrainingFrameWithRoi?: (
    videoPath: string,
    timestampMs: number,
    outputDir: string,
    baseName: string,
    roiRect: NormalizedRect | null,
  ) => Promise<ExtractedTrainingFrameResult | null>;
  extractTrainingAudioClipWav?: (
    videoPath: string,
    startMs: number,
    endMs: number,
    outputDir: string,
    baseName: string,
  ) => Promise<ExtractedTrainingAudioClipResult | null>;
  writeTrainingDatasetFile?: (
    filePath: string,
    content: string,
  ) => Promise<string>;
  createZipArchive?: (
    sourceDirPath: string,
    zipFilePath: string,
  ) => Promise<{ readonly zipPath: string; readonly sizeBytes: number }>;
  shareLocalFile?: (
    filePath: string,
    title: string,
  ) => Promise<{ readonly shared: boolean; readonly filePath: string }>;
  copyMediaFileForExport?: (
    sourceVideoPath: string,
    destFilePath: string,
  ) => Promise<{ readonly copiedPath: string }>;
  copyConfirmedImageToExport?: (
    sourcePath: string,
    destFilePath: string,
    expectedSha256?: string | null,
  ) => Promise<CopyConfirmedImageResult>;
  getBundledModelsStatus?: () => Promise<BundledModelsStatusReport | null>;
}

interface NativeMediaAnalysisModule {
  extractVideoFrames?: (
    videoPath: string,
    sessionId: string,
    intervalMs: number,
    maxFrames: number,
  ) => Promise<{
    frames?: Array<{
      timestampMs: number;
      filePath: string;
      width?: number;
      height?: number;
    }>;
    firstFramePtsMs?: number | null;
    durationMs?: number | null;
    videoWidth?: number | null;
    videoHeight?: number | null;
    orientation?: 'landscape' | 'portrait' | null;
    effectiveIntervalMs?: number | null;
    tempDirectory?: string | null;
  }>;
  extractAudioSpectralFeatures?: (
    videoPath: string,
    sessionId: string,
    windowMs: number,
  ) => Promise<{
    audioTrackPresent?: boolean;
    spectralFrames?: AudioSpectralFrame[];
    sampleRateHz?: number | null;
    durationMs?: number | null;
    reason?: string | null;
  }>;
  cancelMediaExtraction?: (sessionId: string) => Promise<boolean>;
  cleanupSessionAnalysisTempFiles?: (
    sessionId: string,
  ) => Promise<{ removedCount?: number }>;
  classifyDripperVisualStates?: (
    framePaths: string[],
    timestampsMs: number[],
    roiRect?: NormalizedRect | null,
    sessionId?: string | null,
  ) => Promise<{
    status?: InferenceRuntimeStatus;
    modelAvailable?: boolean;
    modelVersion?: string | null;
    modelProvenance?: ModelProvenanceRecord | null;
    observations?: VisualStateObservation[];
    attemptedCount?: number;
    failedCount?: number;
    reason?: string | null;
  }>;
  classifyAudioEventsWithTFLite?: (
    videoPath: string,
    sessionId: string,
  ) => Promise<{
    status?: InferenceRuntimeStatus;
    modelAvailable?: boolean;
    modelVersion?: string | null;
    modelProvenance?: ModelProvenanceRecord | null;
    observations?: AudioEventObservation[];
    attemptedCount?: number;
    failedCount?: number;
    reason?: string | null;
  }>;
  getTrainingExportsRootDirectory?: () => Promise<string>;
  getVerificationBundlesRootDirectory?: () => Promise<string>;
  extractTrainingFrameWithRoi?: (
    videoPath: string,
    timestampMs: number,
    outputDir: string,
    baseName: string,
    roiRect: NormalizedRect | null,
  ) => Promise<ExtractedTrainingFrameResult>;
  extractTrainingAudioClipWav?: (
    videoPath: string,
    startMs: number,
    endMs: number,
    outputDir: string,
    baseName: string,
  ) => Promise<ExtractedTrainingAudioClipResult>;
  writeTrainingDatasetFile?: (
    filePath: string,
    content: string,
  ) => Promise<string>;
  createZipArchive?: (
    sourceDirPath: string,
    zipFilePath: string,
  ) => Promise<{ zipPath: string; sizeBytes: number }>;
  shareLocalFile?: (
    filePath: string,
    title: string,
  ) => Promise<{ shared: boolean; filePath: string }>;
  copyMediaFileForExport?: (
    sourceVideoPath: string,
    destFilePath: string,
  ) => Promise<{ copiedPath: string }>;
  copyConfirmedImageToExport?: (
    sourcePath: string,
    destFilePath: string,
    expectedSha256?: string | null,
  ) => Promise<CopyConfirmedImageResult>;
  getBundledModelsStatus?: () => Promise<BundledModelsStatusReport>;
}

function getNativeMediaAnalysisModule(): NativeMediaAnalysisModule | null {
  const mods = NativeModules as Record<string, unknown>;
  const candidate =
    mods.MediaAnalysisBridge ??
    mods.EquipmentTFLiteBridge ??
    mods.CameraView ??
    mods.CameraViewModule ??
    null;
  return (candidate as NativeMediaAnalysisModule | null) ?? null;
}

export function isNativeMediaAnalysisBridgeLinked(): boolean {
  const mod = getNativeMediaAnalysisModule();
  return Boolean(
    mod &&
      typeof mod.extractVideoFrames === 'function' &&
      typeof mod.extractAudioSpectralFeatures === 'function',
  );
}

/**
 * 長時間動画の後半が固定フレーム上限で切り捨てられないよう、動画全体 [0 .. durationMs] を
 * 均等カバーする適応サンプリング計画を算出する（iOS / Android ネイティブと同一計算式）。
 */
export function computeAdaptiveFrameTimestamps(
  durationMs: number,
  requestedIntervalMs: number = 2000,
  maxFrames: number = DEFAULT_ADAPTIVE_MAX_FRAMES,
): { readonly timestampsMs: readonly number[]; readonly effectiveIntervalMs: number } {
  const safeInterval = Math.max(250, Math.round(requestedIntervalMs));
  if (!Number.isFinite(durationMs) || durationMs <= 0) {
    return { timestampsMs: [0], effectiveIntervalMs: safeInterval };
  }
  const endMarginMs = Math.max(0, Math.round(durationMs) - 100);
  let effectiveInterval = safeInterval;
  if (maxFrames > 1) {
    const estimatedCount = Math.floor(endMarginMs / safeInterval) + 1;
    if (estimatedCount > maxFrames) {
      effectiveInterval = Math.max(
        safeInterval,
        Math.ceil(endMarginMs / (maxFrames - 1)),
      );
    }
  }
  const timestamps: number[] = [];
  let t = 0;
  while (t < endMarginMs) {
    timestamps.push(t);
    t += effectiveInterval;
    if (maxFrames > 0 && timestamps.length >= maxFrames - 1) {
      break;
    }
  }
  if (timestamps.length === 0 || timestamps[timestamps.length - 1] !== endMarginMs) {
    timestamps.push(endMarginMs);
  }
  return { timestampsMs: timestamps, effectiveIntervalMs: effectiveInterval };
}

export function createNativeMediaAnalysisAdapter(): MediaAnalysisAdapter {
  return {
    async extractSampledVideoFrames(videoPath, sessionId, options) {
      const mod = getNativeMediaAnalysisModule();
      if (!mod || typeof mod.extractVideoFrames !== 'function') {
        return {
          available: false,
          frames: [],
          firstFramePtsMs: null,
          durationMs: null,
          videoWidth: null,
          videoHeight: null,
          orientation: null,
          effectiveIntervalMs: null,
          tempDirectory: null,
          reason: 'native-video-frame-extractor-not-linked',
        };
      }
      const res = await mod.extractVideoFrames(
        videoPath,
        sessionId,
        options?.intervalMs ?? 2000,
        options?.maxFrames ?? DEFAULT_ADAPTIVE_MAX_FRAMES,
      );
      return {
        available: true,
        frames: Array.isArray(res?.frames) ? res.frames : [],
        firstFramePtsMs:
          typeof res?.firstFramePtsMs === 'number' ? res.firstFramePtsMs : null,
        durationMs: typeof res?.durationMs === 'number' ? res.durationMs : null,
        videoWidth: typeof res?.videoWidth === 'number' ? res.videoWidth : null,
        videoHeight:
          typeof res?.videoHeight === 'number' ? res.videoHeight : null,
        orientation:
          res?.orientation === 'landscape' || res?.orientation === 'portrait'
            ? res.orientation
            : null,
        effectiveIntervalMs:
          typeof res?.effectiveIntervalMs === 'number'
            ? res.effectiveIntervalMs
            : null,
        tempDirectory:
          typeof res?.tempDirectory === 'string' ? res.tempDirectory : null,
        reason: null,
      };
    },

    async extractAudioSpectralFeatures(videoPath, sessionId, options) {
      const mod = getNativeMediaAnalysisModule();
      if (!mod || typeof mod.extractAudioSpectralFeatures !== 'function') {
        return {
          available: false,
          audioTrackPresent: false,
          spectralFrames: [],
          sampleRateHz: null,
          durationMs: null,
          reason: 'native-audio-extractor-not-linked',
        };
      }
      const res = await mod.extractAudioSpectralFeatures(
        videoPath,
        sessionId,
        options?.windowMs ?? 500,
      );
      const audioTrackPresent = res?.audioTrackPresent !== false;
      if (!audioTrackPresent) {
        return {
          available: false,
          audioTrackPresent: false,
          spectralFrames: [],
          sampleRateHz: null,
          durationMs: null,
          reason: res?.reason ?? 'no-audio-track',
        };
      }
      return {
        available: true,
        audioTrackPresent: true,
        spectralFrames: Array.isArray(res?.spectralFrames)
          ? res.spectralFrames
          : [],
        sampleRateHz:
          typeof res?.sampleRateHz === 'number' ? res.sampleRateHz : null,
        durationMs: typeof res?.durationMs === 'number' ? res.durationMs : null,
        reason: null,
      };
    },

    async classifyVisualStatesFromFrames(
      frames,
      roiRect = null,
      sessionId = null,
    ) {
      if (frames.length === 0) {
        return {
          status: 'model-not-bundled',
          modelAvailable: false,
          modelVersion: null,
          modelProvenance: null,
          observations: [],
          attemptedCount: 0,
          failedCount: 0,
          reason: 'no-video-frames-extracted',
        };
      }
      const mod = getNativeMediaAnalysisModule();
      if (!mod || typeof mod.classifyDripperVisualStates !== 'function') {
        return {
          status: 'model-not-bundled',
          modelAvailable: false,
          modelVersion: null,
          modelProvenance: null,
          observations: [],
          attemptedCount: 0,
          failedCount: 0,
          reason: 'visual-state-model-not-bundled',
        };
      }
      const res = await mod.classifyDripperVisualStates(
        frames.map(f => f.filePath),
        frames.map(f => f.timestampMs),
        roiRect,
        sessionId ?? null,
      );
      const status: InferenceRuntimeStatus =
        res?.status ??
        (res?.modelAvailable ? 'inferred' : 'model-not-bundled');
      return {
        status,
        modelAvailable:
          status === 'inferred' ||
          status === 'inference-failed' ||
          Boolean(res?.modelAvailable),
        modelVersion:
          typeof res?.modelVersion === 'string' ? res.modelVersion : null,
        modelProvenance: res?.modelProvenance ?? null,
        observations: Array.isArray(res?.observations) ? res.observations : [],
        attemptedCount:
          typeof res?.attemptedCount === 'number'
            ? res.attemptedCount
            : frames.length,
        failedCount: typeof res?.failedCount === 'number' ? res.failedCount : 0,
        reason:
          res?.reason ??
          (status === 'inferred' ? null : 'visual-state-model-not-bundled'),
      };
    },

    async classifyAudioWithModel(_spectralFrames, context) {
      const mod = getNativeMediaAnalysisModule();
      if (
        !mod ||
        typeof mod.classifyAudioEventsWithTFLite !== 'function' ||
        !context?.videoPath ||
        !context?.sessionId
      ) {
        return {
          status: 'model-not-bundled',
          modelAvailable: false,
          modelVersion: null,
          modelProvenance: null,
          observations: [],
          attemptedCount: 0,
          failedCount: 0,
          reason: 'audio-event-model-not-bundled',
        };
      }
      const res = await mod.classifyAudioEventsWithTFLite(
        context.videoPath,
        context.sessionId,
      );
      const status: InferenceRuntimeStatus =
        res?.status ??
        (res?.modelAvailable ? 'inferred' : 'model-not-bundled');
      return {
        status,
        modelAvailable:
          status === 'inferred' ||
          status === 'inference-failed' ||
          Boolean(res?.modelAvailable),
        modelVersion:
          typeof res?.modelVersion === 'string' ? res.modelVersion : null,
        modelProvenance: res?.modelProvenance ?? null,
        observations: Array.isArray(res?.observations) ? res.observations : [],
        attemptedCount:
          typeof res?.attemptedCount === 'number' ? res.attemptedCount : 0,
        failedCount: typeof res?.failedCount === 'number' ? res.failedCount : 0,
        reason:
          res?.reason ??
          (status === 'inferred' ? null : 'audio-event-model-not-bundled'),
      };
    },

    async cancelMediaExtraction(sessionId) {
      const mod = getNativeMediaAnalysisModule();
      if (mod && typeof mod.cancelMediaExtraction === 'function') {
        await mod.cancelMediaExtraction(sessionId);
      }
    },

    async cleanupSessionAnalysisTempFiles(sessionId) {
      const mod = getNativeMediaAnalysisModule();
      if (mod && typeof mod.cleanupSessionAnalysisTempFiles === 'function') {
        const res = await mod.cleanupSessionAnalysisTempFiles(sessionId);
        return typeof res?.removedCount === 'number' ? res.removedCount : 0;
      }
      return 0;
    },

    async getTrainingExportsRootDirectory() {
      const mod = getNativeMediaAnalysisModule();
      if (mod && typeof mod.getTrainingExportsRootDirectory === 'function') {
        return mod.getTrainingExportsRootDirectory();
      }
      return null;
    },

    async getVerificationBundlesRootDirectory() {
      const mod = getNativeMediaAnalysisModule();
      if (
        mod &&
        typeof mod.getVerificationBundlesRootDirectory === 'function'
      ) {
        return mod.getVerificationBundlesRootDirectory();
      }
      return null;
    },

    async extractTrainingFrameWithRoi(
      videoPath,
      timestampMs,
      outputDir,
      baseName,
      roiRect,
    ) {
      const mod = getNativeMediaAnalysisModule();
      if (!mod || typeof mod.extractTrainingFrameWithRoi !== 'function') {
        return null;
      }
      return mod.extractTrainingFrameWithRoi(
        videoPath,
        timestampMs,
        outputDir,
        baseName,
        roiRect,
      );
    },

    async extractTrainingAudioClipWav(
      videoPath,
      startMs,
      endMs,
      outputDir,
      baseName,
    ) {
      const mod = getNativeMediaAnalysisModule();
      if (!mod || typeof mod.extractTrainingAudioClipWav !== 'function') {
        return null;
      }
      return mod.extractTrainingAudioClipWav(
        videoPath,
        startMs,
        endMs,
        outputDir,
        baseName,
      );
    },

    async writeTrainingDatasetFile(filePath, content) {
      const mod = getNativeMediaAnalysisModule();
      if (!mod || typeof mod.writeTrainingDatasetFile !== 'function') {
        throw new Error(
          '学習データ書き出し用ネイティブブリッジ (MediaAnalysisBridge.writeTrainingDatasetFile) が未リンクです。',
        );
      }
      return mod.writeTrainingDatasetFile(filePath, content);
    },

    async createZipArchive(sourceDirPath, zipFilePath) {
      const mod = getNativeMediaAnalysisModule();
      if (!mod || typeof mod.createZipArchive !== 'function') {
        throw new Error(
          'ZIP圧縮用ネイティブブリッジ (MediaAnalysisBridge.createZipArchive) が未リンクです。',
        );
      }
      return mod.createZipArchive(sourceDirPath, zipFilePath);
    },

    async shareLocalFile(filePath, title) {
      const mod = getNativeMediaAnalysisModule();
      if (!mod || typeof mod.shareLocalFile !== 'function') {
        throw new Error(
          'OSファイル共有用ネイティブブリッジ (MediaAnalysisBridge.shareLocalFile) が未リンクです。',
        );
      }
      return mod.shareLocalFile(filePath, title);
    },

    async copyMediaFileForExport(sourceVideoPath, destFilePath) {
      const mod = getNativeMediaAnalysisModule();
      if (!mod || typeof mod.copyMediaFileForExport !== 'function') {
        throw new Error(
          '元メディアコピー用ネイティブブリッジ (MediaAnalysisBridge.copyMediaFileForExport) が未リンクです。',
        );
      }
      return mod.copyMediaFileForExport(sourceVideoPath, destFilePath);
    },

    async copyConfirmedImageToExport(
      sourcePath,
      destFilePath,
      expectedSha256 = null,
    ) {
      const mod = getNativeMediaAnalysisModule();
      if (!mod || typeof mod.copyConfirmedImageToExport !== 'function') {
        return {
          copied: false,
          copiedPath: null,
          sha256: null,
          reason: 'native-confirmed-image-copy-not-linked',
        };
      }
      return mod.copyConfirmedImageToExport(
        sourcePath,
        destFilePath,
        expectedSha256 ?? null,
      );
    },

    async getBundledModelsStatus() {
      const mod = getNativeMediaAnalysisModule();
      if (!mod || typeof mod.getBundledModelsStatus !== 'function') {
        return null;
      }
      return mod.getBundledModelsStatus();
    },
  };
}

let activeMediaAnalysisAdapter: MediaAnalysisAdapter =
  createNativeMediaAnalysisAdapter();

export function setMediaAnalysisAdapter(
  adapter: MediaAnalysisAdapter | null,
): void {
  activeMediaAnalysisAdapter = adapter ?? createNativeMediaAnalysisAdapter();
}

export function getMediaAnalysisAdapter(): MediaAnalysisAdapter {
  return activeMediaAnalysisAdapter;
}

/**
 * 周波数帯域比・スペクトル重心・平坦度・周期変調から1フレームの音響クラスを分類する。
 * 音量(RMS)単独での判定は行わない（RECOGNITION.md §2.3）。
 */
export function classifySingleSpectralFrame(
  frame: AudioSpectralFrame,
): { readonly eventClass: AudioEventClass; readonly confidence: number } {
  if (!frame.isAboveNoiseFloor) {
    return { eventClass: 'ambient_noise', confidence: 0.7 };
  }

  // 手挽きグラインダー: 中高域の豆破砕音＋明確な回転周期変調（rhythmicModulationScore >= 0.42）
  if (
    frame.midBandRatio + frame.highBandRatio >= 0.55 &&
    frame.spectralCentroidHz >= 900 &&
    frame.rhythmicModulationScore >= 0.42 &&
    frame.spectralFlatness <= 0.92
  ) {
    return { eventClass: 'hand_grinder', confidence: 0.8 };
  }

  // 電動グラインダー: 中〜高域の強い連続成分＋低いスペクトル平坦度（モーター調波）＋周期変調少
  if (
    frame.midBandRatio >= 0.35 &&
    frame.spectralCentroidHz >= 750 &&
    frame.spectralCentroidHz <= 3200 &&
    frame.spectralFlatness <= 0.42 &&
    frame.rhythmicModulationScore < 0.42
  ) {
    return { eventClass: 'electric_grinder', confidence: 0.82 };
  }

  // 注湯音: 高域優位かつ広帯域ノイズ的
  if (
    frame.highBandRatio >= 0.55 &&
    frame.spectralFlatness >= 0.45 &&
    frame.spectralCentroidHz >= 2200
  ) {
    return { eventClass: 'water_pouring', confidence: 0.78 };
  }

  // 液体の廃棄音: 中高域バランス（中域>=0.30 かつ 高域0.20〜0.55）で広帯域ノイズ的
  if (
    frame.midBandRatio >= 0.3 &&
    frame.highBandRatio >= 0.2 &&
    frame.highBandRatio < 0.55 &&
    frame.spectralFlatness >= 0.35 &&
    frame.spectralCentroidHz >= 1100 &&
    frame.spectralCentroidHz <= 2800
  ) {
    return { eventClass: 'liquid_discard', confidence: 0.72 };
  }

  // ケトル沸騰音: 低〜中域優位（高域<0.20）の持続広帯域ノイズ
  if (
    frame.lowBandRatio >= 0.3 &&
    frame.highBandRatio < 0.2 &&
    frame.spectralFlatness >= 0.35 &&
    frame.spectralCentroidHz < 2000
  ) {
    return { eventClass: 'kettle_boiling', confidence: 0.74 };
  }

  return { eventClass: 'ambient_noise', confidence: 0.6 };
}

/**
 * 連続するスペクトル特徴フレーム列から音響イベント区間（開始・終了時刻付き）を生成する。
 * 入力が空の場合は空配列を返す（ダミー生成禁止）。
 */
export function classifyAudioEventsFromSpectralFrames(
  spectralFrames: readonly AudioSpectralFrame[],
  options?: { readonly minSegmentDurationMs?: number },
): readonly AudioEventObservation[] {
  if (spectralFrames.length === 0) {
    return [];
  }
  const minDur = options?.minSegmentDurationMs ?? 800;
  const sorted = [...spectralFrames].sort((a, b) => a.startMs - b.startMs);

  const merged: Array<{
    eventClass: AudioEventClass;
    startMs: number;
    endMs: number;
    confSum: number;
    count: number;
  }> = [];

  for (const frame of sorted) {
    if (
      !Number.isFinite(frame.startMs) ||
      !Number.isFinite(frame.endMs) ||
      frame.endMs <= frame.startMs
    ) {
      continue;
    }
    const { eventClass, confidence } = classifySingleSpectralFrame(frame);
    if (eventClass === 'ambient_noise' || eventClass === 'unknown') {
      continue;
    }
    const last = merged[merged.length - 1];
    if (
      last &&
      last.eventClass === eventClass &&
      frame.startMs <= last.endMs + 600
    ) {
      last.endMs = Math.max(last.endMs, frame.endMs);
      last.confSum += confidence;
      last.count += 1;
    } else {
      merged.push({
        eventClass,
        startMs: frame.startMs,
        endMs: frame.endMs,
        confSum: confidence,
        count: 1,
      });
    }
  }

  return merged
    .filter(seg => seg.endMs - seg.startMs >= minDur)
    .map((seg, idx) => ({
      observationId: `obs_aud_${seg.eventClass}_${idx + 1}_${Math.round(seg.startMs)}`,
      startMs: Math.max(0, Math.round(seg.startMs)),
      endMs: Math.max(0, Math.round(seg.endMs)),
      eventClass: seg.eventClass,
      featureMethod: 'spectral_heuristic' as const,
      confidence: Math.round((seg.confSum / seg.count) * 100) / 100,
      modelVersion: SPECTRAL_AUDIO_HEURISTIC_VERSION,
    }));
}

export interface TimelineSyncVerificationResult {
  readonly syncVerified: boolean;
  readonly syncPrecision: RecordingSyncPrecision;
  readonly buttonToNativeStartDeltaMs: number | null;
  readonly videoFirstFramePtsMs: number | null;
  readonly bleMaxTimestampMs: number | null;
  readonly audioDurationMs: number | null;
  readonly videoDurationMs: number;
  readonly driftWarning: string | null;
}

/**
 * 実測した動画開始時刻・動画長と BLE・音声タイムラインの同期整合性を検証する（第2回レビュー §2）。
 */
export function verifyTimelineSynchronization(params: {
  readonly recordingSync?: RecordingSyncInfo;
  readonly videoDurationMs: number;
  readonly firstFramePtsMs: number | null;
  readonly bleSamples: readonly VideoSyncedScaleSample[];
  readonly audioDurationMs: number | null;
}): TimelineSyncVerificationResult {
  const { recordingSync, videoDurationMs, firstFramePtsMs, bleSamples, audioDurationMs } =
    params;

  const buttonToNativeStartDeltaMs =
    typeof recordingSync?.recButtonPressedMonotonicMs === 'number' &&
    typeof recordingSync?.nativeRecordingStartedMonotonicMs === 'number'
      ? Math.round(
          recordingSync.nativeRecordingStartedMonotonicMs -
            recordingSync.recButtonPressedMonotonicMs,
        )
      : null;

  const effectivePts =
    firstFramePtsMs ?? recordingSync?.videoFirstFramePtsMs ?? null;

  const syncPrecision: RecordingSyncPrecision =
    effectivePts !== null
      ? 'pts_aligned'
      : recordingSync?.nativeRecordingStartedMonotonicMs !== null &&
          recordingSync?.nativeRecordingStartedMonotonicMs !== undefined
        ? 'native_callback_aligned'
        : 'js_button_fallback';

  const bleMaxTimestampMs =
    bleSamples.length > 0
      ? Math.max(...bleSamples.map(s => s.timestampMs))
      : null;

  const warnings: string[] = [];
  if (
    bleMaxTimestampMs !== null &&
    videoDurationMs > 0 &&
    bleMaxTimestampMs > videoDurationMs + 3000
  ) {
    warnings.push(
      `BLE最大タイムスタンプ (${bleMaxTimestampMs}ms) が動画長 (${videoDurationMs}ms) を3秒以上超過しています。`,
    );
  }
  if (
    audioDurationMs !== null &&
    videoDurationMs > 0 &&
    Math.abs(audioDurationMs - videoDurationMs) > 2500
  ) {
    warnings.push(
      `音声長 (${audioDurationMs}ms) と動画長 (${videoDurationMs}ms) の差が2.5秒を超えています。`,
    );
  }
  if (
    buttonToNativeStartDeltaMs !== null &&
    Math.abs(buttonToNativeStartDeltaMs) > 3000
  ) {
    warnings.push(
      `REC押下からネイティブ録画開始までの遅延 (${buttonToNativeStartDeltaMs}ms) が大きいです。`,
    );
  }

  return {
    syncVerified: warnings.length === 0 && videoDurationMs > 0,
    syncPrecision,
    buttonToNativeStartDeltaMs,
    videoFirstFramePtsMs: effectivePts,
    bleMaxTimestampMs,
    audioDurationMs,
    videoDurationMs,
    driftWarning: warnings.length > 0 ? warnings.join(' ') : null,
  };
}
