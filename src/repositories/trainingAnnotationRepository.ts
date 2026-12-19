import type { BrewProcessEventType } from '../domain/brewSession';
import type {
  AudioEventClass,
  DripperVisualState,
} from '../domain/recognitionObservations';
import type {
  NormalizedRect,
  PlacementZoneId,
} from '../features/camera/constants';
import {
  readSessionTrainingAnnotationsJson,
  saveSessionTrainingAnnotationsJson,
} from './brewSessionRepository';

/**
 * 開発者モード専用：学習サンプル単位アノテーション永続化ストア（第4回レビュー §2）
 *
 * - 工程イベントの確定（ProcessEvent.confirmationStatus）と、個別の画像/音声サンプルの
 *   正解ラベル確定（SampleAnnotationStatus）を厳格に分離する。
 * - 工程から推定したラベルは `candidateLabel` としてのみ保持し、`status: 'confirmed'` に
 *   昇格させるには開発者による明示的な確認・ラベル付けを必要とする。
 * - 一度確定・除外・区間調整したアノテーションは `BrewSessions/<sessionId>/training_annotations.json`
 *   へ永続化し、次回エクスポート時に自動再利用する。
 */

export const TRAINING_ANNOTATION_SCHEMA_VERSION = '2.1.0' as const;

export type SampleAnnotationStatus =
  | 'candidate'
  | 'confirmed'
  | 'excluded'
  | 'deleted';

export type VisualSampleSourceKind = 'process_event' | 'manual_timestamp';
export type AudioSampleSourceKind = 'process_event' | 'manual_range';

/** 負例・環境音の細分類（会話・音楽・換気扇・ケトル・その他生活音 / 第4回レビュー §5） */
export type AudioNegativeCategory =
  | 'conversation'
  | 'music'
  | 'exhaust_fan'
  | 'kettle'
  | 'other_ambient';

export interface EventSnapshotMetadata {
  readonly eventType: BrewProcessEventType;
  readonly startMs: number;
  readonly endMs: number | null;
}

export interface VisualSampleAnnotation {
  /** 決定論的一意キー: `${sessionId}::${eventId}::t${timestampMs}` または `${sessionId}::manual_vis::t${timestampMs}` */
  readonly sampleKey: string;
  readonly eventId: string;
  readonly sourceKind?: VisualSampleSourceKind;
  /** アノテーション更新ごとに単調増加するリビジョン番号（第6回レビュー §1） */
  readonly revision?: number;
  readonly deletedAtIso?: string | null;
  readonly timestampMs: number;
  readonly candidateLabel: DripperVisualState | null;
  readonly confirmedLabel: DripperVisualState | null;
  readonly status: SampleAnnotationStatus;
  /** 手・ケトル・器具による遮蔽があるフレームの明示フラグ */
  readonly occludedByHandOrKettle: boolean;
  /** AI が誤認しやすい難例・負例フレームの明示フラグ（第5回レビュー §6） */
  readonly isHardNegative?: boolean;
  readonly excludeReason: string | null;
  readonly previewImagePath?: string | null;
  /** 確認済み ROI 画像と元動画の厳密紐付け（第5回レビュー §5） */
  readonly videoId?: string | null;
  readonly framePtsMs?: number | null;
  readonly roiZone?: PlacementZoneId | null;
  readonly roiRect?: NormalizedRect | null;
  readonly imageSha256?: string | null;
  readonly preprocessingVersion?: string | null;
  readonly previewVerified?: boolean;
  /** 紐付け先工程イベントのスナップショット（工程変更・削除時の誤適用防止 / 第5回レビュー §4） */
  readonly eventSnapshot?: EventSnapshotMetadata | null;
  readonly updatedAtIso: string;
}

