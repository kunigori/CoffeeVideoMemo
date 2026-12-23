/* eslint-disable no-bitwise */
/**
 * Timemore Black Mirror Dot (型番: TES017) — Open Scale Protocol 純粋ドメインロジック
 *
 * 公式仕様 (TIMEMORE-COFFEE/open-scale-protocol) に基づく:
 * - BLE GATT Service UUID: 0xFFF0 (0000fff0-0000-1000-8000-00805f9b34fb)
 * - Notify Characteristic (Uplink): 0xFFF1 (0000fff1-0000-1000-8000-00805f9b34fb)
 * - Write Characteristic (Downlink): 0xFFF2 (0000fff2-0000-1000-8000-00805f9b34fb)
 */

export const TIMEMORE_SERVICE_UUID =
  '0000fff0-0000-1000-8000-00805f9b34fb' as const;
export const TIMEMORE_SERVICE_SHORT_UUID = 'fff0' as const;

export const TIMEMORE_NOTIFY_CHAR_UUID =
  '0000fff1-0000-1000-8000-00805f9b34fb' as const;
export const TIMEMORE_NOTIFY_SHORT_UUID = 'fff1' as const;

export const TIMEMORE_WRITE_CHAR_UUID =
  '0000fff2-0000-1000-8000-00805f9b34fb' as const;
export const TIMEMORE_WRITE_SHORT_UUID = 'fff2' as const;

/** デバイス名フィルタ用キーワード（大文字小文字非区別） */
export const TIMEMORE_DEVICE_NAME_KEYWORDS = [
  'timemore',
  'tes017',
  'black mirror',
  'dot',
] as const;

const TIMEMORE_HEADER = 0xa55a;
const OPCODE_NOTIFY = 0x01;
const OPCODE_READ = 0x02;
const OPCODE_WRITE = 0x03;
const CMD_WEIGHT = 0x01;
const CMD_BATTERY = 0x05;
const CMD_UNIT = 0x06;
const CMD_TARE = 0x0d;

/** UI表示更新のスロットリング間隔（ミリ秒: 5〜10fps相当 = 150ms） */
export const SCALE_UI_THROTTLE_INTERVAL_MS = 150 as const;

/** 流速（g/s）移動平均のデフォルト計算窓（ミリ秒: 800ms） */
export const DEFAULT_FLOW_RATE_WINDOW_MS = 800 as const;

export interface DecodedScalePacket {
  /** 重量（グラム、0.1g単位、マイナス値対応） */
  readonly weightGrams: number;
  /** スケール本体側が報告した流速（g/s、未格納フレームの場合は null） */
  readonly deviceFlowRateGramsPerSec: number | null;
  /** バッテリー残量（0〜100%、未格納フレームの場合は null） */
  readonly batteryPercent: number | null;
  /** 重量値が安定しているか */
  readonly isStable: boolean;
  /** パケットのCRC/チェックサムが有効か */
  readonly checksumValid: boolean;
  /** 生バイト配列 */
  readonly rawBytes: Uint8Array;
}

export interface TimestampedWeightSample {
  /** 単調増加時刻（ms） */
  readonly monotonicMs: number;
  /** 重量（g） */
  readonly weightGrams: number;
}

export type WeighingPurpose =
  | 'beans'
  | 'grounds'
  | 'rinse_water'
  | 'brew_water'
  | 'beverage'
  | 'equipment'
  | 'unknown';

/**
 * 実測重量と独立して管理される計量用途の分類結果（第2回レビュー §1・§4）
 */
export interface WeighingPurposeClassification {
  readonly purpose: WeighingPurpose;
  readonly source:
    | 'measured'
    | 'estimated'
    | 'user_entered'
    | 'configured'
    | 'unknown';
  readonly confidence: number | null;
  readonly modelVersion: string | null;
  readonly evidenceIds?: readonly string[];
}

