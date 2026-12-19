import AVFoundation
import Foundation
import Photos
import React

/**
 * React Native iOS ネイティブブリッジ: MediaAnalysisBridge（第3回レビュー §1・§3）
 *
 * - `file://` ローカルパスおよび `ph://` Photo Library アセットの両方を AVAsset として安全解決。
 * - `MediaAnalysisCore` に委譲し、動画フレーム抽出・音声PCM+vDSP特徴抽出・中断・一時削除・
 *   開発者向け学習データ抽出（ROIクロップ / WAVクリップ / マニフェスト書き出し）を提供する。
 * - 専用状態認識 TFLite モデル（`dripper_state_classifier.tflite`）が未配置の場合は、
 *   ダミー結果を生成せず `modelAvailable: false` を正直に返す。
 */
@objc(MediaAnalysisBridge)
final class MediaAnalysisBridge: NSObject {
  @objc
  static func requiresMainQueueSetup() -> Bool {
    return false
  }

  private static func resolveAsset(videoPath: String, completion: @escaping (Result<AVAsset, Error>) -> Void) {
    let trimmed = videoPath.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.hasPrefix("ph://") {
      let localId = String(trimmed.dropFirst("ph://".count))
      let assets = PHAsset.fetchAssets(withLocalIdentifiers: [localId], options: nil)
      guard let phAsset = assets.firstObject else {
        completion(.failure(MediaAnalysisCore.AnalysisCoreError.fileNotFound(trimmed)))
        return
      }
      let opts = PHVideoRequestOptions()
      opts.isNetworkAccessAllowed = false
      opts.deliveryMode = .highQualityFormat
      PHImageManager.default().requestAVAsset(forVideo: phAsset, options: opts) { avAsset, _, info in
        if let avAsset {
          completion(.success(avAsset))
        } else {
          let err = (info?[PHImageErrorKey] as? Error)
            ?? MediaAnalysisCore.AnalysisCoreError.fileNotFound(trimmed)
          completion(.failure(err))
        }
      }
      return
    }

    let filePath: String
    if trimmed.hasPrefix("file://"), let url = URL(string: trimmed) {
      filePath = url.path
    } else {
      filePath = trimmed
    }

    guard FileManager.default.fileExists(atPath: filePath) else {
      completion(.failure(MediaAnalysisCore.AnalysisCoreError.fileNotFound(filePath)))
      return
    }
    let asset = AVURLAsset(url: URL(fileURLWithPath: filePath))
    completion(.success(asset))
  }

  @objc(extractVideoFrames:sessionId:intervalMs:maxFrames:resolve:reject:)
  func extractVideoFrames(
    _ videoPath: NSString,
    sessionId: NSString,
    intervalMs: NSNumber,
    maxFrames: NSNumber,
    resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock
  ) {
    let pathStr = videoPath as String
    let sid = sessionId as String
    let reqInterval = intervalMs.intValue
    let reqMaxFrames = maxFrames.intValue

    DispatchQueue.global(qos: .userInitiated).async {
      Self.resolveAsset(videoPath: pathStr) { assetResult in
        DispatchQueue.global(qos: .userInitiated).async {
          switch assetResult {
          case .failure(let err):
            reject("media/asset-unavailable", err.localizedDescription, err)
          case .success(let asset):
            do {
              let result = try MediaAnalysisCore.extractVideoFrames(
                asset: asset,
                sessionId: sid,
                intervalMs: reqInterval,
                maxFrames: reqMaxFrames
              )
              resolve(result)
            } catch MediaAnalysisCore.AnalysisCoreError.cancelled(let msg) {
              reject("media/cancelled", msg, nil)
            } catch {
              reject("media/frame-extraction-failed", error.localizedDescription, error)
            }
          }
        }
      }
    }
  }

  @objc(extractAudioSpectralFeatures:sessionId:windowMs:resolve:reject:)
  func extractAudioSpectralFeatures(
    _ videoPath: NSString,
    sessionId: NSString,
    windowMs: NSNumber,
    resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock
  ) {
    let pathStr = videoPath as String
    let sid = sessionId as String
    let reqWindow = windowMs.intValue

    DispatchQueue.global(qos: .userInitiated).async {
      Self.resolveAsset(videoPath: pathStr) { assetResult in
        DispatchQueue.global(qos: .userInitiated).async {
          switch assetResult {
          case .failure(let err):
            reject("media/asset-unavailable", err.localizedDescription, err)
          case .success(let asset):
            do {
              let result = try MediaAnalysisCore.extractAudioSpectralFeatures(
                asset: asset,
                sessionId: sid,
                windowMs: reqWindow
              )
              resolve(result)
            } catch MediaAnalysisCore.AnalysisCoreError.cancelled(let msg) {
              reject("media/cancelled", msg, nil)
            } catch {
              reject("media/audio-extraction-failed", error.localizedDescription, error)
            }
          }
        }
      }
    }
  }

  @objc(cancelMediaExtraction:resolve:reject:)
  func cancelMediaExtraction(
    _ sessionId: NSString,
    resolve: @escaping RCTPromiseResolveBlock,
    reject _: @escaping RCTPromiseRejectBlock
  ) {
    MediaAnalysisCore.cancelSession(sessionId as String)
    resolve(true)
  }

