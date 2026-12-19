import type {
  CoffeeBeanCatalogEntry,
  GeoLocationInfo,
} from './beanMatcher';
import {
  buildSyntheticBeanEntryFromMasterIds,
  roasterLocationToGeoLocation,
  type RoasterLocationRecord,
} from './coffeeMaster';
import type { PourIntervalRecord, PourPhase } from './pourStateMachine';
import type { VideoSyncedScaleSample } from './timemoreScaleProtocol';

/**
 * BREW SESSION — 設計書 §06 & §16 の中心データモデル（session.json サイドカー形式）
 *
 * 1回の抽出を1つの BrewSession として扱い、原本動画 (video.mp4)・JSONデータ (session.json)・
 * サムネイル (thumbnail.jpg) を共通の sessionId で非破壊に紐付ける。
 */
export const BREW_SESSION_SCHEMA_VERSION = '1.0.0' as const;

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

export interface BrewSessionVideoInfo {
  readonly localPath: string;
  readonly storageStatus: 'temporary' | 'persisted';
  readonly thumbnailPath: string | null;
  readonly exportedPath?: string | null;
  readonly remoteUrl: string | null;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly measuredAvgFps?: number | null;
  readonly durationMs: number;
}

export interface BrewSessionTimingInfo {
  /** 録画開始基準時刻 (epoch ms, タイムライン t = 0) */
  readonly recordingStartedAtEpochMs: number;
  /** 録画開始から抽出開始(1投目)までのオフセット (ms) */
  readonly brewStartOffsetMs: number;
  /** 抽出所要時間 (ms) */
  readonly brewDurationMs: number;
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
  };
  readonly dripper: {
    readonly name: string;
    readonly shape: string | null;
    readonly status: RecognitionConfidenceStatus;
  };
  readonly scale: {
    readonly model: string;
    readonly connected: boolean;
  };
}

export interface BrewSessionRecipeInfo {
  readonly doseGrams: number;
  readonly totalWaterGrams: number;
  readonly waterTempC: number;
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
  readonly roaster: BrewSessionRoasterInfo;
  readonly farm: BrewSessionFarmInfo;
  readonly equipment: BrewSessionEquipmentInfo;
  readonly recipe: BrewSessionRecipeInfo;
  readonly pourEvents: readonly BrewSessionPourEvent[];
  readonly weightSamples: readonly BrewWeightSamplePoint[];
  readonly flowSamples: readonly BrewFlowSamplePoint[];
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
  readonly durationMs: number;
  readonly matchedBean: CoffeeBeanCatalogEntry | null;
  readonly ocrConfidence: number | null;
  readonly ocrCandidates?: readonly BrewSessionBeanCandidate[];
  readonly thumbnailPath?: string | null;
  readonly scaleConnected: boolean;
  readonly scaleSamples: readonly VideoSyncedScaleSample[];
  readonly pourIntervals: readonly PourIntervalRecord[];
  readonly brewStartOffsetMs?: number | null;
  readonly doseGrams?: number;
  readonly waterTempC?: number;
  readonly dripperName?: string;
  readonly dripperShape?: string | null;
  readonly millName?: string;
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
  doseGrams: number,
  totalWaterGrams: number,
): string {
  if (doseGrams <= 0 || totalWaterGrams <= 0) {
    return '1 : --';
  }
  const ratio = Math.round((totalWaterGrams / doseGrams) * 10) / 10;
  return `1 : ${ratio.toFixed(1)}`;
}

export function getPourStageLabel(pourIndex: number): string {
  if (pourIndex === 1) {
    return 'BLOOM (1投目)';
  }
  if (pourIndex === 2) {
    return 'MAIN POUR (2投目)';
  }
  if (pourIndex === 3) {
    return 'DRAW DOWN (3投目)';
  }
  return `POUR ${pourIndex} (${pourIndex}投目)`;
}

/**
 * 録画結果・豆OCR結果・スケール時系列ログ・状態マシン出力を統合して BrewSession を生成する
 */
