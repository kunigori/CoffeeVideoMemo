import coffeesData from '../../coffee-master/coffees.json';
import countriesData from '../../coffee-master/countries.json';
import idRedirectsData from '../../coffee-master/id_redirects.json';
import metadataData from '../../coffee-master/metadata.json';
import originSearchAliasesData from '../../coffee-master/origin_search_aliases.json';
import originsData from '../../coffee-master/origins.json';
import roasterLocationsData from '../../coffee-master/roaster_locations.json';
import roastersData from '../../coffee-master/roasters.json';

export type MasterLocationPrecision =
  | 'exact'
  | 'approximate'
  | 'locality'
  | 'region'
  | 'country'
  | 'unknown';

export type ResolvedGeoPrecision = Exclude<MasterLocationPrecision, 'unknown'>;

export interface GeoLocationInfo {
  readonly country: string;
  readonly region: string;
  readonly latitude: number;
  readonly longitude: number;
  readonly precision: ResolvedGeoPrecision;
}

export interface MasterProjectedBeanEntry {
  readonly id: string;
  readonly roasterId?: string;
  readonly roasterLocationId?: string;
  readonly roasterLocationName?: string;
  readonly roaster: string;
  readonly roasterAliases: readonly string[];
  readonly roasterLocation?: GeoLocationInfo;
  readonly farmId?: string;
  readonly name: string;
  readonly country: string;
  readonly countryAliases: readonly string[];
  readonly region?: string;
  readonly farmOrProducer: string;
  readonly producerAliases: readonly string[];
  readonly farmLocation?: GeoLocationInfo;
  readonly variety?: string;
  readonly process?: string;
  readonly roastLevel?: string;
  readonly displaySummary: string;
}

export interface MasterLocation {
  readonly latitude: number | null;
  readonly longitude: number | null;
  readonly precision: MasterLocationPrecision;
  readonly sourceUrl: string | null;
  readonly verifiedAt: string | null;
}

export interface RoasterExternalIds {
  readonly wikidata: string | null;
  readonly openstreetmap: string | null;
}

export interface OriginExternalIds {
  readonly geonames: string | null;
  readonly wikidata: string | null;
  readonly openstreetmap: string | null;
}

export interface CountryRecord {
  readonly code: string;
  readonly name: string;
  readonly nameJa: string;
  readonly aliases: readonly string[];
  readonly isCoffeeProducer: boolean;
  readonly location: MasterLocation;
  readonly externalIds: {
    readonly geonames: string | null;
    readonly wikidata: string | null;
  };
}

export interface RoasterRecord {
  readonly id: string;
  readonly name: string;
  readonly nameJa: string | null;
  readonly aliases: readonly string[];
  readonly countryCode: string;
  readonly website: string | null;
  readonly instagram: string | null;
  readonly description: string | null;
  readonly status: 'active' | 'closed' | 'unknown';
  readonly externalIds: RoasterExternalIds;
  readonly sourceUrls: readonly string[];
  readonly verifiedAt: string | null;
}

export type RoasterLocationType =
  | 'roastery'
  | 'shop'
  | 'headquarters'
  | 'office'
  | 'other';

export interface RoasterLocationRecord {
  readonly id: string;
  readonly roasterId: string;
  readonly name: string;
  readonly isPrimary: boolean;
  readonly types: readonly RoasterLocationType[];
  readonly countryCode: string;
  readonly region: string | null;
  readonly city: string | null;
  readonly address: string | null;
  readonly location: MasterLocation;
  readonly website: string | null;
  readonly status:
    | 'active'
    | 'temporarily_closed'
    | 'permanently_closed'
    | 'unknown';
  readonly externalIds: RoasterExternalIds;
  readonly sourceUrls: readonly string[];
  readonly verifiedAt: string | null;
}

export type OriginType =
  | 'farm'
  | 'estate'
  | 'washing_station'
  | 'factory'
  | 'mill'
  | 'cooperative'
  | 'producer'
  | 'village'
  | 'region'
  | 'country'
  | 'unknown';

export interface OriginProducerRecord {
  readonly name: string;
  readonly nameJa: string | null;
  readonly aliases: readonly string[];
}

export interface OriginRecord {
  readonly id: string;
  readonly parentOriginId: string | null;
  readonly name: string;
  readonly nameJa: string | null;
  readonly type: OriginType;
  readonly aliases: readonly string[];
  readonly countryCode: string;
  readonly region: string | null;
  readonly subRegion: string | null;
  readonly regionAliases: readonly string[];
  readonly producers: readonly OriginProducerRecord[];
  readonly location: MasterLocation;
  readonly altitude: {
    readonly min: number | null;
    readonly max: number | null;
    readonly unit: 'm';
  };
  readonly externalIds: OriginExternalIds;
  readonly website: string | null;
  readonly description: string | null;
  readonly sourceUrls: readonly string[];
  readonly verifiedAt: string | null;
}

