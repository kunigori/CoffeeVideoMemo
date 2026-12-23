import { NativeModules } from 'react-native';
import { NormalizedRect, PLACEMENT_GUIDE_ZONES } from '../constants';

/**
 * パターンA（2モデル・機種識別構成）のクラス定義
 * - モデル1（左領域: ミル機種識別 4クラス）: mill_classifier.tflite
 * - モデル2（中央領域: ドリッパー機種識別 7クラス）: dripper_classifier.tflite
 *
 * 注意: 配列のインデックス順序は ml/labels.json・iOS Swift・Android Kotlin と厳密一致させること。
 */
export const MILL_CLASSIFIER_LABELS = [
  'comandante',
  'timemore',
  '1zpresso',
  'none_or_other',
] as const;

export type MillClassifierLabel = (typeof MILL_CLASSIFIER_LABELS)[number];

export const DRIPPER_CLASSIFIER_LABELS = [
  'hario_v60',
  'hario_switch',
  'kalita_wave',
  'timemore_b75',
  'cafec_flower',
  'april_plastic_brewer',
  'none_or_other',
] as const;

export type DripperClassifierLabel =
  (typeof DRIPPER_CLASSIFIER_LABELS)[number];

export interface MillDisplayMeta {
  readonly label: MillClassifierLabel;
  readonly displayName: string | null;
}

export interface DripperDisplayMeta {
  readonly label: DripperClassifierLabel;
  readonly displayName: string | null;
  readonly shape: string | null;
}

export const MILL_DISPLAY_MAP: Record<MillClassifierLabel, MillDisplayMeta> = {
  comandante: { label: 'comandante', displayName: 'Comandante' },
  timemore: { label: 'timemore', displayName: 'TIMEMORE' },
  '1zpresso': { label: '1zpresso', displayName: '1Zpresso' },
  none_or_other: { label: 'none_or_other', displayName: null },
};

export const DRIPPER_DISPLAY_MAP: Record<
  DripperClassifierLabel,
  DripperDisplayMeta
> = {
  hario_v60: {
    label: 'hario_v60',
    displayName: 'HARIO V60',
    shape: '円錐',
  },
  hario_switch: {
    label: 'hario_switch',
    displayName: 'HARIO V60 Immersion Switch',
    shape: '円錐（浸漬）',
  },
  kalita_wave: {
    label: 'kalita_wave',
    displayName: 'Kalita Wave',
    shape: 'フラットボトム',
  },
  timemore_b75: {
    label: 'timemore_b75',
    displayName: 'TIMEMORE B75',
    shape: 'フラットボトム',
  },
  cafec_flower: {
    label: 'cafec_flower',
    displayName: 'CAFEC フラワードリッパー',
    shape: '円錐',
  },
  april_plastic_brewer: {
    label: 'april_plastic_brewer',
    displayName: 'April Plastic Brewer',
    shape: 'フラットボトム',
  },
  none_or_other: {
    label: 'none_or_other',
    displayName: null,
    shape: null,
  },
};

export type EquipmentModelReadiness =
  | 'checking'
  | 'model-not-bundled'
  | 'runtime-not-linked'
  | 'ready'
  | 'inferred'
  | 'error';

export const DEFAULT_EQUIPMENT_CONFIDENCE_THRESHOLD = 0.6 as const;

export interface NativeEquipmentInferenceResponse {
  status?: 'model-not-bundled' | 'runtime-not-linked' | 'inferred' | string;
  millModelBundled?: boolean;
  dripperModelBundled?: boolean;
  runtimeLinked?: boolean;
  millLabel?: string;
  millConfidence?: number;
  millPresence?: 'present' | 'absent' | 'unknown';
  dripperLabel?: string;
  dripperConfidence?: number;
  dripperPresence?: 'present' | 'absent' | 'unknown';
}

