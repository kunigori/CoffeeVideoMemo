/* eslint-disable no-bitwise */
import {
  buildTimemoreUnitReadCommand,
  createTimemoreNotificationReader,
  buildTimemoreTareCommand,
  buildTimemoreTelemetryPacketForTest,
  calculateMovingAverageFlowRate,
  decodeBase64ToBytes,
  decodeTimemoreScalePacket,
  encodeBytesToBase64,
  isTimemoreScaleDevice,
  TIMEMORE_SERVICE_UUID,
  toVideoSyncedScaleSample,
} from '../src/domain/timemoreScaleProtocol';
import {
  setTimemoreScaleBleAdapter,
  TimemoreScaleBleAdapter,
  TimemoreScaleSessionController,
} from '../src/features/camera/services/timemoreScaleService';

describe('timemoreScaleProtocol & timemoreScaleService (TES017)', () => {
  afterEach(() => {
    setTimemoreScaleBleAdapter(null);
  });

  it('identifies Timemore Black Mirror Dot (TES017) by service UUID 0xFFF0 or device name', () => {
    expect(
      isTimemoreScaleDevice({
        name: null,
        serviceUUIDs: [TIMEMORE_SERVICE_UUID],
      }),
    ).toBe(true);

    expect(
      isTimemoreScaleDevice({
        name: 'TIMEMORE Dot TES017',
        serviceUUIDs: [],
      }),
    ).toBe(true);

    expect(
      isTimemoreScaleDevice({
        name: 'Other BLE Speaker',
        serviceUUIDs: ['0000180a-0000-1000-8000-00805f9b34fb'],
      }),
    ).toBe(false);
  });

  it('encodes and decodes Base64 telemetry packets and verifies CRC checksum', () => {
    const packet = buildTimemoreTelemetryPacketForTest({
      weightGrams: 46.2,
      flowRateGramsPerSec: 2.4,
    });

    const roundtripBytes = decodeBase64ToBytes(
      encodeBytesToBase64(packet.bytes),
    );
    expect(Array.from(roundtripBytes)).toEqual(Array.from(packet.bytes));

    const decoded = decodeTimemoreScalePacket(packet.base64);
    expect(decoded).not.toBeNull();
    expect(decoded?.checksumValid).toBe(true);
    expect(decoded?.weightGrams).toBe(46.2);
    expect(decoded?.deviceFlowRateGramsPerSec).toBe(2.4);
    expect(decoded?.batteryPercent).toBeNull();
    expect(decoded?.isStable).toBe(false);

    // 末尾CRCバイトを破損させたパケットは拒否されること
    const corrupted = new Uint8Array(packet.bytes);
    corrupted[corrupted.length - 1] ^= 0xff;
    expect(decodeTimemoreScalePacket(corrupted)).toBeNull();
  });

  it('decodes negative weights when sign bit is set', () => {
    const negativePacket = buildTimemoreTelemetryPacketForTest({
      weightGrams: -15.3,
      flowRateGramsPerSec: 0,
    });

    const decoded = decodeTimemoreScalePacket(negativePacket.base64);
    expect(decoded).not.toBeNull();
    expect(decoded?.weightGrams).toBe(-15.3);
    expect(decoded?.isStable).toBe(false);
  });

  it('reads the public DOT capture across notification boundaries and accepts reserved CRC', () => {
    const reader = createTimemoreNotificationReader();
    const captured = new Uint8Array([0xa5,0x5a,1,1,0,9,0,0,4,0xda,2,0x24,0,0,0,0,0]);
    expect(reader(encodeBytesToBase64(captured.slice(0, 7)))).toEqual([]);
    const tailWithAck = new Uint8Array([...captured.slice(7), 0xa5,0x5a,3,13,0,1,0,0,0]);
    expect(reader(encodeBytesToBase64(tailWithAck))).toEqual([
      {kind: 'weight', sample: expect.objectContaining({
        weightGrams: 124.2, deviceFlowRateGramsPerSec: 54.8, checksumValid: false,
      })},
      {kind: 'tare', success: false},
    ]);
    expect(Array.from(buildTimemoreTareCommand().bytes)).toEqual([0xa5,0x5a,3,13,0,0,0x64,0xd1]);
  });

  it('calculates smoothed moving-average flow rate (g/s) over 800ms window', () => {
    const samples = [
      { monotonicMs: 1000, weightGrams: 10.0 },
      { monotonicMs: 1200, weightGrams: 10.8 },
      { monotonicMs: 1500, weightGrams: 12.0 },
      { monotonicMs: 1800, weightGrams: 13.2 }, // 800msで +3.2g = 4.0 g/s
    ];

    const flowRate = calculateMovingAverageFlowRate(samples, 800);
    expect(flowRate).toBe(4.0);
  });

  it('normalizes scale samples relative to REC start (t = 0)', () => {
    const beforeRec = toVideoSyncedScaleSample({
      recordingStartMonotonicMs: 5000,
      sampleMonotonicMs: 4900,
      weightGrams: 0,
      flowRateGramsPerSec: 0,
    });
    expect(beforeRec).toBeNull();

    const synced = toVideoSyncedScaleSample({
      recordingStartMonotonicMs: 5000,
      sampleMonotonicMs: 6250,
      weightGrams: 46.2,
      flowRateGramsPerSec: 3.1,
    });
    expect(synced).toEqual({
      timestampMs: 1250,
      weight: 46.2,
      flowRate: 3.1,
    });
  });

  it('becomes ready on valid weight and confirms Tare only after an explicit ACK', async () => {
    let capturedNotifyCallback: ((base64: string) => void) | null = null;
    const writeSpy = jest.fn(async (_id: string, payload: string) => {
      if (payload === buildTimemoreUnitReadCommand().base64) {
        capturedNotifyCallback?.(encodeBytesToBase64(new Uint8Array([0xa5,0x5a,2,6,0,1,0,0,0])));
        capturedNotifyCallback?.(buildTimemoreTelemetryPacketForTest({weightGrams: 0}).base64);
      }
    });

    const mockAdapter: TimemoreScaleBleAdapter = {
      isAvailable: () => true,
      startScan: onDeviceFound => {
        onDeviceFound({
          id: 'tes017-device-01',
          name: 'Timemore Dot TES017',
          serviceUUIDs: [TIMEMORE_SERVICE_UUID],
        });
      },
      stopScan: jest.fn(),
      connectAndSubscribe: jest.fn(
        async (_id, onNotificationBase64) => {
          capturedNotifyCallback = onNotificationBase64;
        },
      ),
      writeCommandBase64: writeSpy,
      disconnectDevice: jest.fn().mockResolvedValue(undefined),
    };

    setTimemoreScaleBleAdapter(mockAdapter);

    const controller = new TimemoreScaleSessionController();
    const stateHistory: string[] = [];
    const receivedWeights: number[] = [];

    const connected = await controller.scanAndConnect({
      onStateChange: state => {
        stateHistory.push(state);
      },
      onPacketDecoded: pkt => {
        receivedWeights.push(pkt.weightGrams);
      },
    });

    expect(connected).toBe(true);
    expect(stateHistory).toEqual([
      'scanning',
      'connecting',
      'handshaking',
      'connected',
    ]);
    expect(mockAdapter.connectAndSubscribe).toHaveBeenCalledWith(
      'tes017-device-01',
      expect.any(Function),
      expect.any(Function),
    );

    // Notify (0xFFF1) 受信のシミュレーション
    const samplePacket = buildTimemoreTelemetryPacketForTest({
      weightGrams: 102.5,
      flowRateGramsPerSec: 3.5,
    });
    expect(capturedNotifyCallback).not.toBeNull();
    capturedNotifyCallback!(samplePacket.base64);
    expect(receivedWeights).toEqual([0, 102.5]);

    // Tare (0xFFF2) 送信の検証
    const tarePending = controller.sendTare();
    expect(await controller.sendTare()).toBe(false);
    capturedNotifyCallback!(encodeBytesToBase64(new Uint8Array([0xa5,0x5a,3,13,0,1,1,0,0])));
    await expect(tarePending).resolves.toBe(true);
    expect(receivedWeights).toEqual([0, 102.5]);
    expect(writeSpy).toHaveBeenCalledWith(
      'tes017-device-01',
      buildTimemoreTareCommand().base64,
    );
    await controller.disconnect();
  });

  it('times out without reporting connected if notifications contain no weight', async () => {
    jest.useFakeTimers();
    try {
      setTimemoreScaleBleAdapter({
        isAvailable: () => true,
        startScan: onDeviceFound => onDeviceFound({id: 'dot', name: 'TES017'}),
        stopScan: jest.fn(),
        connectAndSubscribe: jest.fn().mockResolvedValue(undefined),
        writeCommandBase64: jest.fn().mockResolvedValue(undefined),
        disconnectDevice: jest.fn().mockResolvedValue(undefined),
      });
      const controller = new TimemoreScaleSessionController();
      const states: string[] = [];
      const measured = jest.fn();
      const connection = controller.scanAndConnect({
        onStateChange: state => states.push(state),
        onPacketDecoded: measured,
      });
      await jest.advanceTimersByTimeAsync(4100);
      await expect(connection).resolves.toBe(false);
      expect(states).toEqual(['scanning', 'connecting', 'handshaking', 'error']);
      expect(measured).not.toHaveBeenCalled();
      await expect(controller.sendTare()).resolves.toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  it('Bluetooth が PoweredOff の場合はスキャンを開始せず bluetooth-off 状態を返す', async () => {
    const startScanSpy = jest.fn();
    setTimemoreScaleBleAdapter({
      isAvailable: () => true,
      getBlePowerState: jest.fn().mockResolvedValue('PoweredOff'),
      startScan: startScanSpy,
      stopScan: jest.fn(),
      connectAndSubscribe: jest.fn().mockResolvedValue(undefined),
      writeCommandBase64: jest.fn().mockResolvedValue(undefined),
      disconnectDevice: jest.fn().mockResolvedValue(undefined),
    });

    const controller = new TimemoreScaleSessionController();
    const states: string[] = [];
    const ok = await controller.scanAndConnect({
      onStateChange: state => states.push(state),
      onPacketDecoded: jest.fn(),
    });

    expect(ok).toBe(false);
    expect(states).toEqual(['bluetooth-off']);
    expect(startScanSpy).not.toHaveBeenCalled();
  });

  it('予期せぬBLE切断時は指数バックオフで自動再接続し、手動disconnect時は再接続をキャンセルする', async () => {
    jest.useFakeTimers();
    const disconnectRef: { current: ((err: Error | null) => void) | null } = {
      current: null,
    };
    let notify: ((base64: string) => void) | undefined;
    const connectSpy = jest.fn(
      async (
        _id: string,
        _onNotify: (b64: string) => void,
        onDisconnected: (err: Error | null) => void,
      ) => {
        disconnectRef.current = onDisconnected;
        notify = _onNotify;
      },
    );

    setTimemoreScaleBleAdapter({
      isAvailable: () => true,
      getBlePowerState: jest.fn().mockResolvedValue('PoweredOn'),
      startScan: onFound => {
        onFound({ id: 'tes017-reconn', name: 'Timemore TES017' });
      },
      stopScan: jest.fn(),
      connectAndSubscribe: connectSpy,
      writeCommandBase64: jest.fn(async () => {
        notify?.(encodeBytesToBase64(new Uint8Array([0xa5,0x5a,2,6,0,1,0,0,0])));
        notify?.(buildTimemoreTelemetryPacketForTest({weightGrams: 5}).base64);
      }),
      disconnectDevice: jest.fn().mockResolvedValue(undefined),
    });

    const controller = new TimemoreScaleSessionController({
      backoffDelaysMs: [100, 200],
    });
    const states: string[] = [];

    const ok = await controller.scanAndConnect({
      onStateChange: state => states.push(state),
      onPacketDecoded: jest.fn(),
    });
    expect(ok).toBe(true);
    expect(connectSpy).toHaveBeenCalledTimes(1);

    // 予期せぬ切断を発生させる → reconnecting に遷移し 100ms 後に自動再接続
    disconnectRef.current?.(new Error('Link lost'));
    await jest.advanceTimersByTimeAsync(120);
    expect(states).toContain('reconnecting');
    expect(connectSpy).toHaveBeenCalledTimes(2);
    expect(states[states.length - 1]).toBe('connected');

    // 手動切断後は再接続タイマーが走らないこと
    await controller.disconnect();
    disconnectRef.current?.(null);
    await jest.advanceTimersByTimeAsync(500);
    expect(connectSpy).toHaveBeenCalledTimes(2);

    jest.useRealTimers();
  });
});
