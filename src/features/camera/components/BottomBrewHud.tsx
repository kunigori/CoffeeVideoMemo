import React from 'react';
import {
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import type { WeighingPurpose } from '../../../domain/timemoreScaleProtocol';
import { BREW_THEME } from '../constants';
import type { CameraReadyStatus } from '../hooks/useCameraConfig';
import type { BeanOcrSessionResult } from '../services/beanOcrService';
import type { RecordedVideoInfo } from '../types';
import { WEIGHING_PURPOSE_SHORT_LABELS } from './TopStatusHud';

export type SavePipelineUiState =
  | 'idle'
  | 'saving'
  | 'analyzing'
  | 'partial-error'
  | 'saved'
  | 'error';

export const WEIGHING_PURPOSE_ORDER: readonly WeighingPurpose[] = [
  'unknown',
  'beans',
  'grounds',
  'equipment',
  'rinse_water',
  'brew_water',
  'beverage',
] as const;

export interface BottomBrewHudProps {
  permissionDenied?: boolean;
  cameraStatus: CameraReadyStatus;
  blockingReason: string | null;
  recordingError: string | null;
  aeErrorMessage: string | null;
  measuredFpsNotice?: string | null;
  isRecording: boolean;
  savePipelineState?: SavePipelineUiState;
  savePipelineMessage?: string | null;
  weighingContext?: WeighingPurpose;
  showWeighingPicker?: boolean;
  onSelectWeighingContext?: (purpose: WeighingPurpose) => void;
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
  permissionDenied,
  cameraStatus,
  blockingReason,
  recordingError,
  aeErrorMessage,
  measuredFpsNotice,
  isRecording,
  savePipelineState = 'idle',
  savePipelineMessage = null,
  weighingContext = 'unknown',
  showWeighingPicker = false,
  onSelectWeighingContext,
  beanOcrResult,
  lastRecordedVideo,
  onTriggerBeanScan,
  onOpenLibrary,
  onRequestPermissions,
  onRetryCamera,
}: BottomBrewHudProps): React.JSX.Element | null {
  const alertMessage = recordingError ?? blockingReason ?? aeErrorMessage;
  const bagScanned = beanOcrResult?.state === 'parsed';
  const isScanning = beanOcrResult?.state === 'scanning';

  // 録画中でエラーも計量用途選択バーもなければビューファインダーを一切遮らない
  if (isRecording && !alertMessage && !showWeighingPicker) {
    return null;
  }

  return (
    <View style={styles.overlayBottom} pointerEvents="box-none">
      {showWeighingPicker && onSelectWeighingContext ? (
        <ScrollView horizontal contentContainerStyle={styles.weighingPickerBar}>
          <Text maxFontSizeMultiplier={1.8} style={styles.weighingPickerLabel}>
            計量用途:
          </Text>
          <View style={styles.weighingChipRow}>
            {WEIGHING_PURPOSE_ORDER.map(purpose => {
              const selected = weighingContext === purpose;
              return (
                <TouchableOpacity
                  key={purpose}
                  accessibilityState={{ selected }}
                  accessibilityRole="button"
                  accessibilityLabel={`計量用途を${WEIGHING_PURPOSE_SHORT_LABELS[purpose]}に設定`}
                  style={[
                    styles.weighingChip,
                    selected && styles.weighingChipActive,
                  ]}
                  onPress={() => onSelectWeighingContext(purpose)}
                >
                  <Text
                    maxFontSizeMultiplier={1.8}
                    style={[
                      styles.weighingChipText,
                      selected && styles.weighingChipTextActive,
                    ]}
                  >
                    {WEIGHING_PURPOSE_SHORT_LABELS[purpose]}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </View>
        </ScrollView>
      ) : null}

      {alertMessage ? (
        <ScrollView
          style={styles.alertContainer}
          contentContainerStyle={styles.errorBanner}
        >
          <Text
            maxFontSizeMultiplier={1.8}
            accessibilityRole="alert"
            style={styles.errorText}
          >
            {alertMessage}
          </Text>
          {cameraStatus === 'permission-denied' ? (
            <TouchableOpacity
              accessibilityRole="button"
              accessibilityLabel={
                permissionDenied ? '設定を開く' : 'カメラを許可'
              }
              style={styles.bannerActionBtn}
              onPress={onRequestPermissions}
            >
              <Text maxFontSizeMultiplier={1.8} style={styles.bannerActionText}>
                {permissionDenied ? '設定を開く' : 'カメラを許可'}
              </Text>
            </TouchableOpacity>
          ) : cameraStatus === 'error' ? (
            <TouchableOpacity
              accessibilityRole="button"
              accessibilityLabel="カメラを再試行する"
              style={styles.bannerActionBtn}
              onPress={onRetryCamera}
            >
              <Text maxFontSizeMultiplier={1.8} style={styles.bannerActionText}>
                再試行
              </Text>
            </TouchableOpacity>
          ) : null}
        </ScrollView>
      ) : null}

      {!isRecording ? (
        <View style={styles.pillRow} pointerEvents="box-none">
          {!alertMessage && (
            <TouchableOpacity
              accessibilityRole="button"
              accessibilityLabel="豆袋・器具をスキャン"
              activeOpacity={0.82}
              disabled={isScanning}
              style={[styles.scanChip, bagScanned && styles.scanChipMatched]}
              onPress={onTriggerBeanScan}
            >
              <Text
                maxFontSizeMultiplier={1.8}
                style={[
                  styles.scanChipText,
                  bagScanned && styles.scanChipTextMatched,
                ]}
                numberOfLines={1}
              >
                {isScanning
                  ? '認識中...'
                  : bagScanned
                  ? '✓ 豆袋を読み取りました'
                  : beanOcrResult?.state === 'unmatched'
                  ? '文字を確認・再スキャン'
                  : beanOcrResult
                  ? '豆・器具を再スキャン'
                  : '豆・器具をスキャン'}
              </Text>
            </TouchableOpacity>
          )}

          {savePipelineState === 'saving' ? (
            <View
              accessibilityLabel="録画データ保存中"
              style={styles.savingPill}
            >
              <Text maxFontSizeMultiplier={1.8} style={styles.savingPillText}>
                {savePipelineMessage ?? '保存中...'}
              </Text>
            </View>
          ) : savePipelineState === 'analyzing' ? (
            <TouchableOpacity
              accessibilityRole="button"
              accessibilityLabel="保存済み・解析中の記録を開く"
              activeOpacity={0.82}
              style={styles.savingPill}
              onPress={onOpenLibrary}
            >
              <Text maxFontSizeMultiplier={1.8} style={styles.savingPillText}>
                {savePipelineMessage ?? '保存済 • 解析中...'}
              </Text>
            </TouchableOpacity>
          ) : savePipelineState === 'partial-error' ||
            savePipelineState === 'error' ? (
            <TouchableOpacity
              accessibilityRole="button"
              accessibilityLabel="保存エラー詳細を確認するため記録一覧を開く"
              activeOpacity={0.82}
              style={styles.saveErrorPill}
              onPress={onOpenLibrary}
            >
              <Text
                maxFontSizeMultiplier={1.8}
                style={styles.saveErrorPillText}
              >
                {savePipelineMessage ?? '一部保存失敗あり'}
              </Text>
            </TouchableOpacity>
          ) : savePipelineState === 'saved' && lastRecordedVideo ? (
            <TouchableOpacity
              accessibilityRole="button"
              accessibilityLabel="記録一覧を開く"
              activeOpacity={0.82}
              style={styles.savedToast}
              onPress={onOpenLibrary}
            >
              <Text
                maxFontSizeMultiplier={1.8}
                style={styles.savedToastText}
                numberOfLines={1}
              >
                {savePipelineMessage ?? '保存完了'} (
                {lastRecordedVideo.durationSec.toFixed(1)}s)
                {measuredFpsNotice ? ` • ${measuredFpsNotice}` : ''}
              </Text>
            </TouchableOpacity>
          ) : measuredFpsNotice ? (
            <View style={styles.noticePill}>
              <Text
                maxFontSizeMultiplier={1.8}
                style={styles.noticePillText}
                numberOfLines={1}
              >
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
    maxHeight: '94%',
    position: 'absolute',
    left: 12,
    right: 82,
    bottom: 10,
    gap: 6,
    zIndex: 15,
  },
  alertContainer: { flexShrink: 1 },
  errorBanner: {
    flexWrap: 'wrap',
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
    flexGrow: 1,
    flexBasis: 220,
    color: BREW_THEME.ivory,
    fontSize: 15,
    fontWeight: '700',
  },
  bannerActionBtn: {
    justifyContent: 'center',
    minHeight: 44,
    backgroundColor: BREW_THEME.cobalt,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 5,
  },
  bannerActionText: {
    color: '#ffffff',
    fontSize: 15,
    fontWeight: '800',
  },
  pillRow: {
    flexWrap: 'wrap',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  scanChip: {
    justifyContent: 'center',
    minHeight: 44,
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
    fontSize: 15,
    fontWeight: '700',
  },
  scanChipTextMatched: {
    color: BREW_THEME.acid,
  },
  savedToast: {
    justifyContent: 'center',
    minHeight: 44,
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
    fontSize: 15,
    fontWeight: '700',
  },
  savingPill: {
    minHeight: 44,
    justifyContent: 'center',
    backgroundColor: 'rgba(40, 85, 217, 0.25)',
    borderWidth: 1,
    borderColor: BREW_THEME.cobalt2,
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 6,
    maxWidth: '46%',
  },
  savingPillText: {
    color: BREW_THEME.ivory,
    fontSize: 15,
    fontWeight: '800',
  },
  saveErrorPill: {
    justifyContent: 'center',
    minHeight: 44,
    backgroundColor: 'rgba(229, 75, 53, 0.24)',
    borderWidth: 1,
    borderColor: BREW_THEME.verm,
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 6,
    maxWidth: '46%',
  },
  saveErrorPillText: {
    color: BREW_THEME.ivory,
    fontSize: 15,
    fontWeight: '800',
  },
  weighingPickerBar: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
    backgroundColor: 'rgba(25, 25, 23, 0.9)',
    borderWidth: 1,
    borderColor: BREW_THEME.edge,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  weighingPickerLabel: {
    color: BREW_THEME.soft,
    fontSize: 15,
    fontWeight: '700',
  },
  weighingChipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 5,
  },
  weighingChip: {
    justifyContent: 'center',
    minHeight: 44,
    backgroundColor: BREW_THEME.panel2,
    borderWidth: 1,
    borderColor: BREW_THEME.edge,
    borderRadius: 999,
    paddingHorizontal: 9,
    paddingVertical: 4,
  },
  weighingChipActive: {
    backgroundColor: 'rgba(198, 243, 74, 0.16)',
    borderColor: BREW_THEME.acid,
  },
  weighingChipText: {
    color: BREW_THEME.oatmeal,
    fontSize: 15,
    fontWeight: '700',
  },
  weighingChipTextActive: {
    color: BREW_THEME.acid,
    fontWeight: '800',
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
    fontSize: 15,
    fontWeight: '600',
  },
});
