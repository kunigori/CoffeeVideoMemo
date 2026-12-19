import type {
  CoffeeBeanCatalogEntry,
  GeoLocationInfo,
} from './beanMatcher';
import {
  buildSyntheticBeanEntryFromMasterIds,
  roasterLocationToGeoLocation,
  type RoasterLocationRecord,
} from './coffeeMaster';
import type {
  ImmersionIntervalRecord,
  PourIntervalRecord,
  PourPhase,
  RinseIntervalRecord,
} from './pourStateMachine';
import type {
  VideoSyncedDataGap,
  VideoSyncedScaleSample,
  WeighingPurpose,
} from './timemoreScaleProtocol';

/**
 * BREW SESSION — DATA_SCHEMA.md §2〜§6 の中心データモデル（schemaVersion: "2.0.0"）
 *
 * 1回のコーヒー体験を1つの BrewSession として扱い、原本動画・JSONサイドカー・
 * テレメトリ・工程イベント・ユーザー修正履歴を共通の sessionId で非破壊に紐付ける。
 *
 * 厳格ルール（AGENTS.md §2 / DATA_SCHEMA.md §2.1・§4.2）:
 * - 未取得の豆重量・水温に 15g / 92℃ を既定値で埋めて実測値として保存しない。
 * - maxWeight を総抽出湯量として流用しない（リンス水や未Tare器具重量を除外する）。
 * - 録画終了時刻を抽出終了時刻とみなさない（抽出後の映像時間を抽出時間に含めない）。
 * - ユーザー確認済み・修正済みフィールドおよび論理削除イベントを再解析で上書き・復活させない。
 */
export const BREW_SESSION_SCHEMA_VERSION = '2.0.0' as const;

export type PublicationVisibility = 'private' | 'public';

export type UploadStatus =
  | 'local-only'
  | 'queued-wifi'
  | 'uploading'
  | 'published'
  | 'failed';

export type RecognitionConfidenceStatus =
  | 'detected'
  | 'unverified'
  | 'unrecognized';

export type ValueSource =
  | 'measured'
  | 'estimated'
  | 'user_entered'
  | 'configured'
  | 'unknown';

export type ConfirmationStatus = 'unconfirmed' | 'confirmed' | 'edited';

export interface TrackedValue<T> {
  readonly value: T | null;
  readonly source: ValueSource;
  readonly confidence?: number | null;
  readonly modelVersion?: string | null;
  readonly evidenceIds?: readonly string[];
  readonly confirmationStatus: ConfirmationStatus;
  readonly updatedAtIso?: string | null;
}

export function createTrackedValue<T>(
  value: T | null,
  source: ValueSource,
  options?: {
    confidence?: number | null;
    modelVersion?: string | null;
    evidenceIds?: readonly string[];
    confirmationStatus?: ConfirmationStatus;
    updatedAtIso?: string | null;
  },
): TrackedValue<T> {
  return {
    value,
    source: value === null ? 'unknown' : source,
    confidence: options?.confidence ?? null,
    modelVersion: options?.modelVersion ?? null,
    evidenceIds: options?.evidenceIds ?? [],
    confirmationStatus: options?.confirmationStatus ?? 'unconfirmed',
    updatedAtIso: options?.updatedAtIso ?? null,
  };
}

export function createUnknownTrackedValue<T>(): TrackedValue<T> {
  return {
    value: null,
    source: 'unknown',
    confidence: null,
    modelVersion: null,
    evidenceIds: [],
    confirmationStatus: 'unconfirmed',
    updatedAtIso: null,
  };
}

export function isUserProtectedStatus(status: ConfirmationStatus): boolean {
  return status === 'confirmed' || status === 'edited';
}

/**
 * コーヒー体験全体の24種工程イベント（DATA_SCHEMA.md §3.1）
 */
export const BREW_PROCESS_EVENT_TYPES = [
  'weigh_beans',
  'adjust_grind_setting',
  'grinding',
  'weigh_grounds',
  'heat_water',
  'set_filter',
  'paper_rinse',
  'discard_rinse_water',
  'add_grounds',
  'level_grounds',
  'tare',
  'bloom_pour',
  'bloom_wait',
  'brew_pour',
  'brew_wait',
  'agitation',
  'immersion',
  'release_valve',
  'drawdown',
  'remove_dripper',
  'weigh_beverage',
  'serve',
  'tasting',
  'unknown',
] as const;

export type BrewProcessEventType = (typeof BREW_PROCESS_EVENT_TYPES)[number];

export interface ProcessEventMetrics {
  readonly startWeightGrams?: number | null;
  readonly endWeightGrams?: number | null;
  readonly deltaWeightGrams?: number | null;
  readonly avgFlowRateGramsPerSec?: number | null;
  readonly maxFlowRateGramsPerSec?: number | null;
  readonly weighingPurpose?: WeighingPurpose | null;
}

export interface ProcessEvent {
  readonly eventId: string;
  readonly eventType: BrewProcessEventType;
  /** 元動画の共通タイムライン基準（ms）。瞬間イベントは startMs === endMs を許容 */
  readonly startMs: number;
  readonly endMs: number | null;
  /** 注湯イベント（bloom_pour / brew_pour）のみ 1 始まりの連番。それ以外は null */
  readonly pourIndex: number | null;
  readonly metrics: ProcessEventMetrics;
  readonly source: ValueSource;
  readonly confidence: number | null;
  readonly evidenceIds: readonly string[];
  readonly recognitionModelVersion: string | null;
  readonly confirmationStatus: ConfirmationStatus;
  readonly revision: number;
  /** ユーザーが削除（論理削除）したAIイベントを再解析で復活させないためのフラグ */
  readonly deletedByUser?: boolean;
}

export type BagRecognitionStage =
  | 'none'
  | 'bag_detected'
  | 'ocr_succeeded'
  | 'master_matched'
  | 'user_confirmed';

export interface SessionBeanSnapshot {
  readonly masterDataVersion: string | null;
  readonly coffeeId: string | null;
  readonly roasterId: string | null;
  readonly roasterLocationId: string | null;
  readonly originIds: readonly string[];
  readonly productName: TrackedValue<string>;
  readonly roasterName: TrackedValue<string>;
  readonly roasterLocationName: TrackedValue<string>;
  readonly country: TrackedValue<string>;
  readonly region: TrackedValue<string>;
  readonly farmOrProducer: TrackedValue<string>;
  readonly varieties: readonly string[];
  readonly process: TrackedValue<string>;
  readonly roastLevel: TrackedValue<string>;
  readonly roastDate: TrackedValue<string>;
  readonly purchaseDate: TrackedValue<string>;
  readonly lotNumber: TrackedValue<string>;
  readonly bagImageRelativePath: string | null;
  readonly rawOcrLines: readonly string[];
  readonly ocrCandidates: readonly BrewSessionBeanCandidate[];
  readonly bagRecognitionStage: BagRecognitionStage;
}

export interface BrewSessionTargetRecipe {
  readonly doseGrams: TrackedValue<number>;
  readonly totalWaterGrams: TrackedValue<number>;
  readonly waterTempC: TrackedValue<number>;
}

export interface BrewSessionActualSummary {
  readonly doseGrams: TrackedValue<number>;
  readonly totalBrewWaterGrams: TrackedValue<number>;
  readonly rinseWaterGrams: TrackedValue<number>;
  readonly waterTempC: TrackedValue<number>;
  readonly pourCount: number;
  readonly recordingDurationMs: number;
  readonly brewDurationMs: TrackedValue<number>;
  readonly grindDurationMs: TrackedValue<number>;
  readonly bloomDurationMs: TrackedValue<number>;
}

export type RecordingSyncPrecision =
  | 'pts_aligned'
  | 'native_callback_aligned'
  | 'js_button_fallback';

export type RecordingCaptureMode = 'auto-vision-ae-locked' | 'standard-manual';

export interface RecordingSyncInfo {
  readonly recButtonPressedMonotonicMs: number | null;
  readonly nativeRecordingStartedMonotonicMs: number | null;
  readonly videoFirstFramePtsMs: number | null;
  readonly syncPrecision: RecordingSyncPrecision;
  readonly recordingMode: RecordingCaptureMode;
  readonly aeLocked: boolean;
  readonly audioRecorded: boolean;
  readonly audioUnavailableReason: string | null;
}

export interface SessionPersistenceState {
  readonly video: 'temporary' | 'persisted' | 'missing' | 'failed';
  readonly metadata: 'draft' | 'saved' | 'failed';
  readonly telemetry: 'recording' | 'flushed' | 'failed';
}

export interface BrewSessionTelemetryMeta {
  readonly scaleConnected: boolean;
  readonly scaleDeviceModel: string | null;
  readonly resolutionGrams: number | null;
  readonly tareCount: number;
  readonly sampleCount: number;
  readonly dataGaps: readonly VideoSyncedDataGap[];
}

export interface BrewSessionEditEntry {
  readonly editId: string;
  readonly editedAtIso: string;
  readonly field: string;
  readonly previousValue: unknown;
  readonly nextValue: unknown;
  readonly reason?: string;
}

export interface BrewSessionVideoInfo {
  readonly localPath: string;
  readonly storageStatus: 'temporary' | 'persisted';
  readonly thumbnailPath: string | null;
  readonly thumbnailRelativePath?: string | null;
  readonly exportedPath?: string | null;
  readonly exportedRelativePath?: string | null;
  readonly remoteUrl: string | null;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly measuredAvgFps?: number | null;
  readonly hasFrameDropWarning?: boolean;
  readonly durationMs: number;
}

export interface BrewSessionTimingInfo {
  /** 録画開始基準時刻 (epoch ms, タイムライン t = 0) */
  readonly recordingStartedAtEpochMs: number;
  /** 録画全体の長さ (ms) */
  readonly recordingDurationMs?: number;
  /** 録画開始から抽出開始(1投目)までのオフセット (ms) */
  readonly brewStartOffsetMs: number;
  /** 抽出終了イベント（落ち切り/ドリッパー取外し/ユーザー確定）のオフセット (ms)。未特定時は null */
  readonly brewEndOffsetMs?: number | null;
  /** 抽出所要時間 (ms)。抽出終了未特定時は 0（録画終了を流用しない） */
  readonly brewDurationMs: number;
  /** グラインド合計時間 (ms, 未検知時は null) */
  readonly grindDurationMs?: number | null;
  /** 蒸らし所要時間 (ms, 未検知時は null) */
  readonly bloomDurationMs?: number | null;
}

export interface BrewSessionBeanCandidate {
  readonly catalogId: string;
  readonly displaySummary: string;
  readonly confidence: number;
}

export interface BrewSessionBeansInfo {
  readonly catalogId: string | null;
  readonly name: string;
  readonly displaySummary: string;
  readonly country: string;
  readonly region: string | null;
  readonly variety: string | null;
  readonly process: string | null;
  readonly roastLevel: string | null;
  readonly ocrConfidence: number | null;
  readonly ocrCandidates?: readonly BrewSessionBeanCandidate[];
  readonly status: RecognitionConfidenceStatus;
}

export interface BrewSessionRoasterInfo {
  readonly id: string | null;
  readonly name: string;
  readonly locationId?: string | null;
  readonly locationName?: string | null;
  readonly location: GeoLocationInfo | null;
}

export interface BrewSessionFarmInfo {
  readonly id: string | null;
  readonly name: string;
  readonly location: GeoLocationInfo | null;
}

export interface BrewSessionEquipmentInfo {
  readonly mill: {
    readonly name: string;
    readonly status: RecognitionConfidenceStatus;
    readonly provenance?: TrackedValue<string>;
  };
  readonly dripper: {
    readonly name: string;
    readonly shape: string | null;
    readonly status: RecognitionConfidenceStatus;
    readonly provenance?: TrackedValue<string>;
  };
  readonly scale: {
    readonly model: string | null;
    readonly connected: boolean;
  };
}

export interface BrewSessionRecipeInfo {
  /** 実測・入力された粉量 (g)。未取得時は null（15gで捏造しない） */
  readonly doseGrams: number | null;
  /** 実測・確定された総抽出湯量 (g, リンス除外)。未取得時は null */
  readonly totalWaterGrams: number | null;
  /** 実測・入力された湯温 (℃)。未取得時は null（92℃で捏造しない） */
  readonly waterTempC: number | null;
  readonly ratioLabel: string;
}

export interface BrewSessionPourEvent {
  readonly pourIndex: number;
  readonly label: string;
  readonly startMs: number;
  readonly endMs: number | null;
  readonly pouredGrams: number;
}

export interface BrewWeightSamplePoint {
  readonly t: number;
  readonly g: number;
}

