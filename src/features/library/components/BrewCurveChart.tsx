import React, { useMemo } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import type { BrewSession } from '../../../domain/brewSession';
import { createThemedStyles, Palette } from '../../../shared/theme';
import { clockText } from '../recordLabels';

export interface BrewCurveChartProps {
  session: BrewSession;
  highlightTimeMs?: number;
  durationMsOverride?: number | null;
}

// Keep the extrema of actual samples per display column. Empty intervals stay empty.
function plot(
  samples: readonly { t: number; value: number }[],
  duration: number,
) {
  const columns = new Map<number, { low: number; high: number }>();
  let peak = -Infinity;
  let low = 0,
    high = 0;
  for (const { t, value } of samples) {
    if (!Number.isFinite(value) || !Number.isFinite(t) || t < 0 || t > duration)
      continue;
    const index = Math.min(119, Math.floor((t / duration) * 120));
    const previous = columns.get(index);
    columns.set(index, {
      low: Math.min(previous?.low ?? value, value),
      high: Math.max(previous?.high ?? value, value),
    });
    peak = Math.max(peak, value);
    low = Math.min(low, value);
    high = Math.max(high, value);
  }
  if (high === low) high = 1;
  return { low, high, peak, columns: Array.from(columns) };
}

export function BrewCurveChart({
  session,
  highlightTimeMs,
  durationMsOverride,
}: BrewCurveChartProps) {
  const styles = useStyles();
  const duration = Math.max(
    1000,
    durationMsOverride || session.video.durationMs,
  );
  const tracks = useMemo(
    () => [
      {
        name: '重量 (g)',
        flow: false,
        ...plot(
          session.weightSamples.map(s => ({ t: s.t, value: s.g })),
          duration,
        ),
      },
      {
        name: '流速 (g/s)',
        flow: true,
        ...plot(
          session.flowSamples.map(s => ({ t: s.t, value: s.r })),
          duration,
        ),
      },
    ],
    [session.weightSamples, session.flowSamples, duration],
  );
  if (!tracks.some(t => t.columns.length))
    return <Text style={styles.tick}>重量・流速の記録がありません</Text>;
  return (
    <View style={styles.group}>
      {tracks.map(({ name, flow, low, high, peak, columns }) => {
        const percent = (v: number) => (100 * (v - low)) / (high - low);
        return (
          <View key={name}>
            <Text style={[styles.title, flow ? styles.flow : styles.weight]}>
              {name}
              {!columns.length ? '　未記録' : '　最大 ' + peak.toFixed(1)}
            </Text>
            {!!columns.length && (
              <View style={styles.row}>
                <View style={styles.scale}>
                  {[high, (low + high) / 2, low].map(v => (
                    <Text
                      adjustsFontSizeToFit
                      numberOfLines={1}
                      key={v}
                      style={styles.tick}>
                      {Number(v.toPrecision(4))}
                    </Text>
                  ))}
                </View>
                <View style={styles.plot}>
                  {[0, 50, 100].map(p => (
                    <View key={p} style={[styles.grid, { bottom: `${p}%` }]} />
                  ))}
                  {columns.map(([i, range]) => (
                    <View
                      key={i}
                      style={[
                        styles.sample,
                        flow ? styles.flowLine : styles.weightLine,
                        {
                          left: `${(i / 120) * 100}%`,
                          bottom: `${percent(range.low)}%`,
                          height: `${
                            percent(range.high) - percent(range.low)
                          }%`,
                        },
                      ]}
                    />
                  ))}
                  {highlightTimeMs !== undefined && (
                    <View
                      style={[
                        styles.cursor,
                        {
                          left: `${Math.max(
                            0,
                            Math.min(100, (highlightTimeMs / duration) * 100),
                          )}%`,
                        },
                      ]}
                    />
                  )}
                </View>
              </View>
            )}
          </View>
        );
      })}
      <View style={styles.axis}>
        {[0, duration / 2, duration].map(v => (
          <Text style={styles.tick} key={v}>
            {clockText(v)}
          </Text>
        ))}
      </View>
    </View>
  );
}
const useStyles = createThemedStyles((c: Palette) =>
  StyleSheet.create({
    group: { gap: 8 },
    title: { fontSize: 14, fontWeight: '700' },
    flow: { color: c.acidLime },
    weight: { color: c.cobaltLight },
    row: { flexDirection: 'row', alignItems: 'center' },
    scale: {
      width: 52,
      height: 88,
      justifyContent: 'space-between',
      alignItems: 'flex-end',
      paddingRight: 8,
    },
    plot: { flex: 1, height: 72, marginRight: 2 },
    grid: {
      position: 'absolute',
      height: 1,
      width: '100%',
      backgroundColor: c.edge,
    },
    sample: { position: 'absolute', width: '0.85%', minHeight: 2 },
    weightLine: { backgroundColor: c.cobaltLight },
    flowLine: { backgroundColor: c.acidLime },
    cursor: {
      position: 'absolute',
      top: -4,
      bottom: -4,
      width: 2,
      backgroundColor: c.ivory,
    },
    axis: {
      marginLeft: 52,
      flexDirection: 'row',
      justifyContent: 'space-between',
    },
    tick: { fontSize: 12, fontVariant: ['tabular-nums'], color: c.textMuted },
  }),
);
