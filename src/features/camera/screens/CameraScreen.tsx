import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  findNodeHandle,
  GestureResponderEvent,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { Camera } from 'react-native-vision-camera';
import {
  BrewSession,
  createBrewSessionFromCapture,
} from '../../../domain/brewSession';
import {
  checkAvailableStorage,
  deleteTempFilesSafe,
  inspectRecordedVideoMetrics,
} from '../../../platform/storageService';
import {
  DEFAULT_APP_SETTINGS,
  PersistedAppSettings,
} from '../../../repositories/appSettingsRepository';
import {
  saveBrewSession,
  saveSessionTelemetryJsonl,
  toRelativeSessionPath,
  updateBrewSession,
} from '../../../repositories/brewSessionRepository';
import { logDiagnostic } from '../../../shared/diagnostics/diagnosticLogger';
import { BottomBrewHud } from '../components/BottomBrewHud';
import { FirstLaunchOnboardingModal } from '../components/FirstLaunchOnboardingModal';
import { MainNavRail, MainNavTab } from '../components/MainNavRail';
import { OptionFlyoutOverlay } from '../components/OptionFlyoutOverlay';
import {
  PlacementGuideOverlay,
  ZoneRecognitionBadgeStatus,
} from '../components/PlacementGuideOverlay';
import { TopStatusHud } from '../components/TopStatusHud';
import {
  BREW_THEME,
  CameraFlyoutType,
  CaptureWorkflowMode,
  RECORDING_TIMER_INTERVAL_MS,
  TARGET_FPS,
} from '../constants';
import { useCameraConfig } from '../hooks/useCameraConfig';
import { useExposureLock } from '../hooks/useExposureLock';
import {
  useTimemoreScale,
  UseTimemoreScaleResult,
} from '../hooks/useTimemoreScale';
import {
  BeanOcrSessionResult,
  captureMultiFrameAndRecognizeBeanInfo,
} from '../services/beanOcrService';
import {
  checkPatternAEquipmentModels,
  createInitialEquipmentSnapshot,
  EquipmentInferenceSnapshot,
  hasNativeEquipmentStatusBridge,
  runPatternAEquipmentInference,
} from '../services/equipmentInferenceService';
import { resetExposureLockAdapter } from '../services/exposureLockService';
import {
  calculateElapsedMs,
  cancelRecordingSession,
  cleanupTemporaryVideoAfterPersist,
  createNativePhotoLibraryPersistenceAdapter,
  generateSessionThumbnail,
  getMonotonicTimeMs,
  persistRecordedVideo,
  setVideoPersistenceAdapter,
  startRecordingSession,
  stopRecordingSession,
} from '../services/recordingService';
import type { RecordedVideoInfo, RecordingStatus } from '../types';

export interface CameraDiagnosticsSummary {
  readonly formatLabel: string;
  readonly aeLockState: string;
  readonly exposureEv: number;
  readonly audioRecordingEnabled: boolean;
  readonly scaleConnectionState: string;
  readonly scaleDiagnosticMessage: string;
  readonly equipmentModelReadiness: string;
}

export interface CameraScreenProps {
  activeNavTab?: MainNavTab;
  onNavigateTab?: (tab: MainNavTab) => void;
  onSessionSaved?: (session: BrewSession) => void;
  onDiagnosticsChange?: (summary: CameraDiagnosticsSummary) => void;
  /** AppShell で上位管理された持続 BLE スケールコントローラ */
  externalScale?: UseTimemoreScaleResult;
  /** 永続化済みアプリ設定 */
  appSettings?: PersistedAppSettings;
  settingsLoaded?: boolean;
  onUpdateSettings?: (
    patch: Partial<
      Omit<PersistedAppSettings, 'schemaVersion' | 'updatedAtIso'>
    >,
  ) => void;
}

interface FocusIndicatorPoint {
  readonly x: number;
  readonly y: number;
}

