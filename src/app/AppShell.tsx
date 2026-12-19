import React, { useCallback, useEffect, useState } from 'react';
import type { BrewSession } from '../domain/brewSession';
import { COMMUNITY_PUBLIC_SESSIONS } from '../domain/communityBrewSamples';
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
  deleteBrewSession,
  getBrewSessionStorageBackend,
  loadAllLocalBrewSessions,
  updateBrewSession,
} from '../repositories/brewSessionRepository';
import type { GlobalNavTab } from '../shared/components/GlobalNavRail';
import { logDiagnostic } from '../shared/diagnostics/diagnosticLogger';

const INITIAL_CAMERA_DIAGNOSTICS: CameraDiagnosticsSummary = {
  formatLabel: '4K (3840x2160) @ 30fps固定',
  shutterSpeed: '1/60',
  aeLockState: 'unlocked',
  scaleConnectionState: 'disconnected',
  scaleDiagnosticMessage:
    'TES017 未接続（CAMERA画面の03カードをタップして接続）',
  equipmentModelReadiness: 'TFLite学習モデル待機中',
};

export interface AppShellProps {
  readonly googleMapsApiKeyConfigured?: boolean;
}

/**
 * アプリケーション統合シェル（設計書 §02 / §16 準拠）
 * - 4主要画面 (CAMERA / MEDIA・RECORD / MAP / SETTINGS) の切替を調停する。
 * - Feature間の直接依存を禁止し、共通の BrewSession ストアとナビゲーション遷移のみを管理する。
 */
export function AppShell({
  googleMapsApiKeyConfigured,
}: AppShellProps = {}): React.JSX.Element {
  const [activeTab, setActiveTab] = useState<GlobalNavTab>('camera');
  const [ownSessions, setOwnSessions] = useState<BrewSession[]>([]);
  const [selectedLibrarySessionId, setSelectedLibrarySessionId] = useState<
    string | null
  >(null);
  const [librarySubMode, setLibrarySubMode] =
    useState<LibrarySubMode>('media');
  const [wifiOnlyAutoUpload, setWifiOnlyAutoUpload] = useState<boolean>(true);
  const [cameraDiagnostics, setCameraDiagnostics] =
    useState<CameraDiagnosticsSummary>(INITIAL_CAMERA_DIAGNOSTICS);

  const storageBackend = getBrewSessionStorageBackend();

  useEffect(() => {
    let isMounted = true;
    if (storageBackend === 'native-documents-json') {
      loadAllLocalBrewSessions()
        .then(loaded => {
          if (isMounted) {
            setOwnSessions(loaded);
          }
        })
        .catch(() => {
          // 読込失敗時は空配列のまま起動を継続
        });
    }
    return () => {
      isMounted = false;
    };
  }, [storageBackend]);

  const handleDiagnosticsChange = useCallback(
    (next: CameraDiagnosticsSummary) => {
      setCameraDiagnostics(prev => {
        if (
          prev.formatLabel === next.formatLabel &&
          prev.shutterSpeed === next.shutterSpeed &&
          prev.aeLockState === next.aeLockState &&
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
    await updateBrewSession(updated);
    setOwnSessions(prev =>
      prev.map(s => (s.sessionId === updated.sessionId ? updated : s)),
    );
  }, []);

  const handleDeleteSession = useCallback(async (sessionId: string) => {
    await deleteBrewSession(sessionId);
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

  if (activeTab === 'library') {
    return (
      <LibraryScreen
        activeNavTab={activeTab}
        onSelectNavTab={setActiveTab}
        sessions={ownSessions}
        initialSelectedSessionId={selectedLibrarySessionId}
        initialSubMode={librarySubMode}
        onUpdateSession={handleUpdateSession}
        onDeleteSession={handleDeleteSession}
      />
    );
  }

  if (activeTab === 'map') {
    return (
      <MapScreen
        activeNavTab={activeTab}
        onSelectNavTab={setActiveTab}
        ownSessions={ownSessions}
        communitySessions={COMMUNITY_PUBLIC_SESSIONS}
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
        cameraStatus={cameraDiagnostics}
        storageBackend={storageBackend}
        ownSessions={ownSessions}
        wifiOnlyAutoUpload={wifiOnlyAutoUpload}
        onToggleWifiOnlyAutoUpload={() => setWifiOnlyAutoUpload(prev => !prev)}
        onOpenSessionDetail={handleOpenSessionDetail}
      />
    );
  }

  return (
    <CameraScreen
      activeNavTab={activeTab}
      onNavigateTab={setActiveTab}
      onSessionSaved={handleSessionSaved}
      onDiagnosticsChange={handleDiagnosticsChange}
      shotNumber={ownSessions.length + 1}
    />
  );
}