export interface CoffeeRecord {
  readonly id: string;
  readonly roasterId: string;
  readonly originIds: readonly string[];
  readonly name: string;
  readonly nameJa: string | null;
  readonly aliases: readonly string[];
  readonly coffeeType: 'single_origin' | 'blend' | 'unknown';
  readonly varieties: readonly string[];
  readonly process: string;
  readonly processDetail: string | null;
  readonly roastLevel: string;
  readonly tastingNotes: readonly string[];
  readonly harvestYear: number | null;
  readonly lotNumber: string | null;
  readonly productUrl: string | null;
  readonly status: 'available' | 'sold_out' | 'discontinued' | 'unknown';
  readonly sourceUrls: readonly string[];
  readonly verifiedAt: string | null;
}

export type IdRedirectMap = Readonly<Record<string, string>>;

export interface OcrMatchPolicy {
  readonly autoFillMinConfidence: number;
  readonly candidateMinConfidence: number;
}

export interface CoffeeMasterMetadata {
  readonly schemaVersion: string;
  readonly dataVersion: string;
  readonly updatedAt: string;
  readonly counts: {
    readonly countries: number;
    readonly roasters: number;
    readonly roasterLocations: number;
    readonly origins: number;
    readonly coffees: number;
    readonly idRedirects: number;
  };
  readonly ocrMatchPolicy: OcrMatchPolicy;
}

export interface CoffeeMasterIndex {
  readonly metadata: CoffeeMasterMetadata;
  readonly countriesByCode: ReadonlyMap<string, CountryRecord>;
  readonly roastersById: ReadonlyMap<string, RoasterRecord>;
  readonly locationsById: ReadonlyMap<string, RoasterLocationRecord>;
  readonly locationsByRoasterId: ReadonlyMap<
    string,
    readonly RoasterLocationRecord[]
  >;
  readonly originsById: ReadonlyMap<string, OriginRecord>;
  readonly coffeesById: ReadonlyMap<string, CoffeeRecord>;
  readonly idRedirects: IdRedirectMap;
}

export type EntityMatchMethod = 'exact_alias' | 'fuzzy_match' | 'not_found';
export type EntityMatchDecision = 'auto' | 'candidate' | 'unmatched';

export interface EntityMatchResult {
  readonly id: string | null;
  readonly confidence: number | null;
  readonly method: EntityMatchMethod;
  readonly decision: EntityMatchDecision;
}

export interface ComponentOcrMatchResult {
  readonly roasterMatch: EntityMatchResult;
  readonly originMatch: EntityMatchResult;
  readonly coffeeMatch: EntityMatchResult;
}

export function buildCoffeeMasterIndex(params?: {
  countries?: readonly CountryRecord[];
  roasters?: readonly RoasterRecord[];
  roasterLocations?: readonly RoasterLocationRecord[];
  origins?: readonly OriginRecord[];
  coffees?: readonly CoffeeRecord[];
  idRedirects?: IdRedirectMap;
  metadata?: CoffeeMasterMetadata;
}): CoffeeMasterIndex {
  const countries =
    params?.countries ?? (countriesData as unknown as CountryRecord[]);
  const roasters =
    params?.roasters ?? (roastersData as unknown as RoasterRecord[]);
  const roasterLocations =
    params?.roasterLocations ??
    (roasterLocationsData as unknown as RoasterLocationRecord[]);
  const origins =
    params?.origins ?? (originsData as unknown as OriginRecord[]);
  const coffees =
    params?.coffees ?? (coffeesData as unknown as CoffeeRecord[]);
  const idRedirects =
    params?.idRedirects ?? (idRedirectsData as unknown as IdRedirectMap);
  const metadata =
    params?.metadata ?? (metadataData as unknown as CoffeeMasterMetadata);

  const countriesByCode = new Map<string, CountryRecord>();
  for (const c of countries) {
    countriesByCode.set(c.code, c);
  }

  const roastersById = new Map<string, RoasterRecord>();
  for (const r of roasters) {
    roastersById.set(r.id, r);
  }

  const locationsById = new Map<string, RoasterLocationRecord>();
  const locGroup = new Map<string, RoasterLocationRecord[]>();
  for (const loc of roasterLocations) {
    locationsById.set(loc.id, loc);
    const list = locGroup.get(loc.roasterId);
    if (list) {
      list.push(loc);
    } else {
      locGroup.set(loc.roasterId, [loc]);
    }
  }

  const originsById = new Map<string, OriginRecord>();
  for (const o of origins) {
    originsById.set(o.id, o);
  }

  const coffeesById = new Map<string, CoffeeRecord>();
  for (const c of coffees) {
    coffeesById.set(c.id, c);
  }

  return {
    metadata,
    countriesByCode,
    roastersById,
    locationsById,
    locationsByRoasterId: locGroup,
    originsById,
    coffeesById,
    idRedirects,
  };
}

