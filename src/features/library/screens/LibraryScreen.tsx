import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Alert,
  GestureResponderEvent,
  Platform,
  Pressable,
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
  updateSessionPublication,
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
import { APP_THEME } from '../../../shared/theme';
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
  activeNavTab: GlobalNavTab;
  onSelectNavTab: (tab: GlobalNavTab) => void;
  sessions: readonly BrewSession[];
  initialSelectedSessionId?: string | null;
  initialSubMode?: LibrarySubMode;
  onSubModeChange?: (subMode: LibrarySubMode) => void;
  onUpdateSession: (updated: BrewSession) => Promise<void>;
  onDeleteSession?: (sessionId: string) => Promise<void>;
}

function formatSec(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const mm = String(Math.floor(sec / 60)).padStart(2, '0');
  const ss = String(sec % 60).padStart(2, '0');
  return `${mm}:${ss}`;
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
 *   「RECORD（豆・器具・レシピ・重量流速グラフ・投数別データ・非破壊メモ編集・公開設定）」を
 *   シームレスに切り替えられる。
 */
export function LibraryScreen({
  activeNavTab,
  onSelectNavTab,
  sessions,
  initialSelectedSessionId,
  initialSubMode = 'media',
  onSubModeChange,
  onUpdateSession,
  onDeleteSession,
}: LibraryScreenProps): React.JSX.Element {
  const { width, height } = useWindowDimensions();
  const isPortrait = height > width;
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
  const [showOverlay, setShowOverlay] = useState<boolean>(true);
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
  const [tastingDraft, setTastingDraft] = useState<string>('');
  const [brewNotesDraft, setBrewNotesDraft] = useState<string>('');
  const [ratingDraft, setRatingDraft] = useState<number | null>(null);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);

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
    currentPlaybackMsRef.current = initialBrewOffsetRef.current;
    setPlaybackMs(initialBrewOffsetRef.current);
    setSaveNotice(null);
  }, [selectedSession?.sessionId]);

  // メモ・レーティング入力の下書き同期（再生位置には一切干渉しない）
  useEffect(() => {
    setTastingDraft(selectedSession?.memo.tastingNotes ?? '');
    setBrewNotesDraft(selectedSession?.memo.brewNotes ?? '');
    setRatingDraft(selectedSession?.memo.rating ?? null);
  }, [
    selectedSession?.sessionId,
    selectedSession?.memo.tastingNotes,
    selectedSession?.memo.brewNotes,
    selectedSession?.memo.rating,
  ]);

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

  const handleCommitEditorUpdate = useCallback(
    async (updated: BrewSession, notice: string) => {
      await onUpdateSession(updated);
      setSaveNotice(notice);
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
    setExportMessage(
      'オフライン動画書き出し中（Stagger Animation オーバーレイ焼き込み）...',
    );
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
      setExportMessage(`書き出し完了: ${res.exportedPath}`);
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : '動画書き出しに失敗しました。';
      setExportState('error');
      setExportMessage(msg);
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
        title: selectedSession.beans.displaySummary,
        url: selectedSession.video.exportedPath,
        message: `${
          selectedSession.beans.displaySummary
        } (${formatNullableMetric(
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
    }
  }, [selectedSession]);

  const handleConfirmDeleteSession = useCallback(() => {
    if (!selectedSession || !onDeleteSession) {
      return;
    }
    const targetId = selectedSession.sessionId;
    const summary = selectedSession.beans.displaySummary;
    Alert.alert(
      '抽出記録を削除しますか？',
      `「${summary}」の session.json 記録をアプリから削除します（端末の写真フォルダ内の原本動画は削除されません）。`,
      [
        { text: 'キャンセル', style: 'cancel' },
        {
          text: '削除する',
          style: 'destructive',
          onPress: () => {
            onDeleteSession(targetId).catch(err => {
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
    await onUpdateSession(updated);
    setSaveNotice('session.json へ非破壊保存しました（原本動画は不変）');
  };

  const handleTogglePublication = async () => {
    if (!selectedSession) {
      return;
    }
    const nextVisibility =
      selectedSession.publication.visibility === 'public'
        ? 'private'
        : 'public';
    const updated = updateSessionPublication(
      selectedSession,
      nextVisibility,
      tastingDraft || selectedSession.publication.publicMemo,
    );
    await onUpdateSession(updated);
    setSaveNotice(
      nextVisibility === 'public'
        ? '公開キューへ登録しました（Wi-Fi接続時に自動アップロード対象）'
        : '非公開（ローカルのみ）へ変更しました',
    );
  };

  const sessionCarousel = selectedSession ? (
    <SessionCarousel
      sessions={sessions}
      selectedId={selectedSession.sessionId}
      onSelect={setSelectedId}
    />
  ) : null;

  return (
    <SafeAreaView
      testID="library-safe-area"
      edges={['top', 'bottom']}
      style={styles.root}>
      {/* Top Header */}
      <View style={styles.topHeader}>
        {/* MEDIA ⇄ RECORD 切替セグメント */}
        <View style={styles.segmentTrack}>
          <TouchableOpacity
            accessibilityRole="button"
            style={[
              styles.segmentBtn,
              subMode === 'media' && styles.segmentBtnActive,
            ]}
            onPress={() => setSubMode('media')}>
            <Text
              style={[
                styles.segmentText,
                subMode === 'media' && styles.segmentTextActive,
              ]}>
              MEDIA（映像）
            </Text>
          </TouchableOpacity>
          <TouchableOpacity
            accessibilityRole="button"
            style={[
              styles.segmentBtn,
              subMode === 'record' && styles.segmentBtnActive,
            ]}
            onPress={() => setSubMode('record')}>
            <Text
              style={[
                styles.segmentText,
                subMode === 'record' && styles.segmentTextActive,
              ]}>
              RECORD（データ）
            </Text>
          </TouchableOpacity>
        </View>
      </View>

      <View style={[styles.workspace, isPortrait && styles.workspacePortrait]}>
        {!isPortrait ? (
          <GlobalNavRail
            activeTab={activeNavTab}
            onSelectTab={onSelectNavTab}
            layout="rail"
          />
        ) : null}

        <View style={styles.detailPane}>
          {!selectedSession || !timelineState ? (
            <View style={styles.emptyDetail}>
              <Text style={styles.emptyDetailText}>記録がまだありません</Text>
              <TouchableOpacity
                style={styles.goCameraBtn}
                onPress={() => onSelectNavTab('camera')}>
                <Text style={styles.goCameraBtnText}>CAMERA で撮影する</Text>
              </TouchableOpacity>
            </View>
          ) : subMode === 'media' ? (
            <View style={styles.mediaDetailRoot}>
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

                  <StaggerPlaybackOverlay
                    visible={showOverlay}
                    session={selectedSession}
                    timeline={timelineState}
                  />
                  <TouchableOpacity
                    accessibilityRole="button"
                    style={styles.playBtn}
                    onPress={() => setIsPlaying(prev => !prev)}>
                    <Text style={styles.playBtnText}>
                      {isPlaying
                        ? '一時停止'
                        : canRenderNativeVideo
                        ? '▶ 再生'
                        : '▶ 工程プレビュー'}
                    </Text>
                  </TouchableOpacity>
                </View>

                {sessionCarousel}
              </View>
              <View testID="media-divider" style={styles.mediaDivider} />
              <ScrollView
                testID="media-extraction-half"
                style={styles.mediaHalf}
                contentContainerStyle={styles.mediaExtractionContent}>
                <Text style={styles.sectionTitle}>抽出情報</Text>
                <SessionOverview session={selectedSession} />
                <View style={styles.playerControlsBar}>
                  <View style={styles.controlsTopRow}>
                    <TouchableOpacity
                      accessibilityRole="button"
                      style={styles.seekStepBtn}
                      onPress={() => handleSeekToMs(playbackMs - 5000)}>
                      <Text style={styles.seekStepText}>−5s</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      accessibilityRole="button"
                      style={styles.seekStepBtn}
                      onPress={() => handleSeekToMs(playbackMs + 5000)}>
                      <Text style={styles.seekStepText}>＋5s</Text>
                    </TouchableOpacity>

                    <TouchableOpacity
                      accessibilityRole="button"
                      style={styles.switchToRecordBtn}
                      onPress={() => setSubMode('record')}>
                      <Text style={styles.switchToRecordText}>記録を編集</Text>
                    </TouchableOpacity>
                  </View>

                  {/* Interactive Timeline Scrubber Bar */}
                  <View style={styles.scrubberRow}>
                    <Text style={styles.scrubberTimeText}>
                      {formatSec(playbackMs)}
                    </Text>
                    <Pressable
                      accessibilityRole="adjustable"
                      accessibilityLabel="再生位置シークバー"
                      style={styles.scrubberTrack}
                      onLayout={e =>
                        setScrubberWidth(e.nativeEvent.layout.width)
                      }
                      onPress={handleScrubberPress}>
                      <View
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
                    </Pressable>
                    <Text style={styles.scrubberTimeText}>
                      {formatSec(effectiveDurationMs)}
                    </Text>
                  </View>

                  <LibraryDisclosure
                    key={selectedSession.sessionId}
                    title="再生オプション・書き出し">
                    <View style={styles.controlsTopRow}>
                      <TouchableOpacity
                        accessibilityRole="button"
                        style={[
                          styles.toggleOverlayBtn,
                          showOverlay && styles.toggleOverlayBtnOn,
                        ]}
                        onPress={() => setShowOverlay(prev => !prev)}>
                        <Text
                          style={[
                            styles.toggleOverlayText,
                            showOverlay && styles.toggleOverlayTextOn,
                          ]}>
                          OVERLAY {showOverlay ? 'ON' : 'OFF'}
                        </Text>
                      </TouchableOpacity>

                      <TouchableOpacity
                        accessibilityRole="button"
                        accessibilityLabel="ハイライト再生切替"
                        style={[
                          styles.toggleOverlayBtn,
                          highlightOnlyMode && styles.toggleOverlayBtnOn,
                        ]}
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
                              : 'EXPORT MP4'}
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
                            <Text style={styles.shareExportBtnText}>共有</Text>
                          </TouchableOpacity>
                        </>
                      ) : null}
                    </View>
                    {exportMessage ? (
                      <Text
                        style={[
                          styles.exportStatusLine,
                          exportState === 'error' && styles.exportStatusError,
                        ]}
                        numberOfLines={2}>
                        {exportMessage}
                      </Text>
                    ) : selectedSession.video.exportedPath ? (
                      <Text style={styles.exportStatusLine} numberOfLines={1}>
                        書き出し済み
                      </Text>
                    ) : null}
                  </LibraryDisclosure>
                  <LibraryDisclosure title="工程と重量グラフ">
                    {/* 24種工程チャプタージャンプ（グラインド・リンス・蒸らし・N投・浸漬・落ち切り） */}
                    <View style={styles.pourSeekRow}>
                      <TouchableOpacity
                        accessibilityRole="button"
                        accessibilityLabel="動画先頭へ移動"
                        style={styles.seekChip}
                        onPress={() => handleSeekToMs(0)}>
                        <Text style={styles.seekChipText}>t=0 開始</Text>
                      </TouchableOpacity>
                      {processChapters.map(ch => {
                        const active =
                          playbackMs >= ch.startMs &&
                          playbackMs <= (ch.endMs ?? ch.startMs + 3000);
                        return (
                          <TouchableOpacity
                            key={ch.id}
                            accessibilityRole="button"
                            accessibilityLabel={`${ch.label} へジャンプ`}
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
                              {ch.label} ({formatSec(ch.startMs)})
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
            </View>
          ) : (
            <ScrollView
              showsVerticalScrollIndicator={false}
              contentContainerStyle={styles.recordScrollContent}>
              {sessionCarousel}
              <View style={styles.sectionBox}>
                <Text style={styles.sectionTitle}>取得した情報</Text>
                <SessionOverview session={selectedSession} />
                <View style={styles.controlsTopRow}>
                  <TouchableOpacity
                    accessibilityRole="button"
                    style={styles.switchMediaMiniBtn}
                    onPress={() => setSubMode('media')}>
                    <Text style={styles.switchMediaMiniText}>映像を見る</Text>
                  </TouchableOpacity>
                  {onDeleteSession ? (
                    <TouchableOpacity
                      accessibilityRole="button"
                      accessibilityLabel="セッション削除"
                      style={styles.deleteSessionBtn}
                      onPress={handleConfirmDeleteSession}>
                      <Text style={styles.deleteSessionBtnText}>削除</Text>
                    </TouchableOpacity>
                  ) : null}
                </View>
              </View>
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
                  重量データを保存できませんでした。抽出の詳細で記録を確認してください。
                </Text>
              ) : null}

              <Text style={styles.sectionTitle}>入力・修正</Text>
              <RecordMetadataEditor
                key={selectedSession.sessionId}
                section="inputs"
                session={selectedSession}
                onCommitUpdate={handleCommitEditorUpdate}
              />
              <LibraryDisclosure
                key={`memo-${selectedSession.sessionId}`}
                title="メモ"
                summary={
                  selectedSession.memo.brewNotes ||
                  selectedSession.memo.tastingNotes ||
                  '未入力'
                }>
                {/* Non-destructive Memo Editor, 1-5 Rating & Publication */}
                <View style={styles.sectionBox}>
                  <View style={styles.sectionHeaderRow}>
                    <Text style={styles.sectionTitle}>味の感想・抽出メモ</Text>
                    <TouchableOpacity
                      style={[
                        styles.pubToggleBtn,
                        selectedSession.publication.visibility === 'public' &&
                          styles.pubToggleBtnPublic,
                      ]}
                      onPress={handleTogglePublication}>
                      <Text style={styles.pubToggleText}>
                        {selectedSession.publication.visibility === 'public'
                          ? '公開設定: PUBLIC (Wi-Fiキュー)'
                          : '公開設定: PRIVATE (ローカルのみ)'}
                      </Text>
                    </TouchableOpacity>
                  </View>

                  <View style={styles.ratingRow}>
                    <Text style={styles.ratingLabel}>評価:</Text>
                    {[1, 2, 3, 4, 5].map(star => {
                      const active = (ratingDraft ?? 0) >= star;
                      return (
                        <TouchableOpacity
                          key={star}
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
                      {ratingDraft !== null ? `${ratingDraft} / 5` : '未評価'}
                    </Text>
                  </View>

                  <TextInput
                    style={styles.memoInput}
                    placeholder="味・香りの感想（例：ジャスミン、ピーチ、クリーンな甘み）"
                    placeholderTextColor={APP_THEME.textMuted}
                    value={tastingDraft}
                    onChangeText={setTastingDraft}
                  />
                  <TextInput
                    style={styles.memoInput}
                    placeholder="抽出メモ（挽き目・改善ポイントなど）"
                    placeholderTextColor={APP_THEME.textMuted}
                    value={brewNotesDraft}
                    onChangeText={setBrewNotesDraft}
                  />

                  <View style={styles.saveRow}>
                    <TouchableOpacity
                      style={styles.saveBtn}
                      onPress={handleSaveMemo}>
                      <Text style={styles.saveBtnText}>メモを保存</Text>
                    </TouchableOpacity>
                  </View>
                </View>
              </LibraryDisclosure>
              {saveNotice ? (
                <Text
                  style={styles.saveNoticeText}
                  accessibilityLiveRegion="polite">
                  {saveNotice}
                </Text>
              ) : null}
              <LibraryDisclosure
                key={`details-${selectedSession.sessionId}`}
                title="抽出の詳細">
                {/* 動画再生位置連動バー + グラフ（RECORD工程編集と同期） */}
                <View style={styles.sectionBox}>
                  <View style={styles.sectionHeaderRow}>
                    <Text style={styles.sectionTitle}>映像と重量グラフ</Text>
                    <Text style={styles.scrubberTimeText}>
                      {formatSec(playbackMs)} / {formatSec(effectiveDurationMs)}
                    </Text>
                  </View>
                  <View style={styles.controlsTopRow}>
                    <TouchableOpacity
                      accessibilityRole="button"
                      accessibilityLabel="再生位置を5秒戻す"
                      style={styles.seekStepBtn}
                      onPress={() => handleSeekToMs(playbackMs - 5000)}>
                      <Text style={styles.seekStepText}>−5s</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      accessibilityRole="button"
                      accessibilityLabel="再生位置を1秒戻す"
                      style={styles.seekStepBtn}
                      onPress={() => handleSeekToMs(playbackMs - 1000)}>
                      <Text style={styles.seekStepText}>−1s</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      accessibilityRole="button"
                      accessibilityLabel="再生位置を1秒進める"
                      style={styles.seekStepBtn}
                      onPress={() => handleSeekToMs(playbackMs + 1000)}>
                      <Text style={styles.seekStepText}>＋1s</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      accessibilityRole="button"
                      accessibilityLabel="再生位置を5秒進める"
                      style={styles.seekStepBtn}
                      onPress={() => handleSeekToMs(playbackMs + 5000)}>
                      <Text style={styles.seekStepText}>＋5s</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      accessibilityRole="button"
                      accessibilityLabel="現在位置でMEDIA映像を確認"
                      style={styles.switchMediaMiniBtn}
                      onPress={() => setSubMode('media')}>
                      <Text style={styles.switchMediaMiniText}>
                        この位置を映像で見る →
                      </Text>
                    </TouchableOpacity>
                  </View>
                  <BrewCurveChart
                    session={selectedSession}
                    highlightTimeMs={playbackMs}
                    durationMsOverride={loadedDurationMs}
                  />
                </View>

                {typeof selectedSession.video.measuredAvgFps === 'number' ? (
                  <Text style={styles.mutedBody}>
                    撮影フレームレート　実測{' '}
                    {selectedSession.video.measuredAvgFps.toFixed(1)}fps
                  </Text>
                ) : null}
                {/* 非破壊・事後修正エディタ（豆マスタ手動確定・レシピ・器具・投数・24種工程動画連動編集） */}
                <RecordMetadataEditor
                  section="details"
                  session={selectedSession}
                  currentPlaybackMs={playbackMs}
                  onSeekPlaybackMs={handleSeekToMs}
                  onJumpToVideoAtMs={ms => {
                    handleSeekToMs(ms);
                    setSubMode('media');
                  }}
                  onCommitUpdate={handleCommitEditorUpdate}
                />

                {/* Pour Events Table */}
                <View style={styles.sectionBox}>
                  <Text style={styles.sectionTitle}>投ごとの注湯量</Text>
                  {selectedSession.pourEvents.length === 0 ? (
                    <Text style={styles.mutedBody}>
                      投数イベント記録なし（スケール接続時または手動タップで記録）
                    </Text>
                  ) : (
                    selectedSession.pourEvents.map(ev => (
                      <View key={ev.pourIndex} style={styles.pourRow}>
                        <Text style={styles.pourRowLabel}>{ev.label}</Text>
                        <Text style={styles.pourRowTime}>
                          {formatSec(ev.startMs)} —{' '}
                          {ev.endMs !== null ? formatSec(ev.endMs) : '--:--'}
                        </Text>
                        <Text style={styles.pourRowWeight}>
                          {typeof ev.pouredGrams === 'number' &&
                          Number.isFinite(ev.pouredGrams)
                            ? `+${ev.pouredGrams.toFixed(1)} g`
                            : '+-- g (不明)'}
                        </Text>
                      </View>
                    ))
                  )}
                </View>

                {/* 自動生成レシピ要約（実測・確定値のみ使用、未取得値は -- 表記） */}
                <View style={styles.sectionBox}>
                  <Text style={styles.sectionTitle}>レシピ要約</Text>
                  <Text style={styles.recipeSummaryText}>
                    {autoRecipeSummary}
                  </Text>
                </View>
              </LibraryDisclosure>
            </ScrollView>
          )}
        </View>

        {isPortrait ? (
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

const styles = StyleSheet.create({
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
    flexDirection: 'row',
    backgroundColor: APP_THEME.surface2,
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    borderRadius: 999,
    padding: 3,
    gap: 4,
  },
  segmentBtn: {
    paddingHorizontal: 14,
    paddingVertical: 5,
    borderRadius: 999,
  },
  segmentBtnActive: {
    backgroundColor: APP_THEME.cobalt,
  },
  segmentText: {
    color: APP_THEME.textMuted,
    fontSize: 16,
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
    backgroundColor: APP_THEME.cobalt,
    paddingVertical: 7,
    borderRadius: 4,
    alignItems: 'center',
  },
  goCameraBtnText: {
    color: '#FFFFFF',
    fontSize: 16,
    fontWeight: '800',
  },
  exportBtn: {
    backgroundColor: APP_THEME.brownDark,
    borderWidth: 1,
    borderColor: APP_THEME.brownDarkEdge,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 4,
  },
  exportBtnDisabled: {
    opacity: 0.45,
  },
  exportBtnText: {
    color: APP_THEME.acidLime,
    fontSize: 16,
    fontWeight: '800',
  },
  exportStatusLine: {
    color: APP_THEME.acidLime,
    fontSize: 9,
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
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  emptyDetailText: {
    color: APP_THEME.textMuted,
    fontSize: 16,
  },
  mediaDetailRoot: { flex: 1, minHeight: 0 },
  mediaHalf: { flexGrow: 1, flexShrink: 1, flexBasis: 0, minHeight: 0, gap: 6 },
  mediaDivider: {
    height: 2,
    backgroundColor: APP_THEME.acidLime,
    marginVertical: 8,
  },
  mediaExtractionContent: { gap: 12, paddingBottom: 12 },
  problemText: { fontSize: 16, color: APP_THEME.vermilion },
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
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 20,
    gap: 4,
  },
  playerBackdropTitle: {
    color: APP_THEME.brown,
    fontSize: 16,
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
    borderRadius: 4,
  },
  playBtnText: {
    color: '#FFFFFF',
    fontSize: 16,
    fontWeight: '800',
    letterSpacing: 0.6,
  },
  toggleOverlayBtn: {
    backgroundColor: APP_THEME.surface2,
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 4,
  },
  toggleOverlayBtnOn: {
    backgroundColor: APP_THEME.beige,
    borderColor: APP_THEME.beigeEdge,
  },
  toggleOverlayText: {
    color: APP_THEME.ivory,
    fontSize: 16,
    fontWeight: '800',
  },
  toggleOverlayTextOn: {
    color: APP_THEME.black,
  },
  switchToRecordBtn: {
    marginLeft: 'auto',
    backgroundColor: APP_THEME.surface2,
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 4,
  },
  switchToRecordText: {
    color: APP_THEME.beige,
    fontSize: 16,
    fontWeight: '800',
  },
  pourSeekRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  seekChip: {
    backgroundColor: APP_THEME.surface2,
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 3,
  },
  seekChipActive: {
    borderColor: APP_THEME.acidLime,
    backgroundColor: 'rgba(198, 243, 74, 0.14)',
  },
  seekChipText: {
    color: APP_THEME.beige,
    fontSize: 14,
    fontWeight: '700',
  },
  seekChipTextActive: {
    color: APP_THEME.acidLime,
    fontWeight: '800',
  },
  recordScrollContent: {
    gap: 10,
    paddingBottom: 20,
  },
  switchMediaMiniBtn: {
    backgroundColor: APP_THEME.cobalt,
    paddingHorizontal: 8,
    minHeight: 44,
    justifyContent: 'center',
    paddingVertical: 3,
    borderRadius: 3,
  },
  switchMediaMiniText: {
    color: '#FFFFFF',
    fontSize: 16,
    fontWeight: '800',
  },
  sectionBox: {
    backgroundColor: APP_THEME.surface2,
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    borderRadius: 6,
    padding: 10,
    gap: 7,
  },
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
  mutedBody: {
    color: APP_THEME.textMuted,
    fontSize: 16,
  },
  pourRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderBottomWidth: 1,
    borderBottomColor: APP_THEME.edge,
    paddingVertical: 4,
  },
  pourRowLabel: {
    color: APP_THEME.ivory,
    fontSize: 16,
    fontWeight: '700',
  },
  pourRowTime: {
    color: APP_THEME.textMuted,
    fontSize: 14,
    fontFamily: 'Courier',
  },
  pourRowWeight: {
    color: APP_THEME.acidLime,
    fontSize: 16,
    fontWeight: '800',
    fontFamily: 'Courier',
  },
  pubToggleBtn: {
    backgroundColor: APP_THEME.charcoal,
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 4,
  },
  pubToggleBtnPublic: {
    backgroundColor: APP_THEME.cobalt,
    borderColor: APP_THEME.cobaltLight,
  },
  pubToggleText: {
    color: APP_THEME.ivory,
    fontSize: 14,
    fontWeight: '800',
  },
  memoInput: {
    backgroundColor: APP_THEME.surface0,
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    borderRadius: 4,
    paddingHorizontal: 10,
    paddingVertical: 7,
    color: APP_THEME.ivory,
    fontSize: 16,
  },
  saveRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  saveBtn: {
    backgroundColor: APP_THEME.beige,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 4,
  },
  saveBtnText: {
    color: APP_THEME.black,
    fontSize: 16,
    fontWeight: '800',
  },
  saveNoticeText: {
    color: APP_THEME.acidLime,
    fontSize: 16,
    fontWeight: '700',
    flex: 1,
  },
  seekStepBtn: {
    backgroundColor: APP_THEME.surface2,
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    paddingHorizontal: 8,
    paddingVertical: 6,
    borderRadius: 4,
  },
  seekStepText: {
    color: APP_THEME.ivory,
    fontSize: 16,
    fontWeight: '800',
    fontFamily: 'Courier',
  },
  shareExportBtn: {
    backgroundColor: APP_THEME.cobalt,
    paddingHorizontal: 9,
    paddingVertical: 6,
    borderRadius: 4,
  },
  shareExportBtnText: {
    color: '#FFFFFF',
    fontSize: 16,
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
  scrubberTrack: {
    flex: 1,
    height: 10,
    backgroundColor: APP_THEME.surface2,
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    borderRadius: 999,
    overflow: 'hidden',
    justifyContent: 'center',
  },
  scrubberFill: {
    height: '100%',
    backgroundColor: APP_THEME.acidLime,
    borderRadius: 999,
  },
  deleteSessionBtn: {
    backgroundColor: APP_THEME.vermilion,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 3,
  },
  deleteSessionBtnText: {
    color: '#FFFFFF',
    fontSize: 16,
    fontWeight: '800',
  },
  exportUnsupportedBadge: {
    backgroundColor: APP_THEME.surface0,
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    paddingHorizontal: 8,
    paddingVertical: 5,
    borderRadius: 4,
  },
  exportUnsupportedText: {
    color: APP_THEME.textMuted,
    fontSize: 14,
    fontWeight: '700',
  },
  recipeSummaryText: {
    color: APP_THEME.ivory,
    fontSize: 16,
    lineHeight: 16,
    fontFamily: 'Courier',
    backgroundColor: APP_THEME.surface0,
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    borderRadius: 4,
    padding: 8,
  },
  ratingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  ratingLabel: {
    color: APP_THEME.textMuted,
    fontSize: 16,
    fontWeight: '700',
  },
  starBtn: {
    width: 26,
    height: 26,
    borderRadius: 4,
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    backgroundColor: APP_THEME.surface0,
    alignItems: 'center',
    justifyContent: 'center',
  },
  starBtnActive: {
    borderColor: APP_THEME.acidLime,
    backgroundColor: 'rgba(198, 243, 74, 0.16)',
  },
  starText: {
    color: APP_THEME.textMuted,
    fontSize: 13,
  },
  starTextActive: {
    color: APP_THEME.acidLime,
  },
  ratingValue: {
    color: APP_THEME.beige,
    fontSize: 16,
    fontWeight: '700',
    marginLeft: 4,
  },
});
