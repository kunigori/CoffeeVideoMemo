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
