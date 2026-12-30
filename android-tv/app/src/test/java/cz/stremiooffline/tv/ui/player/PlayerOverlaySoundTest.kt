@file:OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)

package cz.stremiooffline.tv.ui.player

import androidx.compose.foundation.background
import androidx.compose.foundation.focusable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.requestFocus
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.pressKey
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class PlayerOverlaySoundTest {
  @get:Rule val compose = createComposeRule()

  @Test
  fun `with controls hidden OK understands the sound without showing them`() {
    var understood = 0
    compose.setContent {
      val playFocus = remember { FocusRequester() }
      PlayerOverlayShell(
        position = 10.0,
        duration = 100.0,
        playing = false,
        onSeek = {},
        onTogglePause = {},
        onExit = {},
        title = "It",
        eyebrow = "Direct play",
        playFocus = playFocus,
        initiallyShown = false,
        soundLabel = "I understand this sound",
        onSound = { understood += 1 },
      ) {
        Box(Modifier.fillMaxSize().testTag("video").background(Color.Black))
      }
    }
    compose.onNodeWithTag(TAG_OVERLAY_ROOT).performKeyInput { pressKey(Key.DirectionCenter) }
    compose.waitForIdle()

    assertEquals(1, understood)
    compose.onNodeWithTag(TAG_OSD_PLAY).assertDoesNotExist()
  }

  @Test
  fun `without a sound offer hidden controls still reveal the OSD`() {
    compose.setContent {
      val playFocus = remember { FocusRequester() }
      PlayerOverlayShell(
        position = 10.0,
        duration = 100.0,
        playing = false,
        onSeek = {},
        onTogglePause = {},
        onExit = {},
        title = "It",
        eyebrow = "Direct play",
        playFocus = playFocus,
        initiallyShown = false,
      ) {
        Box(Modifier.fillMaxSize().testTag("video").background(Color.Black))
      }
    }
    compose.onNodeWithTag(TAG_OVERLAY_ROOT).performKeyInput { pressKey(Key.DirectionCenter) }
    compose.waitForIdle()

    compose.onNodeWithTag(TAG_OSD_PLAY).assertExists()
  }

  @Test
  fun `the sound is a button among the controls`() {
    var understood = 0
    compose.setContent {
      val playFocus = remember { FocusRequester() }
      PlayerOverlayShell(
        position = 10.0,
        duration = 100.0,
        playing = false,
        onSeek = {},
        onTogglePause = {},
        onExit = {},
        title = "It",
        eyebrow = "Direct play",
        playFocus = playFocus,
        soundLabel = "I understand this sound",
        onSound = { understood += 1 },
      ) {
        Box(Modifier.fillMaxSize().testTag("video").background(Color.Black))
      }
    }

    compose.onNodeWithTag(TAG_OSD_SOUND).performClick()
    compose.waitForIdle()

    assertEquals(1, understood)
  }

  @Test
  fun `Play takes the remote when the sound button goes`() {
    var label by mutableStateOf<String?>("I understand this sound")
    compose.setContent {
      val playFocus = remember { FocusRequester() }
      PlayerOverlayShell(
        position = 10.0,
        duration = 100.0,
        playing = false,
        onSeek = {},
        onTogglePause = {},
        onExit = {},
        title = "It",
        eyebrow = "Direct play",
        playFocus = playFocus,
        soundLabel = label,
        onSound = {},
      ) {
        Box(Modifier.fillMaxSize().testTag("video").background(Color.Black))
      }
    }
    compose.onNodeWithTag(TAG_OSD_SOUND).requestFocus()
    compose.onNodeWithTag(TAG_OSD_SOUND).assertIsFocused()

    label = null
    compose.waitForIdle()

    compose.onNodeWithTag(TAG_OSD_PLAY).assertIsFocused()
  }

  @Test
  fun `the notice does not go along to the next episode`() {
    var noticed by mutableIntStateOf(0)
    compose.mainClock.autoAdvance = false
    compose.setContent {
      val playFocus = remember { FocusRequester() }
      PlayerOverlayShell(
        position = 10.0,
        duration = 100.0,
        playing = false,
        onSeek = {},
        onTogglePause = {},
        onExit = {},
        title = "It",
        eyebrow = "Direct play",
        playFocus = playFocus,
        soundNoticed = noticed,
      ) {
        Box(Modifier.fillMaxSize().testTag("video").background(Color.Black))
      }
    }
    noticed = 1
    compose.mainClock.advanceTimeBy(500)
    compose.onNodeWithTag(TAG_OVERLAY_SOUND_UNDERSTOOD).assertExists()
    noticed = 0
    compose.mainClock.advanceTimeBy(500)
    compose.onNodeWithTag(TAG_OVERLAY_SOUND_UNDERSTOOD).assertDoesNotExist()
  }

  @Test
  fun `another source or skip goes before the sound offer`() {
    var skips = 0
    var understood = 0
    compose.setContent {
      val playFocus = remember { FocusRequester() }
      PlayerOverlayShell(
        position = 10.0,
        duration = 100.0,
        playing = false,
        onSeek = {},
        onTogglePause = {},
        onExit = {},
        title = "It",
        eyebrow = "Direct play",
        playFocus = playFocus,
        initiallyShown = false,
        skipLabel = "Skip intro",
        onSkip = { skips += 1 },
        soundLabel = "I understand this sound",
        onSound = { understood += 1 },
      ) {
        Box(Modifier.fillMaxSize().testTag("video").background(Color.Black))
      }
    }
    compose.onNodeWithTag(TAG_OVERLAY_ROOT).performKeyInput { pressKey(Key.DirectionCenter) }
    compose.waitForIdle()

    assertEquals(1, skips)
    assertEquals(0, understood)
    compose.onNodeWithTag(TAG_PLAYER_SKIP).assertExists()
    compose.onNodeWithTag(TAG_PLAYER_SOUND).assertDoesNotExist()
  }

  @Test
  fun `the understood note stays as long as the longest player notice`() {
    compose.setContent {
      val playFocus = remember { FocusRequester() }
      PlayerOverlayShell(
        position = 10.0,
        duration = 100.0,
        playing = false,
        onSeek = {},
        onTogglePause = {},
        onExit = {},
        title = "It",
        eyebrow = "Direct play",
        playFocus = playFocus,
        initiallyShown = false,
        soundNoticed = 1,
      ) {
        Box(Modifier.fillMaxSize().testTag("video").background(Color.Black))
      }
    }

    compose.onNodeWithTag(TAG_OVERLAY_SOUND_UNDERSTOOD).assertExists()
    compose.mainClock.advanceTimeBy(SOURCE_REPLACED_MS - 100)
    compose.waitForIdle()
    compose.onNodeWithTag(TAG_OVERLAY_SOUND_UNDERSTOOD).assertExists()
    compose.mainClock.advanceTimeBy(200)
    compose.waitForIdle()
    compose.onNodeWithTag(TAG_OVERLAY_SOUND_UNDERSTOOD).assertDoesNotExist()
  }
}