export interface EquipmentInferenceAdapter {
  getEquipmentModelStatus: () => Promise<{
    millModelBundled?: boolean;
    dripperModelBundled?: boolean;
  }>;
  classifyEquipmentInRegions: (
    filePath: string,
    leftRegion: NormalizedRect,
    centerRegion: NormalizedRect,
  ) => Promise<NativeEquipmentInferenceResponse>;
}

export interface EquipmentInferenceSnapshot {
  readiness: EquipmentModelReadiness;
  millModelFile: 'mill_classifier.tflite';
  dripperModelFile: 'dripper_classifier.tflite';
  millModelBundled: boolean;
  dripperModelBundled: boolean;
  leftMillZone: NormalizedRect;
  centerDripperZone: NormalizedRect;
  millLabel: MillClassifierLabel | null;
  millConfidence: number | null;
  /** 器具の存在確認（機種未特定でも物体存在を区別して表現するため — 第2回レビュー §7） */
  millPresence?: 'present' | 'absent' | 'unknown';
  dripperLabel: DripperClassifierLabel | null;
  dripperConfidence: number | null;
  dripperPresence?: 'present' | 'absent' | 'unknown';
  /** BrewSession.equipment へ自動反映するための表示名称（未判定・none_or_other 時は null） */
  resolvedMillName: string | null;
  resolvedDripperName: string | null;
  resolvedDripperShape: string | null;
  diagnosticMessage: string;
}

interface NativeEquipmentModelModule {
  getEquipmentModelStatus?: () => Promise<{
    millModelBundled?: boolean;
    dripperModelBundled?: boolean;
  }>;
  classifyEquipmentInRegions?: (
    filePath: string,
    leftRegion: NormalizedRect,
    centerRegion: NormalizedRect,
  ) => Promise<NativeEquipmentInferenceResponse>;
}

function getNativeEquipmentModule(): NativeEquipmentModelModule | null {
  const modules = NativeModules as Record<string, unknown>;
  // iOS アプリ本体ターゲット側の EquipmentTFLiteBridge（TensorFlowLiteSwift 実リンク済み）を最優先し、
  // Android 側は CameraView / CameraViewModule へフォールバックする（RECOGNITION.md §1.3 / Phase D-1）
  const candidate =
    modules.EquipmentTFLiteBridge ??
    modules.CameraView ??
    modules.CameraViewModule ??
    modules.CameraViewManager ??
    null;
  return (candidate as NativeEquipmentModelModule | null) ?? null;
}

export function createNativeEquipmentInferenceAdapter(): EquipmentInferenceAdapter {
  return {
    async getEquipmentModelStatus() {
      const mod = getNativeEquipmentModule();
      if (!mod || typeof mod.getEquipmentModelStatus !== 'function') {
        return { millModelBundled: false, dripperModelBundled: false };
      }
      return mod.getEquipmentModelStatus();
    },
    async classifyEquipmentInRegions(filePath, leftRegion, centerRegion) {
      const mod = getNativeEquipmentModule();
      if (!mod || typeof mod.classifyEquipmentInRegions !== 'function') {
        return {
          status: 'model-not-bundled',
          millModelBundled: false,
          dripperModelBundled: false,
          runtimeLinked: false,
        };
      }
      return mod.classifyEquipmentInRegions(filePath, leftRegion, centerRegion);
    },
  };
}

let activeEquipmentAdapter: EquipmentInferenceAdapter =
  createNativeEquipmentInferenceAdapter();

export function setEquipmentInferenceAdapter(
  adapter: EquipmentInferenceAdapter | null,
): void {
  activeEquipmentAdapter = adapter ?? createNativeEquipmentInferenceAdapter();
}

export function getLeftMillZoneRect(): NormalizedRect {
  const leftZone = PLACEMENT_GUIDE_ZONES.find(z => z.id === 'left-mill');
  return (
    leftZone?.normalizedRect ?? {
      x: 0.03,
      y: 0.14,
      width: 0.28,
      height: 0.64,
    }
  );
}

