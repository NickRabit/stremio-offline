package cz.stremiooffline.tv.ui.player

import cz.stremiooffline.tv.data.AddonSubtitleDto
import cz.stremiooffline.tv.playback.ReplaySource
import cz.stremiooffline.tv.playback.SubtitleReplay
import cz.stremiooffline.tv.playback.VttCue
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Test

class SubtitleReplayHolderTest {
  private val embedded = ReplaySource.Embedded(2)
  private val first = ReplaySource.Addon(AddonSubtitleDto(subtitleId = "first", lang = "cs"))
  private val second = ReplaySource.Addon(AddonSubtitleDto(subtitleId = "second", lang = "cs"))

  @Test
  fun `a backward skip arms the source and a reached tick ends it at the skipped-from point`() {
    val holder = SubtitleReplayHolder()

    holder.onSkip(enabled = true, sourceNow = embedded, from = 100.0, to = 90.0)

    assertEquals(SubtitleReplay(100.0, reached = false), holder.replay)
    assertSame(embedded, holder.source)
    assertNull("the track waits until playback is back below the skip", holder.embeddedIndex())

    holder.onTick(90.0)
    assertEquals(SubtitleReplay(100.0, reached = true), holder.replay)
    assertSame(embedded, holder.source)
    assertEquals(2, holder.embeddedIndex())

    holder.onTick(100.0)
    assertNull(holder.replay)
    assertNull(holder.source)
    assertNull(holder.embeddedIndex())
  }

  @Test
  fun `a non-backward skip keeps everything while a disabled backward skip ends`() {
    val holder = SubtitleReplayHolder()
    holder.onSkip(enabled = true, sourceNow = first, from = 100.0, to = 90.0)
    holder.onTick(95.0)
    val replay = holder.replay

    holder.onSkip(enabled = false, sourceNow = second, from = 95.0, to = 100.0)
    assertSame(replay, holder.replay)
    assertSame(first, holder.source)

    holder.onSkip(enabled = false, sourceNow = second, from = 95.0, to = 90.0)
    assertNull(holder.replay)
    assertNull(holder.source)
  }

  @Test
  fun `a skip the playhead never followed leaves the text track off`() {
    val holder = SubtitleReplayHolder()
    holder.onSkip(enabled = true, sourceNow = embedded, from = 100.0, to = 90.0)

    // The server has not answered, or refused: playback is still where the skip started.
    holder.onTick(100.0)
    holder.onTick(101.0)

    assertEquals(SubtitleReplay(100.0, reached = false), holder.replay)
    assertNull(holder.embeddedIndex())
  }

  @Test
  fun `a chain keeps the source picked at arming`() {
    val holder = SubtitleReplayHolder()
    holder.onSkip(enabled = true, sourceNow = first, from = 100.0, to = 90.0)

    holder.onSkip(enabled = true, sourceNow = second, from = 90.0, to = 80.0)
    holder.onSkip(enabled = true, sourceNow = second, from = 80.0, to = 70.0)

    assertEquals(SubtitleReplay(100.0, reached = false), holder.replay)
    assertSame(first, holder.source)
  }

  @Test
  fun `an addon cue shows only while its replay is reached and before the end`() {
    val holder = SubtitleReplayHolder()
    val cues = listOf(VttCue(92.0, 95.0, "Replay line"))
    holder.onSkip(enabled = true, sourceNow = first, from = 100.0, to = 90.0)
    holder.onAddonCues("first|0.0|0.0", cues)

    assertNull(holder.addonCue(92.0))
    holder.onTick(92.0)
    assertEquals("Replay line", holder.addonCue(92.0))
    assertNull(holder.addonCue(96.0))

    holder.onTick(100.0)
    assertNull(holder.addonCue(92.0))
    assertEquals("first|0.0|0.0", holder.addonCuesKey())
    assertEquals(cues, holder.addonCues)
  }

  @Test
  fun `an embedded source never exposes an addon cue and an addon source never exposes an index`() {
    val embeddedHolder = SubtitleReplayHolder()
    embeddedHolder.onSkip(enabled = true, sourceNow = embedded, from = 100.0, to = 90.0)
    embeddedHolder.onAddonCues("unused", listOf(VttCue(90.0, 99.0, "Not shown")))
    embeddedHolder.onTick(92.0)
    assertNull(embeddedHolder.addonCue(92.0))
    assertEquals(2, embeddedHolder.embeddedIndex())

    val addonHolder = SubtitleReplayHolder()
    addonHolder.onSkip(enabled = true, sourceNow = first, from = 100.0, to = 90.0)
    assertNull(addonHolder.embeddedIndex())
  }

  @Test
  fun `ending keeps the cue cache`() {
    val holder = SubtitleReplayHolder()
    val cues = listOf(VttCue(92.0, 95.0, "Cached"))
    holder.onSkip(enabled = true, sourceNow = first, from = 100.0, to = 90.0)
    holder.onAddonCues("key", cues)

    holder.end()

    assertNull(holder.replay)
    assertNull(holder.source)
    assertEquals("key", holder.addonCuesKey())
    assertEquals(cues, holder.addonCues)
  }

  @Test
  fun `resetting a new session drops the cue cache`() {
    val holder = SubtitleReplayHolder()
    holder.onSkip(enabled = true, sourceNow = first, from = 100.0, to = 90.0)
    holder.onAddonCues("key", listOf(VttCue(92.0, 95.0, "Old session")))

    holder.reset()

    assertNull(holder.replay)
    assertNull(holder.source)
    assertEquals(emptyList<VttCue>(), holder.addonCues)
    assertNull(holder.addonCuesKey())
  }
}
