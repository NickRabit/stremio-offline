package cz.stremiooffline.tv.playback

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class OnlineTracksTest {
  private fun track(language: String?, title: String? = null, forced: Boolean = false, channels: Int = 0) =
    DescriptorTrack(language = language, title = title, forced = forced, channels = channels)

  private val audio = listOf(track("en"), track("cs"))
  private val texts = listOf(track("cs"), track("cs", forced = true), track("en"))

  private fun pick(
    subtitles: List<DescriptorTrack> = texts, preferred: String? = "cs", understood: String? = "cs", off: Boolean = false,
    first: String? = "cs", second: String? = "en", addons: List<String> = emptyList(), sounds: List<DescriptorTrack> = audio,
  ) = pickOnlineTracks(sounds, 0, subtitles, preferred, understood, off, first, second, addons)

  @Test
  fun `a film in the viewer's language shows only the forced subtitles`() {
    assertEquals(OnlineChoice(1, 1), pick())
    assertEquals(OnlineChoice(1, null), pick(subtitles = listOf(track("cs"), track("en"))))
  }

  @Test
  fun `a sound the viewer said they understand shows only the first language's forced subtitles`() {
    val said = listOf(track("en"), track("cs").copy(said = true))
    assertEquals(OnlineChoice(1, 1), pick(sounds = said, understood = null))
    assertEquals(OnlineChoice(1, null), pick(sounds = said, understood = null, subtitles = listOf(track("en"))))
  }

  @Test
  fun `sound for the blind is found again among tracks in another order`() {
    val plain = track("cs")
    val described = track("cs").copy(roles = 512)
    assertEquals(1, sameOnlineTrack(listOf(plain, described), described))
    assertEquals(0, sameOnlineTrack(listOf(described, plain), described))
  }

  @Test
  fun `without the first language the second is heard`() {
    val sounds = listOf(track("de"), track("en"))
    fun heard(second: String?) = pickOnlineTracks(sounds, 0, emptyList(), "cs", "cs", false, "cs", "en", emptyList(), second).audio
    assertEquals(listOf(1, 0, 0), listOf(heard("en"), heard("none"), heard("fr")))
  }

  @Test
  fun `a foreign film gets subtitles in the first language, then in the second`() {
    val foreign = listOf(track("en"))
    assertEquals(OnlineChoice(0, 0), pick(sounds = foreign))
    assertEquals(OnlineChoice(0, 0), pick(sounds = foreign, subtitles = listOf(track("eng"))))
    assertEquals(OnlineChoice(0, null), pick(sounds = foreign, subtitles = listOf(track("en")), second = "none"))
  }

  @Test
  fun `a language only an addon has is left to it, and subtitles turned off stay off`() {
    val foreign = listOf(track("de"))
    assertEquals(OnlineChoice(0, null), pick(sounds = foreign, subtitles = listOf(track("en")), addons = listOf("cze")))
    assertEquals(OnlineChoice(1, null), pick(off = true))
  }

  @Test
  fun `one speech in two codecs is one row, sound for the blind another`() {
    val rows = onlineRows(listOf(
      OnlineTrackGroup(1, track("cs")),
      OnlineTrackGroup(2, track("cs"), selected = true),
      OnlineTrackGroup(3, track("cs"), roles = 512),
      OnlineTrackGroup(4, track("en")),
    ))
    assertEquals(listOf(listOf(1, 2), listOf(3), listOf(4)), rows.map { row -> row.groups.map { it.position } })
    val online = OnlineTracks(audio = rows)
    assertEquals(listOf(2, 3, 4, null), (0..3).map { online.group(online.audio, it) })
  }

  @Test
  fun `a track picked by hand is found again in another order`() {
    assertEquals(1, sameOnlineTrack(listOf(track("en"), track("cze", "Stereo")), track("cs", "Surround")))
    assertEquals(2, sameOnlineTrack(listOf(track("en"), track("cs", "Stereo"), track("cs", "Surround")), track("cs", "Surround")))
    assertNull(sameOnlineTrack(listOf(track("cs")), track("cs", forced = true)))
  }
}
