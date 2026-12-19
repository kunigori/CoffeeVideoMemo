import AVFoundation
import CoreGraphics
import Foundation
import Photos
import React
import UIKit
#if canImport(TensorFlowLite)
import TensorFlowLite
#endif

/**
 * React Native iOS ネイティブブリッジ: MediaAnalysisBridge（第3回・第4回レビュー §1・§4・§5・§6・§7）
 *
 * - `file://` ローカルパスおよび `ph://` Photo Library アセットの両方を AVAsset として安全解決。
 * - `MediaAnalysisCore` に委譲し、動画フレーム抽出・音声PCM+vDSP特徴抽出・ZIP圧縮・ROI/WAV抽出を提供。
 * - TFLite 推論ランタイム実装済み:
 *   - 系統2 視覚状態認識 (`dripper_state_classifier.tflite`):
 *     統一前処理（表示向き正規化 -> 正規化ROIクロップ -> 224x224 Bilinear RGB -> (pixel-127.5)/127.5 Float32）
 *     -> `[1, 9]` Softmax -> 連続フレーム統合 `VisualStateObservation[]`
 *   - 系統3 音響イベント認識 (`coffee_audio_classifier.tflite`):
 *     統一前処理（16kHz mono PCM -> 0.96s窓/0.48sホップ 64-bin Log-Mel `[1, 96, 64, 1]` Float32）
 *     -> `[1, 8]` Softmax -> 連続窓統合 `AudioEventObservation[]`
 *   - モデル未配置時はダミー結果を一切生成せず `modelAvailable: false` で安全フォールバックする。
 */
@objc(MediaAnalysisBridge)
final class MediaAnalysisBridge: NSObject {
  private static let visualStateLabels = [
    "no_dripper",
    "dripper_only",
    "dry_paper",
    "wet_paper",
    "whole_beans",
    "dry_grounds",
    "wet_grounds",
    "pouring",
    "unknown",
  ]

  private static let audioEventLabels = [
    "electric_grinder",
    "hand_grinder",
    "kettle_boiling",
    "water_pouring",
    "liquid_discard",
    "equipment_handling",
    "ambient_noise",
    "unknown",
  ]

  @objc
  static func requiresMainQueueSetup() -> Bool {
    return false
  }

