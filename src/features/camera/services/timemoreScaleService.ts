import { PermissionsAndroid, Platform } from 'react-native';
import {
  buildTimemoreUnitReadCommand,
  buildTimemoreTareCommand,
  DecodedScalePacket,
  createTimemoreNotificationReader,
  isTimemoreScaleDevice,
  TIMEMORE_NOTIFY_CHAR_UUID,
  TIMEMORE_SERVICE_UUID,
  TIMEMORE_WRITE_CHAR_UUID,
} from '../../../domain/timemoreScaleProtocol';
import { logDiagnostic } from '../../../shared/diagnostics/diagnosticLogger';

export type TimemoreScaleConnectionState =
  | 'disconnected'
  | 'scanning'
  | 'connecting'
  | 'handshaking'
  | 'connected'
  | 'reconnecting'
  | 'bluetooth-off'
  | 'ble-unavailable'
  | 'permission-denied'
  | 'error';

export type BlePowerState =
  | 'PoweredOn'
  | 'PoweredOff'
  | 'Unauthorized'
  | 'Unsupported'
  | 'Resetting'
  | 'Unknown';

export const DEFAULT_RECONNECT_BACKOFF_MS: readonly number[] = [
  1500, 3000, 6000,
];

export interface DiscoveredBleScaleDevice {
  readonly id: string;
  readonly name: string | null;
  readonly localName?: string | null;
  readonly serviceUUIDs?: readonly string[] | null;
}

export interface TimemoreScaleBleAdapter {
  isAvailable: () => boolean;
  getBlePowerState?: () => Promise<BlePowerState>;
  onPowerStateChange?: (
    listener: (state: BlePowerState) => void,
  ) => { remove: () => void };
  startScan: (
    onDeviceFound: (device: DiscoveredBleScaleDevice) => void,
    onError: (error: Error) => void,
  ) => void;
  stopScan: () => void;
  connectAndSubscribe: (
    deviceId: string,
    onNotificationBase64: (base64Payload: string) => void,
    onDisconnected: (error: Error | null) => void,
  ) => Promise<void>;
  writeCommandBase64: (deviceId: string, base64Payload: string) => Promise<void>;
  disconnectDevice: (deviceId: string) => Promise<void>;
}

/**
 * Android 12+ (API 31+) の BLUETOOTH_SCAN / BLUETOOTH_CONNECT ランタイム権限要求
 */
export async function requestBleRuntimePermissions(): Promise<boolean> {
  if (Platform.OS !== 'android') {
    return true;
  }

  try {
    const apiLevel =
      typeof Platform.Version === 'number'
        ? Platform.Version
        : parseInt(String(Platform.Version), 10);

    if (apiLevel >= 31) {
      const scanPerm = PermissionsAndroid.PERMISSIONS.BLUETOOTH_SCAN;
      const connectPerm = PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT;
      if (!scanPerm || !connectPerm) {
        return true;
      }
      const results = await PermissionsAndroid.requestMultiple([
        scanPerm,
        connectPerm,
      ]);
      return (
        results[scanPerm] === PermissionsAndroid.RESULTS.GRANTED &&
        results[connectPerm] === PermissionsAndroid.RESULTS.GRANTED
      );
    }

    const fineLoc = PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION;
    if (!fineLoc) {
      return true;
    }
    const status = await PermissionsAndroid.request(fineLoc);
    return status === PermissionsAndroid.RESULTS.GRANTED;
  } catch {
    return false;
  }
}

interface DynamicBlePlxDevice {
  id: string;
  name: string | null;
  localName?: string | null;
  serviceUUIDs?: string[] | null;
  discoverAllServicesAndCharacteristics: () => Promise<DynamicBlePlxDevice>;
  writeCharacteristicWithoutResponseForService: (
    serviceUUID: string,
    characteristicUUID: string,
    valueBase64: string,
  ) => Promise<unknown>;
  monitorCharacteristicForService: (
    serviceUUID: string,
    characteristicUUID: string,
    listener: (
      error: Error | null,
      characteristic: { value?: string | null } | null,
    ) => void,
  ) => { remove: () => void };
}

