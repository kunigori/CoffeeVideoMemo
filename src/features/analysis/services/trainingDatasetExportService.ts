import type {
  BrewProcessEventType,
  BrewSession,
  ConfirmationStatus,
  ProcessEvent,
} from '../../../domain/brewSession';
import {
  AUDIO_EVENT_CLASSES,
  AudioEventClass,
  AudioSpectralFrame,
  DRIPPER_VISUAL_STATES,
  DripperVisualState,
} from '../../../domain/recognitionObservations';
import type { TelemetryRecord } from '../../../domain/timemoreScaleProtocol';
import {
  getMediaAnalysisAdapter,
  MediaAnalysisAdapter,
} from '../../../platform/mediaAnalysisService';
import { readSessionTelemetryJsonl } from '../../../repositories/brewSessionRepository';
import {
  AudioNegativeCategory,
  buildAudioSampleKey,
  buildVisualSampleKey,
  loadSessionTrainingAnnotations,
  SampleAnnotationStatus,
  SessionTrainingAnnotations,
} from '../../../repositories/trainingAnnotationRepository';
import { logDiagnostic } from '../../../shared/diagnostics/diagnosticLogger';
import {
  NormalizedRect,
  PlacementZoneId,
} from '../../camera/constants';
import {
  isEventSnapshotDrifted,
  resolveTrainingRoiSpec,
  VISUAL_STATE_PREPROCESSING_VERSION,
} from './trainingSampleSpec';

/**
 * 開発者モード専用：学習データ収集・ポータブル相対パス・ZIP共有サービス（第3回 §3 / 第4回 §1・§2・§3）
 *
 * 厳守ルール:
 * - すべてのファイルパス（framePath / roiCropPath / audioClipPath / manifest.files）は
 *   エクスポートルートからの相対 POSIX パスで保存し、端末固有絶対パスをJSONへ焼き込まない。
 * - 工程イベントの確定と、個別の画像/音声の正解ラベル確定を厳格に区別する。
 *   工程から推定したラベルは候補 (`candidateLabel`) として扱い、開発者が個別確定したラベルのみ
 *   `groundTruthConfirmed: true` として扱う。
 * - 一度確定したアノテーション（`training_annotations.json`）は次回エクスポート時に自動再利用する。
 * - 同一 `sessionId` の Train / Validation / Test 混在を禁止し、再エクスポートによるサンプル重複・
 *   抽出失敗サンプルの有効計上・少数セッション時の空分割を品質レポートで厳密管理する。
 * - 外部送信は一切行わず、ZIP 化＋OS 共有/ファイル保存によりユーザー操作で PC へ移動する。
 */

export const TRAINING_DATASET_SCHEMA_VERSION = '2.1.0' as const;

export type DatasetSplit = 'train' | 'val' | 'test';

export type TrainingDataLicenseType =
  | 'self-captured-commercial-ok'
  | 'self-captured-research-only'
  | 'licensed-partner-dataset'
  | 'unknown';

export type TrainingDataOrigin = 'real_device_capture' | 'synthetic_test';

export interface TrainingDataLicenseInfo {
  readonly consentConfirmed: boolean;
  readonly licenseType: TrainingDataLicenseType;
  readonly ownerLabel: string;
  readonly exportedAtIso: string;
  /** 利用許諾が撤回済みか（第6回レビュー §2） */
  readonly revoked?: boolean;
  /** 本人の許可なき外部送信を禁止するため常に false でローカル書き出しのみ */
  readonly externalUploadAllowed: false;
}

/**
 * 除外・削除・確定解除されたサンプルの履歴レコード（第6回レビュー §1）。
 * 複数エクスポート統合時に古いZIPの確定済みレコードによって復活することを防ぐ。
 */
export interface ExportedAnnotationTombstoneRecord {
  readonly modality: 'visual' | 'audio';
  readonly sampleId: string;
  readonly sampleKey: string;
  readonly sessionId: string;
  readonly split: DatasetSplit;
  readonly annotationStatus: 'excluded' | 'deleted';
  readonly annotationRevision: number;
  readonly annotationUpdatedAtIso: string;
  readonly excludeReason: string | null;
  readonly imageSha256?: string | null;
  readonly audioSha256?: string | null;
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
  readonly sampleKey: string;
  readonly sessionId: string;
  readonly split: DatasetSplit;
  readonly sourceKind?: 'process_event' | 'manual_timestamp';
  readonly videoId?: string;
  readonly framePtsMs?: number;
  readonly timestampMs: number;
  /** エクスポートルートからの相対パス（例: `frames/xxx_full.jpg`） */
  readonly framePath: string;
  readonly roiZone: PlacementZoneId;
  readonly roiRect: NormalizedRect;
  /** エクスポートルートからの相対パス（例: `frames/xxx_roi.jpg`）。ドリッパー状態モデルでは必須 */
  readonly roiCropPath: string;
  readonly imageSha256?: string | null;
  readonly confirmedImageSha256?: string | null;
  readonly preprocessingVersion: string;
  readonly reusedConfirmedPreviewImage?: boolean;
  readonly reconfirmationRequired?: boolean;
  /** 個別確定済みの画像状態ラベル（未確定時は null — 工程確定のみでは埋めない） */
  readonly visualStateLabel: DripperVisualState | null;
  /** 工程から参考推定された候補ラベル（正解ラベルとは明確に分離） */
  readonly candidateVisualStateLabel: DripperVisualState | null;
  readonly annotationStatus: SampleAnnotationStatus;
  readonly annotationRevision?: number;
  readonly annotationUpdatedAtIso?: string;
  readonly dataOrigin?: TrainingDataOrigin;
  readonly groundTruthConfirmed: boolean;
  readonly occludedByHandOrKettle: boolean;
  readonly isHardNegative?: boolean;
  readonly sourceProcessEventId: string;
  readonly processEventLabel: BrewProcessEventType | 'manual_sample';
  readonly processConfirmationStatus: ConfirmationStatus;
  readonly equipment: TrainingSampleEquipmentMeta;
  readonly captureConditions: TrainingCaptureConditionsMeta;
  readonly licenseInfo: TrainingDataLicenseInfo;
}

