import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Image,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import Video, { OnProgressData, VideoRef } from 'react-native-video';
import type { BrewSession } from '../../../domain/brewSession';
import {
  AUDIO_EVENT_CLASSES,
  AudioEventClass,
  DRIPPER_VISUAL_STATES,
  DripperVisualState,
} from '../../../domain/recognitionObservations';
import { getMediaAnalysisAdapter } from '../../../platform/mediaAnalysisService';
import {
  AnnotationCollectionSummary,
  AnnotationStatusFilter,
  AudioNegativeCategory,
  buildAudioSampleKey,
  buildVisualSampleKey,
  bulkUpdateAudioAnnotations,
  bulkUpdateVisualAnnotations,
  createEmptySessionTrainingAnnotations,
  createManualAudioSampleAnnotation,
  createManualVisualSampleAnnotation,
  loadAnnotationWorkspaceState,
  loadSessionTrainingAnnotations,
  saveAnnotationWorkspaceState,
  saveSessionTrainingAnnotations,
  SessionTrainingAnnotations,
  summarizeTrainingAnnotationsAcrossSessions,
  upsertAudioAnnotation,
  upsertVisualAnnotation,
} from '../../../repositories/trainingAnnotationRepository';
import { createThemedStyles, Palette, useAppTheme } from '../../../shared/theme';
import {
  buildSampleTimestampsForEvent,
  inferAudioEventLabelForProcess,
  inferUnambiguousVisualStateLabel,
} from '../../analysis/services/trainingDatasetExportService';
import {
  isEventSnapshotDrifted,
  resolveTrainingRoiSpec,
  VISUAL_STATE_PREPROCESSING_VERSION,
} from '../../analysis/services/trainingSampleSpec';

const SESSION_PAGE_SIZE = 6;
const SAMPLE_PAGE_SIZE = 10;

const VISUAL_STATE_JA: Record<DripperVisualState, string> = {
  no_dripper: 'ドリッパーなし',
  dripper_only: 'ドリッパーのみ',
  dry_paper: '乾ペーパー',
  wet_paper: '濡ペーパー',
  whole_beans: 'コーヒー豆',
  dry_grounds: '乾コーヒー粉',
  wet_grounds: '濡コーヒー粉',
  pouring: '注湯中',
  unknown: '判定不能',
};

const AUDIO_CLASS_JA: Record<AudioEventClass, string> = {
  electric_grinder: '電動ミル',
  hand_grinder: '手挽きミル',
  kettle_boiling: 'ケトル沸騰',
  water_pouring: '注湯音',
  liquid_discard: '液体廃棄',
  equipment_handling: '器具操作',
  ambient_noise: '環境音(負例)',
  unknown: '判定不能',
};

const NEGATIVE_CATEGORY_OPTIONS: readonly {
  readonly id: AudioNegativeCategory;
  readonly label: string;
}[] = [
  { id: 'conversation', label: '会話' },
  { id: 'music', label: '音楽' },
  { id: 'exhaust_fan', label: '換気扇' },
  { id: 'kettle', label: 'ケトル' },
  { id: 'other_ambient', label: '生活音' },
];

const STATUS_FILTER_OPTIONS: readonly {
  readonly id: AnnotationStatusFilter;
  readonly label: string;
}[] = [
  { id: 'all', label: 'すべて' },
  { id: 'candidate', label: '未確定' },
  { id: 'confirmed', label: '確定済' },
  { id: 'excluded', label: '除外済' },
];

export interface DeveloperAnnotationPanelProps {
  readonly sessions: readonly BrewSession[];
}

function formatMsShort(ms: number): string {
  const sec = Math.max(0, ms) / 1000;
  return `${sec.toFixed(1)}s`;
}

function toDisplayImageUri(rawPath: string | null | undefined): string | null {
  if (!rawPath) {
    return null;
  }
  return rawPath.startsWith('file://') ? rawPath : `file://${rawPath}`;
}

/**
 * 開発者モード専用：学習サンプル個別アノテーション画面（第4回 §2 / 第5回 §4・§5・§6）
 *
 * - 全セッション・全サンプルへページングでアクセス可能（8セッション/16件制限を撤廃）。
 * - 未確定フィルタ・前回作業位置の永続復元・任意時刻画像/任意区間負例音声の追加に対応。
 * - ドリッパー状態 ROI (`center-dripper`) をエクスポート・推論と完全統一。
 * - 画像プレビュー失敗・未抽出、または音声再生未確認/失敗のサンプルは正解確定をブロックする。
 */
