package cz.stremiooffline.tv.playback

import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.audio.AudioProcessor
import androidx.media3.common.audio.AudioProcessor.AudioFormat
import androidx.media3.common.audio.BaseAudioProcessor
import androidx.media3.common.util.UnstableApi
import java.nio.ByteBuffer
import kotlin.math.abs
import kotlin.math.exp
import kotlin.math.log10
import kotlin.math.max
import kotlin.math.pow
import kotlin.math.tanh

/**
 * The player's two sound switches: [dialogueBoost] moves the balance towards speech and lowers the
 * bass channel, [loudnessLevel] presses loud scenes towards quiet ones. Together they are what was
 * once the single Night audio switch, so a late film needs neither the remote's volume nor a
 * server transcode. Only decoded sound passes through here; a bitstream sent to the amplifier as it is
 * (passthrough) never reaches an audio processor, which is why the panel says so instead.
 *
 * With both switches off it is left out of the player's audio sink; a buffer that reaches it
 * anyway is copied unchanged.
 */
@OptIn(UnstableApi::class)
class NightAudioProcessor : BaseAudioProcessor() {

  /** Both are read on the playback thread once per buffer. */
  @Volatile var dialogueBoost: Boolean = false
  @Volatile var loudnessLevel: Boolean = false

  val enabled: Boolean get() = dialogueBoost || loudnessLevel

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
    val boost = dialogueBoost
    val level = loudnessLevel
    if (!boost && !level) {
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
      if (boost) balance(frame, channels, lift = level)
      if (level) compress(frame, channels)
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

  /**
   * One frame, in place. With [lift] speech is made louder and the compressor that follows keeps
   * it in range. On its own nothing would, and a loud line would distort, so the same balance is
   * reached by lowering everything else: no sample can then leave the range it came in.
   */
  private fun balance(samples: FloatArray, count: Int, lift: Boolean) {
    when (count) {
      // 5.1 and 7.1 in Android's order: FL, FR, FC, LFE, then the surrounds.
      6, 8 -> {
        val rest = if (lift) 1f else 1f / CENTRE_GAIN
        for (channel in 0 until count) samples[channel] *= when (channel) {
          2 -> if (lift) CENTRE_GAIN else 1f
          3 -> LFE_GAIN * rest
          else -> rest
        }
      }
      // Stereo has no centre: the part common to both sides is where the dialogue sits.
      2 -> {
        val mid = (samples[0] + samples[1]) * 0.5f * (if (lift) MID_GAIN else 1f)
        val side = (samples[0] - samples[1]) * 0.5f * (if (lift) 1f else 1f / MID_GAIN)
        samples[0] = mid + side
        samples[1] = mid - side
      }
    }
  }

  /** One frame, in place, after [balance], so the compressor sees what will be heard. */
  private fun compress(samples: FloatArray, count: Int) {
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
