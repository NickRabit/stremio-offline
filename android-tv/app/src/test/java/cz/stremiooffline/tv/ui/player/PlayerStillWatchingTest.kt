@file:OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)

package cz.stremiooffline.tv.ui.player

import android.content.Context
import android.os.Looper
import androidx.activity.ComponentActivity
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.test.assertIsFocused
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
import cz.stremiooffline.tv.data.LiveAction
import cz.stremiooffline.tv.data.LiveApi
import cz.stremiooffline.tv.data.LiveEvent
import cz.stremiooffline.tv.data.LiveResult
import cz.stremiooffline.tv.data.LiveStateDto
import cz.stremiooffline.tv.data.NextFileDto
import cz.stremiooffline.tv.data.PlaybackDescriptorDto
import cz.stremiooffline.tv.data.SettingsResponse
import cz.stremiooffline.tv.live.LiveReceiver
import cz.stremiooffline.tv.live.LocalLiveReceiver
import cz.stremiooffline.tv.playback.Progress
import cz.stremiooffline.tv.playback.STILL_WATCHING_TIMEOUT_MS
import cz.stremiooffline.tv.ui.FakeTvApi
import cz.stremiooffline.tv.ui.detail.PlayTarget
import java.time.Duration
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.launch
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
class PlayerStillWatchingTest {

