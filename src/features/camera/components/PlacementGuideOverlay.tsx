import React, { useEffect, useRef, useState } from 'react';
import { Animated, StyleSheet, Text, View } from 'react-native';
import {
  BREW_THEME,
  CaptureWorkflowMode,
  PLACEMENT_GUIDE_ZONES,
  PlacementZoneSpec,
} from '../constants';

export type ZoneRecognitionBadgeStatus =
  | 'unrecognized'
  | 'detecting'
  | 'present_unidentified'
  | 'recognized'
  | 'uncertain';

export interface PlacementGuideOverlayProps {
  visible?: boolean;
  captureMode: CaptureWorkflowMode;
  isRecording: boolean;
  millStatus?: ZoneRecognitionBadgeStatus;
  dripperStatus?: ZoneRecognitionBadgeStatus;
  beansStatus?: ZoneRecognitionBadgeStatus;
}

const RECOGNIZED_SETTLE_MS = 2500;

interface ZoneCornerFrameProps {
  zone: PlacementZoneSpec;
  status: ZoneRecognitionBadgeStatus;
  dimmed: boolean;
}

function ZoneCornerFrame({
  zone,
  status,
  dimmed,
}: ZoneCornerFrameProps): React.JSX.Element {
  const pulseAnim = useRef(new Animated.Value(1)).current;
  const [settled, setSettled] = useState<boolean>(false);

  // 認識中は控えめなネオンパルス（UIUX.md §8.2）
  useEffect(() => {
    if (status !== 'detecting') {
      pulseAnim.setValue(1);
      return;
    }
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(pulseAnim, {
          toValue: 0.35,
          duration: 650,
          useNativeDriver: true,
        }),
        Animated.timing(pulseAnim, {
          toValue: 1,
          duration: 650,
          useNativeDriver: true,
        }),
      ]),
    );
    loop.start();
    return () => {
      loop.stop();
    };
  }, [status, pulseAnim]);

  // 認識成功後 2.5 秒で目立たない状態へ自動移行（UIUX.md §8.2）
  useEffect(() => {
    if (status !== 'recognized') {
      setSettled(false);
      return;
    }
    setSettled(false);
    const timer = setTimeout(() => {
      setSettled(true);
    }, RECOGNIZED_SETTLE_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [status]);

  const cornerColor =
    status === 'recognized' || status === 'detecting'
      ? BREW_THEME.acid
      : status === 'present_unidentified'
        ? BREW_THEME.cobalt2
        : zone.id === 'center-dripper'
          ? 'rgba(111, 146, 255, 0.55)'
          : 'rgba(168, 158, 145, 0.45)';

  const containerOpacity = dimmed
    ? 0.2
    : status === 'recognized' && settled
      ? 0.22
      : status === 'present_unidentified'
        ? 0.78
        : status === 'uncertain'
          ? 0.48
          : 1;

  const { x, y, width, height } = zone.normalizedRect;

  return (
    <Animated.View
      style={[
        styles.zoneBox,
        {
          left: `${x * 100}%`,
          top: `${y * 100}%`,
          width: `${width * 100}%`,
          height: `${height * 100}%`,
          opacity: status === 'detecting' ? pulseAnim : containerOpacity,
        },
      ]}>
      {/* 細いコーナーガイド（L字の四隅のみ。映像を遮る全面枠線は廃止） */}
      <View
        style={[
          styles.corner,
          styles.cornerTL,
          { borderColor: cornerColor },
        ]}
      />
      <View
        style={[
          styles.corner,
          styles.cornerTR,
          { borderColor: cornerColor },
        ]}
      />
      <View
        style={[
          styles.corner,
          styles.cornerBL,
          { borderColor: cornerColor },
        ]}
      />
      <View
        style={[
          styles.corner,
          styles.cornerBR,
          { borderColor: cornerColor },
        ]}
      />

      {/* 中央エリアのみ控えめな水平・垂直ガイドライン */}
      {zone.id === 'center-dripper' ? (
        <View style={styles.centerCrosshairV} />
      ) : null}

      {/* ミニマルコーナーラベル（Silent AI: 内部モデル名やOCR生テキストを出さない） */}
      <View style={styles.zoneCornerLabelRow}>
        <Text
          style={[
            styles.zoneLabelText,
            (status === 'recognized' || status === 'detecting') &&
              styles.zoneLabelActive,
            status === 'present_unidentified' && styles.zoneLabelPresent,
          ]}>
          {zone.shortLabel}
        </Text>
        {status === 'recognized' ? (
          <Text style={styles.checkMark}>✓</Text>
        ) : status === 'present_unidentified' ? (
          <Text style={styles.presentMark}>○</Text>
        ) : status === 'uncertain' ? (
          <Text style={styles.uncertainDot}>•</Text>
        ) : null}
      </View>
    </Animated.View>
  );
}

/**
 * SIDE-VIEW コーナーガイドオーバーレイ（UIUX.md §8 準拠）
 *
 * - UI 描画と OCR / TFLite クロップが `PLACEMENT_GUIDE_ZONES` の単一正規化座標を参照。
 * - 細い L 字コーナーガイドのみで構成し、録画中は原則自動非表示にして映像を主役にする（Video First）。
 * - ガイドは原本動画へ一切焼き込まない（Non-destructive）。
 */
export function PlacementGuideOverlay({
  visible = true,
  captureMode,
  isRecording,
  millStatus = 'unrecognized',
  dripperStatus = 'unrecognized',
  beansStatus = 'unrecognized',
}: PlacementGuideOverlayProps): React.JSX.Element | null {
  // 録画中はガイド枠を自動非表示（UIUX.md §8.2）
  if (!visible || isRecording) {
    return null;
  }

  const isDripOnly = captureMode === 'drip-only';

  const statusByZoneId: Record<PlacementZoneSpec['id'], ZoneRecognitionBadgeStatus> =
    {
      'left-mill': millStatus,
      'center-dripper': dripperStatus,
      'right-beans': beansStatus,
    };

  return (
    <View style={styles.overlayRoot} pointerEvents="none">
      {/* 控えめな水平ガイドライン */}
      <View style={styles.horizonLine} />

      {PLACEMENT_GUIDE_ZONES.map(zone => (
        <ZoneCornerFrame
          key={zone.id}
          zone={zone}
          status={statusByZoneId[zone.id]}
          dimmed={isDripOnly && zone.id !== 'center-dripper'}
        />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  overlayRoot: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  },
  horizonLine: {
    position: 'absolute',
    left: '3%',
    right: '3%',
    top: '78%',
    height: 1,
    backgroundColor: 'rgba(217, 203, 183, 0.16)',
  },
  zoneBox: {
    position: 'absolute',
  },
  corner: {
    position: 'absolute',
    width: 16,
    height: 16,
  },
  cornerTL: {
    top: 0,
    left: 0,
    borderTopWidth: 1.8,
    borderLeftWidth: 1.8,
  },
  cornerTR: {
    top: 0,
    right: 0,
    borderTopWidth: 1.8,
    borderRightWidth: 1.8,
  },
  cornerBL: {
    bottom: 0,
    left: 0,
    borderBottomWidth: 1.8,
    borderLeftWidth: 1.8,
  },
  cornerBR: {
    bottom: 0,
    right: 0,
    borderBottomWidth: 1.8,
    borderRightWidth: 1.8,
  },
  centerCrosshairV: {
    position: 'absolute',
    top: '10%',
    bottom: '10%',
    left: '50%',
    width: 1,
    backgroundColor: 'rgba(111, 146, 255, 0.22)',
  },
  zoneCornerLabelRow: {
    position: 'absolute',
    top: 6,
    left: 8,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    backgroundColor: 'rgba(25, 25, 23, 0.48)',
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 3,
  },
  zoneLabelText: {
    color: BREW_THEME.oatmeal,
    fontSize: 10,
    fontWeight: '700',
    letterSpacing: 0.8,
  },
  zoneLabelActive: {
    color: BREW_THEME.acid,
  },
  zoneLabelPresent: {
    color: BREW_THEME.cobalt2,
  },
  checkMark: {
    color: BREW_THEME.acid,
    fontSize: 11,
    fontWeight: '900',
  },
  presentMark: {
    color: BREW_THEME.cobalt2,
    fontSize: 10.5,
    fontWeight: '800',
  },
  uncertainDot: {
    color: BREW_THEME.soft,
    fontSize: 11,
    fontWeight: '900',
  },
});