let cachedDefaultIndex: CoffeeMasterIndex | null = null;

export function getDefaultCoffeeMasterIndex(): CoffeeMasterIndex {
  if (!cachedDefaultIndex) {
    cachedDefaultIndex = buildCoffeeMasterIndex();
  }
  return cachedDefaultIndex;
}

/**
 * 提案A: id_redirects.json を使って統合済み旧IDを正規IDへ安全解決する（循環防止付き）
 */
export function resolveMasterId(
  id: string,
  redirects: IdRedirectMap,
): string {
  const visited = new Set<string>();
  let current = id;
  while (current in redirects && !visited.has(current)) {
    visited.add(current);
    const next = redirects[current];
    if (!next) {
      break;
    }
    current = next;
  }
  return current;
}

export function findRoasterById(
  id: string,
  index: CoffeeMasterIndex = getDefaultCoffeeMasterIndex(),
): RoasterRecord | null {
  const canonicalId = resolveMasterId(id, index.idRedirects);
  return index.roastersById.get(canonicalId) ?? null;
}

export function findOriginById(
  id: string,
  index: CoffeeMasterIndex = getDefaultCoffeeMasterIndex(),
): OriginRecord | null {
  const canonicalId = resolveMasterId(id, index.idRedirects);
  return index.originsById.get(canonicalId) ?? null;
}

export function resolveRoasterPrimaryLocation(
  roasterId: string,
  index: CoffeeMasterIndex = getDefaultCoffeeMasterIndex(),
): RoasterLocationRecord | null {
  const canonicalId = resolveMasterId(roasterId, index.idRedirects);
  const locs = index.locationsByRoasterId.get(canonicalId) ?? [];
  return (
    locs.find(l => l.isPrimary) ??
    locs.find(l => l.status === 'active') ??
    locs[0] ??
    null
  );
}

/**
 * 農園・精製所の座標が未確認(unknown)の場合、parentOriginId → 国代表座標へと
 * 精度(precision)を偽らずに安全フォールバックして位置情報を解決する
 */
export function resolveOriginEffectiveLocation(
  originId: string,
  index: CoffeeMasterIndex = getDefaultCoffeeMasterIndex(),
): {
  readonly location: MasterLocation;
  readonly resolvedFromOriginId: string | null;
} | null {
  const visited = new Set<string>();
  let current = findOriginById(originId, index);
  const initialCountryCode = current?.countryCode ?? null;

  while (current && !visited.has(current.id)) {
    visited.add(current.id);
    if (
      current.location.precision !== 'unknown' &&
      current.location.latitude !== null &&
      current.location.longitude !== null
    ) {
      return {
        location: current.location,
        resolvedFromOriginId: current.id,
      };
    }
    current = current.parentOriginId
      ? findOriginById(current.parentOriginId, index)
      : null;
  }

  if (initialCountryCode) {
    const country = index.countriesByCode.get(initialCountryCode);
    if (
      country &&
      country.location.precision !== 'unknown' &&
      country.location.latitude !== null &&
      country.location.longitude !== null
    ) {
      return {
        location: country.location,
        resolvedFromOriginId: null,
      };
    }
  }
  return null;
}

/**
 * 提案B: 照合スコアを初期ポリシー（0.95以上=auto / 0.70以上=candidate / 未満=unmatched）へ分類する
 */
export function classifyOcrConfidence(
  confidence: number | null,
  policy: OcrMatchPolicy = getDefaultCoffeeMasterIndex().metadata
    .ocrMatchPolicy,
): EntityMatchDecision {
  if (confidence === null || !Number.isFinite(confidence)) {
    return 'unmatched';
  }
  if (confidence >= policy.autoFillMinConfidence) {
    return 'auto';
  }
  if (confidence >= policy.candidateMinConfidence) {
    return 'candidate';
  }
  return 'unmatched';
}

