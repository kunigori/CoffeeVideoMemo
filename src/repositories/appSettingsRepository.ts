import type { ColorMode } from '../shared/theme';
import { NativeModules } from 'react-native';
import type { CaptureWorkflowMode } from '../features/camera/constants';
import { logDiagnostic } from '../shared/diagnostics/diagnosticLogger';

/**
 * アプリ設定の永続化リポジトリ（UIUX.md §5 / IMPLEMENTATION_PLAN.md Phase B）
 *
 * - 本番ではネイティブ Documents/app_settings.json へ原子的に保存し、再起動後に復元する。
 * - ネイティブブリッジ未リンク時は `unavailable` とし、暗黙に保存成功と偽らない。
 * - ユニットテストでは `createMemoryAppSettingsAdapter()` を明示注入して検証する。
 */
export const APP_SETTINGS_SCHEMA_VERSION = '1.0.0' as const;

export interface PersistedAppSettings {
  readonly schemaVersion: typeof APP_SETTINGS_SCHEMA_VERSION;
  readonly captureMode: CaptureWorkflowMode;
  readonly showPlacementGuide: boolean;
  readonly audioRecordingEnabled: boolean;
  readonly aeLockBeforeRecording: boolean;
  readonly preferredExposureEv: number;
  /** 永続化されたカメラズーム倍率（1.0〜4.0。デバイス上限へクランプして適用） */
  readonly preferredZoom: number;
  /** 撮影準備中の低負荷自動器具・豆袋スキャン ON/OFF */
  readonly autoPrepScanEnabled: boolean;
  readonly wifiOnlyAutoUpload: boolean;
  readonly colorMode?: ColorMode;
  readonly onboardingCompleted: boolean;
  /** ユーザーが任意設定した目標レシピ（実測値とは完全分離） */
  readonly targetDoseGrams: number | null;
  readonly targetWaterGrams: number | null;
  readonly targetWaterTempC: number | null;
  readonly updatedAtIso: string | null;
}

export const DEFAULT_APP_SETTINGS: PersistedAppSettings = {
  schemaVersion: APP_SETTINGS_SCHEMA_VERSION,
  captureMode: 'full-process',
  showPlacementGuide: true,
  audioRecordingEnabled: true,
  aeLockBeforeRecording: true,
  preferredExposureEv: 0.0,
  preferredZoom: 1.0,
  autoPrepScanEnabled: true,
  wifiOnlyAutoUpload: true,
  colorMode: 'dark',
  onboardingCompleted: false,
  targetDoseGrams: null,
  targetWaterGrams: null,
  targetWaterTempC: null,
  updatedAtIso: null,
};

export type AppSettingsBackendType =
  | 'native-documents-json'
  | 'unavailable'
  | 'memory-test';

export interface AppSettingsStorageAdapter {
  readonly backendType: AppSettingsBackendType;
  writeSettingsJson: (jsonText: string) => Promise<string>;
  readSettingsJson: () => Promise<string | null>;
}

interface NativeAppSettingsModule {
  writeAppSettings?: (jsonContent: string) => Promise<string>;
  readAppSettings?: () => Promise<string | null>;
}

function getNativeAppSettingsModule(): NativeAppSettingsModule | null {
  const mods = NativeModules as Record<string, unknown>;
  const candidate =
    mods.CameraView ?? mods.CameraViewModule ?? mods.CameraViewManager ?? null;
  return (candidate as NativeAppSettingsModule | null) ?? null;
}

export function createMemoryAppSettingsAdapter(): AppSettingsStorageAdapter {
  let stored: string | null = null;
  return {
    backendType: 'memory-test',
    async writeSettingsJson(jsonText: string): Promise<string> {
      stored = jsonText;
      return 'memory-test://app_settings.json';
    },
    async readSettingsJson(): Promise<string | null> {
      return stored;
    },
  };
}

export function createNativeAppSettingsAdapter(): AppSettingsStorageAdapter {
  const mod = getNativeAppSettingsModule();
  if (
    mod &&
    typeof mod.writeAppSettings === 'function' &&
    typeof mod.readAppSettings === 'function'
  ) {
    return {
      backendType: 'native-documents-json',
      async writeSettingsJson(jsonText: string): Promise<string> {
        return mod.writeAppSettings!(jsonText);
      },
      async readSettingsJson(): Promise<string | null> {
        return mod.readAppSettings!();
      },
    };
  }
  return {
    backendType: 'unavailable',
    async writeSettingsJson(): Promise<string> {
      throw new Error(
        'アプリ設定永続化用のネイティブブリッジが未リンクのため設定を保存できません。',
      );
    },
    async readSettingsJson(): Promise<string | null> {
      return null;
    },
  };
}

