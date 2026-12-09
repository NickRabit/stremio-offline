package cz.stremiooffline.tv.playback

import android.content.Context
import androidx.media3.common.Format
import androidx.media3.common.MimeTypes
import androidx.media3.common.audio.AudioProcessor
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.audio.AudioSink
import androidx.media3.exoplayer.audio.DefaultAudioSink
import androidx.media3.exoplayer.audio.ForwardingAudioSink

/**
 * Media3 can pass E-AC-3 7.1 through because the platform reports eight channels, while a TV or
 * receiver may accept it and then stay silent. Decode that layout to PCM instead; the Shield and
 * the TV can then downmix it to the speakers that are actually connected.
 */
internal fun needsEac3Downmix(format: Format): Boolean =
  format.sampleMimeType == MimeTypes.AUDIO_E_AC3 && format.channelCount > 6

@UnstableApi
class Eac3CompatibilityAudioSink(sink: AudioSink) : ForwardingAudioSink(sink) {
  override fun supportsFormat(format: Format): Boolean =
    !needsEac3Downmix(format) && super.supportsFormat(format)

  override fun getFormatSupport(format: Format): Int =
    if (needsEac3Downmix(format)) AudioSink.SINK_FORMAT_UNSUPPORTED else super.getFormatSupport(format)
}

@UnstableApi
class TvAudioRenderersFactory(
  context: Context,
  private val nightAudio: NightAudioProcessor?,
) : DefaultRenderersFactory(context) {
  override fun buildAudioSink(
    context: Context,
    enableFloatOutput: Boolean,
    enableAudioOutputPlaybackParameters: Boolean,
  ): AudioSink {
    val builder = DefaultAudioSink.Builder(context)
      .setEnableFloatOutput(enableFloatOutput)
      .setEnableAudioOutputPlaybackParameters(enableAudioOutputPlaybackParameters)
    nightAudio?.let { builder.setAudioProcessors(arrayOf<AudioProcessor>(it)) }
    return Eac3CompatibilityAudioSink(builder.build())
  }
}
