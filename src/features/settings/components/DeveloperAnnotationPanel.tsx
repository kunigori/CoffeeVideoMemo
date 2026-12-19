import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Image,
  StyleSheet,
  Text,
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
  AudioNegativeCategory,
  buildAudioSampleKey,
  buildVisualSampleKey,
  bulkUpdateAudioAnnotations,
  bulkUpdateVisualAnnotations,
  createEmptySessionTrainingAnnotations,
  loadSessionTrainingAnnotations,
  saveSessionTrainingAnnotations,
  SessionTrainingAnnotations,
  summarizeTrainingAnnotationsAcrossSessions,
  upsertAudioAnnotation,
  upsertVisualAnnotation,
} from '../../../repositories/trainingAnnotationRepository';
import { APP_THEME } from '../../../shared/theme';
import {
  buildSampleTimestampsForEvent,
  inferAudioEventLabelForProcess,
  inferUnambiguousVisualStateLabel,
} from '../../analysis/services/trainingDatasetExportService';
import { PLACEMENT_GUIDE_ZONES } from '../../camera/constants';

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
  electric_grinder: '電動グラインダー',
  hand_grinder: '手挽きグラインダー',
  kettle_boiling: 'ケトル沸騰',
  water_pouring: '注湯音',
  liquid_discard: '液体廃棄音',
  equipment_handling: '器具操作音',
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
  { id: 'other_ambient', label: 'その他生活音' },
];

export interface DeveloperAnnotationPanelProps {
  readonly sessions: readonly BrewSession[];
}

function formatMsShort(ms: number): string {
  const sec = Math.max(0, ms) / 1000;
  return `${sec.toFixed(1)}s`;
}

/**
 * 開発者モード専用：学習サンプル個別アノテーション画面（第4回レビュー §2）
 *
 * - 通常ユーザー画面からは絶対に表示されない（SettingsScreen の開発者モード折りたたみ内のみ）。
 * - 工程イベント確定とは独立に、画像フレーム単位の状態ラベル・音声クリップ単位の音響ラベルを
 *   プレビュー／再生・区間調整・遮蔽フラグ・一括ラベル付け・除外して永続保存する。
 */
