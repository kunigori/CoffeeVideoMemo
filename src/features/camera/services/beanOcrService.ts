import { NativeModules } from 'react-native';
import {BeanBagCorrection, BeanBagFields, readBeanBagFields} from '../../../domain/beanBagOcr';
import { deleteTempFileSafe } from '../../../platform/storageService';
import { logDiagnostic } from '../../../shared/diagnostics/diagnosticLogger';
import { NormalizedRect, PLACEMENT_GUIDE_ZONES } from '../constants';

export interface PhotoCaptureCapable {
  takePhoto?: (options?: Record<string, unknown>) => Promise<{
    path: string;
    width?: number;
    height?: number;
  }>;
}

export interface NativeOcrRegionResult {
  engine: 'mlkit-japanese' | 'ios-vision' | string;
  lines: string[];
  fullText: string;
}

export interface BeanOcrAdapter {
  recognizeTextInRegion: (
    filePath: string,
    region: NormalizedRect,
  ) => Promise<NativeOcrRegionResult>;
}

export type BeanRecognitionState =
  | 'idle'
  | 'scanning'
  | 'parsed'
  | 'unmatched'
  | 'no-text'
  | 'error';

export interface BeanOcrSessionResult {
  state: BeanRecognitionState;
  engine: string | null;
  photoPath: string | null;
  capturedPhotoPaths?: readonly string[];
  rawLines: string[];
  fields: BeanBagFields;
  frameCount?: number;
  needsManualConfirmation?: boolean;
  errorMessage: string | null;
}

interface NativeCameraOcrModule {
  recognizeTextInRegion?: (
    filePath: string,
    region: NormalizedRect,
  ) => Promise<NativeOcrRegionResult>;
}

function getNativeCameraOcrModule(): NativeCameraOcrModule | null {
  const modules = NativeModules as Record<string, unknown>;
  const candidate =
    modules.CameraView ??
    modules.CameraViewModule ??
    modules.CameraViewManager ??
    null;
  return (candidate as NativeCameraOcrModule | null) ?? null;
}

export function createNativeBeanOcrAdapter(): BeanOcrAdapter {
  return {
    async recognizeTextInRegion(
      filePath: string,
      region: NormalizedRect,
    ): Promise<NativeOcrRegionResult> {
      const nativeModule = getNativeCameraOcrModule();
      if (
        !nativeModule ||
        typeof nativeModule.recognizeTextInRegion !== 'function'
      ) {
        throw new Error(
          'ネイティブOCRブリッジ (recognizeTextInRegion) が利用できません。アプリを再ビルドしてください。',
        );
      }
      const res = await nativeModule.recognizeTextInRegion(filePath, region);
      return {
        engine: typeof res?.engine === 'string' ? res.engine : 'unknown',
        lines: Array.isArray(res?.lines) ? res.lines : [],
        fullText: typeof res?.fullText === 'string' ? res.fullText : '',
      };
    },
  };
}

let activeBeanOcrAdapter: BeanOcrAdapter = createNativeBeanOcrAdapter();

export function setBeanOcrAdapter(adapter: BeanOcrAdapter | null): void {
  activeBeanOcrAdapter = adapter ?? createNativeBeanOcrAdapter();
}

export function getRightBeansZoneRect(): NormalizedRect {
  const rightZone = PLACEMENT_GUIDE_ZONES.find(z => z.id === 'right-beans');
  return (
    rightZone?.normalizedRect ?? {
      x: 0.69,
      y: 0.14,
      width: 0.28,
      height: 0.64,
    }
  );
}

/**
 * 静止画1枚を撮影し、右側ゾーン（豆袋配置枠）のみをクロップしてオンデバイスOCRを実行、
 * コーヒー用語と確認済みの訂正を使って豆袋に書かれた項目を抽出する。
 */
export async function captureAndRecognizeBeanInfo(
  camera: PhotoCaptureCapable | null,
  customRegion?: NormalizedRect,
  corrections: readonly BeanBagCorrection[] = [],
): Promise<BeanOcrSessionResult> {
  if (!camera || typeof camera.takePhoto !== 'function') {
    return {
      state: 'error',
      engine: null,
      photoPath: null,
      rawLines: [],
      fields: {},
      frameCount: 0,
      needsManualConfirmation: true,
      errorMessage: '静止画撮影用のカメラ参照が有効ではありません。',
    };
  }

  try {
    const photo = await camera.takePhoto({
      enableShutterSound: false,
    });
    if (!photo || typeof photo.path !== 'string' || photo.path.trim() === '') {
      return {
        state: 'error',
        engine: null,
        photoPath: null,
        rawLines: [],
        fields: {},
        frameCount: 0,
        needsManualConfirmation: true,
        errorMessage: '静止画ファイルパスの取得に失敗しました。',
      };
    }

    const region = customRegion ?? getRightBeansZoneRect();
    const ocrResult = await activeBeanOcrAdapter.recognizeTextInRegion(
      photo.path,
      region,
    );

    if (ocrResult.lines.length === 0) {
      return {
        state: 'no-text',
        engine: ocrResult.engine,
        photoPath: photo.path,
        rawLines: [],
        fields: {},
        frameCount: 1,
        needsManualConfirmation: true,
        errorMessage:
          '右枠（豆袋エリア）から文字を検出できませんでした。豆袋を右枠内に配置してください。',
      };
    }

    const fields = readBeanBagFields([ocrResult.lines], corrections);
    return {
      state: Object.keys(fields).length ? 'parsed' : 'unmatched',
      engine: ocrResult.engine,
      photoPath: photo.path,
      rawLines: ocrResult.lines,
      fields,
      frameCount: 1,
      needsManualConfirmation: true,
      errorMessage: null,
    };
  } catch (err) {
    const message =
      err instanceof Error
        ? err.message
        : '豆袋の静止画OCR処理中にエラーが発生しました。';
    return {
      state: 'error',
      engine: null,
      photoPath: null,
      rawLines: [],
      fields: {},
      frameCount: 0,
      needsManualConfirmation: true,
      errorMessage: message,
    };
  }
}