let activeSettingsAdapter: AppSettingsStorageAdapter =
  createNativeAppSettingsAdapter();

export function setAppSettingsStorageAdapter(
  adapter: AppSettingsStorageAdapter | null,
): void {
  activeSettingsAdapter = adapter ?? createNativeAppSettingsAdapter();
}

export function getAppSettingsStorageBackend(): AppSettingsBackendType {
  return activeSettingsAdapter.backendType;
}

function normalizePersistedSettings(raw: unknown): PersistedAppSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return DEFAULT_APP_SETTINGS;
  }
  const obj = raw as Record<string, unknown>;
  const captureMode: CaptureWorkflowMode =
    obj.captureMode === 'drip-only' ? 'drip-only' : 'full-process';
  const preferredExposureEv =
    typeof obj.preferredExposureEv === 'number' &&
    Number.isFinite(obj.preferredExposureEv)
      ? Math.max(-2.0, Math.min(2.0, obj.preferredExposureEv))
      : DEFAULT_APP_SETTINGS.preferredExposureEv;
  const preferredZoom =
    typeof obj.preferredZoom === 'number' && Number.isFinite(obj.preferredZoom)
      ? Math.round(Math.max(1.0, Math.min(4.0, obj.preferredZoom)) * 100) / 100
      : DEFAULT_APP_SETTINGS.preferredZoom;

  const parsePositiveOrNull = (val: unknown): number | null =>
    typeof val === 'number' && Number.isFinite(val) && val > 0 ? val : null;

  return {
    schemaVersion: APP_SETTINGS_SCHEMA_VERSION,
    captureMode,
    showPlacementGuide:
      typeof obj.showPlacementGuide === 'boolean'
        ? obj.showPlacementGuide
        : DEFAULT_APP_SETTINGS.showPlacementGuide,
    audioRecordingEnabled:
      typeof obj.audioRecordingEnabled === 'boolean'
        ? obj.audioRecordingEnabled
        : DEFAULT_APP_SETTINGS.audioRecordingEnabled,
    aeLockBeforeRecording:
      typeof obj.aeLockBeforeRecording === 'boolean'
        ? obj.aeLockBeforeRecording
        : DEFAULT_APP_SETTINGS.aeLockBeforeRecording,
    preferredExposureEv,
    preferredZoom,
    autoPrepScanEnabled:
      typeof obj.autoPrepScanEnabled === 'boolean'
        ? obj.autoPrepScanEnabled
        : DEFAULT_APP_SETTINGS.autoPrepScanEnabled,
    wifiOnlyAutoUpload:
      typeof obj.wifiOnlyAutoUpload === 'boolean'
        ? obj.wifiOnlyAutoUpload
        : DEFAULT_APP_SETTINGS.wifiOnlyAutoUpload,
    colorMode: obj.colorMode === 'light' ? 'light' : 'dark',
    onboardingCompleted:
      typeof obj.onboardingCompleted === 'boolean'
        ? obj.onboardingCompleted
        : DEFAULT_APP_SETTINGS.onboardingCompleted,
    targetDoseGrams: parsePositiveOrNull(obj.targetDoseGrams),
    targetWaterGrams: parsePositiveOrNull(obj.targetWaterGrams),
    targetWaterTempC: parsePositiveOrNull(obj.targetWaterTempC),
    updatedAtIso:
      typeof obj.updatedAtIso === 'string' ? obj.updatedAtIso : null,
  };
}

export async function loadAppSettings(): Promise<PersistedAppSettings> {
  try {
    const raw = await activeSettingsAdapter.readSettingsJson();
    if (!raw) {
      return DEFAULT_APP_SETTINGS;
    }
    return normalizePersistedSettings(JSON.parse(raw));
  } catch (err) {
    logDiagnostic({
      category: 'storage',
      level: 'warn',
      code: 'settings/read-failed',
      message:
        err instanceof Error
          ? `設定ファイル読込エラーのため初期値を使用: ${err.message}`
          : '設定ファイルの読込に失敗しました。',
    });
    return DEFAULT_APP_SETTINGS;
  }
}

export async function saveAppSettings(
  patch: Partial<Omit<PersistedAppSettings, 'schemaVersion' | 'updatedAtIso'>>,
  base?: PersistedAppSettings,
): Promise<PersistedAppSettings> {
  const current = base ?? (await loadAppSettings());
  const next: PersistedAppSettings = normalizePersistedSettings({
    ...current,
    ...patch,
    schemaVersion: APP_SETTINGS_SCHEMA_VERSION,
    updatedAtIso: new Date().toISOString(),
  });
  await activeSettingsAdapter.writeSettingsJson(JSON.stringify(next, null, 2));
  return next;
}
