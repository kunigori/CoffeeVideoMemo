import { Dimensions, Platform } from 'react-native';
import type { BrewSession } from '../../../domain/brewSession';
import { MULTIMODAL_ENGINE_VERSION } from '../../../domain/multimodalTimelineEngine';
import {
  BundledModelsStatusReport,
  getMediaAnalysisAdapter,
  isNativeMediaAnalysisBridgeLinked,
  MediaAnalysisAdapter,
  SPECTRAL_AUDIO_HEURISTIC_VERSION,
} from '../../../platform/mediaAnalysisService';
import type { ModelProvenanceRecord } from '../../../domain/recognitionObservations';
import {
  readSessionAnalysisJobJson,
  readSessionObservationsJson,
  readSessionTelemetryJsonl,
} from '../../../repositories/brewSessionRepository';
import { getDiagnosticLogs } from '../../../shared/diagnostics/diagnosticLogger';
import { POST_CAPTURE_ANALYSIS_VERSION } from './postCaptureAnalysisService';

/**
 * 開発者モード専用：実機検証資料の一括エクスポート＆ZIP共有サービス（第4回レビュー §7）
 *
 * 出力対象（すべて端末ローカルでZIP生成しOS共有・ファイル保存、外部自動送信ゼロ）:
 * - session.json / telemetry.jsonl / observations.json / events.json / analysis_job.json
 * - diagnostic_logs.json
 * - bundle_report.json（アプリバージョン・GitコミットID・モデルバージョン・端末情報・解析所要時間・保存状態）
 * - 元動画・音声の同梱は既定 OFF とし、ユーザー選択＋明示的同意確認時のみローカルコピーする。
 */

export const VERIFICATION_BUNDLE_SCHEMA_VERSION = '1.1.0' as const;
export const APP_VERSION_LABEL = '0.0.1' as const;
/** 直近ベースライン Git コミットID（実機ログ照合用） */
export const APP_BUILD_GIT_COMMIT_ID = 'fd73844' as const;

export interface VerificationBundleExportOptions {
  /** 元動画ファイルを同梱するか（既定 false） */
  readonly includeOriginalMedia?: boolean;
  /** 元動画・音声を同梱する場合の本人の明示的同意確認（includeOriginalMedia: true 時は必須） */
  readonly explicitMediaConsent?: boolean;
  /** ZIP化まで実行するか（既定 true） */
  readonly createZip?: boolean;
  readonly adapter?: MediaAnalysisAdapter;
}

export interface VerificationBundleReport {
  readonly schemaVersion: typeof VERIFICATION_BUNDLE_SCHEMA_VERSION;
  readonly bundleId: string;
  readonly generatedAtIso: string;
  readonly sessionId: string;
  readonly appVersion: string;
  readonly gitCommitId: string;
  readonly externalUploadAllowed: false;
  readonly originalMediaIncluded: boolean;
  readonly originalMediaConsentConfirmed: boolean;
  readonly deviceInfo: {
    readonly platformOs: string;
    readonly platformVersion: string;
    readonly screenWidth: number;
    readonly screenHeight: number;
    readonly mediaAnalysisBridgeLinked: boolean;
  };
  readonly modelVersions: {
    readonly pipeline: string;
    readonly multimodal: string;
    readonly audioSpectralFallback: string;
    readonly equipmentMill: string;
    readonly equipmentDripper: string;
    readonly visualState: string | null;
    readonly audioEvent: string | null;
  };
  readonly modelProvenance?: {
    readonly visualState: ModelProvenanceRecord | null;
    readonly audioEvent: ModelProvenanceRecord | null;
    readonly bundledModels: BundledModelsStatusReport | null;
  };
  readonly syncInfo?: {
    readonly syncPrecision: string | null;
    readonly videoFirstFramePtsMs: number | null;
    readonly audioRecorded: boolean | null;
    readonly recordingMode: string | null;
    readonly aeLocked: boolean | null;
    readonly syncVerified: boolean | null;
  };
  readonly analysisTiming: {
    readonly status: string;
    readonly durationMs: number | null;
    readonly startedAtIso: string | null;
    readonly completedAtIso: string | null;
  };
  readonly persistenceState: BrewSession['persistenceState'] | null;
  readonly includedFiles: readonly string[];
}

export interface DeviceVerificationPreflightSummary {
  readonly appVersion: string;
  readonly gitCommitId: string;
  readonly nativeMediaBridgeLinked: boolean;
  readonly cameraFormatLabel: string;
  readonly microphoneStatusLabel: string;
  readonly aeLockState: string;
  readonly scaleConnectionState: string;
  readonly aiModelsSummary: string;
  readonly storageStateLabel: string;
  readonly analysisStatusLabel: string;
  readonly analysisDurationLabel: string;
  readonly syncInfoLabel: string;
}

