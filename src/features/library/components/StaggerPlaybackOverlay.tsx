import { beanTitle, stageTitle } from '../recordLabels';
import { useReducedMotion } from '../../../shared/feedback';
import React, { useEffect, useRef } from 'react';
import { Animated, StyleSheet, Text, View } from 'react-native';
import type {
  BrewSession,
  PlaybackTimelineState,
} from '../../../domain/brewSession';
import { APP_THEME } from '../../../shared/theme';

export interface StaggerPlaybackOverlayProps {
  visible: boolean;
  session: BrewSession;
  timeline: PlaybackTimelineState;
}

function formatMmSs(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const mm = String(Math.floor(sec / 60)).padStart(2, '0');
  const ss = String(sec % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

/**
 * 非破壊オーバーレイ + Stagger Animation（設計書 §08.1・§08.2）
 *
 * 投数・抽出フェーズが切り替わると、
 * 1. フェーズ＆経過時間 → 2. 重量＆流速メトリクス → 3. 豆・ロースター・農園情報
 * の順に時間差（70ms間隔）で自然にフェードイン・スライドインする。
 */
export function StaggerPlaybackOverlay({
  visible,
  session,
  timeline,
}: StaggerPlaybackOverlayProps): React.JSX.Element | null {
  const reduce = useReducedMotion();
  const animPhase = useRef(new Animated.Value(1)).current;
  const animMetrics = useRef(new Animated.Value(1)).current;
  const animBean = useRef(new Animated.Value(1)).current;

  const phaseKey = `${session.sessionId}_${
    timeline.activePourIndex ?? 'none'
  }_${timeline.phase}`;

  useEffect(() => {
    if (!visible) {
      return;
    }
    if (reduce) {
      animPhase.setValue(1);
      animMetrics.setValue(1);
      animBean.setValue(1);
      return;
    }
    animPhase.setValue(0);
    animMetrics.setValue(0);
    animBean.setValue(0);

    const animation = Animated.stagger(75, [
      Animated.timing(animPhase, {
        toValue: 1,
        duration: 240,
        useNativeDriver: true,
      }),
      Animated.timing(animMetrics, {
        toValue: 1,
        duration: 260,
        useNativeDriver: true,
      }),
      Animated.timing(animBean, {
        toValue: 1,
        duration: 280,
        useNativeDriver: true,
      }),
    ]);
    animation.start();
    return () => animation.stop();
  }, [reduce, phaseKey, visible, animPhase, animMetrics, animBean]);

  if (!visible) {
    return null;
  }

  return (
    <View style={styles.overlayLayer} pointerEvents="none">
      {/* Top Row: Stagger Step 1 (抽出フェーズ & 経過時間) */}
      <Animated.View
        style={[
          styles.topRow,
          {
            opacity: animPhase,
            transform: [
              {
                translateY: animPhase.interpolate({
                  inputRange: [0, 1],
                  outputRange: [-6, 0],
                }),
              },
            ],
          },
        ]}>
        <View style={styles.phaseBadge}>
          <View style={styles.phaseDot} />
          <Text style={styles.phaseBadgeText}>
            {stageTitle(timeline.activePourLabel)}
          </Text>
        </View>

        <View style={styles.timerBadge}>
          <Text style={styles.timerLabel}>抽出時間</Text>
          <Text style={styles.timerValue}>
            {formatMmSs(timeline.brewElapsedMs)}
          </Text>
        </View>
      </Animated.View>

      {/* Bottom Row: Stagger Step 2 (重量・流速) & Step 3 (豆・産地情報) */}
      <View style={styles.bottomRow}>
        <Animated.View
          style={[
            styles.metricsBox,
            {
              opacity: animMetrics,
              transform: [
                {
                  translateY: animMetrics.interpolate({
                    inputRange: [0, 1],
                    outputRange: [8, 0],
                  }),
                },
              ],
            },
          ]}>
          <View style={styles.metricCol}>
            <Text style={styles.metricKey}>重量</Text>
            <Text style={styles.metricVal}>
              {timeline.weightGrams.toFixed(1)}
              <Text style={styles.metricUnit}> g</Text>
            </Text>
          </View>
          <View style={styles.metricDivider} />
          <View style={styles.metricCol}>
            <Text style={styles.metricKey}>流速</Text>
            <Text style={[styles.metricVal, styles.metricValAccent]}>
              {timeline.flowRateGramsPerSec.toFixed(1)}
              <Text style={styles.metricUnit}> g/s</Text>
            </Text>
          </View>
        </Animated.View>

        <Animated.View
          style={[
            styles.beanCard,
            {
              opacity: animBean,
              transform: [
                {
                  translateY: animBean.interpolate({
                    inputRange: [0, 1],
                    outputRange: [8, 0],
                  }),
                },
              ],
            },
          ]}>
          <Text style={styles.beanRoaster} numberOfLines={1}>
            {session.roaster.name}
          </Text>
          <Text style={styles.beanSummary} numberOfLines={1}>
            {beanTitle(session)}
          </Text>
          <Text style={styles.beanMeta} numberOfLines={1}>
            {[session.beans.country, session.farm.name]
              .filter(value => value !== 'UNKNOWN' && value !== '未登録農園')
              .join(' / ')}
          </Text>
        </Animated.View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  overlayLayer: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    padding: 12,
    justifyContent: 'space-between',
  },
  topRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  phaseBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: 'rgba(25, 25, 23, 0.84)',
    borderWidth: 1,
    borderColor: APP_THEME.cobalt,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 4,
  },
  phaseDot: {
    width: 7,
    height: 7,
    borderRadius: 3.5,
    backgroundColor: APP_THEME.acidLime,
  },
  phaseBadgeText: {
    color: APP_THEME.ivory,
    fontSize: 13,
    fontWeight: '800',
    letterSpacing: 0.8,
  },
  timerBadge: {
    backgroundColor: 'rgba(25, 25, 23, 0.84)',
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 4,
    alignItems: 'flex-end',
  },
  timerLabel: {
    color: APP_THEME.textMuted,
    fontSize: 13,
    fontWeight: '800',
    letterSpacing: 1,
  },
  timerValue: {
    color: APP_THEME.ivory,
    fontSize: 17,
    fontWeight: '800',
    fontFamily: 'Courier',
    fontVariant: ['tabular-nums'],
  },
  bottomRow: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    justifyContent: 'space-between',
    gap: 10,
  },
  metricsBox: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: 'rgba(25, 25, 23, 0.86)',
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    borderRadius: 6,
    paddingHorizontal: 12,
    paddingVertical: 7,
    gap: 12,
  },
  metricCol: {
    alignItems: 'flex-start',
  },
  metricKey: {
    color: APP_THEME.textMuted,
    fontSize: 13,
    fontWeight: '800',
    letterSpacing: 0.8,
  },
  metricVal: {
    color: APP_THEME.ivory,
    fontSize: 18,
    fontWeight: '800',
    fontFamily: 'Courier',
    fontVariant: ['tabular-nums'],
  },
  metricValAccent: {
    color: APP_THEME.acidLime,
  },
  metricUnit: {
    fontSize: 13,
    color: APP_THEME.beige,
  },
  metricDivider: {
    width: 1,
    height: 24,
    backgroundColor: APP_THEME.edge,
  },
  beanCard: {
    flex: 1,
    maxWidth: 260,
    backgroundColor: 'rgba(217, 203, 183, 0.92)',
    borderWidth: 1,
    borderColor: APP_THEME.beigeEdge,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  beanRoaster: {
    color: APP_THEME.brown,
    fontSize: 13,
    fontWeight: '800',
    letterSpacing: 0.8,
  },
  beanSummary: {
    color: APP_THEME.black,
    fontSize: 13,
    fontWeight: '800',
  },
  beanMeta: {
    color: APP_THEME.charcoal,
    fontSize: 13,
    fontWeight: '600',
  },
});
