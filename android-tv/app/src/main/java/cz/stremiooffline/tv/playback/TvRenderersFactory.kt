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
 * one still reads all of it; only the HDMI layout the stream is announced with changes.
 *
 * Without this Media3 refuses the bitstream whenever the HDMI sink reports fewer than eight
 * channels -- a Sonos Arc behind a TV reports 5.1 -- and on a device without an E-AC-3 decoder
 * of its own the track is then left unplayed: the picture runs with no sound and no error.
 * When the device cannot pass E-AC-3 through at all, the format is left to Media3 unchanged.
 */
@OptIn(UnstableApi::class)
class Eac3LayoutAudioSink(sink: AudioSink, private val onFiveOneLayout: (Format) -> Unit = {}) : ForwardingAudioSink(sink) {
  private fun fiveOneLayout(format: Format): Format? =
    if (isWideEac3(format)) {
      asEac3FiveOne(format).takeIf { super.getFormatSupport(it) == AudioSink.SINK_FORMAT_SUPPORTED_DIRECTLY }
    } else {
      null
    }

  override fun supportsFormat(format: Format): Boolean =
    fiveOneLayout(format) != null || super.supportsFormat(format)

  override fun getFormatSupport(format: Format): Int =
    if (fiveOneLayout(format) != null) AudioSink.SINK_FORMAT_SUPPORTED_DIRECTLY else super.getFormatSupport(format)

  @Suppress("DEPRECATION")
  override fun configure(audioSinkConfig: AudioSink.AudioSinkConfig) {
    val layout = fiveOneLayout(audioSinkConfig.format) ?: return super.configure(audioSinkConfig)
    onFiveOneLayout(audioSinkConfig.format)
    super.configure(
      AudioSink.AudioSinkConfig.Builder(layout)
        .setPreferredBufferSizeOverride(audioSinkConfig.preferredBufferSizeOverride)
        .setOutputChannelMapping(audioSinkConfig.outputChannelMapping)
        .setTimeline(audioSinkConfig.timeline)
        .setMediaPeriodId(audioSinkConfig.mediaPeriodId)
        .build(),
    )
  }
}

/**
 * Media3's own renderers on the sink [DefaultRenderersFactory.buildAudioSink] builds (Media3
 * 1.11.1), wrapped in [Eac3LayoutAudioSink], with [nightAudio] in front of the speed stage while
 * it is on.
 */
@OptIn(UnstableApi::class)
class TvRenderersFactory(
  context: Context,
  private val nightAudio: NightAudioProcessor?,
  private val onFiveOneLayout: (Format) -> Unit = {},
) : DefaultRenderersFactory(context) {
  override fun buildAudioSink(context: Context, enableFloatOutput: Boolean, enableAudioOutputPlaybackParameters: Boolean): AudioSink {
    val builder = DefaultAudioSink.Builder(context)
      .setEnableFloatOutput(enableFloatOutput)
      .setEnableAudioOutputPlaybackParameters(enableAudioOutputPlaybackParameters)
    nightAudio?.let { builder.setAudioProcessors(arrayOf<AudioProcessor>(it)) }
    return Eac3LayoutAudioSink(builder.build(), onFiveOneLayout)
  }
}