function normalizePhrase(raw: string): string {
  const trimmed = raw
    .trim()
    .toUpperCase()
    .replace(/[.,/#!$%^&*;:{}=\-_`~()[\]"'’‘|<>?+]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!trimmed) {
    return '';
  }
  if (/^\d+$/.test(trimmed)) {
    return trimmed;
  }
  return trimmed
    .replace(/0/g, 'O')
    .replace(/1/g, 'I')
    .replace(/5/g, 'S')
    .replace(/8/g, 'B');
}

function levenshteinRatio(a: string, b: string): number {
  if (!a || !b) {
    return 0;
  }
  if (a === b) {
    return 1;
  }
  const m = a.length;
  const n = b.length;
  const dp: number[] = Array.from({ length: n + 1 }, (_, i) => i);
  for (let i = 1; i <= m; i++) {
    let prev = dp[0]!;
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const temp = dp[j]!;
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[j] = Math.min(dp[j]! + 1, dp[j - 1]! + 1, prev + cost);
      prev = temp;
    }
  }
  const dist = dp[n]!;
  return 1 - dist / Math.max(m, n);
}

function scoreAliasList(
  normalizedLines: readonly string[],
  joinedText: string,
  aliases: readonly string[],
): { score: number; method: EntityMatchMethod } {
  let bestScore = 0;
  let bestMethod: EntityMatchMethod = 'not_found';

  for (const rawAlias of aliases) {
    const alias = normalizePhrase(rawAlias);
    if (!alias || alias.length < 2) {
      continue;
    }
    if (
      normalizedLines.includes(alias) ||
      (alias.length >= 4 && joinedText.includes(alias))
    ) {
      return { score: 0.98, method: 'exact_alias' };
    }
    for (const line of normalizedLines) {
      if (!line) {
        continue;
      }
      const ratio = levenshteinRatio(line, alias);
      if (ratio > bestScore) {
        bestScore = ratio;
        bestMethod = 'fuzzy_match';
      }
    }
  }

  return {
    score: Math.round(bestScore * 100) / 100,
    method: bestScore >= 0.5 ? bestMethod : 'not_found',
  };
}

/**
 * 提案B: OCR抽出行からロースター・農園/生産地・商品を独立して照合し、項目別の信頼度と判定を返す
 */
export function matchMasterEntitiesFromOcr(
  ocrLines: readonly string[],
  index: CoffeeMasterIndex = getDefaultCoffeeMasterIndex(),
): ComponentOcrMatchResult {
  const policy = index.metadata.ocrMatchPolicy;
  const normalizedLines = ocrLines
    .map(normalizePhrase)
    .filter(line => line.length > 0);
  const joinedText = normalizedLines.join(' ');

  if (normalizedLines.length === 0) {
    const empty: EntityMatchResult = {
      id: null,
      confidence: null,
      method: 'not_found',
      decision: 'unmatched',
    };
    return {
      roasterMatch: empty,
      originMatch: empty,
      coffeeMatch: empty,
    };
  }

  // 1. Roaster matching
  let bestRoaster: {
    id: string;
    score: number;
    method: EntityMatchMethod;
  } | null = null;
  for (const roaster of index.roastersById.values()) {
    const terms = [
      roaster.name,
      ...(roaster.nameJa ? [roaster.nameJa] : []),
      ...roaster.aliases,
    ];
    const res = scoreAliasList(normalizedLines, joinedText, terms);
    if (!bestRoaster || res.score > bestRoaster.score) {
      bestRoaster = { id: roaster.id, score: res.score, method: res.method };
    }
  }

  const roasterDecision = bestRoaster
    ? classifyOcrConfidence(bestRoaster.score, policy)
    : 'unmatched';
  const roasterMatch: EntityMatchResult =
    bestRoaster && roasterDecision !== 'unmatched'
      ? {
          id: bestRoaster.id,
          confidence: bestRoaster.score,
          method: bestRoaster.method,
          decision: roasterDecision,
        }
      : {
          id: null,
          confidence: null,
          method: 'not_found',
          decision: 'unmatched',
        };

  // 2. Origin matching (具体的な農園/精製所を優先し、国/地域の一致で裏付けスコアを加算)
  let bestOrigin: {
    id: string;
    score: number;
    method: EntityMatchMethod;
  } | null = null;
  for (const origin of index.originsById.values()) {
    const primaryTerms = [
      origin.name,
      ...(origin.nameJa ? [origin.nameJa] : []),
      ...origin.aliases,
      ...origin.producers.flatMap(p => [
        p.name,
        ...(p.nameJa ? [p.nameJa] : []),
        ...p.aliases,
      ]),
    ];
    const primary = scoreAliasList(normalizedLines, joinedText, primaryTerms);
    if (primary.score < 0.6) {
      continue;
    }

    // 国名・地域名の裏付けを確認（設計書 §7: 地域名単独の誤紐付けを防ぎつつ複数手がかりを重視）
    const country = index.countriesByCode.get(origin.countryCode);
    const contextTerms = [
      ...(country ? [country.name, country.nameJa, ...country.aliases] : []),
      ...(origin.region ? [origin.region] : []),
      ...origin.regionAliases,
    ];
    const contextHit =
      scoreAliasList(normalizedLines, joinedText, contextTerms).score >= 0.85;

    // 地域単体(type === 'region')は農園/精製所より優先度をわずかに下げる
    const specificityPenalty = origin.type === 'region' ? 0.08 : 0;
    const adjusted = Math.min(
      0.99,
      Math.max(
        0,
        Math.round(
          (primary.score + (contextHit ? 0.01 : -0.1) - specificityPenalty) *
            100,
        ) / 100,
      ),
    );

    if (!bestOrigin || adjusted > bestOrigin.score) {
      bestOrigin = { id: origin.id, score: adjusted, method: primary.method };
    }
  }

  const originDecision = bestOrigin
    ? classifyOcrConfidence(bestOrigin.score, policy)
    : 'unmatched';
  const originMatch: EntityMatchResult =
    bestOrigin && originDecision !== 'unmatched'
      ? {
          id: bestOrigin.id,
          confidence: bestOrigin.score,
          method: bestOrigin.method,
          decision: originDecision,
        }
      : {
          id: null,
          confidence: null,
          method: 'not_found',
          decision: 'unmatched',
        };

  // 3. Coffee product matching
  let bestCoffee: {
    id: string;
    score: number;
    method: EntityMatchMethod;
  } | null = null;
  for (const coffee of index.coffeesById.values()) {
    if (roasterMatch.id && coffee.roasterId !== roasterMatch.id) {
      continue;
    }
    const terms = [
      coffee.name,
      ...(coffee.nameJa ? [coffee.nameJa] : []),
      ...coffee.aliases,
    ];
    const res = scoreAliasList(normalizedLines, joinedText, terms);
    if (!bestCoffee || res.score > bestCoffee.score) {
      bestCoffee = { id: coffee.id, score: res.score, method: res.method };
    }
  }

  const coffeeDecision = bestCoffee
    ? classifyOcrConfidence(bestCoffee.score, policy)
    : 'unmatched';
  const coffeeMatch: EntityMatchResult =
    bestCoffee && coffeeDecision !== 'unmatched'
      ? {
          id: bestCoffee.id,
          confidence: bestCoffee.score,
          method: bestCoffee.method,
          decision: coffeeDecision,
        }
      : {
          id: null,
          confidence: null,
          method: 'not_found',
          decision: 'unmatched',
        };

  return {
    roasterMatch,
    originMatch,
    coffeeMatch,
  };
}