export function getCenterDripperZoneRect(): NormalizedRect {
  const centerZone = PLACEMENT_GUIDE_ZONES.find(z => z.id === 'center-dripper');
  return (
    centerZone?.normalizedRect ?? {
      x: 0.33,
      y: 0.14,
      width: 0.34,
      height: 0.64,
    }
  );
}

export function createInitialEquipmentSnapshot(): EquipmentInferenceSnapshot {
  return {
    readiness: 'model-not-bundled',
    millModelFile: 'mill_classifier.tflite',
    dripperModelFile: 'dripper_classifier.tflite',
    millModelBundled: false,
    dripperModelBundled: false,
    leftMillZone: getLeftMillZoneRect(),
    centerDripperZone: getCenterDripperZoneRect(),
    millLabel: null,
    millConfidence: null,
    dripperLabel: null,
    dripperConfidence: null,
    resolvedMillName: null,
    resolvedDripperName: null,
    resolvedDripperShape: null,
    diagnosticMessage:
      'TFLiteモデル待機中 (mill_classifier.tflite[4クラス] / dripper_classifier.tflite[7クラス] 未配置)',
  };
}

export function hasNativeEquipmentStatusBridge(): boolean {
  const nativeModule = getNativeEquipmentModule();
  return Boolean(
    nativeModule && typeof nativeModule.getEquipmentModelStatus === 'function',
  );
}

export function parseMillLabel(
  raw: string | undefined,
): MillClassifierLabel | null {
  if (
    raw &&
    (MILL_CLASSIFIER_LABELS as readonly string[]).includes(raw)
  ) {
    return raw as MillClassifierLabel;
  }
  return null;
}

export function parseDripperLabel(
  raw: string | undefined,
): DripperClassifierLabel | null {
  if (
    raw &&
    (DRIPPER_CLASSIFIER_LABELS as readonly string[]).includes(raw)
  ) {
    return raw as DripperClassifierLabel;
  }
  return null;
}

export function formatEquipmentDisplayNames(params: {
  millLabel: MillClassifierLabel | null;
  dripperLabel: DripperClassifierLabel | null;
}): {
  millName: string | null;
  dripperName: string | null;
  dripperShape: string | null;
} {
  const millMeta = params.millLabel ? MILL_DISPLAY_MAP[params.millLabel] : null;
  const dripperMeta = params.dripperLabel
    ? DRIPPER_DISPLAY_MAP[params.dripperLabel]
    : null;

  return {
    millName: millMeta?.displayName ?? null,
    dripperName: dripperMeta?.displayName ?? null,
    dripperShape: dripperMeta?.shape ?? null,
  };
}

/**
 * パターンAの2つのTFLiteモデルファイルがアプリバンドル内に配置されているかを検査する。
 */
export async function checkPatternAEquipmentModels(): Promise<EquipmentInferenceSnapshot> {
  const leftMillZone = getLeftMillZoneRect();
  const centerDripperZone = getCenterDripperZoneRect();

  try {
    const status = await activeEquipmentAdapter.getEquipmentModelStatus();
    const millBundled = Boolean(status?.millModelBundled);
    const dripperBundled = Boolean(status?.dripperModelBundled);

    if (millBundled && dripperBundled) {
      return {
        ...createInitialEquipmentSnapshot(),
        readiness: 'ready',
        millModelBundled: true,
        dripperModelBundled: true,
        leftMillZone,
        centerDripperZone,
        diagnosticMessage:
          'TFLite 2モデル準備完了（ミル3機種 / ドリッパー6機種 識別対応）',
      };
    }

    const missing: string[] = [];
    if (!millBundled) {
      missing.push('mill_classifier.tflite');
    }
    if (!dripperBundled) {
      missing.push('dripper_classifier.tflite');
    }

    return {
      ...createInitialEquipmentSnapshot(),
      readiness: 'model-not-bundled',
      millModelBundled: millBundled,
      dripperModelBundled: dripperBundled,
      leftMillZone,
      centerDripperZone,
      diagnosticMessage: `TFLite学習モデル待機中（未配置: ${missing.join(', ')}）`,
    };
  } catch (err) {
    const msg =
      err instanceof Error ? err.message : 'TFLiteモデル状態確認エラー';
    return {
      ...createInitialEquipmentSnapshot(),
      readiness: 'error',
      diagnosticMessage: msg,
    };
  }
}

