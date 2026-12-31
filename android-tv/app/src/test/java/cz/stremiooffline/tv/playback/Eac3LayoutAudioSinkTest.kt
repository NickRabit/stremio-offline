package cz.stremiooffline.tv.playback

import android.media.AudioFormat
import androidx.media3.common.AudioAttributes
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
 * The HDMI chain is played by Media3's own sink with fixed capabilities. A Shield on Android 11
 * gets the ten-channel ceiling Media3 gives every Android 10-12 TV; a device that reads the HDMI
 * channels (Android 9, 13+) behind a Sonos Arc gets six.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [30])
class Eac3LayoutAudioSinkTest {

  @Test
  fun `built-in speakers require PCM even when Android advertises Dolby passthrough`() {
    val speaker = android.media.AudioDeviceInfo.TYPE_BUILTIN_SPEAKER
    assertEquals(true, speakerOutput(setOf(speaker)))
    assertEquals(false, speakerOutput(emptySet()))
    assertEquals(false, speakerOutput(setOf(speaker, android.media.AudioDeviceInfo.TYPE_HDMI)))
    assertEquals(false, speakerOutput(setOf(speaker, android.media.AudioDeviceInfo.TYPE_HDMI_ARC)))
    val sink = Eac3LayoutAudioSink(hdmi(10, C.ENCODING_E_AC3), pcmOnly = true)
    for (channels in listOf(6, 8)) {
      assertEquals(false, sink.supportsFormat(eac3(channels)))
      assertEquals(AudioSink.SINK_FORMAT_UNSUPPORTED, sink.getFormatSupport(eac3(channels)))
    }
    val pcm = eac3(2).buildUpon().setSampleMimeType(MimeTypes.AUDIO_RAW).setPcmEncoding(C.ENCODING_PCM_16BIT).build()
    assertEquals(true, sink.supportsFormat(pcm))
  }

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
  fun `E-AC-3 7_1 on an Android 11 TV goes out on the 5_1 output that plays on a Sonos Arc`() {
    val capabilities = AudioCapabilities(intArrayOf(C.ENCODING_AC3, C.ENCODING_E_AC3), 10)
    @Suppress("DEPRECATION")
    val hdmi = Recording(DefaultAudioSink.Builder().setAudioCapabilities(capabilities).build())
    val sink = Eac3LayoutAudioSink(hdmi)

    // What Media3 alone does: the track is accepted and opened on a 7.1 output, the silent one.
    assertEquals(AudioSink.SINK_FORMAT_SUPPORTED_DIRECTLY, hdmi.getFormatSupport(eac3(8)))
    val alone = capabilities.getEncodingAndChannelConfigForPassthrough(eac3(8), AudioAttributes.DEFAULT)!!
    assertEquals(AudioFormat.CHANNEL_OUT_7POINT1_SURROUND, alone.second)

    assertEquals(AudioSink.SINK_FORMAT_SUPPORTED_DIRECTLY, sink.getFormatSupport(eac3(8)))
    configure(sink, eac3(8))
    val sent = capabilities.getEncodingAndChannelConfigForPassthrough(hdmi.configured!!, AudioAttributes.DEFAULT)!!
    assertEquals(C.ENCODING_E_AC3, sent.first)
    assertEquals(AudioFormat.CHANNEL_OUT_5POINT1, sent.second)
    // The same output E-AC-3 5.1 gets, which played on that chain.
    assertEquals(capabilities.getEncodingAndChannelConfigForPassthrough(eac3(6), AudioAttributes.DEFAULT), sent)
  }

  @Test
  fun `a 7_1 channel mask from the extractor does not bring the 7_1 output back`() {
    val capabilities = AudioCapabilities(intArrayOf(C.ENCODING_AC3, C.ENCODING_E_AC3), 10)
    @Suppress("DEPRECATION")
    val hdmi = Recording(DefaultAudioSink.Builder().setAudioCapabilities(capabilities).build())
    val masked = eac3(8).buildUpon().setChannelMask(AudioFormat.CHANNEL_OUT_7POINT1_SURROUND).build()

    configure(Eac3LayoutAudioSink(hdmi), masked)
    val sent = capabilities.getEncodingAndChannelConfigForPassthrough(hdmi.configured!!, AudioAttributes.DEFAULT)!!
    assertEquals(AudioFormat.CHANNEL_OUT_5POINT1, sent.second)
  }

  @Test
  fun `every bitstream is reported with what was sent, decoded sound is not`() {
    val hdmi = hdmi(10, C.ENCODING_AC3, C.ENCODING_E_AC3)
    val seen = mutableListOf<Pair<Int, Int>>()
    val sink = Eac3LayoutAudioSink(hdmi) { source, sent -> seen += source.channelCount to sent.channelCount }

    configure(sink, eac3(8))
    configure(sink, eac3(6))
    configure(sink, Format.Builder().setSampleMimeType(MimeTypes.AUDIO_RAW).setPcmEncoding(C.ENCODING_PCM_16BIT).setChannelCount(2).setSampleRate(48_000).build())
    assertEquals(listOf(8 to 6, 6 to 6), seen)
  }

  @Test
  fun `E-AC-3 7_1 reaches a 5_1 soundbar that Media3 alone refuses`() {
    val hdmi = hdmi(6, C.ENCODING_AC3, C.ENCODING_E_AC3)
    val announced = mutableListOf<Format>()
    val sink = Eac3LayoutAudioSink(hdmi) { source, sent -> if (source !== sent) announced += source }

    // What Media3 alone does: the track is refused, and without a decoder nothing plays.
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
    val sink = Eac3LayoutAudioSink(hdmi) { source, sent -> if (source !== sent) announced += source }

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
