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

  private static func resolveBundledModelManifest() -> [String: Any]? {
    let path = Bundle.main.path(forResource: "model_manifest", ofType: "json")
      ?? Bundle.main.path(forResource: "model_manifest", ofType: "json", inDirectory: "Models")
    guard let manifestPath = path,
          let data = try? Data(contentsOf: URL(fileURLWithPath: manifestPath)),
          let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      return nil
    }
    return json
  }

  private static func loadBundledModelProvenance(
    modelName: String,
    modelPath: String
  ) -> (provenance: [String: Any], compatible: Bool, incompatibilityReason: String?) {
    let modelUrl = URL(fileURLWithPath: modelPath)
    let liveSha256 = MediaAnalysisCore.sha256Hex(ofFile: modelUrl) ?? ""
    let modelFile = "\(modelName).tflite"
    let manifest = resolveBundledModelManifest()
    let modelsMap = manifest?["models"] as? [String: Any]
    let entry = (modelsMap?[modelName] as? [String: Any])
      ?? (modelsMap?[modelFile] as? [String: Any])

    var incompatibleReason: String?
    if let expectedSha = entry?["modelSha256"] as? String,
       !expectedSha.isEmpty,
       !liveSha256.isEmpty,
       expectedSha.lowercased() != liveSha256.lowercased() {
      incompatibleReason = "model-sha256-mismatch"
    }
    if modelName == "coffee_audio_classifier",
       let backbone = entry?["backbone"] as? String,
       backbone != "logmel_dscnn" {
      incompatibleReason = "unsupported-audio-backbone:\(backbone)"
    }
    if let approved = entry?["deploymentApproved"] as? Bool, !approved {
      incompatibleReason = "model-not-deployment-approved"
    }

    let modelId = (entry?["modelId"] as? String) ?? modelName
    let modelVersion = (entry?["modelVersion"] as? String) ?? modelFile
    let provenance: [String: Any] = [
      "modelId": modelId,
      "modelVersion": modelVersion,
      "trainingRunId": entry?["trainingRunId"] ?? NSNull(),
      "modelSha256": liveSha256.isEmpty ? NSNull() : liveSha256,
      "labelSchemaVersion": entry?["labelSchemaVersion"] ?? NSNull(),
      "preprocessingVersion": entry?["preprocessingVersion"] ?? NSNull(),
      "datasetVersion": entry?["datasetVersion"] ?? NSNull(),
      "trainedAtIso": entry?["trainedAtIso"] ?? NSNull(),
      "modelFile": modelFile,
    ]
    return (provenance, incompatibleReason == nil, incompatibleReason)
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
   * 4状態ステータス: inferred / model-not-bundled / incompatible-model / inference-failed
   */
  @objc(classifyDripperVisualStates:timestampsMs:roiRect:sessionId:resolve:reject:)
  func classifyDripperVisualStates(
    _ framePaths: NSArray,
    timestampsMs: NSArray,
    roiRect: NSDictionary?,
    sessionId: NSString?,
    resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock
  ) {
    let sid = (sessionId as String?) ?? ""
    DispatchQueue.global(qos: .userInitiated).async {
      guard let modelPath = Self.resolveBundledModelPath(name: "dripper_state_classifier") else {
        resolve([
          "status": "model-not-bundled",
          "modelAvailable": false,
          "modelVersion": NSNull(),
          "modelProvenance": NSNull(),
          "observations": [],
          "attemptedCount": 0,
          "failedCount": 0,
          "reason": "visual-state-model-not-bundled",
        ])
        return
      }
      let provCheck = Self.loadBundledModelProvenance(
        modelName: "dripper_state_classifier",
        modelPath: modelPath
      )
      let modelVer = (provCheck.provenance["modelVersion"] as? String) ?? "dripper_state_classifier.tflite"
      if !provCheck.compatible {
        resolve([
          "status": "incompatible-model",
          "modelAvailable": false,
          "modelVersion": modelVer,
          "modelProvenance": provCheck.provenance,
          "observations": [],
          "attemptedCount": 0,
          "failedCount": 0,
          "reason": provCheck.incompatibilityReason ?? "visual-state-model-incompatible",
        ])
        return
      }

      let paths = framePaths.compactMap { $0 as? String }
      let tsList = timestampsMs.compactMap { ($0 as? NSNumber)?.intValue }
      guard !paths.isEmpty, paths.count == tsList.count else {
        resolve([
          "status": "inferred",
          "modelAvailable": true,
          "modelVersion": modelVer,
          "modelProvenance": provCheck.provenance,
          "observations": [],
          "attemptedCount": 0,
          "failedCount": 0,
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
          let inInfo = try interpreter.input(at: 0)
          let outInfo = try interpreter.output(at: 0)
          let inDims = inInfo.shape.dimensions
          let outDims = outInfo.shape.dimensions
          let outClasses = outDims.last ?? 0
          guard inDims == [1, 224, 224, 3],
                inInfo.dataType == .float32,
                outInfo.dataType == .float32,
                outClasses == Self.visualStateLabels.count else {
            resolve([
              "status": "incompatible-model",
              "modelAvailable": false,
              "modelVersion": modelVer,
              "modelProvenance": provCheck.provenance,
              "observations": [],
              "attemptedCount": 0,
              "failedCount": 0,
              "reason": "visual-state-contract-mismatch:in=\(inDims)/\(inInfo.dataType),out=\(outDims)/\(outInfo.dataType)",
            ])
            return
          }

          var framePredictions: [(tsMs: Int, state: String, confidence: Double)] = []
          var attemptedCount = 0
          var failedCount = 0
          var cancelled = false
          for idx in 0..<paths.count {
            if !sid.isEmpty && MediaAnalysisCore.isCancelled(sid) {
              cancelled = true
              break
            }
            attemptedCount += 1
            var frameOk = false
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
                guard scores.count == Self.visualStateLabels.count else { return }
                var bestIdx = 0
                var bestScore: Double = -1.0
                for (cIdx, s) in scores.enumerated() {
                  let d = Double(s)
                  if d.isFinite && d > bestScore {
                    bestScore = d
                    bestIdx = cIdx
                  }
                }
                if bestScore >= 0.0 {
                  framePredictions.append((
                    tsMs: tsList[idx],
                    state: Self.visualStateLabels[bestIdx],
                    confidence: max(0.0, min(1.0, bestScore))
                  ))
                  frameOk = true
                }
              } catch {
                // フレーム単位失敗はカウントして全フレーム失敗を検出する
              }
            }
            if !frameOk {
              failedCount += 1
            }
          }

          if cancelled {
            reject("media/cancelled", "視覚状態推論が中断されました (sessionId=\(sid))", nil)
            return
          }

          // 全フレーム推論失敗を「認識対象なし」として握りつぶさない（第5回レビュー §9）
          if attemptedCount > 0 && failedCount == attemptedCount {
            resolve([
              "status": "inference-failed",
              "modelAvailable": true,
              "modelVersion": modelVer,
              "modelProvenance": provCheck.provenance,
              "observations": [],
              "attemptedCount": attemptedCount,
              "failedCount": failedCount,
              "reason": "all-frames-inference-failed",
            ])
            return
          }

          let observations = Self.mergeVisualPredictions(
            predictions: framePredictions,
            modelVersion: modelVer
          )
          let partialReason: Any = failedCount > 0
            ? "partial-frame-failures:\(failedCount)/\(attemptedCount)"
            : NSNull()
          resolve([
            "status": "inferred",
            "modelAvailable": true,
            "modelVersion": modelVer,
            "modelProvenance": provCheck.provenance,
            "observations": observations,
            "attemptedCount": attemptedCount,
            "failedCount": failedCount,
            "reason": partialReason,
          ])
        } catch {
          resolve([
            "status": "inference-failed",
            "modelAvailable": true,
            "modelVersion": modelVer,
            "modelProvenance": provCheck.provenance,
            "observations": [],
            "attemptedCount": paths.count,
            "failedCount": paths.count,
            "reason": "visual-state-inference-error:\(error.localizedDescription)",
          ])
        }
      #else
        resolve([
          "status": "model-not-bundled",
          "modelAvailable": false,
          "modelVersion": NSNull(),
          "modelProvenance": NSNull(),
          "observations": [],
          "attemptedCount": 0,
          "failedCount": 0,
          "reason": "tflite-runtime-not-linked",
        ])
      #endif
    }
  }

  /**
   * 系統3: 音響イベント認識 TFLite 推論ランタイム（8クラス / 64-bin Log-Mel [1, 96, 64, 1]）
   * ストリーミング処理で O(1) メモリ消費を維持しつつ 0.96s窓・0.48sホップで全区間を推論する。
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
          "status": "model-not-bundled",
          "modelAvailable": false,
          "modelVersion": NSNull(),
          "modelProvenance": NSNull(),
          "observations": [],
          "attemptedCount": 0,
          "failedCount": 0,
          "reason": "audio-event-model-not-bundled",
        ])
        return
      }
      let provCheck = Self.loadBundledModelProvenance(
        modelName: "coffee_audio_classifier",
        modelPath: modelPath
      )
      let modelVer = (provCheck.provenance["modelVersion"] as? String) ?? "coffee_audio_classifier.tflite"
      if !provCheck.compatible {
        resolve([
          "status": "incompatible-model",
          "modelAvailable": false,
          "modelVersion": modelVer,
          "modelProvenance": provCheck.provenance,
          "observations": [],
          "attemptedCount": 0,
          "failedCount": 0,
          "reason": provCheck.incompatibilityReason ?? "audio-event-model-incompatible",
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
                let interpreter = try Interpreter(modelPath: modelPath)
                try interpreter.allocateTensors()
                let inInfo = try interpreter.input(at: 0)
                let outInfo = try interpreter.output(at: 0)
                let inDims = inInfo.shape.dimensions
                let outDims = outInfo.shape.dimensions
                let outClasses = outDims.last ?? 0
                guard inDims == [1, 96, 64, 1],
                      inInfo.dataType == .float32,
                      outInfo.dataType == .float32,
                      outClasses == Self.audioEventLabels.count else {
                  resolve([
                    "status": "incompatible-model",
                    "modelAvailable": false,
                    "modelVersion": modelVer,
                    "modelProvenance": provCheck.provenance,
                    "observations": [],
                    "attemptedCount": 0,
                    "failedCount": 0,
                    "reason": "audio-contract-mismatch:in=\(inDims)/\(inInfo.dataType),out=\(outDims)/\(outInfo.dataType)",
                  ])
                  return
                }

                var windowPreds: [(startMs: Int, endMs: Int, eventClass: String, confidence: Double)] = []
                var attemptedCount = 0
                var failedCount = 0

                let summary = try MediaAnalysisCore.streamLogMel64Windows(
                  asset: asset,
                  sessionId: sid
                ) { patch in
                  if patch.rmsDb <= -48.0 {
                    return
                  }
                  attemptedCount += 1
                  do {
                    let inputData = patch.values.withUnsafeBufferPointer { Data(buffer: $0) }
                    try interpreter.copy(inputData, toInputAt: 0)
                    try interpreter.invoke()
                    let outTensor = try interpreter.output(at: 0)
                    let scores: [Float32] = outTensor.data.withUnsafeBytes { raw in
                      Array(raw.bindMemory(to: Float32.self).prefix(Self.audioEventLabels.count))
                    }
                    guard scores.count == Self.audioEventLabels.count else {
                      failedCount += 1
                      return
                    }
                    var bestIdx = 0
                    var bestScore: Double = -1.0
                    for (cIdx, s) in scores.enumerated() {
                      let d = Double(s)
                      if d.isFinite && d > bestScore {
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
                  } catch {
                    failedCount += 1
                  }
                }

                guard summary.audioTrackPresent else {
                  resolve([
                    "status": "inferred",
                    "modelAvailable": true,
                    "modelVersion": modelVer,
                    "modelProvenance": provCheck.provenance,
                    "observations": [],
                    "attemptedCount": 0,
                    "failedCount": 0,
                    "reason": "no-audio-track",
                  ])
                  return
                }

                if attemptedCount > 0 && failedCount == attemptedCount {
                  resolve([
                    "status": "inference-failed",
                    "modelAvailable": true,
                    "modelVersion": modelVer,
                    "modelProvenance": provCheck.provenance,
                    "observations": [],
                    "attemptedCount": attemptedCount,
                    "failedCount": failedCount,
                    "reason": "all-audio-windows-inference-failed",
                  ])
                  return
                }

                let observations = Self.mergeAudioWindowPredictions(
                  predictions: windowPreds,
                  modelVersion: modelVer
                )
                let partialAudioReason: Any = failedCount > 0
                  ? "partial-audio-window-failures:\(failedCount)/\(attemptedCount)"
                  : NSNull()
                resolve([
                  "status": "inferred",
                  "modelAvailable": true,
                  "modelVersion": modelVer,
                  "modelProvenance": provCheck.provenance,
                  "observations": observations,
                  "attemptedCount": attemptedCount,
                  "failedCount": failedCount,
                  "reason": partialAudioReason,
                ])
              } catch MediaAnalysisCore.AnalysisCoreError.cancelled(let msg) {
                reject("media/cancelled", msg, nil)
              } catch {
                resolve([
                  "status": "inference-failed",
                  "modelAvailable": true,
                  "modelVersion": modelVer,
                  "modelProvenance": provCheck.provenance,
                  "observations": [],
                  "attemptedCount": 0,
                  "failedCount": 0,
                  "reason": "audio-inference-error:\(error.localizedDescription)",
                ])
              }
            }
          }
        }
      #else
        resolve([
          "status": "model-not-bundled",
          "modelAvailable": false,
          "modelVersion": NSNull(),
          "modelProvenance": NSNull(),
          "observations": [],
          "attemptedCount": 0,
          "failedCount": 0,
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

  /**
   * 人間が確認済みの ROI 画像を SHA-256 検証のうえ学習データ出力先へそのままコピーする（第5回レビュー §5）。
   */
  @objc(copyConfirmedImageToExport:destFilePath:expectedSha256:resolve:reject:)
  func copyConfirmedImageToExport(
    _ sourcePath: NSString,
    destFilePath: NSString,
    expectedSha256: NSString?,
    resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock
  ) {
    let rawSrc = sourcePath as String
    let cleanSrc = rawSrc.hasPrefix("file://")
      ? (URL(string: rawSrc)?.path ?? rawSrc)
      : rawSrc
    let dstUrl = URL(fileURLWithPath: destFilePath as String)
    let expected = (expectedSha256 as String?)?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

    DispatchQueue.global(qos: .userInitiated).async {
      let fm = FileManager.default
      guard fm.fileExists(atPath: cleanSrc) else {
        resolve(["copied": false, "reason": "source-image-missing", "sha256": NSNull()])
        return
      }
      let srcUrl = URL(fileURLWithPath: cleanSrc)
      let actualSha = MediaAnalysisCore.sha256Hex(ofFile: srcUrl) ?? ""
      if let exp = expected, !exp.isEmpty, actualSha.lowercased() != exp {
        resolve([
          "copied": false,
          "reason": "sha256-mismatch",
          "sha256": actualSha,
        ])
        return
      }
      do {
        try fm.createDirectory(at: dstUrl.deletingLastPathComponent(), withIntermediateDirectories: true)
        if fm.fileExists(atPath: dstUrl.path) {
          try fm.removeItem(at: dstUrl)
        }
        try fm.copyItem(at: srcUrl, to: dstUrl)
        resolve([
          "copied": true,
          "copiedPath": dstUrl.path,
          "sha256": actualSha,
          "reason": NSNull(),
        ])
      } catch {
        reject("export/confirmed-image-copy-failed", error.localizedDescription, error)
      }
    }
  }

  /**
   * バンドル済み AI モデル（既存2モデル + 状態/音響2モデル）の配置・SHA-256・マニフェスト状態を取得する（第5回レビュー §10・§15）。
   */
  @objc(getBundledModelsStatus:reject:)
  func getBundledModelsStatus(
    _ resolve: @escaping RCTPromiseResolveBlock,
    reject _: @escaping RCTPromiseRejectBlock
  ) {
    DispatchQueue.global(qos: .utility).async {
      let modelNames = [
        "mill_classifier",
        "dripper_classifier",
        "dripper_state_classifier",
        "coffee_audio_classifier",
      ]
      var items: [[String: Any]] = []
      for name in modelNames {
        if let path = Self.resolveBundledModelPath(name: name) {
          let prov = Self.loadBundledModelProvenance(modelName: name, modelPath: path)
          items.append([
            "modelName": name,
            "bundled": true,
            "compatible": prov.compatible,
            "incompatibilityReason": prov.incompatibilityReason ?? NSNull(),
            "provenance": prov.provenance,
          ])
        } else {
          items.append([
            "modelName": name,
            "bundled": false,
            "compatible": false,
            "incompatibilityReason": "not-bundled",
            "provenance": NSNull(),
          ])
        }
      }
      resolve([
        "platform": "ios",
        "manifestPresent": Self.resolveBundledModelManifest() != nil,
        "models": items,
      ])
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
