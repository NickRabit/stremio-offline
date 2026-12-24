@file:OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)

package cz.stremiooffline.tv.ui.player

import android.content.Context
import android.provider.Settings
import androidx.activity.ComponentActivity
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.hasAnyDescendant
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.pressKey
import androidx.media3.exoplayer.ExoPlayer
import androidx.test.core.app.ApplicationProvider
import cz.stremiooffline.tv.data.TvPreferences
import cz.stremiooffline.tv.ui.FakeTvApi
import cz.stremiooffline.tv.ui.detail.PlayTarget
import java.util.Locale
import java.util.TimeZone
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * Playback speed on the TV: the row at the top of the Quality panel, the per-device memory, the
 * OSD badge, and Ends at following the speed.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class PlayerSpeedTest {

  @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

  private val context: Context get() = ApplicationProvider.getApplicationContext()
  private val zone = TimeZone.getDefault()
  /** 2026-11-07 21:07:30 UTC. */
  private val evening = 1_794_085_650_000L
  private var player: ExoPlayer? = null

  @Before
  fun setUp() {
    TimeZone.setDefault(TimeZone.getTimeZone("UTC"))
    Settings.System.putString(context.contentResolver, Settings.System.TIME_12_24, "24")
  }

  @After
  fun tearDown() {
    TimeZone.setDefault(zone)
  }

  private fun mount(api: FakeTvApi = FakeTvApi()) {
    compose.setContent {
      PlayerScreen(
        api = api,
        target = PlayTarget(key = "movie:tt1", title = "It", resume = false, sourceId = "src1"),
        onExit = {},
        createPlayer = { context, http, night -> buildExoPlayer(context, http, night).also { player = it } },
      )
    }
    compose.waitForIdle()
  }

  private fun press(key: Key) {
    compose.onRoot().performKeyInput { pressKey(key) }
    compose.waitForIdle()
  }

  /** Right from Play reaches Quality (Tracks, then Quality); Up passes Fill screen to Speed. */
  private fun openSpeedRow() {
    press(Key.DirectionRight)
    press(Key.DirectionRight)
    press(Key.DirectionRight)
    compose.onNodeWithTag(TAG_OSD_QUALITY).assertIsFocused().assert(SemanticsMatcher.expectValue(OsdFocused, true))
    press(Key.DirectionCenter)
    compose.onNodeWithTag(qualityRowTag("original")).assertIsFocused()
    repeat(4) { press(Key.DirectionUp) }
    compose.onNodeWithTag(TagSpeedRow).assertIsFocused()
  }

  private fun playerSpeed(): Float = player!!.playbackParameters.speed

  @Test
  fun `a new device plays at normal speed and the row says so`() {
    mount()

    assertEquals(1f, playerSpeed())
    openSpeedRow()
    compose.onNodeWithTag(TagSpeedRow, useUnmergedTree = false).assertTextContains("Normal")
    compose.onNodeWithText("1×").assertDoesNotExist()
  }

  @Test
  fun `RIGHT on the speed row speeds the player up and the device remembers it`() {
    mount()
    openSpeedRow()

    press(Key.DirectionRight)
    press(Key.DirectionRight)

    assertEquals(1.5f, playerSpeed())
    compose.onNodeWithTag(TagSpeedRow).assertTextContains("1.5×")
    assertEquals(1.5f, TvPreferences(context).playbackSpeed)
    // The panel stays open on the row: a speed is tried, not committed like a quality.
    compose.onNodeWithTag(TagQualityPanel).assertExists()
    compose.onNodeWithTag(TagSpeedRow).assertIsFocused()

    press(Key.DirectionLeft)
    assertEquals(1.25f, playerSpeed())
    assertEquals(1.25f, TvPreferences(context).playbackSpeed)
  }

  @Test
  fun `the remembered speed is used on the next open and the OSD shows it`() {
    TvPreferences(context).playbackSpeed = 1.25f

    mount()

    assertEquals(1.25f, playerSpeed())
    compose.onNodeWithTag(TAG_OSD_BADGES).assert(hasAnyDescendant(hasText("1.25×")))
  }

  @Test
  fun `a stored speed the player does not offer falls back to normal`() {
    TvPreferences(context).playbackSpeed = 3f

    mount()

    assertEquals(1f, playerSpeed())
  }

  @Test
  fun `RIGHT stops at 2x while OK goes round to the slowest step`() {
    TvPreferences(context).playbackSpeed = 1.75f
    mount()
    openSpeedRow()

    press(Key.DirectionRight)
    press(Key.DirectionRight)
    assertEquals(2f, playerSpeed())

    press(Key.DirectionCenter)
    assertEquals(0.5f, playerSpeed())

    press(Key.DirectionLeft)
    assertEquals(0.5f, playerSpeed())
  }

  @Test
  fun `the remote leaves the speed row downwards through Fill screen, Zoom and the sleep timer to the heights`() {
    mount()
    openSpeedRow()

    press(Key.DirectionDown)
    compose.onNodeWithTag(TagFillRow).assertIsFocused()
    press(Key.DirectionDown)
    compose.onNodeWithTag(TagZoomRow).assertIsFocused()
    press(Key.DirectionDown)
    compose.onNodeWithTag(TagSleepRow).assertIsFocused()
    press(Key.DirectionDown)

    compose.onNodeWithTag(qualityRowTag("original")).assertIsFocused()
    assertEquals(1f, playerSpeed())
  }

  @Test
  fun `a held speed explains why the player stays at normal`() {
    compose.setContent {
      PlayerQualityPanel(
        choice = cz.stremiooffline.tv.playback.QualityChoice.Original,
        onOriginal = {},
        onHeight = {},
        onForce = {},
        onClose = {},
        speed = 1.5f,
        speedHeld = true,
      )
    }

    compose.onNodeWithTag(TagSpeedRow).assertTextContains("1.5×", substring = true)
    compose.onNodeWithTag(TagSpeedRow)
      .assertTextContains("The sound goes to the amplifier unchanged, so the speed stays normal.", substring = true)
  }

  @Test
  fun `the OSD badge and Ends at follow the speed the player really runs at`() {
    compose.setContent {
      CompositionLocalProvider(LocalWallClock provides { evening }) {
        val playFocus = remember { FocusRequester() }
        PlayerOverlayShell(
          position = 100.0,
          duration = 1_000.0,
          playing = false,
          title = "It",
          eyebrow = "Direct play",
          playFocus = playFocus,
          initiallyShown = true,
          onSeek = {},
          onTogglePause = {},
          onExit = {},
          speed = 1.5f,
        ) {
          Box(Modifier.fillMaxSize().background(Color.Black))
        }
      }
    }

    // 900 s left at 1.5× is ten minutes of wall time: 21:07:30 + 10 min.
    compose.onNodeWithTag(TAG_OSD_ENDS_AT).assertTextEquals("Ends at 21:17")
    compose.onNodeWithTag(TAG_OSD_BADGES).assert(hasAnyDescendant(hasText("1.5×")))
  }

  @Test
  fun `the held speed reports itself as held`() {
    val speed = PlayerSpeed(requested = 1.5f, apply = {}, store = {})
    speed.effective = 1f
    assertTrue(speed.held)
    speed.effective = 1.5f
    assertFalse(speed.held)
  }

  @Test
  fun `the steps match the web and stop at the ends`() {
    assertEquals(listOf(0.5f, 0.75f, 1f, 1.25f, 1.5f, 1.75f, 2f), PLAYBACK_SPEEDS)
    assertEquals(1.25f, stepSpeed(1f, 1))
    assertEquals(0.75f, stepSpeed(1f, -1))
    assertEquals(2f, stepSpeed(2f, 1))
    assertEquals(0.5f, stepSpeed(0.5f, -1))
    assertEquals(1.25f, stepSpeed(3f, 1))
  }

  @Test
  fun `only the offered steps are restored`() {
    PLAYBACK_SPEEDS.forEach { assertEquals(it, parseSpeed(it)) }
    assertEquals(1f, parseSpeed(null))
    assertEquals(1f, parseSpeed(3f))
    assertEquals(1f, parseSpeed(0f))
    assertEquals(1f, parseSpeed(Float.NaN))
  }

  @Test
  fun `the speed is written the way the viewer's language writes numbers`() {
    assertEquals("1.5×", formatSpeed(1.5f, Locale.ENGLISH))
    assertEquals("1,5×", formatSpeed(1.5f, Locale.forLanguageTag("cs")))
    assertEquals("0.75×", formatSpeed(0.75f, Locale.ENGLISH))
    assertEquals("2×", formatSpeed(2f, Locale.ENGLISH))
  }

  @Test
  fun `the finish time divides what is left by the speed`() {
    assertEquals(11_000L, endsAt(1_000L, 10.0, 20.0, speed = 1f))
    assertEquals(6_000L, endsAt(1_000L, 10.0, 20.0, speed = 2f))
    assertEquals(21_000L, endsAt(1_000L, 10.0, 20.0, speed = 0.5f))
    assertEquals(11_000L, endsAt(1_000L, 10.0, 20.0, speed = 0f))
  }

  // Review finding: the speed was asked for again on every return to ready, so a passthrough
  // track flicked to the chosen speed after each seek before the sink held it at 1× again.
  @Test
  fun `a held speed is asked for again only when a new source loads`() {
    TvPreferences(context).playbackSpeed = 1.5f
    mount()
    assertEquals(1.5f, playerSpeed())

    // What the sink does for a bitstream: Media3 reports 1×.
    compose.runOnUiThread { player!!.setPlaybackSpeed(1f) }
    compose.waitForIdle()
    compose.runOnUiThread { player!!.seekTo(5_000) }
    compose.waitForIdle()
    assertEquals(1f, playerSpeed())

    compose.runOnUiThread { player!!.setMediaItem(androidx.media3.common.MediaItem.fromUri("http://localhost/next.mp4")) }
    compose.waitForIdle()
    assertEquals(1.5f, playerSpeed())
  }
}
