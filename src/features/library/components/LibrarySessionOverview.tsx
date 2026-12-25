import { beanTitle, clockText } from '../recordLabels';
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
import { createThemedStyles, Palette } from '../../../shared/theme';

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
  const styles = useStyles();
  const [width, setWidth] = React.useState(0);
  const listRef = React.useRef<FlatList<BrewSession>>(null);
  const selectedIndex = sessions.findIndex(
    session => session.sessionId === selectedId,
  );

  React.useEffect(() => {
    if (selectedIndex >= 0) {
      listRef.current?.scrollToIndex({
        index: selectedIndex,
        viewPosition: 0,
        animated: false,
      });
    }
  }, [selectedIndex, width]);

  return (
    <FlatList
      ref={listRef}
      testID="session-carousel"
      horizontal
      onLayout={e => setWidth(e.nativeEvent.layout.width)}
      snapToInterval={CARD_WIDTH + CARD_GAP}
      decelerationRate="fast"
      onMomentumScrollEnd={e => {
        const index = Math.round(
          e.nativeEvent.contentOffset.x / (CARD_WIDTH + CARD_GAP),
        );
        const next = sessions[index];
        if (next && next.sessionId !== selectedId) onSelect(next.sessionId);
      }}
      data={sessions}
      keyExtractor={session => session.sessionId}
      extraData={selectedId}
      showsHorizontalScrollIndicator={false}
      style={styles.carousel}
      contentContainerStyle={[
        styles.cards,
        { paddingHorizontal: Math.max(0, (width - CARD_WIDTH) / 2) },
      ]}
      getItemLayout={(_, index) => ({
        length: CARD_WIDTH,
        offset: (CARD_WIDTH + CARD_GAP) * index,
        index,
      })}
      renderItem={({ item }) => (
        <TouchableOpacity
          accessibilityRole="button"
          accessibilityState={{ selected: item.sessionId === selectedId }}
          accessibilityLabel={`${formatLibraryDate(
            item.recordedAtIso,
          )} ${beanTitle(item)}`}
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
            <Text
              maxFontSizeMultiplier={1.5}
              style={styles.cardName}
              numberOfLines={2}>
              {beanTitle(item)}
            </Text>
            <Text
              maxFontSizeMultiplier={1.5}
              style={styles.date}
              numberOfLines={1}>
              {formatLibraryDate(item.recordedAtIso)}
            </Text>
          </View>
        </TouchableOpacity>
      )}
    />
  );
}

export function SessionOverview({
  onReview,
  summaryOnly = false,
  session,
}: {
  summaryOnly?: boolean;
  onReview?: () => void;
  session: BrewSession;
}): React.JSX.Element {
  const styles = useStyles();
  const actual = session.actualSummary;
  const duration = actual
    ? actual.brewDurationMs.value
    : session.timing.brewDurationMs > 0
    ? session.timing.brewDurationMs
    : null;
  const measure = (value: number | null) =>
    value === null ? '未記録' : `${Math.round(value * 10) / 10} g`;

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
    ['抽出時間', duration === null ? '未記録' : clockText(duration)],
  ];
  const snapshot = session.beanSnapshot;
  const needsReview =
    Boolean(snapshot?.rawOcrLines.length) &&
    snapshot?.bagRecognitionStage !== 'user_confirmed';
  const missing =
    !needsReview &&
    session.beans.status === 'unrecognized' &&
    snapshot?.bagRecognitionStage !== 'user_confirmed';
  const equipment = [
    session.equipment.mill.name,
    session.equipment.dripper.name,
  ].filter(name => name && name !== '未判定');

  return (
    <View style={styles.overview}>
      {(needsReview || missing) && onReview ? (
        <TouchableOpacity
          style={styles.reviewBtn}
          accessibilityRole="button"
          onPress={onReview}>
          <Text style={styles.review}>
            {missing ? '豆情報を入力する ›' : '豆情報を確認する ›'}
          </Text>
        </TouchableOpacity>
      ) : null}
      <View style={styles.metrics}>
        {metrics.map(([label, value]) => (
          <View key={label} style={styles.metric}>
            <Text style={styles.date}>{label}</Text>
            <Text
              adjustsFontSizeToFit
              minimumFontScale={0.65}
              numberOfLines={1}
              style={styles.value}>
              {value}
            </Text>
          </View>
        ))}
      </View>
      {!summaryOnly && (
        <Text style={styles.body}>
          器具　{equipment.length ? equipment.join(' / ') : '未記録'}
        </Text>
      )}
    </View>
  );
}

const makeStyles = (APP_THEME: Palette) =>
  StyleSheet.create({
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
      borderRadius: 10,
      backgroundColor: APP_THEME.surface2,
    },
    cardSelected: {
      borderColor: APP_THEME.cobaltLight,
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
    body: { color: APP_THEME.beige, fontSize: 17 },
    reviewBtn: { minHeight: 44, justifyContent: 'center' },
    review: { color: APP_THEME.cobaltLight, fontSize: 17, fontWeight: '700' },
    metrics: { flexDirection: 'row', gap: 8 },
    metric: {
      flex: 1,
      paddingHorizontal: 8,
      paddingVertical: 12,
      gap: 4,
      backgroundColor: APP_THEME.surface2,
      borderRadius: 10,
    },
    value: {
      color: APP_THEME.ivory,
      fontSize: 22,
      fontWeight: '700',
      fontVariant: ['tabular-nums'],
    },
  });

const useStyles = createThemedStyles(makeStyles);
