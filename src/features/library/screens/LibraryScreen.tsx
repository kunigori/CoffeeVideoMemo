import { beanTitle, stageTitle, clockText as formatSec } from '../recordLabels';
import {
  RecordDetails,
  EditSheet,
  type EditSection,
} from '../components/RecordDetails';
import { notifyResult } from '../../../shared/feedback';
import {
  draftGroup,
  LibraryMemoryContext,
  LibraryMemory,
  useSessionDraft,
  useDraftField,
} from '../hooks/useSessionDraft';
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Alert,
  BackHandler,
  ActivityIndicator,
  StatusBar,
  GestureResponderEvent,
  Platform,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  useWindowDimensions,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import Video, {
  OnLoadData,
  OnProgressData,
  OnVideoErrorData,
  VideoRef,
} from 'react-native-video';
import {
  BrewSession,
  formatNullableMetric,
  resolvePlaybackTimelineState,
} from '../../../domain/brewSession';
import {
  buildHighlightClipSegments,
  buildProcessChapters,
  generateRecipeSummaryText,
  isVideoExportSupportedOnPlatform,
  resolveNextHighlightSeekMs,
} from '../../../domain/brewVideoEdits';
import {
  checkAvailableStorage,
  MIN_FREE_STORAGE_BYTES_FOR_EXPORT,
  saveExportedVideoToPhotoLibrary,
} from '../../../platform/storageService';
import {
  GlobalNavRail,
  GlobalNavTab,
} from '../../../shared/components/GlobalNavRail';
import { logDiagnostic } from '../../../shared/diagnostics/diagnosticLogger';
import {
  createThemedStyles,
  Palette,
  useAppTheme,
} from '../../../shared/theme';
import { BrewCurveChart } from '../components/BrewCurveChart';
import { LibraryDisclosure } from '../components/LibraryDisclosure';
import {
  SessionCarousel,
  SessionOverview,
} from '../components/LibrarySessionOverview';
import { RecordMetadataEditor } from '../components/RecordMetadataEditor';
import { StaggerPlaybackOverlay } from '../components/StaggerPlaybackOverlay';
import {
  exportBrewSessionVideo,
  VideoExportState,
} from '../services/videoExportService';

export type LibrarySubMode = 'media' | 'record';

export interface LibraryScreenProps {
  libraryState?: 'loading' | 'ready' | 'unavailable' | 'failed';
  activeNavTab: GlobalNavTab;
  onSelectNavTab: (tab: GlobalNavTab) => void;
  sessions: readonly BrewSession[];
  memory?: LibraryMemory;
  onSelection?: (id: string) => void;
  initialSelectedSessionId?: string | null;
  initialSubMode?: LibrarySubMode;
  onSubModeChange?: (subMode: LibrarySubMode) => void;
  onUpdateSession: (updated: BrewSession) => Promise<void>;
  onDeleteSession?: (sessionId: string) => Promise<void>;
}

export function resolvePlayableVideoUri(
  rawPath: string | null | undefined,
): string | null {
  if (!rawPath) {
    return null;
  }
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return null;
  }
  if (
    trimmed.startsWith('file://') ||
    trimmed.startsWith('ph://') ||
    trimmed.startsWith('content://') ||
    trimmed.startsWith('assets-library://') ||
    trimmed.startsWith('http://') ||
    trimmed.startsWith('https://')
  ) {
    return trimmed;
  }
  if (trimmed.startsWith('/')) {
    return `file://${trimmed}`;
  }
  return trimmed;
}

/**
 * MEDIA / RECORD 統合画面（設計書 §07・§08 準拠）
 *
 * - 同一主要画面内で「MEDIA（映像＋非破壊オーバーレイ＋Stagger Animation）」と
 *   「RECORD（豆・器具・レシピ・重量流速グラフ・投数別データ・非破壊メモ編集）」を
 *   シームレスに切り替えられる。
 */
