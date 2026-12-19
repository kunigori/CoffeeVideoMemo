package com.coffeevideomemo

import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.floor
import kotlin.math.ln
import kotlin.math.log10
import kotlin.math.max
import kotlin.math.min
import kotlin.math.round
import kotlin.math.sin
import kotlin.math.sqrt

/**
 * 第6回レビュー §4: Android 音響 Log-Mel 前処理の純粋 JVM Kotlin 抽出モジュール。
 *
 * Android フレームワーク依存を一切持たないため、
 * 1) Android 本番アプリ（MediaAnalysisModule.kt）
 * 2) 実数値一致テスト（scripts/VerifyKotlinLogMel.kt / scripts/verify_logmel_parity.py）
 * の双方で 100% 同一の実装をコンパイル・実行できる。
 *
 * 統一前処理契約（audio_logmel_64_v1）:
 * - 16kHz mono PCM Float32 (-1..1)
 * - 0.96s 窓 (15360 samples) / 0.48s ホップ (7680 samples) / 96 frames 確保のため 15600 samples
 * - Periodic Hann 窓 (400 samples) / STFT step 160 / 512-pt Radix-2 FFT
 * - パワースペクトル |X[k]|^2 (257 bins)
 * - 64-bin Mel フィルタバンク (80Hz - 7600Hz, HTK 1127 * ln(1 + f/700), DC=0)
 * - 自然対数 ln(max(mel, 0) + 1e-6)
 * - 出力テンソル並び順: [frame=0..95][mel=0..63] (shape [1, 96, 64, 1], Float32)
 */
object AudioLogMelExtractor {
  const val TARGET_SAMPLE_RATE = 16000
  const val WINDOW_SAMPLES = 15360
  const val HOP_SAMPLES = 7680
  const val STFT_FRAME_LENGTH = 400
  const val STFT_FRAME_STEP = 160
  const val FFT_LENGTH = 512
  const val NUM_SPEC_BINS = 257
  const val NUM_FRAMES = 96
  const val NUM_MEL_BINS = 64
  const val LOWER_HZ = 80.0
  const val UPPER_HZ = 7600.0
  const val NEED_SAMPLES = WINDOW_SAMPLES + (STFT_FRAME_LENGTH - STFT_FRAME_STEP) // 15600

  data class LogMelWindow(
    val startMs: Long,
    val endMs: Long,
    val rmsDb: Double,
    val values: FloatArray, // length = 96 * 64 = 6144
  )

  fun periodicHann400(): DoubleArray =
    DoubleArray(STFT_FRAME_LENGTH) { n ->
      0.5 * (1.0 - cos(2.0 * PI * n.toDouble() / STFT_FRAME_LENGTH.toDouble()))
    }