interface DynamicBlePlxManager {
  state?: () => Promise<string>;
  onStateChange?: (
    listener: (state: string) => void,
    emitCurrentState?: boolean,
  ) => { remove: () => void };
  startDeviceScan: (
    uuids: string[] | null,
    options: { allowDuplicates?: boolean } | null,
    listener: (error: Error | null, device: DynamicBlePlxDevice | null) => void,
  ) => void;
  stopDeviceScan: () => void;
  connectToDevice: (
    deviceId: string,
    options?: { autoConnect?: boolean; timeout?: number },
  ) => Promise<DynamicBlePlxDevice>;
  onDeviceDisconnected: (
    deviceId: string,
    listener: (error: Error | null, device: DynamicBlePlxDevice | null) => void,
  ) => { remove: () => void };
  writeCharacteristicWithoutResponseForDevice: (
    deviceId: string,
    serviceUUID: string,
    characteristicUUID: string,
    valueBase64: string,
  ) => Promise<unknown>;
  cancelDeviceConnection: (deviceId: string) => Promise<unknown>;
}

declare const require: (moduleId: string) => unknown;

function tryCreateBlePlxManager(): DynamicBlePlxManager | null {
  try {
    // react-native-ble-plx が導入されている場合のみ動的にインスタンス化する
    const blePlx = require('react-native-ble-plx') as {
      BleManager?: new () => DynamicBlePlxManager;
    };
    if (blePlx && typeof blePlx.BleManager === 'function') {
      return new blePlx.BleManager();
    }
    return null;
  } catch {
    return null;
  }
}

export function createDefaultBlePlxScaleAdapter(): TimemoreScaleBleAdapter {
  let managerInstance: DynamicBlePlxManager | null = null;
  let notifySubscription: { remove: () => void } | null = null;
  let disconnectSubscription: { remove: () => void } | null = null;

  const getManager = (): DynamicBlePlxManager | null => {
    if (!managerInstance) {
      managerInstance = tryCreateBlePlxManager();
    }
    return managerInstance;
  };

  return {
    isAvailable(): boolean {
      return getManager() !== null;
    },

    async getBlePowerState(): Promise<BlePowerState> {
      const mgr = getManager();
      if (!mgr || typeof mgr.state !== 'function') {
        return 'Unknown';
      }
      try {
        const s = await mgr.state();
        if (
          s === 'PoweredOn' ||
          s === 'PoweredOff' ||
          s === 'Unauthorized' ||
          s === 'Unsupported' ||
          s === 'Resetting'
        ) {
          return s;
        }
        return 'Unknown';
      } catch {
        return 'Unknown';
      }
    },

    onPowerStateChange(listener): { remove: () => void } {
      const mgr = getManager();
      if (!mgr || typeof mgr.onStateChange !== 'function') {
        return { remove: () => {} };
      }
      return mgr.onStateChange(raw => {
        const mapped: BlePowerState =
          raw === 'PoweredOn' ||
          raw === 'PoweredOff' ||
          raw === 'Unauthorized' ||
          raw === 'Unsupported' ||
          raw === 'Resetting'
            ? raw
            : 'Unknown';
        listener(mapped);
      }, false);
    },

    startScan(onDeviceFound, onError): void {
      const mgr = getManager();
      if (!mgr) {
        onError(
          new Error(
            'react-native-ble-plx がまだリンクされていません。npm i react-native-ble-plx 後に再ビルドしてください。',
          ),
        );
        return;
      }

      // サービスUUIDまたはデバイス名（TES017 / Timemore / dot）の両方で検出できるよう全スキャン＋フィルタを行う
      mgr.startDeviceScan(
        null,
        { allowDuplicates: false },
        (error, scannedDevice) => {
          if (error) {
            onError(error);
            return;
          }
          if (!scannedDevice) {
            return;
          }
          if (
            isTimemoreScaleDevice({
              name: scannedDevice.name,
              localName: scannedDevice.localName,
              serviceUUIDs: scannedDevice.serviceUUIDs,
            })
          ) {
            onDeviceFound({
              id: scannedDevice.id,
              name: scannedDevice.name ?? scannedDevice.localName ?? 'TES017',
              localName: scannedDevice.localName,
              serviceUUIDs: scannedDevice.serviceUUIDs,
            });
          }
        },
      );
    },

    stopScan(): void {
      getManager()?.stopDeviceScan();
    },

    async connectAndSubscribe(
      deviceId,
      onNotificationBase64,
      onDisconnected,
    ): Promise<void> {
      const mgr = getManager();
      if (!mgr) {
        throw new Error('BLEマネージャーが利用できません。');
      }

      notifySubscription?.remove();
      disconnectSubscription?.remove();

      const connectedDevice = await mgr.connectToDevice(deviceId, {
        autoConnect: false,
        timeout: 10000,
      });
      await connectedDevice.discoverAllServicesAndCharacteristics();

      disconnectSubscription = mgr.onDeviceDisconnected(deviceId, err => {
        onDisconnected(err);
      });

      // 1. 0xFFF1 (Notify) の購読を開始
      notifySubscription = connectedDevice.monitorCharacteristicForService(
        TIMEMORE_SERVICE_UUID,
        TIMEMORE_NOTIFY_CHAR_UUID,
        (err, characteristic) => {
          if (err) {
            onDisconnected(err);
            return;
          }
          if (!characteristic?.value) {
            return;
          }
          onNotificationBase64(characteristic.value);
        },
      );

    },

    async writeCommandBase64(deviceId, base64Payload): Promise<void> {
      const mgr = getManager();
      if (!mgr) {
        throw new Error('BLEマネージャーが利用できません。');
      }
      await mgr.writeCharacteristicWithoutResponseForDevice(
        deviceId,
        TIMEMORE_SERVICE_UUID,
        TIMEMORE_WRITE_CHAR_UUID,
        base64Payload,
      );
    },

    async disconnectDevice(deviceId): Promise<void> {
      notifySubscription?.remove();
      notifySubscription = null;
      disconnectSubscription?.remove();
      disconnectSubscription = null;
      await getManager()?.cancelDeviceConnection(deviceId);
    },
  };
}

