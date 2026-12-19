import { NativeModules } from 'react-native';
import { logDiagnostic } from '../shared/diagnostics/diagnosticLogger';

/** 4K・30fps録画を開始するための最低空き容量（500 MB） */
export const MIN_FREE_STORAGE_BYTES_FOR_4K = 500 * 1024 * 1024;

/** 4K録画前に警告を出す空き容量しきい値（1.5 GB） */
export const WARN_FREE_STORAGE_BYTES_FOR_4K = 1500 * 1024 * 1024;

/** 書き出し合成を開始するための最低空き容量（300 MB） */
export const MIN_FREE_STORAGE_BYTES_FOR_EXPORT = 300 * 1024 * 1024;

/** 30fps録画の実測FPS低下警告しきい値（27fps未満でフレームドロップ警告） */
export const FPS_DROP_WARNING_THRESHOLD = 27.0;

export type StorageCheckStatus =
  | 'ok'
  | 'low-warning'
  | 'insufficient'
  | 'unavailable';

export interface StorageCheckResult {
  readonly status: StorageCheckStatus;
  readonly availableBytes: number | null;
  readonly formattedAvailable: string;
  readonly message: string;
}

export interface InspectedVideoMetrics {
  readonly nominalFps: number;
  readonly width: number;
  readonly height: number;
  readonly durationMs: number;
  readonly hasFrameDropWarning: boolean;
}

export interface NativeStorageAndVideoAdapter {
  deleteTempFile: (filePath: string) => Promise<boolean>;
  getAvailableStorageBytes: () => Promise<number | null>;
  inspectVideoMetrics: (
    videoPath: string,
  ) => Promise<{
    nominalFps: number;
    width: number;
    height: number;
    durationMs: number;
  } | null>;
}

interface NativeCameraStorageModule {
  deleteTempFile?: (filePath: string) => Promise<boolean>;
  getAvailableStorageBytes?: () => Promise<number>;
  saveVideoToPhotoLibrary?: (filePath: string) => Promise<string>;
  inspectVideoMetrics?: (videoPath: string) => Promise<{
    nominalFps?: number;
    width?: number;
    height?: number;
    durationMs?: number;
  }>;
}

function getNativeCameraModule(): NativeCameraStorageModule | null {
  const mods = NativeModules as Record<string, unknown>;
  const candidate =
    mods.CameraView ?? mods.CameraViewModule ?? mods.CameraViewManager ?? null;
  return (candidate as NativeCameraStorageModule | null) ?? null;
}

export function createNativeStorageAndVideoAdapter(): NativeStorageAndVideoAdapter {
  return {
    async deleteTempFile(filePath: string): Promise<boolean> {
      const mod = getNativeCameraModule();
      if (!mod || typeof mod.deleteTempFile !== 'function') {
        return false;
      }
      return Boolean(await mod.deleteTempFile(filePath));
    },

    async getAvailableStorageBytes(): Promise<number | null> {
      const mod = getNativeCameraModule();
      if (!mod || typeof mod.getAvailableStorageBytes !== 'function') {
        return null;
      }
      const bytes = await mod.getAvailableStorageBytes();
      return typeof bytes === 'number' && Number.isFinite(bytes) && bytes >= 0
        ? bytes
        : null;
    },

    async inspectVideoMetrics(videoPath: string) {
      const mod = getNativeCameraModule();
      if (!mod || typeof mod.inspectVideoMetrics !== 'function') {
        return null;
      }
      const res = await mod.inspectVideoMetrics(videoPath);
      if (!res || typeof res.nominalFps !== 'number') {
        return null;
      }
      return {
        nominalFps: Number.isFinite(res.nominalFps) ? res.nominalFps : 0,
        width: typeof res.width === 'number' ? res.width : 0,
        height: typeof res.height === 'number' ? res.height : 0,
        durationMs: typeof res.durationMs === 'number' ? res.durationMs : 0,
      };
    },
  };
}

let activeAdapter: NativeStorageAndVideoAdapter =
  createNativeStorageAndVideoAdapter();

export function setStorageAndVideoAdapter(
  adapter: NativeStorageAndVideoAdapter | null,
): void {
  activeAdapter = adapter ?? createNativeStorageAndVideoAdapter();
}

export function formatStorageBytes(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes) || bytes < 0) {
    return '取得不可';
  }
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) {
    return `${gb.toFixed(2)} GB`;
  }
  const mb = bytes / (1024 * 1024);
  return `${Math.round(mb)} MB`;
}

/**
 * 録画・書き出し前の空きストレージ容量チェック（AGENTS.md §6「ストレージ不足」の明示処理）
 */
