package cz.stremiooffline.tv.playback

import androidx.media3.common.C
import androidx.media3.common.Format
import androidx.media3.common.MimeTypes
import androidx.media3.exoplayer.audio.AudioCapabilities
import androidx.media3.exoplayer.audio.AudioSink
import androidx.media3.exoplayer.audio.DefaultAudioSink
import androidx.media3.exoplayer.audio.ForwardingAudioSink
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * The HDMI chain is played by Media3's own sink with fixed capabilities: a Shield behind a TV with
 * a Sonos Arc reports E-AC-3 with at most six channels, a TV on its own reports eight.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [30])
class Eac3LayoutAudioSinkTest {

  /** Answers format questions from Media3's sink and keeps the configuration it is handed. */
  private class Recording(sink: AudioSink) : ForwardingAudioSink(sink) {
    var configured: Format? = null
    override fun configure(audioSinkConfig: AudioSink.AudioSinkConfig) {
      configured = audioSinkConfig.format
    }
  }

  @Suppress("DEPRECATION")
  private fun hdmi(maxChannels: Int, vararg encodings: Int): Recording =
    Recording(DefaultAudioSink.Builder().setAudioCapabilities(AudioCapabilities(encodings, maxChannels)).build())

  private fun eac3(channels: Int) = Format.Builder()
    .setSampleMimeType(MimeTypes.AUDIO_E_AC3)
    .setChannelCount(channels)
    .setSampleRate(48_000)
    .setLanguage("cs")
    .build()

  private fun configure(sink: AudioSink, format: Format) = sink.configure(AudioSink.AudioSinkConfig.Builder(format).build())

  @Test
  fun `E-AC-3 7_1 reaches a 5_1 soundbar as a bitstream`() {
    val hdmi = hdmi(6, C.ENCODING_AC3, C.ENCODING_E_AC3)
    val announced = mutableListOf<Format>()
    val sink = Eac3LayoutAudioSink(hdmi) { announced += it }

    // What Media3 alone does: the track is refused, and a Shield has no decoder to fall back on.
    assertEquals(AudioSink.SINK_FORMAT_UNSUPPORTED, hdmi.getFormatSupport(eac3(8)))

    assertEquals(AudioSink.SINK_FORMAT_SUPPORTED_DIRECTLY, sink.getFormatSupport(eac3(8)))
    assertEquals(true, sink.supportsFormat(eac3(8)))
    configure(sink, eac3(8))
    val sent = hdmi.configured!!
    assertEquals(MimeTypes.AUDIO_E_AC3, sent.sampleMimeType)
    assertEquals(6, sent.channelCount)
    assertEquals(48_000, sent.sampleRate)
    assertEquals("cs", sent.language)
    assertEquals(listOf(8), announced.map { it.channelCount })
  }

  @Test
  fun `E-AC-3 7_1 keeps the 5_1 layout on an eight-channel TV too`() {
    val hdmi = hdmi(8, C.ENCODING_AC3, C.ENCODING_E_AC3)
    val sink = Eac3LayoutAudioSink(hdmi)

    assertEquals(AudioSink.SINK_FORMAT_SUPPORTED_DIRECTLY, sink.getFormatSupport(eac3(8)))
    configure(sink, eac3(8))
    assertEquals(6, hdmi.configured!!.channelCount)
  }

  @Test
  fun `E-AC-3 7_1 is left to Media3 where E-AC-3 cannot pass through`() {
    val hdmi = hdmi(8, C.ENCODING_AC3)
    val announced = mutableListOf<Format>()
    val sink = Eac3LayoutAudioSink(hdmi) { announced += it }

    assertEquals(hdmi.getFormatSupport(eac3(8)), sink.getFormatSupport(eac3(8)))
    val original = eac3(8)
    configure(sink, original)
    assertSame(original, hdmi.configured)
    assertEquals(emptyList<Format>(), announced)
  }

  @Test
  fun `E-AC-3 5_1 and decoded sound go through unchanged`() {
    val hdmi = hdmi(6, C.ENCODING_AC3, C.ENCODING_E_AC3)
    val sink = Eac3LayoutAudioSink(hdmi)

    val fiveOne = eac3(6)
    configure(sink, fiveOne)
    assertSame(fiveOne, hdmi.configured)

    val pcm = Format.Builder()
      .setSampleMimeType(MimeTypes.AUDIO_RAW)
      .setPcmEncoding(C.ENCODING_PCM_16BIT)
      .setChannelCount(8)
      .setSampleRate(48_000)
      .build()
    configure(sink, pcm)
    assertSame(pcm, hdmi.configured)
  }

  @Test
  fun `only E-AC-3 wider than 5_1 counts as wide`() {
    assertEquals(true, isWideEac3(eac3(8)))
    assertEquals(false, isWideEac3(eac3(6)))
    assertEquals(false, isWideEac3(eac3(Format.NO_VALUE)))
    assertEquals(false, isWideEac3(eac3(8).buildUpon().setSampleMimeType(MimeTypes.AUDIO_E_AC3_JOC).build()))
    assertEquals(false, isWideEac3(eac3(8).buildUpon().setSampleMimeType(MimeTypes.AUDIO_DTS).build()))
    assertNull(eac3(6).takeIf { isWideEac3(it) })
  }
}