let activeScaleBleAdapter: TimemoreScaleBleAdapter =
  createDefaultBlePlxScaleAdapter();

export function setTimemoreScaleBleAdapter(
  adapter: TimemoreScaleBleAdapter | null,
): void {
  activeScaleBleAdapter = adapter ?? createDefaultBlePlxScaleAdapter();
}

export function getTimemoreScaleBleAdapter(): TimemoreScaleBleAdapter {
  return activeScaleBleAdapter;
}

export interface TimemoreScaleSessionCallbacks {
  onStateChange: (
    state: TimemoreScaleConnectionState,
    deviceName: string | null,
    diagnosticMessage: string,
  ) => void;
  onPacketDecoded: (packet: DecodedScalePacket) => void;
}

export interface TimemoreReconnectOptions {
  readonly backoffDelaysMs?: readonly number[];
}

/**
 * Timemore Black Mirror Dot (TES017) のスキャン・接続・ハンドシェイク・Tare送信・
 * Bluetooth PoweredOff検知・予期せぬ切断時の指数バックオフ自動再接続を管理するセッションコントローラ
 */
export class TimemoreScaleSessionController {
  private connectedDeviceId: string | null = null;
  private activeDeviceId: string | null = null;
  private connectionAttempt = 0;
  private stopMeasurement: (() => void) | null = null;
  private resolveTare: ((success: boolean) => void) | null = null;
  private lastKnownDeviceId: string | null = null;
  private lastKnownDeviceName: string | null = null;
  private cancelScan: (() => void) | null = null;
  private scanTimeoutId: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimeoutId: ReturnType<typeof setTimeout> | null = null;
  private powerStateSub: { remove: () => void } | null = null;
  private isConnecting = false;
  private manualDisconnectRequested = false;
  private reconnectAttempt = 0;
  private readonly backoffDelaysMs: readonly number[];

  constructor(options?: TimemoreReconnectOptions) {
    this.backoffDelaysMs =
      options?.backoffDelaysMs ?? DEFAULT_RECONNECT_BACKOFF_MS;
  }

