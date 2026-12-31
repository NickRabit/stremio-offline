package cz.stremiooffline.tv.ui.player

import android.content.Context
import android.os.Looper
import androidx.activity.ComponentActivity
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.media3.common.MediaItem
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
import cz.stremiooffline.tv.ui.FakeTvApi
import cz.stremiooffline.tv.ui.detail.PlayTarget
import java.time.Duration
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertFalse
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class PlayerSoundQuestionTest {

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

  private fun open(asks: Boolean) {
    val api = FakeTvApi().apply {
      settingsValue = SettingsResponse(audioLanguage = "cs", subtitleLanguage = "cs", askUnderstood = asks)
      startAnswer = PlaybackDescriptorDto(
        id = "p1",
        url = "/stream.mp4",
        duration = 1_000.0,
        audioTracks = listOf(Json.parseToJsonElement("""{"index":0,"codec":"aac","channels":2}""").jsonObject),
        audioTrack = 0,
      )
      subtitlesValue = listOf(AddonSubtitleDto(subtitleId = "sid-cs", lang = "cs", addonName = "OpenSubtitles"))
      subtitleTextValue = "WEBVTT\n\n00:00:01.000 --> 00:00:45.000\nA line"
    }
    compose.setContent {
      PlayerScreen(
        api = api,
        target = PlayTarget(key = "movie:tt1", title = "It", resume = false, sourceId = "src1", subtitleType = "movie", subtitleTarget = "tt1"),
        onExit = {},
        createPlayer = { context: Context, _: okhttp3.OkHttpClient, _: cz.stremiooffline.tv.playback.NightAudioProcessor ->
          TestExoPlayerBuilder(context).setMediaSourceFactory(FakeMedia()).build()
        },
      )
    }
    advanceUntil { api.startedSources.isNotEmpty() }
    advanceUntil { api.subtitleTextRequests.isNotEmpty() }
  }

  private fun asked() = compose.onAllNodesWithText("I understand this sound").fetchSemanticsNodes().isNotEmpty()

  @Test
  fun `an unnamed sound is asked about once somebody turned that on`() {
    open(asks = true)
    advanceUntil { asked() }
  }

  @Test
  fun `nobody is asked before`() {
    open(asks = false)
    repeat(20) {
      advance(100)
      assertFalse(asked())
    }
  }
}