export function buildDeviceVerificationPreflightSummary(params: {
  readonly cameraFormatLabel: string;
  readonly recordAudioEnabled: boolean;
  readonly aeLockState: string;
  readonly scaleConnectionState: string;
  readonly storageBackend: string;
  readonly availableStorageLabel: string;
  readonly equipmentModelReadiness: string;
  readonly bundledModels: BundledModelsStatusReport | null;
  readonly latestSession: BrewSession | null;
}): DeviceVerificationPreflightSummary {
  const latest = params.latestSession;
  const modelsText = params.bundledModels
    ? params.bundledModels.models
        .map(
          m =>
            `${m.modelName.replace('_classifier', '')}:${m.bundled ? (m.compatible ? 'OK' : '不整合') : '未配置'}`,
        )
        .join(' / ')
    : params.equipmentModelReadiness;

  const analysisStatus = latest?.analysisMeta?.status ?? '未実行';
  const analysisDurationMs = latest?.analysisMeta?.durationMs;
  const syncPrecision = latest?.recordingSync?.syncPrecision ?? '未計測';
  const pts = latest?.recordingSync?.videoFirstFramePtsMs;
  const syncVerified = latest?.analysisMeta?.completeness.syncVerified;

  return {
    appVersion: APP_VERSION_LABEL,
    gitCommitId: APP_BUILD_GIT_COMMIT_ID,
    nativeMediaBridgeLinked: isNativeMediaAnalysisBridgeLinked(),
    cameraFormatLabel: params.cameraFormatLabel,
    microphoneStatusLabel: params.recordAudioEnabled
      ? '録音ON（実機マイク権限は撮影開始時に検証）'
      : '録音OFF',
    aeLockState: params.aeLockState,
    scaleConnectionState: params.scaleConnectionState,
    aiModelsSummary: modelsText,
    storageStateLabel: `${params.storageBackend} / 空き ${params.availableStorageLabel}`,
    analysisStatusLabel: latest
      ? `${analysisStatus} (sess:${latest.sessionId.slice(-8)})`
      : '録画セッションなし',
    analysisDurationLabel:
      typeof analysisDurationMs === 'number'
        ? `${analysisDurationMs} ms`
        : '未計測',
    syncInfoLabel: latest
      ? `${syncPrecision} / PTS:${pts ?? '-'}ms / 検証:${syncVerified === true ? 'OK' : syncVerified === false ? '警告' : '未'}`
      : '未計測',
  };
}

export interface VerificationBundleExportResult {
  readonly bundleId: string;
  readonly bundleDirAbsolute: string;
  readonly zipPath: string | null;
  readonly zipSizeBytes: number | null;
  readonly report: VerificationBundleReport;
  readonly warnings: readonly string[];
}

