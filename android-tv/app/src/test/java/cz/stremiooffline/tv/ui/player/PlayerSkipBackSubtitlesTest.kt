@file:OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)

package cz.stremiooffline.tv.ui.player

import android.content.Context
import android.os.Looper
import androidx.activity.ComponentActivity
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.pressKey
import androidx.media3.common.MediaItem
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.drm.DrmSessionManagerProvider
import androidx.media3.exoplayer.source.MediaSource
import androidx.media3.exoplayer.upstream.LoadErrorHandlingPolicy
import androidx.media3.test.utils.ExoPlayerTestRunner
import androidx.media3.test.utils.FakeMediaSource
import androidx.media3.test.utils.FakeTimeline
import androidx.media3.test.utils.TestExoPlayerBuilder
import cz.stremiooffline.tv.data.AddonSubtitleDto
import cz.stremiooffline.tv.data.PlaybackDescriptorDto
import cz.stremiooffline.tv.data.SettingsResponse
import cz.stremiooffline.tv.playback.PlaybackController
import cz.stremiooffline.tv.ui.FakeTvApi
import cz.stremiooffline.tv.ui.detail.PlayTarget
import java.time.Duration
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class PlayerSkipBackSubtitlesTest {

  @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

  private class FakeMedia : MediaSource.Factory {
    override fun setDrmSessionManagerProvider(provider: DrmSessionManagerProvider) = this
    override fun setLoadErrorHandlingPolicy(policy: LoadErrorHandlingPolicy) = this
    override fun getSupportedTypes(): IntArray = intArrayOf()
    override fun createMediaSource(mediaItem: MediaItem): MediaSource = FakeMediaSource(
      FakeTimeline(FakeTimeline.TimelineWindowDefinition(1, mediaItem, true, false, 1_000_000_000L)),
      ExoPlayerTestRunner.VIDEO_FORMAT,
      ExoPlayerTestRunner.AUDIO_FORMAT,
    )
  }

  private fun advance(milliseconds: Long) {
    shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(milliseconds))
    compose.mainClock.advanceTimeBy(milliseconds)
    compose.waitForIdle()
  }

  private fun advanceUntil(condition: () -> Boolean) {
    val deadline = System.currentTimeMillis() + 5_000
    while (!condition()) {
      check(System.currentTimeMillis() < deadline) { "Condition still not satisfied after 5 seconds" }
      advance(100)
      Thread.sleep(10)
    }
    compose.waitForIdle()
  }

  private fun rewindFromFiftySeconds(enabled: Boolean): FakeTvApi {
    val api = FakeTvApi().apply {
      settingsValue = SettingsResponse(audioLanguage = "cs", subtitleLanguage = "cs", skipBackSubtitles = enabled)
      subtitlesValue = listOf(AddonSubtitleDto(subtitleId = "sid-cs", lang = "cs", addonName = "OpenSubtitles"))
      subtitleTextValue = "WEBVTT\n\n00:00:35.000 --> 00:00:45.000\nReplay line"
      startAnswer = PlaybackDescriptorDto(
        id = "p1",
        url = "/stream.mp4",
        duration = 1_000.0,
        audioTracks = listOf(
          Json.parseToJsonElement("""{"index":0,"language":"cs","codec":"aac","channels":2}""").jsonObject,
        ),
        audioTrack = 0,
      )
    }
    lateinit var player: ExoPlayer
    compose.setContent {
      PlayerScreen(
        api = api,
        target = PlayTarget(
          key = "movie:tt1",
          title = "It",
          resume = false,
          sourceId = "src1",
          subtitleType = "movie",
          subtitleTarget = "tt1",
        ),
        onExit = {},
        createPlayer = { context: Context, _: okhttp3.OkHttpClient, _: cz.stremiooffline.tv.playback.NightAudioProcessor ->
          TestExoPlayerBuilder(context).setMediaSourceFactory(FakeMedia()).build().also { player = it }
        },
      )
    }
    advanceUntil { api.startedSources.isNotEmpty() }
    advanceUntil { player.playbackState == Player.STATE_READY }
    compose.waitForIdle()
    assertTrue("the addon subtitle stays offered while subtitles start Off", api.subtitleTextRequests.isEmpty())

    compose.runOnUiThread {
      player.pause()
      player.seekTo(50_000)
    }
    advance(350)
    assertTrue(player.currentPosition >= 49_000)

    compose.onRoot().performKeyInput { pressKey(Key.MediaRewind) }
    compose.mainClock.advanceTimeBy(PlaybackController.SEEK_DEBOUNCE_MS + 100)
    compose.waitForIdle()
    advanceUntil { player.currentPosition <= 40_500 }
    compose.runOnUiThread { player.pause() }
    assertTrue("rewind landed at ${player.currentPosition}", kotlin.math.abs(player.currentPosition - 40_000L) <= 500L)
    advance(350)
    return api
  }

  @Test
  fun `a rewind with subtitles off reads the matching addon subtitle`() {
    val api = rewindFromFiftySeconds(enabled = true)

    advanceUntil { api.subtitleTextRequests.any { it.first == "sid-cs" } }
    assertEquals(listOf(Triple("sid-cs", 0.0, 0.0)), api.subtitleTextRequests)
    assertEquals(listOf("cs"), api.subtitleTextLanguages)
    advanceUntil { compose.onAllNodesWithText("Replay line").fetchSemanticsNodes().isNotEmpty() }
  }

  @Test
  fun `the setting off keeps the rewind from reading or drawing a subtitle`() {
    val api = rewindFromFiftySeconds(enabled = false)

    advance(1_000)

    assertTrue(api.subtitleTextRequests.isEmpty())
    assertTrue(compose.onAllNodesWithText("Replay line").fetchSemanticsNodes().isEmpty())
  }
}