export interface AudioClipAnnotation {
  /** 決定論的一意キー: `${sessionId}::${eventId}` または `${sessionId}::manual_aud::${startMs}_${endMs}` */
  readonly sampleKey: string;
  readonly eventId: string;
  readonly sourceKind?: AudioSampleSourceKind;
  /** アノテーション更新ごとに単調増加するリビジョン番号（第6回レビュー §1） */
  readonly revision?: number;
  readonly deletedAtIso?: string | null;
  readonly originalStartMs: number;
  readonly originalEndMs: number;
  readonly adjustedStartMs: number;
  readonly adjustedEndMs: number;
  readonly candidateLabel: AudioEventClass | null;
  /** 電動/手挽きグラインダー・環境音・判定不能を明示分類 */
  readonly confirmedLabel: AudioEventClass | null;
  readonly negativeCategory: AudioNegativeCategory | null;
  /** 複数音が同時発生する区間の併記ラベル（第5回レビュー §6） */
  readonly overlappingClasses?: readonly AudioEventClass[];
  /** AI が誤認しやすい難例・負例区間の明示フラグ（第5回レビュー §6） */
  readonly isHardNegative?: boolean;
  readonly status: SampleAnnotationStatus;
  readonly excludeReason: string | null;
  readonly previewClipPath?: string | null;
  readonly audioSha256?: string | null;
  readonly playbackVerified?: boolean;
  readonly eventSnapshot?: EventSnapshotMetadata | null;
  readonly updatedAtIso: string;
}

export interface SessionTrainingAnnotations {
  readonly schemaVersion:
    | typeof TRAINING_ANNOTATION_SCHEMA_VERSION
    | '2.0.0'
    | '1.0.0';
  readonly sessionId: string;
  readonly visualAnnotations: Readonly<Record<string, VisualSampleAnnotation>>;
  readonly audioAnnotations: Readonly<Record<string, AudioClipAnnotation>>;
  readonly updatedAtIso: string;
}

export type AnnotationStatusFilter = 'all' | SampleAnnotationStatus;

export interface AnnotationWorkspaceState {
  readonly selectedSessionId: string | null;
  readonly tab: 'visual' | 'audio';
  readonly statusFilter: AnnotationStatusFilter;
  readonly sessionPage: number;
  readonly samplePage: number;
  readonly updatedAtIso: string;
}

const ANNOTATION_WORKSPACE_SENTINEL_ID = '__developer_annotation_workspace__';

export function buildVisualSampleKey(
  sessionId: string,
  eventId: string,
  timestampMs: number,
): string {
  return `${sessionId}::${eventId}::t${Math.max(0, Math.round(timestampMs))}`;
}

export function buildManualVisualSampleKey(
  sessionId: string,
  timestampMs: number,
): string {
  return `${sessionId}::manual_vis::t${Math.max(0, Math.round(timestampMs))}`;
}

export function buildAudioSampleKey(
  sessionId: string,
  eventId: string,
): string {
  return `${sessionId}::${eventId}`;
}

export function buildManualAudioSampleKey(
  sessionId: string,
  startMs: number,
  endMs: number,
): string {
  const s = Math.max(0, Math.round(startMs));
  const e = Math.max(s + 200, Math.round(endMs));
  return `${sessionId}::manual_aud::${s}_${e}`;
}

export function createManualVisualSampleAnnotation(params: {
  readonly sessionId: string;
  readonly timestampMs: number;
  readonly videoId?: string | null;
  readonly roiZone?: PlacementZoneId | null;
  readonly roiRect?: NormalizedRect | null;
  readonly previewImagePath?: string | null;
  readonly imageSha256?: string | null;
  readonly preprocessingVersion?: string | null;
  readonly candidateLabel?: DripperVisualState | null;
  readonly isHardNegative?: boolean;
}): Omit<VisualSampleAnnotation, 'updatedAtIso'> {
  const ts = Math.max(0, Math.round(params.timestampMs));
  return {
    sampleKey: buildManualVisualSampleKey(params.sessionId, ts),
    eventId: `manual_vis_t${ts}`,
    sourceKind: 'manual_timestamp',
    timestampMs: ts,
    candidateLabel: params.candidateLabel ?? null,
    confirmedLabel: null,
    status: 'candidate',
    occludedByHandOrKettle: false,
    isHardNegative: params.isHardNegative ?? false,
    excludeReason: null,
    previewImagePath: params.previewImagePath ?? null,
    videoId: params.videoId ?? null,
    framePtsMs: ts,
    roiZone: params.roiZone ?? 'center-dripper',
    roiRect: params.roiRect ?? null,
    imageSha256: params.imageSha256 ?? null,
    preprocessingVersion: params.preprocessingVersion ?? null,
    previewVerified: Boolean(params.previewImagePath),
    eventSnapshot: null,
  };
}