export interface ExportedAudioClipRecord {
  readonly sampleId: string;
  readonly sampleKey: string;
  readonly sessionId: string;
  readonly split: DatasetSplit;
  readonly sourceKind?: 'process_event' | 'manual_range';
  readonly startMs: number;
  readonly endMs: number;
  /** エクスポートルートからの相対パス（例: `audio/xxx.wav`） */
  readonly audioClipPath: string;
  readonly sampleRateHz: number | null;
  readonly audioSpectralFeatures: readonly AudioSpectralFrame[];
  /** 個別確定済みの音響8クラスラベル（未確定時は null） */
  readonly audioEventLabel: AudioEventClass | null;
  /** 工程から参考推定された候補ラベル */
  readonly candidateAudioEventLabel: AudioEventClass | null;
  readonly negativeCategory: AudioNegativeCategory | null;
  readonly overlappingClasses?: readonly AudioEventClass[];
  readonly isHardNegative?: boolean;
  readonly annotationStatus: SampleAnnotationStatus;
  readonly annotationRevision?: number;
  readonly annotationUpdatedAtIso?: string;
  readonly audioSha256?: string | null;
  readonly dataOrigin?: TrainingDataOrigin;
  readonly groundTruthConfirmed: boolean;
  readonly sourceProcessEventId: string;
  readonly processEventLabel: BrewProcessEventType | 'manual_sample';
  readonly processConfirmationStatus: ConfirmationStatus;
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
  readonly candidateVisualStateLabel: DripperVisualState | null;
  readonly audioEventLabel: AudioEventClass | null;
  readonly candidateAudioEventLabel: AudioEventClass | null;
  readonly startMs: number;
  readonly endMs: number;
  readonly confirmationStatus: ConfirmationStatus;
  /** エクスポートルートからの相対パス配列 */
  readonly framePaths: readonly string[];
  readonly roiCropPaths: readonly string[];
  readonly audioClipPath: string | null;
  readonly audioSpectralFeatures: readonly AudioSpectralFrame[];
  readonly sensorData: TrainingSensorWindow;
  readonly equipment: TrainingSampleEquipmentMeta;
  readonly captureConditions: TrainingCaptureConditionsMeta;
  readonly licenseInfo: TrainingDataLicenseInfo;
}

export interface SplitClassStat {
  readonly samples: number;
  readonly sessions: number;
}

export interface FailedExtractionEntry {
  readonly sampleId: string;
  readonly sessionId: string;
  readonly mediaType: 'visual_frame' | 'audio_clip';
  readonly reason: string;
}

export interface TrainingDatasetQualityReport {
  readonly splitReadiness:
    | 'ready_3way_split'
    | 'insufficient_sessions_for_3way_split';
  readonly emptySplits: readonly DatasetSplit[];
  readonly splitSessionCounts: Readonly<Record<DatasetSplit, number>>;
  readonly visualConfirmedCount: number;
  readonly visualCandidateOnlyCount: number;
  readonly visualExcludedCount: number;
  readonly audioConfirmedCount: number;
  readonly audioCandidateOnlyCount: number;
  readonly audioExcludedCount: number;
  readonly deduplicatedCount: number;
  readonly failedExtractions: readonly FailedExtractionEntry[];
  readonly visualByClassAndSplit: Readonly<
    Record<string, Readonly<Record<DatasetSplit, SplitClassStat>>>
  >;
  readonly audioByClassAndSplit: Readonly<
    Record<string, Readonly<Record<DatasetSplit, SplitClassStat>>>
  >;
  readonly missingVisualClasses: readonly DripperVisualState[];
  readonly missingAudioClasses: readonly AudioEventClass[];
}

export interface TrainingDatasetManifest {
  readonly schemaVersion: typeof TRAINING_DATASET_SCHEMA_VERSION;
  readonly exportId: string;
  /** ポータブル相対パス基準（常に '.'） */
  readonly exportDir: '.';
  readonly pathMode: 'relative_to_export_root';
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
  readonly qualityReport: TrainingDatasetQualityReport;
  readonly files: {
    readonly manifest: 'dataset_manifest.json';
    readonly visualFramesJsonl: 'visual_frames.jsonl';
    readonly audioClipsJsonl: 'audio_clips.jsonl';
    readonly processSegmentsJsonl: 'process_segments.jsonl';
    readonly annotationTombstonesJsonl?: 'annotation_tombstones.jsonl';
  };
}

export interface TrainingExportOptions {
  /** 本人の明示的同意確認（false の場合は即座に拒否） */
  readonly consentConfirmed: boolean;
  readonly licenseType?: TrainingDataLicenseType;
  readonly ownerLabel?: string;
  /** データの由来（実機撮影 vs 合成テストデータの分離 / 第6回レビュー §3） */
  readonly dataOrigin?: TrainingDataOrigin;
  /** 既定 true: RECORD でユーザー確定・修正済み (`confirmed` / `edited`) イベントのみ対象 */
  readonly confirmedOnly?: boolean;
  /** セッション単位の事前ロード済みアノテーション（省略時は端末ストアから自動読込・再利用） */
  readonly annotationsBySession?: Readonly<
    Record<string, SessionTrainingAnnotations>
  >;
  /** テスト・明示確認用の上書きマップ（渡されたキーは確定済みラベルとして扱う） */
  readonly visualStateOverrides?: Readonly<
    Record<string, DripperVisualState | null>
  >;
  readonly audioEventOverrides?: Readonly<
    Record<string, AudioEventClass | null>
  >;
  /** セッション単位の分割を明示指定する場合のマップ（同一sessionIdリーク防止） */
  readonly explicitSessionSplits?: Readonly<Record<string, DatasetSplit>>;
  /** ZIP アーカイブを自動生成するか（既定 true） */
  readonly createZip?: boolean;
  readonly adapter?: MediaAnalysisAdapter;
}

export interface TrainingExportResult {
  readonly manifest: TrainingDatasetManifest;
  /** 端末上の実エクスポートルート（共有・ZIP作成用、JSON内には書き込まない） */
  readonly exportDirAbsolute: string;
  readonly zipPath: string | null;
  readonly zipSizeBytes: number | null;
  readonly visualFrames: readonly ExportedVisualFrameRecord[];
  readonly audioClips: readonly ExportedAudioClipRecord[];
  readonly processSegments: readonly ExportedProcessSegmentRecord[];
  readonly tombstones?: readonly ExportedAnnotationTombstoneRecord[];
  readonly warnings: readonly string[];
}

/**
 * 端末固有の絶対パスからエクスポートルート基準の相対 POSIX パスへ変換する（第4回レビュー §1）。
 */