export interface BrewFlowSamplePoint {
  readonly t: number;
  readonly r: number;
}

export interface BrewSessionMemoInfo {
  readonly tastingNotes: string;
  readonly brewNotes: string;
  readonly rating: number | null;
}

export interface BrewSessionPublicationInfo {
  readonly visibility: PublicationVisibility;
  readonly uploadStatus: UploadStatus;
  readonly wifiOnlyAutoUpload: boolean;
  readonly publicMemo: string;
  readonly updatedAtIso: string | null;
}

export interface BrewSession {
  readonly sessionId: string;
  readonly schemaVersion: typeof BREW_SESSION_SCHEMA_VERSION;
  readonly owner: 'self' | 'community';
  readonly authorName?: string;
  readonly recordedAtIso: string;
  readonly video: BrewSessionVideoInfo;
  readonly timing: BrewSessionTimingInfo;
  readonly beans: BrewSessionBeansInfo;
  readonly beanSnapshot?: SessionBeanSnapshot;
  readonly roaster: BrewSessionRoasterInfo;
  readonly farm: BrewSessionFarmInfo;
  readonly equipment: BrewSessionEquipmentInfo;
  readonly recipe: BrewSessionRecipeInfo;
  readonly targetRecipe?: BrewSessionTargetRecipe;
  readonly actualSummary?: BrewSessionActualSummary;
  readonly processEvents?: readonly ProcessEvent[];
  readonly pourEvents: readonly BrewSessionPourEvent[];
  readonly weightSamples: readonly BrewWeightSamplePoint[];
  readonly flowSamples: readonly BrewFlowSamplePoint[];
  readonly telemetryMeta?: BrewSessionTelemetryMeta;
  readonly recordingSync?: RecordingSyncInfo;
  readonly persistenceState?: SessionPersistenceState;
  readonly editHistory?: readonly BrewSessionEditEntry[];
  readonly memo: BrewSessionMemoInfo;
  readonly publication: BrewSessionPublicationInfo;
}

export interface CreateBrewSessionInput {
  readonly sessionId?: string;
  readonly recordedAtEpochMs: number;
  readonly videoPath: string;
  readonly storageStatus: 'temporary' | 'persisted';
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly measuredAvgFps?: number | null;
  readonly hasFrameDropWarning?: boolean;
  readonly durationMs: number;
  readonly matchedBean: CoffeeBeanCatalogEntry | null;
  readonly ocrConfidence: number | null;
  readonly ocrCandidates?: readonly BrewSessionBeanCandidate[];
  readonly rawOcrLines?: readonly string[];
  readonly bagImageRelativePath?: string | null;
  readonly thumbnailPath?: string | null;
  readonly thumbnailRelativePath?: string | null;
  readonly scaleConnected: boolean;
  readonly scaleDeviceModel?: string | null;
  readonly scaleSamples: readonly VideoSyncedScaleSample[];
  readonly pourIntervals: readonly PourIntervalRecord[];
  readonly rinsePours?: readonly RinseIntervalRecord[];
  readonly immersions?: readonly ImmersionIntervalRecord[];
  readonly extraProcessEvents?: readonly ProcessEvent[];
  readonly dataGaps?: readonly VideoSyncedDataGap[];
  readonly tareCount?: number;
  readonly brewStartOffsetMs?: number | null;
  readonly brewEndOffsetMs?: number | null;
  /** 明示的に計測・入力された粉量のみ渡す。未計測時は省略/null */
  readonly doseGrams?: number | null;
  readonly doseSource?: ValueSource;
  /** 明示的に計測・入力された湯温のみ渡す。未計測時は省略/null */
  readonly waterTempC?: number | null;
  readonly waterTempSource?: ValueSource;
  /** ユーザーが事前設定した目標レシピ（実測値とは分離して保持） */
  readonly targetDoseGrams?: number | null;
  readonly targetWaterGrams?: number | null;
  readonly targetWaterTempC?: number | null;
  readonly dripperName?: string | null;
  readonly dripperShape?: string | null;
  readonly dripperConfidence?: number | null;
  readonly millName?: string | null;
  readonly millConfidence?: number | null;
  readonly recordingSync?: Partial<RecordingSyncInfo>;
}

export interface PlaybackTimelineState {
  readonly playbackMs: number;
  readonly brewElapsedMs: number;
  readonly weightGrams: number;
  readonly flowRateGramsPerSec: number;
  readonly activePourIndex: number | null;
  readonly activePourLabel: string;
  readonly phase: PourPhase;
}

export function generateBrewSessionId(epochMs: number): string {
  const d = new Date(epochMs);
  const pad2 = (n: number) => String(n).padStart(2, '0');
  const y = d.getFullYear();
  const m = pad2(d.getMonth() + 1);
  const day = pad2(d.getDate());
  const hh = pad2(d.getHours());
  const mm = pad2(d.getMinutes());
  const ss = pad2(d.getSeconds());
  const ms = String(d.getMilliseconds()).padStart(3, '0');
  return `brew_${y}${m}${day}_${hh}${mm}${ss}_${ms}`;
}

export function formatBrewRatio(
  doseGrams: number | null | undefined,
  totalWaterGrams: number | null | undefined,
): string {
  if (
    typeof doseGrams !== 'number' ||
    typeof totalWaterGrams !== 'number' ||
    !Number.isFinite(doseGrams) ||
    !Number.isFinite(totalWaterGrams) ||
    doseGrams <= 0 ||
    totalWaterGrams <= 0
  ) {
    return '1 : --';
  }
  const ratio = Math.round((totalWaterGrams / doseGrams) * 10) / 10;
  return `1 : ${ratio.toFixed(1)}`;
}

export function formatNullableMetric(
  value: number | null | undefined,
  unit: string,
  fractionDigits: number = 0,
): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return `--${unit}`;
  }
  return `${value.toFixed(fractionDigits)}${unit}`;
}

/**
 * 任意の投数（1投〜5投以上）に対応するラベル生成。
 * 3投目を固定で DRAW DOWN と誤表記する旧仕様を廃止した。
 */
export function getPourStageLabel(pourIndex: number): string {
  if (pourIndex === 1) {
    return 'BLOOM (1投目)';
  }
  return `POUR ${pourIndex} (${pourIndex}投目)`;
}

/**
 * 24種工程イベントから総抽出湯量（g）を厳密算出する。
 * - bloom_pour / brew_pour（かつ deletedByUser !== true）の deltaWeightGrams のみ合算する。
 * - paper_rinse / discard_rinse_water / tare / weigh_beans / weigh_grounds 等は一切含めない。
 * - 抽出注湯イベントが0件の場合は null を返す（maxWeight を流用しない）。
 */
export function computeTotalBrewWaterGrams(
  processEvents: readonly ProcessEvent[],
): number | null {
  const brewPours = processEvents.filter(
    ev =>
      !ev.deletedByUser &&
      (ev.eventType === 'bloom_pour' || ev.eventType === 'brew_pour') &&
      typeof ev.metrics.deltaWeightGrams === 'number' &&
      Number.isFinite(ev.metrics.deltaWeightGrams) &&
      ev.metrics.deltaWeightGrams >= 0,
  );
  if (brewPours.length === 0) {
    return null;
  }
  const total = brewPours.reduce(
    (sum, ev) => sum + (ev.metrics.deltaWeightGrams ?? 0),
    0,
  );
  return Math.round(total * 10) / 10;
}

/**
 * 24種工程イベントからリンス水量合計（g）を算出する（抽出湯量とは完全分離）。
 */
export function computeRinseWaterGrams(
  processEvents: readonly ProcessEvent[],
): number | null {
  const rinseEvents = processEvents.filter(
    ev =>
      !ev.deletedByUser &&
      ev.eventType === 'paper_rinse' &&
      typeof ev.metrics.deltaWeightGrams === 'number' &&
      Number.isFinite(ev.metrics.deltaWeightGrams) &&
      ev.metrics.deltaWeightGrams >= 0,
  );
  if (rinseEvents.length === 0) {
    return null;
  }
  const total = rinseEvents.reduce(
    (sum, ev) => sum + (ev.metrics.deltaWeightGrams ?? 0),
    0,
  );
  return Math.round(total * 10) / 10;
}

/**
 * 24種工程イベントから独立した時間指標を算出する（DATA_SCHEMA.md §4.2）。
 * - 録画終了時刻を抽出終了時刻として捏造しない。
 * - 同時進行イベント（例: grinding + paper_rinse）も独立に集計する。
 */
export function computeTimingMetricsFromProcessEvents(
  processEvents: readonly ProcessEvent[],
  recordingDurationMs: number,
  explicitBrewStartOffsetMs?: number | null,
  explicitBrewEndOffsetMs?: number | null,
): {
  brewStartOffsetMs: number | null;
  brewEndOffsetMs: number | null;
  brewDurationMs: number | null;
  grindDurationMs: number | null;
  bloomDurationMs: number | null;
  recordingDurationMs: number;
} {
  const activeEvents = processEvents.filter(ev => !ev.deletedByUser);

  const extractionPours = activeEvents
    .filter(ev => ev.eventType === 'bloom_pour' || ev.eventType === 'brew_pour')
    .sort((a, b) => a.startMs - b.startMs);

  const firstExtractionStart =
    explicitBrewStartOffsetMs ?? extractionPours[0]?.startMs ?? null;

  // 抽出終了時刻の根拠: 明示値 > remove_dripper.startMs > drawdown.endMs
  const removeDripperEv = activeEvents
    .filter(ev => ev.eventType === 'remove_dripper')
    .sort((a, b) => a.startMs - b.startMs)[0];
  const drawdownEv = activeEvents
    .filter(ev => ev.eventType === 'drawdown' && ev.endMs !== null)
    .sort((a, b) => (b.endMs ?? 0) - (a.endMs ?? 0))[0];

  const derivedBrewEnd =
    explicitBrewEndOffsetMs ??
    removeDripperEv?.startMs ??
    drawdownEv?.endMs ??
    null;

  const brewDurationMs =
    firstExtractionStart !== null &&
    derivedBrewEnd !== null &&
    derivedBrewEnd >= firstExtractionStart
      ? Math.round(derivedBrewEnd - firstExtractionStart)
      : null;

  const grindEvents = activeEvents.filter(
    ev => ev.eventType === 'grinding' && ev.endMs !== null && ev.endMs >= ev.startMs,
  );
  const grindDurationMs =
    grindEvents.length > 0
      ? Math.round(
          grindEvents.reduce(
            (sum, ev) => sum + ((ev.endMs ?? ev.startMs) - ev.startMs),
            0,
          ),
        )
      : null;

  const bloomPour = extractionPours.find(ev => ev.eventType === 'bloom_pour');
  const bloomWait = activeEvents.find(ev => ev.eventType === 'bloom_wait');
  const secondPour = extractionPours.find(
    ev => ev.eventType === 'brew_pour' && (ev.pourIndex ?? 0) >= 2,
  );
  let bloomDurationMs: number | null = null;
  if (bloomPour) {
    const bloomEnd =
      bloomWait?.endMs ?? secondPour?.startMs ?? bloomPour.endMs ?? null;
    if (bloomEnd !== null && bloomEnd >= bloomPour.startMs) {
      bloomDurationMs = Math.round(bloomEnd - bloomPour.startMs);
    }
  }

  return {
    brewStartOffsetMs:
      firstExtractionStart !== null ? Math.max(0, Math.round(firstExtractionStart)) : null,
    brewEndOffsetMs:
      derivedBrewEnd !== null ? Math.max(0, Math.round(derivedBrewEnd)) : null,
    brewDurationMs,
    grindDurationMs,
    bloomDurationMs,
    recordingDurationMs: Math.max(0, Math.round(recordingDurationMs)),
  };
}

