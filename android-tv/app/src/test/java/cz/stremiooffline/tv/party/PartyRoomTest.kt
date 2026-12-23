@file:OptIn(ExperimentalCoroutinesApi::class)

package cz.stremiooffline.tv.party

import cz.stremiooffline.tv.data.ApiError
import cz.stremiooffline.tv.data.ApiFailure
import cz.stremiooffline.tv.data.LiveTitle
import cz.stremiooffline.tv.data.LiveTitleDto
import cz.stremiooffline.tv.data.PartyApi
import cz.stremiooffline.tv.data.PartyCommand
import cz.stremiooffline.tv.data.PartyDeedDto
import cz.stremiooffline.tv.data.PartyDto
import cz.stremiooffline.tv.data.PartyEvent
import cz.stremiooffline.tv.data.PartyMemberDto
import cz.stremiooffline.tv.data.PartyStartedDto
import cz.stremiooffline.tv.data.PartyTimelineDto
import cz.stremiooffline.tv.data.PartyTitleDto
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.channels.Channel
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
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PartyRoomTest {
  private class Server(val clock: () -> Long) : PartyApi {
    var line = Channel<PartyEvent>(Channel.UNLIMITED)
    var connections = 0
    var refusal: ApiError? = null
    var known = true
    val refused = mutableSetOf<LiveTitle>()
    val asked = mutableListOf<LiveTitle>()
    val sent = mutableListOf<PartyCommand>()
    var answer: ApiError? = null
    val log = mutableListOf<String>()

    override fun partyEvents(id: String): Flow<PartyEvent> = flow {
      connections++
      refusal?.let { throw it }
      line = Channel(Channel.UNLIMITED)
      for (event in line) emit(event)
    }
    override suspend fun liveClock(): Long = clock() + AHEAD
    override suspend fun partiesKnown() { if (!known) throw ApiError(ApiFailure.NotFound, status = 404) }
    override suspend fun startParty(title: LiveTitle, source: String?, position: Double): PartyStartedDto {
      asked += title
      if (title in refused) throw ApiError(ApiFailure.Generic, status = 422, messageKey = "err.partyTitle")
      return PartyStartedDto("p1", "ABCD2345", 600)
    }
    var slow: CompletableDeferred<Unit>? = null
    override suspend fun joinParty(nonce: String): String = if (nonce == "slow") {
      slow!!.await()
      "p0"
    } else if (nonce == "stale") throw ApiError(ApiFailure.NotFound, status = 404, messageKey = "err.partyCode") else "p1"
    override suspend fun commandParty(id: String, command: PartyCommand) { sent += command; answer?.let { throw it } }
    override suspend fun leaveParty(id: String) { log += "leave $id" }
    override fun reportForParty(id: String?) { log += "for $id" }
    var reports: CompletableDeferred<Unit>? = null
    override suspend fun partyReportsSent() { reports?.await(); log += "sent" }
  }

  private class Opened(val title: LiveTitle, val source: String?, val at: () -> Double, val outcome: (Boolean) -> Unit)

  private class Follower(var goes: Boolean = false) : PartyFollower {
    val asked = mutableListOf<LiveTitle>()
    override fun advance(title: LiveTitle): Boolean { asked += title; return goes }
  }

  private class Rig(val test: TestScope) {
    val server = Server { test.currentTime }
    val room = PartyRoom(server, test.backgroundScope, mayStart = true, local = { test.currentTime })
    val opened = mutableListOf<Opened>()
    fun after(ms: Long) { test.advanceTimeBy(ms); test.runCurrent() }
    fun say(event: PartyEvent) { server.line.trySend(event); test.runCurrent() }
    fun view(title: LiveTitle = FILM, line: PartyTimelineDto = PartyTimelineDto(1, "playing", 100.0, test.currentTime + AHEAD), last: PartyDeedDto? = null) =
      say(PartyEvent.View(PartyDto(
        id = "p1", own = PartyTitleDto(LiveTitleDto.of(title), "Heat"), source = "key", timeline = line, last = last,
        members = listOf(PartyMemberDto("m1", "Me", you = true), PartyMemberDto("m2", "Ann")), now = test.currentTime + AHEAD,
      )))
    fun join() { room.join("nonce"); test.runCurrent(); view() }
    fun play(follower: Follower = Follower()): Follower { room.attach(follower); opened.last().outcome(true); return follower }
  }

  private fun rig(block: suspend Rig.() -> Unit) = runTest {
    val rig = Rig(this)
    rig.room.stage = PartyStage { title, source, at, outcome -> rig.opened += Opened(title, source, at, outcome) }
    backgroundScope.launch { rig.room.run() }
    runCurrent()
    rig.block()
  }

  @Test
  fun `joining opens the title where the others will be in a moment`() = rig {
    join()
    val asked = opened.single()
    assertEquals(FILM to "key", asked.title to asked.source)
    after(3_000)
    assertEquals(100 + 3 + 4.0, asked.at(), 0.01)
    assertFalse(room.seated)
    play()
    assertTrue(room.seated)
    assertTrue("for p1" in server.log)
  }

  @Test
  fun `a place that is gone is said, and nothing opens`() = rig {
    room.join("stale")
    after(0)
    assertEquals("err.partyCode", (room.notice as PartyNotice.Failed).error.messageKey)
    assertEquals(0, server.connections)
    after(5_000)
    assertNull(room.notice)
  }

  @Test
  fun `a title that did not start here leaves the party`() = rig {
    join()
    opened.single().outcome(false)
    after(0)
    assertNull(room.view)
    assertTrue("leave p1" in server.log)
  }

  @Test
  fun `closing the player leaves, after its last report has arrived`() = rig {
    join()
    room.detach(play())
    after(0)
    assertNull(room.view)
    assertEquals(listOf("for p1", "sent", "for null", "leave p1"), server.log)
  }

  @Test
  fun `a place taken back while the last report is on its way is kept`() = rig {
    join()
    play()
    val reports = CompletableDeferred<Unit>().also { server.reports = it }
    room.leave()
    after(0)
    join()
    reports.complete(Unit)
    after(0)
    assertTrue("sent" in server.log)
    assertFalse("leave p1" in server.log)
    assertEquals("p1", room.view?.id)
  }

  @Test
  fun `the next episode is gone on to by the player itself`() = rig {
    join()
    val follower = play(Follower(goes = true))
    view(NEXT)
    assertEquals(listOf<LiveTitle>(NEXT), follower.asked)
    assertTrue(room.advancing)
    room.turned { it == FILM }
    assertEquals(2, opened.size)
  }

  @Test
  fun `a player that reached the party's next title stays, and one that never does is opened again`() = rig {
    join()
    val follower = play(Follower(goes = true))
    view(NEXT)
    room.turned { it == NEXT }
    assertFalse(room.advancing)
    after(30_000)
    assertEquals(1, opened.size)
    view(FILM)
    assertTrue(room.advancing)
    after(20_000)
    assertEquals(2, opened.size)
    assertEquals(FILM, opened.last().title)
    // The old player goes away to make room for it, which is no leaving.
    room.detach(follower)
    after(0)
    assertFalse("leave p1" in server.log)
  }

  @Test
  fun `of two places taken at once the later one stands`() = rig {
    server.slow = CompletableDeferred()
    room.join("slow")
    room.join("nonce")
    after(0)
    server.slow!!.complete(Unit)
    after(0)
    view()
    assertEquals("p1", room.view?.id)
  }

  @Test
  fun `an opening cut short by leaving the app begins again on the way back`() = rig {
    join()
    room.interrupted()
    opened.last().outcome(false)
    after(0)
    assertFalse("leave p1" in server.log)
    view()
    assertEquals(2, opened.size)
    play()
    assertTrue(room.seated)
  }

  @Test
  fun `another title is opened when the player cannot go on to it`() = rig {
    join()
    play()
    view(OTHER)
    assertEquals(OTHER, opened.last().title)
    // What the first one says now is no longer news.
    opened.first().outcome(false)
    assertEquals(null, server.log.find { it.startsWith("leave") })
  }

  @Test
  fun `starting takes the first title the server can name and shows the time line at once`() = rig {
    server.refused += OTHER
    var started: Boolean? = null
    test.backgroundScope.launch { started = room.start(listOf(OTHER, FILM), "key", 12.0) }
    test.runCurrent()
    assertEquals(listOf(OTHER, FILM), server.asked)
    view()
    assertEquals(true, started)
    assertTrue(room.seated)
    assertEquals("ABCD2345", room.code?.value)
    assertEquals(600, room.codeLeft())
    assertEquals(emptyList<Opened>(), opened)
  }

  @Test
  fun `what the others do is said, what this television did is not`() = rig {
    join()
    view(last = PartyDeedDto(2, "Ann", "pause"))
    assertEquals(PartyNotice.Deed("Ann", "pause", 100.0, "Heat"), room.notice)
    after(5_000)
    room.send(PartyCommand.Resume)
    view(last = PartyDeedDto(3, "Me", "resume"))
    assertNull(room.notice)
    // Somebody else, a moment later.
    view(last = PartyDeedDto(4, "Ann", "seek"))
    assertEquals(PartyNotice.Deed("Ann", "seek", 100.0, "Heat"), room.notice)
  }

  @Test
  fun `a command somebody was faster than is no failure`() = rig {
    join()
    server.answer = ApiError(ApiFailure.Generic, status = 409)
    assertFalse(room.send(PartyCommand.Seek(1, 5.0)))
    assertNull(room.notice)
    server.answer = ApiError(ApiFailure.Unreachable)
    room.send(PartyCommand.Pause)
    assertTrue(room.notice is PartyNotice.Failed)
  }

  @Test
  fun `a lost connection is made again and a party that is gone ends`() = rig {
    join()
    play()
    server.line.close()
    after(0)
    assertFalse(room.connected)
    after(1_300)
    assertEquals(2, server.connections)
    view()
    assertTrue(room.connected)
    server.refusal = ApiError(ApiFailure.NotFound, status = 404)
    server.line.close()
    after(3_000)
    assertNull(room.view)
    assertEquals(PartyNotice.Ended, room.notice)
  }

  @Test
  fun `leaving on another device of the account is quiet, losing access is not`() = rig {
    join()
    say(PartyEvent.End("left"))
    assertNull(room.notice)
    assertNull(room.view)
    join()
    say(PartyEvent.End("access"))
    assertEquals(PartyNotice.NoAccess, room.notice)
  }

  @Test
  fun `nothing is offered on a server that knows no parties`() = runTest {
    val server = Server { currentTime }.apply { known = false }
    val room = PartyRoom(server, backgroundScope, mayStart = true, local = { currentTime })
    backgroundScope.launch { room.run() }
    runCurrent()
    assertFalse(room.available)
  }

  @Test
  fun `only an episode right after the one that plays is gone on to`() {
    fun episode(season: Int, number: Int, id: String = "tt1") = LiveTitle.Title("series", id, season, number)
    assertTrue(followsOn(episode(1, 1), episode(1, 2)))
    assertTrue(followsOn(episode(1, 9), episode(2, 1)))
    assertFalse(followsOn(episode(1, 1), episode(1, 3)))
    assertFalse(followsOn(episode(1, 1), episode(1, 2, "tt2")))
    assertFalse(followsOn(LiveTitle.Title("movie", "tt1"), LiveTitle.Title("movie", "tt1")))
  }

  private companion object {
    const val AHEAD = 7_000L
    val FILM = LiveTitle.Title("series", "tt1", 1, 1)
    val NEXT = LiveTitle.Title("series", "tt1", 1, 2)
    val OTHER = LiveTitle.File("a.mkv")
  }
}
