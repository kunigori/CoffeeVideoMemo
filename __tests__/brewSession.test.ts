import {
  getDefaultBeanCatalog,
  type CoffeeBeanCatalogEntry,
} from '../src/domain/beanMatcher';
import {
  applyBeanCatalogEntryToSession,
  applyCustomBeanToSession,
  applyMasterRoasterAndOriginToSession,
  buildExportOverlayKeyframes,
  createBrewSessionFromCapture,
  resolvePlaybackTimelineState,
  updateSessionEquipment,
  updateSessionPourEvents,
  updateSessionPublication,
  updateSessionRecipe,
  updateSessionRoasterLocation,
} from '../src/domain/brewSession';
import {
  getRoasterLocationsByRoasterId,
} from '../src/domain/coffeeMaster';
import { COMMUNITY_PUBLIC_SESSIONS } from '../src/domain/communityBrewSamples';
import { resolvePlayableVideoUri } from '../src/features/library/screens/LibraryScreen';
import {
  buildMapPins,
  COMMUNITY_INDIVIDUAL_ZOOM_THRESHOLD,
  computeCoffeeJourneyStats,
  extractMapFilterOptions,
  filterMapSessions,
  getInitialRegionForMode,
  regionToZoomLevel,
  scaleRegionByFactor,
} from '../src/features/map/mapProjection';
import {
  createMemoryBrewSessionStorageAdapter,
  deleteBrewSession,
  loadAllLocalBrewSessions,
  saveBrewSession,
  setBrewSessionStorageAdapter,
  updateBrewSession,
} from '../src/repositories/brewSessionRepository';

