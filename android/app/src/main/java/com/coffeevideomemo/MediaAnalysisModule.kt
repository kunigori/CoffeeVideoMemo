package com.coffeevideomemo

import android.graphics.Bitmap
import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.os.Build
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableArray
import com.facebook.react.bridge.ReadableMap
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import kotlin.math.PI
import kotlin.math.ceil
import kotlin.math.cos
import kotlin.math.exp
import kotlin.math.floor
import kotlin.math.ln
import kotlin.math.log10
import kotlin.math.max
import kotlin.math.min
import kotlin.math.round
import kotlin.math.sin
import kotlin.math.sqrt

/**
 * React Native Android ネイティブブリッジ: MediaAnalysisBridge（第3回レビュー §1・§3）
 *
 * - MediaMetadataRetriever + MediaExtractor による動画フレーム抽出（file:// / content:// 両対応）
 *   ※ 固定60フレーム打ち切りを行わず、長時間動画でも動画全体 [0 .. durationMs] を適応ステップでカバー
 * - MediaExtractor + MediaCodec による音声PCMストリーミング抽出
 * - 1024-pt Radix-2 FFT による周波数帯域比・スペクトル重心・平坦度・周期変調スコア算出（iOS vDSP と同一式）
 * - 音声トラック不在時は例外にせず audioTrackPresent = false を安全返却（ダミー生成禁止）
 * - Bitmap.recycle() とストリーミング処理で長時間動画の省メモリ化を担保
 * - キャンセル対応・一時ファイル削除・学習データ用 ROI クロップ / WAV クリップ出力
 */