/**
 * ロースター拠点レコード（roaster_locations.json）を MAP 描画用の GeoLocationInfo へ変換する。
 * precision === 'unknown' または座標欠損時は null を返し、未確認位置を無理にプロットしない。
 */
export function roasterLocationToGeoLocation(
  loc: RoasterLocationRecord | null | undefined,
  index: CoffeeMasterIndex = getDefaultCoffeeMasterIndex(),
): GeoLocationInfo | null {
  if (
    !loc ||
    loc.location.precision === 'unknown' ||
    loc.location.latitude === null ||
    loc.location.longitude === null
  ) {
    return null;
  }
  const country = index.countriesByCode.get(loc.countryCode);
  const regionLabel =
    [loc.region, loc.city].filter(Boolean).join(' / ') ||
    country?.name ||
    loc.countryCode;

  return {
    country: country?.name ?? loc.countryCode,
    region: regionLabel,
    latitude: loc.location.latitude,
    longitude: loc.location.longitude,
    precision: loc.location.precision,
  };
}

/**
 * 農園・生産地ID（origins.json）から親産地・国代表へのフォールバック込みで GeoLocationInfo を解決する。
 */
export function originToGeoLocation(
  originId: string,
  index: CoffeeMasterIndex = getDefaultCoffeeMasterIndex(),
): GeoLocationInfo | null {
  const origin = findOriginById(originId, index);
  const effective = resolveOriginEffectiveLocation(originId, index);
  if (
    !origin ||
    !effective ||
    effective.location.precision === 'unknown' ||
    effective.location.latitude === null ||
    effective.location.longitude === null
  ) {
    return null;
  }
  const country = index.countriesByCode.get(origin.countryCode);
  const regionLabel =
    [origin.region, origin.subRegion].filter(Boolean).join(' / ') ||
    origin.name;

  return {
    country: country?.name ?? origin.countryCode,
    region: regionLabel,
    latitude: effective.location.latitude,
    longitude: effective.location.longitude,
    precision: effective.location.precision,
  };
}

/**
 * 指定ロースターに属する全拠点（roaster_locations.json）を isPrimary 優先順で返す。
 * ユーザーが RECORD 画面でピンを刺す拠点を選び直すために使用する。
 */
