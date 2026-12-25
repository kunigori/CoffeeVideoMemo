import { navigationSymbols } from '../feedback';
import React from 'react';
import {
  Image,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { createThemedStyles, Palette, useAppTheme } from '../theme';

/**
 * アプリケーションの4つの主要画面（設計書 §02.1 準拠）
 * - camera: 撮影・器具認識・抽出データ計測
 * - library: MEDIA / RECORD（撮影動画・抽出記録の閲覧と管理を同一画面内で切替）
 * - map: ロースター・農園・公開記録の探索
 * - settings: カメラ・スケール・公開設定などの管理
 */
export type GlobalNavTab = 'camera' | 'library' | 'map' | 'settings';

export interface GlobalNavRailProps {
  activeTab: GlobalNavTab;
  onSelectTab: (tab: GlobalNavTab) => void;
  /** 横向き左レール (`rail`) または 縦向き最下部バー (`bottom-bar`) */
  layout?: 'rail' | 'bottom-bar';
  /** CAMERA 画面時のみ差し込む下部コントロール群（設定 / 露出 / REC） */
  bottomSlot?: React.ReactNode;
}

const GLOBAL_TABS: readonly { id: GlobalNavTab; label: string }[] = [
  { id: 'camera', label: '撮影' },
  { id: 'library', label: 'ライブラリ' },
  { id: 'map', label: '地図' },
  { id: 'settings', label: '設定' },
] as const;

function NavTabIcon({
  id,
  active,
}: {
  id: GlobalNavTab;
  active: boolean;
}): React.JSX.Element {
  const styles = useStyles();
  const APP_THEME = useAppTheme();
  const [icons, setIcons] = React.useState<Record<string, string>>({});
  React.useEffect(() => {
    let mounted = true;
    navigationSymbols()?.then(map => {
      if (mounted) setIcons(map);
    });
    return () => {
      mounted = false;
    };
  }, []);
  const strokeColor = active ? APP_THEME.onCobalt : APP_THEME.textMuted;

  if (icons[id])
    return (
      <Image
        accessible={false}
        source={{ uri: icons[id] }}
        resizeMode="contain"
        style={[styles.symbol, { tintColor: strokeColor }]}
      />
    );
  switch (id) {
    case 'camera':
      return (
        <View style={styles.iconCanvas}>
          <View style={[styles.cameraTopBump, { borderColor: strokeColor }]} />
          <View style={[styles.cameraBody, { borderColor: strokeColor }]}>
            <View style={[styles.cameraLens, { borderColor: strokeColor }]} />
          </View>
        </View>
      );
    case 'library':
      return (
        <View style={styles.iconCanvas}>
          <View style={[styles.mediaFrame, { borderColor: strokeColor }]}>
            <View
              style={[styles.mediaTopBar, { backgroundColor: strokeColor }]}
            />
            <View
              style={[
                styles.mediaLeftColDivider,
                { backgroundColor: strokeColor },
              ]}
            />
          </View>
        </View>
      );
    case 'map':
      return (
        <View style={styles.iconCanvas}>
          <View style={[styles.mapFrame, { borderColor: strokeColor }]}>
            <View
              style={[styles.mapFoldLeft, { backgroundColor: strokeColor }]}
            />
            <View
              style={[styles.mapFoldRight, { backgroundColor: strokeColor }]}
            />
          </View>
        </View>
      );
    case 'settings':
      return (
        <View style={styles.iconCanvas}>
          <View
            style={[styles.gearToothVertical, { backgroundColor: strokeColor }]}
          />
          <View
            style={[
              styles.gearToothHorizontal,
              { backgroundColor: strokeColor },
            ]}
          />
          <View style={[styles.gearOuterRing, { borderColor: strokeColor }]}>
            <View
              style={[styles.gearInnerHole, { borderColor: strokeColor }]}
            />
          </View>
        </View>
      );
  }
}

/**
 * 全画面共通の横向き左端縦型シングルレール（設計書 §02.2 / §03.4）
 */
export function GlobalNavRail({
  activeTab,
  onSelectTab,
  layout = 'rail',
  bottomSlot,
}: GlobalNavRailProps): React.JSX.Element {
  const styles = useStyles();
  if (layout === 'bottom-bar') {
    return (
      <View style={styles.bottomBar}>
        {GLOBAL_TABS.map(tab => {
          const isSelected = activeTab === tab.id;
          return (
            <TouchableOpacity
              key={tab.id}
              accessibilityRole="tab"
              accessibilityState={{ selected: isSelected }}
              accessibilityLabel={tab.label}
              activeOpacity={0.78}
              style={[styles.bottomBarTab, isSelected && styles.railTabActive]}
              onPress={() => onSelectTab(tab.id)}
            >
              <NavTabIcon id={tab.id} active={isSelected} />
              <Text
                style={[
                  styles.railTabLabel,
                  isSelected && styles.railTabLabelActive,
                ]}
                maxFontSizeMultiplier={1.3}
                numberOfLines={2}
              >
                {tab.label}
              </Text>
            </TouchableOpacity>
          );
        })}
      </View>
    );
  }

  return (
    <View style={styles.rail}>
      <ScrollView
        showsVerticalScrollIndicator={false}
        contentContainerStyle={styles.railBody}
      >
        <View style={styles.navTabsGroup}>
          {GLOBAL_TABS.map(tab => {
            const isSelected = activeTab === tab.id;
            return (
              <TouchableOpacity
                key={tab.id}
                accessibilityRole="tab"
                accessibilityState={{ selected: isSelected }}
                accessibilityLabel={tab.label}
                activeOpacity={0.78}
                style={[styles.railTab, isSelected && styles.railTabActive]}
                onPress={() => onSelectTab(tab.id)}
              >
                <NavTabIcon id={tab.id} active={isSelected} />
                <Text
                  style={[
                    styles.railTabLabel,
                    isSelected && styles.railTabLabelActive,
                  ]}
                  maxFontSizeMultiplier={1.3}
                  numberOfLines={2}
                >
                  {tab.label}
                </Text>
              </TouchableOpacity>
            );
          })}
        </View>

        {bottomSlot ? (
          <>
            <View style={styles.railRule} />
            <View style={styles.bottomSlotContainer}>{bottomSlot}</View>
          </>
        ) : (
          <View style={styles.emptySpacer} />
        )}
      </ScrollView>
    </View>
  );
}

const makeStyles = (APP_THEME: Palette) => StyleSheet.create({
  symbol: { width: 22, height: 20 },
  railBody: { alignItems: 'center', paddingBottom: 12 },
  rail: {
    width: 82,
    backgroundColor: APP_THEME.surface0,
    borderRightWidth: 1,
    borderRightColor: APP_THEME.edge,
    alignItems: 'center',
    paddingVertical: 8,
  },
  navTabsGroup: {
    alignItems: 'center',
    gap: 4,
  },
  railTab: {
    width: 76,
    minHeight: 44,
    borderRadius: 6,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 2,
  },
  railTabActive: {
    backgroundColor: APP_THEME.cobalt,
  },
  iconCanvas: {
    width: 16,
    height: 14,
    transform: [{ scale: 1.25 }],
    marginVertical: 3,
    alignItems: 'center',
    justifyContent: 'center',
    position: 'relative',
  },
  cameraTopBump: {
    width: 6,
    height: 2.5,
    borderTopWidth: 1.4,
    borderLeftWidth: 1.4,
    borderRightWidth: 1.4,
    borderTopLeftRadius: 1.5,
    borderTopRightRadius: 1.5,
    marginBottom: -1,
  },
  cameraBody: {
    width: 14,
    height: 10,
    borderWidth: 1.4,
    borderRadius: 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  cameraLens: {
    width: 5,
    height: 5,
    borderRadius: 2.5,
    borderWidth: 1.3,
  },
  mediaFrame: {
    width: 13,
    height: 12,
    borderWidth: 1.4,
    borderRadius: 1.5,
    position: 'relative',
  },
  mediaTopBar: {
    position: 'absolute',
    top: 3,
    left: 0,
    right: 0,
    height: 1.3,
  },
  mediaLeftColDivider: {
    position: 'absolute',
    top: 3,
    bottom: 0,
    left: 4,
    width: 1.3,
  },
  mapFrame: {
    width: 14,
    height: 11,
    borderWidth: 1.4,
    borderRadius: 1.5,
    position: 'relative',
  },
  mapFoldLeft: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    left: 4,
    width: 1.2,
  },
  mapFoldRight: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    right: 4,
    width: 1.2,
  },
  gearOuterRing: {
    width: 11,
    height: 11,
    borderRadius: 5.5,
    borderWidth: 1.5,
    backgroundColor: APP_THEME.surface0,
    alignItems: 'center',
    justifyContent: 'center',
  },
  gearInnerHole: {
    width: 4.5,
    height: 4.5,
    borderRadius: 2.5,
    borderWidth: 1.3,
  },
  gearToothVertical: {
    position: 'absolute',
    width: 2,
    height: 14,
    borderRadius: 1,
  },
  gearToothHorizontal: {
    position: 'absolute',
    width: 14,
    height: 2,
    borderRadius: 1,
  },
  railTabLabel: {
    color: APP_THEME.textMuted,
    fontSize: 12,
    fontWeight: '800',
    letterSpacing: 0.5,
  },
  railTabLabelActive: {
    color: APP_THEME.onCobalt,
  },
  railRule: {
    width: 40,
    height: 1,
    backgroundColor: APP_THEME.edge,
    marginVertical: 6,
  },
  bottomSlotContainer: {
    width: '100%',
    alignItems: 'center',
  },
  emptySpacer: {
    flex: 1,
  },
  bottomBar: {
    minHeight: 58,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-around',
    backgroundColor: APP_THEME.surface0,
    borderTopWidth: 1,
    borderTopColor: APP_THEME.edge,
    paddingHorizontal: 10,
  },
  bottomBarTab: {
    flex: 1,
    minHeight: 44,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 3,
    marginHorizontal: 4,
  },
});

const useStyles = createThemedStyles(makeStyles);
