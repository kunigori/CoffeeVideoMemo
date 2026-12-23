import React from 'react';
import {
  FlatList,
  Image,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import type { BrewSession } from '../../../domain/brewSession';
import { APP_THEME } from '../../../shared/theme';

export function formatLibraryDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}/${pad(date.getMonth() + 1)}/${pad(
    date.getDate(),
  )} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

const CARD_WIDTH = 216;
const CARD_GAP = 8;

export function SessionCarousel({
  sessions,
  selectedId,
  onSelect,
}: {
  sessions: readonly BrewSession[];
  selectedId: string;
  onSelect: (sessionId: string) => void;
}): React.JSX.Element {
  const listRef = React.useRef<FlatList<BrewSession>>(null);
  const selectedIndex = sessions.findIndex(
    session => session.sessionId === selectedId,
  );

  React.useEffect(() => {
    if (selectedIndex >= 0) {
      listRef.current?.scrollToIndex({
        index: selectedIndex,
        viewPosition: 0.5,
        animated: false,
      });
    }
  }, [selectedIndex]);

  return (
    <FlatList
      ref={listRef}
      testID="session-carousel"
      horizontal
      data={sessions}
      keyExtractor={session => session.sessionId}
      extraData={selectedId}
      showsHorizontalScrollIndicator={false}
      style={styles.carousel}
      contentContainerStyle={styles.cards}
      getItemLayout={(_, index) => ({
        length: CARD_WIDTH,
        offset: (CARD_WIDTH + CARD_GAP) * index,
        index,
      })}
      renderItem={({ item }) => (
        <TouchableOpacity
          accessibilityRole="button"
          accessibilityState={{ selected: item.sessionId === selectedId }}
          accessibilityLabel={`${formatLibraryDate(item.recordedAtIso)} ${
            item.beans.displaySummary
          }`}
          style={[
            styles.card,
            item.sessionId === selectedId && styles.cardSelected,
          ]}
          onPress={() => onSelect(item.sessionId)}>
          {item.video.thumbnailPath ? (
            <Image
              source={{ uri: item.video.thumbnailPath }}
              style={styles.thumb}
            />
          ) : (
            <View style={styles.thumbPlaceholder}>
              <Text style={styles.playGlyph}>▶</Text>
            </View>
          )}
          <View style={styles.cardText}>
            <Text style={styles.cardName} numberOfLines={1}>
              {item.beans.displaySummary}
            </Text>
            <Text style={styles.date} numberOfLines={1}>
              {formatLibraryDate(item.recordedAtIso)}
            </Text>
          </View>
        </TouchableOpacity>
      )}
    />
  );
}

export function SessionOverview({
  session,
}: {
  session: BrewSession;
}): React.JSX.Element {
  const actual = session.actualSummary;
  const duration = actual
    ? actual.brewDurationMs.value
    : session.timing.brewDurationMs > 0
    ? session.timing.brewDurationMs
    : null;
  const seconds = duration === null ? null : Math.floor(duration / 1000);
  const measure = (value: number | null) =>
    value === null ? '—' : `${Math.round(value * 10) / 10} g`;

  const metrics = [
    [
      '粉量',
      measure(actual ? actual.doseGrams.value : session.recipe.doseGrams),
    ],
    [
      '総湯量',
      measure(
        actual
          ? actual.totalBrewWaterGrams.value
          : session.recipe.totalWaterGrams,
      ),
    ],
    [
      '抽出時間',
      seconds === null
        ? '—'
        : `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(
            2,
            '0',
          )}`,
    ],
  ];
  const snapshot = session.beanSnapshot;
  const needsReview =
    Boolean(snapshot?.rawOcrLines.length) &&
    snapshot?.bagRecognitionStage !== 'user_confirmed';
  const equipment = [
    session.equipment.mill.name,
    session.equipment.dripper.name,
  ].filter(name => name && name !== '未判定');

  return (
    <View style={styles.overview}>
      <Text style={styles.heading}>{session.beans.displaySummary}</Text>
      <Text style={styles.body}>
        {formatLibraryDate(session.recordedAtIso)}
      </Text>
      {needsReview ? <Text style={styles.review}>豆情報を要確認</Text> : null}
      <View style={styles.metrics}>
        {metrics.map(([label, value]) => (
          <View key={label} style={styles.metric}>
            <Text style={styles.body}>{label}</Text>
            <Text style={styles.value}>{value}</Text>
          </View>
        ))}
      </View>
      <Text style={styles.body}>
        器具　{equipment.length ? equipment.join(' / ') : '—'}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  carousel: { flexGrow: 0, flexShrink: 0 },
  cards: { gap: CARD_GAP, paddingVertical: 2 },
  card: {
    width: CARD_WIDTH,
    minHeight: 58,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    padding: 6,
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    borderRadius: 6,
    backgroundColor: APP_THEME.surface2,
  },
  cardSelected: {
    borderColor: APP_THEME.acidLime,
    backgroundColor: APP_THEME.surface1,
  },
  thumb: {
    width: 62,
    height: 38,
    borderRadius: 3,
    backgroundColor: APP_THEME.black,
  },
  thumbPlaceholder: {
    width: 62,
    height: 38,
    borderRadius: 3,
    backgroundColor: APP_THEME.black,
    alignItems: 'center',
    justifyContent: 'center',
  },
  playGlyph: { color: APP_THEME.beige, fontSize: 15 },
  cardText: { flex: 1, gap: 2 },
  cardName: { color: APP_THEME.ivory, fontSize: 15, fontWeight: '700' },
  date: { color: APP_THEME.textMuted, fontSize: 13 },
  overview: { gap: 8 },
  heading: { color: APP_THEME.ivory, fontSize: 22, fontWeight: '800' },
  body: { color: APP_THEME.beige, fontSize: 16 },
  review: { color: APP_THEME.acidLime, fontSize: 16, fontWeight: '700' },
  metrics: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  metric: {
    flexGrow: 1,
    flexBasis: 94,
    padding: 10,
    gap: 3,
    backgroundColor: APP_THEME.surface2,
    borderRadius: 6,
  },
  value: { color: APP_THEME.ivory, fontSize: 24, fontWeight: '700' },
});
