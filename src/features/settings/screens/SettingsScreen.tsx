import React, { useEffect, useState } from 'react';
import {
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  useWindowDimensions,
  View,
} from 'react-native';
import type { BrewSession } from '../../../domain/brewSession';
import {
  checkAvailableStorage,
  StorageCheckResult,
} from '../../../platform/storageService';
import {
  DEFAULT_APP_SETTINGS,
  PersistedAppSettings,
} from '../../../repositories/appSettingsRepository';
import type { SessionStorageBackendType } from '../../../repositories/brewSessionRepository';
import {
  GlobalNavRail,
  GlobalNavTab,
} from '../../../shared/components/GlobalNavRail';
import {
  clearDiagnosticLogs,
  DiagnosticLogEntry,
  getDiagnosticLogs,
  subscribeDiagnosticLogs,
} from '../../../shared/diagnostics/diagnosticLogger';
import { APP_THEME } from '../../../shared/theme';

export interface SettingsCameraStatus {
  readonly formatLabel: string;
  readonly aeLockState: string;
  readonly exposureEv?: number;
  readonly audioRecordingEnabled?: boolean;
  readonly scaleConnectionState: string;
  readonly scaleDiagnosticMessage: string;
  readonly equipmentModelReadiness: string;
}

export interface SettingsScreenProps {
  activeNavTab: GlobalNavTab;
  onSelectNavTab: (tab: GlobalNavTab) => void;
  cameraStatus: SettingsCameraStatus;
  storageBackend: SessionStorageBackendType;
  ownSessions: readonly BrewSession[];
  appSettings?: PersistedAppSettings;
  onUpdateSettings?: (
    patch: Partial<
      Omit<PersistedAppSettings, 'schemaVersion' | 'updatedAtIso'>
    >,
  ) => void;
  wifiOnlyAutoUpload: boolean;
  onToggleWifiOnlyAutoUpload: () => void;
  onPressScaleAction?: () => void;
  onDisconnectScale?: () => void;
  onOpenSessionDetail: (sessionId: string) => void;
}

/**
 * SETTINGS画面（UIUX.md §4.2 / §7 準拠）
 *
 * - 「ユーザー設定（永続化される設定：撮影初期設定・スケール接続・公開設定）」と
 *   「開発者モード（折りたたみ配下に診断ログ・ストレージ詳細・モデル状態）」を明確に分離。
 * - 縦画面時は下部ナビゲーションバー＋1列レイアウト、横画面時は左レール＋2列グリッドへ自動適応する。
 */