describe('brewSession domain, repository & mapProjection', () => {
  const sampleBean: CoffeeBeanCatalogEntry = getDefaultBeanCatalog()[0]!;

  beforeEach(() => {
    setBrewSessionStorageAdapter(createMemoryBrewSessionStorageAdapter());
  });

  afterEach(() => {
    setBrewSessionStorageAdapter(null);
  });

  it('creates a BrewSession sidecar with location metadata and resolves playback timeline accurately', () => {
    const session = createBrewSessionFromCapture({
      sessionId: 'brew_test_001',
      recordedAtEpochMs: Date.parse('2026-12-01T08:00:00.000Z'),
      videoPath: 'ph://video-asset-001',
      storageStatus: 'persisted',
      width: 3840,
      height: 2160,
      fps: 30,
      durationMs: 120000,
      matchedBean: sampleBean,
      ocrConfidence: 0.92,
      scaleConnected: true,
      brewStartOffsetMs: 5000,
      scaleSamples: [
        { timestampMs: 0, weight: 0, flowRate: 0 },
        { timestampMs: 5000, weight: 2.0, flowRate: 2.8 },
        { timestampMs: 20000, weight: 45.0, flowRate: 0.0 },
        { timestampMs: 60000, weight: 160.0, flowRate: 3.1 },
        { timestampMs: 110000, weight: 240.0, flowRate: 0.0 },
      ],
      pourIntervals: [
        {
          pourIndex: 1,
          startMs: 5000,
          endMs: 20000,
          startWeightGrams: 0,
          endWeightGrams: 45,
          pouredGrams: 45,
        },
        {
          pourIndex: 2,
          startMs: 40000,
          endMs: 75000,
          startWeightGrams: 45,
          endWeightGrams: 160,
          pouredGrams: 115,
        },
      ],
    });

    expect(session.roaster.location?.country).toBe('Japan');
    expect(session.farm.location?.country).toBe('Ethiopia');
    expect(session.recipe.totalWaterGrams).toBe(240);
    expect(session.recipe.ratioLabel).toBe('1 : 16.0');
    expect(session.publication.visibility).toBe('private');

    const atBloom = resolvePlaybackTimelineState(session, 10000);
    expect(atBloom.activePourIndex).toBe(1);
    expect(atBloom.phase).toBe('bloom');
    expect(atBloom.brewElapsedMs).toBe(5000);

    const atMainPour = resolvePlaybackTimelineState(session, 60000);
    expect(atMainPour.activePourIndex).toBe(2);
    expect(atMainPour.weightGrams).toBe(160);
    expect(atMainPour.flowRateGramsPerSec).toBe(3.1);
  });

  it('persists, updates non-destructively, and deletes BrewSession JSON sidecars', async () => {
    const session = createBrewSessionFromCapture({
      sessionId: 'brew_repo_test',
      recordedAtEpochMs: Date.parse('2026-12-02T09:00:00.000Z'),
      videoPath: 'ph://original-video-path',
      storageStatus: 'persisted',
      width: 3840,
      height: 2160,
      fps: 30,
      durationMs: 90000,
      matchedBean: sampleBean,
      ocrConfidence: 0.88,
      scaleConnected: false,
      scaleSamples: [],
      pourIntervals: [],
    });

    await saveBrewSession(session);
    const loaded = await loadAllLocalBrewSessions();
    expect(loaded).toHaveLength(1);
    expect(loaded[0]?.sessionId).toBe('brew_repo_test');

    const updated = updateSessionPublication(
      {
        ...session,
        memo: {
          tastingNotes: '桃とジャスミン',
          brewNotes: '中細挽き',
          rating: 5,
        },
      },
      'public',
      '甘みが綺麗に出た',
    );
    await updateBrewSession(updated);

    const afterUpdate = await loadAllLocalBrewSessions();
    expect(afterUpdate[0]?.video.localPath).toBe('ph://original-video-path');
    expect(afterUpdate[0]?.memo.tastingNotes).toBe('桃とジャスミン');
    expect(afterUpdate[0]?.publication.uploadStatus).toBe('queued-wifi');

    await deleteBrewSession('brew_repo_test');
    expect(await loadAllLocalBrewSessions()).toHaveLength(0);
  });

  it('aggregates own pins by roaster/farm and clusters community pins below zoom threshold', () => {
    const own1 = createBrewSessionFromCapture({
      sessionId: 'own_1',
      recordedAtEpochMs: Date.parse('2026-12-03T07:00:00.000Z'),
      videoPath: 'ph://1',
      storageStatus: 'persisted',
      width: 3840,
      height: 2160,
      fps: 30,
      durationMs: 100000,
      matchedBean: sampleBean,
      ocrConfidence: 0.9,
      scaleConnected: true,
      scaleSamples: [],
      pourIntervals: [],
    });
    const own2 = { ...own1, sessionId: 'own_2' };
    const ownNoLocation = createBrewSessionFromCapture({
      sessionId: 'own_unknown',
      recordedAtEpochMs: Date.parse('2026-12-04T07:00:00.000Z'),
      videoPath: 'ph://3',
      storageStatus: 'persisted',
      width: 3840,
      height: 2160,
      fps: 30,
      durationMs: 100000,
      matchedBean: null,
      ocrConfidence: null,
      scaleConnected: false,
      scaleSamples: [],
      pourIntervals: [],
    });

    // 自分の記録のみ：同一ロースター2件は1ピンに集約、位置未確定は除外
    const ownOnlyPins = buildMapPins({
      ownSessions: [own1, own2, ownNoLocation],
      communitySessions: COMMUNITY_PUBLIC_SESSIONS,
      mode: 'roaster',
      showCommunityLayer: false,
      zoomLevel: 1,
    });
    expect(ownOnlyPins).toHaveLength(1);
    expect(ownOnlyPins[0]?.kind).toBe('self');
    expect(ownOnlyPins[0]?.sessions).toHaveLength(2);

    // 他人レイヤーON + 広域ズーム(1): クラスター集約
    const clusteredPins = buildMapPins({
      ownSessions: [own1],
      communitySessions: COMMUNITY_PUBLIC_SESSIONS,
      mode: 'roaster',
      showCommunityLayer: true,
      zoomLevel: 1,
    });
    expect(clusteredPins.some(p => p.kind === 'cluster')).toBe(true);
    expect(clusteredPins.some(p => p.kind === 'community')).toBe(false);

    // ズームしきい値到達時: 個別公開ピンへ展開
    const zoomedPins = buildMapPins({
      ownSessions: [own1],
      communitySessions: COMMUNITY_PUBLIC_SESSIONS,
      mode: 'roaster',
      showCommunityLayer: true,
      zoomLevel: COMMUNITY_INDIVIDUAL_ZOOM_THRESHOLD,
    });
    expect(zoomedPins.some(p => p.kind === 'cluster')).toBe(false);
    expect(zoomedPins.filter(p => p.kind === 'community').length).toBeGreaterThanOrEqual(
      2,
    );

    // Google Maps リージョン -> 論理ズームレベル換算と拡大縮小
    const initialRoaster = getInitialRegionForMode('roaster');
    expect(regionToZoomLevel(initialRoaster, 'roaster')).toBe(1);
    const zoomedIn = scaleRegionByFactor(initialRoaster, 0.5);
    expect(regionToZoomLevel(zoomedIn, 'roaster')).toBeGreaterThanOrEqual(
      COMMUNITY_INDIVIDUAL_ZOOM_THRESHOLD,
    );
  });

  it('normalizes local video file paths and asset URIs for react-native-video', () => {
    expect(resolvePlayableVideoUri('/var/mobile/video.mp4')).toBe(
      'file:///var/mobile/video.mp4',
    );
    expect(resolvePlayableVideoUri('file:///tmp/test.mp4')).toBe(
      'file:///tmp/test.mp4',
    );
    expect(resolvePlayableVideoUri('ph://ABC-123')).toBe('ph://ABC-123');
    expect(resolvePlayableVideoUri('content://media/external/video/1')).toBe(
      'content://media/external/video/1',
    );
    expect(resolvePlayableVideoUri('   ')).toBeNull();
    expect(resolvePlayableVideoUri(null)).toBeNull();
  });

  it('supports non-destructive post-editing of bean catalog, recipe, pour events, equipment, and builds export overlay cues', () => {
    const catalog = getDefaultBeanCatalog();
    const kurasuGuatemala = catalog.find(
      c => c.id === 'coffee-kurasu-guatemala-el-injerto',
    )!;

    let session = createBrewSessionFromCapture({
      sessionId: 'brew_edit_001',
      recordedAtEpochMs: Date.parse('2026-12-08T08:00:00.000Z'),
      videoPath: 'file:///tmp/original.mp4',
      storageStatus: 'temporary',
      width: 3840,
      height: 2160,
      fps: 30,
      durationMs: 150000,
      matchedBean: null,
      ocrConfidence: null,
      scaleConnected: false,
      scaleSamples: [],
      pourIntervals: [],
    });

    // 1. 豆マスタ手動確定 → ロースター・農園・位置情報も連動更新
    session = applyBeanCatalogEntryToSession(session, kurasuGuatemala, 1.0);
    expect(session.beans.catalogId).toBe('coffee-kurasu-guatemala-el-injerto');
    expect(session.roaster.locationId).toBe('location-kurasu-kyoto-stand');
    expect(session.roaster.location?.region).toBe('Kyoto / Shimogyo');
    expect(session.farm.location?.country).toBe('Guatemala');

    // 2. レシピ事後修正 → 抽出比率自動計算
    session = updateSessionRecipe(session, {
      doseGrams: 16,
      totalWaterGrams: 256,
      waterTempC: 90,
    });
    expect(session.recipe.ratioLabel).toBe('1 : 16.0');
    expect(session.recipe.waterTempC).toBe(90);

    // 3. 投数タイムスタンプ事後修正（順序逆で入れても開始時刻順にソート・再採番）
    session = updateSessionPourEvents(session, [
      { startMs: 40000, endMs: 75000, pouredGrams: 120 },
      { startMs: 5000, endMs: 20000, pouredGrams: 46 },
    ]);
    expect(session.pourEvents).toHaveLength(2);
    expect(session.pourEvents[0]?.pourIndex).toBe(1);
    expect(session.pourEvents[0]?.startMs).toBe(5000);
    expect(session.timing.brewStartOffsetMs).toBe(5000);

    // 4. 器具事後修正
    session = updateSessionEquipment(session, {
      millName: 'Comandante C40 MK4',
      dripperName: 'HARIO V60 01 Ceramic',
    });
    expect(session.equipment.mill.status).toBe('detected');
    expect(session.equipment.dripper.name).toBe('HARIO V60 01 Ceramic');

    // 原本動画パスは一切上書きされていないこと
    expect(session.video.localPath).toBe('file:///tmp/original.mp4');

    // 5. オフライン書き出しオーバーレイ設計図の生成
    const exportSpec = buildExportOverlayKeyframes(session);
    expect(exportSpec.brandTitle).toBe('COFFEE VIDEO MEMO');
    expect(exportSpec.cues).toHaveLength(2);
    expect(exportSpec.cues[0]?.startSec).toBe(5);
    expect(exportSpec.cues[0]?.staggerDelaySec).toBe(0.08);
  });

  it('カタログ外のカスタム豆登録・実測FPS記録・MAPコーヒー遍歴/フィルターが正しく動作する', () => {
    let session = createBrewSessionFromCapture({
      recordedAtEpochMs: Date.parse('2026-12-09T10:00:00.000Z'),
      videoPath: 'file:///tmp/custom.mp4',
      storageStatus: 'persisted',
      width: 3840,
      height: 2160,
      fps: 30,
      measuredAvgFps: 29.8,
      durationMs: 90000,
      matchedBean: null,
      ocrConfidence: null,
      scaleConnected: false,
      scaleSamples: [],
      pourIntervals: [],
    });

    expect(session.video.measuredAvgFps).toBe(29.8);

    session = applyCustomBeanToSession(session, {
      roasterName: 'Glitch Coffee',
      beanName: 'Colombia Huila Pink Bourbon',
      country: 'Colombia',
      farmName: 'Finca El Paraiso',
      process: 'Thermal Shock Washed',
    });

    expect(session.beans.catalogId).toBeNull();
    expect(session.beans.status).toBe('detected');
    expect(session.beans.displaySummary).toBe(
      'Colombia Huila Pink Bourbon / Glitch Coffee',
    );
    expect(session.roaster.name).toBe('Glitch Coffee');
    expect(session.farm.name).toBe('Finca El Paraiso');

    const stats = computeCoffeeJourneyStats([session]);
    expect(stats).toEqual({
      totalBrews: 1,
      uniqueRoasters: 1,
      uniqueCountries: 1,
      uniqueFarms: 1,
    });

    const opts = extractMapFilterOptions([session, ...COMMUNITY_PUBLIC_SESSIONS]);
    expect(opts.countries).toContain('Colombia');
    expect(opts.processes).toContain('Thermal Shock Washed');

    const filtered = filterMapSessions([session, ...COMMUNITY_PUBLIC_SESSIONS], {
      country: 'Colombia',
      process: 'Thermal Shock Washed',
    });
    expect(filtered).toHaveLength(1);
    expect(filtered[0]?.sessionId).toBe(session.sessionId);
  });

  it('allows switching roaster branch location (e.g. PHILOCOFFEA / SAZA COFFEE) and reflects the chosen pin on Roaster MAP', () => {
    const base = createBrewSessionFromCapture({
      sessionId: 'brew_philo_inmaculada',
      recordedAtEpochMs: Date.parse('2026-12-09T11:00:00.000Z'),
      videoPath: 'file:///tmp/philo.mp4',
      storageStatus: 'persisted',
      width: 3840,
      height: 2160,
      fps: 30,
      durationMs: 120000,
      matchedBean: null,
      ocrConfidence: null,
      scaleConnected: false,
      scaleSamples: [],
      pourIntervals: [],
    });

    // 1. PHILOCOFFEA × Inmaculada をマスタから適用 → デフォルトで isPrimary: true (201 船橋)
    const applied = applyMasterRoasterAndOriginToSession(base, {
      roasterId: 'roaster-philocoffea',
      originId: 'origin-colombia-inmaculada',
    });
    expect(applied.roaster.id).toBe('roaster-philocoffea');
    expect(applied.roaster.locationId).toBe('location-philocoffea-201');
    expect(applied.roaster.locationName).toBe('PHILOCOFFEA 201 船橋');
    expect(applied.farm.id).toBe('origin-colombia-inmaculada');
    expect(applied.farm.location?.country).toBe('Colombia');

    // 2. ユーザーが PHILOCOFFEA の別拠点（本社・新焙煎所）へ変更
    const philoLocs = getRoasterLocationsByRoasterId('roaster-philocoffea');
    const roasteryBranch = philoLocs.find(
      l => l.id === 'location-philocoffea-roastery',
    )!;
    expect(roasteryBranch).toBeDefined();

    const moved = updateSessionRoasterLocation(applied, roasteryBranch);
    expect(moved.roaster.locationId).toBe('location-philocoffea-roastery');
    expect(moved.roaster.locationName).toBe('PHILOCOFFEA 本社・新焙煎所');
    // 原本動画・農園情報は維持される
    expect(moved.video.localPath).toBe('file:///tmp/philo.mp4');
    expect(moved.farm.id).toBe('origin-colombia-inmaculada');

    // 3. 同一ロースターでも別拠点を選んだ2つのセッションは別々のピンとして描画される
    const sazaBase = applyMasterRoasterAndOriginToSession(base, {
      roasterId: 'roaster-saza-coffee',
      originId: 'origin-colombia-inmaculada',
    });
    const sazaLocs = getRoasterLocationsByRoasterId('roaster-saza-coffee');
    const shinagawa = sazaLocs.find(l => l.id === 'location-saza-shinagawa')!;
    const sazaShinagawa = updateSessionRoasterLocation(
      { ...sazaBase, sessionId: 'brew_saza_shinagawa' },
      shinagawa,
    );

    if (sazaBase.roaster.location && sazaShinagawa.roaster.location) {
      const pins = buildMapPins({
        ownSessions: [sazaBase, sazaShinagawa],
        communitySessions: [],
        mode: 'roaster',
        showCommunityLayer: false,
        zoomLevel: 2,
      });
      expect(pins).toHaveLength(2);
      expect(pins.map(p => p.id)).toEqual(
        expect.arrayContaining([
          'self_roaster_location-saza-hitachinaka',
          'self_roaster_location-saza-shinagawa',
        ]),
      );
    }
  });
});
