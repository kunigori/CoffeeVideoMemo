import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  findNodeHandle,
  StyleSheet,
  Text,
  TouchableOpacity,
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
  saveBrewSession,
  updateBrewSession,
} from '../../../repositories/brewSessionRepository';
import { logDiagnostic } from '../../../shared/diagnostics/diagnosticLogger';
import { BottomBrewHud } from '../components/BottomBrewHud';
import type { FlyoutType } from '../components/CameraToolColumn';
import { MainNavRail, MainNavTab } from '../components/MainNavRail';
import { OptionFlyoutOverlay } from '../components/OptionFlyoutOverlay';
import {
  PlacementGuideOverlay,
  ZoneRecognitionBadgeStatus,
} from '../components/PlacementGuideOverlay';
import { TopStatusHud } from '../components/TopStatusHud';
import {
  AUDIO_MONITOR_BAR_HEIGHTS,
  BREW_SEQUENCE_STAGES,
  BREW_THEME,
  CaptureWorkflowMode,
  RECORDING_TIMER_INTERVAL_MS,
  ShutterSpeedLabel,
  TARGET_FPS,
} from '../constants';
import { useCameraConfig } from '../hooks/useCameraConfig';
import { useExposureLock } from '../hooks/useExposureLock';
import { useTimemoreScale } from '../hooks/useTimemoreScale';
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
  readonly shutterSpeed: ShutterSpeedLabel;
  readonly aeLockState: string;
  readonly scaleConnectionState: string;
  readonly scaleDiagnosticMessage: string;
  readonly equipmentModelReadiness: string;
}

export interface CameraScreenProps {
  activeNavTab?: MainNavTab;
  onNavigateTab?: (tab: MainNavTab) => void;
  onSessionSaved?: (session: BrewSession) => void;
  onDiagnosticsChange?: (summary: CameraDiagnosticsSummary) => void;
  shotNumber?: number;
}

