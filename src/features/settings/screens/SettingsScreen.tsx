import React, { useEffect, useState } from 'react';
import {
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import type { BrewSession } from '../../../domain/brewSession';
import {
  checkAvailableStorage,
  StorageCheckResult,
} from '../../../platform/storageService';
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
  readonly shutterSpeed: string;
  readonly aeLockState: string;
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
  wifiOnlyAutoUpload: boolean;
  onToggleWifiOnlyAutoUpload: () => void;
  onOpenSessionDetail: (sessionId: string) => void;
}

/**
 * SETTINGS画面（設計書 §02.1 / §06 / §10 準拠）
 * - カメラ（4K / 30fps固定 / AEロック / フリッカー対策）
 * - コーヒースケール BLE（TIMEMORE BLACK MIRROR DOT / TES017）
 * - ローカルファースト JSONサイドカー管理
 * - 公開設定・Wi-Fi自動アップロードキュー
 */
export function SettingsScreen({
  activeNavTab,
  onSelectNavTab,
  cameraStatus,
  storageBackend,
  ownSessions,
  wifiOnlyAutoUpload,
  onToggleWifiOnlyAutoUpload,
  onOpenSessionDetail,
}: SettingsScreenProps): React.JSX.Element {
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

  return (
    <View style={styles.root}>
      {/* Top Header */}
      <View style={styles.topHeader}>
        <View>
          <Text style={styles.brandTitle}>COFFEE VIDEO MEMO</Text>
          <Text style={styles.brandSub}>SYSTEM & PREFERENCES  •  SETTINGS</Text>
        </View>
        <View style={styles.badge}>
          <Text style={styles.badgeText}>LOCAL-FIRST MODE</Text>
        </View>
      </View>

      <View style={styles.workspace}>
        <GlobalNavRail
          activeTab={activeNavTab}
          onSelectTab={onSelectNavTab}
        />

        <ScrollView
          style={styles.contentScroll}
          contentContainerStyle={styles.contentContainer}
          showsVerticalScrollIndicator={false}>
          <View style={styles.gridRow}>
            {/* Card 1: Camera & Recognition */}
            <View style={styles.card}>
              <Text style={styles.cardEyebrow}>01 / CAMERA & RECOGNITION</Text>
              <Text style={styles.cardTitle}>カメラ撮影・オンデバイス認識</Text>

              <View style={styles.kvRow}>
                <Text style={styles.kvKey}>録画フォーマット</Text>
                <Text style={styles.kvVal}>{cameraStatus.formatLabel}</Text>
              </View>
              <View style={styles.kvRow}>
                <Text style={styles.kvKey}>フリッカー対策</Text>
                <Text style={styles.kvVal}>
                  {cameraStatus.shutterSpeed} (50Hz / 60Hz)
                </Text>
              </View>
              <View style={styles.kvRow}>
                <Text style={styles.kvKey}>AEロック状態</Text>
                <Text style={styles.kvVal}>{cameraStatus.aeLockState}</Text>
              </View>
              <View style={styles.kvRow}>
                <Text style={styles.kvKey}>器具認識モデル</Text>
                <Text style={styles.kvVal} numberOfLines={2}>
                  {cameraStatus.equipmentModelReadiness}
                </Text>
              </View>
              <Text style={styles.hintText}>
                原本動画は端末のデフォルト写真フォルダ（PHPhotoLibrary / MediaStore）へ保存され、ガイドやオーバーレイは焼き込みません。
              </Text>
            </View>

            {/* Card 2: BLE Scale */}
            <View style={styles.card}>
              <Text style={styles.cardEyebrow}>02 / BLE SCALE</Text>
              <Text style={styles.cardTitle}>
                TIMEMORE BLACK MIRROR DOT (TES017)
              </Text>

              <View style={styles.kvRow}>
                <Text style={styles.kvKey}>接続ステータス</Text>
                <Text style={[styles.kvVal, styles.kvValAccent]}>
                  {cameraStatus.scaleConnectionState.toUpperCase()}
                </Text>
              </View>
              <Text style={styles.hintText}>
                {cameraStatus.scaleDiagnosticMessage}
              </Text>
              <View style={styles.pairingGuideBox}>
                <Text style={styles.pairingGuideTitle}>
                  ペアリング待機手順（TES017）
                </Text>
                <Text style={styles.pairingGuideBody}>
                  本体底面のボタンを3秒間長押しし、白色LEDが高速点滅（Rapid Flash）している状態で CAMERA 画面右下の「03 / POUR TIMESTAMPS」カードをタップしてください。
                </Text>
              </View>
            </View>
          </View>

          <View style={styles.gridRow}>
            {/* Card 3: Local-First Storage */}
            <View style={styles.card}>
              <Text style={styles.cardEyebrow}>03 / LOCAL-FIRST DATA</Text>
              <Text style={styles.cardTitle}>JSONサイドカー永続化状態</Text>

              <View style={styles.kvRow}>
                <Text style={styles.kvKey}>ストレージ方式</Text>
                <Text style={styles.kvVal}>
                  {storageBackend === 'native-documents-json'
                    ? '端末内 Documents/BrewSessions/*/session.json'
                    : 'インメモリ保持（ネイティブ再ビルド後に実ファイル永続化）'}
                </Text>
              </View>
              <View style={styles.kvRow}>
                <Text style={styles.kvKey}>ローカル保存件数</Text>
                <Text style={styles.kvVal}>
                  全 {ownSessions.length} 件（非公開 {privateCount} 件 / 公開キュー{' '}
                  {queuedSessions.length} 件）
                </Text>
              </View>
              <View style={styles.kvRow}>
                <Text style={styles.kvKey}>空きストレージ</Text>
                <Text style={styles.kvVal}>
                  {storageInfo ? storageInfo.formattedAvailable : '確認中...'}
                </Text>
              </View>
              <Text style={styles.hintText}>
                アカウント登録や通信に依存せず、撮影・記録・閲覧・メモ編集をすべて端末内で完結できます。
              </Text>
            </View>

            {/* Card 4: Publication & Wi-Fi Auto Upload Queue (§10) */}
            <View style={styles.card}>
              <View style={styles.cardHeaderBetween}>
                <View>
                  <Text style={styles.cardEyebrow}>
                    04 / SHARE & UPLOAD QUEUE
                  </Text>
                  <Text style={styles.cardTitle}>公開設定・Wi-Fi自動送信</Text>
                </View>
                <TouchableOpacity
                  accessibilityRole="button"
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

              {queuedSessions.length === 0 ? (
                <Text style={styles.hintText}>
                  アップロード待ちの公開記録はありません。RECORD画面で個別セッションを PUBLIC に切り替えるとここへ追加されます。
                </Text>
              ) : (
                <View style={styles.queueList}>
                  {queuedSessions.map(s => (
                    <TouchableOpacity
                      key={s.sessionId}
                      style={styles.queueItem}
                      onPress={() => onOpenSessionDetail(s.sessionId)}>
                      <View style={styles.queueItemBody}>
                        <Text style={styles.queueItemTitle} numberOfLines={1}>
                          {s.beans.displaySummary}
                        </Text>
                        <Text style={styles.queueItemSub}>
                          状態: Wi-Fi送信待機（サーバー連携は Phase 4 で接続）
                        </Text>
                      </View>
                      <Text style={styles.queueItemAction}>詳細 →</Text>
                    </TouchableOpacity>
                  ))}
                </View>
              )}
            </View>
          </View>
          {/* Card 5: Privacy-Safe Diagnostic Logs (AGENTS.md §6) */}
          <View style={styles.card}>
            <View style={styles.cardHeaderBetween}>
              <View>
                <Text style={styles.cardEyebrow}>
                  05 / DIAGNOSTIC LOGS (NO PII / NO FRAME DATA)
                </Text>
                <Text style={styles.cardTitle}>
                  開発者診断ログ（最新 {diagnosticLogs.length} 件）
                </Text>
              </View>
              <TouchableOpacity
                accessibilityRole="button"
                style={styles.togglePill}
                onPress={clearDiagnosticLogs}>
                <Text style={styles.togglePillText}>ログをクリア</Text>
              </TouchableOpacity>
            </View>

            {diagnosticLogs.length === 0 ? (
              <Text style={styles.hintText}>
                診断イベントはまだ記録されていません（カメラ・BLE・ストレージ・書き出しのイベントがプライバシー保護付きで記録されます）。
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
        </ScrollView>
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
    letterSpacing: 1.1,
    marginTop: 2,
  },
  badge: {
    backgroundColor: APP_THEME.beige,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 3,
  },
  badgeText: {
    color: APP_THEME.black,
    fontSize: 8.5,
    fontWeight: '800',
    letterSpacing: 0.8,
  },
  workspace: {
    flex: 1,
    flexDirection: 'row',
    minHeight: 0,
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
  card: {
    flex: 1,
    backgroundColor: APP_THEME.surface2,
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    borderRadius: 6,
    padding: 12,
    gap: 6,
  },
  cardHeaderBetween: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 8,
  },
  cardEyebrow: {
    color: APP_THEME.textMuted,
    fontSize: 8,
    fontWeight: '800',
    letterSpacing: 1,
  },
  cardTitle: {
    color: APP_THEME.ivory,
    fontSize: 12.5,
    fontWeight: '800',
    marginBottom: 2,
  },
  kvRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 8,
    borderBottomWidth: 1,
    borderBottomColor: APP_THEME.edge,
    paddingVertical: 4,
  },
  kvKey: {
    color: APP_THEME.textMuted,
    fontSize: 9.5,
    fontWeight: '700',
  },
  kvVal: {
    color: APP_THEME.beige,
    fontSize: 9.5,
    fontWeight: '700',
    flex: 1,
    textAlign: 'right',
  },
  kvValAccent: {
    color: APP_THEME.acidLime,
  },
  hintText: {
    color: APP_THEME.textMuted,
    fontSize: 9,
    lineHeight: 14,
  },
  pairingGuideBox: {
    backgroundColor: APP_THEME.surface0,
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    borderRadius: 4,
    padding: 8,
    gap: 3,
  },
  pairingGuideTitle: {
    color: APP_THEME.beige,
    fontSize: 9,
    fontWeight: '800',
  },
  pairingGuideBody: {
    color: APP_THEME.textMuted,
    fontSize: 8.5,
    lineHeight: 13,
  },
  togglePill: {
    backgroundColor: APP_THEME.charcoal,
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
  },
  togglePillActive: {
    backgroundColor: APP_THEME.cobalt,
    borderColor: APP_THEME.cobaltLight,
  },
  togglePillText: {
    color: APP_THEME.textMuted,
    fontSize: 9,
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
    borderRadius: 4,
    padding: 8,
    gap: 8,
  },
  queueItemBody: {
    flex: 1,
    gap: 2,
  },
  queueItemTitle: {
    color: APP_THEME.ivory,
    fontSize: 10.5,
    fontWeight: '800',
  },
  queueItemSub: {
    color: APP_THEME.textMuted,
    fontSize: 8.5,
  },
  queueItemAction: {
    color: APP_THEME.cobaltLight,
    fontSize: 9.5,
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
    paddingVertical: 5,
  },
  logLevelBadge: {
    fontSize: 7.5,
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
    fontSize: 8.5,
    fontWeight: '700',
    fontFamily: 'Courier',
  },
  logMessageText: {
    flex: 1,
    color: APP_THEME.textMuted,
    fontSize: 8.5,
  },
});
