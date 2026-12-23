export const BEAN_BAG_FIELDS = [
  'productName',
  'roasterName',
  'country',
  'region',
  'farmOrProducer',
  'variety',
  'process',
  'roastLevel',
  'roastDate',
  'lotNumber',
  'altitude',
  'tastingNotes',
] as const;

export type BeanBagField = (typeof BEAN_BAG_FIELDS)[number];
export interface BeanBagFieldReading {
  readonly rawText: string;
  readonly value: string;
}
export type BeanBagFields = Partial<Record<BeanBagField, BeanBagFieldReading>>;
export interface BeanBagCorrection {
  readonly field: BeanBagField;
  readonly rawText: string;
  readonly correctedText: string;
}

const VOCABULARY = {
  country: [
    'Ethiopia',
    'Colombia',
    'Kenya',
    'Brazil',
    'Guatemala',
    'Costa Rica',
    'Panama',
    'Rwanda',
    'Indonesia',
    'エチオピア',
    'コロンビア',
    'ケニア',
    'ブラジル',
  ],
  region: [
    'Yirgacheffe',
    'Sidama',
    'Huila',
    'Nyeri',
    'イルガチェフェ',
    'シダマ',
  ],
  variety: [
    'Gesha',
    'Geisha',
    'Bourbon',
    'Caturra',
    'Catuai',
    'Typica',
    'Heirloom',
    'SL28',
    'SL34',
    'ゲイシャ',
    'ブルボン',
  ],
  process: [
    'Washed',
    'Natural',
    'Honey',
    'Anaerobic',
    'Carbonic Maceration',
    'Pulped Natural',
    'ウォッシュド',
    'ナチュラル',
    'ハニー',
  ],
  roastLevel: [
    'Light Roast',
    'Medium Roast',
    'Dark Roast',
    '浅煎り',
    '中煎り',
    '深煎り',
  ],
} as const;

const FIELD_LABELS: Record<string, BeanBagField | undefined> = {
  coffee: 'productName',
  product: 'productName',
  商品名: 'productName',
  roaster: 'roasterName',
  'roasted by': 'roasterName',
  ロースター: 'roasterName',
  country: 'country',
  生産国: 'country',
  region: 'region',
  地域: 'region',
  産地: 'region',
  farm: 'farmOrProducer',
  producer: 'farmOrProducer',
  農園: 'farmOrProducer',
  生産者: 'farmOrProducer',
  variety: 'variety',
  varietal: 'variety',
  品種: 'variety',
  process: 'process',
  processing: 'process',
  精製: 'process',
  roast: 'roastLevel',
  焙煎度: 'roastLevel',
  'roast date': 'roastDate',
  'roasted on': 'roastDate',
  焙煎日: 'roastDate',
  lot: 'lotNumber',
  'lot no': 'lotNumber',
  ロット: 'lotNumber',
  altitude: 'altitude',
  elevation: 'altitude',
  標高: 'altitude',
  'tasting notes': 'tastingNotes',
  'flavor notes': 'tastingNotes',
  フレーバー: 'tastingNotes',
};

function fieldForLabel(label: string): BeanBagField | undefined {
  const key = textKey(label);
  return Object.prototype.hasOwnProperty.call(FIELD_LABELS, key)
    ? FIELD_LABELS[key]
    : undefined;
}