function buildProcessEventsFromCapture(
  input: CreateBrewSessionInput,
): ProcessEvent[] {
  const events: ProcessEvent[] = [];
  const scaleSource: ValueSource = input.scaleConnected
    ? 'measured'
    : 'estimated';

  // リンス区間（抽出湯量とは分離）
  for (const [idx, rinse] of (input.rinsePours ?? []).entries()) {
    events.push({
      eventId: `ev_rinse_${idx + 1}_${rinse.startMs}`,
      eventType: 'paper_rinse',
      startMs: Math.max(0, Math.round(rinse.startMs)),
      endMs: rinse.endMs !== null ? Math.max(0, Math.round(rinse.endMs)) : null,
      pourIndex: null,
      metrics: {
        startWeightGrams: rinse.startWeightGrams,
        endWeightGrams: rinse.endWeightGrams,
        deltaWeightGrams: rinse.rinsedGrams,
        weighingPurpose: 'rinse_water',
      },
      source: scaleSource,
      confidence: input.scaleConnected ? 0.95 : null,
      evidenceIds: [],
      recognitionModelVersion: null,
      confirmationStatus: 'unconfirmed',
      revision: 1,
    });
  }

  // 抽出注湯イベント（1投目 = bloom_pour, 2投目以降 = brew_pour、投数上限なし）
  for (const pour of input.pourIntervals) {
    events.push({
      eventId: `ev_pour_${pour.pourIndex}_${pour.startMs}`,
      eventType: pour.pourIndex === 1 ? 'bloom_pour' : 'brew_pour',
      startMs: Math.max(0, Math.round(pour.startMs)),
      endMs: pour.endMs !== null ? Math.max(0, Math.round(pour.endMs)) : null,
      pourIndex: pour.pourIndex,
      metrics: {
        startWeightGrams: pour.startWeightGrams,
        endWeightGrams: pour.endWeightGrams,
        deltaWeightGrams: pour.pouredGrams,
        weighingPurpose: 'brew_water',
      },
      source: scaleSource,
      confidence: input.scaleConnected ? 0.95 : null,
      evidenceIds: [],
      recognitionModelVersion: null,
      confirmationStatus: 'unconfirmed',
      revision: 1,
    });
  }

  // 浸漬ドリッパー区間（immersion + release_valve）
  for (const [idx, imm] of (input.immersions ?? []).entries()) {
    events.push({
      eventId: `ev_immersion_${idx + 1}_${imm.startMs}`,
      eventType: 'immersion',
      startMs: Math.max(0, Math.round(imm.startMs)),
      endMs: imm.endMs !== null ? Math.max(0, Math.round(imm.endMs)) : null,
      pourIndex: null,
      metrics: {},
      source: scaleSource,
      confidence: null,
      evidenceIds: [],
      recognitionModelVersion: null,
      confirmationStatus: 'unconfirmed',
      revision: 1,
    });
    if (imm.endMs !== null) {
      events.push({
        eventId: `ev_release_valve_${idx + 1}_${imm.endMs}`,
        eventType: 'release_valve',
        startMs: Math.max(0, Math.round(imm.endMs)),
        endMs: Math.max(0, Math.round(imm.endMs)),
        pourIndex: null,
        metrics: {
          endWeightGrams: imm.weightAtReleaseGrams,
        },
        source: scaleSource,
        confidence: null,
        evidenceIds: [],
        recognitionModelVersion: null,
        confirmationStatus: 'unconfirmed',
        revision: 1,
      });
    }
  }

  // 追加工程イベント（グラインド、同時進行リンス、ドリッパー取外し等）
  if (input.extraProcessEvents && input.extraProcessEvents.length > 0) {
    events.push(...input.extraProcessEvents);
  }

  return events.sort((a, b) => a.startMs - b.startMs);
}

function buildBeanSnapshotFromCapture(
  input: CreateBrewSessionInput,
  recordedAtIso: string,
): SessionBeanSnapshot {
  const bean = input.matchedBean;
  const rawOcrLines = input.rawOcrLines ?? [];
  const ocrCandidates = input.ocrCandidates ?? [];

  let bagRecognitionStage: BagRecognitionStage = 'none';
  if (bean) {
    bagRecognitionStage = 'master_matched';
  } else if (rawOcrLines.length > 0) {
    bagRecognitionStage = 'ocr_succeeded';
  } else if (input.bagImageRelativePath) {
    bagRecognitionStage = 'bag_detected';
  }

  const beanSource: ValueSource = bean ? 'estimated' : 'unknown';

  return {
    masterDataVersion: 'coffee-master-v1',
    coffeeId: bean?.id ?? null,
    roasterId: bean?.roasterId ?? null,
    roasterLocationId: bean?.roasterLocationId ?? null,
    originIds: bean?.farmId ? [bean.farmId] : [],
    productName: bean
      ? createTrackedValue(bean.name, beanSource, {
          confidence: input.ocrConfidence,
          updatedAtIso: recordedAtIso,
        })
      : createUnknownTrackedValue<string>(),
    roasterName: bean
      ? createTrackedValue(bean.roaster, beanSource, {
          confidence: input.ocrConfidence,
          updatedAtIso: recordedAtIso,
        })
      : createUnknownTrackedValue<string>(),
    roasterLocationName: bean?.roasterLocationName
      ? createTrackedValue(bean.roasterLocationName, beanSource, {
          confidence: input.ocrConfidence,
          updatedAtIso: recordedAtIso,
        })
      : createUnknownTrackedValue<string>(),
    country: bean
      ? createTrackedValue(bean.country, beanSource, {
          confidence: input.ocrConfidence,
          updatedAtIso: recordedAtIso,
        })
      : createUnknownTrackedValue<string>(),
    region: bean?.region
      ? createTrackedValue(bean.region, beanSource, {
          confidence: input.ocrConfidence,
          updatedAtIso: recordedAtIso,
        })
      : createUnknownTrackedValue<string>(),
    farmOrProducer: bean?.farmOrProducer
      ? createTrackedValue(bean.farmOrProducer, beanSource, {
          confidence: input.ocrConfidence,
          updatedAtIso: recordedAtIso,
        })
      : createUnknownTrackedValue<string>(),
    varieties: bean?.variety ? [bean.variety] : [],
    process: bean?.process
      ? createTrackedValue(bean.process, beanSource, {
          confidence: input.ocrConfidence,
          updatedAtIso: recordedAtIso,
        })
      : createUnknownTrackedValue<string>(),
    roastLevel: bean?.roastLevel
      ? createTrackedValue(bean.roastLevel, beanSource, {
          confidence: input.ocrConfidence,
          updatedAtIso: recordedAtIso,
        })
      : createUnknownTrackedValue<string>(),
    roastDate: createUnknownTrackedValue<string>(),
    purchaseDate: createUnknownTrackedValue<string>(),
    lotNumber: createUnknownTrackedValue<string>(),
    bagImageRelativePath: input.bagImageRelativePath ?? null,
    rawOcrLines,
    ocrCandidates,
    bagRecognitionStage,
  };
}

/**
 * 録画結果・豆OCR結果・スケール時系列ログ・状態マシン出力を統合して BrewSession v2.0.0 を生成する。
 * 未取得の豆重量・水温・総抽出湯量・抽出終了時刻を既定値で捏造しない。
 */
export function createBrewSessionFromCapture(
  input: CreateBrewSessionInput,
): BrewSession {
  const sessionId =
    input.sessionId ?? generateBrewSessionId(input.recordedAtEpochMs);
  const recordedAtIso = new Date(input.recordedAtEpochMs).toISOString();

  const weightSamples: BrewWeightSamplePoint[] = input.scaleSamples.map(s => ({
    t: Math.max(0, Math.round(s.timestampMs)),
    g: Math.round(s.weight * 10) / 10,
  }));

  const flowSamples: BrewFlowSamplePoint[] = input.scaleSamples.map(s => ({
    t: Math.max(0, Math.round(s.timestampMs)),
    r: Math.round(s.flowRate * 10) / 10,
  }));

  const processEvents = buildProcessEventsFromCapture(input);

  // 抽出注湯（bloom_pour / brew_pour）のみから pourEvents を構築
  const pourEvents: BrewSessionPourEvent[] = processEvents
    .filter(
      ev =>
        !ev.deletedByUser &&
        (ev.eventType === 'bloom_pour' || ev.eventType === 'brew_pour'),
    )
    .map((ev, idx) => {
      const pourIndex = ev.pourIndex ?? idx + 1;
      return {
        pourIndex,
        label: getPourStageLabel(pourIndex),
        startMs: ev.startMs,
        endMs: ev.endMs,
        pouredGrams: ev.metrics.deltaWeightGrams ?? 0,
      };
    });

  // 総抽出湯量は bloom_pour + brew_pour の合算のみ（maxWeight やリンス水は絶対に含めない）
  const totalBrewWaterGrams = computeTotalBrewWaterGrams(processEvents);
  const rinseWaterGrams = computeRinseWaterGrams(processEvents);

  // 豆重量・水温は明示的に渡された実測/入力値のみ採用（15g / 92℃ 捏造禁止）
  const actualDoseGrams =
    typeof input.doseGrams === 'number' &&
    Number.isFinite(input.doseGrams) &&
    input.doseGrams > 0
      ? Math.round(input.doseGrams * 10) / 10
      : null;
  const actualWaterTempC =
    typeof input.waterTempC === 'number' &&
    Number.isFinite(input.waterTempC) &&
    input.waterTempC > 0
      ? Math.round(input.waterTempC * 10) / 10
      : null;

  const doseSource: ValueSource =
    actualDoseGrams !== null ? (input.doseSource ?? 'user_entered') : 'unknown';
  const tempSource: ValueSource =
    actualWaterTempC !== null
      ? (input.waterTempSource ?? 'user_entered')
      : 'unknown';

  const recordingDurationMs = Math.max(0, Math.round(input.durationMs));
  const timingMetrics = computeTimingMetricsFromProcessEvents(
    processEvents,
    recordingDurationMs,
    input.brewStartOffsetMs,
    input.brewEndOffsetMs,
  );

  const bean = input.matchedBean;
  const beanStatus: RecognitionConfidenceStatus = bean
    ? (input.ocrConfidence ?? 0) >= 0.65
      ? 'detected'
      : 'unverified'
    : 'unrecognized';

  const targetRecipe: BrewSessionTargetRecipe = {
    doseGrams:
      typeof input.targetDoseGrams === 'number' && input.targetDoseGrams > 0
        ? createTrackedValue(input.targetDoseGrams, 'configured')
        : createUnknownTrackedValue<number>(),
    totalWaterGrams:
      typeof input.targetWaterGrams === 'number' && input.targetWaterGrams > 0
        ? createTrackedValue(input.targetWaterGrams, 'configured')
        : createUnknownTrackedValue<number>(),
    waterTempC:
      typeof input.targetWaterTempC === 'number' && input.targetWaterTempC > 0
        ? createTrackedValue(input.targetWaterTempC, 'configured')
        : createUnknownTrackedValue<number>(),
  };

  const actualSummary: BrewSessionActualSummary = {
    doseGrams:
      actualDoseGrams !== null
        ? createTrackedValue(actualDoseGrams, doseSource, {
            updatedAtIso: recordedAtIso,
          })
        : createUnknownTrackedValue<number>(),
    totalBrewWaterGrams:
      totalBrewWaterGrams !== null
        ? createTrackedValue(
            totalBrewWaterGrams,
            input.scaleConnected ? 'measured' : 'estimated',
            { updatedAtIso: recordedAtIso },
          )
        : createUnknownTrackedValue<number>(),
    rinseWaterGrams:
      rinseWaterGrams !== null
        ? createTrackedValue(
            rinseWaterGrams,
            input.scaleConnected ? 'measured' : 'estimated',
            { updatedAtIso: recordedAtIso },
          )
        : createUnknownTrackedValue<number>(),
    waterTempC:
      actualWaterTempC !== null
        ? createTrackedValue(actualWaterTempC, tempSource, {
            updatedAtIso: recordedAtIso,
          })
        : createUnknownTrackedValue<number>(),
    pourCount: pourEvents.length,
    recordingDurationMs,
    brewDurationMs:
      timingMetrics.brewDurationMs !== null
        ? createTrackedValue(
            timingMetrics.brewDurationMs,
            input.scaleConnected ? 'measured' : 'estimated',
            { updatedAtIso: recordedAtIso },
          )
        : createUnknownTrackedValue<number>(),
    grindDurationMs:
      timingMetrics.grindDurationMs !== null
        ? createTrackedValue(timingMetrics.grindDurationMs, 'estimated', {
            updatedAtIso: recordedAtIso,
          })
        : createUnknownTrackedValue<number>(),
    bloomDurationMs:
      timingMetrics.bloomDurationMs !== null
        ? createTrackedValue(
            timingMetrics.bloomDurationMs,
            input.scaleConnected ? 'measured' : 'estimated',
            { updatedAtIso: recordedAtIso },
          )
        : createUnknownTrackedValue<number>(),
  };

  const millTrimmed = input.millName?.trim() || null;
  const dripperTrimmed = input.dripperName?.trim() || null;

  const recordingSync: RecordingSyncInfo = {
    recButtonPressedMonotonicMs:
      input.recordingSync?.recButtonPressedMonotonicMs ?? null,
    nativeRecordingStartedMonotonicMs:
      input.recordingSync?.nativeRecordingStartedMonotonicMs ?? null,
    videoFirstFramePtsMs: input.recordingSync?.videoFirstFramePtsMs ?? null,
    syncPrecision: input.recordingSync?.syncPrecision ?? 'js_button_fallback',
    recordingMode: input.recordingSync?.recordingMode ?? 'standard-manual',
    aeLocked: input.recordingSync?.aeLocked ?? false,
    audioRecorded: input.recordingSync?.audioRecorded ?? true,
    audioUnavailableReason:
      input.recordingSync?.audioUnavailableReason ?? null,
  };

  const telemetryMeta: BrewSessionTelemetryMeta = {
    scaleConnected: input.scaleConnected,
    scaleDeviceModel: input.scaleConnected
      ? (input.scaleDeviceModel ?? 'TIMEMORE BLACK MIRROR DOT (TES017)')
      : (input.scaleDeviceModel ?? null),
    resolutionGrams: input.scaleConnected ? 0.1 : null,
    tareCount: input.tareCount ?? 0,
    sampleCount: weightSamples.length,
    dataGaps: [...(input.dataGaps ?? [])],
  };

  const persistenceState: SessionPersistenceState = {
    video: input.storageStatus === 'persisted' ? 'persisted' : 'temporary',
    metadata: 'draft',
    telemetry: 'flushed',
  };

  return {
    sessionId,
    schemaVersion: BREW_SESSION_SCHEMA_VERSION,
    owner: 'self',
    recordedAtIso,
    video: {
      localPath: input.videoPath,
      storageStatus: input.storageStatus,
      thumbnailPath: input.thumbnailPath ?? null,
      thumbnailRelativePath: input.thumbnailRelativePath ?? null,
      exportedPath: null,
      exportedRelativePath: null,
      remoteUrl: null,
      width: input.width,
      height: input.height,
      fps: input.fps,
      measuredAvgFps: input.measuredAvgFps ?? null,
      hasFrameDropWarning: input.hasFrameDropWarning ?? false,
      durationMs: recordingDurationMs,
    },
    timing: {
      recordingStartedAtEpochMs: input.recordedAtEpochMs,
      recordingDurationMs,
      brewStartOffsetMs: timingMetrics.brewStartOffsetMs ?? 0,
      brewEndOffsetMs: timingMetrics.brewEndOffsetMs,
      brewDurationMs: timingMetrics.brewDurationMs ?? 0,
      grindDurationMs: timingMetrics.grindDurationMs,
      bloomDurationMs: timingMetrics.bloomDurationMs,
    },
    beans: {
      catalogId: bean?.id ?? null,
      name: bean?.name ?? '未登録のコーヒー豆',
      displaySummary: bean?.displaySummary ?? '未認識（RECORD画面で編集可能）',
      country: bean?.country ?? 'UNKNOWN',
      region: bean?.region ?? null,
      variety: bean?.variety ?? null,
      process: bean?.process ?? null,
      roastLevel: bean?.roastLevel ?? null,
      ocrConfidence: input.ocrConfidence,
      ocrCandidates: input.ocrCandidates ?? [],
      status: beanStatus,
    },
    beanSnapshot: buildBeanSnapshotFromCapture(input, recordedAtIso),
    roaster: {
      id: bean?.roasterId ?? null,
      name: bean?.roaster ?? '未登録ロースター',
      locationId: bean?.roasterLocationId ?? null,
      locationName: bean?.roasterLocationName ?? null,
      location: bean?.roasterLocation ?? null,
    },
    farm: {
      id: bean?.farmId ?? null,
      name: bean?.farmOrProducer ?? '未登録農園',
      location: bean?.farmLocation ?? null,
    },
    equipment: {
      mill: {
        name: millTrimmed ?? '未判定',
        status: millTrimmed ? 'detected' : 'unrecognized',
        provenance: millTrimmed
          ? createTrackedValue(millTrimmed, 'estimated', {
              confidence: input.millConfidence ?? null,
              updatedAtIso: recordedAtIso,
            })
          : createUnknownTrackedValue<string>(),
      },
      dripper: {
        name: dripperTrimmed ?? '未判定',
        shape: input.dripperShape ?? null,
        status: dripperTrimmed ? 'detected' : 'unrecognized',
        provenance: dripperTrimmed
          ? createTrackedValue(dripperTrimmed, 'estimated', {
              confidence: input.dripperConfidence ?? null,
              updatedAtIso: recordedAtIso,
            })
          : createUnknownTrackedValue<string>(),
      },
      scale: {
        model: telemetryMeta.scaleDeviceModel,
        connected: input.scaleConnected,
      },
    },
    recipe: {
      doseGrams: actualDoseGrams,
      totalWaterGrams: totalBrewWaterGrams,
      waterTempC: actualWaterTempC,
      ratioLabel: formatBrewRatio(actualDoseGrams, totalBrewWaterGrams),
    },
    targetRecipe,
    actualSummary,
    processEvents,
    pourEvents,
    weightSamples,
    flowSamples,
    telemetryMeta,
    recordingSync,
    persistenceState,
    editHistory: [],
    memo: {
      tastingNotes: '',
      brewNotes: '',
      rating: null,
    },
    publication: {
      visibility: 'private',
      uploadStatus: 'local-only',
      wifiOnlyAutoUpload: true,
      publicMemo: '',
      updatedAtIso: null,
    },
  };
}