export async function exportSessionVerificationBundle(
  session: BrewSession,
  options?: VerificationBundleExportOptions,
): Promise<VerificationBundleExportResult> {
  const includeMedia = Boolean(options?.includeOriginalMedia);
  const mediaConsent = Boolean(options?.explicitMediaConsent);
  if (includeMedia && !mediaConsent) {
    throw new Error(
      '元動画・音声を検証バンドルへ含める場合は、本人の明示的な同意確認が必要です。',
    );
  }

  const adapter = options?.adapter ?? getMediaAnalysisAdapter();
  const generatedAtIso = new Date().toISOString();
  const safeStamp = generatedAtIso.replace(/[:.]/g, '-').slice(0, 19);
  const bundleId = `verify_${session.sessionId}_${safeStamp}`;
  const rootDir =
    (await adapter.getVerificationBundlesRootDirectory?.()) ??
    '/VerificationBundles';
  const bundleDir = `${rootDir.replace(/\/+$/, '')}/${bundleId}`;

  const [telemetry, observations, analysisJob, bundledModels] = await Promise.all([
    readSessionTelemetryJsonl(session.sessionId).catch(() => []),
    readSessionObservationsJson(session.sessionId).catch(() => null),
    readSessionAnalysisJobJson<Record<string, unknown>>(session.sessionId).catch(
      () => null,
    ),
    adapter.getBundledModelsStatus
      ? adapter.getBundledModelsStatus().catch(() => null)
      : Promise.resolve(null),
  ]);
  const diagnosticLogs = getDiagnosticLogs();

  const includedFiles: string[] = [];
  const warnings: string[] = [];

  const writeRel = async (relName: string, content: string): Promise<void> => {
    if (!adapter.writeTrainingDatasetFile) {
      warnings.push(`ファイル書き出しブリッジ未リンク: ${relName}`);
      return;
    }
    await adapter.writeTrainingDatasetFile(`${bundleDir}/${relName}`, content);
    includedFiles.push(relName);
  };

  await writeRel('session.json', JSON.stringify(session, null, 2));
  await writeRel(
    'telemetry.jsonl',
    telemetry.map(r => JSON.stringify(r)).join('\n') +
      (telemetry.length > 0 ? '\n' : ''),
  );
  await writeRel(
    'observations.json',
    JSON.stringify(observations ?? { status: 'not-generated' }, null, 2),
  );
  await writeRel(
    'events.json',
    JSON.stringify(session.processEvents ?? [], null, 2),
  );
  await writeRel(
    'analysis_job.json',
    JSON.stringify(analysisJob ?? { status: 'not-recorded' }, null, 2),
  );
  await writeRel(
    'diagnostic_logs.json',
    JSON.stringify(diagnosticLogs, null, 2),
  );

  let originalMediaIncluded = false;
  if (includeMedia && mediaConsent && session.video.localPath) {
    if (adapter.copyMediaFileForExport) {
      try {
        await adapter.copyMediaFileForExport(
          session.video.localPath,
          `${bundleDir}/original_video.mp4`,
        );
        includedFiles.push('original_video.mp4');
        originalMediaIncluded = true;
      } catch (err) {
        warnings.push(
          `元動画のコピーに失敗しました: ${err instanceof Error ? err.message : 'unknown'}`,
        );
      }
    } else {
      warnings.push(
        'copyMediaFileForExport ブリッジ未リンクのため元動画は同梱されませんでした。',
      );
    }
  }

  const windowDims = Dimensions.get('window');
  const report: VerificationBundleReport = {
    schemaVersion: VERIFICATION_BUNDLE_SCHEMA_VERSION,
    bundleId,
    generatedAtIso,
    sessionId: session.sessionId,
    appVersion: APP_VERSION_LABEL,
    gitCommitId: APP_BUILD_GIT_COMMIT_ID,
    externalUploadAllowed: false,
    originalMediaIncluded,
    originalMediaConsentConfirmed: includeMedia && mediaConsent,
    deviceInfo: {
      platformOs: Platform.OS,
      platformVersion: String(Platform.Version ?? 'unknown'),
      screenWidth: Math.round(windowDims.width),
      screenHeight: Math.round(windowDims.height),
      mediaAnalysisBridgeLinked: isNativeMediaAnalysisBridgeLinked(),
    },
    modelVersions: {
      pipeline: POST_CAPTURE_ANALYSIS_VERSION,
      multimodal: MULTIMODAL_ENGINE_VERSION,
      audioSpectralFallback: SPECTRAL_AUDIO_HEURISTIC_VERSION,
      equipmentMill: 'mill_classifier.tflite',
      equipmentDripper: 'dripper_classifier.tflite',
      visualState:
        session.analysisMeta?.modelVersions?.visualState ??
        observations?.modelVersions?.visualStateModelVersion ??
        null,
      audioEvent:
        session.analysisMeta?.modelVersions?.audioEvent ??
        observations?.modelVersions?.audioModelVersion ??
        null,
    },
    modelProvenance: {
      visualState:
        (session.analysisMeta?.modelProvenance?.visualState as
          | ModelProvenanceRecord
          | null
          | undefined) ??
        observations?.modelProvenance?.visualState ??
        null,
      audioEvent:
        (session.analysisMeta?.modelProvenance?.audioEvent as
          | ModelProvenanceRecord
          | null
          | undefined) ??
        observations?.modelProvenance?.audioEvent ??
        null,
      bundledModels,
    },
    syncInfo: {
      syncPrecision: session.recordingSync?.syncPrecision ?? null,
      videoFirstFramePtsMs: session.recordingSync?.videoFirstFramePtsMs ?? null,
      audioRecorded: session.recordingSync?.audioRecorded ?? null,
      recordingMode: session.recordingSync?.recordingMode ?? null,
      aeLocked: session.recordingSync?.aeLocked ?? null,
      syncVerified: session.analysisMeta?.completeness.syncVerified ?? null,
    },
    analysisTiming: {
      status: session.analysisMeta?.status ?? 'idle',
      durationMs: session.analysisMeta?.durationMs ?? null,
      startedAtIso: session.analysisMeta?.startedAtIso ?? null,
      completedAtIso: session.analysisMeta?.completedAtIso ?? null,
    },
    persistenceState: session.persistenceState ?? null,
    includedFiles: [...includedFiles, 'bundle_report.json'],
  };

  await writeRel('bundle_report.json', JSON.stringify(report, null, 2));

  let zipPath: string | null = null;
  let zipSizeBytes: number | null = null;
  if (options?.createZip !== false && adapter.createZipArchive) {
    try {
      const zipDest = `${rootDir.replace(/\/+$/, '')}/${bundleId}.zip`;
      const zipRes = await adapter.createZipArchive(bundleDir, zipDest);
      zipPath = zipRes.zipPath;
      zipSizeBytes = zipRes.sizeBytes;
    } catch (err) {
      warnings.push(
        `ZIPアーカイブ作成に失敗しました: ${err instanceof Error ? err.message : 'unknown'}`,
      );
    }
  }

  return {
    bundleId,
    bundleDirAbsolute: bundleDir,
    zipPath,
    zipSizeBytes,
    report,
    warnings,
  };
}

export async function shareVerificationBundleZip(
  zipPath: string,
  bundleId: string,
  adapter?: MediaAnalysisAdapter,
): Promise<{ readonly shared: boolean; readonly filePath: string }> {
  const active = adapter ?? getMediaAnalysisAdapter();
  if (!active.shareLocalFile) {
    throw new Error(
      'OSファイル共有ブリッジ (MediaAnalysisBridge.shareLocalFile) が未リンクです。',
    );
  }
  return active.shareLocalFile(zipPath, `CoffeeVideoMemo Verification ${bundleId}`);
}
