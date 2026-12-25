import React from 'react';
import {
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import type { PourPhase } from '../../../domain/pourStateMachine';
import type { WeighingPurpose } from '../../../domain/timemoreScaleProtocol';
import { createThemedStyles, Palette } from '../../../shared/theme';
import type { ThrottledScaleUiSnapshot } from '../hooks/useTimemoreScale';
import type { ExposureLockState } from '../services/exposureLockService';
import { formatTimecode30Fps } from '../services/recordingService';
import type { TimemoreScaleConnectionState } from '../services/timemoreScaleService';

export const WEIGHING_PURPOSE_SHORT_LABELS: Record<WeighingPurpose, string> = {
  unknown: '用途未定',
  beans: '豆計量',
  grounds: '粉計量',
  equipment: '器具',
  rinse_water: 'リンス',
  brew_water: '本抽出',
  beverage: '抽出液',
};

export interface TopStatusHudProps {
  elapsedMs: number;
  isRecording: boolean;
  aeLockState: ExposureLockState;
  exposureEv?: number;
  audioEnabled?: boolean;
  hasMicrophonePermission?: boolean;
  videoWidth?: number;
  videoHeight?: number;
  scaleConnectionState?: TimemoreScaleConnectionState;
  scaleSnapshot?: ThrottledScaleUiSnapshot;
  weighingContext?: WeighingPurpose;
  onCancel?: () => void;
  onTare?: () => void;
  onPressScaleBadge?: () => void;
  onPressWeighingContextBadge?: () => void;
  onPressExposureBadge?: () => void;
}

function getMinimalBrewStateText(
  isRecording: boolean,
  phase?: PourPhase,
  pourIndex?: number,
): string | null {
  if (phase === 'rinse') {
    return 'リンス';
  }
  if (phase === 'immersion') {
    return '浸漬中';
  }
  if (
    (phase === 'bloom' || phase === 'pouring') &&
    pourIndex &&
    pourIndex >= 1
  ) {
    return pourIndex === 1 ? '蒸らし' : `注湯 #${pourIndex}`;
  }
  if (phase === 'paused' && pourIndex && pourIndex >= 1) {
    return `待機 #${pourIndex}`;
  }
  if (phase === 'drawdown') {
    return '落ち切り';
  }
  if (isRecording) {
    return '録画中';
  }
  return null;
}

/**
 * ミニマル撮影上部 HUD（UIUX.md §3〜§4 準拠: Video First / Neon Minimal）
 *
 * - 優先情報のみを表示: 録画状態・経過時間・リアルタイム重量/流速（接続時のみ）・実選択解像度/30fps・AEロック状態
 * - 装飾英語見出し・偽のフリッカー設定・4K固定表記・SHOT番号・ダミー重量を一切表示しない。
 */
export function TopStatusHud({
  elapsedMs,
  isRecording,
  audioEnabled,
  hasMicrophonePermission,
  onCancel,
  onTare,
  scaleConnectionState = 'disconnected',
  scaleSnapshot,
  weighingContext = 'unknown',
  onPressScaleBadge,
  onPressWeighingContextBadge,
  onPressExposureBadge,
}: TopStatusHudProps): React.JSX.Element {
  const styles = useStyles();
  const fullTimecode = formatTimecode30Fps(elapsedMs);
  const mainTime = fullTimecode.slice(0, 8);

  const isScaleConnected = scaleConnectionState === 'connected';
  const isScaleBusy =
    scaleConnectionState === 'scanning' ||
    scaleConnectionState === 'connecting' ||
    scaleConnectionState === 'handshaking' ||
    scaleConnectionState === 'reconnecting';

  const brewStateText = getMinimalBrewStateText(
    isRecording,
    scaleSnapshot?.autoPourPhase,
    scaleSnapshot?.autoPourIndex,
  );
  const status = scaleLabels[scaleConnectionState];
  return (
    <View>
      <ScrollView horizontal contentContainerStyle={styles.row}>
        <Text maxFontSizeMultiplier={1.8} style={[styles.label, styles.bold]}>
          {isRecording ? '● ' : ''}
          <Text style={styles.time}>{mainTime}</Text> {brewStateText}
        </Text>
        {isScaleConnected && scaleSnapshot ? (
          <>
            <Text maxFontSizeMultiplier={1.8} accessible style={styles.weight}>
              {scaleSnapshot.weightGrams.toFixed(1)} g　
              {scaleSnapshot.flowRateGramsPerSec.toFixed(1)} g/s
            </Text>
            <TouchableOpacity
              accessibilityRole="button"
              style={styles.control}
              onPress={onTare}
            >
              <Text maxFontSizeMultiplier={1.8} style={styles.label}>
                ゼロにする
              </Text>
            </TouchableOpacity>
            <TouchableOpacity
              accessibilityRole="button"
              accessibilityLabel={
                '計量用途を選択、' +
                WEIGHING_PURPOSE_SHORT_LABELS[weighingContext]
              }
              style={styles.control}
              onPress={onPressWeighingContextBadge}
            >
              <Text
                maxFontSizeMultiplier={1.8}
                style={[styles.label, styles.bold]}
              >
                {WEIGHING_PURPOSE_SHORT_LABELS[weighingContext]} ▾
              </Text>
            </TouchableOpacity>
          </>
        ) : (
          <TouchableOpacity
            style={styles.control}
            accessibilityRole="button"
            onPress={isScaleBusy ? onCancel : onPressScaleBadge}
          >
            <Text maxFontSizeMultiplier={1.8} style={styles.label}>
              {status}
              {isScaleBusy ? '　取消' : ''}
            </Text>
          </TouchableOpacity>
        )}
        {!isRecording && audioEnabled && !hasMicrophonePermission && (
          <Text maxFontSizeMultiplier={1.8} style={styles.label}>
            音声なし
          </Text>
        )}
        {!isRecording && (
          <TouchableOpacity
            accessibilityRole="button"
            style={styles.control}
            onPress={onPressExposureBadge}
          >
            <Text maxFontSizeMultiplier={1.8} style={styles.label}>
              露出・ズーム
            </Text>
          </TouchableOpacity>
        )}
      </ScrollView>
    </View>
  );
}
const scaleLabels: Record<TimemoreScaleConnectionState, string> = {
  disconnected: '＋ スケールを接続',
  scanning: '検索中…',
  handshaking: '重量データを待っています…',
  connecting: '接続中…',
  reconnecting: '再接続中…',
  connected: '重量の受信停止・再接続',
  'bluetooth-off': 'Bluetoothをオンにして再試行',
  'permission-denied': 'Bluetoothの設定を開く',
  'ble-unavailable': 'Bluetoothを確認・再試行',
  error: '接続失敗・再接続',
};
const makeStyles = (colors: Palette) => StyleSheet.create({
  row: {
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 10,
    flexGrow: 1,
    justifyContent: 'space-between',
    paddingVertical: 2,
  },
  control: {
    minHeight: 44,
    justifyContent: 'center',
    borderRadius: 10,
    paddingHorizontal: 10,
    backgroundColor: colors.surface2,
  },
  label: { color: colors.ivory, fontSize: 15, fontWeight: '700' },
  bold: { fontWeight: '800' },
  time: {
    fontFamily: 'Courier',
    fontWeight: '800',
    fontVariant: ['tabular-nums'],
    letterSpacing: 1,
  },
  weight: {
    color: colors.acidLime,
    fontSize: 18,
    fontFamily: 'Courier',
    fontWeight: '800',
    fontVariant: ['tabular-nums'],
  },
});

const useStyles = createThemedStyles(makeStyles);