export function createManualAudioSampleAnnotation(params: {
  readonly sessionId: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly candidateLabel?: AudioEventClass | null;
  readonly negativeCategory?: AudioNegativeCategory | null;
  readonly overlappingClasses?: readonly AudioEventClass[];
  readonly isHardNegative?: boolean;
}): Omit<AudioClipAnnotation, 'updatedAtIso'> {
  const s = Math.max(0, Math.round(params.startMs));
  const e = Math.max(s + 200, Math.round(params.endMs));
  return {
    sampleKey: buildManualAudioSampleKey(params.sessionId, s, e),
    eventId: `manual_aud_${s}_${e}`,
    sourceKind: 'manual_range',
    originalStartMs: s,
    originalEndMs: e,
    adjustedStartMs: s,
    adjustedEndMs: e,
    candidateLabel: params.candidateLabel ?? 'ambient_noise',
    confirmedLabel: null,
    negativeCategory: params.negativeCategory ?? null,
    overlappingClasses: params.overlappingClasses ?? [],
    isHardNegative: params.isHardNegative ?? false,
    status: 'candidate',
    excludeReason: null,
    previewClipPath: null,
    playbackVerified: false,
    eventSnapshot: null,
  };
}

export async function loadAnnotationWorkspaceState(): Promise<AnnotationWorkspaceState | null> {
  const loaded =
    await readSessionTrainingAnnotationsJson<AnnotationWorkspaceState>(
      ANNOTATION_WORKSPACE_SENTINEL_ID,
    ).catch(() => null);
  if (
    loaded &&
    (loaded.tab === 'visual' || loaded.tab === 'audio') &&
    typeof loaded.sessionPage === 'number' &&
    typeof loaded.samplePage === 'number'
  ) {
    return loaded;
  }
  return null;
}

export async function saveAnnotationWorkspaceState(
  state: Omit<AnnotationWorkspaceState, 'updatedAtIso'>,
): Promise<void> {
  const payload: AnnotationWorkspaceState = {
    ...state,
    updatedAtIso: new Date().toISOString(),
  };
  await saveSessionTrainingAnnotationsJson(
    ANNOTATION_WORKSPACE_SENTINEL_ID,
    payload,
  ).catch(() => {});
}

export function createEmptySessionTrainingAnnotations(
  sessionId: string,
): SessionTrainingAnnotations {
  return {
    schemaVersion: TRAINING_ANNOTATION_SCHEMA_VERSION,
    sessionId,
    visualAnnotations: {},
    audioAnnotations: {},
    updatedAtIso: new Date().toISOString(),
  };
}

export async function loadSessionTrainingAnnotations(
  sessionId: string,
): Promise<SessionTrainingAnnotations> {
  const loaded =
    await readSessionTrainingAnnotationsJson<SessionTrainingAnnotations>(
      sessionId,
    );
  if (
    loaded &&
    loaded.sessionId === sessionId &&
    typeof loaded.visualAnnotations === 'object' &&
    typeof loaded.audioAnnotations === 'object'
  ) {
    return loaded;
  }
  return createEmptySessionTrainingAnnotations(sessionId);
}

export async function saveSessionTrainingAnnotations(
  annotations: SessionTrainingAnnotations,
): Promise<SessionTrainingAnnotations> {
  const normalized: SessionTrainingAnnotations = {
    ...annotations,
    schemaVersion: TRAINING_ANNOTATION_SCHEMA_VERSION,
    updatedAtIso: new Date().toISOString(),
  };
  await saveSessionTrainingAnnotationsJson(normalized.sessionId, normalized);
  return normalized;
}

export function upsertVisualAnnotation(
  current: SessionTrainingAnnotations,
  entry: Omit<VisualSampleAnnotation, 'updatedAtIso'>,
): SessionTrainingAnnotations {
  const now = new Date().toISOString();
  const prev = current.visualAnnotations[entry.sampleKey];
  const nextRevision =
    Math.max(prev?.revision ?? 0, entry.revision ?? 0) + 1;
  return {
    ...current,
    visualAnnotations: {
      ...current.visualAnnotations,
      [entry.sampleKey]: {
        ...entry,
        revision: nextRevision,
        deletedAtIso:
          entry.status === 'deleted'
            ? (entry.deletedAtIso ?? now)
            : null,
        updatedAtIso: now,
      },
    },
    updatedAtIso: now,
  };
}

