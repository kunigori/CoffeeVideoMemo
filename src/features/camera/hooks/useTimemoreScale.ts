import { useCallback, useEffect, useRef, useState } from 'react';
import {
  createInitialPourStateMachineState,
  finalizePourStateMachine,
  ImmersionIntervalRecord,
  PourIntervalRecord,
  PourPhase,
  PourStateMachineState,
  PurposeWeighingRecord,
  RinseIntervalRecord,
  stepPourStateMachine,
  UnclassifiedWeightChangeRecord,
} from '../../../domain/pourStateMachine';
import {
  calculateMovingAverageFlowRate,
  DEFAULT_FLOW_RATE_WINDOW_MS,
  SCALE_UI_THROTTLE_INTERVAL_MS,
  TelemetryRecord,
  TimestampedWeightSample,
  toVideoSyncedScaleSample,
  VideoSyncedDataGap,
  VideoSyncedPourMarker,
  VideoSyncedScaleLog,
  VideoSyncedScaleSample,
  WeighingPurpose,
} from '../../../domain/timemoreScaleProtocol';
import { getMonotonicTimeMs } from '../services/recordingService';
import {
  TimemoreScaleConnectionState,
  TimemoreScaleSessionController,
} from '../services/timemoreScaleService';

export interface ThrottledScaleUiSnapshot {
  readonly weightGrams: number;
  readonly flowRateGramsPerSec: number;
  readonly batteryPercent: number | null;
  readonly isStable: boolean;
  readonly autoPourPhase: PourPhase;
  readonly autoPourIndex: number;
}

export interface FinishedScaleSyncOutput {
  readonly scaleLog: VideoSyncedScaleLog;
  readonly pourIntervals: readonly PourIntervalRecord[];
  readonly rinsePours: readonly RinseIntervalRecord[];
  readonly immersions: readonly ImmersionIntervalRecord[];
  readonly purposeWeighings: readonly PurposeWeighingRecord[];
  readonly unclassifiedWeightChanges: readonly UnclassifiedWeightChangeRecord[];
  readonly dataGaps: readonly VideoSyncedDataGap[];
  readonly tareCount: number;
  readonly brewStartOffsetMs: number | null;
  readonly brewEndOffsetMs: number | null;
}

export interface BeginRecordingSyncOptions {
  readonly sessionId?: string;
  readonly initialWeighingContext?: WeighingPurpose;
  readonly onTelemetryCheckpoint?: (
    sessionId: string,
    records: readonly TelemetryRecord[],
  ) => void;
}

export interface UseTimemoreScaleResult {
  readonly connectionState: TimemoreScaleConnectionState;
  readonly deviceName: string | null;
  readonly diagnosticMessage: string;
  readonly uiSnapshot: ThrottledScaleUiSnapshot;
  readonly weighingContext: WeighingPurpose;
  readonly pourMarkers: readonly VideoSyncedPourMarker[];
  readonly lastSyncedLog: VideoSyncedScaleLog | null;
  readonly scanAndConnect: () => Promise<boolean>;
  readonly tare: () => Promise<boolean>;
  readonly disconnect: () => Promise<void>;
  readonly handleExtractionCardPress: () => Promise<void>;
  readonly beginRecordingSync: (
    recordingStartMonotonicMs: number,
    startedAtEpochMs: number,
    options?: BeginRecordingSyncOptions,
  ) => void;
  readonly markPourStage: (stageNumber: number) => void;
  readonly setWeighingContext: (purpose: WeighingPurpose) => void;
  readonly finishRecordingSync: (
    endMonotonicMs?: number,
  ) => FinishedScaleSyncOutput;
}

const INITIAL_UI_SNAPSHOT: ThrottledScaleUiSnapshot = {
  weightGrams: 0.0,
  flowRateGramsPerSec: 0.0,
  batteryPercent: null,
  isStable: true,
  autoPourPhase: 'idle',
  autoPourIndex: 0,
};

