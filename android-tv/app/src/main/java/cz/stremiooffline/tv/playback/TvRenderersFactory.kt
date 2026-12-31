package cz.stremiooffline.tv.playback

import android.content.Context
import androidx.annotation.OptIn
import androidx.media3.common.Format
import androidx.media3.common.MimeTypes
import androidx.media3.common.audio.AudioProcessor
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.audio.AudioSink
import androidx.media3.exoplayer.audio.DefaultAudioSink
import androidx.media3.exoplayer.audio.ForwardingAudioSink

/** The HDMI layout E-AC-3 wider than 5.1 is sent with; see [Eac3LayoutAudioSink]. */
const val EAC3_BITSTREAM_CHANNELS = 6

/** E-AC-3 that declares more channels than a 5.1 bitstream layout: 7.1 in practice. */
internal fun isWideEac3(format: Format): Boolean =
  format.sampleMimeType == MimeTypes.AUDIO_E_AC3 && format.channelCount > EAC3_BITSTREAM_CHANNELS

@OptIn(UnstableApi::class)
internal fun asEac3FiveOne(format: Format): Format =
  format.buildUpon().setChannelCount(EAC3_BITSTREAM_CHANNELS).setChannelMask(Format.NO_VALUE).build()

/**
 * Sends E-AC-3 7.1 to the receiver the way E-AC-3 5.1 goes. A 7.1 stream is a complete 5.1
 * programme plus a dependent substream with the back pair, so a 5.1 receiver decodes it and a 7.1
 * one still gets the whole stream; only the HDMI layout the stream is announced with changes.
 *
 * Media3 opens the output with the stream's own layout instead. On Android 10-12 TVs it accepts
 * any E-AC-3 up to ten channels, so 7.1 goes out on a 7.1 output; a Shield behind a Samsung TV
 * and a Sonos Arc then plays it silent, with half-second bursts and no error, while 5.1 plays:
 * the 7.1 output most likely takes an HDMI mode the TV's ARC cannot forward. Where the device
 * reports the HDMI channels (Android 9 and older, 13 and newer) a 5.1 soundbar makes Media3
 * refuse the 7.1 bitstream outright, and a device without an E-AC-3 decoder plays no sound.
 * The 5.1 layout is the one that demonstrably works on that chain, so it is used whenever the
 * device passes E-AC-3 through; otherwise the format is left to Media3 unchanged.
 */
@OptIn(UnstableApi::class)
class Eac3LayoutAudioSink(
  sink: AudioSink,
  private val pcmOnly: Boolean = false,
  /** Every bitstream the sink is configured for: the source's format and the one sent. */
  private val onBitstream: (source: Format, sent: Format) -> Unit = { _, _ -> },
) : ForwardingAudioSink(sink) {
  private fun fiveOneLayout(format: Format): Format? =
    if (isWideEac3(format)) {
      asEac3FiveOne(format).takeIf { super.getFormatSupport(it) == AudioSink.SINK_FORMAT_SUPPORTED_DIRECTLY }
    } else {
      null
    }

  override fun supportsFormat(format: Format): Boolean =
    if (pcmOnly && format.sampleMimeType != MimeTypes.AUDIO_RAW) false
    else fiveOneLayout(format) != null || super.supportsFormat(format)

  override fun getFormatSupport(format: Format): Int =
    when {
      pcmOnly && format.sampleMimeType != MimeTypes.AUDIO_RAW -> AudioSink.SINK_FORMAT_UNSUPPORTED
      fiveOneLayout(format) != null -> AudioSink.SINK_FORMAT_SUPPORTED_DIRECTLY
      else -> super.getFormatSupport(format)
    }

  @Suppress("DEPRECATION")
  override fun configure(audioSinkConfig: AudioSink.AudioSinkConfig) {
    val source = audioSinkConfig.format
    val layout = fiveOneLayout(source)
    val config = if (layout == null) {
      audioSinkConfig
    } else {
      AudioSink.AudioSinkConfig.Builder(layout)
        .setPreferredBufferSizeOverride(audioSinkConfig.preferredBufferSizeOverride)
        .setOutputChannelMapping(audioSinkConfig.outputChannelMapping)
        .setTimeline(audioSinkConfig.timeline)
        .setMediaPeriodId(audioSinkConfig.mediaPeriodId)
        .build()
    }
    if (source.sampleMimeType != MimeTypes.AUDIO_RAW) onBitstream(source, config.format)
    super.configure(config)
  }
}

/**
 * Media3's own renderers on the sink [DefaultRenderersFactory.buildAudioSink] builds (Media3
 * 1.11.1), wrapped in [Eac3LayoutAudioSink], with [nightAudio] in front of the speed stage while
 * either of its switches is on.
 */
@OptIn(UnstableApi::class)
class TvRenderersFactory(
  context: Context,
  private val nightAudio: NightAudioProcessor?,
  private val onBitstream: (source: Format, sent: Format) -> Unit = { _, _ -> },
) : DefaultRenderersFactory(context) {
  override fun buildAudioSink(context: Context, enableFloatOutput: Boolean, enableAudioOutputPlaybackParameters: Boolean): AudioSink {
    val builder = DefaultAudioSink.Builder(context)
      .setEnableFloatOutput(enableFloatOutput)
      .setEnableAudioOutputPlaybackParameters(enableAudioOutputPlaybackParameters)
    nightAudio?.let { builder.setAudioProcessors(arrayOf<AudioProcessor>(it)) }
    return Eac3LayoutAudioSink(builder.build(), speakerOutput(context), onBitstream)
  }
}