export function LibraryScreen(props: LibraryScreenProps) {
  const local = useRef<LibraryMemory>(new Map());
  return (
    <LibraryMemoryContext.Provider value={props.memory ?? local.current}>
      <LibraryBody {...props} />
    </LibraryMemoryContext.Provider>
  );
}
function LibraryBody({
  libraryState = 'ready',
  onSelection,
  activeNavTab,
  onSelectNavTab,
  sessions,
  initialSelectedSessionId,
  initialSubMode = 'media',
  onSubModeChange,
  onUpdateSession,
  onDeleteSession,
}: LibraryScreenProps): React.JSX.Element {
  const styles = useStyles();
  const APP_THEME = useAppTheme();
  const { width, height } = useWindowDimensions();
  const isPortrait = height > width;
  const [full, setFull] = useState(false);
  const [buffering, setBuffering] = useState(false);
  const [editor, setEditor] = useState<EditSection | null>(null);
  const [options, setOptions] = useState(0);
  useEffect(() => {
    if (!full) return;
    const subscription = BackHandler.addEventListener(
      'hardwareBackPress',
      () => {
        setFull(false);
        return true;
      },
    );
    return () => subscription.remove();
  }, [full]);
  const videoRef = useRef<VideoRef>(null);
  const [subMode, setSubModeState] = useState<LibrarySubMode>(initialSubMode);
  const setSubMode = useCallback(
    (next: LibrarySubMode) => {
      if (next === 'record') {
        setIsPlaying(false);
      }
      setSubModeState(next);
      onSubModeChange?.(next);
    },
    [onSubModeChange],
  );
  const [selectedId, setSelectedId] = useState<string | null>(
    initialSelectedSessionId ?? sessions[0]?.sessionId ?? null,
  );
  const [showOverlay, setShowOverlay] = useState<boolean>(false);
  const [highlightOnlyMode, setHighlightOnlyMode] = useState<boolean>(false);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [playbackMs, setPlaybackMs] = useState<number>(0);
  const [loadedDurationMs, setLoadedDurationMs] = useState<number | null>(null);
  const [scrubberWidth, setScrubberWidth] = useState<number>(0);
  const [videoError, setVideoError] = useState<string | null>(null);
  const [exportState, setExportState] = useState<VideoExportState>('idle');
  const [exportMessage, setExportMessage] = useState<string | null>(null);
  const currentPlaybackMsRef = useRef(0);
  currentPlaybackMsRef.current = playbackMs;

  // 非破壊メモ・レーティング編集用ローカルステート
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  useEffect(() => {
    if (!saveNotice) return;
    const id = setTimeout(() => setSaveNotice(null), 2300);
    return () => clearTimeout(id);
  }, [saveNotice]);

  const exportSupportedOnPlatform = isVideoExportSupportedOnPlatform(
    Platform.OS,
  );

  useEffect(() => {
    if (initialSelectedSessionId) {
      setSelectedId(initialSelectedSessionId);
    }
  }, [initialSelectedSessionId]);

  const selectedSession = useMemo(() => {
    if (sessions.length === 0) {
      return null;
    }
    return (
      sessions.find(s => s.sessionId === selectedId) ?? sessions[0] ?? null
    );
  }, [sessions, selectedId]);

  const drafts = useSessionDraft(selectedSession?.sessionId ?? '');
  const memoDrafts = draftGroup(drafts, 'memo');
  const [tastingDraft, setTastingDraft] = useDraftField(
    memoDrafts,
    'tasting',
    selectedSession?.memo.tastingNotes ?? '',
  );
  const [brewNotesDraft, setBrewNotesDraft] = useDraftField(
    memoDrafts,
    'notes',
    selectedSession?.memo.brewNotes ?? '',
  );
  const [ratingDraft, setRatingDraft] = useDraftField<number | null>(
    memoDrafts,
    'rating',
    selectedSession?.memo.rating ?? null,
  );
  const playableUri = useMemo(
    () => resolvePlayableVideoUri(selectedSession?.video.localPath),
    [selectedSession?.video.localPath],
  );
  const canRenderNativeVideo = playableUri !== null && videoError === null;

  const initialBrewOffsetRef = useRef<number>(0);
  initialBrewOffsetRef.current = selectedSession?.timing.brewStartOffsetMs ?? 0;

  // 再生状態・シーク位置はセッション切替時のみ初期化（メモ・レシピ保存で再生位置がリセットされないよう分離）
  useEffect(() => {
    setIsPlaying(false);
    setVideoError(null);
    setLoadedDurationMs(null);
    setExportState('idle');
    setExportMessage(null);
    setHighlightOnlyMode(false);
    setEditor(null);
    setOptions(0);
    setBuffering(false);
    setSaveNotice(null);
    currentPlaybackMsRef.current =
      (drafts.get('position') as number | undefined) ??
      initialBrewOffsetRef.current;
    setPlaybackMs(currentPlaybackMsRef.current);
    return () => {
      drafts.set('position', currentPlaybackMsRef.current);
    };
  }, [drafts, selectedSession?.sessionId]);
  const processChapters = useMemo(
    () => (selectedSession ? buildProcessChapters(selectedSession) : []),
    [selectedSession],
  );

  const highlightSegments = useMemo(
    () => (selectedSession ? buildHighlightClipSegments(selectedSession) : []),
    [selectedSession],
  );

  const autoRecipeSummary = useMemo(
    () => (selectedSession ? generateRecipeSummaryText(selectedSession) : ''),
    [selectedSession],
  );

  // 原本動画ファイルが無い（または読み込み失敗時の）フォールバック用タイムライン進行
  useEffect(() => {
    if (!isPlaying || !selectedSession || canRenderNativeVideo) {
      return;
    }
    const maxMs = Math.max(
      1000,
      loadedDurationMs ?? selectedSession.video.durationMs,
    );
    const id = setInterval(() => {
      setPlaybackMs(prev => {
        const next = prev + 250;
        if (highlightOnlyMode) {
          const skipTo = resolveNextHighlightSeekMs(next, highlightSegments);
          if (skipTo !== null && skipTo < maxMs) {
            return skipTo;
          }
        }
        if (next >= maxMs) {
          setIsPlaying(false);
          return maxMs;
        }
        return next;
      });
    }, 250);
    return () => clearInterval(id);
  }, [
    isPlaying,
    selectedSession,
    canRenderNativeVideo,
    loadedDurationMs,
    highlightOnlyMode,
    highlightSegments,
  ]);

  const handleVideoLoad = useCallback((data: OnLoadData) => {
    if (Number.isFinite(data.duration) && data.duration > 0) {
      setLoadedDurationMs(Math.round(data.duration * 1000));
    }
    setVideoError(null);
    setBuffering(false);
    const target = currentPlaybackMsRef.current;
    if (target > 0) {
      videoRef.current?.seek(target / 1000);
    }
  }, []);

  const handleVideoProgress = useCallback(
    (data: OnProgressData) => {
      if (Number.isFinite(data.currentTime) && data.currentTime >= 0) {
        const currentMs = Math.round(data.currentTime * 1000);
        if (highlightOnlyMode) {
          const skipTo = resolveNextHighlightSeekMs(
            currentMs,
            highlightSegments,
          );
          if (skipTo !== null && videoRef.current) {
            videoRef.current.seek(skipTo / 1000);
            setPlaybackMs(skipTo);
            return;
          }
        }
        setPlaybackMs(currentMs);
      }
    },
    [highlightOnlyMode, highlightSegments],
  );

  const handleVideoError = useCallback((err: OnVideoErrorData) => {
    const detail =
      err?.error?.errorString ??
      err?.error?.localizedDescription ??
      '動画ファイルのデコードまたはアクセスに失敗しました。';
    setIsPlaying(false);
    setVideoError(detail);
    setBuffering(false);
    logDiagnostic({
      category: 'session',
      level: 'warn',
      code: 'video/playback-failed',
      message: detail,
    });
  }, []);

  const effectiveDurationMs = Math.max(
    1000,
    loadedDurationMs ?? selectedSession?.video.durationMs ?? 1000,
  );

  const handleSeekToMs = useCallback(
    (targetMs: number) => {
      const safeMs = Math.max(
        0,
        Math.min(effectiveDurationMs, Math.round(targetMs)),
      );
      currentPlaybackMsRef.current = safeMs;
      setPlaybackMs(safeMs);
      if (canRenderNativeVideo && videoRef.current) {
        videoRef.current.seek(safeMs / 1000);
      }
    },
    [canRenderNativeVideo, effectiveDurationMs],
  );

  const handleScrubberPress = useCallback(
    (event: GestureResponderEvent) => {
      if (scrubberWidth <= 0) {
        return;
      }
      const x = Math.max(
        0,
        Math.min(scrubberWidth, event.nativeEvent.locationX),
      );
      const ratio = x / scrubberWidth;
      handleSeekToMs(ratio * effectiveDurationMs);
    },
    [scrubberWidth, effectiveDurationMs, handleSeekToMs],
  );

  const timelineState = useMemo(() => {
    if (!selectedSession) {
      return null;
    }
    return resolvePlaybackTimelineState(selectedSession, playbackMs);
  }, [selectedSession, playbackMs]);

  const saving = useRef(false);
  const handleCommitEditorUpdate = useCallback(
    async (updated: BrewSession) => {
      if (saving.current) return false;
      saving.current = true;
      try {
        await onUpdateSession(updated);
        setSaveNotice('✓ 変更を保存しました');
        notifyResult(true);
        return true;
      } catch {
        notifyResult(false);
        Alert.alert(
          '保存できません',
          '入力内容は保持しています。空き容量を確認して再試行してください。',
        );
        return false;
      } finally {
        saving.current = false;
      }
    },
    [onUpdateSession],
  );

  const handleExportComposedVideo = useCallback(async () => {
    if (!selectedSession || exportState === 'rendering') {
      return;
    }
    const storage = await checkAvailableStorage(
      MIN_FREE_STORAGE_BYTES_FOR_EXPORT,
    );
    if (storage.status === 'insufficient') {
      setExportState('error');
      setExportMessage(storage.message);
      return;
    }

    setExportState('rendering');
    setExportMessage('動画を書き出しています…');
    try {
      const res = await exportBrewSessionVideo(selectedSession);
      const updated: BrewSession = {
        ...selectedSession,
        video: {
          ...selectedSession.video,
          exportedPath: res.exportedPath,
        },
      };
      await onUpdateSession(updated);
      setExportState('completed');
      setExportMessage('書き出しが完了しました');
      notifyResult(true);
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : '動画書き出しに失敗しました。';
      setExportState('error');
      setExportMessage(
        '書き出せませんでした。空き容量と元の動画を確認してください。',
      );
      notifyResult(false);
      logDiagnostic({
        category: 'export',
        level: 'error',
        code: 'export/failed',
        message: msg,
      });
    }
  }, [selectedSession, exportState, onUpdateSession]);

  const handleShareExportedVideo = useCallback(async () => {
    if (!selectedSession?.video.exportedPath) {
      return;
    }
    try {
      await Share.share({
        title: beanTitle(selectedSession),
        url: selectedSession.video.exportedPath,
        message: `${beanTitle(selectedSession)} (${formatNullableMetric(
          selectedSession.recipe.doseGrams,
          'g',
          0,
        )} / ${formatNullableMetric(
          selectedSession.recipe.totalWaterGrams,
          'g',
          0,
        )}) — COFFEE VIDEO MEMO`,
      });
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : '共有シートの起動に失敗しました。';
      setExportMessage(msg);
      Alert.alert('操作を完了できません', msg);
    }
  }, [selectedSession]);

  const handleSaveExportedToPhotos = useCallback(async () => {
    if (!selectedSession?.video.exportedPath) {
      return;
    }
    try {
      await saveExportedVideoToPhotoLibrary(selectedSession.video.exportedPath);
      setExportMessage('書き出し済みMP4を端末の写真フォルダへ保存しました。');
    } catch (err) {
      const msg =
        err instanceof Error
          ? err.message
          : '写真フォルダへの保存に失敗しました。';
      setExportState('error');
      setExportMessage(msg);
      Alert.alert('操作を完了できません', msg);
    }
  }, [selectedSession]);

  const handleConfirmDeleteSession = useCallback(() => {
    if (!selectedSession || !onDeleteSession) {
      return;
    }
    const targetId = selectedSession.sessionId;
    const summary = beanTitle(selectedSession);
    Alert.alert(
      '抽出記録を削除しますか？',
      `「${summary}」の抽出記録をアプリから削除します（端末の写真フォルダ内の原本動画は削除されません）。`,
      [
        { text: 'キャンセル', style: 'cancel' },
        {
          text: '削除する',
          style: 'destructive',
          onPress: () => {
            onDeleteSession(targetId).catch(err => {
              Alert.alert('削除できません', 'もう一度お試しください。');
              logDiagnostic({
                category: 'session',
                level: 'error',
                code: 'session/delete-failed',
                message:
                  err instanceof Error ? err.message : 'セッション削除失敗',
              });
            });
          },
        },
      ],
    );
  }, [selectedSession, onDeleteSession]);

  const handleSaveMemo = async () => {
    if (!selectedSession) {
      return;
    }
    const updated: BrewSession = {
      ...selectedSession,
      memo: {
        ...selectedSession.memo,
        tastingNotes: tastingDraft,
        brewNotes: brewNotesDraft,
        rating: ratingDraft,
      },
    };
    if (await handleCommitEditorUpdate(updated)) {
      if (memoDrafts.get('tasting') === tastingDraft)
        memoDrafts.delete('tasting');
      if (memoDrafts.get('notes') === brewNotesDraft)
        memoDrafts.delete('notes');
      if (memoDrafts.get('rating') === ratingDraft) memoDrafts.delete('rating');
      if (!memoDrafts.size) setEditor(null);
    }
  };
  const openEditor = (section: EditSection) => {
    setSaveNotice(null);
    setEditor(section);
  };
  const cancelEditor = () => {
    if (!editor || saving.current) return;
    const fields = draftGroup(drafts, editor);
    if (
      !fields.size ||
      (editor === 'process' &&
        fields.size === 1 &&
        fields.has('editingEventId'))
    ) {
      fields.clear();
      setEditor(null);
      return;
    }
    Alert.alert(
      '未保存の変更を破棄しますか？',
      '保存済みの内容はそのまま残ります。',
      [
        { text: '編集を続ける', style: 'cancel' },
        {
          text: '変更を破棄',
          style: 'destructive',
          onPress: () => {
            fields.clear();
            setEditor(null);
          },
        },
      ],
    );
  };
  const reviewBeans = () => {
    setSubMode('record');
    openEditor('beans');
  };

  const sessionCarousel = selectedSession ? (
    <SessionCarousel
      sessions={sessions}
      selectedId={selectedSession.sessionId}
      onSelect={id => {
        setSelectedId(id);
        onSelection?.(id);
      }}
    />
  ) : null;

  return (
    <SafeAreaView
      testID="library-safe-area"
      edges={['top', 'bottom']}
      style={styles.root}>
      {/* Top Header */}
      <StatusBar
        hidden={full}
        barStyle={APP_THEME.mode === 'light' ? 'dark-content' : 'light-content'}
      />
      {!full && (
        <View style={styles.topHeader}>
          {/* MEDIA ⇄ RECORD 切替セグメント */}
          <View style={styles.segmentTrack}>
            <TouchableOpacity
              accessibilityRole="button"
              accessibilityState={{ selected: subMode === 'media' }}
              style={[
                styles.segmentBtn,
                subMode === 'media' && styles.segmentBtnActive,
              ]}
              onPress={() => setSubMode('media')}>
              <Text
                maxFontSizeMultiplier={1.6}
                style={[
                  styles.segmentText,
                  subMode === 'media' && styles.segmentTextActive,
                ]}>
                映像
              </Text>
            </TouchableOpacity>
            <TouchableOpacity
              accessibilityRole="button"
              accessibilityState={{ selected: subMode === 'record' }}
              style={[
                styles.segmentBtn,
                subMode === 'record' && styles.segmentBtnActive,
              ]}
              onPress={() => setSubMode('record')}>
              <Text
                maxFontSizeMultiplier={1.6}
                style={[
                  styles.segmentText,
                  subMode === 'record' && styles.segmentTextActive,
                ]}>
                抽出記録
              </Text>
            </TouchableOpacity>
          </View>
        </View>
      )}

      <View style={[styles.workspace, isPortrait && styles.workspacePortrait]}>
        {!full && !isPortrait ? (
          <GlobalNavRail
            activeTab={activeNavTab}
            onSelectTab={onSelectNavTab}
            layout="rail"
          />
        ) : null}

        <View style={styles.detailPane}>
          {!selectedSession || !timelineState ? (
            <View style={styles.emptyDetail}>
              <Text maxFontSizeMultiplier={2} style={styles.emptyDetailText}>
                {libraryState === 'loading'
                  ? '記録を読み込んでいます…'
                  : libraryState === 'unavailable'
                  ? '端末の保存先を利用できません。アプリを再起動してください。'
                  : libraryState === 'failed'
                  ? '記録を読み込めませんでした。アプリを再起動して確認してください。'
                  : '記録がまだありません'}
              </Text>
              {libraryState === 'loading' ? (
                <ActivityIndicator color={APP_THEME.ivory} />
              ) : (
                <TouchableOpacity
                  accessibilityRole="button"
                  style={styles.goCameraBtn}
                  onPress={() => onSelectNavTab('camera')}>
                  <Text
                    maxFontSizeMultiplier={2}
                    style={styles.goCameraBtnText}>
                    {libraryState === 'ready'
                      ? '撮影を始める'
                      : '撮影画面へ戻る'}
                  </Text>
                </TouchableOpacity>
              )}
            </View>
          ) : subMode === 'media' ? (
            <View
              style={[styles.mediaDetailRoot, !isPortrait && styles.wideMedia]}>
              <View testID="media-video-half" style={styles.mediaHalf}>
                {/* 16:9 Real MP4 Video Player + Non-destructive Stagger Overlay Stage */}
                <View style={styles.playerStage}>
                  {canRenderNativeVideo && playableUri ? (
                    <Video
                      key={selectedSession.sessionId}
                      ref={videoRef}
                      source={{ uri: playableUri }}
                      style={StyleSheet.absoluteFill}
                      resizeMode="contain"
                      paused={!isPlaying}
                      repeat={false}
                      progressUpdateInterval={120}
                      onLoadStart={() => setBuffering(true)}
                      onBuffer={event => setBuffering(event.isBuffering)}
                      onLoad={handleVideoLoad}
                      onProgress={handleVideoProgress}
                      onEnd={() => setIsPlaying(false)}
                      onError={handleVideoError}
                    />
                  ) : (
                    <View style={styles.playerBackdrop}>
                      <Text style={styles.playerBackdropTitle}>
                        {videoError
                          ? '動画を再生できません'
                          : '映像が見つかりません'}
                      </Text>
                      <Text style={styles.playerBackdropNote}>
                        {videoError
                          ? '元の動画を写真アプリやファイルで確認してください。'
                          : '記録した工程は以下の情報から確認できます。'}
                      </Text>
                    </View>
                  )}
                  {canRenderNativeVideo &&
                    (buffering || loadedDurationMs === null) && (
                      <ActivityIndicator
                        style={StyleSheet.absoluteFill}
                        accessibilityLabel="動画を読み込み中"
                        color={APP_THEME.onCobalt}
                      />
                    )}
                  <StaggerPlaybackOverlay
                    visible={showOverlay && (canRenderNativeVideo || isPlaying)}
                    session={selectedSession}
                    timeline={timelineState}
                  />
                  <View style={styles.videoActions}>
                    {!full &&
                    (selectedSession.video.exportedPath ||
                      exportSupportedOnPlatform) ? (
                      <TouchableOpacity
                        style={styles.videoAction}
                        accessibilityRole="button"
                        onPress={() => {
                          if (selectedSession.video.exportedPath)
                            handleShareExportedVideo();
                          else setOptions(n => n + 1);
                        }}>
                        <Text
                          maxFontSizeMultiplier={1.4}
                          style={styles.playBtnText}>
                          {selectedSession.video.exportedPath
                            ? '共有'
                            : '書き出し'}
                        </Text>
                      </TouchableOpacity>
                    ) : null}
                    <TouchableOpacity
                      style={styles.videoAction}
                      accessibilityRole="button"
                      onPress={() => setFull(!full)}>
                      <Text
                        maxFontSizeMultiplier={1.4}
                        style={styles.playBtnText}>
                        {full ? '戻る' : '全画面'}
                      </Text>
                    </TouchableOpacity>
                  </View>
                  <TouchableOpacity
                    accessibilityRole="button"
                    style={styles.playBtn}
                    onPress={() => setIsPlaying(prev => !prev)}>
                    <Text
                      maxFontSizeMultiplier={1.4}
                      style={styles.playBtnText}>
                      {isPlaying
                        ? '一時停止'
                        : canRenderNativeVideo
                        ? '▶ 再生'
                        : '▶ 工程のみ再生'}
                    </Text>
                  </TouchableOpacity>
                </View>

                <View style={styles.transport}>
                  <TouchableOpacity
                    accessibilityRole="button"
                    style={styles.seekStepBtn}
                    onPress={() => handleSeekToMs(playbackMs - 5000)}>
                    <Text
                      maxFontSizeMultiplier={1.3}
                      style={styles.seekStepText}>
                      −5s
                    </Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    accessibilityRole="button"
                    style={styles.seekStepBtn}
                    onPress={() => handleSeekToMs(playbackMs + 5000)}>
                    <Text
                      maxFontSizeMultiplier={1.3}
                      style={styles.seekStepText}>
                      ＋5s
                    </Text>
                  </TouchableOpacity>
                  <View style={styles.trackArea}>
                    <View style={styles.scrubberRow}>
                      <Text
                        maxFontSizeMultiplier={1.3}
                        style={styles.scrubberTimeText}>
                        {formatSec(playbackMs)}
                      </Text>
                      <View
                        accessible
                        accessibilityRole="adjustable"
                        accessibilityLabel="再生位置シークバー"
                        style={styles.scrubberTrack}
                        onLayout={e =>
                          setScrubberWidth(e.nativeEvent.layout.width)
                        }
                        accessibilityValue={{
                          min: 0,
                          max: effectiveDurationMs,
                          now: Math.min(playbackMs, effectiveDurationMs),
                          text: formatSec(playbackMs),
                        }}
                        accessibilityActions={[
                          { name: 'increment' },
                          { name: 'decrement' },
                        ]}
                        onAccessibilityAction={e =>
                          handleSeekToMs(
                            playbackMs +
                              (e.nativeEvent.actionName === 'increment'
                                ? 5000
                                : -5000),
                          )
                        }
                        onStartShouldSetResponder={() => true}
                        onResponderGrant={handleScrubberPress}
                        onResponderMove={handleScrubberPress}>
                        <View
                          pointerEvents="none"
                          style={[
                            styles.scrubberFill,
                            {
                              width: `${Math.min(
                                100,
                                Math.max(
                                  0,
                                  (playbackMs / effectiveDurationMs) * 100,
                                ),
                              )}%`,
                            },
                          ]}
                        />
                      </View>
                      <Text
                        maxFontSizeMultiplier={1.3}
                        style={styles.scrubberTimeText}>
                        {formatSec(effectiveDurationMs)}
                      </Text>
                    </View>
                  </View>
                </View>
                {!full && sessionCarousel}
              </View>
              {!full && (
                <>
                  <View
                    testID="media-divider"
                    style={
                      isPortrait ? styles.mediaDivider : styles.verticalDivider
                    }
                  />
                  <ScrollView
                    testID="media-extraction-half"
                    style={styles.mediaHalf}
                    contentContainerStyle={styles.mediaExtractionContent}>
                    <Text style={styles.sectionTitle}>抽出情報</Text>
                    <SessionOverview
                      onReview={reviewBeans}
                      session={selectedSession}
                    />
                    <View style={styles.playerControlsBar}>
                      <View style={styles.controlsTopRow}>
                        <TouchableOpacity
                          accessibilityRole="button"
                          style={styles.switchToRecordBtn}
                          onPress={() => setSubMode('record')}>
                          <Text style={styles.switchToRecordText}>
                            抽出記録を見る
                          </Text>
                        </TouchableOpacity>
                      </View>

                      <LibraryDisclosure
                        key={selectedSession.sessionId + options}
                        sheet
                        initialOpen={options > 0}
                        title="再生オプション・書き出し">
                        <View style={styles.controlsTopRow}>
                          <TouchableOpacity
                            accessibilityRole="button"
                            style={[
                              styles.toggleOverlayBtn,
                              showOverlay && styles.toggleOverlayBtnOn,
                            ]}
                            accessibilityState={{ selected: showOverlay }}
                            onPress={() => setShowOverlay(prev => !prev)}>
                            <Text
                              style={[
                                styles.toggleOverlayText,
                                showOverlay && styles.toggleOverlayTextOn,
                              ]}>
                              抽出情報 {showOverlay ? 'ON' : 'OFF'}
                            </Text>
                          </TouchableOpacity>

                          <TouchableOpacity
                            accessibilityRole="button"
                            accessibilityLabel="ハイライト再生切替"
                            style={[
                              styles.toggleOverlayBtn,
                              highlightOnlyMode && styles.toggleOverlayBtnOn,
                            ]}
                            accessibilityState={{ selected: highlightOnlyMode }}
                            onPress={() => setHighlightOnlyMode(prev => !prev)}>
                            <Text
                              style={[
                                styles.toggleOverlayText,
                                highlightOnlyMode && styles.toggleOverlayTextOn,
                              ]}>
                              ハイライト {highlightOnlyMode ? 'ON' : 'OFF'}
                            </Text>
                          </TouchableOpacity>

                          {exportSupportedOnPlatform ? (
                            <TouchableOpacity
                              accessibilityRole="button"
                              accessibilityLabel="オーバーレイ付き動画を書き出す"
                              disabled={exportState === 'rendering'}
                              style={[
                                styles.exportBtn,
                                exportState === 'rendering' &&
                                  styles.exportBtnDisabled,
                              ]}
                              onPress={handleExportComposedVideo}>
                              <Text style={styles.exportBtnText}>
                                {exportState === 'rendering'
                                  ? '書き出し中...'
                                  : '動画を書き出す'}
                              </Text>
                            </TouchableOpacity>
                          ) : (
                            <View style={styles.exportUnsupportedBadge}>
                              <Text style={styles.exportUnsupportedText}>
                                書き出し未対応 (Android)
                              </Text>
                            </View>
                          )}

                          {selectedSession.video.exportedPath ? (
                            <>
                              <TouchableOpacity
                                accessibilityRole="button"
                                style={styles.shareExportBtn}
                                onPress={handleSaveExportedToPhotos}>
                                <Text style={styles.shareExportBtnText}>
                                  写真へ保存
                                </Text>
                              </TouchableOpacity>
                              <TouchableOpacity
                                accessibilityRole="button"
                                style={styles.shareExportBtn}
                                onPress={handleShareExportedVideo}>
                                <Text style={styles.shareExportBtnText}>
                                  共有
                                </Text>
                              </TouchableOpacity>
                            </>
                          ) : null}
                        </View>
                        {exportMessage ? (
                          <Text
                            style={[
                              styles.exportStatusLine,
                              exportState === 'error' &&
                                styles.exportStatusError,
                            ]}
                            numberOfLines={2}>
                            {exportMessage}
                          </Text>
                        ) : selectedSession.video.exportedPath ? (
                          <Text
                            style={styles.exportStatusLine}
                            numberOfLines={1}>
                            書き出し済み
                          </Text>
                        ) : null}
                      </LibraryDisclosure>
                      <LibraryDisclosure title="工程と抽出グラフ">
                        {/* 24種工程チャプタージャンプ（グラインド・リンス・蒸らし・N投・浸漬・落ち切り） */}
                        <View style={styles.pourSeekRow}>
                          <TouchableOpacity
                            accessibilityRole="button"
                            accessibilityLabel="動画先頭へ移動"
                            style={styles.seekChip}
                            onPress={() => handleSeekToMs(0)}>
                            <Text style={styles.seekChipText}>00:00 開始</Text>
                          </TouchableOpacity>
                          {processChapters.map(ch => {
                            const active =
                              playbackMs >= ch.startMs &&
                              playbackMs <= (ch.endMs ?? ch.startMs + 3000);
                            return (
                              <TouchableOpacity
                                key={ch.id}
                                accessibilityRole="button"
                                accessibilityLabel={`${stageTitle(
                                  ch.label,
                                )} へジャンプ`}
                                style={[
                                  styles.seekChip,
                                  active && styles.seekChipActive,
                                ]}
                                onPress={() => handleSeekToMs(ch.startMs)}>
                                <Text
                                  style={[
                                    styles.seekChipText,
                                    active && styles.seekChipTextActive,
                                  ]}>
                                  {stageTitle(ch.label)} (
                                  {formatSec(ch.startMs)})
                                </Text>
                              </TouchableOpacity>
                            );
                          })}
                        </View>

                        <BrewCurveChart
                          session={selectedSession}
                          highlightTimeMs={playbackMs}
                          durationMsOverride={loadedDurationMs}
                        />
                      </LibraryDisclosure>
                    </View>
                  </ScrollView>
                </>
              )}
            </View>
          ) : (
            <>
              {!editor && saveNotice ? (
                <Text
                  style={styles.saveNoticeText}
                  accessibilityLiveRegion="polite">
                  {saveNotice}
                </Text>
              ) : null}
              <ScrollView
                key={selectedSession.sessionId}
                contentContainerStyle={styles.recordScrollContent}>
                {selectedSession.persistenceState?.video === 'failed' ||
                selectedSession.persistenceState?.video === 'missing' ? (
                  <Text accessibilityRole="alert" style={styles.problemText}>
                    元の動画を開けません。写真アプリやファイルで元の動画を確認してください。
                  </Text>
                ) : null}
                {selectedSession.persistenceState?.metadata === 'failed' ? (
                  <Text accessibilityRole="alert" style={styles.problemText}>
                    抽出情報を保存できませんでした。空き容量を確認して保存し直してください。
                  </Text>
                ) : null}
                {selectedSession.persistenceState?.telemetry === 'failed' ? (
                  <Text accessibilityRole="alert" style={styles.problemText}>
                    重量データを保存できませんでした。記録を確認してください。
                  </Text>
                ) : null}

                <RecordDetails
                  session={selectedSession}
                  carousel={sessionCarousel}
                  position={playbackMs}
                  duration={effectiveDurationMs}
                  onEdit={openEditor}
                  onSeek={handleSeekToMs}
                  onPlay={ms => {
                    handleSeekToMs(ms);
                    setSubMode('media');
                  }}
                  onDelete={
                    onDeleteSession ? handleConfirmDeleteSession : undefined
                  }
                  recipeSummary={autoRecipeSummary.replace(
                    selectedSession.beans.displaySummary,
                    beanTitle(selectedSession),
                  )}
                />
              </ScrollView>
              {editor && (
                <EditSheet
                  section={editor}
                  onCancel={cancelEditor}
                  notice={saveNotice}>
                  {editor === 'memo' ? (
                    <View style={styles.sectionBox}>
                      <View style={styles.sectionHeaderRow}>
                        <Text style={styles.sectionTitle}>
                          味の感想・抽出メモ
                        </Text>
                      </View>

                      <View style={styles.ratingRow}>
                        <Text style={styles.ratingLabel}>評価:</Text>
                        {[1, 2, 3, 4, 5].map(star => {
                          const active = (ratingDraft ?? 0) >= star;
                          return (
                            <TouchableOpacity
                              key={star}
                              accessibilityState={{
                                selected: ratingDraft === star,
                              }}
                              accessibilityRole="button"
                              accessibilityLabel={`評価 ${star} 星`}
                              style={[
                                styles.starBtn,
                                active && styles.starBtnActive,
                              ]}
                              onPress={() =>
                                setRatingDraft(prev =>
                                  prev === star ? null : star,
                                )
                              }>
                              <Text
                                style={[
                                  styles.starText,
                                  active && styles.starTextActive,
                                ]}>
                                ★
                              </Text>
                            </TouchableOpacity>
                          );
                        })}
                        <Text style={styles.ratingValue}>
                          {ratingDraft !== null
                            ? `${ratingDraft} / 5`
                            : '未評価'}
                        </Text>
                      </View>

                      <TextInput
                        multiline
                        style={styles.memoInput}
                        placeholder="味・香りの感想（例：ジャスミン、ピーチ、クリーンな甘み）"
                        placeholderTextColor={APP_THEME.textMuted}
                        value={tastingDraft}
                        onChangeText={setTastingDraft}
                      />
                      <TextInput
                        multiline
                        style={styles.memoInput}
                        placeholder="抽出メモ（挽き目・改善ポイントなど）"
                        placeholderTextColor={APP_THEME.textMuted}
                        value={brewNotesDraft}
                        onChangeText={setBrewNotesDraft}
                      />

                      <View style={styles.saveRow}>
                        <TouchableOpacity
                          accessibilityRole="button"
                          style={styles.saveBtn}
                          accessibilityLabel="メモを保存"
                          onPress={handleSaveMemo}>
                          <Text style={styles.saveBtnText}>メモを保存</Text>
                        </TouchableOpacity>
                      </View>
                    </View>
                  ) : (
                    <RecordMetadataEditor
                      section={editor}
                      session={selectedSession}
                      currentPlaybackMs={playbackMs}
                      onSeekPlaybackMs={handleSeekToMs}
                      onCommitUpdate={handleCommitEditorUpdate}
                      onSaved={() => setEditor(null)}
                    />
                  )}
                </EditSheet>
              )}
            </>
          )}
        </View>

        {!full && isPortrait ? (
          <GlobalNavRail
            activeTab={activeNavTab}
            onSelectTab={onSelectNavTab}
            layout="bottom-bar"
          />
        ) : null}
      </View>
    </SafeAreaView>
  );
}

