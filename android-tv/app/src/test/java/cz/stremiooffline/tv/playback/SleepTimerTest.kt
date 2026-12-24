package cz.stremiooffline.tv.playback

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class SleepTimerTest {
  @Test
  fun `the minutes count from now`() {
    assertEquals(Sleep.After(15, 901_000), stepSleep(null, 1, 1_000))
    assertEquals(Sleep.After(30, 1_802_000), stepSleep(Sleep.After(15, 901_000), 1, 2_000))
  }

  @Test
  fun `the choices run from off to the end of the title and stop there`() {
    val seen = generateSequence<Pair<Sleep?, Int>>(null to 0) { (sleep, count) ->
      if (count == SLEEP_LAST) null else stepSleep(sleep, 1, 0) to count + 1
    }.map { it.first }.toList()

    assertEquals(listOf(null) + SLEEP_MINUTES.map { Sleep.After(it, it * 60_000L) } + Sleep.AtEnd, seen)
    assertEquals(Sleep.AtEnd, stepSleep(Sleep.AtEnd, 1, 0))
    assertNull(stepSleep(null, -1, 0))
  }
}
