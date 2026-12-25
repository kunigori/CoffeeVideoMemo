#!/usr/bin/env node
/**
 * coffee-master/ 自動検証スクリプト（ゼロ依存・CI組み込み用）
 *
 * 設計方針 §10 および追加仕様 A/B/C に基づき以下を厳密検証する:
 * 1. 全JSONおよびJSON Schemaの構文妥当性
 * 2. 必須キー・余剰キー禁止・型・日付(YYYY-MM-DD)・URI・列挙型チェック
 * 3. ID形式・一意性・外部キー整合（roasterId / originIds / parentOriginId / 循環参照禁止）
 * 4. id_redirects.json の整合性（ターゲット実在・現行IDとの衝突禁止・連鎖/循環禁止）
 * 5. 緯度経度と precision の整合性（unknown は null 必須、exact は出典URL必須）
 * 6. 国コード（countries.json との一致）
 * 7. metadata.json の件数・OCRしきい値整合性
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const MASTER_DIR = path.join(ROOT, 'coffee-master');
const SCHEMAS_DIR = path.join(MASTER_DIR, 'schemas');

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const URI_RE = /^https?:\/\/[^\s]+$/;
const COUNTRY_CODE_RE = /^[A-Z]{2}$/;
const WIKIDATA_RE = /^Q\d+$/;
const GEONAMES_RE = /^\d+$/;

const ROASTER_STATUS = new Set(['active', 'closed', 'unknown']);
const LOCATION_TYPES = new Set([
  'roastery',
  'shop',
  'headquarters',
  'office',
  'other',
]);
const LOCATION_STATUS = new Set([
  'active',
  'temporarily_closed',
  'permanently_closed',
  'unknown',
]);
const LOCATION_PRECISION = new Set([
  'exact',
  'approximate',
  'locality',
  'region',
  'country',
  'unknown',
]);
const ORIGIN_TYPES = new Set([
  'farm',
  'estate',
  'washing_station',
  'factory',
  'mill',
  'cooperative',
  'producer',
  'village',
  'region',
  'country',
  'unknown',
]);
const COFFEE_TYPES = new Set(['single_origin', 'blend', 'unknown']);
const COFFEE_PROCESSES = new Set([
  'washed',
  'natural',
  'honey',
  'anaerobic_natural',
  'anaerobic_washed',
  'double_anaerobic_washed',
  'wet_hulled',
  'carbonic_maceration',
  'other',
  'unknown',
]);
const ROAST_LEVELS = new Set([
  'light',
  'light_medium',
  'medium',
  'medium_dark',
  'dark',
  'unknown',
]);
const COFFEE_STATUS = new Set([
  'available',
  'sold_out',
  'discontinued',
  'unknown',
]);

const errors = [];

function fail(msg) {
  errors.push(msg);
}

function readJson(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    fail(`JSON読込失敗 (${path.relative(ROOT, filePath)}): ${err.message}`);
    return null;
  }
}

function assertExactKeys(obj, expectedKeys, ctx) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    fail(`${ctx}: オブジェクトではありません`);
    return false;
  }
  const actual = Object.keys(obj);
  for (const key of expectedKeys) {
    if (!(key in obj)) {
      fail(`${ctx}: 必須キー "${key}" が欠落しています`);
    }
  }
  for (const key of actual) {
    if (!expectedKeys.includes(key)) {
      fail(`${ctx}: 未定義キー "${key}" が含まれています`);
    }
  }
  return true;
}

function assertNullableDate(val, ctx) {
  if (val === null) {
    return;
  }
  if (typeof val !== 'string' || !DATE_RE.test(val)) {
    fail(`${ctx}: 日付は YYYY-MM-DD または null である必要があります (got: ${val})`);
  }
}

function assertNullableUri(val, ctx) {
  if (val === null) {
    return;
  }
  if (typeof val !== 'string' || !URI_RE.test(val)) {
    fail(`${ctx}: URLは http(s):// 形式または null である必要があります (got: ${val})`);
  }
}

function assertStringArray(arr, ctx, { unique = false, uri = false } = {}) {
  if (!Array.isArray(arr)) {
    fail(`${ctx}: 配列である必要があります`);
    return;
  }
  const seen = new Set();
  arr.forEach((item, idx) => {
    if (typeof item !== 'string' || item.trim() === '') {
      fail(`${ctx}[${idx}]: 非空文字列である必要があります`);
      return;
    }
    if (uri && !URI_RE.test(item)) {
      fail(`${ctx}[${idx}]: 有効なURLではありません (${item})`);
    }
    if (unique) {
      if (seen.has(item)) {
        fail(`${ctx}: 重複値 "${item}" が含まれています`);
      }
      seen.add(item);
    }
  });
}

function validateLocationObject(loc, ctx, allowedPrecisions = LOCATION_PRECISION) {
  if (
    !assertExactKeys(
      loc,
      ['latitude', 'longitude', 'precision', 'sourceUrl', 'verifiedAt'],
      ctx,
    )
  ) {
    return;
  }
  if (!allowedPrecisions.has(loc.precision)) {
    fail(`${ctx}.precision: 不正な値 "${loc.precision}"`);
  }
  assertNullableUri(loc.sourceUrl, `${ctx}.sourceUrl`);
  assertNullableDate(loc.verifiedAt, `${ctx}.verifiedAt`);

  const hasLat = typeof loc.latitude === 'number' && Number.isFinite(loc.latitude);
  const hasLng = typeof loc.longitude === 'number' && Number.isFinite(loc.longitude);

  if (loc.precision === 'unknown') {
    if (loc.latitude !== null || loc.longitude !== null) {
      fail(`${ctx}: precision="unknown" の場合 latitude/longitude は null 必須です`);
    }
  } else {
    if (!hasLat || !hasLng) {
      fail(
        `${ctx}: precision="${loc.precision}" の場合 latitude/longitude に有効な数値が必要です`,
      );
    } else {
      if (loc.latitude < -90 || loc.latitude > 90) {
        fail(`${ctx}.latitude: 範囲外 (${loc.latitude})`);
      }
      if (loc.longitude < -180 || loc.longitude > 180) {
        fail(`${ctx}.longitude: 範囲外 (${loc.longitude})`);
      }
    }
  }

  if (loc.precision === 'exact' && !loc.sourceUrl) {
    fail(`${ctx}: precision="exact" の場合は出典 sourceUrl が必須です（推測座標防止）`);
  }
}

// 1. スキーマファイルのJSON構文チェック
const expectedSchemas = [
  'roasters.schema.json',
  'roaster_locations.schema.json',
  'origins.schema.json',
  'coffees.schema.json',
  'countries.schema.json',
  'id_redirects.schema.json',
  'metadata.schema.json',
];
for (const schemaName of expectedSchemas) {
  const schemaPath = path.join(SCHEMAS_DIR, schemaName);
  if (!fs.existsSync(schemaPath)) {
    fail(`スキーマファイルが見つかりません: coffee-master/schemas/${schemaName}`);
  } else {
    readJson(schemaPath);
  }
}

// 2. マスタファイル読み込み
const countries = readJson(path.join(MASTER_DIR, 'countries.json'));
const roasters = readJson(path.join(MASTER_DIR, 'roasters.json'));
const roasterLocations = readJson(path.join(MASTER_DIR, 'roaster_locations.json'));
const origins = readJson(path.join(MASTER_DIR, 'origins.json'));
const searchAliases = readJson(path.join(MASTER_DIR, 'origin_search_aliases.json'));
const coffees = readJson(path.join(MASTER_DIR, 'coffees.json'));
const idRedirects = readJson(path.join(MASTER_DIR, 'id_redirects.json'));
const metadata = readJson(path.join(MASTER_DIR, 'metadata.json'));

if (
  !Array.isArray(countries) ||
  !Array.isArray(roasters) ||
  !Array.isArray(roasterLocations) ||
  !Array.isArray(origins) ||
  !Array.isArray(coffees) ||
  !idRedirects ||
  typeof idRedirects !== 'object' ||
  Array.isArray(idRedirects) ||
  !metadata ||
  typeof metadata !== 'object'
) {
  fail('基本マスタファイルのトップレベル型が不正です');
}

// 3. countries.json 検証
const validCountryCodes = new Set();
if (Array.isArray(countries)) {
  countries.forEach((c, idx) => {
    const ctx = `countries[${idx}]`;
    if (
      !assertExactKeys(
        c,
        [
          'code',
          'name',
          'nameJa',
          'aliases',
          'isCoffeeProducer',
          'location',
          'externalIds',
        ],
        ctx,
      )
    ) {
      return;
    }
    if (typeof c.code !== 'string' || !COUNTRY_CODE_RE.test(c.code)) {
      fail(`${ctx}.code: ISO 3166-1 alpha-2 形式ではありません (${c.code})`);
    } else if (validCountryCodes.has(c.code)) {
      fail(`${ctx}.code: 国コード重複 (${c.code})`);
    } else {
      validCountryCodes.add(c.code);
    }
    if (typeof c.name !== 'string' || !c.name.trim()) {
      fail(`${ctx}.name: 非空文字列必須`);
    }
    if (typeof c.nameJa !== 'string' || !c.nameJa.trim()) {
      fail(`${ctx}.nameJa: 非空文字列必須`);
    }
    assertStringArray(c.aliases, `${ctx}.aliases`, { unique: true });
    if (typeof c.isCoffeeProducer !== 'boolean') {
      fail(`${ctx}.isCoffeeProducer: boolean必須`);
    }
    validateLocationObject(
      c.location,
      `${ctx}.location`,
      new Set(['country', 'unknown']),
    );
    if (assertExactKeys(c.externalIds, ['geonames', 'wikidata'], `${ctx}.externalIds`)) {
      if (
        c.externalIds.geonames !== null &&
        !GEONAMES_RE.test(String(c.externalIds.geonames))
      ) {
        fail(`${ctx}.externalIds.geonames: 数字文字列またはnull必須`);
      }
      if (
        c.externalIds.wikidata !== null &&
        !WIKIDATA_RE.test(String(c.externalIds.wikidata))
      ) {
        fail(`${ctx}.externalIds.wikidata: Q番号またはnull必須`);
      }
    }
  });
}

// 4. roasters.json 検証
const roasterIds = new Set();
const ROASTER_ID_RE = /^roaster-[a-z0-9]+(?:-[a-z0-9]+)*$/;
if (Array.isArray(roasters)) {
  roasters.forEach((r, idx) => {
    const ctx = `roasters[${idx}](${r?.id ?? 'unknown'})`;
    if (
      !assertExactKeys(
        r,
        [
          'id',
          'name',
          'nameJa',
          'aliases',
          'countryCode',
          'website',
          'instagram',
          'description',
          'status',
          'externalIds',
          'sourceUrls',
          'verifiedAt',
        ],
        ctx,
      )
    ) {
      return;
    }
    if (typeof r.id !== 'string' || !ROASTER_ID_RE.test(r.id)) {
      fail(`${ctx}.id: 命名規則違反 (${r.id})`);
    } else if (roasterIds.has(r.id)) {
      fail(`${ctx}.id: ID重複 (${r.id})`);
    } else {
      roasterIds.add(r.id);
    }
    if (typeof r.name !== 'string' || !r.name.trim()) {
      fail(`${ctx}.name: 非空文字列必須`);
    }
    assertStringArray(r.aliases, `${ctx}.aliases`, { unique: true });
    if (!validCountryCodes.has(r.countryCode)) {
      fail(`${ctx}.countryCode: countries.json に未登録の国コード (${r.countryCode})`);
    }
    assertNullableUri(r.website, `${ctx}.website`);
    assertNullableUri(r.instagram, `${ctx}.instagram`);
    if (!ROASTER_STATUS.has(r.status)) {
      fail(`${ctx}.status: 不正な値 (${r.status})`);
    }
    if (
      assertExactKeys(r.externalIds, ['wikidata', 'openstreetmap'], `${ctx}.externalIds`)
    ) {
      if (
        r.externalIds.wikidata !== null &&
        !WIKIDATA_RE.test(String(r.externalIds.wikidata))
      ) {
        fail(`${ctx}.externalIds.wikidata: Q番号またはnull必須`);
      }
    }
    assertStringArray(r.sourceUrls, `${ctx}.sourceUrls`, { uri: true });
    assertNullableDate(r.verifiedAt, `${ctx}.verifiedAt`);
  });
}

// 5. roaster_locations.json 検証
const locationIds = new Set();
const primaryCountByRoaster = new Map();
const LOCATION_ID_RE = /^location-[a-z0-9]+(?:-[a-z0-9]+)*$/;
if (Array.isArray(roasterLocations)) {
  roasterLocations.forEach((loc, idx) => {
    const ctx = `roaster_locations[${idx}](${loc?.id ?? 'unknown'})`;
    if (
      !assertExactKeys(
        loc,
        [
          'id',
          'roasterId',
          'name',
          'isPrimary',
          'types',
          'countryCode',
          'region',
          'city',
          'address',
          'location',
          'website',
          'status',
          'externalIds',
          'sourceUrls',
          'verifiedAt',
        ],
        ctx,
      )
    ) {
      return;
    }
    if (typeof loc.id !== 'string' || !LOCATION_ID_RE.test(loc.id)) {
      fail(`${ctx}.id: 命名規則違反 (${loc.id})`);
    } else if (locationIds.has(loc.id)) {
      fail(`${ctx}.id: ID重複 (${loc.id})`);
    } else {
      locationIds.add(loc.id);
    }
    if (!roasterIds.has(loc.roasterId)) {
      fail(`${ctx}.roasterId: roasters.json に存在しない roasterId (${loc.roasterId})`);
    }
    if (typeof loc.isPrimary !== 'boolean') {
      fail(`${ctx}.isPrimary: boolean必須`);
    } else if (loc.isPrimary) {
      primaryCountByRoaster.set(
        loc.roasterId,
        (primaryCountByRoaster.get(loc.roasterId) ?? 0) + 1,
      );
    }
    if (!Array.isArray(loc.types) || loc.types.length === 0) {
      fail(`${ctx}.types: 1件以上の配列必須`);
    } else {
      const seenTypes = new Set();
      loc.types.forEach(t => {
        if (!LOCATION_TYPES.has(t)) {
          fail(`${ctx}.types: 不正な値 (${t})`);
        }
        if (seenTypes.has(t)) {
          fail(`${ctx}.types: 重複値 (${t})`);
        }
        seenTypes.add(t);
      });
    }
    if (!validCountryCodes.has(loc.countryCode)) {
      fail(`${ctx}.countryCode: 未登録の国コード (${loc.countryCode})`);
    }
    validateLocationObject(loc.location, `${ctx}.location`);
    assertNullableUri(loc.website, `${ctx}.website`);
    if (!LOCATION_STATUS.has(loc.status)) {
      fail(`${ctx}.status: 不正な値 (${loc.status})`);
    }
    assertExactKeys(loc.externalIds, ['wikidata', 'openstreetmap'], `${ctx}.externalIds`);
    assertStringArray(loc.sourceUrls, `${ctx}.sourceUrls`, { uri: true });
    assertNullableDate(loc.verifiedAt, `${ctx}.verifiedAt`);
  });
}

for (const [rid, cnt] of primaryCountByRoaster.entries()) {
  if (cnt > 1) {
    fail(`roaster_locations: roasterId="${rid}" に isPrimary=true が ${cnt} 件存在します（最大1件）`);
  }
}

// 6. origins.json 検証
const originIds = new Set();
const originParentMap = new Map();
const ORIGIN_ID_RE = /^origin-[a-z0-9]+(?:-[a-z0-9]+)*$/;
if (Array.isArray(origins)) {
  origins.forEach((o, idx) => {
    const ctx = `origins[${idx}](${o?.id ?? 'unknown'})`;
    if (
      !assertExactKeys(
        o,
        [
          'id',
          'parentOriginId',
          'name',
          'nameJa',
          'type',
          'aliases',
          'countryCode',
          'region',
          'subRegion',
          'regionAliases',
          'producers',
          'location',
          'altitude',
          'externalIds',
          'website',
          'description',
          'sourceUrls',
          'verifiedAt',
        ],
        ctx,
      )
    ) {
      return;
    }
    if (typeof o.id !== 'string' || !ORIGIN_ID_RE.test(o.id)) {
      fail(`${ctx}.id: 命名規則違反 (${o.id})`);
    } else if (originIds.has(o.id)) {
      fail(`${ctx}.id: ID重複 (${o.id})`);
    } else {
      originIds.add(o.id);
      originParentMap.set(o.id, o.parentOriginId);
    }
    if (!ORIGIN_TYPES.has(o.type)) {
      fail(`${ctx}.type: 不正な値 (${o.type})`);
    }
    assertStringArray(o.aliases, `${ctx}.aliases`, { unique: true });
    assertStringArray(o.regionAliases, `${ctx}.regionAliases`, { unique: true });
    if (!validCountryCodes.has(o.countryCode)) {
      fail(`${ctx}.countryCode: 未登録の国コード (${o.countryCode})`);
    }
    if (!Array.isArray(o.producers)) {
      fail(`${ctx}.producers: 配列必須`);
    } else {
      o.producers.forEach((p, pIdx) => {
        if (
          assertExactKeys(
            p,
            ['name', 'nameJa', 'aliases'],
            `${ctx}.producers[${pIdx}]`,
          )
        ) {
          assertStringArray(p.aliases, `${ctx}.producers[${pIdx}].aliases`, {
            unique: true,
          });
        }
      });
    }
    validateLocationObject(o.location, `${ctx}.location`);
    if (assertExactKeys(o.altitude, ['min', 'max', 'unit'], `${ctx}.altitude`)) {
      if (o.altitude.unit !== 'm') {
        fail(`${ctx}.altitude.unit: "m" 固定です`);
      }
      if (
        typeof o.altitude.min === 'number' &&
        typeof o.altitude.max === 'number' &&
        o.altitude.min > o.altitude.max
      ) {
        fail(`${ctx}.altitude: min(${o.altitude.min}) > max(${o.altitude.max})`);
      }
    }
    if (
      assertExactKeys(
        o.externalIds,
        ['geonames', 'wikidata', 'openstreetmap'],
        `${ctx}.externalIds`,
      )
    ) {
      if (
        o.externalIds.geonames !== null &&
        !GEONAMES_RE.test(String(o.externalIds.geonames))
      ) {
        fail(`${ctx}.externalIds.geonames: 数字文字列またはnull必須`);
      }
      if (
        o.externalIds.wikidata !== null &&
        !WIKIDATA_RE.test(String(o.externalIds.wikidata))
      ) {
        fail(`${ctx}.externalIds.wikidata: Q番号またはnull必須`);
      }
    }
    assertNullableUri(o.website, `${ctx}.website`);
    assertStringArray(o.sourceUrls, `${ctx}.sourceUrls`, { uri: true });
    assertNullableDate(o.verifiedAt, `${ctx}.verifiedAt`);
  });
}

if (!searchAliases || typeof searchAliases !== 'object' || Array.isArray(searchAliases)) {
  fail('origin_search_aliases: 産地IDをキーとするオブジェクトが必要です');
} else {
  for (const [id, aliases] of Object.entries(searchAliases)) {
    const ctx = `origin_search_aliases(${id})`;
    if (!originIds.has(id)) fail(`${ctx}: 産地IDが存在しません`);
    assertStringArray(aliases, ctx, { unique: true });
    if (aliases?.length === 0) fail(`${ctx}: 読みが必要です`);
  }
}

// parentOriginId の存在確認＆循環参照チェック
for (const [id, parentId] of originParentMap.entries()) {
  if (parentId === null) {
    continue;
  }
  if (!originIds.has(parentId)) {
    fail(`origins(${id}): parentOriginId="${parentId}" が origins.json に存在しません`);
    continue;
  }
  const visited = new Set([id]);
  let cur = parentId;
  while (cur) {
    if (visited.has(cur)) {
      fail(`origins(${id}): parentOriginId に循環参照が検出されました`);
      break;
    }
    visited.add(cur);
    cur = originParentMap.get(cur) ?? null;
  }
}

// 7. coffees.json 検証
const coffeeIds = new Set();
const COFFEE_ID_RE = /^coffee-[a-z0-9]+(?:-[a-z0-9]+)*$/;
if (Array.isArray(coffees)) {
  coffees.forEach((c, idx) => {
    const ctx = `coffees[${idx}](${c?.id ?? 'unknown'})`;
    if (
      !assertExactKeys(
        c,
        [
          'id',
          'roasterId',
          'originIds',
          'name',
          'nameJa',
          'aliases',
          'coffeeType',
          'varieties',
          'process',
          'processDetail',
          'roastLevel',
          'tastingNotes',
          'harvestYear',
          'lotNumber',
          'productUrl',
          'status',
          'sourceUrls',
          'verifiedAt',
        ],
        ctx,
      )
    ) {
      return;
    }
    if (typeof c.id !== 'string' || !COFFEE_ID_RE.test(c.id)) {
      fail(`${ctx}.id: 命名規則違反 (${c.id})`);
    } else if (coffeeIds.has(c.id)) {
      fail(`${ctx}.id: ID重複 (${c.id})`);
    } else {
      coffeeIds.add(c.id);
    }
    if (!roasterIds.has(c.roasterId)) {
      fail(`${ctx}.roasterId: roasters.json に存在しない (${c.roasterId})`);
    }
    assertStringArray(c.originIds, `${ctx}.originIds`, { unique: true });
    if (Array.isArray(c.originIds)) {
      c.originIds.forEach(oid => {
        if (!originIds.has(oid)) {
          fail(`${ctx}.originIds: origins.json に存在しない (${oid})`);
        }
      });
    }
    assertStringArray(c.aliases, `${ctx}.aliases`, { unique: true });
    if (!COFFEE_TYPES.has(c.coffeeType)) {
      fail(`${ctx}.coffeeType: 不正な値 (${c.coffeeType})`);
    }
    assertStringArray(c.varieties, `${ctx}.varieties`);
    if (!COFFEE_PROCESSES.has(c.process)) {
      fail(`${ctx}.process: 不正な値 (${c.process})`);
    }
    if (!ROAST_LEVELS.has(c.roastLevel)) {
      fail(`${ctx}.roastLevel: 不正な値 (${c.roastLevel})`);
    }
    assertStringArray(c.tastingNotes, `${ctx}.tastingNotes`);
    assertNullableUri(c.productUrl, `${ctx}.productUrl`);
    if (!COFFEE_STATUS.has(c.status)) {
      fail(`${ctx}.status: 不正な値 (${c.status})`);
    }
    assertStringArray(c.sourceUrls, `${ctx}.sourceUrls`, { uri: true });
    assertNullableDate(c.verifiedAt, `${ctx}.verifiedAt`);
  });
}

// 8. id_redirects.json 検証（提案A）
const allActiveIds = new Set([
  ...roasterIds,
  ...locationIds,
  ...originIds,
  ...coffeeIds,
]);
if (idRedirects && typeof idRedirects === 'object' && !Array.isArray(idRedirects)) {
  for (const [oldId, targetId] of Object.entries(idRedirects)) {
    if (allActiveIds.has(oldId)) {
      fail(`id_redirects: 旧ID "${oldId}" が現行マスタにまだ存在しています`);
    }
    if (!allActiveIds.has(targetId)) {
      fail(`id_redirects: リダイレクト先 "${targetId}" が現行マスタに存在しません`);
    }
    if (targetId in idRedirects) {
      fail(`id_redirects: 多段リダイレクト "${oldId}" -> "${targetId}" は禁止です（直接正規IDを指定してください）`);
    }
  }
}

// 9. metadata.json 検証
if (metadata && typeof metadata === 'object') {
  assertExactKeys(
    metadata,
    ['schemaVersion', 'dataVersion', 'updatedAt', 'counts', 'ocrMatchPolicy'],
    'metadata',
  );
  assertNullableDate(metadata.updatedAt, 'metadata.updatedAt');
  if (metadata.counts) {
    const expectedCounts = {
      countries: countries?.length ?? 0,
      roasters: roasters?.length ?? 0,
      roasterLocations: roasterLocations?.length ?? 0,
      origins: origins?.length ?? 0,
      coffees: coffees?.length ?? 0,
      idRedirects: Object.keys(idRedirects ?? {}).length,
    };
    for (const [k, v] of Object.entries(expectedCounts)) {
      if (metadata.counts[k] !== v) {
        fail(`metadata.counts.${k}: 期待値 ${v} に対し ${metadata.counts[k]} です`);
      }
    }
  }
  if (metadata.ocrMatchPolicy) {
    const { autoFillMinConfidence, candidateMinConfidence } = metadata.ocrMatchPolicy;
    if (
      typeof autoFillMinConfidence !== 'number' ||
      typeof candidateMinConfidence !== 'number' ||
      autoFillMinConfidence < candidateMinConfidence
    ) {
      fail('metadata.ocrMatchPolicy: autoFillMinConfidence >= candidateMinConfidence である必要があります');
    }
  }
}

if (errors.length > 0) {
  console.error(`\n[FAIL] coffee-master 検証で ${errors.length} 件のエラーが検出されました:\n`);
  errors.forEach((e, i) => console.error(`  ${i + 1}. ${e}`));
  process.exit(1);
}

console.log(
  `[PASS] coffee-master validation succeeded! (countries=${countries.length}, roasters=${roasters.length}, locations=${roasterLocations.length}, origins=${origins.length}, coffees=${coffees.length}, redirects=${Object.keys(idRedirects).length})`,
);