/**
 * 再生位置 (playbackMs) における重量・流速・投数・抽出フェーズを JSON タイムラインから非破壊に算出する（設計書 §08.1）
 */
export function resolvePlaybackTimelineState(
  session: BrewSession,
  playbackMs: number,
): PlaybackTimelineState {
  const clampedMs = Math.max(
    0,
    Math.min(session.video.durationMs || playbackMs, Math.round(playbackMs)),
  );
  const brewElapsedMs = Math.max(
    0,
    clampedMs - session.timing.brewStartOffsetMs,
  );

  let weightGrams = 0;
  for (let i = 0; i < session.weightSamples.length; i++) {
    const sample = session.weightSamples[i];
    if (!sample) {
      continue;
    }
    if (sample.t <= clampedMs) {
      weightGrams = sample.g;
    } else {
      break;
    }
  }

  let flowRateGramsPerSec = 0;
  for (let i = 0; i < session.flowSamples.length; i++) {
    const sample = session.flowSamples[i];
    if (!sample) {
      continue;
    }
    if (sample.t <= clampedMs) {
      flowRateGramsPerSec = sample.r;
    } else {
      break;
    }
  }

  let activePourIndex: number | null = null;
  let activePourLabel = 'READY / 準備工程';
  let phase: PourPhase = 'idle';

  for (const ev of session.pourEvents) {
    const end = ev.endMs ?? session.video.durationMs;
    if (clampedMs >= ev.startMs && clampedMs <= end) {
      activePourIndex = ev.pourIndex;
      activePourLabel = ev.label;
      phase = ev.pourIndex === 1 ? 'bloom' : 'pouring';
      break;
    }
    if (clampedMs > end) {
      activePourIndex = ev.pourIndex;
      activePourLabel = `${ev.label} 後待機`;
      phase = 'paused';
    }
  }

  const effectiveBrewEnd =
    session.timing.brewEndOffsetMs ?? session.video.durationMs;
  if (
    effectiveBrewEnd > 0 &&
    clampedMs >= effectiveBrewEnd &&
    session.pourEvents.length > 0
  ) {
    phase = 'finished';
    activePourLabel = 'BREW COMPLETE';
  }

  return {
    playbackMs: clampedMs,
    brewElapsedMs,
    weightGrams,
    flowRateGramsPerSec,
    activePourIndex,
    activePourLabel,
    phase,
  };
}

/**
 * 平均流速・最大流速サマリーを算出する（MAPボトムシート / RECORD表示用）
 */
export function summarizeFlowStats(session: BrewSession): {
  avgFlowRate: number;
  peakFlowRate: number;
} {
  const activeFlows = session.flowSamples
    .map(s => s.r)
    .filter(r => Number.isFinite(r) && r > 0.1);

  if (activeFlows.length === 0) {
    return { avgFlowRate: 0, peakFlowRate: 0 };
  }

  const sum = activeFlows.reduce((acc, v) => acc + v, 0);
  const peak = activeFlows.reduce((acc, v) => (v > acc ? v : acc), 0);

  return {
    avgFlowRate: Math.round((sum / activeFlows.length) * 10) / 10,
    peakFlowRate: Math.round(peak * 10) / 10,
  };
}

function appendEditHistory(
  session: BrewSession,
  field: string,
  previousValue: unknown,
  nextValue: unknown,
  reason?: string,
): readonly BrewSessionEditEntry[] {
  const editedAtIso = new Date().toISOString();
  const prevHistory = session.editHistory ?? [];
  const entry: BrewSessionEditEntry = {
    editId: `edit_${prevHistory.length + 1}_${Date.now()}`,
    editedAtIso,
    field,
    previousValue,
    nextValue,
    reason,
  };
  return [...prevHistory, entry];
}

/**
 * 公開設定をトグルし、Wi-Fi自動アップロードキュー状態へ遷移させる（設計書 §10.2〜10.3）
 */
export function updateSessionPublication(
  session: BrewSession,
  visibility: PublicationVisibility,
  publicMemo?: string,
): BrewSession {
  const nextUploadStatus: UploadStatus =
    visibility === 'public' ? 'queued-wifi' : 'local-only';

  return {
    ...session,
    publication: {
      ...session.publication,
      visibility,
      uploadStatus: nextUploadStatus,
      publicMemo: publicMemo ?? session.publication.publicMemo,
      updatedAtIso: new Date().toISOString(),
    },
    editHistory: appendEditHistory(
      session,
      'publication.visibility',
      session.publication.visibility,
      visibility,
    ),
  };
}

/**
 * RECORD画面での手動選択・確定時に、豆・ロースター・農園（位置情報含む）を非破壊で一括更新する。
 * 来歴を `user_entered` / `edited` として記録し、元の ocrConfidence を 1.0 で捏造上書きしない。
 */
export function applyBeanCatalogEntryToSession(
  session: BrewSession,
  entry: CoffeeBeanCatalogEntry,
  confidence?: number | null,
): BrewSession {
  const nowIso = new Date().toISOString();
  const prevSnapshot = session.beanSnapshot;
  const nextSnapshot: SessionBeanSnapshot = {
    masterDataVersion: prevSnapshot?.masterDataVersion ?? 'coffee-master-v1',
    coffeeId: entry.id,
    roasterId: entry.roasterId ?? null,
    roasterLocationId: entry.roasterLocationId ?? null,
    originIds: entry.farmId ? [entry.farmId] : [],
    productName: createTrackedValue(entry.name, 'user_entered', {
      confirmationStatus: 'confirmed',
      updatedAtIso: nowIso,
    }),
    roasterName: createTrackedValue(entry.roaster, 'user_entered', {
      confirmationStatus: 'confirmed',
      updatedAtIso: nowIso,
    }),
    roasterLocationName: entry.roasterLocationName
      ? createTrackedValue(entry.roasterLocationName, 'user_entered', {
          confirmationStatus: 'confirmed',
          updatedAtIso: nowIso,
        })
      : createUnknownTrackedValue<string>(),
    country: createTrackedValue(entry.country, 'user_entered', {
      confirmationStatus: 'confirmed',
      updatedAtIso: nowIso,
    }),
    region: entry.region
      ? createTrackedValue(entry.region, 'user_entered', {
          confirmationStatus: 'confirmed',
          updatedAtIso: nowIso,
        })
      : createUnknownTrackedValue<string>(),
    farmOrProducer: createTrackedValue(entry.farmOrProducer, 'user_entered', {
      confirmationStatus: 'confirmed',
      updatedAtIso: nowIso,
    }),
    varieties: entry.variety ? [entry.variety] : [],
    process: entry.process
      ? createTrackedValue(entry.process, 'user_entered', {
          confirmationStatus: 'confirmed',
          updatedAtIso: nowIso,
        })
      : createUnknownTrackedValue<string>(),
    roastLevel: entry.roastLevel
      ? createTrackedValue(entry.roastLevel, 'user_entered', {
          confirmationStatus: 'confirmed',
          updatedAtIso: nowIso,
        })
      : createUnknownTrackedValue<string>(),
    roastDate: prevSnapshot?.roastDate ?? createUnknownTrackedValue<string>(),
    purchaseDate:
      prevSnapshot?.purchaseDate ?? createUnknownTrackedValue<string>(),
    lotNumber: prevSnapshot?.lotNumber ?? createUnknownTrackedValue<string>(),
    bagImageRelativePath: prevSnapshot?.bagImageRelativePath ?? null,
    rawOcrLines: prevSnapshot?.rawOcrLines ?? [],
    ocrCandidates:
      prevSnapshot?.ocrCandidates ?? session.beans.ocrCandidates ?? [],
    bagRecognitionStage: 'user_confirmed',
  };

  return {
    ...session,
    beans: {
      ...session.beans,
      catalogId: entry.id,
      name: entry.name,
      displaySummary: entry.displaySummary,
      country: entry.country,
      region: entry.region ?? null,
      variety: entry.variety ?? null,
      process: entry.process ?? null,
      roastLevel: entry.roastLevel ?? null,
      ocrConfidence:
        confidence !== undefined ? confidence : session.beans.ocrConfidence,
      status: 'detected',
    },
    beanSnapshot: nextSnapshot,
    roaster: {
      id: entry.roasterId ?? null,
      name: entry.roaster,
      locationId: entry.roasterLocationId ?? null,
      locationName: entry.roasterLocationName ?? null,
      location: entry.roasterLocation ?? null,
    },
    farm: {
      id: entry.farmId ?? null,
      name: entry.farmOrProducer,
      location: entry.farmLocation ?? null,
    },
    editHistory: appendEditHistory(
      session,
      'beans',
      session.beans.displaySummary,
      entry.displaySummary,
      'catalog_confirmed',
    ),
  };
}

