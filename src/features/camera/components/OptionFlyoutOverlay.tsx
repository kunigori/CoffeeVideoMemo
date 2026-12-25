import { createThemedStyles, Palette } from '../../../shared/theme';
import React from 'react';
import {
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import {
  makeBrewTheme,
  CameraFlyoutType,
  CaptureWorkflowMode,
  EXPOSURE_COMPENSATION_OPTIONS,
  ZOOM_PRESET_OPTIONS,
} from '../constants';
import type { ExposureLockState } from '../services/exposureLockService';

export interface OptionFlyoutOverlayProps {
  activeFlyout: CameraFlyoutType;
  captureMode: CaptureWorkflowMode;
  showPlacementGuide: boolean;
  autoPrepScanEnabled?: boolean;
  audioRecordingEnabled: boolean;
  hasMicrophonePermission: boolean;
  aeLockState: ExposureLockState;
  aeLockBeforeRecording: boolean;
  exposureEv: number;
  zoom: number;
  maxZoom: number;
  canOperateAeLock: boolean;
  onSelectCaptureMode: (mode: CaptureWorkflowMode) => void;
  onTogglePlacementGuide: () => void;
  onToggleAutoPrepScan?: () => void;
  onToggleAudioRecording: () => void;
  onToggleAeLockBeforeRecording: () => void;
  onSelectAutoBrightness: () => void;
  onSelectLockBrightness: () => void;
  onSelectExposureEv: (ev: number) => void;
  onSelectZoom: (zoom: number) => void;
  onRequestPermissions?: () => void;
  onClose: () => void;
}

/**
 * 撮影画面の半透明フライアウト設定パネル（UIUX.md §7 準拠）
 *
 * - 実際のネイティブ・VisionCamera 制御に反映される設定のみを表示する。
 * - 未実装のフリッカー/シャッター速度等のダミー項目は表示しない。
 * - すべての変更は appSettingsRepository へ永続化される。
 */
export function OptionFlyoutOverlay({
  activeFlyout,
  captureMode,
  showPlacementGuide,
  autoPrepScanEnabled = true,
  audioRecordingEnabled,
  hasMicrophonePermission,
  aeLockState,
  aeLockBeforeRecording,
  exposureEv,
  zoom,
  maxZoom,
  canOperateAeLock,
  onSelectCaptureMode,
  onTogglePlacementGuide,
  onToggleAutoPrepScan,
  onToggleAudioRecording,
  onToggleAeLockBeforeRecording,
  onSelectAutoBrightness,
  onSelectLockBrightness,
  onSelectExposureEv,
  onSelectZoom,
  onRequestPermissions,
  onClose,
}: OptionFlyoutOverlayProps): React.JSX.Element | null {
  const styles = useStyles();
  if (!activeFlyout) {
    return null;
  }

  const isLocked = aeLockState === 'locked';
  const panelTitle = activeFlyout === 'exposure' ? '露出・ズーム' : '撮影設定';

  return (
    <View style={styles.panelCard}>
      <View style={styles.headerRow}>
        <Text style={styles.panelTitle}>{panelTitle}</Text>
        <TouchableOpacity
          accessibilityRole="button"
          accessibilityLabel="設定パネルを閉じる"
          style={styles.closePill}
          onPress={onClose}
        >
          <Text style={styles.closeText}>×</Text>
        </TouchableOpacity>
      </View>

      <ScrollView
        showsVerticalScrollIndicator={false}
        contentContainerStyle={styles.scrollContent}
      >
        {activeFlyout === 'exposure' ? (
          <View style={styles.contentSection}>
            {/* 1. AE ロック実制御 */}
            <View style={styles.block}>
              <Text style={styles.blockLabel}>AE（自動露出）</Text>
              <View style={styles.actionRow}>
                <TouchableOpacity
                  accessibilityRole="button"
                  accessibilityLabel="自動露出 (AE AUTO)"
                  disabled={!canOperateAeLock && isLocked}
                  style={[
                    styles.actionButton,
                    !isLocked && styles.actionButtonSelected,
                    !canOperateAeLock && isLocked && styles.buttonDisabled,
                  ]}
                  onPress={onSelectAutoBrightness}
                >
                  <Text
                    style={[
                      styles.actionButtonText,
                      !isLocked && styles.actionButtonTextSelected,
                    ]}
                  >
                    自動
                  </Text>
                </TouchableOpacity>

                <TouchableOpacity
                  accessibilityRole="button"
                  accessibilityLabel="露出を固定 (AE LOCK)"
                  disabled={!canOperateAeLock && !isLocked}
                  style={[
                    styles.actionButton,
                    isLocked && styles.actionButtonSelected,
                    !canOperateAeLock && !isLocked && styles.buttonDisabled,
                  ]}
                  onPress={onSelectLockBrightness}
                >
                  <Text
                    style={[
                      styles.actionButtonText,
                      isLocked && styles.actionButtonTextSelected,
                    ]}
                  >
                    固定
                  </Text>
                </TouchableOpacity>
              </View>
            </View>

            {/* 2. 録画前自動AEロック設定（永続化） */}
            <TouchableOpacity
              accessibilityRole="switch"
              accessibilityLabel="録画前に露出を固定する"
              accessibilityState={{ checked: aeLockBeforeRecording }}
              style={styles.toggleRow}
              onPress={onToggleAeLockBeforeRecording}
            >
              <Text style={styles.toggleLabel}>録画前に露出を固定</Text>
              <View
                style={[
                  styles.statusChip,
                  aeLockBeforeRecording && styles.statusChipOn,
                ]}
              >
                <Text
                  style={[
                    styles.statusChipText,
                    aeLockBeforeRecording && styles.statusChipTextOn,
                  ]}
                >
                  {aeLockBeforeRecording ? 'ON' : 'OFF'}
                </Text>
              </View>
            </TouchableOpacity>

            {/* 3. 露出補正 EV (-2.0 〜 +2.0、VisionCamera exposure へ直結) */}
            <View style={styles.block}>
              <Text style={styles.blockLabel}>
                露出補正 ({exposureEv > 0 ? '+' : ''}
                {exposureEv.toFixed(1)} EV)
              </Text>
              <View style={styles.chipWrap}>
                {EXPOSURE_COMPENSATION_OPTIONS.map(ev => {
                  const selected = Math.abs(exposureEv - ev) < 0.05;
                  return (
                    <TouchableOpacity
                      key={ev}
                      accessibilityRole="button"
                      accessibilityLabel={`露出補正 ${
                        ev > 0 ? '+' : ''
                      }${ev.toFixed(1)} EV`}
                      style={[
                        styles.stepChip,
                        selected && styles.stepChipSelected,
                      ]}
                      onPress={() => onSelectExposureEv(ev)}
                    >
                      <Text
                        style={[
                          styles.stepChipText,
                          selected && styles.stepChipTextSelected,
                        ]}
                      >
                        {ev > 0 ? `+${ev.toFixed(1)}` : ev.toFixed(1)}
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </View>
            </View>

            {/* 4. ズーム倍率 (VisionCamera zoom へ直結) */}
            <View style={styles.block}>
              <Text style={styles.blockLabel}>ズーム</Text>
              <View style={styles.actionRow}>
                {ZOOM_PRESET_OPTIONS.map(preset => {
                  const supported = preset <= Math.max(1, maxZoom);
                  const selected = Math.abs(zoom - preset) < 0.05;
                  return (
                    <TouchableOpacity
                      key={preset}
                      accessibilityRole="button"
                      accessibilityLabel={`ズーム ${preset}倍`}
                      disabled={!supported}
                      style={[
                        styles.actionButton,
                        selected && styles.actionButtonSelected,
                        !supported && styles.buttonDisabled,
                      ]}
                      onPress={() => onSelectZoom(preset)}
                    >
                      <Text
                        style={[
                          styles.actionButtonText,
                          selected && styles.actionButtonTextSelected,
                        ]}
                      >
                        {preset}x
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </View>
            </View>
          </View>
        ) : (
          <View style={styles.contentSection}>
            {/* 1. 撮影モード */}
            <View style={styles.block}>
              <Text style={styles.blockLabel}>撮影モード</Text>
              <View style={styles.actionRow}>
                <TouchableOpacity
                  accessibilityRole="button"
                  accessibilityLabel="フル工程モード"
                  style={[
                    styles.actionButton,
                    captureMode === 'full-process' &&
                      styles.actionButtonSelected,
                  ]}
                  onPress={() => onSelectCaptureMode('full-process')}
                >
                  <Text
                    style={[
                      styles.actionButtonText,
                      captureMode === 'full-process' &&
                        styles.actionButtonTextSelected,
                    ]}
                  >
                    フル工程
                  </Text>
                </TouchableOpacity>

                <TouchableOpacity
                  accessibilityRole="button"
                  accessibilityLabel="抽出のみモード"
                  style={[
                    styles.actionButton,
                    captureMode === 'drip-only' && styles.actionButtonSelected,
                  ]}
                  onPress={() => onSelectCaptureMode('drip-only')}
                >
                  <Text
                    style={[
                      styles.actionButtonText,
                      captureMode === 'drip-only' &&
                        styles.actionButtonTextSelected,
                    ]}
                  >
                    抽出のみ
                  </Text>
                </TouchableOpacity>
              </View>
            </View>

            {/* 2. 配置ガイド ON/OFF（単一操作箇所・録画中は自動非表示） */}
            <TouchableOpacity
              accessibilityRole="switch"
              accessibilityLabel="配置ガイド表示切替"
              accessibilityState={{ checked: showPlacementGuide }}
              style={styles.toggleRow}
              onPress={onTogglePlacementGuide}
            >
              <Text style={styles.toggleLabel}>
                配置ガイド（録画中は自動非表示）
              </Text>
              <View
                style={[
                  styles.statusChip,
                  showPlacementGuide && styles.statusChipOn,
                ]}
              >
                <Text
                  style={[
                    styles.statusChipText,
                    showPlacementGuide && styles.statusChipTextOn,
                  ]}
                >
                  {showPlacementGuide ? 'ON' : 'OFF'}
                </Text>
              </View>
            </TouchableOpacity>

            {/* 2b. 待機中の自動器具・豆袋認識 ON/OFF */}
            {onToggleAutoPrepScan ? (
              <TouchableOpacity
                accessibilityRole="switch"
                accessibilityLabel="準備中の自動器具・豆袋認識切替"
                accessibilityState={{ checked: autoPrepScanEnabled }}
                style={styles.toggleRow}
                onPress={onToggleAutoPrepScan}
              >
                <Text style={styles.toggleLabel}>
                  準備中の自動器具・豆袋認識
                </Text>
                <View
                  style={[
                    styles.statusChip,
                    autoPrepScanEnabled && styles.statusChipOn,
                  ]}
                >
                  <Text
                    style={[
                      styles.statusChipText,
                      autoPrepScanEnabled && styles.statusChipTextOn,
                    ]}
                  >
                    {autoPrepScanEnabled ? 'ON' : 'OFF'}
                  </Text>
                </View>
              </TouchableOpacity>
            ) : null}

            {/* 3. 音声録音 ON/OFF */}
            <TouchableOpacity
              accessibilityRole="switch"
              accessibilityLabel="音声録音切替"
              accessibilityState={{
                checked: audioRecordingEnabled && hasMicrophonePermission,
              }}
              style={styles.toggleRow}
              onPress={
                hasMicrophonePermission
                  ? onToggleAudioRecording
                  : onRequestPermissions
              }
            >
              <Text style={styles.toggleLabel}>
                {hasMicrophonePermission ? '音声録音' : '音声録音を有効にする'}
              </Text>
              <View
                style={[
                  styles.statusChip,
                  audioRecordingEnabled &&
                    hasMicrophonePermission &&
                    styles.statusChipOn,
                ]}
              >
                <Text
                  style={[
                    styles.statusChipText,
                    audioRecordingEnabled &&
                      hasMicrophonePermission &&
                      styles.statusChipTextOn,
                  ]}
                >
                  {!hasMicrophonePermission
                    ? '権限'
                    : audioRecordingEnabled
                    ? 'ON'
                    : 'OFF'}
                </Text>
              </View>
            </TouchableOpacity>
          </View>
        )}
      </ScrollView>
    </View>
  );
}

const makeStyles = (APP_THEME: Palette) => {
  const brew = makeBrewTheme(APP_THEME);
  return StyleSheet.create({
    panelCard: {
      position: 'absolute',
      left: 10,
      top: 10,
      maxHeight: '92%',
      width: 360,
      maxWidth: '90%',
      backgroundColor:
        APP_THEME.mode === 'light'
          ? APP_THEME.overlay
          : 'rgba(25, 25, 23, 0.94)',
      borderWidth: 1,
      borderColor: brew.edge,
      borderRadius: 10,
      paddingHorizontal: 14,
      paddingVertical: 12,
      zIndex: 25,
    },
    headerRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      marginBottom: 10,
      paddingBottom: 8,
      borderBottomWidth: 1,
      borderBottomColor: brew.edge,
    },
    panelTitle: {
      flexShrink: 1,
      color: brew.ivory,
      fontSize: 13,
      fontWeight: '800',
    },
    closePill: {
      width: 44,
      height: 44,
      borderRadius: 13,
      backgroundColor: brew.taupe,
      alignItems: 'center',
      justifyContent: 'center',
    },
    closeText: {
      color: brew.ivory,
      fontSize: 15,
      fontWeight: '800',
    },
    scrollContent: {
      paddingBottom: 4,
    },
    contentSection: {
      gap: 12,
    },
    block: {
      gap: 6,
    },
    blockLabel: {
      color: brew.oatmeal,
      fontSize: 13,
      fontWeight: '700',
    },
    actionRow: {
      flexDirection: 'row',
      gap: 8,
    },
    actionButton: {
      minHeight: 44,
      flex: 1,
      paddingVertical: 9,
      paddingHorizontal: 10,
      borderRadius: 6,
      backgroundColor: brew.panel2,
      borderWidth: 1,
      borderColor: brew.edge,
      alignItems: 'center',
      justifyContent: 'center',
    },
    actionButtonSelected: {
      backgroundColor: brew.cobalt,
      borderColor: brew.cobalt2,
    },
    actionButtonText: {
      color: brew.oatmeal,
      fontSize: 13,
      fontWeight: '700',
    },
    actionButtonTextSelected: {
      color: '#ffffff',
      fontWeight: '800',
    },
    buttonDisabled: {
      opacity: 0.4,
    },
    toggleRow: {
      minHeight: 44,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
      paddingVertical: 8,
      paddingHorizontal: 10,
      borderRadius: 6,
      backgroundColor: brew.panel,
      borderWidth: 1,
      borderColor: brew.edge,
    },
    toggleLabel: {
      flexShrink: 1,
      flex: 1,
      color: brew.ivory,
      fontSize: 13,
      fontWeight: '700',
    },
    statusChip: {
      justifyContent: 'center',
      minHeight: 44,
      paddingHorizontal: 10,
      paddingVertical: 3,
      borderRadius: 999,
      backgroundColor: brew.panel2,
      borderWidth: 1,
      borderColor: brew.edge,
    },
    statusChipOn: {
      backgroundColor: 'rgba(198, 243, 74, 0.16)',
      borderColor: brew.acid,
    },
    statusChipText: {
      color: brew.soft,
      fontSize: 13,
      fontWeight: '800',
    },
    statusChipTextOn: {
      color: brew.acid,
    },
    chipWrap: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 6,
    },
    stepChip: {
      justifyContent: 'center',
      minHeight: 44,
      minWidth: 48,
      paddingHorizontal: 8,
      paddingVertical: 6,
      borderRadius: 5,
      backgroundColor: brew.panel2,
      borderWidth: 1,
      borderColor: brew.edge,
      alignItems: 'center',
    },
    stepChipSelected: {
      backgroundColor: brew.cobalt,
      borderColor: brew.cobalt2,
    },
    stepChipText: {
      color: brew.oatmeal,
      fontSize: 13,
      fontWeight: '700',
      fontFamily: 'Courier',
    },
    stepChipTextSelected: {
      color: '#ffffff',
      fontWeight: '800',
    },
  });
};

const useStyles = createThemedStyles(makeStyles);
