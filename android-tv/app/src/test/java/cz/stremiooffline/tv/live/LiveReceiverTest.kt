@file:OptIn(ExperimentalCoroutinesApi::class)

package cz.stremiooffline.tv.live

import cz.stremiooffline.tv.data.ApiError
import cz.stremiooffline.tv.data.ApiFailure
import cz.stremiooffline.tv.data.LiveAction
import cz.stremiooffline.tv.data.LiveApi
import cz.stremiooffline.tv.data.LiveEvent
import cz.stremiooffline.tv.data.LiveResult
import cz.stremiooffline.tv.data.LiveStateDto
import cz.stremiooffline.tv.data.LiveSubtitle
import cz.stremiooffline.tv.data.LiveTitle
import cz.stremiooffline.tv.data.LiveTitleDto
import cz.stremiooffline.tv.data.LiveTrackDto
import cz.stremiooffline.tv.data.PartyApi
import cz.stremiooffline.tv.data.PartyDto
import cz.stremiooffline.tv.data.PartyEvent
import cz.stremiooffline.tv.data.PartyTimelineDto
import cz.stremiooffline.tv.data.PartyTitleDto
import cz.stremiooffline.tv.data.RemoteItemContext
import cz.stremiooffline.tv.party.PartyRoom
import cz.stremiooffline.tv.party.PartyStage
import cz.stremiooffline.tv.playback.TrackPreferences
import cz.stremiooffline.tv.ui.detail.PlayTarget
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.currentTime
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class LiveReceiverTest {
  private class Api : LiveApi {
    var connections = 0
    var refusal: ApiError? = null
    var line = Channel<LiveEvent>(Channel.UNLIMITED)
    val replies = mutableListOf<Triple<String, LiveResult, LiveStateDto?>>()
    val reports = mutableListOf<LiveStateDto?>()
    var reportFailure: ApiError? = null
    var reportTakes = 0L

    override fun liveEvents(): Flow<LiveEvent> = flow {
      connections++
      refusal?.let { throw it }
      line = Channel(Channel.UNLIMITED)
      emit(LiveEvent.Hello)
      for (event in line) emit(event)
    }

    override suspend fun liveReply(id: String, result: LiveResult, state: LiveStateDto?) {
      replies += Triple(id, result, state)
    }

    override suspend fun liveReport(state: LiveStateDto?) {
      reports += state
      delay(reportTakes)
      reportFailure?.let { throw it }
    }
  }

  private class Screens : LiveScreens {
    val opened = mutableListOf<LiveEvent.Play>()
    var cancelled = 0
    var failure: Exception? = null
    override suspend fun open(request: LiveEvent.Play, party: Boolean) {
      opened += request
      failure?.let { throw it }
      opening()
    }
    var opening: suspend () -> Unit = {}
    var dropped = 0
    override fun cancel(unopened: Boolean) { cancelled++; if (unopened) dropped++ }
  }

  private class Port(var shot: LivePlayerSnapshot) : LivePlayerPort {
    val ran = mutableListOf<LiveAction>()
    var able = true
    override fun snapshot() = shot
    override fun run(action: LiveAction): Boolean { ran += action; return able }
  }

  private val shot = LivePlayerSnapshot(
    key = "movie:tt1", title = "Heat", poster = "/poster", phase = LivePhase.Playing, position = 10.0, duration = 100.0,
    speed = 1.0, next = null, audio = listOf(LiveTrackDto("0", "Czech")), audioTrack = "0", subtitles = emptyList(), subtitleTrack = null,
  )
  private fun play(id: String = "play-0001", replace: Boolean = false) =
    LiveEvent.Play(id, LiveTitle.Title("movie", "tt1"), "k", 42.0, "cs", LiveSubtitle(null), replace, "Phone")

  private class Rig(val api: Api, val screens: Screens, val receiver: LiveReceiver, val test: TestScope) {
    fun say(event: LiveEvent) { api.line.trySend(event); test.runCurrent() }
    fun after(ms: Long) { test.advanceTimeBy(ms); test.runCurrent() }
  }

  private fun rig(block: Rig.() -> Unit) = runTest {
    val api = Api()
    val screens = Screens()
    var ids = 0
    val receiver = LiveReceiver(api, backgroundScope, newId = { "id-${++ids}" }, now = { currentTime })
    receiver.screens = screens
    backgroundScope.launch { receiver.run() }
    runCurrent()
    Rig(api, screens, receiver, this).block()
  }

  @Test
  fun `says it is idle as soon as it is connected and answers a probe`() = rig {
    assertEquals(listOf<LiveStateDto?>(null), api.reports)
    say(LiveEvent.Probe("probe-0001"))
    assertEquals(Triple("probe-0001", LiveResult.Here, null), api.replies.single())
    after(60_000)
    assertEquals(1, api.reports.size)
  }

  @Test
  fun `a sent title keeps its id from opening to playing`() = rig {
    say(play())
    assertEquals(LiveResult.Accepted, api.replies.single().second)
    assertEquals("opening", api.replies.single().third?.phase)
    assertEquals(listOf(play()), screens.opened)
    receiver.describe("Heat")
    val dressed = receiver.dress(PlayTarget(key = "movie:tt1", title = "Heat", resume = true, playedFor = "tt1"))
    assertEquals(42.0, dressed.startAt!!, 0.0)
    assertEquals(TrackPreferences("cs", null, true), dressed.trackChoice)
    receiver.attach(Port(shot))
    after(1_000)
    assertEquals(api.replies.single().third?.playId, api.reports.last()?.playId)
    assertEquals("playing", api.reports.last()?.phase)
    // The next play is the viewer's own: it takes nothing from the phone.
    assertNull(receiver.dress(PlayTarget(key = "movie:tt2", title = "It", resume = true)).startAt)
  }

  @Test
  fun `another episode chosen on the television does not take the place of the sent one`() = rig {
    say(play().copy(title = LiveTitle.Title("series", "tt9", 1, 2)))
    fun target(id: String, of: String = "tt9") = receiver.dress(PlayTarget(key = "k", title = "E", resume = true, playedFor = id), of).startAt
    assertEquals(42.0, target("tt9:1:2")!!, 0.0)
    assertEquals(42.0, target("other:77:2")!!, 0.0)
    assertNull(target("tt9:2:2"))
    // Whatever plays now is the viewer's own.
    assertNull(receiver.state())
    assertNull(target("tt9:1:2"))
  }

  @Test
  fun `an episode of another series with the same number is not the sent one`() = rig {
    say(play().copy(title = LiveTitle.Title("series", "tt9", 1, 2)))
    assertNull(receiver.dress(PlayTarget(key = "k", title = "E", resume = true, playedFor = "other:77:2"), "tt8").startAt)
    assertNull(receiver.state())
  }

  @Test
  fun `another title chosen on the television is a play of its own`() = rig {
    val others = listOf(
      LiveTitle.Title("movie", "tt1") to PlayTarget(key = "library:It.mkv", title = "It", resume = true, path = "It.mkv", playedFor = "tt2"),
      LiveTitle.File("A.mkv") to PlayTarget(key = "k", title = "B", resume = true, path = "B.mkv"),
      LiveTitle.Remote("lib", "a") to PlayTarget(key = "k", title = "B", resume = true, remoteItem = RemoteItemContext("lib", "b")),
    )
    others.forEachIndexed { index, (title, other) ->
      say(play("play-100$index").copy(title = title))
      receiver.choosing()
      val asked = receiver.state()!!.playId
      assertNull(receiver.dress(other).startAt)
      receiver.attach(Port(shot))
      assertNotEquals(asked, receiver.state()!!.playId)
      receiver.detach(Port(shot))
      say(LiveEvent.Command("stop-100$index", asked, LiveAction.Stop))
      assertEquals(LiveResult.Refused, api.replies.last().second)
    }
  }

  @Test
  fun `a running player is only replaced when the phone says so`() = rig {
    val port = Port(shot)
    receiver.attach(port)
    say(play())
    assertEquals(LiveResult.Busy, api.replies.last().second)
    assertTrue(screens.opened.isEmpty() && port.ran.isEmpty())
    val playing = api.replies.last().third!!.playId

    say(play("play-0002", replace = true))
    assertEquals(LiveResult.Accepted, api.replies.last().second)
    assertEquals(listOf<LiveAction>(LiveAction.Stop), port.ran)
    assertEquals("opening", api.replies.last().third?.phase)
    assertNotEquals(playing, api.replies.last().third?.playId)
    // The old player leaving does not end the new title.
    receiver.detach(port)
    assertEquals("opening", receiver.state()?.phase)
  }

  @Test
  fun `a command delivered twice runs once and answers twice`() = rig {
    val port = Port(shot)
    receiver.attach(port)
    val id = receiver.state()!!.playId
    val skip = LiveEvent.Command("cmd-00001", id, LiveAction.Skip(10.0))
    say(skip)
    say(skip)
    assertEquals(listOf<LiveAction>(LiveAction.Skip(10.0)), port.ran)
    assertEquals(listOf(LiveResult.Accepted, LiveResult.Accepted), api.replies.map { it.second })
    assertEquals("cmd-00001", api.replies.last().third?.lastCommand)
  }

  @Test
  fun `a late command never reaches the next episode`() = rig {
    val port = Port(shot)
    receiver.attach(port)
    val first = receiver.state()!!.playId
    port.shot = shot.copy(key = "series:tt9:1:2", title = "E2")
    say(LiveEvent.Command("cmd-00001", first, LiveAction.Stop))
    assertEquals(LiveResult.Refused, api.replies.single().second)
    assertTrue(port.ran.isEmpty())
    assertNotEquals(first, api.replies.single().third?.playId)
  }

  @Test
  fun `a command the player cannot do is refused`() = rig {
    val port = Port(shot).apply { able = false }
    receiver.attach(port)
    say(LiveEvent.Command("cmd-00001", receiver.state()!!.playId, LiveAction.Next))
    assertEquals(LiveResult.Refused, api.replies.single().second)
    assertNull(api.replies.single().third?.lastCommand)
  }

  @Test
  fun `stop takes a title that is still opening away, and nothing else works on it`() = rig {
    say(play())
    val id = receiver.state()!!.playId
    say(LiveEvent.Command("cmd-00001", id, LiveAction.Pause))
    assertEquals(LiveResult.Refused, api.replies.last().second)
    say(LiveEvent.Command("cmd-00002", id, LiveAction.Stop))
    assertEquals(LiveResult.Accepted, api.replies.last().second)
    assertEquals(1, screens.cancelled)
    assertNull(receiver.state())
  }

  @Test
  fun `a title that needs a choice says so, and one that cannot open says that for a while`() = rig {
    say(play())
    receiver.choosing()
    assertEquals("choosing", receiver.state()?.phase)
    receiver.left()
    assertNull(receiver.state())
    screens.failure = ApiError(ApiFailure.NotFound)
    say(play("play-0002"))
    assertEquals("failed", receiver.state()?.phase)
    after(LiveReceiver.FAILED_SHOWN_MS)
    assertNull(receiver.state())
    say(play("play-0003"))
    receiver.choosing(possible = false)
    assertEquals("failed", receiver.state()?.phase)
  }

  @Test
  fun `a title still opening when the app leaves the screen never starts later`() = rig {
    say(play())
    receiver.away()
    assertNull(receiver.state())
    assertEquals(1, screens.cancelled)
    assertEquals(1, screens.dropped)
    receiver.attach(Port(shot))
    receiver.away()
    assertEquals("playing", receiver.state()?.phase)
    assertEquals(1, screens.cancelled)
    // The player it was to replace is still leaving, and saves its place on the way.
    say(play("play-0002", replace = true))
    receiver.away()
    assertEquals(2, screens.cancelled)
    assertEquals(1, screens.dropped)
  }

  @Test
  fun `a player the viewer starts while the sent title is still looked up stays`() = rig {
    var opened = false
    screens.opening = { delay(4_000); opened = true }
    say(play())
    val asked = receiver.state()!!.playId
    receiver.attach(Port(shot.copy(title = "It")))
    assertEquals("It", receiver.state()?.title)
    assertNotEquals(asked, receiver.state()?.playId)
    after(5_000)
    assertFalse(opened)
  }

  @Test
  fun `a title that may still start by itself never starts after the app left the screen`() = rig {
    say(play())
    receiver.choosing(settled = false)
    assertEquals("choosing", receiver.state()?.phase)
    receiver.away()
    assertEquals(1, screens.cancelled)
    // One that waits for the viewer's choice is still there when they come back.
    say(play("play-0002"))
    receiver.choosing(settled = false)
    receiver.choosing()
    receiver.away()
    assertEquals(1, screens.cancelled)
    assertEquals("choosing", receiver.state()?.phase)
  }

  @Test
  fun `an answer does not wait behind a slow report`() = rig {
    receiver.attach(Port(shot))
    after(1_000)
    api.reportTakes = 8_000
    receiver.attach(Port(shot.copy(phase = LivePhase.Paused)))
    after(500)
    say(LiveEvent.Probe("probe-0001"))
    assertEquals("paused", api.replies.single().third?.phase)
    api.reportTakes = 0
    // The report given up may still reach the server, after the answer: the truth follows it.
    val before = api.reports.size
    after(2_000)
    assertEquals(before + 1, api.reports.size)
    assertEquals("paused", api.reports.last()?.phase)
    assertEquals(1, api.connections)
    receiver.attach(Port(shot.copy(phase = LivePhase.Buffering)))
    after(1_000)
    assertEquals("buffering", api.reports.last()?.phase)
  }

  @Test
  fun `without a watching phone only changes are reported, with one the position too`() = rig {
    val port = Port(shot)
    fun run(ms: Long) {
      repeat((ms / 1_000).toInt()) {
        after(1_000)
        port.shot = port.shot.copy(position = port.shot.position + 1)
      }
    }
    receiver.attach(port)
    after(500)
    api.reports.clear()
    run(40_000)
    assertEquals(emptyList<LiveStateDto?>(), api.reports)

    say(LiveEvent.Watched(true))
    api.reports.clear()
    run(40_000)
    assertTrue("${api.reports.size}", api.reports.size in 3..4)

    say(LiveEvent.Watched(false))
    api.reports.clear()
    port.shot = port.shot.copy(position = 5.0)
    after(1_500)
    assertEquals(5.0, api.reports.single()!!.position, 0.0)
    port.shot = port.shot.copy(phase = LivePhase.Paused)
    receiver.touch()
    after(300)
    assertEquals("paused", api.reports.last()?.phase)
  }

  @Test
  fun `one field the server would refuse never loses the report`() = rig {
    receiver.attach(Port(shot.copy(
      poster = "file:///x", position = Double.NaN, duration = -1.0, speed = 0.0, next = "",
      audio = listOf(LiveTrackDto("0", "x".repeat(500)), LiveTrackDto("1", "")),
      subtitles = List(150) { LiveTrackDto("e$it", "S") },
    )))
    val state = receiver.state()!!
    assertNull(state.poster)
    assertNull(state.next)
    assertEquals(listOf(0.0, 0.0, 0.1), listOf(state.position, state.duration, state.speed))
    assertEquals(listOf(200), state.audio.map { it.label.length })
    assertEquals(100, state.subtitles.size)
  }

  @Test
  fun `a report that failed is sent again`() = rig {
    api.reportFailure = ApiError(ApiFailure.Unreachable)
    receiver.attach(Port(shot.copy(phase = LivePhase.Paused)))
    after(500)
    val tried = api.reports.size
    api.reportFailure = null
    after(7_000)
    assertEquals(tried + 1, api.reports.size)
    assertEquals("paused", api.reports.last()?.phase)
  }

  @Test
  fun `reconnects after the connection ends and tells everything again`() = rig {
    receiver.attach(Port(shot))
    after(6_000)
    api.reports.clear()
    api.line.close()
    after(1_300)
    assertEquals(2, api.connections)
    assertEquals("playing", api.reports.single()?.phase)
  }

  @Test
  fun `keeps trying a server that is away with longer and longer waits`() = rig {
    after(6_000)
    api.refusal = ApiError(ApiFailure.Unreachable)
    api.line.close()
    after(300_000)
    assertTrue("${api.connections}", api.connections in 10..18)
  }

  @Test
  fun `stays quiet against a server that has no channel for it`() = runTest {
    for (status in listOf(401, 403, 404)) {
      val api = Api().apply { refusal = ApiError(ApiFailure.Generic, status = status) }
      val receiver = LiveReceiver(api, backgroundScope, now = { currentTime })
      val running = launch { receiver.run() }
      advanceTimeBy(1)
      assertFalse(running.isActive)
      assertEquals(1, api.connections)
    }
  }

  @Test
  fun `a place in a party is taken when nothing plays, or when the phone insists`() = runTest {
    val api = Api()
    val taken = mutableListOf<String>()
    val room = PartyRoom(object : PartyApi {
      override suspend fun joinParty(nonce: String): String { taken += nonce; return "p1" }
    }, backgroundScope, mayStart = false, local = { currentTime })
    val receiver = LiveReceiver(api, backgroundScope, room, now = { currentTime })
    backgroundScope.launch { receiver.run() }
    runCurrent()
    fun say(id: String, replace: Boolean = false): LiveResult {
      api.line.trySend(LiveEvent.Join(id, id, replace))
      runCurrent()
      return api.replies.last().second
    }
    assertEquals(LiveResult.Accepted, say("join-0001"))
    receiver.attach(Port(shot))
    assertEquals(LiveResult.Busy, say("join-0002"))
    assertEquals(LiveResult.Accepted, say("join-0003", replace = true))
    assertEquals(listOf("join-0001", "join-0003"), taken)
  }

  @Test
  fun `a party's title starts where the party is by then and says whether it started`() = rig {
    var at = 10.0
    val outcomes = mutableListOf<Boolean>()
    fun open() = receiver.openForParty(LiveTitle.Title("movie", "tt1"), "k", { at }) { outcomes += it }
    fun dress() = receiver.dress(PlayTarget(key = "movie:tt1", title = "Heat", resume = true, playedFor = "tt1"))
    open()
    after(0)
    at = 25.0
    assertEquals(25.0, dress().startAt!!, 0.0)
    assertNull(dress().trackChoice)
    receiver.attach(Port(shot))
    assertEquals(listOf(true), outcomes)

    open()
    receiver.left()
    assertEquals(listOf(true, false), outcomes)
    open()
    say(play("play-0009", replace = true))
    assertEquals(listOf(true, false, false), outcomes)
  }

  @Test
  fun `leaving the app while a party's title opens keeps the place in the party`() = runTest {
    val api = Api()
    val left = mutableListOf<String>()
    val view = PartyDto(id = "p1", own = PartyTitleDto(LiveTitleDto("title", type = "movie", id = "tt1"), "Heat"), timeline = PartyTimelineDto(1, "paused", 0.0, 0))
    val room = PartyRoom(object : PartyApi {
      override suspend fun joinParty(nonce: String) = "p1"
      override fun partyEvents(id: String) = flow { emit(PartyEvent.View(view)); awaitCancellation() }
      override suspend fun leaveParty(id: String) { left += id }
    }, backgroundScope, mayStart = false, local = { currentTime })
    val receiver = LiveReceiver(api, backgroundScope, room, now = { currentTime })
    val screens = Screens()
    receiver.screens = screens
    room.stage = PartyStage(receiver::openForParty)
    val first = backgroundScope.launch { room.run() }
    room.join("nonce")
    runCurrent()
    assertEquals(1, screens.opened.size)
    // The setting that keeps phones out has no say in a party.
    receiver.away(stopped = false)
    assertEquals(0, screens.cancelled)
    first.cancel()
    receiver.away()
    advanceTimeBy(60_000)
    assertEquals(emptyList<String>(), left)
    backgroundScope.launch { room.run() }
    runCurrent()
    assertEquals(2, screens.opened.size)
    receiver.dress(PlayTarget(key = "movie:tt1", title = "Heat", resume = true, playedFor = "tt1"))
    receiver.attach(Port(shot))
    assertTrue(room.seated)
  }
}
