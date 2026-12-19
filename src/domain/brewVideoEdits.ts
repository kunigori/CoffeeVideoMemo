import {
  BrewProcessEventType,
  BrewSession,
  formatNullableMetric,
} from './brewSession';

/**
 * 24種工程タイムラインに基づく非破壊チャプター・ハイライト切り抜き・レシピ要約生成（Phase E）
 *
 * - 原本動画 (video.mp4 / ph:// / content://) は一切改変しない。
 * - 実測・ユーザー入力値のみを用いてレシピ要約を生成し、未取得値は既定値で捏造しない。
 */

export interface BrewVideoChapter {
  readonly id: string;
  readonly eventType: BrewProcessEventType;
  readonly label: string;
  readonly category: 'prep' | 'extraction' | 'finish';
  readonly startMs: number;
  readonly endMs: number | null;
  readonly deltaWeightGrams: number | null;
}

export interface HighlightClipSegment {
  readonly startMs: number;
  readonly endMs: number;
  readonly label: string;
}

const PROCESS_EVENT_JA_LABELS: Record<BrewProcessEventType, string> = {
  weigh_beans: '豆の計量',
  adjust_grind_setting: '挽き目調整',
  grinding: 'グラインド',
  weigh_grounds: '粉の計量',
  heat_water: '湯沸かし',
  set_filter: 'ペーパーセット',
  paper_rinse: 'リンス',
  discard_rinse_water: 'リンス水廃棄',
  add_grounds: '粉の投入',
  level_grounds: '粉ならし',
  tare: 'Tare (0g)',
  bloom_pour: '蒸らし (1投目)',
  bloom_wait: '蒸らし待機',
  brew_pour: '注湯',
  brew_wait: '注湯間待機',
  agitation: '攪拌・スワリング',
  immersion: '浸漬',
  release_valve: '弁開放',
  drawdown: '落ち切り',
  remove_dripper: 'ドリッパー取外し',
  weigh_beverage: '抽出液計量',
  serve: 'サーブ',
  tasting: 'テイスティング',
  unknown: '工程',
};

export function getProcessEventJapaneseLabel(
  eventType: BrewProcessEventType,
  pourIndex?: number | null,
): string {
  if (eventType === 'bloom_pour') {
    return '蒸らし (1投目)';
  }
  if (eventType === 'brew_pour' && pourIndex && pourIndex >= 1) {
    return `注湯 ${pourIndex}投目`;
  }
  return PROCESS_EVENT_JA_LABELS[eventType] ?? '工程';
}

function classifyChapterCategory(
  eventType: BrewProcessEventType,
): 'prep' | 'extraction' | 'finish' {
  switch (eventType) {
    case 'weigh_beans':
    case 'adjust_grind_setting':
    case 'grinding':
    case 'weigh_grounds':
    case 'heat_water':
    case 'set_filter':
    case 'paper_rinse':
    case 'discard_rinse_water':
    case 'add_grounds':
    case 'level_grounds':
    case 'tare':
      return 'prep';
    case 'drawdown':
    case 'remove_dripper':
    case 'weigh_beverage':
    case 'serve':
    case 'tasting':
      return 'finish';
    default:
      return 'extraction';
  }
}

/**
 * BrewSession の 24種工程イベント（または旧 pourEvents）から
 * MEDIA 再生ジャンプ用のチャプター一覧を生成する。
 */
export function buildProcessChapters(
  session: BrewSession,
): readonly BrewVideoChapter[] {
  const activeProcess = (session.processEvents ?? []).filter(
    ev => !ev.deletedByUser,
  );

  if (activeProcess.length > 0) {
    return [...activeProcess]
      .sort((a, b) => a.startMs - b.startMs)
      .map(ev => ({
        id: ev.eventId,
        eventType: ev.eventType,
        label: getProcessEventJapaneseLabel(ev.eventType, ev.pourIndex),
        category: classifyChapterCategory(ev.eventType),
        startMs: ev.startMs,
        endMs: ev.endMs,
        deltaWeightGrams: ev.metrics.deltaWeightGrams ?? null,
      }));
  }

  return session.pourEvents.map(ev => ({
    id: `pour_${ev.pourIndex}_${ev.startMs}`,
    eventType:
      ev.pourIndex === 1 && session.pourEvents.length >= 2
        ? 'bloom_pour'
        : 'brew_pour',
    label: ev.label,
    category: 'extraction' as const,
    startMs: ev.startMs,
    endMs: ev.endMs,
    deltaWeightGrams: ev.pouredGrams,
  }));
}

/**
 * 準備・待機・抽出後の長い無操作区間をスキップし、見どころ（グラインド・リンス・各注湯・弁開放・落ち切り）
 * のみを繋ぐ非破壊ハイライト区間配列を生成する。
 */
