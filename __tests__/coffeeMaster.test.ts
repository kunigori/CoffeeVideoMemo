import {
  buildCoffeeMasterIndex,
  classifyOcrConfidence,
  findOriginById,
  getDefaultCoffeeMasterIndex,
  getRoasterLocationsByRoasterId,
  matchMasterEntitiesFromOcr,
  resolveMasterId,
  resolveOriginEffectiveLocation,
  resolveRoasterPrimaryLocation,
  roasterLocationToGeoLocation,
  searchOrigins,
  searchRoasters,
} from '../src/domain/coffeeMaster';

describe('coffee-master normalized domain (id_redirects, parentOriginId fallback, per-entity OCR match)', () => {
  it('デフォルトの coffee-master JSON 群を読み込み、ロースター・店舗・生産地をID結合できる', () => {
    const index = getDefaultCoffeeMasterIndex();
    expect(index.roastersById.size).toBe(index.metadata.counts.roasters);
    expect(index.locationsById.size).toBe(
      index.metadata.counts.roasterLocations,
    );
    expect(index.originsById.size).toBe(index.metadata.counts.origins);
    expect(index.countriesByCode.size).toBe(index.metadata.counts.countries);

    const glitchPrimary = resolveRoasterPrimaryLocation('roaster-glitch', index);
    expect(glitchPrimary?.id).toBe('location-glitch-jimbocho');
    expect(glitchPrimary?.isPrimary).toBe(true);

    const glitchBranches = index.locationsByRoasterId.get('roaster-glitch') ?? [];
    expect(glitchBranches.length).toBeGreaterThanOrEqual(4);
  });

  it('提案A: id_redirects により重複統合された旧農園IDから正規の農園レコードを安全解決する', () => {
    const base = getDefaultCoffeeMasterIndex();
    const customIndex = buildCoffeeMasterIndex({
      idRedirects: {
        'origin-colombia-finca-el-diviso': 'origin-colombia-el-diviso',
        'origin-colombia-huila-el-diviso': 'origin-colombia-el-diviso',
      },
    });

    expect(
      resolveMasterId(
        'origin-colombia-finca-el-diviso',
        customIndex.idRedirects,
      ),
    ).toBe('origin-colombia-el-diviso');

    const resolved = findOriginById(
      'origin-colombia-huila-el-diviso',
      customIndex,
    );
    expect(resolved?.id).toBe('origin-colombia-el-diviso');
    expect(resolved?.name).toBe('Finca El Diviso');
    expect(base.originsById.has('origin-colombia-el-diviso')).toBe(true);
  });

  it('CoE の農園を農園名・生産者名で検索でき、地域の代表点を農園座標と区別する', () => {
    const index = getDefaultCoffeeMasterIndex();
    const farms = Array.from(index.originsById.values()).filter(
      o =>
        o.type === 'farm' &&
        o.sourceUrls.some(url =>
          url.startsWith('https://farmdirectory.cupofexcellence.org/listing/'),
        ),
    );
    expect(farms.length).toBeGreaterThanOrEqual(200);
    for (const farm of farms) {
      expect(farm.producers[0]?.name).toBeTruthy();
      if (farm.location.precision !== 'unknown') {
        continue;
      }
      const parent = index.originsById.get(farm.parentOriginId ?? '');
      expect(parent?.countryCode).toBe(farm.countryCode);
      expect(parent?.type).toBe('region');
      const effective = resolveOriginEffectiveLocation(farm.id, index);
      expect(effective?.resolvedFromOriginId).toBe(parent?.id);
      expect(['region', 'locality']).toContain(effective?.location.precision);
      expect(effective?.location.sourceUrl).toBeTruthy();
    }
    for (const query of ['Munascca', 'Lidia Venero']) {
      expect(searchOrigins(query).map(o => o.id)).toContain(
        'origin-peru-munasccachay',
      );
    }
    expect(searchOrigins('卓武山').map(o => o.id)).toContain(
      'origin-taiwan-zhuo-wu-mountain-coffee-farm',
    );
  });

  it('農園の概算座標は親地域と区別して出典を保持する', () => {
    const index = getDefaultCoffeeMasterIndex();
    const farms = Array.from(index.originsById.values()).filter(
      o => o.type === 'farm' || o.type === 'estate',
    );
    for (const farm of farms) {
      const effective = resolveOriginEffectiveLocation(farm.id, index);
      if (farm.location.precision === 'unknown') {
        expect(farm.location.latitude).toBeNull();
        expect(farm.location.longitude).toBeNull();
        expect(effective?.resolvedFromOriginId).not.toBe(farm.id);
        continue;
      }
      expect(['approximate', 'exact']).toContain(farm.location.precision);
      expect(farm.location.sourceUrl).toMatch(/^https?:/);
      expect(farm.sourceUrls).toContain(farm.location.sourceUrl);
      expect(farm.location.verifiedAt).toBeTruthy();
      expect(effective?.resolvedFromOriginId).toBe(farm.id);
      expect(effective?.location).toEqual(farm.location);
    }
    expect(resolveOriginEffectiveLocation('origin-colombia-el-diviso', index)?.location)
      .toMatchObject({ latitude: 1.802111, longitude: -76.197583, precision: 'approximate' });
    expect(resolveOriginEffectiveLocation('origin-brazil-faf', index)?.location)
      .toMatchObject({ latitude: -21.4378, longitude: -46.81397 });
  });

  it('農園固有座標が unknown の場合、parentOriginId 経由で親地域の代表座標と precision を誠実に解決する', () => {
    // 補完前のデータを再現し、マスタ更新後も親地域へのフォールバックを検証する。
    const index = buildCoffeeMasterIndex({
      origins: Array.from(getDefaultCoffeeMasterIndex().originsById.values()).map(
        origin => origin.id === 'origin-colombia-el-diviso'
          ? {
              ...origin,
              location: {
                latitude: null, longitude: null, precision: 'unknown' as const,
                sourceUrl: null, verifiedAt: null,
              },
            }
          : origin,
      ),
    });
    const elDiviso = findOriginById('origin-colombia-el-diviso', index);
    expect(elDiviso?.location.precision).toBe('unknown');
    expect(elDiviso?.location.latitude).toBeNull();

    const effective = resolveOriginEffectiveLocation(
      'origin-colombia-el-diviso',
      index,
    );
    expect(effective).not.toBeNull();
    expect(effective?.resolvedFromOriginId).toBe('origin-colombia-huila');
    expect(effective?.location.precision).toBe('region');
    expect(typeof effective?.location.latitude).toBe('number');
  });

  it('提案B: OCR照合結果を roasterMatch / originMatch / coffeeMatch 別にスコア・判定(0.95/0.70)で返す', () => {
    expect(classifyOcrConfidence(0.98)).toBe('auto');
    expect(classifyOcrConfidence(0.82)).toBe('candidate');
    expect(classifyOcrConfidence(0.65)).toBe('unmatched');

    const index = getDefaultCoffeeMasterIndex();
    // 1. 商品登録済み（GLITCH × El Diviso）は roaster / origin / coffee すべて自動特定される
    const matched = matchMasterEntitiesFromOcr(
      ['GLITCH COFFEE', 'COLOMBIA', 'HUILA', 'EL DIVISO', 'NESTOR LASSO'],
      index,
    );
    expect(matched.roasterMatch.id).toBe('roaster-glitch');
    expect(matched.roasterMatch.decision).toBe('auto');
    expect(matched.originMatch.id).toBe('origin-colombia-el-diviso');
    expect(matched.originMatch.decision).toBe('auto');
    expect(matched.coffeeMatch.id).toBe('coffee-glitch-colombia-el-diviso');
    expect(matched.coffeeMatch.decision).toBe('auto');

    // 2. 商品未登録の組み合わせ（PHILOCOFFEA × Inmaculada）でもロースター・農園は独立特定される
    const unregisteredCombo = matchMasterEntitiesFromOcr(
      ['PHILOCOFFEA', 'COLOMBIA', 'INMACULADA'],
      index,
    );
    expect(unregisteredCombo.roasterMatch.id).toBe('roaster-philocoffea');
    expect(unregisteredCombo.roasterMatch.decision).toBe('auto');
    expect(unregisteredCombo.originMatch.id).toBe('origin-colombia-inmaculada');
    expect(unregisteredCombo.originMatch.decision).toBe('auto');
    expect(unregisteredCombo.coffeeMatch.id).toBeNull();
    expect(unregisteredCombo.coffeeMatch.method).toBe('not_found');

    // ロースターだけ特定でき、農園名が読めなかったケース
    const roasterOnly = matchMasterEntitiesFromOcr(
      ['LEAVES COFFEE', 'LIGHT ROAST', '200G'],
      index,
    );
    expect(roasterOnly.roasterMatch.id).toBe('roaster-leaves');
    expect(roasterOnly.roasterMatch.decision).toBe('auto');
    expect(roasterOnly.originMatch.id).toBeNull();
    expect(roasterOnly.originMatch.decision).toBe('unmatched');
  });

  it('全拠点の座標を地図・店舗案内から追跡でき、検索・拠点切替ができる', () => {
    const index = getDefaultCoffeeMasterIndex();
    for (const loc of index.locationsById.values()) {
      expect(loc.location.precision).not.toBe('unknown');
      expect(typeof loc.location.latitude).toBe('number');
      expect(typeof loc.location.longitude).toBe('number');
      const source = loc.location.sourceUrl ?? '';
      if (source.startsWith('https://www.openstreetmap.org/')) {
        expect(source).toMatch(/\/(node|way|relation)\/\d+$/);
        continue;
      }
      expect(loc.address).toBeTruthy();
      expect(loc.location.verifiedAt).toBeTruthy();
      expect(loc.sourceUrls).toContain(source);
      expect(source).toMatch(/^https:\/\//);
      const brand = index.roastersById.get(loc.roasterId);
      if (source.startsWith('https://msearch.gsi.go.jp/address-search/AddressSearch?q=')) {
        expect(loc.countryCode).toBe('JP');
        expect(['locality', 'approximate']).toContain(loc.location.precision);
        expect(decodeURIComponent(source)).toContain(loc.city);
        expect(loc.sourceUrls.some(url => url !== source)).toBe(true);
        continue;
      }
      expect(['exact', 'approximate']).toContain(loc.location.precision);
      if (source.startsWith('https://specialtycoffee.info/cafes/')) {
        expect(loc.location.precision).toBe('approximate');
        expect(brand?.sourceUrls).toContain(source);
        expect(loc.countryCode).toBe(brand?.countryCode);
        expect(loc.city).toBeTruthy();
        continue;
      }
      if (source === 'https://coffeescholars.com/wp-content/themes/coffeescholars/assets/data/roasters.json') {
        expect(loc.countryCode).toBe('US');
        expect(loc.location.precision).toBe('approximate');
        expect(loc.website).toMatch(/^https:\/\//);
        expect(loc.sourceUrls).toContain(loc.website);
        expect(loc.address).toContain(loc.city);
        continue;
      }
      if (loc.id.startsWith('location-jp-typica-')) {
        const listing = loc.sourceUrls.find(url =>
          url.startsWith('https://typica.coffee/ja/locations/'),
        );
        expect(listing).toBeTruthy();
        expect(index.roastersById.get(loc.roasterId)?.sourceUrls).toContain(listing);
        expect(loc.countryCode).toBe('JP');
        expect(loc.location.precision).toBe('exact');
        expect(source).toMatch(/^https:\/\/(maps\.app\.goo\.gl\/|goo\.gl\/maps\/)[\w-]+$/);
        continue;
      }
      const official = loc.website?.match(/^https?:\/\/[^/]+\//)?.[0];
      expect(official).toBeTruthy();
      expect(loc.sourceUrls.some(url => official && url.startsWith(official))).toBe(true);
      if (source === 'https://coffeegift.jp/') {
        expect(loc.id).toMatch(/^location-jp-mamesaku-\d+$/);
        expect(loc.location.precision).toBe('approximate');
        expect(loc.countryCode).toBe('JP');
        expect(loc.address).toContain(loc.city);
        expect(index.roastersById.get(loc.roasterId)?.sourceUrls).toContain(source);
        continue;
      }
      if (official && !source.startsWith(official)) {
        expect(source).toMatch(/^https:\/\/(maps\.app\.goo\.gl\/|goo\.gl\/maps\/)[\w-]+$/);
        expect(loc.location.precision).toBe('exact');
      }
    }

    const philoLocs = getRoasterLocationsByRoasterId('roaster-philocoffea', index);
    expect(philoLocs.length).toBeGreaterThanOrEqual(3);
    expect(philoLocs[0]?.id).toBe('location-philocoffea-201');
    expect(philoLocs[0]?.isPrimary).toBe(true);
    expect(roasterLocationToGeoLocation(philoLocs[0], index)?.country).toBe('Japan');

    const sazaHits = searchRoasters('saza', 5, index);
    expect(sazaHits.some(r => r.id === 'roaster-saza-coffee')).toBe(true);
    expect(searchRoasters('SOT COFFEE', 5, index).map(r => r.id)).toContain(
      'roaster-sot-coffee',
    );
    expect(getRoasterLocationsByRoasterId('roaster-sot-coffee', index))
      .toHaveLength(4);

    const inmaculadaHits = searchOrigins('inmaculada', 5, index);
    expect(inmaculadaHits.some(o => o.id === 'origin-colombia-inmaculada')).toBe(
      true,
    );
  });

  it('SHRUB の名古屋2店舗と桑名の焙煎本店を同じブランドから選べる', () => {
    const index = getDefaultCoffeeMasterIndex();
    for (const query of ['SHRUB', 'シュラブ', 'SHRUB COFFEE FUSHIMI']) {
      expect(searchRoasters(query, 5, index)[0]?.id).toBe('roaster-shrub');
    }
    const stores = getRoasterLocationsByRoasterId('roaster-shrub', index);
    expect(stores[0]).toMatchObject({ city: '桑名市', isPrimary: true });
    expect(stores[0].types).toContain('roastery');
    expect(stores.filter(s => s.region === 'Aichi').map(s => s.name).sort())
      .toEqual(['SHRUB COFFEE FUSHIMI', 'SHRUB COFFEE NAGOYA']);
  });
});
