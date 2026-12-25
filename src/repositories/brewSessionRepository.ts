import { NativeModules } from 'react-native';
import {
  BrewSession,
  migrateBrewSession,
} from '../domain/brewSession';
import type { SessionObservationsBundle } from '../domain/recognitionObservations';
import type { TelemetryRecord } from '../domain/timemoreScaleProtocol';
import { getMediaAnalysisAdapter } from '../platform/mediaAnalysisService';
import { logDiagnostic } from '../shared/diagnostics/diagnosticLogger';

/**
 * ローカルファースト BrewSession JSON サイドカーリポジトリ (DATA_SCHEMA.md §6)
 *
 * - 原本動画 (video.mp4 / ph:// / content://) とは分離して `BrewSessions/<sessionId>/session.json` 等を管理する。
 * - 本番ランタイムでネイティブファイル I/O ブリッジが利用不可の場合は、
 *   インメモリに逃げて「保存成功」と偽ることを禁止し、明示的な `BrewSessionPersistenceError` を送出する。
 * - `createMemoryBrewSessionStorageAdapter()` はユニットテストでの明示注入専用とする。
 * - 同一 sessionId への書き込みは直列化し、非同期完了処理とユーザー編集の競合による上書きを防ぐ。
 * - 読み込み時は `migrateBrewSession` による実行時バリデーション＋旧スキーマ自動移行を行い、
 *   破損JSONは握りつぶさず診断ログとレポートで明示する。
 */

export type SessionStorageBackendType =
  | 'native-documents-json'
  | 'unavailable'
  | 'memory-test';

export class BrewSessionPersistenceError extends Error {
  public readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'BrewSessionPersistenceError';
    this.code = code;
  }
}

export interface BrewSessionStorageAdapter {
  readonly backendType: SessionStorageBackendType;
  saveSessionJson: (sessionId: string, jsonText: string) => Promise<string>;
  readAllSessionsJson: () => Promise<string[]>;
  deleteSessionJson: (sessionId: string) => Promise<void>;
  getSessionsRootDirectory?: () => Promise<string | null>;
  writeSessionAuxFile?: (
    sessionId: string,
    fileName: string,
    content: string,
  ) => Promise<string>;
  readSessionAuxFile?: (
    sessionId: string,
    fileName: string,
  ) => Promise<string | null>;
}

