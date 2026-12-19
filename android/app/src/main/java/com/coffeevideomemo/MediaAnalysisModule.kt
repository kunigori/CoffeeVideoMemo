package com.coffeevideomemo

import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.os.Build
import androidx.exifinterface.media.ExifInterface
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableArray
import com.facebook.react.bridge.ReadableMap
import org.json.JSONObject
import org.tensorflow.lite.DataType
import org.tensorflow.lite.Interpreter
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.MappedByteBuffer
import java.nio.channels.FileChannel
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream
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

  companion object {
    private val VISUAL_STATE_LABELS = listOf(
      "no_dripper",
      "dripper_only",
      "dry_paper",
      "wet_paper",
      "whole_beans",
      "dry_grounds",
      "wet_grounds",
      "pouring",
      "unknown",
    )

    private val AUDIO_EVENT_LABELS = listOf(
      "electric_grinder",
      "hand_grinder",
      "kettle_boiling",
      "water_pouring",
      "liquid_discard",
      "equipment_handling",
      "ambient_noise",
      "unknown",
    )
  }

  private fun loadAssetModelBuffer(assetName: String): MappedByteBuffer? {
    return try {
      val afd = reactContext.assets.openFd(assetName)
      FileInputStream(afd.fileDescriptor).use { fis ->
        fis.channel.map(FileChannel.MapMode.READ_ONLY, afd.startOffset, afd.declaredLength)
      }
    } catch (_: Throwable) {
      null
    }
  }

  private fun decodeOrientedBitmap(rawPath: String): Bitmap? {
    val cleanPath = if (rawPath.startsWith("file://")) {
      Uri.parse(rawPath).path ?: rawPath.removePrefix("file://")
    } else {
      rawPath
    }
    val raw = BitmapFactory.decodeFile(cleanPath) ?: return null
    val orientation = try {
      ExifInterface(cleanPath).getAttributeInt(
        ExifInterface.TAG_ORIENTATION,
        ExifInterface.ORIENTATION_NORMAL,
      )
    } catch (_: Throwable) {
      ExifInterface.ORIENTATION_NORMAL
    }
    val matrix = Matrix()
    when (orientation) {
      ExifInterface.ORIENTATION_ROTATE_90 -> matrix.postRotate(90f)
      ExifInterface.ORIENTATION_ROTATE_180 -> matrix.postRotate(180f)
      ExifInterface.ORIENTATION_ROTATE_270 -> matrix.postRotate(270f)
      else -> return raw
    }
    val rotated = Bitmap.createBitmap(raw, 0, 0, raw.width, raw.height, matrix, true)
    if (rotated != raw) {
      raw.recycle()
    }
    return rotated
  }

  private fun sha256HexFile(file: File): String? {
    return try {
      val md = MessageDigest.getInstance("SHA-256")
      FileInputStream(file).use { fis ->
        val buf = ByteArray(16 * 1024)
        while (true) {
          val n = fis.read(buf)
          if (n <= 0) break
          md.update(buf, 0, n)
        }
      }
      md.digest().joinToString("") { "%02x".format(it) }
    } catch (_: Throwable) {
      null
    }
  }

  private fun sha256HexAsset(assetName: String): String? {
    return try {
      val md = MessageDigest.getInstance("SHA-256")
      reactContext.assets.open(assetName).use { ins ->
        val buf = ByteArray(16 * 1024)
        while (true) {
          val n = ins.read(buf)
          if (n <= 0) break
          md.update(buf, 0, n)
        }
      }
      md.digest().joinToString("") { "%02x".format(it) }
    } catch (_: Throwable) {
      null
    }
  }

  private fun loadBundledManifestJson(): JSONObject? {
    return try {
      reactContext.assets.open("model_manifest.json").bufferedReader(Charsets.UTF_8).use {
        JSONObject(it.readText())
      }
    } catch (_: Throwable) {
      null
    }
  }

  private data class ModelProvenanceCheck(
    val provenanceMap: com.facebook.react.bridge.WritableMap,
    val modelVersion: String,
    val compatible: Boolean,
    val incompatibilityReason: String?,
  )

  private fun loadBundledModelProvenance(modelName: String): ModelProvenanceCheck {
    val modelFile = "$modelName.tflite"
    val liveSha = sha256HexAsset(modelFile) ?: ""
    val manifest = loadBundledManifestJson()
    val modelsObj = manifest?.optJSONObject("models")
    val entry = modelsObj?.optJSONObject(modelName) ?: modelsObj?.optJSONObject(modelFile)

    var incompatibleReason: String? = null
    val expectedSha = entry?.optString("modelSha256", "") ?: ""
    if (expectedSha.isNotEmpty() && liveSha.isNotEmpty() && !expectedSha.equals(liveSha, ignoreCase = true)) {
      incompatibleReason = "model-sha256-mismatch"
    }
    if (modelName == "coffee_audio_classifier") {
      val backbone = entry?.optString("backbone", "") ?: ""
      if (backbone.isNotEmpty() && backbone != "logmel_dscnn") {
        incompatibleReason = "unsupported-audio-backbone:$backbone"
      }
    }
    if (entry != null && entry.has("deploymentApproved") && !entry.optBoolean("deploymentApproved", true)) {
      incompatibleReason = "model-not-deployment-approved"
    }

    val modelId = entry?.optString("modelId", "")?.ifEmpty { modelName } ?: modelName
    val modelVersion = entry?.optString("modelVersion", "")?.ifEmpty { modelFile } ?: modelFile
    val map = Arguments.createMap().apply {
      putString("modelId", modelId)
      putString("modelVersion", modelVersion)
      val runId = entry?.optString("trainingRunId", "") ?: ""
      if (runId.isNotEmpty()) putString("trainingRunId", runId) else putNull("trainingRunId")
      if (liveSha.isNotEmpty()) putString("modelSha256", liveSha) else putNull("modelSha256")
      val labelVer = entry?.optString("labelSchemaVersion", "") ?: ""
      if (labelVer.isNotEmpty()) putString("labelSchemaVersion", labelVer) else putNull("labelSchemaVersion")
      val prepVer = entry?.optString("preprocessingVersion", "") ?: ""
      if (prepVer.isNotEmpty()) putString("preprocessingVersion", prepVer) else putNull("preprocessingVersion")
      val dsVer = entry?.optString("datasetVersion", "") ?: ""
      if (dsVer.isNotEmpty()) putString("datasetVersion", dsVer) else putNull("datasetVersion")
      val trainedAt = entry?.optString("trainedAtIso", "") ?: ""
      if (trainedAt.isNotEmpty()) putString("trainedAtIso", trainedAt) else putNull("trainedAtIso")
      putString("modelFile", modelFile)
    }
    return ModelProvenanceCheck(map, modelVersion, incompatibleReason == null, incompatibleReason)
  }

  /**
   * 系統2: 器具・内容物の状態認識 TFLite 推論ランタイム（9状態）
   * 統一前処理: EXIF正規化 -> 正規化ROIクロップ -> 224x224 Bilinear RGB -> (pixel - 127.5) / 127.5
   * 4状態ステータス: inferred / model-not-bundled / incompatible-model / inference-failed
   */
  @ReactMethod
  fun classifyDripperVisualStates(
    framePaths: ReadableArray,
    timestampsMs: ReadableArray,
    roiRect: ReadableMap?,
    sessionId: String?,
    promise: Promise,
  ) {
    val sid = sessionId ?: ""
    executor.execute {
      val modelBuffer = loadAssetModelBuffer("dripper_state_classifier.tflite")
      if (modelBuffer == null) {
        val res = Arguments.createMap().apply {
          putString("status", "model-not-bundled")
          putBoolean("modelAvailable", false)
          putNull("modelVersion")
          putNull("modelProvenance")
          putArray("observations", Arguments.createArray())
          putInt("attemptedCount", 0)
          putInt("failedCount", 0)
          putString("reason", "visual-state-model-not-bundled")
        }
        promise.resolve(res)
        return@execute
      }
      val provCheck = loadBundledModelProvenance("dripper_state_classifier")
      if (!provCheck.compatible) {
        val res = Arguments.createMap().apply {
          putString("status", "incompatible-model")
          putBoolean("modelAvailable", false)
          putString("modelVersion", provCheck.modelVersion)
          putMap("modelProvenance", provCheck.provenanceMap)
          putArray("observations", Arguments.createArray())
          putInt("attemptedCount", 0)
          putInt("failedCount", 0)
          putString("reason", provCheck.incompatibilityReason ?: "visual-state-model-incompatible")
        }
        promise.resolve(res)
        return@execute
      }

      val count = min(framePaths.size(), timestampsMs.size())
      if (count == 0) {
        val res = Arguments.createMap().apply {
          putString("status", "inferred")
          putBoolean("modelAvailable", true)
          putString("modelVersion", provCheck.modelVersion)
          putMap("modelProvenance", provCheck.provenanceMap)
          putArray("observations", Arguments.createArray())
          putInt("attemptedCount", 0)
          putInt("failedCount", 0)
          putString("reason", "no-video-frames-extracted")
        }
        promise.resolve(res)
        return@execute
      }

      val rx = if (roiRect != null && roiRect.hasKey("x")) max(0.0, min(1.0, roiRect.getDouble("x"))) else 0.33
      val ry = if (roiRect != null && roiRect.hasKey("y")) max(0.0, min(1.0, roiRect.getDouble("y"))) else 0.14
      val rw = if (roiRect != null && roiRect.hasKey("width")) max(0.01, min(1.0 - rx, roiRect.getDouble("width"))) else 0.34
      val rh = if (roiRect != null && roiRect.hasKey("height")) max(0.01, min(1.0 - ry, roiRect.getDouble("height"))) else 0.64

      var interpreter: Interpreter? = null
      try {
        interpreter = Interpreter(modelBuffer)
        val inTensor = interpreter.getInputTensor(0)
        val outTensor = interpreter.getOutputTensor(0)
        val inShape = inTensor.shape()
        val outShape = outTensor.shape()
        val outClasses = outShape.lastOrNull() ?: 0
        if (!inShape.contentEquals(intArrayOf(1, 224, 224, 3)) ||
          inTensor.dataType() != DataType.FLOAT32 ||
          outTensor.dataType() != DataType.FLOAT32 ||
          outClasses != VISUAL_STATE_LABELS.size
        ) {
          val res = Arguments.createMap().apply {
            putString("status", "incompatible-model")
            putBoolean("modelAvailable", false)
            putString("modelVersion", provCheck.modelVersion)
            putMap("modelProvenance", provCheck.provenanceMap)
            putArray("observations", Arguments.createArray())
            putInt("attemptedCount", 0)
            putInt("failedCount", 0)
            putString(
              "reason",
              "visual-state-contract-mismatch:in=${inShape.contentToString()}/${inTensor.dataType()},out=${outShape.contentToString()}/${outTensor.dataType()}",
            )
          }
          promise.resolve(res)
          return@execute
        }

        val inputBuffer = ByteBuffer.allocateDirect(1 * 224 * 224 * 3 * 4).order(ByteOrder.nativeOrder())
        val pixels = IntArray(224 * 224)
        val outputScores = Array(1) { FloatArray(VISUAL_STATE_LABELS.size) }
        val preds = ArrayList<Triple<Long, String, Double>>(count)
        var attemptedCount = 0
        var failedCount = 0

        for (i in 0 until count) {
          if (sid.isNotEmpty() && cancelledSessions.contains(sid)) {
            promise.reject("media/cancelled", "視覚状態推論が中断されました (sessionId=$sid)")
            return@execute
          }
          attemptedCount += 1
          val path = framePaths.getString(i)
          if (path == null) {
            failedCount += 1
            continue
          }
          val ts = timestampsMs.getDouble(i).toLong()
          val full = decodeOrientedBitmap(path)
          if (full == null) {
            failedCount += 1
            continue
          }
          var cropped: Bitmap? = null
          var resized: Bitmap? = null
          try {
            val left = max(0, min(full.width - 1, floor(rx * full.width).toInt()))
            val top = max(0, min(full.height - 1, floor(ry * full.height).toInt()))
            val cropW = max(1, min(full.width - left, floor(rw * full.width).toInt()))
            val cropH = max(1, min(full.height - top, floor(rh * full.height).toInt()))
            cropped = Bitmap.createBitmap(full, left, top, cropW, cropH)
            resized = Bitmap.createScaledBitmap(cropped, 224, 224, true)
            resized.getPixels(pixels, 0, 224, 0, 0, 224, 224)
            inputBuffer.rewind()
            for (px in pixels) {
              val r = ((px shr 16) and 0xFF).toFloat()
              val g = ((px shr 8) and 0xFF).toFloat()
              val b = (px and 0xFF).toFloat()
              inputBuffer.putFloat((r - 127.5f) / 127.5f)
              inputBuffer.putFloat((g - 127.5f) / 127.5f)
              inputBuffer.putFloat((b - 127.5f) / 127.5f)
            }
            interpreter.run(inputBuffer, outputScores)
            var bestIdx = 0
            var bestScore = -1.0
            for (c in VISUAL_STATE_LABELS.indices) {
              val s = outputScores[0][c].toDouble()
              if (s.isFinite() && s > bestScore) {
                bestScore = s
                bestIdx = c
              }
            }
            if (bestScore >= 0.0) {
              preds.add(Triple(ts, VISUAL_STATE_LABELS[bestIdx], max(0.0, min(1.0, bestScore))))
            } else {
              failedCount += 1
            }
          } catch (_: Throwable) {
            failedCount += 1
          } finally {
            resized?.recycle()
            cropped?.recycle()
            full.recycle()
          }
        }

        if (attemptedCount > 0 && failedCount == attemptedCount) {
          val res = Arguments.createMap().apply {
            putString("status", "inference-failed")
            putBoolean("modelAvailable", true)
            putString("modelVersion", provCheck.modelVersion)
            putMap("modelProvenance", provCheck.provenanceMap)
            putArray("observations", Arguments.createArray())
            putInt("attemptedCount", attemptedCount)
            putInt("failedCount", failedCount)
            putString("reason", "all-frames-inference-failed")
          }
          promise.resolve(res)
          return@execute
        }

        // 連続同一状態フレームを VisualStateObservation[] へ統合
        preds.sortBy { it.first }
        data class VisualSeg(val state: String, val startMs: Long, var endMs: Long, var confSum: Double, var n: Int)
        val merged = ArrayList<VisualSeg>()
        for ((ts, st, conf) in preds) {
          val last = merged.lastOrNull()
          if (last != null && last.state == st) {
            last.endMs = max(last.endMs, ts)
            last.confSum += conf
            last.n += 1
          } else {
            merged.add(VisualSeg(st, ts, ts, conf, 1))
          }
        }

        val obsArray = Arguments.createArray()
        merged.forEachIndexed { idx, seg ->
          obsArray.pushMap(
            Arguments.createMap().apply {
              putString("observationId", "obs_vis_${seg.state}_${idx + 1}_${seg.startMs}")
              putDouble("startMs", seg.startMs.toDouble())
              putDouble("endMs", max(seg.startMs, seg.endMs).toDouble())
              putString("state", seg.state)
              putDouble("confidence", round((seg.confSum / seg.n) * 100.0) / 100.0)
              putString("modelVersion", provCheck.modelVersion)
            },
          )
        }

        val res = Arguments.createMap().apply {
          putString("status", "inferred")
          putBoolean("modelAvailable", true)
          putString("modelVersion", provCheck.modelVersion)
          putMap("modelProvenance", provCheck.provenanceMap)
          putArray("observations", obsArray)
          putInt("attemptedCount", attemptedCount)
          putInt("failedCount", failedCount)
          if (failedCount > 0) {
            putString("reason", "partial-frame-failures:$failedCount/$attemptedCount")
          } else {
            putNull("reason")
          }
        }
        promise.resolve(res)
      } catch (e: Throwable) {
        val res = Arguments.createMap().apply {
          putString("status", "inference-failed")
          putBoolean("modelAvailable", true)
          putString("modelVersion", provCheck.modelVersion)
          putMap("modelProvenance", provCheck.provenanceMap)
          putArray("observations", Arguments.createArray())
          putInt("attemptedCount", count)
          putInt("failedCount", count)
          putString("reason", "visual-state-inference-error:${e.message ?: "unknown"}")
        }
        promise.resolve(res)
      } finally {
        try {
          interpreter?.close()
        } catch (_: Throwable) {
        }
      }
    }
  }

  /**
   * 系統3: 音響イベント認識 TFLite 推論ランタイム（8クラス / 64-bin Log-Mel [1, 96, 64, 1]）
   * 契約: 16kHz mono PCM / 0.96s窓 / 0.48sホップ / Periodic Hann(400) / 512-pt FFT / 64-bin Mel(80-7600Hz)
   */
  @ReactMethod
  fun classifyAudioEventsWithTFLite(
    videoPath: String,
    sessionId: String,
    promise: Promise,
  ) {
    cancelledSessions.remove(sessionId)
    executor.execute {
      val modelBuffer = loadAssetModelBuffer("coffee_audio_classifier.tflite")
      if (modelBuffer == null) {
        val res = Arguments.createMap().apply {
          putString("status", "model-not-bundled")
          putBoolean("modelAvailable", false)
          putNull("modelVersion")
          putNull("modelProvenance")
          putArray("observations", Arguments.createArray())
          putInt("attemptedCount", 0)
          putInt("failedCount", 0)
          putString("reason", "audio-event-model-not-bundled")
        }
        promise.resolve(res)
        return@execute
      }
      val provCheck = loadBundledModelProvenance("coffee_audio_classifier")
      if (!provCheck.compatible) {
        val res = Arguments.createMap().apply {
          putString("status", "incompatible-model")
          putBoolean("modelAvailable", false)
          putString("modelVersion", provCheck.modelVersion)
          putMap("modelProvenance", provCheck.provenanceMap)
          putArray("observations", Arguments.createArray())
          putInt("attemptedCount", 0)
          putInt("failedCount", 0)
          putString("reason", provCheck.incompatibilityReason ?: "audio-event-model-incompatible")
        }
        promise.resolve(res)
        return@execute
      }

      val extractor = MediaExtractor()
      var codec: MediaCodec? = null
      var interpreter: Interpreter? = null
      try {
        setExtractorSource(extractor, videoPath)
        var audioTrackIdx = -1
        var audioFormat: MediaFormat? = null
        for (i in 0 until extractor.trackCount) {
          val f = extractor.getTrackFormat(i)
          if ((f.getString(MediaFormat.KEY_MIME) ?: "").startsWith("audio/")) {
            audioTrackIdx = i
            audioFormat = f
            break
          }
        }
        if (audioTrackIdx < 0 || audioFormat == null) {
          val res = Arguments.createMap().apply {
            putString("status", "inferred")
            putBoolean("modelAvailable", true)
            putString("modelVersion", provCheck.modelVersion)
            putMap("modelProvenance", provCheck.provenanceMap)
            putArray("observations", Arguments.createArray())
            putInt("attemptedCount", 0)
            putInt("failedCount", 0)
            putString("reason", "no-audio-track")
          }
          promise.resolve(res)
          return@execute
        }

        interpreter = Interpreter(modelBuffer)
        val inTensor = interpreter.getInputTensor(0)
        val outTensor = interpreter.getOutputTensor(0)
        val inShape = inTensor.shape()
        val outShape = outTensor.shape()
        if (!inShape.contentEquals(intArrayOf(1, 96, 64, 1)) ||
          inTensor.dataType() != DataType.FLOAT32 ||
          outTensor.dataType() != DataType.FLOAT32 ||
          outShape.lastOrNull() != AUDIO_EVENT_LABELS.size
        ) {
          val res = Arguments.createMap().apply {
            putString("status", "incompatible-model")
            putBoolean("modelAvailable", false)
            putString("modelVersion", provCheck.modelVersion)
            putMap("modelProvenance", provCheck.provenanceMap)
            putArray("observations", Arguments.createArray())
            putInt("attemptedCount", 0)
            putInt("failedCount", 0)
            putString(
              "reason",
              "audio-contract-mismatch:in=${inShape.contentToString()}/${inTensor.dataType()},out=${outShape.contentToString()}/${outTensor.dataType()}",
            )
          }
          promise.resolve(res)
          return@execute
        }

        extractor.selectTrack(audioTrackIdx)
        val mime = audioFormat.getString(MediaFormat.KEY_MIME) ?: "audio/mp4a-latm"
        var srcRate = audioFormat.getInteger(MediaFormat.KEY_SAMPLE_RATE)
        var chCount = if (audioFormat.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) max(1, audioFormat.getInteger(MediaFormat.KEY_CHANNEL_COUNT)) else 1
        codec = MediaCodec.createDecoderByType(mime)
        codec.configure(audioFormat, null, null, 0)
        codec.start()

        val targetRate = 16000.0
        val needSamples = 15360 + 240 // 15600 samples for 96 full 400-sample frames
        val melBank = buildMelFilterbank(64, 257, targetRate, 80.0, 7600.0)
        // Python tf.signal.hann_window(400, periodic=True) / iOS と完全一致する Periodic Hann 窓
        val hann400 = DoubleArray(400) { n -> 0.5 * (1.0 - cos(2.0 * PI * n / 400.0)) }
        val inputBuffer = ByteBuffer.allocateDirect(1 * 96 * 64 * 1 * 4).order(ByteOrder.nativeOrder())
        val outputScores = Array(1) { FloatArray(AUDIO_EVENT_LABELS.size) }

        val pending16k = ArrayList<Float>(32000)
        var total16kSamples = 0L
        var windowStartSample = 0L
        var firstAudioPtsMs: Long? = null
        var attemptedCount = 0
        var failedCount = 0
        data class AudPred(val startMs: Long, val endMs: Long, val eventClass: String, val confidence: Double)
        val windowPreds = ArrayList<AudPred>()

        fun runAudioPatch(slice: FloatArray, startMs: Long, endMs: Long) {
          var sq = 0.0
          val rmsLen = min(15360, slice.size)
          for (k in 0 until rmsLen) sq += slice[k] * slice[k]
          val rmsDb = if (sq > 1e-18) 20.0 * log10(sqrt(sq / rmsLen.toDouble())) else -120.0
          if (rmsDb <= -48.0) return

          attemptedCount += 1
          try {
            val patch = computeLogMel64Patch(slice, hann400, melBank)
            inputBuffer.rewind()
            for (v in patch) inputBuffer.putFloat(v)
            interpreter!!.run(inputBuffer, outputScores)
            var bestIdx = 0
            var bestScore = -1.0
            for (c in AUDIO_EVENT_LABELS.indices) {
              val s = outputScores[0][c].toDouble()
              if (s.isFinite() && s > bestScore) {
                bestScore = s
                bestIdx = c
              }
            }
            if (bestScore < 0.0) {
              failedCount += 1
              return
            }
            val label = AUDIO_EVENT_LABELS[bestIdx]
            if (label != "ambient_noise" && label != "unknown" && bestScore >= 0.45) {
              windowPreds.add(AudPred(startMs, endMs, label, max(0.0, min(1.0, bestScore))))
            }
          } catch (_: Throwable) {
            failedCount += 1
          }
        }

        val info = MediaCodec.BufferInfo()
        var inEos = false
        var outEos = false
        var resamplePhase = 0.0
        var prevTailSample = 0f
        var hasPrevTail = false

        while (!outEos) {
          if (cancelledSessions.contains(sessionId)) {
            promise.reject("media/cancelled", "音響TFLite推論が中断されました (sessionId=$sessionId)")
            return@execute
          }
          if (!inEos) {
            val inIdx = codec.dequeueInputBuffer(10_000L)
            if (inIdx >= 0) {
              val inBuf = codec.getInputBuffer(inIdx)
              if (inBuf != null) {
                val sz = extractor.readSampleData(inBuf, 0)
                if (sz < 0) {
                  codec.queueInputBuffer(inIdx, 0, 0, 0L, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
                  inEos = true
                } else {
                  codec.queueInputBuffer(inIdx, 0, sz, extractor.sampleTime, 0)
                  extractor.advance()
                }
              }
            }
          }
          val outIdx = codec.dequeueOutputBuffer(info, 10_000L)
          if (outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
            val f = codec.outputFormat
            if (f.containsKey(MediaFormat.KEY_SAMPLE_RATE)) srcRate = f.getInteger(MediaFormat.KEY_SAMPLE_RATE)
            if (f.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) chCount = max(1, f.getInteger(MediaFormat.KEY_CHANNEL_COUNT))
          } else if (outIdx >= 0) {
            val outBuf = codec.getOutputBuffer(outIdx)
            if (outBuf != null && info.size > 0) {
              if (firstAudioPtsMs == null && info.presentationTimeUs >= 0L) {
                firstAudioPtsMs = info.presentationTimeUs / 1000L
              }
              outBuf.position(info.offset)
              outBuf.limit(info.offset + info.size)
              val shortBuf = outBuf.order(ByteOrder.LITTLE_ENDIAN).asShortBuffer()
              val nFrames = shortBuf.remaining() / chCount
              if (nFrames > 0) {
                val mono = FloatArray(nFrames) {
                  var s = 0f
                  for (c in 0 until chCount) s += shortBuf.get().toFloat() / 32768f
                  s / chCount.toFloat()
                }
                val step = srcRate.toDouble() / targetRate
                resamplePhase = appendLinearResampled16k(
                  mono = mono,
                  step = step,
                  initialPhase = resamplePhase,
                  prevTailSample = if (hasPrevTail) prevTailSample else mono[0],
                  out = pending16k,
                ) { added -> total16kSamples += added }
                prevTailSample = mono[nFrames - 1]
                hasPrevTail = true
              }
            }
            codec.releaseOutputBuffer(outIdx, false)
            if ((info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) outEos = true

            val basePtsMs = firstAudioPtsMs ?: 0L
            while (pending16k.size >= needSamples) {
              val slice = FloatArray(needSamples) { i -> pending16k[i] }
              pending16k.subList(0, 7680).clear()
              val startMs = basePtsMs + round(windowStartSample * 1000.0 / targetRate).toLong()
              val endMs = basePtsMs + round((windowStartSample + 15360L) * 1000.0 / targetRate).toLong()
              windowStartSample += 7680L
              runAudioPatch(slice, startMs, endMs)
            }
          }
        }

        // 末尾の短時間区間（>= 400 samples = 25ms）もゼロパディングで漏れなく推論（iOS/Python一致）
        if (pending16k.size >= 400) {
          val padded = FloatArray(needSamples) { i -> if (i < pending16k.size) pending16k[i] else 0f }
          val basePtsMs = firstAudioPtsMs ?: 0L
          val startMs = basePtsMs + round(windowStartSample * 1000.0 / targetRate).toLong()
          val endMs = basePtsMs + round(total16kSamples * 1000.0 / targetRate).toLong()
          if (endMs > startMs) {
            runAudioPatch(padded, startMs, endMs)
          }
        }

        if (attemptedCount > 0 && failedCount == attemptedCount) {
          val res = Arguments.createMap().apply {
            putString("status", "inference-failed")
            putBoolean("modelAvailable", true)
            putString("modelVersion", provCheck.modelVersion)
            putMap("modelProvenance", provCheck.provenanceMap)
            putArray("observations", Arguments.createArray())
            putInt("attemptedCount", attemptedCount)
            putInt("failedCount", failedCount)
            putString("reason", "all-audio-windows-inference-failed")
          }
          promise.resolve(res)
          return@execute
        }

        // 連続同一クラス窓を AudioEventObservation[] へ統合
        windowPreds.sortBy { it.startMs }
        data class AudSeg(val eventClass: String, val startMs: Long, var endMs: Long, var confSum: Double, var n: Int)
        val merged = ArrayList<AudSeg>()
        for (p in windowPreds) {
          val last = merged.lastOrNull()
          if (last != null && last.eventClass == p.eventClass && p.startMs <= last.endMs + 600L) {
            last.endMs = max(last.endMs, p.endMs)
            last.confSum += p.confidence
            last.n += 1
          } else {
            merged.add(AudSeg(p.eventClass, p.startMs, p.endMs, p.confidence, 1))
          }
        }

        val obsArray = Arguments.createArray()
        merged.forEachIndexed { idx, seg ->
          obsArray.pushMap(
            Arguments.createMap().apply {
              putString("observationId", "obs_aud_tflite_${seg.eventClass}_${idx + 1}_${seg.startMs}")
              putDouble("startMs", seg.startMs.toDouble())
              putDouble("endMs", seg.endMs.toDouble())
              putString("eventClass", seg.eventClass)
              putString("featureMethod", "mel_spectrogram_classifier")
              putDouble("confidence", round((seg.confSum / seg.n) * 100.0) / 100.0)
              putString("modelVersion", provCheck.modelVersion)
            },
          )
        }

        val res = Arguments.createMap().apply {
          putString("status", "inferred")
          putBoolean("modelAvailable", true)
          putString("modelVersion", provCheck.modelVersion)
          putMap("modelProvenance", provCheck.provenanceMap)
          putArray("observations", obsArray)
          putInt("attemptedCount", attemptedCount)
          putInt("failedCount", failedCount)
          if (failedCount > 0) {
            putString("reason", "partial-audio-window-failures:$failedCount/$attemptedCount")
          } else {
            putNull("reason")
          }
        }
        promise.resolve(res)
      } catch (e: Throwable) {
        val res = Arguments.createMap().apply {
          putString("status", "inference-failed")
          putBoolean("modelAvailable", true)
          putString("modelVersion", provCheck.modelVersion)
          putMap("modelProvenance", provCheck.provenanceMap)
          putArray("observations", Arguments.createArray())
          putInt("attemptedCount", 0)
          putInt("failedCount", 0)
          putString("reason", "audio-inference-error:${e.message ?: "unknown"}")
        }
        promise.resolve(res)
      } finally {
        try {
          interpreter?.close()
        } catch (_: Throwable) {
        }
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

  /**
   * 44.1kHz / 48kHz -> 16kHz ダウンサンプリング時のエイリアシングを抑制する
   * ボックスカー平均＋線形補間リサンプラー。
   */
  private fun appendLinearResampled16k(
    mono: FloatArray,
    step: Double,
    initialPhase: Double,
    prevTailSample: Float,
    out: MutableList<Float>,
    onAdded: (Int) -> Unit,
  ): Double {
    var phase = initialPhase
    var count = 0
    val n = mono.size
    if (step <= 1.0001 && step >= 0.9999) {
      for (v in mono) out.add(v)
      onAdded(n)
      return 0.0
    }
    val halfTap = max(0, floor(step * 0.5).toInt())
    while (phase < n.toDouble()) {
      val idx0 = floor(phase).toInt()
      val frac = (phase - idx0.toDouble()).toFloat()
      val sample = if (halfTap >= 1 && idx0 >= halfTap && idx0 + halfTap < n) {
        // 簡易ローパス平均で 8kHz 超のエイリアシングを低減
        var acc = 0f
        for (k in (idx0 - halfTap)..(idx0 + halfTap)) acc += mono[k]
        acc / (2 * halfTap + 1).toFloat()
      } else {
        val s0 = if (idx0 < 0) prevTailSample else mono[idx0.coerceIn(0, n - 1)]
        val s1 = mono[(idx0 + 1).coerceIn(0, n - 1)]
        s0 + (s1 - s0) * frac
      }
      out.add(sample)
      count += 1
      phase += step
    }
    onAdded(count)
    return phase - n.toDouble()
  }

  private fun buildMelFilterbank(
    numMelBins: Int,
    numSpecBins: Int,
    sampleRate: Double,
    lowerHz: Double,
    upperHz: Double,
  ): Array<DoubleArray> {
    fun hzToMel(hz: Double) = 1127.0 * ln(1.0 + hz / 700.0)
    val lowMel = hzToMel(lowerHz)
    val highMel = hzToMel(upperHz)
    val melPts = DoubleArray(numMelBins + 2) { i ->
      lowMel + (highMel - lowMel) * i.toDouble() / (numMelBins + 1).toDouble()
    }
    val binStep = (sampleRate / 2.0) / (numSpecBins - 1).toDouble()
    // tf.signal.linear_to_mel_weight_matrix / iOS と完全一致: DC ビン (k == 0) = 0, Mel 軸線形三角フィルタ
    return Array(numMelBins) { m ->
      val mL = melPts[m]
      val mC = melPts[m + 1]
      val mR = melPts[m + 2]
      DoubleArray(numSpecBins) { k ->
        if (k == 0) {
          0.0
        } else {
          val binMel = hzToMel(k * binStep)
          val lowerSlope = if (mC > mL) (binMel - mL) / (mC - mL) else 0.0
          val upperSlope = if (mR > mC) (mR - binMel) / (mR - mC) else 0.0
          max(0.0, min(lowerSlope, upperSlope))
        }
      }
    }
  }

  private fun computeLogMel64Patch(
    samples: FloatArray,
    hann400: DoubleArray,
    melBank: Array<DoubleArray>,
  ): FloatArray {
    val out = FloatArray(96 * 64) { ln(1e-6).toFloat() }
    val re = DoubleArray(512)
    val im = DoubleArray(512)
    val power = DoubleArray(257)
    for (f in 0 until 96) {
      val base = f * 160
      if (base + 400 > samples.size) break
      for (i in 0 until 512) {
        re[i] = if (i < 400) samples[base + i].toDouble() * hann400[i] else 0.0
        im[i] = 0.0
      }
      fftRadix2(re, im)
      for (k in 0..256) {
        power[k] = re[k] * re[k] + im[k] * im[k]
      }
      val row = f * 64
      for (m in 0 until 64) {
        var dot = 0.0
        val w = melBank[m]
        for (k in 0..256) dot += power[k] * w[k]
        out[row + m] = ln(max(dot, 0.0) + 1e-6).toFloat()
      }
    }
    return out
  }

  @ReactMethod
  fun getVerificationBundlesRootDirectory(promise: Promise) {
    try {
      val root = File(reactContext.filesDir, "VerificationBundles")
      if (!root.exists()) root.mkdirs()
      promise.resolve(root.absolutePath)
    } catch (e: Throwable) {
      promise.reject("verification/dir-failed", e.message ?: "検証バンドル出力先作成に失敗しました。", e)
    }
  }

  @ReactMethod
  fun createZipArchive(sourceDirPath: String, zipFilePath: String, promise: Promise) {
    executor.execute {
      try {
        val srcDir = File(sourceDirPath)
        if (!srcDir.exists() || !srcDir.isDirectory) {
          promise.reject("export/zip-source-missing", "ZIP対象ディレクトリが見つかりません: $sourceDirPath")
          return@execute
        }
        val zipFile = File(zipFilePath)
        zipFile.parentFile?.let { if (!it.exists()) it.mkdirs() }
        if (zipFile.exists()) zipFile.delete()

        val rootPath = srcDir.canonicalPath
        ZipOutputStream(FileOutputStream(zipFile)).use { zos ->
          srcDir.walkTopDown().forEach { file ->
            if (file.isFile) {
              val relPath = file.canonicalPath
                .removePrefix(rootPath)
                .trimStart(File.separatorChar)
                .replace(File.separatorChar, '/')
              zos.putNextEntry(ZipEntry(relPath))
              FileInputStream(file).use { fis -> fis.copyTo(zos) }
              zos.closeEntry()
            }
          }
        }
        val res = Arguments.createMap().apply {
          putString("zipPath", zipFile.absolutePath)
          putDouble("sizeBytes", zipFile.length().toDouble())
        }
        promise.resolve(res)
      } catch (e: Throwable) {
        promise.reject("export/zip-failed", e.message ?: "ZIPアーカイブ作成に失敗しました。", e)
      }
    }
  }

  @ReactMethod
  fun shareLocalFile(filePath: String, title: String, promise: Promise) {
    try {
      val file = File(filePath)
      if (!file.exists()) {
        promise.reject("export/share-file-missing", "共有対象ファイルが見つかりません: $filePath")
        return
      }
      val uri = Uri.fromFile(file)
      val intent = Intent(Intent.ACTION_SEND).apply {
        type = if (filePath.endsWith(".zip", ignoreCase = true)) "application/zip" else "*/*"
        putExtra(Intent.EXTRA_STREAM, uri)
        putExtra(Intent.EXTRA_SUBJECT, title)
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
      }
      val chooser = Intent.createChooser(intent, title).apply {
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      }
      reactContext.startActivity(chooser)
      val res = Arguments.createMap().apply {
        putBoolean("shared", true)
        putString("filePath", file.absolutePath)
      }
      promise.resolve(res)
    } catch (e: Throwable) {
      promise.reject("export/share-failed", e.message ?: "ファイル共有の起動に失敗しました。", e)
    }
  }

  @ReactMethod
  fun copyMediaFileForExport(sourceVideoPath: String, destFilePath: String, promise: Promise) {
    executor.execute {
      try {
        val dst = File(destFilePath)
        dst.parentFile?.let { if (!it.exists()) it.mkdirs() }
        val trimmed = sourceVideoPath.trim()
        if (trimmed.startsWith("content://")) {
          reactContext.contentResolver.openInputStream(Uri.parse(trimmed))?.use { input ->
            FileOutputStream(dst).use { output -> input.copyTo(output) }
          } ?: throw IllegalStateException("content:// ストリームを開けません: $trimmed")
        } else {
          val clean = if (trimmed.startsWith("file://")) Uri.parse(trimmed).path ?: trimmed.removePrefix("file://") else trimmed
          File(clean).copyTo(dst, overwrite = true)
        }
        val res = Arguments.createMap().apply {
          putString("copiedPath", dst.absolutePath)
        }
        promise.resolve(res)
      } catch (e: Throwable) {
        promise.reject("export/media-copy-failed", e.message ?: "メディアコピーに失敗しました。", e)
      }
    }
  }

  @ReactMethod
  fun copyConfirmedImageToExport(
    sourcePath: String,
    destFilePath: String,
    expectedSha256: String?,
    promise: Promise,
  ) {
    executor.execute {
      try {
        val clean = if (sourcePath.startsWith("file://")) {
          Uri.parse(sourcePath).path ?: sourcePath.removePrefix("file://")
        } else {
          sourcePath
        }
        val src = File(clean)
        if (!src.exists() || !src.isFile) {
          val res = Arguments.createMap().apply {
            putBoolean("copied", false)
            putString("reason", "source-image-missing")
            putNull("sha256")
          }
          promise.resolve(res)
          return@execute
        }
        val actualSha = sha256HexFile(src) ?: ""
        val exp = expectedSha256?.trim()?.lowercase()
        if (!exp.isNullOrEmpty() && !actualSha.equals(exp, ignoreCase = true)) {
          val res = Arguments.createMap().apply {
            putBoolean("copied", false)
            putString("reason", "sha256-mismatch")
            putString("sha256", actualSha)
          }
          promise.resolve(res)
          return@execute
        }
        val dst = File(destFilePath)
        dst.parentFile?.let { if (!it.exists()) it.mkdirs() }
        src.copyTo(dst, overwrite = true)
        val res = Arguments.createMap().apply {
          putBoolean("copied", true)
          putString("copiedPath", dst.absolutePath)
          putString("sha256", actualSha)
          putNull("reason")
        }
        promise.resolve(res)
      } catch (e: Throwable) {
        promise.reject("export/confirmed-image-copy-failed", e.message ?: "確認済み画像のコピーに失敗しました。", e)
      }
    }
  }

  @ReactMethod
  fun getBundledModelsStatus(promise: Promise) {
    executor.execute {
      val names = listOf(
        "mill_classifier",
        "dripper_classifier",
        "dripper_state_classifier",
        "coffee_audio_classifier",
      )
      val arr = Arguments.createArray()
      for (name in names) {
        val modelFile = "$name.tflite"
        val bundled = try {
          reactContext.assets.open(modelFile).use { true }
        } catch (_: Throwable) {
          false
        }
        val item = Arguments.createMap().apply {
          putString("modelName", name)
          putBoolean("bundled", bundled)
          if (bundled) {
            val prov = loadBundledModelProvenance(name)
            putBoolean("compatible", prov.compatible)
            if (prov.incompatibilityReason != null) {
              putString("incompatibilityReason", prov.incompatibilityReason)
            } else {
              putNull("incompatibilityReason")
            }
            putMap("provenance", prov.provenanceMap)
          } else {
            putBoolean("compatible", false)
            putString("incompatibilityReason", "not-bundled")
            putNull("provenance")
          }
        }
        arr.pushMap(item)
      }
      val res = Arguments.createMap().apply {
        putString("platform", "android")
        putBoolean("manifestPresent", loadBundledManifestJson() != null)
        putArray("models", arr)
      }
      promise.resolve(res)
    }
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

        val frameSha256 = sha256HexFile(fullFile)
        val roiSha256 = if (roiPath != null) sha256HexFile(File(roiPath)) else null
        val map = Arguments.createMap().apply {
          putDouble("timestampMs", timestampMs.toDouble())
          putString("framePath", fullFile.absolutePath)
          if (roiPath != null) putString("roiCropPath", roiPath) else putNull("roiCropPath")
          if (frameSha256 != null) putString("frameSha256", frameSha256) else putNull("frameSha256")
          if (roiSha256 != null) putString("roiSha256", roiSha256) else putNull("roiSha256")
          putString("preprocessingVersion", "visual-rgb-bilinear-224-norm-v1")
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

        val targetRate = 16000
        val resampled16k = ArrayList<Float>(16000 * 4)
        var resamplePhase = 0.0
        var prevTail = 0f
        var hasPrev = false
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
              if (frames > 0) {
                val mono = FloatArray(frames) {
                  var sum = 0f
                  for (c in 0 until channelCount) {
                    sum += shortBuf.get().toFloat() / 32768f
                  }
                  sum / channelCount.toFloat()
                }
                val step = sampleRate.toDouble() / targetRate.toDouble()
                resamplePhase = appendLinearResampled16k(
                  mono = mono,
                  step = step,
                  initialPhase = resamplePhase,
                  prevTailSample = if (hasPrev) prevTail else mono[0],
                  out = resampled16k,
                ) {}
                prevTail = mono[frames - 1]
                hasPrev = true
              }
            }
            codec.releaseOutputBuffer(outIdx, false)
            if ((info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) {
              outputEos = true
            }
          }
        }

        val pcmOut = ByteArrayOutputStream(resampled16k.size * 2)
        val bb = ByteBuffer.allocate(resampled16k.size * 2).order(ByteOrder.LITTLE_ENDIAN)
        for (s in resampled16k) {
          val clamped = max(-1.0f, min(1.0f, s))
          bb.putShort(round(clamped * 32767.0f).toInt().coerceIn(-32768, 32767).toShort())
        }
        pcmOut.write(bb.array())

        val outDirFile = File(outputDir)
        if (!outDirFile.exists()) outDirFile.mkdirs()
        val wavFile = File(outDirFile, "${sanitizeId(baseName)}.wav")
        val pcmBytes = pcmOut.toByteArray()
        writeWavFile(wavFile, pcmBytes, targetRate)
        val actualDurMs = round((pcmBytes.size / 2).toDouble() * 1000.0 / targetRate.toDouble()).toInt()

        val res = Arguments.createMap().apply {
          putBoolean("audioTrackPresent", true)
          putString("audioClipPath", wavFile.absolutePath)
          putInt("sampleRateHz", targetRate)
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