  public async scanAndConnect(
    callbacks: TimemoreScaleSessionCallbacks,
    scanTimeoutMs: number = 10000,
  ): Promise<boolean> {
    const adapter = getTimemoreScaleBleAdapter();
    this.manualDisconnectRequested = false;
    this.clearReconnectTimeout();
    this.reconnectAttempt = 0;

    if (!adapter.isAvailable()) {
      const msg =
        'BLE未リンク (npm i react-native-ble-plx 要) / 底面3秒長押しで白LED高速点滅';
      callbacks.onStateChange('ble-unavailable', null, msg);
      logDiagnostic({
        category: 'ble',
        level: 'warn',
        code: 'ble/unavailable',
        message: msg,
      });
      return false;
    }

    // Bluetooth 電源状態確認（PoweredOff 検知）
    if (typeof adapter.getBlePowerState === 'function') {
      const powerState = await adapter.getBlePowerState();
      if (powerState === 'PoweredOff') {
        const msg =
          'BluetoothがOFFです。端末の設定からBluetoothをONにしてから再試行してください。';
        callbacks.onStateChange('bluetooth-off', null, msg);
        logDiagnostic({
          category: 'ble',
          level: 'warn',
          code: 'ble/powered-off',
          message: msg,
        });
        return false;
      }
      if (powerState === 'Unauthorized') {
        const msg =
          'Bluetooth権限が許可されていません。端末の設定から許可してください。';
        callbacks.onStateChange('permission-denied', null, msg);
        logDiagnostic({
          category: 'ble',
          level: 'warn',
          code: 'ble/unauthorized',
          message: msg,
        });
        return false;
      }
    }

    const granted = await requestBleRuntimePermissions();
    if (!granted) {
      const msg = 'Bluetooth権限が拒否されました。設定から許可してください。';
      callbacks.onStateChange('permission-denied', null, msg);
      logDiagnostic({
        category: 'ble',
        level: 'warn',
        code: 'ble/permission-denied',
        message: msg,
      });
      return false;
    }

    // Bluetooth 電源OFFへの動的変化を監視
    this.powerStateSub?.remove();
    if (typeof adapter.onPowerStateChange === 'function') {
      this.powerStateSub = adapter.onPowerStateChange(nextPower => {
        if (nextPower === 'PoweredOff') {
          this.cancelScan?.();
          this.clearReconnectTimeout();
          this.connectedDeviceId = null;
          this.connectionAttempt += 1;
          this.activeDeviceId = null;
          this.stopMeasurement?.();
          adapter.stopScan();
          const msg =
            'BluetoothがOFFになりました。設定でBluetoothをONにして再接続してください。';
          callbacks.onStateChange('bluetooth-off', null, msg);
          logDiagnostic({
            category: 'ble',
            level: 'warn',
            code: 'ble/powered-off-runtime',
            message: msg,
          });
        }
      });
    }

    this.clearScanTimeout();
    this.isConnecting = false;
    callbacks.onStateChange(
      'scanning',
      null,
      'TES017 (0xFFF0) をスキャン中... 底面3秒長押しで白LED高速点滅にしてください',
    );

    return new Promise<boolean>(resolve => {
      let settled = false;
      const finish = (ok: boolean) => {
        if (!settled) {
          settled = true;
          this.clearScanTimeout();
          this.cancelScan = null;
          resolve(ok);
        }
      };

      this.cancelScan = () => finish(false);
      this.scanTimeoutId = setTimeout(() => {
        adapter.stopScan();
        callbacks.onStateChange(
          'disconnected',
          null,
          'TES017が見つかりません。底面ボタンを3秒長押しして白LED高速点滅（ペアリングモード）を確認してください。',
        );
        finish(false);
      }, scanTimeoutMs);

      adapter.startScan(
        device => {
          if (settled || this.isConnecting || this.manualDisconnectRequested) {
            return;
          }
          this.isConnecting = true;
          adapter.stopScan();
          this.clearScanTimeout();

          const displayName = device.name ?? 'Timemore TES017';
          this.connectDevice(
            device.id,
            displayName,
            callbacks,
          )
            .then(ok => {
              finish(ok);
            })
            .catch(() => {
              finish(false);
            });
        },
        err => {
          adapter.stopScan();
          callbacks.onStateChange('error', null, err.message);
          logDiagnostic({
            category: 'ble',
            level: 'error',
            code: 'ble/scan-error',
            message: err.message,
          });
          finish(false);
        },
      );
    });
  }