interface NativeSessionSidecarModule {
  writeSessionSidecar?: (
    sessionId: string,
    jsonContent: string,
  ) => Promise<string>;
  readAllSessionSidecars?: () => Promise<string[]>;
  deleteSessionSidecar?: (sessionId: string) => Promise<boolean>;
  getSessionsRootDirectory?: () => Promise<string>;
  writeSessionAuxFile?: (
    sessionId: string,
    fileName: string,
    content: string,
  ) => Promise<string>;
  readSessionAuxFile?: (
    sessionId: string,
    fileName: string,
  ) => Promise<string | null>;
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

/**
 * ユニットテスト専用のインメモリアダプター。
 * 本番コードから暗黙フォールバックとして使用してはならない（AGENTS.md §2 / DATA_SCHEMA.md §6.3）。
 */
export function createMemoryBrewSessionStorageAdapter(): BrewSessionStorageAdapter {
  const store = new Map<string, string>();
  const auxStore = new Map<string, string>();
  return {
    backendType: 'memory-test',
    async saveSessionJson(sessionId: string, jsonText: string): Promise<string> {
      store.set(sessionId, jsonText);
      return `BrewSessions/${sessionId}/session.json`;
    },
    async readAllSessionsJson(): Promise<string[]> {
      return Array.from(store.values());
    },
    async deleteSessionJson(sessionId: string): Promise<void> {
      store.delete(sessionId);
      for (const key of Array.from(auxStore.keys())) {
        if (key.startsWith(`${sessionId}/`)) {
          auxStore.delete(key);
        }
      }
    },
    async getSessionsRootDirectory(): Promise<string | null> {
      return '/memory-test/BrewSessions';
    },
    async writeSessionAuxFile(
      sessionId: string,
      fileName: string,
      content: string,
    ): Promise<string> {
      auxStore.set(`${sessionId}/${fileName}`, content);
      return `BrewSessions/${sessionId}/${fileName}`;
    },
    async readSessionAuxFile(
      sessionId: string,
      fileName: string,
    ): Promise<string | null> {
      return auxStore.get(`${sessionId}/${fileName}`) ?? null;
    },
  };
}

export function createUnavailableBrewSessionStorageAdapter(): BrewSessionStorageAdapter {
  return {
    backendType: 'unavailable',
    async saveSessionJson(sessionId: string): Promise<string> {
      throw new BrewSessionPersistenceError(
        'persistence/unavailable',
        `永続ストレージ用ネイティブブリッジが未リンクのため、セッション (${sessionId}) を端末へ保存できません。ネイティブビルドを再適用してください。`,
      );
    },
    async readAllSessionsJson(): Promise<string[]> {
      return [];
    },
    async deleteSessionJson(sessionId: string): Promise<void> {
      throw new BrewSessionPersistenceError(
        'persistence/unavailable',
        `永続ストレージ用ネイティブブリッジが未リンクのため、セッション (${sessionId}) を削除できません。`,
      );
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
      async getSessionsRootDirectory(): Promise<string | null> {
        if (typeof nativeModule.getSessionsRootDirectory !== 'function') {
          return null;
        }
        return nativeModule.getSessionsRootDirectory();
      },
      async writeSessionAuxFile(
        sessionId: string,
        fileName: string,
        content: string,
      ): Promise<string> {
        if (typeof nativeModule.writeSessionAuxFile !== 'function') {
          throw new BrewSessionPersistenceError(
            'persistence/aux-unavailable',
            `補助ファイル (${fileName}) の書き込みブリッジが未リンクです。`,
          );
        }
        return nativeModule.writeSessionAuxFile(sessionId, fileName, content);
      },
      async readSessionAuxFile(
        sessionId: string,
        fileName: string,
      ): Promise<string | null> {
        if (typeof nativeModule.readSessionAuxFile !== 'function') {
          return null;
        }
        return nativeModule.readSessionAuxFile(sessionId, fileName);
      },
    };
  }
  return createUnavailableBrewSessionStorageAdapter();
}

let activeStorageAdapter: BrewSessionStorageAdapter =
  createNativeBrewSessionStorageAdapter();

const sessionWriteQueues = new Map<string, Promise<unknown>>();

function enqueueSessionOperation<T>(
  sessionId: string,
  task: () => Promise<T>,
): Promise<T> {
  const previous = sessionWriteQueues.get(sessionId) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(task);
  const cleanup = next
    .catch(() => undefined)
    .finally(() => {
      if (sessionWriteQueues.get(sessionId) === cleanup) {
        sessionWriteQueues.delete(sessionId);
      }
    });
  sessionWriteQueues.set(sessionId, cleanup);
  return next;
}

export function setBrewSessionStorageAdapter(
  adapter: BrewSessionStorageAdapter | null,
): void {
  activeStorageAdapter = adapter ?? createNativeBrewSessionStorageAdapter();
}

export function getBrewSessionStorageBackend(): SessionStorageBackendType {
  return activeStorageAdapter.backendType;
}

/**
 * サンドボックス絶対パスから `BrewSessions/<sessionId>/<file>` 形式の相対パスを抽出する。
 * アプリ更新による iOS コンテナ UUID 変化でのリンク切れを防ぐ（DATA_SCHEMA.md §6.1）。
 */
export function toRelativeSessionPath(
  absoluteOrRelativePath: string | null | undefined,
  sessionId: string,
): string | null {
  if (!absoluteOrRelativePath || !absoluteOrRelativePath.trim()) {
    return null;
  }
  const normalized = absoluteOrRelativePath
    .trim()
    .replace(/^file:\/\//, '')
    .replace(/\\/g, '/');
  const marker = `BrewSessions/${sessionId}/`;
  const idx = normalized.indexOf(marker);
  if (idx >= 0) {
    return normalized.slice(idx);
  }
  if (!normalized.startsWith('/') && !normalized.includes('://')) {
    return `${marker}${normalized}`;
  }
  return null;
}

/**
 * 相対パス（例: `BrewSessions/brew_xxx/thumbnail.jpg`）を実行時の Documents ルートと結合して解決する。
 */
export function resolveRelativeSessionPath(
  relativePath: string | null | undefined,
  sessionsRootDirectory: string | null | undefined,
): string | null {
  if (!relativePath || !relativePath.trim()) {
    return null;
  }
  const trimmed = relativePath.trim();
  if (
    trimmed.startsWith('file://') ||
    trimmed.startsWith('ph://') ||
    trimmed.startsWith('content://') ||
    trimmed.startsWith('/')
  ) {
    return trimmed;
  }
  if (!sessionsRootDirectory || !sessionsRootDirectory.trim()) {
    return trimmed;
  }
  const cleanRoot = sessionsRootDirectory.replace(/\/+$/, '');
  const subPath = trimmed.startsWith('BrewSessions/')
    ? trimmed.slice('BrewSessions/'.length)
    : trimmed;
  return `file://${cleanRoot}/${subPath}`;
}

function sortSessionsByRecordedDesc(sessions: BrewSession[]): BrewSession[] {
  return [...sessions].sort(
    (a, b) =>
      Date.parse(b.recordedAtIso || '0') - Date.parse(a.recordedAtIso || '0'),
  );
}

function buildPersistedSessionObject(session: BrewSession): BrewSession {
  return {
    ...session,
    persistenceState: {
      video:
        session.persistenceState?.video ??
        (session.video.storageStatus === 'persisted'
          ? 'persisted'
          : 'temporary'),
      metadata: 'saved',
      telemetry: session.persistenceState?.telemetry ?? 'flushed',
      observations: session.persistenceState?.observations ?? 'pending',
    },
  };
}

async function writeSessionAndAuxInternal(
  session: BrewSession,
): Promise<{ session: BrewSession; sidecarPath: string }> {
  const persistedSession = buildPersistedSessionObject(session);
  // Keep session-owned video portable across iOS container changes.
  const local = persistedSession.video.localPath;
  const relative = local?.startsWith('file:///') && local.includes('/BrewSessions/')
    ? toRelativeSessionPath(local, session.sessionId)
    : null;
  const jsonText = JSON.stringify(relative ? {
    ...persistedSession,
    video: {...persistedSession.video, localPath: relative},
  } : persistedSession, null, 2);
  const sidecarPath = await activeStorageAdapter.saveSessionJson(
    session.sessionId,
    jsonText,
  );

  // 補助ファイル（events.json / edits.json）が書ける場合は併せて同期保存
  if (activeStorageAdapter.writeSessionAuxFile) {
    if (persistedSession.processEvents) {
      await activeStorageAdapter
        .writeSessionAuxFile(
          session.sessionId,
          'events.json',
          JSON.stringify(persistedSession.processEvents, null, 2),
        )
        .catch(err => {
          logDiagnostic({
            category: 'session',
            level: 'warn',
            code: 'session/aux-events-write-failed',
            message:
              err instanceof Error
                ? err.message
                : 'events.json の保存に失敗しました。',
          });
        });
    }
    if (
      persistedSession.editHistory &&
      persistedSession.editHistory.length > 0
    ) {
      await activeStorageAdapter
        .writeSessionAuxFile(
          session.sessionId,
          'edits.json',
          JSON.stringify(persistedSession.editHistory, null, 2),
        )
        .catch(err => {
          logDiagnostic({
            category: 'session',
            level: 'warn',
            code: 'session/aux-edits-write-failed',
            message:
              err instanceof Error
                ? err.message
                : 'edits.json の保存に失敗しました。',
          });
        });
    }
  }

  return { session: persistedSession, sidecarPath };
}

async function readLatestSessionDirect(
  sessionId: string,
): Promise<BrewSession | null> {
  const rawList = await activeStorageAdapter.readAllSessionsJson();
  for (const raw of rawList) {
    if (typeof raw !== 'string' || !raw.includes(sessionId)) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (
        parsed &&
        typeof parsed === 'object' &&
        (parsed as Record<string, unknown>).sessionId === sessionId
      ) {
        return migrateBrewSession(parsed).session;
      }
    } catch {
      // 他セッション破損は loadAllLocalBrewSessionsWithReport で報告
    }
  }
  return null;
}

/**
 * BrewSession を session.json としてローカル保存する（非破壊で原本動画を変更しない）。
 * 同一 sessionId への並行書き込みを直列化する。
 */
export async function saveBrewSession(
  session: BrewSession,
): Promise<{ session: BrewSession; sidecarPath: string }> {
  return enqueueSessionOperation(session.sessionId, async () =>
    writeSessionAndAuxInternal(session),
  );
}

/**
 * 最新の永続化済み BrewSession を読み込み、updater で部分適用して直列保存する（第2回・第3回レビュー §5-§6）。
 * - 録画後処理や非同期解析の最終更新が、保存中にユーザーが編集した最新セッションを上書きしないことを保証する。
 * - `requireExistingOnDisk: true` の場合、解析中にユーザーがセッションを削除済みであれば復活させず
 *   `session/deleted` エラーを送出して安全に中断する。
 */
export async function patchBrewSession(
  sessionId: string,
  updater: (latest: BrewSession) => BrewSession,
  fallbackSession?: BrewSession,
  options?: { readonly requireExistingOnDisk?: boolean },
): Promise<BrewSession> {
  return enqueueSessionOperation(sessionId, async () => {
    const latestOnDisk = await readLatestSessionDirect(sessionId);
    if (options?.requireExistingOnDisk && !latestOnDisk) {
      throw new BrewSessionPersistenceError(
        'session/deleted',
        `更新対象のセッション (${sessionId}) は既に削除されています。`,
      );
    }
    const base = latestOnDisk ?? fallbackSession;
    if (!base) {
      throw new BrewSessionPersistenceError(
        'session/not-found',
        `更新対象のセッション (${sessionId}) が見つかりません。`,
      );
    }
    const next = updater(base);
    const saved = await writeSessionAndAuxInternal(next);
    return saved.session;
  });
}

/**
 * 指定 sessionId の最新 BrewSession をローカルストレージから読み込む。
 */
export async function readBrewSessionById(
  sessionId: string,
): Promise<BrewSession | null> {
  return readLatestSessionDirect(sessionId);
}

/**
 * 高頻度センサーテレメトリを 1行1JSON の `telemetry.jsonl` として保存する（DATA_SCHEMA.md §6.1）。
 * 記録が存在するのに書き込みブリッジが無い場合・失敗時は偽の成功を返さず明示エラーを送出する。
 */
export async function saveSessionTelemetryJsonl(
  sessionId: string,
  records: readonly TelemetryRecord[],
): Promise<string | null> {
  if (records.length === 0) {
    return null;
  }
  if (!activeStorageAdapter.writeSessionAuxFile) {
    throw new BrewSessionPersistenceError(
      'persistence/telemetry-unavailable',
      `telemetry.jsonl (${sessionId}) の保存ブリッジが未リンクのため保存できません。`,
    );
  }
  return enqueueSessionOperation(sessionId, async () => {
    const content = records.map(r => JSON.stringify(r)).join('\n') + '\n';
    return activeStorageAdapter.writeSessionAuxFile!(
      sessionId,
      'telemetry.jsonl',
      content,
    );
  });
}

/**
 * 録画中の障害復旧用テレメトリチェックポイントを保存する（第2回レビュー §6）。
 */
export async function saveSessionTelemetryCheckpoint(
  sessionId: string,
  records: readonly TelemetryRecord[],
): Promise<string | null> {
  if (!activeStorageAdapter.writeSessionAuxFile || records.length === 0) {
    return null;
  }
  return enqueueSessionOperation(sessionId, async () => {
    const content = records.map(r => JSON.stringify(r)).join('\n') + '\n';
    return activeStorageAdapter.writeSessionAuxFile!(
      sessionId,
      'telemetry_checkpoint.jsonl',
      content,
    );
  });
}

export async function readSessionTelemetryCheckpoint(
  sessionId: string,
): Promise<TelemetryRecord[]> {
  if (!activeStorageAdapter.readSessionAuxFile) {
    return [];
  }
  const raw = await activeStorageAdapter.readSessionAuxFile(
    sessionId,
    'telemetry_checkpoint.jsonl',
  );
  if (!raw) {
    return [];
  }
  const records: TelemetryRecord[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    try {
      records.push(JSON.parse(trimmed) as TelemetryRecord);
    } catch {
      // 破損チェックポイント行は無視し残りを復旧
    }
  }
  return records;
}

export async function readSessionTelemetryJsonl(
  sessionId: string,
): Promise<TelemetryRecord[]> {
  if (!activeStorageAdapter.readSessionAuxFile) {
    return [];
  }
  const raw = await activeStorageAdapter.readSessionAuxFile(
    sessionId,
    'telemetry.jsonl',
  );
  if (!raw) {
    // 正式な telemetry.jsonl が無い場合はチェックポイントからの障害復旧を試行
    return readSessionTelemetryCheckpoint(sessionId);
  }
  const records: TelemetryRecord[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    try {
      records.push(JSON.parse(trimmed) as TelemetryRecord);
    } catch (err) {
      logDiagnostic({
        category: 'session',
        level: 'warn',
        code: 'session/telemetry-line-corrupted',
        message: `telemetry.jsonl (${sessionId}) の破損行をスキップしました: ${err instanceof Error ? err.message : 'parse error'}`,
      });
    }
  }
  return records;
}

/**
 * オンデバイス4系統認識の生観測データ（observations.json）を非破壊保存する（DATA_SCHEMA.md §6.1）。
 */
export async function saveSessionObservationsJson(
  sessionId: string,
  bundle: SessionObservationsBundle,
): Promise<string> {
  if (!activeStorageAdapter.writeSessionAuxFile) {
    throw new BrewSessionPersistenceError(
      'persistence/observations-unavailable',
      `observations.json (${sessionId}) の保存ブリッジが未リンクのため保存できません。`,
    );
  }
  return enqueueSessionOperation(sessionId, async () =>
    activeStorageAdapter.writeSessionAuxFile!(
      sessionId,
      'observations.json',
      JSON.stringify(bundle, null, 2),
    ),
  );
}

export async function saveSessionAnalysisJobJson(
  sessionId: string,
  jobPayload: unknown,
): Promise<string> {
  if (!activeStorageAdapter.writeSessionAuxFile) {
    throw new BrewSessionPersistenceError(
      'persistence/analysis-job-unavailable',
      `analysis_job.json (${sessionId}) の保存ブリッジが未リンクのため解析ジョブを永続化できません。`,
    );
  }
  return enqueueSessionOperation(sessionId, async () =>
    activeStorageAdapter.writeSessionAuxFile!(
      sessionId,
      'analysis_job.json',
      JSON.stringify(jobPayload, null, 2),
    ),
  );
}

export async function readSessionAnalysisJobJson<T>(
  sessionId: string,
): Promise<T | null> {
  if (!activeStorageAdapter.readSessionAuxFile) {
    return null;
  }
  const raw = await activeStorageAdapter.readSessionAuxFile(
    sessionId,
    'analysis_job.json',
  );
  if (!raw) {
    return null;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export async function readSessionObservationsJson(
  sessionId: string,
): Promise<SessionObservationsBundle | null> {
  if (!activeStorageAdapter.readSessionAuxFile) {
    return null;
  }
  const raw = await activeStorageAdapter.readSessionAuxFile(
    sessionId,
    'observations.json',
  );
  if (!raw) {
    return null;
  }
  try {
    return JSON.parse(raw) as SessionObservationsBundle;
  } catch (err) {
    logDiagnostic({
      category: 'session',
      level: 'warn',
      code: 'session/observations-corrupted',
      message: `observations.json (${sessionId}) の読込に失敗しました: ${err instanceof Error ? err.message : 'parse error'}`,
    });
    return null;
  }
}

export async function saveSessionTrainingAnnotationsJson(
  sessionId: string,
  payload: unknown,
): Promise<string> {
  if (!activeStorageAdapter.writeSessionAuxFile) {
    throw new BrewSessionPersistenceError(
      'persistence/annotations-unavailable',
      `training_annotations.json (${sessionId}) の保存ブリッジが未リンクのため保存できません。`,
    );
  }
  return enqueueSessionOperation(sessionId, async () =>
    activeStorageAdapter.writeSessionAuxFile!(
      sessionId,
      'training_annotations.json',
      JSON.stringify(payload, null, 2),
    ),
  );
}

export async function readSessionTrainingAnnotationsJson<T>(
  sessionId: string,
): Promise<T | null> {
  if (!activeStorageAdapter.readSessionAuxFile) {
    return null;
  }
  const raw = await activeStorageAdapter.readSessionAuxFile(
    sessionId,
    'training_annotations.json',
  );
  if (!raw) {
    return null;
  }
  try {
    return JSON.parse(raw) as T;
  } catch (err) {
    logDiagnostic({
      category: 'session',
      level: 'warn',
      code: 'session/annotations-corrupted',
      message: `training_annotations.json (${sessionId}) の読込に失敗しました: ${err instanceof Error ? err.message : 'parse error'}`,
    });
    return null;
  }
}

export interface CorruptedSessionEntry {
  readonly index: number;
  readonly reason: string;
}

export interface LoadSessionsReport {
  readonly sessions: BrewSession[];
  readonly migratedCount: number;
  readonly corruptedEntries: readonly CorruptedSessionEntry[];
}

/**
 * 端末ローカルに保存された全 BrewSession をマイグレーション＋破損検出レポート付きで読み込む。
 * 空の catch {} で破損 JSON を握りつぶさず、必ず診断ログとレポートへ記録する。
 */
export async function loadAllLocalBrewSessionsWithReport(): Promise<LoadSessionsReport> {
  const rawList = await activeStorageAdapter.readAllSessionsJson();
  const rootDir = activeStorageAdapter.getSessionsRootDirectory
    ? await activeStorageAdapter.getSessionsRootDirectory().catch(() => null)
    : null;

  const parsed: BrewSession[] = [];
  const corruptedEntries: CorruptedSessionEntry[] = [];
  let migratedCount = 0;

  for (let i = 0; i < rawList.length; i++) {
    const raw = rawList[i];
    if (typeof raw !== 'string') {
      continue;
    }
    try {
      const jsonObj: unknown = JSON.parse(raw);
      const { session, migratedFrom, warnings } = migrateBrewSession(jsonObj);
      if (migratedFrom !== null) {
        migratedCount += 1;
        logDiagnostic({
          category: 'session',
          level: 'info',
          code: 'session/migrated',
          message: `セッション (${session.sessionId}) を v${migratedFrom} から v${session.schemaVersion} へ移行しました。${warnings.length > 0 ? ` (${warnings.length}件の注記)` : ''}`,
        });
      }

      // 相対パスが存在する場合は現在コンテナの絶対パスへ再解決（アプリアップデート耐性）
      const source = session.video.localPath;
      const owned = source?.startsWith(`BrewSessions/${session.sessionId}/`);
      const resolvedVideo = owned ? resolveRelativeSessionPath(source, rootDir) : source;
      const resolvedThumb = session.video.thumbnailRelativePath
        ? resolveRelativeSessionPath(
            session.video.thumbnailRelativePath,
            rootDir,
          )
        : session.video.thumbnailPath;
      const resolvedExport = session.video.exportedRelativePath
        ? resolveRelativeSessionPath(
            session.video.exportedRelativePath,
            rootDir,
          )
        : session.video.exportedPath;

      parsed.push({
        ...session,
        video: {
          ...session.video,
          localPath: resolvedVideo ?? source,
          thumbnailPath: resolvedThumb ?? session.video.thumbnailPath,
          exportedPath: resolvedExport ?? session.video.exportedPath,
        },
      });
    } catch (err) {
      const reason =
        err instanceof Error ? err.message : '破損JSONのため読み込めませんでした。';
      corruptedEntries.push({ index: i, reason });
      logDiagnostic({
        category: 'session',
        level: 'error',
        code: 'session/corrupted-json',
        message: `破損した session.json (#${i}) を検出しました: ${reason}`,
      });
    }
  }

  return {
    sessions: sortSessionsByRecordedDesc(parsed),
    migratedCount,
    corruptedEntries,
  };
}

/**
 * 端末ローカルに保存された全 BrewSession を新しい順に読み込む
 */
export async function loadAllLocalBrewSessions(): Promise<BrewSession[]> {
  const report = await loadAllLocalBrewSessionsWithReport();
  return report.sessions;
}

/**
 * 既存セッションのJSONのみを非破壊更新する（メモ・豆情報・投数・公開設定など）
 */
export async function updateBrewSession(
  updated: BrewSession,
): Promise<BrewSession> {
  const res = await saveBrewSession(updated);
  return res.session;
}

/**
 * セッションJSONサイドカーおよび関連補助ファイル・解析一時ファイルを安全に削除する（第5回レビュー §13）
 */
export async function deleteBrewSession(sessionId: string): Promise<void> {
  return enqueueSessionOperation(sessionId, async () => {
    await activeStorageAdapter.deleteSessionJson(sessionId);
    try {
      const adapter = getMediaAnalysisAdapter();
      await adapter.cleanupSessionAnalysisTempFiles?.(sessionId);
    } catch (err) {
      logDiagnostic({
        category: 'session',
        level: 'warn',
        code: 'session/delete-temp-cleanup-failed',
        message: `セッション (${sessionId}) 削除後の一時解析ファイル整理で警告が発生しました: ${err instanceof Error ? err.message : 'unknown'}`,
      });
    }
  });
}