/**
 * 撮影済み静止画から左領域（ミル）・中央領域（ドリッパー）をクロップして
 * ネイティブ TFLite 推論を実行する。
 * 設計書 §04.3 に従い、信頼度がしきい値未満または none_or_other の結果は無理に分類せず未判定（null）とする。
 */
export async function runPatternAEquipmentInference(
  filePath: string,
  confidenceThreshold: number = DEFAULT_EQUIPMENT_CONFIDENCE_THRESHOLD,
): Promise<EquipmentInferenceSnapshot> {
  const leftMillZone = getLeftMillZoneRect();
  const centerDripperZone = getCenterDripperZoneRect();

  if (!filePath || filePath.trim() === '') {
    return {
      ...createInitialEquipmentSnapshot(),
      readiness: 'error',
      diagnosticMessage: 'TFLite推論対象の画像パスが無効です。',
    };
  }

  try {
    const res = await activeEquipmentAdapter.classifyEquipmentInRegions(
      filePath,
      leftMillZone,
      centerDripperZone,
    );

    if (res.status === 'model-not-bundled') {
      return {
        ...createInitialEquipmentSnapshot(),
        readiness: 'model-not-bundled',
        millModelBundled: Boolean(res.millModelBundled),
        dripperModelBundled: Boolean(res.dripperModelBundled),
        diagnosticMessage:
          'TFLiteモデル未配置 (mill_classifier.tflite / dripper_classifier.tflite をバンドルへ追加してください)',
      };
    }

    if (res.status === 'runtime-not-linked') {
      return {
        ...createInitialEquipmentSnapshot(),
        readiness: 'runtime-not-linked',
        millModelBundled: Boolean(res.millModelBundled),
        dripperModelBundled: Boolean(res.dripperModelBundled),
        diagnosticMessage:
          'TFLiteモデル検出済み・ネイティブランタイム未リンク（TensorFlowLiteSwift / tensorflow-lite をリンクしてください）',
      };
    }

    const rawMillLabel = parseMillLabel(res.millLabel);
    const rawDripperLabel = parseDripperLabel(res.dripperLabel);
    const rawMillConf =
      typeof res.millConfidence === 'number' ? res.millConfidence : null;
    const rawDripperConf =
      typeof res.dripperConfidence === 'number' ? res.dripperConfidence : null;

    // 設計書 §04.3 / 第2回レビュー §7:
    // - 機種特定（>= confidenceThreshold）と物体存在確認（機種未特定でも存在を区別）を分離する。
    const acceptedMillLabel =
      rawMillConf !== null && rawMillConf >= confidenceThreshold
        ? rawMillLabel
        : null;
    const acceptedDripperLabel =
      rawDripperConf !== null && rawDripperConf >= confidenceThreshold
        ? rawDripperLabel
        : null;

    const millPresence: 'present' | 'absent' | 'unknown' =
      res.millPresence ??
      (acceptedMillLabel && acceptedMillLabel !== 'none_or_other'
        ? 'present'
        : rawMillLabel &&
            rawMillLabel !== 'none_or_other' &&
            rawMillConf !== null &&
            rawMillConf >= 0.25
          ? 'present'
          : 'unknown');

    const dripperPresence: 'present' | 'absent' | 'unknown' =
      res.dripperPresence ??
      (acceptedDripperLabel && acceptedDripperLabel !== 'none_or_other'
        ? 'present'
        : rawDripperLabel &&
            rawDripperLabel !== 'none_or_other' &&
            rawDripperConf !== null &&
            rawDripperConf >= 0.25
          ? 'present'
          : 'unknown');

    const { millName, dripperName, dripperShape } = formatEquipmentDisplayNames(
      {
        millLabel: acceptedMillLabel,
        dripperLabel: acceptedDripperLabel,
      },
    );

    const summaryParts: string[] = [];
    if (millName && rawMillConf !== null) {
      summaryParts.push(`ミル: ${millName} (${Math.round(rawMillConf * 100)}%)`);
    } else if (millPresence === 'present') {
      summaryParts.push('ミル: 検出済（機種未特定）');
    } else {
      summaryParts.push(`ミル: 未判定 (${rawMillLabel ?? 'ラベルなし'} ${rawMillConf ?? 'スコアなし'})`);
    }
    if (dripperName && rawDripperConf !== null) {
      summaryParts.push(
        `ドリッパー: ${dripperName} (${Math.round(rawDripperConf * 100)}%)`,
      );
    } else if (dripperPresence === 'present') {
      summaryParts.push('ドリッパー: 検出済（機種未特定）');
    } else {
      summaryParts.push(`ドリッパー: 未判定 (${rawDripperLabel ?? 'ラベルなし'} ${rawDripperConf ?? 'スコアなし'})`);
    }

    return {
      readiness: 'inferred',
      millModelFile: 'mill_classifier.tflite',
      dripperModelFile: 'dripper_classifier.tflite',
      millModelBundled: true,
      dripperModelBundled: true,
      leftMillZone,
      centerDripperZone,
      millLabel: acceptedMillLabel,
      millConfidence: acceptedMillLabel ? rawMillConf : null,
      millPresence,
      dripperLabel: acceptedDripperLabel,
      dripperConfidence: acceptedDripperLabel ? rawDripperConf : null,
      dripperPresence,
      resolvedMillName: millName,
      resolvedDripperName: dripperName,
      resolvedDripperShape: dripperShape,
      diagnosticMessage: [
        ...summaryParts,
        `ROI 左 ${JSON.stringify(leftMillZone)} / 中央 ${JSON.stringify(centerDripperZone)}`,
      ].join(' / '),
    };
  } catch (err) {
    const msg =
      err instanceof Error ? err.message : 'TFLite器具推論に失敗しました。';
    return {
      ...createInitialEquipmentSnapshot(),
      readiness: 'error',
      diagnosticMessage: msg,
    };
  }
}