export type TelemetryRecord =
  | {
      readonly kind: 'weight_sample';
      readonly receivedAtMonotonicMs: number;
      readonly receivedAtEpochMs: number;
      readonly videoOffsetMs: number | null;
      readonly weightGrams: number;
      readonly deviceFlowRateGramsPerSec: number | null;
      readonly computedFlowRateGramsPerSec: number | null;
      readonly isStable: boolean | null;
      readonly zeroOffsetGrams: number | null;
      readonly batteryPercent: number | null;
      readonly weighingPurpose: WeighingPurpose;
      readonly purposeClassification?: WeighingPurposeClassification;
    }
  | {
      readonly kind: 'weighing_context_changed';
      readonly receivedAtMonotonicMs: number;
      readonly videoOffsetMs: number | null;
      readonly previousPurpose: WeighingPurpose;
      readonly nextPurpose: WeighingPurpose;
      readonly source: 'user_entered' | 'estimated' | 'unknown';
    }
  | {
      readonly kind: 'tare_request' | 'tare_ack';
      readonly receivedAtMonotonicMs: number;
      readonly videoOffsetMs: number | null;
      readonly preTareWeightGrams: number | null;
    }
  | {
      readonly kind: 'ble_connection';
      readonly state:
        | 'connected'
        | 'disconnected'
        | 'reconnecting'
        | 'reconnected';
      readonly receivedAtMonotonicMs: number;
      readonly videoOffsetMs: number | null;
      readonly deviceModel: string | null;
      readonly deviceId: string | null;
      readonly resolutionGrams: number | null;
    }
  | {
      readonly kind: 'data_gap';
      readonly startVideoOffsetMs: number;
      readonly endVideoOffsetMs: number;
      readonly reason: 'ble_disconnect' | 'packet_timeout' | 'app_background';
    };

/**
 * 録画開始時点（t = 0）を基準として動画ファイルと一緒に保存する同期データ点
 */
export interface VideoSyncedScaleSample {
  /** 録画開始からの経過ミリ秒 (t >= 0) */
  readonly timestampMs: number;
  /** 重量 (g, 0.1g単位) */
  readonly weight: number;
  /** 移動平均流速 (g/s, 0.1g/s単位) */
  readonly flowRate: number;
  /** センサー受信時刻（単調増加 ms） */
  readonly receivedAtMonotonicMs?: number;
  /** センサー受信時刻（epoch ms） */
  readonly receivedAtEpochMs?: number;
  /** スケール報告の重量安定フラグ */
  readonly isStable?: boolean | null;
  /** スケール電池残量 (%) */
  readonly batteryPercent?: number | null;
  /** スケールのゼロ点オフセット (g) */
  readonly zeroOffsetGrams?: number | null;
  /** 計量用途（豆・粉・リンス水・抽出水・抽出液・器具・不明） */
  readonly weighingPurpose?: WeighingPurpose;
  /** 実測重量と独立した用途分類メタデータ */
  readonly purposeClassification?: WeighingPurposeClassification;
}

export interface VideoSyncedPourMarker {
  /** 投数（1始まり、3投上限なし: 1投式〜5投式以上に対応） */
  readonly stageNumber: number;
  /** 録画開始からの経過ミリ秒 */
  readonly timestampMs: number;
  /** その時点の重量 (g) */
  readonly weightAtMarker: number;
}

export interface VideoSyncedDataGap {
  readonly startMs: number;
  readonly endMs: number;
  readonly reason: 'ble_disconnect' | 'packet_timeout' | 'app_background';
}

/** 欠損直前で閉じた区間も、実際の終了重量が確認できない場合がある。 */
export function touchesScaleDataGap(
  startMs: number,
  endMs: number | null,
  gaps?: readonly VideoSyncedDataGap[],
): boolean {
  return gaps?.some(gap =>
    gap.endMs > startMs && (endMs === null || gap.startMs <= endMs),
  ) ?? false;
}

export interface VideoSyncedScaleLog {
  readonly deviceModel: string | null;
  readonly deviceId?: string | null;
  readonly resolutionGrams?: number | null;
  readonly recordingStartedAtEpochMs: number;
  readonly pourMarkers: readonly VideoSyncedPourMarker[];
  readonly samples: readonly VideoSyncedScaleSample[];
  readonly telemetryRecords?: readonly TelemetryRecord[];
  readonly dataGaps?: readonly VideoSyncedDataGap[];
}