export function SettingsScreen({
  activeNavTab,
  onSelectNavTab,
  cameraStatus,
  storageBackend,
  ownSessions,
  appSettings = DEFAULT_APP_SETTINGS,
  onUpdateSettings,
  wifiOnlyAutoUpload,
  onToggleWifiOnlyAutoUpload,
  onPressScaleAction,
  onDisconnectScale,
  onOpenSessionDetail,
}: SettingsScreenProps): React.JSX.Element {
  const { width, height } = useWindowDimensions();
  const isPortrait = height > width;

  const [developerModeOpen, setDeveloperModeOpen] = useState<boolean>(false);
  const [diagnosticLogs, setDiagnosticLogs] = useState<
    readonly DiagnosticLogEntry[]
  >(() => getDiagnosticLogs());
  const [storageInfo, setStorageInfo] = useState<StorageCheckResult | null>(
    null,
  );

  useEffect(() => {
    const unsubscribe = subscribeDiagnosticLogs(entries => {
      setDiagnosticLogs(entries);
    });
    let mounted = true;
    checkAvailableStorage()
      .then(res => {
        if (mounted) {
          setStorageInfo(res);
        }
      })
      .catch(() => {});
    return () => {
      mounted = false;
      unsubscribe();
    };
  }, []);

  const queuedSessions = ownSessions.filter(
    s => s.publication.uploadStatus === 'queued-wifi',
  );
  const privateCount = ownSessions.filter(
    s => s.publication.visibility === 'private',
  ).length;
  const isScaleConnected = cameraStatus.scaleConnectionState === 'connected';

  const rowContainerStyle = isPortrait ? styles.stackColumn : styles.gridRow;

  return (
    <View style={styles.root}>
      {/* Top Header */}
      <View style={styles.topHeader}>
        <Text style={styles.brandTitle}>設定</Text>
        <View style={styles.badge}>
          <Text style={styles.badgeText}>ローカル保存</Text>
        </View>
      </View>

      <View
        style={[
          styles.workspace,
          isPortrait && styles.workspacePortrait,
        ]}>
        {!isPortrait ? (
          <GlobalNavRail
            activeTab={activeNavTab}
            onSelectTab={onSelectNavTab}
            layout="rail"
          />
        ) : null}

        <ScrollView
          style={styles.contentScroll}
          contentContainerStyle={styles.contentContainer}
          showsVerticalScrollIndicator={false}>
          {/* === ユーザー設定セクション === */}
          <View style={rowContainerStyle}>
            {/* Card 1: 撮影設定（永続化） */}
            <View style={styles.card}>
              <Text style={styles.cardTitle}>カメラ撮影設定</Text>

              <View style={styles.kvRow}>
                <Text style={styles.kvKey}>撮影モード</Text>
                <TouchableOpacity
                  accessibilityRole="button"
                  accessibilityLabel="撮影モード切替"
                  style={styles.togglePill}
                  onPress={() =>
                    onUpdateSettings?.({
                      captureMode:
                        appSettings.captureMode === 'full-process'
                          ? 'drip-only'
                          : 'full-process',
                    })
                  }>
                  <Text style={styles.togglePillText}>
                    {appSettings.captureMode === 'full-process'
                      ? 'フル工程'
                      : '抽出のみ'}
                  </Text>
                </TouchableOpacity>
              </View>

              <View style={styles.kvRow}>
                <Text style={styles.kvKey}>配置ガイド初期表示</Text>
                <TouchableOpacity
                  accessibilityRole="switch"
                  accessibilityLabel="配置ガイド初期表示切替"
                  accessibilityState={{ checked: appSettings.showPlacementGuide }}
                  style={[
                    styles.togglePill,
                    appSettings.showPlacementGuide && styles.togglePillActive,
                  ]}
                  onPress={() =>
                    onUpdateSettings?.({
                      showPlacementGuide: !appSettings.showPlacementGuide,
                    })
                  }>
                  <Text
                    style={[
                      styles.togglePillText,
                      appSettings.showPlacementGuide &&
                        styles.togglePillTextActive,
                    ]}>
                    {appSettings.showPlacementGuide ? 'ON' : 'OFF'}
                  </Text>
                </TouchableOpacity>
              </View>

              <View style={styles.kvRow}>
                <Text style={styles.kvKey}>音声録音</Text>
                <TouchableOpacity
                  accessibilityRole="switch"
                  accessibilityLabel="音声録音設定切替"
                  accessibilityState={{
                    checked: appSettings.audioRecordingEnabled,
                  }}
                  style={[
                    styles.togglePill,
                    appSettings.audioRecordingEnabled && styles.togglePillActive,
                  ]}
                  onPress={() =>
                    onUpdateSettings?.({
                      audioRecordingEnabled: !appSettings.audioRecordingEnabled,
                    })
                  }>
                  <Text
                    style={[
                      styles.togglePillText,
                      appSettings.audioRecordingEnabled &&
                        styles.togglePillTextActive,
                    ]}>
                    {appSettings.audioRecordingEnabled ? 'ON' : 'OFF'}
                  </Text>
                </TouchableOpacity>
              </View>

              <View style={styles.kvRow}>
                <Text style={styles.kvKey}>録画前に自動でAEロック</Text>
                <TouchableOpacity
                  accessibilityRole="switch"
                  accessibilityLabel="録画前自動AEロック切替"
                  accessibilityState={{
                    checked: appSettings.aeLockBeforeRecording,
                  }}
                  style={[
                    styles.togglePill,
                    appSettings.aeLockBeforeRecording && styles.togglePillActive,
                  ]}
                  onPress={() =>
                    onUpdateSettings?.({
                      aeLockBeforeRecording: !appSettings.aeLockBeforeRecording,
                    })
                  }>
                  <Text
                    style={[
                      styles.togglePillText,
                      appSettings.aeLockBeforeRecording &&
                        styles.togglePillTextActive,
                    ]}>
                    {appSettings.aeLockBeforeRecording ? 'ON' : 'OFF'}
                  </Text>
                </TouchableOpacity>
              </View>

              <View style={styles.kvRow}>
                <Text style={styles.kvKey}>録画フレームレート</Text>
                <Text style={styles.kvVal}>30fps 固定</Text>
              </View>
            </View>

            {/* Card 2: BLE Scale（上位スコープでタブ切替時も接続維持） */}
            <View style={styles.card}>
              <Text style={styles.cardTitle}>
                コーヒースケール（TIMEMORE TES017）
              </Text>

              <View style={styles.kvRow}>
                <Text style={styles.kvKey}>接続状態</Text>
                <Text
                  style={[
                    styles.kvVal,
                    isScaleConnected && styles.kvValAccent,
                  ]}>
                  {isScaleConnected
                    ? '接続済み'
                    : cameraStatus.scaleConnectionState === 'disconnected'
                      ? '未接続'
                      : cameraStatus.scaleConnectionState}
                </Text>
              </View>

              <View style={styles.actionRow}>
                {onPressScaleAction ? (
                  <TouchableOpacity
                    accessibilityRole="button"
                    accessibilityLabel={
                      isScaleConnected
                        ? 'スケールをゼロリセット'
                        : 'スケールをスキャンして接続'
                    }
                    style={[styles.togglePill, styles.togglePillActive]}
                    onPress={onPressScaleAction}>
                    <Text
                      style={[
                        styles.togglePillText,
                        styles.togglePillTextActive,
                      ]}>
                      {isScaleConnected ? 'Tare (0.0g)' : '接続する'}
                    </Text>
                  </TouchableOpacity>
                ) : null}
                {isScaleConnected && onDisconnectScale ? (
                  <TouchableOpacity
                    accessibilityRole="button"
                    accessibilityLabel="スケールを切断"
                    style={styles.togglePill}
                    onPress={onDisconnectScale}>
                    <Text style={styles.togglePillText}>切断</Text>
                  </TouchableOpacity>
                ) : null}
              </View>

              <Text style={styles.hintText}>
                本体底面のボタンを3秒長押しして白色LEDが高速点滅している状態で接続します。タブ移動後も接続を維持します。
              </Text>
            </View>
          </View>

          {/* Card 3: 公開設定・記録サマリー */}
          <View style={styles.card}>
            <View style={styles.cardHeaderBetween}>
              <Text style={styles.cardTitle}>記録・公開設定</Text>
              <TouchableOpacity
                accessibilityRole="switch"
                accessibilityLabel="Wi-Fi限定自動送信切替"
                accessibilityState={{ checked: wifiOnlyAutoUpload }}
                style={[
                  styles.togglePill,
                  wifiOnlyAutoUpload && styles.togglePillActive,
                ]}
                onPress={onToggleWifiOnlyAutoUpload}>
                <Text
                  style={[
                    styles.togglePillText,
                    wifiOnlyAutoUpload && styles.togglePillTextActive,
                  ]}>
                  Wi-Fi限定 {wifiOnlyAutoUpload ? 'ON' : 'OFF'}
                </Text>
              </TouchableOpacity>
            </View>

            <View style={styles.kvRow}>
              <Text style={styles.kvKey}>保存済み記録</Text>
              <Text style={styles.kvVal}>
                全 {ownSessions.length} 件（非公開 {privateCount} 件 / 公開待ち{' '}
                {queuedSessions.length} 件）
              </Text>
            </View>

            {queuedSessions.length > 0 ? (
              <View style={styles.queueList}>
                {queuedSessions.map(s => (
                  <TouchableOpacity
                    key={s.sessionId}
                    accessibilityRole="button"
                    accessibilityLabel={`${s.beans.displaySummary} の詳細を開く`}
                    style={styles.queueItem}
                    onPress={() => onOpenSessionDetail(s.sessionId)}>
                    <View style={styles.queueItemBody}>
                      <Text style={styles.queueItemTitle} numberOfLines={1}>
                        {s.beans.displaySummary}
                      </Text>
                      <Text style={styles.queueItemSub}>
                        ローカル待機中（サーバー連携は基盤検証後に有効化）
                      </Text>
                    </View>
                    <Text style={styles.queueItemAction}>詳細 →</Text>
                  </TouchableOpacity>
                ))}
              </View>
            ) : null}
          </View>

          {/* === 開発者モードセクション（通常時は折りたたみ） === */}
          <View style={styles.card}>
            <TouchableOpacity
              accessibilityRole="button"
              accessibilityLabel="開発者モードを展開または折りたたむ"
              style={styles.cardHeaderBetween}
              onPress={() => setDeveloperModeOpen(prev => !prev)}>
              <View>
                <Text style={styles.cardTitle}>開発者モード（診断・詳細）</Text>
                <Text style={styles.hintText}>
                  カメラ診断・ストレージ状態・モデル状態・診断ログ（{diagnosticLogs.length}件）
                </Text>
              </View>
              <View style={styles.togglePill}>
                <Text style={styles.togglePillText}>
                  {developerModeOpen ? '閉じる ▲' : '開く ▼'}
                </Text>
              </View>
            </TouchableOpacity>

            {developerModeOpen ? (
              <View style={styles.devContent}>
                <View style={styles.kvRow}>
                  <Text style={styles.kvKey}>録画フォーマット</Text>
                  <Text style={styles.kvVal}>{cameraStatus.formatLabel}</Text>
                </View>
                <View style={styles.kvRow}>
                  <Text style={styles.kvKey}>AEロック状態</Text>
                  <Text style={styles.kvVal}>{cameraStatus.aeLockState}</Text>
                </View>
                <View style={styles.kvRow}>
                  <Text style={styles.kvKey}>ストレージ方式</Text>
                  <Text style={styles.kvVal}>
                    {storageBackend === 'native-documents-json'
                      ? 'Documents/BrewSessions/*/session.json'
                      : storageBackend === 'memory-test'
                        ? 'テスト用インメモリ'
                        : '永続保存不可（ネイティブ再ビルド要）'}
                  </Text>
                </View>
                <View style={styles.kvRow}>
                  <Text style={styles.kvKey}>空きストレージ</Text>
                  <Text style={styles.kvVal}>
                    {storageInfo ? storageInfo.formattedAvailable : '確認中...'}
                  </Text>
                </View>
                <View style={styles.kvRow}>
                  <Text style={styles.kvKey}>器具認識モデル</Text>
                  <Text style={styles.kvVal} numberOfLines={2}>
                    {cameraStatus.equipmentModelReadiness}
                  </Text>
                </View>
                <View style={styles.kvRow}>
                  <Text style={styles.kvKey}>BLE診断</Text>
                  <Text style={styles.kvVal} numberOfLines={2}>
                    {cameraStatus.scaleDiagnosticMessage}
                  </Text>
                </View>

                <View style={styles.logHeaderRow}>
                  <Text style={styles.devSubTitle}>
                    診断ログ（最新 {diagnosticLogs.length} 件）
                  </Text>
                  <TouchableOpacity
                    accessibilityRole="button"
                    accessibilityLabel="診断ログをクリア"
                    style={styles.togglePill}
                    onPress={clearDiagnosticLogs}>
                    <Text style={styles.togglePillText}>ログをクリア</Text>
                  </TouchableOpacity>
                </View>

                {diagnosticLogs.length === 0 ? (
                  <Text style={styles.hintText}>
                    診断イベントはまだ記録されていません
                  </Text>
                ) : (
                  <View style={styles.logList}>
                    {diagnosticLogs.slice(0, 12).map(entry => (
                      <View key={entry.id} style={styles.logRow}>
                        <Text
                          style={[
                            styles.logLevelBadge,
                            entry.level === 'error'
                              ? styles.logLevelError
                              : entry.level === 'warn'
                                ? styles.logLevelWarn
                                : styles.logLevelInfo,
                          ]}>
                          {entry.level.toUpperCase()}
                        </Text>
                        <Text style={styles.logCodeText}>
                          [{entry.category}] {entry.code}
                        </Text>
                        <Text style={styles.logMessageText} numberOfLines={2}>
                          {entry.message}
                        </Text>
                      </View>
                    ))}
                  </View>
                )}
              </View>
            ) : null}
          </View>
        </ScrollView>

        {isPortrait ? (
          <GlobalNavRail
            activeTab={activeNavTab}
            onSelectTab={onSelectNavTab}
            layout="bottom-bar"
          />
        ) : null}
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
    height: 48,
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
    fontSize: 15,
    fontWeight: '800',
  },
  badge: {
    backgroundColor: APP_THEME.beige,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 4,
  },
  badgeText: {
    color: APP_THEME.black,
    fontSize: 10,
    fontWeight: '800',
  },
  workspace: {
    flex: 1,
    flexDirection: 'row',
    minHeight: 0,
  },
  workspacePortrait: {
    flexDirection: 'column',
  },
  contentScroll: {
    flex: 1,
  },
  contentContainer: {
    padding: 14,
    gap: 12,
  },
  gridRow: {
    flexDirection: 'row',
    gap: 12,
  },
  stackColumn: {
    flexDirection: 'column',
    gap: 12,
  },
  card: {
    flex: 1,
    backgroundColor: APP_THEME.surface2,
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    borderRadius: 8,
    padding: 14,
    gap: 8,
  },
  cardHeaderBetween: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  cardTitle: {
    color: APP_THEME.ivory,
    fontSize: 14,
    fontWeight: '800',
  },
  actionRow: {
    flexDirection: 'row',
    gap: 8,
    paddingVertical: 2,
  },
  kvRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 10,
    borderBottomWidth: 1,
    borderBottomColor: APP_THEME.edge,
    paddingVertical: 6,
  },
  kvKey: {
    color: APP_THEME.textMuted,
    fontSize: 12,
    fontWeight: '700',
  },
  kvVal: {
    color: APP_THEME.beige,
    fontSize: 12,
    fontWeight: '700',
    flex: 1,
    textAlign: 'right',
  },
  kvValAccent: {
    color: APP_THEME.acidLime,
  },
  hintText: {
    color: APP_THEME.textMuted,
    fontSize: 11,
    lineHeight: 16,
  },
  togglePill: {
    backgroundColor: APP_THEME.charcoal,
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    paddingHorizontal: 12,
    paddingVertical: 5,
    borderRadius: 999,
  },
  togglePillActive: {
    backgroundColor: APP_THEME.cobalt,
    borderColor: APP_THEME.cobaltLight,
  },
  togglePillText: {
    color: APP_THEME.beige,
    fontSize: 11,
    fontWeight: '800',
  },
  togglePillTextActive: {
    color: '#FFFFFF',
  },
  queueList: {
    gap: 6,
  },
  queueItem: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: APP_THEME.surface0,
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    borderRadius: 6,
    padding: 10,
    gap: 8,
  },
  queueItemBody: {
    flex: 1,
    gap: 2,
  },
  queueItemTitle: {
    color: APP_THEME.ivory,
    fontSize: 12,
    fontWeight: '800',
  },
  queueItemSub: {
    color: APP_THEME.textMuted,
    fontSize: 10.5,
  },
  queueItemAction: {
    color: APP_THEME.cobaltLight,
    fontSize: 11.5,
    fontWeight: '800',
  },
  devContent: {
    marginTop: 4,
    gap: 6,
  },
  logHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 6,
  },
  devSubTitle: {
    color: APP_THEME.beige,
    fontSize: 12,
    fontWeight: '800',
  },
  logList: {
    gap: 5,
  },
  logRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: APP_THEME.surface0,
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    borderRadius: 4,
    paddingHorizontal: 8,
    paddingVertical: 6,
  },
  logLevelBadge: {
    fontSize: 9,
    fontWeight: '800',
    fontFamily: 'Courier',
    paddingHorizontal: 5,
    paddingVertical: 1.5,
    borderRadius: 3,
    overflow: 'hidden',
  },
  logLevelError: {
    backgroundColor: APP_THEME.vermilion,
    color: '#FFFFFF',
  },
  logLevelWarn: {
    backgroundColor: APP_THEME.brown,
    color: APP_THEME.ivory,
  },
  logLevelInfo: {
    backgroundColor: APP_THEME.charcoal,
    color: APP_THEME.acidLime,
  },
  logCodeText: {
    color: APP_THEME.beige,
    fontSize: 10,
    fontWeight: '700',
    fontFamily: 'Courier',
  },
  logMessageText: {
    flex: 1,
    color: APP_THEME.textMuted,
    fontSize: 10.5,
  },
});