/**
 * 同一ロースター内の別拠点（店舗・焙煎所）へ非破壊でピンの位置を切り替える。
 */
export function updateSessionRoasterLocation(
  session: BrewSession,
  locationRecord: RoasterLocationRecord,
): BrewSession {
  const nowIso = new Date().toISOString();
  const geo = roasterLocationToGeoLocation(locationRecord);
  const nextSnapshot = session.beanSnapshot
    ? {
        ...session.beanSnapshot,
        roasterId: session.beanSnapshot.roasterId ?? locationRecord.roasterId,
        roasterLocationId: locationRecord.id,
        roasterLocationName: createTrackedValue(
          locationRecord.name,
          'user_entered',
          { confirmationStatus: 'edited', updatedAtIso: nowIso },
        ),
      }
    : undefined;

  return {
    ...session,
    beanSnapshot: nextSnapshot,
    roaster: {
      ...session.roaster,
      id: session.roaster.id ?? locationRecord.roasterId,
      locationId: locationRecord.id,
      locationName: locationRecord.name,
      location: geo,
    },
    editHistory: appendEditHistory(
      session,
      'roaster.locationId',
      session.roaster.locationId ?? null,
      locationRecord.id,
    ),
  };
}

/**
 * coffee-master/ の任意のロースターID・拠点ID・農園/産地IDの組み合わせから
 * セッションの豆・ロースター・農園・MAP座標を非破壊で更新する。
 */
export function applyMasterRoasterAndOriginToSession(
  session: BrewSession,
  params: {
    readonly roasterId: string | null;
    readonly roasterLocationId?: string | null;
    readonly originId: string | null;
    readonly customBeanName?: string | null;
    readonly process?: string | null;
  },
): BrewSession {
  const entry = buildSyntheticBeanEntryFromMasterIds(params);
  if (!entry) {
    return session;
  }
  return applyBeanCatalogEntryToSession(session, entry);
}

export interface CustomBeanRegistrationInput {
  readonly roasterName: string;
  readonly beanName: string;
  readonly country: string;
  readonly region?: string;
  readonly farmName?: string;
  readonly process?: string;
  readonly roastLevel?: string;
  readonly roastDate?: string;
  readonly purchaseDate?: string;
  readonly lotNumber?: string;
}

/**
 * カタログ外のカスタム豆・ロースター・農園情報を自由入力で session.json へ非破壊登録する。
 * ocrConfidence を 1.0 で捏造上書きせず、user_entered / edited として来歴を記録する。
 */
export function applyCustomBeanToSession(
  session: BrewSession,
  input: CustomBeanRegistrationInput,
): BrewSession {
  const nowIso = new Date().toISOString();
  const roasterName = input.roasterName.trim() || '未登録ロースター';
  const beanName = input.beanName.trim() || 'カスタムコーヒー豆';
  const country = input.country.trim() || 'UNKNOWN';
  const region = input.region?.trim() || null;
  const farmName = input.farmName?.trim() || '未登録農園';
  const process = input.process?.trim() || null;
  const roastLevel = input.roastLevel?.trim() || null;
  const roastDate = input.roastDate?.trim() || null;
  const purchaseDate = input.purchaseDate?.trim() || null;
  const lotNumber = input.lotNumber?.trim() || null;

  const displaySummary = `${beanName} / ${roasterName}`;
  const prevSnapshot = session.beanSnapshot;

  const nextSnapshot: SessionBeanSnapshot = {
    masterDataVersion: prevSnapshot?.masterDataVersion ?? 'coffee-master-v1',
    coffeeId: null,
    roasterId: null,
    roasterLocationId: null,
    originIds: [],
    productName: createTrackedValue(beanName, 'user_entered', {
      confirmationStatus: 'edited',
      updatedAtIso: nowIso,
    }),
    roasterName: createTrackedValue(roasterName, 'user_entered', {
      confirmationStatus: 'edited',
      updatedAtIso: nowIso,
    }),
    roasterLocationName: createUnknownTrackedValue<string>(),
    country: createTrackedValue(country, 'user_entered', {
      confirmationStatus: 'edited',
      updatedAtIso: nowIso,
    }),
    region: region
      ? createTrackedValue(region, 'user_entered', {
          confirmationStatus: 'edited',
          updatedAtIso: nowIso,
        })
      : createUnknownTrackedValue<string>(),
    farmOrProducer: createTrackedValue(farmName, 'user_entered', {
      confirmationStatus: 'edited',
      updatedAtIso: nowIso,
    }),
    varieties: prevSnapshot?.varieties ?? [],
    process: process
      ? createTrackedValue(process, 'user_entered', {
          confirmationStatus: 'edited',
          updatedAtIso: nowIso,
        })
      : createUnknownTrackedValue<string>(),
    roastLevel: roastLevel
      ? createTrackedValue(roastLevel, 'user_entered', {
          confirmationStatus: 'edited',
          updatedAtIso: nowIso,
        })
      : createUnknownTrackedValue<string>(),
    roastDate: roastDate
      ? createTrackedValue(roastDate, 'user_entered', {
          confirmationStatus: 'edited',
          updatedAtIso: nowIso,
        })
      : (prevSnapshot?.roastDate ?? createUnknownTrackedValue<string>()),
    purchaseDate: purchaseDate
      ? createTrackedValue(purchaseDate, 'user_entered', {
          confirmationStatus: 'edited',
          updatedAtIso: nowIso,
        })
      : (prevSnapshot?.purchaseDate ?? createUnknownTrackedValue<string>()),
    lotNumber: lotNumber
      ? createTrackedValue(lotNumber, 'user_entered', {
          confirmationStatus: 'edited',
          updatedAtIso: nowIso,
        })
      : (prevSnapshot?.lotNumber ?? createUnknownTrackedValue<string>()),
    bagImageRelativePath: prevSnapshot?.bagImageRelativePath ?? null,
    rawOcrLines: prevSnapshot?.rawOcrLines ?? [],
    ocrCandidates:
      prevSnapshot?.ocrCandidates ?? session.beans.ocrCandidates ?? [],
    bagRecognitionStage: 'user_confirmed',
  };

  return {
    ...session,
    beans: {
      ...session.beans,
      catalogId: null,
      name: beanName,
      displaySummary,
      country,
      region,
      variety: null,
      process,
      roastLevel,
      ocrConfidence: session.beans.ocrConfidence,
      status: 'detected',
    },
    beanSnapshot: nextSnapshot,
    roaster: {
      id: null,
      name: roasterName,
      locationId: null,
      locationName: null,
      location: null,
    },
    farm: {
      id: null,
      name: farmName,
      location: null,
    },
    editHistory: appendEditHistory(
      session,
      'beans.custom',
      session.beans.displaySummary,
      displaySummary,
      'custom_user_input',
    ),
  };
}

/**
 * RECORD画面での購入豆スナップショット詳細（焙煎日・購入日・ロット）の非破壊更新
 */
export function updateSessionBeanSnapshotDetails(
  session: BrewSession,
  patch: {
    readonly roastDate?: string | null;
    readonly purchaseDate?: string | null;
    readonly lotNumber?: string | null;
  },
): BrewSession {
  const nowIso = new Date().toISOString();
  const prev = session.beanSnapshot;
  const trimOrNull = (val: string | null | undefined): string | null => {
    if (typeof val !== 'string') {
      return null;
    }
    const t = val.trim();
    return t.length > 0 ? t : null;
  };
  const nextRoast =
    patch.roastDate !== undefined
      ? trimOrNull(patch.roastDate)
      : (prev?.roastDate.value ?? null);
  const nextPurchase =
    patch.purchaseDate !== undefined
      ? trimOrNull(patch.purchaseDate)
      : (prev?.purchaseDate.value ?? null);
  const nextLot =
    patch.lotNumber !== undefined
      ? trimOrNull(patch.lotNumber)
      : (prev?.lotNumber.value ?? null);

  const nextSnapshot: SessionBeanSnapshot = {
    masterDataVersion: prev?.masterDataVersion ?? 'coffee-master-v1',
    coffeeId: prev?.coffeeId ?? session.beans.catalogId,
    roasterId: prev?.roasterId ?? session.roaster.id,
    roasterLocationId: prev?.roasterLocationId ?? session.roaster.locationId ?? null,
    originIds: prev?.originIds ?? (session.farm.id ? [session.farm.id] : []),
    productName:
      prev?.productName ?? createTrackedValue(session.beans.name, 'estimated'),
    roasterName:
      prev?.roasterName ?? createTrackedValue(session.roaster.name, 'estimated'),
    roasterLocationName:
      prev?.roasterLocationName ?? createUnknownTrackedValue<string>(),
    country:
      prev?.country ?? createTrackedValue(session.beans.country, 'estimated'),
    region: prev?.region ?? createUnknownTrackedValue<string>(),
    farmOrProducer:
      prev?.farmOrProducer ?? createTrackedValue(session.farm.name, 'estimated'),
    varieties: prev?.varieties ?? [],
    process: prev?.process ?? createUnknownTrackedValue<string>(),
    roastLevel: prev?.roastLevel ?? createUnknownTrackedValue<string>(),
    roastDate: nextRoast
      ? createTrackedValue(nextRoast, 'user_entered', {
          confirmationStatus: 'edited',
          updatedAtIso: nowIso,
        })
      : createUnknownTrackedValue<string>(),
    purchaseDate: nextPurchase
      ? createTrackedValue(nextPurchase, 'user_entered', {
          confirmationStatus: 'edited',
          updatedAtIso: nowIso,
        })
      : createUnknownTrackedValue<string>(),
    lotNumber: nextLot
      ? createTrackedValue(nextLot, 'user_entered', {
          confirmationStatus: 'edited',
          updatedAtIso: nowIso,
        })
      : createUnknownTrackedValue<string>(),
    bagImageRelativePath: prev?.bagImageRelativePath ?? null,
    rawOcrLines: prev?.rawOcrLines ?? [],
    ocrCandidates: prev?.ocrCandidates ?? session.beans.ocrCandidates ?? [],
    bagRecognitionStage: prev?.bagRecognitionStage ?? 'user_confirmed',
  };

  return {
    ...session,
    beanSnapshot: nextSnapshot,
    editHistory: appendEditHistory(
      session,
      'beanSnapshot.details',
      {
        roastDate: prev?.roastDate.value ?? null,
        purchaseDate: prev?.purchaseDate.value ?? null,
        lotNumber: prev?.lotNumber.value ?? null,
      },
      {
        roastDate: nextRoast,
        purchaseDate: nextPurchase,
        lotNumber: nextLot,
      },
      'user_bean_snapshot_edit',
    ),
  };
}

/**
 * RECORD画面でのレシピ（粉量・総湯量・湯温）事後修正＋抽出比率の再計算。
 * null を許可し、ユーザーが入力した項目だけを `user_entered` / `edited` として保護する。
 */
