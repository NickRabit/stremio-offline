package cz.stremiooffline.tv.playback

import cz.stremiooffline.tv.data.AddonSubtitleDto
import cz.stremiooffline.tv.data.ClientCapabilitiesDto
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Test

class SubtitleReplayTest {
  private val capabilities = ClientCapabilitiesDto(subtitles = listOf("subrip"))

  private fun source(
    subtitle: SubtitleChoice = SubtitleChoice.Off,
    mode: PlaybackMode = PlaybackMode.Direct,
    sidecarUrl: String? = null,
    tracks: List<DescriptorTrack> = emptyList(),
    addons: List<AddonSubtitleDto> = emptyList(),
    preferred: String? = null,
    second: String? = null,
    spoken: String? = null,
    caps: ClientCapabilitiesDto = capabilities,
  ): ReplaySource? = replaySource(subtitle, mode, sidecarUrl, tracks, addons, preferred, second, spoken, caps)

  @Test
  fun `a forward skip keeps the current replay`() {
    val current = SubtitleReplay(100.0, reached = true)
    assertSame(current, replayAfterSkip(current, 70.0, 80.0))
    assertSame(current, replayAfterSkip(current, 70.0, 70.0))
  }

  @Test
  fun `a chain keeps the first until and a skip over thirty seconds ends it`() {
    val first = replayAfterSkip(null, 100.0, 90.0)
    val second = replayAfterSkip(first, 90.0, 80.0)
    val third = replayAfterSkip(second, 80.0, 70.0)

    assertEquals(SubtitleReplay(100.0, reached = false), first)
    assertEquals(SubtitleReplay(100.0, reached = false), second)
    assertEquals(SubtitleReplay(100.0, reached = false), third)
    assertNull(replayAfterSkip(third, 70.0, 60.0))
    assertNull(replayAfterSkip(null, 100.0, 69.9))
    assertEquals(SubtitleReplay(100.0, reached = false), replayAfterSkip(null, 100.0, 70.0))
  }

  @Test
  fun `a backward skip that lands at the first position ends the chain`() {
    assertNull(replayAfterSkip(SubtitleReplay(100.0, reached = false), 110.0, 100.0))
  }

  @Test
  fun `a tick reaches the replay below the skipped-from point and ends it there`() {
    val current = SubtitleReplay(100.0, reached = false)
    assertSame(current, replayAtPosition(current, 100.0))
    assertSame(current, replayAtPosition(current, 110.0))

    val reached = replayAtPosition(current, 90.0)
    assertEquals(SubtitleReplay(100.0, reached = true), reached)
    assertNotSame(current, reached)
    assertSame(reached, replayAtPosition(reached, 80.0))
    assertNull(replayAtPosition(reached, 100.0))
    assertNull(replayAtPosition(null, 90.0))
  }

  @Test
  fun `a replay shows only after reaching below its end`() {
    assertEquals(true, replayShowing(SubtitleReplay(100.0, reached = true), 90.0))
    assertEquals(false, replayShowing(SubtitleReplay(100.0, reached = true), 100.0))
    assertEquals(false, replayShowing(SubtitleReplay(100.0, reached = false), 90.0))
    assertEquals(false, replayShowing(null, 90.0))
  }

  @Test
  fun `a chosen subtitle is never a replay source`() {
    val track = DescriptorTrack(language = "cs", codec = "subrip")
    val addon = AddonSubtitleDto(subtitleId = "sid-cs", lang = "cs")

    assertNull(source(SubtitleChoice.Embedded(0), tracks = listOf(track), addons = listOf(addon), preferred = "cs"))
    assertNull(source(SubtitleChoice.Addon("sid-cs"), tracks = listOf(track), addons = listOf(addon), preferred = "cs"))
  }

  @Test
  fun `an embedded direct track beats an addon and names its list position`() {
    val track = DescriptorTrack(index = 7, language = "cs", codec = "subrip")
    val addon = AddonSubtitleDto(subtitleId = "sid-cs", lang = "cs")

    assertEquals(ReplaySource.Embedded(0), source(tracks = listOf(track), addons = listOf(addon), preferred = "cs"))
  }

  @Test
  fun `the preferred language beats the spoken language for both sources`() {
    val tracks = listOf(
      DescriptorTrack(language = "cs", codec = "subrip"),
      DescriptorTrack(language = "en", codec = "subrip"),
    )
    val addons = listOf(
      AddonSubtitleDto(subtitleId = "sid-cs", lang = "cs"),
      AddonSubtitleDto(subtitleId = "sid-en", lang = "en"),
    )

    assertEquals(ReplaySource.Embedded(1), source(tracks = tracks, addons = addons, preferred = "en", spoken = "cs"))
    assertEquals(ReplaySource.Embedded(0), source(tracks = tracks, preferred = "de", spoken = "cs"))
    assertEquals(ReplaySource.Addon(addons[1]), source(addons = addons, preferred = "en", spoken = "cs"))
    assertEquals(ReplaySource.Addon(addons[0]), source(addons = addons, preferred = "de", spoken = "cs"))
  }

  @Test
  fun `the second language replays before the spoken language`() {
    val tracks = listOf(DescriptorTrack(language = "de", codec = "subrip"))
    val addon = AddonSubtitleDto(subtitleId = "sid-de", lang = "de")

    assertEquals(
      ReplaySource.Embedded(0),
      source(tracks = tracks, preferred = "cs", second = "de", spoken = "en"),
    )
    assertEquals(
      ReplaySource.Addon(addon),
      source(addons = listOf(addon), preferred = "cs", second = "de", spoken = "en"),
    )
  }

  @Test
  fun `a forced embedded track is skipped`() {
    val forced = DescriptorTrack(language = "cs", codec = "subrip", forced = true)
    val ordinary = DescriptorTrack(language = "cs", codec = "subrip")
    val addon = AddonSubtitleDto(subtitleId = "sid-cs", lang = "cs")

    assertEquals(ReplaySource.Embedded(1), source(tracks = listOf(forced, ordinary), preferred = "cs"))
    assertEquals(ReplaySource.Addon(addon), source(tracks = listOf(forced), addons = listOf(addon), preferred = "cs"))
  }

  @Test
  fun `converted mode a sidecar or an unsupported codec has no embedded source`() {
    val direct = DescriptorTrack(language = "cs", codec = "subrip")
    val server = DescriptorTrack(language = "cs", codec = "hdmv_pgs_subtitle")

    assertNull(source(mode = PlaybackMode.Remux, tracks = listOf(direct), preferred = "cs"))
    assertNull(source(sidecarUrl = "/sidecar.vtt", tracks = listOf(direct), preferred = "cs"))
    assertNull(source(tracks = listOf(server), preferred = "cs"))
  }

  @Test
  fun `an addon language is normalized before matching`() {
    val addon = AddonSubtitleDto(subtitleId = "sid-cs", lang = "cze")
    assertEquals(ReplaySource.Addon(addon), source(addons = listOf(addon), preferred = "cs"))
  }

  @Test
  fun `blank languages and English without a request never match`() {
    val addon = AddonSubtitleDto(subtitleId = "sid-en", lang = "eng")
    val blank = AddonSubtitleDto(subtitleId = "sid-blank", lang = " ")

    assertNull(source(addons = listOf(addon), preferred = "cs", spoken = "de"))
    assertNull(source(tracks = listOf(DescriptorTrack(language = " ", codec = "subrip")), addons = listOf(blank)))
  }
}