const BASE64_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/**
 * 外部Bufferポリフィルに依存しない純粋な Base64 -> Uint8Array デコーダ
 */
export function decodeBase64ToBytes(base64: string): Uint8Array {
  const cleaned = base64.replace(/[^A-Za-z0-9+/=]/g, '');
  if (cleaned.length === 0) {
    return new Uint8Array(0);
  }

  const padding = cleaned.endsWith('==')
    ? 2
    : cleaned.endsWith('=')
      ? 1
      : 0;
  const byteLength = Math.max(0, Math.floor((cleaned.length * 3) / 4) - padding);
  const output = new Uint8Array(byteLength);

  let outIdx = 0;
  for (let i = 0; i < cleaned.length; i += 4) {
    const c0 = Math.max(0, BASE64_ALPHABET.indexOf(cleaned[i] ?? 'A'));
    const c1 = Math.max(0, BASE64_ALPHABET.indexOf(cleaned[i + 1] ?? 'A'));
    const c2 =
      cleaned[i + 2] === '=' || i + 2 >= cleaned.length
        ? 0
        : Math.max(0, BASE64_ALPHABET.indexOf(cleaned[i + 2] ?? 'A'));
    const c3 =
      cleaned[i + 3] === '=' || i + 3 >= cleaned.length
        ? 0
        : Math.max(0, BASE64_ALPHABET.indexOf(cleaned[i + 3] ?? 'A'));

    const triplet = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    if (outIdx < byteLength) {
      output[outIdx++] = (triplet >> 16) & 0xff;
    }
    if (outIdx < byteLength) {
      output[outIdx++] = (triplet >> 8) & 0xff;
    }
    if (outIdx < byteLength) {
      output[outIdx++] = triplet & 0xff;
    }
  }

  return output;
}

/**
 * 純粋な Uint8Array -> Base64 エンコーダ（BLE Write送信ペイロード生成用）
 */
export function encodeBytesToBase64(bytes: Uint8Array): string {
  if (bytes.length === 0) {
    return '';
  }

  let result = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i] ?? 0;
    const hasB1 = i + 1 < bytes.length;
    const hasB2 = i + 2 < bytes.length;
    const b1 = hasB1 ? (bytes[i + 1] ?? 0) : 0;
    const b2 = hasB2 ? (bytes[i + 2] ?? 0) : 0;

    const triplet = (b0 << 16) | (b1 << 8) | b2;
    result += BASE64_ALPHABET[(triplet >> 18) & 0x3f];
    result += BASE64_ALPHABET[(triplet >> 12) & 0x3f];
    result += hasB1 ? BASE64_ALPHABET[(triplet >> 6) & 0x3f] : '=';
    result += hasB2 ? BASE64_ALPHABET[triplet & 0x3f] : '=';
  }

  return result;
}

/**
 * BLEスキャンで見つかったデバイスが Timemore Black Mirror Dot (TES017) かどうかを判定する
 */
export function isTimemoreScaleDevice(params: {
  name?: string | null;
  localName?: string | null;
  serviceUUIDs?: readonly string[] | null;
}): boolean {
  const uuids = params.serviceUUIDs ?? [];
  for (const uuid of uuids) {
    const normalized = uuid.toLowerCase().trim();
    if (
      normalized === TIMEMORE_SERVICE_UUID ||
      normalized === TIMEMORE_SERVICE_SHORT_UUID ||
      normalized.includes('fff0')
    ) {
      return true;
    }
  }

  const combinedName = `${params.name ?? ''} ${params.localName ?? ''}`
    .toLowerCase()
    .trim();
  if (!combinedName) {
    return false;
  }

  return TIMEMORE_DEVICE_NAME_KEYWORDS.some(keyword =>
    combinedName.includes(keyword),
  );
}

/** CRC-16/IBM, reflected polynomial 0xA001, initial value 0xFFFF. */
export function calculateTimemoreCrc(bytes: Uint8Array): number {
  let crc = 0xffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xa001 : 0);
    }
  }
  return crc;
}