export function createBrewSessionFromCapture(
  input: CreateBrewSessionInput,
): BrewSession {
  const sessionId =
    input.sessionId ?? generateBrewSessionId(input.recordedAtEpochMs);
  const doseGrams = input.doseGrams ?? 15;
  const waterTempC = input.waterTempC ?? 92;

  const weightSamples: BrewWeightSamplePoint[] = input.scaleSamples.map(s => ({
    t: Math.max(0, Math.round(s.timestampMs)),
    g: Math.round(s.weight * 10) / 10,
  }));

  const flowSamples: BrewFlowSamplePoint[] = input.scaleSamples.map(s => ({
    t: Math.max(0, Math.round(s.timestampMs)),
    r: Math.round(s.flowRate * 10) / 10,
  }));

  const maxWeight = weightSamples.reduce(
    (acc, cur) => (cur.g > acc ? cur.g : acc),
    0,
  );
  const totalWaterGrams = Math.round(maxWeight * 10) / 10;

  const pourEvents: BrewSessionPourEvent[] = input.pourIntervals.map(p => ({
    pourIndex: p.pourIndex,
    label: getPourStageLabel(p.pourIndex),
    startMs: p.startMs,
    endMs: p.endMs,
    pouredGrams: p.pouredGrams,
  }));

  const brewStartOffsetMs =
    input.brewStartOffsetMs ?? pourEvents[0]?.startMs ?? 0;
  const brewDurationMs = Math.max(0, input.durationMs - brewStartOffsetMs);

  const bean = input.matchedBean;
  const beanStatus: RecognitionConfidenceStatus = bean
    ? (input.ocrConfidence ?? 0) >= 0.65
      ? 'detected'
      : 'unverified'
    : 'unrecognized';

  return {
    sessionId,
    schemaVersion: BREW_SESSION_SCHEMA_VERSION,
    owner: 'self',
    recordedAtIso: new Date(input.recordedAtEpochMs).toISOString(),
    video: {
      localPath: input.videoPath,
      storageStatus: input.storageStatus,
      thumbnailPath: input.thumbnailPath ?? null,
      exportedPath: null,
      remoteUrl: null,
      width: input.width,
      height: input.height,
      fps: input.fps,
      measuredAvgFps: input.measuredAvgFps ?? null,
      durationMs: Math.max(0, Math.round(input.durationMs)),
    },
    timing: {
      recordingStartedAtEpochMs: input.recordedAtEpochMs,
      brewStartOffsetMs,
      brewDurationMs,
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
        name: input.millName ?? '未判定（TFLiteモデル待機中）',
        status: input.millName ? 'detected' : 'unrecognized',
      },
      dripper: {
        name: input.dripperName ?? '未判定（TFLiteモデル待機中）',
        shape: input.dripperShape ?? null,
        status: input.dripperName ? 'detected' : 'unrecognized',
      },
      scale: {
        model: 'TIMEMORE BLACK MIRROR DOT (TES017)',
        connected: input.scaleConnected,
      },
    },
    recipe: {
      doseGrams,
      totalWaterGrams,
      waterTempC,
      ratioLabel: formatBrewRatio(doseGrams, totalWaterGrams),
    },
    pourEvents,
    weightSamples,
    flowSamples,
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

  // 重量サンプルの線形探索（直近の t <= clampedMs）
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

  if (
    session.video.durationMs > 0 &&
    clampedMs >= session.video.durationMs &&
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
  };
}

/**
 * RECORD画面での手動選択・確定時に、豆・ロースター・農園（位置情報含む）を非破壊で一括更新する
 */
export function applyBeanCatalogEntryToSession(
  session: BrewSession,
  entry: CoffeeBeanCatalogEntry,
  confidence: number = 1.0,
): BrewSession {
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
      ocrConfidence: confidence,
      status: 'detected',
    },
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
  };
}

/**
 * 同一ロースター内の別拠点（店舗・焙煎所）へ非破壊でピンの位置を切り替える。
 * 例: PHILOCOFFEA（201 船橋 ↔ 本社・新焙煎所）や SAZA COFFEE（本店 ↔ エキュート品川店）
 */
