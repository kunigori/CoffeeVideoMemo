import CoreGraphics
import Foundation
import React
import UIKit
#if canImport(TensorFlowLite)
import TensorFlowLite
#endif

/**
 * アプリターゲット側 TFLite 器具識別ネイティブモジュール（RECOGNITION.md §1.3・Phase D-1）
 *
 * - Podfile で TensorFlowLiteSwift をリンクしているアプリ本体ターゲット内に配置することで、
 *   #if canImport(TensorFlowLite) が確実に有効になる。
 * - 前処理契約: EXIF正規化(.up) -> 正規化ROIクロップ -> 224x224 RGB -> (pixel - 127.5) / 127.5 (Float32)
 * - 出力契約: mill [1, 4], dripper [1, 7] のラベル順を TS / Android / ml/labels.json と厳密一致させる。
 */
@objc(EquipmentTFLiteBridge)
final class EquipmentTFLiteBridge: NSObject {
  private static let millLabels = [
    "comandante",
    "timemore",
    "1zpresso",
    "none_or_other",
  ]

  private static let dripperLabels = [
    "hario_v60",
    "hario_switch",
    "kalita_wave",
    "timemore_b75",
    "cafec_flower",
    "april_plastic_brewer",
    "none_or_other",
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

  @objc(getEquipmentModelStatus:reject:)
  func getEquipmentModelStatus(
    _ resolve: @escaping RCTPromiseResolveBlock,
    reject _: @escaping RCTPromiseRejectBlock
  ) {
    let millBundled = Self.resolveBundledModelPath(name: "mill_classifier") != nil
    let dripperBundled = Self.resolveBundledModelPath(name: "dripper_classifier") != nil
    #if canImport(TensorFlowLite)
      let runtimeLinked = true
    #else
      let runtimeLinked = false
    #endif
    resolve([
      "millModelBundled": millBundled,
      "dripperModelBundled": dripperBundled,
      "runtimeLinked": runtimeLinked,
    ])
  }

  @objc(classifyEquipmentInRegions:leftRegion:centerRegion:resolve:reject:)
  func classifyEquipmentInRegions(
    _ filePath: NSString,
    leftRegion: NSDictionary,
    centerRegion: NSDictionary,
    resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock
  ) {
    DispatchQueue.global(qos: .userInitiated).async {
      let millPath = Self.resolveBundledModelPath(name: "mill_classifier")
      let dripperPath = Self.resolveBundledModelPath(name: "dripper_classifier")
      guard let millPath, let dripperPath else {
        resolve([
          "status": "model-not-bundled",
          "millModelBundled": millPath != nil,
          "dripperModelBundled": dripperPath != nil,
          "runtimeLinked": false,
        ])
        return
      }

      #if canImport(TensorFlowLite)
        let rawPath = (filePath as String).trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanPath = rawPath.hasPrefix("file://")
          ? (URL(string: rawPath)?.path ?? rawPath)
          : rawPath
        guard let rawImage = UIImage(contentsOfFile: cleanPath) else {
          reject("tflite/image-not-found", "推論対象の画像ファイルが読み込めません: \(cleanPath)", nil)
          return
        }
        let normalized = Self.normalizeImageOrientation(rawImage)
        guard let cgImage = normalized.cgImage else {
          reject("tflite/invalid-image", "CGImage の変換に失敗しました。", nil)
          return
        }

        do {
          let leftCrop = try Self.cropNormalized(cgImage: cgImage, region: leftRegion)
          let centerCrop = try Self.cropNormalized(cgImage: cgImage, region: centerRegion)

          let millRes = try Self.runInterpreter(
            modelPath: millPath,
            image: leftCrop,
            labels: Self.millLabels
          )
          let dripperRes = try Self.runInterpreter(
            modelPath: dripperPath,
            image: centerCrop,
            labels: Self.dripperLabels
          )

          resolve([
            "status": "inferred",
            "millModelBundled": true,
            "dripperModelBundled": true,
            "runtimeLinked": true,
            "millLabel": millRes.label,
            "millConfidence": millRes.confidence,
            "dripperLabel": dripperRes.label,
            "dripperConfidence": dripperRes.confidence,
          ])
        } catch {
          reject("tflite/inference-failed", error.localizedDescription, error)
        }
      #else
        resolve([
          "status": "runtime-not-linked",
          "millModelBundled": true,
          "dripperModelBundled": true,
          "runtimeLinked": false,
        ])
      #endif
    }
  }

  private static func normalizeImageOrientation(_ image: UIImage) -> UIImage {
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

  private static func cropNormalized(cgImage: CGImage, region: NSDictionary) throws -> CGImage {
    let imgW = CGFloat(cgImage.width)
    let imgH = CGFloat(cgImage.height)
    let rx = max(0.0, min(1.0, (region["x"] as? Double) ?? 0.0))
    let ry = max(0.0, min(1.0, (region["y"] as? Double) ?? 0.0))
    let rw = max(0.05, min(1.0 - rx, (region["width"] as? Double) ?? 1.0))
    let rh = max(0.05, min(1.0 - ry, (region["height"] as? Double) ?? 1.0))

    let rect = CGRect(
      x: floor(CGFloat(rx) * imgW),
      y: floor(CGFloat(ry) * imgH),
      width: max(1.0, floor(CGFloat(rw) * imgW)),
      height: max(1.0, floor(CGFloat(rh) * imgH))
    ).intersection(CGRect(x: 0, y: 0, width: imgW, height: imgH))

    guard let cropped = cgImage.cropping(to: rect) else {
      throw NSError(
        domain: "EquipmentTFLiteBridge",
        code: 10,
        userInfo: [NSLocalizedDescriptionKey: "ROIクロップに失敗しました。"]
      )
    }
    return cropped
  }

  #if canImport(TensorFlowLite)
  private static func runInterpreter(
    modelPath: String,
    image: CGImage,
    labels: [String]
  ) throws -> (label: String, confidence: Double) {
    let inputSize = 224
    let bytesPerRow = inputSize * 4
    var rgbaBytes = [UInt8](repeating: 0, count: inputSize * inputSize * 4)
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    let bitmapInfo = CGImageAlphaInfo.noneSkipLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue

    guard let context = CGContext(
      data: &rgbaBytes,
      width: inputSize,
      height: inputSize,
      bitsPerComponent: 8,
      bytesPerRow: bytesPerRow,
      space: colorSpace,
      bitmapInfo: bitmapInfo
    ) else {
      throw NSError(
        domain: "EquipmentTFLiteBridge",
        code: 11,
        userInfo: [NSLocalizedDescriptionKey: "224x224 RGB リサイズコンテキストの作成に失敗しました。"]
      )
    }
    context.interpolationQuality = .high
    context.draw(image, in: CGRect(x: 0, y: 0, width: inputSize, height: inputSize))

    var inputFloats = [Float32](repeating: 0, count: inputSize * inputSize * 3)
    for i in 0..<(inputSize * inputSize) {
      let base = i * 4
      let outBase = i * 3
      inputFloats[outBase] = (Float32(rgbaBytes[base]) - 127.5) / 127.5
      inputFloats[outBase + 1] = (Float32(rgbaBytes[base + 1]) - 127.5) / 127.5
      inputFloats[outBase + 2] = (Float32(rgbaBytes[base + 2]) - 127.5) / 127.5
    }

    let interpreter = try Interpreter(modelPath: modelPath)
    try interpreter.allocateTensors()

    let outputTensorInfo = try interpreter.output(at: 0)
    let outputClassCount = outputTensorInfo.shape.dimensions.last ?? 0
    guard outputClassCount == labels.count else {
      throw NSError(
        domain: "EquipmentTFLiteBridge",
        code: 12,
        userInfo: [
          NSLocalizedDescriptionKey:
            "TFLite出力クラス数(\(outputClassCount))とアプリ定義ラベル数(\(labels.count))が一致しません。",
        ]
      )
    }

    let inputData = inputFloats.withUnsafeBufferPointer { Data(buffer: $0) }
    try interpreter.copy(inputData, toInputAt: 0)
    try interpreter.invoke()

    let outputTensor = try interpreter.output(at: 0)
    let scores: [Float32] = outputTensor.data.withUnsafeBytes { rawBuffer in
      let typed = rawBuffer.bindMemory(to: Float32.self)
      return Array(typed.prefix(labels.count))
    }

    var bestIdx = 0
    var bestScore: Double = -1.0
    for (idx, score) in scores.enumerated() {
      let d = Double(score)
      if d > bestScore {
        bestScore = d
        bestIdx = idx
      }
    }
    return (labels[bestIdx], max(0.0, min(1.0, bestScore)))
  }
  #endif
}
