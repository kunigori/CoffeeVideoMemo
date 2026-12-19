/**
 * プライバシー安全な構造化診断ロガー（AGENTS.md §6 準拠）
 * - 個人情報（メールアドレス・電話番号・ユーザーホームパス）や画像データ（Base64等）を自動マスクして記録しない。
 * - 最大 100 件のリングバッファとして端末内メモリに保持し、SETTINGS 画面から確認・クリアできる。
 */

export type DiagnosticCategory =
  | 'camera'
  | 'ae'
  | 'ble'
  | 'ocr'
  | 'storage'
  | 'export'
  | 'session';

export type DiagnosticLevel = 'info' | 'warn' | 'error';

export interface DiagnosticLogEntry {
  readonly id: number;
  readonly timestampIso: string;
  readonly category: DiagnosticCategory;
  readonly level: DiagnosticLevel;
  readonly code: string;
  readonly message: string;
}

export const MAX_DIAGNOSTIC_LOG_ENTRIES = 100;

const EMAIL_PATTERN = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const PHONE_PATTERN = /\b(?:\+?\d{1,3}[-.\s]?)?(?:\(?\d{2,4}\)?[-.\s]?){2,3}\d{3,4}\b/g;
const DATA_URI_IMAGE_PATTERN = /data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi;
const LONG_BASE64_PATTERN = /\b[A-Za-z0-9+/]{80,}={0,2}\b/g;
const USER_HOME_PATH_PATTERN = /\/(?:Users|home)\/[^/\s]+/g;

/**
 * 個人情報・フレーム画像データ・過長文字列をマスクする
 */
export function sanitizeDiagnosticMessage(raw: string): string {
  const normalized = String(raw ?? '')
    .replace(DATA_URI_IMAGE_PATTERN, '[REDACTED_IMAGE]')
    .replace(LONG_BASE64_PATTERN, '[REDACTED_BINARY]')
    .replace(EMAIL_PATTERN, '[REDACTED_EMAIL]')
    .replace(USER_HOME_PATH_PATTERN, '~')
    .replace(PHONE_PATTERN, match => {
      // タイムスタンプやバージョン番号・解像度(3840x2160)等の短い数値列は誤マスクしない
      const digits = match.replace(/\D/g, '');
      return digits.length >= 9 ? '[REDACTED_PHONE]' : match;
    })
    .trim();

  if (normalized.length > 260) {
    return `${normalized.slice(0, 257)}...`;
  }
  return normalized;
}

type DiagnosticListener = (entries: readonly DiagnosticLogEntry[]) => void;

let nextEntryId = 1;
let logBuffer: DiagnosticLogEntry[] = [];
const listeners = new Set<DiagnosticListener>();

function emitSnapshot(): void {
  const snapshot: readonly DiagnosticLogEntry[] = [...logBuffer];
  listeners.forEach(listener => {
    try {
      listener(snapshot);
    } catch {
      // リスナー側の例外でロガー本体を止めない
    }
  });
}

export function logDiagnostic(params: {
  category: DiagnosticCategory;
  level: DiagnosticLevel;
  code: string;
  message: string;
  timestampIso?: string;
}): DiagnosticLogEntry {
  const entry: DiagnosticLogEntry = {
    id: nextEntryId++,
    timestampIso: params.timestampIso ?? new Date().toISOString(),
    category: params.category,
    level: params.level,
    code: params.code.trim() || 'unknown',
    message: sanitizeDiagnosticMessage(params.message),
  };

  logBuffer = [entry, ...logBuffer];
  if (logBuffer.length > MAX_DIAGNOSTIC_LOG_ENTRIES) {
    logBuffer = logBuffer.slice(0, MAX_DIAGNOSTIC_LOG_ENTRIES);
  }
  emitSnapshot();
  return entry;
}

export function getDiagnosticLogs(): readonly DiagnosticLogEntry[] {
  return [...logBuffer];
}

export function clearDiagnosticLogs(): void {
  logBuffer = [];
  emitSnapshot();
}

export function subscribeDiagnosticLogs(
  listener: DiagnosticListener,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
