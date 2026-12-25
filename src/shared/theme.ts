import { createContext, useContext } from 'react';

/**
 * COFFEE VIDEO MEMO — Design System Color Tokens (Product Concept & System Design §13)
 *
 * Base Colors:
 * - Ivory: #F5F0E7
 * - Beige: #D9CBB7
 * - Brown: #82664D
 * - Charcoal: #34342F
 * - Black: #191917
 *
 * Functional Colors:
 * - Cobalt Blue: #2855D9 (選択・フォーカス・自分の記録)
 * - Vermilion: #E54B35 (録画中・録画操作)
 * - Acid Lime: #C6F34A (認識成功・接続正常・計測状態)
 */
export const APP_THEME = {
  mode: 'dark',
  onCobalt: '#F5F0E7',
  overlay: 'rgba(25, 25, 23, 0.88)',
  sheet: 'rgba(31, 29, 26, 0.97)',
  // Base Earth-Tone Palette
  ivory: '#F5F0E7',
  beige: '#D9CBB7',
  beigeEdge: '#C2B199',
  beigeInk: '#191917',
  brown: '#82664D',
  brownDark: '#3A2A1E',
  brownDarkEdge: '#5E4633',
  charcoal: '#34342F',
  black: '#191917',

  // Elevated Dark Surfaces for Camera / Workspace
  surface0: '#161513',
  surface1: '#1F1D1A',
  surface2: '#292622',
  surface3: '#34342F',
  edge: '#46413A',
  textMuted: '#A89E91',

  // Functional Colors
  cobalt: '#2855D9',
  cobaltLight: '#6F92FF',
  vermilion: '#E54B35',
  acidLime: '#C6F34A',
} as const;

export type ColorMode = 'dark' | 'light';
export type Palette = {
  readonly [K in keyof typeof APP_THEME]: K extends 'mode' ? ColorMode : string;
};

export const LIGHT_THEME: Palette = {
  ...APP_THEME,
  mode: 'light',
  ivory: '#251F19',
  beige: '#504236',
  beigeEdge: '#796552',
  brownDark: '#F2E5D4',
  brownDarkEdge: '#AD9276',
  charcoal: '#E9DFD2',
  black: '#F7F3EB',
  surface0: '#FFFCF6',
  surface1: '#FFFFFF',
  surface2: '#F2EBE1',
  surface3: '#E9DFD2',
  edge: '#C8BAA8',
  textMuted: '#62594E',
  cobaltLight: '#2149BF',
  vermilion: '#B22E20',
  acidLime: '#346617',
  overlay: 'rgba(255, 252, 246, 0.97)',
  sheet: 'rgba(255, 255, 255, 0.98)',
};

export const ThemeContext = createContext<Palette>(APP_THEME);
export function useAppTheme() {
  return useContext(ThemeContext);
}

// Build both sheets once so a change of appearance preserves screen state.
export function createThemedStyles<T>(build: (palette: Palette) => T) {
  const dark = build(APP_THEME);
  const light = build(LIGHT_THEME);
  return function useStyles() {
    return useAppTheme().mode === 'light' ? light : dark;
  };
}
