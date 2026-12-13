package cz.stremiooffline.tv.playback

import android.content.Context
import androidx.media3.common.C
import androidx.media3.common.Format
import androidx.media3.common.MimeTypes
import androidx.media3.common.TrackSelectionParameters
import androidx.media3.common.TrackGroup
import androidx.media3.exoplayer.RendererCapabilities
import androidx.media3.exoplayer.source.MediaSource.MediaPeriodId
import androidx.media3.exoplayer.source.TrackGroupArray
import androidx.media3.exoplayer.upstream.DefaultBandwidthMeter
import androidx.media3.test.utils.FakeTimeline
import androidx.test.core.app.ApplicationProvider
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * Bug on the owner's Philips: a moment after a film started the TV showed its volume overlay. The
 * player began on its own pick of the audio (the English track, by the device's locale) and moved
 * to the server's Czech one only once the tracks were known, so the sound output was set up twice.
 * Jurassic Park from the Kinovna addon carries [dts cze default, ac3 cze, ac3 eng].
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "en-rUS")
class AudioStartSelectionTest {

  private val context: Context get() = ApplicationProvider.getApplicationContext()

  private val descriptor = listOf(
    DescriptorTrack(index = 0, language = "cze", codec = "dts", channels = 6, default = true),
    DescriptorTrack(index = 1, language = "cze", codec = "ac3", channels = 6),
    DescriptorTrack(index = 2, language = "eng", codec = "ac3", channels = 6),
  )

  private val groups = TrackGroupArray(
    group("0", MimeTypes.AUDIO_DTS, "cze", default = true),
    group("1", MimeTypes.AUDIO_AC3, "cze", default = false),
    group("2", MimeTypes.AUDIO_AC3, "eng", default = false),
  )

  private fun group(id: String, mime: String, language: String, default: Boolean) = TrackGroup(
    id,
    Format.Builder()
      .setId(id)
      .setSampleMimeType(mime)
      .setLanguage(language)
      .setChannelCount(6)
      .setSampleRate(48_000)
      .setSelectionFlags(if (default) C.SELECTION_FLAG_DEFAULT else 0)
      .build(),
  )

  /** An audio renderer like the TV's: it plays AC-3, and DTS only when the amplifier takes it. */
  private fun audioRenderer(dts: Boolean, dtsSupport: Int = C.FORMAT_HANDLED) = object : RendererCapabilities {
    override fun getName() = "audio"
    override fun getTrackType() = C.TRACK_TYPE_AUDIO
    override fun supportsFormat(format: Format): Int = RendererCapabilities.create(
      when {
        !MimeTypes.isAudio(format.sampleMimeType) -> C.FORMAT_UNSUPPORTED_TYPE
        format.sampleMimeType != MimeTypes.AUDIO_DTS -> C.FORMAT_HANDLED
        dts -> dtsSupport
        else -> C.FORMAT_UNSUPPORTED_SUBTYPE
      },
    )
    override fun supportsMixedMimeTypeAdaptation(): Int = RendererCapabilities.ADAPTIVE_NOT_SUPPORTED
  }

  /** The group the player's first selection plays, before any override exists. */
  private fun firstSelection(chosen: Int?, dts: Boolean = true, tracks: List<DescriptorTrack> = descriptor, dtsSupport: Int = C.FORMAT_HANDLED): Int {
    // The player hands its parameters over before the first selection, as `prepare` does.
    val params = TrackSelectionParameters.Builder().preferAudio(chosen?.let { tracks[it] }).build()
    val selector = ChosenAudioTrackSelector(context)
    selector.setParameters(params)
    selector.onParametersActivated(params)
    selector.chosen = chosen?.let { ChosenAudio(tracks, it) }
    selector.init({}, DefaultBandwidthMeter.getSingletonInstance(context))
    val result = selector.selectTracks(arrayOf(audioRenderer(dts, dtsSupport)), groups, MediaPeriodId(Any()), FakeTimeline())
    return groups.indexOf(result.selections[0]!!.trackGroup)
  }

  @Test
  fun `without the server's choice a TV without DTS starts on the locale's English track`() {
    assertEquals(2, firstSelection(chosen = null, dts = false))
  }

  @Test
  fun `the server's Czech AC-3 track is the first selection on a TV without DTS`() {
    assertEquals(1, firstSelection(chosen = 1, dts = false))
  }

  @Test
  fun `the server's Czech DTS track is the first selection`() {
    assertEquals(0, firstSelection(chosen = 0))
  }

  @Test
  fun `a Czech AC-3 track the server chose wins over the file's default Czech DTS`() {
    assertEquals(1, firstSelection(chosen = 1))
  }

  @Test
  fun `the English track is chosen when the server named it`() {
    assertEquals(2, firstSelection(chosen = 2))
  }

  @Test
  fun `a DTS choice the TV cannot play falls back to the same language`() {
    assertEquals(1, firstSelection(chosen = 0, dts = false))
  }

  @Test
  fun `a DTS track beyond the renderer's stated limits is still the one the server chose`() {
    assertEquals(0, firstSelection(chosen = 0, dtsSupport = C.FORMAT_EXCEEDS_CAPABILITIES))
  }

  @Test
  fun `a codec without a known MIME still selects by language`() {
    val unknown = listOf(DescriptorTrack(index = 0, language = "eng", codec = "pcm_s24le"))
    assertEquals(2, firstSelection(chosen = 0, tracks = unknown))
  }

  @Test
  fun `a subtitle codec never becomes an audio MIME preference`() {
    val params = TrackSelectionParameters.Builder()
      .preferAudio(DescriptorTrack(language = "cze", codec = "subrip"))
      .build()
    assertEquals(listOf("cs"), params.preferredAudioLanguages)
    assertEquals(emptyList<String>(), params.preferredAudioMimeTypes)
  }
}