  private async connectDevice(
    deviceId: string,
    displayName: string,
    callbacks: TimemoreScaleSessionCallbacks,
  ): Promise<boolean> {
    const adapter = getTimemoreScaleBleAdapter();
    callbacks.onStateChange(
      'connecting',
      displayName,
      `${displayName} へ接続中...`,
    );

    const attempt = ++this.connectionAttempt;
    this.activeDeviceId = deviceId;
    const readNotifications = createTimemoreNotificationReader();
    let batteryPercent: number | null = null;
    let linked = false;
    let unit: 'g' | 'oz' | null = null;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let settleFirstSample: (success: boolean) => void = () => {};
    const firstSample = new Promise<boolean>(resolve => {
      settleFirstSample = resolve;
    });
    const active = () =>
      this.connectionAttempt === attempt && !this.manualDisconnectRequested;
    const stop = () => {
      clearTimeout(timeout);
      settleFirstSample(false);
      this.resolveTare?.(false);
    };
    this.stopMeasurement = stop;
    const failed = (error: Error | null) => {
      if (!active()) {
        return;
      }
      const wasMeasuring = this.connectedDeviceId === deviceId;
      this.connectionAttempt += 1;
      this.connectedDeviceId = null;
      this.activeDeviceId = null;
      stop();
      const message = error?.message ?? '重量通知が停止しました。';
      callbacks.onStateChange(
        'error',
        displayName,
        `${message} DOTの電源とg単位を確認してください。`,
      );
      logDiagnostic({
        category: 'ble',
        level: 'warn',
        code: 'ble/measurement-lost',
        message,
      });
      adapter.disconnectDevice(deviceId).catch(err =>
        logDiagnostic({category: 'ble', level: 'warn', code: 'ble/disconnect-failed', message: String(err)}),
      ).finally(() => {
        if (wasMeasuring && this.connectionAttempt === attempt + 1 && !this.manualDisconnectRequested) {
          this.scheduleAutoReconnect(callbacks);
        }
      });
    };
    const armTimeout = (ms: number) => {
      clearTimeout(timeout);
      timeout = setTimeout(() => failed(new Error('有効な重量通知を受信できませんでした。')), ms);
    };
    try {
      await adapter.connectAndSubscribe(
        deviceId,
        payload => {
          if (!active()) {
            return;
          }
          for (const frame of readNotifications(payload)) {
            if (!active()) {
              break;
            }
            if (frame.kind === 'unit') {
              unit = frame.unit;
              if (unit === 'oz') {
                failed(new Error('スケールの単位を g に設定して再接続してください。'));
              }
            } else if (frame.kind === 'tare') {
              this.resolveTare?.(frame.success);
            } else if (frame.kind === 'battery') {
              batteryPercent = frame.percent;
            } else if (frame.kind === 'weight' && unit === 'g' && linked) {
              if (this.connectedDeviceId !== deviceId) {
                this.connectedDeviceId = deviceId;
                this.lastKnownDeviceId = deviceId;
                this.lastKnownDeviceName = displayName;
                this.reconnectAttempt = 0;
                callbacks.onStateChange('connected', displayName, '重量計測中（タップでTare）');
                settleFirstSample(true);
              }
              callbacks.onPacketDecoded({...frame.sample, batteryPercent});
              armTimeout(2500);
            }
          }
        },
        failed,
      );
      if (!active()) {
        return false;
      }
      linked = true;
      callbacks.onStateChange('handshaking', displayName, '重量通知を待っています…');
      armTimeout(4000);
      const readUnit = () => adapter.writeCommandBase64(deviceId, buildTimemoreUnitReadCommand().base64);
      await readUnit();
      // 購読設定が完了する前に応答が来る場合に備えた再照会。
      const retry = setInterval(() => {
        if (active() && unit === null) {
          readUnit().catch(failed);
        }
      }, 500);
      try {
        return await firstSample;
      } finally {
        clearInterval(retry);
      }
    } catch (err) {
      failed(err instanceof Error ? err : new Error(String(err)));
      return false;
    }
  }

