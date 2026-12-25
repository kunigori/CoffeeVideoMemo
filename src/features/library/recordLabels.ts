import type { BrewSession, ValueSource } from '../../domain/brewSession';

export function clockText(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return [Math.floor(seconds / 60), seconds % 60]
    .map(v => String(v).padStart(2, '0'))
    .join(':');
}

export function beanTitle(session: BrewSession) {
  const title = session.beans.displaySummary.trim();
  return !title || title.startsWith('未認識') ? '豆情報未登録' : title;
}

export function stageTitle(label: string): string {
  if (label.endsWith(' 後待機'))
    return stageTitle(label.slice(0, -4)) + ' 後待機';
  return label
    .replace('READY / 準備工程', '準備')
    .replace('BREW COMPLETE', '抽出完了')
    .replace(/^Tare.*$/i, 'ゼロ点設定')
    .replace(/^BLOOM.*$/i, '蒸らし（1投目）')
    .replace(/^POUR (\d+).*$/i, '$1投目')
    .replace(/^注湯 (\d+投目)$/, '$1');
}

export const sourceText: Record<ValueSource, string> = {
  measured: '実測',
  estimated: '推定',
  configured: '設定値',
  user_entered: '手入力',
  unknown: '取得方法不明',
};
