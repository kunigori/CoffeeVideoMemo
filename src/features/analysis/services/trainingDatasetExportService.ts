import type {
  BrewProcessEventType,
  BrewSession,
  ConfirmationStatus,
  ProcessEvent,
} from '../../../domain/brewSession';
import type {
  AudioEventClass,
  AudioSpectralFrame,
  DripperVisualState,
} from '../../../domain/recognitionObservations';
import type { TelemetryRecord } from '../../../domain/timemoreScaleProtocol';
import {
  getMediaAnalysisAdapter,
  MediaAnalysisAdapter,
} from '../../../platform/mediaAnalysisService';
import { readSessionTelemetryJsonl } from '../../../repositories/brewSessionRepository';
import { logDiagnostic } from '../../../shared/diagnostics/diagnosticLogger';
import {
  NormalizedRect,
  PLACEMENT_GUIDE_ZONES,
  PlacementZoneId,
} from '../../camera/constants';

/**
 * 開発者モード専用：学習データ収集・Colab互換エクスポートサービス（第3回レビュー §3）
 *
 * 厳守ルール:
 * - 通常ユーザー画面には一切表示せず、SETTINGS の「開発者モード」配下からのみ実行する。
 * - 本人の明示的同意確認 (`consentConfirmed: true`) がない限りエクスポートを実行しない。
 * - すべて端末ローカル (`TrainingExports/<exportId>/`) へ書き出し、外部サーバー・クラウドへ送信しない。
 * - ドリッパー状態ラベル (`visualStateLabel`: 画像単位9状態) と工程ラベル (`processEventLabel`: 区間単位24種)
 *   および音響イベントラベル (`audioEventLabel`: 8クラス) を厳格に分離し、混同しない。
 * - 同一 `sessionId` 由来のデータが Train / Validation / Test に跨らないことを保証・検証する。
 */

export const TRAINING_DATASET_SCHEMA_VERSION = '1.0.0' as const;

export type DatasetSplit = 'train' | 'val' | 'test';

export type TrainingDataLicenseType =
  | 'self-captured-commercial-ok'
  | 'self-captured-research-only'
  | 'licensed-partner-dataset';

export interface TrainingDataLicenseInfo {
  readonly consentConfirmed: boolean;
  readonly licenseType: TrainingDataLicenseType;
  readonly ownerLabel: string;
  readonly exportedAtIso: string;
  /** 本人の許可なき外部送信を禁止するため常に false でローカル書き出しのみ */
  readonly externalUploadAllowed: false;
}

export interface TrainingSampleEquipmentMeta {
  readonly millName: string | null;
  readonly dripperName: string | null;
  readonly dripperShape: string | null;
}

export interface TrainingCaptureConditionsMeta {
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly aeLocked: boolean | null;
  readonly recordingMode: string | null;
  readonly audioRecorded: boolean | null;
  readonly orientation: 'landscape' | 'portrait';
}

export interface TrainingSensorWindow {
  readonly weightSamples: readonly { readonly t: number; readonly g: number }[];
  readonly flowSamples: readonly { readonly t: number; readonly r: number }[];
  readonly telemetryRecords: readonly TelemetryRecord[];
}

export interface ExportedVisualFrameRecord {
  readonly sampleId: string;
  readonly sessionId: string;
  readonly split: DatasetSplit;
  readonly timestampMs: number;
  readonly framePath: string | null;
  readonly roiZone: PlacementZoneId;
  readonly roiRect: NormalizedRect;
  readonly roiCropPath: string | null;
  /** 画像単位のドリッパー状態ラベル（工程範囲ラベルとは明確に分離。確定不能・対象外は null） */
  readonly visualStateLabel: DripperVisualState | null;
  /** 参照元の工程区間ラベル（状態ラベルと混同禁止） */
  readonly sourceProcessEventId: string;
  readonly processEventLabel: BrewProcessEventType;
  readonly confirmationStatus: ConfirmationStatus;
  readonly equipment: TrainingSampleEquipmentMeta;
  readonly captureConditions: TrainingCaptureConditionsMeta;
  readonly licenseInfo: TrainingDataLicenseInfo;
}

