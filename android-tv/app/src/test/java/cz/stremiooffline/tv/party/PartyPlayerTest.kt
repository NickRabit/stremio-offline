@file:OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)

package cz.stremiooffline.tv.party

import android.content.Context
import android.os.Looper
import android.os.SystemClock
import androidx.activity.ComponentActivity
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertIsNotFocused
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.isFocused
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.pressKey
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
import cz.stremiooffline.tv.data.IntroSegmentsDto
import cz.stremiooffline.tv.data.LibraryTitleDto
import cz.stremiooffline.tv.data.LiveTitle
import cz.stremiooffline.tv.data.LiveAction
import cz.stremiooffline.tv.data.LiveApi
import cz.stremiooffline.tv.data.LiveEvent
import cz.stremiooffline.tv.data.LiveResult
import cz.stremiooffline.tv.data.LiveStateDto
import cz.stremiooffline.tv.data.SettingsResponse
import cz.stremiooffline.tv.ui.player.TagStillWatching
import cz.stremiooffline.tv.data.LiveTitleDto
import cz.stremiooffline.tv.data.NextFileDto
import cz.stremiooffline.tv.data.PartyCodeDto
import cz.stremiooffline.tv.data.PartyCommand
import cz.stremiooffline.tv.data.PartyDeedDto
import cz.stremiooffline.tv.data.PartyDto
import cz.stremiooffline.tv.data.PartyEvent
import cz.stremiooffline.tv.data.PartyMemberDto
import cz.stremiooffline.tv.data.PartyStartedDto
import cz.stremiooffline.tv.data.PartyStatus
import cz.stremiooffline.tv.data.PartyTimelineDto
import cz.stremiooffline.tv.data.PartyTitleDto
import cz.stremiooffline.tv.data.PlaybackDescriptorDto
import cz.stremiooffline.tv.data.SegmentRangeDto
import cz.stremiooffline.tv.data.StreamDto
import cz.stremiooffline.tv.data.TvPreferences
import cz.stremiooffline.tv.live.LiveReceiver
import cz.stremiooffline.tv.live.LocalLiveReceiver
import cz.stremiooffline.tv.playback.CatalogueNext
import cz.stremiooffline.tv.playback.Progress
import cz.stremiooffline.tv.ui.FakeTvApi
import cz.stremiooffline.tv.ui.catalog.TagSourcesPanel
import cz.stremiooffline.tv.ui.detail.PlayTarget
import cz.stremiooffline.tv.ui.player.PlayerScreen
import cz.stremiooffline.tv.ui.player.TAG_OSD_NEXT
import cz.stremiooffline.tv.ui.player.TAG_OSD_PARTY
import cz.stremiooffline.tv.ui.player.TAG_OSD_PLAY
import cz.stremiooffline.tv.ui.player.TAG_OSD_SOURCES
import cz.stremiooffline.tv.ui.player.TAG_PLAYER_SKIP
import cz.stremiooffline.tv.ui.player.TagNextCard
import cz.stremiooffline.tv.ui.player.TagPartyCode
import cz.stremiooffline.tv.ui.player.TagPartyLeave
import cz.stremiooffline.tv.ui.player.TagPartyOnlyMe
import cz.stremiooffline.tv.ui.player.TagPartyPanel
import cz.stremiooffline.tv.ui.player.TagPartySays
import java.time.Duration
import kotlin.math.abs
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.launch
import okhttp3.OkHttpClient
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

