import type { BrewSession } from '../../domain/brewSession';
import type { GeoLocationInfo } from '../../domain/beanMatcher';

export type MapTabMode = 'roaster' | 'farm';

export interface MapRegionSpec {
  readonly latitude: number;
  readonly longitude: number;
  readonly latitudeDelta: number;
  readonly longitudeDelta: number;
}

export interface MapPinCluster {
  readonly id: string;
  readonly kind: 'self' | 'community' | 'cluster';
  readonly title: string;
  readonly subtitle: string;
  readonly location: GeoLocationInfo;
  /** Google Maps Marker 配置用の表示緯度（重複ピン回避オフセット済み） */
  readonly displayLatitude: number;
  /** Google Maps Marker 配置用の表示経度（重複ピン回避オフセット済み） */
  readonly displayLongitude: number;
  readonly sessions: readonly BrewSession[];
}

export const COMMUNITY_INDIVIDUAL_ZOOM_THRESHOLD = 2 as const;

/** ロースタータブ初期表示範囲（ユーザーの居住国：日本中心、設計書 §09.2） */
export const ROASTER_INITIAL_REGION: MapRegionSpec = {
  latitude: 35.6,
  longitude: 137.8,
  latitudeDelta: 11.5,
  longitudeDelta: 14.0,
};

/** 農園タブ初期表示範囲（世界のコーヒーベルト中心、設計書 §09.2） */
export const FARM_INITIAL_REGION: MapRegionSpec = {
  latitude: 6.0,
  longitude: 10.0,
  latitudeDelta: 78.0,
  longitudeDelta: 160.0,
};

export function getInitialRegionForMode(mode: MapTabMode): MapRegionSpec {
  return mode === 'roaster' ? ROASTER_INITIAL_REGION : FARM_INITIAL_REGION;
}

/**
 * Google Maps の現在の latitudeDelta から論理ズームレベル (1〜4) を算出する。
 * 広域表示時は 1（他ユーザー記録をクラスタリング）、一定ズーム到達で >= 2（個別ピン展開）。
 */
export function regionToZoomLevel(
  region: MapRegionSpec,
  mode: MapTabMode,
): number {
  const baseDelta = getInitialRegionForMode(mode).latitudeDelta;
  const safeDelta = Math.max(0.05, region.latitudeDelta);
  const ratio = baseDelta / safeDelta;
  if (ratio >= 6) {
    return 4;
  }
  if (ratio >= 3) {
    return 3;
  }
  if (ratio >= 1.6) {
    return 2;
  }
  return 1;
}

/**
 * 現在の地図リージョンを指定倍率で拡大 (factor < 1) または縮小 (factor > 1) する
 */
export function scaleRegionByFactor(
  region: MapRegionSpec,
  factor: number,
): MapRegionSpec {
  const nextLatDelta = Math.max(
    0.05,
    Math.min(120, region.latitudeDelta * factor),
  );
  const nextLngDelta = Math.max(
    0.05,
    Math.min(260, region.longitudeDelta * factor),
  );
  return {
    latitude: region.latitude,
    longitude: region.longitude,
    latitudeDelta: nextLatDelta,
    longitudeDelta: nextLngDelta,
  };
}

/**
 * 自分の記録と他ユーザーの公開記録から、Google Maps 描画用のピン・クラスター配列を生成する。
 * - 位置情報が未確定 (location === null) の記録は地図へ無理に表示しない（設計書 §09.7）
 * - 同一ロースター/農園の複数記録は1地点に集約する（設計書 §09.3）
 * - 他ユーザー記録は zoomLevel < COMMUNITY_INDIVIDUAL_ZOOM_THRESHOLD の時、地域クラスターへ集約する（設計書 §09.4）
 */