export interface ExportedAudioClipRecord {
  readonly sampleId: string;
  readonly sessionId: string;
  readonly split: DatasetSplit;
  readonly startMs: number;
  readonly endMs: number;
  readonly audioClipPath: string | null;
  readonly sampleRateHz: number | null;
  readonly audioSpectralFeatures: readonly AudioSpectralFrame[];
  /** 音響イベント8クラスラベル（工程ラベルとは分離） */
  readonly audioEventLabel: AudioEventClass | null;
  readonly sourceProcessEventId: string;
  readonly processEventLabel: BrewProcessEventType;
  readonly confirmationStatus: ConfirmationStatus;
  readonly equipment: TrainingSampleEquipmentMeta;
  readonly captureConditions: TrainingCaptureConditionsMeta;
  readonly licenseInfo: TrainingDataLicenseInfo;
}

export interface ExportedProcessSegmentRecord {
  readonly sampleId: string;
  readonly sessionId: string;
  readonly split: DatasetSplit;
  readonly eventId: string;
  readonly processEventLabel: BrewProcessEventType;
  readonly visualStateLabel: DripperVisualState | null;
  readonly audioEventLabel: AudioEventClass | null;
  readonly startMs: number;
  readonly endMs: number;
  readonly confirmationStatus: ConfirmationStatus;
  readonly framePaths: readonly string[];
  readonly roiCropPaths: readonly string[];
  readonly audioClipPath: string | null;
  readonly audioSpectralFeatures: readonly AudioSpectralFrame[];
  readonly sensorData: TrainingSensorWindow;
  readonly equipment: TrainingSampleEquipmentMeta;
  readonly captureConditions: TrainingCaptureConditionsMeta;
  readonly licenseInfo: TrainingDataLicenseInfo;
}

export interface TrainingDatasetManifest {
  readonly schemaVersion: typeof TRAINING_DATASET_SCHEMA_VERSION;
  readonly exportId: string;
  readonly exportDir: string;
  readonly createdAtIso: string;
  readonly colabCompatible: true;
  readonly licenseInfo: TrainingDataLicenseInfo;
  readonly splitPolicy: 'grouped_by_session_id_no_leak';
  readonly sessionSplits: Readonly<Record<string, DatasetSplit>>;
  readonly splitLeakVerified: boolean;
  readonly counts: {
    readonly sessions: number;
    readonly processSegments: number;
    readonly visualFrames: number;
    readonly audioClips: number;
  };
  readonly classCounts: {
    readonly processEvent: Readonly<Record<string, number>>;
    readonly visualState: Readonly<Record<string, number>>;
    readonly audioEvent: Readonly<Record<string, number>>;
  };
  readonly files: {
    readonly manifest: string;
    readonly visualFramesJsonl: string;
    readonly audioClipsJsonl: string;
    readonly processSegmentsJsonl: string;
  };
}

export interface TrainingExportOptions {
  /** 本人の明示的同意確認（false の場合は即座に拒否） */
  readonly consentConfirmed: boolean;
  readonly licenseType?: TrainingDataLicenseType;
  readonly ownerLabel?: string;
  /** 既定 true: RECORD でユーザー確定・修正済み (`confirmed` / `edited`) イベントのみ対象 */
  readonly confirmedOnly?: boolean;
  /** 特定イベントに対する明示的なドリッパー状態ラベル上書き（画像単位9状態） */
  readonly visualStateOverrides?: Readonly<
    Record<string, DripperVisualState | null>
  >;
  /** 特定イベントに対する明示的な音響クラス上書き（8クラス） */
  readonly audioEventOverrides?: Readonly<
    Record<string, AudioEventClass | null>
  >;
  /** セッション単位の分割を明示指定する場合のマップ（同一sessionIdリーク防止） */
  readonly explicitSessionSplits?: Readonly<Record<string, DatasetSplit>>;
  readonly adapter?: MediaAnalysisAdapter;
}

export interface TrainingExportResult {
  readonly manifest: TrainingDatasetManifest;
  readonly visualFrames: readonly ExportedVisualFrameRecord[];
  readonly audioClips: readonly ExportedAudioClipRecord[];
  readonly processSegments: readonly ExportedProcessSegmentRecord[];
  readonly warnings: readonly string[];
}

/**
 * sessionId から決定論的に Train (70%) / Validation (15%) / Test (15%) を割り当てる。
 * 同一 sessionId のサンプルは必ず同一分割に入り、データリークを構造的に防止する。
 */
export function assignSessionDatasetSplit(
  sessionId: string,
  explicitSplits?: Readonly<Record<string, DatasetSplit>>,
): DatasetSplit {
  if (explicitSplits && explicitSplits[sessionId]) {
    return explicitSplits[sessionId]!;
  }
  let hash = 17;
  for (let i = 0; i < sessionId.length; i++) {
    hash = (hash * 31 + sessionId.charCodeAt(i)) % 1000003;
  }
  const bucket = Math.abs(hash) % 100;
  if (bucket < 70) {
    return 'train';
  }
  if (bucket < 85) {
    return 'val';
  }
  return 'test';
}

