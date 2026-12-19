import AVFoundation
import Foundation

/**
 * Real-MP4 ネイティブ検証 CLI（ios/CoffeeVideoMemo/MediaAnalysisCore.swift を直接コンパイルして実行）
 *
 * Usage:
 *   swiftc ios/CoffeeVideoMemo/MediaAnalysisCore.swift scripts/verify_native_media_analysis.swift -o /tmp/verify_media_core
 *   /tmp/verify_media_core <command> <args...>
 *
 * Commands:
 *   analyze <mp4Path> <sessionId> [intervalMs] [maxFrames] [windowMs]
 *   roi <mp4Path> <timestampMs> <outDir> <baseName> <x> <y> <w> <h>
 *   wav <mp4Path> <startMs> <endMs> <outDir> <baseName>
 *   cleanup <sessionId>
 *   cancel-test <mp4Path> <sessionId>
 */
@main
struct VerifyRunner {
  static func printJson(_ dict: [String: Any]) {
    do {
      let data = try JSONSerialization.data(withJSONObject: dict, options: [.prettyPrinted, .sortedKeys])
      if let text = String(data: data, encoding: .utf8) {
        print(text)
      }
    } catch {
      fputs("JSON serialization error: \(error)\n", stderr)
      exit(2)
    }
  }

