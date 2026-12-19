import Accelerate
import AVFoundation
import CommonCrypto
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

/**
 * オンデバイス撮影後メディア抽出コア（iOS アプリ本体 & macOS CLI 実MP4検証で共用）
 *
 * 第3回レビュー §1 準拠:
 * - AVAssetImageGenerator（appliesPreferredTrackTransform = true）による動画フレーム抽出
 *   ※ 固定60フレーム打ち切りを行わず、長時間動画でも動画全体 [0 .. durationMs] を均等カバーする適応間隔を使用
 * - AVAssetReader（16kHz / mono / Float32 PCM ストリーミング読込）による音声抽出
 * - Accelerate / vDSP による 1024-pt FFT 周波数帯域比・スペクトル重心・平坦度・周期変調スコア算出
 * - 音声トラック欠如時の安全フォールバック（audioTrackPresent = false・ダミー生成禁止）
 * - autoreleasepool とストリーミング処理による長時間動画の省メモリ化
 * - キャンセル対応・一時ファイル自動クリーンアップ・学習データ用 ROI クロップ / WAV クリップ抽出
 */
public final class MediaAnalysisCore {
  public struct NormalizedRect {
    public let x: Double
    public let y: Double
    public let width: Double
    public let height: Double

    public init(x: Double, y: Double, width: Double, height: Double) {
      self.x = max(0.0, min(1.0, x))
      self.y = max(0.0, min(1.0, y))
      self.width = max(0.01, min(1.0 - self.x, width))
      self.height = max(0.01, min(1.0 - self.y, height))
    }
  }

  public enum AnalysisCoreError: LocalizedError {
    case cancelled(String)
    case fileNotFound(String)
    case videoTrackUnavailable(String)
    case frameWriteFailed(String)
    case audioReaderFailed(String)
    case invalidTimeRange(String)

    public var errorDescription: String? {
      switch self {
      case .cancelled(let sid):
        return "メディア抽出が中断されました (sessionId=\(sid))"
      case .fileNotFound(let path):
        return "対象メディアファイルが見つかりません: \(path)"
      case .videoTrackUnavailable(let path):
        return "動画トラックを取得できません: \(path)"
      case .frameWriteFailed(let msg):
        return "抽出フレームの書き出しに失敗しました: \(msg)"
      case .audioReaderFailed(let msg):
        return "音声PCMの読み込みに失敗しました: \(msg)"
      case .invalidTimeRange(let msg):
        return "抽出時刻範囲が不正です: \(msg)"
      }
    }
  }

  private static let cancelLock = NSLock()
  private static var cancelledSessions = Set<String>()

  public static func cancelSession(_ sessionId: String) {
    cancelLock.lock()
    cancelledSessions.insert(sessionId)
    cancelLock.unlock()
  }

  public static func clearCancellation(_ sessionId: String) {
    cancelLock.lock()
    cancelledSessions.remove(sessionId)
    cancelLock.unlock()
  }

  public static func isCancelled(_ sessionId: String) -> Bool {
    cancelLock.lock()
    let cancelled = cancelledSessions.contains(sessionId)
    cancelLock.unlock()
    return cancelled
  }

  public static func sessionTempDirectory(sessionId: String, baseTempDir: URL? = nil) -> URL {
    let root = baseTempDir ?? FileManager.default.temporaryDirectory
    let sanitized = sessionId.replacingOccurrences(
      of: "[^A-Za-z0-9_\\-]",
      with: "_",
      options: .regularExpression
    )
    return root
      .appendingPathComponent("CoffeeVideoMemoAnalysis", isDirectory: true)
      .appendingPathComponent(sanitized, isDirectory: true)
  }