export function updateSessionRecipe(
  session: BrewSession,
  patch: {
    readonly doseGrams: number | null;
    readonly totalWaterGrams: number | null;
    readonly waterTempC: number | null;
  },
): BrewSession {
  const nowIso = new Date().toISOString();
  const safeDose =
    typeof patch.doseGrams === 'number' &&
    Number.isFinite(patch.doseGrams) &&
    patch.doseGrams > 0
      ? Math.max(1, Math.round(patch.doseGrams * 10) / 10)
      : null;
  const safeWater =
    typeof patch.totalWaterGrams === 'number' &&
    Number.isFinite(patch.totalWaterGrams) &&
    patch.totalWaterGrams >= 0
      ? Math.round(patch.totalWaterGrams * 10) / 10
      : null;
  const safeTemp =
    typeof patch.waterTempC === 'number' &&
    Number.isFinite(patch.waterTempC) &&
    patch.waterTempC > 0
      ? Math.max(50, Math.min(100, Math.round(patch.waterTempC)))
      : null;

  const prevActual = session.actualSummary;
  const nextActual: BrewSessionActualSummary = {
    doseGrams:
      safeDose !== null
        ? createTrackedValue(safeDose, 'user_entered', {
            confirmationStatus: 'edited',
            updatedAtIso: nowIso,
          })
        : createUnknownTrackedValue<number>(),
    totalBrewWaterGrams:
      safeWater !== null
        ? createTrackedValue(safeWater, 'user_entered', {
            confirmationStatus: 'edited',
            updatedAtIso: nowIso,
          })
        : createUnknownTrackedValue<number>(),
    rinseWaterGrams:
      prevActual?.rinseWaterGrams ?? createUnknownTrackedValue<number>(),
    waterTempC:
      safeTemp !== null
        ? createTrackedValue(safeTemp, 'user_entered', {
            confirmationStatus: 'edited',
            updatedAtIso: nowIso,
          })
        : createUnknownTrackedValue<number>(),
    pourCount: prevActual?.pourCount ?? session.pourEvents.length,
    recordingDurationMs:
      prevActual?.recordingDurationMs ?? session.video.durationMs,
    brewDurationMs:
      prevActual?.brewDurationMs ?? createUnknownTrackedValue<number>(),
    grindDurationMs:
      prevActual?.grindDurationMs ?? createUnknownTrackedValue<number>(),
    bloomDurationMs:
      prevActual?.bloomDurationMs ?? createUnknownTrackedValue<number>(),
  };

  return {
    ...session,
    recipe: {
      doseGrams: safeDose,
      totalWaterGrams: safeWater,
      waterTempC: safeTemp,
      ratioLabel: formatBrewRatio(safeDose, safeWater),
    },
    actualSummary: nextActual,
    editHistory: appendEditHistory(
      session,
      'recipe',
      session.recipe,
      {
        doseGrams: safeDose,
        totalWaterGrams: safeWater,
        waterTempC: safeTemp,
      },
      'user_recipe_edit',
    ),
  };
}

/**
 * RECORD画面での投数タイムスタンプ・注湯量の事後修正。
 * 開始時刻順にソートし、pourIndex・ラベル・processEvents・totalWaterGrams を整合させる。
 * 録画終了時刻を抽出終了時刻として捏造しない。
 */
export function updateSessionPourEvents(
  session: BrewSession,
  draftEvents: readonly {
    readonly startMs: number;
    readonly endMs: number | null;
    readonly pouredGrams: number;
  }[],
): BrewSession {
  const normalized: BrewSessionPourEvent[] = [...draftEvents]
    .map(ev => {
      const startMs = Math.max(0, Math.round(ev.startMs));
      const endMs =
        ev.endMs === null ? null : Math.max(startMs, Math.round(ev.endMs));
      const pouredGrams = Math.max(0, Math.round(ev.pouredGrams * 10) / 10);
      return { startMs, endMs, pouredGrams };
    })
    .sort((a, b) => a.startMs - b.startMs)
    .map((ev, idx) => ({
      pourIndex: idx + 1,
      label: getPourStageLabel(idx + 1),
      startMs: ev.startMs,
      endMs: ev.endMs,
      pouredGrams: ev.pouredGrams,
    }));

  // 既存の非注湯イベント（リンス・グラインド・浸漬・落ち切り等）と論理削除イベントを保持
  const nonPourProcessEvents = (session.processEvents ?? []).filter(
    ev =>
      ev.deletedByUser ||
      (ev.eventType !== 'bloom_pour' && ev.eventType !== 'brew_pour'),
  );
  const editedPourProcessEvents: ProcessEvent[] = normalized.map(p => ({
    eventId: `ev_user_pour_${p.pourIndex}_${p.startMs}`,
    eventType: p.pourIndex === 1 ? 'bloom_pour' : 'brew_pour',
    startMs: p.startMs,
    endMs: p.endMs,
    pourIndex: p.pourIndex,
    metrics: {
      deltaWeightGrams: p.pouredGrams,
      weighingPurpose: 'brew_water',
    },
    source: 'user_entered',
    confidence: null,
    evidenceIds: [],
    recognitionModelVersion: null,
    confirmationStatus: 'edited',
    revision: 2,
  }));

  const nextProcessEvents = [
    ...nonPourProcessEvents,
    ...editedPourProcessEvents,
  ].sort((a, b) => a.startMs - b.startMs);

  const timingMetrics = computeTimingMetricsFromProcessEvents(
    nextProcessEvents,
    session.video.durationMs,
    normalized[0]?.startMs ?? null,
    session.timing.brewEndOffsetMs ?? null,
  );
  const nextTotalWater = computeTotalBrewWaterGrams(nextProcessEvents);
  const nowIso = new Date().toISOString();

  return {
    ...session,
    timing: {
      ...session.timing,
      brewStartOffsetMs: timingMetrics.brewStartOffsetMs ?? 0,
      brewEndOffsetMs: timingMetrics.brewEndOffsetMs,
      brewDurationMs: timingMetrics.brewDurationMs ?? 0,
      bloomDurationMs: timingMetrics.bloomDurationMs,
    },
    recipe: {
      ...session.recipe,
      totalWaterGrams: nextTotalWater ?? session.recipe.totalWaterGrams,
      ratioLabel: formatBrewRatio(
        session.recipe.doseGrams,
        nextTotalWater ?? session.recipe.totalWaterGrams,
      ),
    },
    actualSummary: session.actualSummary
      ? {
          ...session.actualSummary,
          totalBrewWaterGrams:
            nextTotalWater !== null
              ? createTrackedValue(nextTotalWater, 'user_entered', {
                  confirmationStatus: 'edited',
                  updatedAtIso: nowIso,
                })
              : session.actualSummary.totalBrewWaterGrams,
          pourCount: normalized.length,
        }
      : undefined,
    processEvents: nextProcessEvents,
    pourEvents: normalized,
    editHistory: appendEditHistory(
      session,
      'pourEvents',
      session.pourEvents,
      normalized,
      'user_pour_events_edit',
    ),
  };
}

/**
 * ユーザーが特定の AI 工程イベントを論理削除する（再解析で復活させない）。
 */
export function deleteProcessEventByUser(
  session: BrewSession,
  eventId: string,
): BrewSession {
  const existingEvents = session.processEvents ?? [];
  const nextEvents = existingEvents.map(ev =>
    ev.eventId === eventId
      ? {
          ...ev,
          confirmationStatus: 'edited' as const,
          deletedByUser: true,
          revision: ev.revision + 1,
        }
      : ev,
  );
  const activePours = nextEvents
    .filter(
      ev =>
        !ev.deletedByUser &&
        (ev.eventType === 'bloom_pour' || ev.eventType === 'brew_pour'),
    )
    .map((ev, idx) => ({
      pourIndex: idx + 1,
      label: getPourStageLabel(idx + 1),
      startMs: ev.startMs,
      endMs: ev.endMs,
      pouredGrams: ev.metrics.deltaWeightGrams ?? 0,
    }));
  const nextTotalWater = computeTotalBrewWaterGrams(nextEvents);
  const nowIso = new Date().toISOString();

  return {
    ...session,
    processEvents: nextEvents,
    pourEvents: activePours,
    recipe: {
      ...session.recipe,
      totalWaterGrams: nextTotalWater,
      ratioLabel: formatBrewRatio(session.recipe.doseGrams, nextTotalWater),
    },
    actualSummary: session.actualSummary
      ? {
          ...session.actualSummary,
          totalBrewWaterGrams:
            nextTotalWater !== null
              ? createTrackedValue(nextTotalWater, 'user_entered', {
                  confirmationStatus: 'edited',
                  updatedAtIso: nowIso,
                })
              : createUnknownTrackedValue<number>(),
          pourCount: activePours.length,
        }
      : undefined,
    editHistory: appendEditHistory(
      session,
      `processEvents.${eventId}`,
      'active',
      'deletedByUser',
      'user_deleted_event',
    ),
  };
}

/**
 * RECORD画面での使用器具（ミル・ドリッパー）の事後修正。
 * `user_entered` / `edited` 来歴を付与し、再解析から保護する。
 */
export function updateSessionEquipment(
  session: BrewSession,
  patch: {
    readonly millName: string;
    readonly dripperName: string;
    readonly dripperShape?: string | null;
  },
): BrewSession {
  const nowIso = new Date().toISOString();
  const trimmedMill = patch.millName.trim();
  const trimmedDripper = patch.dripperName.trim();

  return {
    ...session,
    equipment: {
      ...session.equipment,
      mill: {
        name: trimmedMill || '未判定',
        status: trimmedMill ? 'detected' : 'unrecognized',
        provenance: trimmedMill
          ? createTrackedValue(trimmedMill, 'user_entered', {
              confirmationStatus: 'edited',
              updatedAtIso: nowIso,
            })
          : createUnknownTrackedValue<string>(),
      },
      dripper: {
        name: trimmedDripper || '未判定',
        shape: patch.dripperShape ?? session.equipment.dripper.shape,
        status: trimmedDripper ? 'detected' : 'unrecognized',
        provenance: trimmedDripper
          ? createTrackedValue(trimmedDripper, 'user_entered', {
              confirmationStatus: 'edited',
              updatedAtIso: nowIso,
            })
          : createUnknownTrackedValue<string>(),
      },
    },
    editHistory: appendEditHistory(
      session,
      'equipment',
      {
        mill: session.equipment.mill.name,
        dripper: session.equipment.dripper.name,
      },
      {
        mill: trimmedMill || '未判定',
        dripper: trimmedDripper || '未判定',
      },
      'user_equipment_edit',
    ),
  };
}

export interface ReanalysisPatch {
  readonly modelVersion: string;
  readonly matchedBean?: CoffeeBeanCatalogEntry | null;
  readonly ocrConfidence?: number | null;
  readonly millName?: string | null;
  readonly millConfidence?: number | null;
  readonly dripperName?: string | null;
  readonly dripperShape?: string | null;
  readonly dripperConfidence?: number | null;
  readonly doseGrams?: number | null;
  readonly waterTempC?: number | null;
  readonly processEvents?: readonly ProcessEvent[];
}

function eventsOverlap(a: ProcessEvent, b: ProcessEvent): boolean {
  if (a.eventId === b.eventId) {
    return true;
  }
  if (a.eventType !== b.eventType) {
    return false;
  }
  const aEnd = a.endMs ?? a.startMs + 2000;
  const bEnd = b.endMs ?? b.startMs + 2000;
  return a.startMs <= bEnd && b.startMs <= aEnd;
}

/**
 * 撮影後のAI再解析結果を既存 BrewSession へ安全にマージする（DATA_SCHEMA.md §6.3・必須テストケース #13）。
 * - `confirmationStatus === 'confirmed' | 'edited'` の項目（豆・器具・レシピ・工程イベント）は絶対に上書きしない。
 * - `deletedByUser === true` のイベント（または同一種別・重複時間帯）は絶対に復活させない。
 */
