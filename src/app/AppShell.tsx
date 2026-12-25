import { SafeAreaView } from 'react-native-safe-area-context';
import { APP_THEME, LIGHT_THEME, ThemeContext } from '../shared/theme';
import { Alert, StatusBar, Linking, StyleSheet } from 'react-native';
import { notifyResult } from '../shared/feedback';
import type { LibraryMemory } from '../features/library/hooks/useSessionDraft';
import type { MapMemory } from '../features/map/screens/MapScreen';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import type { BrewSession } from '../domain/brewSession';
import { COMMUNITY_PUBLIC_SESSIONS } from '../domain/communityBrewSamples';
import {
  notifySessionDeletedForAnalysis,
  resumeIncompletePostCaptureAnalyses,
  runPostCaptureAnalysisPipeline,
} from '../features/analysis/services/postCaptureAnalysisService';
import { useTimemoreScale } from '../features/camera/hooks/useTimemoreScale';
import {
  CameraDiagnosticsSummary,
  CameraScreen,
} from '../features/camera/screens/CameraScreen';
import {
  LibraryScreen,
  LibrarySubMode,
} from '../features/library/screens/LibraryScreen';
import { MapScreen } from '../features/map/screens/MapScreen';
import { SettingsScreen } from '../features/settings/screens/SettingsScreen';
import {
  applyScreenOrientationPolicy,
  resolveOrientationPolicyForTab,
} from '../platform/orientationService';
import {
  DEFAULT_APP_SETTINGS,
  loadAppSettings,
  PersistedAppSettings,
  saveAppSettings,
} from '../repositories/appSettingsRepository';
import {
  deleteBrewSession,
  getBrewSessionStorageBackend,
  loadAllLocalBrewSessionsWithReport,
  updateBrewSession,
} from '../repositories/brewSessionRepository';
import type { GlobalNavTab } from '../shared/components/GlobalNavRail';
import { logDiagnostic } from '../shared/diagnostics/diagnosticLogger';

const INITIAL_CAMERA_DIAGNOSTICS: CameraDiagnosticsSummary = {
  formatLabel: '未選択 / 初期化中',
  aeLockState: 'unlocked',
  exposureEv: 0,
  audioRecordingEnabled: true,
  scaleConnectionState: 'disconnected',
  scaleDiagnosticMessage: 'TES017 未接続',
  equipmentModelReadiness: 'TFLiteモデル状態未確認',
};

export interface AppShellProps {
  readonly googleMapsApiKeyConfigured?: boolean;
}

/**
 * アプリケーション統合シェル（UIUX.md §5〜§6 / ARCHITECTURE.md 準拠）
 *
 * - 4主要画面 (CAMERA / MEDIA・RECORD / MAP / SETTINGS) の切替と画面方向ポリシーを調停する。
 * - 通常起動時は直接 CAMERA を起動する（Camera First）。
 * - BLE スケール接続（useTimemoreScale）と永続設定（appSettingsRepository）を上位管理し、
 *   タブ切替時にスケール接続が途切れたり設定が消失するのを防ぐ。
 * - CAMERA 以外のタブでは CameraScreen をアンマウントしてカメラセッションを完全停止する。
 */