  @objc(cleanupSessionAnalysisTempFiles:resolve:reject:)
  func cleanupSessionAnalysisTempFiles(
    _ sessionId: NSString,
    resolve: @escaping RCTPromiseResolveBlock,
    reject _: @escaping RCTPromiseRejectBlock
  ) {
    let sid = sessionId as String
    DispatchQueue.global(qos: .utility).async {
      let removed = MediaAnalysisCore.cleanupSessionTempFiles(sessionId: sid)
      resolve(["removedCount": removed])
    }
  }

  @objc(classifyDripperVisualStates:timestampsMs:resolve:reject:)
  func classifyDripperVisualStates(
    _ framePaths: NSArray,
    timestampsMs _: NSArray,
    resolve: @escaping RCTPromiseResolveBlock,
    reject _: @escaping RCTPromiseRejectBlock
  ) {
    // 専用9状態モデル (dripper_state_classifier.tflite) が未バンドルの場合はダミー推論を生成しない
    let modelPath = Bundle.main.path(forResource: "dripper_state_classifier", ofType: "tflite")
      ?? Bundle.main.path(forResource: "dripper_state_classifier", ofType: "tflite", inDirectory: "Models")
    guard modelPath != nil, framePaths.count > 0 else {
      resolve([
        "modelAvailable": false,
        "modelVersion": NSNull(),
        "observations": [],
        "reason": "visual-state-model-not-bundled",
      ])
      return
    }
    resolve([
      "modelAvailable": false,
      "modelVersion": NSNull(),
      "observations": [],
      "reason": "visual-state-inference-runtime-pending",
    ])
  }

  @objc(getTrainingExportsRootDirectory:reject:)
  func getTrainingExportsRootDirectory(
    _ resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock
  ) {
    do {
      let docs = try FileManager.default.url(
        for: .documentDirectory,
        in: .userDomainMask,
        appropriateFor: nil,
        create: true
      )
      let dir = docs.appendingPathComponent("TrainingExports", isDirectory: true)
      try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
      resolve(dir.path)
    } catch {
      reject("training/dir-failed", error.localizedDescription, error)
    }
  }

  @objc(extractTrainingFrameWithRoi:timestampMs:outputDir:baseName:roiRect:resolve:reject:)
  func extractTrainingFrameWithRoi(
    _ videoPath: NSString,
    timestampMs: NSNumber,
    outputDir: NSString,
    baseName: NSString,
    roiRect: NSDictionary?,
    resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock
  ) {
    let pathStr = videoPath as String
    let ts = timestampMs.intValue
    let outUrl = URL(fileURLWithPath: outputDir as String, isDirectory: true)
    let base = baseName as String
    let normRoi: MediaAnalysisCore.NormalizedRect? = {
      guard let dict = roiRect,
            let x = dict["x"] as? Double,
            let y = dict["y"] as? Double,
            let w = dict["width"] as? Double,
            let h = dict["height"] as? Double else {
        return nil
      }
      return MediaAnalysisCore.NormalizedRect(x: x, y: y, width: w, height: h)
    }()

    DispatchQueue.global(qos: .userInitiated).async {
      Self.resolveAsset(videoPath: pathStr) { assetResult in
        DispatchQueue.global(qos: .userInitiated).async {
          switch assetResult {
          case .failure(let err):
            reject("training/asset-unavailable", err.localizedDescription, err)
          case .success(let asset):
            do {
              let res = try MediaAnalysisCore.extractFrameAndRoiCrop(
                asset: asset,
                timestampMs: ts,
                outputDir: outUrl,
                baseName: base,
                roiRect: normRoi
              )
              resolve(res)
            } catch {
              reject("training/frame-export-failed", error.localizedDescription, error)
            }
          }
        }
      }
    }
  }

  @objc(extractTrainingAudioClipWav:startMs:endMs:outputDir:baseName:resolve:reject:)
  func extractTrainingAudioClipWav(
    _ videoPath: NSString,
    startMs: NSNumber,
    endMs: NSNumber,
    outputDir: NSString,
    baseName: NSString,
    resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock
  ) {
    let pathStr = videoPath as String
    let sMs = startMs.intValue
    let eMs = endMs.intValue
    let outUrl = URL(fileURLWithPath: outputDir as String, isDirectory: true)
    let base = baseName as String

    DispatchQueue.global(qos: .userInitiated).async {
      Self.resolveAsset(videoPath: pathStr) { assetResult in
        DispatchQueue.global(qos: .userInitiated).async {
          switch assetResult {
          case .failure(let err):
            reject("training/asset-unavailable", err.localizedDescription, err)
          case .success(let asset):
            do {
              let res = try MediaAnalysisCore.extractAudioClipWav(
                asset: asset,
                startMs: sMs,
                endMs: eMs,
                outputDir: outUrl,
                baseName: base
              )
              resolve(res)
            } catch {
              reject("training/audio-export-failed", error.localizedDescription, error)
            }
          }
        }
      }
    }
  }

  @objc(writeTrainingDatasetFile:content:resolve:reject:)
  func writeTrainingDatasetFile(
    _ filePath: NSString,
    content: NSString,
    resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock
  ) {
    let targetPath = filePath as String
    let body = content as String
    DispatchQueue.global(qos: .utility).async {
      do {
        let url = URL(fileURLWithPath: targetPath)
        try FileManager.default.createDirectory(
          at: url.deletingLastPathComponent(),
          withIntermediateDirectories: true
        )
        try body.write(to: url, atomically: true, encoding: .utf8)
        resolve(url.path)
      } catch {
        reject("training/write-failed", error.localizedDescription, error)
      }
    }
  }
}