function textKey(value: string): string {
  return value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

function ocrKey(value: string): string {
  return textKey(value)
    .replace(/0/g, 'o')
    .replace(/[1l]/g, 'i')
    .replace(/rn/g, 'm');
}

function isSingleEdit(a: string, b: string): boolean {
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (long.length - short.length > 1) {
    return false;
  }
  let index = 0;
  while (index < short.length && short[index] === long[index]) {
    index += 1;
  }
  return (
    short.slice(index + (short.length === long.length ? 1 : 0)) ===
    long.slice(index + 1)
  );
}

function normalizeRoastDate(input: string): string | null {
  const match = /^(\d{4})[./-](\d{1,2})[./-](\d{1,2})$/.exec(input);
  if (!match) {
    return null;
  }
  const iso = [
    match[1],
    match[2].padStart(2, '0'),
    match[3].padStart(2, '0'),
  ].join('-');
  const date = new Date(iso);
  return Number.isFinite(date.getTime()) && date.toISOString().startsWith(iso)
    ? iso
    : null;
}

export function readBeanBagFields(
  frames: readonly (readonly string[])[],
  corrections: readonly BeanBagCorrection[] = [],
): BeanBagFields {
  const votes = new Map<
    BeanBagField,
    Map<string, { reading: BeanBagFieldReading; frames: Set<number> }>
  >();
  frames.forEach((lines, index) => {
    let labelFromPreviousLine: BeanBagField | undefined;
    for (const line of lines) {
      const normalized = line.normalize('NFKC').trim();
      const labeled = /^([^:]+):\s*(.+)$/.exec(normalized);
      const labelKey = textKey(normalized.replace(/:$/, ''));
      const standaloneLabel =
        labelKey !== 'coffee' || normalized.endsWith(':')
          ? fieldForLabel(labelKey)
          : undefined;
      if (standaloneLabel) {
        labelFromPreviousLine = standaloneLabel;
        continue;
      }
      const explicit = labeled
        ? fieldForLabel(labeled[1])
        : labelFromPreviousLine;
      labelFromPreviousLine = undefined;
      const rawText = explicit && labeled ? labeled[2] : normalized;
      const vocabulary = Object.entries(VOCABULARY)
        .filter(([field]) => !explicit || explicit === field)
        .flatMap(([field, terms]) =>
          terms.map(value => ({ field: field as BeanBagField, value })),
        );
      const exact = vocabulary.filter(
        term => textKey(term.value) === textKey(rawText),
      );
      const visual = vocabulary.filter(
        term =>
          term.value.length >= 5 && ocrKey(term.value) === ocrKey(rawText),
      );
      const fuzzy = explicit
        ? vocabulary.filter(
            term =>
              term.value.length >= 6 &&
              isSingleEdit(textKey(term.value), textKey(rawText)),
          )
        : [];
      const candidates = exact.length ? exact : visual.length ? visual : fuzzy;
      const match = candidates.length === 1 ? candidates[0] : undefined;
      const learnedFields = new Set(
        corrections
          .filter(item => textKey(item.rawText) === textKey(rawText))
          .map(item => item.field),
      );
      const learnedField =
        learnedFields.size === 1 ? [...learnedFields][0] : undefined;
      const field =
        explicit ??
        match?.field ??
        learnedField ??
        (/^\d[\d,.\s]*\s*(?:m\.?a\.?s\.?l\.?|m)$/i.test(rawText)
          ? 'altitude'
          : undefined);
      if (!field) {
        continue;
      }
      const learned = new Set(
        corrections
          .filter(
            item =>
              item.field === field &&
              textKey(item.rawText) === textKey(rawText),
          )
          .map(item => item.correctedText),
      );
      const corrected =
        (learned.size === 1 ? [...learned][0] : undefined) ??
        match?.value ??
        rawText;
      const value =
        field === 'roastDate' ? normalizeRoastDate(corrected) : corrected;
      if (!value) {
        continue;
      }
      const fieldVotes = votes.get(field) ?? new Map();
      votes.set(field, fieldVotes);
      const key = textKey(value);
      const vote = fieldVotes.get(key) ?? {
        reading: { rawText, value },
        frames: new Set<number>(),
      };
      vote.frames.add(index);
      fieldVotes.set(key, vote);
    }
  });
  const fields: BeanBagFields = {};
  for (const [field, choices] of votes) {
    const [top, next] = [...choices.values()].sort(
      (a, b) => b.frames.size - a.frames.size,
    );
    if (top && (!next || top.frames.size > next.frames.size)) {
      fields[field] = top.reading;
    }
  }
  return fields;
}
