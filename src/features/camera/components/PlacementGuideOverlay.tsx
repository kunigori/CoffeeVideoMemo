import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import {
  BREW_THEME,
  CaptureWorkflowMode,
  TARGET_FPS,
} from '../constants';

export type ZoneRecognitionBadgeStatus =
  | 'detecting'
  | 'recognized'
  | 'unrecognized';

export interface PlacementGuideOverlayProps {
  visible?: boolean;
  captureMode: CaptureWorkflowMode;
  isRecording: boolean;
  videoWidth?: number;
  videoHeight?: number;
  millStatus?: ZoneRecognitionBadgeStatus;
  dripperStatus?: ZoneRecognitionBadgeStatus;
  beansStatus?: ZoneRecognitionBadgeStatus;
}

function getZoneStatusLabel(
  status: ZoneRecognitionBadgeStatus,
  defaultTag: string,
): { label: string; isPositive: boolean; isDetecting: boolean } {
  if (status === 'recognized') {
    return { label: '認識完了', isPositive: true, isDetecting: false };
  }
  if (status === 'detecting') {
    return { label: '検出中...', isPositive: false, isDetecting: true };
  }
  return { label: defaultTag, isPositive: false, isDetecting: false };
}

/**
 * SIDE-VIEW VIEWFINDER OVERLAY: PlacementGuideOverlay (設計書 §03.3 / §04.1 準拠)
 *
 * - 俯瞰向けの中心サークルを廃止し、サイドビュー専用ガイドを採用：
 *   1. 水平ライン（ホライゾンライン）
 *   2. 垂直中心軸（ケトル湯線 → ドリッパー → サーバー → スケール）
 *   3. ドリッパー配置目安・サーバー配置目安・スケール配置目安
 * - 横幅 3 : 4 : 3 の3認識エリア（01 MILL / 02 DRIPPER / 03 BEANS）と
 *   検出中・認識完了・未判定の視覚ステータスを表示する。
 * - ガイドは撮影時のみプレビュー上へ表示し、原本動画には焼き込まない。
 */