  @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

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
  }

  private fun series(setting: String?, count: Int): SeriesApi {
    val paths = (1..count).map { "Show/E$it.mkv" }
    val next = paths.zipWithNext().associate { (from, to) ->
      "src:$from" to NextFileDto(path = to, title = "Show · ${to.substringAfterLast('/').substringBeforeLast('.')}")
    }
    return SeriesApi(next).apply {
      settingsValue = SettingsResponse(stillWatching = setting)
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

  private fun cardShown() = compose.onAllNodes(hasTestTag(TagNextCard)).fetchSemanticsNodes().isNotEmpty()
  private fun promptShown() = compose.onAllNodes(hasTestTag(TagStillWatching)).fetchSemanticsNodes().isNotEmpty()

  private fun mount(api: FakeTvApi, receiver: LiveReceiver? = null, onExit: () -> Unit): ExoPlayer {
    var player: ExoPlayer? = null
    val path = "Show/E1.mkv"
    compose.setContent {
      val screen = @Composable { PlayerScreen(
        api = api,
        target = PlayTarget(
          key = Progress.libraryKey(path),
          title = "Show · E1",
          resume = false,
          path = path,
        ),
        onExit = { onExit() },
        createPlayer = { context: Context, _: OkHttpClient, _ ->
          TestExoPlayerBuilder(context).setMediaSourceFactory(FakeMedia()).build().also { player = it }
        },
      ) }
      if (receiver == null) screen() else CompositionLocalProvider(LocalLiveReceiver provides receiver) { screen() }
    }
    compose.waitForIdle()
    playUntil { api.startedSources.isNotEmpty() }
    compose.runOnUiThread { compose.activity.onBackPressedDispatcher.onBackPressed() }
    compose.waitForIdle()
    compose.onNodeWithTag(TAG_OSD_PLAY).assertDoesNotExist()
    return checkNotNull(player)
  }

  private fun awaitNextStart(api: FakeTvApi, player: ExoPlayer, started: Int) {
    playUntil { api.startedSources.size == started }
    // Robolectric's ExoPlayer can stay in ENDED after a hand-over; seeking re-arms the next callback.
    player.seekTo(0)
  }

  private fun advanceToPrompt(api: FakeTvApi, player: ExoPlayer, exited: () -> Boolean) {
    playUntil { cardShown() }
    awaitNextStart(api, player, 2)
    assertEquals(false, exited())
    playUntil { promptShown() }
    assertTrue(player.playWhenReady.not())
  }

  @Test
  fun `the second automatic hand-over asks and Continue starts the next episode`() {
    val api = series("2", 3)
    var exited = false
    val player = mount(api) { exited = true }

    advanceToPrompt(api, player) { exited }
    assertEquals(listOf("src:Show/E1.mkv", "src:Show/E2.mkv"), api.startedSources)
    assertEquals(listOf("src:Show/E1.mkv", "src:Show/E2.mkv"), api.libraryNextRequests)
    assertFalse(cardShown())
    compose.onNodeWithTag(TagStillWatchingContinue).assertIsFocused()

    compose.onNodeWithTag(TagStillWatchingContinue).performKeyInput { pressKey(Key.DirectionCenter) }
    playUntil { api.startedSources.size == 3 }

    assertEquals("src:Show/E3.mkv", api.startedSources.last())
    assertFalse(exited)
  }

  @Test
  fun `a D-pad press during the next episode resets the automatic count`() {
    val api = series("2", 3)
    val player = mount(api) {}

    playUntil { cardShown() }
    awaitNextStart(api, player, 2)

    compose.onNode(isFocused()).performKeyInput { pressKey(Key.DirectionRight) }
    playUntil { cardShown() }

    assertFalse(promptShown())
    assertTrue(player.playWhenReady)
  }

  @Test
  fun `Stop leaves the player`() {
    val api = series("2", 3)
    var exits = 0
    val player = mount(api) { exits += 1 }
    advanceToPrompt(api, player) { exits > 0 }

    compose.onNodeWithTag(TagStillWatchingContinue).performKeyInput { pressKey(Key.DirectionRight) }
    compose.onNodeWithTag(TagStillWatchingStop).assertIsFocused()
    compose.onNodeWithTag(TagStillWatchingStop).performKeyInput { pressKey(Key.DirectionCenter) }

    assertEquals(1, exits)
  }

  @Test
  fun `Back hides the prompt without leaving`() {
    val api = series("2", 3)
    var exits = 0
    val player = mount(api) { exits += 1 }
    advanceToPrompt(api, player) { exits > 0 }

    compose.runOnUiThread { compose.activity.onBackPressedDispatcher.onBackPressed() }
    compose.waitForIdle()

    compose.onNodeWithTag(TagStillWatching).assertDoesNotExist()
    assertEquals(0, exits)
    assertFalse(player.playWhenReady)
  }

  @Test
  fun `a seek from the phone answers the prompt and goes on playing`() {
    val api = series("2", 3)
    val events = Channel<LiveEvent>(Channel.UNLIMITED)
    val line = object : LiveApi {
      override fun liveEvents(): Flow<LiveEvent> = flow {
        emit(LiveEvent.Hello)
        for (event in events) emit(event)
      }
      override suspend fun liveReply(id: String, result: LiveResult, state: LiveStateDto?) = Unit
      override suspend fun liveReport(state: LiveStateDto?) = Unit
    }
    val scope = CoroutineScope(Job() + Dispatchers.Main.immediate)
    try {
      val receiver = LiveReceiver(line, scope)
      var exits = 0
      val player = mount(api, receiver) { exits += 1 }
      scope.launch { receiver.run() }
      advanceToPrompt(api, player) { exits > 0 }

      val play = compose.runOnUiThread<LiveStateDto?> { receiver.state() }!!.playId
      events.trySend(LiveEvent.Command("cmd-00001", play, LiveAction.Seek(2.0)))
      playUntil { !promptShown() }

      assertTrue(player.playWhenReady)
      assertEquals(2, api.startedSources.size)
      assertEquals(0, exits)
    } finally {
      scope.cancel()
    }
  }

  @Test
  fun `the remote's play key at the end answers the prompt with the next episode`() {
    val api = series("2", 3)
    var exits = 0
    val player = mount(api) { exits += 1 }
    advanceToPrompt(api, player) { exits > 0 }

    compose.onNodeWithTag(TagStillWatchingContinue).performKeyInput { pressKey(Key.MediaPlayPause) }
    compose.waitForIdle()

    compose.onNodeWithTag(TagStillWatching).assertDoesNotExist()
    awaitNextStart(api, player, 3)
    assertTrue(player.playWhenReady)
    compose.mainClock.advanceTimeBy(STILL_WATCHING_TIMEOUT_MS + 100)
    compose.waitForIdle()
    assertEquals(0, exits)
  }

  @Test
  fun `an unanswered prompt leaves after ten minutes`() {
    val api = series("2", 3)
    var exits = 0
    val player = mount(api) { exits += 1 }
    advanceToPrompt(api, player) { exits > 0 }

    compose.mainClock.advanceTimeBy(STILL_WATCHING_TIMEOUT_MS + 100)
    compose.waitForIdle()

    assertEquals(1, exits)
  }

  @Test
  fun `off lets three automatic hand-overs finish without asking`() {
    val api = series("off", 4)
    val player = mount(api) {}

    awaitNextStart(api, player, 2)
    awaitNextStart(api, player, 3)
    playUntil { api.startedSources.size == 4 }

    assertEquals(
      listOf("src:Show/E1.mkv", "src:Show/E2.mkv", "src:Show/E3.mkv", "src:Show/E4.mkv"),
      api.startedSources,
    )
    assertFalse(promptShown())
    assertTrue(player.playWhenReady)
  }
}
