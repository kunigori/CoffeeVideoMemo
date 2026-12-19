import React from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import {
  GlobalNavRail,
  GlobalNavTab,
} from '../../../shared/components/GlobalNavRail';
import {
  BREW_THEME,
  CameraFlyoutType,
  CaptureWorkflowMode,
} from '../constants';
import type { ExposureLockState } from '../services/exposureLockService';

export type MainNavTab = GlobalNavTab;

export interface MainNavRailProps {
  activeTab: MainNavTab;
  captureMode: CaptureWorkflowMode;
  activeFlyout: CameraFlyoutType;
  aeLockState: ExposureLockState;
  exposureEv?: number;
  isRecording: boolean;
  isStopping: boolean;
  canRecord: boolean;
  onSelectTab: (tab: MainNavTab) => void;
  onToggleFlyout: (flyout: Exclude<CameraFlyoutType, null>) => void;
  onToggleRecording: () => void;
}

/**
 * 撮影画面の左端シングルレール（UIUX.md §3〜§4 準拠）
 * - 共通ナビゲーション（CAMERA / MEDIA・REC / MAP / SETTINGS）
 * - 実動作する撮影操作のみを集約（露出・AE / 撮影設定 / REC）
 * - 未実装のダミーボタン（FLICKER 等）は表示しない。
 */
export function MainNavRail({
  activeTab,
  captureMode,
  activeFlyout,
  aeLockState,
  exposureEv = 0,
  isRecording,
  isStopping,
  canRecord,
  onSelectTab,
  onToggleFlyout,
  onToggleRecording,
}: MainNavRailProps): React.JSX.Element {
  const isAeLocked = aeLockState === 'locked';
  const recDisabled = isStopping || (!isRecording && !canRecord);

  const isSettingsSelected = activeFlyout === 'settings';
  const isExposureSelected = activeFlyout === 'exposure';
  const exposureLabel = isAeLocked
    ? 'LOCK'
    : Math.abs(exposureEv) >= 0.05
      ? `${exposureEv > 0 ? '+' : ''}${exposureEv.toFixed(1)}`
      : 'AUTO';

  const cameraControlsSlot = (
    <View style={styles.cameraControlsRoot}>
      <View style={styles.ctrlBoxesGroup}>
        <TouchableOpacity
          accessibilityRole="button"
          accessibilityLabel="撮影設定パネルを開く"
          activeOpacity={0.8}
          style={[
            styles.ctrlBoxDarkBrown,
            isSettingsSelected && styles.ctrlBoxSelectedOatmeal,
          ]}
          onPress={() => onToggleFlyout('settings')}>
          <Text
            style={[
              styles.ctrlKey,
              isSettingsSelected && styles.ctrlKeySelectedOatmeal,
            ]}>
            設定
          </Text>
          <Text
            style={[
              styles.ctrlVal,
              isSettingsSelected && styles.ctrlValSelectedOatmeal,
            ]}
            numberOfLines={1}>
            {captureMode === 'full-process' ? 'フル工程' : '抽出'}
          </Text>
        </TouchableOpacity>

        <TouchableOpacity
          accessibilityRole="button"
          accessibilityLabel="露出・AEロック・ズーム設定を開く"
          activeOpacity={0.8}
          style={[
            styles.ctrlBoxDarkBrown,
            isAeLocked && !isExposureSelected && styles.ctrlBoxAcidBorder,
            isExposureSelected && styles.ctrlBoxSelectedOatmeal,
          ]}
          onPress={() => onToggleFlyout('exposure')}>
          <Text
            style={[
              styles.ctrlKey,
              isExposureSelected && styles.ctrlKeySelectedOatmeal,
            ]}>
            露出/AE
          </Text>
          <Text
            style={[
              styles.ctrlVal,
              isAeLocked && !isExposureSelected && styles.ctrlValAcid,
              isExposureSelected && styles.ctrlValSelectedOatmeal,
            ]}
            numberOfLines={1}>
            {exposureLabel}
          </Text>
        </TouchableOpacity>
      </View>

      <View style={styles.railSpacer} />
      <View style={styles.railRule} />

      <View style={styles.shutterSection}>
        <TouchableOpacity
          accessibilityRole="button"
          accessibilityLabel={isRecording ? '録画停止' : '30fps録画開始'}
          activeOpacity={0.82}
          disabled={recDisabled}
          style={[
            styles.shutterOuter,
            recDisabled && styles.shutterDisabled,
          ]}
          onPress={onToggleRecording}>
          <View
            style={[
              styles.shutterInner,
              isRecording && styles.shutterInnerRecording,
            ]}
          />
        </TouchableOpacity>
        <Text style={styles.railRecLabel}>
          {isRecording ? 'STOP' : 'REC'}
        </Text>
      </View>
    </View>
  );

  return (
    <GlobalNavRail
      activeTab={activeTab}
      onSelectTab={onSelectTab}
      bottomSlot={cameraControlsSlot}
    />
  );
}

const styles = StyleSheet.create({
  cameraControlsRoot: {
    flex: 1,
    width: '100%',
    alignItems: 'center',
  },
  ctrlBoxesGroup: {
    alignItems: 'center',
    gap: 6,
  },
  ctrlBoxDarkBrown: {
    width: 68,
    minHeight: 38,
    backgroundColor: '#3A2A1E',
    borderWidth: 1,
    borderColor: '#5E4633',
    borderRadius: 6,
    paddingVertical: 4,
    paddingHorizontal: 4,
    alignItems: 'center',
    justifyContent: 'center',
  },
  ctrlBoxSelectedOatmeal: {
    backgroundColor: BREW_THEME.oatmeal,
    borderColor: BREW_THEME.oatmealEdge,
  },
  ctrlBoxAcidBorder: {
    borderColor: 'rgba(198, 243, 74, 0.75)',
  },
  ctrlKey: {
    color: '#C4AF9A',
    fontSize: 9,
    fontWeight: '700',
  },
  ctrlKeySelectedOatmeal: {
    color: '#5E4633',
  },
  ctrlVal: {
    color: BREW_THEME.ivory,
    fontSize: 10,
    fontWeight: '800',
    marginTop: 1,
  },
  ctrlValSelectedOatmeal: {
    color: BREW_THEME.oatmealInk,
  },
  ctrlValAcid: {
    color: BREW_THEME.acid,
  },
  railSpacer: {
    flex: 1,
    minHeight: 4,
  },
  railRule: {
    width: 38,
    height: 1,
    backgroundColor: BREW_THEME.edge,
    marginVertical: 5,
  },
  shutterSection: {
    alignItems: 'center',
    gap: 3,
  },
  shutterOuter: {
    width: 50,
    height: 50,
    borderRadius: 25,
    borderWidth: 2.5,
    borderColor: BREW_THEME.oatmeal,
    backgroundColor: '#14100D',
    alignItems: 'center',
    justifyContent: 'center',
  },
  shutterInner: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: BREW_THEME.verm,
  },
  shutterInnerRecording: {
    width: 19,
    height: 19,
    borderRadius: 4,
    backgroundColor: BREW_THEME.verm,
  },
  shutterDisabled: {
    opacity: 0.35,
  },
  railRecLabel: {
    color: BREW_THEME.oatmeal,
    fontSize: 9.5,
    fontWeight: '800',
    letterSpacing: 1,
    fontFamily: 'Courier',
  },
});
