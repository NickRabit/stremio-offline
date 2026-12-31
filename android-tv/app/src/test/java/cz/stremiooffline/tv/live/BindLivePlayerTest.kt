package cz.stremiooffline.tv.live

import android.content.Context
import android.os.Looper
import androidx.activity.ComponentActivity
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.media3.common.MediaItem
import androidx.media3.common.util.Clock
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.drm.DrmSessionManagerProvider
import androidx.media3.exoplayer.source.MediaSource
import androidx.media3.exoplayer.upstream.LoadErrorHandlingPolicy
import androidx.media3.test.utils.ExoPlayerTestRunner
import androidx.media3.test.utils.FakeMediaSource
import androidx.media3.test.utils.FakeTimeline
import androidx.media3.test.utils.TestExoPlayerBuilder
import cz.stremiooffline.tv.data.ClientCapabilitiesDto
import cz.stremiooffline.tv.data.LiveAction
import cz.stremiooffline.tv.data.LiveApi
import cz.stremiooffline.tv.data.LiveEvent
import cz.stremiooffline.tv.data.LiveResult
import cz.stremiooffline.tv.data.LiveStateDto
import cz.stremiooffline.tv.data.NextFileDto
import cz.stremiooffline.tv.data.PlaybackDescriptorDto
import cz.stremiooffline.tv.data.StreamDto
import cz.stremiooffline.tv.data.TrackChange
import cz.stremiooffline.tv.playback.PlaybackController
import cz.stremiooffline.tv.playback.Progress
import cz.stremiooffline.tv.ui.FakeTvApi
import cz.stremiooffline.tv.ui.detail.PlayTarget
import cz.stremiooffline.tv.ui.player.PlayerScreen
import cz.stremiooffline.tv.ui.player.TAG_OSD_PLAY
import cz.stremiooffline.tv.ui.player.TAG_OVERLAY_BUBBLE
import cz.stremiooffline.tv.ui.player.TAG_SEEK_STRIP
import java.time.Duration
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.OkHttpClient
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