export function buildHighlightClipSegments(
  session: BrewSession,
  paddingMs: number = 1000,
): readonly HighlightClipSegment[] {
  const maxMs = Math.max(0, session.video.durationMs);
  if (maxMs <= 0) {
    return [];
  }

  const highlightTypes = new Set<BrewProcessEventType>([
    'grinding',
    'paper_rinse',
    'bloom_pour',
    'brew_pour',
    'agitation',
    'release_valve',
    'remove_dripper',
  ]);

  const chapters = buildProcessChapters(session).filter(ch =>
    highlightTypes.has(ch.eventType),
  );
  if (chapters.length === 0) {
    return [{ startMs: 0, endMs: maxMs, label: 'FULL VIDEO' }];
  }

  const rawSegments: HighlightClipSegment[] = chapters.map(ch => {
    const startMs = Math.max(0, ch.startMs - paddingMs);
    const baseEnd = ch.endMs !== null && ch.endMs > ch.startMs
      ? ch.endMs
      : ch.startMs + 4000;
    const endMs = Math.min(maxMs, baseEnd + paddingMs);
    return { startMs, endMs, label: ch.label };
  });

  // 重複・近接する区間（2秒以内）を統合して自然なハイライト繋ぎにする
  const merged: HighlightClipSegment[] = [];
  for (const seg of rawSegments) {
    const last = merged[merged.length - 1];
    if (last && seg.startMs <= last.endMs + 2000) {
      merged[merged.length - 1] = {
        startMs: last.startMs,
        endMs: Math.max(last.endMs, seg.endMs),
        label: `${last.label} → ${seg.label}`,
      };
    } else {
      merged.push(seg);
    }
  }
  return merged;
}

/**
 * ハイライト再生（不要区間スキップ）時に、現在位置がハイライト外なら次のハイライト開始位置を返す。
 */
export function resolveNextHighlightSeekMs(
  currentMs: number,
  segments: readonly HighlightClipSegment[],
): number | null {
  if (segments.length === 0) {
    return null;
  }
  for (const seg of segments) {
    if (currentMs >= seg.startMs && currentMs <= seg.endMs) {
      return null;
    }
    if (currentMs < seg.startMs) {
      return seg.startMs;
    }
  }
  return null;
}

function formatMmSs(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const mm = String(Math.floor(sec / 60)).padStart(2, '0');
  const ss = String(sec % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

/**
 * 確定・実測データから共有可能なレシピ要約テキストを自動生成する。
 * 未取得の粉量・水温・湯量は `--` と表記し、既定値（15g / 92℃）で捏造しない。
 */
export function generateRecipeSummaryText(session: BrewSession): string {
  const doseText = formatNullableMetric(session.recipe.doseGrams, 'g', 1);
  const waterText = formatNullableMetric(session.recipe.totalWaterGrams, 'g', 0);
  const tempText = formatNullableMetric(session.recipe.waterTempC, '℃', 0);
  const brewTimeText =
    session.timing.brewDurationMs > 0
      ? formatMmSs(session.timing.brewDurationMs)
      : '--:--';

  const lines: string[] = [
    `${session.beans.displaySummary}`,
    `粉 ${doseText} / 湯 ${waterText} (${session.recipe.ratioLabel}) / 湯温 ${tempText} / 抽出 ${brewTimeText}`,
    `器具: ${session.equipment.dripper.name} / ${session.equipment.mill.name}`,
  ];

  if (session.timing.grindDurationMs && session.timing.grindDurationMs > 0) {
    lines.push(`グラインド時間: ${formatMmSs(session.timing.grindDurationMs)}`);
  }
  if (session.actualSummary?.rinseWaterGrams.value) {
    lines.push(
      `リンス水量: ${session.actualSummary.rinseWaterGrams.value.toFixed(0)}g（抽出湯量から除外済）`,
    );
  }
  if (session.pourEvents.length > 0) {
    const pourSummary = session.pourEvents
      .map(ev => {
        const gText =
          typeof ev.pouredGrams === 'number' && Number.isFinite(ev.pouredGrams)
            ? `+${ev.pouredGrams.toFixed(0)}g`
            : '+--g';
        return `#${ev.pourIndex} ${formatMmSs(ev.startMs)} (${gText})`;
      })
      .join(' / ');
    lines.push(`注湯: ${pourSummary}`);
  }
  return lines.join('\n');
}

/**
 * オフライン動画書き出し合成（exportComposedVideo）が現在のOSで実装済みかを判定する。
 * Android は Media3 Transformer 実装まで未対応として UI で誤表示しない（AGENTS.md §2 / LAUNCH_STATUS.md）。
 */
export function isVideoExportSupportedOnPlatform(platformOs: string): boolean {
  return platformOs === 'ios';
}
