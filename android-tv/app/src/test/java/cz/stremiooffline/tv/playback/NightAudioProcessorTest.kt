package cz.stremiooffline.tv.playback

import androidx.media3.common.C
import androidx.media3.common.audio.AudioProcessor.AudioFormat
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.sin
import kotlin.math.sqrt
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Night audio on decoded sound: untouched while off, quieter peaks and clearer speech while on. */
class NightAudioProcessorTest {

  private val rate = 48_000

  private fun processor(channels: Int, encoding: Int = C.ENCODING_PCM_16BIT, boost: Boolean = true, level: Boolean = true) =
    NightAudioProcessor().apply {
      configure(AudioFormat(rate, channels, encoding))
      flush()
      dialogueBoost = boost
      loudnessLevel = level
    }

  /** One channel layout of interleaved shorts, each channel its own sine at [amplitudes]. */
  private fun sine(channels: Int, seconds: Double, amplitudes: FloatArray): ShortArray {
    val frames = (rate * seconds).toInt()
    return ShortArray(frames * channels) { i ->
      val frame = i / channels
      val channel = i % channels
      (amplitudes[channel] * 32767 * sin(2 * PI * 440 * frame / rate)).toInt().toShort()
    }
  }

  private fun run(processor: NightAudioProcessor, samples: ShortArray): ShortArray {
    val input = ByteBuffer.allocateDirect(samples.size * 2).order(ByteOrder.nativeOrder())
    samples.forEach { input.putShort(it) }
    input.flip()
    processor.queueInput(input)
    assertFalse("the whole buffer is taken", input.hasRemaining())
    val output = processor.output
    val result = ShortArray(output.remaining() / 2)
    output.asShortBuffer().get(result)
    return result
  }

  private fun rms(samples: ShortArray, channels: Int, channel: Int, skipFrames: Int = 0): Double {
    var sum = 0.0
    var count = 0
    var i = skipFrames * channels + channel
    while (i < samples.size) {
      val value = samples[i] / 32768.0
      sum += value * value
      count++
      i += channels
    }
    return sqrt(sum / count)
  }

  @Test
  fun `while off the sound passes through bit for bit`() {
    val input = sine(2, 0.2, floatArrayOf(0.9f, -0.3f))
    val output = run(processor(2, boost = false, level = false), input)
    assertArrayEquals(input, output)
  }

  @Test
  fun `sound it cannot read leaves the processor out of the chain`() {
    val processor = NightAudioProcessor()
    processor.configure(AudioFormat(rate, 2, C.ENCODING_PCM_24BIT))
    assertFalse(processor.isActive)
    val pcm = NightAudioProcessor()
    pcm.configure(AudioFormat(rate, 6, C.ENCODING_PCM_16BIT))
    assertTrue(pcm.isActive)
  }

  @Test
  fun `quiet speech is lifted and a loud scene is pressed down`() {
    val quiet = run(processor(2), sine(2, 1.0, floatArrayOf(0.01f, 0.01f)))
    val loud = run(processor(2), sine(2, 1.0, floatArrayOf(0.9f, 0.9f)))
    // Measured after the first half second, once the envelope has settled.
    val quietIn = 0.01 / sqrt(2.0)
    val loudIn = 0.9 / sqrt(2.0)
    assertTrue("quiet ${rms(quiet, 2, 0, rate / 2)} vs $quietIn", rms(quiet, 2, 0, rate / 2) > quietIn * 2)
    assertTrue("loud ${rms(loud, 2, 0, rate / 2)} vs $loudIn", rms(loud, 2, 0, rate / 2) < loudIn / 2)
    // The gap between them shrinks: that is the whole point at night.
    val before = loudIn / quietIn
    val after = rms(loud, 2, 0, rate / 2) / rms(quiet, 2, 0, rate / 2)
    assertTrue("range $before -> $after", after < before / 4)
  }