export function upsertAudioAnnotation(
  current: SessionTrainingAnnotations,
  entry: Omit<AudioClipAnnotation, 'updatedAtIso'>,
): SessionTrainingAnnotations {
  const now = new Date().toISOString();
  const prev = current.audioAnnotations[entry.sampleKey];
  const nextRevision =
    Math.max(prev?.revision ?? 0, entry.revision ?? 0) + 1;
  const safeStart = Math.max(0, Math.round(entry.adjustedStartMs));
  const safeEnd = Math.max(safeStart + 200, Math.round(entry.adjustedEndMs));
  return {
    ...current,
    audioAnnotations: {
      ...current.audioAnnotations,
      [entry.sampleKey]: {
        ...entry,
        revision: nextRevision,
        deletedAtIso:
          entry.status === 'deleted'
            ? (entry.deletedAtIso ?? now)
            : null,
        adjustedStartMs: safeStart,
        adjustedEndMs: safeEnd,
        updatedAtIso: now,
      },
    },
    updatedAtIso: now,
  };
}

/**
 * 複数の視覚サンプルへ一括で状態ラベル・確定/除外ステータスを適用する（第4回 §2 / 第6回 §1 リビジョン単調増加）。
 */
export function bulkUpdateVisualAnnotations(
  current: SessionTrainingAnnotations,
  sampleKeys: readonly string[],
  patch: {
    readonly confirmedLabel?: DripperVisualState | null;
    readonly status: SampleAnnotationStatus;
    readonly occludedByHandOrKettle?: boolean;
    readonly excludeReason?: string | null;
  },
): SessionTrainingAnnotations {
  const now = new Date().toISOString();
  const nextMap: Record<string, VisualSampleAnnotation> = {
    ...current.visualAnnotations,
  };
  for (const key of sampleKeys) {
    const existing = nextMap[key];
    if (!existing) {
      continue;
    }
    nextMap[key] = {
      ...existing,
      revision: (existing.revision ?? 0) + 1,
      confirmedLabel:
        patch.confirmedLabel !== undefined
          ? patch.confirmedLabel
          : patch.status === 'excluded' || patch.status === 'deleted'
            ? null
            : existing.confirmedLabel,
      status: patch.status,
      deletedAtIso: patch.status === 'deleted' ? now : null,
      occludedByHandOrKettle:
        patch.occludedByHandOrKettle ?? existing.occludedByHandOrKettle,
      excludeReason:
        patch.excludeReason !== undefined
          ? patch.excludeReason
          : existing.excludeReason,
      updatedAtIso: now,
    };
  }
  return {
    ...current,
    visualAnnotations: nextMap,
    updatedAtIso: now,
  };
}

/**
 * 複数の音声サンプルへ一括で音響クラス・確定/除外ステータスを適用する（第4回 §2 / 第6回 §1 リビジョン単調増加）。
 */
export function bulkUpdateAudioAnnotations(
  current: SessionTrainingAnnotations,
  sampleKeys: readonly string[],
  patch: {
    readonly confirmedLabel?: AudioEventClass | null;
    readonly negativeCategory?: AudioNegativeCategory | null;
    readonly status: SampleAnnotationStatus;
    readonly excludeReason?: string | null;
  },
): SessionTrainingAnnotations {
  const now = new Date().toISOString();
  const nextMap: Record<string, AudioClipAnnotation> = {
    ...current.audioAnnotations,
  };
  for (const key of sampleKeys) {
    const existing = nextMap[key];
    if (!existing) {
      continue;
    }
    nextMap[key] = {
      ...existing,
      revision: (existing.revision ?? 0) + 1,
      confirmedLabel:
        patch.confirmedLabel !== undefined
          ? patch.confirmedLabel
          : patch.status === 'excluded' || patch.status === 'deleted'
            ? null
            : existing.confirmedLabel,
      negativeCategory:
        patch.negativeCategory !== undefined
          ? patch.negativeCategory
          : existing.negativeCategory,
      status: patch.status,
      deletedAtIso: patch.status === 'deleted' ? now : null,
      excludeReason:
        patch.excludeReason !== undefined
          ? patch.excludeReason
          : existing.excludeReason,
      updatedAtIso: now,
    };
  }
  return {
    ...current,
    audioAnnotations: nextMap,
    updatedAtIso: now,
  };
}