export function toExportRelativePath(
  rawPath: string | null | undefined,
  exportDirAbsolute: string,
): string | null {
  if (!rawPath || !rawPath.trim()) {
    return null;
  }
  const normRaw = rawPath.trim().replace(/^file:\/\//, '').replace(/\\/g, '/');
  const normRoot = exportDirAbsolute
    .trim()
    .replace(/^file:\/\//, '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '');

  if (normRoot && normRaw.startsWith(`${normRoot}/`)) {
    return normRaw.slice(normRoot.length + 1);
  }
  // 既に相対パスの場合（frames/... や audio/...）
  if (!normRaw.startsWith('/') && !normRaw.includes('://')) {
    return normRaw.replace(/^\.\//, '');
  }
  // 旧形式や別端末パスから frames/ または audio/ 以下を安全抽出
  for (const sub of ['/frames/', '/audio/']) {
    const idx = normRaw.lastIndexOf(sub);
    if (idx >= 0) {
      return normRaw.slice(idx + 1);
    }
  }
  const lastSlash = normRaw.lastIndexOf('/');
  return lastSlash >= 0 ? normRaw.slice(lastSlash + 1) : normRaw;
}

/**
 * 旧形式（v1.0.0 端末絶対パス保存）の JSON / JSONL レコードをポータブル相対パス（v2.0.0）へ安全移行する。
 */
export function migrateLegacyTrainingExportRecord<
  T extends {
    readonly framePath?: string | null;
    readonly roiCropPath?: string | null;
    readonly audioClipPath?: string | null;
    readonly framePaths?: readonly string[];
    readonly roiCropPaths?: readonly string[];
  },
>(record: T, legacyExportDir: string): T {
  const migrated: Record<string, unknown> = { ...record };
  if ('framePath' in record && typeof record.framePath === 'string') {
    migrated.framePath = toExportRelativePath(record.framePath, legacyExportDir);
  }
  if ('roiCropPath' in record && typeof record.roiCropPath === 'string') {
    migrated.roiCropPath = toExportRelativePath(
      record.roiCropPath,
      legacyExportDir,
    );
  }
  if ('audioClipPath' in record && typeof record.audioClipPath === 'string') {
    migrated.audioClipPath = toExportRelativePath(
      record.audioClipPath,
      legacyExportDir,
    );
  }
  if (Array.isArray(record.framePaths)) {
    migrated.framePaths = record.framePaths
      .map(p => toExportRelativePath(p, legacyExportDir))
      .filter((p): p is string => Boolean(p));
  }
  if (Array.isArray(record.roiCropPaths)) {
    migrated.roiCropPaths = record.roiCropPaths
      .map(p => toExportRelativePath(p, legacyExportDir))
      .filter((p): p is string => Boolean(p));
  }
  return migrated as T;
}

function deterministicSessionHash(sessionId: string): number {
  let hash = 17;
  for (let i = 0; i < sessionId.length; i++) {
    hash = (hash * 31 + sessionId.charCodeAt(i)) % 1000003;
  }
  return Math.abs(hash);
}

/**
 * 単一 sessionId の決定論的分割（後方互換API）。
 */
export function assignSessionDatasetSplit(
  sessionId: string,
  explicitSplits?: Readonly<Record<string, DatasetSplit>>,
): DatasetSplit {
  if (explicitSplits && explicitSplits[sessionId]) {
    return explicitSplits[sessionId]!;
  }
  const bucket = deterministicSessionHash(sessionId) % 100;
  if (bucket < 70) {
    return 'train';
  }
  if (bucket < 85) {
    return 'val';
  }
  return 'test';
}

/**
 * セッション集合全体に対するリークゼロ分割（第4回レビュー §3）。
 * - 3セッション以上ある場合: 決定論的ハッシュ順で val / test が空にならないよう最低1セッションずつ割当て。
 * - 3セッション未満の場合: 同一セッションを分割せず train 中心に配置し `insufficient_sessions_for_3way_split` を明示。
 */
export function assignDatasetSplitsForSessions(
  sessionIds: readonly string[],
  explicitSplits?: Readonly<Record<string, DatasetSplit>>,
): {
  readonly splits: Readonly<Record<string, DatasetSplit>>;
  readonly splitReadiness:
    | 'ready_3way_split'
    | 'insufficient_sessions_for_3way_split';
  readonly emptySplits: readonly DatasetSplit[];
} {
  const uniqueIds = Array.from(new Set(sessionIds));
  const splits: Record<string, DatasetSplit> = {};

  if (explicitSplits) {
    for (const sid of uniqueIds) {
      if (explicitSplits[sid]) {
        splits[sid] = explicitSplits[sid]!;
      }
    }
  }

  const unassigned = uniqueIds
    .filter(sid => !splits[sid])
    .sort((a, b) => deterministicSessionHash(a) - deterministicSessionHash(b));

  if (uniqueIds.length < 3) {
    for (const sid of unassigned) {
      splits[sid] = 'train';
    }
  } else {
    // まずハッシュ比率で割り当て、val / test が空なら末尾の未明示セッションを再割当
    const valCountTarget = Math.max(1, Math.round(uniqueIds.length * 0.15));
    const testCountTarget = Math.max(1, Math.round(uniqueIds.length * 0.15));
    let assignedVal = Object.values(splits).filter(s => s === 'val').length;
    let assignedTest = Object.values(splits).filter(s => s === 'test').length;

    for (let i = unassigned.length - 1; i >= 0; i--) {
      const sid = unassigned[i]!;
      if (assignedTest < testCountTarget) {
        splits[sid] = 'test';
        assignedTest += 1;
      } else if (assignedVal < valCountTarget) {
        splits[sid] = 'val';
        assignedVal += 1;
      } else {
        splits[sid] = 'train';
      }
    }
  }

  const allSplits: DatasetSplit[] = ['train', 'val', 'test'];
  const present = new Set(Object.values(splits));
  const emptySplits = allSplits.filter(s => !present.has(s));

  return {
    splits,
    splitReadiness:
      emptySplits.length === 0
        ? 'ready_3way_split'
        : 'insufficient_sessions_for_3way_split',
    emptySplits,
  };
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
 * 工程ラベルから画像単位のドリッパー状態「候補ラベル」を参考推定する（正解確定ではない）。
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
    default:
      return null;
  }
}

/**
 * 工程ラベルから音響イベントクラス（8クラス）の「候補ラベル」を参考推定する。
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
      return null;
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

/**
 * ドリッパー状態認識（9状態）の ROI はアノテーション・書き出し・推論のすべてで
 * `resolveTrainingRoiSpec('dripper_visual_state')` (center-dripper) に完全統一する（第5回レビュー §5）。
 */
function getUnifiedDripperVisualRoi() {
  return resolveTrainingRoiSpec('dripper_visual_state');
}

export function buildSampleTimestampsForEvent(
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

function buildClassSplitStats(
  records: readonly {
    readonly label: string | null;
    readonly split: DatasetSplit;
    readonly sessionId: string;
  }[],
): Record<string, Record<DatasetSplit, SplitClassStat>> {
  const sampleMap: Record<string, Record<DatasetSplit, number>> = {};
  const sessionMap: Record<string, Record<DatasetSplit, Set<string>>> = {};

  for (const r of records) {
    if (!r.label) {
      continue;
    }
    if (!sampleMap[r.label]) {
      sampleMap[r.label] = { train: 0, val: 0, test: 0 };
      sessionMap[r.label] = {
        train: new Set(),
        val: new Set(),
        test: new Set(),
      };
    }
    sampleMap[r.label]![r.split] += 1;
    sessionMap[r.label]![r.split].add(r.sessionId);
  }

  const out: Record<string, Record<DatasetSplit, SplitClassStat>> = {};
  for (const [label, counts] of Object.entries(sampleMap)) {
    const sets = sessionMap[label]!;
    out[label] = {
      train: { samples: counts.train, sessions: sets.train.size },
      val: { samples: counts.val, sessions: sets.val.size },
      test: { samples: counts.test, sessions: sets.test.size },
    };
  }
  return out;
}

/**
 * 確定済み工程と個別アノテーションから、ポータブル相対パス＆品質レポート＆ZIP付きの
 * Colab互換学習データセットを端末ローカルへ書き出す。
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
  const exportDirAbsolute = `${rootDir.replace(/\/+$/, '')}/${exportId}`;
  const framesDirAbsolute = `${exportDirAbsolute}/frames`;
  const audioDirAbsolute = `${exportDirAbsolute}/audio`;

  // 重複セッションを排除し、対象イベントまたは任意アノテーションを持つセッション集合を確定
  const uniqueSessionsById = new Map<string, BrewSession>();
  for (const s of sessions) {
    if (!uniqueSessionsById.has(s.sessionId)) {
      uniqueSessionsById.set(s.sessionId, s);
    }
  }

  const eligibleSessions: Array<{
    readonly session: BrewSession;
    readonly events: readonly ProcessEvent[];
    readonly savedAnnotations: SessionTrainingAnnotations | null;
  }> = [];
  for (const session of uniqueSessionsById.values()) {
    const savedAnnotations =
      options.annotationsBySession?.[session.sessionId] ??
      (await loadSessionTrainingAnnotations(session.sessionId).catch(
        () => null,
      ));
    const evs = (session.processEvents ?? []).filter(ev => {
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
    const hasManualSamples = Boolean(
      savedAnnotations &&
        (Object.values(savedAnnotations.visualAnnotations).some(
          v => v.sourceKind === 'manual_timestamp' && v.status !== 'excluded',
        ) ||
          Object.values(savedAnnotations.audioAnnotations).some(
            a => a.sourceKind === 'manual_range' && a.status !== 'excluded',
          )),
    );
    if (evs.length > 0 || hasManualSamples) {
      eligibleSessions.push({ session, events: evs, savedAnnotations });
    }
  }

  const splitPlan = assignDatasetSplitsForSessions(
    eligibleSessions.map(x => x.session.sessionId),
    options.explicitSessionSplits,
  );
  const sessionSplits = splitPlan.splits;

  const visualFrames: ExportedVisualFrameRecord[] = [];
  const audioClips: ExportedAudioClipRecord[] = [];
  const processSegments: ExportedProcessSegmentRecord[] = [];
  const tombstones: ExportedAnnotationTombstoneRecord[] = [];
  const failedExtractions: FailedExtractionEntry[] = [];
  const warnings: string[] = [];
  const dataOrigin: TrainingDataOrigin =
    options.dataOrigin ?? 'real_device_capture';

  if (splitPlan.splitReadiness === 'insufficient_sessions_for_3way_split') {
    warnings.push(
      `対象セッション数が ${eligibleSessions.length} 件のため Train/Val/Test の3分割を満たせません（空分割: ${splitPlan.emptySplits.join(', ')}）。最低3セッション以上収集してください。`,
    );
  }

  const seenVisualIds = new Set<string>();
  const seenVisualHashesBySession = new Map<string, Set<string>>();
  const seenAudioIds = new Set<string>();
  const seenSegmentIds = new Set<string>();
  let deduplicatedCount = 0;
  let visualExcludedCount = 0;
  let audioExcludedCount = 0;

  const processEventCounts: Record<string, number> = {};
  const visualStateCounts: Record<string, number> = {};
  const audioEventCounts: Record<string, number> = {};

  const unifiedVisualRoi = getUnifiedDripperVisualRoi();

  for (const { session, events, savedAnnotations } of eligibleSessions) {
    const split = sessionSplits[session.sessionId] ?? 'train';
    let sessionHashes = seenVisualHashesBySession.get(session.sessionId);
    if (!sessionHashes) {
      sessionHashes = new Set<string>();
      seenVisualHashesBySession.set(session.sessionId, sessionHashes);
    }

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

    const extractOrReuseVisualSample = async (params: {
      readonly sampleId: string;
      readonly sampleKey: string;
      readonly baseName: string;
      readonly tsMs: number;
      readonly savedPreviewPath?: string | null;
      readonly savedImageSha256?: string | null;
    }): Promise<{
      readonly relFramePath: string;
      readonly relRoiPath: string;
      readonly actualTsMs: number;
      readonly imageSha256: string | null;
      readonly reusedConfirmedPreviewImage: boolean;
    } | null> => {
      // 人間が確認済みの ROI 画像そのものが存在する場合は SHA-256 検証付きでそのままコピー再利用（第5回レビュー §5）
      if (params.savedPreviewPath && adapter.copyConfirmedImageToExport) {
        const destAbs = `${framesDirAbsolute}/${params.baseName}_roi.jpg`;
        const copyRes = await adapter
          .copyConfirmedImageToExport(
            params.savedPreviewPath,
            destAbs,
            params.savedImageSha256 ?? null,
          )
          .catch(() => null);
        if (copyRes?.copied && copyRes.copiedPath) {
          const relRoi = toExportRelativePath(
            copyRes.copiedPath,
            exportDirAbsolute,
          );
          if (relRoi) {
            return {
              relFramePath: relRoi,
              relRoiPath: relRoi,
              actualTsMs: params.tsMs,
              imageSha256: copyRes.sha256 ?? params.savedImageSha256 ?? null,
              reusedConfirmedPreviewImage: true,
            };
          }
        }
      }

      const frameRes = await adapter
        .extractTrainingFrameWithRoi?.(
          session.video.localPath,
          params.tsMs,
          framesDirAbsolute,
          params.baseName,
          unifiedVisualRoi.roiRect,
        )
        .catch(err => {
          failedExtractions.push({
            sampleId: params.sampleId,
            sessionId: session.sessionId,
            mediaType: 'visual_frame',
            reason: err instanceof Error ? err.message : 'frame-extract-error',
          });
          return null;
        });

      const relFramePath = toExportRelativePath(
        frameRes?.framePath,
        exportDirAbsolute,
      );
      const relRoiPath = toExportRelativePath(
        frameRes?.roiCropPath,
        exportDirAbsolute,
      );

      // 第5回レビュー §5: ROI抽出失敗時に全体画像を無条件でドリッパー状態モデルの学習データへ使用しない
      if (!relFramePath || !relRoiPath) {
        if (!failedExtractions.some(f => f.sampleId === params.sampleId)) {
          failedExtractions.push({
            sampleId: params.sampleId,
            sessionId: session.sessionId,
            mediaType: 'visual_frame',
            reason: !relFramePath
              ? 'frame-extractor-returned-null'
              : 'roi-crop-failed-no-fullframe-fallback',
          });
        }
        return null;
      }

      return {
        relFramePath,
        relRoiPath,
        actualTsMs: frameRes?.timestampMs ?? params.tsMs,
        imageSha256: frameRes?.roiSha256 ?? frameRes?.frameSha256 ?? null,
        reusedConfirmedPreviewImage: false,
      };
    };

    for (const ev of events) {
      const defaultStart = Math.max(0, Math.round(ev.startMs));
      const defaultEnd =
        ev.endMs !== null && ev.endMs > defaultStart
          ? Math.round(ev.endMs)
          : defaultStart + 1000;

      const candidateVisual = inferUnambiguousVisualStateLabel(ev.eventType);
      const candidateAudio = inferAudioEventLabelForProcess(
        ev.eventType,
        equipment.millName,
      );

      const roiZone = unifiedVisualRoi.roiZone;
      const roiRect = unifiedVisualRoi.roiRect;
      const timestamps = buildSampleTimestampsForEvent(
        ev,
        session.video.durationMs,
      );

      const extractedFrameRelPaths: string[] = [];
      const extractedRoiRelPaths: string[] = [];
      let segmentConfirmedVisual: DripperVisualState | null = null;

      for (const tsMs of timestamps) {
        const sampleKey = buildVisualSampleKey(
          session.sessionId,
          ev.eventId,
          tsMs,
        );
        const sampleId = `vis_${session.sessionId}_${ev.eventId}_t${tsMs}`;
        if (seenVisualIds.has(sampleId)) {
          deduplicatedCount += 1;
          continue;
        }
        seenVisualIds.add(sampleId);

        const rawSavedVis = savedAnnotations?.visualAnnotations[sampleKey];
        // 工程イベントが変更・大幅シフトしていた場合は旧確定ラベルを誤適用しない（第5回レビュー §4）
        const visDrifted = isEventSnapshotDrifted(
          rawSavedVis?.eventSnapshot,
          ev,
        );
        const savedVis = visDrifted ? undefined : rawSavedVis;
        if (visDrifted && rawSavedVis?.status === 'confirmed') {
          warnings.push(
            `工程変更により旧画像アノテーション (${sampleKey}) の自動再利用を無効化しました。再確認が必要です。`,
          );
        }

        if (savedVis?.status === 'excluded' || savedVis?.status === 'deleted') {
          visualExcludedCount += 1;
          tombstones.push({
            modality: 'visual',
            sampleId,
            sampleKey,
            sessionId: session.sessionId,
            split,
            annotationStatus: savedVis.status,
            annotationRevision: savedVis.revision ?? 1,
            annotationUpdatedAtIso: savedVis.updatedAtIso,
            excludeReason: savedVis.excludeReason,
            imageSha256: savedVis.imageSha256 ?? null,
          });
          continue;
        }

        const hasExplicitOverride =
          options.visualStateOverrides !== undefined &&
          Object.prototype.hasOwnProperty.call(
            options.visualStateOverrides,
            ev.eventId,
          );
        let annotationStatus: SampleAnnotationStatus = hasExplicitOverride
          ? 'confirmed'
          : (savedVis?.status ?? 'candidate');
        // 工程確定のみでは visualStateLabel を確定済みにしない（個別確定または明示上書き時のみ設定）
        let confirmedVisualLabel: DripperVisualState | null =
          hasExplicitOverride
            ? (options.visualStateOverrides![ev.eventId] ?? null)
            : savedVis?.status === 'confirmed'
              ? savedVis.confirmedLabel
              : null;

        const baseName = `${session.sessionId}_${ev.eventId}_t${tsMs}`;
        const extracted = await extractOrReuseVisualSample({
          sampleId,
          sampleKey,
          baseName,
          tsMs,
          savedPreviewPath: savedVis?.previewImagePath ?? null,
          savedImageSha256: savedVis?.imageSha256 ?? null,
        });
        if (!extracted) {
          continue;
        }

        // 第6回レビュー §3: 再抽出画像のハッシュがアノテーション時確認画像と異なる場合は再確認を要求
        let reconfirmationRequired = false;
        if (
          !hasExplicitOverride &&
          annotationStatus === 'confirmed' &&
          savedVis?.imageSha256 &&
          extracted.imageSha256 &&
          savedVis.imageSha256.toLowerCase() !==
            extracted.imageSha256.toLowerCase()
        ) {
          reconfirmationRequired = true;
          annotationStatus = 'candidate';
          confirmedVisualLabel = null;
          warnings.push(
            `再抽出画像のSHA-256が確認済み画像と不一致のため再確認を要求します (${sampleId})。`,
          );
        }

        if (confirmedVisualLabel && !segmentConfirmedVisual) {
          segmentConfirmedVisual = confirmedVisualLabel;
        }

        if (extracted.imageSha256 && sessionHashes.has(extracted.imageSha256)) {
          deduplicatedCount += 1;
          continue;
        }
        if (extracted.imageSha256) {
          sessionHashes.add(extracted.imageSha256);
        }

        extractedFrameRelPaths.push(extracted.relFramePath);
        extractedRoiRelPaths.push(extracted.relRoiPath);

        visualFrames.push({
          sampleId,
          sampleKey,
          sessionId: session.sessionId,
          split,
          sourceKind: 'process_event',
          videoId: session.video.localPath,
          framePtsMs: extracted.actualTsMs,
          timestampMs: extracted.actualTsMs,
          framePath: extracted.relFramePath,
          roiZone,
          roiRect,
          roiCropPath: extracted.relRoiPath,
          imageSha256: extracted.imageSha256,
          confirmedImageSha256: savedVis?.imageSha256 ?? null,
          preprocessingVersion: VISUAL_STATE_PREPROCESSING_VERSION,
          reusedConfirmedPreviewImage: extracted.reusedConfirmedPreviewImage,
          reconfirmationRequired,
          visualStateLabel: confirmedVisualLabel,
          candidateVisualStateLabel: savedVis?.candidateLabel ?? candidateVisual,
          annotationStatus,
          annotationRevision: savedVis?.revision ?? 0,
          annotationUpdatedAtIso: savedVis?.updatedAtIso ?? exportedAtIso,
          dataOrigin,
          groundTruthConfirmed:
            annotationStatus === 'confirmed' && confirmedVisualLabel !== null,
          occludedByHandOrKettle: savedVis?.occludedByHandOrKettle ?? false,
          isHardNegative: savedVis?.isHardNegative ?? false,
          sourceProcessEventId: ev.eventId,
          processEventLabel: ev.eventType,
          processConfirmationStatus: ev.confirmationStatus,
          equipment,
          captureConditions,
          licenseInfo,
        });
        incrementCount(visualStateCounts, confirmedVisualLabel);
      }

      // 音声クリップ抽出（保存済みアノテーションの開始・終了調整値を再利用）
      const audioSampleKey = buildAudioSampleKey(session.sessionId, ev.eventId);
      const audioSampleId = `aud_${session.sessionId}_${ev.eventId}`;
      const rawSavedAud = savedAnnotations?.audioAnnotations[audioSampleKey];
      const audDrifted = isEventSnapshotDrifted(rawSavedAud?.eventSnapshot, ev);
      const savedAud = audDrifted ? undefined : rawSavedAud;
      if (audDrifted && rawSavedAud?.status === 'confirmed') {
        warnings.push(
          `工程変更により旧音声アノテーション (${audioSampleKey}) の自動再利用を無効化しました。再確認が必要です。`,
        );
      }
      const evStart = savedAud?.adjustedStartMs ?? defaultStart;
      const evEnd = savedAud?.adjustedEndMs ?? defaultEnd;

      const overlappingSpectral = sessionSpectralFrames.filter(
        sf => sf.endMs >= evStart && sf.startMs <= evEnd,
      );

      let relAudioClipPath: string | null = null;
      let confirmedAudioLabel: AudioEventClass | null = null;

      if (savedAud?.status === 'excluded' || savedAud?.status === 'deleted') {
        audioExcludedCount += 1;
        tombstones.push({
          modality: 'audio',
          sampleId: audioSampleId,
          sampleKey: audioSampleKey,
          sessionId: session.sessionId,
          split,
          annotationStatus: savedAud.status,
          annotationRevision: savedAud.revision ?? 1,
          annotationUpdatedAtIso: savedAud.updatedAtIso,
          excludeReason: savedAud.excludeReason,
          audioSha256: savedAud.audioSha256 ?? null,
        });
      } else if (seenAudioIds.has(audioSampleId)) {
        deduplicatedCount += 1;
      } else {
        seenAudioIds.add(audioSampleId);

        const hasAudioOverride =
          options.audioEventOverrides !== undefined &&
          Object.prototype.hasOwnProperty.call(
            options.audioEventOverrides,
            ev.eventId,
          );
        const audioAnnotationStatus: SampleAnnotationStatus = hasAudioOverride
          ? 'confirmed'
          : (savedAud?.status ?? 'candidate');
        confirmedAudioLabel = hasAudioOverride
          ? (options.audioEventOverrides![ev.eventId] ?? null)
          : savedAud?.status === 'confirmed'
            ? savedAud.confirmedLabel
            : null;

        if (session.recordingSync?.audioRecorded !== false && evEnd > evStart) {
          const audioBase = `${session.sessionId}_${ev.eventId}_${evStart}_${evEnd}ms`;
          const clipRes = await adapter
            .extractTrainingAudioClipWav?.(
              session.video.localPath,
              evStart,
              evEnd,
              audioDirAbsolute,
              audioBase,
            )
            .catch(err => {
              failedExtractions.push({
                sampleId: audioSampleId,
                sessionId: session.sessionId,
                mediaType: 'audio_clip',
                reason:
                  err instanceof Error ? err.message : 'audio-extract-error',
              });
              return null;
            });

          if (clipRes && clipRes.audioTrackPresent && clipRes.audioClipPath) {
            relAudioClipPath = toExportRelativePath(
              clipRes.audioClipPath,
              exportDirAbsolute,
            );
            if (relAudioClipPath) {
              audioClips.push({
                sampleId: audioSampleId,
                sampleKey: audioSampleKey,
                sessionId: session.sessionId,
                split,
                sourceKind: 'process_event',
                startMs: evStart,
                endMs: evEnd,
                audioClipPath: relAudioClipPath,
                sampleRateHz: clipRes.sampleRateHz,
                audioSpectralFeatures: overlappingSpectral,
                audioEventLabel: confirmedAudioLabel,
                candidateAudioEventLabel:
                  savedAud?.candidateLabel ?? candidateAudio,
                negativeCategory: savedAud?.negativeCategory ?? null,
                overlappingClasses: savedAud?.overlappingClasses ?? [],
                isHardNegative: savedAud?.isHardNegative ?? false,
                annotationStatus: audioAnnotationStatus,
                annotationRevision: savedAud?.revision ?? 0,
                annotationUpdatedAtIso: savedAud?.updatedAtIso ?? exportedAtIso,
                audioSha256: savedAud?.audioSha256 ?? null,
                dataOrigin,
                groundTruthConfirmed:
                  audioAnnotationStatus === 'confirmed' &&
                  confirmedAudioLabel !== null,
                sourceProcessEventId: ev.eventId,
                processEventLabel: ev.eventType,
                processConfirmationStatus: ev.confirmationStatus,
                equipment,
                captureConditions,
                licenseInfo,
              });
              incrementCount(audioEventCounts, confirmedAudioLabel);
            }
          } else if (
            !failedExtractions.some(f => f.sampleId === audioSampleId)
          ) {
            failedExtractions.push({
              sampleId: audioSampleId,
              sessionId: session.sessionId,
              mediaType: 'audio_clip',
              reason: clipRes?.reason ?? 'audio-clip-unavailable',
            });
          }
        }
      }

      const segmentSampleId = `seg_${session.sessionId}_${ev.eventId}`;
      if (seenSegmentIds.has(segmentSampleId)) {
        deduplicatedCount += 1;
        continue;
      }
      seenSegmentIds.add(segmentSampleId);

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
        sampleId: segmentSampleId,
        sessionId: session.sessionId,
        split,
        eventId: ev.eventId,
        processEventLabel: ev.eventType,
        visualStateLabel: segmentConfirmedVisual,
        candidateVisualStateLabel: candidateVisual,
        audioEventLabel: confirmedAudioLabel,
        candidateAudioEventLabel: candidateAudio,
        startMs: evStart,
        endMs: evEnd,
        confirmationStatus: ev.confirmationStatus,
        framePaths: extractedFrameRelPaths,
        roiCropPaths: extractedRoiRelPaths,
        audioClipPath: relAudioClipPath,
        audioSpectralFeatures: overlappingSpectral,
        sensorData,
        equipment,
        captureConditions,
        licenseInfo,
      });
      incrementCount(processEventCounts, ev.eventType);
    }

    // 第5回レビュー §6: 工程イベントに紐づかない任意時刻画像・任意区間負例音声サンプルを書き出す
    if (savedAnnotations) {
      const manualVisuals = Object.values(
        savedAnnotations.visualAnnotations,
      ).filter(v => v.sourceKind === 'manual_timestamp');
      for (const mv of manualVisuals) {
        const sampleId = `vis_${session.sessionId}_${mv.eventId}_t${mv.timestampMs}`;
        if (mv.status === 'excluded' || mv.status === 'deleted') {
          visualExcludedCount += 1;
          tombstones.push({
            modality: 'visual',
            sampleId,
            sampleKey: mv.sampleKey,
            sessionId: session.sessionId,
            split,
            annotationStatus: mv.status,
            annotationRevision: mv.revision ?? 1,
            annotationUpdatedAtIso: mv.updatedAtIso,
            excludeReason: mv.excludeReason,
            imageSha256: mv.imageSha256 ?? null,
          });
          continue;
        }
        if (seenVisualIds.has(sampleId)) {
          deduplicatedCount += 1;
          continue;
        }
        seenVisualIds.add(sampleId);

        const extracted = await extractOrReuseVisualSample({
          sampleId,
          sampleKey: mv.sampleKey,
          baseName: `${session.sessionId}_${mv.eventId}_t${mv.timestampMs}`,
          tsMs: mv.timestampMs,
          savedPreviewPath: mv.previewImagePath ?? null,
          savedImageSha256: mv.imageSha256 ?? null,
        });
        if (!extracted) {
          continue;
        }
        if (extracted.imageSha256 && sessionHashes.has(extracted.imageSha256)) {
          deduplicatedCount += 1;
          continue;
        }
        if (extracted.imageSha256) {
          sessionHashes.add(extracted.imageSha256);
        }

        let mvStatus: SampleAnnotationStatus = mv.status;
        let confirmedLabel =
          mv.status === 'confirmed' ? mv.confirmedLabel : null;
        let reconfirmationRequired = false;
        if (
          mvStatus === 'confirmed' &&
          mv.imageSha256 &&
          extracted.imageSha256 &&
          mv.imageSha256.toLowerCase() !== extracted.imageSha256.toLowerCase()
        ) {
          reconfirmationRequired = true;
          mvStatus = 'candidate';
          confirmedLabel = null;
          warnings.push(
            `再抽出画像のSHA-256が確認済み画像と不一致のため再確認を要求します (${sampleId})。`,
          );
        }
        visualFrames.push({
          sampleId,
          sampleKey: mv.sampleKey,
          sessionId: session.sessionId,
          split,
          sourceKind: 'manual_timestamp',
          videoId: session.video.localPath,
          framePtsMs: extracted.actualTsMs,
          timestampMs: extracted.actualTsMs,
          framePath: extracted.relFramePath,
          roiZone: unifiedVisualRoi.roiZone,
          roiRect: unifiedVisualRoi.roiRect,
          roiCropPath: extracted.relRoiPath,
          imageSha256: extracted.imageSha256,
          confirmedImageSha256: mv.imageSha256 ?? null,
          preprocessingVersion: VISUAL_STATE_PREPROCESSING_VERSION,
          reusedConfirmedPreviewImage: extracted.reusedConfirmedPreviewImage,
          reconfirmationRequired,
          visualStateLabel: confirmedLabel,
          candidateVisualStateLabel: mv.candidateLabel,
          annotationStatus: mvStatus,
          annotationRevision: mv.revision ?? 0,
          annotationUpdatedAtIso: mv.updatedAtIso,
          dataOrigin,
          groundTruthConfirmed:
            mvStatus === 'confirmed' && confirmedLabel !== null,
          occludedByHandOrKettle: mv.occludedByHandOrKettle,
          isHardNegative: mv.isHardNegative ?? false,
          sourceProcessEventId: mv.eventId,
          processEventLabel: 'manual_sample',
          processConfirmationStatus: 'confirmed',
          equipment,
          captureConditions,
          licenseInfo,
        });
        incrementCount(visualStateCounts, confirmedLabel);
      }

      const manualAudios = Object.values(
        savedAnnotations.audioAnnotations,
      ).filter(a => a.sourceKind === 'manual_range');
      for (const ma of manualAudios) {
        const audioSampleId = `aud_${session.sessionId}_${ma.eventId}`;
        if (ma.status === 'excluded' || ma.status === 'deleted') {
          audioExcludedCount += 1;
          tombstones.push({
            modality: 'audio',
            sampleId: audioSampleId,
            sampleKey: ma.sampleKey,
            sessionId: session.sessionId,
            split,
            annotationStatus: ma.status,
            annotationRevision: ma.revision ?? 1,
            annotationUpdatedAtIso: ma.updatedAtIso,
            excludeReason: ma.excludeReason,
            audioSha256: ma.audioSha256 ?? null,
          });
          continue;
        }
        if (seenAudioIds.has(audioSampleId)) {
          deduplicatedCount += 1;
          continue;
        }
        seenAudioIds.add(audioSampleId);

        if (
          session.recordingSync?.audioRecorded !== false &&
          ma.adjustedEndMs > ma.adjustedStartMs
        ) {
          const audioBase = `${session.sessionId}_${ma.eventId}_${ma.adjustedStartMs}_${ma.adjustedEndMs}ms`;
          const clipRes = await adapter
            .extractTrainingAudioClipWav?.(
              session.video.localPath,
              ma.adjustedStartMs,
              ma.adjustedEndMs,
              audioDirAbsolute,
              audioBase,
            )
            .catch(err => {
              failedExtractions.push({
                sampleId: audioSampleId,
                sessionId: session.sessionId,
                mediaType: 'audio_clip',
                reason:
                  err instanceof Error ? err.message : 'audio-extract-error',
              });
              return null;
            });

          if (clipRes && clipRes.audioTrackPresent && clipRes.audioClipPath) {
            const relAudio = toExportRelativePath(
              clipRes.audioClipPath,
              exportDirAbsolute,
            );
            if (relAudio) {
              const confirmedLabel =
                ma.status === 'confirmed' ? ma.confirmedLabel : null;
              const overlappingSpectral = sessionSpectralFrames.filter(
                sf =>
                  sf.endMs >= ma.adjustedStartMs &&
                  sf.startMs <= ma.adjustedEndMs,
              );
              audioClips.push({
                sampleId: audioSampleId,
                sampleKey: ma.sampleKey,
                sessionId: session.sessionId,
                split,
                sourceKind: 'manual_range',
                startMs: ma.adjustedStartMs,
                endMs: ma.adjustedEndMs,
                audioClipPath: relAudio,
                sampleRateHz: clipRes.sampleRateHz,
                audioSpectralFeatures: overlappingSpectral,
                audioEventLabel: confirmedLabel,
                candidateAudioEventLabel: ma.candidateLabel,
                negativeCategory: ma.negativeCategory,
                overlappingClasses: ma.overlappingClasses ?? [],
                isHardNegative: ma.isHardNegative ?? false,
                annotationStatus: ma.status,
                annotationRevision: ma.revision ?? 0,
                annotationUpdatedAtIso: ma.updatedAtIso,
                audioSha256: ma.audioSha256 ?? null,
                dataOrigin,
                groundTruthConfirmed:
                  ma.status === 'confirmed' && confirmedLabel !== null,
                sourceProcessEventId: ma.eventId,
                processEventLabel: 'manual_sample',
                processConfirmationStatus: 'confirmed',
                equipment,
                captureConditions,
                licenseInfo,
              });
              incrementCount(audioEventCounts, confirmedLabel);
            }
          } else if (
            !failedExtractions.some(f => f.sampleId === audioSampleId)
          ) {
            failedExtractions.push({
              sampleId: audioSampleId,
              sessionId: session.sessionId,
              mediaType: 'audio_clip',
              reason: clipRes?.reason ?? 'audio-clip-unavailable',
            });
          }
        }
      }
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

  const confirmedVisualFrames = visualFrames.filter(v => v.groundTruthConfirmed);
  const confirmedAudioClips = audioClips.filter(a => a.groundTruthConfirmed);

  const visualByClassAndSplit = buildClassSplitStats(
    confirmedVisualFrames.map(v => ({
      label: v.visualStateLabel,
      split: v.split,
      sessionId: v.sessionId,
    })),
  );
  const audioByClassAndSplit = buildClassSplitStats(
    confirmedAudioClips.map(a => ({
      label: a.audioEventLabel,
      split: a.split,
      sessionId: a.sessionId,
    })),
  );

  const missingVisualClasses = DRIPPER_VISUAL_STATES.filter(
    cls => !visualByClassAndSplit[cls],
  );
  const missingAudioClasses = AUDIO_EVENT_CLASSES.filter(
    cls => !audioByClassAndSplit[cls],
  );

  const splitSessionCounts: Record<DatasetSplit, number> = {
    train: 0,
    val: 0,
    test: 0,
  };
  for (const sp of Object.values(sessionSplits)) {
    splitSessionCounts[sp] += 1;
  }

  const qualityReport: TrainingDatasetQualityReport = {
    splitReadiness: splitPlan.splitReadiness,
    emptySplits: splitPlan.emptySplits,
    splitSessionCounts,
    visualConfirmedCount: confirmedVisualFrames.length,
    visualCandidateOnlyCount:
      visualFrames.length - confirmedVisualFrames.length,
    visualExcludedCount,
    audioConfirmedCount: confirmedAudioClips.length,
    audioCandidateOnlyCount: audioClips.length - confirmedAudioClips.length,
    audioExcludedCount,
    deduplicatedCount,
    failedExtractions,
    visualByClassAndSplit,
    audioByClassAndSplit,
    missingVisualClasses,
    missingAudioClasses,
  };

  const relFiles = {
    manifest: 'dataset_manifest.json' as const,
    visualFramesJsonl: 'visual_frames.jsonl' as const,
    audioClipsJsonl: 'audio_clips.jsonl' as const,
    processSegmentsJsonl: 'process_segments.jsonl' as const,
    annotationTombstonesJsonl: 'annotation_tombstones.jsonl' as const,
  };

  const manifest: TrainingDatasetManifest = {
    schemaVersion: TRAINING_DATASET_SCHEMA_VERSION,
    exportId,
    exportDir: '.',
    pathMode: 'relative_to_export_root',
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
    qualityReport,
    files: relFiles,
  };

  if (adapter.writeTrainingDatasetFile) {
    await adapter.writeTrainingDatasetFile(
      `${exportDirAbsolute}/${relFiles.visualFramesJsonl}`,
      visualFrames.map(r => JSON.stringify(r)).join('\n') +
        (visualFrames.length > 0 ? '\n' : ''),
    );
    await adapter.writeTrainingDatasetFile(
      `${exportDirAbsolute}/${relFiles.audioClipsJsonl}`,
      audioClips.map(r => JSON.stringify(r)).join('\n') +
        (audioClips.length > 0 ? '\n' : ''),
    );
    await adapter.writeTrainingDatasetFile(
      `${exportDirAbsolute}/${relFiles.processSegmentsJsonl}`,
      processSegments.map(r => JSON.stringify(r)).join('\n') +
        (processSegments.length > 0 ? '\n' : ''),
    );
    await adapter.writeTrainingDatasetFile(
      `${exportDirAbsolute}/${relFiles.annotationTombstonesJsonl}`,
      tombstones.map(r => JSON.stringify(r)).join('\n') +
        (tombstones.length > 0 ? '\n' : ''),
    );
    await adapter.writeTrainingDatasetFile(
      `${exportDirAbsolute}/${relFiles.manifest}`,
      JSON.stringify(manifest, null, 2),
    );
  } else {
    warnings.push(
      'writeTrainingDatasetFile ブリッジが未リンクのため、ファイル書き出しはスキップされました。',
    );
  }

  let zipPath: string | null = null;
  let zipSizeBytes: number | null = null;
  if (options.createZip !== false && adapter.createZipArchive) {
    try {
      const zipDest = `${rootDir.replace(/\/+$/, '')}/${exportId}.zip`;
      const zipRes = await adapter.createZipArchive(exportDirAbsolute, zipDest);
      zipPath = zipRes.zipPath;
      zipSizeBytes = zipRes.sizeBytes;
    } catch (err) {
      warnings.push(
        `ZIPアーカイブ作成に失敗しました: ${err instanceof Error ? err.message : 'unknown'}`,
      );
    }
  }

  logDiagnostic({
    category: 'session',
    level: 'info',
    code: 'training/dataset-exported',
    message: `学習データをポータブル相対パス形式で出力: ${exportId} (sessions=${manifest.counts.sessions}, vis=${manifest.counts.visualFrames}[confirmed=${qualityReport.visualConfirmedCount}], aud=${manifest.counts.audioClips}[confirmed=${qualityReport.audioConfirmedCount}], failed=${failedExtractions.length}, zip=${zipPath ? 'yes' : 'no'})`,
  });

  return {
    manifest,
    exportDirAbsolute,
    zipPath,
    zipSizeBytes,
    visualFrames,
    audioClips,
    processSegments,
    tombstones,
    warnings,
  };
}

/**
 * 書き出した学習データ ZIP を OS の共有シート（AirDrop / ファイルに保存 / PC 転送）で引き渡す（第4回レビュー §1）。
 */
export async function shareTrainingDatasetZip(
  zipPath: string,
  exportId: string,
  adapter?: MediaAnalysisAdapter,
): Promise<{ readonly shared: boolean; readonly filePath: string }> {
  const active = adapter ?? getMediaAnalysisAdapter();
  if (!active.shareLocalFile) {
    throw new Error(
      'OSファイル共有ブリッジ (MediaAnalysisBridge.shareLocalFile) が未リンクです。',
    );
  }
  return active.shareLocalFile(zipPath, `CoffeeVideoMemo Dataset ${exportId}`);
}
