import React from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import type { PourPhase } from '../../../domain/pourStateMachine';
import type { WeighingPurpose } from '../../../domain/timemoreScaleProtocol';
import {
  BREW_THEME,
  formatActualCameraFormatBadge,
} from '../constants';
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
  if ((phase === 'bloom' || phase === 'pouring') && pourIndex && pourIndex >= 1) {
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
  aeLockState,
  exposureEv = 0,
  audioEnabled = true,
  hasMicrophonePermission = true,
  videoWidth,
  videoHeight,
  scaleConnectionState = 'disconnected',
  scaleSnapshot,
  weighingContext = 'unknown',
  onPressScaleBadge,
  onPressWeighingContextBadge,
  onPressExposureBadge,
}: TopStatusHudProps): React.JSX.Element {
  const fullTimecode = formatTimecode30Fps(elapsedMs);
  const mainTime = fullTimecode.slice(0, 8);
  const isLocked = aeLockState === 'locked';
  const isScaleConnected = scaleConnectionState === 'connected';
  const isScaleBusy =
    scaleConnectionState === 'scanning' ||
    scaleConnectionState === 'connecting' ||
    scaleConnectionState === 'handshaking' ||
    scaleConnectionState === 'reconnecting';

  const formatBadge = formatActualCameraFormatBadge(videoWidth, videoHeight);
  const brewStateText = getMinimalBrewStateText(
    isRecording,
    scaleSnapshot?.autoPourPhase,
    scaleSnapshot?.autoPourIndex,
  );
  const isAudioMuted = !audioEnabled || !hasMicrophonePermission;
  const evText =
    Math.abs(exposureEv) >= 0.05
      ? `${exposureEv > 0 ? '+' : ''}${exposureEv.toFixed(1)}EV`
      : null;

  return (
    <View style={styles.topHeader}>
      {/* Left: Recording Status & Monospaced Timer */}
      <View style={styles.leftGroup}>
        <View
          style={[
            styles.timerPill,
            isRecording && styles.timerPillRecording,
          ]}>
          <View
            style={[
              styles.recDot,
              isRecording ? styles.recDotActive : styles.recDotIdle,
            ]}
          />
          <Text style={styles.timeMain}>{mainTime}</Text>
        </View>
        {brewStateText ? (
          <View style={styles.phasePill}>
            <Text style={styles.phasePillText}>{brewStateText}</Text>
          </View>
        ) : null}
      </View>

      {/* Center: Live Scale Telemetry + Weighing Context Pill */}
      <View style={styles.centerGroup}>
        <TouchableOpacity
          accessibilityRole="button"
          accessibilityLabel={
            isScaleConnected
              ? 'スケールゼロリセット (Tare)'
              : 'スケール接続 (TES017)'
          }
          activeOpacity={0.78}
          style={[
            styles.scalePill,
            isScaleConnected && styles.scalePillConnected,
          ]}
          onPress={onPressScaleBadge}>
          {isScaleConnected && scaleSnapshot ? (
            <View style={styles.scaleMetricsRow}>
              <Text style={styles.scaleWeightText}>
                {scaleSnapshot.weightGrams.toFixed(1)} g
              </Text>
              <View style={styles.scaleDivider} />
              <Text style={styles.scaleFlowText}>
                {scaleSnapshot.flowRateGramsPerSec.toFixed(1)} g/s
              </Text>
            </View>
          ) : (
            <Text style={styles.scaleDisconnectedText}>
              {scaleConnectionState === 'handshaking'
                ? '重量通知待ち…'
                : isScaleBusy ? 'スケール接続中…' : scaleConnectionState === 'error'
                  ? '重量取得エラー' : 'スケール未接続'}
            </Text>
          )}
        </TouchableOpacity>

        {isScaleConnected && onPressWeighingContextBadge ? (
          <TouchableOpacity
            accessibilityRole="button"
            accessibilityLabel={`計量用途を選択（現在: ${WEIGHING_PURPOSE_SHORT_LABELS[weighingContext]}）`}
            activeOpacity={0.78}
            style={[
              styles.purposePill,
              weighingContext === 'brew_water' && styles.purposePillBrew,
              weighingContext === 'rinse_water' && styles.purposePillRinse,
            ]}
            onPress={onPressWeighingContextBadge}>
            <Text
              style={[
                styles.purposePillText,
                weighingContext === 'brew_water' && styles.purposePillTextBrew,
              ]}>
              {WEIGHING_PURPOSE_SHORT_LABELS[weighingContext]}
            </Text>
          </TouchableOpacity>
        ) : null}
      </View>

      {/* Right: Honest Camera Specs (実動作・実選択値のみ) */}
      <View style={styles.rightGroup}>
        {isAudioMuted ? (
          <View style={styles.warnBadge}>
            <Text style={styles.warnBadgeText}>MIC OFF</Text>
          </View>
        ) : null}

        <TouchableOpacity
          accessibilityRole="button"
          accessibilityLabel="露出・AEロック設定を開く"
          activeOpacity={0.78}
          style={[styles.specPill, isLocked && styles.specPillLocked]}
          onPress={onPressExposureBadge}>
          <Text
            style={[
              styles.specPillText,
              isLocked && styles.specPillTextLocked,
            ]}>
            {isLocked ? 'AE LOCK' : 'AE AUTO'}
            {evText ? `  ${evText}` : ''}
          </Text>
        </TouchableOpacity>

        <View style={styles.formatPill}>
          <Text style={styles.formatPillText}>{formatBadge}</Text>
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  topHeader: {
    height: 44,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: BREW_THEME.topBarBg,
    borderBottomWidth: 1,
    borderBottomColor: BREW_THEME.edge,
    paddingHorizontal: 12,
    gap: 8,
  },
  leftGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  timerPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    backgroundColor: BREW_THEME.panel,
    borderWidth: 1,
    borderColor: BREW_THEME.edge,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  timerPillRecording: {
    borderColor: BREW_THEME.verm,
    backgroundColor: 'rgba(229, 75, 53, 0.16)',
  },
  recDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  recDotIdle: {
    backgroundColor: BREW_THEME.soft,
  },
  recDotActive: {
    backgroundColor: BREW_THEME.verm,
  },
  timeMain: {
    color: BREW_THEME.ivory,
    fontSize: 16,
    fontWeight: '800',
    fontFamily: 'Courier',
    fontVariant: ['tabular-nums'],
    letterSpacing: 1,
  },
  phasePill: {
    backgroundColor: 'rgba(198, 243, 74, 0.14)',
    borderWidth: 1,
    borderColor: BREW_THEME.acid,
    borderRadius: 999,
    paddingHorizontal: 9,
    paddingVertical: 3,
  },
  phasePillText: {
    color: BREW_THEME.acid,
    fontSize: 11,
    fontWeight: '800',
  },
  centerGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  purposePill: {
    backgroundColor: BREW_THEME.panel2,
    borderWidth: 1,
    borderColor: BREW_THEME.edge,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 5,
  },
  purposePillBrew: {
    borderColor: BREW_THEME.acid,
    backgroundColor: 'rgba(198, 243, 74, 0.14)',
  },
  purposePillRinse: {
    borderColor: BREW_THEME.cobalt2,
    backgroundColor: 'rgba(111, 146, 255, 0.16)',
  },
  purposePillText: {
    color: BREW_THEME.oatmeal,
    fontSize: 10.5,
    fontWeight: '800',
  },
  purposePillTextBrew: {
    color: BREW_THEME.acid,
  },
  scalePill: {
    backgroundColor: BREW_THEME.panel,
    borderWidth: 1,
    borderColor: BREW_THEME.edge,
    borderRadius: 6,
    paddingHorizontal: 12,
    paddingVertical: 4,
  },
  scalePillConnected: {
    borderColor: 'rgba(198, 243, 74, 0.55)',
    backgroundColor: 'rgba(198, 243, 74, 0.08)',
  },
  scaleMetricsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  scaleWeightText: {
    color: BREW_THEME.ivory,
    fontSize: 15,
    fontWeight: '800',
    fontFamily: 'Courier',
    fontVariant: ['tabular-nums'],
  },
  scaleDivider: {
    width: 1,
    height: 14,
    backgroundColor: BREW_THEME.edge,
  },
  scaleFlowText: {
    color: BREW_THEME.acid,
    fontSize: 13,
    fontWeight: '800',
    fontFamily: 'Courier',
    fontVariant: ['tabular-nums'],
  },
  scaleDisconnectedText: {
    color: BREW_THEME.soft,
    fontSize: 11,
    fontWeight: '700',
  },
  rightGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  warnBadge: {
    backgroundColor: 'rgba(229, 75, 53, 0.18)',
    borderWidth: 1,
    borderColor: BREW_THEME.verm,
    borderRadius: 4,
    paddingHorizontal: 7,
    paddingVertical: 3,
  },
  warnBadgeText: {
    color: BREW_THEME.verm,
    fontSize: 10,
    fontWeight: '800',
  },
  specPill: {
    backgroundColor: BREW_THEME.panel2,
    borderWidth: 1,
    borderColor: BREW_THEME.edge,
    borderRadius: 5,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  specPillLocked: {
    borderColor: BREW_THEME.acid,
    backgroundColor: 'rgba(198, 243, 74, 0.12)',
  },
  specPillText: {
    color: BREW_THEME.oatmeal,
    fontSize: 11,
    fontWeight: '800',
    fontFamily: 'Courier',
    fontVariant: ['tabular-nums'],
  },
  specPillTextLocked: {
    color: BREW_THEME.acid,
  },
  formatPill: {
    backgroundColor: BREW_THEME.panel,
    borderWidth: 1,
    borderColor: BREW_THEME.edge,
    borderRadius: 5,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  formatPillText: {
    color: BREW_THEME.ivory,
    fontSize: 11,
    fontWeight: '800',
    fontFamily: 'Courier',
    fontVariant: ['tabular-nums'],
  },
});
