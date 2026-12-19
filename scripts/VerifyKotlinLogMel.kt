import com.coffeevideomemo.AudioLogMelExtractor
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.Locale

private fun readFloat32Le(path: String): FloatArray {
  val bytes = File(path).readBytes()
  val n = bytes.size / 4
  val bb = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
  return FloatArray(n) { bb.getFloat() }
}

private fun writeFloat32Le(path: String, windows: List<AudioLogMelExtractor.LogMelWindow>) {
  val totalFloats = windows.sumOf { it.values.size }
  val bb = ByteBuffer.allocate(totalFloats * 4).order(ByteOrder.LITTLE_ENDIAN)
  for (w in windows) {
    for (v in w.values) bb.putFloat(v)
  }
  File(path).writeBytes(bb.array())
}

private fun windowsToJson(windows: List<AudioLogMelExtractor.LogMelWindow>, resampledSamples: Int? = null): String {
  val sb = StringBuilder()
  sb.append("{")
  if (resampledSamples != null) {
    sb.append("\"resampledSamples\":").append(resampledSamples).append(",")
  }
  sb.append("\"windowCount\":").append(windows.size).append(",\"windows\":[")
  windows.forEachIndexed { idx, w ->
    if (idx > 0) sb.append(",")
    sb.append(
      String.format(
        Locale.US,
        "{\"startMs\":%d,\"endMs\":%d,\"rmsDb\":%.3f}",
        w.startMs,
        w.endMs,
        w.rmsDb,
      ),
    )
  }
  sb.append("]}")
  return sb.toString()
}

fun main(args: Array<String>) {
  if (args.isEmpty()) {
    System.err.println("Usage: VerifyKotlinLogMel <logmel-pcm|logmel-resample> ...")
    kotlin.system.exitProcess(2)
  }
  when (args[0]) {
    "logmel-pcm" -> {
      if (args.size < 3) {
        System.err.println("Usage: logmel-pcm <in.f32> <out.f32> [firstPtsMs]")
        kotlin.system.exitProcess(2)
      }
      val pcm = readFloat32Le(args[1])
      val firstPtsMs = if (args.size >= 4) args[3].toLong() else 0L
      val windows = AudioLogMelExtractor.extractLogMelWindowsFromPcm16k(pcm, firstPtsMs)
      writeFloat32Le(args[2], windows)
      println(windowsToJson(windows))
    }
    "logmel-resample" -> {
      if (args.size < 5) {
        System.err.println("Usage: logmel-resample <in.f32> <srcRate> <channels> <out.f32> [firstPtsMs]")
        kotlin.system.exitProcess(2)
      }
      val interleaved = readFloat32Le(args[1])
      val srcRate = args[2].toInt()
      val channels = args[3].toInt()
      val firstPtsMs = if (args.size >= 6) args[5].toLong() else 0L
      val pcm16k = AudioLogMelExtractor.resampleInterleavedTo16kMono(interleaved, srcRate, channels)
      val windows = AudioLogMelExtractor.extractLogMelWindowsFromPcm16k(pcm16k, firstPtsMs)
      writeFloat32Le(args[4], windows)
      println(windowsToJson(windows, resampledSamples = pcm16k.size))
    }
    else -> {
      System.err.println("Unknown command: ${args[0]}")
      kotlin.system.exitProcess(2)
    }
  }
}
