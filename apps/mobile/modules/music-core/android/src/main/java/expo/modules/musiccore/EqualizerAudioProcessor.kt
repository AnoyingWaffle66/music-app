package expo.modules.musiccore

import androidx.media3.common.C
import androidx.media3.common.Timeline
import androidx.media3.common.audio.AudioProcessor
import androidx.media3.common.audio.AudioProcessor.AudioFormat
import androidx.media3.common.audio.BaseAudioProcessor
import androidx.media3.common.util.UnstableApi
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.function.Consumer
import java.util.function.Supplier
import kotlin.math.roundToInt

/**
 * Settings > Equalizer: the player's sound goes through this, and this hands
 * it to crates/music-audio (over JNI) to be shaped.
 *
 * When the player starts a new song it tells this which, before the song's
 * sound ([onFlush]), so the song starts at its normalized level.
 */
@UnstableApi
class EqualizerAudioProcessor : BaseAudioProcessor() {
  private var handle = 0L
  private var samples = FloatArray(0)
  private val period = Timeline.Period()
  private val window = Timeline.Window()

  override fun onConfigure(inputAudioFormat: AudioFormat): AudioFormat {
    val supported = inputAudioFormat.encoding == C.ENCODING_PCM_16BIT ||
      inputAudioFormat.encoding == C.ENCODING_PCM_FLOAT
    // Anything else (rare) plays as it is.
    return if (supported) inputAudioFormat else AudioFormat.NOT_SET
  }

  override fun queueInput(inputBuffer: ByteBuffer) {
    val bytes = inputBuffer.remaining()
    if (bytes == 0) return
    val float = inputAudioFormat.encoding == C.ENCODING_PCM_FLOAT
    val sampleBytes = if (float) 4 else 2
    val count = bytes / sampleBytes
    if (samples.size < count) samples = FloatArray(count)

    val input = inputBuffer.slice().order(ByteOrder.nativeOrder())
    if (float) {
      input.asFloatBuffer().get(samples, 0, count)
    } else {
      val shorts = input.asShortBuffer()
      for (i in 0 until count) samples[i] = shorts.get(i) / 32768f
    }
    inputBuffer.position(inputBuffer.limit())

    if (handle != 0L) NativeCore.effectsProcess(handle, samples, count)

    val output = replaceOutputBuffer(count * sampleBytes)
    if (float) {
      output.asFloatBuffer().put(samples, 0, count)
    } else {
      val shorts = output.asShortBuffer()
      for (i in 0 until count) {
        shorts.put(i, (samples[i] * 32767f).roundToInt().coerceIn(-32768, 32767).toShort())
      }
    }
    output.position(count * sampleBytes)
    output.flip()
  }

  override fun onFlush(streamMetadata: AudioProcessor.StreamMetadata) {
    // The format set in onConfigure applies from here.
    val format = inputAudioFormat
    if (format.encoding != C.ENCODING_INVALID && format.channelCount > 0) {
      if (handle == 0L) {
        handle = NativeCore.effectsCreate(format.channelCount, format.sampleRate)
      } else {
        NativeCore.effectsConfigure(handle, format.channelCount, format.sampleRate)
      }
    }
    // A song's address, when the player says which song comes next.
    songOf(streamMetadata)?.let { NativeCore.effectsTrack(it) }
    if (handle != 0L) NativeCore.effectsReset(handle)
  }

  override fun onReset() {
    if (handle != 0L) NativeCore.effectsRelease(handle)
    handle = 0L
  }

  private fun songOf(metadata: AudioProcessor.StreamMetadata): String? {
    val timeline = metadata.timeline
    val periodUid = metadata.periodUid ?: return null
    if (timeline.isEmpty) return null
    val index = timeline.getIndexOfPeriod(periodUid)
    if (index == C.INDEX_UNSET) return null
    timeline.getPeriod(index, period)
    timeline.getWindow(period.windowIndex, window)
    return window.mediaItem.localConfiguration?.uri?.toString()
  }
}

/**
 * How expo-audio's player gets the equalizer (see the expo-audio patch). It
 * finds this by name, so neither module needs the other to build: a new
 * processor for each player, and the song it moves to.
 */
@UnstableApi
object EqualizerHook : Supplier<AudioProcessor>, Consumer<String?> {
  override fun get(): AudioProcessor = EqualizerAudioProcessor()

  /** The playlist moved to another song (or to none). */
  override fun accept(uri: String?) {
    NativeCore.effectsTrack(uri)
  }
}