  fun buildMelFilterbank(
    numMelBins: Int = NUM_MEL_BINS,
    numSpecBins: Int = NUM_SPEC_BINS,
    sampleRate: Double = TARGET_SAMPLE_RATE.toDouble(),
    lowerHz: Double = LOWER_HZ,
    upperHz: Double = UPPER_HZ,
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

  /**
   * 44.1kHz / 48kHz -> 16kHz ダウンサンプリング時のエイリアシングを抑制する
   * ボックスカー平均＋線形補間リサンプラー。
   */
  fun appendLinearResampled16k(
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
    if (n == 0) {
      onAdded(0)
      return phase
    }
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

  fun downmixInterleavedToMono(interleaved: FloatArray, channels: Int): FloatArray {
    val ch = max(1, channels)
    val nFrames = interleaved.size / ch
    if (ch == 1) return interleaved.copyOf(nFrames)
    return FloatArray(nFrames) { f ->
      var sum = 0f
      val base = f * ch
      for (c in 0 until ch) sum += interleaved[base + c]
      sum / ch.toFloat()
    }
  }

  fun resampleInterleavedTo16kMono(
    interleaved: FloatArray,
    srcSampleRate: Int,
    channels: Int,
  ): FloatArray {
    val mono = downmixInterleavedToMono(interleaved, channels)
    if (mono.isEmpty()) return FloatArray(0)
    if (srcSampleRate == TARGET_SAMPLE_RATE) return mono
    val out = ArrayList<Float>((mono.size.toLong() * TARGET_SAMPLE_RATE / max(1, srcSampleRate)).toInt() + 16)
    val step = srcSampleRate.toDouble() / TARGET_SAMPLE_RATE.toDouble()
    appendLinearResampled16k(
      mono = mono,
      step = step,
      initialPhase = 0.0,
      prevTailSample = mono[0],
      out = out,
    ) {}
    return FloatArray(out.size) { i -> out[i] }
  }

  fun computeLogMel64Patch(
    samples: FloatArray,
    hann400: DoubleArray = periodicHann400(),
    melBank: Array<DoubleArray> = buildMelFilterbank(),
  ): FloatArray {
    val out = FloatArray(NUM_FRAMES * NUM_MEL_BINS) { ln(1e-6).toFloat() }
    val re = DoubleArray(FFT_LENGTH)
    val im = DoubleArray(FFT_LENGTH)
    val power = DoubleArray(NUM_SPEC_BINS)
    for (f in 0 until NUM_FRAMES) {
      val base = f * STFT_FRAME_STEP
      if (base + STFT_FRAME_LENGTH > samples.size) break
      for (i in 0 until FFT_LENGTH) {
        re[i] = if (i < STFT_FRAME_LENGTH) samples[base + i].toDouble() * hann400[i] else 0.0
        im[i] = 0.0
      }
      fftRadix2(re, im)
      for (k in 0 until NUM_SPEC_BINS) {
        power[k] = re[k] * re[k] + im[k] * im[k]
      }
      val row = f * NUM_MEL_BINS
      for (m in 0 until NUM_MEL_BINS) {
        var dot = 0.0
        val w = melBank[m]
        for (k in 0 until NUM_SPEC_BINS) dot += power[k] * w[k]
        out[row + m] = ln(max(dot, 0.0) + 1e-6).toFloat()
      }
    }
    return out
  }

  /**
   * 16kHz mono PCM 配列全体から Python / Swift と同一規則で窓分割＋Log-Mel パッチ列を生成する。
   */
  fun extractLogMelWindowsFromPcm16k(
    pcm16k: FloatArray,
    firstAudioPtsMs: Long = 0L,
  ): List<LogMelWindow> {
    if (pcm16k.size < STFT_FRAME_LENGTH) return emptyList()
    val hann400 = periodicHann400()
    val melBank = buildMelFilterbank()
    val results = ArrayList<LogMelWindow>()
    val totalLen = pcm16k.size
    var pos = 0

    while (pos < totalLen) {
      val remain = totalLen - pos
      if (remain < STFT_FRAME_LENGTH) break
      val isFull = remain >= NEED_SAMPLES
      val slice = FloatArray(NEED_SAMPLES) { i ->
        val idx = pos + i
        if (idx < totalLen) pcm16k[idx] else 0f
      }
      val startMs = firstAudioPtsMs + round(pos.toDouble() * 1000.0 / TARGET_SAMPLE_RATE.toDouble()).toLong()
      val endSample = if (isFull) pos + WINDOW_SAMPLES else totalLen
      val endMs = firstAudioPtsMs + round(endSample.toDouble() * 1000.0 / TARGET_SAMPLE_RATE.toDouble()).toLong()

      var sq = 0.0
      val rmsLen = min(WINDOW_SAMPLES, slice.size)
      for (k in 0 until rmsLen) sq += slice[k].toDouble() * slice[k].toDouble()
      val rmsDb = if (sq > 1e-18) 20.0 * log10(sqrt(sq / rmsLen.toDouble())) else -120.0

      val patch = computeLogMel64Patch(slice, hann400, melBank)
      results.add(LogMelWindow(startMs = startMs, endMs = endMs, rmsDb = rmsDb, values = patch))

      if (pos + NEED_SAMPLES >= totalLen) break
      pos += HOP_SAMPLES
    }
    return results
  }

  fun fftRadix2(re: DoubleArray, im: DoubleArray) {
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
}
