/**
 * オンデバイス4系統認識の生観測データ契約（observations.json / RECOGNITION.md §2）
 *
 * - すべての認識は端末内完結（外部AI APIは使用しない）。
 * - 系統1（器具識別）・系統2（器具・内容物状態）・系統3（音響イベント）・豆袋OCRの
 *   生観測を根拠ID (`observationId`) 付きで非破壊保存し、系統4（マルチモーダル工程統合）へ供給する。
 */

export const OBSERVATIONS_SCHEMA_VERSION = '1.0.0' as const;

/** 系統1：器具の存在確認と機種特定の分離（UIUX.md §8.3 / RECOGNITION.md §2.1） */
export type EquipmentPresenceState = 'present' | 'absent' | 'unknown';

export interface EquipmentObservation {
  readonly observationId: string;
  readonly timestampMs: number;
  readonly zone: 'left-mill' | 'center-dripper';
  readonly presence: EquipmentPresenceState;
  /** 機種ラベル（未登録・低信頼度時は null / 'none_or_other' として無理に既存機種へ割り当てない） */
  readonly modelLabel: string | null;
  readonly displayName: string | null;
  readonly confidence: number | null;
  readonly modelVersion: string;
}

/** 系統2：器具・内容物の状態認識（9状態 / RECOGNITION.md §2.2） */
export const DRIPPER_VISUAL_STATES = [
  'no_dripper',
  'dripper_only',
  'dry_paper',
  'wet_paper',
  'whole_beans',
  'dry_grounds',
  'wet_grounds',
  'pouring',
  'unknown',
] as const;

export type DripperVisualState = (typeof DRIPPER_VISUAL_STATES)[number];

export interface VisualStateObservation {
  readonly observationId: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly state: DripperVisualState;
  readonly confidence: number | null;
  readonly modelVersion: string;
}

/** 系統3：音響イベント認識（8クラス / RECOGNITION.md §2.3） */
export const AUDIO_EVENT_CLASSES = [
  'electric_grinder',
  'hand_grinder',
  'kettle_boiling',
  'water_pouring',
  'liquid_discard',
  'equipment_handling',
  'ambient_noise',
  'unknown',
] as const;

export type AudioEventClass = (typeof AUDIO_EVENT_CLASSES)[number];

export type AudioAnalysisAvailability = 'available' | 'unavailable';

export interface AudioEventObservation {
  readonly observationId: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly eventClass: AudioEventClass;
  /** 音量(dB/RMS)のみでの判定を禁止し、スペクトログラム／周波数特徴による判定方式を明記 */
  readonly featureMethod: 'mel_spectrogram_classifier' | 'spectral_heuristic';
  readonly confidence: number | null;
  readonly modelVersion: string;
}

export interface BeanOcrObservation {
  readonly observationId: string;
  readonly timestampMs: number;
  readonly rawLines: readonly string[];
  readonly matchedCatalogId: string | null;
  readonly confidence: number | null;
  readonly engine: string;
}

/**
 * 音量(RMS)のみでの判定を禁止するため、周波数帯域エネルギー・スペクトル重心・平坦度・周期性を持つ音響特徴フレーム
 */
export interface AudioSpectralFrame {
  readonly startMs: number;
  readonly endMs: number;
  /** 低域 (80-400Hz) エネルギー比 (0..1) */
  readonly lowBandRatio: number;
  /** 中域 (400-2000Hz) エネルギー比 (0..1) */
  readonly midBandRatio: number;
  /** 高域 (2000-8000Hz) エネルギー比 (0..1) */
  readonly highBandRatio: number;
  /** スペクトル重心 (Hz) */
  readonly spectralCentroidHz: number;
  /** スペクトル平坦度 (0=調波的/電動モーター, 1=ホワイトノイズ的/注湯) */
  readonly spectralFlatness: number;
  /** 周期的変調スコア (0..1, 手挽きグラインダーの回転リズム等) */
  readonly rhythmicModulationScore: number;
  /** ノイズフロア超過フラグ（静寂・無音を除外） */
  readonly isAboveNoiseFloor: boolean;
}