/** 同じ名前が有効な撮影枚数の過半数で出た場合に採用する。 */
export function combineEquipmentInference(
  frames: readonly EquipmentInferenceSnapshot[],
): EquipmentInferenceSnapshot {
  const latest = frames[frames.length - 1];
  if (!latest || frames.length === 1) {
    return latest ?? createInitialEquipmentSnapshot();
  }
  const best = (field: 'resolvedMillName' | 'resolvedDripperName') =>
    frames.find(candidate => candidate[field] && frames.filter(frame =>
      frame[field] === candidate[field],
    ).length > frames.length / 2);
  const mill = best('resolvedMillName');
  const dripper = best('resolvedDripperName');
  return {
    ...latest,
    readiness: frames.some(frame => frame.readiness === 'inferred') ? 'inferred' : latest.readiness,
    millLabel: mill?.millLabel ?? null,
    millConfidence: mill?.millConfidence ?? null,
    resolvedMillName: mill?.resolvedMillName ?? null,
    millPresence: frames.some(frame => frame.millPresence === 'present') ? 'present' : 'unknown',
    dripperLabel: dripper?.dripperLabel ?? null,
    dripperConfidence: dripper?.dripperConfidence ?? null,
    resolvedDripperName: dripper?.resolvedDripperName ?? null,
    resolvedDripperShape: dripper?.resolvedDripperShape ?? null,
    dripperPresence: frames.some(frame => frame.dripperPresence === 'present') ? 'present' : 'unknown',
    diagnosticMessage: `複数フレーム判定 ミル ${mill?.resolvedMillName ?? '未特定'} / ドリッパー ${dripper?.resolvedDripperName ?? '未特定'}。最終フレーム ${latest.diagnosticMessage}`,
  };
}
