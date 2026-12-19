import { NativeModules } from 'react-native';
import type { RecordingSyncInfo, RecordingSyncPrecision } from '../domain/brewSession';
import type {
  AudioEventClass,
  AudioEventObservation,
  AudioSpectralFrame,
  VisualStateObservation,
} from '../domain/recognitionObservations';
import type { VideoSyncedScaleSample } from '../domain/timemoreScaleProtocol';

/**
 * 撮影後オンデバイス解析用のメディア抽出・推論境界（第2回レビュー §2）
 *
 * - 外部クラウドAI APIは一切使用しない（完全オンデバイス）。
 * - 未リンクのネイティブ抽出器や未配置モデルについてダミー結果を生成することを厳禁とする。
 * - 音響イベント判定は音量(RMS)のみでは行わず、周波数帯域比・スペクトル重心・平坦度・周期性を用いる。
 */

export const SPECTRAL_AUDIO_HEURISTIC_VERSION =
  'audio-spectral-local-v1.0.0' as const;

export interface SampledVideoFrame {
  readonly timestampMs: number;
  readonly filePath: string;
}

export interface VideoFrameExtractionResult {
  readonly available: boolean;
  readonly frames: readonly SampledVideoFrame[];
  readonly firstFramePtsMs: number | null;
  readonly durationMs: number | null;
  readonly reason: string | null;
}

export interface AudioExtractionResult {
  readonly available: boolean;
  readonly spectralFrames: readonly AudioSpectralFrame[];
  readonly sampleRateHz: number | null;
  readonly durationMs: number | null;
  readonly reason: string | null;
}

export interface VisualStateInferenceResult {
  readonly modelAvailable: boolean;
  readonly modelVersion: string | null;
  readonly observations: readonly VisualStateObservation[];
  readonly reason: string | null;
}

export interface AudioModelInferenceResult {
  readonly modelAvailable: boolean;
  readonly modelVersion: string | null;
  readonly observations: readonly AudioEventObservation[];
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
  ) => Promise<VisualStateInferenceResult>;
  classifyAudioWithModel?: (
    spectralFrames: readonly AudioSpectralFrame[],
  ) => Promise<AudioModelInferenceResult>;
}

interface NativeMediaAnalysisModule {
  extractVideoFrames?: (
    videoPath: string,
    sessionId: string,
    intervalMs: number,
    maxFrames: number,
  ) => Promise<{
    frames?: Array<{ timestampMs: number; filePath: string }>;
    firstFramePtsMs?: number | null;
    durationMs?: number | null;
  }>;
  extractAudioSpectralFeatures?: (
    videoPath: string,
    sessionId: string,
    windowMs: number,
  ) => Promise<{
    spectralFrames?: AudioSpectralFrame[];
    sampleRateHz?: number | null;
    durationMs?: number | null;
  }>;
  classifyDripperVisualStates?: (
    framePaths: string[],
    timestampsMs: number[],
  ) => Promise<{
    modelAvailable?: boolean;
    modelVersion?: string | null;
    observations?: VisualStateObservation[];
  }>;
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
          reason: 'native-video-frame-extractor-not-linked',
        };
      }
      const res = await mod.extractVideoFrames(
        videoPath,
        sessionId,
        options?.intervalMs ?? 2000,
        options?.maxFrames ?? 60,
      );
      return {
        available: true,
        frames: Array.isArray(res?.frames) ? res.frames : [],
        firstFramePtsMs:
          typeof res?.firstFramePtsMs === 'number' ? res.firstFramePtsMs : null,
        durationMs: typeof res?.durationMs === 'number' ? res.durationMs : null,
        reason: null,
      };
    },

    async extractAudioSpectralFeatures(videoPath, sessionId, options) {
      const mod = getNativeMediaAnalysisModule();
      if (!mod || typeof mod.extractAudioSpectralFeatures !== 'function') {
        return {
          available: false,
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
      return {
        available: true,
        spectralFrames: Array.isArray(res?.spectralFrames)
          ? res.spectralFrames
          : [],
        sampleRateHz:
          typeof res?.sampleRateHz === 'number' ? res.sampleRateHz : null,
        durationMs: typeof res?.durationMs === 'number' ? res.durationMs : null,
        reason: null,
      };
    },

    async classifyVisualStatesFromFrames(frames) {
      if (frames.length === 0) {
        return {
          modelAvailable: false,
          modelVersion: null,
          observations: [],
          reason: 'no-video-frames-extracted',
        };
      }
      const mod = getNativeMediaAnalysisModule();
      if (!mod || typeof mod.classifyDripperVisualStates !== 'function') {
        return {
          modelAvailable: false,
          modelVersion: null,
          observations: [],
          reason: 'visual-state-model-not-bundled',
        };
      }
      const res = await mod.classifyDripperVisualStates(
        frames.map(f => f.filePath),
        frames.map(f => f.timestampMs),
      );
      return {
        modelAvailable: Boolean(res?.modelAvailable),
        modelVersion:
          typeof res?.modelVersion === 'string' ? res.modelVersion : null,
        observations: Array.isArray(res?.observations) ? res.observations : [],
        reason: res?.modelAvailable ? null : 'visual-state-model-not-bundled',
      };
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
function classifySingleSpectralFrame(
  frame: AudioSpectralFrame,
): { readonly eventClass: AudioEventClass; readonly confidence: number } {
  if (!frame.isAboveNoiseFloor) {
    return { eventClass: 'ambient_noise', confidence: 0.7 };
  }

  // 電動グラインダー: 中〜高域の強い連続成分＋低いスペクトル平坦度（モーター調波）＋周期変調少
  if (
    frame.midBandRatio >= 0.35 &&
    frame.spectralCentroidHz >= 750 &&
    frame.spectralCentroidHz <= 3200 &&
    frame.spectralFlatness <= 0.42 &&
    frame.rhythmicModulationScore < 0.45
  ) {
    return { eventClass: 'electric_grinder', confidence: 0.82 };
  }

  // 手挽きグラインダー: 中高域の豆破砕音＋明確な回転周期変調（rhythmicModulationScore >= 0.45）
  if (
    frame.midBandRatio + frame.highBandRatio >= 0.55 &&
    frame.spectralCentroidHz >= 900 &&
    frame.rhythmicModulationScore >= 0.45 &&
    frame.spectralFlatness <= 0.65
  ) {
    return { eventClass: 'hand_grinder', confidence: 0.8 };
  }

  // 注湯音: 高域優位かつ高平坦度（広帯域ノイズ的）
  if (
    frame.highBandRatio >= 0.45 &&
    frame.spectralFlatness >= 0.6 &&
    frame.spectralCentroidHz >= 2200
  ) {
    return { eventClass: 'water_pouring', confidence: 0.78 };
  }

  // 液体の廃棄音: 中高域で平坦度中〜高、重心1200-2200Hz
  if (
    frame.midBandRatio >= 0.3 &&
    frame.highBandRatio >= 0.25 &&
    frame.spectralFlatness >= 0.55 &&
    frame.spectralCentroidHz >= 1200 &&
    frame.spectralCentroidHz < 2200
  ) {
    return { eventClass: 'liquid_discard', confidence: 0.72 };
  }

  // ケトル沸騰音: 低〜中域の持続広帯域ノイズ
  if (
    frame.lowBandRatio >= 0.4 &&
    frame.spectralFlatness >= 0.5 &&
    frame.spectralCentroidHz < 1200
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