export async function checkAvailableStorage(
  minBytes: number = MIN_FREE_STORAGE_BYTES_FOR_4K,
  warnBytes: number = WARN_FREE_STORAGE_BYTES_FOR_4K,
): Promise<StorageCheckResult> {
  try {
    const bytes = await activeAdapter.getAvailableStorageBytes();
    if (bytes === null) {
      return {
        status: 'unavailable',
        availableBytes: null,
        formattedAvailable: '未リンク',
        message:
          '空きストレージ容量APIが未リンクです（ネイティブ再ビルド後に有効化）。',
      };
    }

    const formatted = formatStorageBytes(bytes);
    if (bytes < minBytes) {
      const msg = `ストレージ空き容量不足（残り ${formatted} / 必要最低 ${formatStorageBytes(minBytes)}）。不要な動画を削除してから再実行してください。`;
      logDiagnostic({
        category: 'storage',
        level: 'error',
        code: 'storage/insufficient',
        message: msg,
      });
      return {
        status: 'insufficient',
        availableBytes: bytes,
        formattedAvailable: formatted,
        message: msg,
      };
    }

    if (bytes < warnBytes) {
      const msg = `ストレージ空き容量が低下しています（残り ${formatted}）。長時間の4K録画にご注意ください。`;
      logDiagnostic({
        category: 'storage',
        level: 'warn',
        code: 'storage/low-warning',
        message: msg,
      });
      return {
        status: 'low-warning',
        availableBytes: bytes,
        formattedAvailable: formatted,
        message: msg,
      };
    }

    return {
      status: 'ok',
      availableBytes: bytes,
      formattedAvailable: formatted,
      message: `空き容量十分（残り ${formatted}）`,
    };
  } catch (err) {
    const msg =
      err instanceof Error ? err.message : 'ストレージ容量確認に失敗しました。';
    logDiagnostic({
      category: 'storage',
      level: 'warn',
      code: 'storage/check-error',
      message: msg,
    });
    return {
      status: 'unavailable',
      availableBytes: null,
      formattedAvailable: '確認エラー',
      message: msg,
    };
  }
}

/**
 * 一時ファイル（OCR静止画JPEG・中断録画等）を安全に削除する
 */
export async function deleteTempFileSafe(
  filePath: string | null | undefined,
): Promise<boolean> {
  if (!filePath || !filePath.trim()) {
    return false;
  }
  try {
    return await activeAdapter.deleteTempFile(filePath.trim());
  } catch (err) {
    logDiagnostic({
      category: 'storage',
      level: 'warn',
      code: 'storage/temp-cleanup-failed',
      message:
        err instanceof Error
          ? err.message
          : '一時ファイルの削除に失敗しました。',
    });
    return false;
  }
}

export async function deleteTempFilesSafe(
  filePaths: readonly (string | null | undefined)[],
): Promise<number> {
  const uniquePaths = Array.from(
    new Set(
      filePaths
        .map(p => (typeof p === 'string' ? p.trim() : ''))
        .filter(p => p.length > 0),
    ),
  );
  let deletedCount = 0;
  for (const path of uniquePaths) {
    const ok = await deleteTempFileSafe(path);
    if (ok) {
      deletedCount += 1;
    }
  }
  return deletedCount;
}

/**
 * 録画済みMP4ファイルの実測FPS・解像度を検証する（AGENTS.md §2 フレームドロップ検証）
 */
export async function inspectRecordedVideoMetrics(
  videoPath: string | null | undefined,
): Promise<InspectedVideoMetrics | null> {
  if (!videoPath || !videoPath.trim()) {
    return null;
  }
  try {
    const raw = await activeAdapter.inspectVideoMetrics(videoPath.trim());
    if (!raw || raw.nominalFps <= 0) {
      return null;
    }
    const roundedFps = Math.round(raw.nominalFps * 10) / 10;
    const hasFrameDropWarning = roundedFps < FPS_DROP_WARNING_THRESHOLD;
    if (hasFrameDropWarning) {
      logDiagnostic({
        category: 'camera',
        level: 'warn',
        code: 'camera/fps-drop-detected',
        message: `録画結果の実測FPSが低下しています (${roundedFps.toFixed(1)}fps < 30fps目標)`,
      });
    } else {
      logDiagnostic({
        category: 'camera',
        level: 'info',
        code: 'camera/fps-verified',
        message: `録画結果の実測FPS確認完了: ${roundedFps.toFixed(1)}fps (${raw.width}x${raw.height})`,
      });
    }
    return {
      nominalFps: roundedFps,
      width: raw.width,
      height: raw.height,
      durationMs: Math.round(raw.durationMs),
      hasFrameDropWarning,
    };
  } catch (err) {
    logDiagnostic({
      category: 'camera',
      level: 'warn',
      code: 'camera/fps-inspect-failed',
      message:
        err instanceof Error
          ? err.message
          : '録画ファイルのFPS検証に失敗しました。',
    });
    return null;
  }
}

/**
 * 書き出し済みMP4などの動画ファイルを端末のデフォルト「写真」ライブラリ（PHPhotoLibrary / MediaStore）へ保存する
 */
export async function saveExportedVideoToPhotoLibrary(
  videoPath: string,
): Promise<string> {
  const mod = getNativeCameraModule();
  if (!mod || typeof mod.saveVideoToPhotoLibrary !== 'function') {
    throw new Error(
      '写真ライブラリ保存ブリッジが未リンクです（ネイティブ再ビルド後に有効化されます）。',
    );
  }
  const savedId = await mod.saveVideoToPhotoLibrary(videoPath);
  if (!savedId || !savedId.trim()) {
    throw new Error('写真ライブラリへの保存に失敗しました。');
  }
  logDiagnostic({
    category: 'export',
    level: 'info',
    code: 'export/saved-to-photos',
    message: '書き出し動画を写真ライブラリへ保存しました。',
  });
  return savedId.trim();
}
