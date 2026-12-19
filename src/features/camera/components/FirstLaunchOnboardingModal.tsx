import React from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { BREW_THEME } from '../constants';

export interface FirstLaunchOnboardingModalProps {
  visible: boolean;
  hasCameraPermission: boolean;
  hasMicrophonePermission: boolean;
  onRequestPermissions: () => void;
  onComplete: () => void;
}

/**
 * 初回起動時のみの簡潔なガイド（UIUX.md §6 準拠）
 * - 通常起動時は表示せず即座にカメラ画面を起動する（Camera First）。
 * - 完了状態は appSettingsRepository へ永続化する。
 */
export function FirstLaunchOnboardingModal({
  visible,
  hasCameraPermission,
  hasMicrophonePermission,
  onRequestPermissions,
  onComplete,
}: FirstLaunchOnboardingModalProps): React.JSX.Element | null {
  if (!visible) {
    return null;
  }

  return (
    <View style={styles.backdrop}>
      <View style={styles.card}>
        <Text style={styles.title}>COFFEE VIDEO MEMO</Text>
        <Text style={styles.subtitle}>
          横向きサイドビューでコーヒー体験を映像とデータに残します
        </Text>

        <View style={styles.zonePreviewRow}>
          <View style={styles.zoneMini}>
            <Text style={styles.zoneMiniTitle}>左: ミル</Text>
            <Text style={styles.zoneMiniBody}>グラインダー</Text>
          </View>
          <View style={[styles.zoneMini, styles.zoneMiniCenter]}>
            <Text style={[styles.zoneMiniTitle, styles.zoneMiniTitleCenter]}>
              中央: ドリッパー
            </Text>
            <Text style={styles.zoneMiniBody}>サーバー＆スケール</Text>
          </View>
          <View style={styles.zoneMini}>
            <Text style={styles.zoneMiniTitle}>右: 豆袋</Text>
            <Text style={styles.zoneMiniBody}>パッケージ表示</Text>
          </View>
        </View>

        <View style={styles.permRow}>
          <Text style={styles.permText}>
            カメラ: {hasCameraPermission ? '許可済' : '要許可'} ・ マイク:{' '}
            {hasMicrophonePermission ? '許可済' : '任意（映像のみ録画可）'}
          </Text>
          {!hasCameraPermission ? (
            <TouchableOpacity
              accessibilityRole="button"
              accessibilityLabel="カメラとマイクの権限を許可する"
              style={styles.permBtn}
              onPress={onRequestPermissions}>
              <Text style={styles.permBtnText}>権限を許可</Text>
            </TouchableOpacity>
          ) : null}
        </View>

        <TouchableOpacity
          accessibilityRole="button"
          accessibilityLabel="ガイドを閉じて撮影を始める"
          style={styles.startBtn}
          onPress={onComplete}>
          <Text style={styles.startBtnText}>撮影を始める</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: 'rgba(15, 14, 12, 0.86)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 20,
    zIndex: 40,
  },
  card: {
    width: '100%',
    maxWidth: 480,
    backgroundColor: BREW_THEME.panel,
    borderWidth: 1,
    borderColor: BREW_THEME.edge,
    borderRadius: 12,
    padding: 18,
    gap: 12,
  },
  title: {
    color: BREW_THEME.ivory,
    fontSize: 16,
    fontWeight: '800',
    letterSpacing: 1.2,
  },
  subtitle: {
    color: BREW_THEME.oatmeal,
    fontSize: 12.5,
    lineHeight: 18,
  },
  zonePreviewRow: {
    flexDirection: 'row',
    gap: 8,
  },
  zoneMini: {
    flex: 1,
    backgroundColor: BREW_THEME.ink,
    borderWidth: 1,
    borderColor: BREW_THEME.edge,
    borderRadius: 6,
    padding: 10,
    alignItems: 'center',
    gap: 3,
  },
  zoneMiniCenter: {
    flex: 1.2,
    borderColor: BREW_THEME.cobalt2,
  },
  zoneMiniTitle: {
    color: BREW_THEME.oatmeal,
    fontSize: 11.5,
    fontWeight: '800',
  },
  zoneMiniTitleCenter: {
    color: BREW_THEME.acid,
  },
  zoneMiniBody: {
    color: BREW_THEME.soft,
    fontSize: 10.5,
  },
  permRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    backgroundColor: BREW_THEME.ink,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  permText: {
    flex: 1,
    color: BREW_THEME.oatmeal,
    fontSize: 11,
  },
  permBtn: {
    backgroundColor: BREW_THEME.panel2,
    borderWidth: 1,
    borderColor: BREW_THEME.cobalt2,
    borderRadius: 5,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  permBtnText: {
    color: BREW_THEME.ivory,
    fontSize: 11,
    fontWeight: '700',
  },
  startBtn: {
    backgroundColor: BREW_THEME.cobalt,
    borderRadius: 8,
    paddingVertical: 11,
    alignItems: 'center',
  },
  startBtnText: {
    color: '#ffffff',
    fontSize: 13,
    fontWeight: '800',
  },
});
