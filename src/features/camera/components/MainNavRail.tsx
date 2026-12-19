import React from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import {
  GlobalNavRail,
  GlobalNavTab,
} from '../../../shared/components/GlobalNavRail';
import {
  BREW_THEME,
  CaptureWorkflowMode,
  FLICKER_PRESET_OPTIONS,
  ShutterSpeedLabel,
} from '../constants';
import type { ExposureLockState } from '../services/exposureLockService';
import type { FlyoutType } from './CameraToolColumn';

export type MainNavTab = GlobalNavTab;

export interface MainNavRailProps {
  activeTab: MainNavTab;
  captureMode: CaptureWorkflowMode;
  activeFlyout: FlyoutType;
  aeLockState: ExposureLockState;
  shutterSpeed: ShutterSpeedLabel;
  isRecording: boolean;
  isStopping: boolean;
  canRecord: boolean;
  onSelectTab: (tab: MainNavTab) => void;
  onToggleFlyout: (flyout: Exclude<FlyoutType, null>) => void;
  onToggleRecording: () => void;
}

/**
 * 撮影画面の左端シングルレール（設計書 §03.4 準拠）
 * 共通 GlobalNavRail (CAMERA / MEDIA・REC / MAP / SETTINGS) の下部に
 * 撮影固有操作 (MODE / BRIGHT / FLICKER / REC) を統合する。
 */
export function MainNavRail({
  activeTab,
  captureMode,
  activeFlyout,
  aeLockState,
  shutterSpeed,
  isRecording,
  isStopping,
  canRecord,
  onSelectTab,
  onToggleFlyout,
  onToggleRecording,
}: MainNavRailProps): React.JSX.Element {
  const isAeLocked = aeLockState === 'locked';
  const recDisabled = isStopping || (!isRecording && !canRecord);

  const isModeSelected = activeFlyout === 'mode';
  const isBrightSelected = activeFlyout === 'bright';
  const isFlickerSelected = activeFlyout === 'flicker';

  const flickerPreset =
    FLICKER_PRESET_OPTIONS.find(item => item.shutter === shutterSpeed) ??
    FLICKER_PRESET_OPTIONS[0];

  const cameraControlsSlot = (
    <View style={styles.cameraControlsRoot}>
      <View style={styles.ctrlBoxesGroup}>
        <TouchableOpacity
          accessibilityRole="button"
          accessibilityLabel="MODE切替"
          activeOpacity={0.8}
          style={[
            styles.ctrlBoxDarkBrown,
            isModeSelected && styles.ctrlBoxSelectedOatmeal,
          ]}
          onPress={() => onToggleFlyout('mode')}>
          <Text
            style={[
              styles.ctrlKey,
              isModeSelected && styles.ctrlKeySelectedOatmeal,
            ]}>
            MODE
          </Text>
          <Text
            style={[
              styles.ctrlVal,
              isModeSelected && styles.ctrlValSelectedOatmeal,
            ]}
            numberOfLines={1}>
            {captureMode === 'full-process' ? 'フル工程' : 'ドリップのみ'}
          </Text>
        </TouchableOpacity>

        <TouchableOpacity
          accessibilityRole="button"
          accessibilityLabel="明るさ・AEロック切替"
          activeOpacity={0.8}
          style={[
            styles.ctrlBoxDarkBrown,
            isAeLocked && !isBrightSelected && styles.ctrlBoxAcidBorder,
            isBrightSelected && styles.ctrlBoxSelectedOatmeal,
          ]}
          onPress={() => onToggleFlyout('bright')}>
          <Text
            style={[
              styles.ctrlKey,
              isBrightSelected && styles.ctrlKeySelectedOatmeal,
            ]}>
            BRIGHT
          </Text>
          <Text
            style={[
              styles.ctrlVal,
              isAeLocked && !isBrightSelected && styles.ctrlValAcid,
              isBrightSelected && styles.ctrlValSelectedOatmeal,
            ]}
            numberOfLines={1}>
            {isAeLocked ? 'AE LOCK' : 'AUTO'}
          </Text>
        </TouchableOpacity>

        <TouchableOpacity
          accessibilityRole="button"
          accessibilityLabel="ちらつき防止切替"
          activeOpacity={0.8}
          style={[
            styles.ctrlBoxDarkBrown,
            isFlickerSelected && styles.ctrlBoxSelectedOatmeal,
          ]}
          onPress={() => onToggleFlyout('flicker')}>
          <Text
            style={[
              styles.ctrlKey,
              isFlickerSelected && styles.ctrlKeySelectedOatmeal,
            ]}>
            FLICKER
          </Text>
          <Text
            style={[
              styles.ctrlVal,
              isFlickerSelected && styles.ctrlValSelectedOatmeal,
            ]}
            numberOfLines={1}>
            {flickerPreset.shortHzLabel}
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
          {isRecording ? '■ STOP' : '● REC'}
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
    gap: 4,
  },
  ctrlBoxDarkBrown: {
    width: 66,
    minHeight: 33,
    backgroundColor: '#3A2A1E',
    borderWidth: 1,
    borderColor: '#5E4633',
    borderRadius: 5,
    paddingVertical: 3,
    paddingHorizontal: 3,
    alignItems: 'center',
    justifyContent: 'center',
  },
  ctrlBoxSelectedOatmeal: {
    backgroundColor: BREW_THEME.oatmeal,
    borderColor: BREW_THEME.oatmealEdge,
  },
  ctrlBoxAcidBorder: {
    borderColor: 'rgba(198, 243, 74, 0.7)',
  },
  ctrlKey: {
    color: '#C4AF9A',
    fontSize: 6.5,
    fontWeight: '800',
    letterSpacing: 0.8,
  },
  ctrlKeySelectedOatmeal: {
    color: '#5E4633',
  },
  ctrlVal: {
    color: BREW_THEME.ivory,
    fontSize: 9,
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
    minHeight: 2,
  },
  railRule: {
    width: 38,
    height: 1,
    backgroundColor: BREW_THEME.edge,
    marginVertical: 4,
  },
  shutterSection: {
    alignItems: 'center',
    gap: 2,
  },
  shutterOuter: {
    width: 46,
    height: 46,
    borderRadius: 23,
    borderWidth: 2.5,
    borderColor: BREW_THEME.oatmeal,
    backgroundColor: '#14100D',
    alignItems: 'center',
    justifyContent: 'center',
  },
  shutterInner: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: BREW_THEME.verm,
  },
  shutterInnerRecording: {
    width: 18,
    height: 18,
    borderRadius: 4,
    backgroundColor: BREW_THEME.verm,
  },
  shutterDisabled: {
    opacity: 0.35,
  },
  railRecLabel: {
    color: BREW_THEME.oatmeal,
    fontSize: 8,
    fontWeight: '800',
    letterSpacing: 1,
    fontFamily: 'Courier',
  },
});