export function DeveloperAnnotationPanel({
  sessions,
}: DeveloperAnnotationPanelProps): React.JSX.Element {
  const styles = useStyles();
  const APP_THEME = useAppTheme();
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(
    sessions[0]?.sessionId ?? null,
  );
  const [tab, setTab] = useState<'visual' | 'audio'>('visual');
  const [statusFilter, setStatusFilter] =
    useState<AnnotationStatusFilter>('all');
  const [sessionPage, setSessionPage] = useState<number>(0);
  const [samplePage, setSamplePage] = useState<number>(0);
  const [workspaceRestored, setWorkspaceRestored] = useState<boolean>(false);

  const [annotationsMap, setAnnotationsMap] = useState<
    Record<string, SessionTrainingAnnotations>
  >({});
  const [selectedVisualKeys, setSelectedVisualKeys] = useState<string[]>([]);
  const [selectedAudioKeys, setSelectedAudioKeys] = useState<string[]>([]);
  const [bulkVisualLabel, setBulkVisualLabel] =
    useState<DripperVisualState>('pouring');
  const [bulkAudioLabel, setBulkAudioLabel] =
    useState<AudioEventClass>('electric_grinder');
  const [previewBusy, setPreviewBusy] = useState<boolean>(false);
  const [saveFeedback, setSaveFeedback] = useState<string | null>(null);

  // プレビュー読込・音声再生の確認状態（未確認/失敗サンプルの誤確定を防止）
  const [brokenPreviewKeys, setBrokenPreviewKeys] = useState<
    Record<string, boolean>
  >({});
  const [playedAudioKeys, setPlayedAudioKeys] = useState<
    Record<string, boolean>
  >({});
  const [failedAudioKeys, setFailedAudioKeys] = useState<
    Record<string, boolean>
  >({});

  // 任意時刻画像・任意区間負例音声の追加入力（§6）
  const [manualVisSecInput, setManualVisSecInput] = useState<string>('5');
  const [manualAudStartInput, setManualAudStartInput] = useState<string>('0');
  const [manualAudEndInput, setManualAudEndInput] = useState<string>('3');
  const [manualAudNegCat, setManualAudNegCat] =
    useState<AudioNegativeCategory>('other_ambient');

  const audioPlayerRef = useRef<VideoRef>(null);
  const [playingAudio, setPlayingAudio] = useState<{
    readonly sampleKey: string;
    readonly uri: string;
    readonly startMs: number;
    readonly endMs: number;
  } | null>(null);

  // 前回作業位置を復元
  useEffect(() => {
    let mounted = true;
    loadAnnotationWorkspaceState()
      .then(ws => {
        if (!mounted) {
          return;
        }
        if (ws) {
          if (
            ws.selectedSessionId &&
            sessions.some(s => s.sessionId === ws.selectedSessionId)
          ) {
            setSelectedSessionId(ws.selectedSessionId);
          }
          setTab(ws.tab);
          setStatusFilter(ws.statusFilter ?? 'all');
          setSessionPage(Math.max(0, ws.sessionPage));
          setSamplePage(Math.max(0, ws.samplePage));
        }
        setWorkspaceRestored(true);
      })
      .catch(() => {
        if (mounted) {
          setWorkspaceRestored(true);
        }
      });
    return () => {
      mounted = false;
    };
  }, [sessions]);

  // 作業位置を永続保存
  useEffect(() => {
    if (!workspaceRestored) {
      return;
    }
    saveAnnotationWorkspaceState({
      selectedSessionId,
      tab,
      statusFilter,
      sessionPage,
      samplePage,
    }).catch(() => {});
  }, [
    workspaceRestored,
    selectedSessionId,
    tab,
    statusFilter,
    sessionPage,
    samplePage,
  ]);

  // 全セッションの保存済みアノテーションをロードしてクラス別収集状況を集計
  useEffect(() => {
    let mounted = true;
    Promise.all(
      sessions.map(s => loadSessionTrainingAnnotations(s.sessionId)),
    )
      .then(list => {
        if (!mounted) {
          return;
        }
        const map: Record<string, SessionTrainingAnnotations> = {};
        for (const item of list) {
          map[item.sessionId] = item;
        }
        setAnnotationsMap(map);
      })
      .catch(() => {});
    return () => {
      mounted = false;
    };
  }, [sessions]);

  const activeSession = useMemo(
    () =>
      sessions.find(s => s.sessionId === selectedSessionId) ??
      sessions[0] ??
      null,
    [sessions, selectedSessionId],
  );

  // 選択中セッションの工程イベント＋任意追加サンプルを統合（工程変更ドリフト時は自動保護）
  const activeAnnotations: SessionTrainingAnnotations | null = useMemo(() => {
    if (!activeSession) {
      return null;
    }
    const base =
      annotationsMap[activeSession.sessionId] ??
      createEmptySessionTrainingAnnotations(activeSession.sessionId);
    const nextVis = { ...base.visualAnnotations };
    const nextAud = { ...base.audioAnnotations };
    const events = (activeSession.processEvents ?? []).filter(
      e => !e.deletedByUser,
    );
    const eventById = new Map(events.map(e => [e.eventId, e]));
    const millName =
      activeSession.equipment.mill.status === 'unrecognized'
        ? null
        : activeSession.equipment.mill.name || null;
    const roiSpec = resolveTrainingRoiSpec('dripper_visual_state');

    // 既存イベント紐付けアノテーションのドリフト検出（削除・種別変更された工程の誤適用を防止）
    for (const [key, item] of Object.entries(nextVis)) {
      if (item.sourceKind === 'manual_timestamp') {
        continue;
      }
      const curEv = eventById.get(item.eventId);
      if (isEventSnapshotDrifted(item.eventSnapshot, curEv)) {
        nextVis[key] = {
          ...item,
          status: 'candidate',
          confirmedLabel: null,
          excludeReason: 'event_changed_needs_reconfirm',
        };
      }
    }
    for (const [key, item] of Object.entries(nextAud)) {
      if (item.sourceKind === 'manual_range') {
        continue;
      }
      const curEv = eventById.get(item.eventId);
      if (isEventSnapshotDrifted(item.eventSnapshot, curEv)) {
        nextAud[key] = {
          ...item,
          status: 'candidate',
          confirmedLabel: null,
          excludeReason: 'event_changed_needs_reconfirm',
        };
      }
    }

    for (const ev of events) {
      const snapshot = {
        eventType: ev.eventType,
        startMs: ev.startMs,
        endMs: ev.endMs,
      };
      const candidateVis = inferUnambiguousVisualStateLabel(ev.eventType);
      const timestamps = buildSampleTimestampsForEvent(
        ev,
        activeSession.video.durationMs,
      );
      for (const tsMs of timestamps) {
        const key = buildVisualSampleKey(
          activeSession.sessionId,
          ev.eventId,
          tsMs,
        );
        if (!nextVis[key]) {
          nextVis[key] = {
            sampleKey: key,
            eventId: ev.eventId,
            sourceKind: 'process_event',
            timestampMs: tsMs,
            candidateLabel: candidateVis,
            confirmedLabel: null,
            status: 'candidate',
            occludedByHandOrKettle: false,
            isHardNegative: false,
            excludeReason: null,
            previewImagePath: null,
            videoId: activeSession.video.localPath,
            framePtsMs: tsMs,
            roiZone: roiSpec.roiZone,
            roiRect: roiSpec.roiRect,
            imageSha256: null,
            preprocessingVersion: VISUAL_STATE_PREPROCESSING_VERSION,
            previewVerified: false,
            eventSnapshot: snapshot,
            updatedAtIso: base.updatedAtIso,
          };
        }
      }

      const audKey = buildAudioSampleKey(activeSession.sessionId, ev.eventId);
      if (!nextAud[audKey]) {
        const sMs = Math.max(0, Math.round(ev.startMs));
        const eMs =
          ev.endMs !== null && ev.endMs > sMs
            ? Math.round(ev.endMs)
            : sMs + 1000;
        nextAud[audKey] = {
          sampleKey: audKey,
          eventId: ev.eventId,
          sourceKind: 'process_event',
          originalStartMs: sMs,
          originalEndMs: eMs,
          adjustedStartMs: sMs,
          adjustedEndMs: eMs,
          candidateLabel: inferAudioEventLabelForProcess(ev.eventType, millName),
          confirmedLabel: null,
          negativeCategory: null,
          overlappingClasses: [],
          isHardNegative: false,
          status: 'candidate',
          excludeReason: null,
          previewClipPath: null,
          playbackVerified: false,
          eventSnapshot: snapshot,
          updatedAtIso: base.updatedAtIso,
        };
      }
    }

    return {
      ...base,
      visualAnnotations: nextVis,
      audioAnnotations: nextAud,
    };
  }, [activeSession, annotationsMap]);

  const summary: AnnotationCollectionSummary = useMemo(
    () =>
      summarizeTrainingAnnotationsAcrossSessions(Object.values(annotationsMap)),
    [annotationsMap],
  );

  const persistAnnotations = useCallback(
    async (next: SessionTrainingAnnotations, notice: string) => {
      setAnnotationsMap(prev => ({ ...prev, [next.sessionId]: next }));
      try {
        const saved = await saveSessionTrainingAnnotations(next);
        setAnnotationsMap(prev => ({ ...prev, [saved.sessionId]: saved }));
        setSaveFeedback(notice);
      } catch (err) {
        setSaveFeedback(
          `保存エラー: ${err instanceof Error ? err.message : 'unknown'}`,
        );
      }
    },
    [],
  );

  const handleExtractPreviews = useCallback(async () => {
    if (!activeSession || !activeAnnotations) {
      return;
    }
    const adapter = getMediaAnalysisAdapter();
    if (!adapter.extractTrainingFrameWithRoi) {
      setSaveFeedback('プレビュー抽出にはネイティブブリッジが必要です。');
      return;
    }
    setPreviewBusy(true);
    setSaveFeedback(null);
    try {
      const rootDir =
        (await adapter.getTrainingExportsRootDirectory?.()) ??
        '/TrainingExports';
      const previewDir = `${rootDir.replace(/\/+$/, '')}/_annotation_previews/${activeSession.sessionId}`;
      const roiSpec = resolveTrainingRoiSpec('dripper_visual_state');

      let updated = activeAnnotations;
      let extractedCount = 0;
      let failedCount = 0;
      for (const item of Object.values(activeAnnotations.visualAnnotations)) {
        if (item.previewImagePath && item.roiZone === roiSpec.roiZone) {
          continue;
        }
        const res = await adapter
          .extractTrainingFrameWithRoi(
            activeSession.video.localPath,
            item.timestampMs,
            previewDir,
            `prev_${item.eventId}_${item.timestampMs}`,
            roiSpec.roiRect,
          )
          .catch(() => null);
        // §5: ROI切り出し失敗時は全体画像へフォールバックせず失敗扱いとする
        if (res?.roiCropPath) {
          updated = upsertVisualAnnotation(updated, {
            ...item,
            previewImagePath: res.roiCropPath,
            videoId: activeSession.video.localPath,
            framePtsMs: res.timestampMs,
            roiZone: roiSpec.roiZone,
            roiRect: roiSpec.roiRect,
            imageSha256: res.roiSha256 ?? null,
            preprocessingVersion:
              res.preprocessingVersion ?? VISUAL_STATE_PREPROCESSING_VERSION,
            previewVerified: true,
          });
          extractedCount += 1;
        } else {
          failedCount += 1;
        }
      }
      await persistAnnotations(
        updated,
        `ROIプレビュー抽出: 成功 ${extractedCount}件${failedCount > 0 ? ` / 失敗 ${failedCount}件` : ''}`,
      );
    } finally {
      setPreviewBusy(false);
    }
  }, [activeSession, activeAnnotations, persistAnnotations]);

  // §6: 任意時刻のフレームを追加（工程イベント外の負例・遮蔽・無ドリッパー等を収集）
  const handleAddManualVisualSample = useCallback(async () => {
    if (!activeSession || !activeAnnotations) {
      return;
    }
    const sec = Number.parseFloat(manualVisSecInput);
    if (!Number.isFinite(sec) || sec < 0) {
      setSaveFeedback('有効な秒数（0以上）を入力してください。');
      return;
    }
    const tsMs = Math.round(sec * 1000);
    const roiSpec = resolveTrainingRoiSpec('dripper_visual_state');
    const adapter = getMediaAnalysisAdapter();
    let previewPath: string | null = null;
    let imageSha256: string | null = null;
    if (adapter.extractTrainingFrameWithRoi) {
      const rootDir =
        (await adapter.getTrainingExportsRootDirectory?.()) ??
        '/TrainingExports';
      const previewDir = `${rootDir.replace(/\/+$/, '')}/_annotation_previews/${activeSession.sessionId}`;
      const res = await adapter
        .extractTrainingFrameWithRoi(
          activeSession.video.localPath,
          tsMs,
          previewDir,
          `prev_manual_vis_t${tsMs}`,
          roiSpec.roiRect,
        )
        .catch(() => null);
      if (res?.roiCropPath) {
        previewPath = res.roiCropPath;
        imageSha256 = res.roiSha256 ?? null;
      }
    }
    const entry = createManualVisualSampleAnnotation({
      sessionId: activeSession.sessionId,
      timestampMs: tsMs,
      videoId: activeSession.video.localPath,
      roiZone: roiSpec.roiZone,
      roiRect: roiSpec.roiRect,
      previewImagePath: previewPath,
      imageSha256,
      preprocessingVersion: VISUAL_STATE_PREPROCESSING_VERSION,
    });
    const next = upsertVisualAnnotation(activeAnnotations, entry);
    await persistAnnotations(
      next,
      `任意フレーム @ ${formatMsShort(tsMs)} を追加しました`,
    );
  }, [
    activeSession,
    activeAnnotations,
    manualVisSecInput,
    persistAnnotations,
  ]);

  // §6: 任意区間の音声／負例（環境音・会話・音楽・換気扇等）を追加
  const handleAddManualAudioSample = useCallback(async () => {
    if (!activeSession || !activeAnnotations) {
      return;
    }
    const sSec = Number.parseFloat(manualAudStartInput);
    const eSec = Number.parseFloat(manualAudEndInput);
    if (!Number.isFinite(sSec) || !Number.isFinite(eSec) || eSec <= sSec) {
      setSaveFeedback('開始秒 < 終了秒 の有効な区間を入力してください。');
      return;
    }
    const entry = createManualAudioSampleAnnotation({
      sessionId: activeSession.sessionId,
      startMs: Math.round(sSec * 1000),
      endMs: Math.round(eSec * 1000),
      candidateLabel: 'ambient_noise',
      negativeCategory: manualAudNegCat,
    });
    const next = upsertAudioAnnotation(activeAnnotations, entry);
    await persistAnnotations(
      next,
      `任意音声区間 ${sSec.toFixed(1)}s–${eSec.toFixed(1)}s を追加しました`,
    );
  }, [
    activeSession,
    activeAnnotations,
    manualAudStartInput,
    manualAudEndInput,
    manualAudNegCat,
    persistAnnotations,
  ]);

  const handleAudioProgress = useCallback(
    (data: OnProgressData) => {
      if (!playingAudio) {
        return;
      }
      const posMs = data.currentTime * 1000;
      if (posMs >= playingAudio.endMs) {
        setPlayingAudio(null);
      }
    },
    [playingAudio],
  );

  if (sessions.length === 0 || !activeSession || !activeAnnotations) {
    return (
      <View style={styles.container}>
        <Text style={styles.sectionTitle}>学習サンプルアノテーション</Text>
        <Text style={styles.hint}>録画済みセッションがありません。</Text>
      </View>
    );
  }

  const totalSessionPages = Math.max(
    1,
    Math.ceil(sessions.length / SESSION_PAGE_SIZE),
  );
  const safeSessionPage = Math.min(sessionPage, totalSessionPages - 1);
  const pagedSessions = sessions.slice(
    safeSessionPage * SESSION_PAGE_SIZE,
    (safeSessionPage + 1) * SESSION_PAGE_SIZE,
  );

  const allVisualList = Object.values(activeAnnotations.visualAnnotations).sort(
    (a, b) => a.timestampMs - b.timestampMs,
  );
  const allAudioList = Object.values(activeAnnotations.audioAnnotations).sort(
    (a, b) => a.adjustedStartMs - b.adjustedStartMs,
  );

  const filteredVisualList =
    statusFilter === 'all'
      ? allVisualList
      : allVisualList.filter(v => v.status === statusFilter);
  const filteredAudioList =
    statusFilter === 'all'
      ? allAudioList
      : allAudioList.filter(a => a.status === statusFilter);

  const activeListLen =
    tab === 'visual' ? filteredVisualList.length : filteredAudioList.length;
  const totalSamplePages = Math.max(
    1,
    Math.ceil(activeListLen / SAMPLE_PAGE_SIZE),
  );
  const safeSamplePage = Math.min(samplePage, totalSamplePages - 1);
  const pagedVisualList = filteredVisualList.slice(
    safeSamplePage * SAMPLE_PAGE_SIZE,
    (safeSamplePage + 1) * SAMPLE_PAGE_SIZE,
  );
  const pagedAudioList = filteredAudioList.slice(
    safeSamplePage * SAMPLE_PAGE_SIZE,
    (safeSamplePage + 1) * SAMPLE_PAGE_SIZE,
  );

  const isVisualConfirmable = (sampleKey: string): boolean => {
    const item = activeAnnotations.visualAnnotations[sampleKey];
    if (!item) {
      return false;
    }
    return Boolean(item.previewImagePath) && !brokenPreviewKeys[sampleKey];
  };

  const isAudioConfirmable = (sampleKey: string): boolean => {
    const item = activeAnnotations.audioAnnotations[sampleKey];
    if (!item) {
      return false;
    }
    if (failedAudioKeys[sampleKey]) {
      return false;
    }
    return Boolean(item.playbackVerified || playedAudioKeys[sampleKey]);
  };

  return (
    <View style={styles.container}>
      <Text style={styles.sectionTitle}>
        学習アノテーション（全 {sessions.length} セッション）
      </Text>

      {/* クラス別・全体収集状況サマリー */}
      <View style={styles.summaryBox}>
        <Text style={styles.summaryTitle}>
          画像: 確定 {summary.visualConfirmedCount} / 未確定{' '}
          {summary.visualCandidateCount} / 除外 {summary.visualExcludedCount} ｜
          音声: 確定 {summary.audioConfirmedCount} / 未確定{' '}
          {summary.audioCandidateCount} / 除外 {summary.audioExcludedCount}
        </Text>
        <Text style={styles.summaryLine} numberOfLines={2}>
          画像クラス:{' '}
          {Object.keys(summary.visualByClass).length === 0
            ? '0件'
            : Object.entries(summary.visualByClass)
                .map(
                  ([k, v]) =>
                    `${VISUAL_STATE_JA[k as DripperVisualState] ?? k}:${v.samples}(${v.sessions}s)`,
                )
                .join(' / ')}
        </Text>
        <Text style={styles.summaryLine} numberOfLines={2}>
          音声クラス:{' '}
          {Object.keys(summary.audioByClass).length === 0
            ? '0件'
            : Object.entries(summary.audioByClass)
                .map(
                  ([k, v]) =>
                    `${AUDIO_CLASS_JA[k as AudioEventClass] ?? k}:${v.samples}(${v.sessions}s)`,
                )
                .join(' / ')}
        </Text>
      </View>

      {/* 全セッションページング選択（8セッション制限撤廃） */}
      <View style={styles.rowBetween}>
        <Text style={styles.hint}>
          セッション {safeSessionPage + 1}/{totalSessionPages}
        </Text>
        <View style={styles.chipRow}>
          <TouchableOpacity
            accessibilityRole="button"
            accessibilityLabel="前のセッションページ"
            disabled={safeSessionPage <= 0}
            style={[styles.miniChip, safeSessionPage <= 0 && styles.disabledChip]}
            onPress={() => setSessionPage(p => Math.max(0, p - 1))}>
            <Text style={styles.miniChipText}>◀ 前</Text>
          </TouchableOpacity>
          <TouchableOpacity
            accessibilityRole="button"
            accessibilityLabel="次のセッションページ"
            disabled={safeSessionPage >= totalSessionPages - 1}
            style={[
              styles.miniChip,
              safeSessionPage >= totalSessionPages - 1 && styles.disabledChip,
            ]}
            onPress={() =>
              setSessionPage(p => Math.min(totalSessionPages - 1, p + 1))
            }>
            <Text style={styles.miniChipText}>次 ▶</Text>
          </TouchableOpacity>
        </View>
      </View>

      <View style={styles.chipRow}>
        {pagedSessions.map(s => {
          const active = s.sessionId === activeSession.sessionId;
          return (
            <TouchableOpacity
              key={s.sessionId}
              accessibilityRole="button"
              accessibilityLabel={`セッション ${s.sessionId} を選択`}
              style={[styles.chip, active && styles.chipActive]}
              onPress={() => {
                setSelectedSessionId(s.sessionId);
                setSelectedVisualKeys([]);
                setSelectedAudioKeys([]);
                setSamplePage(0);
                setPlayingAudio(null);
              }}>
              <Text
                style={[styles.chipText, active && styles.chipTextActive]}
                numberOfLines={1}>
                {s.sessionId.slice(-10)}
              </Text>
            </TouchableOpacity>
          );
        })}
      </View>

      {/* 画像 / 音声タブ + ステータス絞り込み */}
      <View style={styles.rowBetween}>
        <View style={styles.chipRow}>
          <TouchableOpacity
            accessibilityRole="button"
            accessibilityLabel="画像状態タブ"
            style={[styles.chip, tab === 'visual' && styles.chipActive]}
            onPress={() => {
              setTab('visual');
              setSamplePage(0);
            }}>
            <Text
              style={[
                styles.chipText,
                tab === 'visual' && styles.chipTextActive,
              ]}>
              画像 ({allVisualList.length})
            </Text>
          </TouchableOpacity>
          <TouchableOpacity
            accessibilityRole="button"
            accessibilityLabel="音声クリップタブ"
            style={[styles.chip, tab === 'audio' && styles.chipActive]}
            onPress={() => {
              setTab('audio');
              setSamplePage(0);
            }}>
            <Text
              style={[
                styles.chipText,
                tab === 'audio' && styles.chipTextActive,
              ]}>
              音声 ({allAudioList.length})
            </Text>
          </TouchableOpacity>
        </View>

        {tab === 'visual' ? (
          <TouchableOpacity
            accessibilityRole="button"
            accessibilityLabel="ROIプレビュー抽出"
            disabled={previewBusy}
            style={styles.chip}
            onPress={() => {
              handleExtractPreviews().catch(() => {});
            }}>
            <Text style={styles.chipText}>
              {previewBusy ? '抽出中...' : 'ROI抽出'}
            </Text>
          </TouchableOpacity>
        ) : null}
      </View>

      {/* 絞り込みフィルタ */}
      <View style={styles.chipRow}>
        {STATUS_FILTER_OPTIONS.map(opt => (
          <TouchableOpacity
            key={opt.id}
            accessibilityRole="button"
            accessibilityLabel={`絞り込み: ${opt.label}`}
            style={[
              styles.miniChip,
              statusFilter === opt.id && styles.chipActive,
            ]}
            onPress={() => {
              setStatusFilter(opt.id);
              setSamplePage(0);
            }}>
            <Text
              style={[
                styles.miniChipText,
                statusFilter === opt.id && styles.chipTextActive,
              ]}>
              {opt.label}
            </Text>
          </TouchableOpacity>
        ))}
      </View>

      {/* §6: 任意時刻フレーム / 任意区間・負例音声の追加フォーム */}
      {tab === 'visual' ? (
        <View style={styles.manualRow}>
          <Text style={styles.hint}>任意秒:</Text>
          <TextInput
            value={manualVisSecInput}
            onChangeText={setManualVisSecInput}
            keyboardType="numeric"
            accessibilityLabel="任意フレーム抽出秒数"
            style={styles.numInput}
            placeholder="5.0"
            placeholderTextColor={APP_THEME.textMuted}
          />
          <TouchableOpacity
            accessibilityRole="button"
            accessibilityLabel="任意時刻のROIフレームを追加"
            style={styles.chip}
            onPress={() => {
              handleAddManualVisualSample().catch(() => {});
            }}>
            <Text style={styles.chipText}>+ 任意フレーム追加</Text>
          </TouchableOpacity>
        </View>
      ) : (
        <View style={styles.manualBox}>
          <View style={styles.manualRow}>
            <Text style={styles.hint}>区間(秒):</Text>
            <TextInput
              value={manualAudStartInput}
              onChangeText={setManualAudStartInput}
              keyboardType="numeric"
              accessibilityLabel="任意音声開始秒"
              style={styles.numInput}
              placeholder="0"
              placeholderTextColor={APP_THEME.textMuted}
            />
            <Text style={styles.hint}>〜</Text>
            <TextInput
              value={manualAudEndInput}
              onChangeText={setManualAudEndInput}
              keyboardType="numeric"
              accessibilityLabel="任意音声終了秒"
              style={styles.numInput}
              placeholder="3"
              placeholderTextColor={APP_THEME.textMuted}
            />
            <TouchableOpacity
              accessibilityRole="button"
              accessibilityLabel="任意区間・負例音声を追加"
              style={styles.chip}
              onPress={() => {
                handleAddManualAudioSample().catch(() => {});
              }}>
              <Text style={styles.chipText}>+ 任意/負例追加</Text>
            </TouchableOpacity>
          </View>
          <View style={styles.chipRow}>
            {NEGATIVE_CATEGORY_OPTIONS.map(opt => (
              <TouchableOpacity
                key={opt.id}
                style={[
                  styles.miniChip,
                  manualAudNegCat === opt.id && styles.chipWarn,
                ]}
                onPress={() => setManualAudNegCat(opt.id)}>
                <Text style={styles.miniChipText}>{opt.label}</Text>
              </TouchableOpacity>
            ))}
          </View>
        </View>
      )}

      {/* 一括ラベル付けバー（対象プレビュー確認付き / §4） */}
      {tab === 'visual' && selectedVisualKeys.length > 0 ? (
        <View style={styles.bulkBox}>
          <Text style={styles.bulkTitle}>
            選択 {selectedVisualKeys.length} 件（確認済プレビューのみ確定可）
          </Text>
          <View style={styles.chipRow}>
            {selectedVisualKeys.map(k => {
              const it = activeAnnotations.visualAnnotations[k];
              const uri = toDisplayImageUri(it?.previewImagePath);
              return uri && !brokenPreviewKeys[k] ? (
                <Image
                  key={k}
                  source={{ uri }}
                  style={styles.bulkThumb}
                  resizeMode="cover"
                />
              ) : (
                <View key={k} style={styles.bulkThumbMissing}>
                  <Text style={styles.miniChipText}>未確認</Text>
                </View>
              );
            })}
          </View>
          <View style={styles.chipRow}>
            {DRIPPER_VISUAL_STATES.map(st => (
              <TouchableOpacity
                key={st}
                style={[
                  styles.miniChip,
                  bulkVisualLabel === st && styles.chipActive,
                ]}
                onPress={() => setBulkVisualLabel(st)}>
                <Text
                  style={[
                    styles.miniChipText,
                    bulkVisualLabel === st && styles.chipTextActive,
                  ]}>
                  {VISUAL_STATE_JA[st]}
                </Text>
              </TouchableOpacity>
            ))}
          </View>
          <View style={styles.chipRow}>
            <TouchableOpacity
              accessibilityRole="button"
              accessibilityLabel="確認済み画像を一括確定"
              style={[styles.chip, styles.chipActive]}
              onPress={() => {
                const confirmable =
                  selectedVisualKeys.filter(isVisualConfirmable);
                if (confirmable.length === 0) {
                  setSaveFeedback(
                    'プレビュー未抽出/読込失敗のため確定できません（先にROI抽出してください）。',
                  );
                  return;
                }
                const next = bulkUpdateVisualAnnotations(
                  activeAnnotations,
                  confirmable,
                  { confirmedLabel: bulkVisualLabel, status: 'confirmed' },
                );
                const skipped = selectedVisualKeys.length - confirmable.length;
                persistAnnotations(
                  next,
                  `画像 ${confirmable.length}件確定${skipped > 0 ? `（未確認${skipped}件スキップ）` : ''}`,
                );
                setSelectedVisualKeys([]);
              }}>
              <Text style={[styles.chipText, styles.chipTextActive]}>
                一括確定
              </Text>
            </TouchableOpacity>
            <TouchableOpacity
              accessibilityRole="button"
              accessibilityLabel="選択中の画像を一括除外"
              style={styles.excludeBtn}
              onPress={() => {
                const next = bulkUpdateVisualAnnotations(
                  activeAnnotations,
                  selectedVisualKeys,
                  { status: 'excluded', excludeReason: 'bulk_excluded' },
                );
                persistAnnotations(
                  next,
                  `画像 ${selectedVisualKeys.length} 件を一括除外`,
                );
                setSelectedVisualKeys([]);
              }}>
              <Text style={styles.excludeBtnText}>一括除外</Text>
            </TouchableOpacity>
          </View>
        </View>
      ) : null}

      {tab === 'audio' && selectedAudioKeys.length > 0 ? (
        <View style={styles.bulkBox}>
          <Text style={styles.bulkTitle}>
            選択 {selectedAudioKeys.length} 件（再生確認済みのみ確定可）
          </Text>
          <View style={styles.chipRow}>
            {selectedAudioKeys.map(k => {
              const it = activeAnnotations.audioAnnotations[k];
              const ok = isAudioConfirmable(k);
              return (
                <Text key={k} style={styles.miniChipText}>
                  {it
                    ? `${formatMsShort(it.adjustedStartMs)}–${formatMsShort(it.adjustedEndMs)}${ok ? '✓' : '未再生'}`
                    : k}
                </Text>
              );
            })}
          </View>
          <View style={styles.chipRow}>
            {AUDIO_EVENT_CLASSES.map(cls => (
              <TouchableOpacity
                key={cls}
                style={[
                  styles.miniChip,
                  bulkAudioLabel === cls && styles.chipActive,
                ]}
                onPress={() => setBulkAudioLabel(cls)}>
                <Text
                  style={[
                    styles.miniChipText,
                    bulkAudioLabel === cls && styles.chipTextActive,
                  ]}>
                  {AUDIO_CLASS_JA[cls]}
                </Text>
              </TouchableOpacity>
            ))}
          </View>
          <View style={styles.chipRow}>
            <TouchableOpacity
              accessibilityRole="button"
              accessibilityLabel="再生確認済み音声を一括確定"
              style={[styles.chip, styles.chipActive]}
              onPress={() => {
                const confirmable =
                  selectedAudioKeys.filter(isAudioConfirmable);
                if (confirmable.length === 0) {
                  setSaveFeedback(
                    '再生未確認または再生失敗のため確定できません（先に区間再生してください）。',
                  );
                  return;
                }
                const next = bulkUpdateAudioAnnotations(
                  activeAnnotations,
                  confirmable,
                  { confirmedLabel: bulkAudioLabel, status: 'confirmed' },
                );
                const skipped = selectedAudioKeys.length - confirmable.length;
                persistAnnotations(
                  next,
                  `音声 ${confirmable.length}件確定${skipped > 0 ? `（未再生${skipped}件スキップ）` : ''}`,
                );
                setSelectedAudioKeys([]);
              }}>
              <Text style={[styles.chipText, styles.chipTextActive]}>
                一括確定
              </Text>
            </TouchableOpacity>
            <TouchableOpacity
              accessibilityRole="button"
              accessibilityLabel="選択中の音声を一括除外"
              style={styles.excludeBtn}
              onPress={() => {
                const next = bulkUpdateAudioAnnotations(
                  activeAnnotations,
                  selectedAudioKeys,
                  { status: 'excluded', excludeReason: 'bulk_excluded' },
                );
                persistAnnotations(
                  next,
                  `音声 ${selectedAudioKeys.length} 件を一括除外`,
                );
                setSelectedAudioKeys([]);
              }}>
              <Text style={styles.excludeBtnText}>一括除外</Text>
            </TouchableOpacity>
          </View>
        </View>
      ) : null}

      {/* サンプルページング */}
      <View style={styles.rowBetween}>
        <Text style={styles.hint}>
          表示 {activeListLen}件（{safeSamplePage + 1}/{totalSamplePages}）
        </Text>
        <View style={styles.chipRow}>
          <TouchableOpacity
            accessibilityRole="button"
            accessibilityLabel="前のサンプルページ"
            disabled={safeSamplePage <= 0}
            style={[
              styles.miniChip,
              safeSamplePage <= 0 && styles.disabledChip,
            ]}
            onPress={() => setSamplePage(p => Math.max(0, p - 1))}>
            <Text style={styles.miniChipText}>◀ 前</Text>
          </TouchableOpacity>
          <TouchableOpacity
            accessibilityRole="button"
            accessibilityLabel="次のサンプルページ"
            disabled={safeSamplePage >= totalSamplePages - 1}
            style={[
              styles.miniChip,
              safeSamplePage >= totalSamplePages - 1 && styles.disabledChip,
            ]}
            onPress={() =>
              setSamplePage(p => Math.min(totalSamplePages - 1, p + 1))
            }>
            <Text style={styles.miniChipText}>次 ▶</Text>
          </TouchableOpacity>
        </View>
      </View>

      {/* 画像サンプル一覧 */}
      {tab === 'visual' ? (
        <View style={styles.sampleList}>
          {pagedVisualList.length === 0 ? (
            <Text style={styles.hint}>該当する画像サンプルがありません。</Text>
          ) : (
            pagedVisualList.map(item => {
              const isSelected = selectedVisualKeys.includes(item.sampleKey);
              const previewUri = toDisplayImageUri(item.previewImagePath);
              const previewBroken = Boolean(brokenPreviewKeys[item.sampleKey]);
              const canConfirm = Boolean(previewUri) && !previewBroken;

              return (
                <View key={item.sampleKey} style={styles.sampleCard}>
                  <View style={styles.rowBetween}>
                    <TouchableOpacity
                      accessibilityRole="checkbox"
                      accessibilityState={{ checked: isSelected }}
                      style={[styles.miniChip, isSelected && styles.chipActive]}
                      onPress={() =>
                        setSelectedVisualKeys(prev =>
                          prev.includes(item.sampleKey)
                            ? prev.filter(k => k !== item.sampleKey)
                            : [...prev, item.sampleKey],
                        )
                      }>
                      <Text
                        style={[
                          styles.miniChipText,
                          isSelected && styles.chipTextActive,
                        ]}>
                        {isSelected ? '☑' : '☐'} @{' '}
                        {formatMsShort(item.timestampMs)}
                        {item.sourceKind === 'manual_timestamp' ? ' [任意]' : ''}
                      </Text>
                    </TouchableOpacity>
                    <Text
                      style={[
                        styles.statusBadge,
                        item.status === 'confirmed'
                          ? styles.statusConfirmed
                          : item.status === 'excluded'
                            ? styles.statusExcluded
                            : styles.statusCandidate,
                      ]}>
                      {item.status === 'confirmed'
                        ? `確定: ${item.confirmedLabel ? VISUAL_STATE_JA[item.confirmedLabel] : '-'}`
                        : item.status === 'excluded'
                          ? '除外済'
                          : item.excludeReason === 'event_changed_needs_reconfirm'
                            ? '要再確認'
                            : `候補: ${item.candidateLabel ? VISUAL_STATE_JA[item.candidateLabel] : '未推定'}`}
                    </Text>
                  </View>

                  {previewUri && !previewBroken ? (
                    <Image
                      source={{ uri: previewUri }}
                      style={styles.previewImage}
                      resizeMode="contain"
                      onError={() =>
                        setBrokenPreviewKeys(prev => ({
                          ...prev,
                          [item.sampleKey]: true,
                        }))
                      }
                    />
                  ) : (
                    <Text style={styles.warnText}>
                      {previewBroken
                        ? '画像読込失敗（確定不可）'
                        : 'ROI未抽出（確定前に「ROI抽出」実行）'}
                    </Text>
                  )}

                  <View style={styles.chipRow}>
                    {DRIPPER_VISUAL_STATES.map(st => {
                      const active =
                        item.status === 'confirmed' &&
                        item.confirmedLabel === st;
                      return (
                        <TouchableOpacity
                          key={st}
                          accessibilityRole="button"
                          accessibilityLabel={`画像 ${formatMsShort(item.timestampMs)} を ${VISUAL_STATE_JA[st]} で確定`}
                          style={[
                            styles.miniChip,
                            active && styles.chipActive,
                            !canConfirm && styles.disabledChip,
                          ]}
                          onPress={() => {
                            if (!canConfirm) {
                              setSaveFeedback(
                                'ROIプレビュー未確認のため確定できません。',
                              );
                              return;
                            }
                            const next = upsertVisualAnnotation(
                              activeAnnotations,
                              {
                                ...item,
                                confirmedLabel: st,
                                status: 'confirmed',
                                excludeReason: null,
                                previewVerified: true,
                              },
                            );
                            persistAnnotations(
                              next,
                              `画像を「${VISUAL_STATE_JA[st]}」で確定保存`,
                            );
                          }}>
                          <Text
                            style={[
                              styles.miniChipText,
                              active && styles.chipTextActive,
                            ]}>
                            {VISUAL_STATE_JA[st]}
                          </Text>
                        </TouchableOpacity>
                      );
                    })}
                  </View>

                  <View style={styles.rowBetween}>
                    <View style={styles.chipRow}>
                      <TouchableOpacity
                        accessibilityRole="switch"
                        accessibilityState={{
                          checked: item.occludedByHandOrKettle,
                        }}
                        style={[
                          styles.miniChip,
                          item.occludedByHandOrKettle && styles.chipWarn,
                        ]}
                        onPress={() =>
                          persistAnnotations(
                            upsertVisualAnnotation(activeAnnotations, {
                              ...item,
                              occludedByHandOrKettle:
                                !item.occludedByHandOrKettle,
                            }),
                            '遮蔽フラグ更新',
                          )
                        }>
                        <Text style={styles.miniChipText}>
                          遮蔽: {item.occludedByHandOrKettle ? 'あり' : 'なし'}
                        </Text>
                      </TouchableOpacity>
                      <TouchableOpacity
                        accessibilityRole="switch"
                        accessibilityState={{
                          checked: Boolean(item.isHardNegative),
                        }}
                        style={[
                          styles.miniChip,
                          item.isHardNegative && styles.chipWarn,
                        ]}
                        onPress={() =>
                          persistAnnotations(
                            upsertVisualAnnotation(activeAnnotations, {
                              ...item,
                              isHardNegative: !item.isHardNegative,
                            }),
                            '難例フラグ更新',
                          )
                        }>
                        <Text style={styles.miniChipText}>
                          難例: {item.isHardNegative ? 'ON' : 'OFF'}
                        </Text>
                      </TouchableOpacity>
                    </View>

                    <TouchableOpacity
                      accessibilityRole="button"
                      accessibilityLabel="画像を除外"
                      style={styles.excludeBtn}
                      onPress={() =>
                        persistAnnotations(
                          upsertVisualAnnotation(activeAnnotations, {
                            ...item,
                            status:
                              item.status === 'excluded'
                                ? 'candidate'
                                : 'excluded',
                            excludeReason:
                              item.status === 'excluded'
                                ? null
                                : 'unsuitable_frame',
                          }),
                          item.status === 'excluded' ? '除外解除' : '除外保存',
                        )
                      }>
                      <Text style={styles.excludeBtnText}>
                        {item.status === 'excluded' ? '除外解除' : '除外'}
                      </Text>
                    </TouchableOpacity>
                  </View>
                </View>
              );
            })
          )}
        </View>
      ) : (
        /* 音声クリップ一覧 */
        <View style={styles.sampleList}>
          {pagedAudioList.length === 0 ? (
            <Text style={styles.hint}>該当する音声サンプルがありません。</Text>
          ) : (
            pagedAudioList.map(item => {
              const isSelected = selectedAudioKeys.includes(item.sampleKey);
              const isPlaying = playingAudio?.sampleKey === item.sampleKey;
              const playableUri =
                item.previewClipPath || activeSession.video.localPath;
              const audioFailed = Boolean(failedAudioKeys[item.sampleKey]);
              const canConfirm = isAudioConfirmable(item.sampleKey);

              return (
                <View key={item.sampleKey} style={styles.sampleCard}>
                  <View style={styles.rowBetween}>
                    <TouchableOpacity
                      accessibilityRole="checkbox"
                      accessibilityState={{ checked: isSelected }}
                      style={[styles.miniChip, isSelected && styles.chipActive]}
                      onPress={() =>
                        setSelectedAudioKeys(prev =>
                          prev.includes(item.sampleKey)
                            ? prev.filter(k => k !== item.sampleKey)
                            : [...prev, item.sampleKey],
                        )
                      }>
                      <Text
                        style={[
                          styles.miniChipText,
                          isSelected && styles.chipTextActive,
                        ]}>
                        {isSelected ? '☑' : '☐'}{' '}
                        {formatMsShort(item.adjustedStartMs)}–
                        {formatMsShort(item.adjustedEndMs)}
                        {item.sourceKind === 'manual_range' ? ' [任意]' : ''}
                      </Text>
                    </TouchableOpacity>
                    <Text
                      style={[
                        styles.statusBadge,
                        item.status === 'confirmed'
                          ? styles.statusConfirmed
                          : item.status === 'excluded'
                            ? styles.statusExcluded
                            : styles.statusCandidate,
                      ]}>
                      {item.status === 'confirmed'
                        ? `確定: ${item.confirmedLabel ? AUDIO_CLASS_JA[item.confirmedLabel] : '-'}`
                        : item.status === 'excluded'
                          ? '除外済'
                          : item.excludeReason === 'event_changed_needs_reconfirm'
                            ? '要再確認'
                            : `候補: ${item.candidateLabel ? AUDIO_CLASS_JA[item.candidateLabel] : '未推定'}`}
                    </Text>
                  </View>

                  <View style={styles.chipRow}>
                    <TouchableOpacity
                      accessibilityRole="button"
                      accessibilityLabel={
                        isPlaying ? '音声再生停止' : '音声区間を再生'
                      }
                      style={[styles.miniChip, isPlaying && styles.chipActive]}
                      onPress={() => {
                        if (isPlaying) {
                          setPlayingAudio(null);
                        } else if (playableUri) {
                          setFailedAudioKeys(prev => ({
                            ...prev,
                            [item.sampleKey]: false,
                          }));
                          setPlayedAudioKeys(prev => ({
                            ...prev,
                            [item.sampleKey]: true,
                          }));
                          setPlayingAudio({
                            sampleKey: item.sampleKey,
                            uri: playableUri,
                            startMs: item.adjustedStartMs,
                            endMs: item.adjustedEndMs,
                          });
                        }
                      }}>
                      <Text
                        style={[
                          styles.miniChipText,
                          isPlaying && styles.chipTextActive,
                        ]}>
                        {isPlaying
                          ? '■ 停止'
                          : canConfirm
                            ? '▶ 再確認'
                            : '▶ 再生確認'}
                      </Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      style={styles.miniChip}
                      onPress={() =>
                        persistAnnotations(
                          upsertAudioAnnotation(activeAnnotations, {
                            ...item,
                            adjustedStartMs: Math.max(
                              0,
                              item.adjustedStartMs - 500,
                            ),
                          }),
                          '開始 -0.5s',
                        )
                      }>
                      <Text style={styles.miniChipText}>開始-0.5s</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      style={styles.miniChip}
                      onPress={() =>
                        persistAnnotations(
                          upsertAudioAnnotation(activeAnnotations, {
                            ...item,
                            adjustedStartMs: item.adjustedStartMs + 500,
                          }),
                          '開始 +0.5s',
                        )
                      }>
                      <Text style={styles.miniChipText}>開始+0.5s</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      style={styles.miniChip}
                      onPress={() =>
                        persistAnnotations(
                          upsertAudioAnnotation(activeAnnotations, {
                            ...item,
                            adjustedEndMs: Math.max(
                              item.adjustedStartMs + 500,
                              item.adjustedEndMs - 500,
                            ),
                          }),
                          '終了 -0.5s',
                        )
                      }>
                      <Text style={styles.miniChipText}>終了-0.5s</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      style={styles.miniChip}
                      onPress={() =>
                        persistAnnotations(
                          upsertAudioAnnotation(activeAnnotations, {
                            ...item,
                            adjustedEndMs: item.adjustedEndMs + 500,
                          }),
                          '終了 +0.5s',
                        )
                      }>
                      <Text style={styles.miniChipText}>終了+0.5s</Text>
                    </TouchableOpacity>
                  </View>

                  {audioFailed ? (
                    <Text style={styles.warnText}>
                      音声再生失敗（確定不可）
                    </Text>
                  ) : null}

                  <View style={styles.chipRow}>
                    {AUDIO_EVENT_CLASSES.map(cls => {
                      const active =
                        item.status === 'confirmed' &&
                        item.confirmedLabel === cls;
                      return (
                        <TouchableOpacity
                          key={cls}
                          accessibilityRole="button"
                          accessibilityLabel={`音声を ${AUDIO_CLASS_JA[cls]} で確定`}
                          style={[
                            styles.miniChip,
                            active && styles.chipActive,
                            !canConfirm && styles.disabledChip,
                          ]}
                          onPress={() => {
                            if (!canConfirm) {
                              setSaveFeedback(
                                '確定前に「▶ 再生確認」で音声を確認してください。',
                              );
                              return;
                            }
                            const next = upsertAudioAnnotation(
                              activeAnnotations,
                              {
                                ...item,
                                confirmedLabel: cls,
                                status: 'confirmed',
                                playbackVerified: true,
                                excludeReason: null,
                                negativeCategory:
                                  cls === 'ambient_noise'
                                    ? (item.negativeCategory ?? 'other_ambient')
                                    : null,
                              },
                            );
                            persistAnnotations(
                              next,
                              `音声を「${AUDIO_CLASS_JA[cls]}」で確定保存`,
                            );
                          }}>
                          <Text
                            style={[
                              styles.miniChipText,
                              active && styles.chipTextActive,
                            ]}>
                            {AUDIO_CLASS_JA[cls]}
                          </Text>
                        </TouchableOpacity>
                      );
                    })}
                  </View>

                  {item.confirmedLabel === 'ambient_noise' ? (
                    <View style={styles.chipRow}>
                      <Text style={styles.hint}>負例:</Text>
                      {NEGATIVE_CATEGORY_OPTIONS.map(opt => {
                        const active = item.negativeCategory === opt.id;
                        return (
                          <TouchableOpacity
                            key={opt.id}
                            style={[
                              styles.miniChip,
                              active && styles.chipWarn,
                            ]}
                            onPress={() =>
                              persistAnnotations(
                                upsertAudioAnnotation(activeAnnotations, {
                                  ...item,
                                  negativeCategory: opt.id,
                                }),
                                `負例種別: ${opt.label}`,
                              )
                            }>
                            <Text style={styles.miniChipText}>{opt.label}</Text>
                          </TouchableOpacity>
                        );
                      })}
                    </View>
                  ) : null}

                  <View style={styles.rowBetween}>
                    <TouchableOpacity
                      accessibilityRole="switch"
                      accessibilityState={{
                        checked: Boolean(item.isHardNegative),
                      }}
                      style={[
                        styles.miniChip,
                        item.isHardNegative && styles.chipWarn,
                      ]}
                      onPress={() =>
                        persistAnnotations(
                          upsertAudioAnnotation(activeAnnotations, {
                            ...item,
                            isHardNegative: !item.isHardNegative,
                          }),
                          '難例フラグ更新',
                        )
                      }>
                      <Text style={styles.miniChipText}>
                        難例/複数音: {item.isHardNegative ? 'ON' : 'OFF'}
                      </Text>
                    </TouchableOpacity>

                    <TouchableOpacity
                      accessibilityRole="button"
                      accessibilityLabel="音声区間を除外"
                      style={styles.excludeBtn}
                      onPress={() =>
                        persistAnnotations(
                          upsertAudioAnnotation(activeAnnotations, {
                            ...item,
                            status:
                              item.status === 'excluded'
                                ? 'candidate'
                                : 'excluded',
                            excludeReason:
                              item.status === 'excluded'
                                ? null
                                : 'unsuitable_audio',
                          }),
                          item.status === 'excluded' ? '除外解除' : '除外保存',
                        )
                      }>
                      <Text style={styles.excludeBtnText}>
                        {item.status === 'excluded' ? '除外解除' : '除外'}
                      </Text>
                    </TouchableOpacity>
                  </View>
                </View>
              );
            })
          )}
        </View>
      )}

      {saveFeedback ? (
        <Text style={styles.feedbackText}>{saveFeedback}</Text>
      ) : null}

      {playingAudio ? (
        <Video
          ref={audioPlayerRef}
          source={{ uri: playingAudio.uri }}
          paused={false}
          style={styles.hiddenPlayer}
          onLoad={() => {
            audioPlayerRef.current?.seek(playingAudio.startMs / 1000);
          }}
          onProgress={handleAudioProgress}
          onEnd={() => setPlayingAudio(null)}
          onError={() => {
            setFailedAudioKeys(prev => ({
              ...prev,
              [playingAudio.sampleKey]: true,
            }));
            setPlayingAudio(null);
            setSaveFeedback('音声再生に失敗しました（確定不可）。');
          }}
        />
      ) : null}
    </View>
  );
}

