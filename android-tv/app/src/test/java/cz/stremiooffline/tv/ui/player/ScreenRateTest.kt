package cz.stremiooffline.tv.ui.player

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ScreenRateTest {
  private val shield = listOf(
    ScreenMode(1, 3840, 2160, 59.94f), ScreenMode(2, 3840, 2160, 60f), ScreenMode(3, 3840, 2160, 50f),
    ScreenMode(4, 3840, 2160, 23.976f), ScreenMode(5, 3840, 2160, 24f), ScreenMode(6, 3840, 2160, 25f),
    ScreenMode(7, 3840, 2160, 29.97f), ScreenMode(8, 1920, 1080, 23.976f), ScreenMode(9, 1920, 1080, 60f),
  )

  private fun chosen(film: Double, now: Int, modes: List<ScreenMode> = shield) =
    screenModeFor(film, modes.first { it.id == now }, modes)?.id

  @Test fun `a cinema film gets its own rate at the size the screen has`() {
    assertEquals(4, chosen(23.976, 2))
    assertEquals(5, chosen(24.0, 1))
    assertEquals(8, chosen(23.976, 9))
  }

  @Test fun `25 pictures a second are shown at 50 so the menus stay smooth`() = assertEquals(3, chosen(25.0, 2))

  @Test fun `a screen that already shows the film evenly is left alone`() {
    assertNull(chosen(29.97, 1))
    assertNull(chosen(30.0, 2))
    assertNull(chosen(23.976, 4))
    assertNull(chosen(24.0, 1, listOf(ScreenMode(1, 3840, 2160, 120f), ScreenMode(2, 3840, 2160, 24f))))
  }

  @Test fun `the nearest rate serves a screen without the exact one`() {
    val plain = listOf(ScreenMode(1, 1920, 1080, 60f), ScreenMode(2, 1920, 1080, 24f))
    assertEquals(2, chosen(23.976, 1, plain))
    assertNull(chosen(29.97, 1, plain))
  }

  @Test fun `nothing changes when no mode is even or the rate is unknown`() {
    val single = listOf(ScreenMode(1, 1920, 1080, 60f))
    assertNull(chosen(25.0, 1, single))
    assertNull(chosen(0.0, 1))
  }
}
