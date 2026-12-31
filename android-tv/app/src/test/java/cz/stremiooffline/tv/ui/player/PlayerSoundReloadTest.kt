@file:OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)

package cz.stremiooffline.tv.ui.player

import android.content.Context
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Looper
import androidx.activity.ComponentActivity
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.pressKey
import androidx.compose.ui.test.requestFocus
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.Player
import androidx.media3.common.util.Clock
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.drm.DrmSessionManagerProvider
import androidx.media3.exoplayer.source.MediaSource
import androidx.media3.exoplayer.upstream.LoadErrorHandlingPolicy
import androidx.media3.test.utils.ExoPlayerTestRunner
import androidx.media3.test.utils.FakeMediaSource
import androidx.media3.test.utils.FakeTimeline
import androidx.media3.test.utils.TestExoPlayerBuilder
import cz.stremiooffline.tv.data.PlaybackDescriptorDto
import cz.stremiooffline.tv.data.PlayingTracks
import cz.stremiooffline.tv.playback.NightAudioProcessor
import cz.stremiooffline.tv.ui.FakeTvApi
import cz.stremiooffline.tv.ui.detail.PlayTarget
import java.time.Duration
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import okhttp3.OkHttpClient
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.AudioDeviceInfoBuilder

/** Either sound switch builds a new player, which has to go on where and how the old one stood. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class PlayerSoundReloadTest {

  @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

  private class FakeMedia : MediaSource.Factory {
    override fun setDrmSessionManagerProvider(provider: DrmSessionManagerProvider) = this
    override fun setLoadErrorHandlingPolicy(policy: LoadErrorHandlingPolicy) = this
    override fun getSupportedTypes(): IntArray = intArrayOf()
    override fun createMediaSource(mediaItem: MediaItem): MediaSource {
      val timeline = FakeTimeline(FakeTimeline.TimelineWindowDefinition(1, mediaItem, true, false, 1_000_000_000L))
      return if (mediaItem.localConfiguration?.uri?.path == "/converted.mp4") {
        FakeMediaSource(timeline, ExoPlayerTestRunner.VIDEO_FORMAT, ExoPlayerTestRunner.AUDIO_FORMAT)
      } else FakeMediaSource(timeline, ExoPlayerTestRunner.VIDEO_FORMAT)
    }
  }

  private val players = mutableListOf<ExoPlayer>()
  private var audible = false
  private var leftAt = 0L
  private val startedAt = mutableListOf<Long>()

  /** The player's clock runs by itself, so the places are read as they are handed over. */
  private fun build(context: Context): ExoPlayer {
    players.lastOrNull()?.let { leftAt = it.currentPosition }
    startedAt.clear()
    // A self-advancing FakeClock can leave the playback thread buffering while the main looper waits.
    return TestExoPlayerBuilder(context).setClock(Clock.DEFAULT).setMediaSourceFactory(FakeMedia()).build().also { player ->
      players += player
      player.addListener(object : Player.Listener {
        override fun onEvents(player: Player, events: Player.Events) {
          audible = player.playbackState == Player.STATE_READY && player.currentTracks.isTypeSelected(C.TRACK_TYPE_AUDIO)
        }

        override fun onPositionDiscontinuity(old: Player.PositionInfo, new: Player.PositionInfo, reason: Int) {
          if (reason == Player.DISCONTINUITY_REASON_SEEK) startedAt += new.positionMs
        }
      })
    }
  }

  private fun advance(milliseconds: Long) {
    shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(milliseconds))
    compose.mainClock.advanceTimeBy(milliseconds)
    compose.waitForIdle()
  }

  private fun advanceUntil(condition: () -> Boolean) {
    repeat(50) {
      if (condition()) return
      advance(100)
    }
    check(condition()) { "Condition still not satisfied" }
  }

  private fun press(key: Key) {
    compose.onRoot().performKeyInput { pressKey(key) }
    compose.waitForIdle()
  }

  private fun mount(api: FakeTvApi) {
    compose.setContent {
      PlayerScreen(
        api = api,
        target = PlayTarget(key = "movie:tt1", title = "It", resume = false, sourceId = "src1"),
        onExit = {},
        createPlayer = { context: Context, _: OkHttpClient, _: NightAudioProcessor -> build(context) },
      )
    }
  }

  @Test
  fun `a ready picture without the expected sound asks for conversion once`() {
    val api = object : FakeTvApi() {
      override suspend fun escalatePlayback(id: String, time: Double, playing: PlayingTracks?, copy: Boolean): PlaybackDescriptorDto {
        assertEquals(false, copy)
        return super.escalatePlayback(id, time, playing, copy).copy(url = "/converted.mp4", playlist = false)
      }
    }
    api.startAnswer = PlaybackDescriptorDto(
      id = "p1", mode = "direct", url = "/stream.mp4", duration = 1_000.0,
      audioTracks = listOf(Json.parseToJsonElement("""{"index":0,"codec":"aac"}""").jsonObject),
    )
    mount(api)
    // The playback thread runs independently of the simulated Compose clock.
    compose.waitUntil(5_000) {
      shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(16))
      audible
    }
    assertEquals(1, api.escalatedTimes.size)
  }

  private fun reload(row: String?, paused: Boolean) {
    mount(FakeTvApi().apply {
      startAnswer = PlaybackDescriptorDto(id = "p1", mode = "direct", url = "/stream.mp4", duration = 1_000.0)
    })
    advanceUntil { players.single().mediaItemCount == 1 && runCatching { compose.onNodeWithTag(TAG_OSD_TRACKS).assertExists() }.isSuccess }
    compose.runOnUiThread {
      players.single().seekTo(300_000)
      if (paused) players.single().pause()
    }
    val pressedAt = players.single().currentPosition
    if (row != null) {
      compose.onNodeWithTag(TAG_OSD_TRACKS).requestFocus()
      press(Key.DirectionCenter)
      compose.onNodeWithTag(row).requestFocus()
      press(Key.DirectionCenter)
    } else {
      compose.runOnUiThread {
        val audio = shadowOf(compose.activity.getSystemService(AudioManager::class.java))
        val speaker = AudioDeviceInfoBuilder.newBuilder().setType(AudioDeviceInfo.TYPE_BUILTIN_SPEAKER).build()
        audio.addOutputDevice(speaker, true)
      }
    }

    advanceUntil { players.size == 2 && players.last().mediaItemCount == 1 }
    advance(200)
    val start = startedAt.first()
    assertTrue("pressed at $pressedAt, left at $leftAt, went on at $start", pressedAt >= 300_000 && start in pressedAt - 1..leftAt + 1)
    assertEquals(!paused, players.last().playWhenReady)
    if (row != null) compose.onNodeWithTag(row).assertIsFocused()
  }

  @Test
  fun `switching to speakers keeps the place and pause`() = reload(null, paused = true)

  @Test
  fun `boost dialogue goes on playing at the same place`() = reload(TagDialogueBoostRow, paused = false)

  @Test
  fun `even out loudness keeps the place and the pause`() = reload(TagLoudnessLevelRow, paused = true)
}