/**
 * 複数セッションをエクスポートする際、同一 sessionId が複数 split に混在していないことを検証する。
 */
export function verifyNoSessionSplitLeak(
  records: readonly { readonly sessionId: string; readonly split: DatasetSplit }[],
): { readonly leakFree: boolean; readonly leakedSessionIds: readonly string[] } {
  const map = new Map<string, Set<DatasetSplit>>();
  for (const r of records) {
    let set = map.get(r.sessionId);
    if (!set) {
      set = new Set<DatasetSplit>();
      map.set(r.sessionId, set);
    }
    set.add(r.split);
  }
  const leaked: string[] = [];
  for (const [sid, splits] of map.entries()) {
    if (splits.size > 1) {
      leaked.push(sid);
    }
  }
  return { leakFree: leaked.length === 0, leakedSessionIds: leaked };
}

/**
 * 工程ラベルから画像単位のドリッパー状態ラベルを「曖昧さのない場合のみ」参考推定する。
 * grinding（グラインド区間）等の工程範囲ラベルをドリッパー状態ラベルへ混同させず必ず null を返す。
 */
export function inferUnambiguousVisualStateLabel(
  eventType: BrewProcessEventType,
): DripperVisualState | null {
  switch (eventType) {
    case 'set_filter':
      return 'dry_paper';
    case 'bloom_pour':
    case 'brew_pour':
      return 'pouring';
    case 'bloom_wait':
    case 'brew_wait':
    case 'immersion':
    case 'drawdown':
      return 'wet_grounds';
    case 'remove_dripper':
      return 'no_dripper';
    // grinding / weigh_beans / add_grounds / paper_rinse / tare / serve / tasting 等は
    // 単一静止画のドリッパー状態と1対1対応しない（区間内で状態遷移する、またはミル側作業）ため null（要明示アノテーション）
    default:
      return null;
  }
}

/**
 * 工程ラベルから音響イベントクラス（8クラス）の対応を返す（無音・視覚主体の工程は null）。
 */
export function inferAudioEventLabelForProcess(
  eventType: BrewProcessEventType,
  millName: string | null,
): AudioEventClass | null {
  switch (eventType) {
    case 'grinding': {
      const lower = (millName ?? '').toLowerCase();
      if (
        lower.includes('comandante') ||
        lower.includes('1zpresso') ||
        lower.includes('timemore')
      ) {
        return 'hand_grinder';
      }
      return null; // 電動/手挽きが未確定な場合は誤ラベル防止のため null
    }
    case 'heat_water':
      return 'kettle_boiling';
    case 'paper_rinse':
    case 'bloom_pour':
    case 'brew_pour':
      return 'water_pouring';
    case 'discard_rinse_water':
      return 'liquid_discard';
    case 'set_filter':
    case 'remove_dripper':
    case 'adjust_grind_setting':
      return 'equipment_handling';
    default:
      return null;
  }
}

function getZoneRoiRect(zoneId: PlacementZoneId): NormalizedRect {
  const found = PLACEMENT_GUIDE_ZONES.find(z => z.id === zoneId);
  return (
    found?.normalizedRect ?? {
      x: 0.33,
      y: 0.14,
      width: 0.34,
      height: 0.64,
    }
  );
}

function selectTargetZoneForProcess(
  eventType: BrewProcessEventType,
): PlacementZoneId {
  if (eventType === 'grinding' || eventType === 'adjust_grind_setting') {
    return 'left-mill';
  }
  return 'center-dripper';
}

function buildSampleTimestampsForEvent(
  event: ProcessEvent,
  videoDurationMs: number,
): number[] {
  const start = Math.max(0, Math.round(event.startMs));
  const rawEnd =
    event.endMs !== null && event.endMs >= start
      ? Math.round(event.endMs)
      : start;
  const end =
    videoDurationMs > 0 ? Math.min(videoDurationMs, rawEnd) : rawEnd;
  const duration = end - start;
  if (duration < 1500) {
    return [start];
  }
  // 区間の開始付近・中央・終了手前の最大3点をサンプリング（過度な連続フレーム重複を抑制）
  const mid = Math.round((start + end) / 2);
  if (duration < 5000) {
    return [start + Math.round(duration * 0.25), mid];
  }
  return [
    start + Math.round(duration * 0.2),
    mid,
    start + Math.round(duration * 0.8),
  ];
}