const makeStyles = (APP_THEME: Palette) => StyleSheet.create({
  container: {
    marginTop: 8,
    padding: 10,
    borderRadius: 6,
    backgroundColor: APP_THEME.surface0,
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    gap: 8,
  },
  sectionTitle: {
    color: APP_THEME.ivory,
    fontSize: 14,
    fontWeight: '800',
  },
  hint: {
    color: APP_THEME.textMuted,
    fontSize: 14,
  },
  warnText: {
    color: APP_THEME.vermilion,
    fontSize: 14,
    fontWeight: '700',
  },
  summaryBox: {
    padding: 8,
    borderRadius: 5,
    backgroundColor: APP_THEME.surface2,
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    gap: 3,
  },
  summaryTitle: {
    color: APP_THEME.acidLime,
    fontSize: 14,
    fontWeight: '800',
  },
  summaryLine: {
    color: APP_THEME.beige,
    fontSize: 14,
    lineHeight: 20,
  },
  rowBetween: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 6,
    flexWrap: 'wrap',
  },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 5,
    alignItems: 'center',
  },
  manualBox: {
    gap: 5,
  },
  manualRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flexWrap: 'wrap',
  },
  numInput: {
    minHeight: 44,
    minWidth: 46,
    paddingHorizontal: 6,
    paddingVertical: 3,
    borderRadius: 4,
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    backgroundColor: APP_THEME.charcoal,
    color: APP_THEME.ivory,
    fontSize: 14,
    textAlign: 'center',
  },
  chip: {
    minHeight: 44,
    backgroundColor: APP_THEME.charcoal,
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  chipActive: {
    backgroundColor: APP_THEME.cobalt,
    borderColor: APP_THEME.cobaltLight,
  },
  chipWarn: {
    backgroundColor: APP_THEME.brown,
    borderColor: APP_THEME.beigeEdge,
  },
  disabledChip: {
    opacity: 0.4,
  },
  chipText: {
    color: APP_THEME.beige,
    fontSize: 14,
    fontWeight: '700',
  },
  chipTextActive: {
    color: '#FFFFFF',
    fontWeight: '800',
  },
  miniChip: {
    minHeight: 44,
    backgroundColor: APP_THEME.charcoal,
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    borderRadius: 4,
    paddingHorizontal: 7,
    paddingVertical: 3,
  },
  miniChipText: {
    color: APP_THEME.beige,
    fontSize: 14,
    fontWeight: '700',
  },
  bulkBox: {
    padding: 8,
    borderRadius: 5,
    backgroundColor: APP_THEME.surface2,
    borderWidth: 1,
    borderColor: APP_THEME.cobaltLight,
    gap: 6,
  },
  bulkTitle: {
    color: APP_THEME.ivory,
    fontSize: 14,
    fontWeight: '800',
  },
  bulkThumb: {
    width: 36,
    height: 36,
    borderRadius: 4,
    backgroundColor: APP_THEME.black,
  },
  bulkThumbMissing: {
    width: 44,
    height: 36,
    borderRadius: 4,
    backgroundColor: APP_THEME.charcoal,
    borderWidth: 1,
    borderColor: APP_THEME.vermilion,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sampleList: {
    gap: 8,
  },
  sampleCard: {
    padding: 8,
    borderRadius: 5,
    backgroundColor: APP_THEME.surface2,
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    gap: 6,
  },
  previewImage: {
    width: '100%',
    height: 110,
    borderRadius: 4,
    backgroundColor: APP_THEME.black,
  },
  statusBadge: {
    fontSize: 14,
    fontWeight: '800',
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
    overflow: 'hidden',
  },
  statusConfirmed: {
    backgroundColor: 'rgba(198, 243, 74, 0.18)',
    color: APP_THEME.acidLime,
  },
  statusCandidate: {
    backgroundColor: APP_THEME.charcoal,
    color: APP_THEME.beige,
  },
  statusExcluded: {
    backgroundColor: 'rgba(229, 75, 53, 0.2)',
    color: APP_THEME.vermilion,
  },
  excludeBtn: {
    minHeight: 44,
    backgroundColor: 'rgba(229, 75, 53, 0.18)',
    borderWidth: 1,
    borderColor: APP_THEME.vermilion,
    borderRadius: 4,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  excludeBtnText: {
    color: APP_THEME.vermilion,
    fontSize: 14,
    fontWeight: '800',
  },
  feedbackText: {
    color: APP_THEME.acidLime,
    fontSize: 14,
    fontWeight: '700',
  },
  hiddenPlayer: {
    width: 0,
    height: 0,
  },
});

const useStyles = createThemedStyles(makeStyles);
