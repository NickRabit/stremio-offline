package cz.stremiooffline.tv.playback

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class StillWatchingTest {

  @Test
  fun `the setting chooses which automatic hand-over asks`() {
    val cases = listOf(
      Triple("2", 0, false),
      Triple("2", 1, true),
      Triple("3", 1, false),
      Triple("3", 2, true),
      Triple("5", 3, false),
      Triple("5", 4, true),
      Triple("off", 10, false),
      Triple(null, 1, false),
      Triple(null, 2, true),
      Triple("bogus", 1, false),
      Triple("bogus", 2, true),
    )

    cases.forEach { (setting, autoAdvances, expected) ->
      assertEquals("$setting after $autoAdvances", expected, shouldAskStillWatching(setting, autoAdvances))
    }
  }

  @Test
  fun `the gate counts automatic hand-overs and resets on input`() {
    val gate = StillWatchingGate()

    assertFalse(gate.shouldAsk("3"))
    gate.autoAdvanced()
    assertEquals(1, gate.autoAdvances)
    assertFalse(gate.shouldAsk("3"))
    gate.autoAdvanced()
    assertEquals(2, gate.autoAdvances)
    assertTrue(gate.shouldAsk("3"))

    gate.noteInput()
    assertEquals(0, gate.autoAdvances)
    assertFalse(gate.shouldAsk("3"))
  }

  @Test
  fun `Continue plays the next title, resumes the current one, or leaves after its end`() {
    assertEquals(StillWatchingContinue.NEXT, stillWatchingContinue(hasNext = true, ended = true))
    assertEquals(StillWatchingContinue.NEXT, stillWatchingContinue(hasNext = true, ended = false))
    assertEquals(StillWatchingContinue.RESUME, stillWatchingContinue(hasNext = false, ended = false))
    assertEquals(StillWatchingContinue.LEAVE, stillWatchingContinue(hasNext = false, ended = true))
  }
}
