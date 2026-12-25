import { SafeAreaView } from 'react-native-safe-area-context';
import { useReducedMotion } from '../../../shared/feedback';
import React, { useCallback, useMemo, useRef, useState } from 'react';
import {
  StatusBar,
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
import { createThemedStyles, Palette, useAppTheme } from '../../../shared/theme';
import {
  buildMapPins,
  computeCoffeeJourneyStats,
  extractMapFilterOptions,
  filterMapSessions,
  getInitialRegionForMode,
  MapPinCluster,
  MapRegionSpec,
  MapTabMode,
  regionToZoomLevel,
} from '../mapProjection';

export interface MapMemory {
  mapMode: MapTabMode;
  currentRegion: MapRegionSpec;
  selectedPinId: string | null;
  sheetMode: SheetHeightMode;
  sortOrder: SortOrder;
  selectedCountry: string | null;
  selectedProcess: string | null;
  showCommunityLayer: boolean;
}
export interface MapScreenProps {
  memory?: React.RefObject<MapMemory | null>;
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
  memory,
  activeNavTab,
  onSelectNavTab,
  ownSessions,
  communitySessions,
  onOpenSessionDetail,
  googleMapsApiKeyConfigured = false,
}: MapScreenProps): React.JSX.Element {
  const styles = useStyles();
  const APP_THEME = useAppTheme();
  const { width, height, fontScale } = useWindowDimensions();
  const isPortrait = height > width;
  const useGoogleMapsProvider =
    Platform.OS === 'android' || googleMapsApiKeyConfigured === true;
  const reduce = useReducedMotion();
  const initial = useRef(memory?.current).current;
  const mapRef = useRef<MapView>(null);
  const [mapMode, setMapMode] = useState<MapTabMode>(
    initial?.mapMode ?? 'roaster',
  );
  const [showCommunityLayer, setShowCommunityLayer] = useState<boolean>(
    initial?.showCommunityLayer ?? false,
  );
  const [currentRegion, setCurrentRegion] = useState<MapRegionSpec>(
    () => initial?.currentRegion ?? getInitialRegionForMode('roaster'),
  );
  const [zoomLevel, setZoomLevel] = useState<number>(() =>
    regionToZoomLevel(currentRegion, mapMode),
  );
  const [selectedPinId, setSelectedPinId] = useState<string | null>(
    initial?.selectedPinId ?? null,
  );
  const [sheetMode, setSheetMode] = useState<SheetHeightMode>(
    initial?.sheetMode ?? 'closed',
  );
  const [sortOrder, setSortOrder] = useState<SortOrder>(
    initial?.sortOrder ?? 'newest',
  );
  const [selectedCountry, setSelectedCountry] = useState<string | null>(
    initial?.selectedCountry ?? null,
  );
  const [selectedProcess, setSelectedProcess] = useState<string | null>(
    initial?.selectedProcess ?? null,
  );

  React.useEffect(() => {
    if (memory)
      memory.current = {
        mapMode,
        currentRegion,
        selectedPinId,
        sheetMode,
        sortOrder,
        selectedCountry,
        selectedProcess,
        showCommunityLayer,
      };
  }, [
    memory,
    mapMode,
    currentRegion,
    selectedPinId,
    sheetMode,
    sortOrder,
    selectedCountry,
    selectedProcess,
    showCommunityLayer,
  ]);
  const journeyStats = useMemo(
    () =>
      computeCoffeeJourneyStats(
        showCommunityLayer ? communitySessions : ownSessions,
      ),
    [ownSessions, showCommunityLayer, communitySessions],
  );

  const filterOptions = useMemo(() => {
    const pool = showCommunityLayer ? communitySessions : ownSessions;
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
        ownSessions: showCommunityLayer ? [] : filteredOwnSessions,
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
      mapRef.current?.animateToRegion(nextRegion, reduce ? 0 : 280);
    },
    [mapMode, reduce],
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
      setSheetMode(fontScale > 1.4 ? 'full' : 'half');
    },
    [animateTo, mapMode, fontScale],
  );

  const handleSwitchMode = useCallback(
    (nextMode: MapTabMode) => {
      const targetRegion = getInitialRegionForMode(nextMode);
      setMapMode(nextMode);
      setSelectedPinId(null);
      setSheetMode('closed');
      animateTo(targetRegion, nextMode);
    },
    [animateTo],
  );

  const handleResetRegion = useCallback(() => {
    animateTo(getInitialRegionForMode(mapMode), mapMode);
  }, [animateTo, mapMode]);

  return (
    <SafeAreaView edges={['top', 'bottom']} style={styles.root}>
      <StatusBar hidden={false} barStyle={APP_THEME.mode === 'light' ? 'dark-content' : 'light-content'} />
      <View style={styles.topHeader}>
        <View style={styles.ovalSegmentTrack}>
          <TouchableOpacity
            accessibilityRole="button"
            style={[
              styles.ovalSegmentBtn,
              mapMode === 'roaster' && styles.ovalSegmentBtnActive,
            ]}
            accessibilityState={{ selected: mapMode === 'roaster' }}
            onPress={() => handleSwitchMode('roaster')}
          >
            <Text
              maxFontSizeMultiplier={1.55}
              style={[
                styles.ovalSegmentText,
                mapMode === 'roaster' && styles.ovalSegmentTextActive,
              ]}
            >
              ロースター
            </Text>
          </TouchableOpacity>
          <TouchableOpacity
            accessibilityRole="button"
            style={[
              styles.ovalSegmentBtn,
              mapMode === 'farm' && styles.ovalSegmentBtnActive,
            ]}
            accessibilityState={{ selected: mapMode === 'farm' }}
            onPress={() => handleSwitchMode('farm')}
          >
            <Text
              maxFontSizeMultiplier={1.55}
              style={[
                styles.ovalSegmentText,
                mapMode === 'farm' && styles.ovalSegmentTextActive,
              ]}
            >
              農園
            </Text>
          </TouchableOpacity>
        </View>

        {__DEV__ && communitySessions.length > 0 && (
          <TouchableOpacity
            accessibilityRole="switch"
            accessibilityState={{ checked: showCommunityLayer }}
            style={[
              styles.layerToggleBtn,
              showCommunityLayer && styles.layerToggleBtnOn,
            ]}
            onPress={() => {
              setSelectedCountry(null);
              setSelectedProcess(null);
              setSelectedPinId(null);
              setSheetMode('closed');
              setShowCommunityLayer(prev => !prev);
            }}
          >
            <Text
              maxFontSizeMultiplier={1.55}
              style={[
                styles.layerToggleText,
                showCommunityLayer && styles.layerToggleTextOn,
              ]}
            >
              {showCommunityLayer ? 'デモ表示中' : 'デモを表示'}
            </Text>
          </TouchableOpacity>
        )}
      </View>

      <View style={[styles.workspace, isPortrait && styles.workspacePortrait]}>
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
            initialRegion={
              initial?.currentRegion ?? getInitialRegionForMode('roaster')
            }
            customMapStyle={
              useGoogleMapsProvider && APP_THEME.mode === 'dark' ? COFFEE_DARK_MAP_STYLE : undefined
            }
            userInterfaceStyle={APP_THEME.mode}
            showsCompass={false}
            showsMyLocationButton={false}
            toolbarEnabled={false}
            onRegionChangeComplete={handleRegionChangeComplete}
          >
            {pins.map(pin => {
              const isSelected = selectedPin?.id === pin.id;
              return (
                <Marker
                  accessibilityLabel={
                    pin.title + '、' + pin.sessions.length + '件'
                  }
                  key={pin.id}
                  coordinate={{
                    latitude: pin.displayLatitude,
                    longitude: pin.displayLongitude,
                  }}
                  title={pin.title}
                  description={pin.subtitle}
                  tracksViewChanges={isSelected}
                  onPress={() => handleSelectPin(pin)}
                >
                  <View style={styles.markerWrapper}>
                    <View
                      style={[
                        pin.kind === 'self'
                          ? styles.pinSelf
                          : pin.kind === 'cluster'
                          ? styles.pinCluster
                          : styles.pinCommunity,
                        isSelected && styles.pinSelectedOutline,
                      ]}
                    >
                      <Text
                        style={[
                          styles.pinCountText,
                          pin.kind === 'cluster' && styles.pinClusterText,
                        ]}
                      >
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
          <ScrollView
            style={styles.legendCard}
            contentContainerStyle={styles.legendContent}
          >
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
            <Text style={styles.legendText}>
              {showCommunityLayer
                ? 'サンプル記録のみ'
                : '自分の記録　' + ownPinCount + '地点'}
            </Text>
            {filterOptions.countries.length > 0 ||
            filterOptions.processes.length > 0 ? (
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={styles.filterChipsRow}
              >
                {selectedCountry || selectedProcess ? (
                  <TouchableOpacity
                    accessibilityRole="button"
                    style={styles.filterClearChip}
                    onPress={() => {
                      setSelectedCountry(null);
                      setSelectedProcess(null);
                    }}
                  >
                    <Text style={styles.filterClearText}>× 解除</Text>
                  </TouchableOpacity>
                ) : null}
                {filterOptions.countries.map(c => {
                  const active = selectedCountry === c;
                  return (
                    <TouchableOpacity
                      accessibilityRole="button"
                      key={`c_${c}`}
                      style={[
                        styles.filterChip,
                        active && styles.filterChipActive,
                      ]}
                      onPress={() =>
                        setSelectedCountry(prev => (prev === c ? null : c))
                      }
                    >
                      <Text
                        style={[
                          styles.filterChipText,
                          active && styles.filterChipTextActive,
                        ]}
                      >
                        {c}
                      </Text>
                    </TouchableOpacity>
                  );
                })}
                {filterOptions.processes.map(p => {
                  const active = selectedProcess === p;
                  return (
                    <TouchableOpacity
                      accessibilityRole="button"
                      key={`p_${p}`}
                      style={[
                        styles.filterChip,
                        active && styles.filterChipActive,
                      ]}
                      onPress={() =>
                        setSelectedProcess(prev => (prev === p ? null : p))
                      }
                    >
                      <Text
                        style={[
                          styles.filterChipText,
                          active && styles.filterChipTextActive,
                        ]}
                      >
                        {p}
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </ScrollView>
            ) : null}
            {ownPinCount === 0 && !showCommunityLayer ? (
              <Text style={styles.emptyMapHint}>
                位置を確認できた記録だけを地図に表示します。絞り込みや豆情報を確認してください。
              </Text>
            ) : null}
          </ScrollView>

          {/* Top-Right Zoom Controls */}
          <View style={styles.zoomControls}>
            <TouchableOpacity
              accessibilityRole="button"
              style={styles.zoomResetBtn}
              onPress={handleResetRegion}
            >
              <Text maxFontSizeMultiplier={1.5} style={styles.zoomResetText}>
                全体
              </Text>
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
              ]}
            >
              <ScrollView contentContainerStyle={styles.sheetListContent}>
                <View style={styles.sheetHeader}>
                  <View style={styles.sheetTitleGroup}>
                    <View style={styles.sheetOwnerRow}>
                      <View
                        style={[
                          styles.ownerBadge,
                          selectedPin.kind === 'self'
                            ? styles.ownerBadgeSelf
                            : styles.ownerBadgeCommunity,
                        ]}
                      >
                        <Text style={styles.ownerBadgeText}>
                          {selectedPin.kind === 'self'
                            ? '自分の記録'
                            : 'サンプル公開記録 (デモ)'}
                        </Text>
                      </View>
                    </View>
                    <Text style={styles.sheetTitle} numberOfLines={1}>
                      {selectedPin.title}
                    </Text>
                    <Text style={styles.sheetSubtitle}>
                      {selectedPin.subtitle} • {sortedPinSessions.length}
                      件の抽出記録
                    </Text>
                  </View>

                  <View style={styles.sheetActions}>
                    <TouchableOpacity
                      accessibilityRole="button"
                      style={styles.sheetMiniBtn}
                      onPress={() =>
                        setSortOrder(prev =>
                          prev === 'newest' ? 'oldest' : 'newest',
                        )
                      }
                    >
                      <Text style={styles.sheetMiniBtnText}>
                        {sortOrder === 'newest' ? '新しい順 ↓' : '古い順 ↑'}
                      </Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      accessibilityRole="button"
                      style={styles.sheetMiniBtn}
                      onPress={() =>
                        setSheetMode(prev =>
                          prev === 'half' ? 'full' : 'half',
                        )
                      }
                    >
                      <Text style={styles.sheetMiniBtnText}>
                        {sheetMode === 'half' ? '広げる ▲' : '縮める ▼'}
                      </Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      accessibilityRole="button"
                      accessibilityLabel="詳細を閉じる"
                      style={styles.sheetCloseBtn}
                      onPress={() => {
                        setSheetMode('closed');
                        setSelectedPinId(null);
                      }}
                    >
                      <Text style={styles.sheetCloseText}>×</Text>
                    </TouchableOpacity>
                  </View>
                </View>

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
                            {session.authorName
                              ? ` • ${session.authorName}`
                              : ''}
                          </Text>
                        </View>
                        <Text style={styles.sheetStats}>
                          粉{' '}
                          {formatNullableMetric(
                            session.recipe.doseGrams,
                            'g',
                            0,
                          )}{' '}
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
                          accessibilityRole="button"
                          style={styles.openDetailBtn}
                          onPress={() => onOpenSessionDetail(session.sessionId)}
                        >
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
    </SafeAreaView>
  );
}

const makeStyles = (APP_THEME: Palette) => StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: APP_THEME.black,
  },
  topHeader: {
    minHeight: 56,
    flexWrap: 'wrap',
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
    fontSize: 13,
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
    justifyContent: 'center',
    minHeight: 44,
    paddingHorizontal: 18,
    paddingVertical: 5,
    borderRadius: 999,
  },
  ovalSegmentBtnActive: {
    backgroundColor: APP_THEME.cobalt,
  },
  ovalSegmentText: {
    color: APP_THEME.textMuted,
    fontSize: 13,
    fontWeight: '800',
  },
  ovalSegmentTextActive: {
    color: '#FFFFFF',
  },
  layerToggleBtn: {
    justifyContent: 'center',
    minHeight: 44,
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
    fontSize: 13,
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
    backgroundColor: APP_THEME.mode === 'light' ? APP_THEME.surface2 : '#1B1916',
    overflow: 'hidden',
  },
  markerWrapper: { minWidth: 44, minHeight: 44, alignItems: 'center' },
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
    fontSize: 13,
    fontWeight: '800',
    fontFamily: 'Courier',
  },
  pinClusterText: {
    color: APP_THEME.acidLime,
  },
  pinLabelPill: {
    marginTop: 2,
    maxWidth: 118,
    backgroundColor: APP_THEME.overlay,
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    paddingHorizontal: 5,
    paddingVertical: 1.5,
    borderRadius: 3,
  },
  pinLabelText: {
    color: APP_THEME.ivory,
    fontSize: 13,
    fontWeight: '700',
  },
  legendContent: { padding: 10, gap: 6 },
  legendCard: {
    maxHeight: '34%',
    position: 'absolute',
    top: 10,
    left: 12,
    right: 72,
    backgroundColor: APP_THEME.overlay,
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    borderRadius: 6,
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
    fontSize: 13,
    fontWeight: '700',
  },
  emptyMapHint: {
    color: APP_THEME.textMuted,
    fontSize: 13,
    marginTop: 2,
  },
  zoomControls: {
    position: 'absolute',
    top: 10,
    right: 12,
    gap: 5,
  },
  zoomBtn: {
    width: 44,
    height: 44,
    backgroundColor: APP_THEME.mode === 'light' ? APP_THEME.overlay : 'rgba(25, 25, 23, 0.9)',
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
    minWidth: 48,
    minHeight: 44,
    justifyContent: 'center',
    paddingVertical: 5,
    backgroundColor: APP_THEME.beige,
    borderRadius: 5,
    alignItems: 'center',
  },
  zoomResetText: {
    color: APP_THEME.black,
    fontSize: 13,
    fontWeight: '800',
  },
  bottomSheet: {
    position: 'absolute',
    left: 12,
    right: 12,
    bottom: 0,
    backgroundColor: APP_THEME.sheet,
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
    flexWrap: 'wrap',
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    borderBottomWidth: 1,
    borderBottomColor: APP_THEME.edge,
    paddingBottom: 8,
    marginBottom: 8,
    gap: 8,
  },
  sheetTitleGroup: { width: '100%', gap: 2 },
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
    fontSize: 13,
    fontWeight: '800',
  },
  precisionBadge: {
    color: APP_THEME.textMuted,
    fontSize: 13,
    fontWeight: '700',
  },
  sheetTitle: {
    color: APP_THEME.ivory,
    fontSize: 17,
    fontWeight: '800',
  },
  sheetSubtitle: {
    color: APP_THEME.beige,
    fontSize: 13,
  },
  sheetActions: {
    flexWrap: 'wrap',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  sheetMiniBtn: {
    justifyContent: 'center',
    minHeight: 44,
    backgroundColor: APP_THEME.surface2,
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 4,
  },
  sheetMiniBtnText: {
    color: APP_THEME.ivory,
    fontSize: 13,
    fontWeight: '700',
  },
  sheetCloseBtn: {
    width: 44,
    height: 44,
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
    flexWrap: 'wrap',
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
    fontSize: 13,
    fontWeight: '800',
  },
  sheetThumbSub: {
    color: APP_THEME.ivory,
    fontSize: 13,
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
    fontSize: 13,
    fontWeight: '800',
  },
  sheetDate: {
    color: APP_THEME.textMuted,
    fontSize: 13,
    fontFamily: 'Courier',
  },
  sheetStats: {
    color: APP_THEME.beige,
    fontSize: 13,
    fontFamily: 'Courier',
  },
  sheetMemo: {
    color: APP_THEME.textMuted,
    fontSize: 13,
  },
  openDetailBtn: {
    justifyContent: 'center',
    minHeight: 44,
    backgroundColor: APP_THEME.cobalt,
    paddingHorizontal: 9,
    paddingVertical: 6,
    borderRadius: 4,
  },
  openDetailText: {
    color: '#FFFFFF',
    fontSize: 13,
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
    fontSize: 13,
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
    justifyContent: 'center',
    minHeight: 44,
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
    fontSize: 13,
    fontWeight: '700',
  },
  filterChipTextActive: {
    color: '#FFFFFF',
    fontWeight: '800',
  },
  filterClearChip: {
    justifyContent: 'center',
    minHeight: 44,
    backgroundColor: APP_THEME.vermilion,
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 999,
  },
  filterClearText: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '800',
  },
});

const useStyles = createThemedStyles(makeStyles);