  @Test
  fun `a 5 1 film gets more centre and less bass`() {
    // FL, FR, FC, LFE, BL, BR all at one level.
    val output = run(processor(6), sine(6, 1.0, FloatArray(6) { 0.05f }))
    val front = rms(output, 6, 0, rate / 2)
    val centre = rms(output, 6, 2, rate / 2)
    val lfe = rms(output, 6, 3, rate / 2)
    assertEquals(NightAudioProcessor.CENTRE_GAIN.toDouble(), centre / front, 0.02)
    assertEquals(NightAudioProcessor.LFE_GAIN.toDouble(), lfe / front, 0.02)
  }

  @Test
  fun `stereo lifts what both sides share and keeps the rest`() {
    // Left and right in phase: all mid. Opposite phase: all side.
    val mid = run(processor(2), sine(2, 0.5, floatArrayOf(0.02f, 0.02f)))
    val side = run(processor(2), sine(2, 0.5, floatArrayOf(0.02f, -0.02f)))
    val ratio = rms(mid, 2, 0, rate / 4) / rms(side, 2, 0, rate / 4)
    assertEquals(NightAudioProcessor.MID_GAIN.toDouble(), ratio, 0.03)
  }

  // What Night audio, the single switch, did to these signals before it was split.
  @Test
  fun `both switches together sound as night audio did`() {
    fun settled(channels: Int, amplitudes: FloatArray, channel: Int) =
      rms(run(processor(channels), sine(channels, 1.0, amplitudes)), channels, channel, rate / 2)

    val surround = FloatArray(6) { 0.01f }
    val unit = 0.01 / sqrt(2.0)
    val makeup = Math.pow(10.0, NightAudioProcessor.MAKEUP_DB / 20.0)
    assertEquals(makeup, settled(6, surround, 0) / unit, 0.02)
    assertEquals(makeup * 1.58, settled(6, surround, 2) / unit, 0.03)
    assertEquals(makeup * 0.5, settled(6, surround, 3) / unit, 0.02)
    assertEquals(makeup * 1.41, settled(2, floatArrayOf(0.01f, 0.01f), 0) / unit, 0.03)
  }

  @Test
  fun `dialogue boost alone moves the balance and leaves loud and quiet apart`() {
    fun settled(amplitude: Float, channel: Int) =
      rms(run(processor(6, level = false), sine(6, 0.5, FloatArray(6) { amplitude })), 6, channel) / (amplitude / sqrt(2.0))

    for (amplitude in listOf(0.05f, 0.9f)) {
      assertEquals("centre at $amplitude", 1.0, settled(amplitude, 2), 0.01)
      assertEquals("front at $amplitude", 1 / 1.58, settled(amplitude, 0), 0.01)
      assertEquals("bass at $amplitude", 0.5 / 1.58, settled(amplitude, 3), 0.01)
    }
  }

  @Test
  fun `dialogue boost alone never makes a full scale sample louder`() {
    val centre = run(processor(6, level = false), sine(6, 0.2, FloatArray(6) { 1f }))
    assertTrue(centre.all { abs(it.toInt()) <= 32767 })
    val input = sine(2, 0.2, floatArrayOf(1f, -0.4f))
    val stereo = run(processor(2, level = false), input)
    // The louder side of each frame bounds both sides of the result.
    for (i in input.indices step 2) {
      val peak = maxOf(abs(input[i].toInt()), abs(input[i + 1].toInt()))
      assertTrue(maxOf(abs(stereo[i].toInt()), abs(stereo[i + 1].toInt())) <= peak + 1)
    }
  }

  @Test
  fun `dialogue boost alone lowers what the two sides of a stereo track do not share`() {
    val mid = run(processor(2, level = false), sine(2, 0.2, floatArrayOf(0.3f, 0.3f)))
    val side = run(processor(2, level = false), sine(2, 0.2, floatArrayOf(0.3f, -0.3f)))
    assertEquals(1.0, rms(mid, 2, 0) / (0.3 / sqrt(2.0)), 0.01)
    assertEquals(1 / 1.41, rms(side, 2, 0) / (0.3 / sqrt(2.0)), 0.01)
  }

