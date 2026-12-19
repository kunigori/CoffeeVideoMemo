import {
  checkAvailableStorage,
  deleteTempFilesSafe,
  formatStorageBytes,
  inspectRecordedVideoMetrics,
  MIN_FREE_STORAGE_BYTES_FOR_4K,
  setStorageAndVideoAdapter,
  WARN_FREE_STORAGE_BYTES_FOR_4K,
} from '../src/platform/storageService';
import {
  clearDiagnosticLogs,
  getDiagnosticLogs,
  logDiagnostic,
  MAX_DIAGNOSTIC_LOG_ENTRIES,
  sanitizeDiagnosticMessage,
  subscribeDiagnosticLogs,
} from '../src/shared/diagnostics/diagnosticLogger';

describe('diagnosticLogger & storageService', () => {
  beforeEach(() => {
    clearDiagnosticLogs();
    setStorageAndVideoAdapter(null);
  });

  afterEach(() => {
    setStorageAndVideoAdapter(null);
  });

  it('個人情報（メール・電話番号・ホームパス）および画像Base64ペイロードを自動マスクする', () => {
    const raw =
      'User test.user@example.com / phone 090-1234-5678 / path /Users/alice/video.mp4 / img data:image/jpeg;base64,AAAA1111BBBB2222';
    const sanitized = sanitizeDiagnosticMessage(raw);
    expect(sanitized).not.toContain('test.user@example.com');
    expect(sanitized).not.toContain('090-1234-5678');
    expect(sanitized).not.toContain('/Users/alice');
    expect(sanitized).not.toContain('data:image/jpeg');
    expect(sanitized).toContain('[REDACTED_EMAIL]');
    expect(sanitized).toContain('[REDACTED_PHONE]');
    expect(sanitized).toContain('~/video.mp4');
    expect(sanitized).toContain('[REDACTED_IMAGE]');
  });

  it('解像度表記(3840x2160)などの短い数値は電話番号と誤認せず保持する', () => {
    const sanitized = sanitizeDiagnosticMessage('Format 3840x2160 @ 30fps');
    expect(sanitized).toBe('Format 3840x2160 @ 30fps');
  });

  it('リングバッファ上限(100件)を超えると古いエントリを破棄し、購読リスナーへ通知する', () => {
    const listener = jest.fn();
    const unsub = subscribeDiagnosticLogs(listener);

    for (let i = 0; i < MAX_DIAGNOSTIC_LOG_ENTRIES + 15; i++) {
      logDiagnostic({
        category: 'camera',
        level: 'info',
        code: `test/${i}`,
        message: `entry ${i}`,
      });
    }

    const logs = getDiagnosticLogs();
    expect(logs).toHaveLength(MAX_DIAGNOSTIC_LOG_ENTRIES);
    expect(logs[0]?.code).toBe(`test/${MAX_DIAGNOSTIC_LOG_ENTRIES + 14}`);
    expect(listener).toHaveBeenCalled();

    unsub();
    clearDiagnosticLogs();
    expect(getDiagnosticLogs()).toHaveLength(0);
  });

  it('空きストレージ容量に応じて insufficient / low-warning / ok / unavailable を正確に判定する', async () => {
    expect(formatStorageBytes(null)).toBe('取得不可');
    expect(formatStorageBytes(500 * 1024 * 1024)).toBe('500 MB');
    expect(formatStorageBytes(2.5 * 1024 * 1024 * 1024)).toBe('2.50 GB');

    // 不足 (< 500MB)
    setStorageAndVideoAdapter({
      deleteTempFile: jest.fn().mockResolvedValue(true),
      getAvailableStorageBytes: jest
        .fn()
        .mockResolvedValue(MIN_FREE_STORAGE_BYTES_FOR_4K - 1024),
      inspectVideoMetrics: jest.fn().mockResolvedValue(null),
    });
    const low = await checkAvailableStorage();
    expect(low.status).toBe('insufficient');

    // 低下警告 (500MB〜1.5GB)
    setStorageAndVideoAdapter({
      deleteTempFile: jest.fn().mockResolvedValue(true),
      getAvailableStorageBytes: jest
        .fn()
        .mockResolvedValue(WARN_FREE_STORAGE_BYTES_FOR_4K - 1024),
      inspectVideoMetrics: jest.fn().mockResolvedValue(null),
    });
    const warn = await checkAvailableStorage();
    expect(warn.status).toBe('low-warning');

    // 十分 (>= 1.5GB)
    setStorageAndVideoAdapter({
      deleteTempFile: jest.fn().mockResolvedValue(true),
      getAvailableStorageBytes: jest
        .fn()
        .mockResolvedValue(4 * 1024 * 1024 * 1024),
      inspectVideoMetrics: jest.fn().mockResolvedValue(null),
    });
    const ok = await checkAvailableStorage();
    expect(ok.status).toBe('ok');

    // ネイティブ未リンク
    setStorageAndVideoAdapter({
      deleteTempFile: jest.fn().mockResolvedValue(false),
      getAvailableStorageBytes: jest.fn().mockResolvedValue(null),
      inspectVideoMetrics: jest.fn().mockResolvedValue(null),
    });
    const unavailable = await checkAvailableStorage();
    expect(unavailable.status).toBe('unavailable');
  });

  it('deleteTempFilesSafe は重複パスを排除して一時ファイルを安全削除し、例外時もクラッシュしない', async () => {
    const deleteSpy = jest
      .fn()
      .mockResolvedValueOnce(true)
      .mockRejectedValueOnce(new Error('IO busy'))
      .mockResolvedValueOnce(true);

    setStorageAndVideoAdapter({
      deleteTempFile: deleteSpy,
      getAvailableStorageBytes: jest.fn().mockResolvedValue(null),
      inspectVideoMetrics: jest.fn().mockResolvedValue(null),
    });

    const count = await deleteTempFilesSafe([
      '/tmp/a.jpg',
      '/tmp/a.jpg',
      '/tmp/b.jpg',
      null,
      '/tmp/c.jpg',
    ]);
    expect(deleteSpy).toHaveBeenCalledTimes(3);
    expect(count).toBe(2);
  });

  it('inspectRecordedVideoMetrics は実測30fpsとフレームドロップ(<27fps)を区別して診断記録する', async () => {
    setStorageAndVideoAdapter({
      deleteTempFile: jest.fn().mockResolvedValue(true),
      getAvailableStorageBytes: jest.fn().mockResolvedValue(null),
      inspectVideoMetrics: jest
        .fn()
        .mockResolvedValueOnce({
          nominalFps: 29.97,
          width: 3840,
          height: 2160,
          durationMs: 120000,
        })
        .mockResolvedValueOnce({
          nominalFps: 23.4,
          width: 3840,
          height: 2160,
          durationMs: 120000,
        }),
    });

    const good = await inspectRecordedVideoMetrics('/tmp/good.mp4');
    expect(good?.nominalFps).toBe(30);
    expect(good?.hasFrameDropWarning).toBe(false);

    const dropped = await inspectRecordedVideoMetrics('/tmp/dropped.mp4');
    expect(dropped?.nominalFps).toBe(23.4);
    expect(dropped?.hasFrameDropWarning).toBe(true);
    expect(
      getDiagnosticLogs().some(l => l.code === 'camera/fps-drop-detected'),
    ).toBe(true);
  });
});
