import { createThemedStyles, Palette } from '../../../shared/theme';
import React from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import {
  GlobalNavRail,
  GlobalNavTab,
} from '../../../shared/components/GlobalNavRail';
import { CameraFlyoutType } from '../constants';

export type MainNavTab = GlobalNavTab;

export interface MainNavRailProps {
  activeTab: MainNavTab;
  activeFlyout: CameraFlyoutType;
  isRecording: boolean;
  isStopping: boolean;
  onSelectTab: (tab: MainNavTab) => void;
  onToggleFlyout: (flyout: Exclude<CameraFlyoutType, null>) => void;
}

export function MainNavRail({
  activeTab,
  activeFlyout,
  isRecording,
  isStopping,
  onSelectTab,
  onToggleFlyout,
}: MainNavRailProps) {
  const styles = useStyles();
  if (isRecording || isStopping) return <View style={styles.railSpace} />;
  return (
    <GlobalNavRail
      activeTab={activeTab}
      onSelectTab={onSelectTab}
      bottomSlot={
        <TouchableOpacity
          accessibilityRole="button"
          accessibilityState={{ expanded: activeFlyout === 'settings' }}
          style={styles.tool}
          onPress={() => onToggleFlyout('settings')}
        >
          <Text maxFontSizeMultiplier={1.4} style={styles.text}>
            撮影設定
          </Text>
        </TouchableOpacity>
      }
    />
  );
}
export function Shutter({
  recording,
  disabled,
  onPress,
}: {
  recording: boolean;
  disabled: boolean;
  onPress: () => void;
}) {
  const styles = useStyles();
  return (
    <TouchableOpacity
      accessibilityRole="button"
      accessibilityLabel={recording ? '録画停止' : '30fps録画開始'}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={[styles.shutter, disabled && styles.disabled]}
    >
      <View style={[styles.dot, recording && styles.stop]} />
    </TouchableOpacity>
  );
}
const makeStyles = (APP_THEME: Palette) => StyleSheet.create({
  railSpace: { width: 82 },
  tool: {
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: 6,
    backgroundColor: APP_THEME.charcoal,
    borderRadius: 10,
  },
  text: { color: APP_THEME.ivory, fontSize: 15, fontWeight: '700' },
  shutter: {
    position: 'absolute',
    right: 12,
    top: '50%',
    marginTop: -32,
    height: 64,
    width: 64,
    borderRadius: 32,
    borderWidth: 3,
    borderColor: 'white',
    backgroundColor: '#19191788',
    alignItems: 'center',
    justifyContent: 'center',
  },
  disabled: { opacity: 0.45 },
  dot: { width: 52, height: 52, borderRadius: 26, backgroundColor: '#E54B35' },
  stop: { width: 27, height: 27, borderRadius: 5 },
});

const useStyles = createThemedStyles(makeStyles);
