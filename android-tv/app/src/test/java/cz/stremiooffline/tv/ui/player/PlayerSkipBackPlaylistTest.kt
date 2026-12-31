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
import androidx.media3.exoplayer.drm.DrmSessionManagerProvider
import androidx.media3.exoplayer.source.MediaSource
import androidx.media3.exoplayer.upstream.LoadErrorHandlingPolicy
import androidx.media3.test.utils.ExoPlayerTestRunner
import androidx.media3.test.utils.FakeMediaSource
import androidx.media3.test.utils.FakeTimeline
import androidx.media3.test.utils.TestExoPlayerBuilder
import cz.stremiooffline.tv.data.AddonSubtitleDto
import cz.stremiooffline.tv.data.CopyDto
import cz.stremiooffline.tv.data.PlaybackDescriptorDto
import cz.stremiooffline.tv.data.SettingsResponse
import cz.stremiooffline.tv.ui.FakeTvApi
import cz.stremiooffline.tv.ui.detail.PlayTarget
import java.io.IOException
import java.time.Duration
import java.util.concurrent.CountDownLatch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import okhttp3.OkHttpClient
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

/**
 * A skip back in a session the server converts: the seek is a `/seek` round trip whose answer
 * replaces the playlist. The answer must not end the replay it was asked for, and a refused
 * seek must not leave a replay behind that a later skip is measured against.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class PlayerSkipBackPlaylistTest {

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

  private class PlaylistApi : FakeTvApi() {
    val released = CountDownLatch(1)
    /** Answers taken in order; once empty, the default answer moves the playlist to the target. */
    val answers = ArrayDeque<(Double) -> PlaybackDescriptorDto>()

    // The playlist is parked rather than fetched, the way PlayerScreenSeekTargetTest does it:
    // the position comes from the descriptor's offset, and no network can put an error up.
    override val http: OkHttpClient = OkHttpClient.Builder()
      .addInterceptor {
        released.await()
        throw IOException("test finished")
      }
      .build()

    override suspend fun seekPlayback(id: String, time: Double): PlaybackDescriptorDto {
      val answer = answers.removeFirstOrNull()
      if (answer == null) return super.seekPlayback(id, time)
      seekTimes += time
      return answer(time)
    }
  }

  private val api = PlaylistApi()

  @After
  fun releaseParkedRequests() {
    api.released.countDown()
  }

  private fun advance(milliseconds: Long) {
    shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(milliseconds))
    compose.mainClock.advanceTimeBy(milliseconds)
    compose.waitForIdle()
  }

  private fun advanceUntil(condition: () -> Boolean) {
    repeat(MAX_STEPS) {
      if (condition()) return
      advance(STEP_MS)
    }
    check(condition()) { "Condition still not satisfied after ${MAX_STEPS * STEP_MS} ms of fake time; seeks=${api.seekTimes} texts=${api.subtitleTextRequests} started=${api.startedSources}" }
  }

  private fun drawn(text: String) = compose.onAllNodesWithText(text).fetchSemanticsNodes().isNotEmpty()

  /** [vtt] is read relative to the playlist's offset, as the server answers `subtitleText`. */
  private fun startAtFifty(vtt: String) {
    api.settingsValue = SettingsResponse(audioLanguage = "cs", subtitleLanguage = "cs", skipBackSubtitles = true)
    api.subtitlesValue = listOf(AddonSubtitleDto(subtitleId = "sid-cs", lang = "cs", addonName = "OpenSubtitles"))
    api.subtitleTextValue = vtt
    api.startAnswer = PlaybackDescriptorDto(
      id = "p1",
      mode = "remux",
      url = "/stream.m3u8",
      offset = 50.0,
      duration = 1_000.0,
      playlist = true,
      copy = CopyDto(video = true, audio = true),
      audioTracks = listOf(
        Json.parseToJsonElement("""{"index":0,"language":"cs","codec":"aac","channels":2}""").jsonObject,
      ),
      audioTrack = 0,
    )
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
        createPlayer = { context: Context, _: OkHttpClient, _: cz.stremiooffline.tv.playback.NightAudioProcessor ->
          TestExoPlayerBuilder(context).setMediaSourceFactory(FakeMedia()).build()
        },
      )
    }
    advanceUntil { api.startedSources.isNotEmpty() }
    advance(1_000)
  }

  private fun press(key: Key) {
    compose.onRoot().performKeyInput { pressKey(key) }
  }

  @Test
  fun `the server's answer to a skip back keeps the replay and draws it`() {
    startAtFifty("WEBVTT\n\n00:00:00.000 --> 00:00:09.000\nReplay line")

    press(Key.MediaRewind)
    advanceUntil { api.seekTimes.isNotEmpty() }
    assertEquals(40.0, api.seekTimes.single(), 0.5)

    advanceUntil { drawn("Replay line") }
  }

  @Test
  fun `a refused skip back leaves nothing that swallows the next one`() {
    startAtFifty("WEBVTT\n\n00:00:00.000 --> 00:00:09.000\nLater line")
    api.answers += { _ ->
      PlaybackDescriptorDto(id = "p1", url = "/stream.m3u8", playlist = true, offset = 50.0, seekRestored = true)
    }

    press(Key.MediaRewind)
    advanceUntil { api.seekTimes.size == 1 }
    advance(1_000)

    // Playback moves on past the refused skip's start, then skips back to a line after it.
    press(Key.MediaFastForward)
    press(Key.MediaFastForward)
    advanceUntil { api.seekTimes.size == 2 }
    assertTrue("forward to ${api.seekTimes.last()}", api.seekTimes.last() > 65.0)
    advance(1_000)

    press(Key.MediaRewind)
    advanceUntil { api.seekTimes.size == 3 }
    assertTrue("back to ${api.seekTimes.last()}", api.seekTimes.last() in 55.0..75.0)

    advanceUntil { drawn("Later line") }
  }

  private companion object {
    const val STEP_MS = 100L
    const val MAX_STEPS = 80
  }
}
