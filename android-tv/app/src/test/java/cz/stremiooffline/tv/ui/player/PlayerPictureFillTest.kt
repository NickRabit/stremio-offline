@file:OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)

package cz.stremiooffline.tv.ui.player

import android.content.Context
import android.view.View
import android.view.ViewGroup
import androidx.activity.ComponentActivity
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.pressKey
import androidx.media3.ui.AspectRatioFrameLayout
import androidx.media3.ui.PlayerView
import androidx.test.core.app.ApplicationProvider
import cz.stremiooffline.tv.data.TvPreferences
import cz.stremiooffline.tv.ui.FakeTvApi
import cz.stremiooffline.tv.ui.detail.PlayTarget
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class PlayerPictureFillTest {

  @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

  private val context: Context get() = ApplicationProvider.getApplicationContext()

  @Before
  fun clearPreferences() {
    context.getSharedPreferences(TvPreferences.FILE, Context.MODE_PRIVATE).edit().clear().apply()
  }

  private fun mount(api: FakeTvApi) {
    compose.setContent {
      PlayerScreen(
        api = api,
        target = PlayTarget(key = "movie:tt1", title = "It", resume = false, sourceId = "src1"),
        onExit = {},
      )
    }
    compose.waitForIdle()
  }

  private fun press(key: Key) {
    compose.onRoot().performKeyInput { pressKey(key) }
    compose.waitForIdle()
  }

  private fun openQuality() {
    press(Key.DirectionRight)
    press(Key.DirectionRight)
    press(Key.DirectionRight)
    compose.onNodeWithTag(TAG_OSD_QUALITY).assertIsFocused().assert(SemanticsMatcher.expectValue(OsdFocused, true))
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagQualityPanel).assertExists()
  }

  private fun playerView(): PlayerView {
    fun find(view: View): PlayerView? {
      if (view is PlayerView) return view
      if (view is ViewGroup) {
        for (index in 0 until view.childCount) find(view.getChildAt(index))?.let { return it }
      }
      return null
    }
    return requireNotNull(find(compose.activity.window.decorView))
  }

  /** Lays the view out as a 1920 × 1080 screen, as the player sees it on a television. */
  private fun layOut(view: PlayerView) {
    view.measure(
      View.MeasureSpec.makeMeasureSpec(1920, View.MeasureSpec.EXACTLY),
      View.MeasureSpec.makeMeasureSpec(1080, View.MeasureSpec.EXACTLY),
    )
    view.layout(0, 0, 1920, 1080)
    // The player sizes the zoomed frame from a layout listener that posts to the main thread.
    org.robolectric.Shadows.shadowOf(android.os.Looper.getMainLooper()).idle()
    compose.waitForIdle()
  }

  private fun contentFrame(view: PlayerView): AspectRatioFrameLayout =
    view.findViewById(androidx.media3.ui.R.id.exo_content_frame)

  /** Lays the view out as a 16:9 set showing a 4:3 picture and returns the subtitles' bounds in it. */
  private fun subtitleBoundsOn43(view: PlayerView): Pair<Int, Int> {
    contentFrame(view).setAspectRatio(4f / 3f)
    view.measure(
      View.MeasureSpec.makeMeasureSpec(1920, View.MeasureSpec.EXACTLY),
      View.MeasureSpec.makeMeasureSpec(1080, View.MeasureSpec.EXACTLY),
    )
    view.layout(0, 0, 1920, 1080)
    val subtitles = requireNotNull(view.subtitleView)
    var top = subtitles.top
    var parent = subtitles.parent as View
    while (parent !== view) {
      top += parent.top
      parent = parent.parent as View
    }
    return top to top + subtitles.height
  }

  @Test
  fun `lines of a wide picture stay clear of the controls after they move to the whole screen`() {
    val view = PlayerView(context)
    val subtitles = requireNotNull(view.subtitleView)
    val fraction = subtitles.javaClass.getDeclaredField("bottomPaddingFraction").apply { isAccessible = true }
    contentFrame(view).setAspectRatio(2.4f)
    keepSubtitlesPadded(view) { null to true }
    layOut(view)
    assertTrue(subtitles.height in 799..800)

    placeSubtitles(view, fill = true)
    padSubtitles(view, null, lifted = true)
    layOut(view)

    assertEquals(1080, subtitles.height)
    val density = view.resources.displayMetrics.density
    assertEquals(subtitlePadding(null, lifted = true, screen = 1080, own = 1080, density = density), fraction.getFloat(subtitles), 0.0001f)
  }

  @Test
  fun `quality opens on the choice in use and Up reaches Fill screen`() {
    mount(FakeTvApi())

    openQuality()

    compose.onNodeWithTag(qualityRowTag("original")).assertIsFocused()
    press(Key.DirectionUp)
    compose.onNodeWithTag(TagSleepRow).assertIsFocused()
    press(Key.DirectionUp)
    compose.onNodeWithTag(TagZoomRow).assertIsFocused().assertTextContains("Off", substring = true)
    press(Key.DirectionUp)
    compose.onNodeWithTag(TagFillRow).assertIsFocused().assertTextContains("Off", substring = true)
    press(Key.DirectionUp)
    compose.onNodeWithTag(TagSpeedRow).assertIsFocused()
  }

  @Test
  fun `OK fills the picture and keeps playback running`() {
    val api = FakeTvApi()
    mount(api)
    openQuality()
    repeat(3) { press(Key.DirectionUp) }
    val view = playerView()
    val player = view.player
    assertSame(AspectRatioFrameLayout.RESIZE_MODE_FIT, view.resizeMode)
    val startedSources = api.startedSources.toList()
    val startedTimes = api.startedTimes.toList()
    val seekTimes = api.seekTimes.toList()
    val trackChanges = api.trackChanges.toList()

    press(Key.DirectionCenter)

    compose.onNodeWithTag(TagQualityPanel).assertExists()
    compose.onNodeWithTag(TagFillRow).assertIsFocused().assertTextContains("On", substring = true)
    assertTrue(TvPreferences(context).pictureFill)
    assertSame(view, playerView())
    assertSame(player, playerView().player)
    assertEquals(AspectRatioFrameLayout.RESIZE_MODE_ZOOM, playerView().resizeMode)
    // Embedded subtitles keep the screen's bounds even though the zoomed frame overflows it.
    val (top, bottom) = subtitleBoundsOn43(playerView())
    assertTrue("subtitles start at $top", top >= 0)
    assertTrue("subtitles end at $bottom", bottom <= 1080)
    assertEquals(startedSources, api.startedSources)
    assertEquals(startedTimes, api.startedTimes)
    assertEquals(seekTimes, api.seekTimes)
    assertEquals(trackChanges, api.trackChanges)
  }

  @Test
  fun `a second OK restores Fit and forgets the device choice`() {
    mount(FakeTvApi())
    openQuality()
    repeat(3) { press(Key.DirectionUp) }
    press(Key.DirectionCenter)

    press(Key.DirectionCenter)

    compose.onNodeWithTag(TagQualityPanel).assertExists()
    compose.onNodeWithTag(TagFillRow).assertIsFocused().assertTextContains("Off", substring = true)
    assertFalse(TvPreferences(context).pictureFill)
    assertEquals(AspectRatioFrameLayout.RESIZE_MODE_FIT, playerView().resizeMode)
    // Back in the frame, under the buffering spinner, as Media3 laid it out.
    val view = playerView()
    val frame = contentFrame(view)
    assertSame(frame, view.subtitleView!!.parent)
    assertEquals(frame.indexOfChild(view.subtitleView) + 1, frame.indexOfChild(frame.findViewById(androidx.media3.ui.R.id.exo_buffering)))
  }

  @Test
  fun `a stored choice fills the picture from the start`() {
    TvPreferences(context).pictureFill = true

    mount(FakeTvApi())

    assertEquals(AspectRatioFrameLayout.RESIZE_MODE_ZOOM, playerView().resizeMode)
    assertSame(playerView().overlayFrameLayout, playerView().subtitleView!!.parent)
  }

  @Test
  fun `RIGHT on Zoom enlarges the picture past the screen and keeps the subtitles on it`() {
    mount(FakeTvApi())
    openQuality()
    repeat(2) { press(Key.DirectionUp) }
    compose.onNodeWithTag(TagZoomRow).assertIsFocused()

    press(Key.DirectionRight)
    press(Key.DirectionRight)
    press(Key.DirectionRight)
    press(Key.DirectionRight)

    compose.onNodeWithTag(TagZoomRow).assertIsFocused().assertTextContains("120%", substring = true)
    assertEquals(120, TvPreferences(context).pictureZoom)
    val view = playerView()
    layOut(view)
    layOut(view)
    val frame = contentFrame(view)
    assertEquals(2304, frame.width)
    assertEquals(1296, frame.height)
    assertEquals(-192, frame.left)
    assertEquals(-108, frame.top)
    // Fit stays the mode; the frame is what grows. Subtitles leave it for the screen's own bounds.
    assertEquals(AspectRatioFrameLayout.RESIZE_MODE_FIT, view.resizeMode)
    assertSame(view.overlayFrameLayout, view.subtitleView!!.parent)
  }

  @Test
  fun `LEFT stops at off, RIGHT stops at 150 % and OK goes round to off`() {
    mount(FakeTvApi())
    openQuality()
    repeat(2) { press(Key.DirectionUp) }

    press(Key.DirectionLeft)
    compose.onNodeWithTag(TagZoomRow).assertTextContains("Off", substring = true)
    repeat(12) { press(Key.DirectionRight) }
    compose.onNodeWithTag(TagZoomRow).assertTextContains("150%", substring = true)
    assertEquals(150, TvPreferences(context).pictureZoom)

    press(Key.DirectionCenter)

    compose.onNodeWithTag(TagZoomRow).assertIsFocused().assertTextContains("Off", substring = true)
    assertEquals(100, TvPreferences(context).pictureZoom)
    val view = playerView()
    layOut(view)
    assertEquals(1920, contentFrame(view).width)
    assertSame(contentFrame(view), view.subtitleView!!.parent)
  }

  @Test
  fun `a stored zoom enlarges the picture from the start`() {
    TvPreferences(context).pictureZoom = 110

    mount(FakeTvApi())
    val view = playerView()
    layOut(view)
    layOut(view)

    assertEquals(110, view.tag)
    assertEquals(2112, contentFrame(view).width)
    assertSame(view.overlayFrameLayout, view.subtitleView!!.parent)
  }

  @Test
  fun `a stored zoom outside the steps is read back as the nearest one below`() {
    val preferences = TvPreferences(context)
    preferences.pictureZoom = 173
    assertEquals(150, preferences.pictureZoom)
    preferences.pictureZoom = 112
    assertEquals(110, preferences.pictureZoom)
    preferences.pictureZoom = 40
    assertEquals(100, preferences.pictureZoom)
  }
}