export function mergeReanalysisIntoSession(
  existing: BrewSession,
  patch: ReanalysisPatch,
): BrewSession {
  const nowIso = new Date().toISOString();

  // 1. 豆情報の保護判定
  const beanLocked =
    existing.beanSnapshot?.bagRecognitionStage === 'user_confirmed' ||
    isUserProtectedStatus(
      existing.beanSnapshot?.productName.confirmationStatus ?? 'unconfirmed',
    );

  let nextBeans = existing.beans;
  let nextRoaster = existing.roaster;
  let nextFarm = existing.farm;
  let nextBeanSnapshot = existing.beanSnapshot;

  if (!beanLocked && patch.matchedBean) {
    const b = patch.matchedBean;
    const conf = patch.ocrConfidence ?? null;
    nextBeans = {
      ...existing.beans,
      catalogId: b.id,
      name: b.name,
      displaySummary: b.displaySummary,
      country: b.country,
      region: b.region ?? null,
      variety: b.variety ?? null,
      process: b.process ?? null,
      roastLevel: b.roastLevel ?? null,
      ocrConfidence: conf,
      status: (conf ?? 0) >= 0.65 ? 'detected' : 'unverified',
    };
    nextRoaster = {
      id: b.roasterId ?? null,
      name: b.roaster,
      locationId: b.roasterLocationId ?? null,
      locationName: b.roasterLocationName ?? null,
      location: b.roasterLocation ?? null,
    };
    nextFarm = {
      id: b.farmId ?? null,
      name: b.farmOrProducer,
      location: b.farmLocation ?? null,
    };
    if (nextBeanSnapshot) {
      nextBeanSnapshot = {
        ...nextBeanSnapshot,
        coffeeId: b.id,
        roasterId: b.roasterId ?? null,
        roasterLocationId: b.roasterLocationId ?? null,
        originIds: b.farmId ? [b.farmId] : [],
        productName: createTrackedValue(b.name, 'estimated', {
          confidence: conf,
          modelVersion: patch.modelVersion,
          updatedAtIso: nowIso,
        }),
        roasterName: createTrackedValue(b.roaster, 'estimated', {
          confidence: conf,
          modelVersion: patch.modelVersion,
          updatedAtIso: nowIso,
        }),
        bagRecognitionStage: 'master_matched',
      };
    }
  }

  // 2. 器具（ミル・ドリッパー）の保護判定
  const millLocked = isUserProtectedStatus(
    existing.equipment.mill.provenance?.confirmationStatus ?? 'unconfirmed',
  );
  const dripperLocked = isUserProtectedStatus(
    existing.equipment.dripper.provenance?.confirmationStatus ?? 'unconfirmed',
  );

  const nextEquipment: BrewSessionEquipmentInfo = {
    ...existing.equipment,
    mill:
      !millLocked && patch.millName
        ? {
            name: patch.millName,
            status: 'detected',
            provenance: createTrackedValue(patch.millName, 'estimated', {
              confidence: patch.millConfidence ?? null,
              modelVersion: patch.modelVersion,
              updatedAtIso: nowIso,
            }),
          }
        : existing.equipment.mill,
    dripper:
      !dripperLocked && patch.dripperName
        ? {
            name: patch.dripperName,
            shape: patch.dripperShape ?? existing.equipment.dripper.shape,
            status: 'detected',
            provenance: createTrackedValue(patch.dripperName, 'estimated', {
              confidence: patch.dripperConfidence ?? null,
              modelVersion: patch.modelVersion,
              updatedAtIso: nowIso,
            }),
          }
        : existing.equipment.dripper,
  };

  // 3. 工程イベントのマージ（ユーザー確認・修正・論理削除を厳格保護）
  let nextProcessEvents = existing.processEvents ?? [];
  let nextPourEvents = existing.pourEvents;

  if (patch.processEvents && patch.processEvents.length > 0) {
    const protectedEvents = nextProcessEvents.filter(
      ev => ev.deletedByUser || isUserProtectedStatus(ev.confirmationStatus),
    );
    const filteredIncoming = patch.processEvents
      .filter(
        incoming =>
          !protectedEvents.some(prot => eventsOverlap(prot, incoming)),
      )
      .map(incoming => ({
        ...incoming,
        recognitionModelVersion:
          incoming.recognitionModelVersion ?? patch.modelVersion,
        confirmationStatus: 'unconfirmed' as const,
      }));

    nextProcessEvents = [...protectedEvents, ...filteredIncoming].sort(
      (a, b) => a.startMs - b.startMs,
    );

    nextPourEvents = nextProcessEvents
      .filter(
        ev =>
          !ev.deletedByUser &&
          (ev.eventType === 'bloom_pour' || ev.eventType === 'brew_pour'),
      )
      .map((ev, idx) => ({
        pourIndex: idx + 1,
        label: getPourStageLabel(idx + 1),
        startMs: ev.startMs,
        endMs: ev.endMs,
        pouredGrams: ev.metrics.deltaWeightGrams ?? 0,
      }));
  }

  // 4. レシピ・集計値の保護判定
  const doseLocked = isUserProtectedStatus(
    existing.actualSummary?.doseGrams.confirmationStatus ?? 'unconfirmed',
  );
  const tempLocked = isUserProtectedStatus(
    existing.actualSummary?.waterTempC.confirmationStatus ?? 'unconfirmed',
  );
  const waterLocked = isUserProtectedStatus(
    existing.actualSummary?.totalBrewWaterGrams.confirmationStatus ??
      'unconfirmed',
  );

  const nextDose =
    !doseLocked &&
    typeof patch.doseGrams === 'number' &&
    patch.doseGrams > 0
      ? patch.doseGrams
      : existing.recipe.doseGrams;
  const nextTemp =
    !tempLocked &&
    typeof patch.waterTempC === 'number' &&
    patch.waterTempC > 0
      ? patch.waterTempC
      : existing.recipe.waterTempC;
  const recomputedWater = computeTotalBrewWaterGrams(nextProcessEvents);
  const nextWater = waterLocked
    ? existing.recipe.totalWaterGrams
    : (recomputedWater ?? existing.recipe.totalWaterGrams);

  const nextActualSummary = existing.actualSummary
    ? {
        ...existing.actualSummary,
        doseGrams:
          !doseLocked &&
          typeof patch.doseGrams === 'number' &&
          patch.doseGrams > 0
            ? createTrackedValue(patch.doseGrams, 'estimated', {
                modelVersion: patch.modelVersion,
                updatedAtIso: nowIso,
              })
            : existing.actualSummary.doseGrams,
        waterTempC:
          !tempLocked &&
          typeof patch.waterTempC === 'number' &&
          patch.waterTempC > 0
            ? createTrackedValue(patch.waterTempC, 'estimated', {
                modelVersion: patch.modelVersion,
                updatedAtIso: nowIso,
              })
            : existing.actualSummary.waterTempC,
        totalBrewWaterGrams:
          !waterLocked && recomputedWater !== null
            ? createTrackedValue(recomputedWater, 'estimated', {
                modelVersion: patch.modelVersion,
                updatedAtIso: nowIso,
              })
            : existing.actualSummary.totalBrewWaterGrams,
        pourCount: nextPourEvents.length,
      }
    : undefined;

  return {
    ...existing,
    beans: nextBeans,
    beanSnapshot: nextBeanSnapshot,
    roaster: nextRoaster,
    farm: nextFarm,
    equipment: nextEquipment,
    recipe: {
      doseGrams: nextDose,
      totalWaterGrams: nextWater,
      waterTempC: nextTemp,
      ratioLabel: formatBrewRatio(nextDose, nextWater),
    },
    actualSummary: nextActualSummary,
    processEvents: nextProcessEvents,
    pourEvents: nextPourEvents,
  };
}

export interface MigrateBrewSessionResult {
  readonly session: BrewSession;
  readonly migratedFrom: string | null;
  readonly warnings: readonly string[];
}

/**
 * 旧 schemaVersion（1.0.0 以前を含む）JSON を安全にバリデーションし、
 * ロスレスで schemaVersion: "2.0.0" へマイグレーションする純粋関数（DATA_SCHEMA.md §6.2・必須テストケース #15）。
 */