function incrementCount(map: Record<string, number>, key: string | null): void {
  if (!key) {
    return;
  }
  map[key] = (map[key] ?? 0) + 1;
}

/**
 * ユーザーが RECORD 画面で確定・編集した工程タイムラインから、
 * 画像フレーム・ROIクロップ・音声クリップ・音響特徴・BLEセンサー窓を含む
 * Colab 互換の学習データセットを端末ローカルへ書き出す。
 */
export async function exportConfirmedSessionsForTraining(
  sessions: readonly BrewSession[],
  options: TrainingExportOptions,
): Promise<TrainingExportResult> {
  if (!options.consentConfirmed) {
    throw new Error(
      '本人の明示的な利用許諾確認（consentConfirmed）が未チェックのため、学習データの書き出しを中止しました。',
    );
  }

  const adapter = options.adapter ?? getMediaAnalysisAdapter();
  const confirmedOnly = options.confirmedOnly ?? true;
  const exportedAtIso = new Date().toISOString();
  const exportId = `export_${exportedAtIso.replace(/[:.]/g, '-').slice(0, 19)}`;

  const licenseInfo: TrainingDataLicenseInfo = {
    consentConfirmed: true,
    licenseType: options.licenseType ?? 'self-captured-commercial-ok',
    ownerLabel: options.ownerLabel?.trim() || 'device-owner-self-captured',
    exportedAtIso,
    externalUploadAllowed: false,
  };

  const rootDir =
    (await adapter.getTrainingExportsRootDirectory?.()) ??
    '/TrainingExports';
  const exportDir = `${rootDir.replace(/\/+$/, '')}/${exportId}`;
  const framesDir = `${exportDir}/frames`;
  const audioDir = `${exportDir}/audio`;

  const visualFrames: ExportedVisualFrameRecord[] = [];
  const audioClips: ExportedAudioClipRecord[] = [];
  const processSegments: ExportedProcessSegmentRecord[] = [];
  const sessionSplits: Record<string, DatasetSplit> = {};
  const warnings: string[] = [];

  const processEventCounts: Record<string, number> = {};
  const visualStateCounts: Record<string, number> = {};
  const audioEventCounts: Record<string, number> = {};

  for (const session of sessions) {
    const eligibleEvents = (session.processEvents ?? []).filter(ev => {
      if (ev.deletedByUser) {
        return false;
      }
      if (confirmedOnly) {
        return (
          ev.confirmationStatus === 'confirmed' ||
          ev.confirmationStatus === 'edited'
        );
      }
      return true;
    });

    if (eligibleEvents.length === 0) {
      continue;
    }

    const split = assignSessionDatasetSplit(
      session.sessionId,
      options.explicitSessionSplits,
    );
    sessionSplits[session.sessionId] = split;

    const equipment: TrainingSampleEquipmentMeta = {
      millName:
        session.equipment.mill.status === 'unrecognized'
          ? null
          : session.equipment.mill.name || null,
      dripperName:
        session.equipment.dripper.status === 'unrecognized'
          ? null
          : session.equipment.dripper.name || null,
      dripperShape: session.equipment.dripper.shape,
    };
    const captureConditions: TrainingCaptureConditionsMeta = {
      width: session.video.width,
      height: session.video.height,
      fps: session.video.fps,
      aeLocked: session.recordingSync?.aeLocked ?? null,
      recordingMode: session.recordingSync?.recordingMode ?? null,
      audioRecorded: session.recordingSync?.audioRecorded ?? null,
      orientation:
        session.video.width >= session.video.height ? 'landscape' : 'portrait',
    };

    const telemetryAll = await readSessionTelemetryJsonl(
      session.sessionId,
    ).catch(() => [] as TelemetryRecord[]);

    // セッション全体の音響スペクトル特徴を取得可能なら1回だけ抽出
    let sessionSpectralFrames: readonly AudioSpectralFrame[] = [];
    if (session.recordingSync?.audioRecorded !== false) {
      const audioFeatRes = await adapter
        .extractAudioSpectralFeatures(
          session.video.localPath,
          `${session.sessionId}_train`,
          { windowMs: 500 },
        )
        .catch(() => null);
      if (audioFeatRes && audioFeatRes.available) {
        sessionSpectralFrames = audioFeatRes.spectralFrames;
      } else if (audioFeatRes && !audioFeatRes.available) {
        warnings.push(
          `セッション ${session.sessionId} の音響特徴抽出をスキップ: ${audioFeatRes.reason ?? 'unavailable'}`,
        );
      }
    }

    for (const ev of eligibleEvents) {
      const evStart = Math.max(0, Math.round(ev.startMs));
      const evEnd =
        ev.endMs !== null && ev.endMs > evStart
          ? Math.round(ev.endMs)
          : evStart + 1000;

      const visualStateLabel =
        options.visualStateOverrides &&
        Object.prototype.hasOwnProperty.call(
          options.visualStateOverrides,
          ev.eventId,
        )
          ? (options.visualStateOverrides[ev.eventId] ?? null)
          : inferUnambiguousVisualStateLabel(ev.eventType);

      const audioEventLabel =
        options.audioEventOverrides &&
        Object.prototype.hasOwnProperty.call(
          options.audioEventOverrides,
          ev.eventId,
        )
          ? (options.audioEventOverrides[ev.eventId] ?? null)
          : inferAudioEventLabelForProcess(ev.eventType, equipment.millName);

      const roiZone = selectTargetZoneForProcess(ev.eventType);
      const roiRect = getZoneRoiRect(roiZone);
      const timestamps = buildSampleTimestampsForEvent(
        ev,
        session.video.durationMs,
      );

      const extractedFramePaths: string[] = [];
      const extractedRoiPaths: string[] = [];

      for (let idx = 0; idx < timestamps.length; idx++) {
        const tsMs = timestamps[idx]!;
        const baseName = `${session.sessionId}_${ev.eventId}_f${idx}_${tsMs}ms`;
        const frameRes = await adapter
          .extractTrainingFrameWithRoi?.(
            session.video.localPath,
            tsMs,
            framesDir,
            baseName,
            roiRect,
          )
          .catch(err => {
            warnings.push(
              `フレーム抽出失敗 (${session.sessionId} @ ${tsMs}ms): ${err instanceof Error ? err.message : 'unknown'}`,
            );
            return null;
          });

        if (frameRes?.framePath) {
          extractedFramePaths.push(frameRes.framePath);
        }
        if (frameRes?.roiCropPath) {
          extractedRoiPaths.push(frameRes.roiCropPath);
        }

        visualFrames.push({
          sampleId: `vis_${baseName}`,
          sessionId: session.sessionId,
          split,
          timestampMs: frameRes?.timestampMs ?? tsMs,
          framePath: frameRes?.framePath ?? null,
          roiZone,
          roiRect,
          roiCropPath: frameRes?.roiCropPath ?? null,
          visualStateLabel,
          sourceProcessEventId: ev.eventId,
          processEventLabel: ev.eventType,
          confirmationStatus: ev.confirmationStatus,
          equipment,
          captureConditions,
          licenseInfo,
        });
        incrementCount(visualStateCounts, visualStateLabel);
      }

      // 区間内の音響クリップ WAV + 重複するスペクトル特徴フレームを紐付け
      const overlappingSpectral = sessionSpectralFrames.filter(
        sf => sf.endMs >= evStart && sf.startMs <= evEnd,
      );
      let audioClipPath: string | null = null;
      let sampleRateHz: number | null = null;
      if (session.recordingSync?.audioRecorded !== false && evEnd > evStart) {
        const audioBase = `${session.sessionId}_${ev.eventId}_${evStart}_${evEnd}ms`;
        const clipRes = await adapter
          .extractTrainingAudioClipWav?.(
            session.video.localPath,
            evStart,
            evEnd,
            audioDir,
            audioBase,
          )
          .catch(err => {
            warnings.push(
              `音声クリップ抽出失敗 (${session.sessionId} ${evStart}-${evEnd}ms): ${err instanceof Error ? err.message : 'unknown'}`,
            );
            return null;
          });
        if (clipRes && clipRes.audioTrackPresent) {
          audioClipPath = clipRes.audioClipPath;
          sampleRateHz = clipRes.sampleRateHz;
        }
      }

      audioClips.push({
        sampleId: `aud_${session.sessionId}_${ev.eventId}`,
        sessionId: session.sessionId,
        split,
        startMs: evStart,
        endMs: evEnd,
        audioClipPath,
        sampleRateHz,
        audioSpectralFeatures: overlappingSpectral,
        audioEventLabel,
        sourceProcessEventId: ev.eventId,
        processEventLabel: ev.eventType,
        confirmationStatus: ev.confirmationStatus,
        equipment,
        captureConditions,
        licenseInfo,
      });
      incrementCount(audioEventCounts, audioEventLabel);

      // 該当区間のBLEセンサーデータ窓
      const sensorData: TrainingSensorWindow = {
        weightSamples: session.weightSamples.filter(
          w => w.t >= evStart - 500 && w.t <= evEnd + 500,
        ),
        flowSamples: session.flowSamples.filter(
          f => f.t >= evStart - 500 && f.t <= evEnd + 500,
        ),
        telemetryRecords: telemetryAll.filter(rec => {
          const offset =
            rec.kind === 'data_gap'
              ? rec.startVideoOffsetMs
              : rec.videoOffsetMs;
          return (
            typeof offset === 'number' &&
            offset >= evStart - 500 &&
            offset <= evEnd + 500
          );
        }),
      };

      processSegments.push({
        sampleId: `seg_${session.sessionId}_${ev.eventId}`,
        sessionId: session.sessionId,
        split,
        eventId: ev.eventId,
        processEventLabel: ev.eventType,
        visualStateLabel,
        audioEventLabel,
        startMs: evStart,
        endMs: evEnd,
        confirmationStatus: ev.confirmationStatus,
        framePaths: extractedFramePaths,
        roiCropPaths: extractedRoiPaths,
        audioClipPath,
        audioSpectralFeatures: overlappingSpectral,
        sensorData,
        equipment,
        captureConditions,
        licenseInfo,
      });
      incrementCount(processEventCounts, ev.eventType);
    }
  }

  // 同一セッション由来のリーク検証（Train / Val / Test の混在ゼロを保証）
  const leakCheck = verifyNoSessionSplitLeak([
    ...visualFrames,
    ...audioClips,
    ...processSegments,
  ]);
  if (!leakCheck.leakFree) {
    throw new Error(
      `データ分割リークを検出しました（同一セッションが複数分割に混在）: ${leakCheck.leakedSessionIds.join(', ')}`,
    );
  }

  const files = {
    manifest: `${exportDir}/dataset_manifest.json`,
    visualFramesJsonl: `${exportDir}/visual_frames.jsonl`,
    audioClipsJsonl: `${exportDir}/audio_clips.jsonl`,
    processSegmentsJsonl: `${exportDir}/process_segments.jsonl`,
  };

  const manifest: TrainingDatasetManifest = {
    schemaVersion: TRAINING_DATASET_SCHEMA_VERSION,
    exportId,
    exportDir,
    createdAtIso: exportedAtIso,
    colabCompatible: true,
    licenseInfo,
    splitPolicy: 'grouped_by_session_id_no_leak',
    sessionSplits,
    splitLeakVerified: leakCheck.leakFree,
    counts: {
      sessions: Object.keys(sessionSplits).length,
      processSegments: processSegments.length,
      visualFrames: visualFrames.length,
      audioClips: audioClips.length,
    },
    classCounts: {
      processEvent: processEventCounts,
      visualState: visualStateCounts,
      audioEvent: audioEventCounts,
    },
    files,
  };

  // JSONL およびマニフェストをローカル書き出し（ネイティブブリッジ利用時）
  if (adapter.writeTrainingDatasetFile) {
    await adapter.writeTrainingDatasetFile(
      files.visualFramesJsonl,
      visualFrames.map(r => JSON.stringify(r)).join('\n') +
        (visualFrames.length > 0 ? '\n' : ''),
    );
    await adapter.writeTrainingDatasetFile(
      files.audioClipsJsonl,
      audioClips.map(r => JSON.stringify(r)).join('\n') +
        (audioClips.length > 0 ? '\n' : ''),
    );
    await adapter.writeTrainingDatasetFile(
      files.processSegmentsJsonl,
      processSegments.map(r => JSON.stringify(r)).join('\n') +
        (processSegments.length > 0 ? '\n' : ''),
    );
    await adapter.writeTrainingDatasetFile(
      files.manifest,
      JSON.stringify(manifest, null, 2),
    );
  } else {
    warnings.push(
      'writeTrainingDatasetFile ブリッジが未リンクのため、ファイル書き出しはスキップされました。',
    );
  }

  logDiagnostic({
    category: 'session',
    level: 'info',
    code: 'training/dataset-exported',
    message: `学習データをローカル書き出ししました: ${exportId} (sessions=${manifest.counts.sessions}, frames=${manifest.counts.visualFrames}, audio=${manifest.counts.audioClips}, segments=${manifest.counts.processSegments})`,
  });

  return {
    manifest,
    visualFrames,
    audioClips,
    processSegments,
    warnings,
  };
}
