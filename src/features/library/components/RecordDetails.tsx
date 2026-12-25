import React from 'react';
import {
  Alert,
  Modal,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
  useWindowDimensions,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { BrewSession } from '../../../domain/brewSession';
import { getProcessEventJapaneseLabel } from '../../../domain/brewVideoEdits';
import { createThemedStyles } from '../../../shared/theme';
import { clockText, sourceText, stageTitle } from '../recordLabels';
import { LibraryDisclosure } from './LibraryDisclosure';
import { SessionOverview } from './LibrarySessionOverview';
import { BrewCurveChart } from './BrewCurveChart';

const sections = {
  beans: '豆情報',
  recipe: 'レシピ・器具',
  pours: '注湯記録',
  process: '抽出工程',
  measurements: 'その他の計測情報',
  memo: 'メモ',
};
export type EditSection = keyof typeof sections;

export function EditSheet({
  section,
  children,
  onCancel,
  notice,
}: React.PropsWithChildren<{
  section: EditSection;
  onCancel: () => void;
  notice: string | null;
}>) {
  const s = useStyles();
  const insets = useSafeAreaInsets();
  return (
    <Modal
      visible
      animationType="slide"
      onRequestClose={onCancel}
      presentationStyle="fullScreen">
      <View
        style={[
          s.sheet,
          {
            paddingTop: insets.top,
            paddingBottom: insets.bottom,
            paddingLeft: 16 + (insets.left ?? 0),
            paddingRight: 16 + (insets.right ?? 0),
          },
        ]}>
        <View style={s.row}>
          <Text accessibilityRole="header" style={s.title}>
            {sections[section]}を編集
          </Text>
          <TouchableOpacity
            accessibilityRole="button"
            accessibilityLabel="キャンセル"
            onPress={onCancel}
            style={s.action}>
            <Text style={s.link}>キャンセル</Text>
          </TouchableOpacity>
        </View>
        {notice && (
          <Text style={s.link} accessibilityLiveRegion="polite">
            {notice}
          </Text>
        )}
        <ScrollView
          automaticallyAdjustKeyboardInsets
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={s.sheetBody}>
          {children}
        </ScrollView>
      </View>
    </Modal>
  );
}

interface Props {
  session: BrewSession;
  position: number;
  duration: number;
  carousel: React.ReactNode;
  onEdit: (section: EditSection) => void;
  onPlay: (ms: number) => void;
  onSeek: (ms: number) => void;
  onDelete?: () => void;
  recipeSummary: string;
}
export function PlaybackSteps({
  position,
  onSeek,
}: Pick<Props, 'position' | 'onSeek'>) {
  const s = useStyles();
  return (
    <View style={s.steps}>
      {[-5, -1, 1, 5].map(delta => (
        <TouchableOpacity
          key={delta}
          accessibilityRole="button"
          accessibilityLabel={
            '再生位置を' +
            Math.abs(delta) +
            '秒' +
            (delta < 0 ? '戻す' : '進める')
          }
          style={s.step}
          onPress={() => onSeek(position + delta * 1000)}>
          <Text style={s.link}>
            {delta > 0 ? '＋' : '−'}
            {Math.abs(delta)}秒
          </Text>
        </TouchableOpacity>
      ))}
    </View>
  );
}

export function RecordDetails({
  session,
  position,
  duration,
  carousel,
  onEdit,
  onPlay,
  onSeek,
  onDelete,
  recipeSummary,
}: Props) {
  const s = useStyles();
  const { fontScale } = useWindowDimensions();
  const { actualSummary: a, equipment, video, memo, recipe, beans } = session;
  const events = (session.processEvents ?? [])
    .filter(e => !e.deletedByUser)
    .sort((l, r) => l.startMs - r.startMs);
  const title = (section: EditSection) => (
    <View style={s.row}>
      <Text accessibilityRole="header" style={s.title}>
        {sections[section]}
      </Text>
      <TouchableOpacity
        accessibilityRole="button"
        accessibilityLabel={sections[section] + 'を編集'}
        style={s.action}
        onPress={() => onEdit(section)}>
        <Text style={s.link}>編集</Text>
      </TouchableOpacity>
    </View>
  );
  const item = (
    label: string,
    value: string | number | null | undefined,
    unit = '',
  ) => (
    <View style={s.pair}>
      <Text style={s.key}>{label}</Text>
      <Text style={s.body}>
        {value == null || value === '' || value === '未判定'
          ? '未記録'
          : String(value) + unit}
      </Text>
    </View>
  );
  const menu = () =>
    Alert.alert('抽出記録', undefined, [
      {
        text: 'レシピ要約',
        onPress: () => Alert.alert('レシピ要約', recipeSummary),
      },
      ...(onDelete
        ? [
            {
              text: '記録を削除',
              style: 'destructive' as const,
              onPress: onDelete,
            },
          ]
        : []),
      { text: 'キャンセル', style: 'cancel' },
    ]);
  const tableRow = (id: string, values: string[], header = false) => (
    <View key={id} style={s.tableRow}>
      {values.map((v, i) => (
        <Text
          key={i}
          style={[s.cell, i === 0 ? s.first : s.numeric, header && s.key]}>
          {v}
        </Text>
      ))}
    </View>
  );
  const tableWidth = Math.max(280, 290 * fontScale);
  const info = [
    beans.country,
    beans.region,
    beans.variety,
    beans.process,
    beans.roastLevel,
  ].filter(
    v =>
      v &&
      v !== 'UNKNOWN' &&
      !v.startsWith('未') &&
      !beans.displaySummary.includes(v),
  );
  return (
    <>
      <View style={s.group}>
        <View style={s.row}>
          <Text accessibilityRole="header" style={s.title}>
            抽出記録
          </Text>
          <TouchableOpacity
            accessibilityRole="button"
            accessibilityLabel="記録のその他の操作"
            style={s.action}
            onPress={menu}>
            <Text style={s.more}>•••</Text>
          </TouchableOpacity>
        </View>
        {carousel}
        <View style={s.row}>
          <Text style={s.secondary}>
            {info.join(' ・ ') ||
              (session.beanSnapshot?.rawOcrLines.length &&
              session.beanSnapshot.bagRecognitionStage !== 'user_confirmed'
                ? '読み取り内容を確認してください'
                : '')}
          </Text>
          <TouchableOpacity
            accessibilityRole="button"
            accessibilityLabel="豆情報を編集"
            style={s.action}
            onPress={() => onEdit('beans')}>
            <Text style={s.link}>豆情報を編集</Text>
          </TouchableOpacity>
        </View>
        <Text style={[s.title, s.summaryTitle]} accessibilityRole="header">
          抽出サマリー
        </Text>
        <SessionOverview session={session} summaryOnly />
        <TouchableOpacity
          accessibilityRole="button"
          accessibilityLabel="映像を見る"
          style={s.play}
          onPress={() => onPlay(position)}>
          <Text style={s.link}>▶　映像を見る　{clockText(position)}</Text>
        </TouchableOpacity>
      </View>
      <View style={s.group}>
        {title('recipe')}
        {item(
          '粉と湯の比率',
          recipe.doseGrams && recipe.totalWaterGrams ? recipe.ratioLabel : null,
        )}
        {item('湯温', recipe.waterTempC, ' ℃')}
        {item('ドリッパー', equipment.dripper.name)}
        {item('グラインダー', equipment.mill.name)}
        {equipment.scale.model ? item('スケール', equipment.scale.model) : null}
      </View>
      <View style={s.group}>
        <View style={s.row}>
          <Text style={s.title} accessibilityRole="header">
            抽出グラフ
          </Text>
          <TouchableOpacity
            style={s.action}
            accessibilityRole="button"
            accessibilityLabel="現在位置から映像を見る"
            onPress={() => onPlay(position)}>
            <Text style={s.link}>▶ {clockText(position)}</Text>
          </TouchableOpacity>
        </View>
        <BrewCurveChart
          session={session}
          highlightTimeMs={position}
          durationMsOverride={duration}
        />
        <PlaybackSteps position={position} onSeek={onSeek} />
      </View>
      <View style={s.group}>
        {title('pours')}
        {session.pourEvents.length ? (
          <ScrollView horizontal contentContainerStyle={s.tableContainer}>
            <View style={[s.tableContainer, { minWidth: tableWidth }]}>
              {tableRow('head', ['工程', '開始', '終了', '注湯量'], true)}
              {session.pourEvents.map(p =>
                tableRow(String(p.pourIndex), [
                  stageTitle(p.label) || p.pourIndex + '投目',
                  clockText(p.startMs),
                  p.endMs == null ? '未記録' : clockText(p.endMs),
                  p.pouredGrams == null ? '未記録' : p.pouredGrams + ' g',
                ]),
              )}
            </View>
          </ScrollView>
        ) : (
          <Text style={s.key}>注湯の記録はありません</Text>
        )}
      </View>
      <LibraryDisclosure
        title="抽出工程"
        summary={events.length ? events.length + '件' : '未記録'}>
        <TouchableOpacity
          style={s.action}
          accessibilityRole="button"
          accessibilityLabel="抽出工程を編集"
          onPress={() => onEdit('process')}>
          <Text style={s.link}>抽出工程を編集</Text>
        </TouchableOpacity>
        {events.map(e => (
          <TouchableOpacity
            key={e.eventId}
            accessibilityRole="button"
            accessibilityLabel={
              clockText(e.startMs) +
              ' ' +
              stageTitle(
                getProcessEventJapaneseLabel(e.eventType, e.pourIndex),
              ) +
              'の映像を見る'
            }
            accessibilityHint="この工程から映像を見る"
            style={s.row}
            onPress={() => onPlay(e.startMs)}>
            <Text style={s.time}>{clockText(e.startMs)}</Text>
            <View style={s.event}>
              <Text style={s.body}>
                {stageTitle(
                  getProcessEventJapaneseLabel(e.eventType, e.pourIndex),
                )}
              </Text>
              <Text style={s.key}>
                {[
                  sourceText[e.source],
                  e.endMs == null || clockText(e.endMs) === clockText(e.startMs)
                    ? null
                    : clockText(e.endMs) + 'まで',
                  e.metrics.deltaWeightGrams == null
                    ? null
                    : e.metrics.deltaWeightGrams + ' g',
                ]
                  .filter(Boolean)
                  .join(' ・ ')}
              </Text>
            </View>
            <Text style={s.link}>▶</Text>
          </TouchableOpacity>
        ))}
      </LibraryDisclosure>
      <LibraryDisclosure title="その他の計測情報">
        <TouchableOpacity
          accessibilityRole="button"
          style={s.action}
          accessibilityLabel="計測情報を編集"
          onPress={() => onEdit('measurements')}>
          <Text style={s.link}>計測情報を編集</Text>
        </TouchableOpacity>
        {item('豆の重量', a?.beanWeightGrams?.value, ' g')}
        {item('粉の重量', a?.groundsWeightGrams?.value, ' g')}
        {item('ロス', a?.grindLossGrams?.value, ' g')}
        {item('挽き目', a?.grindSetting?.value)}
        {item('抽出方式', a?.brewMethod?.value)}
        {item('フィルター', a?.filterType?.value)}
        {item('水質', a?.waterProfile?.value)}
        {item('リンス', a?.rinseWaterGrams.value, ' g')}
        {item('抽出液', a?.beverageWeightGrams?.value, ' g')}
        {item('TDS', a?.tdsPercent?.value, ' %')}
        {item('抽出率', a?.extractionYieldPercent?.value, ' %')}
      </LibraryDisclosure>
      <View style={s.group}>
        {title('memo')}
        {memo.rating != null && (
          <Text style={s.body}>評価　{memo.rating} / 5</Text>
        )}
        {memo.tastingNotes ? (
          <Text style={s.body}>{memo.tastingNotes}</Text>
        ) : null}
        {memo.brewNotes ? <Text style={s.body}>{memo.brewNotes}</Text> : null}
        {!memo.tastingNotes && !memo.brewNotes && (
          <Text style={s.key}>メモはありません</Text>
        )}
      </View>
      <LibraryDisclosure title="撮影情報">
        {item(
          '映像の長さ',
          video.durationMs > 0 ? clockText(video.durationMs) : null,
        )}
        {item(
          '解像度',
          video.width && video.height
            ? video.width + ' × ' + video.height
            : null,
        )}
        {item('フレームレート', video.fps || null, ' fps')}
        {video.measuredAvgFps != null && (
          <Text style={s.body}>実測 {video.measuredAvgFps.toFixed(1)}fps</Text>
        )}
      </LibraryDisclosure>
    </>
  );
}
const useStyles = createThemedStyles(c =>
  StyleSheet.create({
    sheet: { flex: 1, backgroundColor: c.black },
    sheetBody: { paddingBottom: 24 },
    group: { gap: 6 },
    row: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 44 },
    summaryTitle: { flex: 0 },
    title: { fontSize: 18, fontWeight: '700', color: c.ivory, flex: 1 },
    action: {
      minWidth: 44,
      minHeight: 44,
      justifyContent: 'center',
      alignItems: 'center',
      alignSelf: 'flex-end',
    },
    link: { color: c.cobaltLight, fontSize: 15, fontWeight: '700' },
    more: { fontSize: 19, color: c.ivory, letterSpacing: 2 },
    secondary: { fontSize: 13, color: c.textMuted, flex: 1 },
    key: { fontSize: 13, color: c.textMuted },
    body: { fontSize: 15, color: c.ivory, flexShrink: 1 },
    pair: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      gap: 16,
      paddingVertical: 3,
    },
    play: { minHeight: 44, justifyContent: 'center', alignSelf: 'flex-start' },
    steps: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
    step: {
      flexGrow: 1,
      minWidth: 48,
      minHeight: 44,
      backgroundColor: c.surface2,
      borderRadius: 10,
      justifyContent: 'center',
      alignItems: 'center',
    },
    tableContainer: { flexGrow: 1 },
    tableRow: { flexDirection: 'row', alignItems: 'center', minHeight: 36 },
    cell: { color: c.ivory, fontSize: 14, fontVariant: ['tabular-nums'] },
    first: { flex: 1.5 },
    numeric: { flex: 1, textAlign: 'right' },
    event: { flex: 1, gap: 2 },
    time: { fontSize: 15, fontVariant: ['tabular-nums'], color: c.textMuted },
  }),
);
