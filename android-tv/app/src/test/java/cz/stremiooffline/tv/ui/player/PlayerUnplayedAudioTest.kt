package cz.stremiooffline.tv.ui.player

import androidx.media3.common.C
import androidx.media3.common.Format
import androidx.media3.common.MimeTypes
import androidx.media3.common.TrackGroup
import androidx.media3.common.Tracks
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class PlayerUnplayedAudioTest {

  private fun audio(mime: String, channels: Int, language: String, support: Int, selected: Boolean) = Tracks.Group(
    TrackGroup(Format.Builder().setSampleMimeType(mime).setChannelCount(channels).setLanguage(language).build()),
    false,
    intArrayOf(support),
    booleanArrayOf(selected),
  )

  private val video = Tracks.Group(
    TrackGroup(Format.Builder().setSampleMimeType(MimeTypes.VIDEO_H264).build()),
    false,
    intArrayOf(C.FORMAT_HANDLED),
    booleanArrayOf(true),
  )

  @Test
  fun `a missing expected sound needs a selected picture before recovery`() {
    assertNull(unplayedAudio(Tracks.EMPTY, expected = true))
    assertEquals("missing", unplayedAudio(Tracks(listOf(video)), expected = true))
  }

  @Test
  fun `a source whose every audio track was refused is reported with each track`() {
    val tracks = Tracks(
      listOf(
        video,
        audio(MimeTypes.AUDIO_E_AC3, 8, "cs", C.FORMAT_UNSUPPORTED_SUBTYPE, false),
        audio(MimeTypes.AUDIO_E_AC3, 8, "sk", C.FORMAT_UNSUPPORTED_SUBTYPE, false),
      ),
    )

    assertEquals("eac3 8ch cs unsupported; eac3 8ch sk unsupported", unplayedAudio(tracks))
  }

  @Test
  fun `nothing is reported while an audio track plays, could play, or the source has none`() {
    val playing = Tracks(
      listOf(
        video,
        audio(MimeTypes.AUDIO_E_AC3, 8, "cs", C.FORMAT_UNSUPPORTED_SUBTYPE, false),
        audio(MimeTypes.AUDIO_E_AC3, 6, "en", C.FORMAT_HANDLED, true),
      ),
    )

    assertNull(unplayedAudio(playing))
    val playable = Tracks(listOf(video, audio(MimeTypes.AUDIO_AC3, 6, "cs", C.FORMAT_HANDLED, false)))
    assertNull(unplayedAudio(playable))
    assertNull(unplayedAudio(Tracks(listOf(video))))
    assertNull(unplayedAudio(Tracks.EMPTY))
  }
}