export function PlacementGuideOverlay({
  visible = true,
  captureMode,
  videoWidth = 3840,
  videoHeight = 2160,
  millStatus = 'unrecognized',
  dripperStatus = 'unrecognized',
  beansStatus = 'unrecognized',
}: PlacementGuideOverlayProps): React.JSX.Element {
  const isDripOnly = captureMode === 'drip-only';

  const millBadge = getZoneStatusLabel(millStatus, '未判定 / TFLite');
  const dripperBadge = getZoneStatusLabel(dripperStatus, 'SIDE-VIEW ROI');
  const beansBadge = getZoneStatusLabel(beansStatus, '未判定 / OCR');

  return (
    <View style={styles.overlayRoot} pointerEvents="none">
      {/* 3:4:3 ゾーン分割線 & サイドビュー専用ガイド (GUIDES OFF で非表示) */}
      {visible ? (
        <>
          <View style={[styles.zoneDivider, styles.zoneDividerFirst]} />
          <View style={[styles.zoneDivider, styles.zoneDividerSecond]} />

          {/* 画面全体の水平ライン（カウンター天板 / ホライゾン基準線） */}
          <View style={styles.horizonGuideLine} />

          {/* 01 / LEFT (30%): MILL (コーヒーミル認識エリア) */}
          <View
            style={[
              styles.yellowGuideBox,
              styles.yellowGuideBoxLeft,
              isDripOnly && styles.dimmedSubzone,
            ]}>
            <View style={[styles.yellowCorner, styles.cornerTL]} />
            <View style={[styles.yellowCorner, styles.cornerTR]} />
            <View style={[styles.yellowCorner, styles.cornerBL]} />
            <View style={[styles.yellowCorner, styles.cornerBR]} />

            <View style={styles.subzoneCenterAnchor}>
              <Text style={styles.yellowGuideCaption}>MILL / GRINDER</Text>
              <Text style={styles.subzoneHintText}>
                {millStatus === 'recognized' ? '認識済み' : 'ミル配置目安'}
              </Text>
            </View>
          </View>

          {/* 02 / CENTER (40%): SIDE-VIEW 垂直中心軸 + ドリッパー / サーバー / スケール配置目安 */}
          <View style={styles.sideViewFrame}>
            <View style={[styles.cobaltCorner, styles.cornerTL]} />
            <View style={[styles.cobaltCorner, styles.cornerTR]} />
            <View style={[styles.cobaltCorner, styles.cornerBL]} />
            <View style={[styles.cobaltCorner, styles.cornerBR]} />

            {/* 垂直中心軸（湯の落ちるライン） */}
            <View style={styles.verticalCenterAxis} />

            {/* 上段：ドリッパー配置目安 */}
            <View style={[styles.tierBox, styles.tierDripper]}>
              <Text style={styles.tierLabel}>DRIPPER（ドリッパー目安）</Text>
            </View>

            {/* 中段：サーバー・液面配置目安 */}
            <View style={[styles.tierBox, styles.tierServer]}>
              <Text style={styles.tierLabel}>SERVER（サーバー・液面）</Text>
            </View>

            {/* 下段：コーヒースケール配置目安 */}
            <View style={[styles.tierBox, styles.tierScale]}>
              <Text style={styles.tierLabelScale}>
                SCALE（スケール水平ベース）
              </Text>
            </View>
          </View>

          {/* 03 / RIGHT (30%): BEANS (コーヒー豆パッケージOCRエリア) */}
          <View
            style={[
              styles.yellowGuideBox,
              styles.yellowGuideBoxRight,
              isDripOnly && styles.dimmedSubzone,
            ]}>
            <View style={[styles.yellowCorner, styles.cornerTL]} />
            <View style={[styles.yellowCorner, styles.cornerTR]} />
            <View style={[styles.yellowCorner, styles.cornerBL]} />
            <View style={[styles.yellowCorner, styles.cornerBR]} />

            <View style={styles.subzoneCenterAnchor}>
              <Text style={styles.yellowGuideCaption}>BEAN BAG OCR</Text>
              <Text style={styles.subzoneHintText}>
                {beansStatus === 'recognized'
                  ? '豆情報取得済み'
                  : beansStatus === 'detecting'
                    ? 'OCR解析中...'
                    : '豆袋配置目安'}
              </Text>
            </View>
          </View>
        </>
      ) : null}

      {/* Top 3 Zone Header Labels + 認識状態チップ (設計書 §04.1) */}
      <View
        style={[
          styles.zoneHeader,
          styles.zoneHeaderLeft,
          isDripOnly && styles.dimmedSubzone,
        ]}>
        <Text style={styles.zoneNum}>01 /</Text>
        <Text style={styles.zoneLabel}>MILL</Text>
        <View
          style={[
            styles.zoneChip,
            millBadge.isPositive
              ? styles.zoneChipSuccess
              : millBadge.isDetecting
                ? styles.zoneChipDetecting
                : styles.zoneChipIdle,
          ]}>
          <Text
            style={[
              styles.zoneChipText,
              millBadge.isPositive && styles.zoneChipTextSuccess,
            ]}>
            {millBadge.label}
          </Text>
        </View>
      </View>

      <View style={[styles.zoneHeader, styles.zoneHeaderMiddle]}>
        <Text style={styles.zoneNum}>02 /</Text>
        <Text style={[styles.zoneLabel, styles.zoneLabelMiddle]}>DRIPPER</Text>
        <View
          style={[
            styles.zoneChip,
            dripperBadge.isPositive
              ? styles.zoneChipSuccess
              : styles.zoneChipCobalt,
          ]}>
          <Text
            style={[
              styles.zoneChipText,
              dripperBadge.isPositive && styles.zoneChipTextSuccess,
            ]}>
            {dripperBadge.label}
          </Text>
        </View>
      </View>

      <View
        style={[
          styles.zoneHeader,
          styles.zoneHeaderRight,
          isDripOnly && styles.dimmedSubzone,
        ]}>
        <Text style={styles.zoneNum}>03 /</Text>
        <Text style={styles.zoneLabel}>BEANS</Text>
        <View
          style={[
            styles.zoneChip,
            beansBadge.isPositive
              ? styles.zoneChipSuccess
              : beansBadge.isDetecting
                ? styles.zoneChipDetecting
                : styles.zoneChipIdle,
          ]}>
          <Text
            style={[
              styles.zoneChipText,
              beansBadge.isPositive && styles.zoneChipTextSuccess,
            ]}>
            {beansBadge.label}
          </Text>
        </View>
      </View>

      {/* Bottom Horizon & Frame Info */}
      <View style={styles.timecodeOverlay}>
        <Text style={styles.horizonDot}>●</Text>
        <Text style={styles.horizonText}>
          {'  SIDE-VIEW HORIZON   /   非破壊ガイド（原本動画には未焼込）'}
        </Text>
      </View>

      <View style={styles.frameInfo}>
        <Text style={styles.frameInfoStrong}>16 : 9</Text>
        <Text style={styles.frameInfoSmall}>
          {videoWidth}x{videoHeight} @ {TARGET_FPS}fps
        </Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  overlayRoot: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  },
  zoneDivider: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    width: 1,
    backgroundColor: 'rgba(217, 203, 183, 0.22)',
  },
  zoneDividerFirst: {
    left: '30%',
  },
  zoneDividerSecond: {
    right: '30%',
  },
  horizonGuideLine: {
    position: 'absolute',
    left: '2%',
    right: '2%',
    bottom: 42,
    height: 1,
    backgroundColor: 'rgba(198, 243, 74, 0.35)',
  },
  yellowGuideBox: {
    position: 'absolute',
    top: 36,
    bottom: 36,
    width: '27%',
    borderWidth: 1.2,
    borderStyle: 'dashed',
    borderColor: 'rgba(198, 243, 74, 0.72)',
    backgroundColor: 'rgba(198, 243, 74, 0.03)',
  },
  yellowGuideBoxLeft: {
    left: '1.5%',
  },
  yellowGuideBoxRight: {
    right: '1.5%',
  },
  yellowCorner: {
    position: 'absolute',
    width: 18,
    height: 18,
    borderColor: BREW_THEME.acid,
  },
  subzoneCenterAnchor: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
  },
  yellowGuideCaption: {
    color: BREW_THEME.acid,
    fontSize: 8.5,
    fontWeight: '800',
    letterSpacing: 0.9,
  },
  subzoneHintText: {
    color: BREW_THEME.oatmeal,
    fontSize: 8,
    fontWeight: '600',
    backgroundColor: 'rgba(25, 25, 23, 0.65)',
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 3,
  },
  dimmedSubzone: {
    opacity: 0.32,
  },
  sideViewFrame: {
    position: 'absolute',
    left: '31.5%',
    width: '37%',
    top: 36,
    bottom: 36,
    paddingHorizontal: 14,
    paddingVertical: 8,
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  verticalCenterAxis: {
    position: 'absolute',
    top: 6,
    bottom: 6,
    left: '50%',
    width: 1,
    backgroundColor: 'rgba(111, 146, 255, 0.55)',
  },
  tierBox: {
    width: '82%',
    borderWidth: 1,
    borderStyle: 'dashed',
    borderColor: 'rgba(111, 146, 255, 0.65)',
    backgroundColor: 'rgba(40, 85, 217, 0.08)',
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 4,
  },
  tierDripper: {
    flex: 1.1,
    width: '72%',
    marginBottom: 4,
  },
  tierServer: {
    flex: 1.2,
    width: '78%',
    marginBottom: 4,
  },
  tierScale: {
    height: 24,
    width: '92%',
    borderStyle: 'solid',
    borderColor: 'rgba(198, 243, 74, 0.72)',
    backgroundColor: 'rgba(25, 25, 23, 0.55)',
  },
  tierLabel: {
    color: BREW_THEME.ivory,
    fontSize: 8,
    fontWeight: '800',
    letterSpacing: 0.6,
    backgroundColor: 'rgba(25, 25, 23, 0.68)',
    paddingHorizontal: 6,
    paddingVertical: 1.5,
    borderRadius: 2,
  },
  tierLabelScale: {
    color: BREW_THEME.acid,
    fontSize: 7.5,
    fontWeight: '800',
    letterSpacing: 0.6,
  },
  cobaltCorner: {
    position: 'absolute',
    width: 20,
    height: 20,
    borderColor: BREW_THEME.cobalt,
  },
  cornerTL: {
    top: 0,
    left: 0,
    borderTopWidth: 2.5,
    borderLeftWidth: 2.5,
  },
  cornerTR: {
    top: 0,
    right: 0,
    borderTopWidth: 2.5,
    borderRightWidth: 2.5,
  },
  cornerBL: {
    bottom: 0,
    left: 0,
    borderBottomWidth: 2.5,
    borderLeftWidth: 2.5,
  },
  cornerBR: {
    bottom: 0,
    right: 0,
    borderBottomWidth: 2.5,
    borderRightWidth: 2.5,
  },
  zoneHeader: {
    position: 'absolute',
    top: 10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  zoneHeaderLeft: {
    left: '1.5%',
  },
  zoneHeaderMiddle: {
    left: '31.5%',
  },
  zoneHeaderRight: {
    right: '1.5%',
  },
  zoneNum: {
    color: BREW_THEME.soft,
    fontSize: 9,
    fontWeight: '700',
    fontFamily: 'Courier',
  },
  zoneLabel: {
    color: BREW_THEME.oatmeal,
    fontSize: 9.5,
    fontWeight: '800',
    letterSpacing: 1,
  },
  zoneLabelMiddle: {
    color: BREW_THEME.ivory,
  },
  zoneChip: {
    borderWidth: 1,
    backgroundColor: 'rgba(25, 25, 23, 0.85)',
    paddingHorizontal: 5,
    paddingVertical: 2,
    borderRadius: 2,
  },
  zoneChipIdle: {
    borderColor: BREW_THEME.edge,
  },
  zoneChipDetecting: {
    borderColor: BREW_THEME.cobalt2,
  },
  zoneChipCobalt: {
    borderColor: BREW_THEME.cobalt,
  },
  zoneChipSuccess: {
    borderColor: BREW_THEME.acid,
  },
  zoneChipText: {
    color: BREW_THEME.oatmeal,
    fontSize: 7.5,
    fontWeight: '800',
    letterSpacing: 0.6,
  },
  zoneChipTextSuccess: {
    color: BREW_THEME.acid,
  },
  timecodeOverlay: {
    position: 'absolute',
    left: '31.5%',
    bottom: 10,
    flexDirection: 'row',
    alignItems: 'center',
  },
  horizonDot: {
    color: BREW_THEME.acid,
    fontSize: 8.5,
    fontWeight: '800',
  },
  horizonText: {
    color: BREW_THEME.oatmeal,
    fontSize: 8,
    fontWeight: '700',
    letterSpacing: 0.8,
  },
  frameInfo: {
    position: 'absolute',
    right: '1.5%',
    bottom: 9,
    alignItems: 'flex-end',
  },
  frameInfoStrong: {
    color: BREW_THEME.oatmeal,
    fontSize: 10,
    fontWeight: '800',
    letterSpacing: 0.8,
  },
  frameInfoSmall: {
    color: BREW_THEME.soft,
    fontSize: 8,
    fontWeight: '600',
    letterSpacing: 0.5,
    marginTop: 1,
  },
});