function encodeFrame(opcode: number, command: number, payload = new Uint8Array()) {
  const bytes = new Uint8Array(8 + payload.length);
  const view = new DataView(bytes.buffer);
  view.setUint16(0, TIMEMORE_HEADER);
  view.setUint8(2, opcode);
  view.setUint8(3, command);
  view.setUint16(4, payload.length);
  bytes.set(payload, 6);
  view.setUint16(bytes.length - 2, calculateTimemoreCrc(bytes.subarray(0, -2)));
  return {bytes, base64: encodeBytesToBase64(bytes)};
}

export function buildTimemoreTareCommand() {
  return encodeFrame(OPCODE_WRITE, CMD_TARE);
}

export function buildTimemoreUnitReadCommand() {
  return encodeFrame(OPCODE_READ, CMD_UNIT);
}

export type TimemoreNotification =
  | {kind: 'weight'; sample: DecodedScalePacket}
  | {kind: 'unit'; unit: 'g' | 'oz'}
  | {kind: 'tare'; success: boolean}
  | {kind: 'overload'}
  | {kind: 'battery'; percent: number}
  | {kind: 'other'};

export function decodeTimemoreNotification(
  input: string | Uint8Array,
): TimemoreNotification | null {
  const bytes = typeof input === 'string' ? decodeBase64ToBytes(input) : input;
  if (bytes.length < 8) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const length = view.getUint16(4);
  const receivedCrc = view.getUint16(bytes.length - 2);
  // DOT firmware can leave the scale-to-app CRC field reserved (00 00).
  if (view.getUint16(0) !== TIMEMORE_HEADER || length + 8 !== bytes.length ||
      (receivedCrc !== 0 && receivedCrc !== calculateTimemoreCrc(bytes.subarray(0, -2)))) {
    return null;
  }
  const opcode = view.getUint8(2);
  const command = view.getUint8(3);
  if (opcode === OPCODE_NOTIFY && command === CMD_WEIGHT && length === 9) {
    if (view.getUint8(14) !== 0) {
      return {kind: 'overload'};
    }
    return {
      kind: 'weight',
      sample: {
        weightGrams: view.getInt32(6) / 10,
        deviceFlowRateGramsPerSec: view.getInt16(10) / 10,
        batteryPercent: null,
        isStable: false,
        checksumValid: receivedCrc !== 0,
        rawBytes: bytes,
      },
    };
  }
  if ((opcode === OPCODE_NOTIFY || opcode === OPCODE_READ) &&
      command === CMD_BATTERY && length === 2 && bytes[7] <= 100) {
    return {kind: 'battery', percent: bytes[7]};
  }
  if (length === 1 && (bytes[6] === 0 || bytes[6] === 1)) {
    if ((opcode === OPCODE_NOTIFY || opcode === OPCODE_READ) && command === CMD_UNIT) {
      return {kind: 'unit', unit: bytes[6] === 0 ? 'g' : 'oz'};
    }
    if (opcode === OPCODE_WRITE && command === CMD_TARE) {
      return {kind: 'tare', success: bytes[6] === 1};
    }
  }
  return {kind: 'other'};
}

/** A notification may contain several protocol frames or a fragment of one. */
export function createTimemoreNotificationReader() {
  let pending = new Uint8Array();
  return (base64: string): TimemoreNotification[] => {
    const chunk = decodeBase64ToBytes(base64);
    const joined = new Uint8Array(pending.length + chunk.length);
    joined.set(pending);
    joined.set(chunk, pending.length);
    const notifications: TimemoreNotification[] = [];
    let offset = 0;
    while (offset + 1 < joined.length) {
      if (joined[offset] !== 0xa5 || joined[offset + 1] !== 0x5a) {
        offset += 1;
        continue;
      }
      if (offset + 6 > joined.length) {
        break;
      }
      const payloadLength = joined[offset + 4] * 256 + joined[offset + 5];
      if (payloadLength > 64) {
        offset += 1;
        continue;
      }
      const end = offset + 8 + payloadLength;
      if (end > joined.length) {
        break;
      }
      const frame = decodeTimemoreNotification(joined.subarray(offset, end));
      if (!frame) {
        offset += 1;
        continue;
      }
      notifications.push(frame);
      offset = end;
    }
    pending = joined.slice(offset);
    return notifications;
  };
}

