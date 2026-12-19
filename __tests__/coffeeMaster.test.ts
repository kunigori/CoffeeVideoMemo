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

  it('農園固有座標が unknown の場合、parentOriginId 経由で親地域の代表座標と precision を誠実に解決する', () => {
    const index = getDefaultCoffeeMasterIndex();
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

  it('全ロースター拠点に OpenStreetMap 出典付き座標が入り、検索・拠点切替APIが正しく機能する', () => {
    const index = getDefaultCoffeeMasterIndex();
    for (const loc of index.locationsById.values()) {
      expect(loc.location.precision).not.toBe('unknown');
      expect(typeof loc.location.latitude).toBe('number');
      expect(typeof loc.location.longitude).toBe('number');
      expect(loc.location.sourceUrl).toMatch(/^https:\/\/www\.openstreetmap\.org\//);
    }

    const philoLocs = getRoasterLocationsByRoasterId('roaster-philocoffea', index);
    expect(philoLocs.length).toBeGreaterThanOrEqual(3);
    expect(philoLocs[0]?.id).toBe('location-philocoffea-201');
    expect(philoLocs[0]?.isPrimary).toBe(true);
    expect(roasterLocationToGeoLocation(philoLocs[0], index)?.country).toBe('Japan');

    const sazaHits = searchRoasters('saza', 5, index);
    expect(sazaHits.some(r => r.id === 'roaster-saza-coffee')).toBe(true);

    const inmaculadaHits = searchOrigins('inmaculada', 5, index);
    expect(inmaculadaHits.some(o => o.id === 'origin-colombia-inmaculada')).toBe(
      true,
    );
  });
});
