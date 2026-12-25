import { APP_THEME, type Palette } from '../../shared/theme';

/**
 * カメラおよびフレーム解析に関する共通定数
 * AGENTS.md §3 / ARCHITECTURE.md §5.1 に従い、録画FPSは30fps固定とする。
 */

/** 録画フレームレート（30fps固定・フォールバック禁止） */
export const TARGET_FPS = 30 as const;

/** ROI動体解析の初期目標FPS（録画30fpsとは独立して間引く） */
export const INITIAL_ANALYSIS_FPS = 10 as const;

/** フォーマット選択時の優先動画解像度（4K UHD 16:9: 3840x2160） */
export const PREFERRED_VIDEO_WIDTH = 3840 as const;
export const PREFERRED_VIDEO_HEIGHT = 2160 as const;

/** 録画中タイムコード表示の更新間隔（ミリ秒・30fpsフレーム表示連動用） */
export const RECORDING_TIMER_INTERVAL_MS = 33 as const;

/**
 * Earth-Tone Palette + Functional Primary Colors (UIUX.md §2 準拠)
 */
export const makeBrewTheme = (palette: Palette) => ({
  ink: palette.black,
  topBarBg: palette.surface0,
  railBg: palette.surface0,
  centerBg: palette.surface1,
  panel: palette.surface2,
  panel2: palette.charcoal,
  inspHeadBg: palette.surface2,
  inspBottomBg: palette.surface0,
  taupe: palette.charcoal,
  edge: palette.edge,
  soft: palette.textMuted,
  oatmeal: palette.beige,
  oatmealEdge: palette.beigeEdge,
  oatmealInk: palette.black,
  ivory: palette.ivory,
  cobalt: palette.cobalt,
  cobalt2: palette.cobaltLight,
  verm: palette.vermilion,
  acid: palette.acidLime,
} as const);
export const BREW_THEME = makeBrewTheme(APP_THEME);

/** 露出補正（EV）の実動作選択候補（-2.0 〜 +2.0、VisionCamera exposure へ直結） */
export const EXPOSURE_COMPENSATION_OPTIONS = [
  -2.0, -1.5, -1.0, -0.5, 0.0, 0.5, 1.0, 1.5, 2.0,
] as const;

/** デジタル/光学ズーム倍率プリセット（device.minZoom〜maxZoomにクランプ適用） */
export const ZOOM_PRESET_OPTIONS = [1, 1.5, 2] as const;

/** 撮影モード（フル工程 / ドリップのみ） */
export type CaptureWorkflowMode = 'full-process' | 'drip-only';

/** 撮影画面フライアウトの種類（実動作する設定のみ表示） */
export type CameraFlyoutType = 'settings' | 'exposure' | null;

/** 16:9 カメラフレームに対する正規化矩形座標（0.0 〜 1.0） */
export interface NormalizedRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** 3分割撮影ガイドの領域ID */
export type PlacementZoneId = 'left-mill' | 'center-dripper' | 'right-beans';

export interface PlacementZoneSpec {
  readonly id: PlacementZoneId;
  readonly zoneNumber: '01 /' | '02 /' | '03 /';
  readonly title: string;
  readonly shortLabel: string;
  readonly badgeLabel: string;
  readonly description: string;
  readonly accentColor: string;
  /** UI コーナーガイド描画・静止画右領域OCRクロップ・TFLite左/中央領域推論の単一正本座標 */
  readonly normalizedRect: NormalizedRect;
}

/**
 * 3分割配置ガイド枠の定義（01 / MILL, 02 / DRIPPER, 03 / BEANS）
 * UIUX.md §8.1 に従い、UI 描画と OCR / TFLite クロップがこの単一定義を共有する。
 */
export const PLACEMENT_GUIDE_ZONES: readonly PlacementZoneSpec[] = [
  {
    id: 'left-mill',
    zoneNumber: '01 /',
    title: 'MILL',
    shortLabel: 'ミル',
    badgeLabel: 'MILL',
    description: 'ミル配置領域',
    accentColor: '#A89E91',
    normalizedRect: {
      x: 0.03,
      y: 0.14,
      width: 0.28,
      height: 0.64,
    },
  },
  {
    id: 'center-dripper',
    zoneNumber: '02 /',
    title: 'DRIPPER',
    shortLabel: 'ドリッパー',
    badgeLabel: 'DRIPPER',
    description: 'ドリッパー・サーバー・スケール配置領域',
    accentColor: '#6F92FF',
    normalizedRect: {
      x: 0.33,
      y: 0.14,
      width: 0.34,
      height: 0.64,
    },
  },
  {
    id: 'right-beans',
    zoneNumber: '03 /',
    title: 'BEANS',
    shortLabel: '豆袋',
    badgeLabel: 'BEANS',
    description: '豆袋配置領域',
    accentColor: '#A89E91',
    normalizedRect: {
      x: 0.69,
      y: 0.14,
      width: 0.28,
      height: 0.64,
    },
  },
] as const;

/**
 * 実選択された解像度と固定30fpsから正直なフォーマット表記を生成する（4K非対応時に"4K"と偽表示しない）。
 */
export function formatActualCameraFormatBadge(
  videoWidth?: number,
  videoHeight?: number,
): string {
  if (!videoWidth || !videoHeight) {
    return `${TARGET_FPS}fps`;
  }
  const longEdge = Math.max(videoWidth, videoHeight);
  const shortEdge = Math.min(videoWidth, videoHeight);
  if (longEdge >= 3840) {
    return `4K ${TARGET_FPS}`;
  }
  return `${shortEdge}p ${TARGET_FPS}`;
}
