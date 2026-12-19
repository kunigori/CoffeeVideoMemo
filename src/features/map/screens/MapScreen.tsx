import React, { useCallback, useMemo, useRef, useState } from 'react';
import {
  Image,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  useWindowDimensions,
  View,
} from 'react-native';
import MapView, {
  MapStyleElement,
  Marker,
  PROVIDER_GOOGLE,
  Region,
} from 'react-native-maps';
import {
  BrewSession,
  formatNullableMetric,
  summarizeFlowStats,
} from '../../../domain/brewSession';
import {
  GlobalNavRail,
  GlobalNavTab,
} from '../../../shared/components/GlobalNavRail';
import { APP_THEME } from '../../../shared/theme';
import {
  buildMapPins,
  COMMUNITY_INDIVIDUAL_ZOOM_THRESHOLD,
  computeCoffeeJourneyStats,
  extractMapFilterOptions,
  filterMapSessions,
  getInitialRegionForMode,
  MapPinCluster,
  MapRegionSpec,
  MapTabMode,
  regionToZoomLevel,
  scaleRegionByFactor,
} from '../mapProjection';

export interface MapScreenProps {
  activeNavTab: GlobalNavTab;
  onSelectNavTab: (tab: GlobalNavTab) => void;
  ownSessions: readonly BrewSession[];
  communitySessions: readonly BrewSession[];
  onOpenSessionDetail: (sessionId: string) => void;
  /** iOS Info.plist に GOOGLE_MAPS_API_KEY が設定済みか（未設定時はApple Mapsへ安全フォールバック） */
  googleMapsApiKeyConfigured?: boolean;
}

type SheetHeightMode = 'closed' | 'half' | 'full';
type SortOrder = 'newest' | 'oldest';

/**
 * COFFEE VIDEO MEMO のダークアースカラー（§13）に合わせた Google Maps カスタムスタイル
 */
const COFFEE_DARK_MAP_STYLE: MapStyleElement[] = [
  { elementType: 'geometry', stylers: [{ color: '#1E1C19' }] },
  { elementType: 'labels.text.fill', stylers: [{ color: '#A89E91' }] },
  { elementType: 'labels.text.stroke', stylers: [{ color: '#191917' }] },
  {
    featureType: 'administrative.country',
    elementType: 'geometry.stroke',
    stylers: [{ color: '#46413A' }],
  },
  {
    featureType: 'water',
    elementType: 'geometry',
    stylers: [{ color: '#121316' }],
  },
  {
    featureType: 'road',
    elementType: 'geometry',
    stylers: [{ color: '#2E2B26' }],
  },
  {
    featureType: 'poi',
    stylers: [{ visibility: 'off' }],
  },
];

function formatDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) {
    return iso;
  }
  const pad2 = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}/${pad2(d.getMonth() + 1)}/${pad2(d.getDate())}`;
}

function formatDuration(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const mm = String(Math.floor(sec / 60)).padStart(2, '0');
  const ss = String(sec % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

/**
 * MAP画面（設計書 §09 / Google Maps SDK 統合実装）
 * - ネイティブ Google Maps (`MapView provider={PROVIDER_GOOGLE}`) を利用
 * - 上部の楕円形セグメント: 「ロースター（日本）」⇄「農園（世界地図）」
 * - レイヤー切替: 「自分の記録のみ（初期）」⇄「＋他人の公開記録」
 * - ズームレベルに応じた他ユーザー公開記録のクラスタリング／個別展開
 * - ピン視覚差別化: 自分の記録 (Cobalt Blue丸) / 他人の記録 (Earth Brown四角) / クラスター
 * - ピンタップで HALF ⇄ FULL 切替可能なボトムシートを展開（日付ソート・詳細遷移付き）
 */
export function MapScreen({
  activeNavTab,
  onSelectNavTab,
  ownSessions,
  communitySessions,
  onOpenSessionDetail,
  googleMapsApiKeyConfigured = false,
}: MapScreenProps): React.JSX.Element {
  const { width, height } = useWindowDimensions();
  const isPortrait = height > width;
  const useGoogleMapsProvider =
    Platform.OS === 'android' || googleMapsApiKeyConfigured === true;
  const mapRef = useRef<MapView>(null);
  const [mapMode, setMapMode] = useState<MapTabMode>('roaster');
  const [showCommunityLayer, setShowCommunityLayer] = useState<boolean>(false);
  const [currentRegion, setCurrentRegion] = useState<MapRegionSpec>(() =>
    getInitialRegionForMode('roaster'),
  );
  const [zoomLevel, setZoomLevel] = useState<number>(1);
  const [selectedPinId, setSelectedPinId] = useState<string | null>(null);
  const [sheetMode, setSheetMode] = useState<SheetHeightMode>('closed');
  const [sortOrder, setSortOrder] = useState<SortOrder>('newest');
  const [selectedCountry, setSelectedCountry] = useState<string | null>(null);
  const [selectedProcess, setSelectedProcess] = useState<string | null>(null);

  const journeyStats = useMemo(
    () => computeCoffeeJourneyStats(ownSessions),
    [ownSessions],
  );

  const filterOptions = useMemo(() => {
    const pool = showCommunityLayer
      ? [...ownSessions, ...communitySessions]
      : ownSessions;
    return extractMapFilterOptions(pool);
  }, [ownSessions, communitySessions, showCommunityLayer]);

  const filteredOwnSessions = useMemo(
    () =>
      filterMapSessions(ownSessions, {
        country: selectedCountry,
        process: selectedProcess,
      }),
    [ownSessions, selectedCountry, selectedProcess],
  );

  const filteredCommunitySessions = useMemo(
    () =>
      filterMapSessions(communitySessions, {
        country: selectedCountry,
        process: selectedProcess,
      }),
    [communitySessions, selectedCountry, selectedProcess],
  );

  const pins = useMemo(
    () =>
      buildMapPins({
        ownSessions: filteredOwnSessions,
        communitySessions: filteredCommunitySessions,
        mode: mapMode,
        showCommunityLayer,
        zoomLevel,
      }),
    [
      filteredOwnSessions,
      filteredCommunitySessions,
      mapMode,
      showCommunityLayer,
      zoomLevel,
    ],
  );

  const selectedPin: MapPinCluster | null = useMemo(
    () => pins.find(p => p.id === selectedPinId) ?? null,
    [pins, selectedPinId],
  );

  const sortedPinSessions = useMemo(() => {
    if (!selectedPin) {
      return [];
    }
    return [...selectedPin.sessions].sort((a, b) => {
      const diff =
        Date.parse(b.recordedAtIso || '0') - Date.parse(a.recordedAtIso || '0');
      return sortOrder === 'newest' ? diff : -diff;
    });
  }, [selectedPin, sortOrder]);

  const ownPinCount = pins.filter(p => p.kind === 'self').length;

  const animateTo = useCallback(
    (nextRegion: MapRegionSpec, targetMode: MapTabMode = mapMode) => {
      setCurrentRegion(nextRegion);
      setZoomLevel(regionToZoomLevel(nextRegion, targetMode));
      mapRef.current?.animateToRegion(nextRegion, 320);
    },
    [mapMode],
  );

  const handleRegionChangeComplete = useCallback(
    (region: Region) => {
      setCurrentRegion(region);
      setZoomLevel(regionToZoomLevel(region, mapMode));
    },
    [mapMode],
  );

  const handleSelectPin = useCallback(
    (pin: MapPinCluster) => {
      if (pin.kind === 'cluster') {
        // クラスターをタップしたら該当エリアへズームインして個別ピンを展開
        const zoomInRegion: MapRegionSpec = {
          latitude: pin.location.latitude,
          longitude: pin.location.longitude,
          latitudeDelta: mapMode === 'roaster' ? 3.2 : 18.0,
          longitudeDelta: mapMode === 'roaster' ? 4.0 : 24.0,
        };
        setSelectedPinId(null);
        setSheetMode('closed');
        animateTo(zoomInRegion, mapMode);
        return;
      }
      setSelectedPinId(pin.id);
      setSheetMode('half');
    },
    [animateTo, mapMode],
  );

  const handleSwitchMode = useCallback(
    (nextMode: MapTabMode) => {
      const initial = getInitialRegionForMode(nextMode);
      setMapMode(nextMode);
      setSelectedPinId(null);
      setSheetMode('closed');
      animateTo(initial, nextMode);
    },
    [animateTo],
  );

  const handleZoomIn = useCallback(() => {
    animateTo(scaleRegionByFactor(currentRegion, 0.5), mapMode);
  }, [animateTo, currentRegion, mapMode]);

  const handleZoomOut = useCallback(() => {
    animateTo(scaleRegionByFactor(currentRegion, 2.0), mapMode);
  }, [animateTo, currentRegion, mapMode]);

  const handleResetRegion = useCallback(() => {
    animateTo(getInitialRegionForMode(mapMode), mapMode);
  }, [animateTo, mapMode]);

  return (
    <View style={styles.root}>
      {/* Top Header with Oval Segment Control (§09.2) */}
      <View style={styles.topHeader}>
        <View>
          <Text style={styles.brandTitle}>COFFEE VIDEO MEMO</Text>
          <Text style={styles.brandSub}>
            {useGoogleMapsProvider
              ? 'GOOGLE MAPS'
              : 'APPLE MAPS (GOOGLE API KEY未設定)'}{' '}
            • {mapMode === 'roaster' ? 'JAPAN ROASTERS' : 'WORLD FARMS'}
          </Text>
        </View>

        <View style={styles.ovalSegmentTrack}>
          <TouchableOpacity
            accessibilityRole="button"
            style={[
              styles.ovalSegmentBtn,
              mapMode === 'roaster' && styles.ovalSegmentBtnActive,
            ]}
            onPress={() => handleSwitchMode('roaster')}>
            <Text
              style={[
                styles.ovalSegmentText,
                mapMode === 'roaster' && styles.ovalSegmentTextActive,
              ]}>
              ロースター
            </Text>
          </TouchableOpacity>
          <TouchableOpacity
            accessibilityRole="button"
            style={[
              styles.ovalSegmentBtn,
              mapMode === 'farm' && styles.ovalSegmentBtnActive,
            ]}
            onPress={() => handleSwitchMode('farm')}>
            <Text
              style={[
                styles.ovalSegmentText,
                mapMode === 'farm' && styles.ovalSegmentTextActive,
              ]}>
              農園
            </Text>
          </TouchableOpacity>
        </View>

        <TouchableOpacity
          accessibilityRole="button"
          style={[
            styles.layerToggleBtn,
            showCommunityLayer && styles.layerToggleBtnOn,
          ]}
          onPress={() => setShowCommunityLayer(prev => !prev)}>
          <Text
            style={[
              styles.layerToggleText,
              showCommunityLayer && styles.layerToggleTextOn,
            ]}>
            {showCommunityLayer ? '＋他人の公開記録 ON' : '自分の記録のみ'}
          </Text>
        </TouchableOpacity>
      </View>

      <View
        style={[
          styles.workspace,
          isPortrait && styles.workspacePortrait,
        ]}>
        {!isPortrait ? (
          <GlobalNavRail
            activeTab={activeNavTab}
            onSelectTab={onSelectNavTab}
            layout="rail"
          />
        ) : null}

        {/* Native Google Maps Viewport + Floating Controls + Bottom Sheet */}
        <View style={styles.mapViewport}>
          <MapView
            ref={mapRef}
            provider={useGoogleMapsProvider ? PROVIDER_GOOGLE : undefined}
            style={StyleSheet.absoluteFill}
            initialRegion={getInitialRegionForMode('roaster')}
            customMapStyle={
              useGoogleMapsProvider ? COFFEE_DARK_MAP_STYLE : undefined
            }
            userInterfaceStyle="dark"
            showsCompass={false}
            showsMyLocationButton={false}
            toolbarEnabled={false}
            onRegionChangeComplete={handleRegionChangeComplete}>
            {pins.map(pin => {
              const isSelected = selectedPin?.id === pin.id;
              return (
                <Marker
                  key={pin.id}
                  coordinate={{
                    latitude: pin.displayLatitude,
                    longitude: pin.displayLongitude,
                  }}
                  title={pin.title}
                  description={pin.subtitle}
                  tracksViewChanges={isSelected}
                  onPress={() => handleSelectPin(pin)}>
                  <View style={styles.markerWrapper}>
                    <View
                      style={[
                        pin.kind === 'self'
                          ? styles.pinSelf
                          : pin.kind === 'cluster'
                            ? styles.pinCluster
                            : styles.pinCommunity,
                        isSelected && styles.pinSelectedOutline,
                      ]}>
                      <Text
                        style={[
                          styles.pinCountText,
                          pin.kind === 'cluster' && styles.pinClusterText,
                        ]}>
                        {pin.kind === 'cluster'
                          ? `+${pin.sessions.length}`
                          : pin.sessions.length}
                      </Text>
                    </View>
                    <View style={styles.pinLabelPill}>
                      <Text style={styles.pinLabelText} numberOfLines={1}>
                        {pin.title}
                      </Text>
                    </View>
                  </View>
                </Marker>
              );
            })}
          </MapView>

          {/* Top-Left Legend, Journey Stats (§09.9) & Country/Process Filters */}
          <View style={styles.legendCard}>
            <View style={styles.journeyStatsRow}>
              <Text style={styles.journeyStatPill}>
                抽出 {journeyStats.totalBrews}
              </Text>
              <Text style={styles.journeyStatPill}>
                ロースター {journeyStats.uniqueRoasters}
              </Text>
              <Text style={styles.journeyStatPill}>
                原産国 {journeyStats.uniqueCountries}
              </Text>
            </View>
            <View style={styles.legendRow}>
              <View style={styles.legendDotSelf} />
              <Text style={styles.legendText}>
                自分の記録 ({ownPinCount}地点)
              </Text>
            </View>
            <View style={styles.legendRow}>
              <View style={styles.legendDotCommunity} />
              <Text style={styles.legendText}>
                サンプル公開記録・デモ (Zoom {zoomLevel}x
                {showCommunityLayer &&
                zoomLevel < COMMUNITY_INDIVIDUAL_ZOOM_THRESHOLD
                  ? '・クラスター集約中'
                  : ''}
                )
              </Text>
            </View>
            {filterOptions.countries.length > 0 ||
            filterOptions.processes.length > 0 ? (
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={styles.filterChipsRow}>
                {selectedCountry || selectedProcess ? (
                  <TouchableOpacity
                    style={styles.filterClearChip}
                    onPress={() => {
                      setSelectedCountry(null);
                      setSelectedProcess(null);
                    }}>
                    <Text style={styles.filterClearText}>× 解除</Text>
                  </TouchableOpacity>
                ) : null}
                {filterOptions.countries.map(c => {
                  const active = selectedCountry === c;
                  return (
                    <TouchableOpacity
                      key={`c_${c}`}
                      style={[
                        styles.filterChip,
                        active && styles.filterChipActive,
                      ]}
                      onPress={() =>
                        setSelectedCountry(prev => (prev === c ? null : c))
                      }>
                      <Text
                        style={[
                          styles.filterChipText,
                          active && styles.filterChipTextActive,
                        ]}>
                        {c}
                      </Text>
                    </TouchableOpacity>
                  );
                })}
                {filterOptions.processes.map(p => {
                  const active = selectedProcess === p;
                  return (
                    <TouchableOpacity
                      key={`p_${p}`}
                      style={[
                        styles.filterChip,
                        active && styles.filterChipActive,
                      ]}
                      onPress={() =>
                        setSelectedProcess(prev => (prev === p ? null : p))
                      }>
                      <Text
                        style={[
                          styles.filterChipText,
                          active && styles.filterChipTextActive,
                        ]}>
                        {p}
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </ScrollView>
            ) : null}
            {ownPinCount === 0 && !showCommunityLayer ? (
              <Text style={styles.emptyMapHint}>
                CAMERAで豆袋OCR＋録画すると自分のピンが蓄積されます。右上の「自分の記録のみ」から公開レイヤーも試せます。
              </Text>
            ) : null}
          </View>

          {/* Top-Right Zoom Controls */}
          <View style={styles.zoomControls}>
            <TouchableOpacity style={styles.zoomBtn} onPress={handleZoomIn}>
              <Text style={styles.zoomBtnText}>＋</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.zoomBtn} onPress={handleZoomOut}>
              <Text style={styles.zoomBtnText}>−</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.zoomResetBtn}
              onPress={handleResetRegion}>
              <Text style={styles.zoomResetText}>復帰</Text>
            </TouchableOpacity>
          </View>

          {/* Bottom Sheet: HALF (48%) ⇄ FULL (86%) (§09.6) */}
          {selectedPin && sheetMode !== 'closed' ? (
            <View
              style={[
                styles.bottomSheet,
                sheetMode === 'full'
                  ? styles.bottomSheetFull
                  : styles.bottomSheetHalf,
              ]}>
              <View style={styles.sheetHeader}>
                <View style={styles.sheetTitleGroup}>
                  <View style={styles.sheetOwnerRow}>
                    <View
                      style={[
                        styles.ownerBadge,
                        selectedPin.kind === 'self'
                          ? styles.ownerBadgeSelf
                          : styles.ownerBadgeCommunity,
                      ]}>
                      <Text style={styles.ownerBadgeText}>
                        {selectedPin.kind === 'self'
                          ? '自分の記録'
                          : 'サンプル公開記録 (デモ)'}
                      </Text>
                    </View>
                    <Text style={styles.precisionBadge}>
                      精度: {selectedPin.location.precision.toUpperCase()}
                    </Text>
                  </View>
                  <Text style={styles.sheetTitle} numberOfLines={1}>
                    {selectedPin.title}
                  </Text>
                  <Text style={styles.sheetSubtitle}>
                    {selectedPin.subtitle} • {sortedPinSessions.length}件の抽出記録
                  </Text>
                </View>

                <View style={styles.sheetActions}>
                  <TouchableOpacity
                    style={styles.sheetMiniBtn}
                    onPress={() =>
                      setSortOrder(prev =>
                        prev === 'newest' ? 'oldest' : 'newest',
                      )
                    }>
                    <Text style={styles.sheetMiniBtnText}>
                      {sortOrder === 'newest' ? '新しい順 ↓' : '古い順 ↑'}
                    </Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={styles.sheetMiniBtn}
                    onPress={() =>
                      setSheetMode(prev => (prev === 'half' ? 'full' : 'half'))
                    }>
                    <Text style={styles.sheetMiniBtnText}>
                      {sheetMode === 'half' ? 'FULL 展開 ▲' : 'HALF 縮小 ▼'}
                    </Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={styles.sheetCloseBtn}
                    onPress={() => {
                      setSheetMode('closed');
                      setSelectedPinId(null);
                    }}>
                    <Text style={styles.sheetCloseText}>×</Text>
                  </TouchableOpacity>
                </View>
              </View>

              <ScrollView
                showsVerticalScrollIndicator={false}
                contentContainerStyle={styles.sheetListContent}>
                {sortedPinSessions.map(session => {
                  const flow = summarizeFlowStats(session);
                  return (
                    <View key={session.sessionId} style={styles.sheetRecordRow}>
                      <View style={styles.sheetThumb}>
                        {session.video.thumbnailPath ? (
                          <Image
                            source={{ uri: session.video.thumbnailPath }}
                            style={styles.sheetThumbImage}
                            resizeMode="cover"
                          />
                        ) : (
                          <>
                            <Text style={styles.sheetThumbText}>
                              {session.video.fps}FPS
                            </Text>
                            <Text style={styles.sheetThumbSub}>
                              {formatDuration(session.timing.brewDurationMs)}
                            </Text>
                          </>
                        )}
                      </View>

                      <View style={styles.sheetRecordBody}>
                        <View style={styles.sheetRecordTop}>
                          <Text style={styles.sheetBeanName} numberOfLines={1}>
                            {session.beans.displaySummary}
                          </Text>
                          <Text style={styles.sheetDate}>
                            {formatDate(session.recordedAtIso)}
                            {session.authorName ? ` • ${session.authorName}` : ''}
                          </Text>
                        </View>
                        <Text style={styles.sheetStats}>
                          粉{' '}
                          {formatNullableMetric(session.recipe.doseGrams, 'g', 0)}{' '}
                          / 湯{' '}
                          {formatNullableMetric(
                            session.recipe.totalWaterGrams,
                            'g',
                            0,
                          )}{' '}
                          • 平均流速 {flow.avgFlowRate.toFixed(1)} g/s
                        </Text>
                        <Text style={styles.sheetMemo} numberOfLines={1}>
                          {session.owner === 'community'
                            ? session.publication.publicMemo || '公開メモなし'
                            : session.memo.tastingNotes ||
                              session.memo.brewNotes ||
                              'メモ未入力'}
                        </Text>
                      </View>

                      {session.owner === 'self' ? (
                        <TouchableOpacity
                          style={styles.openDetailBtn}
                          onPress={() =>
                            onOpenSessionDetail(session.sessionId)
                          }>
                          <Text style={styles.openDetailText}>詳細 →</Text>
                        </TouchableOpacity>
                      ) : null}
                    </View>
                  );
                })}
              </ScrollView>
            </View>
          ) : null}
        </View>

        {isPortrait ? (
          <GlobalNavRail
            activeTab={activeNavTab}
            onSelectTab={onSelectNavTab}
            layout="bottom-bar"
          />
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: APP_THEME.black,
  },
  topHeader: {
    height: 50,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: APP_THEME.surface0,
    borderBottomWidth: 1,
    borderBottomColor: APP_THEME.edge,
    paddingHorizontal: 16,
  },
  brandTitle: {
    color: APP_THEME.ivory,
    fontSize: 13,
    fontWeight: '800',
    letterSpacing: 1.2,
  },
  brandSub: {
    color: APP_THEME.textMuted,
    fontSize: 8,
    fontWeight: '700',
    letterSpacing: 1.1,
    marginTop: 2,
  },
  ovalSegmentTrack: {
    flexDirection: 'row',
    backgroundColor: APP_THEME.surface2,
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    borderRadius: 999,
    padding: 3,
    gap: 4,
  },
  ovalSegmentBtn: {
    paddingHorizontal: 18,
    paddingVertical: 5,
    borderRadius: 999,
  },
  ovalSegmentBtnActive: {
    backgroundColor: APP_THEME.cobalt,
  },
  ovalSegmentText: {
    color: APP_THEME.textMuted,
    fontSize: 10.5,
    fontWeight: '800',
  },
  ovalSegmentTextActive: {
    color: '#FFFFFF',
  },
  layerToggleBtn: {
    backgroundColor: APP_THEME.surface2,
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
  },
  layerToggleBtnOn: {
    backgroundColor: APP_THEME.beige,
    borderColor: APP_THEME.beigeEdge,
  },
  layerToggleText: {
    color: APP_THEME.beige,
    fontSize: 9.5,
    fontWeight: '800',
  },
  layerToggleTextOn: {
    color: APP_THEME.black,
  },
  workspace: {
    flex: 1,
    flexDirection: 'row',
    minHeight: 0,
  },
  workspacePortrait: {
    flexDirection: 'column',
  },
  mapViewport: {
    flex: 1,
    position: 'relative',
    backgroundColor: '#1B1916',
    overflow: 'hidden',
  },
  markerWrapper: {
    alignItems: 'center',
  },
  pinSelf: {
    width: 28,
    height: 28,
    borderRadius: 14,
    backgroundColor: APP_THEME.cobalt,
    borderWidth: 2,
    borderColor: APP_THEME.ivory,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pinCommunity: {
    width: 26,
    height: 26,
    borderRadius: 5,
    backgroundColor: APP_THEME.brown,
    borderWidth: 1.5,
    borderColor: APP_THEME.beige,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pinCluster: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: 'rgba(130, 102, 77, 0.92)',
    borderWidth: 2,
    borderColor: APP_THEME.acidLime,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pinSelectedOutline: {
    borderColor: APP_THEME.acidLime,
    borderWidth: 3,
  },
  pinCountText: {
    color: '#FFFFFF',
    fontSize: 10,
    fontWeight: '800',
    fontFamily: 'Courier',
  },
  pinClusterText: {
    color: APP_THEME.acidLime,
  },
  pinLabelPill: {
    marginTop: 2,
    maxWidth: 118,
    backgroundColor: 'rgba(25, 25, 23, 0.88)',
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    paddingHorizontal: 5,
    paddingVertical: 1.5,
    borderRadius: 3,
  },
  pinLabelText: {
    color: APP_THEME.ivory,
    fontSize: 8,
    fontWeight: '700',
  },
  legendCard: {
    position: 'absolute',
    top: 10,
    left: 12,
    maxWidth: 260,
    backgroundColor: 'rgba(25, 25, 23, 0.88)',
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    borderRadius: 6,
    padding: 8,
    gap: 4,
  },
  legendRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  legendDotSelf: {
    width: 9,
    height: 9,
    borderRadius: 4.5,
    backgroundColor: APP_THEME.cobalt,
  },
  legendDotCommunity: {
    width: 9,
    height: 9,
    borderRadius: 2,
    backgroundColor: APP_THEME.brown,
  },
  legendText: {
    color: APP_THEME.beige,
    fontSize: 9,
    fontWeight: '700',
  },
  emptyMapHint: {
    color: APP_THEME.textMuted,
    fontSize: 8.5,
    lineHeight: 13,
    marginTop: 2,
  },
  zoomControls: {
    position: 'absolute',
    top: 10,
    right: 12,
    gap: 5,
  },
  zoomBtn: {
    width: 34,
    height: 30,
    backgroundColor: 'rgba(25, 25, 23, 0.9)',
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    borderRadius: 5,
    alignItems: 'center',
    justifyContent: 'center',
  },
  zoomBtnText: {
    color: APP_THEME.ivory,
    fontSize: 15,
    fontWeight: '800',
  },
  zoomResetBtn: {
    width: 34,
    paddingVertical: 5,
    backgroundColor: APP_THEME.beige,
    borderRadius: 5,
    alignItems: 'center',
  },
  zoomResetText: {
    color: APP_THEME.black,
    fontSize: 8.5,
    fontWeight: '800',
  },
  bottomSheet: {
    position: 'absolute',
    left: 12,
    right: 12,
    bottom: 0,
    backgroundColor: 'rgba(31, 29, 26, 0.97)',
    borderTopLeftRadius: 12,
    borderTopRightRadius: 12,
    borderWidth: 1,
    borderBottomWidth: 0,
    borderColor: APP_THEME.edge,
    paddingHorizontal: 14,
    paddingTop: 10,
    paddingBottom: 10,
  },
  bottomSheetHalf: {
    height: '48%',
  },
  bottomSheetFull: {
    height: '86%',
  },
  sheetHeader: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    borderBottomWidth: 1,
    borderBottomColor: APP_THEME.edge,
    paddingBottom: 8,
    marginBottom: 8,
    gap: 8,
  },
  sheetTitleGroup: {
    flex: 1,
    gap: 2,
  },
  sheetOwnerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  ownerBadge: {
    paddingHorizontal: 6,
    paddingVertical: 1.5,
    borderRadius: 3,
  },
  ownerBadgeSelf: {
    backgroundColor: APP_THEME.cobalt,
  },
  ownerBadgeCommunity: {
    backgroundColor: APP_THEME.brown,
  },
  ownerBadgeText: {
    color: '#FFFFFF',
    fontSize: 8,
    fontWeight: '800',
  },
  precisionBadge: {
    color: APP_THEME.textMuted,
    fontSize: 8,
    fontWeight: '700',
  },
  sheetTitle: {
    color: APP_THEME.ivory,
    fontSize: 13.5,
    fontWeight: '800',
  },
  sheetSubtitle: {
    color: APP_THEME.beige,
    fontSize: 9.5,
  },
  sheetActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  sheetMiniBtn: {
    backgroundColor: APP_THEME.surface2,
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 4,
  },
  sheetMiniBtnText: {
    color: APP_THEME.ivory,
    fontSize: 9,
    fontWeight: '700',
  },
  sheetCloseBtn: {
    width: 24,
    height: 24,
    borderRadius: 12,
    backgroundColor: APP_THEME.charcoal,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sheetCloseText: {
    color: APP_THEME.ivory,
    fontSize: 14,
    fontWeight: '800',
  },
  sheetListContent: {
    gap: 7,
    paddingBottom: 10,
  },
  sheetRecordRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    backgroundColor: APP_THEME.surface2,
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    borderRadius: 6,
    padding: 8,
  },
  sheetThumb: {
    width: 58,
    height: 40,
    backgroundColor: APP_THEME.black,
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    borderRadius: 4,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
  sheetThumbImage: {
    width: '100%',
    height: '100%',
  },
  sheetThumbText: {
    color: APP_THEME.acidLime,
    fontSize: 8,
    fontWeight: '800',
  },
  sheetThumbSub: {
    color: APP_THEME.ivory,
    fontSize: 10,
    fontWeight: '700',
    fontFamily: 'Courier',
  },
  sheetRecordBody: {
    flex: 1,
    gap: 2,
  },
  sheetRecordTop: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 6,
  },
  sheetBeanName: {
    flex: 1,
    color: APP_THEME.ivory,
    fontSize: 11,
    fontWeight: '800',
  },
  sheetDate: {
    color: APP_THEME.textMuted,
    fontSize: 8.5,
    fontFamily: 'Courier',
  },
  sheetStats: {
    color: APP_THEME.beige,
    fontSize: 9.5,
    fontFamily: 'Courier',
  },
  sheetMemo: {
    color: APP_THEME.textMuted,
    fontSize: 9.5,
  },
  openDetailBtn: {
    backgroundColor: APP_THEME.cobalt,
    paddingHorizontal: 9,
    paddingVertical: 6,
    borderRadius: 4,
  },
  openDetailText: {
    color: '#FFFFFF',
    fontSize: 9.5,
    fontWeight: '800',
  },
  journeyStatsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 4,
    marginBottom: 2,
  },
  journeyStatPill: {
    backgroundColor: APP_THEME.surface2,
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    color: APP_THEME.acidLime,
    fontSize: 8,
    fontWeight: '800',
    fontFamily: 'Courier',
    paddingHorizontal: 5,
    paddingVertical: 1.5,
    borderRadius: 3,
  },
  filterChipsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingTop: 3,
  },
  filterChip: {
    backgroundColor: APP_THEME.surface2,
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 999,
  },
  filterChipActive: {
    backgroundColor: APP_THEME.cobalt,
    borderColor: APP_THEME.cobaltLight,
  },
  filterChipText: {
    color: APP_THEME.beige,
    fontSize: 8,
    fontWeight: '700',
  },
  filterChipTextActive: {
    color: '#FFFFFF',
    fontWeight: '800',
  },
  filterClearChip: {
    backgroundColor: APP_THEME.vermilion,
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 999,
  },
  filterClearText: {
    color: '#FFFFFF',
    fontSize: 8,
    fontWeight: '800',
  },
});
