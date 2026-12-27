package cz.stremiooffline.tv.ui.player

import android.content.Context
import android.view.Display
import androidx.activity.ComponentActivity
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.test.core.app.ApplicationProvider
import cz.stremiooffline.tv.data.PlaybackDescriptorDto
import cz.stremiooffline.tv.data.PlaybackFactsDto
import cz.stremiooffline.tv.data.TvPreferences
import cz.stremiooffline.tv.ui.FakeTvApi
import cz.stremiooffline.tv.ui.detail.PlayTarget
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowDisplayManager

/** The television takes on the film's frame rate only when asked to, and gets its own back. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28, 34], qualifiers = "w960dp-h540dp-xhdpi")
class PlayerFrameRateTest {

  @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

  private var shown by mutableStateOf(true)
  private val asked get() = compose.activity.window.attributes.preferredDisplayModeId

  @Suppress("DEPRECATION")
  private fun play(enabled: Boolean, frameRate: Double?) {
    TvPreferences(ApplicationProvider.getApplicationContext<Context>()).matchFrameRate = enabled
    val now = compose.activity.windowManager.defaultDisplay.mode
    ShadowDisplayManager.setSupportedModes(
      Display.DEFAULT_DISPLAY,
      now,
      mode(FILM, now, 23.976f),
      mode(FILM + 1, now, 50f),
    )
    val api = FakeTvApi().apply {
      startAnswer = PlaybackDescriptorDto(id = "p1", url = "stream.mp4", playing = PlaybackFactsDto(frameRate = frameRate))
    }
    compose.setContent {
      if (shown) PlayerScreen(
        api = api,
        target = PlayTarget(key = "movie:tt1", title = "It", resume = false, sourceId = "src1"),
        onExit = {},
      )
    }
    compose.waitForIdle()
  }

  private fun mode(id: Int, like: Display.Mode, rate: Float): Display.Mode =
    Display.Mode::class.java.getDeclaredConstructor(Int::class.java, Int::class.java, Int::class.java, Float::class.java)
      .apply { isAccessible = true }
      .newInstance(id, like.physicalWidth, like.physicalHeight, rate)

  @Test fun `on, the film's rate is asked for and given back when the player closes`() {
    play(enabled = true, frameRate = 23.976)
    assertEquals(FILM, asked)

    shown = false
    compose.waitForIdle()
    assertEquals(0, asked)
  }

  @Test fun `off, the screen stays as it is`() {
    play(enabled = false, frameRate = 23.976)
    assertEquals(0, asked)
  }

  @Test fun `an older server that tells no rate changes nothing`() {
    play(enabled = true, frameRate = null)
    assertEquals(0, asked)
  }

  private companion object { const val FILM = 71 }
}