export interface AnnotationCollectionSummary {
  readonly totalSessionsAnnotated: number;
  readonly visualConfirmedCount: number;
  readonly visualCandidateCount: number;
  readonly visualExcludedCount: number;
  readonly audioConfirmedCount: number;
  readonly audioCandidateCount: number;
  readonly audioExcludedCount: number;
  readonly visualByClass: Readonly<Record<string, { readonly samples: number; readonly sessions: number }>>;
  readonly audioByClass: Readonly<Record<string, { readonly samples: number; readonly sessions: number }>>;
  readonly bySession: readonly {
    readonly sessionId: string;
    readonly visualConfirmed: number;
    readonly visualCandidate: number;
    readonly audioConfirmed: number;
    readonly audioCandidate: number;
  }[];
}

export function summarizeTrainingAnnotationsAcrossSessions(
  allAnnotations: readonly SessionTrainingAnnotations[],
): AnnotationCollectionSummary {
  let visualConfirmedCount = 0;
  let visualCandidateCount = 0;
  let visualExcludedCount = 0;
  let audioConfirmedCount = 0;
  let audioCandidateCount = 0;
  let audioExcludedCount = 0;

  const visClassSamples: Record<string, number> = {};
  const visClassSessions: Record<string, Set<string>> = {};
  const audClassSamples: Record<string, number> = {};
  const audClassSessions: Record<string, Set<string>> = {};
  const bySession: Array<{
    sessionId: string;
    visualConfirmed: number;
    visualCandidate: number;
    audioConfirmed: number;
    audioCandidate: number;
  }> = [];

  for (const sa of allAnnotations) {
    let sVisConf = 0;
    let sVisCand = 0;
    let sAudConf = 0;
    let sAudCand = 0;

    for (const v of Object.values(sa.visualAnnotations)) {
      if (v.status === 'confirmed' && v.confirmedLabel) {
        visualConfirmedCount += 1;
        sVisConf += 1;
        visClassSamples[v.confirmedLabel] =
          (visClassSamples[v.confirmedLabel] ?? 0) + 1;
        if (!visClassSessions[v.confirmedLabel]) {
          visClassSessions[v.confirmedLabel] = new Set();
        }
        visClassSessions[v.confirmedLabel]!.add(sa.sessionId);
      } else if (v.status === 'excluded') {
        visualExcludedCount += 1;
      } else {
        visualCandidateCount += 1;
        sVisCand += 1;
      }
    }

    for (const a of Object.values(sa.audioAnnotations)) {
      if (a.status === 'confirmed' && a.confirmedLabel) {
        audioConfirmedCount += 1;
        sAudConf += 1;
        audClassSamples[a.confirmedLabel] =
          (audClassSamples[a.confirmedLabel] ?? 0) + 1;
        if (!audClassSessions[a.confirmedLabel]) {
          audClassSessions[a.confirmedLabel] = new Set();
        }
        audClassSessions[a.confirmedLabel]!.add(sa.sessionId);
      } else if (a.status === 'excluded') {
        audioExcludedCount += 1;
      } else {
        audioCandidateCount += 1;
        sAudCand += 1;
      }
    }

    bySession.push({
      sessionId: sa.sessionId,
      visualConfirmed: sVisConf,
      visualCandidate: sVisCand,
      audioConfirmed: sAudConf,
      audioCandidate: sAudCand,
    });
  }

  const visualByClass: Record<string, { samples: number; sessions: number }> = {};
  for (const [k, samples] of Object.entries(visClassSamples)) {
    visualByClass[k] = {
      samples,
      sessions: visClassSessions[k]?.size ?? 0,
    };
  }
  const audioByClass: Record<string, { samples: number; sessions: number }> = {};
  for (const [k, samples] of Object.entries(audClassSamples)) {
    audioByClass[k] = {
      samples,
      sessions: audClassSessions[k]?.size ?? 0,
    };
  }

  return {
    totalSessionsAnnotated: allAnnotations.length,
    visualConfirmedCount,
    visualCandidateCount,
    visualExcludedCount,
    audioConfirmedCount,
    audioCandidateCount,
    audioExcludedCount,
    visualByClass,
    audioByClass,
    bySession,
  };
}