export function getRoasterLocationsByRoasterId(
  roasterId: string,
  index: CoffeeMasterIndex = getDefaultCoffeeMasterIndex(),
): readonly RoasterLocationRecord[] {
  const canonicalId = resolveMasterId(roasterId, index.idRedirects);
  const locs = index.locationsByRoasterId.get(canonicalId) ?? [];
  return [...locs].sort((a, b) => {
    if (a.isPrimary !== b.isPrimary) {
      return a.isPrimary ? -1 : 1;
    }
    if (a.status !== b.status) {
      return a.status === 'active' ? -1 : 1;
    }
    return a.name.localeCompare(b.name, 'ja');
  });
}

export function findRoasterLocationById(
  locationId: string,
  index: CoffeeMasterIndex = getDefaultCoffeeMasterIndex(),
): RoasterLocationRecord | null {
  const canonicalId = resolveMasterId(locationId, index.idRedirects);
  return index.locationsById.get(canonicalId) ?? null;
}

export function listAllRoasters(
  index: CoffeeMasterIndex = getDefaultCoffeeMasterIndex(),
): readonly RoasterRecord[] {
  return Array.from(index.roastersById.values());
}

export function listAllOrigins(
  index: CoffeeMasterIndex = getDefaultCoffeeMasterIndex(),
): readonly OriginRecord[] {
  return Array.from(index.originsById.values());
}

const roasterSearchKeys = new WeakMap<RoasterRecord, string[]>();

export function searchRoasters(
  query: string,
  limit: number = 12,
  index: CoffeeMasterIndex = getDefaultCoffeeMasterIndex(),
): readonly RoasterRecord[] {
  const all = listAllRoasters(index);
  if (!query.trim()) return all.slice(0, limit);
  const q = searchKey(query);
  if (!q) return [];
  const scored: { roaster: RoasterRecord; rank: number }[] = [];
  for (const r of all) {
    let keys = roasterSearchKeys.get(r);
    if (!keys) {
      keys = [r.name, r.nameJa ?? '', ...r.aliases].map(searchKey);
      roasterSearchKeys.set(r, keys);
    }
    const rank = matchRank(keys, q);
    if (rank >= 0) scored.push({ roaster: r, rank });
  }
  return scored
    .sort((a, b) => a.rank - b.rank || a.roaster.name.localeCompare(b.roaster.name))
    .slice(0, limit)
    .map(s => s.roaster);
}

// Manual search only. OCR matching keeps its own terms and thresholds.
const originSearchAliases: Readonly<Record<string, readonly string[]>> =
  originSearchAliasesData;

