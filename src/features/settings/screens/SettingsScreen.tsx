import { SafeAreaView } from 'react-native-safe-area-context';
import { Camera } from 'react-native-vision-camera';
import React, { useEffect, useState } from 'react';
import {
  StatusBar,
  Switch,
  Alert,
  Linking,
  AppState,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  useWindowDimensions,
  View,
} from 'react-native';
import { DeveloperSessionDiagnostics } from '../components/DeveloperSessionDiagnostics';
import type { BrewSession } from '../../../domain/brewSession';
import {
  exportConfirmedSessionsForTraining,
  shareTrainingDatasetZip,
  TrainingDataLicenseType,
  TrainingExportResult,
} from '../../analysis/services/trainingDatasetExportService';
import {
  buildDeviceVerificationPreflightSummary,
  exportSessionVerificationBundle,
  shareVerificationBundleZip,
  VerificationBundleExportResult,
} from '../../analysis/services/verificationBundleExportService';
import {
  BundledModelsStatusReport,
  getMediaAnalysisAdapter,
} from '../../../platform/mediaAnalysisService';
import {
  checkAvailableStorage,
  StorageCheckResult,
} from '../../../platform/storageService';
import { DeveloperAnnotationPanel } from '../components/DeveloperAnnotationPanel';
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
import {
  createThemedStyles,
  Palette,
  useAppTheme,
} from '../../../shared/theme';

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
  weight?: number | null;
  wifiOnlyAutoUpload?: boolean;
  onToggleWifiOnlyAutoUpload?: () => void;
  onPressScaleAction?: () => void;
  onDisconnectScale?: () => void;
  onOpenSessionDetail: (sessionId: string) => void;
  onReanalyzeSession?: (session: BrewSession) => Promise<void>;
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
  weight,
  onPressScaleAction,
  onDisconnectScale,
  onOpenSessionDetail,
  onReanalyzeSession,
}: SettingsScreenProps): React.JSX.Element {
  const styles = useStyles();
  const APP_THEME = useAppTheme();
  const { width, height, fontScale } = useWindowDimensions();
  const expanded = fontScale > 1.35;
  const isPortrait = height > width;

  const [developerModeOpen, setDeveloperModeOpen] = useState<boolean>(false);
  const [trainingConsentChecked, setTrainingConsentChecked] =
    useState<boolean>(false);
  const [trainingLicenseType, setTrainingLicenseType] =
    useState<TrainingDataLicenseType>('self-captured-commercial-ok');
  const [trainingExportBusy, setTrainingExportBusy] = useState<boolean>(false);
  const [trainingExportResult, setTrainingExportResult] =
    useState<TrainingExportResult | null>(null);
  const [trainingExportError, setTrainingExportError] = useState<string | null>(
    null,
  );
  const [trainingShareBusy, setTrainingShareBusy] = useState<boolean>(false);
  const [trainingShareStatus, setTrainingShareStatus] = useState<string | null>(
    null,
  );
  // 第4回レビュー §7: 実機検証資料バンドル一括出力
  const [verifyIncludeMedia, setVerifyIncludeMedia] = useState<boolean>(false);
  const [verifyMediaConsent, setVerifyMediaConsent] = useState<boolean>(false);
  const [verifyExportBusy, setVerifyExportBusy] = useState<boolean>(false);
  const [verifyBundleResult, setVerifyBundleResult] =
    useState<VerificationBundleExportResult | null>(null);
  const [verifyBundleError, setVerifyBundleError] = useState<string | null>(
    null,
  );
  const [bundledModelsStatus, setBundledModelsStatus] =
    useState<BundledModelsStatusReport | null>(null);

  useEffect(() => {
    if (!developerModeOpen) {
      return;
    }
    let mounted = true;
    const adapter = getMediaAnalysisAdapter();
    adapter
      .getBundledModelsStatus?.()
      .then(res => {
        if (mounted && res) {
          setBundledModelsStatus(res);
        }
      })
      .catch(() => {});
    return () => {
      mounted = false;
    };
  }, [developerModeOpen]);
  const [diagnosticLogs, setDiagnosticLogs] = useState<
    readonly DiagnosticLogEntry[]
  >(() => getDiagnosticLogs());
  const [storageInfo, setStorageInfo] = useState<StorageCheckResult | null>(
    null,
  );

  const confirmedEventTotal = ownSessions.reduce(
    (sum, s) =>
      sum +
      (s.processEvents ?? []).filter(
        ev =>
          !ev.deletedByUser &&
          (ev.confirmationStatus === 'confirmed' ||
            ev.confirmationStatus === 'edited'),
      ).length,
    0,
  );

  const handleExportTrainingDataset = async () => {
    setTrainingExportError(null);
    setTrainingShareStatus(null);
    setTrainingExportBusy(true);
    try {
      const res = await exportConfirmedSessionsForTraining(ownSessions, {
        consentConfirmed: trainingConsentChecked,
        licenseType: trainingLicenseType,
        confirmedOnly: true,
        createZip: true,
      });
      setTrainingExportResult(res);
    } catch (err) {
      setTrainingExportError(
        err instanceof Error
          ? err.message
          : '学習データのローカル書き出しに失敗しました。',
      );
    } finally {
      setTrainingExportBusy(false);
    }
  };

  const handleShareTrainingZip = async () => {
    if (!trainingExportResult?.zipPath) {
      return;
    }
    setTrainingShareBusy(true);
    setTrainingShareStatus(null);
    try {
      const res = await shareTrainingDatasetZip(
        trainingExportResult.zipPath,
        trainingExportResult.manifest.exportId,
      );
      setTrainingShareStatus(
        res.shared
          ? 'OS共有／ファイル保存を完了しました'
          : 'OS共有シートを閉じました',
      );
    } catch (err) {
      setTrainingShareStatus(
        err instanceof Error ? err.message : 'ZIP共有の起動に失敗しました。',
      );
    } finally {
      setTrainingShareBusy(false);
    }
  };

  const handleExportVerificationBundle = async () => {
    const targetSession = ownSessions[0];
    if (!targetSession) {
      setVerifyBundleError('検証対象となる録画済みセッションがありません。');
      return;
    }
    setVerifyBundleError(null);
    setVerifyExportBusy(true);
    try {
      const res = await exportSessionVerificationBundle(targetSession, {
        includeOriginalMedia: verifyIncludeMedia,
        explicitMediaConsent: verifyMediaConsent,
        createZip: true,
      });
      setVerifyBundleResult(res);
    } catch (err) {
      setVerifyBundleError(
        err instanceof Error
          ? err.message
          : '実機検証資料バンドルの作成に失敗しました。',
      );
    } finally {
      setVerifyExportBusy(false);
    }
  };

  const handleShareVerificationZip = async () => {
    if (!verifyBundleResult?.zipPath) {
      return;
    }
    try {
      await shareVerificationBundleZip(
        verifyBundleResult.zipPath,
        verifyBundleResult.bundleId,
      );
    } catch (err) {
      setVerifyBundleError(
        err instanceof Error ? err.message : '検証ZIPの共有に失敗しました。',
      );
    }
  };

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

  const [mic, setMic] = useState(() => Camera.getMicrophonePermissionStatus());
  useEffect(() => {
    const listener = AppState.addEventListener('change', state => {
      if (state === 'active') setMic(Camera.getMicrophonePermissionStatus());
    });
    return () => listener.remove();
  }, []);
  const changeAudio = async (enabled: boolean) => {
    try {
      if (enabled && mic !== 'granted') {
        if (mic !== 'not-determined') {
          await Linking.openSettings();
          return;
        }
        const result = await Camera.requestMicrophonePermission();
        setMic(result);
        if (result !== 'granted') return;
      }
      onUpdateSettings?.({ audioRecordingEnabled: enabled });
    } catch {
      Alert.alert(
        '音声録音を変更できません',
        '設定でマイクの許可を確認してください。',
      );
    }
  };
  const state = cameraStatus.scaleConnectionState;
  const busy = [
    'scanning',
    'connecting',
    'handshaking',
    'reconnecting',
  ].includes(state);
  const connected = state === 'connected';
  const ready = connected && weight != null;
  const scaleLabels: Record<string, string> = {
    scanning: '検索中…',
    connecting: '接続中…',
    handshaking: '重量の受信待ち…',
    reconnecting: '再接続中…',
    connected: ready ? '計測可能' : '重量の受信停止',
    disconnected: '未接続',
    error: '接続失敗',
    'bluetooth-off': 'Bluetoothをオンにしてください',
    'ble-unavailable': 'Bluetoothを利用できません',
    'permission-denied': 'Bluetoothの許可が必要です',
  };
  const rowContainerStyle =
    isPortrait || expanded ? styles.stackColumn : styles.gridRow;

  return (
    <SafeAreaView edges={['top', 'bottom']} style={styles.root}>
      <StatusBar
        hidden={false}
        barStyle={APP_THEME.mode === 'light' ? 'dark-content' : 'light-content'}
      />
      {/* Top Header */}
      <View style={styles.topHeader}>
        <Text style={styles.brandTitle}>設定</Text>
        {!expanded && (
          <View style={styles.badge}>
            <Text style={styles.badgeText}>端末に保存</Text>
          </View>
        )}
      </View>

      <View style={[styles.workspace, isPortrait && styles.workspacePortrait]}>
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
          showsVerticalScrollIndicator={false}
        >
          <View style={styles.card}>
            <Text accessibilityRole="header" style={styles.cardTitle}>
              外観
            </Text>
            <View style={[styles.actionRow, expanded && styles.vertical]}>
              {(['dark', 'light'] as const).map(colorMode => {
                const selected =
                  (appSettings.colorMode ?? 'dark') === colorMode;
                const label = colorMode === 'dark' ? 'ダーク' : 'ライト';
                return (
                  <TouchableOpacity
                    key={colorMode}
                    accessibilityRole="radio"
                    accessibilityLabel={label}
                    accessibilityState={{ checked: selected }}
                    style={[styles.mode, selected && styles.modeSelected]}
                    onPress={() => {
                      if (!selected) onUpdateSettings?.({ colorMode });
                    }}
                  >
                    <Text
                      style={[
                        styles.modeLabel,
                        selected && styles.modeLabelSelected,
                      ]}
                    >
                      {selected ? '✓ ' : ''}
                      {label}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>
          </View>
          {/* === ユーザー設定セクション === */}
          <View style={rowContainerStyle}>
            {/* Card 1: 撮影設定（永続化） */}
            <View style={styles.card}>
              <Text style={styles.cardTitle}>撮影</Text>

              <View style={[styles.kvRow, expanded && styles.vertical]}>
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
                  }
                >
                  <Text style={styles.togglePillText}>
                    {appSettings.captureMode === 'full-process'
                      ? 'フル工程'
                      : '抽出のみ'}
                  </Text>
                </TouchableOpacity>
              </View>

              {(
                [
                  ['showPlacementGuide', '撮影ガイド'],
                  ['autoPrepScanEnabled', '豆・器具の自動認識'],
                  ['audioRecordingEnabled', '音声録音'],
                  ['aeLockBeforeRecording', '録画前に露出を固定'],
                ] as const
              ).map(([key, label]) => (
                <View key={key} style={styles.kvRow}>
                  <Text style={styles.kvKey}>{label}</Text>
                  <Switch
                    accessibilityLabel={label}
                    value={
                      key === 'audioRecordingEnabled'
                        ? mic === 'granted' && appSettings.audioRecordingEnabled
                        : appSettings[key] ?? true
                    }
                    onValueChange={next =>
                      key === 'audioRecordingEnabled'
                        ? changeAudio(next)
                        : onUpdateSettings?.({ [key]: next })
                    }
                  />
                </View>
              ))}
              {mic !== 'granted' && (
                <Text style={styles.hintText}>
                  マイクを許可するまで映像のみ録画します。
                </Text>
              )}
            </View>
            <View style={styles.card}>
              <Text style={styles.cardTitle}>BLACK MIRROR DOT</Text>
              <Text style={styles.hintText}>TIMEMORE TES017</Text>
              <Text accessibilityLiveRegion="polite" style={styles.kvKey}>
                {scaleLabels[state] ?? '状態を確認中'}
              </Text>
              {ready && <Text style={styles.kvVal}>{weight.toFixed(1)} g</Text>}
              <View style={styles.actionRow}>
                {!busy && onPressScaleAction && (
                  <TouchableOpacity
                    accessibilityRole="button"
                    style={[styles.togglePill, styles.togglePillActive]}
                    onPress={onPressScaleAction}
                  >
                    <Text
                      style={[
                        styles.togglePillText,
                        styles.togglePillTextActive,
                      ]}
                    >
                      {ready
                        ? 'ゼロにする'
                        : state === 'permission-denied'
                        ? '設定を開く'
                        : state === 'disconnected'
                        ? '接続する'
                        : '再接続'}
                    </Text>
                  </TouchableOpacity>
                )}
                {(connected || busy) && (
                  <TouchableOpacity
                    accessibilityRole="button"
                    style={styles.togglePill}
                    onPress={onDisconnectScale}
                  >
                    <Text style={styles.togglePillText}>
                      {busy ? 'キャンセル' : '切断'}
                    </Text>
                  </TouchableOpacity>
                )}
              </View>
              {!ready && (
                <Text style={styles.hintText}>
                  スケールの電源とBluetoothを確認し、近くに置いてください。
                </Text>
              )}
            </View>
          </View>
          <View style={styles.card}>
            <Text style={styles.cardTitle}>端末の記録</Text>
            <Text style={styles.kvKey}>保存済み {ownSessions.length} 件</Text>
            <Text style={styles.hintText}>
              端末の空き容量　{storageInfo?.formattedAvailable ?? '確認中…'}
            </Text>
            <Text style={styles.hintText}>
              動画やメモは自動で外部に送信されません。
            </Text>
            {ownSessions[0] && (
              <TouchableOpacity
                accessibilityRole="button"
                style={styles.togglePill}
                onPress={() => onOpenSessionDetail(ownSessions[0].sessionId)}
              >
                <Text style={styles.togglePillText}>最新の記録を開く ›</Text>
              </TouchableOpacity>
            )}
          </View>
          {__DEV__ && (
            <>
              {/* === 開発者モードセクション（通常時は折りたたみ） === */}
              <View style={styles.card}>
                <TouchableOpacity
                  accessibilityRole="button"
                  accessibilityLabel="開発者モードを展開または折りたたむ"
                  style={styles.cardHeaderBetween}
                  onPress={() => setDeveloperModeOpen(prev => !prev)}
                >
                  <View>
                    <Text style={styles.cardTitle}>
                      開発者モード（診断・詳細）
                    </Text>
                    <Text style={styles.hintText}>
                      カメラ診断・ストレージ状態・モデル状態・診断ログ（
                      {diagnosticLogs.length}件）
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
                    <Text style={styles.devSubTitle}>撮影準備中の器具判定</Text>
                    <Text selectable style={styles.hintText}>
                      {cameraStatus.equipmentModelReadiness}
                    </Text>
                    <DeveloperSessionDiagnostics
                      sessions={ownSessions}
                      onReanalyze={onReanalyzeSession}
                    />
                    {/* 第5回レビュー §15: 実機検証プリフライト12項目一括確認 */}
                    {(() => {
                      const preflight = buildDeviceVerificationPreflightSummary(
                        {
                          cameraFormatLabel: cameraStatus.formatLabel,
                          recordAudioEnabled:
                            cameraStatus.audioRecordingEnabled ??
                            appSettings.audioRecordingEnabled,
                          aeLockState: cameraStatus.aeLockState,
                          scaleConnectionState:
                            cameraStatus.scaleConnectionState,
                          storageBackend,
                          availableStorageLabel: storageInfo
                            ? storageInfo.formattedAvailable
                            : '確認中...',
                          equipmentModelReadiness:
                            cameraStatus.equipmentModelReadiness,
                          bundledModels: bundledModelsStatus,
                          latestSession: ownSessions[0] ?? null,
                        },
                      );
                      return (
                        <View style={styles.devTrainingBox}>
                          <Text style={styles.devSubTitle}>
                            実機検証プリフライト（12項目一括確認）
                          </Text>
                          <View style={styles.kvRow}>
                            <Text style={styles.kvKey}>版 / Commit</Text>
                            <Text style={styles.kvVal}>
                              v{preflight.appVersion} ({preflight.gitCommitId})
                            </Text>
                          </View>
                          <View style={styles.kvRow}>
                            <Text style={styles.kvKey}>ネイティブ連携</Text>
                            <Text
                              style={[
                                styles.kvVal,
                                preflight.nativeMediaBridgeLinked &&
                                  styles.kvValAccent,
                              ]}
                            >
                              {preflight.nativeMediaBridgeLinked
                                ? 'MediaAnalysisBridge 接続済'
                                : '未リンク（ネイティブ再ビルド要）'}
                            </Text>
                          </View>
                          <View style={styles.kvRow}>
                            <Text style={styles.kvKey}>カメラ / FPS</Text>
                            <Text style={styles.kvVal}>
                              {preflight.cameraFormatLabel}
                            </Text>
                          </View>
                          <View style={styles.kvRow}>
                            <Text style={styles.kvKey}>マイク / 録音</Text>
                            <Text style={styles.kvVal}>
                              {preflight.microphoneStatusLabel}
                            </Text>
                          </View>
                          <View style={styles.kvRow}>
                            <Text style={styles.kvKey}>AEロック</Text>
                            <Text style={styles.kvVal}>
                              {preflight.aeLockState}
                            </Text>
                          </View>
                          <View style={styles.kvRow}>
                            <Text style={styles.kvKey}>TES017 BLE</Text>
                            <Text style={styles.kvVal}>
                              {preflight.scaleConnectionState}
                            </Text>
                          </View>
                          <View style={styles.kvRow}>
                            <Text style={styles.kvKey}>AIモデル</Text>
                            <Text style={styles.kvVal} numberOfLines={2}>
                              {preflight.aiModelsSummary}
                            </Text>
                          </View>
                          <View style={styles.kvRow}>
                            <Text style={styles.kvKey}>空きストレージ</Text>
                            <Text style={styles.kvVal}>
                              {preflight.storageStateLabel}
                            </Text>
                          </View>
                          <View style={styles.kvRow}>
                            <Text style={styles.kvKey}>最新解析</Text>
                            <Text style={styles.kvVal}>
                              {preflight.analysisStatusLabel} /{' '}
                              {preflight.analysisDurationLabel}
                            </Text>
                          </View>
                          <View style={styles.kvRow}>
                            <Text style={styles.kvKey}>同期情報</Text>
                            <Text style={styles.kvVal}>
                              {preflight.syncInfoLabel}
                            </Text>
                          </View>
                        </View>
                      );
                    })()}
                    <View style={styles.kvRow}>
                      <Text style={styles.kvKey}>BLE診断</Text>
                      <Text style={styles.kvVal} numberOfLines={2}>
                        {cameraStatus.scaleDiagnosticMessage}
                      </Text>
                    </View>

                    {/* 開発者専用：学習データ収集・Colab互換ローカル書き出し（通常画面非表示・外部送信なし） */}
                    <View style={styles.devTrainingBox}>
                      <Text style={styles.devSubTitle}>
                        学習データ収集・Colab書き出し（ローカル専用）
                      </Text>
                      <Text style={styles.hintText}>
                        RECORDで確定・修正した工程区間（現在{' '}
                        {confirmedEventTotal}{' '}
                        件）から、画像フレーム・ROI切り出し・WAV音声クリップ・音響特徴・BLEセンサー窓を
                        sessionId 単位で Train / Val / Test
                        リーク防止分割して端末内へ出力します。外部送信は行いません。
                      </Text>

                      <View style={styles.kvRow}>
                        <Text style={styles.kvKey}>利用許諾区分</Text>
                        <TouchableOpacity
                          accessibilityRole="button"
                          accessibilityLabel="学習データの利用許諾区分を切替"
                          style={styles.togglePill}
                          onPress={() =>
                            setTrainingLicenseType(prev =>
                              prev === 'self-captured-commercial-ok'
                                ? 'self-captured-research-only'
                                : 'self-captured-commercial-ok',
                            )
                          }
                        >
                          <Text style={styles.togglePillText}>
                            {trainingLicenseType ===
                            'self-captured-commercial-ok'
                              ? '自前撮影（商用可）'
                              : '自前撮影（検証限定）'}
                          </Text>
                        </TouchableOpacity>
                      </View>

                      <View style={styles.kvRow}>
                        <Text style={styles.kvKey}>本人の明示的利用許諾</Text>
                        <TouchableOpacity
                          accessibilityRole="switch"
                          accessibilityLabel="学習データ書き出しの本人同意を切替"
                          accessibilityState={{
                            checked: trainingConsentChecked,
                          }}
                          style={[
                            styles.togglePill,
                            trainingConsentChecked && styles.togglePillActive,
                          ]}
                          onPress={() =>
                            setTrainingConsentChecked(prev => !prev)
                          }
                        >
                          <Text
                            style={[
                              styles.togglePillText,
                              trainingConsentChecked &&
                                styles.togglePillTextActive,
                            ]}
                          >
                            {trainingConsentChecked ? '同意済み' : '未同意'}
                          </Text>
                        </TouchableOpacity>
                      </View>

                      <View style={styles.actionRow}>
                        <TouchableOpacity
                          accessibilityRole="button"
                          accessibilityLabel="確定済みセッションから学習データをローカル書き出し"
                          disabled={
                            trainingExportBusy ||
                            !trainingConsentChecked ||
                            confirmedEventTotal === 0
                          }
                          style={[
                            styles.togglePill,
                            trainingConsentChecked &&
                              confirmedEventTotal > 0 &&
                              styles.togglePillActive,
                            (!trainingConsentChecked ||
                              confirmedEventTotal === 0 ||
                              trainingExportBusy) &&
                              styles.togglePillDisabled,
                          ]}
                          onPress={() => {
                            handleExportTrainingDataset().catch(() => {});
                          }}
                        >
                          <Text
                            style={[
                              styles.togglePillText,
                              trainingConsentChecked &&
                                confirmedEventTotal > 0 &&
                                styles.togglePillTextActive,
                            ]}
                          >
                            {trainingExportBusy
                              ? '抽出・書き出し中...'
                              : 'Colab用データセットをローカル出力'}
                          </Text>
                        </TouchableOpacity>
                      </View>

                      {trainingExportError ? (
                        <Text style={styles.devErrorText}>
                          {trainingExportError}
                        </Text>
                      ) : null}

                      {trainingExportResult ? (
                        <View style={styles.devSuccessBox}>
                          <Text style={styles.devSuccessTitle}>
                            出力完了: {trainingExportResult.manifest.exportId}
                            （相対パス形式）
                          </Text>
                          <Text style={styles.hintText}>
                            対象 {trainingExportResult.manifest.counts.sessions}{' '}
                            セッション / 画像{' '}
                            {trainingExportResult.manifest.counts.visualFrames}
                            （確定{' '}
                            {
                              trainingExportResult.manifest.qualityReport
                                .visualConfirmedCount
                            }
                            ） / 音声{' '}
                            {trainingExportResult.manifest.counts.audioClips}
                            （確定{' '}
                            {
                              trainingExportResult.manifest.qualityReport
                                .audioConfirmedCount
                            }
                            ） / 抽出失敗{' '}
                            {
                              trainingExportResult.manifest.qualityReport
                                .failedExtractions.length
                            }
                            件
                          </Text>
                          <Text style={styles.hintText}>
                            分割状況:{' '}
                            {trainingExportResult.manifest.qualityReport
                              .splitReadiness === 'ready_3way_split'
                              ? 'Train / Val / Test 3分割OK'
                              : `3分割不足（空: ${trainingExportResult.manifest.qualityReport.emptySplits.join(
                                  ', ',
                                )}）`}{' '}
                            / リーク検証:{' '}
                            {trainingExportResult.manifest.splitLeakVerified
                              ? 'OK'
                              : 'NG'}
                          </Text>
                          {trainingExportResult.zipPath ? (
                            <View style={styles.actionRow}>
                              <TouchableOpacity
                                accessibilityRole="button"
                                accessibilityLabel="学習データZIPをOS共有またはファイル保存する"
                                disabled={trainingShareBusy}
                                style={[
                                  styles.togglePill,
                                  styles.togglePillActive,
                                ]}
                                onPress={() => {
                                  handleShareTrainingZip().catch(() => {});
                                }}
                              >
                                <Text
                                  style={[
                                    styles.togglePillText,
                                    styles.togglePillTextActive,
                                  ]}
                                >
                                  {trainingShareBusy
                                    ? '共有準備中...'
                                    : `ZIPを共有・PCへ保存 (${Math.max(
                                        1,
                                        Math.round(
                                          (trainingExportResult.zipSizeBytes ??
                                            0) / 1024,
                                        ),
                                      )} KB)`}
                                </Text>
                              </TouchableOpacity>
                            </View>
                          ) : null}
                          {trainingShareStatus ? (
                            <Text style={styles.hintText}>
                              {trainingShareStatus}
                            </Text>
                          ) : null}
                        </View>
                      ) : null}
                    </View>

                    {/* 開発者専用：個別画像・音声アノテーションワークベンチ（第4回レビュー §2） */}
                    <DeveloperAnnotationPanel sessions={ownSessions} />

                    {/* 開発者専用：実機検証資料バンドル一括出力（第4回レビュー §7・外部自動送信なし） */}
                    <View style={styles.devTrainingBox}>
                      <Text style={styles.devSubTitle}>
                        実機検証資料バンドル出力（ZIP・ローカル専用）
                      </Text>
                      <Text style={styles.hintText}>
                        最新セッションの
                        session.json・telemetry.jsonl・observations.json・events.json・analysis_job.json・診断ログ・バージョン/コミット/端末/解析所要時間をまとめてZIP化します。
                      </Text>

                      <View style={styles.kvRow}>
                        <Text style={styles.kvKey}>
                          元動画・音声を同梱（任意）
                        </Text>
                        <TouchableOpacity
                          accessibilityRole="switch"
                          accessibilityLabel="検証資料への元動画同梱を切替"
                          accessibilityState={{ checked: verifyIncludeMedia }}
                          style={[
                            styles.togglePill,
                            verifyIncludeMedia && styles.togglePillActive,
                          ]}
                          onPress={() => {
                            setVerifyIncludeMedia(prev => {
                              if (prev) {
                                setVerifyMediaConsent(false);
                              }
                              return !prev;
                            });
                          }}
                        >
                          <Text
                            style={[
                              styles.togglePillText,
                              verifyIncludeMedia && styles.togglePillTextActive,
                            ]}
                          >
                            {verifyIncludeMedia ? '同梱する' : '含めない'}
                          </Text>
                        </TouchableOpacity>
                      </View>

                      {verifyIncludeMedia ? (
                        <View style={styles.kvRow}>
                          <Text style={styles.kvKey}>元動画同梱の本人同意</Text>
                          <TouchableOpacity
                            accessibilityRole="switch"
                            accessibilityLabel="元動画同梱の本人同意を切替"
                            accessibilityState={{ checked: verifyMediaConsent }}
                            style={[
                              styles.togglePill,
                              verifyMediaConsent && styles.togglePillActive,
                            ]}
                            onPress={() => setVerifyMediaConsent(prev => !prev)}
                          >
                            <Text
                              style={[
                                styles.togglePillText,
                                verifyMediaConsent &&
                                  styles.togglePillTextActive,
                              ]}
                            >
                              {verifyMediaConsent ? '同意済み' : '未同意'}
                            </Text>
                          </TouchableOpacity>
                        </View>
                      ) : null}

                      <View style={styles.actionRow}>
                        <TouchableOpacity
                          accessibilityRole="button"
                          accessibilityLabel="実機検証資料バンドルをZIP出力"
                          disabled={
                            verifyExportBusy ||
                            ownSessions.length === 0 ||
                            (verifyIncludeMedia && !verifyMediaConsent)
                          }
                          style={[
                            styles.togglePill,
                            ownSessions.length > 0 &&
                              (!verifyIncludeMedia || verifyMediaConsent) &&
                              styles.togglePillActive,
                            (verifyExportBusy ||
                              ownSessions.length === 0 ||
                              (verifyIncludeMedia && !verifyMediaConsent)) &&
                              styles.togglePillDisabled,
                          ]}
                          onPress={() => {
                            handleExportVerificationBundle().catch(() => {});
                          }}
                        >
                          <Text
                            style={[
                              styles.togglePillText,
                              ownSessions.length > 0 &&
                                (!verifyIncludeMedia || verifyMediaConsent) &&
                                styles.togglePillTextActive,
                            ]}
                          >
                            {verifyExportBusy
                              ? 'バンドル作成中...'
                              : '検証資料ZIPを一括作成'}
                          </Text>
                        </TouchableOpacity>

                        {verifyBundleResult?.zipPath ? (
                          <TouchableOpacity
                            accessibilityRole="button"
                            accessibilityLabel="検証資料ZIPをOS共有・保存"
                            style={[styles.togglePill, styles.togglePillActive]}
                            onPress={() => {
                              handleShareVerificationZip().catch(() => {});
                            }}
                          >
                            <Text
                              style={[
                                styles.togglePillText,
                                styles.togglePillTextActive,
                              ]}
                            >
                              検証ZIPを共有・保存
                            </Text>
                          </TouchableOpacity>
                        ) : null}
                      </View>

                      {verifyBundleError ? (
                        <Text style={styles.devErrorText}>
                          {verifyBundleError}
                        </Text>
                      ) : null}

                      {verifyBundleResult ? (
                        <View style={styles.devSuccessBox}>
                          <Text style={styles.devSuccessTitle}>
                            検証バンドル作成完了: {verifyBundleResult.bundleId}
                          </Text>
                          <Text style={styles.hintText}>
                            同梱ファイル (
                            {verifyBundleResult.report.includedFiles.length}件):{' '}
                            {verifyBundleResult.report.includedFiles.join(', ')}
                          </Text>
                        </View>
                      ) : null}
                    </View>

                    <View style={styles.logHeaderRow}>
                      <Text style={styles.devSubTitle}>
                        診断ログ（最新 {diagnosticLogs.length} 件）
                      </Text>
                      <TouchableOpacity
                        accessibilityRole="button"
                        accessibilityLabel="診断ログをクリア"
                        style={styles.togglePill}
                        onPress={clearDiagnosticLogs}
                      >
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
                              ]}
                            >
                              {entry.level.toUpperCase()}
                            </Text>
                            <Text style={styles.logCodeText}>
                              [{entry.category}] {entry.code}
                            </Text>
                            <Text
                              style={styles.logMessageText}
                              numberOfLines={2}
                            >
                              {entry.message}
                            </Text>
                          </View>
                        ))}
                      </View>
                    )}
                  </View>
                ) : null}
              </View>
            </>
          )}
        </ScrollView>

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