function delayMs(ms: number): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, ms);
  });
}

/**
 * 複数フレーム（デフォルト3枚）の静止画から右枠OCRを集約し、光の反射・ブレによる誤読を抑制する
 * （設計書 §04.2「複数フレームから文字情報を取得→認識結果の集約」準拠）。
 */
export async function captureMultiFrameAndRecognizeBeanInfo(
  camera: PhotoCaptureCapable | null,
  options?: {
    retainCapturedPhotos?: boolean;
    shouldContinue?: () => boolean;
    corrections?: readonly BeanBagCorrection[];
    frameCount?: number;
    intervalMs?: number;
    customRegion?: NormalizedRect;
  },
): Promise<BeanOcrSessionResult> {
  if (!camera || typeof camera.takePhoto !== 'function') {
    return {
      state: 'error',
      engine: null,
      photoPath: null,
      rawLines: [],
      fields: {},
      frameCount: 0,
      needsManualConfirmation: true,
      errorMessage: '静止画撮影用のカメラ参照が有効ではありません。',
    };
  }

  const targetFrames = Math.max(1, Math.min(5, options?.frameCount ?? 3));
  const intervalMs = Math.max(0, options?.intervalMs ?? 240);
  const region = options?.customRegion ?? getRightBeansZoneRect();

  const frameLinesList: string[][] = [];
  const capturedPaths: string[] = [];
  let lastPhotoPath: string | null = null;
  let lastEngine: string | null = null;
  let lastError: string | null = null;

  for (let i = 0; i < targetFrames; i++) {
    if (i > 0 && intervalMs > 0) {
      await delayMs(intervalMs);
    }
    if (options?.shouldContinue?.() === false) {
      break;
    }
    try {
      const photo = await camera.takePhoto({ enableShutterSound: false });
      if (!photo || typeof photo.path !== 'string' || !photo.path.trim()) {
        continue;
      }
      const prevPath = lastPhotoPath;
      lastPhotoPath = photo.path;
      capturedPaths.push(photo.path);

      // 直前のフレームが不要になった時点で一時JPEGを順次クリーンアップ（最終フレームのみTFLite推論用に残す）
      if (!options?.retainCapturedPhotos && prevPath && prevPath !== photo.path) {
        deleteTempFileSafe(prevPath).catch(() => {});
      }

      const ocr = await activeBeanOcrAdapter.recognizeTextInRegion(
        photo.path,
        region,
      );
      lastEngine = ocr.engine;
      if (ocr.lines.length > 0) {
        frameLinesList.push(ocr.lines);
      }
    } catch (err) {
      lastError =
        err instanceof Error ? err.message : '静止画OCRフレーム取得エラー';
      logDiagnostic({
        category: 'ocr',
        level: 'warn',
        code: 'ocr/frame-failed',
        message: lastError,
      });
    }
  }

  if (frameLinesList.length === 0) {
    if (lastError && !lastPhotoPath) {
      return {
        state: 'error',
        engine: lastEngine,
        photoPath: null,
        capturedPhotoPaths: capturedPaths,
        rawLines: [],
        fields: {},
        frameCount: 0,
        needsManualConfirmation: true,
        errorMessage: lastError,
      };
    }
    return {
      state: 'no-text',
      engine: lastEngine,
      photoPath: lastPhotoPath,
      capturedPhotoPaths: capturedPaths,
      rawLines: [],
      fields: {},
      frameCount: targetFrames,
      needsManualConfirmation: true,
      errorMessage:
        '複数フレームの右枠（豆袋エリア）から文字を検出できませんでした。豆袋の角度を調整してください。',
    };
  }

  const fields = readBeanBagFields(frameLinesList, options?.corrections);
  return {
    state: Object.keys(fields).length ? 'parsed' : 'unmatched',
    engine: lastEngine,
    photoPath: lastPhotoPath,
    capturedPhotoPaths: capturedPaths,
    rawLines: Array.from(new Set(frameLinesList.flat())),
    fields,
    frameCount: frameLinesList.length,
    needsManualConfirmation: true,
    errorMessage: null,
  };
}
