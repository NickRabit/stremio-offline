@file:OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)

package cz.stremiooffline.tv.ui.player

import android.content.Context
import android.os.Looper
import androidx.activity.ComponentActivity
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.isFocused
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.pressKey
import androidx.media3.common.MediaItem
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.drm.DrmSessionManagerProvider
import androidx.media3.exoplayer.source.MediaSource
import androidx.media3.exoplayer.upstream.LoadErrorHandlingPolicy
import androidx.media3.test.utils.ExoPlayerTestRunner
import androidx.media3.test.utils.FakeMediaSource
import androidx.media3.test.utils.FakeTimeline
import androidx.media3.test.utils.TestExoPlayerBuilder
import cz.stremiooffline.tv.data.NextFileDto
import cz.stremiooffline.tv.data.PlaybackDescriptorDto
import cz.stremiooffline.tv.data.SettingsResponse
import cz.stremiooffline.tv.data.ApiError
import cz.stremiooffline.tv.data.ApiFailure
import cz.stremiooffline.tv.data.SourceDto
import androidx.compose.ui.test.onAllNodesWithText
import cz.stremiooffline.tv.playback.Progress
import cz.stremiooffline.tv.ui.FakeTvApi
import cz.stremiooffline.tv.ui.detail.PlayTarget
import java.time.Duration
import kotlinx.coroutines.CompletableDeferred
import okhttp3.OkHttpClient
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class PlayerSleepTest {

  @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

  private var now = 1_000_000L

  private class FakeMedia : MediaSource.Factory {
    override fun setDrmSessionManagerProvider(provider: DrmSessionManagerProvider) = this
    override fun setLoadErrorHandlingPolicy(policy: LoadErrorHandlingPolicy) = this
    override fun getSupportedTypes(): IntArray = intArrayOf()
    override fun createMediaSource(mediaItem: MediaItem): MediaSource {
      val uri = mediaItem.localConfiguration?.uri?.toString().orEmpty()
      val durationUs = when {
        "long" in uri -> 3_600_000_000L
        "mid" in uri -> 15_000_000L
        else -> 1_000_000L
      }
      return FakeMediaSource(
        FakeTimeline(FakeTimeline.TimelineWindowDefinition(1, mediaItem, true, false, durationUs)),
        ExoPlayerTestRunner.VIDEO_FORMAT,
      )
    }
  }

  private class SeriesApi(private val nextPaths: Map<String, NextFileDto?>) : FakeTvApi() {
    override suspend fun libraryNext(sourceId: String): NextFileDto? {
      libraryNextRequests += sourceId
      return nextPaths[sourceId]
    }

    var lookupGate: CompletableDeferred<Unit>? = null
    override suspend fun librarySource(path: String): SourceDto {
      if (path.endsWith("E2.mkv") && startedSources.contains("src:$path")) lookupGate?.await()
      return super.librarySource(path)
    }
  }

  private fun series(count: Int): SeriesApi {
    val paths = (1..count).map { "Show/E$it.mkv" }
    val next = paths.zipWithNext().associate { (from, to) ->
      "src:$from" to NextFileDto(path = to, title = "Show · ${to.substringAfterLast('/').substringBeforeLast('.')}")
    }
    return SeriesApi(next).apply {
      settingsValue = SettingsResponse(stillWatching = "off")
      paths.forEachIndexed { index, path ->
        val episode = index + 1
        startAnswers["src:$path"] = PlaybackDescriptorDto(
          id = "p$episode",
          url = if (episode == count) "/e$episode-long.mp4" else "/e$episode-mid.mp4",
          duration = if (episode == count) 3600.0 else 15.0,
        )
      }
    }
  }

  private fun playUntil(timeoutMs: Long = 20_000, condition: () -> Boolean) {
    val deadline = System.currentTimeMillis() + timeoutMs
    while (!condition()) {
      check(System.currentTimeMillis() < deadline) { "Condition still not satisfied after $timeoutMs ms" }
      shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(100))
      compose.mainClock.advanceTimeBy(100)
      Thread.sleep(10)
    }
    compose.waitForIdle()
  }

  private fun there(tag: String) = compose.onAllNodes(hasTestTag(tag)).fetchSemanticsNodes().isNotEmpty()

  private var exits = 0

  private fun mount(api: FakeTvApi, path: String = "Show/E1.mkv"): ExoPlayer {
    var player: ExoPlayer? = null
    compose.setContent {
      PlayerScreen(
        api = api,
        target = PlayTarget(key = Progress.libraryKey(path), title = "Show", resume = false, path = path),
        onExit = { exits += 1 },
        createPlayer = { context: Context, _: OkHttpClient, _ ->
          TestExoPlayerBuilder(context).setMediaSourceFactory(FakeMedia()).build().also { player = it }
        },
        clock = { now },
      )
    }
    compose.waitForIdle()
    playUntil { api.startedSources.isNotEmpty() && player?.playWhenReady == true }
    return checkNotNull(player)
  }

  private fun press(key: Key) {
    compose.onNode(isFocused()).performKeyInput { pressKey(key) }
    compose.waitForIdle()
  }

  /** Opens the panel by its button and walks up from the ticked quality to the timer above it. */
  private fun openTimer() {
    compose.onNodeWithTag(TAG_OSD_PLAY).assertIsFocused()
    repeat(8) { if (!compose.onAllNodes(hasTestTag(TAG_OSD_QUALITY) and isFocused()).fetchSemanticsNodes().any()) press(Key.DirectionRight) }
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagQualityPanel).assertExists()
    press(Key.DirectionUp)
    compose.onNodeWithTag(TagSleepRow).assertIsFocused()
  }

  private fun choose(steps: Int) {
    openTimer()
    repeat(steps) { press(Key.DirectionRight) }
    compose.runOnUiThread { compose.activity.onBackPressedDispatcher.onBackPressed() }
    compose.waitForIdle()
    compose.onNodeWithTag(TagQualityPanel).assertDoesNotExist()
  }

  private fun long(): SeriesApi = series(1)

  @Test
  fun `the row steps with the arrows, goes round with OK and says when`() {
    mount(long())
    openTimer()
    val row = { compose.onNodeWithTag(TagSleepRow) }
    row().assertTextContains("Off", substring = true)
    press(Key.DirectionLeft)
    row().assertTextContains("Off", substring = true)
    press(Key.DirectionRight)
    row().assertTextContains("Pauses at", substring = true)
    repeat(9) { press(Key.DirectionRight) }
    row().assertTextContains("Closes at the end", substring = true)
    press(Key.DirectionCenter)
    row().assertTextContains("Off", substring = true)
    press(Key.DirectionCenter)
    row().assertTextContains("Pauses at", substring = true)
  }

  @Test
  fun `the film pauses at the moment the controls name, says why and goes on with Play`() {
    val player = mount(long())
    choose(1)
    compose.onNodeWithTag(TAG_OSD_SLEEP).assertTextContains("Pauses at", substring = true)

    now += 15 * 60_000 - 1
    playUntil { compose.mainClock.advanceTimeBy(2_000); true }
    assertTrue(player.playWhenReady)

    compose.runOnUiThread { compose.activity.onBackPressedDispatcher.onBackPressed() }
    compose.waitForIdle()
    compose.onNodeWithTag(TAG_OSD_PLAY).assertDoesNotExist()

    now += 1
    playUntil { !player.playWhenReady }
    compose.onNodeWithTag(TAG_OVERLAY_SLEPT).assertExists()
    compose.onNodeWithTag(TAG_OSD_SLEEP).assertDoesNotExist()
    compose.onNodeWithTag(TAG_OSD_PLAY).assertIsFocused()
    assertEquals(0, exits)

    press(Key.DirectionCenter)
    playUntil { player.playWhenReady }
    compose.onNodeWithTag(TAG_OVERLAY_SLEPT).assertDoesNotExist()
  }

  @Test
  fun `a film the viewer paused before stays quiet about the timer`() {
    val player = mount(long())
    choose(1)
    press(Key.MediaPause)
    assertFalse(player.playWhenReady)

    now += 15 * 60_000
    playUntil { !there(TAG_OSD_SLEEP) }
    assertFalse(there(TAG_OVERLAY_SLEPT))
  }

  @Test
  fun `the timer goes on into the next episode`() {
    val api = series(2)
    val player = mount(api)
    choose(1)
    playUntil { api.startedSources.size == 2 }
    player.seekTo(0)
    playUntil { player.playWhenReady }
    now += 15 * 60_000
    playUntil { !player.playWhenReady }
    compose.onNodeWithTag(TAG_OVERLAY_SLEPT).assertExists()
  }

  @Test
  fun `a next episode still on its way when the timer fires starts paused`() {
    val api = series(2)
    val gate = CompletableDeferred<Unit>()
    api.startGates["src:Show/E2.mkv"] = gate
    val player = mount(api)
    choose(1)
    playUntil { api.startedSources.size == 2 }
    now += 15 * 60_000
    playUntil { !there(TAG_OSD_SLEEP) && there(TAG_OVERLAY_SLEPT) }
    gate.complete(Unit)
    playUntil { player.duration == 3_600_000L }
    playUntil { compose.mainClock.advanceTimeBy(2_000); true }
    assertFalse(player.playWhenReady)

    press(Key.DirectionCenter)
    playUntil { player.playWhenReady }
  }

  @Test
  fun `a card counting down to the next episode goes away with the timer`() {
    val api = series(2)
    val player = mount(api)
    choose(1)
    playUntil { there(TagNextCard) }
    now += 15 * 60_000
    playUntil { !there(TagNextCard) }
    playUntil { compose.mainClock.advanceTimeBy(20_000); true }
    assertEquals(1, api.startedSources.size)
    assertTrue(exits == 1 || !player.playWhenReady)
  }

  @Test
  fun `at the end of the title the player closes instead of offering the next episode`() {
    val api = series(2)
    mount(api)
    choose(7)
    compose.onNodeWithTag(TAG_OSD_SLEEP).assertTextContains("Closes at the end")
    playUntil { assertFalse(there(TagNextCard)); exits > 0 }
    assertEquals(1, exits)
    assertEquals(1, api.startedSources.size)
  }

  @Test
  fun `a source looked up again when the timer fires comes back paused`() {
    val api = series(2)
    api.startFailures["src:Show/E2.mkv"] = ApiError(ApiFailure.NotFound, serverMessage = "Media resource expired", status = 410)
    val gate = CompletableDeferred<Unit>()
    val player = mount(api)
    choose(1)
    api.lookupGate = gate
    playUntil { compose.onAllNodesWithText("Looking for the source again…").fetchSemanticsNodes().isNotEmpty() }
    now += 15 * 60_000
    playUntil { compose.mainClock.advanceTimeBy(2_000); true }

    gate.complete(Unit)
    playUntil { api.startedSources.count { it == "src:Show/E2.mkv" } == 2 }
    playUntil { compose.mainClock.advanceTimeBy(2_000); true }
    playUntil { player.duration == 3_600_000L }
    assertFalse(player.playWhenReady)
    compose.onNodeWithTag(TAG_OVERLAY_SLEPT).assertExists()

    press(Key.MediaPlay)
    playUntil { player.playWhenReady }
    compose.onNodeWithTag(TAG_OVERLAY_SLEPT).assertDoesNotExist()
  }

  @Test
  fun `choosing the end of a title that has ended closes the player`() {
    val api = series(2)
    mount(api)
    playUntil { there(TagNextCard) }
    compose.runOnUiThread { compose.activity.onBackPressedDispatcher.onBackPressed() }
    playUntil { !there(TagNextCard) }
    playUntil { compose.mainClock.advanceTimeBy(20_000); true }
    assertEquals(0, exits)
    if (!there(TAG_OSD_PLAY)) press(Key.DirectionCenter)
    openTimer()
    repeat(7) { press(Key.DirectionRight) }
    playUntil { exits == 1 }
  }
}