/**
 * 用途不明 (unknown) のまま記録された重量変化の未確定観測データ（本抽出へ勝手に昇格させない）
 */
export interface UnclassifiedWeightObservation {
  readonly observationId: string;
  readonly startMs: number;
  readonly endMs: number | null;
  readonly startWeightGrams: number;
  readonly endWeightGrams: number | null;
  readonly deltaWeightGrams: number;
  readonly peakFlowRateGramsPerSec: number;
  readonly isStableAtEnd: boolean | null;
}

export type InferenceRuntimeStatus =
  | 'inferred'
  | 'model-not-bundled'
  | 'incompatible-model'
  | 'inference-failed';

/**
 * モデルの完全な来歴・バージョン追跡レコード（第5回レビュー §10）
 * ファイル名のみでの管理を避け、学習実行・ハッシュ・前処理・データセット版を一意追跡する。
 */
export interface ModelProvenanceRecord {
  readonly modelId: string;
  readonly modelVersion: string;
  readonly trainingRunId: string | null;
  readonly modelSha256: string | null;
  readonly labelSchemaVersion: string | null;
  readonly preprocessingVersion: string | null;
  readonly datasetVersion: string | null;
  readonly trainedAtIso: string | null;
  readonly modelFile?: string | null;
}

export interface RecognitionModelAvailability {
  readonly equipmentMillBundled: boolean;
  readonly equipmentDripperBundled: boolean;
  readonly visualStateModelBundled: boolean;
  readonly audioClassifierBundled: boolean;
  readonly audioExtractorAvailable: boolean;
  readonly videoFrameExtractorAvailable: boolean;
  readonly visualStateRuntimeStatus?: InferenceRuntimeStatus;
  readonly audioModelRuntimeStatus?: InferenceRuntimeStatus;
}

export interface SessionObservationsBundle {
  readonly schemaVersion: typeof OBSERVATIONS_SCHEMA_VERSION;
  readonly sessionId: string;
  readonly generatedAtIso: string;
  /** マイク権限なし／音声OFF時は 'unavailable' とし、エラー落ちや偽イベント生成を行わない */
  readonly audioStatus: AudioAnalysisAvailability;
  readonly audioUnavailableReason?: string | null;
  readonly modelAvailability?: RecognitionModelAvailability;
  /** 使用したモデル/推論器バージョン（未配置時は null / 第4回レビュー §6） */
  readonly modelVersions?: {
    readonly visualStateModelVersion: string | null;
    readonly audioModelVersion: string | null;
  };
  /** モデルの完全来歴（SHA-256・学習実行ID・前処理版・データセット版 / 第5回レビュー §10） */
  readonly modelProvenance?: {
    readonly visualState: ModelProvenanceRecord | null;
    readonly audioEvent: ModelProvenanceRecord | null;
  };
  readonly equipmentObservations: readonly EquipmentObservation[];
  readonly visualStateObservations: readonly VisualStateObservation[];
  readonly audioObservations: readonly AudioEventObservation[];
  readonly ocrObservations: readonly BeanOcrObservation[];
  readonly unclassifiedWeightObservations?: readonly UnclassifiedWeightObservation[];
}

export function createEmptyObservationsBundle(
  sessionId: string,
  options?: {
    audioStatus?: AudioAnalysisAvailability;
    audioUnavailableReason?: string | null;
    modelAvailability?: RecognitionModelAvailability;
  },
): SessionObservationsBundle {
  return {
    schemaVersion: OBSERVATIONS_SCHEMA_VERSION,
    sessionId,
    generatedAtIso: new Date().toISOString(),
    audioStatus: options?.audioStatus ?? 'unavailable',
    audioUnavailableReason: options?.audioUnavailableReason ?? null,
    modelAvailability: options?.modelAvailability,
    equipmentObservations: [],
    visualStateObservations: [],
    audioObservations: [],
    ocrObservations: [],
    unclassifiedWeightObservations: [],
  };
}