export function buildMapPins(params: {
  ownSessions: readonly BrewSession[];
  communitySessions: readonly BrewSession[];
  mode: MapTabMode;
  showCommunityLayer: boolean;
  zoomLevel: number;
}): MapPinCluster[] {
  const { ownSessions, communitySessions, mode, showCommunityLayer, zoomLevel } =
    params;

  const extractPlace = (
    session: BrewSession,
  ): { key: string; title: string; location: GeoLocationInfo } | null => {
    if (mode === 'roaster') {
      if (!session.roaster.location) {
        return null;
      }
      return {
        key:
          session.roaster.locationId ??
          session.roaster.id ??
          session.roaster.name,
        title: session.roaster.locationName ?? session.roaster.name,
        location: session.roaster.location,
      };
    }
    if (!session.farm.location) {
      return null;
    }
    return {
      key: session.farm.id ?? session.farm.name,
      title: session.farm.name,
      location: session.farm.location,
    };
  };

  const pins: MapPinCluster[] = [];

  // 1. 自分の記録を同一地点で集約
  const ownMap = new Map<
    string,
    { title: string; location: GeoLocationInfo; sessions: BrewSession[] }
  >();
  for (const s of ownSessions) {
    const place = extractPlace(s);
    if (!place) {
      continue;
    }
    const existing = ownMap.get(place.key);
    if (existing) {
      existing.sessions.push(s);
    } else {
      ownMap.set(place.key, {
        title: place.title,
        location: place.location,
        sessions: [s],
      });
    }
  }

  for (const [key, group] of ownMap.entries()) {
    pins.push({
      id: `self_${mode}_${key}`,
      kind: 'self',
      title: group.title,
      subtitle: `${group.location.country} / ${group.location.region}`,
      location: group.location,
      displayLatitude: group.location.latitude,
      displayLongitude: group.location.longitude,
      sessions: group.sessions,
    });
  }

  // 2. 他人の公開記録レイヤー
  if (!showCommunityLayer) {
    return pins;
  }

  if (zoomLevel < COMMUNITY_INDIVIDUAL_ZOOM_THRESHOLD) {
    // 広域表示時は国単位でクラスタリング（設計書 §09.4）
    const clusterMap = new Map<
      string,
      { location: GeoLocationInfo; sessions: BrewSession[] }
    >();
    for (const s of communitySessions) {
      const place = extractPlace(s);
      if (!place) {
        continue;
      }
      const clusterKey = place.location.country;
      const existing = clusterMap.get(clusterKey);
      if (existing) {
        existing.sessions.push(s);
      } else {
        clusterMap.set(clusterKey, {
          location: place.location,
          sessions: [s],
        });
      }
    }

    for (const [country, group] of clusterMap.entries()) {
      pins.push({
        id: `cluster_${mode}_${country}`,
        kind: 'cluster',
        title: `${country} 公開記録`,
        subtitle: `ズームインで個別ピンを展開 (${group.sessions.length}件)`,
        location: group.location,
        displayLatitude: group.location.latitude,
        displayLongitude: group.location.longitude,
        sessions: group.sessions,
      });
    }
    return pins;
  }

  // ズームしきい値到達時：個別公開ピンを展開
  const commMap = new Map<
    string,
    { title: string; location: GeoLocationInfo; sessions: BrewSession[] }
  >();
  for (const s of communitySessions) {
    const place = extractPlace(s);
    if (!place) {
      continue;
    }
    const existing = commMap.get(place.key);
    if (existing) {
      existing.sessions.push(s);
    } else {
      commMap.set(place.key, {
        title: place.title,
        location: place.location,
        sessions: [s],
      });
    }
  }

  // 自分の記録ピンと完全に同座標の場合のみ視認性確保のため微小オフセット
  const overlapOffsetDeg = mode === 'roaster' ? 0.015 : 0.35;

  for (const [key, group] of commMap.entries()) {
    const overlapsOwn = ownMap.has(key);
    pins.push({
      id: `community_${mode}_${key}`,
      kind: 'community',
      title: group.title,
      subtitle: `${group.location.country} / ${group.location.region}`,
      location: group.location,
      displayLatitude:
        group.location.latitude + (overlapsOwn ? overlapOffsetDeg : 0),
      displayLongitude:
        group.location.longitude + (overlapsOwn ? overlapOffsetDeg : 0),
      sessions: group.sessions,
    });
  }

  return pins;
}

export interface CoffeeJourneyStats {
  readonly totalBrews: number;
  readonly uniqueRoasters: number;
  readonly uniqueCountries: number;
  readonly uniqueFarms: number;
}

/**
 * 自分の抽出履歴からコーヒー遍歴サマリーを算出する（設計書 §09.9）
 */
export function computeCoffeeJourneyStats(
  ownSessions: readonly BrewSession[],
): CoffeeJourneyStats {
  const roasterSet = new Set<string>();
  const countrySet = new Set<string>();
  const farmSet = new Set<string>();

  for (const s of ownSessions) {
    const rId = s.roaster.id?.trim();
    const rName = s.roaster.name.trim();
    if (rId) {
      roasterSet.add(rId);
    } else if (rName && rName !== '未登録ロースター') {
      roasterSet.add(rName);
    }
    const c = s.beans.country.trim();
    if (c && c.toUpperCase() !== 'UNKNOWN') {
      countrySet.add(c.toUpperCase());
    }
    const fId = s.farm.id?.trim();
    const fName = s.farm.name.trim();
    if (fId) {
      farmSet.add(fId);
    } else if (fName && fName !== '未登録農園') {
      farmSet.add(fName);
    }
  }

  return {
    totalBrews: ownSessions.length,
    uniqueRoasters: roasterSet.size,
    uniqueCountries: countrySet.size,
    uniqueFarms: farmSet.size,
  };
}

export interface MapSessionFilter {
  readonly country: string | null;
  readonly process: string | null;
}

/**
 * MAP画面の産地国・精製方法フィルター適用
 */
export function filterMapSessions(
  sessions: readonly BrewSession[],
  filter: MapSessionFilter,
): BrewSession[] {
  return sessions.filter(s => {
    if (filter.country && s.beans.country !== filter.country) {
      return false;
    }
    if (filter.process && s.beans.process !== filter.process) {
      return false;
    }
    return true;
  });
}

export function extractMapFilterOptions(
  sessions: readonly BrewSession[],
): {
  readonly countries: readonly string[];
  readonly processes: readonly string[];
} {
  const countries = new Set<string>();
  const processes = new Set<string>();

  for (const s of sessions) {
    if (s.beans.country && s.beans.country.toUpperCase() !== 'UNKNOWN') {
      countries.add(s.beans.country);
    }
    if (s.beans.process && s.beans.process.trim()) {
      processes.add(s.beans.process.trim());
    }
  }

  return {
    countries: Array.from(countries).sort(),
    processes: Array.from(processes).sort(),
  };
}
