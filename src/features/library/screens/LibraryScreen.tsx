import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  GestureResponderEvent,
  Image,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import Video, {
  OnLoadData,
  OnProgressData,
  OnVideoErrorData,
  VideoRef,
} from 'react-native-video';
import {
  BrewSession,
  resolvePlaybackTimelineState,
  summarizeFlowStats,
  updateSessionPublication,
} from '../../../domain/brewSession';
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
  onUpdateSession: (updated: BrewSession) => Promise<void>;
  onDeleteSession?: (sessionId: string) => Promise<void>;
}

function formatDateShort(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) {
    return iso;
  }
  const pad2 = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}/${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function formatSec(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const mm = String(Math.floor(sec / 60)).padStart(2, '0');
  const ss = String(sec % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

export function resolvePlayableVideoUri(rawPath: string | null | undefined): string | null {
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
  onUpdateSession,
  onDeleteSession,
}: LibraryScreenProps): React.JSX.Element {
  const videoRef = useRef<VideoRef>(null);
  const [subMode, setSubMode] = useState<LibrarySubMode>(initialSubMode);
  const [selectedId, setSelectedId] = useState<string | null>(
    initialSelectedSessionId ?? sessions[0]?.sessionId ?? null,
  );
  const [showOverlay, setShowOverlay] = useState<boolean>(true);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [playbackMs, setPlaybackMs] = useState<number>(0);
  const [loadedDurationMs, setLoadedDurationMs] = useState<number | null>(null);
  const [scrubberWidth, setScrubberWidth] = useState<number>(0);
  const [videoError, setVideoError] = useState<string | null>(null);
  const [exportState, setExportState] = useState<VideoExportState>('idle');
  const [exportMessage, setExportMessage] = useState<string | null>(null);

  // 非破壊メモ編集用ローカルステート
  const [tastingDraft, setTastingDraft] = useState<string>('');
  const [brewNotesDraft, setBrewNotesDraft] = useState<string>('');
  const [saveNotice, setSaveNotice] = useState<string | null>(null);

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

  useEffect(() => {
    setIsPlaying(false);
    setVideoError(null);
    setLoadedDurationMs(null);
    setExportState('idle');
    setExportMessage(null);
    setPlaybackMs(selectedSession?.timing.brewStartOffsetMs ?? 0);
    setTastingDraft(selectedSession?.memo.tastingNotes ?? '');
    setBrewNotesDraft(selectedSession?.memo.brewNotes ?? '');
    setSaveNotice(null);
  }, [
    selectedSession?.sessionId,
    selectedSession?.timing.brewStartOffsetMs,
    selectedSession?.memo.tastingNotes,
    selectedSession?.memo.brewNotes,
  ]);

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
        if (next >= maxMs) {
          setIsPlaying(false);
          return maxMs;
        }
        return next;
      });
    }, 250);
    return () => clearInterval(id);
  }, [isPlaying, selectedSession, canRenderNativeVideo, loadedDurationMs]);

  const handleVideoLoad = useCallback((data: OnLoadData) => {
    if (Number.isFinite(data.duration) && data.duration > 0) {
      setLoadedDurationMs(Math.round(data.duration * 1000));
    }
    setVideoError(null);
  }, []);

  const handleVideoProgress = useCallback((data: OnProgressData) => {
    if (Number.isFinite(data.currentTime) && data.currentTime >= 0) {
      setPlaybackMs(Math.round(data.currentTime * 1000));
    }
  }, []);

  const handleVideoError = useCallback((err: OnVideoErrorData) => {
    const detail =
      err?.error?.errorString ??
      err?.error?.localizedDescription ??
      '動画ファイルのデコードまたはアクセスに失敗しました。';
    setIsPlaying(false);
    setVideoError(detail);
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

  const flowStats = useMemo(() => {
    if (!selectedSession) {
      return { avgFlowRate: 0, peakFlowRate: 0 };
    }
    return summarizeFlowStats(selectedSession);
  }, [selectedSession]);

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
        message: `${selectedSession.beans.displaySummary} (${selectedSession.recipe.doseGrams}g / ${selectedSession.recipe.totalWaterGrams.toFixed(0)}g) — COFFEE VIDEO MEMO`,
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

  return (
    <View style={styles.root}>
      {/* Top Header */}
      <View style={styles.topHeader}>
        <View>
          <Text style={styles.brandTitle}>COFFEE VIDEO MEMO</Text>
          <Text style={styles.brandSub}>BREW ARCHIVE  •  MEDIA / RECORD</Text>
        </View>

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

        <View style={styles.countBadge}>
          <Text style={styles.countBadgeText}>
            {sessions.length} SESSIONS
          </Text>
        </View>
      </View>

      <View style={styles.workspace}>
        <GlobalNavRail
          activeTab={activeNavTab}
          onSelectTab={onSelectNavTab}
        />

        {/* Left Session List */}
        <View style={styles.listPane}>
          <Text style={styles.paneLabel}>BREW SESSIONS (LOCAL JSON)</Text>
          {sessions.length === 0 ? (
            <View style={styles.emptyListBox}>
              <Text style={styles.emptyListTitle}>記録がまだありません</Text>
              <Text style={styles.emptyListBody}>
                CAMERA画面で録画を停止すると、原本動画と同期した session.json がここへ蓄積されます。
              </Text>
              <TouchableOpacity
                style={styles.goCameraBtn}
                onPress={() => onSelectNavTab('camera')}>
                <Text style={styles.goCameraBtnText}>CAMERA で撮影する</Text>
              </TouchableOpacity>
            </View>
          ) : (
            <ScrollView
              showsVerticalScrollIndicator={false}
              contentContainerStyle={styles.listScrollContent}>
              {sessions.map(session => {
                const isSelected =
                  selectedSession?.sessionId === session.sessionId;
                return (
                  <TouchableOpacity
                    key={session.sessionId}
                    accessibilityRole="button"
                    style={[
                      styles.sessionCard,
                      isSelected && styles.sessionCardSelected,
                    ]}
                    onPress={() => setSelectedId(session.sessionId)}>
                    {session.video.thumbnailPath ? (
                      <Image
                        source={{ uri: session.video.thumbnailPath }}
                        style={styles.sessionCardThumb}
                        resizeMode="cover"
                      />
                    ) : null}
                    <View style={styles.sessionCardHeader}>
                      <Text style={styles.sessionDate}>
                        {formatDateShort(session.recordedAtIso)}
                      </Text>
                      <View
                        style={[
                          styles.visPill,
                          session.publication.visibility === 'public' &&
                            styles.visPillPublic,
                        ]}>
                        <Text style={styles.visPillText}>
                          {session.publication.visibility === 'public'
                            ? 'PUBLIC'
                            : 'LOCAL'}
                        </Text>
                      </View>
                    </View>
                    <Text style={styles.sessionBeanTitle} numberOfLines={1}>
                      {session.beans.displaySummary}
                    </Text>
                    <Text style={styles.sessionMeta} numberOfLines={1}>
                      {formatSec(session.timing.brewDurationMs)} /{' '}
                      {session.recipe.totalWaterGrams.toFixed(0)}g /{' '}
                      {session.pourEvents.length}投
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </ScrollView>
          )}
        </View>

        {/* Right Detail Pane */}
        <View style={styles.detailPane}>
          {!selectedSession || !timelineState ? (
            <View style={styles.emptyDetail}>
              <Text style={styles.emptyDetailText}>
                左のリストから抽出セッションを選択してください
              </Text>
            </View>
          ) : subMode === 'media' ? (
            <View style={styles.mediaDetailRoot}>
              {/* 16:9 Real MP4 Video Player + Non-destructive Stagger Overlay Stage */}
              <View style={styles.playerStage}>
                {canRenderNativeVideo && playableUri ? (
                  <Video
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
                        ? 'VIDEO PLAYBACK ERROR'
                        : 'SIDE-VIEW TIMELINE PREVIEW (NO LOCAL MP4)'}
                    </Text>
                    <Text style={styles.playerBackdropPath} numberOfLines={1}>
                      原本パス:{' '}
                      {selectedSession.video.localPath || '未保存 / 参照なし'}
                    </Text>
                    {videoError ? (
                      <Text style={styles.playerErrorText}>{videoError}</Text>
                    ) : (
                      <Text style={styles.playerBackdropNote}>
                        ローカル動画パスがないためJSONタイムライン同期プレビューで表示しています
                      </Text>
                    )}
                  </View>
                )}

                <StaggerPlaybackOverlay
                  visible={showOverlay}
                  session={selectedSession}
                  timeline={timelineState}
                />
              </View>

              {/* Playback Controls & Pour Seek Bar */}
              <View style={styles.playerControlsBar}>
                <View style={styles.controlsTopRow}>
                  <TouchableOpacity
                    accessibilityRole="button"
                    style={styles.playBtn}
                    onPress={() => setIsPlaying(prev => !prev)}>
                    <Text style={styles.playBtnText}>
                      {isPlaying
                        ? '■ PAUSE'
                        : canRenderNativeVideo
                          ? '▶ PLAY MP4'
                          : '▶ TIMELINE PREVIEW'}
                    </Text>
                  </TouchableOpacity>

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
                    disabled={exportState === 'rendering'}
                    style={[
                      styles.exportBtn,
                      exportState === 'rendering' && styles.exportBtnDisabled,
                    ]}
                    onPress={handleExportComposedVideo}>
                    <Text style={styles.exportBtnText}>
                      {exportState === 'rendering'
                        ? '書き出し中...'
                        : 'EXPORT MP4'}
                    </Text>
                  </TouchableOpacity>

                  {selectedSession.video.exportedPath ? (
                    <>
                      <TouchableOpacity
                        accessibilityRole="button"
                        style={styles.shareExportBtn}
                        onPress={handleSaveExportedToPhotos}>
                        <Text style={styles.shareExportBtnText}>写真へ保存</Text>
                      </TouchableOpacity>
                      <TouchableOpacity
                        accessibilityRole="button"
                        style={styles.shareExportBtn}
                        onPress={handleShareExportedVideo}>
                        <Text style={styles.shareExportBtnText}>共有</Text>
                      </TouchableOpacity>
                    </>
                  ) : null}

                  <TouchableOpacity
                    accessibilityRole="button"
                    style={styles.switchToRecordBtn}
                    onPress={() => setSubMode('record')}>
                    <Text style={styles.switchToRecordText}>
                      RECORD データ編集 →
                    </Text>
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
                    書き出し済み: {selectedSession.video.exportedPath}
                  </Text>
                ) : null}

                {/* Pour Phase Seek Chips */}
                <View style={styles.pourSeekRow}>
                  <TouchableOpacity
                    style={styles.seekChip}
                    onPress={() => handleSeekToMs(0)}>
                    <Text style={styles.seekChipText}>t=0 開始</Text>
                  </TouchableOpacity>
                  {selectedSession.pourEvents.map(ev => {
                    const active =
                      timelineState.activePourIndex === ev.pourIndex;
                    return (
                      <TouchableOpacity
                        key={ev.pourIndex}
                        style={[
                          styles.seekChip,
                          active && styles.seekChipActive,
                        ]}
                        onPress={() => handleSeekToMs(ev.startMs)}>
                        <Text
                          style={[
                            styles.seekChipText,
                            active && styles.seekChipTextActive,
                          ]}>
                          {ev.label} ({formatSec(ev.startMs)})
                        </Text>
                      </TouchableOpacity>
                    );
                  })}
                </View>

                <BrewCurveChart
                  session={selectedSession}
                  highlightTimeMs={playbackMs}
                />
              </View>
            </View>
          ) : (
            <ScrollView
              showsVerticalScrollIndicator={false}
              contentContainerStyle={styles.recordScrollContent}>
              {/* Header Info Card (Beige) */}
              <View style={styles.recordHeroCard}>
                <View style={styles.recordHeroTop}>
                  <Text style={styles.recordRoaster}>
                    {selectedSession.roaster.name}
                    {typeof selectedSession.video.measuredAvgFps === 'number'
                      ? `  •  実測 ${selectedSession.video.measuredAvgFps.toFixed(1)}fps`
                      : ''}
                  </Text>
                  <View style={styles.recordHeroActions}>
                    <TouchableOpacity
                      style={styles.switchMediaMiniBtn}
                      onPress={() => setSubMode('media')}>
                      <Text style={styles.switchMediaMiniText}>
                        MEDIA 再生へ →
                      </Text>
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
                <Text style={styles.recordBeanName}>
                  {selectedSession.beans.displaySummary}
                </Text>
                <Text style={styles.recordBeanMeta}>
                  {selectedSession.beans.country}
                  {selectedSession.beans.region
                    ? ` / ${selectedSession.beans.region}`
                    : ''}{' '}
                  • {selectedSession.farm.name} •{' '}
                  {selectedSession.beans.process ?? 'Process未設定'}
                </Text>
              </View>

              {/* Recipe & Equipment Grid */}
              <View style={styles.statsGrid}>
                <View style={styles.statBox}>
                  <Text style={styles.statKey}>RECIPE</Text>
                  <Text style={styles.statVal}>
                    {selectedSession.recipe.doseGrams}g /{' '}
                    {selectedSession.recipe.totalWaterGrams.toFixed(0)}g (
                    {selectedSession.recipe.ratioLabel})
                  </Text>
                  <Text style={styles.statSub}>
                    湯温 {selectedSession.recipe.waterTempC}℃ • 抽出時間{' '}
                    {formatSec(selectedSession.timing.brewDurationMs)}
                  </Text>
                </View>

                <View style={styles.statBox}>
                  <Text style={styles.statKey}>FLOW SUMMARY</Text>
                  <Text style={styles.statVal}>
                    平均 {flowStats.avgFlowRate.toFixed(1)} g/s / 最大{' '}
                    {flowStats.peakFlowRate.toFixed(1)} g/s
                  </Text>
                  <Text style={styles.statSub}>
                    {selectedSession.equipment.dripper.name} /{' '}
                    {selectedSession.equipment.mill.name}
                  </Text>
                </View>
              </View>

              {/* Graph */}
              <BrewCurveChart session={selectedSession} />

              {/* 非破壊・事後修正エディタ（豆マスタ手動確定・レシピ・器具・投数タイムスタンプ） */}
              <RecordMetadataEditor
                session={selectedSession}
                onCommitUpdate={handleCommitEditorUpdate}
              />

              {/* Pour Events Table */}
              <View style={styles.sectionBox}>
                <Text style={styles.sectionTitle}>
                  POUR EVENTS（投数別データ）
                </Text>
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
                        +{ev.pouredGrams.toFixed(1)} g
                      </Text>
                    </View>
                  ))
                )}
              </View>

              {/* Non-destructive Memo Editor & Publication */}
              <View style={styles.sectionBox}>
                <View style={styles.sectionHeaderRow}>
                  <Text style={styles.sectionTitle}>
                    TASTING & BREW MEMO（非破壊JSON編集）
                  </Text>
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
                    <Text style={styles.saveBtnText}>メモをJSONへ保存</Text>
                  </TouchableOpacity>
                  {saveNotice ? (
                    <Text style={styles.saveNoticeText}>{saveNotice}</Text>
                  ) : null}
                </View>
              </View>
            </ScrollView>
          )}
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: APP_THEME.black,
  },
  topHeader: {
    height: 50,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: APP_THEME.surface0,
    borderBottomWidth: 1,
    borderBottomColor: APP_THEME.edge,
    paddingHorizontal: 16,
  },
  brandTitle: {
    color: APP_THEME.ivory,
    fontSize: 13,
    fontWeight: '800',
    letterSpacing: 1.2,
  },
  brandSub: {
    color: APP_THEME.textMuted,
    fontSize: 8,
    fontWeight: '700',
    letterSpacing: 1.2,
    marginTop: 2,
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
    fontSize: 10,
    fontWeight: '800',
  },
  segmentTextActive: {
    color: '#FFFFFF',
  },
  countBadge: {
    backgroundColor: APP_THEME.beige,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 3,
  },
  countBadgeText: {
    color: APP_THEME.black,
    fontSize: 9,
    fontWeight: '800',
    letterSpacing: 0.8,
  },
  workspace: {
    flex: 1,
    flexDirection: 'row',
    minHeight: 0,
  },
  listPane: {
    width: 224,
    backgroundColor: APP_THEME.surface1,
    borderRightWidth: 1,
    borderRightColor: APP_THEME.edge,
    padding: 10,
  },
  paneLabel: {
    color: APP_THEME.textMuted,
    fontSize: 8.5,
    fontWeight: '800',
    letterSpacing: 1.1,
    marginBottom: 8,
  },
  emptyListBox: {
    backgroundColor: APP_THEME.surface2,
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    borderRadius: 6,
    padding: 12,
    gap: 8,
  },
  emptyListTitle: {
    color: APP_THEME.ivory,
    fontSize: 11.5,
    fontWeight: '800',
  },
  emptyListBody: {
    color: APP_THEME.textMuted,
    fontSize: 10,
    lineHeight: 15,
  },
  goCameraBtn: {
    backgroundColor: APP_THEME.cobalt,
    paddingVertical: 7,
    borderRadius: 4,
    alignItems: 'center',
  },
  goCameraBtnText: {
    color: '#FFFFFF',
    fontSize: 10,
    fontWeight: '800',
  },
  listScrollContent: {
    gap: 7,
    paddingBottom: 14,
  },
  sessionCard: {
    backgroundColor: APP_THEME.surface2,
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    borderRadius: 5,
    padding: 9,
    gap: 3,
  },
  sessionCardSelected: {
    borderColor: APP_THEME.cobalt,
    backgroundColor: 'rgba(40, 85, 217, 0.18)',
  },
  sessionCardThumb: {
    width: '100%',
    height: 58,
    borderRadius: 4,
    marginBottom: 4,
    backgroundColor: APP_THEME.black,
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
    fontSize: 9.5,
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
  sessionCardHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  sessionDate: {
    color: APP_THEME.textMuted,
    fontSize: 8.5,
    fontFamily: 'Courier',
  },
  visPill: {
    backgroundColor: APP_THEME.charcoal,
    paddingHorizontal: 5,
    paddingVertical: 1,
    borderRadius: 2,
  },
  visPillPublic: {
    backgroundColor: APP_THEME.cobalt,
  },
  visPillText: {
    color: APP_THEME.ivory,
    fontSize: 7.5,
    fontWeight: '800',
  },
  sessionBeanTitle: {
    color: APP_THEME.ivory,
    fontSize: 11,
    fontWeight: '800',
  },
  sessionMeta: {
    color: APP_THEME.beige,
    fontSize: 9.5,
    fontFamily: 'Courier',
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
    fontSize: 12,
  },
  mediaDetailRoot: {
    flex: 1,
    gap: 8,
  },
  playerStage: {
    flex: 1,
    minHeight: 150,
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
    fontSize: 10,
    fontWeight: '800',
    letterSpacing: 1.4,
  },
  playerBackdropPath: {
    color: APP_THEME.textMuted,
    fontSize: 9.5,
    fontFamily: 'Courier',
  },
  playerBackdropNote: {
    color: APP_THEME.textMuted,
    fontSize: 8.5,
    textAlign: 'center',
  },
  playerErrorText: {
    color: APP_THEME.vermilion,
    fontSize: 9.5,
    fontWeight: '700',
    textAlign: 'center',
  },
  playerControlsBar: {
    gap: 6,
  },
  controlsTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  playBtn: {
    backgroundColor: APP_THEME.cobalt,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 4,
  },
  playBtnText: {
    color: '#FFFFFF',
    fontSize: 10,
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
    fontSize: 9.5,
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
    fontSize: 9.5,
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
    fontSize: 9,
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
  recordHeroCard: {
    backgroundColor: APP_THEME.beige,
    borderWidth: 1,
    borderColor: APP_THEME.beigeEdge,
    borderRadius: 6,
    padding: 12,
    gap: 3,
  },
  recordHeroTop: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  recordRoaster: {
    color: APP_THEME.brown,
    fontSize: 9.5,
    fontWeight: '800',
    letterSpacing: 1,
  },
  switchMediaMiniBtn: {
    backgroundColor: APP_THEME.cobalt,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 3,
  },
  switchMediaMiniText: {
    color: '#FFFFFF',
    fontSize: 9,
    fontWeight: '800',
  },
  recordBeanName: {
    color: APP_THEME.black,
    fontSize: 15,
    fontWeight: '800',
  },
  recordBeanMeta: {
    color: APP_THEME.charcoal,
    fontSize: 10,
    fontWeight: '600',
  },
  statsGrid: {
    flexDirection: 'row',
    gap: 8,
  },
  statBox: {
    flex: 1,
    backgroundColor: APP_THEME.surface2,
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    borderRadius: 6,
    padding: 10,
    gap: 3,
  },
  statKey: {
    color: APP_THEME.textMuted,
    fontSize: 8,
    fontWeight: '800',
    letterSpacing: 1,
  },
  statVal: {
    color: APP_THEME.ivory,
    fontSize: 12,
    fontWeight: '800',
    fontFamily: 'Courier',
  },
  statSub: {
    color: APP_THEME.textMuted,
    fontSize: 9.5,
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
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  sectionTitle: {
    color: APP_THEME.textMuted,
    fontSize: 8.5,
    fontWeight: '800',
    letterSpacing: 1,
  },
  mutedBody: {
    color: APP_THEME.textMuted,
    fontSize: 10,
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
    fontSize: 10.5,
    fontWeight: '700',
  },
  pourRowTime: {
    color: APP_THEME.textMuted,
    fontSize: 10,
    fontFamily: 'Courier',
  },
  pourRowWeight: {
    color: APP_THEME.acidLime,
    fontSize: 10.5,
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
    fontSize: 9,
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
    fontSize: 11,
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
    fontSize: 10,
    fontWeight: '800',
  },
  saveNoticeText: {
    color: APP_THEME.acidLime,
    fontSize: 9.5,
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
    fontSize: 9.5,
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
    fontSize: 9.5,
    fontWeight: '800',
  },
  scrubberRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  scrubberTimeText: {
    color: APP_THEME.textMuted,
    fontSize: 9,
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
  recordHeroActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  deleteSessionBtn: {
    backgroundColor: APP_THEME.vermilion,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 3,
  },
  deleteSessionBtnText: {
    color: '#FFFFFF',
    fontSize: 8.5,
    fontWeight: '800',
  },
});