/** The real player screen in a party, against a small server of its own. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class PartyPlayerTest {
  @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

  private class FakeMedia : MediaSource.Factory {
    override fun setDrmSessionManagerProvider(provider: DrmSessionManagerProvider) = this
    override fun setLoadErrorHandlingPolicy(policy: LoadErrorHandlingPolicy) = this
    override fun getSupportedTypes(): IntArray = intArrayOf()
    override fun createMediaSource(mediaItem: MediaItem): MediaSource = FakeMediaSource(
      FakeTimeline(FakeTimeline.TimelineWindowDefinition(1, mediaItem, true, false, 3_600_000_000L)),
      ExoPlayerTestRunner.VIDEO_FORMAT,
    )
  }

  private fun clock() = SystemClock.elapsedRealtime()

  /** The part of the server a television talks to; it plays the other members by [change]. */
  private inner class Server : FakeTvApi() {
    var line: Channel<PartyEvent> = Channel(Channel.UNLIMITED)
    var party = PartyDto(
      id = "p1", host = true, canControl = true, canInvite = true,
      own = PartyTitleDto(LiveTitleDto("file", path = "Show/E1.mkv"), "Show"),
      timeline = PartyTimelineDto(1, "paused", 0.0, 0),
      members = listOf(PartyMemberDto("m1", "Ben", you = true, host = true, status = "ready")),
    )
    val commands = mutableListOf<PartyCommand>()
    val statuses = mutableListOf<PartyStatus>()
    var control: Boolean? = null
    var left = 0
    private var goesOn = false
    var codes = 0

    fun change(next: PartyDto = party, state: String = next.timeline.state, position: Double = now(), revision: Int = next.timeline.revision + 1) {
      party = next.copy(timeline = PartyTimelineDto(revision, state, position, clock()), now = clock())
      line.trySend(PartyEvent.View(party))
    }

    /** Somebody comes; the server leaves the time line as it is. */
    fun joined(name: String) {
      party = party.copy(members = party.members + PartyMemberDto("m2", name, status = "ready"), now = clock())
      line.trySend(PartyEvent.View(party))
    }

    fun now() = partyPosition(party.timeline, clock())

    override fun partyEvents(id: String): Flow<PartyEvent> = flow {
      line = Channel(Channel.UNLIMITED)
      emit(PartyEvent.View(party))
      for (event in line) emit(event)
    }
    override suspend fun liveClock() = clock()
    override suspend fun partiesKnown() = Unit
    override suspend fun startParty(title: LiveTitle, source: String?, position: Double): PartyStartedDto {
      party = party.copy(own = PartyTitleDto(LiveTitleDto.of(title), "Show"), timeline = PartyTimelineDto(1, "paused", position, clock()))
      return PartyStartedDto("p1", "ABCD2345", 600)
    }
    override suspend fun partyCode(id: String): PartyCodeDto { codes++; return PartyCodeDto("WXYZ2345", 600) }
    override suspend fun commandParty(id: String, command: PartyCommand) {
      commands += command
      when (command) {
        PartyCommand.Pause -> change(state = "paused")
        PartyCommand.Resume -> change(state = "playing")
        // The real one waits for everybody at the new place, too.
        is PartyCommand.Seek -> {
          goesOn = goesOn || party.timeline.playing
          change(state = if (goesOn) "waiting" else "paused", position = command.position)
        }
        is PartyCommand.Next -> change(party.copy(own = PartyTitleDto(LiveTitleDto("file", path = "Show/E2.mkv"), "Show 2"), next = null), "playing", 0.0)
      }
    }
    override suspend fun controlParty(id: String, hostOnly: Boolean) { control = hostOnly; change(party.copy(control = if (hostOnly) "host" else "all")) }
    override suspend fun reportToParty(id: String, revision: Int, status: PartyStatus, duration: Double?, position: Double?) {
      statuses += status
      if (!goesOn || status != PartyStatus.Ready || revision != party.timeline.revision) return
      goesOn = false
      party = party.copy(timeline = party.timeline.copy(state = "playing", at = clock() + 400))
      line.trySend(PartyEvent.View(party))
    }
    override suspend fun leaveParty(id: String) { left++ }
    override suspend fun joinParty(nonce: String) = "p1"
    override suspend fun libraryNext(sourceId: String): NextFileDto? =
      if (sourceId.endsWith("E1.mkv")) NextFileDto(path = "Show/E2.mkv", title = "Show · E2") else null
  }

  private class Phone : LiveApi {
    val events = Channel<LiveEvent>(Channel.UNLIMITED)
    val replies = mutableListOf<LiveResult>()
    override fun liveEvents(): Flow<LiveEvent> = flow {
      emit(LiveEvent.Hello)
      for (event in events) emit(event)
    }
    override suspend fun liveReply(id: String, result: LiveResult, state: LiveStateDto?) { replies += result }
    override suspend fun liveReport(state: LiveStateDto?) = Unit
  }

  private val scope = CoroutineScope(Job() + Dispatchers.Main.immediate)
  private val api = Server().apply {
    startAnswer = PlaybackDescriptorDto(id = "p1", url = "/film.mp4", duration = 3600.0)
  }
  private val room = PartyRoom(api, scope, mayStart = true)
  private val phone = Phone()
  private val receiver = LiveReceiver(phone, scope, room)
  private var shown by mutableStateOf(true)
  private lateinit var player: ExoPlayer

  @After fun close() {
    scope.cancel()
    TvPreferences(compose.activity).playbackSpeed = 1f
  }

  private fun until(what: String, condition: () -> Boolean) {
    val deadline = System.currentTimeMillis() + 20_000
    while (!compose.runOnUiThread<Boolean>(condition)) {
      check(System.currentTimeMillis() < deadline) { "Never: $what; at ${place()}, party at ${api.now()} ${api.party.timeline}, ${api.commands}" }
      step(50)
    }
    compose.waitForIdle()
  }

  private fun step(ms: Long) {
    shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(ms))
    compose.mainClock.advanceTimeBy(ms)
    Thread.sleep(2)
  }

  private fun pass(ms: Long) = repeat((ms / 50).toInt()) { step(50) }
  private fun place() = compose.runOnUiThread<Double> { player.currentPosition / 1000.0 }
  /** A picture may start up to 0.4 s behind and catches up only once it has settled, by playing faster. */
  private fun getsInStep() {
    pass(3_000)
    until("in step") { player.isPlaying && abs(player.currentPosition / 1000.0 - api.now()) <= 0.3 }
  }
  private fun plays() = compose.runOnUiThread<Boolean> { player.isPlaying }
  private fun speed() = compose.runOnUiThread<Float> { player.playbackParameters.speed }
  private fun key(key: Key) { compose.onRoot().performKeyInput { pressKey(key) }; pass(100) }
  private fun there(tag: String) = compose.onAllNodes(hasTestTag(tag)).fetchSemanticsNodes().isNotEmpty()
  private fun focus(tag: String) {
    compose.onNodeWithTag(TAG_OSD_PLAY).assertIsFocused()
    repeat(12) { if (compose.onAllNodes(hasTestTag(tag) and isFocused()).fetchSemanticsNodes().isEmpty()) key(Key.DirectionRight) }
    compose.onNodeWithTag(tag).assertIsFocused()
  }

  private fun mount(startAt: Double = 500.0, next: CatalogueNext? = null, sources: List<StreamDto> = emptyList()) {
    compose.setContent {
      CompositionLocalProvider(LocalLiveReceiver provides receiver) {
        if (shown) PlayerScreen(
          api = api,
          target = PlayTarget(Progress.libraryKey("Show/E1.mkv"), "Show · E1", resume = false, path = "Show/E1.mkv", startAt = startAt,
            catalogue = next != null, named = next?.let { LiveTitle.Title("series", "tt1", 1, 1) }),
          catalogueNext = next,
          sources = sources,
          onExit = { shown = false },
          createPlayer = { context: Context, _: OkHttpClient, _ ->
            // The film runs on the same clock as the party, not on one of its own.
            TestExoPlayerBuilder(context).setClock(Clock.DEFAULT).setMediaSourceFactory(FakeMedia()).build().also { player = it }
          },
        )
      }
    }
    scope.launch { room.run() }
    // A party joined before the player holds it as soon as it is ready.
    until("plays") { player.isPlaying || (room.seated && player.playbackState == Player.STATE_READY) }
  }

  /** A party of two that this television has started. */
  private fun together(sources: List<StreamDto> = emptyList(), change: (PartyDto) -> PartyDto = { it }) {
    mount(sources = sources)
    focus(TAG_OSD_PARTY)
    key(Key.DirectionCenter)
    until("the panel is open") { room.view != null }
    until("held") { !player.playWhenReady }
    assertTrue(there(TagPartyPanel))
    compose.runOnUiThread {
      api.change(change(api.party.copy(members = api.party.members + PartyMemberDto("m2", "Ann", status = "ready"))))
    }
    pass(200)
    key(Key.Back)
    pass(300)
    assertFalse(there(TagPartyPanel))
  }

  @Test
  fun `starting pauses the film here, offers the invitation and gives the remote back to its button`() {
    mount()
    focus(TAG_OSD_PARTY)
    key(Key.DirectionCenter)
    until("held") { room.view != null && !player.playWhenReady }
    compose.onNodeWithTag(TagPartyCode).assertTextContains("ABCD 2345")
    assertEquals(0, api.codes)
    assertEquals(500.0, api.party.timeline.position, 3.0)
    key(Key.Back)
    pass(300)
    compose.onNodeWithTag(TAG_OSD_PARTY).assertIsFocused()
    until("ready is reported") { PartyStatus.Ready in api.statuses }
  }

  @Test
  fun `the panel tells two devices of one account apart`() {
    together { party -> party.copy(members = party.members.map { it.copy(name = "Ben", device = if (it.you) "Living room" else "Safari · iOS") }) }
    key(Key.DirectionCenter)
    pass(300)
    compose.onNodeWithText("Safari · iOS", substring = true, useUnmergedTree = true).assertExists()
    compose.onNodeWithText("Living room", substring = true, useUnmergedTree = true).assertExists()
  }

  @Test
  fun `the remote moves everybody and the picture follows the time line`() {
    together()
    key(Key.MediaPlayPause)
    assertEquals(listOf<PartyCommand>(PartyCommand.Resume), api.commands)
    until("runs") { player.isPlaying }
    getsInStep()

    key(Key.MediaFastForward)
    key(Key.MediaFastForward)
    until("one seek for the quick steps") { api.commands.any { it is PartyCommand.Seek } }
    getsInStep()
    assertEquals(1, api.commands.count { it is PartyCommand.Seek })

    key(Key.MediaPause)
    until("stands") { !player.playWhenReady }
    pass(1_500)
    // Closer than this a paused picture is left where it is.
    assertEquals(api.now(), place(), 0.2)
  }

  @Test
  fun `somebody who joins is noticed though the time line stays as it is`() {
    mount()
    focus(TAG_OSD_PARTY)
    key(Key.DirectionCenter)
    until("held") { room.view != null && !player.playWhenReady }
    compose.runOnUiThread { api.change(state = "playing", position = 500.0) }
    until("runs") { player.isPlaying }
    compose.runOnUiThread { api.change(state = "playing", position = place() + 2) }
    pass(7_000)
    assertEquals(1f, player.playbackParameters.speed)
    compose.runOnUiThread { api.joined("Ann") }
    until("catches up") { player.playbackParameters.speed > 1f }
  }

  @Test
  fun `the others move this television`() {
    together()
    compose.runOnUiThread { api.change(state = "playing", position = 1200.0) }
    until("runs there") { player.isPlaying && player.currentPosition > 1_200_000 }
    getsInStep()
    compose.runOnUiThread { api.change(state = "waiting", position = api.now()) ; api.party = api.party.copy(waitingFor = listOf("Ann")); api.change() }
    until("waits") { !player.playWhenReady }
    compose.onNodeWithTag(TagPartySays).assertExists()
    compose.onNodeWithText("Waiting for Ann", substring = true).assertExists()
  }

  @Test
  fun `a speed the viewer likes does not run away from the others and is back afterwards`() {
    TvPreferences(compose.activity).playbackSpeed = 1.5f
    mount()
    assertEquals(1.5f, speed())
    focus(TAG_OSD_PARTY)
    key(Key.DirectionCenter)
    until("held") { room.view != null && !player.playWhenReady }
    assertEquals(1f, speed())
    compose.runOnUiThread { api.change(state = "playing") }
    until("runs") { player.isPlaying }
    pass(8_000)
    getsInStep()
    until("the film's own speed") { player.playbackParameters.speed == 1f }
    // Down to the last row of the panel, which leaves.
    repeat(2) { key(Key.DirectionDown) }
    compose.onNodeWithTag(TagPartyLeave).assertIsFocused()
    key(Key.DirectionCenter)
    until("left") { api.left == 1 }
    pass(300)
    assertTrue(plays())
    assertEquals(1.5f, speed())
    compose.onNodeWithTag(TAG_OSD_PARTY).assertIsFocused()
  }

  @Test
  fun `where only the host controls, the pause is one's own and Play returns to the others`() {
    together { it.copy(host = false, canControl = false, control = "host") }
    compose.runOnUiThread { api.change(state = "playing", position = 700.0) }
    until("runs") { player.isPlaying && player.currentPosition > 700_000 }
    pass(2_000)
    key(Key.MediaFastForward)
    pass(1_500)
    assertEquals(emptyList<PartyCommand>(), api.commands)
    key(Key.MediaPlayPause)
    pass(4_000)
    assertFalse(plays())
    compose.onNodeWithText("Paused only for you", substring = true).assertExists()
    assertEquals(PartyStatus.Apart, api.statuses.last())
    key(Key.MediaPlayPause)
    until("is back") { player.isPlaying && abs(player.currentPosition / 1000.0 - api.now()) < 0.5 }
    getsInStep()
    assertEquals(emptyList<PartyCommand>(), api.commands)
  }

  /** Picks the version under the one that plays. */
  private fun switchSource() {
    if (!there(TAG_OSD_SOURCES)) key(Key.DirectionDown)
    repeat(12) { if (compose.onAllNodes(hasTestTag(TAG_OSD_SOURCES) and isFocused()).fetchSemanticsNodes().isEmpty()) key(Key.DirectionLeft) }
    compose.onNodeWithTag(TAG_OSD_SOURCES).assertIsFocused()
    key(Key.DirectionCenter)
    key(Key.DirectionDown)
    key(Key.DirectionCenter)
    until("the other version is asked for") { api.startedSources.lastOrNull() == "other" }
  }

  private val versions = listOf(
    StreamDto(kind = "library", playable = true, localPath = "Show/E1.mkv", name = "this one"),
    StreamDto(sourceId = "other", kind = "remote", playable = true, name = "the other"),
  )

  @Test
  fun `another version goes on with the others`() {
    api.startAnswers["other"] = PlaybackDescriptorDto(id = "p2", url = "/other.mp4", duration = 3600.0)
    together(versions)
    compose.runOnUiThread { api.change(state = "playing", position = 700.0) }
    until("runs") { player.isPlaying && player.currentPosition > 700_000 }
    compose.runOnUiThread { api.commands.clear() }
    switchSource()
    until("is back") { player.isPlaying && abs(player.currentPosition / 1000.0 - api.now()) < 0.5 }
    getsInStep()
    assertEquals(emptyList<PartyCommand>(), api.commands)
  }

  @Test
  fun `a version of another length is said over the picture and OK opens the sources`() {
    together(versions) { it.copy(host = false, canControl = true, duration = 3560.0) }
    compose.runOnUiThread { api.change(state = "playing", position = 700.0) }
    until("runs") { player.isPlaying && player.currentPosition > 700_000 }
    until("said") { there(TAG_PLAYER_SKIP) }
    compose.onNodeWithText("not as long as the host", substring = true).assertExists()
    compose.onNodeWithTag(TAG_PLAYER_SKIP).assertTextContains("Choose another source")
    until("the controls are gone") { !there(TAG_OSD_PLAY) }
    compose.runOnUiThread { api.commands.clear() }
    key(Key.DirectionCenter)
    assertTrue(there(TagSourcesPanel))
    assertEquals(emptyList<PartyCommand>(), api.commands)
  }

  @Test
  fun `a few seconds and the host's own version are not worth a word`() {
    together(versions) { it.copy(host = false, duration = 3597.0) }
    pass(4_000)
    assertFalse(there(TAG_PLAYER_SKIP))
    compose.runOnUiThread { api.change(api.party.copy(host = true, duration = 3000.0)) }
    pass(4_000)
    assertFalse(there(TAG_PLAYER_SKIP))
  }

  @Test
  fun `another version stays paused where the viewer paused only for themselves`() {
    api.startAnswers["other"] = PlaybackDescriptorDto(id = "p2", url = "/other.mp4", duration = 3600.0)
    together(versions) { it.copy(host = false, canControl = false, control = "host") }
    compose.runOnUiThread { api.change(state = "playing", position = 700.0) }
    until("runs") { player.isPlaying && player.currentPosition > 700_000 }
    key(Key.MediaPlayPause)
    pass(500)
    val at = place()
    switchSource()
    pass(4_000)
    assertFalse(plays())
    assertEquals(at, place(), 0.5)
    key(Key.MediaPlayPause)
    until("is back") { player.isPlaying && abs(player.currentPosition / 1000.0 - api.now()) < 0.5 }
  }

  @Test
  fun `the next episode starts for everybody and this player goes on to it by itself`() {
    together { it.copy(next = "Show · E2") }
    compose.runOnUiThread { api.change(state = "playing") }
    until("runs") { player.isPlaying }
    until("next is known") { room.view?.next != null }
    until("the controls are gone") { !there(TAG_OSD_PLAY) }
    key(Key.DirectionUp)
    pass(300)
    focus(TAG_OSD_NEXT)
    key(Key.DirectionCenter)
    until("the next one starts") { api.startedSources.lastOrNull() == "src:Show/E2.mkv" }
    assertEquals(1, api.commands.count { it is PartyCommand.Next })
    until("it plays") { player.isPlaying && !room.advancing }
    pass(3_000)
    assertEquals(api.now(), place(), 0.5)
    assertTrue(shown)
    assertEquals(0, api.left)
  }

  private val ann = "Ann"
  private fun seek(revision: Int, position: Double, by: String) {
    val seq = (api.party.last?.seq ?: 0) + 1
    api.change(api.party.copy(last = PartyDeedDto(seq, by, "seek")), position = position, revision = revision)
  }

  @Test
  fun `a newer move of somebody else is not undone by a step made just before it`() {
    together()
    compose.runOnUiThread { api.commands.clear() }
    key(Key.MediaFastForward)
    compose.runOnUiThread { seek(api.party.timeline.revision + 1, 1_500.0, ann) }
    pass(1_500)
    assertEquals(emptyList<PartyCommand>(), api.commands)
    until("is there") { abs(player.currentPosition / 1000.0 - 1_500) < 0.3 }
    key(Key.MediaFastForward)
    pass(1_500)
    assertEquals(1, api.commands.count { it is PartyCommand.Seek })
  }

  @Test
  fun `a report that got lost or was overtaken is sent again`() {
    together()
    until("ready is reported") { api.statuses.lastOrNull() == PartyStatus.Ready }
    pass(2_500)
    compose.runOnUiThread {
      api.statuses.clear()
      api.party = api.party.copy(members = api.party.members.map { it.copy(status = "loading") })
      api.line.trySend(PartyEvent.View(api.party))
    }
    until("said again") { PartyStatus.Ready in api.statuses }
  }

  @Test
  fun `leaving while the picture only waits for the others plays on`() {
    together()
    compose.runOnUiThread { api.change(state = "waiting") }
    pass(500)
    assertFalse(plays())
    compose.runOnUiThread { room.leave() }
    until("plays on") { player.isPlaying }
  }

  @Test
  fun `leaving a paused party leaves the picture paused`() {
    together()
    compose.runOnUiThread { room.leave() }
    pass(2_000)
    assertFalse(plays())
  }

  @Test
  fun `a seek from the phone answers Still watching for everybody`() {
    api.settingsValue = SettingsResponse(stillWatching = "2")
    together { it.copy(next = "Show · E2") }
    scope.launch { receiver.run() }
    compose.runOnUiThread { api.change(state = "playing", position = 3_598.0) }
    until("the next one follows by itself") { api.startedSources.lastOrNull() == "src:Show/E2.mkv" && player.isPlaying && !room.advancing }
    compose.runOnUiThread { api.change(api.party.copy(next = "Show · E3"), state = "playing", position = 3_598.0) }
    until("asked") { there(TagStillWatching) }
    until("paused for all") { api.party.timeline.paused }
    phone.events.trySend(LiveEvent.Command("cmd-00001", receiver.state()!!.playId, LiveAction.Seek(1_000.0)))
    until("accepted") { phone.replies == listOf(LiveResult.Accepted) }
    until("goes on there") { player.isPlaying && abs(player.currentPosition / 1000.0 - api.now()) < 0.5 && api.now() < 1_100 }
    assertFalse(there(TagStillWatching))
  }

  @Test
  fun `an offer the host takes away gives the remote back`() {
    together { it.copy(host = false, next = "Show 2") }
    compose.runOnUiThread { api.change(state = "playing", position = 3_598.0) }
    until("offered") { there(TagNextCard) }
    compose.runOnUiThread { api.change(api.party.copy(canControl = false, control = "host"), state = "paused", position = 3_000.0) }
    until("gone") { !there(TagNextCard) }
    pass(500)
    key(Key.DirectionDown)
    pass(300)
    compose.onNodeWithTag(TAG_OSD_PLAY).assertIsFocused()
  }

  @Test
  fun `the end counts down only on the host's television`() {
    together { it.copy(host = false, next = "Show · E2") }
    compose.runOnUiThread { api.change(state = "playing", position = 3_597.0) }
    until("the offer is up") { there(TagNextCard) }
    pass(8_000)
    assertEquals(emptyList<PartyCommand>(), api.commands)
    assertTrue(there(TagNextCard))
    compose.runOnUiThread { api.change(api.party.copy(host = true)) }
    until("counted down") { api.commands.any { it is PartyCommand.Next } }
  }

  @Test
  fun `a member that may not control waits at the end instead of leaving`() {
    together { it.copy(host = false, canControl = false, control = "host", next = "Show · E2") }
    compose.runOnUiThread { api.change(state = "playing", position = 3_598.0) }
    pass(6_000)
    assertTrue(shown)
    assertFalse(there(TagNextCard))
    // The last one is over for everybody.
    compose.runOnUiThread { api.change(api.party.copy(next = null)) }
    until("the detail is back") { !shown && api.left == 1 }
  }

  @Test
  fun `the host keeps the control for themselves from the panel`() {
    together()
    key(Key.DirectionCenter)
    pass(300)
    assertTrue(there(TagPartyPanel))
    compose.onNodeWithTag(TagPartyLeave).assertIsNotFocused()
    key(Key.DirectionDown)
    compose.onNodeWithTag(TagPartyOnlyMe).assertIsFocused()
    key(Key.DirectionCenter)
    assertEquals(true, api.control)
  }

  @Test
  fun `leaving the player leaves the party`() {
    together()
    key(Key.MediaPlayPause)
    until("runs") { player.isPlaying }
    until("the controls are gone") { !there(TAG_OSD_PLAY) }
    key(Key.Back)
    until("left") { !shown && api.left == 1 }
  }

  @Test
  fun `leaving while the next episode is on its way leaves the party, too`() {
    val asked = mutableListOf<Unit>()
    room.stage = PartyStage { _, _, _, outcome -> outcome(true) }
    room.join("nonce")
    mount(next = CatalogueNext("Show · E2", advance = { asked += Unit }))
    until("follows") { room.seated }
    compose.runOnUiThread {
      api.change(api.party.copy(own = PartyTitleDto(LiveTitleDto("title", type = "series", id = "tt1", season = 1, episode = 2), "Show 2")), "playing", 0.0)
    }
    until("on its way") { room.advancing && asked.isNotEmpty() }
    key(Key.Back)
    if (compose.runOnUiThread<Boolean> { shown }) key(Key.Back)
    until("left") { !shown && api.left == 1 }
  }

  @Test
  fun `an intro is not skipped by itself, and skipping it takes everybody along`() {
    api.settingsValue = api.settingsValue.copy(skipSegmentsAuto = true)
    api.introSegmentsValue = IntroSegmentsDto(intro = SegmentRangeDto(600.0, 660.0))
    api.libraryTitleValues["Show/E1.mkv"] = LibraryTitleDto("series", "tt1234567", "tt1234567:1:1", "Show")
    together()
    compose.runOnUiThread { api.change(state = "playing", position = 598.0) }
    until("in the intro") { player.isPlaying && player.currentPosition > 603_000 }
    assertEquals(emptyList<PartyCommand>(), api.commands)
    until("the controls are gone") { !there(TAG_OSD_PLAY) }
    compose.onNodeWithTag(TAG_PLAYER_SKIP).assertExists()
    key(Key.DirectionCenter)
    until("skipped for everybody") { api.commands == listOf<PartyCommand>(PartyCommand.Seek(api.party.timeline.revision - 1, 660.0)) }
  }
}