  static func main() {
    let args = CommandLine.arguments
    guard args.count >= 2 else {
      fputs("Usage: verify_media_core <analyze|roi|wav|cleanup|cancel-test> ...\n", stderr)
      exit(1)
    }

    let cmd = args[1]

    do {
      switch cmd {
      case "analyze":
        guard args.count >= 4 else {
          fputs("Usage: analyze <mp4Path> <sessionId> [intervalMs] [maxFrames] [windowMs]\n", stderr)
          exit(1)
        }
        let mp4Path = args[2]
        let sessionId = args[3]
        let intervalMs = args.count > 4 ? (Int(args[4]) ?? 2000) : 2000
        let maxFrames = args.count > 5 ? (Int(args[5]) ?? 180) : 180
        let windowMs = args.count > 6 ? (Int(args[6]) ?? 500) : 500

        let url = URL(fileURLWithPath: mp4Path)
        let asset = AVURLAsset(url: url)

        let t0 = Date()
        let videoRes = try MediaAnalysisCore.extractVideoFrames(
          asset: asset,
          sessionId: sessionId,
          intervalMs: intervalMs,
          maxFrames: maxFrames
        )
        let t1 = Date()
        let audioRes = try MediaAnalysisCore.extractAudioSpectralFeatures(
          asset: asset,
          sessionId: sessionId,
          windowMs: windowMs
        )
        let t2 = Date()

        printJson([
          "video": videoRes,
          "audio": audioRes,
          "timingsMs": [
            "videoExtractionMs": Int(round(t1.timeIntervalSince(t0) * 1000.0)),
            "audioExtractionMs": Int(round(t2.timeIntervalSince(t1) * 1000.0)),
          ],
        ])

      case "roi":
        guard args.count >= 10 else {
          fputs("Usage: roi <mp4Path> <tsMs> <outDir> <baseName> <x> <y> <w> <h>\n", stderr)
          exit(1)
        }
        let asset = AVURLAsset(url: URL(fileURLWithPath: args[2]))
        let tsMs = Int(args[3]) ?? 0
        let outDir = URL(fileURLWithPath: args[4], isDirectory: true)
        let baseName = args[5]
        let rect = MediaAnalysisCore.NormalizedRect(
          x: Double(args[6]) ?? 0.33,
          y: Double(args[7]) ?? 0.14,
          width: Double(args[8]) ?? 0.34,
          height: Double(args[9]) ?? 0.64
        )
        let res = try MediaAnalysisCore.extractFrameAndRoiCrop(
          asset: asset,
          timestampMs: tsMs,
          outputDir: outDir,
          baseName: baseName,
          roiRect: rect
        )
        printJson(res)

      case "wav":
        guard args.count >= 7 else {
          fputs("Usage: wav <mp4Path> <startMs> <endMs> <outDir> <baseName>\n", stderr)
          exit(1)
        }
        let asset = AVURLAsset(url: URL(fileURLWithPath: args[2]))
        let startMs = Int(args[3]) ?? 0
        let endMs = Int(args[4]) ?? 1000
        let outDir = URL(fileURLWithPath: args[5], isDirectory: true)
        let baseName = args[6]
        let res = try MediaAnalysisCore.extractAudioClipWav(
          asset: asset,
          startMs: startMs,
          endMs: endMs,
          outputDir: outDir,
          baseName: baseName
        )
        printJson(res)

      case "cleanup":
        guard args.count >= 3 else {
          fputs("Usage: cleanup <sessionId>\n", stderr)
          exit(1)
        }
        let removed = MediaAnalysisCore.cleanupSessionTempFiles(sessionId: args[2])
        printJson(["removedCount": removed])

      case "cancel-test":
        guard args.count >= 4 else {
          fputs("Usage: cancel-test <mp4Path> <sessionId>\n", stderr)
          exit(1)
        }
        let asset = AVURLAsset(url: URL(fileURLWithPath: args[2]))
        let sid = args[3]
        let group = DispatchGroup()
        var caughtCancelled = false
        group.enter()
        DispatchQueue.global(qos: .userInitiated).async {
          DispatchQueue.global(qos: .userInteractive).asyncAfter(deadline: .now() + 0.03) {
            MediaAnalysisCore.cancelSession(sid)
          }
          do {
            _ = try MediaAnalysisCore.extractVideoFrames(
              asset: asset,
              sessionId: sid,
              intervalMs: 500,
              maxFrames: 300
            )
          } catch MediaAnalysisCore.AnalysisCoreError.cancelled {
            caughtCancelled = true
          } catch {
            // ignore other
          }
          group.leave()
        }
        group.wait()
        let removed = MediaAnalysisCore.cleanupSessionTempFiles(sessionId: sid)
        printJson([
          "cancelledCleanly": caughtCancelled,
          "cleanedUpFiles": removed,
        ])

      case "zip":
        guard args.count >= 4 else {
          fputs("Usage: zip <srcDir> <dstZip>\n", stderr)
          exit(1)
        }
        let res = try MediaAnalysisCore.createZipArchive(
          sourceDir: URL(fileURLWithPath: args[2], isDirectory: true),
          destinationZip: URL(fileURLWithPath: args[3], isDirectory: false)
        )
        printJson(res)

      case "logmel":
        guard args.count >= 4 else {
          fputs("Usage: logmel <mp4Path> <sessionId>\n", stderr)
          exit(1)
        }
        let asset = AVURLAsset(url: URL(fileURLWithPath: args[2]))
        let res = try MediaAnalysisCore.extractLogMel64Windows(
          asset: asset,
          sessionId: args[3]
        )
        let firstPatch = res.patches.first
        let allFinite = res.patches.allSatisfy { p in p.values.allSatisfy { $0.isFinite } }
        printJson([
          "audioTrackPresent": res.audioTrackPresent,
          "durationMs": res.durationMs,
          "firstAudioPtsMs": res.firstAudioPtsMs,
          "windowCount": res.patches.count,
          "patchLength": firstPatch?.values.count ?? 0,
          "firstWindowStartMs": firstPatch?.startMs ?? 0,
          "firstWindowEndMs": firstPatch?.endMs ?? 0,
          "lastWindowEndMs": res.patches.last?.endMs ?? 0,
          "allFinite": allFinite,
        ])

      case "logmel-pcm":
        guard args.count >= 4 else {
          fputs("Usage: logmel-pcm <rawFloat32PcmPath> <outBinPath>\n", stderr)
          exit(1)
        }
        let rawData = try Data(contentsOf: URL(fileURLWithPath: args[2]))
        let sampleCount = rawData.count / MemoryLayout<Float>.size
        let samples: [Float] = rawData.withUnsafeBytes { raw in
          Array(raw.bindMemory(to: Float.self).prefix(sampleCount))
        }
        let patches = try MediaAnalysisCore.computeLogMel64FromPcm16k(samples)
        var outData = Data(capacity: patches.count * 96 * 64 * MemoryLayout<Float>.size)
        var meta: [[String: Any]] = []
        for p in patches {
          p.values.withUnsafeBufferPointer { buf in
            outData.append(UnsafeBufferPointer(start: UnsafeRawPointer(buf.baseAddress!).assumingMemoryBound(to: UInt8.self), count: buf.count * MemoryLayout<Float>.size))
          }
          meta.append([
            "startMs": p.startMs,
            "endMs": p.endMs,
            "rmsDb": round(p.rmsDb * 1000.0) / 1000.0,
            "length": p.values.count,
          ])
        }
        try outData.write(to: URL(fileURLWithPath: args[3]))
        printJson([
          "sampleCount": sampleCount,
          "windowCount": patches.count,
          "windows": meta,
        ])

      case "logmel-dump":
        guard args.count >= 5 else {
          fputs("Usage: logmel-dump <mediaPath> <sessionId> <outBinPath>\n", stderr)
          exit(1)
        }
        let asset = AVURLAsset(url: URL(fileURLWithPath: args[2]))
        let res = try MediaAnalysisCore.extractLogMel64Windows(
          asset: asset,
          sessionId: args[3]
        )
        var outData = Data(capacity: res.patches.count * 96 * 64 * MemoryLayout<Float>.size)
        var meta: [[String: Any]] = []
        for p in res.patches {
          p.values.withUnsafeBufferPointer { buf in
            outData.append(UnsafeBufferPointer(start: UnsafeRawPointer(buf.baseAddress!).assumingMemoryBound(to: UInt8.self), count: buf.count * MemoryLayout<Float>.size))
          }
          meta.append([
            "startMs": p.startMs,
            "endMs": p.endMs,
            "rmsDb": round(p.rmsDb * 1000.0) / 1000.0,
            "length": p.values.count,
          ])
        }
        try outData.write(to: URL(fileURLWithPath: args[4]))
        printJson([
          "audioTrackPresent": res.audioTrackPresent,
          "durationMs": res.durationMs,
          "firstAudioPtsMs": res.firstAudioPtsMs,
          "windowCount": res.patches.count,
          "windows": meta,
        ])

      default:
        fputs("Unknown command: \(cmd)\n", stderr)
        exit(1)
      }
    } catch {
      fputs("Error: \(error.localizedDescription)\n", stderr)
      exit(1)
    }
  }
}
