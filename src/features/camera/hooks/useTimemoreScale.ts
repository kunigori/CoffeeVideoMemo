import { useCallback, useEffect, useRef, useState } from 'react';
import {
  createInitialPourStateMachineState,
  finalizePourStateMachine,
  PourIntervalRecord,
  PourPhase,
  PourStateMachineState,
  stepPourStateMachine,
} from '../../../domain/pourStateMachine';
import {
  calculateMovingAverageFlowRate,
  DEFAULT_FLOW_RATE_WINDOW_MS,
  SCALE_UI_THROTTLE_INTERVAL_MS,
  TimestampedWeightSample,
  toVideoSyncedScaleSample,
  VideoSyncedPourMarker,
  VideoSyncedScaleLog,
  VideoSyncedScaleSample,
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
  readonly brewStartOffsetMs: number;
}

export interface UseTimemoreScaleResult {
  readonly connectionState: TimemoreScaleConnectionState;
  readonly deviceName: string | null;
  readonly diagnosticMessage: string;
  readonly uiSnapshot: ThrottledScaleUiSnapshot;
  readonly pourMarkers: readonly VideoSyncedPourMarker[];
  readonly lastSyncedLog: VideoSyncedScaleLog | null;
  readonly scanAndConnect: () => Promise<boolean>;
  readonly tare: () => Promise<boolean>;
  readonly disconnect: () => Promise<void>;
  readonly handleExtractionCardPress: () => Promise<void>;
  readonly beginRecordingSync: (
    recordingStartMonotonicMs: number,
    startedAtEpochMs: number,
  ) => void;
  readonly markPourStage: (stageNumber: 1 | 2 | 3) => void;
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
 * 重要設計（30fpsカメラ録画とUI描画のパフォーマンス分離 / 設計書 §03.5・§05.3）:
 * - スケールから約10Hzで届くパケットはすべて useRef に蓄積し、React State を直接更新しない。
 * - pourStateMachine (純粋状態マシン) で抽出開始・蒸らし・注湯開始/終了・投数切替を自動判定する。
 * - UI表示用の State 更新は 150ms 間隔（約6.6fps）にスロットリングし、値に変化がある時のみ再描画する。
 * - 録画開始時刻（t = 0）を基準とした { timestampMs, weight, flowRate } 配列と投数区間を同期記録する。
 */
export function useTimemoreScale(): UseTimemoreScaleResult {
  const controllerRef = useRef<TimemoreScaleSessionController | null>(null);
  if (!controllerRef.current) {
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
  const syncedSamplesRef = useRef<VideoSyncedScaleSample[]>([]);
  const pourMarkersRef = useRef<VideoSyncedPourMarker[]>([]);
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

  // アンマウント時の安全なBLE切断
  useEffect(() => {
    const ctrl = controllerRef.current;
    return () => {
      ctrl?.disconnect().catch(() => {});
    };
  }, []);

  const scanAndConnect = useCallback(async (): Promise<boolean> => {
    const ctrl = controllerRef.current;
    if (!ctrl) {
      return false;
    }

    return ctrl.scanAndConnect({
      onStateChange: (nextState, nextName, message) => {
        setConnectionState(nextState);
        setDeviceName(nextName);
        setDiagnosticMessage(message);
      },
      onPacketDecoded: packet => {
        const nowMonotonicMs = getMonotonicTimeMs();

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
          const syncedPoint = toVideoSyncedScaleSample({
            recordingStartMonotonicMs: recordingStartMonotonicRef.current,
            sampleMonotonicMs: nowMonotonicMs,
            weightGrams: packet.weightGrams,
            flowRateGramsPerSec: effectiveFlowRate,
          });
          if (syncedPoint) {
            syncedSamplesRef.current.push(syncedPoint);
            const prevPourCount = pourMachineRef.current.pours.length;
            const nextMachine = stepPourStateMachine(pourMachineRef.current, {
              timestampMs: syncedPoint.timestampMs,
              weightGrams: syncedPoint.weight,
              flowRateGramsPerSec: syncedPoint.flowRate,
              isTare: packet.isTareAck,
            });
            pourMachineRef.current = nextMachine;

            // 自動判定で新しい投数が開始されたらマーカーへ反映
            if (nextMachine.pours.length > prevPourCount) {
              const newestPour =
                nextMachine.pours[nextMachine.pours.length - 1];
              if (
                newestPour &&
                newestPour.pourIndex >= 1 &&
                newestPour.pourIndex <= 3
              ) {
                const stageNumber = newestPour.pourIndex as 1 | 2 | 3;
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
    if (!ctrl || connectionState !== 'connected') {
      return false;
    }
    try {
      const ok = await ctrl.sendTare();
      if (ok) {
        const nowMs = getMonotonicTimeMs();
        movingWindowRef.current = [{ monotonicMs: nowMs, weightGrams: 0.0 }];
        latestRealtimeRef.current = {
          ...latestRealtimeRef.current,
          weightGrams: 0.0,
          flowRateGramsPerSec: 0.0,
          isStable: true,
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
  }, [connectionState]);

  const disconnect = useCallback(async (): Promise<void> => {
    await controllerRef.current?.disconnect();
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

  const beginRecordingSync = useCallback(
    (recordingStartMonotonicMs: number, startedAtEpochMs: number): void => {
      recordingStartMonotonicRef.current = recordingStartMonotonicMs;
      recordingStartEpochRef.current = startedAtEpochMs;
      isRecordingSyncActiveRef.current = true;
      pourMachineRef.current = createInitialPourStateMachineState();

      const currentWeight = latestRealtimeRef.current.weightGrams;
      const currentFlow = latestRealtimeRef.current.flowRateGramsPerSec;

      syncedSamplesRef.current = [
        {
          timestampMs: 0,
          weight: currentWeight,
          flowRate: currentFlow,
        },
      ];
      const initialMarker: VideoSyncedPourMarker = {
        stageNumber: 1,
        timestampMs: 0,
        weightAtMarker: currentWeight,
      };
      pourMarkersRef.current = [initialMarker];
      setPourMarkers([initialMarker]);
    },
    [],
  );

  const markPourStage = useCallback((stageNumber: 1 | 2 | 3): void => {
    if (
      !isRecordingSyncActiveRef.current ||
      recordingStartMonotonicRef.current === null
    ) {
      return;
    }
    const elapsedMs = Math.max(
      0,
      Math.round(getMonotonicTimeMs() - recordingStartMonotonicRef.current),
    );
    const currentWeight = latestRealtimeRef.current.weightGrams;

    const existingIdx = pourMarkersRef.current.findIndex(
      m => m.stageNumber === stageNumber,
    );
    const marker: VideoSyncedPourMarker = {
      stageNumber,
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

      const finalizedMachine = finalizePourStateMachine(
        pourMachineRef.current,
        elapsedEndMs,
      );
      pourMachineRef.current = finalizedMachine;

      // 自動判定された投数があればそれを優先し、スケール未接続時は手動マーカーから区間を構築
      const pourIntervals: PourIntervalRecord[] =
        finalizedMachine.pours.length > 0
          ? [...finalizedMachine.pours]
          : pourMarkersRef.current.map((marker, idx, arr) => {
              const nextMarker = arr[idx + 1];
              const endMs = nextMarker ? nextMarker.timestampMs : elapsedEndMs;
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

      const scaleLog: VideoSyncedScaleLog = {
        deviceModel: 'TES017',
        recordingStartedAtEpochMs: recordingStartEpochRef.current,
        pourMarkers: [...pourMarkersRef.current],
        samples: [...syncedSamplesRef.current],
      };
      setLastSyncedLog(scaleLog);

      return {
        scaleLog,
        pourIntervals,
        brewStartOffsetMs:
          finalizedMachine.brewStartOffsetMs ?? pourIntervals[0]?.startMs ?? 0,
      };
    },
    [],
  );

  return {
    connectionState,
    deviceName,
    diagnosticMessage,
    uiSnapshot,
    pourMarkers,
    lastSyncedLog,
    scanAndConnect,
    tare,
    disconnect,
    handleExtractionCardPress,
    beginRecordingSync,
    markPourStage,
    finishRecordingSync,
  };
}
