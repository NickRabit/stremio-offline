package cz.stremiooffline.tv.playback

import android.content.Context
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.audio.AudioProcessor
import androidx.media3.common.audio.AudioProcessor.AudioFormat
import androidx.media3.common.audio.BaseAudioProcessor
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.audio.AudioSink
import androidx.media3.exoplayer.audio.DefaultAudioSink
import java.nio.ByteBuffer
import kotlin.math.abs
import kotlin.math.exp
import kotlin.math.log10
import kotlin.math.max
import kotlin.math.pow
import kotlin.math.tanh

/**
 * Night audio inside the player: dialogue lifted, the bass channel lowered and loud scenes
 * pressed towards quiet ones, so a late film needs neither the remote's volume nor a server
 * transcode. Only decoded sound passes through here; a bitstream sent to the amplifier as it is
 * (passthrough) never reaches an audio processor, which is why the panel says so instead.
 *
 * The processor sits in every player but stays out of the way while [enabled] is off: the
 * samples are copied unchanged, so switching it on mid-film needs no restart of the sound.
 */
@OptIn(UnstableApi::class)
class NightAudioProcessor : BaseAudioProcessor() {

  /** Read on the playback thread for every buffer, so a change applies within one buffer. */
  @Volatile var enabled: Boolean = false

  private var channels = 0
  private var float = false
  private var attack = 0f
  private var release = 0f
  private var smoothing = 0f
  private var envelope = 0f
  private var gain = 1f
  private var frame = FloatArray(0)

  /**
   * Only checked here: the old pipeline may still drain buffers in the previous layout through
   * this same object, so the layout is taken over in [onFlush], as Media3's own processors do.
   */
  override fun onConfigure(inputAudioFormat: AudioFormat): AudioFormat {
    val encoding = inputAudioFormat.encoding
    if (encoding != C.ENCODING_PCM_16BIT && encoding != C.ENCODING_PCM_FLOAT) return AudioFormat.NOT_SET
    return inputAudioFormat
  }

  override fun queueInput(inputBuffer: ByteBuffer) {
    val size = inputBuffer.remaining()
    if (size == 0) return
    val output = replaceOutputBuffer(size)
    if (!enabled) {
      output.put(inputBuffer)
      output.flip()
      return
    }
    val bytesPerFrame = channels * (if (float) 4 else 2)
    val frames = size / bytesPerFrame
    var position = inputBuffer.position()
    repeat(frames) {
      for (channel in 0 until channels) {
        frame[channel] = if (float) {
          inputBuffer.getFloat(position)
        } else {
          inputBuffer.getShort(position) / SHORT_SCALE
        }
        position += if (float) 4 else 2
      }
      shape(frame, channels)
      for (channel in 0 until channels) {
        val sample = frame[channel]
        if (float) output.putFloat(sample) else output.putShort((sample * SHORT_MAX).toInt().toShort())
      }
    }
    // A trailing partial frame cannot happen with whole frames from the decoder; pass it on as is.
    while (position < inputBuffer.limit()) output.put(inputBuffer.get(position++))
    inputBuffer.position(inputBuffer.limit())
    output.flip()
  }

  /** One frame, in place: channel balance first, then the compressor sees what will be heard. */
  private fun shape(samples: FloatArray, count: Int) {
    when (count) {
      // 5.1 and 7.1 in Android's order: FL, FR, FC, LFE, then the surrounds.
      6, 8 -> {
        samples[2] *= CENTRE_GAIN
        samples[3] *= LFE_GAIN
      }
      // Stereo has no centre: the part common to both sides is where the dialogue sits.
      2 -> {
        val mid = (samples[0] + samples[1]) * 0.5f * MID_GAIN
        val side = (samples[0] - samples[1]) * 0.5f
        samples[0] = mid + side
        samples[1] = mid - side
      }
    }
    var peak = 0f
    for (channel in 0 until count) peak = max(peak, abs(samples[channel]))
    val coefficient = if (peak > envelope) attack else release
    envelope = coefficient * envelope + (1 - coefficient) * peak
    gain = smoothing * gain + (1 - smoothing) * targetGain(envelope)
    for (channel in 0 until count) samples[channel] = limit(samples[channel] * gain)
  }

  override fun onFlush() {
    // [inputAudioFormat] is the configured one from here on.
    val format = inputAudioFormat
    if (format.encoding == C.ENCODING_PCM_16BIT || format.encoding == C.ENCODING_PCM_FLOAT) {
      channels = format.channelCount
      float = format.encoding == C.ENCODING_PCM_FLOAT
      val rate = format.sampleRate.toFloat()
      attack = coefficient(ATTACK_SECONDS, rate)
      release = coefficient(RELEASE_SECONDS, rate)
      smoothing = coefficient(GAIN_SMOOTHING_SECONDS, rate)
      if (frame.size != channels) frame = FloatArray(channels)
    }
    envelope = 0f
    gain = 1f
  }

  override fun onReset() {
    channels = 0
    frame = FloatArray(0)
    envelope = 0f
    gain = 1f
  }

  companion object {
    /** Below this the sound is only lifted by [MAKEUP_DB]; above it every 4 dB louder is 1 dB. */
    const val THRESHOLD_DB = -28f
    const val RATIO = 4f
    const val MAKEUP_DB = 9f
    const val CENTRE_GAIN = 1.58f // +4 dB
    const val MID_GAIN = 1.41f // +3 dB
    const val LFE_GAIN = 0.5f // -6 dB
    private const val ATTACK_SECONDS = 0.010f
    private const val RELEASE_SECONDS = 0.250f
    private const val GAIN_SMOOTHING_SECONDS = 0.005f
    private const val SHORT_SCALE = 32768f
    private const val SHORT_MAX = 32767f

    /** The gain for a level: makeup below the threshold, the ratio above it. */
    fun targetGain(level: Float): Float {
      val db = 20f * log10(max(level, 1e-6f))
      val over = db - THRESHOLD_DB
      val reduction = if (over > 0f) over * (1f - 1f / RATIO) else 0f
      return 10f.pow((MAKEUP_DB - reduction) / 20f)
    }

    /** Soft above 0.9 so the lifted sound never wraps round; tanh keeps the curve smooth. */
    fun limit(sample: Float): Float {
      val magnitude = abs(sample)
      if (magnitude <= KNEE) return sample
      val shaped = KNEE + (1f - KNEE) * tanh((magnitude - KNEE) / (1f - KNEE))
      return if (sample < 0) -shaped else shaped
    }

    private const val KNEE = 0.9f

    private fun coefficient(seconds: Float, rate: Float): Float = exp(-1f / (seconds * rate))
  }
}

/**
 * Media3's own renderers with [processor] in front of the speed stage. The sink is built exactly
 * as [DefaultRenderersFactory.buildAudioSink] builds it (Media3 1.11.1), with the processor added.
 * Install it only while [processor] is enabled: replacing the sink for every player interrupted
 * Passthrough E-AC-3 through a Shield and Sonos Arc.
 */
@OptIn(UnstableApi::class)
class NightAudioRenderersFactory(context: Context, private val processor: NightAudioProcessor) : DefaultRenderersFactory(context) {
  override fun buildAudioSink(context: Context, enableFloatOutput: Boolean, enableAudioOutputPlaybackParameters: Boolean): AudioSink =
    DefaultAudioSink.Builder(context)
      .setEnableFloatOutput(enableFloatOutput)
      .setEnableAudioOutputPlaybackParameters(enableAudioOutputPlaybackParameters)
      .setAudioProcessors(arrayOf<AudioProcessor>(processor))
      .build()
}