export function CameraScreen({
  activeNavTab: controlledNavTab,
  onNavigateTab,
  onSessionSaved,
  onDiagnosticsChange,
  shotNumber = 1,
}: CameraScreenProps = {}): React.JSX.Element {
  const cameraRef = useRef<Camera>(null);
  const recordingStartMonotonicRef = useRef<number | null>(null);
  const timerIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // COFFEE VIDEO MEMO — Brew Motion System UI 状態
  const [internalNavTab, setInternalNavTab] = useState<MainNavTab>('camera');
  const activeNavTab = controlledNavTab ?? internalNavTab;
  const [activeFlyout, setActiveFlyout] = useState<FlyoutType>(null);
  const [captureMode, setCaptureMode] =
    useState<CaptureWorkflowMode>('full-process');
  const [activeStageIndex, setActiveStageIndex] = useState<0 | 1 | 2>(0);
  const [showPlacementGuide, setShowPlacementGuide] = useState<boolean>(true);
  const [exposureEv] = useState<number>(0.0);
  const [shutterSpeed, setShutterSpeed] = useState<ShutterSpeedLabel>('1/60');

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

  // 右枠（豆袋）OCR推論結果 & パターンA（左:ミル / 中央:ドリッパー）TFLiteモデル状態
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
          '進行中の4K 30fps録画を保護するため、録画を停止してから別タブへ移動してください。',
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
          // モデル未配置・初期化前エラーは snapshot 内で通知
        });
    }
    return () => {
      isMounted = false;
      resetExposureLockAdapter();
      setVideoPersistenceAdapter(null);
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
    canStartAutoPourDetection,
    lock: lockAe,
    unlock: unlockAe,
    invalidateSession: invalidateAeSession,
  } = useExposureLock({
    isSessionActive: isCameraActive && isInitialized,
    deviceId: device?.id,
  });

  const {
    connectionState: scaleConnectionState,
    diagnosticMessage: scaleDiagnosticMessage,
    uiSnapshot: scaleSnapshot,
    pourMarkers: scalePourMarkers,
    tare: tareScale,
    handleExtractionCardPress,
    beginRecordingSync,
    markPourStage,
    finishRecordingSync,
  } = useTimemoreScale();

  // デバイスが許容する露出補正範囲内にクランプ（-2.0 〜 +2.0）
  const clampedExposure = useMemo(() => {
    if (!device) {
      return exposureEv;
    }
    const min = typeof device.minExposure === 'number' ? device.minExposure : -2;
    const max = typeof device.maxExposure === 'number' ? device.maxExposure : 2;
    return Math.max(min, Math.min(max, exposureEv));
  }, [device, exposureEv]);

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
        setRecordingStatus('error');
        setRecordingError(
          'カメラが非アクティブ化されたため、進行中の録画を安全に中断しました。',
        );
        cancelRecordingSession(cameraRef.current).catch(() => {
          // 既にセッションが閉じている場合の例外は無視
        });
      }
    }
  }, [isCameraActive, clearElapsedTimer, invalidateAeSession]);

  // 画面アンマウント時のクリーンアップ
  useEffect(() => {
    return () => {
      clearElapsedTimer();
    };
  }, [clearElapsedTimer]);

  const handleToggleFlyout = useCallback(
    (flyout: Exclude<FlyoutType, null>) => {
      handleSelectNavTab('camera');
      setActiveFlyout(prev => (prev === flyout ? null : flyout));
    },
    [handleSelectNavTab],
  );

  const handleSelectStage = useCallback(
    (nextIndex: 0 | 1 | 2) => {
      setActiveStageIndex(nextIndex);
      markPourStage((nextIndex + 1) as 1 | 2 | 3);
    },
    [markPourStage],
  );

  const handleCycleBrewPhase = useCallback(() => {
    setActiveStageIndex(prev => {
      const next = ((prev + 1) % 3) as 0 | 1 | 2;
      markPourStage((next + 1) as 1 | 2 | 3);
      return next;
    });
  }, [markPourStage]);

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

  const handleTriggerBeanScan = useCallback(async () => {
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

    // 複数フレーム（3枚）の静止画から右枠OCRを集約して精度向上（設計書 §04.2）
    const result = await captureMultiFrameAndRecognizeBeanInfo(cam, {
      frameCount: 3,
      intervalMs: 240,
    });
    setBeanOcrResult(result);

    // 取得した静止画をそのまま利用してパターンA 2モデルTFLite推論（左:ミル / 中央:ドリッパー）を実行し、完了後に一時JPEGをすべて削除
    try {
      if (result.photoPath) {
        const equipResult = await runPatternAEquipmentInference(
          result.photoPath,
        );
        setEquipmentSnapshot(equipResult);
      }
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
      // 録画開始前に端末ストレージ空き容量を確認（不足時は開始ブロック）
      const storageCheck = await checkAvailableStorage();
      if (storageCheck.status === 'insufficient') {
        setRecordingStatus('error');
        setRecordingError(storageCheck.message);
        return;
      }
      if (storageCheck.status === 'low-warning') {
        setMeasuredFpsNotice(storageCheck.message);
      }

      // 録画開始時に自動で現在の露出をロック（固定）する
      let effectiveAeState = aeLockState;
      if (aeLockState === 'unlocked' || aeLockState === 'error') {
        const lockedOk = await lockAe();
        if (lockedOk) {
          effectiveAeState = 'locked';
        }
      }

      const { startedAtMonotonicMs } = startRecordingSession({
        recorder: cameraRef.current,
        aeLockState: effectiveAeState,
        requireAeLockForAutoDetection: false,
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
            // まず一時保存（temporary）として記録し、直後に端末の写真フォルダへ永続保存＋session.json保存を行う
            setLastRecordedVideo(enrichedInfo);
            setRecordingStatus('completed');
            setRecordingError(null);

            const latestOcr = beanOcrResultRef.current;
            const bestMatch = latestOcr?.matchOutput?.bestMatch ?? null;
            const ocrCandidates = (latestOcr?.matchOutput?.candidates ?? []).map(
              c => ({
                catalogId: c.bean.id,
                displaySummary: c.bean.displaySummary,
                confidence: c.confidence,
              }),
            );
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
              millName: latestEquip.resolvedMillName ?? undefined,
              dripperName: latestEquip.resolvedDripperName ?? undefined,
              dripperShape: latestEquip.resolvedDripperShape ?? undefined,
              scaleConnected: scaleConnectionState === 'connected',
              scaleSamples: scaleTelemetryLog.samples,
              pourIntervals: syncOutput.pourIntervals,
              brewStartOffsetMs: syncOutput.brewStartOffsetMs,
            });

            saveBrewSession(draftSession)
              .then(() => {
                onSessionSaved?.(draftSession);
              })
              .catch(err => {
                logDiagnostic({
                  category: 'session',
                  level: 'warn',
                  code: 'session/save-failed',
                  message:
                    err instanceof Error
                      ? err.message
                      : 'session.json 保存失敗',
                });
              });

            // 原本一時動画から thumbnail.jpg 自動生成 & 実測FPS検証 & 写真ライブラリ永続化を並列実行
            const thumbPromise = generateSessionThumbnail(
              info.path,
              draftSession.sessionId,
              Math.min(1500, Math.max(200, syncOutput.brewStartOffsetMs)),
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
                const videoMetrics =
                  metricsRes.status === 'fulfilled' ? metricsRes.value : null;

                if (videoMetrics) {
                  if (videoMetrics.hasFrameDropWarning) {
                    setMeasuredFpsNotice(
                      `⚠ 実測 ${videoMetrics.nominalFps.toFixed(1)}fps（30fps目標を下回りました）`,
                    );
                  } else {
                    setMeasuredFpsNotice(
                      `実測FPS確認済: ${videoMetrics.nominalFps.toFixed(1)}fps`,
                    );
                  }
                }

                if (persistRes.status === 'fulfilled') {
                  setLastRecordedVideo({
                    ...persistedInfo,
                    scaleTelemetryLog,
                  });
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

                const finalizedSession: BrewSession = {
                  ...draftSession,
                  video: {
                    ...draftSession.video,
                    localPath: persistedInfo.path,
                    storageStatus: persistedInfo.storageStatus,
                    thumbnailPath,
                    measuredAvgFps: videoMetrics?.nominalFps ?? null,
                  },
                };
                updateBrewSession(finalizedSession)
                  .then(() => {
                    onSessionSaved?.(finalizedSession);
                  })
                  .catch(() => {});
              })
              .catch(() => {});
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

      // フル工程モードのREC開始時に、右領域（豆袋枠）の高解像度静止画を撮影してOCR・銘柄推論を非同期実行する
      if (captureMode === 'full-process') {
        handleTriggerBeanScan().catch(() => {
          // OCR失敗時は30fps動画録画自体を止めず、BottomBrewHud枠内にのみ診断を表示する
        });
      }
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
    lockAe,
    clearElapsedTimer,
    startElapsedTimer,
    captureMode,
    handleTriggerBeanScan,
    beginRecordingSync,
    finishRecordingSync,
    scaleConnectionState,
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

    // スケール接続中かつ 0.0g でない場合は Tare 忘れ防止確認を表示
    if (
      scaleConnectionState === 'connected' &&
      Math.abs(scaleSnapshot.weightGrams) > 0.5
    ) {
      Alert.alert(
        'スケールが 0.0g ではありません',
        `現在の表示は ${scaleSnapshot.weightGrams.toFixed(1)} g です。ゼロリセット（Tare）してから録画を開始しますか？`,
        [
          {
            text: 'キャンセル',
            style: 'cancel',
          },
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

  // スケール自動注湯判定に連動して右インスペクターの投数ステージを更新
  useEffect(() => {
    if (
      scaleSnapshot.autoPourIndex >= 1 &&
      scaleSnapshot.autoPourIndex <= 3
    ) {
      setActiveStageIndex((scaleSnapshot.autoPourIndex - 1) as 0 | 1 | 2);
    }
  }, [scaleSnapshot.autoPourIndex]);

  // SETTINGS 画面向けに現在のカメラ・BLE診断情報を同期
  useEffect(() => {
    onDiagnosticsChange?.({
      formatLabel: selectedFormat
        ? `${selectedFormat.videoWidth}x${selectedFormat.videoHeight} @ ${TARGET_FPS}fps固定`
        : '未選択 / 初期化中',
      shutterSpeed,
      aeLockState,
      scaleConnectionState,
      scaleDiagnosticMessage,
      equipmentModelReadiness: equipmentSnapshot.diagnosticMessage,
    });
  }, [
    onDiagnosticsChange,
    selectedFormat,
    shutterSpeed,
    aeLockState,
    scaleConnectionState,
    scaleDiagnosticMessage,
    equipmentSnapshot.diagnosticMessage,
  ]);

  const beansZoneStatus: ZoneRecognitionBadgeStatus =
    beanOcrResult?.state === 'scanning'
      ? 'detecting'
      : beanOcrResult?.state === 'matched'
        ? 'recognized'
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

  const currentStage =
    BREW_SEQUENCE_STAGES[activeStageIndex] ?? BREW_SEQUENCE_STAGES[0];

  return (
    <View style={styles.appRoot}>
      {/* TOP HEADER: Brand + Timer + Synchronized Camera Specs */}
      <TopStatusHud
        elapsedMs={elapsedMs}
        isRecording={isRecording}
        activeStageIndex={activeStageIndex}
        shutterSpeed={shutterSpeed}
        aeLockState={aeLockState}
        videoWidth={selectedFormat?.videoWidth}
        videoHeight={selectedFormat?.videoHeight}
        onCycleBrewPhase={handleCycleBrewPhase}
        onPressBrightnessBadge={() => handleToggleFlyout('bright')}
        onPressFlickerBadge={() => handleToggleFlyout('flicker')}
      />

      {/* MAIN WORKSPACE: Single Left Rail + Center Monitor + Right Inspector */}
      <View style={styles.workspace}>
        {/* 1. SINGLE LEFT RAIL (CAMERA, MEDIA/REC, MAP, SETTINGS + MODE, BRIGHT, FLICKER + REC) */}
        <MainNavRail
          activeTab={activeNavTab}
          captureMode={captureMode}
          activeFlyout={activeFlyout}
          aeLockState={aeLockState}
          shutterSpeed={shutterSpeed}
          isRecording={isRecording}
          isStopping={isStopping}
          canRecord={canRecord30Fps && targetFps === TARGET_FPS}
          onSelectTab={handleSelectNavTab}
          onToggleFlyout={handleToggleFlyout}
          onToggleRecording={handleToggleRecording}
        />

        {/* 2. CENTER VIEWFINDER (SIDE-VIEW DRIPPER) + BOTTOM 3 DATA CARDS */}
        <View style={styles.centerColumn}>
          <View style={styles.monitorHead}>
            <Text style={styles.overlineText} numberOfLines={1}>
              <Text style={styles.overlineBold}>01</Text>
              {'  /  LIVE MONITOR  ——  SIDE-VIEW BREW SESSION'}
            </Text>

            <View style={styles.headRight}>
              <View style={styles.microStatusRow}>
                <View style={styles.liveDot} />
                {isRecording ? (
                  <Text style={styles.microRecPrefix}>REC / </Text>
                ) : null}
                <Text style={styles.microText}>TFLite / OCR READY</Text>
              </View>
              <View style={styles.shotCounter}>
                <Text style={styles.shotCounterText}>
                  SHOT {String(shotNumber).padStart(3, '0')}
                </Text>
              </View>
            </View>
          </View>

          {/* Viewfinder Stage */}
          <View style={styles.viewfinder}>
            {hasCameraPermission && device && selectedFormat ? (
              <Camera
                ref={cameraRef}
                style={StyleSheet.absoluteFill}
                device={device}
                format={selectedFormat}
                fps={TARGET_FPS}
                exposure={clampedExposure}
                outputOrientation="device"
                lowLightBoost={false}
                videoHdr={false}
                isActive={isCameraActive}
                photo={true}
                video={true}
                audio={hasMicrophonePermission}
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

            <PlacementGuideOverlay
              visible={showPlacementGuide}
              captureMode={captureMode}
              isRecording={isRecording}
              videoWidth={selectedFormat?.videoWidth}
              videoHeight={selectedFormat?.videoHeight}
              millStatus={millZoneStatus}
              dripperStatus={dripperZoneStatus}
              beansStatus={beansZoneStatus}
            />

            <OptionFlyoutOverlay
              activeFlyout={activeFlyout}
              captureMode={captureMode}
              showPlacementGuide={showPlacementGuide}
              aeLockState={aeLockState}
              shutterSpeed={shutterSpeed}
              canOperateAeLock={canOperateAeLock}
              onSelectCaptureMode={mode => setCaptureMode(mode)}
              onTogglePlacementGuide={() =>
                setShowPlacementGuide(prev => !prev)
              }
              onSelectAutoBrightness={handleSelectAutoBrightness}
              onSelectLockBrightness={handleSelectLockBrightness}
              onSelectShutterSpeed={shutter => setShutterSpeed(shutter)}
              onClose={() => setActiveFlyout(null)}
            />

            {!onNavigateTab && activeNavTab === 'settings' ? (
              <View style={styles.settingsOverlayCard}>
                <View style={styles.settingsHeader}>
                  <Text style={styles.settingsTitle}>
                    CAMERA & SYSTEM SETTINGS
                  </Text>
                  <TouchableOpacity
                    style={styles.settingsCloseBtn}
                    onPress={() => handleSelectNavTab('camera')}>
                    <Text style={styles.settingsCloseText}>カメラへ戻る</Text>
                  </TouchableOpacity>
                </View>
                <Text style={styles.settingsItem}>
                  ・録画フォーマット:{' '}
                  {selectedFormat
                    ? `${selectedFormat.videoWidth}x${selectedFormat.videoHeight} @ ${TARGET_FPS}fps固定`
                    : '未選択'}
                </Text>
                <Text style={styles.settingsItem}>
                  ・フリッカー対策シャッター: {shutterSpeed} / AEロック状態:{' '}
                  {aeLockState}
                </Text>
                <Text style={styles.settingsItem}>
                  ・保存先: 端末のデフォルト「写真」フォルダ（PHPhotoLibrary /
                  MediaStore）
                </Text>
              </View>
            ) : null}
          </View>

          {/* Bottom 3 Data Cards */}
          <BottomBrewHud
            captureMode={captureMode}
            activeStageIndex={activeStageIndex}
            shutterSpeed={shutterSpeed}
            cameraStatus={status}
            cameraStatusMessage={statusMessage}
            blockingReason={blockingReason}
            recordingStatus={recordingStatus}
            aeLockState={aeLockState}
            aeErrorMessage={aeErrorMessage}
            canStartAutoPourDetection={canStartAutoPourDetection}
            lastRecordedVideo={lastRecordedVideo}
            recordingError={recordingError}
            measuredFpsNotice={measuredFpsNotice}
            beanOcrResult={beanOcrResult}
            equipmentSnapshot={equipmentSnapshot}
            scaleConnectionState={scaleConnectionState}
            scaleSnapshot={scaleSnapshot}
            scaleDiagnosticMessage={scaleDiagnosticMessage}
            scalePourMarkers={scalePourMarkers}
            onTriggerBeanScan={handleTriggerBeanScan}
            onPressExtractionCard={handleExtractionCardPress}
            onRequestPermissions={requestPermissions}
            onRetryCamera={retryCamera}
          />
        </View>

        {/* 3. RIGHT INSPECTOR: BREW SEQUENCE + OVERLAY + AUDIO MONITOR */}
        <View style={styles.inspector}>
          <View style={styles.inspHead}>
            <Text style={styles.inspSub}>BREW SEQUENCE</Text>
            <View style={styles.inspSessionRow}>
              <Text style={styles.inspSessionNum}>{currentStage.stepNum}</Text>
              <Text style={styles.inspSessionTotal}>/ 03 STAGES</Text>
            </View>
            <View style={styles.progressTrack}>
              <View
                style={[
                  styles.progressFill,
                  { width: `${currentStage.progressPercent}%` },
                ]}
              />
            </View>
          </View>

          <View style={styles.inspBody}>
            <Text style={styles.inspSectionLabel}>CURRENT PHASE</Text>

            {BREW_SEQUENCE_STAGES.map((stage, idx) => {
              const isActive = idx === activeStageIndex;
              const isDone = idx < activeStageIndex;
              const isLast = idx === BREW_SEQUENCE_STAGES.length - 1;

              return (
                <TouchableOpacity
                  key={stage.stepNum}
                  accessibilityRole="button"
                  accessibilityLabel={stage.title}
                  activeOpacity={0.78}
                  style={styles.stepRow}
                  onPress={() => handleSelectStage(stage.index)}>
                  {!isLast ? <View style={styles.stepConnectorLine} /> : null}
                  <View
                    style={[
                      styles.stepNumCircle,
                      isActive && styles.stepNumCircleActive,
                      isDone && styles.stepNumCircleDone,
                    ]}>
                    <Text
                      style={[
                        styles.stepNumText,
                        isActive && styles.stepNumTextActive,
                        isDone && styles.stepNumTextDone,
                      ]}>
                      {stage.stepNum}
                    </Text>
                  </View>

                  <View style={styles.stepTextBlock}>
                    <Text
                      style={[
                        styles.stepTitle,
                        isActive && styles.stepTitleActive,
                      ]}
                      numberOfLines={1}>
                      {stage.title}
                    </Text>
                    <Text
                      style={[
                        styles.stepSub,
                        isActive && styles.stepSubActive,
                      ]}
                      numberOfLines={2}>
                      {stage.sub}
                    </Text>
                  </View>
                </TouchableOpacity>
              );
            })}
          </View>

          <View style={styles.inspBottom}>
            <View style={styles.utilityRow}>
              <Text style={styles.inspBottomLabel}>OVERLAY</Text>
              <TouchableOpacity
                accessibilityRole="button"
                accessibilityLabel="ガイド表示切替"
                activeOpacity={0.8}
                style={styles.guideToggleButton}
                onPress={() => setShowPlacementGuide(prev => !prev)}>
                <Text style={styles.guideToggleButtonText}>
                  {showPlacementGuide ? 'GUIDES ON' : 'GUIDES OFF'}
                </Text>
              </TouchableOpacity>
            </View>

            <Text style={styles.inspBottomLabel}>AUDIO MONITOR</Text>
            <View style={styles.frequencyRow}>
              {AUDIO_MONITOR_BAR_HEIGHTS.slice(0, 24).map((barH, i) => (
                <View
                  key={i}
                  style={[
                    styles.frequencyBar,
                    {
                      height: Math.max(3, Math.round(barH * 0.65)),
                      opacity: Number((0.35 + 0.55 * (barH / 35)).toFixed(2)),
                    },
                  ]}
                />
              ))}
            </View>

            <View style={styles.audioStatusRow}>
              <Text style={styles.audioStatusLeft}>INPUT  /  CH 01</Text>
              <Text style={styles.audioStatusRight}>−18 dB</Text>
            </View>
          </View>
        </View>
      </View>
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
  centerColumn: {
    flex: 1,
    minWidth: 0,
    paddingHorizontal: 14,
    backgroundColor: BREW_THEME.centerBg,
    justifyContent: 'space-between',
  },
  monitorHead: {
    height: 36,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  overlineText: {
    color: BREW_THEME.soft,
    fontSize: 8.5,
    fontWeight: '800',
    letterSpacing: 1.4,
  },
  overlineBold: {
    color: BREW_THEME.oatmeal,
    fontWeight: '800',
  },
  headRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  microStatusRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  liveDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: BREW_THEME.acid,
    marginRight: 6,
  },
  microRecPrefix: {
    color: BREW_THEME.verm,
    fontSize: 8.5,
    fontWeight: '800',
    letterSpacing: 0.8,
  },
  microText: {
    color: BREW_THEME.oatmeal,
    fontSize: 8.5,
    fontWeight: '700',
    letterSpacing: 0.8,
  },
  shotCounter: {
    backgroundColor: BREW_THEME.oatmeal,
    borderWidth: 1,
    borderColor: BREW_THEME.oatmealEdge,
    paddingHorizontal: 7,
    paddingVertical: 3,
    borderRadius: 2,
  },
  shotCounterText: {
    color: BREW_THEME.oatmealInk,
    fontSize: 8.5,
    fontWeight: '800',
    letterSpacing: 1,
  },
  viewfinder: {
    flex: 1,
    minHeight: 140,
    borderWidth: 1,
    borderColor: BREW_THEME.edge,
    backgroundColor: '#241c16',
    overflow: 'hidden',
    position: 'relative',
  },
  viewfinderFallback: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 20,
    gap: 6,
    backgroundColor: '#241c16',
  },
  fallbackTitle: {
    color: BREW_THEME.oatmeal,
    fontSize: 13,
    fontWeight: '800',
  },
  fallbackBody: {
    color: BREW_THEME.soft,
    fontSize: 11,
    textAlign: 'center',
  },
  settingsOverlayCard: {
    position: 'absolute',
    alignSelf: 'center',
    top: 16,
    width: '78%',
    backgroundColor: 'rgba(33, 26, 21, 0.96)',
    borderWidth: 1,
    borderColor: BREW_THEME.cobalt,
    borderRadius: 8,
    padding: 14,
    gap: 6,
    zIndex: 30,
  },
  settingsHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 2,
  },
  settingsTitle: {
    color: BREW_THEME.oatmeal,
    fontSize: 11,
    fontWeight: '800',
    letterSpacing: 0.6,
  },
  settingsCloseBtn: {
    backgroundColor: BREW_THEME.cobalt,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 4,
  },
  settingsCloseText: {
    color: '#ffffff',
    fontSize: 10,
    fontWeight: '700',
  },
  settingsItem: {
    color: BREW_THEME.ivory,
    fontSize: 11,
  },
  inspector: {
    width: 196,
    backgroundColor: BREW_THEME.panel,
    borderLeftWidth: 1,
    borderLeftColor: BREW_THEME.edge,
    justifyContent: 'space-between',
  },
  inspHead: {
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: BREW_THEME.edge,
    backgroundColor: BREW_THEME.inspHeadBg,
  },
  inspSub: {
    color: BREW_THEME.soft,
    fontSize: 8.5,
    fontWeight: '800',
    letterSpacing: 1.5,
  },
  inspSessionRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
    marginTop: 4,
  },
  inspSessionNum: {
    color: BREW_THEME.oatmeal,
    fontSize: 24,
    fontWeight: '800',
    letterSpacing: -0.5,
  },
  inspSessionTotal: {
    color: BREW_THEME.soft,
    fontSize: 9.5,
    fontWeight: '700',
    letterSpacing: 0.7,
    marginLeft: 6,
  },
  progressTrack: {
    marginTop: 8,
    height: 3,
    backgroundColor: BREW_THEME.edge,
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
    backgroundColor: BREW_THEME.cobalt,
  },
  inspBody: {
    flex: 1,
    paddingHorizontal: 14,
    paddingTop: 10,
  },
  inspSectionLabel: {
    color: BREW_THEME.soft,
    fontSize: 8.5,
    fontWeight: '800',
    letterSpacing: 1.5,
    marginBottom: 10,
  },
  stepRow: {
    position: 'relative',
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    paddingBottom: 12,
  },
  stepConnectorLine: {
    position: 'absolute',
    top: 18,
    bottom: 2,
    left: 8.5,
    width: 1,
    backgroundColor: BREW_THEME.edge,
  },
  stepNumCircle: {
    width: 18,
    height: 18,
    borderRadius: 9,
    borderWidth: 1,
    borderColor: BREW_THEME.soft,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: BREW_THEME.panel,
  },
  stepNumCircleActive: {
    backgroundColor: BREW_THEME.cobalt,
    borderColor: BREW_THEME.cobalt,
  },
  stepNumCircleDone: {
    borderColor: BREW_THEME.acid,
  },
  stepNumText: {
    color: BREW_THEME.soft,
    fontSize: 8,
    fontWeight: '800',
  },
  stepNumTextActive: {
    color: '#ffffff',
  },
  stepNumTextDone: {
    color: BREW_THEME.acid,
  },
  stepTextBlock: {
    flex: 1,
  },
  stepTitle: {
    color: BREW_THEME.oatmeal,
    fontSize: 10,
    fontWeight: '800',
    letterSpacing: 0.6,
    marginBottom: 2,
  },
  stepTitleActive: {
    color: BREW_THEME.ivory,
  },
  stepSub: {
    color: BREW_THEME.soft,
    fontSize: 8.5,
    lineHeight: 12,
  },
  stepSubActive: {
    color: BREW_THEME.oatmeal,
  },
  inspBottom: {
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderTopWidth: 1,
    borderTopColor: BREW_THEME.edge,
    backgroundColor: BREW_THEME.inspBottomBg,
  },
  utilityRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 6,
  },
  inspBottomLabel: {
    color: BREW_THEME.soft,
    fontSize: 8.5,
    fontWeight: '800',
    letterSpacing: 1.2,
  },
  guideToggleButton: {
    backgroundColor: BREW_THEME.oatmeal,
    borderWidth: 1,
    borderColor: BREW_THEME.oatmealEdge,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 2,
  },
  guideToggleButtonText: {
    color: BREW_THEME.oatmealInk,
    fontSize: 8,
    fontWeight: '800',
    letterSpacing: 1,
  },
  frequencyRow: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 2.5,
    height: 22,
    marginVertical: 6,
  },
  frequencyBar: {
    width: 4,
    backgroundColor: BREW_THEME.oatmeal,
    borderRadius: 1,
  },
  audioStatusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  audioStatusLeft: {
    color: BREW_THEME.soft,
    fontSize: 8.5,
    fontWeight: '700',
    letterSpacing: 0.7,
  },
  audioStatusRight: {
    color: BREW_THEME.acid,
    fontSize: 8.5,
    fontWeight: '800',
  },
});