/** Commands of a phone against the real player screen. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class BindLivePlayerTest {
  @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

  private class FakeMedia : MediaSource.Factory {
    override fun setDrmSessionManagerProvider(provider: DrmSessionManagerProvider) = this
    override fun setLoadErrorHandlingPolicy(policy: LoadErrorHandlingPolicy) = this
    override fun getSupportedTypes(): IntArray = intArrayOf()
    override fun createMediaSource(mediaItem: MediaItem): MediaSource = FakeMediaSource(
      FakeTimeline(FakeTimeline.TimelineWindowDefinition(1, mediaItem, true, false, 3_600_000_000L)),
      ExoPlayerTestRunner.VIDEO_FORMAT,
      ExoPlayerTestRunner.AUDIO_FORMAT,
    )
  }

  private class Line : LiveApi {
    val events = Channel<LiveEvent>(Channel.UNLIMITED)
    val replies = mutableListOf<Pair<LiveResult, LiveStateDto?>>()
    override fun liveEvents(): Flow<LiveEvent> = flow {
      emit(LiveEvent.Hello)
      for (event in events) emit(event)
    }
    override suspend fun liveReply(id: String, result: LiveResult, state: LiveStateDto?) { replies += result to state }
    override suspend fun liveReport(state: LiveStateDto?) = Unit
  }

  private val scope = CoroutineScope(Job() + Dispatchers.Main.immediate)
  private val line = Line()
  private val receiver = LiveReceiver(line, scope)
  private var exits = 0
  private var commands = 0
  private lateinit var player: ExoPlayer

  @After fun close() = scope.cancel()

  private fun track(language: String, index: Int): JsonObject = buildJsonObject {
    put("index", index)
    put("language", language)
    put("codec", "aac")
    put("channels", 2)
  }

  private var seeking: CompletableDeferred<Unit>? = null

  private val api = object : FakeTvApi() {
    override suspend fun seekPlayback(id: String, time: Double): PlaybackDescriptorDto {
      seeking?.await()
      return super.seekPlayback(id, time)
    }

    override suspend fun libraryNext(sourceId: String): NextFileDto? =
      if (sourceId.endsWith("E1.mkv")) NextFileDto(path = "Show/E2.mkv", title = "Show · E2") else null

    override suspend fun trackPlayback(id: String, change: TrackChange): PlaybackDescriptorDto {
      trackChanges += change
      return startAnswer.copy(audioTrack = 1, subtitleTrack = (change as? TrackChange.Subtitle)?.index)
    }
  }.apply {
    startAnswer = PlaybackDescriptorDto(
      id = "p1", url = "/film.mp4", duration = 3600.0,
      audioTracks = listOf(track("ces", 0), track("eng", 1)), subtitleTracks = listOf(track("ces", 0)),
    )
  }

  private fun until(condition: () -> Boolean) {
    val deadline = System.currentTimeMillis() + 20_000
    while (!condition()) {
      check(System.currentTimeMillis() < deadline) { "Condition not satisfied: ${receiver.state()}" }
      shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(100))
      compose.mainClock.advanceTimeBy(100)
      Thread.sleep(5)
    }
    compose.waitForIdle()
  }

  private fun state() = compose.runOnUiThread<LiveStateDto?> { receiver.state() }

  private fun mount(startAt: Double? = null, sources: List<StreamDto> = emptyList()) {
    compose.setContent {
      CompositionLocalProvider(LocalLiveReceiver provides receiver) {
        PlayerScreen(
          api = api,
          target = PlayTarget(Progress.libraryKey("Show/E1.mkv"), "Show · E1", resume = false, path = "Show/E1.mkv", startAt = startAt),
          onExit = { exits++ },
          sources = sources,
          // The film runs on the clock of the test; its own one runs ahead on a slow machine.
          createPlayer = { context: Context, _: OkHttpClient, _ ->
            TestExoPlayerBuilder(context).setClock(Clock.DEFAULT).setMediaSourceFactory(FakeMedia()).build().also { player = it }
          },
        )
      }
    }
    scope.launch { receiver.run() }
    until { state()?.phase == "playing" && state()?.next != null }
  }

  private fun send(action: LiveAction): LiveResult {
    line.events.trySend(LiveEvent.Command("cmd-0000${++commands}", state()!!.playId, action))
    until { line.replies.size == commands }
    return line.replies.last().first
  }

  @Test
  fun `pause, resume and seeking act on the player and the answer already shows them`() {
    mount(startAt = 500.0)
    assertEquals(listOf(500.0), api.startedTimes)
    assertEquals(3600.0, state()!!.duration, 0.0)

    assertEquals(LiveResult.Accepted, send(LiveAction.Pause))
    assertFalse(player.playWhenReady)
    assertEquals("paused", line.replies.last().second?.phase)

    send(LiveAction.Seek(1000.0))
    assertEquals(1000.0, line.replies.last().second!!.position, 0.5)
    // Two quick skips add up, whatever the server has answered so far.
    send(LiveAction.Skip(10.0))
    send(LiveAction.Skip(10.0))
    assertEquals(1020.0, line.replies.last().second!!.position, 0.5)
    send(LiveAction.Skip(-600.0))
    send(LiveAction.Skip(-600.0))
    assertEquals(0.0, line.replies.last().second!!.position, 0.5)

    send(LiveAction.Resume)
    assertTrue(player.playWhenReady)
  }

  @Test
  fun `a film opened in the middle never says it stands at its beginning`() {
    mount(startAt = 500.0)
    assertEquals(500.0, state()!!.position, 1.0)
  }

  @Test
  fun `a step from the phone shows on the television like one of its own remote`() {
    mount(startAt = 500.0)
    // The controls the player opened with are gone before the phone steps in.
    until { compose.onAllNodesWithTag(TAG_SEEK_STRIP).fetchSemanticsNodes().isEmpty() && compose.onAllNodesWithTag(TAG_OSD_PLAY).fetchSemanticsNodes().isEmpty() }
    send(LiveAction.Skip(10.0))
    compose.onNodeWithTag(TAG_OVERLAY_BUBBLE).assertTextEquals("+0:10")
    compose.onNodeWithTag(TAG_SEEK_STRIP).assertExists()
    until { compose.onAllNodesWithTag(TAG_SEEK_STRIP).fetchSemanticsNodes().isEmpty() }
  }

  @Test
  fun `tracks are chosen by the ids the television gave`() {
    mount()
    send(LiveAction.Pause)
    assertEquals(listOf("0", "1"), state()!!.audio.map { it.id })
    assertEquals("0", state()!!.audioTrack)
    send(LiveAction.Audio("1"))
    until { state()?.audioTrack == "1" }
    assertEquals(LiveResult.Refused, send(LiveAction.Audio("7")))

    assertEquals(LiveResult.Accepted, send(LiveAction.Subtitle("e0")))
    until { state()?.subtitleTrack == "e0" }
    send(LiveAction.Subtitle(null))
    until { state()?.subtitleTrack == null }
    assertEquals(LiveResult.Refused, send(LiveAction.Subtitle("agone")))
  }

  @Test
  fun `a source is chosen from the television's own rows, by an id that names no address`() {
    val rows = listOf("Harbour 2160p" to "k-one", "Harbour 1080p" to null).mapIndexed { index, (name, key) ->
      StreamDto(sourceId = "secret$index", kind = "http", playable = true, name = name, addonName = "Addon", stableKey = key)
    }
    mount(startAt = 500.0, sources = rows)
    val offered = state()!!.sources
    assertEquals(setOf("Harbour 2160p", "Harbour 1080p"), offered.map { it.label }.toSet())
    assertTrue(offered.all { it.detail == "Addon" && "secret" !in it.id })
    assertEquals(LiveResult.Refused, send(LiveAction.Source("gone")))

    // A slow machine plays on for seconds between two commands.
    send(LiveAction.Pause)
    val place = state()!!.position
    assertTrue(place >= 500.0)
    val other = offered.single { it.label == "Harbour 1080p" }
    assertEquals(LiveResult.Accepted, send(LiveAction.Source(other.id)))
    until { api.startedSources.lastOrNull() == "secret1" }
    assertEquals(place, api.startedTimes.last(), 1.0)
    until { state()?.source == other.id }
  }

  @Test
  fun `next starts the next episode as a play of its own, and the last one has none`() {
    mount()
    val first = state()!!.playId
    assertEquals("Show · E2", state()!!.next)
    assertEquals(LiveResult.Accepted, send(LiveAction.Next))
    until { api.startedSources.lastOrNull() == "src:Show/E2.mkv" }
    until { state()?.title == "Show · E2" && state()?.next == null }
    assertNotEquals(first, state()!!.playId)
    assertEquals(LiveResult.Refused, send(LiveAction.Next))
  }

  @Test
  fun `the end of an episode is a pause while the next one is offered`() {
    mount()
    val first = state()!!.playId
    send(LiveAction.Pause)
    compose.runOnUiThread { player.seekTo(3_599_500); player.play() }
    until { compose.runOnUiThread<Int> { player.playbackState } == Player.STATE_ENDED }
    assertEquals("paused", state()?.phase)
    assertEquals(first, state()?.playId)
    assertEquals(LiveResult.Accepted, send(LiveAction.Resume))
    until { api.startedSources.lastOrNull() == "src:Show/E2.mkv" }
  }

  @Test
  fun `a seek the server still prepares is shown as loading at its target`() {
    api.startAnswer = api.startAnswer.copy(url = "/film.m3u8", playlist = true)
    val gate = CompletableDeferred<Unit>()
    seeking = gate
    val controller = PlaybackController(api, scope, { 0L }, ClientCapabilitiesDto())
    compose.runOnUiThread {
      player = TestExoPlayerBuilder(compose.activity).build().apply {
        setMediaSource(FakeMedia().createMediaSource(MediaItem.EMPTY))
        prepare()
        play()
      }
      controller.start("src1", "movie:tt1", "Heat", path = null, resume = false)
    }
    compose.setContent {
      CompositionLocalProvider(LocalLiveReceiver provides receiver) {
        BindLivePlayer(
          controller, player, PlayTarget("movie:tt1", "Heat", resume = false), "Heat",
          next = null, waiting = false, ended = false, onInput = {}, onSeek = {}, onNext = {}, onLeave = {},
        )
      }
    }
    scope.launch { receiver.run() }
    until { state()?.phase == "playing" }
    send(LiveAction.Seek(1000.0))
    assertEquals("buffering", line.replies.last().second?.phase)
    assertTrue(line.replies.last().second!!.moving)
    assertEquals(1000.0, line.replies.last().second!!.position, 0.5)
    gate.complete(Unit)
    until { state()?.phase == "playing" }
    compose.runOnUiThread { controller.stop(); player.release() }
  }

  @Test
  fun `stop leaves the player through its own exit`() {
    mount()
    send(LiveAction.Stop)
    assertEquals(1, exits)
    until { "p1" in api.deletedIds }
  }
}