  @discardableResult
  public static func cleanupSessionTempFiles(sessionId: String, baseTempDir: URL? = nil) -> Int {
    let dir = sessionTempDirectory(sessionId: sessionId, baseTempDir: baseTempDir)
    let fm = FileManager.default
    guard fm.fileExists(atPath: dir.path) else {
      return 0
    }
    var removedCount = 0
    if let items = try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil) {
      removedCount = items.count
    }
    try? fm.removeItem(at: dir)
    return removedCount
  }

  /**
   * 長時間動画でも後半を切り捨てず [0 .. durationMs] 全体をカバーするサンプリング時刻列を生成する。
   * maxFrames <= 0 の場合は上限なし。maxFrames > 0 かつ durationMs / intervalMs > maxFrames の場合は
   * 均等ステップへ自動拡張し、必ず動画終端付近までカバーする。
   */
  public static func buildAdaptiveTimestampsMs(
    durationMs: Int,
    requestedIntervalMs: Int,
    maxFrames: Int
  ) -> (timestampsMs: [Int], effectiveIntervalMs: Int) {
    guard durationMs > 0 else {
      return ([0], max(250, requestedIntervalMs))
    }
    let safeInterval = max(250, requestedIntervalMs)
    let endMarginMs = max(0, durationMs - 100)
    var effectiveInterval = safeInterval
    if maxFrames > 1 {
      let estimatedCount = (endMarginMs / safeInterval) + 1
      if estimatedCount > maxFrames {
        effectiveInterval = max(
          safeInterval,
          Int(ceil(Double(endMarginMs) / Double(maxFrames - 1)))
        )
      }
    }

    var timestamps: [Int] = []
    var t = 0
    while t < endMarginMs {
      timestamps.append(t)
      t += effectiveInterval
      if maxFrames > 0 && timestamps.count >= maxFrames - 1 {
        break
      }
    }
    if timestamps.last != endMarginMs {
      timestamps.append(endMarginMs)
    }
    return (timestamps, effectiveInterval)
  }

  /**
   * 動画フレーム抽出（AVAssetImageGenerator + appliesPreferredTrackTransform = true）
   */
  public static func extractVideoFrames(
    asset: AVAsset,
    sessionId: String,
    intervalMs: Int = 2000,
    maxFrames: Int = 180,
    maxDimension: CGFloat = 960,
    baseTempDir: URL? = nil
  ) throws -> [String: Any] {
    clearCancellation(sessionId)

    let videoTracks = asset.tracks(withMediaType: .video)
    guard let videoTrack = videoTracks.first else {
      throw AnalysisCoreError.videoTrackUnavailable(sessionId)
    }

    let durationSec = CMTimeGetSeconds(asset.duration)
    let durationMs = (durationSec.isFinite && durationSec > 0) ? Int(round(durationSec * 1000.0)) : 0

    // 変換後（縦横向き補正後）の実サイズを算出
    let transformedSize = videoTrack.naturalSize.applying(videoTrack.preferredTransform)
    let displayWidth = max(1, Int(round(abs(transformedSize.width))))
    let displayHeight = max(1, Int(round(abs(transformedSize.height))))
    let orientation = displayWidth >= displayHeight ? "landscape" : "portrait"

    // 動画先頭フレーム PTS を AVAssetReader で実測（取得不可時は track.timeRange.start）
    let firstFramePtsMs = measureFirstVideoFramePtsMs(asset: asset, videoTrack: videoTrack)

    let plan = buildAdaptiveTimestampsMs(
      durationMs: durationMs,
      requestedIntervalMs: intervalMs,
      maxFrames: maxFrames
    )

    let outputDir = sessionTempDirectory(sessionId: sessionId, baseTempDir: baseTempDir)
      .appendingPathComponent("frames", isDirectory: true)
    try FileManager.default.createDirectory(at: outputDir, withIntermediateDirectories: true)

    let generator = AVAssetImageGenerator(asset: asset)
    generator.appliesPreferredTrackTransform = true
    generator.maximumSize = CGSize(width: maxDimension, height: maxDimension)
    generator.requestedTimeToleranceBefore = CMTime(value: 1, timescale: 15)
    generator.requestedTimeToleranceAfter = CMTime(value: 1, timescale: 15)

    var frames: [[String: Any]] = []
    frames.reserveCapacity(plan.timestampsMs.count)

    for (index, tsMs) in plan.timestampsMs.enumerated() {
      if isCancelled(sessionId) {
        throw AnalysisCoreError.cancelled(sessionId)
      }
      try autoreleasepool {
        let requestTime = CMTime(value: Int64(tsMs), timescale: 1000)
        var actualTime = CMTime.zero
        do {
          let cgImage = try generator.copyCGImage(at: requestTime, actualTime: &actualTime)
          let actualSec = CMTimeGetSeconds(actualTime)
          let actualMs = (actualSec.isFinite && actualSec >= 0)
            ? Int(round(actualSec * 1000.0))
            : tsMs
          let fileName = String(format: "frame_%04d_%07dms.jpg", index, actualMs)
          let destUrl = outputDir.appendingPathComponent(fileName)
          try writeJpeg(cgImage: cgImage, to: destUrl, quality: 0.82)
          frames.append([
            "timestampMs": actualMs,
            "filePath": destUrl.path,
            "width": cgImage.width,
            "height": cgImage.height,
          ])
        } catch {
          // 末尾付近の単一フレーム取得失敗で全体抽出を落とさない
          if index == 0 && plan.timestampsMs.count == 1 {
            throw error
          }
        }
      }
    }

    var result: [String: Any] = [
      "frames": frames,
      "durationMs": durationMs,
      "videoWidth": displayWidth,
      "videoHeight": displayHeight,
      "orientation": orientation,
      "effectiveIntervalMs": plan.effectiveIntervalMs,
      "tempDirectory": outputDir.path,
    ]
    if let pts = firstFramePtsMs {
      result["firstFramePtsMs"] = pts
    } else {
      result["firstFramePtsMs"] = NSNull()
    }
    return result
  }

  /**
   * 学習データ収集用：指定タイムスタンプのフルフレーム + 正規化ROIクロップ画像を書き出す
   */
  public static func extractFrameAndRoiCrop(
    asset: AVAsset,
    timestampMs: Int,
    outputDir: URL,
    baseName: String,
    roiRect: NormalizedRect?
  ) throws -> [String: Any] {
    try FileManager.default.createDirectory(at: outputDir, withIntermediateDirectories: true)

    let generator = AVAssetImageGenerator(asset: asset)
    generator.appliesPreferredTrackTransform = true
    generator.requestedTimeToleranceBefore = CMTime(value: 1, timescale: 30)
    generator.requestedTimeToleranceAfter = CMTime(value: 1, timescale: 30)

    let requestTime = CMTime(value: Int64(max(0, timestampMs)), timescale: 1000)
    var actualTime = CMTime.zero
    let fullImage = try generator.copyCGImage(at: requestTime, actualTime: &actualTime)
    let actualSec = CMTimeGetSeconds(actualTime)
    let actualMs = (actualSec.isFinite && actualSec >= 0)
      ? Int(round(actualSec * 1000.0))
      : timestampMs

    let safeBase = baseName.replacingOccurrences(
      of: "[^A-Za-z0-9_\\-]",
      with: "_",
      options: .regularExpression
    )
    let fullUrl = outputDir.appendingPathComponent("\(safeBase)_full.jpg")
    try writeJpeg(cgImage: fullImage, to: fullUrl, quality: 0.90)

    var roiUrlPath: Any = NSNull()
    var roiWidth = 0
    var roiHeight = 0
    var roiSha256: Any = NSNull()
    if let roi = roiRect {
      let imgW = Double(fullImage.width)
      let imgH = Double(fullImage.height)
      let cropCGRect = CGRect(
        x: floor(roi.x * imgW),
        y: floor(roi.y * imgH),
        width: max(1.0, floor(roi.width * imgW)),
        height: max(1.0, floor(roi.height * imgH))
      ).intersection(CGRect(x: 0, y: 0, width: imgW, height: imgH))

      if let cropped = fullImage.cropping(to: cropCGRect) {
        let roiUrl = outputDir.appendingPathComponent("\(safeBase)_roi.jpg")
        try writeJpeg(cgImage: cropped, to: roiUrl, quality: 0.92)
        roiUrlPath = roiUrl.path
        roiWidth = cropped.width
        roiHeight = cropped.height
        roiSha256 = sha256Hex(ofFile: roiUrl) ?? NSNull()
      }
    }

    let fullSha256 = sha256Hex(ofFile: fullUrl) ?? ""

    return [
      "timestampMs": actualMs,
      "framePath": fullUrl.path,
      "frameSha256": fullSha256,
      "roiCropPath": roiUrlPath,
      "roiSha256": roiSha256,
      "preprocessingVersion": "visual-rgb-bilinear-224-norm-v1",
      "width": fullImage.width,
      "height": fullImage.height,
      "roiWidth": roiWidth,
      "roiHeight": roiHeight,
      "orientation": fullImage.width >= fullImage.height ? "landscape" : "portrait",
    ]
  }

  /**
   * 学習データ収集用：指定区間 [startMs, endMs] の 16kHz / 16bit / mono WAV クリップを書き出す
   */
  public static func extractAudioClipWav(
    asset: AVAsset,
    startMs: Int,
    endMs: Int,
    outputDir: URL,
    baseName: String
  ) throws -> [String: Any] {
    guard endMs > startMs else {
      throw AnalysisCoreError.invalidTimeRange("endMs(\(endMs)) <= startMs(\(startMs))")
    }
    let audioTracks = asset.tracks(withMediaType: .audio)
    guard let audioTrack = audioTracks.first else {
      return [
        "audioTrackPresent": false,
        "audioClipPath": NSNull(),
        "sampleRateHz": NSNull(),
        "durationMs": 0,
        "reason": "no-audio-track",
      ]
    }

    try FileManager.default.createDirectory(at: outputDir, withIntermediateDirectories: true)

    let targetSampleRate = 16000
    let reader = try AVAssetReader(asset: asset)
    let startTime = CMTime(value: Int64(max(0, startMs)), timescale: 1000)
    let durTime = CMTime(value: Int64(endMs - startMs), timescale: 1000)
    reader.timeRange = CMTimeRange(start: startTime, duration: durTime)

    let outputSettings: [String: Any] = [
      AVFormatIDKey: kAudioFormatLinearPCM,
      AVSampleRateKey: targetSampleRate,
      AVNumberOfChannelsKey: 1,
      AVLinearPCMBitDepthKey: 16,
      AVLinearPCMIsFloatKey: false,
      AVLinearPCMIsBigEndianKey: false,
      AVLinearPCMIsNonInterleaved: false,
    ]
    let output = AVAssetReaderTrackOutput(track: audioTrack, outputSettings: outputSettings)
    output.alwaysCopiesSampleData = false
    guard reader.canAdd(output) else {
      throw AnalysisCoreError.audioReaderFailed("AVAssetReaderTrackOutput を追加できません。")
    }
    reader.add(output)
    guard reader.startReading() else {
      throw AnalysisCoreError.audioReaderFailed(reader.error?.localizedDescription ?? "startReading 失敗")
    }

    var pcmBytes = Data()
    while reader.status == .reading {
      autoreleasepool {
        guard let sampleBuffer = output.copyNextSampleBuffer(),
              let blockBuffer = CMSampleBufferGetDataBuffer(sampleBuffer) else {
          return
        }
        var lengthAtOffset = 0
        var totalLength = 0
        var dataPointer: UnsafeMutablePointer<Int8>?
        if CMBlockBufferGetDataPointer(
          blockBuffer,
          atOffset: 0,
          lengthAtOffsetOut: &lengthAtOffset,
          totalLengthOut: &totalLength,
          dataPointerOut: &dataPointer
        ) == noErr, let ptr = dataPointer, totalLength > 0 {
          pcmBytes.append(UnsafeBufferPointer(start: UnsafeRawPointer(ptr).assumingMemoryBound(to: UInt8.self), count: totalLength))
        }
      }
    }

    let safeBase = baseName.replacingOccurrences(
      of: "[^A-Za-z0-9_\\-]",
      with: "_",
      options: .regularExpression
    )
    let wavUrl = outputDir.appendingPathComponent("\(safeBase).wav")
    let wavData = buildWavData(pcm16Mono: pcmBytes, sampleRate: targetSampleRate)
    try wavData.write(to: wavUrl, options: .atomic)

    let actualDurationMs = Int(round(Double(pcmBytes.count / 2) * 1000.0 / Double(targetSampleRate)))
    return [
      "audioTrackPresent": true,
      "audioClipPath": wavUrl.path,
      "sampleRateHz": targetSampleRate,
      "durationMs": actualDurationMs,
      "reason": NSNull(),
    ]
  }

  /**
   * 音声PCM抽出（AVAssetReader 16kHz mono Float32 ストリーミング）+ Accelerate/vDSP FFT 特徴抽出
   *
   * 音声トラックが存在しない場合は例外で落とさず audioTrackPresent: false を安全に返す。
   */
  public static func extractAudioSpectralFeatures(
    asset: AVAsset,
    sessionId: String,
    windowMs: Int = 500
  ) throws -> [String: Any] {
    clearCancellation(sessionId)

    let audioTracks = asset.tracks(withMediaType: .audio)
    guard let audioTrack = audioTracks.first else {
      return [
        "audioTrackPresent": false,
        "spectralFrames": [],
        "sampleRateHz": NSNull(),
        "durationMs": NSNull(),
        "reason": "no-audio-track",
      ]
    }

    let targetSampleRate = 16000.0
    let safeWindowMs = max(200, min(2000, windowMs))
    let windowSamples = max(1024, Int(round(targetSampleRate * Double(safeWindowMs) / 1000.0)))

    let reader = try AVAssetReader(asset: asset)
    let outputSettings: [String: Any] = [
      AVFormatIDKey: kAudioFormatLinearPCM,
      AVSampleRateKey: Int(targetSampleRate),
      AVNumberOfChannelsKey: 1,
      AVLinearPCMBitDepthKey: 32,
      AVLinearPCMIsFloatKey: true,
      AVLinearPCMIsBigEndianKey: false,
      AVLinearPCMIsNonInterleaved: false,
    ]
    let trackOutput = AVAssetReaderTrackOutput(track: audioTrack, outputSettings: outputSettings)
    trackOutput.alwaysCopiesSampleData = false
    guard reader.canAdd(trackOutput) else {
      throw AnalysisCoreError.audioReaderFailed("音声リーダー出力の接続に失敗しました。")
    }
    reader.add(trackOutput)
    guard reader.startReading() else {
      throw AnalysisCoreError.audioReaderFailed(reader.error?.localizedDescription ?? "startReading に失敗しました。")
    }

    let fftSize = 1024
    let log2n = vDSP_Length(10)
    guard let fftSetup = vDSP_create_fftsetup(log2n, FFTRadix(kFFTRadix2)) else {
      throw AnalysisCoreError.audioReaderFailed("vDSP FFT セットアップの初期化に失敗しました。")
    }
    defer { vDSP_destroy_fftsetup(fftSetup) }

    var hannWindow = [Float](repeating: 0, count: fftSize)
    vDSP_hann_window(&hannWindow, vDSP_Length(fftSize), Int32(vDSP_HANN_NORM))

    let trackStartSec = CMTimeGetSeconds(audioTrack.timeRange.start)
    var firstAudioPtsMs = (trackStartSec.isFinite && trackStartSec > 0)
      ? Int(round(trackStartSec * 1000.0))
      : 0
    var capturedFirstSamplePts = false

    var pendingBuffer: [Float] = []
    pendingBuffer.reserveCapacity(windowSamples * 2)
    var processedSamples: Int64 = 0
    var spectralFrames: [[String: Any]] = []

    while reader.status == .reading {
      if isCancelled(sessionId) {
        reader.cancelReading()
        throw AnalysisCoreError.cancelled(sessionId)
      }
      var hasBuffer = false
      autoreleasepool {
        guard let sampleBuffer = trackOutput.copyNextSampleBuffer(),
              let blockBuffer = CMSampleBufferGetDataBuffer(sampleBuffer) else {
          return
        }
        hasBuffer = true
        if !capturedFirstSamplePts {
          capturedFirstSamplePts = true
          let ptsSec = CMTimeGetSeconds(CMSampleBufferGetPresentationTimeStamp(sampleBuffer))
          if ptsSec.isFinite && ptsSec > 0 {
            firstAudioPtsMs = max(firstAudioPtsMs, Int(round(ptsSec * 1000.0)))
          }
        }
        var lengthAtOffset = 0
        var totalLength = 0
        var dataPointer: UnsafeMutablePointer<Int8>?
        if CMBlockBufferGetDataPointer(
          blockBuffer,
          atOffset: 0,
          lengthAtOffsetOut: &lengthAtOffset,
          totalLengthOut: &totalLength,
          dataPointerOut: &dataPointer
        ) == noErr, let ptr = dataPointer, totalLength > 0 {
          let floatCount = totalLength / MemoryLayout<Float>.size
          let floatPtr = UnsafeRawPointer(ptr).assumingMemoryBound(to: Float.self)
          pendingBuffer.append(contentsOf: UnsafeBufferPointer(start: floatPtr, count: floatCount))
        }
      }
      if !hasBuffer {
        break
      }

      // ストリーミングで窓単位に処理し、全音声をRAMに溜め込まない
      while pendingBuffer.count >= windowSamples {
        let slice = Array(pendingBuffer.prefix(windowSamples))
        pendingBuffer.removeFirst(windowSamples)
        let startMs = firstAudioPtsMs + Int(round(Double(processedSamples) * 1000.0 / targetSampleRate))
        processedSamples += Int64(windowSamples)
        let endMs = firstAudioPtsMs + Int(round(Double(processedSamples) * 1000.0 / targetSampleRate))
        let feature = computeWindowSpectralFeature(
          samples: slice,
          sampleRate: targetSampleRate,
          startMs: startMs,
          endMs: endMs,
          fftSetup: fftSetup,
          log2n: log2n,
          fftSize: fftSize,
          hannWindow: hannWindow
        )
        spectralFrames.append(feature)
      }
    }

    if pendingBuffer.count >= fftSize {
      let startMs = Int(round(Double(processedSamples) * 1000.0 / targetSampleRate))
      processedSamples += Int64(pendingBuffer.count)
      let endMs = Int(round(Double(processedSamples) * 1000.0 / targetSampleRate))
      let feature = computeWindowSpectralFeature(
        samples: pendingBuffer,
        sampleRate: targetSampleRate,
        startMs: startMs,
        endMs: endMs,
        fftSetup: fftSetup,
        log2n: log2n,
        fftSize: fftSize,
        hannWindow: hannWindow
      )
      spectralFrames.append(feature)
    }

    if reader.status == .failed {
      throw AnalysisCoreError.audioReaderFailed(reader.error?.localizedDescription ?? "音声デコード中にエラーが発生しました。")
    }

    let totalAudioDurationMs = Int(round(Double(processedSamples) * 1000.0 / targetSampleRate))
    return [
      "audioTrackPresent": true,
      "spectralFrames": spectralFrames,
      "sampleRateHz": Int(targetSampleRate),
      "durationMs": totalAudioDurationMs,
      "reason": NSNull(),
    ]
  }

  private static func measureFirstVideoFramePtsMs(asset: AVAsset, videoTrack: AVAssetTrack) -> Int? {
    do {
      let reader = try AVAssetReader(asset: asset)
      let output = AVAssetReaderTrackOutput(track: videoTrack, outputSettings: nil)
      output.alwaysCopiesSampleData = false
      if reader.canAdd(output) {
        reader.add(output)
        if reader.startReading(), let firstSample = output.copyNextSampleBuffer() {
          let pts = CMSampleBufferGetPresentationTimeStamp(firstSample)
          reader.cancelReading()
          let sec = CMTimeGetSeconds(pts)
          if sec.isFinite && sec >= 0 {
            return Int(round(sec * 1000.0))
          }
        }
      }
    } catch {
      // フォールバックとして timeRange.start を参照
    }
    let startSec = CMTimeGetSeconds(videoTrack.timeRange.start)
    if startSec.isFinite && startSec >= 0 {
      return Int(round(startSec * 1000.0))
    }
    return nil
  }

  /**
   * 1 窓（例: 500ms）の PCM 列を 1024-pt FFT（50% オーバーラップ）で解析し、
   * 音量(RMS)単独ではない周波数・スペクトル・周期変調特徴を算出する。
   */
  private static func computeWindowSpectralFeature(
    samples: [Float],
    sampleRate: Double,
    startMs: Int,
    endMs: Int,
    fftSetup: FFTSetup,
    log2n: vDSP_Length,
    fftSize: Int,
    hannWindow: [Float]
  ) -> [String: Any] {
    let halfN = fftSize / 2
    let hop = fftSize / 2

    // 窓全体の RMS (dBFS)
    var meanSq: Float = 0
    vDSP_measqv(samples, 1, &meanSq, vDSP_Length(samples.count))
    let rms = sqrt(Double(max(meanSq, 0)))
    let rmsDb = rms > 1e-9 ? 20.0 * log10(rms) : -120.0

    var avgPower = [Double](repeating: 0.0, count: halfN)
    var subFrameRms: [Double] = []
    var frameCount = 0

    var realPart = [Float](repeating: 0, count: halfN)
    var imagPart = [Float](repeating: 0, count: halfN)
    var windowed = [Float](repeating: 0, count: fftSize)
    var magnitudes = [Float](repeating: 0, count: halfN)

    var offset = 0
    while offset + fftSize <= samples.count {
      let chunk = Array(samples[offset..<(offset + fftSize)])

      // サブフレーム RMS（手挽きグラインダー等の周期変調スコア用）
      var subMeanSq: Float = 0
      vDSP_measqv(chunk, 1, &subMeanSq, vDSP_Length(fftSize))
      subFrameRms.append(sqrt(Double(max(subMeanSq, 0))))

      // Hann 窓適用
      vDSP_vmul(chunk, 1, hannWindow, 1, &windowed, 1, vDSP_Length(fftSize))

      // Real-to-Complex FFT (vDSP_fft_zrip)
      realPart.withUnsafeMutableBufferPointer { rBuf in
        imagPart.withUnsafeMutableBufferPointer { iBuf in
          var splitComplex = DSPSplitComplex(
            realp: rBuf.baseAddress!,
            imagp: iBuf.baseAddress!
          )
          windowed.withUnsafeBufferPointer { wBuf in
            wBuf.baseAddress!.withMemoryRebound(to: DSPComplex.self, capacity: halfN) { complexPtr in
              vDSP_ctoz(complexPtr, 2, &splitComplex, 1, vDSP_Length(halfN))
            }
          }
          vDSP_fft_zrip(fftSetup, &splitComplex, 1, log2n, FFTDirection(FFT_FORWARD))
          vDSP_zvmags(&splitComplex, 1, &magnitudes, 1, vDSP_Length(halfN))
        }
      }

      for k in 0..<halfN {
        avgPower[k] += Double(magnitudes[k])
      }
      frameCount += 1
      offset += hop
    }

    if frameCount > 0 {
      let inv = 1.0 / Double(frameCount)
      for k in 0..<halfN {
        avgPower[k] *= inv
      }
    }

    let binHz = sampleRate / Double(fftSize)
    var lowEnergy = 0.0
    var midEnergy = 0.0
    var highEnergy = 0.0
    var centroidNum = 0.0
    var centroidDen = 0.0
    var validPowers: [Double] = []
    validPowers.reserveCapacity(halfN)

    for k in 1..<halfN {
      let freq = Double(k) * binHz
      if freq < 80.0 || freq > 8000.0 {
        continue
      }
      let p = max(avgPower[k], 1e-18)
      validPowers.append(p)
      if freq < 400.0 {
        lowEnergy += p
      } else if freq < 2000.0 {
        midEnergy += p
      } else {
        highEnergy += p
      }
      let mag = sqrt(p)
      centroidNum += freq * mag
      centroidDen += mag
    }

    let totalBandEnergy = lowEnergy + midEnergy + highEnergy
    let lowBandRatio = totalBandEnergy > 1e-18 ? lowEnergy / totalBandEnergy : 0.0
    let midBandRatio = totalBandEnergy > 1e-18 ? midEnergy / totalBandEnergy : 0.0
    let highBandRatio = totalBandEnergy > 1e-18 ? highEnergy / totalBandEnergy : 0.0
    let spectralCentroidHz = centroidDen > 1e-12 ? (centroidNum / centroidDen) : 0.0

    // アクティブ帯域（累積パワー 5%〜95%、最低16ビン=約250Hz幅）内のスペクトル平坦度を算出。
    // 帯域外ゼロビンで広帯域ノイズ（注湯・沸騰・廃棄）の平坦度が0へ潰れる現象を防ぎつつ、
    // 調波ピーク（電動モーター）では谷間ビンにより低い平坦度を維持する。
    let spectralFlatness: Double
    if !validPowers.isEmpty && totalBandEnergy > 1e-18 {
      var cum = 0.0
      var idxLow = 0
      var idxHigh = validPowers.count - 1
      var foundLow = false
      for (idx, p) in validPowers.enumerated() {
        cum += p
        if !foundLow && cum >= totalBandEnergy * 0.05 {
          idxLow = idx
          foundLow = true
        }
        if cum >= totalBandEnergy * 0.95 {
          idxHigh = idx
          break
        }
      }
      let minSpan = min(16, validPowers.count)
      if idxHigh - idxLow + 1 < minSpan {
        let center = (idxLow + idxHigh) / 2
        idxLow = max(0, center - minSpan / 2)
        idxHigh = min(validPowers.count - 1, idxLow + minSpan - 1)
      }
      let sliceCount = idxHigh - idxLow + 1
      var logSum = 0.0
      var linSum = 0.0
      for idx in idxLow...idxHigh {
        let p = max(validPowers[idx], 1e-18)
        logSum += log(p)
        linSum += p
      }
      let geoMean = exp(logSum / Double(sliceCount))
      let arithMean = linSum / Double(sliceCount)
      spectralFlatness = arithMean > 1e-18 ? max(0.0, min(1.0, geoMean / arithMean)) : 0.0
    } else {
      spectralFlatness = 0.0
    }

    // サブフレーム RMS エンベロープの周期的変調度（手挽きグラインダーの 1.5〜4Hz 回転周期を検出）
    let rhythmicModulationScore = computeRhythmicModulationScore(envelope: subFrameRms)
    let isAboveNoiseFloor = rmsDb > -46.0

    return [
      "startMs": startMs,
      "endMs": endMs,
      "lowBandRatio": round4(lowBandRatio),
      "midBandRatio": round4(midBandRatio),
      "highBandRatio": round4(highBandRatio),
      "spectralCentroidHz": round(spectralCentroidHz * 10.0) / 10.0,
      "spectralFlatness": round4(spectralFlatness),
      "rhythmicModulationScore": round4(rhythmicModulationScore),
      "isAboveNoiseFloor": isAboveNoiseFloor,
    ]
  }

  private static func computeRhythmicModulationScore(envelope: [Double]) -> Double {
    guard envelope.count >= 4 else { return 0.0 }
    let mean = envelope.reduce(0.0, +) / Double(envelope.count)
    guard mean > 1e-6 else { return 0.0 }

    let centered = envelope.map { $0 - mean }
    let variance = centered.reduce(0.0) { $0 + $1 * $1 } / Double(envelope.count)
    let cv = sqrt(variance) / mean

    // 強い振幅変調 (変動係数 cv) と、隣接フレーム間の正負反転・周期性を組み合わせて 0..1 へ正規化
    var zeroCrossings = 0
    for i in 1..<centered.count {
      if (centered[i - 1] >= 0 && centered[i] < 0) || (centered[i - 1] < 0 && centered[i] >= 0) {
        zeroCrossings += 1
      }
    }
    let crossingFactor = zeroCrossings >= 2 ? 1.0 : 0.45
    return max(0.0, min(1.0, cv * 1.15 * crossingFactor))
  }

  private static func round4(_ v: Double) -> Double {
    return round(v * 10000.0) / 10000.0
  }

  private static func writeJpeg(cgImage: CGImage, to url: URL, quality: Double) throws {
    let uti: CFString
    if #available(iOS 14.0, macOS 11.0, *) {
      uti = UTType.jpeg.identifier as CFString
    } else {
      uti = "public.jpeg" as CFString
    }
    guard let destination = CGImageDestinationCreateWithURL(url as CFURL, uti, 1, nil) else {
      throw AnalysisCoreError.frameWriteFailed("CGImageDestination 作成失敗: \(url.path)")
    }
    let options: [CFString: Any] = [
      kCGImageDestinationLossyCompressionQuality: quality,
    ]
    CGImageDestinationAddImage(destination, cgImage, options as CFDictionary)
    guard CGImageDestinationFinalize(destination) else {
      throw AnalysisCoreError.frameWriteFailed("JPEG 書き出し失敗: \(url.path)")
    }
  }

  private static func buildWavData(pcm16Mono: Data, sampleRate: Int) -> Data {
    let dataSize = UInt32(pcm16Mono.count)
    let riffSize = UInt32(36) + dataSize
    let channels = UInt16(1)
    let bitsPerSample = UInt16(16)
    let byteRate = UInt32(sampleRate) * UInt32(channels) * UInt32(bitsPerSample / 8)
    let blockAlign = channels * (bitsPerSample / 8)

    var header = Data()
    header.append("RIFF".data(using: .ascii)!)
    header.append(littleEndianBytes(riffSize))
    header.append("WAVE".data(using: .ascii)!)
    header.append("fmt ".data(using: .ascii)!)
    header.append(littleEndianBytes(UInt32(16)))
    header.append(littleEndianBytes(UInt16(1))) // PCM
    header.append(littleEndianBytes(channels))
    header.append(littleEndianBytes(UInt32(sampleRate)))
    header.append(littleEndianBytes(byteRate))
    header.append(littleEndianBytes(blockAlign))
    header.append(littleEndianBytes(bitsPerSample))
    header.append("data".data(using: .ascii)!)
    header.append(littleEndianBytes(dataSize))
    header.append(pcm16Mono)
    return header
  }

  /**
   * ディレクトリを標準 ZIP アーカイブへまとめる（NSFileCoordinator .forUploading 使用・外部ライブラリ不要）
   * iOS / macOS 双方で同一動作する。
   */
  public static func createZipArchive(sourceDir: URL, destinationZip: URL) throws -> [String: Any] {
    let fm = FileManager.default
    var isDir: ObjCBool = false
    guard fm.fileExists(atPath: sourceDir.path, isDirectory: &isDir), isDir.boolValue else {
      throw AnalysisCoreError.fileNotFound(sourceDir.path)
    }
    try fm.createDirectory(
      at: destinationZip.deletingLastPathComponent(),
      withIntermediateDirectories: true
    )
    if fm.fileExists(atPath: destinationZip.path) {
      try fm.removeItem(at: destinationZip)
    }

    var coordinatorError: NSError?
    var copyError: Error?
    let coordinator = NSFileCoordinator()
    coordinator.coordinate(
      readingItemAt: sourceDir,
      options: [.forUploading],
      error: &coordinatorError
    ) { zippedTempUrl in
      do {
        try fm.copyItem(at: zippedTempUrl, to: destinationZip)
      } catch {
        copyError = error
      }
    }
    if let err = coordinatorError {
      throw err
    }
    if let err = copyError {
      throw err
    }
    let attrs = try fm.attributesOfItem(atPath: destinationZip.path)
    let sizeBytes = (attrs[.size] as? NSNumber)?.int64Value ?? 0
    return [
      "zipPath": destinationZip.path,
      "sizeBytes": sizeBytes,
    ]
  }

  public static func sha256Hex(ofFile url: URL) -> String? {
    guard let data = try? Data(contentsOf: url, options: .mappedIfSafe) else {
      return nil
    }
    var digest = [UInt8](repeating: 0, count: Int(CC_SHA256_DIGEST_LENGTH))
    data.withUnsafeBytes { raw in
      _ = CC_SHA256(raw.baseAddress, CC_LONG(data.count), &digest)
    }
    return digest.map { String(format: "%02x", $0) }.joined()
  }

  /**
   * 音響 TFLite モデル（coffee_audio_classifier.tflite）向け 64-bin Log-Mel 窓パッチ抽出
   * 契約（ml/train_coffee_models.py & Android MediaAnalysisModule.kt と厳密数値一致）:
   * - 16kHz mono Float32 PCM
   * - 窓長 0.96s (15360 samples = 96 STFT frames), ホップ 0.48s (7680 samples)
   * - STFT: frame_length = 400 (25ms), frame_step = 160 (10ms), fft_length = 512
   * - 標準 Periodic Hann 窓: 0.5 * (1 - cos(2 * pi * n / 400))  ※ vDSP_HANN_NORM の √(8/3) スケールを使用しない
   * - 64-bin HTK Mel フィルタバンク (80Hz - 7600Hz, tf.signal.linear_to_mel_weight_matrix と一致), log(mel + 1e-6)
   * - ストリーミングコールバックにより長時間動画でも O(1) メモリ消費を維持する
   */
  public struct LogMelWindowPatch {
    public let startMs: Int
    public let endMs: Int
    public let rmsDb: Double
    public let values: [Float] // length = 96 * 64 = 6144
  }

  public static func streamLogMel64Windows(
    asset: AVAsset,
    sessionId: String,
    onPatch: (LogMelWindowPatch) throws -> Void
  ) throws -> (audioTrackPresent: Bool, windowCount: Int, durationMs: Int, firstAudioPtsMs: Int) {
    clearCancellation(sessionId)
    let audioTracks = asset.tracks(withMediaType: .audio)
    guard let audioTrack = audioTracks.first else {
      return (false, 0, 0, 0)
    }

    let sampleRate = 16000.0
    let windowSamples = 15360
    let hopSamples = 7680
    let needSamplesFor96Frames = (96 - 1) * 160 + 400 // 15600 samples for 96 full 400-sample frames

    let trackStartSec = CMTimeGetSeconds(audioTrack.timeRange.start)
    var firstAudioPtsMs = (trackStartSec.isFinite && trackStartSec > 0)
      ? Int(round(trackStartSec * 1000.0))
      : 0
    var capturedFirstSamplePts = false

    let reader = try AVAssetReader(asset: asset)
    let outputSettings: [String: Any] = [
      AVFormatIDKey: kAudioFormatLinearPCM,
      AVSampleRateKey: Int(sampleRate),
      AVNumberOfChannelsKey: 1,
      AVLinearPCMBitDepthKey: 32,
      AVLinearPCMIsFloatKey: true,
      AVLinearPCMIsBigEndianKey: false,
      AVLinearPCMIsNonInterleaved: false,
    ]
    let trackOutput = AVAssetReaderTrackOutput(track: audioTrack, outputSettings: outputSettings)
    trackOutput.alwaysCopiesSampleData = false
    guard reader.canAdd(trackOutput) else {
      throw AnalysisCoreError.audioReaderFailed("AVAssetReaderTrackOutput 接続失敗")
    }
    reader.add(trackOutput)
    guard reader.startReading() else {
      throw AnalysisCoreError.audioReaderFailed(reader.error?.localizedDescription ?? "startReading 失敗")
    }

    let log2n = vDSP_Length(9)
    guard let fftSetup = vDSP_create_fftsetup(log2n, FFTRadix(kFFTRadix2)) else {
      throw AnalysisCoreError.audioReaderFailed("vDSP 512-pt FFT 初期化失敗")
    }
    defer { vDSP_destroy_fftsetup(fftSetup) }

    // Python tf.signal.hann_window(400, periodic=True) と完全一致する標準 Periodic Hann 窓
    let hann400: [Float] = (0..<400).map { n in
      Float(0.5 * (1.0 - cos(2.0 * Double.pi * Double(n) / 400.0)))
    }
    let melBank = buildMelFilterbank(
      numMelBins: 64,
      numSpecBins: 257,
      sampleRate: sampleRate,
      lowerHz: 80.0,
      upperHz: 7600.0
    )

    var pending: [Float] = []
    pending.reserveCapacity(needSamplesFor96Frames * 2)
    var totalReadSamples: Int64 = 0
    var windowStartSample: Int64 = 0
    var emittedCount = 0

    while reader.status == .reading {
      if isCancelled(sessionId) {
        reader.cancelReading()
        throw AnalysisCoreError.cancelled(sessionId)
      }
      var hasBuffer = false
      autoreleasepool {
        guard let sampleBuffer = trackOutput.copyNextSampleBuffer(),
              let blockBuffer = CMSampleBufferGetDataBuffer(sampleBuffer) else {
          return
        }
        hasBuffer = true
        if !capturedFirstSamplePts {
          capturedFirstSamplePts = true
          let ptsSec = CMTimeGetSeconds(CMSampleBufferGetPresentationTimeStamp(sampleBuffer))
          if ptsSec.isFinite && ptsSec > 0 {
            firstAudioPtsMs = max(firstAudioPtsMs, Int(round(ptsSec * 1000.0)))
          }
        }
        var lengthAtOffset = 0
        var totalLength = 0
        var dataPointer: UnsafeMutablePointer<Int8>?
        if CMBlockBufferGetDataPointer(
          blockBuffer,
          atOffset: 0,
          lengthAtOffsetOut: &lengthAtOffset,
          totalLengthOut: &totalLength,
          dataPointerOut: &dataPointer
        ) == noErr, let ptr = dataPointer, totalLength > 0 {
          let count = totalLength / MemoryLayout<Float>.size
          let fPtr = UnsafeRawPointer(ptr).assumingMemoryBound(to: Float.self)
          pending.append(contentsOf: UnsafeBufferPointer(start: fPtr, count: count))
          totalReadSamples += Int64(count)
        }
      }
      if !hasBuffer { break }

      while pending.count >= needSamplesFor96Frames {
        let slice = Array(pending.prefix(needSamplesFor96Frames))
        pending.removeFirst(hopSamples)
        let startMs = firstAudioPtsMs + Int(round(Double(windowStartSample) * 1000.0 / sampleRate))
        let endMs = firstAudioPtsMs + Int(round(Double(windowStartSample + Int64(windowSamples)) * 1000.0 / sampleRate))
        windowStartSample += Int64(hopSamples)
        let patch = computeSingleLogMel64Patch(
          samples: slice,
          startMs: startMs,
          endMs: endMs,
          fftSetup: fftSetup,
          log2n: log2n,
          hann400: hann400,
          melBank: melBank
        )
        try onPatch(patch)
        emittedCount += 1
      }
    }

    if pending.count >= 400 {
      var padded = pending
      if padded.count < needSamplesFor96Frames {
        padded.append(contentsOf: [Float](repeating: 0, count: needSamplesFor96Frames - padded.count))
      }
      let startMs = firstAudioPtsMs + Int(round(Double(windowStartSample) * 1000.0 / sampleRate))
      let endMs = firstAudioPtsMs + Int(round(Double(totalReadSamples) * 1000.0 / sampleRate))
      if endMs > startMs {
        let patch = computeSingleLogMel64Patch(
          samples: padded,
          startMs: startMs,
          endMs: endMs,
          fftSetup: fftSetup,
          log2n: log2n,
          hann400: hann400,
          melBank: melBank
        )
        try onPatch(patch)
        emittedCount += 1
      }
    }

    let durationMs = Int(round(Double(totalReadSamples) * 1000.0 / sampleRate))
    return (true, emittedCount, durationMs, firstAudioPtsMs)
  }

  public static func extractLogMel64Windows(
    asset: AVAsset,
    sessionId: String
  ) throws -> (audioTrackPresent: Bool, patches: [LogMelWindowPatch], durationMs: Int, firstAudioPtsMs: Int) {
    var patches: [LogMelWindowPatch] = []
    let summary = try streamLogMel64Windows(asset: asset, sessionId: sessionId) { patch in
      patches.append(patch)
    }
    return (summary.audioTrackPresent, patches, summary.durationMs, summary.firstAudioPtsMs)
  }

  /**
   * 数値一致検証用: 16kHz Float32 PCM 配列から直接 64-bin Log-Mel パッチ列を算出する（Python/Kotlin とビット近傍比較用）
   */
  public static func computeLogMel64FromPcm16k(_ samples: [Float]) throws -> [LogMelWindowPatch] {
    let sampleRate = 16000.0
    let windowSamples = 15360
    let hopSamples = 7680
    let needSamples = (96 - 1) * 160 + 400
    guard samples.count >= 400 else { return [] }

    let log2n = vDSP_Length(9)
    guard let fftSetup = vDSP_create_fftsetup(log2n, FFTRadix(kFFTRadix2)) else {
      throw AnalysisCoreError.audioReaderFailed("vDSP 512-pt FFT 初期化失敗")
    }
    defer { vDSP_destroy_fftsetup(fftSetup) }

    let hann400: [Float] = (0..<400).map { n in
      Float(0.5 * (1.0 - cos(2.0 * Double.pi * Double(n) / 400.0)))
    }
    let melBank = buildMelFilterbank(
      numMelBins: 64,
      numSpecBins: 257,
      sampleRate: sampleRate,
      lowerHz: 80.0,
      upperHz: 7600.0
    )

    var out: [LogMelWindowPatch] = []
    var pos = 0
    while pos < samples.count {
      let endIdx = min(samples.count, pos + needSamples)
      if endIdx - pos < 400 { break }
      var chunk = Array(samples[pos..<endIdx])
      if chunk.count < needSamples {
        chunk.append(contentsOf: [Float](repeating: 0, count: needSamples - chunk.count))
      }
      let startMs = Int(round(Double(pos) * 1000.0 / sampleRate))
      let endMs = Int(round(Double(min(samples.count, pos + windowSamples)) * 1000.0 / sampleRate))
      out.append(computeSingleLogMel64Patch(
        samples: chunk,
        startMs: startMs,
        endMs: endMs,
        fftSetup: fftSetup,
        log2n: log2n,
        hann400: hann400,
        melBank: melBank
      ))
      if pos + needSamples >= samples.count { break }
      pos += hopSamples
    }
    return out
  }

  private static func hzToMel(_ hz: Double) -> Double {
    return 1127.0 * log(1.0 + hz / 700.0)
  }

  private static func melToHz(_ mel: Double) -> Double {
    return 700.0 * (exp(mel / 1127.0) - 1.0)
  }

  private static func buildMelFilterbank(
    numMelBins: Int,
    numSpecBins: Int,
    sampleRate: Double,
    lowerHz: Double,
    upperHz: Double
  ) -> [[Float]] {
    let lowMel = hzToMel(lowerHz)
    let highMel = hzToMel(upperHz)
    var melPoints = [Double](repeating: 0, count: numMelBins + 2)
    for i in 0..<(numMelBins + 2) {
      melPoints[i] = lowMel + (highMel - lowMel) * Double(i) / Double(numMelBins + 1)
    }
    let binFreqStep = (sampleRate / 2.0) / Double(numSpecBins - 1)

    // tf.signal.linear_to_mel_weight_matrix と完全一致:
    // - DC ビン (k == 0) は常に 0
    // - Mel 軸上で線形三角フィルタを構成する
    var bank = Array(repeating: [Float](repeating: 0, count: numSpecBins), count: numMelBins)
    for m in 0..<numMelBins {
      let mLeft = melPoints[m]
      let mCenter = melPoints[m + 1]
      let mRight = melPoints[m + 2]
      for k in 1..<numSpecBins {
        let binMel = hzToMel(Double(k) * binFreqStep)
        let lowerSlope = mCenter > mLeft ? (binMel - mLeft) / (mCenter - mLeft) : 0.0
        let upperSlope = mRight > mCenter ? (mRight - binMel) / (mRight - mCenter) : 0.0
        let weight = max(0.0, min(lowerSlope, upperSlope))
        bank[m][k] = Float(weight)
      }
    }
    return bank
  }

  private static func computeSingleLogMel64Patch(
    samples: [Float],
    startMs: Int,
    endMs: Int,
    fftSetup: FFTSetup,
    log2n: vDSP_Length,
    hann400: [Float],
    melBank: [[Float]]
  ) -> LogMelWindowPatch {
    let numFrames = 96
    let numMelBins = 64
    let fftSize = 512
    let halfN = 256
    let frameLen = 400
    let frameStep = 160

    var meanSq: Float = 0
    vDSP_measqv(samples, 1, &meanSq, vDSP_Length(min(samples.count, 15360)))
    let rms = sqrt(Double(max(meanSq, 0)))
    let rmsDb = rms > 1e-9 ? 20.0 * log10(rms) : -120.0

    var outValues = [Float](repeating: Float(log(1e-6)), count: numFrames * numMelBins)
    var paddedFrame = [Float](repeating: 0, count: fftSize)
    var realPart = [Float](repeating: 0, count: halfN)
    var imagPart = [Float](repeating: 0, count: halfN)
    var specPower = [Float](repeating: 0, count: halfN + 1)

    for f in 0..<numFrames {
      let startIdx = f * frameStep
      if startIdx + frameLen > samples.count { break }
      for i in 0..<fftSize { paddedFrame[i] = 0 }
      for i in 0..<frameLen {
        paddedFrame[i] = samples[startIdx + i] * hann400[i]
      }
      realPart.withUnsafeMutableBufferPointer { rBuf in
        imagPart.withUnsafeMutableBufferPointer { iBuf in
          var split = DSPSplitComplex(realp: rBuf.baseAddress!, imagp: iBuf.baseAddress!)
          paddedFrame.withUnsafeBufferPointer { wBuf in
            wBuf.baseAddress!.withMemoryRebound(to: DSPComplex.self, capacity: halfN) { cPtr in
              vDSP_ctoz(cPtr, 2, &split, 1, vDSP_Length(halfN))
            }
          }
          vDSP_fft_zrip(fftSetup, &split, 1, log2n, FFTDirection(FFT_FORWARD))
          // vDSP packed real FFT: DC in realp[0], Nyquist in imagp[0]
          specPower[0] = rBuf[0] * rBuf[0] * 0.25
          specPower[halfN] = iBuf[0] * iBuf[0] * 0.25
          for k in 1..<halfN {
            specPower[k] = (rBuf[k] * rBuf[k] + iBuf[k] * iBuf[k]) * 0.25
          }
        }
      }

      let rowBase = f * numMelBins
      for m in 0..<numMelBins {
        var dot: Float = 0
        vDSP_dotpr(specPower, 1, melBank[m], 1, &dot, vDSP_Length(halfN + 1))
        outValues[rowBase + m] = logf(max(dot, 0) + 1e-6)
      }
    }

    return LogMelWindowPatch(startMs: startMs, endMs: endMs, rmsDb: rmsDb, values: outValues)
  }

  private static func littleEndianBytes<T: FixedWidthInteger>(_ value: T) -> Data {
    var le = value.littleEndian
    return withUnsafeBytes(of: &le) { Data($0) }
  }
}