  @Test
  fun `even out loudness alone keeps the balance of the channels`() {
    val output = run(processor(6, boost = false), sine(6, 1.0, FloatArray(6) { 0.05f }))
    val front = rms(output, 6, 0, rate / 2)
    assertEquals(1.0, rms(output, 6, 2, rate / 2) / front, 0.01)
    assertEquals(1.0, rms(output, 6, 3, rate / 2) / front, 0.01)
    val quiet = rms(run(processor(2, boost = false), sine(2, 1.0, floatArrayOf(0.01f, 0.01f))), 2, 0, rate / 2)
    val loud = rms(run(processor(2, boost = false), sine(2, 1.0, floatArrayOf(0.9f, 0.9f))), 2, 0, rate / 2)
    assertTrue("range ${loud / quiet}", loud / quiet < 90 / 4)
  }

  @Test
  fun `nothing ever wraps round past full scale`() {
    val output = run(processor(6), sine(6, 0.5, FloatArray(6) { 1f }))
    assertTrue(output.none { it == Short.MIN_VALUE })
    // A wrapped sample flips sign against its neighbours; the limiter never lets it reach 1.
    assertTrue(output.all { abs(it.toInt()) <= 32767 })
    for (x in listOf(0.95f, 1.5f, 4f, 100f)) {
      assertTrue(NightAudioProcessor.limit(x) <= 1f)
      assertTrue(NightAudioProcessor.limit(x) > 0.9f)
      assertEquals(-NightAudioProcessor.limit(x), NightAudioProcessor.limit(-x), 0f)
    }
    assertEquals(0.5f, NightAudioProcessor.limit(0.5f), 0f)
  }

  @Test
  fun `float sound from a high resolution decoder is processed too`() {
    val processor = processor(2, C.ENCODING_PCM_FLOAT)
    assertTrue(processor.isActive)
    val frames = rate / 2
    val input = ByteBuffer.allocateDirect(frames * 2 * 4).order(ByteOrder.nativeOrder())
    repeat(frames) { frame ->
      val value = (0.01 * sin(2 * PI * 440 * frame / rate)).toFloat()
      input.putFloat(value)
      input.putFloat(value)
    }
    input.flip()
    processor.queueInput(input)
    val output = processor.output
    assertEquals(frames * 2 * 4, output.remaining())
    var peak = 0f
    while (output.hasRemaining()) peak = maxOf(peak, abs(output.float))
    assertTrue("peak $peak", peak > 0.02f)
  }

  @Test
  fun `switching on mid film needs no new configuration`() {
    val processor = processor(2, boost = false, level = false)
    val input = sine(2, 0.2, floatArrayOf(0.01f, 0.01f))
    assertArrayEquals(input, run(processor, input))
    processor.loudnessLevel = true
    val lifted = run(processor, sine(2, 0.6, floatArrayOf(0.01f, 0.01f)))
    assertTrue(rms(lifted, 2, 0, rate / 4) > 0.01 / sqrt(2.0) * 2)
  }

  // Review finding: a new format arrives through configure while the old pipeline still drains
  // its buffers through this object; reading them in the new layout scrambled them.
  @Test
  fun `buffers still in the old layout are read in it until the flush`() {
    val stereo = sine(2, 0.3, floatArrayOf(0.02f, 0.02f))
    val expected = run(processor(2), stereo)

    val processor = processor(2)
    processor.configure(AudioFormat(rate, 6, C.ENCODING_PCM_16BIT))
    assertArrayEquals(expected, run(processor, stereo))

    processor.flush()
    val surround = run(processor, sine(6, 0.5, FloatArray(6) { 0.05f }))
    assertEquals(NightAudioProcessor.CENTRE_GAIN.toDouble(), rms(surround, 6, 2, rate / 4) / rms(surround, 6, 0, rate / 4), 0.02)
  }
}