export function DeveloperAnnotationPanel({
  sessions,
}: DeveloperAnnotationPanelProps): React.JSX.Element {
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(
    sessions[0]?.sessionId ?? null,
  );
  const [tab, setTab] = useState<'visual' | 'audio'>('visual');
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

  // 音声クリップ再生状態
  const audioPlayerRef = useRef<VideoRef>(null);
  const [playingAudio, setPlayingAudio] = useState<{
    readonly sampleKey: string;
    readonly uri: string;
    readonly startMs: number;
    readonly endMs: number;
  } | null>(null);

  // 全セッションの保存済みアノテーションを初期ロードして収集状況を集計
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

  // 選択中セッションのイベントから候補サンプル項目を同期構築（既保存の確定/除外/区間調整を優先再利用）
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
    const millName =
      activeSession.equipment.mill.status === 'unrecognized'
        ? null
        : activeSession.equipment.mill.name || null;

    for (const ev of events) {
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
            timestampMs: tsMs,
            candidateLabel: candidateVis,
            confirmedLabel: null,
            status: 'candidate',
            occludedByHandOrKettle: false,
            excludeReason: null,
            previewImagePath: null,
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
          originalStartMs: sMs,
          originalEndMs: eMs,
          adjustedStartMs: sMs,
          adjustedEndMs: eMs,
          candidateLabel: inferAudioEventLabelForProcess(ev.eventType, millName),
          confirmedLabel: null,
          negativeCategory: null,
          status: 'candidate',
          excludeReason: null,
          previewClipPath: null,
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
      setSaveFeedback(
        'プレビュー抽出にはネイティブ MediaAnalysisBridge が必要です。',
      );
      return;
    }
    setPreviewBusy(true);
    setSaveFeedback(null);
    try {
      const rootDir =
        (await adapter.getTrainingExportsRootDirectory?.()) ??
        '/TrainingExports';
      const previewDir = `${rootDir.replace(/\/+$/, '')}/_annotation_previews/${activeSession.sessionId}`;
      const centerRoi =
        PLACEMENT_GUIDE_ZONES.find(z => z.id === 'center-dripper')
          ?.normalizedRect ?? { x: 0.33, y: 0.14, width: 0.34, height: 0.64 };

      let updated = activeAnnotations;
      for (const item of Object.values(activeAnnotations.visualAnnotations)) {
        if (item.previewImagePath) {
          continue;
        }
        const res = await adapter
          .extractTrainingFrameWithRoi(
            activeSession.video.localPath,
            item.timestampMs,
            previewDir,
            `prev_${item.eventId}_${item.timestampMs}`,
            centerRoi,
          )
          .catch(() => null);
        if (res?.roiCropPath || res?.framePath) {
          updated = upsertVisualAnnotation(updated, {
            ...item,
            previewImagePath: res.roiCropPath ?? res.framePath,
          });
        }
      }
      await persistAnnotations(updated, 'プレビュー画像を抽出・保存しました');
    } finally {
      setPreviewBusy(false);
    }
  }, [activeSession, activeAnnotations, persistAnnotations]);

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
        <Text style={styles.sectionTitle}>
          サンプル個別アノテーション（開発者専用）
        </Text>
        <Text style={styles.hint}>
          録画済みセッションが存在しないため、アノテーション対象がありません。
        </Text>
      </View>
    );
  }

  const visualList = Object.values(activeAnnotations.visualAnnotations).sort(
    (a, b) => a.timestampMs - b.timestampMs,
  );
  const audioList = Object.values(activeAnnotations.audioAnnotations).sort(
    (a, b) => a.adjustedStartMs - b.adjustedStartMs,
  );

  return (
    <View style={styles.container}>
      <Text style={styles.sectionTitle}>
        サンプル個別アノテーション（候補 ≠ 正解確定）
      </Text>
      <Text style={styles.hint}>
        工程イベントから推定した値は「候補」です。画像プレビュー／音声再生で確認し、個別に確定または除外した内容が次回エクスポートで自動再利用されます。
      </Text>

      {/* クラス別・セッション別収集状況サマリー */}
      <View style={styles.summaryBox}>
        <Text style={styles.summaryTitle}>
          全体収集状況（画像確定 {summary.visualConfirmedCount} / 候補{' '}
          {summary.visualCandidateCount} / 除外 {summary.visualExcludedCount} ｜
          音声確定 {summary.audioConfirmedCount} / 候補{' '}
          {summary.audioCandidateCount} / 除外 {summary.audioExcludedCount}）
        </Text>
        <Text style={styles.summaryLine}>
          画像クラス別:{' '}
          {Object.keys(summary.visualByClass).length === 0
            ? '確定データ 0 件'
            : Object.entries(summary.visualByClass)
                .map(
                  ([k, v]) =>
                    `${VISUAL_STATE_JA[k as DripperVisualState] ?? k}:${v.samples}(${v.sessions}sess)`,
                )
                .join(' / ')}
        </Text>
        <Text style={styles.summaryLine}>
          音声クラス別:{' '}
          {Object.keys(summary.audioByClass).length === 0
            ? '確定データ 0 件'
            : Object.entries(summary.audioByClass)
                .map(
                  ([k, v]) =>
                    `${AUDIO_CLASS_JA[k as AudioEventClass] ?? k}:${v.samples}(${v.sessions}sess)`,
                )
                .join(' / ')}
        </Text>
      </View>

      {/* セッション選択 */}
      <View style={styles.chipRow}>
        {sessions.slice(0, 8).map(s => {
          const active = s.sessionId === activeSession.sessionId;
          return (
            <TouchableOpacity
              key={s.sessionId}
              accessibilityRole="button"
              accessibilityLabel={`アノテーション対象セッション ${s.sessionId} を選択`}
              style={[styles.chip, active && styles.chipActive]}
              onPress={() => {
                setSelectedSessionId(s.sessionId);
                setSelectedVisualKeys([]);
                setSelectedAudioKeys([]);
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

      {/* 画像 / 音声 切替タブ */}
      <View style={styles.rowBetween}>
        <View style={styles.chipRow}>
          <TouchableOpacity
            accessibilityRole="button"
            accessibilityLabel="画像状態アノテーションタブ"
            style={[styles.chip, tab === 'visual' && styles.chipActive]}
            onPress={() => setTab('visual')}>
            <Text
              style={[
                styles.chipText,
                tab === 'visual' && styles.chipTextActive,
              ]}>
              画像状態 ({visualList.length})
            </Text>
          </TouchableOpacity>
          <TouchableOpacity
            accessibilityRole="button"
            accessibilityLabel="音声イベントアノテーションタブ"
            style={[styles.chip, tab === 'audio' && styles.chipActive]}
            onPress={() => setTab('audio')}>
            <Text
              style={[
                styles.chipText,
                tab === 'audio' && styles.chipTextActive,
              ]}>
              音声クリップ ({audioList.length})
            </Text>
          </TouchableOpacity>
        </View>

        {tab === 'visual' ? (
          <TouchableOpacity
            accessibilityRole="button"
            accessibilityLabel="画像プレビューを抽出"
            disabled={previewBusy}
            style={styles.chip}
            onPress={() => {
              handleExtractPreviews().catch(() => {});
            }}>
            <Text style={styles.chipText}>
              {previewBusy ? '抽出中...' : 'プレビュー抽出'}
            </Text>
          </TouchableOpacity>
        ) : null}
      </View>

      {/* 一括ラベル付けバー */}
      {tab === 'visual' && selectedVisualKeys.length > 0 ? (
        <View style={styles.bulkBox}>
          <Text style={styles.bulkTitle}>
            選択中 {selectedVisualKeys.length} 件を一括設定:
          </Text>
          <View style={styles.chipRow}>
            {DRIPPER_VISUAL_STATES.map(st => (
              <TouchableOpacity
                key={st}
                style={[styles.miniChip, bulkVisualLabel === st && styles.chipActive]}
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
              accessibilityLabel="選択中の画像サンプルを一括確定"
              style={[styles.chip, styles.chipActive]}
              onPress={() => {
                const next = bulkUpdateVisualAnnotations(
                  activeAnnotations,
                  selectedVisualKeys,
                  { confirmedLabel: bulkVisualLabel, status: 'confirmed' },
                );
                persistAnnotations(
                  next,
                  `画像 ${selectedVisualKeys.length} 件を「${VISUAL_STATE_JA[bulkVisualLabel]}」で一括確定しました`,
                );
                setSelectedVisualKeys([]);
              }}>
              <Text style={[styles.chipText, styles.chipTextActive]}>
                一括確定
              </Text>
            </TouchableOpacity>
            <TouchableOpacity
              accessibilityRole="button"
              accessibilityLabel="選択中の画像サンプルを一括除外"
              style={styles.excludeBtn}
              onPress={() => {
                const next = bulkUpdateVisualAnnotations(
                  activeAnnotations,
                  selectedVisualKeys,
                  { status: 'excluded', excludeReason: 'bulk_excluded' },
                );
                persistAnnotations(
                  next,
                  `画像 ${selectedVisualKeys.length} 件を一括除外しました`,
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
            選択中 {selectedAudioKeys.length} 件の音声を一括設定:
          </Text>
          <View style={styles.chipRow}>
            {AUDIO_EVENT_CLASSES.map(cls => (
              <TouchableOpacity
                key={cls}
                style={[styles.miniChip, bulkAudioLabel === cls && styles.chipActive]}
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
              accessibilityLabel="選択中の音声サンプルを一括確定"
              style={[styles.chip, styles.chipActive]}
              onPress={() => {
                const next = bulkUpdateAudioAnnotations(
                  activeAnnotations,
                  selectedAudioKeys,
                  { confirmedLabel: bulkAudioLabel, status: 'confirmed' },
                );
                persistAnnotations(
                  next,
                  `音声 ${selectedAudioKeys.length} 件を「${AUDIO_CLASS_JA[bulkAudioLabel]}」で一括確定しました`,
                );
                setSelectedAudioKeys([]);
              }}>
              <Text style={[styles.chipText, styles.chipTextActive]}>
                一括確定
              </Text>
            </TouchableOpacity>
            <TouchableOpacity
              accessibilityRole="button"
              accessibilityLabel="選択中の音声サンプルを一括除外"
              style={styles.excludeBtn}
              onPress={() => {
                const next = bulkUpdateAudioAnnotations(
                  activeAnnotations,
                  selectedAudioKeys,
                  { status: 'excluded', excludeReason: 'bulk_excluded' },
                );
                persistAnnotations(
                  next,
                  `音声 ${selectedAudioKeys.length} 件を一括除外しました`,
                );
                setSelectedAudioKeys([]);
              }}>
              <Text style={styles.excludeBtnText}>一括除外</Text>
            </TouchableOpacity>
          </View>
        </View>
      ) : null}

      {/* 画像サンプル一覧 */}
      {tab === 'visual' ? (
        <View style={styles.sampleList}>
          {visualList.length === 0 ? (
            <Text style={styles.hint}>
              対象工程がありません（先に RECORD 画面で工程を確認してください）。
            </Text>
          ) : (
            visualList.slice(0, 16).map(item => {
              const isSelected = selectedVisualKeys.includes(item.sampleKey);
              const previewUri = item.previewImagePath
                ? item.previewImagePath.startsWith('file://')
                  ? item.previewImagePath
                  : `file://${item.previewImagePath}`
                : null;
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
                        {isSelected ? '☑ 選択' : '☐ 選択'} @{' '}
                        {formatMsShort(item.timestampMs)}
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
                          ? '除外済み'
                          : `候補: ${item.candidateLabel ? VISUAL_STATE_JA[item.candidateLabel] : '未推定'}`}
                    </Text>
                  </View>

                  {previewUri ? (
                    <Image
                      source={{ uri: previewUri }}
                      style={styles.previewImage}
                      resizeMode="contain"
                    />
                  ) : null}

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
                          style={[styles.miniChip, active && styles.chipActive]}
                          onPress={() => {
                            const next = upsertVisualAnnotation(
                              activeAnnotations,
                              {
                                ...item,
                                confirmedLabel: st,
                                status: 'confirmed',
                                excludeReason: null,
                              },
                            );
                            persistAnnotations(
                              next,
                              `画像を「${VISUAL_STATE_JA[st]}」で確定保存しました`,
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
                    <TouchableOpacity
                      accessibilityRole="switch"
                      accessibilityState={{
                        checked: item.occludedByHandOrKettle,
                      }}
                      style={[
                        styles.miniChip,
                        item.occludedByHandOrKettle && styles.chipWarn,
                      ]}
                      onPress={() => {
                        const next = upsertVisualAnnotation(activeAnnotations, {
                          ...item,
                          occludedByHandOrKettle: !item.occludedByHandOrKettle,
                        });
                        persistAnnotations(
                          next,
                          '遮蔽フラグを更新しました',
                        );
                      }}>
                      <Text style={styles.miniChipText}>
                        手・器具遮蔽: {item.occludedByHandOrKettle ? 'あり' : 'なし'}
                      </Text>
                    </TouchableOpacity>

                    <TouchableOpacity
                      accessibilityRole="button"
                      accessibilityLabel="この画像を学習対象から除外"
                      style={styles.excludeBtn}
                      onPress={() => {
                        const next = upsertVisualAnnotation(activeAnnotations, {
                          ...item,
                          status:
                            item.status === 'excluded'
                              ? 'candidate'
                              : 'excluded',
                          excludeReason:
                            item.status === 'excluded'
                              ? null
                              : 'unsuitable_frame',
                        });
                        persistAnnotations(
                          next,
                          item.status === 'excluded'
                            ? '除外を解除しました'
                            : '不適切画像として除外しました',
                        );
                      }}>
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
          {audioList.length === 0 ? (
            <Text style={styles.hint}>対象音声区間がありません。</Text>
          ) : (
            audioList.slice(0, 16).map(item => {
              const isSelected = selectedAudioKeys.includes(item.sampleKey);
              const isPlaying = playingAudio?.sampleKey === item.sampleKey;
              const playableUri =
                item.previewClipPath || activeSession.video.localPath;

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
                          ? '除外済み'
                          : `候補: ${item.candidateLabel ? AUDIO_CLASS_JA[item.candidateLabel] : '未推定'}`}
                    </Text>
                  </View>

                  {/* 音声クリップ再生＆開始・終了位置微調整 */}
                  <View style={styles.chipRow}>
                    <TouchableOpacity
                      accessibilityRole="button"
                      accessibilityLabel={
                        isPlaying ? '音声再生を停止' : '音声区間を再生'
                      }
                      style={[styles.miniChip, isPlaying && styles.chipActive]}
                      onPress={() => {
                        if (isPlaying) {
                          setPlayingAudio(null);
                        } else if (playableUri) {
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
                        {isPlaying ? '■ 停止' : '▶ 区間再生'}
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
                          '開始時刻を -0.5s 調整しました',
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
                          '開始時刻を +0.5s 調整しました',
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
                          '終了時刻を -0.5s 調整しました',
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
                          '終了時刻を +0.5s 調整しました',
                        )
                      }>
                      <Text style={styles.miniChipText}>終了+0.5s</Text>
                    </TouchableOpacity>
                  </View>

                  {/* 音響8クラス明示分類（電動 vs 手挽き・環境音 vs 判定不能を明確分離） */}
                  <View style={styles.chipRow}>
                    {AUDIO_EVENT_CLASSES.map(cls => {
                      const active =
                        item.status === 'confirmed' &&
                        item.confirmedLabel === cls;
                      return (
                        <TouchableOpacity
                          key={cls}
                          accessibilityRole="button"
                          accessibilityLabel={`音声区間を ${AUDIO_CLASS_JA[cls]} で確定`}
                          style={[styles.miniChip, active && styles.chipActive]}
                          onPress={() => {
                            const next = upsertAudioAnnotation(
                              activeAnnotations,
                              {
                                ...item,
                                confirmedLabel: cls,
                                status: 'confirmed',
                                excludeReason: null,
                                negativeCategory:
                                  cls === 'ambient_noise'
                                    ? (item.negativeCategory ?? 'other_ambient')
                                    : null,
                              },
                            );
                            persistAnnotations(
                              next,
                              `音声を「${AUDIO_CLASS_JA[cls]}」で確定保存しました`,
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

                  {/* 環境音（負例）詳細タグ: 会話 / 音楽 / 換気扇 / ケトル / その他生活音 */}
                  {item.confirmedLabel === 'ambient_noise' ? (
                    <View style={styles.chipRow}>
                      <Text style={styles.hint}>負例種別:</Text>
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
                                `負例種別を「${opt.label}」に設定しました`,
                              )
                            }>
                            <Text style={styles.miniChipText}>{opt.label}</Text>
                          </TouchableOpacity>
                        );
                      })}
                    </View>
                  ) : null}

                  <View style={styles.rowEnd}>
                    <TouchableOpacity
                      accessibilityRole="button"
                      accessibilityLabel="この音声区間を学習対象から除外"
                      style={styles.excludeBtn}
                      onPress={() => {
                        const next = upsertAudioAnnotation(activeAnnotations, {
                          ...item,
                          status:
                            item.status === 'excluded'
                              ? 'candidate'
                              : 'excluded',
                          excludeReason:
                            item.status === 'excluded'
                              ? null
                              : 'unsuitable_audio',
                        });
                        persistAnnotations(
                          next,
                          item.status === 'excluded'
                            ? '音声除外を解除しました'
                            : '不適切音声として除外しました',
                        );
                      }}>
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

      {/* 隠しオーディオ再生用プレーヤー（選択区間のみ再生） */}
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
          onError={() => setPlayingAudio(null)}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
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
    fontSize: 12,
    fontWeight: '800',
  },
  hint: {
    color: APP_THEME.textMuted,
    fontSize: 10.5,
    lineHeight: 15,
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
    fontSize: 11,
    fontWeight: '800',
  },
  summaryLine: {
    color: APP_THEME.beige,
    fontSize: 10.5,
    lineHeight: 15,
  },
  rowBetween: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 6,
    flexWrap: 'wrap',
  },
  rowEnd: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
  },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 5,
    alignItems: 'center',
  },
  chip: {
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
  chipText: {
    color: APP_THEME.beige,
    fontSize: 10.5,
    fontWeight: '700',
  },
  chipTextActive: {
    color: '#FFFFFF',
    fontWeight: '800',
  },
  miniChip: {
    backgroundColor: APP_THEME.charcoal,
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    borderRadius: 4,
    paddingHorizontal: 7,
    paddingVertical: 3,
  },
  miniChipText: {
    color: APP_THEME.beige,
    fontSize: 10,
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
    fontSize: 11,
    fontWeight: '800',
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
    fontSize: 10,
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
    backgroundColor: 'rgba(229, 75, 53, 0.18)',
    borderWidth: 1,
    borderColor: APP_THEME.vermilion,
    borderRadius: 4,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  excludeBtnText: {
    color: APP_THEME.vermilion,
    fontSize: 10,
    fontWeight: '800',
  },
  feedbackText: {
    color: APP_THEME.acidLime,
    fontSize: 10.5,
    fontWeight: '700',
  },
  hiddenPlayer: {
    width: 0,
    height: 0,
  },
});