export function updateSessionRoasterLocation(
  session: BrewSession,
  locationRecord: RoasterLocationRecord,
): BrewSession {
  const geo = roasterLocationToGeoLocation(locationRecord);
  return {
    ...session,
    roaster: {
      ...session.roaster,
      id: session.roaster.id ?? locationRecord.roasterId,
      locationId: locationRecord.id,
      locationName: locationRecord.name,
      location: geo,
    },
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
  return applyBeanCatalogEntryToSession(session, entry, 1.0);
}

export interface CustomBeanRegistrationInput {
  readonly roasterName: string;
  readonly beanName: string;
  readonly country: string;
  readonly region?: string;
  readonly farmName?: string;
  readonly process?: string;
  readonly roastLevel?: string;
}

/**
 * カタログ外のカスタム豆・ロースター・農園情報を自由入力で session.json へ非破壊登録する
 */
export function applyCustomBeanToSession(
  session: BrewSession,
  input: CustomBeanRegistrationInput,
): BrewSession {
  const roasterName = input.roasterName.trim() || '未登録ロースター';
  const beanName = input.beanName.trim() || 'カスタムコーヒー豆';
  const country = input.country.trim() || 'UNKNOWN';
  const region = input.region?.trim() || null;
  const farmName = input.farmName?.trim() || '未登録農園';
  const process = input.process?.trim() || null;
  const roastLevel = input.roastLevel?.trim() || null;

  const displaySummary = `${beanName} / ${roasterName}`;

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
      ocrConfidence: 1.0,
      status: 'detected',
    },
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
  };
}

/**
 * RECORD画面でのレシピ（粉量・総湯量・湯温）事後修正＋抽出比率の再計算
 */
export function updateSessionRecipe(
  session: BrewSession,
  patch: {
    readonly doseGrams: number;
    readonly totalWaterGrams: number;
    readonly waterTempC: number;
  },
): BrewSession {
  const safeDose = Math.max(1, Math.round(patch.doseGrams * 10) / 10);
  const safeWater = Math.max(0, Math.round(patch.totalWaterGrams * 10) / 10);
  const safeTemp = Math.max(50, Math.min(100, Math.round(patch.waterTempC)));

  return {
    ...session,
    recipe: {
      doseGrams: safeDose,
      totalWaterGrams: safeWater,
      waterTempC: safeTemp,
      ratioLabel: formatBrewRatio(safeDose, safeWater),
    },
  };
}

/**
 * RECORD画面での投数タイムスタンプ・注湯量の事後修正
 * 開始時刻順にソートし、pourIndex・ラベル・brewStartOffsetMs を整合させる。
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

  const brewStartOffsetMs = normalized[0]?.startMs ?? 0;
  const brewDurationMs = Math.max(
    0,
    session.video.durationMs - brewStartOffsetMs,
  );

  return {
    ...session,
    timing: {
      ...session.timing,
      brewStartOffsetMs,
      brewDurationMs,
    },
    pourEvents: normalized,
  };
}

/**
 * RECORD画面での使用器具（ミル・ドリッパー）の事後修正
 */
export function updateSessionEquipment(
  session: BrewSession,
  patch: {
    readonly millName: string;
    readonly dripperName: string;
    readonly dripperShape?: string | null;
  },
): BrewSession {
  const trimmedMill = patch.millName.trim();
  const trimmedDripper = patch.dripperName.trim();

  return {
    ...session,
    equipment: {
      ...session.equipment,
      mill: {
        name: trimmedMill || '未判定',
        status: trimmedMill ? 'detected' : 'unrecognized',
      },
      dripper: {
        name: trimmedDripper || '未判定',
        shape: patch.dripperShape ?? session.equipment.dripper.shape,
        status: trimmedDripper ? 'detected' : 'unrecognized',
      },
    },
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
      metricsLine: `${session.recipe.doseGrams}g / ${session.recipe.totalWaterGrams.toFixed(0)}g (${session.recipe.ratioLabel})`,
      staggerDelaySec: 0.08,
    });
  }

  return {
    sessionId: session.sessionId,
    brandTitle: 'COFFEE VIDEO MEMO',
    roasterLine: session.roaster.name,
    beanSummaryLine: session.beans.displaySummary,
    originLine: `${session.beans.country}${session.beans.region ? ` / ${session.beans.region}` : ''} • ${session.farm.name}`,
    recipeLine: `${session.recipe.doseGrams}g : ${session.recipe.totalWaterGrams.toFixed(0)}g (${session.recipe.ratioLabel}) • ${session.recipe.waterTempC}℃`,
    durationSec: Number(durationSec.toFixed(2)),
    cues,
  };
}
