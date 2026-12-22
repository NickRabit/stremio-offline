@file:OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)

package cz.stremiooffline.tv.ui.player

import androidx.activity.ComponentActivity
import androidx.compose.foundation.background
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.foundation.clickable
import androidx.compose.foundation.focusable
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.Box
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.pressKey
import androidx.tv.material3.Text
import cz.stremiooffline.tv.playback.PlaybackController
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * Robolectric does not deliver `Key.Back` to a Compose view, so Back's rule (hide, then leave) is
 * covered by [PlayerKeysTest]. Everything else the OSD does is driven here through a focusable
 * "video" area, the way the hidden-OSD state gives the video the remote.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class PlayerOverlayTest {

  @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

  private var pauses = 0
  private var exits = 0
  private val seeks = mutableListOf<Double>()

  private fun keyDown(keyCode: Int, downTime: Long, eventTime: Long, repeat: Int) {
    compose.runOnUiThread {
      compose.activity.dispatchKeyEvent(
        android.view.KeyEvent(downTime, eventTime, android.view.KeyEvent.ACTION_DOWN, keyCode, repeat),
      )
    }
    compose.waitForIdle()
  }

  private fun keyUp(keyCode: Int, downTime: Long, eventTime: Long) {
    compose.runOnUiThread {
      compose.activity.dispatchKeyEvent(
        android.view.KeyEvent(downTime, eventTime, android.view.KeyEvent.ACTION_UP, keyCode, 0),
      )
    }
    compose.waitForIdle()
  }

  private fun holdKey(keyCode: Int) {
    val downTime = 1_000L
    keyDown(keyCode, downTime, downTime, repeat = 0)
    repeat(15) { index ->
      val eventTime = downTime + (index + 1) * 100L
      keyDown(keyCode, downTime, eventTime, repeat = index + 1)
    }
    keyUp(keyCode, downTime, downTime + 1_600L)
  }

  private fun mount(
    position: Double = 100.0,
    duration: Double = 1_000.0,
    playing: Boolean = false,
    initiallyShown: Boolean = true,
    showControls: Int = 0,
    seekKept: Int = 0,
    trackKept: Int = 0,
    reclaimFocus: Int = 0,
    moving: () -> Boolean = { false },
  ) {
    compose.setContent {
      val playFocus = remember { FocusRequester() }
      PlayerOverlayShell(
        position = position,
        duration = duration,
        playing = playing,
        moving = moving,
        title = "It",
        eyebrow = "Direct play",
        playFocus = playFocus,
        initiallyShown = initiallyShown,
        showControls = showControls,
        seekKept = seekKept,
        trackKept = trackKept,
        reclaimFocus = reclaimFocus,
        onSeek = { seeks += it },
        onTogglePause = { pauses++ },
        onExit = { exits++ },
      ) {
        val video = remember { FocusRequester() }
        Box(
          Modifier
            .fillMaxSize()
            .testTag("video")
            .focusRequester(video)
            .focusable()
            .background(Color.Black),
        )
        androidx.compose.runtime.LaunchedEffect(Unit) { video.requestFocus() }
      }
    }
  }

  /**
   * The same shell with content that is not focusable, the way `PlayerScreen`'s `PlayerView` is.
   * The widget takes no focus, so once the OSD is gone the overlay itself is the only target left.
   */
  private fun mountWithoutFocusableContent(
    position: Double = 100.0,
    duration: Double = 1_000.0,
    playing: Boolean = true,
  ) {
    compose.setContent {
      val playFocus = remember { FocusRequester() }
      PlayerOverlayShell(
        position = position,
        duration = duration,
        playing = playing,
        title = "It",
        eyebrow = "Direct play",
        playFocus = playFocus,
        initiallyShown = true,
        onSeek = { seeks += it },
        onTogglePause = { pauses++ },
        onExit = { exits++ },
      ) {
        Box(Modifier.fillMaxSize().testTag("video").background(Color.Black))
      }
    }
  }

  /** The OSD up on a video that cannot hold focus, so the remote sits on the Play control. */
  private fun mountWithControlsUp(position: Double = 100.0, duration: Double = 1_000.0) {
    compose.setContent {
      val playFocus = remember { FocusRequester() }
      PlayerOverlayShell(
        position = position,
        duration = duration,
        playing = true,
        title = "It",
        eyebrow = "Direct play",
        playFocus = playFocus,
        initiallyShown = true,
        onSeek = { seeks += it },
        onTogglePause = { pauses++ },
        onExit = { exits++ },
      ) {
        Box(Modifier.fillMaxSize().testTag("video").background(Color.Black))
      }
    }
  }

  // The media keys work no matter which control holds the remote, and they are still summed the
  // way the pad is when a finger stays on the button.
  @Test
  fun `a media key seeks while the controls are up`() {
    mountWithControlsUp()
    compose.onNodeWithTag(TAG_OSD_PLAY).assertIsFocused()

    compose.onRoot().performKeyInput { pressKey(Key.MediaFastForward) }
    compose.mainClock.advanceTimeBy(PlaybackController.SEEK_DEBOUNCE_MS + 100)

    assertEquals(listOf(110.0), seeks)
    compose.onNodeWithTag(TAG_OVERLAY_BUBBLE).assertExists()
  }

  @Test
  fun `a held media key sums one seek while the controls are up`() {
    mountWithControlsUp()

    holdKey(android.view.KeyEvent.KEYCODE_MEDIA_FAST_FORWARD)
    assertTrue("nothing is sent while the key keeps coming", seeks.isEmpty())

    compose.mainClock.advanceTimeBy(PlaybackController.SEEK_DEBOUNCE_MS + 100)

    assertEquals(listOf(380.0), seeks)
  }

  @Test
  fun `the seek buttons carry the ten label`() {
    mount()

    assertEquals(2, compose.onAllNodesWithText("10").fetchSemanticsNodes().size)
  }

  @Test
  fun `with controls hidden OK shows them on Play without pausing`() {
    mount(initiallyShown = false)
    compose.onNodeWithTag(TAG_OSD_SEEK_BACK).assertDoesNotExist()

    compose.onNodeWithTag("video").performKeyInput { pressKey(Key.DirectionCenter) }
    compose.waitForIdle()

    assertEquals(0, pauses)
    compose.onNodeWithTag(TAG_OSD_PLAY).assertExists().assertIsFocused()
  }

  @Test
  fun `with the controls up OK on Play pauses`() {
    mountWithControlsUp()
    compose.onNodeWithTag(TAG_OSD_PLAY).assertIsFocused()

    compose.onRoot().performKeyInput { pressKey(Key.DirectionCenter) }
    compose.waitForIdle()

    assertEquals(1, pauses)
  }

  @Test
  fun `with controls hidden a seek shows the timeline with the target time and the length`() {
    mount(position = 100.0, duration = 1_000.0, initiallyShown = false)
    compose.onNodeWithTag(TAG_SEEK_STRIP).assertDoesNotExist()

    compose.onNodeWithTag("video").performKeyInput { pressKey(Key.DirectionRight) }
    compose.mainClock.advanceTimeBy(50)

    // While the key is held the strip follows the target, not the playing position.
    compose.onNodeWithTag(TAG_SEEK_STRIP).assertIsDisplayed()
    compose.onNodeWithTag(TAG_SEEK_STRIP_POSITION, useUnmergedTree = true).assertTextEquals("01:50")
    compose.onNodeWithTag(TAG_SEEK_STRIP_DURATION, useUnmergedTree = true).assertTextEquals("16:40")
    compose.onNodeWithTag(TAG_OSD_PLAY).assertDoesNotExist()

    compose.mainClock.advanceTimeBy(PlaybackController.SEEK_DEBOUNCE_MS + 100)
    compose.onNodeWithTag(TAG_SEEK_STRIP).assertIsDisplayed()
    compose.mainClock.advanceTimeBy(SEEK_STRIP_MS + 100)
    compose.onNodeWithTag(TAG_SEEK_STRIP).assertDoesNotExist()
  }

  @Test
  fun `a seek the server still prepares keeps the timeline up and shows that it waits`() {
    var moving = false
    mount(initiallyShown = false, moving = { moving })
    compose.onNodeWithTag("video").performKeyInput { pressKey(Key.DirectionRight) }
    moving = true
    compose.mainClock.advanceTimeBy(PlaybackController.SEEK_DEBOUNCE_MS + SEEK_STRIP_MS + 5_000)
    compose.onNodeWithTag(TAG_SEEK_STRIP).assertIsDisplayed()
    compose.onNodeWithTag(TAG_OVERLAY_WAITING).assertExists()

    moving = false
    compose.mainClock.advanceTimeBy(500)
    compose.onNodeWithTag(TAG_SEEK_STRIP).assertDoesNotExist()
    compose.onNodeWithTag(TAG_OVERLAY_WAITING).assertDoesNotExist()
  }

  @Test
  fun `a film over an hour shows the timeline in hours, not a minute count`() {
    mount(position = 5_820.0, duration = 6_300.0, initiallyShown = false)

    compose.onNodeWithTag("video").performKeyInput { pressKey(Key.DirectionRight) }
    compose.mainClock.advanceTimeBy(50)

    compose.onNodeWithTag(TAG_SEEK_STRIP_POSITION, useUnmergedTree = true).assertTextEquals("1:37:10")
    compose.onNodeWithTag(TAG_SEEK_STRIP_DURATION, useUnmergedTree = true).assertTextEquals("1:45:00")
  }

  @Test
  fun `with controls hidden left and right seek and show a bubble`() {
    mount(initiallyShown = false)

    compose.onNodeWithTag("video").performKeyInput { pressKey(Key.DirectionRight) }
    compose.mainClock.advanceTimeBy(PlaybackController.SEEK_DEBOUNCE_MS + 100)
    assertEquals(listOf(110.0), seeks)
    compose.onNodeWithTag(TAG_OVERLAY_BUBBLE).assertExists()

    compose.onNodeWithTag("video").performKeyInput { pressKey(Key.DirectionLeft) }
    compose.mainClock.advanceTimeBy(PlaybackController.SEEK_DEBOUNCE_MS + 100)
    assertEquals(listOf(110.0, 90.0), seeks)
  }

  @Test
  fun `a single press seeks exactly ten seconds`() {
    mount(initiallyShown = false)

    compose.onNodeWithTag("video").performKeyInput { pressKey(Key.DirectionRight) }
    compose.mainClock.advanceTimeBy(PlaybackController.SEEK_DEBOUNCE_MS + 100)

    assertEquals(listOf(110.0), seeks)
  }

  @Test
  fun `holding right sums one seek instead of one per press`() {
    mount(position = 0.0, initiallyShown = false)

    holdKey(android.view.KeyEvent.KEYCODE_DPAD_RIGHT)
    assertTrue("nothing is sent while the key keeps coming", seeks.isEmpty())

    compose.mainClock.advanceTimeBy(PlaybackController.SEEK_DEBOUNCE_MS + 100)

    assertEquals(listOf(280.0), seeks)
    compose.onNodeWithTag(TAG_OVERLAY_BUBBLE).assertExists()
    compose.onNodeWithText("+4:40").assertExists()
  }

  @Test
  fun `five separate right taps seek fifty seconds`() {
    mount(position = 0.0, initiallyShown = false)

    repeat(5) { index ->
      val downTime = 1_000L + index * 100L
      keyDown(android.view.KeyEvent.KEYCODE_DPAD_RIGHT, downTime, downTime, repeat = 0)
      keyUp(android.view.KeyEvent.KEYCODE_DPAD_RIGHT, downTime, downTime + 1L)
    }
    assertTrue("nothing is sent while the taps keep coming", seeks.isEmpty())

    compose.mainClock.advanceTimeBy(PlaybackController.SEEK_DEBOUNCE_MS + 100)

    assertEquals(listOf(50.0), seeks)
  }

  @Test
  fun `reclaiming focus puts the remote back on the play button`() {
    val play = FocusRequester()
    val elsewhere = FocusRequester()
    var token by mutableIntStateOf(0)
    compose.setContent {
      PlayerOverlayShell(
        position = 100.0,
        duration = 1_000.0,
        playing = false,
        title = "It",
        eyebrow = "Direct play",
        playFocus = play,
        reclaimFocus = token,
        onSeek = {},
        onTogglePause = {},
        onExit = {},
      ) {
        Box(Modifier.fillMaxSize().testTag("elsewhere").focusRequester(elsewhere).focusable())
      }
    }
    compose.waitForIdle()
    elsewhere.requestFocus()
    compose.waitForIdle()

    token = 1
    compose.waitForIdle()
    compose.onNodeWithTag(TAG_OSD_PLAY).assertIsFocused()
  }

  @Test
  fun `the controls come back when the screen asks for them`() {
    mount(initiallyShown = false, showControls = 1)
    compose.waitForIdle()

    compose.onNodeWithTag(TAG_OSD_PLAY).assertExists()
  }

  @Test
  fun `a refused seek shows the message for a few seconds`() {
    mount(seekKept = 1)

    compose.onNodeWithTag(TAG_OVERLAY_SEEK_KEPT).assertExists()

    compose.mainClock.advanceTimeBy(SEEK_KEPT_MS + 100)
    compose.waitForIdle()
    compose.onNodeWithTag(TAG_OVERLAY_SEEK_KEPT).assertDoesNotExist()
  }

  @Test
  fun `a refused track change shows its message for a few seconds`() {
    mount(trackKept = 1)

    compose.onNodeWithTag(TAG_OVERLAY_TRACK_KEPT).assertExists()

    compose.mainClock.advanceTimeBy(SEEK_KEPT_MS + 100)
    compose.waitForIdle()
    compose.onNodeWithTag(TAG_OVERLAY_TRACK_KEPT).assertDoesNotExist()
  }

  @Test
  fun `the controls hide after five seconds of playback with no input`() {
    mount(playing = true)
    compose.onNodeWithTag(TAG_OSD_SEEK_BACK).assertExists()

    compose.mainClock.advanceTimeBy(CONTROLS_HIDE_MS + 100)
    compose.waitForIdle()

    assertTrue(compose.onAllNodes(hasTestTag(TAG_OSD_SEEK_BACK)).fetchSemanticsNodes().isEmpty())
  }

  // The auto-hide is playback's, not the clock's: a viewer who paused keeps the controls, so the
  // Play button they would need to resume never disappears under them.
  @Test
  fun `paused playback keeps the controls past the hide delay`() {
    mount(playing = false)
    compose.onNodeWithTag(TAG_OSD_SEEK_BACK).assertExists()

    compose.mainClock.advanceTimeBy(CONTROLS_HIDE_MS + 100)
    compose.waitForIdle()

    compose.onNodeWithTag(TAG_OSD_SEEK_BACK).assertExists()
    compose.onNodeWithTag(TAG_OSD_PLAY).assertExists()
  }

  @Test
  fun `with controls hidden back leaves the player`() {
    mount(initiallyShown = false)

    compose.onNodeWithTag("video").performKeyInput { pressKey(Key.Back) }
    compose.waitForIdle()

    assertEquals(1, exits)
  }

  // Bug 1: the shell never took focus when the OSD hid, so a non-focusable video left nothing to
  // press and the remote went dead. The overlay root has to own focus in the hidden state.
  @Test
  fun `after auto-hide OK shows the controls again on Play without pausing`() {
    mountWithoutFocusableContent()

    compose.mainClock.advanceTimeBy(CONTROLS_HIDE_MS + 100)
    compose.waitForIdle()
    compose.onRoot().performKeyInput { pressKey(Key.DirectionCenter) }
    compose.waitForIdle()

    assertEquals(0, pauses)
    compose.onNodeWithTag(TAG_OSD_PLAY).assertExists().assertIsFocused()
  }

  // Bug 1: with the OSD hidden nothing held focus, so Back was dropped instead of leaving.
  @Test
  fun `after auto-hide back leaves the player`() {
    mountWithoutFocusableContent()

    compose.mainClock.advanceTimeBy(CONTROLS_HIDE_MS + 100)
    compose.waitForIdle()
    compose.onRoot().performKeyInput { pressKey(Key.Back) }
    compose.waitForIdle()

    assertEquals(1, exits)
  }
}