export function AppShell({
  googleMapsApiKeyConfigured,
}: AppShellProps = {}): React.JSX.Element {
  const memory = React.useRef<LibraryMemory>(new Map());
  const mapMemory = React.useRef<MapMemory | null>(null);
  const queue = React.useRef(Promise.resolve());
  const stored = React.useRef(DEFAULT_APP_SETTINGS);
  const revision = React.useRef(0);
  const [activeTab, setActiveTab] = useState<GlobalNavTab>('camera');
  const [ownSessions, setOwnSessions] = useState<BrewSession[]>([]);
  const beanBagCorrections = useMemo(
    () =>
      ownSessions.flatMap(
        session => session.beanSnapshot?.ocrCorrections ?? [],
      ),
    [ownSessions],
  );
  const [selectedLibrarySessionId, setSelectedLibrarySessionId] = useState<
    string | null
  >(null);
  const [librarySubMode, setLibrarySubMode] = useState<LibrarySubMode>('media');
  const [appSettings, setAppSettings] =
    useState<PersistedAppSettings>(DEFAULT_APP_SETTINGS);
  const [settingsLoaded, setSettingsLoaded] = useState<boolean>(false);
  const [cameraDiagnostics, setCameraDiagnostics] =
    useState<CameraDiagnosticsSummary>(INITIAL_CAMERA_DIAGNOSTICS);

  // タブ切替しても BLE スケール接続を維持する（UIUX.md §5.2）
  const sharedScale = useTimemoreScale();
  const storageBackend = getBrewSessionStorageBackend();
  const [libraryState, setLibraryState] = useState<
    'loading' | 'ready' | 'unavailable' | 'failed'
  >(storageBackend === 'unavailable' ? 'unavailable' : 'loading');

  useEffect(() => {
    let isMounted = true;
    loadAppSettings()
      .then(loadedSettings => {
        if (isMounted) {
          stored.current = loadedSettings;
          setAppSettings(loadedSettings);
          setSettingsLoaded(true);
        }
      })
      .catch(err => {
        logDiagnostic({
          category: 'storage',
          level: 'warn',
          code: 'settings/bootstrap-failed',
          message:
            err instanceof Error
              ? err.message
              : '設定の初期読み込みに失敗しました。',
        });
        if (isMounted) {
          setSettingsLoaded(true);
        }
      });

    if (storageBackend !== 'unavailable') {
      loadAllLocalBrewSessionsWithReport()
        .then(report => {
          if (isMounted) {
            setLibraryState(
              report.corruptedEntries.length && !report.sessions.length
                ? 'failed'
                : 'ready',
            );
            setOwnSessions(prev => [
              ...prev,
              ...report.sessions.filter(
                s => !prev.some(p => p.sessionId === s.sessionId),
              ),
            ]);
            // 再起動後に中断・待機中の撮影後解析ジョブを安全に再開する（第2回レビュー §2）
            resumeIncompletePostCaptureAnalyses(report.sessions, {
              onSessionUpdated: updated => {
                if (isMounted) {
                  setOwnSessions(prev =>
                    prev.map(s =>
                      s.sessionId === updated.sessionId ? updated : s,
                    ),
                  );
                }
              },
            }).catch(() => {});
          }
        })
        .catch(err => {
          if (isMounted) setLibraryState('failed');
          logDiagnostic({
            category: 'session',
            level: 'error',
            code: 'session/bootstrap-load-failed',
            message:
              err instanceof Error
                ? err.message
                : '保存済みセッションの読み込みに失敗しました。',
          });
        });
    }
    return () => {
      isMounted = false;
    };
  }, [storageBackend]);

  // 画面に応じた画面方向ポリシーを適用（CAMERA=横固定 / MEDIA=縦横 / RECORD・MAP・SETTINGS=縦基本）
  useEffect(() => {
    const policy = resolveOrientationPolicyForTab(activeTab, {
      allowMediaLandscape:
        activeTab === 'library' && librarySubMode === 'media',
    });
    applyScreenOrientationPolicy(policy).catch(() => {});
  }, [activeTab, librarySubMode]);

  const handleUpdateSettings = useCallback(
    (
      patch: Partial<
        Omit<PersistedAppSettings, 'schemaVersion' | 'updatedAtIso'>
      >,
    ) => {
      const change = ++revision.current;
      setAppSettings(prev => ({ ...prev, ...patch }));
      queue.current = queue.current.then(async () => {
        try {
          stored.current = await saveAppSettings(patch, stored.current);
        } catch {
          Alert.alert(
            '設定を保存できません',
            '空き容量を確認して、もう一度変更してください。',
          );
        }
        if (change === revision.current) setAppSettings(stored.current);
      });
    },
    [],
  );
  const handleDiagnosticsChange = useCallback(
    (next: CameraDiagnosticsSummary) => {
      setCameraDiagnostics(prev => {
        if (
          prev.formatLabel === next.formatLabel &&
          prev.aeLockState === next.aeLockState &&
          prev.exposureEv === next.exposureEv &&
          prev.audioRecordingEnabled === next.audioRecordingEnabled &&
          prev.scaleConnectionState === next.scaleConnectionState &&
          prev.scaleDiagnosticMessage === next.scaleDiagnosticMessage &&
          prev.equipmentModelReadiness === next.equipmentModelReadiness
        ) {
          return prev;
        }
        return next;
      });
    },
    [],
  );

  const handleSessionSaved = useCallback((saved: BrewSession) => {
    setOwnSessions(prev => {
      const idx = prev.findIndex(s => s.sessionId === saved.sessionId);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = saved;
        return next;
      }
      return [saved, ...prev];
    });
  }, []);

  const handleUpdateSession = useCallback(async (updated: BrewSession) => {
    const saved = await updateBrewSession(updated);
    setOwnSessions(prev =>
      prev.map(s => (s.sessionId === saved.sessionId ? saved : s)),
    );
  }, []);

  const handleReanalyzeSession = useCallback(
    async (session: BrewSession): Promise<void> => {
      const result = await runPostCaptureAnalysisPipeline(session, {
        onDuplicate: 'restart',
        onSessionUpdated: updated => {
          setOwnSessions(prev =>
            prev.map(s => (s.sessionId === updated.sessionId ? updated : s)),
          );
        },
      });
      if (result.status === 'failed' || result.status === 'interrupted') {
        throw new Error(result.errorMessage ?? '再解析に失敗しました。');
      }
    },
    [],
  );

  const handleDeleteSession = useCallback(async (sessionId: string) => {
    // 実行中の撮影後解析を即座に中断し、削除済みセッションの復活書き込みを防止（第3回レビュー §5）
    notifySessionDeletedForAnalysis(sessionId);
    await deleteBrewSession(sessionId);
    memory.current.delete(sessionId);
    setOwnSessions(prev => prev.filter(s => s.sessionId !== sessionId));
    setSelectedLibrarySessionId(prev => (prev === sessionId ? null : prev));
    logDiagnostic({
      category: 'session',
      level: 'info',
      code: 'session/deleted',
      message: `セッション (${sessionId}) のローカルJSON記録を削除しました。`,
    });
  }, []);

  const handleOpenSessionDetail = useCallback((sessionId: string) => {
    setSelectedLibrarySessionId(sessionId);
    setLibrarySubMode('record');
    setActiveTab('library');
  }, []);

  const mergedCameraDiagnostics: CameraDiagnosticsSummary = {
    ...cameraDiagnostics,
    scaleConnectionState: sharedScale.connectionState,
    scaleDiagnosticMessage: sharedScale.diagnosticMessage,
  };

  const theme = appSettings.colorMode === 'light' ? LIGHT_THEME : APP_THEME;
  return (
    <ThemeContext.Provider value={theme}>
      <SafeAreaView
        testID="app-shell"
        edges={['left', 'right']}
        style={[styles.root, { backgroundColor: theme.black }]}
      >
        {renderScreen()}
      </SafeAreaView>
    </ThemeContext.Provider>
  );

  function renderScreen() {
    if (activeTab === 'library') {
      return (
        <LibraryScreen
          libraryState={libraryState}
          memory={memory.current}
          onSelection={setSelectedLibrarySessionId}
          activeNavTab={activeTab}
          onSelectNavTab={setActiveTab}
          sessions={ownSessions}
          initialSelectedSessionId={selectedLibrarySessionId}
          initialSubMode={librarySubMode}
          onSubModeChange={setLibrarySubMode}
          onUpdateSession={handleUpdateSession}
          onDeleteSession={handleDeleteSession}
        />
      );
    }

    if (activeTab === 'map') {
      return (
        <MapScreen
          memory={mapMemory}
          activeNavTab={activeTab}
          onSelectNavTab={setActiveTab}
          ownSessions={ownSessions}
          communitySessions={__DEV__ ? COMMUNITY_PUBLIC_SESSIONS : []}
          onOpenSessionDetail={handleOpenSessionDetail}
          googleMapsApiKeyConfigured={googleMapsApiKeyConfigured}
        />
      );
    }

    if (activeTab === 'settings') {
      return (
        <SettingsScreen
          activeNavTab={activeTab}
          onSelectNavTab={setActiveTab}
          cameraStatus={mergedCameraDiagnostics}
          storageBackend={storageBackend}
          ownSessions={ownSessions}
          appSettings={appSettings}
          onUpdateSettings={handleUpdateSettings}
          weight={
            sharedScale.receiving ? sharedScale.uiSnapshot.weightGrams : null
          }
          onPressScaleAction={async () => {
            try {
              if (sharedScale.connectionState === 'permission-denied') {
                await Linking.openSettings();
                return;
              }
              if (sharedScale.connectionState === 'connected') {
                if (sharedScale.receiving) {
                  const ok = await sharedScale.tare();
                  notifyResult(ok);
                  if (!ok)
                    Alert.alert(
                      '重量をゼロにできません',
                      'スケールの表示を確認してください。',
                    );
                  return;
                }
                await sharedScale.disconnect();
              }
              await sharedScale.scanAndConnect();
            } catch {
              Alert.alert(
                '接続できません',
                'Bluetoothとスケールの電源を確認してください。',
              );
            }
          }}
          onDisconnectScale={() =>
            sharedScale
              .disconnect()
              .catch(() => Alert.alert('切断できませんでした'))
          }
          onOpenSessionDetail={handleOpenSessionDetail}
          onReanalyzeSession={handleReanalyzeSession}
        />
      );
    }

    return (
      <>
        <StatusBar hidden />
        <CameraScreen
          onOpenSaved={handleOpenSessionDetail}
          activeNavTab={activeTab}
          onNavigateTab={setActiveTab}
          onSessionSaved={handleSessionSaved}
          onDiagnosticsChange={handleDiagnosticsChange}
          externalScale={sharedScale}
          beanBagCorrections={beanBagCorrections}
          appSettings={appSettings}
          settingsLoaded={settingsLoaded}
          onUpdateSettings={handleUpdateSettings}
        />
      </>
    );
  }
}

const styles = StyleSheet.create({ root: { flex: 1 } });