const makeStyles = (APP_THEME: Palette) =>
  StyleSheet.create({
    root: {
      flex: 1,
      backgroundColor: APP_THEME.black,
    },
    topHeader: {
      minHeight: 50,
      paddingVertical: 4,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: APP_THEME.surface0,
      borderBottomWidth: 1,
      borderBottomColor: APP_THEME.edge,
      paddingHorizontal: 16,
    },
    segmentTrack: {
      flexShrink: 1,
      flexDirection: 'row',
      backgroundColor: APP_THEME.surface2,
      borderWidth: 1,
      borderColor: APP_THEME.edge,
      borderRadius: 999,
      padding: 3,
      gap: 4,
    },
    segmentBtn: {
      flexShrink: 1,
      justifyContent: 'center',
      minHeight: 44,
      paddingHorizontal: 14,
      paddingVertical: 5,
      borderRadius: 999,
    },
    segmentBtnActive: {
      backgroundColor: APP_THEME.cobalt,
    },
    segmentText: {
      color: APP_THEME.textMuted,
      fontSize: 17,
      fontWeight: '800',
    },
    segmentTextActive: {
      color: '#FFFFFF',
    },
    workspace: {
      flex: 1,
      flexDirection: 'row',
      minHeight: 0,
    },
    workspacePortrait: {
      flexDirection: 'column',
    },
    goCameraBtn: {
      paddingHorizontal: 20,
      justifyContent: 'center',
      minHeight: 44,
      backgroundColor: APP_THEME.cobalt,
      paddingVertical: 7,
      borderRadius: 10,
      alignItems: 'center',
    },
    goCameraBtnText: {
      color: '#FFFFFF',
      fontSize: 17,
      fontWeight: '800',
    },
    exportBtn: {
      justifyContent: 'center',
      minHeight: 44,
      backgroundColor: APP_THEME.surface2,
      borderWidth: 1,
      borderColor: APP_THEME.edge,
      paddingHorizontal: 10,
      paddingVertical: 6,
      borderRadius: 10,
    },
    exportBtnDisabled: {
      opacity: 0.45,
    },
    exportBtnText: {
      color: APP_THEME.cobaltLight,
      fontSize: 17,
      fontWeight: '800',
    },
    exportStatusLine: {
      color: APP_THEME.cobaltLight,
      fontSize: 15,
      fontWeight: '700',
    },
    exportStatusError: {
      color: APP_THEME.vermilion,
    },
    detailPane: {
      flex: 1,
      backgroundColor: APP_THEME.black,
      padding: 12,
    },
    emptyDetail: {
      gap: 18,
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
    },
    emptyDetailText: {
      color: APP_THEME.textMuted,
      fontSize: 17,
    },
    wideMedia: { flexDirection: 'row' },
    verticalDivider: {
      width: 2,
      backgroundColor: APP_THEME.acidLime,
      marginHorizontal: 10,
    },
    mediaDetailRoot: { flex: 1, minHeight: 0 },
    mediaHalf: {
      flexGrow: 1,
      flexShrink: 1,
      flexBasis: 0,
      minHeight: 0,
      gap: 6,
    },
    mediaDivider: {
      height: 2,
      backgroundColor: APP_THEME.acidLime,
      marginVertical: 8,
    },
    mediaExtractionContent: { gap: 12, paddingBottom: 12 },
    problemText: { fontSize: 17, color: APP_THEME.vermilion },
    playerStage: {
      flex: 1,
      minHeight: 0,
      backgroundColor: '#12100E',
      borderWidth: 1,
      borderColor: APP_THEME.edge,
      borderRadius: 6,
      overflow: 'hidden',
      position: 'relative',
    },
    playerBackdrop: {
      backgroundColor:
        APP_THEME.mode === 'light' ? APP_THEME.surface1 : 'transparent',
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: 20,
      gap: 4,
    },
    playerBackdropTitle: {
      color: APP_THEME.beige,
      fontSize: 17,
      fontWeight: '800',
      letterSpacing: 1.4,
    },
    playerBackdropNote: {
      color: APP_THEME.textMuted,
      fontSize: 14,
      textAlign: 'center',
    },
    playerControlsBar: {
      gap: 6,
    },
    controlsTopRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      gap: 8,
    },
    playBtn: {
      position: 'absolute',
      bottom: 8,
      left: 8,
      minHeight: 44,
      justifyContent: 'center',
      backgroundColor: APP_THEME.cobalt,
      paddingHorizontal: 12,
      paddingVertical: 6,
      borderRadius: 10,
    },
    playBtnText: {
      color: '#FFFFFF',
      fontSize: 17,
      fontWeight: '800',
      letterSpacing: 0.6,
    },
    toggleOverlayBtn: {
      justifyContent: 'center',
      minHeight: 44,
      backgroundColor: APP_THEME.surface2,
      borderWidth: 1,
      borderColor: APP_THEME.edge,
      paddingHorizontal: 10,
      paddingVertical: 6,
      borderRadius: 10,
    },
    toggleOverlayBtnOn: {
      backgroundColor: APP_THEME.cobalt,
      borderColor: APP_THEME.cobaltLight,
    },
    toggleOverlayText: {
      color: APP_THEME.ivory,
      fontSize: 17,
      fontWeight: '800',
    },
    toggleOverlayTextOn: {
      color: APP_THEME.onCobalt,
    },
    switchToRecordBtn: {
      justifyContent: 'center',
      minHeight: 44,
      marginLeft: 'auto',
      backgroundColor: APP_THEME.surface2,
      borderWidth: 1,
      borderColor: APP_THEME.edge,
      paddingHorizontal: 10,
      paddingVertical: 6,
      borderRadius: 10,
    },
    switchToRecordText: {
      color: APP_THEME.cobaltLight,
      fontSize: 17,
      fontWeight: '800',
    },
    pourSeekRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 6,
    },
    seekChip: {
      justifyContent: 'center',
      minHeight: 44,
      backgroundColor: APP_THEME.surface2,
      borderWidth: 1,
      borderColor: APP_THEME.edge,
      paddingHorizontal: 8,
      paddingVertical: 4,
      borderRadius: 8,
    },
    seekChipActive: {
      borderColor: APP_THEME.cobaltLight,
      backgroundColor: 'rgba(40,85,217,0.14)',
    },
    seekChipText: {
      color: APP_THEME.beige,
      fontSize: 14,
      fontWeight: '700',
    },
    seekChipTextActive: {
      color: APP_THEME.cobaltLight,
      fontWeight: '800',
    },
    recordScrollContent: {
      gap: 24,
      paddingHorizontal: 4,
      paddingBottom: 24,
    },
    sectionBox: { gap: 12 },
    sectionHeaderRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
    },
    sectionTitle: {
      color: APP_THEME.textMuted,
      fontSize: 18,
      fontWeight: '800',
      letterSpacing: 1,
    },
    memoInput: {
      backgroundColor: APP_THEME.surface0,
      borderWidth: 1,
      borderColor: APP_THEME.edge,
      borderRadius: 10,
      paddingHorizontal: 10,
      paddingVertical: 7,
      color: APP_THEME.ivory,
      fontSize: 17,
    },
    saveRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
    },
    saveBtn: {
      backgroundColor: APP_THEME.cobalt,
      minHeight: 44,
      borderRadius: 10,
      justifyContent: 'center',
      paddingHorizontal: 16,
    },
    saveBtnText: { color: APP_THEME.onCobalt, fontSize: 16, fontWeight: '700' },
    saveNoticeText: {
      color: APP_THEME.cobaltLight,
      fontSize: 15,
      fontWeight: '700',
      paddingVertical: 6,
    },
    seekStepBtn: {
      minWidth: 44,
      alignItems: 'center',
      justifyContent: 'center',
      minHeight: 44,
      backgroundColor: APP_THEME.surface2,
      borderWidth: 1,
      borderColor: APP_THEME.edge,
      paddingHorizontal: 6,
      paddingVertical: 6,
      borderRadius: 10,
    },
    seekStepText: {
      color: APP_THEME.ivory,
      fontSize: 17,
      fontWeight: '800',
      fontFamily: 'Courier',
    },
    shareExportBtn: {
      justifyContent: 'center',
      minHeight: 44,
      backgroundColor: APP_THEME.cobalt,
      paddingHorizontal: 9,
      paddingVertical: 6,
      borderRadius: 10,
    },
    shareExportBtnText: {
      color: '#FFFFFF',
      fontSize: 17,
      fontWeight: '800',
    },
    scrubberRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
    },
    scrubberTimeText: {
      color: APP_THEME.textMuted,
      fontSize: 14,
      fontFamily: 'Courier',
      fontWeight: '700',
      minWidth: 34,
    },
    transport: { flexDirection: 'row', gap: 4, alignItems: 'center' },
    trackArea: { flex: 1 },
    videoActions: {
      position: 'absolute',
      top: 6,
      right: 6,
      flexDirection: 'row',
      gap: 6,
    },
    videoAction: {
      minHeight: 44,
      justifyContent: 'center',
      paddingHorizontal: 10,
      borderRadius: 12,
      backgroundColor: '#12100ECC',
    },
    scrubberTrack: {
      flex: 1,
      height: 44,
      backgroundColor: APP_THEME.surface2,
      borderWidth: 1,
      borderColor: APP_THEME.edge,
      borderRadius: 999,
      overflow: 'hidden',
      justifyContent: 'center',
    },
    scrubberFill: {
      height: 6,
      backgroundColor: APP_THEME.acidLime,
      borderRadius: 999,
    },
    exportUnsupportedBadge: {
      backgroundColor: APP_THEME.surface0,
      borderWidth: 1,
      borderColor: APP_THEME.edge,
      paddingHorizontal: 8,
      paddingVertical: 5,
      borderRadius: 10,
    },
    exportUnsupportedText: {
      color: APP_THEME.textMuted,
      fontSize: 14,
      fontWeight: '700',
    },
    ratingRow: {
      flexWrap: 'wrap',
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
    },
    ratingLabel: {
      color: APP_THEME.textMuted,
      fontSize: 17,
      fontWeight: '700',
    },
    starBtn: {
      width: 44,
      height: 44,
      borderRadius: 10,
      borderWidth: 1,
      borderColor: APP_THEME.edge,
      backgroundColor: APP_THEME.surface0,
      alignItems: 'center',
      justifyContent: 'center',
    },
    starBtnActive: {
      borderColor: APP_THEME.cobaltLight,
      backgroundColor: 'rgba(40,85,217,0.16)',
    },
    starText: {
      color: APP_THEME.textMuted,
      fontSize: 20,
    },
    starTextActive: {
      color: APP_THEME.cobaltLight,
    },
    ratingValue: {
      color: APP_THEME.beige,
      fontSize: 17,
      fontWeight: '700',
      marginLeft: 4,
    },
  });

const useStyles = createThemedStyles(makeStyles);