export function CameraScreen({
  activeNavTab: controlledNavTab,
  onNavigateTab,
  onSessionSaved,
  onDiagnosticsChange,
  externalScale,
  appSettings = DEFAULT_APP_SETTINGS,
  settingsLoaded = true,
  onUpdateSettings,
}: CameraScreenProps = {}): React.JSX.Element {
  const cameraRef = useRef<Camera>(null);
  const recordingStartMonotonicRef = useRef<number | null>(null);
  const timerIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const focusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [internalNavTab, setInternalNavTab] = useState<MainNavTab>('camera');
  const activeNavTab = controlledNavTab ?? internalNavTab;
  const [activeFlyout, setActiveFlyout] = useState<CameraFlyoutType>(null);

  // ローカルフォールバック状態（AppShell 経由時は永続化 appSettings と完全同期）
  const [localCaptureMode, setLocalCaptureMode] = useState<CaptureWorkflowMode>(
    appSettings.captureMode,
  );
  const [localShowGuide, setLocalShowGuide] = useState<boolean>(
    appSettings.showPlacementGuide,
  );
  const [localAudioEnabled, setLocalAudioEnabled] = useState<boolean>(
    appSettings.audioRecordingEnabled,
  );
  const [localAeLockBeforeRec, setLocalAeLockBeforeRec] = useState<boolean>(
    appSettings.aeLockBeforeRecording,
  );
  const [localExposureEv, setLocalExposureEv] = useState<number>(
    appSettings.preferredExposureEv,
  );
  const [localOnboardingDone, setLocalOnboardingDone] = useState<boolean>(
    appSettings.onboardingCompleted,
  );
  const [zoom, setZoom] = useState<number>(1);
  const [focusPoint, setFocusPoint] = useState<FocusIndicatorPoint | null>(
    null,
  );

  useEffect(() => {
    setLocalCaptureMode(appSettings.captureMode);
    setLocalShowGuide(appSettings.showPlacementGuide);
    setLocalAudioEnabled(appSettings.audioRecordingEnabled);
    setLocalAeLockBeforeRec(appSettings.aeLockBeforeRecording);
    setLocalExposureEv(appSettings.preferredExposureEv);
    setLocalOnboardingDone(appSettings.onboardingCompleted);
  }, [
    appSettings.captureMode,
    appSettings.showPlacementGuide,
    appSettings.audioRecordingEnabled,
    appSettings.aeLockBeforeRecording,
    appSettings.preferredExposureEv,
    appSettings.onboardingCompleted,
  ]);

  const captureMode = onUpdateSettings
    ? appSettings.captureMode
    : localCaptureMode;
  const showPlacementGuide = onUpdateSettings
    ? appSettings.showPlacementGuide
    : localShowGuide;
  const audioRecordingEnabled = onUpdateSettings
    ? appSettings.audioRecordingEnabled
    : localAudioEnabled;
  const aeLockBeforeRecording = onUpdateSettings
    ? appSettings.aeLockBeforeRecording
    : localAeLockBeforeRec;
  const exposureEv = onUpdateSettings
    ? appSettings.preferredExposureEv
    : localExposureEv;
  const onboardingCompleted = onUpdateSettings
    ? appSettings.onboardingCompleted
    : localOnboardingDone;

  const commitSetting = useCallback(
    (
      patch: Partial<
        Omit<PersistedAppSettings, 'schemaVersion' | 'updatedAtIso'>
      >,
    ) => {
      if (patch.captureMode !== undefined) {
        setLocalCaptureMode(patch.captureMode);
      }
      if (patch.showPlacementGuide !== undefined) {
        setLocalShowGuide(patch.showPlacementGuide);
      }
      if (patch.audioRecordingEnabled !== undefined) {
        setLocalAudioEnabled(patch.audioRecordingEnabled);
      }
      if (patch.aeLockBeforeRecording !== undefined) {
        setLocalAeLockBeforeRec(patch.aeLockBeforeRecording);
      }
      if (patch.preferredExposureEv !== undefined) {
        setLocalExposureEv(patch.preferredExposureEv);
      }
      if (patch.onboardingCompleted !== undefined) {
        setLocalOnboardingDone(patch.onboardingCompleted);
      }
      onUpdateSettings?.(patch);
    },
    [onUpdateSettings],
  );

  // 録画・タイムコード状態
  const [recordingStatus, setRecordingStatus] =
    useState<RecordingStatus>('idle');
  const [elapsedMs, setElapsedMs] = useState<number>(0);
  const [lastRecordedVideo, setLastRecordedVideo] =
    useState<RecordedVideoInfo | null>(null);
  const [recordingError, setRecordingError] = useState<string | null>(null);
  const [measuredFpsNotice, setMeasuredFpsNotice] = useState<string | null>(
    null,
  );

  // Silent AI 認識状態（裏側で保持し、撮影後データへ反映）
  const [beanOcrResult, setBeanOcrResult] =
    useState<BeanOcrSessionResult | null>(null);
  const [equipmentSnapshot, setEquipmentSnapshot] =
    useState<EquipmentInferenceSnapshot>(() =>
      createInitialEquipmentSnapshot(),
    );

  const beanOcrResultRef = useRef<BeanOcrSessionResult | null>(beanOcrResult);
  beanOcrResultRef.current = beanOcrResult;

  const equipmentSnapshotRef =
    useRef<EquipmentInferenceSnapshot>(equipmentSnapshot);
  equipmentSnapshotRef.current = equipmentSnapshot;

  const recordingStatusRef = useRef<RecordingStatus>(recordingStatus);
  recordingStatusRef.current = recordingStatus;

  const handleSelectNavTab = useCallback(
    (tab: MainNavTab) => {
      const recState = recordingStatusRef.current;
      if (
        tab !== 'camera' &&
        (recState === 'recording' ||
          recState === 'starting' ||
          recState === 'stopping')
      ) {
        Alert.alert(
          '録画中は画面移動できません',
          '進行中の30fps録画を保護するため、録画を停止してから別タブへ移動してください。',
        );
        return;
      }
      if (onNavigateTab) {
        onNavigateTab(tab);
      } else {
        setInternalNavTab(tab);
      }
    },
    [onNavigateTab],
  );

  useEffect(() => {
    let isMounted = true;
    resetExposureLockAdapter(() => {
      try {
        const cam = cameraRef.current as unknown as { handle?: number } | null;
        if (cam && typeof cam.handle === 'number') {
          return cam.handle;
        }
        return findNodeHandle(cameraRef.current) ?? null;
      } catch {
        return null;
      }
    });
    setVideoPersistenceAdapter(createNativePhotoLibraryPersistenceAdapter());
    if (hasNativeEquipmentStatusBridge()) {
      checkPatternAEquipmentModels()
        .then(snapshot => {
          if (isMounted) {
            setEquipmentSnapshot(snapshot);
          }
        })
        .catch(() => {
          // モデル未配置・初期化前エラーは snapshot 内で扱う
        });
    }
    return () => {
      isMounted = false;
      resetExposureLockAdapter();
      setVideoPersistenceAdapter(null);
      if (focusTimerRef.current) {
        clearTimeout(focusTimerRef.current);
      }
    };
  }, []);

  const {
    device,
    selectedFormat,
    targetFps,
    hasCameraPermission,
    hasMicrophonePermission,
    isCameraActive,
    isInitialized,
    status,
    statusMessage,
    blockingReason,
    canRecord30Fps,
    requestPermissions,
    onCameraInitialized,
    onCameraError,
    retryCamera,
  } = useCameraConfig('back');

  const {
    state: aeLockState,
    errorMessage: aeErrorMessage,
    lock: lockAe,
    unlock: unlockAe,
    invalidateSession: invalidateAeSession,
  } = useExposureLock({
    isSessionActive: isCameraActive && isInitialized,
    deviceId: device?.id,
  });

  // 外部共有コントローラが無い場合（単体マウント時）のみローカルフックを使用
  const localScale = useTimemoreScale({ enabled: !externalScale });
  const scale = externalScale ?? localScale;
  const {
    connectionState: scaleConnectionState,
    deviceName: scaleDeviceName,
    diagnosticMessage: scaleDiagnosticMessage,
    uiSnapshot: scaleSnapshot,
    tare: tareScale,
    handleExtractionCardPress,
    beginRecordingSync,
    finishRecordingSync,
  } = scale;

  // 実デバイスの範囲内にクランプした露出補正値（-2.0 〜 +2.0）
  const clampedExposure = useMemo(() => {
    if (!device) {
      return exposureEv;
    }
    const min = typeof device.minExposure === 'number' ? device.minExposure : -2;
    const max = typeof device.maxExposure === 'number' ? device.maxExposure : 2;
    return Math.max(min, Math.min(max, exposureEv));
  }, [device, exposureEv]);

  const maxSupportedZoom = useMemo(() => {
    if (!device || typeof device.maxZoom !== 'number') {
      return 2;
    }
    return Math.max(1, Math.min(4, device.maxZoom));
  }, [device]);

  const clampedZoom = useMemo(() => {
    const min =
      device && typeof device.minZoom === 'number' ? device.minZoom : 1;
    return Math.max(min, Math.min(maxSupportedZoom, zoom));
  }, [device, maxSupportedZoom, zoom]);

  const clearElapsedTimer = useCallback(() => {
    if (timerIntervalRef.current !== null) {
      clearInterval(timerIntervalRef.current);
      timerIntervalRef.current = null;
    }
  }, []);

  const startElapsedTimer = useCallback(
    (startMonotonicMs: number) => {
      clearElapsedTimer();
      recordingStartMonotonicRef.current = startMonotonicMs;
      setElapsedMs(0);

      timerIntervalRef.current = setInterval(() => {
        if (recordingStartMonotonicRef.current !== null) {
          setElapsedMs(
            calculateElapsedMs(
              recordingStartMonotonicRef.current,
              getMonotonicTimeMs(),
            ),
          );
        }
      }, RECORDING_TIMER_INTERVAL_MS);
    },
    [clearElapsedTimer],
  );

  // カメラ非アクティブ化（バックグラウンド移行・権限喪失・デバイス切断）時の安全な停止処理
  useEffect(() => {
    if (!isCameraActive) {
      clearElapsedTimer();
      invalidateAeSession();

      const currentRecStatus = recordingStatusRef.current;
      if (
        currentRecStatus === 'recording' ||
        currentRecStatus === 'starting'
      ) {
        recordingStartMonotonicRef.current = null;
        finishRecordingSync();
        setRecordingStatus('error');
        setRecordingError(
          'カメラが非アクティブ化されたため、進行中の録画を安全に中断しました。',
        );
        cancelRecordingSession(cameraRef.current).catch(() => {});
      }
    }
  }, [
    isCameraActive,
    clearElapsedTimer,
    invalidateAeSession,
    finishRecordingSync,
  ]);

  useEffect(() => {
    return () => {
      clearElapsedTimer();
    };
  }, [clearElapsedTimer]);

  const handleToggleFlyout = useCallback(
    (flyout: Exclude<CameraFlyoutType, null>) => {
      handleSelectNavTab('camera');
      setActiveFlyout(prev => (prev === flyout ? null : flyout));
    },
    [handleSelectNavTab],
  );

  const handleSelectAutoBrightness = useCallback(async () => {
    if (aeLockState === 'locked') {
      await unlockAe();
    }
  }, [aeLockState, unlockAe]);

  const handleSelectLockBrightness = useCallback(async () => {
    if (aeLockState !== 'locked') {
      await lockAe();
    }
  }, [aeLockState, lockAe]);

  // タップフォーカス（実デバイスの focus API へ直結）
  const handleViewfinderTap = useCallback(
    (event: GestureResponderEvent) => {
      if (activeFlyout) {
        setActiveFlyout(null);
        return;
      }
      const cam = cameraRef.current as unknown as {
        focus?: (point: { x: number; y: number }) => Promise<void>;
      } | null;
      if (!cam || typeof cam.focus !== 'function' || !device?.supportsFocus) {
        return;
      }
      const { locationX, locationY } = event.nativeEvent;
      setFocusPoint({ x: locationX, y: locationY });
      if (focusTimerRef.current) {
        clearTimeout(focusTimerRef.current);
      }
      focusTimerRef.current = setTimeout(() => {
        setFocusPoint(null);
      }, 900);

      cam.focus({ x: locationX, y: locationY }).catch(() => {
        // フォーカス一時エラー時はプレビューを妨げない
      });
    },
    [activeFlyout, device?.supportsFocus],
  );

  // 待機時（録画前）に豆袋OCR + 器具TFLite推論を実行（録画中のフレーム落ち競合を避ける）
  const handleTriggerBeanScan = useCallback(async () => {
    if (
      recordingStatusRef.current === 'recording' ||
      recordingStatusRef.current === 'starting'
    ) {
      return;
    }
    const cam = cameraRef.current as unknown as {
      takePhoto?: (options?: Record<string, unknown>) => Promise<{
        path: string;
        width?: number;
        height?: number;
      }>;
    } | null;

    if (!cam || typeof cam.takePhoto !== 'function') {
      return;
    }

    setBeanOcrResult({
      state: 'scanning',
      engine: null,
      photoPath: null,
      rawLines: [],
      matchOutput: null,
      frameCount: 0,
      needsManualConfirmation: false,
      errorMessage: null,
    });

    const result = await captureMultiFrameAndRecognizeBeanInfo(cam, {
      frameCount: 3,
      intervalMs: 240,
    });
    setBeanOcrResult(result);

    try {
      if (result.photoPath) {
        const equipResult = await runPatternAEquipmentInference(
          result.photoPath,
        );
        setEquipmentSnapshot(equipResult);
      }
    } catch (err) {
      logDiagnostic({
        category: 'ocr',
        level: 'warn',
        code: 'equipment/scan-failed',
        message:
          err instanceof Error ? err.message : '器具スキャンに失敗しました。',
      });
    } finally {
      const tempPaths = [
        ...(result.capturedPhotoPaths ?? []),
        result.photoPath,
      ];
      deleteTempFilesSafe(tempPaths).catch(() => {});
    }
  }, []);

  const executeStartRecording = useCallback(async () => {
    setRecordingError(null);
    setMeasuredFpsNotice(null);
    setRecordingStatus('starting');
    setActiveFlyout(null);

    try {
      const storageCheck = await checkAvailableStorage();
      if (storageCheck.status === 'insufficient') {
        setRecordingStatus('error');
        setRecordingError(storageCheck.message);
        return;
      }
      if (storageCheck.status === 'low-warning') {
        setMeasuredFpsNotice(storageCheck.message);
      }

      let effectiveAeState = aeLockState;
      if (
        aeLockBeforeRecording &&
        (aeLockState === 'unlocked' || aeLockState === 'error')
      ) {
        const lockedOk = await lockAe();
        if (lockedOk) {
          effectiveAeState = 'locked';
        }
      }

      const willRecordAudio = audioRecordingEnabled && hasMicrophonePermission;
      const audioUnavailableReason = !hasMicrophonePermission
        ? 'microphone-permission-denied'
        : !audioRecordingEnabled
          ? 'user-disabled-audio'
          : null;

      const recButtonPressedMonotonicMs = getMonotonicTimeMs();
      const { startedAtMonotonicMs, resolvedRecordingMode } =
        startRecordingSession({
          recorder: cameraRef.current,
          aeLockState: effectiveAeState,
          requireAeLockForAutoDetection: false,
          recordingMode:
            effectiveAeState === 'locked'
              ? 'auto-vision-ae-locked'
              : 'standard-manual',
          audioRecorded: willRecordAudio,
          audioUnavailableReason,
          callbacks: {
            onFinished: info => {
              clearElapsedTimer();
              recordingStartMonotonicRef.current = null;
              setElapsedMs(info.measuredDurationMs);
              const syncOutput = finishRecordingSync();
              const scaleTelemetryLog = syncOutput.scaleLog;
              const enrichedInfo: RecordedVideoInfo = {
                ...info,
                scaleTelemetryLog,
              };
              setLastRecordedVideo(enrichedInfo);
              setRecordingStatus('completed');
              setRecordingError(null);

              const latestOcr = beanOcrResultRef.current;
              const bestMatch = latestOcr?.matchOutput?.bestMatch ?? null;
              const ocrCandidates = (
                latestOcr?.matchOutput?.candidates ?? []
              ).map(c => ({
                catalogId: c.bean.id,
                displaySummary: c.bean.displaySummary,
                confidence: c.confidence,
              }));
              const latestEquip = equipmentSnapshotRef.current;

              const draftSession = createBrewSessionFromCapture({
                recordedAtEpochMs: info.startedAtEpochMs,
                videoPath: info.path,
                storageStatus: info.storageStatus,
                width: info.width,
                height: info.height,
                fps: info.requestedFps,
                durationMs: info.measuredDurationMs,
                matchedBean: bestMatch?.bean ?? null,
                ocrConfidence: bestMatch?.confidence ?? null,
                ocrCandidates,
                rawOcrLines: latestOcr?.rawLines ?? [],
                millName: latestEquip.resolvedMillName,
                millConfidence: latestEquip.millConfidence,
                dripperName: latestEquip.resolvedDripperName,
                dripperShape: latestEquip.resolvedDripperShape,
                dripperConfidence: latestEquip.dripperConfidence,
                scaleConnected: scaleConnectionState === 'connected',
                scaleDeviceModel:
                  scaleDeviceName ?? scaleTelemetryLog.deviceModel,
                scaleSamples: scaleTelemetryLog.samples,
                pourIntervals: syncOutput.pourIntervals,
                rinsePours: syncOutput.rinsePours,
                immersions: syncOutput.immersions,
                dataGaps: syncOutput.dataGaps,
                tareCount: syncOutput.tareCount,
                brewStartOffsetMs: syncOutput.brewStartOffsetMs,
                brewEndOffsetMs: syncOutput.brewEndOffsetMs,
                targetDoseGrams: appSettings.targetDoseGrams,
                targetWaterGrams: appSettings.targetWaterGrams,
                targetWaterTempC: appSettings.targetWaterTempC,
                recordingSync: {
                  recButtonPressedMonotonicMs,
                  nativeRecordingStartedMonotonicMs: startedAtMonotonicMs,
                  videoFirstFramePtsMs: null,
                  syncPrecision: 'js_button_fallback',
                  recordingMode: resolvedRecordingMode,
                  aeLocked: effectiveAeState === 'locked',
                  audioRecorded: info.audioRecorded ?? willRecordAudio,
                  audioUnavailableReason: info.audioUnavailableReason ?? null,
                },
              });

              saveBrewSession(draftSession)
                .then(res => {
                  onSessionSaved?.(res.session);
                  if (scaleTelemetryLog.telemetryRecords?.length) {
                    saveSessionTelemetryJsonl(
                      draftSession.sessionId,
                      scaleTelemetryLog.telemetryRecords,
                    ).catch(err => {
                      logDiagnostic({
                        category: 'session',
                        level: 'warn',
                        code: 'session/telemetry-save-failed',
                        message:
                          err instanceof Error
                            ? err.message
                            : 'telemetry.jsonl 保存失敗',
                      });
                    });
                  }
                })
                .catch(err => {
                  const message =
                    err instanceof Error
                      ? err.message
                      : 'session.json 保存に失敗しました。';
                  setRecordingError(message);
                  logDiagnostic({
                    category: 'session',
                    level: 'error',
                    code: 'session/save-failed',
                    message,
                  });
                });

              const thumbAnchorMs =
                syncOutput.brewStartOffsetMs !== null
                  ? Math.min(1500, Math.max(200, syncOutput.brewStartOffsetMs))
                  : 500;
              const thumbPromise = generateSessionThumbnail(
                info.path,
                draftSession.sessionId,
                thumbAnchorMs,
              );
              const metricsPromise = inspectRecordedVideoMetrics(info.path);

              Promise.allSettled([
                persistRecordedVideo(enrichedInfo),
                thumbPromise,
                metricsPromise,
              ])
                .then(([persistRes, thumbRes, metricsRes]) => {
                  const persistedInfo =
                    persistRes.status === 'fulfilled'
                      ? persistRes.value
                      : enrichedInfo;
                  const thumbnailPath =
                    thumbRes.status === 'fulfilled' ? thumbRes.value : null;
                  const thumbnailRelativePath = toRelativeSessionPath(
                    thumbnailPath,
                    draftSession.sessionId,
                  );
                  const videoMetrics =
                    metricsRes.status === 'fulfilled' ? metricsRes.value : null;

                  if (videoMetrics?.hasFrameDropWarning) {
                    setMeasuredFpsNotice(
                      `実測 ${videoMetrics.nominalFps.toFixed(1)}fps (低下)`,
                    );
                  }

                  if (persistRes.status === 'fulfilled') {
                    setLastRecordedVideo({
                      ...persistedInfo,
                      scaleTelemetryLog,
                    });
                    if (info.path !== persistedInfo.path) {
                      cleanupTemporaryVideoAfterPersist(info.path).catch(
                        () => {},
                      );
                    }
                  } else {
                    const err = persistRes.reason;
                    const message =
                      err instanceof Error
                        ? err.message
                        : '写真フォルダへの保存に失敗しました（一時ファイルのみ保持）。';
                    setRecordingError(message);
                    logDiagnostic({
                      category: 'storage',
                      level: 'error',
                      code: 'storage/photo-library-save-failed',
                      message,
                    });
                  }

                  const effectiveWidth =
                    videoMetrics && videoMetrics.width > 0
                      ? videoMetrics.width
                      : draftSession.video.width;
                  const effectiveHeight =
                    videoMetrics && videoMetrics.height > 0
                      ? videoMetrics.height
                      : draftSession.video.height;
                  const effectiveDurationMs =
                    videoMetrics && videoMetrics.durationMs > 0
                      ? videoMetrics.durationMs
                      : draftSession.video.durationMs;

                  const finalizedSession: BrewSession = {
                    ...draftSession,
                    video: {
                      ...draftSession.video,
                      localPath: persistedInfo.path,
                      storageStatus: persistedInfo.storageStatus,
                      thumbnailPath,
                      thumbnailRelativePath,
                      width: effectiveWidth,
                      height: effectiveHeight,
                      durationMs: effectiveDurationMs,
                      measuredAvgFps: videoMetrics?.nominalFps ?? null,
                      hasFrameDropWarning:
                        videoMetrics?.hasFrameDropWarning ?? false,
                    },
                    timing: {
                      ...draftSession.timing,
                      recordingDurationMs: effectiveDurationMs,
                    },
                    persistenceState: {
                      video:
                        persistRes.status === 'fulfilled'
                          ? 'persisted'
                          : 'failed',
                      metadata: 'saved',
                      telemetry: 'flushed',
                    },
                  };
                  updateBrewSession(finalizedSession)
                    .then(saved => {
                      onSessionSaved?.(saved);
                    })
                    .catch(err => {
                      logDiagnostic({
                        category: 'session',
                        level: 'error',
                        code: 'session/finalize-save-failed',
                        message:
                          err instanceof Error
                            ? err.message
                            : 'セッション最終更新の保存に失敗しました。',
                      });
                    });
                })
                .catch(err => {
                  logDiagnostic({
                    category: 'storage',
                    level: 'error',
                    code: 'storage/finalize-pipeline-error',
                    message:
                      err instanceof Error
                        ? err.message
                        : '録画後処理パイプラインでエラーが発生しました。',
                  });
                });
            },
            onError: error => {
              clearElapsedTimer();
              recordingStartMonotonicRef.current = null;
              finishRecordingSync();
              setRecordingStatus('error');
              setRecordingError(`[${error.code}] ${error.message}`);
              logDiagnostic({
                category: 'camera',
                level: 'error',
                code: error.code,
                message: error.message,
              });
            },
          },
        });

      setRecordingStatus('recording');
      startElapsedTimer(startedAtMonotonicMs);
      beginRecordingSync(startedAtMonotonicMs, Date.now());
    } catch (err) {
      clearElapsedTimer();
      recordingStartMonotonicRef.current = null;
      const message =
        err instanceof Error ? err.message : '録画の開始に失敗しました。';
      setRecordingStatus('error');
      setRecordingError(message);
      logDiagnostic({
        category: 'camera',
        level: 'error',
        code: 'camera/start-recording-failed',
        message,
      });
    }
  }, [
    aeLockState,
    aeLockBeforeRecording,
    lockAe,
    audioRecordingEnabled,
    hasMicrophonePermission,
    clearElapsedTimer,
    startElapsedTimer,
    beginRecordingSync,
    finishRecordingSync,
    scaleConnectionState,
    scaleDeviceName,
    appSettings.targetDoseGrams,
    appSettings.targetWaterGrams,
    appSettings.targetWaterTempC,
    onSessionSaved,
  ]);

  const handleToggleRecording = useCallback(async () => {
    const currentStatus = recordingStatusRef.current;

    if (currentStatus === 'stopping') {
      return;
    }

    if (currentStatus === 'recording' || currentStatus === 'starting') {
      setRecordingStatus('stopping');
      clearElapsedTimer();
      try {
        await stopRecordingSession(cameraRef.current);
      } catch (err) {
        const message =
          err instanceof Error ? err.message : '録画停止に失敗しました。';
        setRecordingStatus('error');
        setRecordingError(message);
        logDiagnostic({
          category: 'camera',
          level: 'error',
          code: 'camera/stop-recording-failed',
          message,
        });
      }
      return;
    }

    if (!canRecord30Fps || !selectedFormat) {
      setRecordingStatus('error');
      setRecordingError(
        blockingReason ?? '30fps録画の開始条件を満たしていません。',
      );
      return;
    }

    if (
      scaleConnectionState === 'connected' &&
      Math.abs(scaleSnapshot.weightGrams) > 0.5
    ) {
      Alert.alert(
        'スケールが 0.0g ではありません',
        `現在の表示は ${scaleSnapshot.weightGrams.toFixed(1)} g です。ゼロリセット（Tare）してから録画を開始しますか？`,
        [
          { text: 'キャンセル', style: 'cancel' },
          {
            text: 'このまま録画開始',
            onPress: () => {
              executeStartRecording().catch(() => {});
            },
          },
          {
            text: 'Tare (0.0g) して録画',
            onPress: () => {
              tareScale()
                .catch(() => {})
                .finally(() => {
                  executeStartRecording().catch(() => {});
                });
            },
          },
        ],
      );
      return;
    }

    await executeStartRecording();
  }, [
    canRecord30Fps,
    selectedFormat,
    blockingReason,
    clearElapsedTimer,
    scaleConnectionState,
    scaleSnapshot.weightGrams,
    tareScale,
    executeStartRecording,
  ]);

  // SETTINGS（開発者モード）向けに現在のカメラ・BLE診断情報を同期
  useEffect(() => {
    onDiagnosticsChange?.({
      formatLabel: selectedFormat
        ? `${selectedFormat.videoWidth}x${selectedFormat.videoHeight} @ ${TARGET_FPS}fps固定`
        : '未選択 / 初期化中',
      aeLockState,
      exposureEv: clampedExposure,
      audioRecordingEnabled: audioRecordingEnabled && hasMicrophonePermission,
      scaleConnectionState,
      scaleDiagnosticMessage,
      equipmentModelReadiness: equipmentSnapshot.diagnosticMessage,
    });
  }, [
    onDiagnosticsChange,
    selectedFormat,
    aeLockState,
    clampedExposure,
    audioRecordingEnabled,
    hasMicrophonePermission,
    scaleConnectionState,
    scaleDiagnosticMessage,
    equipmentSnapshot.diagnosticMessage,
  ]);

  const beansZoneStatus: ZoneRecognitionBadgeStatus =
    beanOcrResult?.state === 'scanning'
      ? 'detecting'
      : beanOcrResult?.state === 'matched'
        ? beanOcrResult.needsManualConfirmation
          ? 'uncertain'
          : 'recognized'
        : beanOcrResult?.state === 'unmatched'
          ? 'uncertain'
          : 'unrecognized';
  const millZoneStatus: ZoneRecognitionBadgeStatus =
    equipmentSnapshot.resolvedMillName !== null ? 'recognized' : 'unrecognized';
  const dripperZoneStatus: ZoneRecognitionBadgeStatus =
    equipmentSnapshot.resolvedDripperName !== null
      ? 'recognized'
      : 'unrecognized';

  const isRecording =
    recordingStatus === 'recording' || recordingStatus === 'starting';
  const isStopping = recordingStatus === 'stopping';
  const canOperateAeLock =
    canRecord30Fps &&
    !isRecording &&
    !isStopping &&
    (aeLockState === 'unlocked' ||
      aeLockState === 'locked' ||
      aeLockState === 'error');

  return (
    <View style={styles.appRoot}>
      {/* ミニマル上部 HUD（経過時間・実測重量/流速・実解像度/30fps・AE状態のみ） */}
      <TopStatusHud
        elapsedMs={elapsedMs}
        isRecording={isRecording}
        aeLockState={aeLockState}
        exposureEv={clampedExposure}
        audioEnabled={audioRecordingEnabled}
        hasMicrophonePermission={hasMicrophonePermission}
        videoWidth={selectedFormat?.videoWidth}
        videoHeight={selectedFormat?.videoHeight}
        scaleConnectionState={scaleConnectionState}
        scaleSnapshot={scaleSnapshot}
        onPressScaleBadge={handleExtractionCardPress}
        onPressExposureBadge={() => handleToggleFlyout('exposure')}
      />

      {/* MAIN WORKSPACE: 左シングルレール + フル幅 16:9 ビューファインダー（Video First） */}
      <View style={styles.workspace}>
        <MainNavRail
          activeTab={activeNavTab}
          captureMode={captureMode}
          activeFlyout={activeFlyout}
          aeLockState={aeLockState}
          exposureEv={clampedExposure}
          isRecording={isRecording}
          isStopping={isStopping}
          canRecord={canRecord30Fps && targetFps === TARGET_FPS}
          onSelectTab={handleSelectNavTab}
          onToggleFlyout={handleToggleFlyout}
          onToggleRecording={handleToggleRecording}
        />

        {/* 全幅カメラビューファインダー（右インスペクター・偽モニター撤去で映像最大化） */}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="カメラプレビュー（タップでフォーカス）"
          style={styles.viewfinderStage}
          onPress={handleViewfinderTap}>
          {hasCameraPermission && device && selectedFormat ? (
            <Camera
              ref={cameraRef}
              style={StyleSheet.absoluteFill}
              device={device}
              format={selectedFormat}
              fps={TARGET_FPS}
              exposure={clampedExposure}
              zoom={clampedZoom}
              outputOrientation="device"
              lowLightBoost={false}
              videoHdr={false}
              isActive={isCameraActive}
              photo={true}
              video={true}
              audio={audioRecordingEnabled && hasMicrophonePermission}
              onInitialized={onCameraInitialized}
              onStarted={onCameraInitialized}
              onPreviewStarted={onCameraInitialized}
              onError={onCameraError}
            />
          ) : (
            <View style={styles.viewfinderFallback}>
              <Text style={styles.fallbackTitle}>{statusMessage}</Text>
              {blockingReason ? (
                <Text style={styles.fallbackBody}>{blockingReason}</Text>
              ) : null}
            </View>
          )}

          {/* タップフォーカスリング */}
          {focusPoint ? (
            <View
              pointerEvents="none"
              style={[
                styles.focusRing,
                {
                  left: focusPoint.x - 28,
                  top: focusPoint.y - 28,
                },
              ]}
            />
          ) : null}

          {/* 3領域細いコーナーガイド（録画中は自動非表示・OCR/TFLite と完全同一座標） */}
          <PlacementGuideOverlay
            visible={showPlacementGuide}
            captureMode={captureMode}
            isRecording={isRecording}
            millStatus={millZoneStatus}
            dripperStatus={dripperZoneStatus}
            beansStatus={beansZoneStatus}
          />

          {/* 実動作設定フライアウト */}
          <OptionFlyoutOverlay
            activeFlyout={activeFlyout}
            captureMode={captureMode}
            showPlacementGuide={showPlacementGuide}
            audioRecordingEnabled={audioRecordingEnabled}
            hasMicrophonePermission={hasMicrophonePermission}
            aeLockState={aeLockState}
            aeLockBeforeRecording={aeLockBeforeRecording}
            exposureEv={clampedExposure}
            zoom={clampedZoom}
            maxZoom={maxSupportedZoom}
            canOperateAeLock={canOperateAeLock}
            onSelectCaptureMode={mode => commitSetting({ captureMode: mode })}
            onTogglePlacementGuide={() =>
              commitSetting({ showPlacementGuide: !showPlacementGuide })
            }
            onToggleAudioRecording={() =>
              commitSetting({
                audioRecordingEnabled: !audioRecordingEnabled,
              })
            }
            onToggleAeLockBeforeRecording={() =>
              commitSetting({
                aeLockBeforeRecording: !aeLockBeforeRecording,
              })
            }
            onSelectAutoBrightness={handleSelectAutoBrightness}
            onSelectLockBrightness={handleSelectLockBrightness}
            onSelectExposureEv={ev =>
              commitSetting({ preferredExposureEv: ev })
            }
            onSelectZoom={z => setZoom(z)}
            onRequestPermissions={requestPermissions}
            onClose={() => setActiveFlyout(null)}
          />

          {/* ミニマル下部ストリップ（エラー時または待機時のみ控えめに表示） */}
          <BottomBrewHud
            cameraStatus={status}
            blockingReason={blockingReason}
            recordingError={recordingError}
            aeErrorMessage={aeErrorMessage}
            measuredFpsNotice={measuredFpsNotice}
            isRecording={isRecording}
            beanOcrResult={beanOcrResult}
            lastRecordedVideo={lastRecordedVideo}
            onTriggerBeanScan={handleTriggerBeanScan}
            onOpenLibrary={() => handleSelectNavTab('library')}
            onRequestPermissions={requestPermissions}
            onRetryCamera={retryCamera}
          />
        </Pressable>
      </View>

      {/* 初回起動時のみの簡潔なオンボーディング（完了後は永続化され通常起動は即カメラ） */}
      <FirstLaunchOnboardingModal
        visible={settingsLoaded && !onboardingCompleted}
        hasCameraPermission={hasCameraPermission}
        hasMicrophonePermission={hasMicrophonePermission}
        onRequestPermissions={requestPermissions}
        onComplete={() => commitSetting({ onboardingCompleted: true })}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  appRoot: {
    flex: 1,
    flexDirection: 'column',
    backgroundColor: BREW_THEME.ink,
  },
  workspace: {
    flex: 1,
    flexDirection: 'row',
    minHeight: 0,
  },
  viewfinderStage: {
    flex: 1,
    minWidth: 0,
    backgroundColor: '#0C0B0A',
    overflow: 'hidden',
    position: 'relative',
  },
  viewfinderFallback: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 28,
    gap: 8,
  },
  fallbackTitle: {
    color: BREW_THEME.ivory,
    fontSize: 15,
    fontWeight: '800',
    textAlign: 'center',
  },
  fallbackBody: {
    color: BREW_THEME.oatmeal,
    fontSize: 12,
    lineHeight: 18,
    textAlign: 'center',
  },
  focusRing: {
    position: 'absolute',
    width: 56,
    height: 56,
    borderRadius: 28,
    borderWidth: 1.8,
    borderColor: BREW_THEME.acid,
    backgroundColor: 'rgba(198, 243, 74, 0.08)',
    zIndex: 12,
  },
});