export function decodeTimemoreScalePacket(input: string | Uint8Array): DecodedScalePacket | null {
  const result = decodeTimemoreNotification(input);
  return result?.kind === 'weight' ? result.sample : null;
}

export function buildTimemoreTelemetryPacketForTest(params: {
  weightGrams: number;
  flowRateGramsPerSec?: number;
}) {
  const payload = new Uint8Array(9);
  const view = new DataView(payload.buffer);
  view.setInt32(0, Math.round(params.weightGrams * 10));
  view.setInt16(4, Math.round((params.flowRateGramsPerSec ?? 0) * 10));
  return encodeFrame(OPCODE_NOTIFY, CMD_WEIGHT, payload);
}

/**
 * 直近 windowMs（デフォルト800ms、500ms〜1000ms推奨）の重量サンプル列から
 * 移動平均流速（g/s）を計算し、UI上の数値の暴れを抑える。
 */
export function calculateMovingAverageFlowRate(
  samples: readonly TimestampedWeightSample[],
  windowMs: number = DEFAULT_FLOW_RATE_WINDOW_MS,
): number {
  if (samples.length < 2) {
    return 0.0;
  }

  const latest = samples[samples.length - 1];
  if (!latest) {
    return 0.0;
  }

  const cutoffMs = latest.monotonicMs - Math.max(200, windowMs);
  let anchor = samples[0]!;
  for (let i = samples.length - 2; i >= 0; i--) {
    const candidate = samples[i]!;
    anchor = candidate;
    if (candidate.monotonicMs <= cutoffMs) {
      break;
    }
  }

  const dtMs = latest.monotonicMs - anchor.monotonicMs;
  if (dtMs < 80) {
    return 0.0;
  }

  const deltaGrams = latest.weightGrams - anchor.weightGrams;
  // 器を持ち上げた際などの急激なマイナス変化は注湯流速としては0.0g/sにクランプする
  if (deltaGrams <= 0.05) {
    return 0.0;
  }

  const rawRate = (deltaGrams * 1000) / dtMs;
  return Math.round(rawRate * 10) / 10;
}

/**
 * 録画開始時刻（recordingStartMonotonicMs）を t = 0 として正規化した同期データ点を生成する
 */
export function toVideoSyncedScaleSample(params: {
  recordingStartMonotonicMs: number;
  sampleMonotonicMs: number;
  sampleEpochMs?: number;
  weightGrams: number;
  flowRateGramsPerSec: number;
  isStable?: boolean | null;
  batteryPercent?: number | null;
  zeroOffsetGrams?: number | null;
  weighingPurpose?: WeighingPurpose;
}): VideoSyncedScaleSample | null {
  if (
    !Number.isFinite(params.recordingStartMonotonicMs) ||
    !Number.isFinite(params.sampleMonotonicMs)
  ) {
    return null;
  }
  const elapsed = Math.round(
    params.sampleMonotonicMs - params.recordingStartMonotonicMs,
  );
  if (elapsed < 0) {
    return null;
  }
  const hasExtendedMetadata =
    params.sampleEpochMs !== undefined ||
    params.isStable !== undefined ||
    params.batteryPercent !== undefined ||
    params.zeroOffsetGrams !== undefined ||
    params.weighingPurpose !== undefined;

  return {
    timestampMs: elapsed,
    weight: Math.round(params.weightGrams * 10) / 10,
    flowRate: Math.round(params.flowRateGramsPerSec * 10) / 10,
    ...(hasExtendedMetadata
      ? { receivedAtMonotonicMs: params.sampleMonotonicMs }
      : {}),
    ...(params.sampleEpochMs !== undefined
      ? { receivedAtEpochMs: params.sampleEpochMs }
      : {}),
    ...(params.isStable !== undefined ? { isStable: params.isStable } : {}),
    ...(params.batteryPercent !== undefined
      ? { batteryPercent: params.batteryPercent }
      : {}),
    ...(params.zeroOffsetGrams !== undefined
      ? { zeroOffsetGrams: params.zeroOffsetGrams }
      : {}),
    ...(params.weighingPurpose !== undefined
      ? { weighingPurpose: params.weighingPurpose }
      : {}),
  };
}