  private scheduleAutoReconnect(
    callbacks: TimemoreScaleSessionCallbacks,
  ): void {
    const targetId = this.lastKnownDeviceId;
    const targetName = this.lastKnownDeviceName ?? 'Timemore TES017';
    if (
      this.manualDisconnectRequested ||
      !targetId ||
      this.reconnectAttempt >= this.backoffDelaysMs.length
    ) {
      callbacks.onStateChange(
        'disconnected',
        null,
        'スケールとのBLE接続が切断されました（タップで再接続）。',
      );
      logDiagnostic({
        category: 'ble',
        level: 'warn',
        code: 'ble/reconnect-exhausted',
        message: 'TES017 の自動再接続上限に達しました。',
      });
      return;
    }

    const delayMs = this.backoffDelaysMs[this.reconnectAttempt] ?? 3000;
    this.reconnectAttempt += 1;
    const attemptNo = this.reconnectAttempt;
    const maxAttempts = this.backoffDelaysMs.length;

    callbacks.onStateChange(
      'reconnecting',
      targetName,
      `BLE切断検知: ${targetName} へ自動再接続中 (${attemptNo}/${maxAttempts})...`,
    );
    logDiagnostic({
      category: 'ble',
      level: 'warn',
      code: 'ble/reconnecting',
      message: `TES017 自動再接続 (${attemptNo}/${maxAttempts}, ${delayMs}ms後)`,
    });

    this.clearReconnectTimeout();
    this.reconnectTimeoutId = setTimeout(async () => {
      this.reconnectTimeoutId = null;
      if (this.manualDisconnectRequested) {
        return;
      }
      const ok = await this.connectDevice(
        targetId,
        targetName,
        callbacks,
      );
      if (!ok && !this.manualDisconnectRequested) {
        this.scheduleAutoReconnect(callbacks);
      }
    }, delayMs);
  }

  /**
   * 0xFFF2 (Write) へ風袋引き（Tare / 0.0gリセット）コマンドを送信する
   */
  public async sendTare(): Promise<boolean> {
    const deviceId = this.connectedDeviceId;
    if (!deviceId || this.resolveTare) {
      return false;
    }
    const adapter = getTimemoreScaleBleAdapter();
    const ack = new Promise<boolean>(resolve => {
      const timer = setTimeout(() => this.resolveTare?.(false), 2000);
      this.resolveTare = success => {
        clearTimeout(timer);
        this.resolveTare = null;
        resolve(success);
      };
    });
    try {
      await adapter.writeCommandBase64(deviceId, buildTimemoreTareCommand().base64);
      return await ack;
    } catch (err) {
      this.cancelTare();
      throw err;
    }
  }

  private cancelTare(): void {
    this.resolveTare?.(false);
  }

  public async disconnect(): Promise<void> {
    this.manualDisconnectRequested = true;
    this.connectionAttempt += 1;
    this.stopMeasurement?.();
    this.cancelScan?.();
    this.clearReconnectTimeout();
    this.powerStateSub?.remove();
    this.powerStateSub = null;
    const adapter = getTimemoreScaleBleAdapter();
    adapter.stopScan();
    const targetId = this.activeDeviceId;
    this.activeDeviceId = null;
    this.connectedDeviceId = null;
    if (targetId) {
      await adapter.disconnectDevice(targetId);
    }
  }

  public getConnectedDeviceId(): string | null {
    return this.connectedDeviceId;
  }

  private clearScanTimeout(): void {
    if (this.scanTimeoutId !== null) {
      clearTimeout(this.scanTimeoutId);
      this.scanTimeoutId = null;
    }
  }

  private clearReconnectTimeout(): void {
    if (this.reconnectTimeoutId !== null) {
      clearTimeout(this.reconnectTimeoutId);
      this.reconnectTimeoutId = null;
    }
  }
}