/**
 * Timemore Black Mirror Dot (TES017) 連携フック
 *
 * 重要設計（30fpsカメラ録画とUI描画のパフォーマンス分離 / 設計書 §03.5・§05.3 / DATA_SCHEMA.md §4）:
 * - スケールから約10Hzで届くパケットはすべて useRef に蓄積し、React State を直接更新しない。
 * - pourStateMachine (純粋状態マシン) で抽出開始・蒸らし・注湯開始/終了・任意投数・リンス・浸漬・落ち切りを判定する。
 * - UI表示用の State 更新は 150ms 間隔（約6.6fps）にスロットリングし、値に変化がある時のみ再描画する。
 * - 録画開始時刻（t = 0）を基準とした TelemetryRecord・VideoSyncedScaleSample・BLE欠損区間を実測事実のみで記録する。
 * - 未接続・未注湯時にダミーの1投目やダミー重量サンプルを捏造しない。
 */
export function useTimemoreScale(options?: {
  readonly enabled?: boolean;
}): UseTimemoreScaleResult {
  const isEnabled = options?.enabled ?? true;
  const controllerRef = useRef<TimemoreScaleSessionController | null>(null);
  if (isEnabled && !controllerRef.current) {
    controllerRef.current = new TimemoreScaleSessionController();
  }

  const [connectionState, setConnectionState] =
    useState<TimemoreScaleConnectionState>('disconnected');
  const [deviceName, setDeviceName] = useState<string | null>(null);
  const [diagnosticMessage, setDiagnosticMessage] = useState<string>(
    'TES017 未接続（03カードをタップして接続 / 底面3秒長押しで白LED高速点滅）',
  );
  const [uiSnapshot, setUiSnapshot] =
    useState<ThrottledScaleUiSnapshot>(INITIAL_UI_SNAPSHOT);
  const [pourMarkers, setPourMarkers] = useState<
    readonly VideoSyncedPourMarker[]
  >([]);
  const [lastSyncedLog, setLastSyncedLog] =
    useState<VideoSyncedScaleLog | null>(null);
  const [weighingContext, setWeighingContextState] =
    useState<WeighingPurpose>('unknown');

  const connectionStateRef =
    useRef<TimemoreScaleConnectionState>('disconnected');
  const deviceNameRef = useRef<string | null>(null);
  const hasReceivedRealPacketRef = useRef<boolean>(false);

  // 高頻度（約10Hz）パケット受信用 Ref（再レンダリングを引き起こさない）
  const latestRealtimeRef = useRef<ThrottledScaleUiSnapshot>(
    INITIAL_UI_SNAPSHOT,
  );
  const isDirtyRef = useRef<boolean>(false);
  const movingWindowRef = useRef<TimestampedWeightSample[]>([]);

  // 30fps動画同期ログ記録 & 抽出イベント状態マシン Ref
  const isRecordingSyncActiveRef = useRef<boolean>(false);
  const recordingStartMonotonicRef = useRef<number | null>(null);
  const recordingStartEpochRef = useRef<number>(0);
  const activeRecordingSessionIdRef = useRef<string | null>(null);
  const checkpointCallbackRef = useRef<
    ((sessionId: string, records: readonly TelemetryRecord[]) => void) | null
  >(null);
  const lastCheckpointMonotonicRef = useRef<number>(0);
  const lastCheckpointCountRef = useRef<number>(0);
  const syncedSamplesRef = useRef<VideoSyncedScaleSample[]>([]);
  const telemetryRecordsRef = useRef<TelemetryRecord[]>([]);
  const bleDataGapsRef = useRef<VideoSyncedDataGap[]>([]);
  const bleDisconnectStartOffsetRef = useRef<number | null>(null);
  const pourMarkersRef = useRef<VideoSyncedPourMarker[]>([]);
  const tareCountRef = useRef<number>(0);
  const lastTareRequestMonotonicRef = useRef<number | null>(null);
  // 第2回レビュー §1: 初期計量用途は必ず unknown（brew_water 初期化による豆計量誤認を防止）
  const weighingContextRef = useRef<WeighingPurpose>('unknown');
  const pourMachineRef = useRef<PourStateMachineState>(
    createInitialPourStateMachineState(),
  );

  // 150ms（約6.6fps）スロットリングUI反映タイマー
  useEffect(() => {
    if (connectionState !== 'connected') {
      return;
    }

    const intervalId = setInterval(() => {
      if (!isDirtyRef.current) {
        return;
      }
      isDirtyRef.current = false;
      const latest = latestRealtimeRef.current;

      setUiSnapshot(prev => {
        const weightDiff = Math.abs(prev.weightGrams - latest.weightGrams);
        const flowDiff = Math.abs(
          prev.flowRateGramsPerSec - latest.flowRateGramsPerSec,
        );
        if (
          weightDiff < 0.05 &&
          flowDiff < 0.05 &&
          prev.batteryPercent === latest.batteryPercent &&
          prev.isStable === latest.isStable &&
          prev.autoPourPhase === latest.autoPourPhase &&
          prev.autoPourIndex === latest.autoPourIndex
        ) {
          return prev;
        }
        return { ...latest };
      });
    }, SCALE_UI_THROTTLE_INTERVAL_MS);

    return () => {
      clearInterval(intervalId);
    };
  }, [connectionState]);

  // アンマウント時の安全なBLE切断（外部共有コントローラ使用時は切断しない）
  useEffect(() => {
    if (!isEnabled) {
      return;
    }
    const ctrl = controllerRef.current;
    return () => {
      ctrl?.disconnect().catch(() => {});
    };
  }, [isEnabled]);

  const getCurrentVideoOffsetMs = useCallback((nowMonotonicMs: number) => {
    if (recordingStartMonotonicRef.current === null) {
      return null;
    }
    return Math.max(
      0,
      Math.round(nowMonotonicMs - recordingStartMonotonicRef.current),
    );
  }, []);

  const scanAndConnect = useCallback(async (): Promise<boolean> => {
    const ctrl = controllerRef.current;
    if (!ctrl) {
      return false;
    }

    return ctrl.scanAndConnect({
      onStateChange: (nextState, nextName, message) => {
        const prevState = connectionStateRef.current;
        connectionStateRef.current = nextState;
        deviceNameRef.current = nextName;
        setConnectionState(nextState);
        setDeviceName(nextName);
        setDiagnosticMessage(message);

        if (
          isRecordingSyncActiveRef.current &&
          recordingStartMonotonicRef.current !== null
        ) {
          const nowMono = getMonotonicTimeMs();
          const offsetMs = Math.max(
            0,
            Math.round(nowMono - recordingStartMonotonicRef.current),
          );
          if (
            (prevState === 'connected' || prevState === 'handshaking') &&
            (nextState === 'disconnected' ||
              nextState === 'reconnecting' ||
              nextState === 'error')
          ) {
            if (bleDisconnectStartOffsetRef.current === null) {
              bleDisconnectStartOffsetRef.current = offsetMs;
            }
            telemetryRecordsRef.current.push({
              kind: 'ble_connection',
              state:
                nextState === 'reconnecting' ? 'reconnecting' : 'disconnected',
              receivedAtMonotonicMs: nowMono,
              videoOffsetMs: offsetMs,
              deviceModel: nextName,
              deviceId: null,
              resolutionGrams: 0.1,
            });
          } else if (nextState === 'connected') {
            const gapStart = bleDisconnectStartOffsetRef.current;
            if (gapStart !== null && offsetMs > gapStart) {
              const gap: VideoSyncedDataGap = {
                startMs: gapStart,
                endMs: offsetMs,
                reason: 'ble_disconnect',
              };
              bleDataGapsRef.current.push(gap);
              telemetryRecordsRef.current.push({
                kind: 'data_gap',
                startVideoOffsetMs: gap.startMs,
                endVideoOffsetMs: gap.endMs,
                reason: gap.reason,
              });
              bleDisconnectStartOffsetRef.current = null;
            }
            telemetryRecordsRef.current.push({
              kind: 'ble_connection',
              state: gapStart !== null ? 'reconnected' : 'connected',
              receivedAtMonotonicMs: nowMono,
              videoOffsetMs: offsetMs,
              deviceModel: nextName,
              deviceId: null,
              resolutionGrams: 0.1,
            });
          }
        }
      },
      onPacketDecoded: packet => {
        const nowMonotonicMs = getMonotonicTimeMs();
        const nowEpochMs = Date.now();
        hasReceivedRealPacketRef.current = true;

        if (packet.isTareAck) {
          movingWindowRef.current = [
            { monotonicMs: nowMonotonicMs, weightGrams: 0.0 },
          ];
        } else {
          const cutoff = nowMonotonicMs - (DEFAULT_FLOW_RATE_WINDOW_MS + 400);
          const filtered = movingWindowRef.current.filter(
            s => s.monotonicMs >= cutoff,
          );
          filtered.push({
            monotonicMs: nowMonotonicMs,
            weightGrams: packet.weightGrams,
          });
          movingWindowRef.current = filtered;
        }

        const smoothedFlow = calculateMovingAverageFlowRate(
          movingWindowRef.current,
          DEFAULT_FLOW_RATE_WINDOW_MS,
        );
        const effectiveFlowRate =
          packet.deviceFlowRateGramsPerSec !== null &&
          packet.deviceFlowRateGramsPerSec > 0 &&
          smoothedFlow === 0
            ? packet.deviceFlowRateGramsPerSec
            : smoothedFlow;

        // 録画中は REC開始時刻 (t = 0) 基準の同期ログ & 自動注湯状態マシンを更新
        if (
          isRecordingSyncActiveRef.current &&
          recordingStartMonotonicRef.current !== null
        ) {
          const currentPurpose = weighingContextRef.current;
          const purposeClassification = {
            purpose: currentPurpose,
            source:
              currentPurpose === 'unknown'
                ? ('unknown' as const)
                : ('user_entered' as const),
            confidence: null,
            modelVersion: null,
          };
          const syncedPoint = toVideoSyncedScaleSample({
            recordingStartMonotonicMs: recordingStartMonotonicRef.current,
            sampleMonotonicMs: nowMonotonicMs,
            sampleEpochMs: nowEpochMs,
            weightGrams: packet.weightGrams,
            flowRateGramsPerSec: effectiveFlowRate,
            isStable: packet.isStable,
            batteryPercent: packet.batteryPercent,
            weighingPurpose: currentPurpose,
          });
          if (syncedPoint) {
            syncedSamplesRef.current.push({
              ...syncedPoint,
              purposeClassification,
            });
            telemetryRecordsRef.current.push({
              kind: 'weight_sample',
              receivedAtMonotonicMs: nowMonotonicMs,
              receivedAtEpochMs: nowEpochMs,
              videoOffsetMs: syncedPoint.timestampMs,
              weightGrams: syncedPoint.weight,
              deviceFlowRateGramsPerSec: packet.deviceFlowRateGramsPerSec,
              computedFlowRateGramsPerSec: smoothedFlow,
              isStable: packet.isStable,
              zeroOffsetGrams: null,
              batteryPercent: packet.batteryPercent,
              weighingPurpose: currentPurpose,
              purposeClassification,
            });

            // 録画中のテレメトリ障害復旧チェックポイント（5秒または40レコード毎）
            const sid = activeRecordingSessionIdRef.current;
            const onCheckpoint = checkpointCallbackRef.current;
            if (
              sid &&
              onCheckpoint &&
              (nowMonotonicMs - lastCheckpointMonotonicRef.current >= 5000 ||
                telemetryRecordsRef.current.length -
                  lastCheckpointCountRef.current >=
                  40)
            ) {
              lastCheckpointMonotonicRef.current = nowMonotonicMs;
              lastCheckpointCountRef.current =
                telemetryRecordsRef.current.length;
              onCheckpoint(sid, [...telemetryRecordsRef.current]);
            }

            // 既に tare() 直後に状態マシンへ Tare を反映済みの場合は二重適用を防止
            const recentlyAppliedTareRequest =
              lastTareRequestMonotonicRef.current !== null &&
              nowMonotonicMs - lastTareRequestMonotonicRef.current < 1000;

            if (packet.isTareAck) {
              telemetryRecordsRef.current.push({
                kind: 'tare_ack',
                receivedAtMonotonicMs: nowMonotonicMs,
                videoOffsetMs: syncedPoint.timestampMs,
                preTareWeightGrams: latestRealtimeRef.current.weightGrams,
              });
              if (!recentlyAppliedTareRequest) {
                tareCountRef.current += 1;
              }
              lastTareRequestMonotonicRef.current = null;
            }

            const prevPourCount = pourMachineRef.current.pours.length;
            const nextMachine = stepPourStateMachine(pourMachineRef.current, {
              timestampMs: syncedPoint.timestampMs,
              weightGrams: syncedPoint.weight,
              flowRateGramsPerSec: syncedPoint.flowRate,
              isTare: packet.isTareAck && !recentlyAppliedTareRequest,
              weighingPurpose: currentPurpose,
            });
            pourMachineRef.current = nextMachine;

            // 任意投数（1投〜5投以上）の自動判定マーカーを上限なしで反映
            if (nextMachine.pours.length > prevPourCount) {
              const newestPour =
                nextMachine.pours[nextMachine.pours.length - 1];
              if (newestPour && newestPour.pourIndex >= 1) {
                const stageNumber = newestPour.pourIndex;
                const autoMarker: VideoSyncedPourMarker = {
                  stageNumber,
                  timestampMs: newestPour.startMs,
                  weightAtMarker: newestPour.startWeightGrams,
                };
                const existingIdx = pourMarkersRef.current.findIndex(
                  m => m.stageNumber === stageNumber,
                );
                if (existingIdx >= 0) {
                  const nextMarkers = [...pourMarkersRef.current];
                  nextMarkers[existingIdx] = autoMarker;
                  pourMarkersRef.current = nextMarkers;
                } else {
                  pourMarkersRef.current = [
                    ...pourMarkersRef.current,
                    autoMarker,
                  ];
                }
                setPourMarkers([...pourMarkersRef.current]);
              }
            }
          }
        }

        latestRealtimeRef.current = {
          weightGrams: packet.weightGrams,
          flowRateGramsPerSec: effectiveFlowRate,
          batteryPercent:
            packet.batteryPercent ?? latestRealtimeRef.current.batteryPercent,
          isStable: packet.isStable,
          autoPourPhase: pourMachineRef.current.phase,
          autoPourIndex: pourMachineRef.current.currentPourIndex,
        };
        isDirtyRef.current = true;
      },
    });
  }, []);

  const tare = useCallback(async (): Promise<boolean> => {
    const ctrl = controllerRef.current;
    if (!ctrl || connectionStateRef.current !== 'connected') {
      return false;
    }
    const preTareWeight = latestRealtimeRef.current.weightGrams;
    const nowMono = getMonotonicTimeMs();
    const offsetMs = getCurrentVideoOffsetMs(nowMono);
    if (isRecordingSyncActiveRef.current) {
      telemetryRecordsRef.current.push({
        kind: 'tare_request',
        receivedAtMonotonicMs: nowMono,
        videoOffsetMs: offsetMs,
        preTareWeightGrams: preTareWeight,
      });
    }
    try {
      const ok = await ctrl.sendTare();
      if (ok) {
        const ackMono = getMonotonicTimeMs();
        const ackOffsetMs = getCurrentVideoOffsetMs(ackMono);
        movingWindowRef.current = [{ monotonicMs: ackMono, weightGrams: 0.0 }];
        if (isRecordingSyncActiveRef.current && ackOffsetMs !== null) {
          lastTareRequestMonotonicRef.current = ackMono;
          tareCountRef.current += 1;
          pourMachineRef.current = stepPourStateMachine(
            pourMachineRef.current,
            {
              timestampMs: ackOffsetMs,
              weightGrams: 0.0,
              flowRateGramsPerSec: 0.0,
              isTare: true,
              weighingPurpose: weighingContextRef.current,
            },
          );
        }
        latestRealtimeRef.current = {
          ...latestRealtimeRef.current,
          weightGrams: 0.0,
          flowRateGramsPerSec: 0.0,
          isStable: true,
          autoPourPhase: pourMachineRef.current.phase,
          autoPourIndex: pourMachineRef.current.currentPourIndex,
        };
        isDirtyRef.current = true;
        setUiSnapshot(latestRealtimeRef.current);
        setDiagnosticMessage('Tare (0.0g ゼロリセット) を送信しました');
      }
      return ok;
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Tare送信に失敗しました。';
      setDiagnosticMessage(msg);
      return false;
    }
  }, [getCurrentVideoOffsetMs]);

  const disconnect = useCallback(async (): Promise<void> => {
    await controllerRef.current?.disconnect();
    connectionStateRef.current = 'disconnected';
    deviceNameRef.current = null;
    setConnectionState('disconnected');
    setDeviceName(null);
    setDiagnosticMessage('TES017 切断済み（タップで再接続）');
  }, []);

  const handleExtractionCardPress = useCallback(async (): Promise<void> => {
    if (connectionState === 'connected') {
      await tare();
    } else if (
      connectionState !== 'scanning' &&
      connectionState !== 'connecting' &&
      connectionState !== 'handshaking' &&
      connectionState !== 'reconnecting'
    ) {
      await scanAndConnect();
    }
  }, [connectionState, tare, scanAndConnect]);

  const setWeighingContext = useCallback(
    (purpose: WeighingPurpose): void => {
      const prev = weighingContextRef.current;
      weighingContextRef.current = purpose;
      setWeighingContextState(purpose);
      if (isRecordingSyncActiveRef.current && prev !== purpose) {
        const nowMono = getMonotonicTimeMs();
        telemetryRecordsRef.current.push({
          kind: 'weighing_context_changed',
          receivedAtMonotonicMs: nowMono,
          videoOffsetMs: getCurrentVideoOffsetMs(nowMono),
          previousPurpose: prev,
          nextPurpose: purpose,
          source: purpose === 'unknown' ? 'unknown' : 'user_entered',
        });
      }
    },
    [getCurrentVideoOffsetMs],
  );

  const beginRecordingSync = useCallback(
    (
      recordingStartMonotonicMs: number,
      startedAtEpochMs: number,
      syncOptions?: BeginRecordingSyncOptions,
    ): void => {
      recordingStartMonotonicRef.current = recordingStartMonotonicMs;
      recordingStartEpochRef.current = startedAtEpochMs;
      activeRecordingSessionIdRef.current = syncOptions?.sessionId ?? null;
      checkpointCallbackRef.current =
        syncOptions?.onTelemetryCheckpoint ?? null;
      lastCheckpointMonotonicRef.current = recordingStartMonotonicMs;
      lastCheckpointCountRef.current = 0;
      // 第3回レビュー §2: 前回撮影の計量用途が次回撮影へ引き継がれないよう必ず unknown へ初期化（明示指定時のみ上書き）
      const initialPurpose = syncOptions?.initialWeighingContext ?? 'unknown';
      weighingContextRef.current = initialPurpose;
      setWeighingContextState(initialPurpose);
      isRecordingSyncActiveRef.current = true;
      pourMachineRef.current = createInitialPourStateMachineState();
      syncedSamplesRef.current = [];
      telemetryRecordsRef.current = [];
      bleDataGapsRef.current = [];
      bleDisconnectStartOffsetRef.current = null;
      tareCountRef.current = 0;
      lastTareRequestMonotonicRef.current = null;
      pourMarkersRef.current = [];
      setPourMarkers([]);

      const isConnected = connectionStateRef.current === 'connected';
      telemetryRecordsRef.current.push({
        kind: 'ble_connection',
        state: isConnected ? 'connected' : 'disconnected',
        receivedAtMonotonicMs: recordingStartMonotonicMs,
        videoOffsetMs: 0,
        deviceModel: isConnected ? deviceNameRef.current : null,
        deviceId: null,
        resolutionGrams: isConnected ? 0.1 : null,
      });

      // スケール実接続済みで実測値を受信済みの場合のみ t=0 初期基準サンプルを記録（未接続時は捏造しない）
      if (isConnected && hasReceivedRealPacketRef.current) {
        const currentWeight = latestRealtimeRef.current.weightGrams;
        const currentFlow = latestRealtimeRef.current.flowRateGramsPerSec;
        const currentPurpose = weighingContextRef.current;
        syncedSamplesRef.current.push({
          timestampMs: 0,
          weight: currentWeight,
          flowRate: currentFlow,
          receivedAtMonotonicMs: recordingStartMonotonicMs,
          receivedAtEpochMs: startedAtEpochMs,
          isStable: latestRealtimeRef.current.isStable,
          batteryPercent: latestRealtimeRef.current.batteryPercent,
          weighingPurpose: currentPurpose,
          purposeClassification: {
            purpose: currentPurpose,
            source: currentPurpose === 'unknown' ? 'unknown' : 'user_entered',
            confidence: null,
            modelVersion: null,
          },
        });
      }
    },
    [],
  );

  const markPourStage = useCallback((stageNumber: number): void => {
    if (
      !isRecordingSyncActiveRef.current ||
      recordingStartMonotonicRef.current === null ||
      !Number.isFinite(stageNumber) ||
      stageNumber < 1
    ) {
      return;
    }
    const normalizedStage = Math.floor(stageNumber);
    const elapsedMs = Math.max(
      0,
      Math.round(getMonotonicTimeMs() - recordingStartMonotonicRef.current),
    );
    const currentWeight = latestRealtimeRef.current.weightGrams;

    const existingIdx = pourMarkersRef.current.findIndex(
      m => m.stageNumber === normalizedStage,
    );
    const marker: VideoSyncedPourMarker = {
      stageNumber: normalizedStage,
      timestampMs: elapsedMs,
      weightAtMarker: currentWeight,
    };

    if (existingIdx >= 0) {
      const updated = [...pourMarkersRef.current];
      updated[existingIdx] = marker;
      pourMarkersRef.current = updated;
    } else {
      pourMarkersRef.current = [...pourMarkersRef.current, marker];
    }
    setPourMarkers([...pourMarkersRef.current]);
  }, []);

  const finishRecordingSync = useCallback(
    (endMonotonicMs?: number): FinishedScaleSyncOutput => {
      isRecordingSyncActiveRef.current = false;
      const elapsedEndMs =
        recordingStartMonotonicRef.current !== null
          ? Math.max(
              0,
              Math.round(
                (endMonotonicMs ?? getMonotonicTimeMs()) -
                  recordingStartMonotonicRef.current,
              ),
            )
          : 0;

      // 録画終了時点でBLE切断中だった場合、切断開始〜録画終了を data_gap として確定記録
      if (
        bleDisconnectStartOffsetRef.current !== null &&
        elapsedEndMs > bleDisconnectStartOffsetRef.current
      ) {
        const openGap: VideoSyncedDataGap = {
          startMs: bleDisconnectStartOffsetRef.current,
          endMs: elapsedEndMs,
          reason: 'ble_disconnect',
        };
        bleDataGapsRef.current.push(openGap);
        telemetryRecordsRef.current.push({
          kind: 'data_gap',
          startVideoOffsetMs: openGap.startMs,
          endVideoOffsetMs: openGap.endMs,
          reason: openGap.reason,
        });
        bleDisconnectStartOffsetRef.current = null;
      }

      const finalizedMachine = finalizePourStateMachine(
        pourMachineRef.current,
        elapsedEndMs,
      );
      pourMachineRef.current = finalizedMachine;

      // 自動判定された投数があればそれを優先し、なければ明示的な手動マーカーのみから構築（未注湯時に捏造しない）
      const pourIntervals: PourIntervalRecord[] =
        finalizedMachine.pours.length > 0
          ? [...finalizedMachine.pours]
          : pourMarkersRef.current.map((marker, idx, arr) => {
              const nextMarker = arr[idx + 1];
              const endMs = nextMarker ? nextMarker.timestampMs : null;
              const endWeight = nextMarker
                ? nextMarker.weightAtMarker
                : latestRealtimeRef.current.weightGrams;
              return {
                pourIndex: marker.stageNumber,
                startMs: marker.timestampMs,
                endMs,
                startWeightGrams: marker.weightAtMarker,
                endWeightGrams: endWeight,
                pouredGrams: Math.max(
                  0,
                  Math.round((endWeight - marker.weightAtMarker) * 10) / 10,
                ),
              };
            });

      const mergedGaps: VideoSyncedDataGap[] = [
        ...bleDataGapsRef.current,
        ...finalizedMachine.dataGaps,
      ].sort((a, b) => a.startMs - b.startMs);

      const wasEverConnected =
        deviceNameRef.current !== null || syncedSamplesRef.current.length > 0;

      const scaleLog: VideoSyncedScaleLog = {
        deviceModel: deviceNameRef.current,
        deviceId: null,
        resolutionGrams: wasEverConnected ? 0.1 : null,
        recordingStartedAtEpochMs: recordingStartEpochRef.current,
        pourMarkers: [...pourMarkersRef.current],
        samples: [...syncedSamplesRef.current],
        telemetryRecords: [...telemetryRecordsRef.current],
        dataGaps: mergedGaps,
      };
      setLastSyncedLog(scaleLog);

      activeRecordingSessionIdRef.current = null;
      checkpointCallbackRef.current = null;
      // 録画終了時に計量用途を unknown へ戻し、次回撮影への引き継ぎを防止（第3回レビュー §2）
      weighingContextRef.current = 'unknown';
      setWeighingContextState('unknown');

      return {
        scaleLog,
        pourIntervals,
        rinsePours: [...finalizedMachine.rinsePours],
        immersions: [...finalizedMachine.immersions],
        purposeWeighings: [...finalizedMachine.purposeWeighings],
        unclassifiedWeightChanges: [
          ...finalizedMachine.unclassifiedWeightChanges,
        ],
        dataGaps: mergedGaps,
        tareCount: tareCountRef.current,
        brewStartOffsetMs:
          finalizedMachine.brewStartOffsetMs ??
          (pourIntervals[0]?.startMs ?? null),
        brewEndOffsetMs: finalizedMachine.brewEndOffsetMs,
      };
    },
    [],
  );

  return {
    connectionState,
    deviceName,
    diagnosticMessage,
    uiSnapshot,
    weighingContext,
    pourMarkers,
    lastSyncedLog,
    scanAndConnect,
    tare,
    disconnect,
    handleExtractionCardPress,
    beginRecordingSync,
    markPourStage,
    setWeighingContext,
    finishRecordingSync,
  };
}
