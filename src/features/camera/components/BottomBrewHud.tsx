import React from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { BREW_THEME } from '../constants';
import type { CameraReadyStatus } from '../hooks/useCameraConfig';
import type { BeanOcrSessionResult } from '../services/beanOcrService';
import type { RecordedVideoInfo } from '../types';

export interface BottomBrewHudProps {
  cameraStatus: CameraReadyStatus;
  blockingReason: string | null;
  recordingError: string | null;
  aeErrorMessage: string | null;
  measuredFpsNotice?: string | null;
  isRecording: boolean;
  beanOcrResult: BeanOcrSessionResult | null;
  lastRecordedVideo: RecordedVideoInfo | null;
  onTriggerBeanScan: () => void;
  onOpenLibrary?: () => void;
  onRequestPermissions: () => void;
  onRetryCamera: () => void;
}

/**
 * ミニマル撮影画面ボトムストリップ（UIUX.md §3〜§4 準拠: Video First / Silent AI）
 *
 * - 常時表示の装飾カード・ダミー豆名・ダミー重量・ファイルパス・BLEログを全面撤去。
 * - 操作不能エラー（権限拒否・30fps非対応・録画エラー等）時のみ原因と解決ボタンを表示。
 * - 待機時は控えめな「スキャン」チップ・認識済み豆名・録画完了通知のみを最小スペースで表示する。
 */
export function BottomBrewHud({
  cameraStatus,
  blockingReason,
  recordingError,
  aeErrorMessage,
  measuredFpsNotice,
  isRecording,
  beanOcrResult,
  lastRecordedVideo,
  onTriggerBeanScan,
  onOpenLibrary,
  onRequestPermissions,
  onRetryCamera,
}: BottomBrewHudProps): React.JSX.Element | null {
  const alertMessage = recordingError ?? blockingReason ?? aeErrorMessage;
  const bestMatch = beanOcrResult?.matchOutput?.bestMatch ?? null;
  const isScanning = beanOcrResult?.state === 'scanning';

  // 録画中でエラーもなければビューファインダーを一切遮らない
  if (isRecording && !alertMessage) {
    return null;
  }

  return (
    <View style={styles.overlayBottom} pointerEvents="box-none">
      {alertMessage ? (
        <View style={styles.errorBanner}>
          <Text style={styles.errorText} numberOfLines={2}>
            {alertMessage}
          </Text>
          {cameraStatus === 'permission-denied' ? (
            <TouchableOpacity
              accessibilityRole="button"
              accessibilityLabel="カメラ権限を許可する"
              style={styles.bannerActionBtn}
              onPress={onRequestPermissions}>
              <Text style={styles.bannerActionText}>権限許可</Text>
            </TouchableOpacity>
          ) : cameraStatus === 'error' ? (
            <TouchableOpacity
              accessibilityRole="button"
              accessibilityLabel="カメラを再試行する"
              style={styles.bannerActionBtn}
              onPress={onRetryCamera}>
              <Text style={styles.bannerActionText}>再試行</Text>
            </TouchableOpacity>
          ) : null}
        </View>
      ) : null}

      {!isRecording ? (
        <View style={styles.pillRow} pointerEvents="box-none">
          <TouchableOpacity
            accessibilityRole="button"
            accessibilityLabel="豆袋・器具をスキャン"
            activeOpacity={0.82}
            disabled={isScanning}
            style={[
              styles.scanChip,
              bestMatch && styles.scanChipMatched,
            ]}
            onPress={onTriggerBeanScan}>
            <Text
              style={[
                styles.scanChipText,
                bestMatch && styles.scanChipTextMatched,
              ]}
              numberOfLines={1}>
              {isScanning
                ? '認識中...'
                : bestMatch
                  ? `✓ ${bestMatch.bean.displaySummary}`
                  : '豆・器具スキャン'}
            </Text>
          </TouchableOpacity>

          {lastRecordedVideo ? (
            <TouchableOpacity
              accessibilityRole="button"
              accessibilityLabel="記録一覧を開く"
              activeOpacity={0.82}
              style={styles.savedToast}
              onPress={onOpenLibrary}>
              <Text style={styles.savedToastText} numberOfLines={1}>
                録画保存済 ({lastRecordedVideo.durationSec.toFixed(1)}s)
                {measuredFpsNotice ? ` • ${measuredFpsNotice}` : ''}
              </Text>
            </TouchableOpacity>
          ) : measuredFpsNotice ? (
            <View style={styles.noticePill}>
              <Text style={styles.noticePillText} numberOfLines={1}>
                {measuredFpsNotice}
              </Text>
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  overlayBottom: {
    position: 'absolute',
    left: 12,
    right: 12,
    bottom: 10,
    gap: 6,
    zIndex: 15,
  },
  errorBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    backgroundColor: 'rgba(25, 25, 23, 0.92)',
    borderWidth: 1,
    borderColor: BREW_THEME.verm,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  errorText: {
    flex: 1,
    color: BREW_THEME.ivory,
    fontSize: 12,
    fontWeight: '700',
  },
  bannerActionBtn: {
    backgroundColor: BREW_THEME.cobalt,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 5,
  },
  bannerActionText: {
    color: '#ffffff',
    fontSize: 11.5,
    fontWeight: '800',
  },
  pillRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  scanChip: {
    backgroundColor: 'rgba(25, 25, 23, 0.78)',
    borderWidth: 1,
    borderColor: BREW_THEME.edge,
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 6,
    maxWidth: '52%',
  },
  scanChipMatched: {
    borderColor: BREW_THEME.acid,
    backgroundColor: 'rgba(25, 25, 23, 0.86)',
  },
  scanChipText: {
    color: BREW_THEME.oatmeal,
    fontSize: 11.5,
    fontWeight: '700',
  },
  scanChipTextMatched: {
    color: BREW_THEME.acid,
  },
  savedToast: {
    backgroundColor: 'rgba(25, 25, 23, 0.84)',
    borderWidth: 1,
    borderColor: BREW_THEME.cobalt2,
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 6,
    maxWidth: '46%',
  },
  savedToastText: {
    color: BREW_THEME.ivory,
    fontSize: 11,
    fontWeight: '700',
  },
  noticePill: {
    backgroundColor: 'rgba(25, 25, 23, 0.78)',
    borderWidth: 1,
    borderColor: BREW_THEME.edge,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 5,
    maxWidth: '46%',
  },
  noticePillText: {
    color: BREW_THEME.oatmeal,
    fontSize: 11,
    fontWeight: '600',
  },
});
