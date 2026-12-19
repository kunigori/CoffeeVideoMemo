import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import type { BrewSession } from '../../../domain/brewSession';
import { APP_THEME } from '../../../shared/theme';

export interface BrewCurveChartProps {
  session: BrewSession;
  highlightTimeMs?: number;
  /** 実動画のロード済み長さ（ms）。指定時は session.video.durationMs より優先して横軸を同期する */
  durationMsOverride?: number | null;
}

/**
 * 重量・流速グラフ（設計書 §07.2 / §08.1・Phase E 改修）
 * - 外部チャートライブラリに依存せず、weightSamples / flowSamples から等間隔サンプリングして描画する。
 * - ゼロ値（0g / 0g/s）を底上げして誇張表示しない。
 */
export function BrewCurveChart({
  session,
  highlightTimeMs,
  durationMsOverride,
}: BrewCurveChartProps): React.JSX.Element {
  const durationMs = Math.max(
    1000,
    durationMsOverride && durationMsOverride > 0
      ? durationMsOverride
      : session.video.durationMs,
  );
  const weightSamples = session.weightSamples;
  const flowSamples = session.flowSamples;

  if (weightSamples.length === 0) {
    return (
      <View style={styles.emptyBox}>
        <Text style={styles.emptyText}>
          重量・流速の時系列データがありません（TES017接続時に自動記録されます）
        </Text>
      </View>
    );
  }

  const maxWeight = Math.max(10, ...weightSamples.map(s => s.g));
  const maxFlow = Math.max(1, ...flowSamples.map(s => s.r));

  // 最大24本のバーへ間引いて軽量描画（0値は高さ0%として誇張しない）
  const bucketCount = 24;
  const buckets = Array.from({ length: bucketCount }, (_, idx) => {
    const t = Math.round(((idx + 0.5) / bucketCount) * durationMs);
    let w = 0;
    for (const s of weightSamples) {
      if (s.t <= t) {
        w = s.g;
      } else {
        break;
      }
    }
    let f = 0;
    for (const s of flowSamples) {
      if (s.t <= t) {
        f = s.r;
      } else {
        break;
      }
    }
    const isHighlighted =
      highlightTimeMs !== undefined &&
      Math.abs(t - highlightTimeMs) <= durationMs / bucketCount;

    return {
      idx,
      weightRatio: w <= 0 ? 0 : Math.min(1, Math.max(0.02, w / maxWeight)),
      flowRatio: f <= 0 ? 0 : Math.min(1, Math.max(0.02, f / maxFlow)),
      isHighlighted,
    };
  });

  return (
    <View style={styles.chartCard}>
      <View style={styles.headerRow}>
        <Text style={styles.title}>WEIGHT & FLOW CURVE</Text>
        <View style={styles.legendRow}>
          <View style={styles.legendItem}>
            <View style={[styles.legendDot, styles.legendWeight]} />
            <Text style={styles.legendText}>重量 (max {maxWeight.toFixed(0)}g)</Text>
          </View>
          <View style={styles.legendItem}>
            <View style={[styles.legendDot, styles.legendFlow]} />
            <Text style={styles.legendText}>流速 (max {maxFlow.toFixed(1)}g/s)</Text>
          </View>
        </View>
      </View>

      <View style={styles.plotArea}>
        {buckets.map(b => (
          <View key={b.idx} style={styles.barColumn}>
            <View style={styles.barStack}>
              <View
                style={[
                  styles.weightBar,
                  { height: `${Math.round(b.weightRatio * 100)}%` },
                  b.isHighlighted && styles.weightBarActive,
                ]}
              />
              <View
                style={[
                  styles.flowDot,
                  { bottom: `${Math.round(b.flowRatio * 88)}%` },
                ]}
              />
            </View>
          </View>
        ))}
      </View>

      <View style={styles.axisRow}>
        <Text style={styles.axisLabel}>00:00</Text>
        <Text style={styles.axisLabel}>
          {String(Math.floor(durationMs / 2000 / 60)).padStart(2, '0')}:
          {String(Math.floor((durationMs / 2000) % 60)).padStart(2, '0')}
        </Text>
        <Text style={styles.axisLabel}>
          {String(Math.floor(durationMs / 1000 / 60)).padStart(2, '0')}:
          {String(Math.floor((durationMs / 1000) % 60)).padStart(2, '0')}
        </Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  chartCard: {
    backgroundColor: APP_THEME.surface0,
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    borderRadius: 6,
    padding: 10,
    gap: 6,
  },
  emptyBox: {
    backgroundColor: APP_THEME.surface0,
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    borderRadius: 6,
    padding: 12,
    alignItems: 'center',
  },
  emptyText: {
    color: APP_THEME.textMuted,
    fontSize: 10,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  title: {
    color: APP_THEME.textMuted,
    fontSize: 8.5,
    fontWeight: '800',
    letterSpacing: 1,
  },
  legendRow: {
    flexDirection: 'row',
    gap: 10,
  },
  legendItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  legendDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  legendWeight: {
    backgroundColor: APP_THEME.beige,
  },
  legendFlow: {
    backgroundColor: APP_THEME.acidLime,
  },
  legendText: {
    color: APP_THEME.textMuted,
    fontSize: 8.5,
    fontWeight: '700',
  },
  plotArea: {
    height: 76,
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 2,
    paddingTop: 6,
    borderBottomWidth: 1,
    borderBottomColor: APP_THEME.edge,
  },
  barColumn: {
    flex: 1,
    height: '100%',
    justifyContent: 'flex-end',
  },
  barStack: {
    flex: 1,
    justifyContent: 'flex-end',
    position: 'relative',
  },
  weightBar: {
    width: '100%',
    backgroundColor: 'rgba(217, 203, 183, 0.38)',
    borderTopLeftRadius: 2,
    borderTopRightRadius: 2,
  },
  weightBarActive: {
    backgroundColor: APP_THEME.cobalt,
  },
  flowDot: {
    position: 'absolute',
    left: '25%',
    width: 4,
    height: 4,
    borderRadius: 2,
    backgroundColor: APP_THEME.acidLime,
  },
  axisRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
  },
  axisLabel: {
    color: APP_THEME.textMuted,
    fontSize: 8,
    fontFamily: 'Courier',
  },
});
