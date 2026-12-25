import { createThemedStyles, Palette } from '../../../shared/theme';
import { notifyResult } from '../../../shared/feedback';
import type { BeanBagCorrection } from '../../../domain/beanBagOcr';
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Alert,
  Linking,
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
  generateBrewSessionId,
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
  patchBrewSession,
  saveBrewSession,
  saveSessionTelemetryCheckpoint,
  saveSessionTelemetryJsonl,
  toRelativeSessionPath,
} from '../../../repositories/brewSessionRepository';
import { logDiagnostic } from '../../../shared/diagnostics/diagnosticLogger';
import { runPostCaptureAnalysisPipeline } from '../../analysis/services/postCaptureAnalysisService';
import {
  BottomBrewHud,
  SavePipelineUiState,
} from '../components/BottomBrewHud';
import { FirstLaunchOnboardingModal } from '../components/FirstLaunchOnboardingModal';
import { Shutter, MainNavRail, MainNavTab } from '../components/MainNavRail';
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
  combineEquipmentInference,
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
  onOpenSaved?: (id: string) => void;
  onNavigateTab?: (tab: MainNavTab) => void;
  onSessionSaved?: (session: BrewSession) => void;
  onDiagnosticsChange?: (summary: CameraDiagnosticsSummary) => void;
  /** AppShell で上位管理された持続 BLE スケールコントローラ */
  externalScale?: UseTimemoreScaleResult;
  beanBagCorrections?: readonly BeanBagCorrection[];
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
  onOpenSaved,
  onNavigateTab,
  onSessionSaved,
  onDiagnosticsChange,
  externalScale,
  beanBagCorrections,
  appSettings = DEFAULT_APP_SETTINGS,
  settingsLoaded = true,
  onUpdateSettings,
}: CameraScreenProps = {}): React.JSX.Element {
  const styles = useStyles();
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
  const [localZoom, setLocalZoom] = useState<number>(
    appSettings.preferredZoom ?? 1.0,
  );
  const [localAutoPrepScan, setLocalAutoPrepScan] = useState<boolean>(
    appSettings.autoPrepScanEnabled ?? true,
  );
  const [localOnboardingDone, setLocalOnboardingDone] = useState<boolean>(
    appSettings.onboardingCompleted,
  );
  const [showWeighingPicker, setShowWeighingPicker] = useState<boolean>(false);
  const lastSaved = useRef<string | null>(null);
  const [savePipelineState, setSavePipelineState] =
    useState<SavePipelineUiState>('idle');
  const [savePipelineMessage, setSavePipelineMessage] = useState<string | null>(
    null,
  );
  const [focusPoint, setFocusPoint] = useState<FocusIndicatorPoint | null>(
    null,
  );
  const autoScanRunningRef = useRef<boolean>(false);
  const autoScanAttemptsRef = useRef<number>(0);
  const prepScanGenerationRef = useRef(0);
  // 現在アクティブな撮影セッションIDトークン（過去撮影のバックグラウンド解析完了が新規撮影のUIを上書きするのを防止 / 第3回レビュー §5）
  const activeCaptureTokenRef = useRef<string | null>(null);

  useEffect(() => {
    setLocalCaptureMode(appSettings.captureMode);
    setLocalShowGuide(appSettings.showPlacementGuide);
    setLocalAudioEnabled(appSettings.audioRecordingEnabled);
    setLocalAeLockBeforeRec(appSettings.aeLockBeforeRecording);
    setLocalExposureEv(appSettings.preferredExposureEv);
    setLocalZoom(appSettings.preferredZoom ?? 1.0);
    setLocalAutoPrepScan(appSettings.autoPrepScanEnabled ?? true);
    setLocalOnboardingDone(appSettings.onboardingCompleted);
  }, [
    appSettings.captureMode,
    appSettings.showPlacementGuide,
    appSettings.audioRecordingEnabled,
    appSettings.aeLockBeforeRecording,
    appSettings.preferredExposureEv,
    appSettings.preferredZoom,
    appSettings.autoPrepScanEnabled,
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
  const zoom = onUpdateSettings ? appSettings.preferredZoom ?? 1.0 : localZoom;
  const autoPrepScanEnabled = onUpdateSettings
    ? appSettings.autoPrepScanEnabled ?? true
    : localAutoPrepScan;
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
      if (patch.preferredZoom !== undefined) {
        setLocalZoom(patch.preferredZoom);
      }
      if (patch.autoPrepScanEnabled !== undefined) {
        setLocalAutoPrepScan(patch.autoPrepScanEnabled);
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
    cameraPermission,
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
    weighingContext,
    setWeighingContext,
    tare: tareScale,
    receiving,
    beginRecordingSync,
    finishRecordingSync,
  } = scale;

  // 実デバイスの範囲内にクランプした露出補正値（-2.0 〜 +2.0）
  const clampedExposure = useMemo(() => {
    if (!device) {
      return exposureEv;
    }
    const min =
      typeof device.minExposure === 'number' ? device.minExposure : -2;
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
      if (currentRecStatus === 'recording' || currentRecStatus === 'starting') {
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

  // 待機時（録画前）に豆袋OCR + 器具TFLite推論を実行（手動スキャン・自動スキャン共通）
  useEffect(() => {
    autoScanAttemptsRef.current = 0;
    return () => {
      prepScanGenerationRef.current += 1;
    };
  }, [device?.id, isCameraActive]);

  const runPrepRecognitionOnce = useCallback(
    async (options?: {
      readonly frameCount?: number;
      readonly silent?: boolean;
    }) => {
      if (
        autoScanRunningRef.current ||
        recordingStatusRef.current === 'recording' ||
        recordingStatusRef.current === 'starting' ||
        recordingStatusRef.current === 'stopping'
      ) {
        return;
      }
      const cam = cameraRef.current as unknown as {
        takePhoto?: (opts?: Record<string, unknown>) => Promise<{
          path: string;
          width?: number;
          height?: number;
        }>;
      } | null;

      if (!cam || typeof cam.takePhoto !== 'function') {
        return;
      }

      autoScanRunningRef.current = true;
      const generation = prepScanGenerationRef.current;
      const canFinishScan = () =>
        generation === prepScanGenerationRef.current &&
        !['starting', 'recording', 'stopping'].includes(
          recordingStatusRef.current,
        );
      if (!options?.silent) {
        setBeanOcrResult({
          state: 'scanning',
          engine: null,
          photoPath: null,
          rawLines: [],
          fields: {},
          frameCount: 0,
          needsManualConfirmation: false,
          errorMessage: null,
        });
      }

      try {
        const result = await captureMultiFrameAndRecognizeBeanInfo(cam, {
          corrections: beanBagCorrections,
          retainCapturedPhotos: true,
          shouldContinue: canFinishScan,
          frameCount: options?.frameCount ?? 3,
          intervalMs: options?.frameCount === 1 ? 0 : 240,
        });
        const paths = Array.from(
          new Set([
            ...(result.capturedPhotoPaths ?? []),
            ...(result.photoPath ? [result.photoPath] : []),
          ]),
        );
        try {
          if (!canFinishScan()) {
            return;
          }
          if (!options?.silent || result.state !== 'error') {
            setBeanOcrResult(result);
          }
          const equipmentFrames: EquipmentInferenceSnapshot[] = [];
          for (const path of paths) {
            if (!canFinishScan()) {
              return;
            }
            equipmentFrames.push(await runPatternAEquipmentInference(path));
          }
          if (canFinishScan() && equipmentFrames.length > 0) {
            setEquipmentSnapshot(combineEquipmentInference(equipmentFrames));
          }
        } finally {
          await deleteTempFilesSafe(paths);
        }
      } finally {
        autoScanRunningRef.current = false;
      }
    },
    [beanBagCorrections],
  );

  const handleTriggerBeanScan = useCallback(async () => {
    await runPrepRecognitionOnce({ frameCount: 3, silent: false });
  }, [runPrepRecognitionOnce]);

  // 撮影準備中の低負荷自動認識（単一フレーム・4.5秒間隔・最大3回、録画開始/フライアウト表示時は即停止）
  useEffect(() => {
    const canAutoScan =
      autoPrepScanEnabled &&
      onboardingCompleted &&
      isCameraActive &&
      isInitialized &&
      activeFlyout === null &&
      recordingStatus !== 'recording' &&
      recordingStatus !== 'starting' &&
      recordingStatus !== 'stopping';

    if (!canAutoScan) {
      return;
    }

    let cancelled = false;
    let timerId: ReturnType<typeof setTimeout>;
    const schedule = () => {
      const current = equipmentSnapshotRef.current;
      if (
        cancelled ||
        autoScanAttemptsRef.current >= 3 ||
        (beanOcrResultRef.current?.state === 'parsed' &&
          current.resolvedMillName &&
          current.resolvedDripperName)
      ) {
        return;
      }
      timerId = setTimeout(() => {
        if (cancelled) {
          return;
        }
        autoScanAttemptsRef.current += 1;
        runPrepRecognitionOnce({ frameCount: 1, silent: true })
          .catch(err =>
            logDiagnostic({
              category: 'ocr',
              level: 'warn',
              code: 'prep-scan/failed',
              message: String(err),
            }),
          )
          .finally(schedule);
      }, 4500);
    };
    schedule();
    return () => {
      cancelled = true;
      clearTimeout(timerId);
    };
  }, [
    autoPrepScanEnabled,
    onboardingCompleted,
    isCameraActive,
    isInitialized,
    activeFlyout,
    recordingStatus,
    runPrepRecognitionOnce,
  ]);

  const executeStartRecording = useCallback(async () => {
    setRecordingError(null);
    setMeasuredFpsNotice(null);
    setSavePipelineState('idle');
    setSavePipelineMessage(null);
    setRecordingStatus('starting');
    setActiveFlyout(null);
    setShowWeighingPicker(false);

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
      lastSaved.current = null;
      const recordingSessionId = generateBrewSessionId(Date.now());
      activeCaptureTokenRef.current = recordingSessionId;
      const isCurrentCapture = () =>
        activeCaptureTokenRef.current === recordingSessionId;
      const { startedAtMonotonicMs, startedAtEpochMs, resolvedRecordingMode } =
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
              const syncOutput = finishRecordingSync();
              const scaleTelemetryLog = syncOutput.scaleLog;
              const enrichedInfo: RecordedVideoInfo = {
                ...info,
                scaleTelemetryLog,
              };
              if (isCurrentCapture()) {
                setElapsedMs(info.measuredDurationMs);
                setLastRecordedVideo(enrichedInfo);
                setRecordingStatus('completed');
                setRecordingError(null);
                setSavePipelineState('saving');
                setSavePipelineMessage('保存中...');
              }

              const latestOcr = beanOcrResultRef.current;
              const latestEquip = equipmentSnapshotRef.current;
              const telemetryRecords = scaleTelemetryLog.telemetryRecords ?? [];
              const hasTelemetryRecords = telemetryRecords.length > 0;

              const draftSession = createBrewSessionFromCapture({
                sessionId: recordingSessionId,
                recordedAtEpochMs: info.startedAtEpochMs,
                videoPath: info.path,
                storageStatus: info.storageStatus,
                width: info.width,
                height: info.height,
                fps: info.requestedFps,
                durationMs: info.measuredDurationMs,
                matchedBean: null,
                ocrConfidence: null,
                ocrFields: latestOcr?.fields ?? {},
                rawOcrLines: latestOcr?.rawLines ?? [],
                millName: latestEquip.resolvedMillName,
                millConfidence: latestEquip.millConfidence,
                dripperName: latestEquip.resolvedDripperName,
                dripperShape: latestEquip.resolvedDripperShape,
                dripperConfidence: latestEquip.dripperConfidence,
                scaleConnected: scaleTelemetryLog.samples.length > 0,
                scaleDeviceModel:
                  scaleDeviceName ?? scaleTelemetryLog.deviceModel,
                scaleSamples: scaleTelemetryLog.samples,
                pourIntervals: syncOutput.pourIntervals,
                rinsePours: syncOutput.rinsePours,
                immersions: syncOutput.immersions,
                purposeWeighings: syncOutput.purposeWeighings,
                unclassifiedWeightChanges: syncOutput.unclassifiedWeightChanges,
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
                  syncPrecision: 'native_callback_aligned',
                  recordingMode: resolvedRecordingMode,
                  aeLocked: effectiveAeState === 'locked',
                  audioRecorded: info.audioRecorded ?? willRecordAudio,
                  audioUnavailableReason: info.audioUnavailableReason ?? null,
                },
                initialPersistenceState: {
                  video: 'temporary',
                  metadata: 'saving',
                  telemetry: hasTelemetryRecords ? 'saving' : 'flushed',
                  observations: 'pending',
                },
              });

              const runFinalizeAndAnalyze = async () => {
                // 1. 初期ドラフト session.json 保存
                let metadataSavedOk = false;
                try {
                  const savedDraft = await saveBrewSession(draftSession);
                  metadataSavedOk = true;
                  if (isCurrentCapture())
                    lastSaved.current = recordingSessionId;
                  onSessionSaved?.(savedDraft.session);
                } catch (err) {
                  const message =
                    err instanceof Error
                      ? err.message
                      : 'session.json 保存に失敗しました。';
                  if (isCurrentCapture()) {
                    setRecordingError(message);
                    setSavePipelineState('error');
                    setSavePipelineMessage(
                      '抽出情報を保存できません。空き容量を確認してください',
                    );
                  }
                  logDiagnostic({
                    category: 'session',
                    level: 'error',
                    code: 'session/save-failed',
                    message,
                  });
                }

                // 2. テレメトリ (telemetry.jsonl) の実際の保存結果を検証（失敗時に flushed にしない）
                let telemetryState: 'flushed' | 'failed' = 'flushed';
                if (hasTelemetryRecords) {
                  try {
                    await saveSessionTelemetryJsonl(
                      draftSession.sessionId,
                      telemetryRecords,
                    );
                    telemetryState = 'flushed';
                  } catch (err) {
                    telemetryState = 'failed';
                    const msg =
                      err instanceof Error
                        ? err.message
                        : 'telemetry.jsonl 保存失敗';
                    if (isCurrentCapture()) {
                      setRecordingError(`テレメトリ保存失敗: ${msg}`);
                    }
                    logDiagnostic({
                      category: 'session',
                      level: 'error',
                      code: 'session/telemetry-save-failed',
                      message: msg,
                    });
                  }
                }

                // 3. 元動画の永続保存・サムネイル抽出・実測FPS検証
                const thumbAnchorMs =
                  syncOutput.brewStartOffsetMs !== null
                    ? Math.min(
                        1500,
                        Math.max(200, syncOutput.brewStartOffsetMs),
                      )
                    : 500;
                const [persistRes, thumbRes, metricsRes] =
                  await Promise.allSettled([
                    persistRecordedVideo(enrichedInfo),
                    generateSessionThumbnail(
                      info.path,
                      draftSession.sessionId,
                      thumbAnchorMs,
                    ),
                    inspectRecordedVideoMetrics(info.path),
                  ]);

                const videoPersisted = persistRes.status === 'fulfilled';
                const persistedInfo = videoPersisted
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

                if (videoMetrics?.hasFrameDropWarning && isCurrentCapture()) {
                  setMeasuredFpsNotice(
                    `実測 ${videoMetrics.nominalFps.toFixed(1)}fps (低下)`,
                  );
                }

                if (videoPersisted) {
                  if (isCurrentCapture()) {
                    setLastRecordedVideo({
                      ...persistedInfo,
                      scaleTelemetryLog,
                    });
                  }
                } else {
                  const err = persistRes.reason;
                  const message =
                    err instanceof Error
                      ? err.message
                      : '写真フォルダへの保存に失敗しました（一時ファイルのみ保持）。';
                  if (isCurrentCapture()) {
                    setRecordingError(message);
                  }
                  logDiagnostic({
                    category: 'storage',
                    level: 'error',
                    code: 'storage/photo-library-save-failed',
                    message,
                  });
                }

                // 4. 古い draftSession で上書きせず、最新の永続化セッションへ部分パッチ適用（第2回レビュー §6）
                let patchedSession: BrewSession = draftSession;
                let finalMetadataSaved = false;
                try {
                  patchedSession = await patchBrewSession(
                    draftSession.sessionId,
                    latest => {
                      const effectiveWidth =
                        videoMetrics && videoMetrics.width > 0
                          ? videoMetrics.width
                          : latest.video.width;
                      const effectiveHeight =
                        videoMetrics && videoMetrics.height > 0
                          ? videoMetrics.height
                          : latest.video.height;
                      const effectiveDurationMs =
                        videoMetrics && videoMetrics.durationMs > 0
                          ? videoMetrics.durationMs
                          : latest.video.durationMs;

                      return {
                        ...latest,
                        video: {
                          ...latest.video,
                          localPath: persistedInfo.path,
                          storageStatus: persistedInfo.storageStatus,
                          thumbnailPath:
                            thumbnailPath ?? latest.video.thumbnailPath,
                          thumbnailRelativePath:
                            thumbnailRelativePath ??
                            latest.video.thumbnailRelativePath,
                          width: effectiveWidth,
                          height: effectiveHeight,
                          durationMs: effectiveDurationMs,
                          measuredAvgFps: videoMetrics?.nominalFps ?? null,
                          hasFrameDropWarning:
                            videoMetrics?.hasFrameDropWarning ?? false,
                        },
                        timing: {
                          ...latest.timing,
                          recordingDurationMs: effectiveDurationMs,
                        },
                        persistenceState: {
                          video: videoPersisted ? 'persisted' : 'failed',
                          metadata: 'saved',
                          telemetry: telemetryState,
                          observations:
                            latest.persistenceState?.observations ?? 'pending',
                        },
                      };
                    },
                    draftSession,
                  );
                  finalMetadataSaved = true;
                  if (isCurrentCapture())
                    lastSaved.current = recordingSessionId;
                  onSessionSaved?.(patchedSession);
                } catch (err) {
                  logDiagnostic({
                    category: 'session',
                    level: 'error',
                    code: 'session/finalize-save-failed',
                    message:
                      err instanceof Error
                        ? err.message
                        : 'セッション最終更新の保存に失敗しました。',
                  });
                }

                // 5. 一時動画の削除は、永続動画参照と保存情報が session.json へ確実に記録された後のみ実行
                if (
                  videoPersisted &&
                  finalMetadataSaved &&
                  info.path !== persistedInfo.path
                ) {
                  await cleanupTemporaryVideoAfterPersist(info.path).catch(
                    () => {},
                  );
                }

                // 6. 撮影後オンデバイスAI解析パイプライン（observations.json 保存 + applyPostCaptureReanalysis + MEDIA/RECORD 反映）
                const allCoreAssetsPersisted =
                  videoPersisted &&
                  telemetryState !== 'failed' &&
                  finalMetadataSaved;
                const partialFailureLabel = !videoPersisted
                  ? '動画保存失敗'
                  : telemetryState === 'failed'
                  ? 'テレメトリ保存失敗'
                  : '一部保存失敗';

                if (metadataSavedOk || finalMetadataSaved) {
                  if (isCurrentCapture()) {
                    // 第3回レビュー §5: 動画またはテレメトリ保存失敗時に「保存済」と偽表示しない
                    if (allCoreAssetsPersisted) {
                      setSavePipelineState('analyzing');
                      setSavePipelineMessage(
                        '動画を保存しました。抽出情報を解析中です',
                      );
                    } else {
                      setSavePipelineState('partial-error');
                      setSavePipelineMessage(
                        `${partialFailureLabel} • 解析中...`,
                      );
                    }
                  }
                  const analysisResult = await runPostCaptureAnalysisPipeline(
                    patchedSession,
                    {
                      telemetryRecords,
                      onSessionUpdated: updated => {
                        onSessionSaved?.(updated);
                      },
                    },
                  );
                  if (isCurrentCapture()) {
                    if (!allCoreAssetsPersisted) {
                      setSavePipelineState('error');
                      setSavePipelineMessage(`${partialFailureLabel}あり`);
                    } else if (analysisResult.status === 'failed') {
                      setSavePipelineState('saved');
                      setSavePipelineMessage(
                        '動画は保存済みです。抽出情報を解析できませんでした',
                      );
                    } else {
                      setSavePipelineState('saved');
                      setSavePipelineMessage('保存完了');
                    }
                  }
                } else if (isCurrentCapture()) {
                  setSavePipelineState('error');
                  setSavePipelineMessage('保存失敗');
                }
              };

              runFinalizeAndAnalyze().catch(err => {
                if (isCurrentCapture()) {
                  setSavePipelineState('error');
                  setSavePipelineMessage('保存後処理エラー');
                }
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
              setRecordingError(
                '録画が停止しました。空き容量を確認して再試行してください。',
              );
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
      beginRecordingSync(startedAtMonotonicMs, startedAtEpochMs, {
        sessionId: recordingSessionId,
        initialWeighingContext: 'unknown',
        onTelemetryCheckpoint: (sid, records) => {
          saveSessionTelemetryCheckpoint(sid, records).catch(() => {});
        },
      });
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
      receiving &&
      scaleConnectionState === 'connected' &&
      Math.abs(scaleSnapshot.weightGrams) > 0.5
    ) {
      Alert.alert(
        'スケールが 0.0g ではありません',
        `現在の表示は ${scaleSnapshot.weightGrams.toFixed(
          1,
        )} g です。ゼロリセット（Tare）してから録画を開始しますか？`,
        [
          { text: 'キャンセル', style: 'cancel' },
          {
            text: 'このまま録画開始',
            onPress: () => {
              executeStartRecording().catch(() => {});
            },
          },
          {
            text: 'ゼロにして録画',
            onPress: () => {
              tareScale()
                .then(ok => {
                  if (ok) return executeStartRecording();
                  Alert.alert(
                    'ゼロにできませんでした',
                    'スケールの表示を確認してもう一度お試しください。',
                  );
                })
                .catch(() =>
                  setRecordingError(
                    '録画を開始できません。もう一度お試しください。',
                  ),
                );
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
    receiving,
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
      : beanOcrResult?.state === 'parsed'
      ? beanOcrResult.needsManualConfirmation
        ? 'uncertain'
        : 'recognized'
      : beanOcrResult?.state === 'unmatched'
      ? 'present_unidentified'
      : 'unrecognized';
  const millZoneStatus: ZoneRecognitionBadgeStatus =
    equipmentSnapshot.resolvedMillName !== null
      ? 'recognized'
      : equipmentSnapshot.millPresence === 'present'
      ? 'present_unidentified'
      : 'unrecognized';
  const dripperZoneStatus: ZoneRecognitionBadgeStatus =
    equipmentSnapshot.resolvedDripperName !== null
      ? 'recognized'
      : equipmentSnapshot.dripperPresence === 'present'
      ? 'present_unidentified'
      : 'unrecognized';

  const isRecording =
    recordingStatus === 'recording' || recordingStatus === 'starting';
  const lastConnection = useRef(scaleConnectionState);
  useEffect(() => {
    if (
      !isRecording &&
      recordingStatus !== 'stopping' &&
      lastConnection.current !== 'connected' &&
      scaleConnectionState === 'connected'
    )
      notifyResult(true);
    lastConnection.current = scaleConnectionState;
  }, [scaleConnectionState, isRecording, recordingStatus]);
  useEffect(() => {
    if (recordingStatus === 'completed') notifyResult(true);
    if (recordingStatus === 'error') notifyResult(false);
  }, [recordingStatus]);
  const isStopping = recordingStatus === 'stopping';
  const canOperateAeLock =
    canRecord30Fps &&
    !isRecording &&
    !isStopping &&
    (aeLockState === 'unlocked' ||
      aeLockState === 'locked' ||
      aeLockState === 'error');

  const showGuide = settingsLoaded && !onboardingCompleted;
  return (
    <View style={styles.appRoot}>
      <View
        style={styles.appRoot}
        accessibilityElementsHidden={showGuide}
        importantForAccessibility={showGuide ? 'no-hide-descendants' : 'auto'}
      >
        {/* ミニマル上部 HUD（経過時間・実測重量/流速・計量用途・実解像度/30fps・AE状態のみ） */}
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
          scaleSnapshot={receiving ? scaleSnapshot : undefined}
          weighingContext={weighingContext}
          onCancel={() =>
            scale.disconnect().catch(() => Alert.alert('切断できませんでした'))
          }
          onTare={() => {
            const reset = async () => {
              if (!(await tareScale()))
                Alert.alert(
                  '重量をゼロにできません',
                  'スケールの接続を確認して再試行してください。',
                );
            };
            if (isRecording)
              Alert.alert(
                '計測中の重量をゼロにしますか？',
                '以降の重量の基準が変わります。',
                [
                  { text: 'キャンセル', style: 'cancel' },
                  { text: 'ゼロにする', onPress: reset },
                ],
              );
            else reset();
          }}
          onPressScaleBadge={async () => {
            try {
              if (scaleConnectionState === 'permission-denied') {
                await Linking.openSettings();
                return;
              }
              if (scaleConnectionState === 'connected')
                await scale.disconnect();
              await scale.scanAndConnect();
            } catch {
              Alert.alert(
                '接続できません',
                'Bluetoothとスケールの電源を確認してください。',
              );
            }
          }}
          onPressWeighingContextBadge={() =>
            setShowWeighingPicker(prev => !prev)
          }
          onPressExposureBadge={() => handleToggleFlyout('exposure')}
        />

        {/* MAIN WORKSPACE: 左シングルレール + フル幅 16:9 ビューファインダー（Video First） */}
        <View style={styles.workspace}>
          <MainNavRail
            activeTab={activeNavTab}
            activeFlyout={activeFlyout}
            isRecording={isRecording}
            isStopping={isStopping}
            onSelectTab={handleSelectNavTab}
            onToggleFlyout={handleToggleFlyout}
          />

          {/* 全幅カメラビューファインダー（右インスペクター・偽モニター撤去で映像最大化） */}
          <View style={styles.viewfinderStage}>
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
                {!blockingReason && (
                  <Text style={styles.fallbackTitle}>{statusMessage}</Text>
                )}
              </View>
            )}

            <Pressable
              accessibilityRole="button"
              accessible={!!device?.supportsFocus && hasCameraPermission}
              accessibilityLabel="カメラの中央にフォーカス"
              style={StyleSheet.absoluteFill}
              onPress={handleViewfinderTap}
            />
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
              visible={showPlacementGuide && status === 'ready'}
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
              autoPrepScanEnabled={autoPrepScanEnabled}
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
              onToggleAutoPrepScan={() =>
                commitSetting({ autoPrepScanEnabled: !autoPrepScanEnabled })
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
              onSelectZoom={z => commitSetting({ preferredZoom: z })}
              onRequestPermissions={async () => {
                if (await requestPermissions(true))
                  commitSetting({ audioRecordingEnabled: true });
              }}
              onClose={() => setActiveFlyout(null)}
            />

            {/* ミニマル下部ストリップ（エラー時・計量用途選択時・保存中/完了時のみ控えめに表示） */}
            <BottomBrewHud
              cameraStatus={status}
              blockingReason={blockingReason}
              recordingError={recordingError}
              aeErrorMessage={
                aeErrorMessage
                  ? '露出を固定できません。露出・ズームから再試行してください。'
                  : null
              }
              measuredFpsNotice={measuredFpsNotice}
              isRecording={isRecording}
              savePipelineState={savePipelineState}
              savePipelineMessage={savePipelineMessage}
              weighingContext={weighingContext}
              showWeighingPicker={
                showWeighingPicker && scaleConnectionState === 'connected'
              }
              onSelectWeighingContext={purpose => {
                setWeighingContext(purpose);
                setShowWeighingPicker(false);
              }}
              beanOcrResult={beanOcrResult}
              lastRecordedVideo={lastRecordedVideo}
              onTriggerBeanScan={handleTriggerBeanScan}
              onOpenLibrary={() => {
                if (lastSaved.current && onOpenSaved)
                  onOpenSaved(lastSaved.current);
                else if (savePipelineState === 'error')
                  Alert.alert(
                    '保存できませんでした',
                    '写真アプリで動画を確認し、端末の空き容量を確保してください。',
                  );
                else handleSelectNavTab('library');
              }}
              permissionDenied={
                cameraPermission === 'denied' ||
                cameraPermission === 'restricted'
              }
              onRequestPermissions={() => requestPermissions()}
              onRetryCamera={retryCamera}
            />
          </View>
          {!activeFlyout && (
            <Shutter
              recording={isRecording}
              disabled={
                isStopping ||
                recordingStatus === 'starting' ||
                (!isRecording && (!canRecord30Fps || targetFps !== TARGET_FPS))
              }
              onPress={handleToggleRecording}
            />
          )}
        </View>
      </View>

      {/* 初回起動時のみの簡潔なオンボーディング（完了後は永続化され通常起動は即カメラ） */}
      <FirstLaunchOnboardingModal
        visible={showGuide}
        onComplete={() => {
          commitSetting({ onboardingCompleted: true });
          if (cameraPermission === 'not-determined') requestPermissions();
        }}
      />
    </View>
  );
}

const makeStyles = (APP_THEME: Palette) => StyleSheet.create({
  appRoot: {
    flex: 1,
    flexDirection: 'column',
    backgroundColor: APP_THEME.black,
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

const useStyles = createThemedStyles(makeStyles);