  private static func resolveBundledModelPath(name: String) -> String? {
    if let direct = Bundle.main.path(forResource: name, ofType: "tflite") {
      return direct
    }
    return Bundle.main.path(forResource: name, ofType: "tflite", inDirectory: "Models")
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

  /**
   * 系統2: 器具・内容物の状態認識 TFLite 推論ランタイム（9状態）
   * 統一前処理: 表示向き正規化 -> 正規化ROIクロップ (center-dripper) -> 224x224 Bilinear RGB -> (pixel-127.5)/127.5
   */
  @objc(classifyDripperVisualStates:timestampsMs:roiRect:resolve:reject:)
  func classifyDripperVisualStates(
    _ framePaths: NSArray,
    timestampsMs: NSArray,
    roiRect: NSDictionary?,
    resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock
  ) {
    DispatchQueue.global(qos: .userInitiated).async {
      guard let modelPath = Self.resolveBundledModelPath(name: "dripper_state_classifier") else {
        resolve([
          "modelAvailable": false,
          "modelVersion": NSNull(),
          "observations": [],
          "reason": "visual-state-model-not-bundled",
        ])
        return
      }
      let paths = framePaths.compactMap { $0 as? String }
      let tsList = timestampsMs.compactMap { ($0 as? NSNumber)?.intValue }
      guard !paths.isEmpty, paths.count == tsList.count else {
        resolve([
          "modelAvailable": true,
          "modelVersion": "dripper_state_classifier.tflite",
          "observations": [],
          "reason": "no-video-frames-extracted",
        ])
        return
      }

      #if canImport(TensorFlowLite)
        let normRoi = MediaAnalysisCore.NormalizedRect(
          x: (roiRect?["x"] as? Double) ?? 0.33,
          y: (roiRect?["y"] as? Double) ?? 0.14,
          width: (roiRect?["width"] as? Double) ?? 0.34,
          height: (roiRect?["height"] as? Double) ?? 0.64
        )
        do {
          let interpreter = try Interpreter(modelPath: modelPath)
          try interpreter.allocateTensors()
          let outInfo = try interpreter.output(at: 0)
          let outClasses = outInfo.shape.dimensions.last ?? 0
          guard outClasses == Self.visualStateLabels.count else {
            reject(
              "tflite/visual-state-shape-mismatch",
              "視覚状態モデルの出力クラス数(\(outClasses))が契約(\(Self.visualStateLabels.count))と一致しません。",
              nil
            )
            return
          }

          var framePredictions: [(tsMs: Int, state: String, confidence: Double)] = []
          for idx in 0..<paths.count {
            autoreleasepool {
              let cleanPath = paths[idx].hasPrefix("file://")
                ? (URL(string: paths[idx])?.path ?? paths[idx])
                : paths[idx]
              guard let uiImage = UIImage(contentsOfFile: cleanPath) else { return }
              let normalized = Self.normalizeOrientation(uiImage)
              guard let cgImage = normalized.cgImage else { return }
              guard let cropped = Self.cropNormalized(cgImage: cgImage, roi: normRoi) else { return }
              guard let inputData = Self.preprocess224RgbFloat(cgImage: cropped) else { return }
              do {
                try interpreter.copy(inputData, toInputAt: 0)
                try interpreter.invoke()
                let outputTensor = try interpreter.output(at: 0)
                let scores: [Float32] = outputTensor.data.withUnsafeBytes { raw in
                  Array(raw.bindMemory(to: Float32.self).prefix(Self.visualStateLabels.count))
                }
                var bestIdx = 0
                var bestScore: Double = -1.0
                for (cIdx, s) in scores.enumerated() {
                  let d = Double(s)
                  if d > bestScore {
                    bestScore = d
                    bestIdx = cIdx
                  }
                }
                framePredictions.append((
                  tsMs: tsList[idx],
                  state: Self.visualStateLabels[bestIdx],
                  confidence: max(0.0, min(1.0, bestScore))
                ))
              } catch {
                // 単一フレーム推論失敗は全体を止めずスキップ
              }
            }
          }

          let observations = Self.mergeVisualPredictions(
            predictions: framePredictions,
            modelVersion: "dripper_state_classifier.tflite"
          )
          resolve([
            "modelAvailable": true,
            "modelVersion": "dripper_state_classifier.tflite",
            "observations": observations,
            "reason": NSNull(),
          ])
        } catch {
          reject("tflite/visual-state-inference-failed", error.localizedDescription, error)
        }
      #else
        resolve([
          "modelAvailable": false,
          "modelVersion": NSNull(),
          "observations": [],
          "reason": "tflite-runtime-not-linked",
        ])
      #endif
    }
  }

  /**
   * 系統3: 音響イベント認識 TFLite 推論ランタイム（8クラス / 64-bin Log-Mel [1, 96, 64, 1]）
   * 0.96s窓・0.48sホップで全区間を推論し、連続窓を統合して AudioEventObservation[] を生成する。
   */
  @objc(classifyAudioEventsWithTFLite:sessionId:resolve:reject:)
  func classifyAudioEventsWithTFLite(
    _ videoPath: NSString,
    sessionId: NSString,
    resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock
  ) {
    let pathStr = videoPath as String
    let sid = sessionId as String

    DispatchQueue.global(qos: .userInitiated).async {
      guard let modelPath = Self.resolveBundledModelPath(name: "coffee_audio_classifier") else {
        resolve([
          "modelAvailable": false,
          "modelVersion": NSNull(),
          "observations": [],
          "reason": "audio-event-model-not-bundled",
        ])
        return
      }

      #if canImport(TensorFlowLite)
        Self.resolveAsset(videoPath: pathStr) { assetResult in
          DispatchQueue.global(qos: .userInitiated).async {
            switch assetResult {
            case .failure(let err):
              reject("tflite/audio-asset-unavailable", err.localizedDescription, err)
            case .success(let asset):
              do {
                let extracted = try MediaAnalysisCore.extractLogMel64Windows(
                  asset: asset,
                  sessionId: sid
                )
                guard extracted.audioTrackPresent else {
                  resolve([
                    "modelAvailable": true,
                    "modelVersion": "coffee_audio_classifier.tflite",
                    "observations": [],
                    "reason": "no-audio-track",
                  ])
                  return
                }

                let interpreter = try Interpreter(modelPath: modelPath)
                try interpreter.allocateTensors()
                let inDims = try interpreter.input(at: 0).shape.dimensions
                let outDims = try interpreter.output(at: 0).shape.dimensions
                let outClasses = outDims.last ?? 0
                guard inDims == [1, 96, 64, 1], outClasses == Self.audioEventLabels.count else {
                  reject(
                    "tflite/audio-shape-mismatch",
                    "音響モデルの入出力形状(\(inDims) -> \(outDims))が契約([1,96,64,1] -> [1,8])と一致しません。",
                    nil
                  )
                  return
                }

                var windowPreds: [(startMs: Int, endMs: Int, eventClass: String, confidence: Double)] = []
                for patch in extracted.patches {
                  if MediaAnalysisCore.isCancelled(sid) {
                    throw MediaAnalysisCore.AnalysisCoreError.cancelled(sid)
                  }
                  if patch.rmsDb <= -48.0 {
                    continue
                  }
                  let inputData = patch.values.withUnsafeBufferPointer { Data(buffer: $0) }
                  try interpreter.copy(inputData, toInputAt: 0)
                  try interpreter.invoke()
                  let outTensor = try interpreter.output(at: 0)
                  let scores: [Float32] = outTensor.data.withUnsafeBytes { raw in
                    Array(raw.bindMemory(to: Float32.self).prefix(Self.audioEventLabels.count))
                  }
                  var bestIdx = 0
                  var bestScore: Double = -1.0
                  for (cIdx, s) in scores.enumerated() {
                    let d = Double(s)
                    if d > bestScore {
                      bestScore = d
                      bestIdx = cIdx
                    }
                  }
                  let label = Self.audioEventLabels[bestIdx]
                  if label != "ambient_noise" && label != "unknown" && bestScore >= 0.45 {
                    windowPreds.append((
                      startMs: patch.startMs,
                      endMs: patch.endMs,
                      eventClass: label,
                      confidence: max(0.0, min(1.0, bestScore))
                    ))
                  }
                }

                let observations = Self.mergeAudioWindowPredictions(
                  predictions: windowPreds,
                  modelVersion: "coffee_audio_classifier.tflite"
                )
                resolve([
                  "modelAvailable": true,
                  "modelVersion": "coffee_audio_classifier.tflite",
                  "observations": observations,
                  "reason": NSNull(),
                ])
              } catch MediaAnalysisCore.AnalysisCoreError.cancelled(let msg) {
                reject("media/cancelled", msg, nil)
              } catch {
                reject("tflite/audio-inference-failed", error.localizedDescription, error)
              }
            }
          }
        }
      #else
        resolve([
          "modelAvailable": false,
          "modelVersion": NSNull(),
          "observations": [],
          "reason": "tflite-runtime-not-linked",
        ])
      #endif
    }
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

  @objc(getVerificationBundlesRootDirectory:reject:)
  func getVerificationBundlesRootDirectory(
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
      let dir = docs.appendingPathComponent("VerificationBundles", isDirectory: true)
      try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
      resolve(dir.path)
    } catch {
      reject("verification/dir-failed", error.localizedDescription, error)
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

  @objc(createZipArchive:zipFilePath:resolve:reject:)
  func createZipArchive(
    _ sourceDirPath: NSString,
    zipFilePath: NSString,
    resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock
  ) {
    let srcUrl = URL(fileURLWithPath: sourceDirPath as String, isDirectory: true)
    let dstUrl = URL(fileURLWithPath: zipFilePath as String, isDirectory: false)
    DispatchQueue.global(qos: .userInitiated).async {
      do {
        let res = try MediaAnalysisCore.createZipArchive(sourceDir: srcUrl, destinationZip: dstUrl)
        resolve(res)
      } catch {
        reject("export/zip-failed", error.localizedDescription, error)
      }
    }
  }

  @objc(shareLocalFile:title:resolve:reject:)
  func shareLocalFile(
    _ filePath: NSString,
    title: NSString,
    resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock
  ) {
    let pathStr = filePath as String
    let fileUrl = URL(fileURLWithPath: pathStr)
    guard FileManager.default.fileExists(atPath: pathStr) else {
      reject("export/share-file-missing", "共有対象ファイルが見つかりません: \(pathStr)", nil)
      return
    }
    DispatchQueue.main.async {
      guard let scene = UIApplication.shared.connectedScenes
        .compactMap({ $0 as? UIWindowScene })
        .first(where: { $0.activationState == .foregroundActive }),
        let rootVc = scene.windows.first(where: { $0.isKeyWindow })?.rootViewController else {
        reject("export/no-view-controller", "OS共有シートを表示する画面が見つかりません。", nil)
        return
      }
      var presenter = rootVc
      while let presented = presenter.presentedViewController {
        presenter = presented
      }
      let activityVc = UIActivityViewController(
        activityItems: [fileUrl],
        applicationActivities: nil
      )
      activityVc.setValue(title as String, forKey: "subject")
      if let popover = activityVc.popoverPresentationController {
        popover.sourceView = presenter.view
        popover.sourceRect = CGRect(
          x: presenter.view.bounds.midX,
          y: presenter.view.bounds.midY,
          width: 1,
          height: 1
        )
      }
      activityVc.completionWithItemsHandler = { _, completed, _, error in
        if let error {
          reject("export/share-failed", error.localizedDescription, error)
        } else {
          resolve(["shared": completed, "filePath": pathStr])
        }
      }
      presenter.present(activityVc, animated: true)
    }
  }

  @objc(copyMediaFileForExport:destFilePath:resolve:reject:)
  func copyMediaFileForExport(
    _ sourceVideoPath: NSString,
    destFilePath: NSString,
    resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock
  ) {
    let srcStr = sourceVideoPath as String
    let dstUrl = URL(fileURLWithPath: destFilePath as String)
    DispatchQueue.global(qos: .userInitiated).async {
      Self.resolveAsset(videoPath: srcStr) { assetResult in
        DispatchQueue.global(qos: .userInitiated).async {
          switch assetResult {
          case .failure(let err):
            reject("export/media-copy-failed", err.localizedDescription, err)
          case .success(let asset):
            do {
              let fm = FileManager.default
              try fm.createDirectory(
                at: dstUrl.deletingLastPathComponent(),
                withIntermediateDirectories: true
              )
              if fm.fileExists(atPath: dstUrl.path) {
                try fm.removeItem(at: dstUrl)
              }
              if let urlAsset = asset as? AVURLAsset {
                try fm.copyItem(at: urlAsset.url, to: dstUrl)
                resolve(["copiedPath": dstUrl.path])
              } else {
                reject("export/media-copy-unsupported", "AVURLAsset 以外のメディア形式はコピーできません。", nil)
              }
            } catch {
              reject("export/media-copy-failed", error.localizedDescription, error)
            }
          }
        }
      }
    }
  }

  private static func normalizeOrientation(_ image: UIImage) -> UIImage {
    if image.imageOrientation == .up {
      return image
    }
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1.0
    let renderer = UIGraphicsImageRenderer(size: image.size, format: format)
    return renderer.image { _ in
      image.draw(in: CGRect(origin: .zero, size: image.size))
    }
  }

  private static func cropNormalized(cgImage: CGImage, roi: MediaAnalysisCore.NormalizedRect) -> CGImage? {
    let imgW = CGFloat(cgImage.width)
    let imgH = CGFloat(cgImage.height)
    let rect = CGRect(
      x: floor(CGFloat(roi.x) * imgW),
      y: floor(CGFloat(roi.y) * imgH),
      width: max(1.0, floor(CGFloat(roi.width) * imgW)),
      height: max(1.0, floor(CGFloat(roi.height) * imgH))
    ).intersection(CGRect(x: 0, y: 0, width: imgW, height: imgH))
    return cgImage.cropping(to: rect)
  }

  private static func preprocess224RgbFloat(cgImage: CGImage) -> Data? {
    let size = 224
    var rgba = [UInt8](repeating: 0, count: size * size * 4)
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    let bitmapInfo = CGImageAlphaInfo.noneSkipLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue
    guard let ctx = CGContext(
      data: &rgba,
      width: size,
      height: size,
      bitsPerComponent: 8,
      bytesPerRow: size * 4,
      space: colorSpace,
      bitmapInfo: bitmapInfo
    ) else {
      return nil
    }
    // 統一リサイズ方式: Bilinear（TF / Android と一致）
    ctx.interpolationQuality = .medium
    ctx.draw(cgImage, in: CGRect(x: 0, y: 0, width: size, height: size))

    var floats = [Float32](repeating: 0, count: size * size * 3)
    for i in 0..<(size * size) {
      let s = i * 4
      let d = i * 3
      floats[d] = (Float32(rgba[s]) - 127.5) / 127.5
      floats[d + 1] = (Float32(rgba[s + 1]) - 127.5) / 127.5
      floats[d + 2] = (Float32(rgba[s + 2]) - 127.5) / 127.5
    }
    return floats.withUnsafeBufferPointer { Data(buffer: $0) }
  }

  private static func mergeVisualPredictions(
    predictions: [(tsMs: Int, state: String, confidence: Double)],
    modelVersion: String
  ) -> [[String: Any]] {
    guard !predictions.isEmpty else { return [] }
    let sorted = predictions.sorted { $0.tsMs < $1.tsMs }
    var merged: [(state: String, startMs: Int, endMs: Int, confSum: Double, count: Int)] = []
    for p in sorted {
      if let last = merged.last, last.state == p.state {
        merged[merged.count - 1].endMs = max(last.endMs, p.tsMs)
        merged[merged.count - 1].confSum += p.confidence
        merged[merged.count - 1].count += 1
      } else {
        merged.append((state: p.state, startMs: p.tsMs, endMs: p.tsMs, confSum: p.confidence, count: 1))
      }
    }
    return merged.enumerated().map { idx, seg in
      [
        "observationId": "obs_vis_\(seg.state)_\(idx + 1)_\(seg.startMs)",
        "startMs": seg.startMs,
        "endMs": max(seg.startMs, seg.endMs),
        "state": seg.state,
        "confidence": round((seg.confSum / Double(seg.count)) * 100.0) / 100.0,
        "modelVersion": modelVersion,
      ]
    }
  }

  private static func mergeAudioWindowPredictions(
    predictions: [(startMs: Int, endMs: Int, eventClass: String, confidence: Double)],
    modelVersion: String
  ) -> [[String: Any]] {
    guard !predictions.isEmpty else { return [] }
    let sorted = predictions.sorted { $0.startMs < $1.startMs }
    var merged: [(eventClass: String, startMs: Int, endMs: Int, confSum: Double, count: Int)] = []
    for p in sorted {
      if let last = merged.last,
         last.eventClass == p.eventClass,
         p.startMs <= last.endMs + 600 {
        merged[merged.count - 1].endMs = max(last.endMs, p.endMs)
        merged[merged.count - 1].confSum += p.confidence
        merged[merged.count - 1].count += 1
      } else {
        merged.append((
          eventClass: p.eventClass,
          startMs: p.startMs,
          endMs: p.endMs,
          confSum: p.confidence,
          count: 1
        ))
      }
    }
    return merged.enumerated().map { idx, seg in
      [
        "observationId": "obs_aud_tflite_\(seg.eventClass)_\(idx + 1)_\(seg.startMs)",
        "startMs": seg.startMs,
        "endMs": seg.endMs,
        "eventClass": seg.eventClass,
        "featureMethod": "mel_spectrogram_classifier",
        "confidence": round((seg.confSum / Double(seg.count)) * 100.0) / 100.0,
        "modelVersion": modelVersion,
      ]
    }
  }
}