class MediaAnalysisModule(
  private val reactContext: ReactApplicationContext,
) : ReactContextBaseJavaModule(reactContext) {

  private val executor = Executors.newSingleThreadExecutor()
  private val cancelledSessions = ConcurrentHashMap.newKeySet<String>()

  override fun getName(): String = "MediaAnalysisBridge"

  private fun sanitizeId(raw: String): String =
    raw.replace(Regex("[^A-Za-z0-9_\\-]"), "_")

  private fun sessionTempDir(sessionId: String): File =
    File(File(reactContext.cacheDir, "CoffeeVideoMemoAnalysis"), sanitizeId(sessionId))

  private fun setRetrieverSource(retriever: MediaMetadataRetriever, videoPath: String) {
    val trimmed = videoPath.trim()
    when {
      trimmed.startsWith("content://") -> {
        retriever.setDataSource(reactContext, Uri.parse(trimmed))
      }
      trimmed.startsWith("file://") -> {
        val path = Uri.parse(trimmed).path ?: trimmed.removePrefix("file://")
        retriever.setDataSource(path)
      }
      else -> {
        retriever.setDataSource(trimmed)
      }
    }
  }

  private fun setExtractorSource(extractor: MediaExtractor, videoPath: String) {
    val trimmed = videoPath.trim()
    when {
      trimmed.startsWith("content://") -> {
        extractor.setDataSource(reactContext, Uri.parse(trimmed), null)
      }
      trimmed.startsWith("file://") -> {
        val path = Uri.parse(trimmed).path ?: trimmed.removePrefix("file://")
        extractor.setDataSource(path)
      }
      else -> {
        extractor.setDataSource(trimmed)
      }
    }
  }

  private fun buildAdaptiveTimestampsMs(
    durationMs: Long,
    requestedIntervalMs: Int,
    maxFrames: Int,
  ): Pair<List<Long>, Int> {
    if (durationMs <= 0L) {
      return Pair(listOf(0L), max(250, requestedIntervalMs))
    }
    val safeInterval = max(250, requestedIntervalMs)
    val endMarginMs = max(0L, durationMs - 100L)
    var effectiveInterval = safeInterval
    if (maxFrames > 1) {
      val estimatedCount = (endMarginMs / safeInterval) + 1
      if (estimatedCount > maxFrames) {
        effectiveInterval = max(
          safeInterval,
          ceil(endMarginMs.toDouble() / (maxFrames - 1).toDouble()).toInt(),
        )
      }
    }
    val timestamps = ArrayList<Long>()
    var t = 0L
    while (t < endMarginMs) {
      timestamps.add(t)
      t += effectiveInterval
      if (maxFrames > 0 && timestamps.size >= maxFrames - 1) {
        break
      }
    }
    if (timestamps.isEmpty() || timestamps.last() != endMarginMs) {
      timestamps.add(endMarginMs)
    }
    return Pair(timestamps, effectiveInterval)
  }

  private fun measureFirstVideoFramePtsMs(videoPath: String): Long? {
    val extractor = MediaExtractor()
    return try {
      setExtractorSource(extractor, videoPath)
      var videoTrackIndex = -1
      for (i in 0 until extractor.trackCount) {
        val fmt = extractor.getTrackFormat(i)
        val mime = fmt.getString(MediaFormat.KEY_MIME) ?: ""
        if (mime.startsWith("video/")) {
          videoTrackIndex = i
          break
        }
      }
      if (videoTrackIndex < 0) return null
      extractor.selectTrack(videoTrackIndex)
      val ptsUs = extractor.sampleTime
      if (ptsUs >= 0L) ptsUs / 1000L else null
    } catch (_: Throwable) {
      null
    } finally {
      try {
        extractor.release()
      } catch (_: Throwable) {
      }
    }
  }

  @ReactMethod
  fun extractVideoFrames(
    videoPath: String,
    sessionId: String,
    intervalMs: Int,
    maxFrames: Int,
    promise: Promise,
  ) {
    cancelledSessions.remove(sessionId)
    executor.execute {
      val retriever = MediaMetadataRetriever()
      try {
        setRetrieverSource(retriever, videoPath)
        val durationMs =
          retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull() ?: 0L
        val rawW =
          retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH)?.toIntOrNull() ?: 0
        val rawH =
          retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT)?.toIntOrNull() ?: 0
        val rotation =
          retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_ROTATION)?.toIntOrNull() ?: 0

        val isRotated90 = rotation == 90 || rotation == 270
        val displayW = if (isRotated90) rawH else rawW
        val displayH = if (isRotated90) rawW else rawH
        val orientation = if (displayW >= displayH) "landscape" else "portrait"
        val firstFramePtsMs = measureFirstVideoFramePtsMs(videoPath)

        val (timestamps, effectiveIntervalMs) = buildAdaptiveTimestampsMs(
          durationMs = durationMs,
          requestedIntervalMs = intervalMs,
          maxFrames = maxFrames,
        )

        val framesDir = File(sessionTempDir(sessionId), "frames")
        if (!framesDir.exists()) {
          framesDir.mkdirs()
        }

        val framesArray = Arguments.createArray()
        val maxDim = 960

        for ((index, tsMs) in timestamps.withIndex()) {
          if (cancelledSessions.contains(sessionId)) {
            promise.reject("media/cancelled", "メディア抽出が中断されました (sessionId=$sessionId)")
            return@execute
          }

          val bitmap: Bitmap? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1 && displayW > 0 && displayH > 0) {
            val scale = min(1.0, maxDim.toDouble() / max(displayW, displayH).toDouble())
            val dstW = max(1, (displayW * scale).toInt())
            val dstH = max(1, (displayH * scale).toInt())
            retriever.getScaledFrameAtTime(
              tsMs * 1000L,
              MediaMetadataRetriever.OPTION_CLOSEST,
              dstW,
              dstH,
            )
          } else {
            retriever.getFrameAtTime(tsMs * 1000L, MediaMetadataRetriever.OPTION_CLOSEST)
          }

          if (bitmap != null) {
            try {
              val outFile = File(framesDir, String.format("frame_%04d_%07dms.jpg", index, tsMs))
              FileOutputStream(outFile).use { fos ->
                bitmap.compress(Bitmap.CompressFormat.JPEG, 82, fos)
              }
              val item = Arguments.createMap().apply {
                putDouble("timestampMs", tsMs.toDouble())
                putString("filePath", outFile.absolutePath)
                putInt("width", bitmap.width)
                putInt("height", bitmap.height)
              }
              framesArray.pushMap(item)
            } finally {
              bitmap.recycle()
            }
          }
        }

        val result = Arguments.createMap().apply {
          putArray("frames", framesArray)
          if (firstFramePtsMs != null) {
            putDouble("firstFramePtsMs", firstFramePtsMs.toDouble())
          } else {
            putNull("firstFramePtsMs")
          }
          putDouble("durationMs", durationMs.toDouble())
          putInt("videoWidth", displayW)
          putInt("videoHeight", displayH)
          putString("orientation", orientation)
          putInt("effectiveIntervalMs", effectiveIntervalMs)
          putString("tempDirectory", framesDir.absolutePath)
        }
        promise.resolve(result)
      } catch (e: Throwable) {
        promise.reject("media/frame-extraction-failed", e.message ?: "動画フレーム抽出に失敗しました。", e)
      } finally {
        try {
          retriever.release()
        } catch (_: Throwable) {
        }
      }
    }
  }

  @ReactMethod
  fun extractAudioSpectralFeatures(
    videoPath: String,
    sessionId: String,
    windowMs: Int,
    promise: Promise,
  ) {
    cancelledSessions.remove(sessionId)
    executor.execute {
      val extractor = MediaExtractor()
      var codec: MediaCodec? = null
      try {
        setExtractorSource(extractor, videoPath)
        var audioTrackIndex = -1
        var audioFormat: MediaFormat? = null
        for (i in 0 until extractor.trackCount) {
          val fmt = extractor.getTrackFormat(i)
          val mime = fmt.getString(MediaFormat.KEY_MIME) ?: ""
          if (mime.startsWith("audio/")) {
            audioTrackIndex = i
            audioFormat = fmt
            break
          }
        }

        if (audioTrackIndex < 0 || audioFormat == null) {
          val emptyResult = Arguments.createMap().apply {
            putBoolean("audioTrackPresent", false)
            putArray("spectralFrames", Arguments.createArray())
            putNull("sampleRateHz")
            putNull("durationMs")
            putString("reason", "no-audio-track")
          }
          promise.resolve(emptyResult)
          return@execute
        }

        extractor.selectTrack(audioTrackIndex)
        val mime = audioFormat.getString(MediaFormat.KEY_MIME) ?: "audio/mp4a-latm"
        var sampleRate = audioFormat.getInteger(MediaFormat.KEY_SAMPLE_RATE)
        var channelCount = if (audioFormat.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) {
          audioFormat.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
        } else {
          1
        }

        codec = MediaCodec.createDecoderByType(mime)
        codec.configure(audioFormat, null, null, 0)
        codec.start()

        val safeWindowMs = max(200, min(2000, windowMs))
        val fftSize = 1024
        val hannWindow = DoubleArray(fftSize) { n ->
          0.5 * (1.0 - cos(2.0 * PI * n.toDouble() / (fftSize - 1).toDouble()))
        }

        val pending = ArrayList<Float>(sampleRate * 2)
        var processedSamples = 0L
        val spectralFrames = Arguments.createArray()

        val bufferInfo = MediaCodec.BufferInfo()
        var inputEos = false
        var outputEos = false

        while (!outputEos) {
          if (cancelledSessions.contains(sessionId)) {
            promise.reject("media/cancelled", "音声解析が中断されました (sessionId=$sessionId)")
            return@execute
          }

          if (!inputEos) {
            val inIdx = codec.dequeueInputBuffer(10_000L)
            if (inIdx >= 0) {
              val inBuf = codec.getInputBuffer(inIdx)
              if (inBuf != null) {
                val sampleSize = extractor.readSampleData(inBuf, 0)
                if (sampleSize < 0) {
                  codec.queueInputBuffer(inIdx, 0, 0, 0L, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
                  inputEos = true
                } else {
                  val ptsUs = extractor.sampleTime
                  codec.queueInputBuffer(inIdx, 0, sampleSize, ptsUs, 0)
                  extractor.advance()
                }
              }
            }
          }

          val outIdx = codec.dequeueOutputBuffer(bufferInfo, 10_000L)
          when {
            outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED -> {
              val outFmt = codec.outputFormat
              if (outFmt.containsKey(MediaFormat.KEY_SAMPLE_RATE)) {
                sampleRate = outFmt.getInteger(MediaFormat.KEY_SAMPLE_RATE)
              }
              if (outFmt.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) {
                channelCount = max(1, outFmt.getInteger(MediaFormat.KEY_CHANNEL_COUNT))
              }
            }
            outIdx >= 0 -> {
              val outBuf = codec.getOutputBuffer(outIdx)
              if (outBuf != null && bufferInfo.size > 0) {
                outBuf.position(bufferInfo.offset)
                outBuf.limit(bufferInfo.offset + bufferInfo.size)
                val shortBuf = outBuf.order(ByteOrder.LITTLE_ENDIAN).asShortBuffer()
                val totalShorts = shortBuf.remaining()
                val frameSamples = totalShorts / max(1, channelCount)
                for (f in 0 until frameSamples) {
                  var sum = 0f
                  for (ch in 0 until channelCount) {
                    sum += shortBuf.get().toFloat() / 32768f
                  }
                  pending.add(sum / channelCount.toFloat())
                }
              }
              codec.releaseOutputBuffer(outIdx, false)
              if ((bufferInfo.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) {
                outputEos = true
              }

              val windowSamples = max(fftSize, round(sampleRate.toDouble() * safeWindowMs / 1000.0).toInt())
              while (pending.size >= windowSamples) {
                val slice = FloatArray(windowSamples) { i -> pending[i] }
                pending.subList(0, windowSamples).clear()
                val startMs = round(processedSamples.toDouble() * 1000.0 / sampleRate.toDouble()).toLong()
                processedSamples += windowSamples
                val endMs = round(processedSamples.toDouble() * 1000.0 / sampleRate.toDouble()).toLong()
                spectralFrames.pushMap(
                  computeWindowSpectralFeature(
                    samples = slice,
                    sampleRate = sampleRate.toDouble(),
                    startMs = startMs,
                    endMs = endMs,
                    fftSize = fftSize,
                    hannWindow = hannWindow,
                  ),
                )
              }
            }
          }
        }

        if (pending.size >= fftSize) {
          val slice = FloatArray(pending.size) { i -> pending[i] }
          val startMs = round(processedSamples.toDouble() * 1000.0 / sampleRate.toDouble()).toLong()
          processedSamples += slice.size
          val endMs = round(processedSamples.toDouble() * 1000.0 / sampleRate.toDouble()).toLong()
          spectralFrames.pushMap(
            computeWindowSpectralFeature(
              samples = slice,
              sampleRate = sampleRate.toDouble(),
              startMs = startMs,
              endMs = endMs,
              fftSize = fftSize,
              hannWindow = hannWindow,
            ),
          )
        }

        val totalAudioDurationMs = round(processedSamples.toDouble() * 1000.0 / sampleRate.toDouble()).toLong()
        val res = Arguments.createMap().apply {
          putBoolean("audioTrackPresent", true)
          putArray("spectralFrames", spectralFrames)
          putInt("sampleRateHz", sampleRate)
          putDouble("durationMs", totalAudioDurationMs.toDouble())
          putNull("reason")
        }
        promise.resolve(res)
      } catch (e: Throwable) {
        promise.reject("media/audio-extraction-failed", e.message ?: "音声PCM抽出に失敗しました。", e)
      } finally {
        try {
          codec?.stop()
          codec?.release()
        } catch (_: Throwable) {
        }
        try {
          extractor.release()
        } catch (_: Throwable) {
        }
      }
    }
  }

  @ReactMethod
  fun cancelMediaExtraction(sessionId: String, promise: Promise) {
    cancelledSessions.add(sessionId)
    promise.resolve(true)
  }

  @ReactMethod
  fun cleanupSessionAnalysisTempFiles(sessionId: String, promise: Promise) {
    executor.execute {
      val dir = sessionTempDir(sessionId)
      var removed = 0
      if (dir.exists()) {
        removed = dir.walkBottomUp().count()
        dir.deleteRecursively()
      }
      val map = Arguments.createMap().apply {
        putInt("removedCount", removed)
      }
      promise.resolve(map)
    }
  }

  @ReactMethod
  fun classifyDripperVisualStates(
    framePaths: ReadableArray,
    @Suppress("UNUSED_PARAMETER") timestampsMs: ReadableArray,
    promise: Promise,
  ) {
    // 専用9状態モデル (dripper_state_classifier.tflite) が未配置時はダミー推論を生成しない
    val hasModel = try {
      reactContext.assets.open("dripper_state_classifier.tflite").use { true }
    } catch (_: Throwable) {
      false
    }
    val res = Arguments.createMap().apply {
      putBoolean("modelAvailable", false)
      putNull("modelVersion")
      putArray("observations", Arguments.createArray())
      putString(
        "reason",
        if (hasModel && framePaths.size() > 0) {
          "visual-state-inference-runtime-pending"
        } else {
          "visual-state-model-not-bundled"
        },
      )
    }
    promise.resolve(res)
  }

  @ReactMethod
  fun getTrainingExportsRootDirectory(promise: Promise) {
    try {
      val root = File(reactContext.filesDir, "TrainingExports")
      if (!root.exists()) {
        root.mkdirs()
      }
      promise.resolve(root.absolutePath)
    } catch (e: Throwable) {
      promise.reject("training/dir-failed", e.message ?: "出力ディレクトリの作成に失敗しました。", e)
    }
  }

  @ReactMethod
  fun extractTrainingFrameWithRoi(
    videoPath: String,
    timestampMs: Int,
    outputDir: String,
    baseName: String,
    roiRect: ReadableMap?,
    promise: Promise,
  ) {
    executor.execute {
      val retriever = MediaMetadataRetriever()
      var fullBitmap: Bitmap? = null
      var roiBitmap: Bitmap? = null
      try {
        setRetrieverSource(retriever, videoPath)
        val outDirFile = File(outputDir)
        if (!outDirFile.exists()) outDirFile.mkdirs()
        fullBitmap = retriever.getFrameAtTime(max(0, timestampMs) * 1000L, MediaMetadataRetriever.OPTION_CLOSEST)
          ?: throw IllegalStateException("フレーム取得に失敗しました (timestampMs=$timestampMs)")

        val safeBase = sanitizeId(baseName)
        val fullFile = File(outDirFile, "${safeBase}_full.jpg")
        FileOutputStream(fullFile).use { fos ->
          fullBitmap.compress(Bitmap.CompressFormat.JPEG, 90, fos)
        }

        var roiPath: String? = null
        var roiW = 0
        var roiH = 0
        if (roiRect != null && roiRect.hasKey("x") && roiRect.hasKey("y") &&
          roiRect.hasKey("width") && roiRect.hasKey("height")
        ) {
          val rx = max(0.0, min(1.0, roiRect.getDouble("x")))
          val ry = max(0.0, min(1.0, roiRect.getDouble("y")))
          val rw = max(0.01, min(1.0 - rx, roiRect.getDouble("width")))
          val rh = max(0.01, min(1.0 - ry, roiRect.getDouble("height")))
          val left = max(0, min(fullBitmap.width - 1, floor(rx * fullBitmap.width).toInt()))
          val top = max(0, min(fullBitmap.height - 1, floor(ry * fullBitmap.height).toInt()))
          val cropW = max(1, min(fullBitmap.width - left, floor(rw * fullBitmap.width).toInt()))
          val cropH = max(1, min(fullBitmap.height - top, floor(rh * fullBitmap.height).toInt()))
          roiBitmap = Bitmap.createBitmap(fullBitmap, left, top, cropW, cropH)
          val roiFile = File(outDirFile, "${safeBase}_roi.jpg")
          FileOutputStream(roiFile).use { fos ->
            roiBitmap.compress(Bitmap.CompressFormat.JPEG, 92, fos)
          }
          roiPath = roiFile.absolutePath
          roiW = roiBitmap.width
          roiH = roiBitmap.height
        }

        val map = Arguments.createMap().apply {
          putDouble("timestampMs", timestampMs.toDouble())
          putString("framePath", fullFile.absolutePath)
          if (roiPath != null) putString("roiCropPath", roiPath) else putNull("roiCropPath")
          putInt("width", fullBitmap.width)
          putInt("height", fullBitmap.height)
          putInt("roiWidth", roiW)
          putInt("roiHeight", roiH)
          putString("orientation", if (fullBitmap.width >= fullBitmap.height) "landscape" else "portrait")
        }
        promise.resolve(map)
      } catch (e: Throwable) {
        promise.reject("training/frame-export-failed", e.message ?: "学習用フレーム抽出に失敗しました。", e)
      } finally {
        roiBitmap?.recycle()
        fullBitmap?.recycle()
        try {
          retriever.release()
        } catch (_: Throwable) {
        }
      }
    }
  }

  @ReactMethod
  fun extractTrainingAudioClipWav(
    videoPath: String,
    startMs: Int,
    endMs: Int,
    outputDir: String,
    baseName: String,
    promise: Promise,
  ) {
    executor.execute {
      if (endMs <= startMs) {
        promise.reject("training/invalid-range", "endMs($endMs) <= startMs($startMs)")
        return@execute
      }
      val extractor = MediaExtractor()
      var codec: MediaCodec? = null
      try {
        setExtractorSource(extractor, videoPath)
        var audioTrackIndex = -1
        var audioFormat: MediaFormat? = null
        for (i in 0 until extractor.trackCount) {
          val fmt = extractor.getTrackFormat(i)
          val mime = fmt.getString(MediaFormat.KEY_MIME) ?: ""
          if (mime.startsWith("audio/")) {
            audioTrackIndex = i
            audioFormat = fmt
            break
          }
        }
        if (audioTrackIndex < 0 || audioFormat == null) {
          val map = Arguments.createMap().apply {
            putBoolean("audioTrackPresent", false)
            putNull("audioClipPath")
            putNull("sampleRateHz")
            putInt("durationMs", 0)
            putString("reason", "no-audio-track")
          }
          promise.resolve(map)
          return@execute
        }

        extractor.selectTrack(audioTrackIndex)
        extractor.seekTo(max(0, startMs) * 1000L, MediaExtractor.SEEK_TO_CLOSEST_SYNC)
        val mime = audioFormat.getString(MediaFormat.KEY_MIME) ?: "audio/mp4a-latm"
        var sampleRate = audioFormat.getInteger(MediaFormat.KEY_SAMPLE_RATE)
        var channelCount = if (audioFormat.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) {
          max(1, audioFormat.getInteger(MediaFormat.KEY_CHANNEL_COUNT))
        } else {
          1
        }
        codec = MediaCodec.createDecoderByType(mime)
        codec.configure(audioFormat, null, null, 0)
        codec.start()

        val pcmOut = ByteArrayOutputStream()
        val info = MediaCodec.BufferInfo()
        val startUs = max(0, startMs) * 1000L
        val endUs = endMs * 1000L
        var inputEos = false
        var outputEos = false

        while (!outputEos) {
          if (!inputEos) {
            val inIdx = codec.dequeueInputBuffer(10_000L)
            if (inIdx >= 0) {
              val inBuf = codec.getInputBuffer(inIdx)
              if (inBuf != null) {
                val sz = extractor.readSampleData(inBuf, 0)
                val ptsUs = extractor.sampleTime
                if (sz < 0 || ptsUs > endUs) {
                  codec.queueInputBuffer(inIdx, 0, 0, 0L, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
                  inputEos = true
                } else {
                  codec.queueInputBuffer(inIdx, 0, sz, ptsUs, 0)
                  extractor.advance()
                }
              }
            }
          }
          val outIdx = codec.dequeueOutputBuffer(info, 10_000L)
          if (outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
            val f = codec.outputFormat
            if (f.containsKey(MediaFormat.KEY_SAMPLE_RATE)) sampleRate = f.getInteger(MediaFormat.KEY_SAMPLE_RATE)
            if (f.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) channelCount = max(1, f.getInteger(MediaFormat.KEY_CHANNEL_COUNT))
          } else if (outIdx >= 0) {
            val outBuf = codec.getOutputBuffer(outIdx)
            if (outBuf != null && info.size > 0 && info.presentationTimeUs >= startUs) {
              outBuf.position(info.offset)
              outBuf.limit(info.offset + info.size)
              val shortBuf = outBuf.order(ByteOrder.LITTLE_ENDIAN).asShortBuffer()
              val frames = shortBuf.remaining() / channelCount
              val monoBytes = ByteBuffer.allocate(frames * 2).order(ByteOrder.LITTLE_ENDIAN)
              for (i in 0 until frames) {
                var sum = 0
                for (c in 0 until channelCount) {
                  sum += shortBuf.get().toInt()
                }
                monoBytes.putShort((sum / channelCount).coerceIn(-32768, 32767).toShort())
              }
              pcmOut.write(monoBytes.array())
            }
            codec.releaseOutputBuffer(outIdx, false)
            if ((info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) {
              outputEos = true
            }
          }
        }

        val outDirFile = File(outputDir)
        if (!outDirFile.exists()) outDirFile.mkdirs()
        val wavFile = File(outDirFile, "${sanitizeId(baseName)}.wav")
        val pcmBytes = pcmOut.toByteArray()
        writeWavFile(wavFile, pcmBytes, sampleRate)
        val actualDurMs = round((pcmBytes.size / 2).toDouble() * 1000.0 / sampleRate.toDouble()).toInt()

        val res = Arguments.createMap().apply {
          putBoolean("audioTrackPresent", true)
          putString("audioClipPath", wavFile.absolutePath)
          putInt("sampleRateHz", sampleRate)
          putInt("durationMs", actualDurMs)
          putNull("reason")
        }
        promise.resolve(res)
      } catch (e: Throwable) {
        promise.reject("training/audio-export-failed", e.message ?: "音声クリップ抽出に失敗しました。", e)
      } finally {
        try {
          codec?.stop()
          codec?.release()
        } catch (_: Throwable) {
        }
        try {
          extractor.release()
        } catch (_: Throwable) {
        }
      }
    }
  }

  @ReactMethod
  fun writeTrainingDatasetFile(filePath: String, content: String, promise: Promise) {
    executor.execute {
      try {
        val f = File(filePath)
        f.parentFile?.let { if (!it.exists()) it.mkdirs() }
        f.writeText(content, Charsets.UTF_8)
        promise.resolve(f.absolutePath)
      } catch (e: Throwable) {
        promise.reject("training/write-failed", e.message ?: "学習データファイルの保存に失敗しました。", e)
      }
    }
  }

  private fun computeWindowSpectralFeature(
    samples: FloatArray,
    sampleRate: Double,
    startMs: Long,
    endMs: Long,
    fftSize: Int,
    hannWindow: DoubleArray,
  ) = Arguments.createMap().apply {
    val halfN = fftSize / 2
    val hop = fftSize / 2
    var sumSq = 0.0
    for (s in samples) {
      sumSq += s.toDouble() * s.toDouble()
    }
    val rms = sqrt(sumSq / max(1, samples.size).toDouble())
    val rmsDb = if (rms > 1e-9) 20.0 * log10(rms) else -120.0

    val avgPower = DoubleArray(halfN)
    val subRms = ArrayList<Double>()
    var frameCount = 0
    val re = DoubleArray(fftSize)
    val im = DoubleArray(fftSize)

    var offset = 0
    while (offset + fftSize <= samples.size) {
      var subSumSq = 0.0
      for (i in 0 until fftSize) {
        val v = samples[offset + i].toDouble()
        subSumSq += v * v
        re[i] = v * hannWindow[i]
        im[i] = 0.0
      }
      subRms.add(sqrt(subSumSq / fftSize.toDouble()))
      fftRadix2(re, im)
      for (k in 0 until halfN) {
        avgPower[k] += re[k] * re[k] + im[k] * im[k]
      }
      frameCount += 1
      offset += hop
    }

    if (frameCount > 0) {
      val inv = 1.0 / frameCount.toDouble()
      for (k in 0 until halfN) {
        avgPower[k] *= inv
      }
    }

    val binHz = sampleRate / fftSize.toDouble()
    var lowEnergy = 0.0
    var midEnergy = 0.0
    var highEnergy = 0.0
    var centroidNum = 0.0
    var centroidDen = 0.0
    val validPowers = ArrayList<Double>(halfN)

    for (k in 1 until halfN) {
      val freq = k * binHz
      if (freq < 80.0 || freq > 8000.0) continue
      val p = max(avgPower[k], 1e-18)
      validPowers.add(p)
      when {
        freq < 400.0 -> lowEnergy += p
        freq < 2000.0 -> midEnergy += p
        else -> highEnergy += p
      }
      val mag = sqrt(p)
      centroidNum += freq * mag
      centroidDen += mag
    }

    val total = lowEnergy + midEnergy + highEnergy
    val lowRatio = if (total > 1e-18) lowEnergy / total else 0.0
    val midRatio = if (total > 1e-18) midEnergy / total else 0.0
    val highRatio = if (total > 1e-18) highEnergy / total else 0.0
    val centroidHz = if (centroidDen > 1e-12) centroidNum / centroidDen else 0.0
    val flatness = if (validPowers.isNotEmpty() && total > 1e-18) {
      var cum = 0.0
      var idxLow = 0
      var idxHigh = validPowers.size - 1
      var foundLow = false
      for (idx in validPowers.indices) {
        cum += validPowers[idx]
        if (!foundLow && cum >= total * 0.05) {
          idxLow = idx
          foundLow = true
        }
        if (cum >= total * 0.95) {
          idxHigh = idx
          break
        }
      }
      val minSpan = min(16, validPowers.size)
      if (idxHigh - idxLow + 1 < minSpan) {
        val center = (idxLow + idxHigh) / 2
        idxLow = max(0, center - minSpan / 2)
        idxHigh = min(validPowers.size - 1, idxLow + minSpan - 1)
      }
      val sliceCount = idxHigh - idxLow + 1
      var logSum = 0.0
      var linSum = 0.0
      for (idx in idxLow..idxHigh) {
        val p = max(validPowers[idx], 1e-18)
        logSum += ln(p)
        linSum += p
      }
      val geo = exp(logSum / sliceCount.toDouble())
      val arith = linSum / sliceCount.toDouble()
      if (arith > 1e-18) max(0.0, min(1.0, geo / arith)) else 0.0
    } else {
      0.0
    }
    val modScore = computeRhythmicModulationScore(subRms)

    putDouble("startMs", startMs.toDouble())
    putDouble("endMs", endMs.toDouble())
    putDouble("lowBandRatio", round4(lowRatio))
    putDouble("midBandRatio", round4(midRatio))
    putDouble("highBandRatio", round4(highRatio))
    putDouble("spectralCentroidHz", round(centroidHz * 10.0) / 10.0)
    putDouble("spectralFlatness", round4(flatness))
    putDouble("rhythmicModulationScore", round4(modScore))
    putBoolean("isAboveNoiseFloor", rmsDb > -46.0)
  }

  private fun computeRhythmicModulationScore(envelope: List<Double>): Double {
    if (envelope.size < 4) return 0.0
    val mean = envelope.sum() / envelope.size.toDouble()
    if (mean <= 1e-6) return 0.0
    val centered = envelope.map { it - mean }
    val variance = centered.sumOf { it * it } / envelope.size.toDouble()
    val cv = sqrt(variance) / mean
    var zc = 0
    for (i in 1 until centered.size) {
      if ((centered[i - 1] >= 0 && centered[i] < 0) || (centered[i - 1] < 0 && centered[i] >= 0)) {
        zc += 1
      }
    }
    val factor = if (zc >= 2) 1.0 else 0.45
    return max(0.0, min(1.0, cv * 1.15 * factor))
  }

  private fun fftRadix2(re: DoubleArray, im: DoubleArray) {
    val n = re.size
    var j = 0
    for (i in 1 until n) {
      var bit = n shr 1
      while (j and bit != 0) {
        j = j xor bit
        bit = bit shr 1
      }
      j = j xor bit
      if (i < j) {
        val tr = re[i]; re[i] = re[j]; re[j] = tr
        val ti = im[i]; im[i] = im[j]; im[j] = ti
      }
    }
    var len = 2
    while (len <= n) {
      val angle = -2.0 * PI / len.toDouble()
      val wlenRe = cos(angle)
      val wlenIm = sin(angle)
      var i = 0
      while (i < n) {
        var wRe = 1.0
        var wIm = 0.0
        val half = len shr 1
        for (k in 0 until half) {
          val uRe = re[i + k]
          val uIm = im[i + k]
          val vRe = re[i + k + half] * wRe - im[i + k + half] * wIm
          val vIm = re[i + k + half] * wIm + im[i + k + half] * wRe
          re[i + k] = uRe + vRe
          im[i + k] = uIm + vIm
          re[i + k + half] = uRe - vRe
          im[i + k + half] = uIm - vIm
          val nextWRe = wRe * wlenRe - wIm * wlenIm
          wIm = wRe * wlenIm + wIm * wlenRe
          wRe = nextWRe
        }
        i += len
      }
      len = len shl 1
    }
  }

  private fun writeWavFile(file: File, pcm16Mono: ByteArray, sampleRate: Int) {
    val dataSize = pcm16Mono.size
    val riffSize = 36 + dataSize
    val header = ByteBuffer.allocate(44).order(ByteOrder.LITTLE_ENDIAN).apply {
      put("RIFF".toByteArray(Charsets.US_ASCII))
      putInt(riffSize)
      put("WAVE".toByteArray(Charsets.US_ASCII))
      put("fmt ".toByteArray(Charsets.US_ASCII))
      putInt(16)
      putShort(1) // PCM
      putShort(1) // mono
      putInt(sampleRate)
      putInt(sampleRate * 2)
      putShort(2)
      putShort(16)
      put("data".toByteArray(Charsets.US_ASCII))
      putInt(dataSize)
    }.array()
    FileOutputStream(file).use { fos ->
      fos.write(header)
      fos.write(pcm16Mono)
    }
  }

  private fun round4(v: Double): Double = round(v * 10000.0) / 10000.0
}