const makeStyles = (APP_THEME: Palette) =>
  StyleSheet.create({
    root: {
      flex: 1,
      backgroundColor: APP_THEME.black,
    },
    topHeader: {
      minHeight: 48,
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
      fontSize: 22,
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
      fontSize: 15,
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
    gridRow: { flexWrap: 'wrap', flexDirection: 'row', gap: 12 },
    stackColumn: {
      flexDirection: 'column',
      gap: 12,
    },
    card: {
      flexGrow: 1,
      flexBasis: 'auto',
      backgroundColor: APP_THEME.surface2,
      borderWidth: 1,
      borderColor: APP_THEME.edge,
      borderRadius: 8,
      padding: 14,
      gap: 8,
    },
    mode: {
      flexGrow: 1,
      minHeight: 46,
      minWidth: '46%',
      padding: 10,
      borderRadius: 10,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: APP_THEME.surface0,
    },
    modeSelected: { backgroundColor: APP_THEME.cobalt },
    modeLabel: { fontSize: 17, fontWeight: '700', color: APP_THEME.ivory },
    modeLabelSelected: { color: APP_THEME.onCobalt },
    cardHeaderBetween: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
    },
    cardTitle: { color: APP_THEME.ivory, fontSize: 19, fontWeight: '800' },
    actionRow: {
      flexWrap: 'wrap',
      flexDirection: 'row',
      gap: 8,
      paddingVertical: 2,
    },
    vertical: { flexDirection: 'column', alignItems: 'flex-start' },
    kvRow: {
      minHeight: 44,
      flexDirection: 'row',
      justifyContent: 'space-between',
      alignItems: 'center',
      gap: 10,
      borderBottomWidth: 1,
      borderBottomColor: APP_THEME.edge,
      paddingVertical: 6,
    },
    kvKey: {
      flexShrink: 1,
      color: APP_THEME.textMuted,
      fontSize: 17,
      fontWeight: '700',
    },
    kvVal: {
      color: APP_THEME.beige,
      fontSize: 17,
      fontWeight: '700',
      flex: 1,
      textAlign: 'right',
    },
    kvValAccent: {
      color: APP_THEME.acidLime,
    },
    hintText: {
      color: APP_THEME.textMuted,
      fontSize: 15,
    },
    togglePill: {
      justifyContent: 'center',
      minHeight: 44,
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
      fontSize: 15,
      fontWeight: '800',
    },
    togglePillTextActive: {
      color: '#FFFFFF',
    },
    togglePillDisabled: {
      opacity: 0.45,
    },
    devTrainingBox: {
      marginTop: 8,
      padding: 10,
      borderRadius: 6,
      backgroundColor: APP_THEME.surface0,
      borderWidth: 1,
      borderColor: APP_THEME.edge,
      gap: 6,
    },
    devErrorText: {
      color: APP_THEME.vermilion,
      fontSize: 17,
      fontWeight: '700',
    },
    devSuccessBox: {
      padding: 8,
      borderRadius: 5,
      backgroundColor: APP_THEME.surface2,
      borderWidth: 1,
      borderColor: APP_THEME.acidLime,
      gap: 3,
    },
    devSuccessTitle: {
      color: APP_THEME.acidLime,
      fontSize: 15,
      fontWeight: '800',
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
      fontSize: 15,
      fontWeight: '800',
    },
    queueItemSub: {
      color: APP_THEME.textMuted,
      fontSize: 15,
    },
    queueItemAction: {
      color: APP_THEME.cobaltLight,
      fontSize: 15,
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
      fontSize: 15,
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
      fontSize: 15,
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
      color: APP_THEME.onCobalt,
    },
    logLevelInfo: {
      backgroundColor: APP_THEME.charcoal,
      color: APP_THEME.acidLime,
    },
    logCodeText: {
      color: APP_THEME.beige,
      fontSize: 17,
      fontWeight: '700',
      fontFamily: 'Courier',
    },
    logMessageText: {
      flex: 1,
      color: APP_THEME.textMuted,
      fontSize: 15,
    },
  });

const useStyles = createThemedStyles(makeStyles);