export function migrateBrewSession(raw: unknown): MigrateBrewSessionResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('セッションJSONが不正なオブジェクト形式です。');
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.sessionId !== 'string' || !obj.sessionId.trim()) {
    throw new Error('sessionId が欠落または不正です。');
  }
  if (!obj.video || typeof obj.video !== 'object') {
    throw new Error(`セッション (${obj.sessionId}) の video 情報が欠落しています。`);
  }
  if (!obj.beans || typeof obj.beans !== 'object') {
    throw new Error(`セッション (${obj.sessionId}) の beans 情報が欠落しています。`);
  }

  const warnings: string[] = [];
  const rawVersion =
    typeof obj.schemaVersion === 'string' ? obj.schemaVersion : 'legacy-unknown';

  const video = obj.video as Record<string, unknown>;
  const timing = (obj.timing ?? {}) as Record<string, unknown>;
  const beans = obj.beans as Record<string, unknown>;
  const roaster = (obj.roaster ?? {}) as Record<string, unknown>;
  const farm = (obj.farm ?? {}) as Record<string, unknown>;
  const equipment = (obj.equipment ?? {}) as Record<string, unknown>;
  const recipe = (obj.recipe ?? {}) as Record<string, unknown>;
  const memo = (obj.memo ?? {}) as Record<string, unknown>;
  const publication = (obj.publication ?? {}) as Record<string, unknown>;

  const rawPourEvents = Array.isArray(obj.pourEvents)
    ? (obj.pourEvents as BrewSessionPourEvent[])
    : [];
  const weightSamples = Array.isArray(obj.weightSamples)
    ? (obj.weightSamples as BrewWeightSamplePoint[])
    : [];
  const flowSamples = Array.isArray(obj.flowSamples)
    ? (obj.flowSamples as BrewFlowSamplePoint[])
    : [];

  const durationMs =
    typeof video.durationMs === 'number' && Number.isFinite(video.durationMs)
      ? Math.max(0, Math.round(video.durationMs))
      : 0;

  // v2.0.0 の場合は既存v2フィールドをそのまま保持しつつ欠損のみ補完
  if (rawVersion === BREW_SESSION_SCHEMA_VERSION) {
    const existing = obj as unknown as BrewSession;
    const normalizedDose =
      typeof existing.recipe?.doseGrams === 'number' &&
      Number.isFinite(existing.recipe.doseGrams)
        ? existing.recipe.doseGrams
        : null;
    const normalizedWater =
      typeof existing.recipe?.totalWaterGrams === 'number' &&
      Number.isFinite(existing.recipe.totalWaterGrams)
        ? existing.recipe.totalWaterGrams
        : null;
    const normalizedTemp =
      typeof existing.recipe?.waterTempC === 'number' &&
      Number.isFinite(existing.recipe.waterTempC)
        ? existing.recipe.waterTempC
        : null;

    return {
      session: {
        ...existing,
        schemaVersion: BREW_SESSION_SCHEMA_VERSION,
        recipe: {
          doseGrams: normalizedDose,
          totalWaterGrams: normalizedWater,
          waterTempC: normalizedTemp,
          ratioLabel: formatBrewRatio(normalizedDose, normalizedWater),
        },
        processEvents: existing.processEvents ?? [],
        editHistory: existing.editHistory ?? [],
      },
      migratedFrom: null,
      warnings,
    };
  }

  // v1.0.0 / 旧形式からのマイグレーション
  const recordedAtIso =
    typeof obj.recordedAtIso === 'string' && obj.recordedAtIso
      ? obj.recordedAtIso
      : new Date(
          typeof timing.recordingStartedAtEpochMs === 'number'
            ? timing.recordingStartedAtEpochMs
            : Date.now(),
        ).toISOString();

  const rawDose =
    typeof recipe.doseGrams === 'number' && Number.isFinite(recipe.doseGrams)
      ? recipe.doseGrams
      : null;
  const rawWater =
    typeof recipe.totalWaterGrams === 'number' &&
    Number.isFinite(recipe.totalWaterGrams)
      ? recipe.totalWaterGrams
      : null;
  const rawTemp =
    typeof recipe.waterTempC === 'number' && Number.isFinite(recipe.waterTempC)
      ? recipe.waterTempC
      : null;

  if (rawDose === 15) {
    warnings.push(
      '旧v1セッションの粉量 15g は既定値の可能性があるため estimated として移行しました。',
    );
  }
  if (rawTemp === 92) {
    warnings.push(
      '旧v1セッションの湯温 92℃ は既定値の可能性があるため estimated として移行しました。',
    );
  }

  const migratedProcessEvents: ProcessEvent[] = rawPourEvents.map((ev, idx) => {
    const pourIndex = ev.pourIndex || idx + 1;
    return {
      eventId: `ev_migrated_pour_${pourIndex}_${ev.startMs}`,
      eventType: pourIndex === 1 ? 'bloom_pour' : 'brew_pour',
      startMs: Math.max(0, Math.round(ev.startMs ?? 0)),
      endMs:
        typeof ev.endMs === 'number' ? Math.max(0, Math.round(ev.endMs)) : null,
      pourIndex,
      metrics: {
        deltaWeightGrams:
          typeof ev.pouredGrams === 'number' ? ev.pouredGrams : 0,
        weighingPurpose: 'brew_water',
      },
      source: 'estimated',
      confidence: null,
      evidenceIds: [],
      recognitionModelVersion: `migrated-from-${rawVersion}`,
      confirmationStatus: 'unconfirmed',
      revision: 1,
    };
  });

  const equipMill = (equipment.mill ?? {}) as Record<string, unknown>;
  const equipDripper = (equipment.dripper ?? {}) as Record<string, unknown>;
  const equipScale = (equipment.scale ?? {}) as Record<string, unknown>;

  const brewStartOffsetMs =
    typeof timing.brewStartOffsetMs === 'number' ? timing.brewStartOffsetMs : 0;
  const legacyBrewDurationMs =
    typeof timing.brewDurationMs === 'number' ? timing.brewDurationMs : 0;

  const migratedSession: BrewSession = {
    sessionId: obj.sessionId,
    schemaVersion: BREW_SESSION_SCHEMA_VERSION,
    owner: obj.owner === 'community' ? 'community' : 'self',
    authorName: typeof obj.authorName === 'string' ? obj.authorName : undefined,
    recordedAtIso,
    video: {
      localPath: typeof video.localPath === 'string' ? video.localPath : '',
      storageStatus:
        video.storageStatus === 'persisted' ? 'persisted' : 'temporary',
      thumbnailPath:
        typeof video.thumbnailPath === 'string' ? video.thumbnailPath : null,
      exportedPath:
        typeof video.exportedPath === 'string' ? video.exportedPath : null,
      remoteUrl: typeof video.remoteUrl === 'string' ? video.remoteUrl : null,
      width: typeof video.width === 'number' ? video.width : 0,
      height: typeof video.height === 'number' ? video.height : 0,
      fps: typeof video.fps === 'number' ? video.fps : 30,
      measuredAvgFps:
        typeof video.measuredAvgFps === 'number' ? video.measuredAvgFps : null,
      durationMs,
    },
    timing: {
      recordingStartedAtEpochMs:
        typeof timing.recordingStartedAtEpochMs === 'number'
          ? timing.recordingStartedAtEpochMs
          : Date.parse(recordedAtIso) || 0,
      recordingDurationMs: durationMs,
      brewStartOffsetMs,
      brewEndOffsetMs:
        legacyBrewDurationMs > 0
          ? brewStartOffsetMs + legacyBrewDurationMs
          : null,
      brewDurationMs: legacyBrewDurationMs,
      grindDurationMs: null,
      bloomDurationMs: null,
    },
    beans: {
      catalogId: typeof beans.catalogId === 'string' ? beans.catalogId : null,
      name:
        typeof beans.name === 'string' ? beans.name : '未登録のコーヒー豆',
      displaySummary:
        typeof beans.displaySummary === 'string'
          ? beans.displaySummary
          : '未認識',
      country: typeof beans.country === 'string' ? beans.country : 'UNKNOWN',
      region: typeof beans.region === 'string' ? beans.region : null,
      variety: typeof beans.variety === 'string' ? beans.variety : null,
      process: typeof beans.process === 'string' ? beans.process : null,
      roastLevel:
        typeof beans.roastLevel === 'string' ? beans.roastLevel : null,
      ocrConfidence:
        typeof beans.ocrConfidence === 'number' ? beans.ocrConfidence : null,
      ocrCandidates: Array.isArray(beans.ocrCandidates)
        ? (beans.ocrCandidates as BrewSessionBeanCandidate[])
        : [],
      status:
        beans.status === 'detected' || beans.status === 'unverified'
          ? beans.status
          : 'unrecognized',
    },
    beanSnapshot: {
      masterDataVersion: null,
      coffeeId: typeof beans.catalogId === 'string' ? beans.catalogId : null,
      roasterId: typeof roaster.id === 'string' ? roaster.id : null,
      roasterLocationId:
        typeof roaster.locationId === 'string' ? roaster.locationId : null,
      originIds: typeof farm.id === 'string' ? [farm.id] : [],
      productName:
        typeof beans.name === 'string'
          ? createTrackedValue(beans.name, 'estimated', {
              confidence:
                typeof beans.ocrConfidence === 'number'
                  ? beans.ocrConfidence
                  : null,
            })
          : createUnknownTrackedValue<string>(),
      roasterName:
        typeof roaster.name === 'string'
          ? createTrackedValue(roaster.name, 'estimated')
          : createUnknownTrackedValue<string>(),
      roasterLocationName:
        typeof roaster.locationName === 'string'
          ? createTrackedValue(roaster.locationName, 'estimated')
          : createUnknownTrackedValue<string>(),
      country:
        typeof beans.country === 'string'
          ? createTrackedValue(beans.country, 'estimated')
          : createUnknownTrackedValue<string>(),
      region:
        typeof beans.region === 'string'
          ? createTrackedValue(beans.region, 'estimated')
          : createUnknownTrackedValue<string>(),
      farmOrProducer:
        typeof farm.name === 'string'
          ? createTrackedValue(farm.name, 'estimated')
          : createUnknownTrackedValue<string>(),
      varieties: typeof beans.variety === 'string' ? [beans.variety] : [],
      process:
        typeof beans.process === 'string'
          ? createTrackedValue(beans.process, 'estimated')
          : createUnknownTrackedValue<string>(),
      roastLevel:
        typeof beans.roastLevel === 'string'
          ? createTrackedValue(beans.roastLevel, 'estimated')
          : createUnknownTrackedValue<string>(),
      roastDate: createUnknownTrackedValue<string>(),
      purchaseDate: createUnknownTrackedValue<string>(),
      lotNumber: createUnknownTrackedValue<string>(),
      bagImageRelativePath: null,
      rawOcrLines: [],
      ocrCandidates: Array.isArray(beans.ocrCandidates)
        ? (beans.ocrCandidates as BrewSessionBeanCandidate[])
        : [],
      bagRecognitionStage:
        typeof beans.catalogId === 'string' ? 'master_matched' : 'none',
    },
    roaster: {
      id: typeof roaster.id === 'string' ? roaster.id : null,
      name:
        typeof roaster.name === 'string' ? roaster.name : '未登録ロースター',
      locationId:
        typeof roaster.locationId === 'string' ? roaster.locationId : null,
      locationName:
        typeof roaster.locationName === 'string' ? roaster.locationName : null,
      location: (roaster.location as GeoLocationInfo | null) ?? null,
    },
    farm: {
      id: typeof farm.id === 'string' ? farm.id : null,
      name: typeof farm.name === 'string' ? farm.name : '未登録農園',
      location: (farm.location as GeoLocationInfo | null) ?? null,
    },
    equipment: {
      mill: {
        name: typeof equipMill.name === 'string' ? equipMill.name : '未判定',
        status:
          equipMill.status === 'detected' || equipMill.status === 'unverified'
            ? equipMill.status
            : 'unrecognized',
      },
      dripper: {
        name:
          typeof equipDripper.name === 'string' ? equipDripper.name : '未判定',
        shape:
          typeof equipDripper.shape === 'string' ? equipDripper.shape : null,
        status:
          equipDripper.status === 'detected' ||
          equipDripper.status === 'unverified'
            ? equipDripper.status
            : 'unrecognized',
      },
      scale: {
        model:
          typeof equipScale.model === 'string' ? equipScale.model : null,
        connected: Boolean(equipScale.connected),
      },
    },
    recipe: {
      doseGrams: rawDose,
      totalWaterGrams: rawWater,
      waterTempC: rawTemp,
      ratioLabel: formatBrewRatio(rawDose, rawWater),
    },
    actualSummary: {
      doseGrams:
        rawDose !== null
          ? createTrackedValue(rawDose, 'estimated')
          : createUnknownTrackedValue<number>(),
      totalBrewWaterGrams:
        rawWater !== null
          ? createTrackedValue(rawWater, 'estimated')
          : createUnknownTrackedValue<number>(),
      rinseWaterGrams: createUnknownTrackedValue<number>(),
      waterTempC:
        rawTemp !== null
          ? createTrackedValue(rawTemp, 'estimated')
          : createUnknownTrackedValue<number>(),
      pourCount: rawPourEvents.length,
      recordingDurationMs: durationMs,
      brewDurationMs:
        legacyBrewDurationMs > 0
          ? createTrackedValue(legacyBrewDurationMs, 'estimated')
          : createUnknownTrackedValue<number>(),
      grindDurationMs: createUnknownTrackedValue<number>(),
      bloomDurationMs: createUnknownTrackedValue<number>(),
    },
    processEvents: migratedProcessEvents,
    pourEvents: rawPourEvents,
    weightSamples,
    flowSamples,
    telemetryMeta: {
      scaleConnected: Boolean(equipScale.connected),
      scaleDeviceModel:
        typeof equipScale.model === 'string' ? equipScale.model : null,
      resolutionGrams: equipScale.connected ? 0.1 : null,
      tareCount: 0,
      sampleCount: weightSamples.length,
      dataGaps: [],
    },
    persistenceState: {
      video: video.storageStatus === 'persisted' ? 'persisted' : 'temporary',
      metadata: 'saved',
      telemetry: 'flushed',
    },
    editHistory: [],
    memo: {
      tastingNotes:
        typeof memo.tastingNotes === 'string' ? memo.tastingNotes : '',
      brewNotes: typeof memo.brewNotes === 'string' ? memo.brewNotes : '',
      rating: typeof memo.rating === 'number' ? memo.rating : null,
    },
    publication: {
      visibility:
        publication.visibility === 'public' ? 'public' : 'private',
      uploadStatus:
        publication.uploadStatus === 'queued-wifi' ||
        publication.uploadStatus === 'uploading' ||
        publication.uploadStatus === 'published' ||
        publication.uploadStatus === 'failed'
          ? publication.uploadStatus
          : 'local-only',
      wifiOnlyAutoUpload:
        typeof publication.wifiOnlyAutoUpload === 'boolean'
          ? publication.wifiOnlyAutoUpload
          : true,
      publicMemo:
        typeof publication.publicMemo === 'string'
          ? publication.publicMemo
          : '',
      updatedAtIso:
        typeof publication.updatedAtIso === 'string'
          ? publication.updatedAtIso
          : null,
    },
  };

  return {
    session: migratedSession,
    migratedFrom: rawVersion,
    warnings,
  };
}

/**
 * オフライン動画書き出し合成（設計書 §08.3）でネイティブコンポジタへ渡す
 * 共通タイムライン基準の Stagger Animation キーフレーム設計図
 */
export interface VideoExportOverlayCue {
  readonly startSec: number;
  readonly endSec: number;
  readonly phaseTitle: string;
  readonly metricsLine: string;
  readonly staggerDelaySec: number;
}

export interface VideoExportOverlaySpec {
  readonly sessionId: string;
  readonly brandTitle: 'COFFEE VIDEO MEMO';
  readonly roasterLine: string;
  readonly beanSummaryLine: string;
  readonly originLine: string;
  readonly recipeLine: string;
  readonly durationSec: number;
  readonly cues: readonly VideoExportOverlayCue[];
}

export function buildExportOverlayKeyframes(
  session: BrewSession,
): VideoExportOverlaySpec {
  const durationSec = Math.max(1, session.video.durationMs / 1000);
  const cues: VideoExportOverlayCue[] = [];
  const doseText = formatNullableMetric(session.recipe.doseGrams, 'g', 0);
  const waterText = formatNullableMetric(session.recipe.totalWaterGrams, 'g', 0);
  const tempText = formatNullableMetric(session.recipe.waterTempC, '℃', 0);

  if (session.pourEvents.length > 0) {
    for (const ev of session.pourEvents) {
      const startSec = Number((ev.startMs / 1000).toFixed(2));
      const endSec = Number(
        Math.max(
          startSec + 1.0,
          (ev.endMs ?? session.video.durationMs) / 1000,
        ).toFixed(2),
      );
      const midMs = Math.round((ev.startMs + (ev.endMs ?? ev.startMs)) / 2);
      const state = resolvePlaybackTimelineState(session, midMs);
      cues.push({
        startSec,
        endSec,
        phaseTitle: ev.label,
        metricsLine: `${state.weightGrams.toFixed(1)} g  |  ${state.flowRateGramsPerSec.toFixed(1)} g/s  |  +${ev.pouredGrams.toFixed(0)} g`,
        staggerDelaySec: 0.08,
      });
    }
  } else {
    cues.push({
      startSec: 0,
      endSec: Number(durationSec.toFixed(2)),
      phaseTitle: 'BREW SESSION',
      metricsLine: `${doseText} / ${waterText} (${session.recipe.ratioLabel})`,
      staggerDelaySec: 0.08,
    });
  }

  return {
    sessionId: session.sessionId,
    brandTitle: 'COFFEE VIDEO MEMO',
    roasterLine: session.roaster.name,
    beanSummaryLine: session.beans.displaySummary,
    originLine: `${session.beans.country}${session.beans.region ? ` / ${session.beans.region}` : ''} • ${session.farm.name}`,
    recipeLine: `${doseText} : ${waterText} (${session.recipe.ratioLabel}) • ${tempText}`,
    durationSec: Number(durationSec.toFixed(2)),
    cues,
  };
}
