import {
  getDefaultBeanCatalog,
  type CoffeeBeanCatalogEntry,
} from '../src/domain/beanMatcher';
import {
  applyBeanCatalogEntryToSession,
  applyCustomBeanToSession,
  applyMasterRoasterAndOriginToSession,
  BREW_PROCESS_EVENT_TYPES,
  BREW_SESSION_SCHEMA_VERSION,
  buildExportOverlayKeyframes,
  createBrewSessionFromCapture,
  deleteProcessEventByUser,
  getPourStageLabel,
  mergeReanalysisIntoSession,
  migrateBrewSession,
  ProcessEvent,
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
  createMemoryAppSettingsAdapter,
  loadAppSettings,
  saveAppSettings,
  setAppSettingsStorageAdapter,
} from '../src/repositories/appSettingsRepository';
import {
  BrewSessionPersistenceError,
  createMemoryBrewSessionStorageAdapter,
  createUnavailableBrewSessionStorageAdapter,
  deleteBrewSession,
  loadAllLocalBrewSessions,
  loadAllLocalBrewSessionsWithReport,
  readSessionTelemetryJsonl,
  resolveRelativeSessionPath,
  saveBrewSession,
  saveSessionTelemetryJsonl,
  setBrewSessionStorageAdapter,
  toRelativeSessionPath,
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
      doseGrams: 15,
      doseSource: 'measured',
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
        {
          pourIndex: 3,
          startMs: 85000,
          endMs: 110000,
          startWeightGrams: 160,
          endWeightGrams: 240,
          pouredGrams: 80,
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

  // =========================================================================
  // Phase B — 15必須テストケース（DATA_SCHEMA.md / IMPLEMENTATION_PLAN.md §3）
  // =========================================================================

  it('[Cases 1, 2, 3, 12] excludes 120g rinse, never fabricates 15g/92C, and excludes post-drawdown footage from brewDurationMs', () => {
    expect(BREW_PROCESS_EVENT_TYPES).toHaveLength(24);
    expect(getPourStageLabel(3)).toBe('POUR 3 (3投目)');
    expect(getPourStageLabel(5)).toBe('POUR 5 (5投目)');

    const session = createBrewSessionFromCapture({
      sessionId: 'brew_v2_accuracy',
      recordedAtEpochMs: Date.parse('2026-12-19T08:00:00.000Z'),
      videoPath: 'ph://v2-accuracy',
      storageStatus: 'persisted',
      width: 3840,
      height: 2160,
      fps: 30,
      durationMs: 240000, // 4分間撮影（抽出終了後に90秒撮影継続）
      matchedBean: null,
      ocrConfidence: null,
      scaleConnected: true,
      // 豆重量も水温も未計測・未入力（目標レシピのみ別途設定）
      targetDoseGrams: 15,
      targetWaterTempC: 92,
      scaleSamples: [
        { timestampMs: 5000, weight: 120, flowRate: 0, weighingPurpose: 'rinse_water' },
        { timestampMs: 15000, weight: 0, flowRate: 0, weighingPurpose: 'brew_water' },
        { timestampMs: 145000, weight: 250, flowRate: 0, weighingPurpose: 'brew_water' },
        // 未Tareの器具が乗るなどで最大重量が 390g になったケースでも totalWaterGrams に混入しない
        { timestampMs: 200000, weight: 390, flowRate: 0, weighingPurpose: 'equipment' },
      ],
      rinsePours: [
        {
          startMs: 1000,
          endMs: 9000,
          startWeightGrams: 0,
          endWeightGrams: 120,
          rinsedGrams: 120,
        },
      ],
      pourIntervals: [
        { pourIndex: 1, startMs: 20000, endMs: 32000, startWeightGrams: 0, endWeightGrams: 50, pouredGrams: 50 },
        { pourIndex: 2, startMs: 55000, endMs: 80000, startWeightGrams: 50, endWeightGrams: 150, pouredGrams: 100 },
        { pourIndex: 3, startMs: 100000, endMs: 125000, startWeightGrams: 150, endWeightGrams: 250, pouredGrams: 100 },
      ],
      brewStartOffsetMs: 20000,
      brewEndOffsetMs: 150000, // 2:30時点で抽出終了（残り90秒は後片付け映像）
    });

    expect(session.schemaVersion).toBe(BREW_SESSION_SCHEMA_VERSION);
    // [Case 1] リンス120g + 本抽出250g -> 総抽出湯量は厳密に250g（maxWeight=390gやリンスを含めない）
    expect(session.recipe.totalWaterGrams).toBe(250);
    expect(session.actualSummary?.totalBrewWaterGrams.value).toBe(250);
    expect(session.actualSummary?.totalBrewWaterGrams.source).toBe('measured');
    expect(session.actualSummary?.rinseWaterGrams.value).toBe(120);

    // [Case 2] 豆重量未計測時に 15g が実測値として捏造されない
    expect(session.recipe.doseGrams).toBeNull();
    expect(session.actualSummary?.doseGrams.value).toBeNull();
    expect(session.actualSummary?.doseGrams.source).toBe('unknown');
    expect(session.targetRecipe?.doseGrams.value).toBe(15);
    expect(session.targetRecipe?.doseGrams.source).toBe('configured');

    // [Case 3] 水温未入力時に 92℃ が実測値として捏造されない
    expect(session.recipe.waterTempC).toBeNull();
    expect(session.actualSummary?.waterTempC.value).toBeNull();
    expect(session.actualSummary?.waterTempC.source).toBe('unknown');
    expect(session.targetRecipe?.waterTempC.value).toBe(92);
    expect(session.targetRecipe?.waterTempC.source).toBe('configured');

    // [Case 12] 抽出後時間(150s..240s)が抽出時間に含まれない
    expect(session.timing.recordingDurationMs).toBe(240000);
    expect(session.timing.brewStartOffsetMs).toBe(20000);
    expect(session.timing.brewEndOffsetMs).toBe(150000);
    expect(session.timing.brewDurationMs).toBe(130000); // 150s - 20s（240s - 20s = 220s ではない！）
  });

  it('[Cases 4, 5, 6, 7, 9] supports concurrent grinding + rinse, 5-pour recipe, immersion + release_valve, and BLE data gaps', () => {
    const concurrentEvents: ProcessEvent[] = [
      {
        eventId: 'ev_grind_1',
        eventType: 'grinding',
        startMs: 3000,
        endMs: 28000,
        pourIndex: null,
        metrics: {},
        source: 'estimated',
        confidence: 0.88,
        evidenceIds: ['audio_grind_01'],
        recognitionModelVersion: 'audio-v1',
        confirmationStatus: 'unconfirmed',
        revision: 1,
      },
      {
        eventId: 'ev_rinse_concurrent',
        eventType: 'paper_rinse',
        startMs: 10000, // グラインド(3s..28s)と重複時間帯で同時進行
        endMs: 20000,
        pourIndex: null,
        metrics: { deltaWeightGrams: 100, weighingPurpose: 'rinse_water' },
        source: 'measured',
        confidence: 0.95,
        evidenceIds: [],
        recognitionModelVersion: null,
        confirmationStatus: 'unconfirmed',
        revision: 1,
      },
    ];

    const session = createBrewSessionFromCapture({
      sessionId: 'brew_concurrent_5pour',
      recordedAtEpochMs: Date.parse('2026-12-19T09:00:00.000Z'),
      videoPath: 'ph://concurrent',
      storageStatus: 'persisted',
      width: 3840,
      height: 2160,
      fps: 30,
      durationMs: 220000,
      matchedBean: sampleBean,
      ocrConfidence: 0.9,
      scaleConnected: true,
      scaleSamples: [],
      pourIntervals: [
        { pourIndex: 1, startMs: 35000, endMs: 47000, startWeightGrams: 0, endWeightGrams: 60, pouredGrams: 60 },
        { pourIndex: 2, startMs: 70000, endMs: 84000, startWeightGrams: 60, endWeightGrams: 120, pouredGrams: 60 },
        { pourIndex: 3, startMs: 105000, endMs: 119000, startWeightGrams: 120, endWeightGrams: 180, pouredGrams: 60 },
        { pourIndex: 4, startMs: 140000, endMs: 154000, startWeightGrams: 180, endWeightGrams: 240, pouredGrams: 60 },
        { pourIndex: 5, startMs: 175000, endMs: 189000, startWeightGrams: 240, endWeightGrams: 300, pouredGrams: 60 },
      ],
      immersions: [
        { startMs: 35000, endMs: 120000, weightAtStartGrams: 0, weightAtReleaseGrams: 180 },
      ],
      extraProcessEvents: concurrentEvents,
      dataGaps: [
        { startMs: 90000, endMs: 98000, reason: 'ble_disconnect' },
      ],
    });

    // [Case 4] 5投式がすべて保持される
    expect(session.pourEvents).toHaveLength(5);
    expect(session.recipe.totalWaterGrams).toBe(300);
    // [Case 6] 同時進行グラインド＋リンスが重複保持され、グラインド時間が独立集計される
    expect(session.timing.grindDurationMs).toBe(25000);
    expect(session.actualSummary?.rinseWaterGrams.value).toBe(100);
    expect(session.processEvents?.some(e => e.eventType === 'grinding')).toBe(true);
    expect(session.processEvents?.some(e => e.eventType === 'paper_rinse')).toBe(true);
    // [Case 7] 浸漬 + release_valve が記録される
    expect(session.processEvents?.some(e => e.eventType === 'immersion')).toBe(true);
    expect(session.processEvents?.some(e => e.eventType === 'release_valve')).toBe(true);
    // [Case 9] BLE欠損区間が dataGaps にそのまま記録される
    expect(session.telemetryMeta?.dataGaps).toEqual([
      { startMs: 90000, endMs: 98000, reason: 'ble_disconnect' },
    ]);
  });

  it('keeps interrupted pour amounts unknown instead of reporting a partial total', () => {
    const session = createBrewSessionFromCapture({
      sessionId: 'interrupted-pour', recordedAtEpochMs: 0, videoPath: '/tmp/brew.mp4',
      storageStatus: 'persisted', width: 3840, height: 2160, fps: 30, durationMs: 10000,
      matchedBean: null, ocrConfidence: null, scaleConnected: true, scaleSamples: [],
      pourIntervals: [
        {pourIndex: 1, startMs: 1000, endMs: 2500, startWeightGrams: 0, endWeightGrams: 30, pouredGrams: 30},
      ],
      dataGaps: [{startMs: 2500, endMs: 7000, reason: 'ble_disconnect'}],
    });
    expect(session.processEvents?.find(event => event.eventType === 'brew_pour')?.metrics.deltaWeightGrams).toBeNull();
    expect(session.actualSummary?.totalBrewWaterGrams.value).toBeNull();
  });

  it('[Case 13] protects user-confirmed/edited values and user-deleted events during AI reanalysis', () => {
    let session = createBrewSessionFromCapture({
      sessionId: 'brew_reanalysis_guard',
      recordedAtEpochMs: Date.parse('2026-12-19T10:00:00.000Z'),
      videoPath: 'ph://reanalysis',
      storageStatus: 'persisted',
      width: 3840,
      height: 2160,
      fps: 30,
      durationMs: 160000,
      matchedBean: null,
      ocrConfidence: null,
      scaleConnected: true,
      scaleSamples: [],
      pourIntervals: [
        { pourIndex: 1, startMs: 5000, endMs: 20000, startWeightGrams: 0, endWeightGrams: 50, pouredGrams: 50 },
        { pourIndex: 2, startMs: 40000, endMs: 70000, startWeightGrams: 50, endWeightGrams: 170, pouredGrams: 120 },
      ],
    });

    // ユーザーが豆・レシピ・器具を修正し、誤検知の2投目を論理削除
    session = applyCustomBeanToSession(session, {
      roasterName: 'PHILOCOFFEA',
      beanName: 'Colombia Inmaculada Eugenioides',
      country: 'Colombia',
    });
    session = updateSessionRecipe(session, {
      doseGrams: 16,
      totalWaterGrams: 240,
      waterTempC: 91,
    });
    session = updateSessionEquipment(session, {
      millName: 'Comandante C40',
      dripperName: 'HARIO Switch',
    });
    const secondPourEventId = session.processEvents?.find(
      ev => ev.eventType === 'brew_pour' && ev.pourIndex === 2,
    )?.eventId!;
    session = deleteProcessEventByUser(session, secondPourEventId);

    // 後日、新しいAIモデルで再解析を実行してもユーザー修正値と削除イベントは絶対に上書き・復活しない
    const merged = mergeReanalysisIntoSession(session, {
      modelVersion: 'reanalysis-v2',
      matchedBean: sampleBean,
      ocrConfidence: 0.99,
      millName: 'TIMEMORE C3',
      dripperName: 'Kalita Wave',
      doseGrams: 15,
      waterTempC: 93,
      processEvents: [
        {
          eventId: secondPourEventId,
          eventType: 'brew_pour',
          startMs: 40500,
          endMs: 69000,
          pourIndex: 2,
          metrics: { deltaWeightGrams: 120 },
          source: 'estimated',
          confidence: 0.9,
          evidenceIds: [],
          recognitionModelVersion: 'reanalysis-v2',
          confirmationStatus: 'unconfirmed',
          revision: 1,
        },
        {
          eventId: 'ev_new_grind',
          eventType: 'grinding',
          startMs: 0,
          endMs: 4000,
          pourIndex: null,
          metrics: {},
          source: 'estimated',
          confidence: 0.85,
          evidenceIds: [],
          recognitionModelVersion: 'reanalysis-v2',
          confirmationStatus: 'unconfirmed',
          revision: 1,
        },
      ],
    });

    // ユーザー確定・修正値は保護
    expect(merged.roaster.name).toBe('PHILOCOFFEA');
    expect(merged.beans.name).toBe('Colombia Inmaculada Eugenioides');
    expect(merged.recipe.doseGrams).toBe(16);
    expect(merged.recipe.waterTempC).toBe(91);
    expect(merged.equipment.mill.name).toBe('Comandante C40');
    expect(merged.equipment.dripper.name).toBe('HARIO Switch');
    // ユーザー削除済みイベントは復活していない
    const resurrected = merged.processEvents?.find(
      ev => ev.eventId === secondPourEventId && !ev.deletedByUser,
    );
    expect(resurrected).toBeUndefined();
    // 一方で未確定の新規イベント（grinding）は安全に取り込まれる
    expect(merged.processEvents?.some(ev => ev.eventType === 'grinding')).toBe(true);
    // 修正履歴が保持されている
    expect((merged.editHistory ?? []).length).toBeGreaterThanOrEqual(4);
  });

  it('[Cases 14 & 15] migrates legacy v1.0.0 JSON losslessly, persists settings/telemetry across restart, reports corrupted JSON, and rejects unavailable storage', async () => {
    // [Case 15] 旧 schemaVersion: "1.0.0" JSON のロスレス移行
    const legacyV1Json = {
      sessionId: 'brew_legacy_v1_001',
      schemaVersion: '1.0.0',
      owner: 'self',
      recordedAtIso: '2026-10-01T07:30:00.000Z',
      video: {
        localPath: 'ph://legacy-video',
        storageStatus: 'persisted',
        thumbnailPath: null,
        remoteUrl: null,
        width: 3840,
        height: 2160,
        fps: 30,
        durationMs: 140000,
      },
      timing: {
        recordingStartedAtEpochMs: Date.parse('2026-10-01T07:30:00.000Z'),
        brewStartOffsetMs: 5000,
        brewDurationMs: 135000,
      },
      beans: {
        catalogId: 'coffee-glitch-ethiopia-tamiru',
        name: 'ETHIOPIA TAMIRU',
        displaySummary: 'Glitch / エチオピア・タミル',
        country: 'ETHIOPIA',
        region: 'Sidama',
        variety: '74158',
        process: 'NATURAL',
        roastLevel: 'LIGHT',
        ocrConfidence: 0.91,
        status: 'detected',
      },
      roaster: { id: 'roaster-glitch', name: 'GLITCH COFFEE', location: null },
      farm: { id: 'origin-ethiopia-alo-village', name: 'ALO VILLAGE', location: null },
      equipment: {
        mill: { name: 'Comandante C40', status: 'detected' },
        dripper: { name: 'HARIO V60', shape: 'Conical', status: 'detected' },
        scale: { model: 'TES017', connected: true },
      },
      recipe: {
        doseGrams: 15,
        totalWaterGrams: 240,
        waterTempC: 92,
        ratioLabel: '1 : 16.0',
      },
      pourEvents: [
        { pourIndex: 1, label: 'BLOOM (1投目)', startMs: 5000, endMs: 18000, pouredGrams: 45 },
        { pourIndex: 2, label: 'MAIN POUR (2投目)', startMs: 40000, endMs: 80000, pouredGrams: 195 },
      ],
      weightSamples: [{ t: 5000, g: 0 }, { t: 80000, g: 240 }],
      flowSamples: [{ t: 5000, r: 3.0 }],
      memo: { tastingNotes: '桃', brewNotes: '美味しい', rating: 5 },
      publication: {
        visibility: 'private',
        uploadStatus: 'local-only',
        wifiOnlyAutoUpload: true,
        publicMemo: '',
        updatedAtIso: null,
      },
    };

    const migrated = migrateBrewSession(legacyV1Json);
    expect(migrated.migratedFrom).toBe('1.0.0');
    expect(migrated.session.schemaVersion).toBe('2.0.0');
    expect(migrated.session.memo.tastingNotes).toBe('桃');
    expect(migrated.session.pourEvents).toHaveLength(2);
    // 旧15g / 92℃は measured ではなく estimated として注記付き移行
    expect(migrated.session.actualSummary?.doseGrams.source).toBe('estimated');
    expect(migrated.session.actualSummary?.waterTempC.source).toBe('estimated');
    expect(migrated.warnings.length).toBeGreaterThanOrEqual(2);

    // リポジトリ経由で旧v1 JSON + 破損JSONを読み込み、破損を黙殺せずレポートする
    const memAdapter = createMemoryBrewSessionStorageAdapter();
    await memAdapter.saveSessionJson('brew_legacy_v1_001', JSON.stringify(legacyV1Json));
    await memAdapter.saveSessionJson('corrupted_001', '{broken json!!!');
    setBrewSessionStorageAdapter(memAdapter);

    const report = await loadAllLocalBrewSessionsWithReport();
    expect(report.sessions).toHaveLength(1);
    expect(report.migratedCount).toBe(1);
    expect(report.corruptedEntries).toHaveLength(1);
    expect(report.sessions[0]?.sessionId).toBe('brew_legacy_v1_001');

    // telemetry.jsonl の保存・復元 & 相対パス解決
    await saveSessionTelemetryJsonl('brew_legacy_v1_001', [
      {
        kind: 'ble_connection',
        state: 'connected',
        receivedAtMonotonicMs: 1000,
        videoOffsetMs: 0,
        deviceModel: 'TES017',
        deviceId: null,
        resolutionGrams: 0.1,
      },
    ]);
    const telemetry = await readSessionTelemetryJsonl('brew_legacy_v1_001');
    expect(telemetry).toHaveLength(1);
    expect(telemetry[0]?.kind).toBe('ble_connection');

    const rel = toRelativeSessionPath(
      '/var/mobile/Containers/Data/Application/OLD-UUID/Documents/BrewSessions/brew_legacy_v1_001/thumbnail.jpg',
      'brew_legacy_v1_001',
    );
    expect(rel).toBe('BrewSessions/brew_legacy_v1_001/thumbnail.jpg');
    expect(
      resolveRelativeSessionPath(
        rel,
        '/var/mobile/Containers/Data/Application/NEW-UUID/Documents/BrewSessions',
      ),
    ).toBe(
      'file:///var/mobile/Containers/Data/Application/NEW-UUID/Documents/BrewSessions/brew_legacy_v1_001/thumbnail.jpg',
    );

    const original = report.sessions[0]!;
    const localPath = 'BrewSessions/brew_legacy_v1_001/video.mp4';
    await memAdapter.saveSessionJson(original.sessionId, JSON.stringify({
      ...original, video: {...original.video, localPath},
    }));
    const restored = (await loadAllLocalBrewSessions())[0]!;
    expect(restored.video.localPath).toBe('file:///memory-test/' + localPath);
    await saveBrewSession(restored);
    expect((await memAdapter.readAllSessionsJson()).some(json =>
      json.includes(localPath) && !json.includes('file:///memory-test/' + localPath),
    )).toBe(true);

    // [Case 14] アプリ設定の永続化と再読込復元
    setAppSettingsStorageAdapter(createMemoryAppSettingsAdapter());
    await saveAppSettings({
      captureMode: 'drip-only',
      showPlacementGuide: false,
      wifiOnlyAutoUpload: false,
      preferredExposureEv: -0.5,
      targetDoseGrams: 16,
    });
    const restoredSettings = await loadAppSettings();
    expect(restoredSettings.captureMode).toBe('drip-only');
    expect(restoredSettings.showPlacementGuide).toBe(false);
    expect(restoredSettings.wifiOnlyAutoUpload).toBe(false);
    expect(restoredSettings.preferredExposureEv).toBe(-0.5);
    expect(restoredSettings.targetDoseGrams).toBe(16);
    setAppSettingsStorageAdapter(null);

    // [Case 14] 本番で永続保存ブリッジ未リンク時はメモリ保存で成功と偽らず明示エラーを送出
    setBrewSessionStorageAdapter(createUnavailableBrewSessionStorageAdapter());
    await expect(saveBrewSession(migrated.session)).rejects.toThrow(
      BrewSessionPersistenceError,
    );
  });
});
