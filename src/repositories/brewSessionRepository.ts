import { NativeModules } from 'react-native';
import type { BrewSession } from '../domain/brewSession';

/**
 * ローカルファースト BrewSession JSON サイドカーリポジトリ (設計書 §06)
 *
 * 原本動画 (video.mp4) とは分離して `BrewSessions/<sessionId>/session.json` を管理する。
 * ネイティブファイルI/Oブリッジがリンク済みなら Documents 配下の実JSONファイルへ永続化し、
 * 未ビルド環境・ユニットテスト環境ではインメモリアダプターへフォールバックする。
 */

export type SessionStorageBackendType =
  | 'native-documents-json'
  | 'memory-fallback';

export interface BrewSessionStorageAdapter {
  readonly backendType: SessionStorageBackendType;
  saveSessionJson: (sessionId: string, jsonText: string) => Promise<string>;
  readAllSessionsJson: () => Promise<string[]>;
  deleteSessionJson: (sessionId: string) => Promise<void>;
}

interface NativeSessionSidecarModule {
  writeSessionSidecar?: (
    sessionId: string,
    jsonContent: string,
  ) => Promise<string>;
  readAllSessionSidecars?: () => Promise<string[]>;
  deleteSessionSidecar?: (sessionId: string) => Promise<boolean>;
}

function getNativeSessionSidecarModule(): NativeSessionSidecarModule | null {
  const modules = NativeModules as Record<string, unknown>;
  const candidate =
    modules.CameraView ??
    modules.CameraViewModule ??
    modules.CameraViewManager ??
    null;
  return (candidate as NativeSessionSidecarModule | null) ?? null;
}

export function createMemoryBrewSessionStorageAdapter(): BrewSessionStorageAdapter {
  const store = new Map<string, string>();
  return {
    backendType: 'memory-fallback',
    async saveSessionJson(sessionId: string, jsonText: string): Promise<string> {
      store.set(sessionId, jsonText);
      return `memory://BrewSessions/${sessionId}/session.json`;
    },
    async readAllSessionsJson(): Promise<string[]> {
      return Array.from(store.values());
    },
    async deleteSessionJson(sessionId: string): Promise<void> {
      store.delete(sessionId);
    },
  };
}

export function createNativeBrewSessionStorageAdapter(): BrewSessionStorageAdapter {
  const nativeModule = getNativeSessionSidecarModule();
  if (
    nativeModule &&
    typeof nativeModule.writeSessionSidecar === 'function' &&
    typeof nativeModule.readAllSessionSidecars === 'function' &&
    typeof nativeModule.deleteSessionSidecar === 'function'
  ) {
    return {
      backendType: 'native-documents-json',
      async saveSessionJson(
        sessionId: string,
        jsonText: string,
      ): Promise<string> {
        return nativeModule.writeSessionSidecar!(sessionId, jsonText);
      },
      async readAllSessionsJson(): Promise<string[]> {
        const list = await nativeModule.readAllSessionSidecars!();
        return Array.isArray(list) ? list : [];
      },
      async deleteSessionJson(sessionId: string): Promise<void> {
        await nativeModule.deleteSessionSidecar!(sessionId);
      },
    };
  }
  return createMemoryBrewSessionStorageAdapter();
}

let activeStorageAdapter: BrewSessionStorageAdapter =
  createNativeBrewSessionStorageAdapter();

export function setBrewSessionStorageAdapter(
  adapter: BrewSessionStorageAdapter | null,
): void {
  activeStorageAdapter = adapter ?? createNativeBrewSessionStorageAdapter();
}

export function getBrewSessionStorageBackend(): SessionStorageBackendType {
  return activeStorageAdapter.backendType;
}

function sortSessionsByRecordedDesc(sessions: BrewSession[]): BrewSession[] {
  return [...sessions].sort(
    (a, b) =>
      Date.parse(b.recordedAtIso || '0') - Date.parse(a.recordedAtIso || '0'),
  );
}

/**
 * BrewSession を session.json としてローカル保存する（非破壊で原本動画を変更しない）
 */
export async function saveBrewSession(
  session: BrewSession,
): Promise<{ session: BrewSession; sidecarPath: string }> {
  const jsonText = JSON.stringify(session, null, 2);
  const sidecarPath = await activeStorageAdapter.saveSessionJson(
    session.sessionId,
    jsonText,
  );
  return { session, sidecarPath };
}

/**
 * 端末ローカルに保存された全 BrewSession を新しい順に読み込む
 */
export async function loadAllLocalBrewSessions(): Promise<BrewSession[]> {
  const rawList = await activeStorageAdapter.readAllSessionsJson();
  const parsed: BrewSession[] = [];
  for (const raw of rawList) {
    try {
      const obj = JSON.parse(raw) as Partial<BrewSession>;
      if (obj && typeof obj.sessionId === 'string' && obj.video && obj.beans) {
        parsed.push(obj as BrewSession);
      }
    } catch {
      // 破損JSONはスキップして他セッション読み込みを継続
    }
  }
  return sortSessionsByRecordedDesc(parsed);
}

/**
 * 既存セッションのJSONのみを非破壊更新する（メモ・豆情報・投数・公開設定など）
 */
export async function updateBrewSession(
  updated: BrewSession,
): Promise<BrewSession> {
  await saveBrewSession(updated);
  return updated;
}

/**
 * セッションJSONサイドカーを削除する
 */
export async function deleteBrewSession(sessionId: string): Promise<void> {
  await activeStorageAdapter.deleteSessionJson(sessionId);
}