function searchKey(value: string): string {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .normalize('NFC')
    .replace(/[ぁ-ゖ]/g, ch => String.fromCharCode(ch.charCodeAt(0) + 0x60))
    .replace(/[\s.・,、'’‘_/()‐‑–—-]/g, '');
}

function normalizeOriginSuffix(key: string): string {
  return key
    .replace(/(coffee)?washingstation$|cws$|ウォッシングステーション$|水洗処理場$|水洗所$|精製所$|ファクトリー$|factory$/, 'ws')
    .replace(/farmerscooperativesociety$|生産者組合$|協同組合$|農協$|組合$|cooperative$/, 'fcs')
    .replace(/マイクロミル$/, 'micromill');
}

const searchSuffixes: Partial<Record<OriginType, string[]>> = {
  washing_station: ['ws', '精製所', 'ウォッシングステーション', 'ファクトリー'],
  factory: ['ws', '精製所', 'ファクトリー'],
  cooperative: ['fcs', '生産者組合', '農協'],
  mill: ['micromill', 'マイクロミル'],
  estate: ['農園'],
  farm: ['農園'],
};

function searchVariants(values: (string | null | undefined)[]): string[] {
  const keys = new Set<string>();
  for (const value of values) {
    if (!value) continue;
    const key = searchKey(value);
    keys.add(key);
    keys.add(normalizeOriginSuffix(key));
  }
  return Array.from(keys);
}

interface OriginSearchEntry {
  origin: OriginRecord;
  names: string[];
  context: string[];
}

const originSearchCache = new WeakMap<CoffeeMasterIndex, OriginSearchEntry[]>();

function originSearchEntries(index: CoffeeMasterIndex) {
  const cached = originSearchCache.get(index);
  if (cached) return cached;
  const entries = listAllOrigins(index).map(origin => {
    const country = index.countriesByCode.get(origin.countryCode);
    const readings = originSearchAliases[origin.id] ?? [];
    const names = searchVariants([
      origin.name, origin.nameJa, ...origin.aliases, ...readings,
    ]);
    // Keep partial input searchable before the user finishes typing a suffix.
    for (const reading of readings) {
      const key = searchKey(reading);
      for (const suffix of searchSuffixes[origin.type] ?? []) {
        if (!key.endsWith(suffix)) names.push(key + suffix);
      }
    }
    const context = searchVariants([
      origin.region,
      origin.subRegion,
      ...origin.regionAliases,
      ...origin.producers.flatMap(p => [p.name, p.nameJa, ...p.aliases]),
      ...(country ? [country.name, country.nameJa, ...country.aliases] : []),
    ]);
    return { origin, names, context };
  });
  originSearchCache.set(index, entries);
  return entries;
}

function matchRank(keys: string[], query: string) {
  if (keys.includes(query)) return 0;
  if (keys.some(k => k.startsWith(query))) return 1;
  return keys.some(k => k.includes(query)) ? 2 : -1;
}

export function searchOrigins(
  query: string,
  limit: number = 12,
  index: CoffeeMasterIndex = getDefaultCoffeeMasterIndex(),
): readonly OriginRecord[] {
  if (!query.trim()) return listAllOrigins(index).slice(0, limit);
  const q = normalizeOriginSuffix(searchKey(query));
  if (!q) return [];
  const scored: { origin: OriginRecord; rank: number }[] = [];
  for (const { origin, names, context } of originSearchEntries(index)) {
    // Show an organization before its member stations, even for kana aliases.
    const direct = matchRank(names, q);
    if (direct >= 0) {
      scored.push({ origin, rank: direct });
    } else {
      const related = matchRank(context, q);
      if (related >= 0) scored.push({ origin, rank: 3 + related });
    }
  }
  return scored
    .sort((a, b) => {
      if (a.rank !== b.rank) {
        return a.rank - b.rank;
      }
      // 具体的な農園/精製所を地域レコードより優先
      const aIsRegion = a.origin.type === 'region' ? 1 : 0;
      const bIsRegion = b.origin.type === 'region' ? 1 : 0;
      if (aIsRegion !== bIsRegion) {
        return aIsRegion - bIsRegion;
      }
      return a.origin.name.localeCompare(b.origin.name);
    })
    .slice(0, limit)
    .map(s => s.origin);
}

function formatProcessLabel(process: string | null | undefined): string | undefined {
  if (!process || process === 'unknown') {
    return undefined;
  }
  return process.replace(/_/g, ' ').toUpperCase();
}

function formatRoastLabel(roastLevel: string | null | undefined): string | undefined {
  if (!roastLevel || roastLevel === 'unknown') {
    return undefined;
  }
  return roastLevel.replace(/_/g, ' ').toUpperCase();
}

function shortRoasterBrand(roaster: RoasterRecord): string {
  const firstAlias = roaster.aliases[0];
  if (firstAlias && firstAlias.length <= 16) {
    return firstAlias.charAt(0).toUpperCase() + firstAlias.slice(1).toLowerCase();
  }
  return roaster.name;
}

/**
 * coffee-master/ の正規化テーブル (coffees × roasters × roaster_locations × origins × countries) から
 * アプリ標準の豆カタログ項目（MasterProjectedBeanEntry）を動的射影する。
 */
export function buildMasterBeanCatalogEntries(
  index: CoffeeMasterIndex = getDefaultCoffeeMasterIndex(),
): readonly MasterProjectedBeanEntry[] {
  const entries: MasterProjectedBeanEntry[] = [];

  for (const coffee of index.coffeesById.values()) {
    const roaster = findRoasterById(coffee.roasterId, index);
    if (!roaster) {
      continue;
    }
    const primaryLocation = resolveRoasterPrimaryLocation(roaster.id, index);
    const roasterGeo = roasterLocationToGeoLocation(primaryLocation, index);

    const primaryOriginId = coffee.originIds[0] ?? null;
    const origin = primaryOriginId ? findOriginById(primaryOriginId, index) : null;
    const farmGeo = primaryOriginId
      ? originToGeoLocation(primaryOriginId, index)
      : null;

    const country = origin ? index.countriesByCode.get(origin.countryCode) : undefined;
    const countryName = country?.name.toUpperCase() ?? 'UNKNOWN';
    const countryAliases = country
      ? Array.from(new Set([country.nameJa, ...country.aliases]))
      : [];

    const regionStr = origin
      ? [origin.region, origin.subRegion].filter(Boolean).join(' / ') || undefined
      : undefined;

    const producerNames = origin
      ? origin.producers.map(p => p.name).join(' / ')
      : '';
    const farmOrProducer = origin
      ? producerNames
        ? `${origin.name} / ${producerNames}`
        : origin.name
      : '未登録農園';

    const producerAliases = origin
      ? Array.from(
          new Set([
            origin.name,
            ...(origin.nameJa ? [origin.nameJa] : []),
            ...origin.aliases,
            ...(origin.region ? [origin.region] : []),
            ...origin.regionAliases,
            ...origin.producers.flatMap(p => [
              p.name,
              ...(p.nameJa ? [p.nameJa] : []),
              ...p.aliases,
            ]),
            ...coffee.aliases,
          ]),
        )
      : [...coffee.aliases];

    const roasterAliases = Array.from(
      new Set([
        roaster.name,
        ...(roaster.nameJa ? [roaster.nameJa] : []),
        ...roaster.aliases,
      ]),
    );

    const displaySummary = coffee.nameJa
      ? `${shortRoasterBrand(roaster)} / ${coffee.nameJa}`
      : `${roaster.name} / ${coffee.name}`;

    entries.push({
      id: coffee.id,
      roasterId: roaster.id,
      roasterLocationId: primaryLocation?.id,
      roasterLocationName: primaryLocation?.name,
      roaster: roaster.name,
      roasterAliases,
      roasterLocation: roasterGeo ?? undefined,
      farmId: origin?.id,
      name: coffee.name,
      country: countryName,
      countryAliases,
      region: regionStr,
      farmOrProducer,
      producerAliases,
      farmLocation: farmGeo ?? undefined,
      variety:
        coffee.varieties.length > 0
          ? coffee.varieties.join(' ').toUpperCase()
          : undefined,
      process: formatProcessLabel(coffee.process),
      roastLevel: formatRoastLabel(coffee.roastLevel),
      displaySummary,
    });
  }

  return entries;
}

/**
 * coffees.json に未登録の組み合わせ（例: PHILOCOFFEA × Finca Inmaculada）でも、
 * coffee-master/ の roasterId + originId から座標付き豆エントリを動的合成する。
 */
export function buildSyntheticBeanEntryFromMasterIds(
  params: {
    readonly roasterId: string | null;
    readonly roasterLocationId?: string | null;
    readonly originId: string | null;
    readonly customBeanName?: string | null;
    readonly process?: string | null;
    readonly roastLevel?: string | null;
  },
  index: CoffeeMasterIndex = getDefaultCoffeeMasterIndex(),
): MasterProjectedBeanEntry | null {
  const roaster = params.roasterId
    ? findRoasterById(params.roasterId, index)
    : null;
  const origin = params.originId ? findOriginById(params.originId, index) : null;
  if (!roaster && !origin) {
    return null;
  }

  const chosenLocation =
    (params.roasterLocationId
      ? findRoasterLocationById(params.roasterLocationId, index)
      : null) ??
    (roaster ? resolveRoasterPrimaryLocation(roaster.id, index) : null);

  const roasterGeo = roasterLocationToGeoLocation(chosenLocation, index);
  const farmGeo = origin ? originToGeoLocation(origin.id, index) : null;
  const country = origin ? index.countriesByCode.get(origin.countryCode) : undefined;
  const countryName = country?.name.toUpperCase() ?? 'UNKNOWN';
  const regionStr = origin
    ? [origin.region, origin.subRegion].filter(Boolean).join(' / ') || undefined
    : undefined;

  const beanName =
    params.customBeanName?.trim() ||
    (origin
      ? `${countryName} ${origin.name}`.trim()
      : `${roaster?.name ?? 'COFFEE'} HOUSE BLEND`);

  const roasterLabel = roaster?.name ?? '未登録ロースター';
  const originLabel = origin?.nameJa ?? origin?.name ?? beanName;
  const displaySummary = roaster
    ? `${roaster.nameJa ?? roaster.name} / ${originLabel}`
    : originLabel;

  return {
    id: `master:${roaster?.id ?? 'none'}:${origin?.id ?? 'none'}`,
    roasterId: roaster?.id,
    roasterLocationId: chosenLocation?.id,
    roasterLocationName: chosenLocation?.name,
    roaster: roasterLabel,
    roasterAliases: roaster
      ? Array.from(
          new Set([
            roaster.name,
            ...(roaster.nameJa ? [roaster.nameJa] : []),
            ...roaster.aliases,
          ]),
        )
      : [],
    roasterLocation: roasterGeo ?? undefined,
    farmId: origin?.id,
    name: beanName,
    country: countryName,
    countryAliases: country
      ? Array.from(new Set([country.nameJa, ...country.aliases]))
      : [],
    region: regionStr,
    farmOrProducer: origin?.name ?? '未登録農園',
    producerAliases: origin
      ? Array.from(new Set([origin.name, ...origin.aliases]))
      : [],
    farmLocation: farmGeo ?? undefined,
    process: params.process?.trim() || undefined,
    roastLevel: params.roastLevel?.trim() || undefined,
    displaySummary,
  };
}
