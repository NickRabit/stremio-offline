package cz.stremiooffline.tv.live

import cz.stremiooffline.tv.data.ApiClient
import cz.stremiooffline.tv.data.ApiError
import cz.stremiooffline.tv.data.CookieStore
import cz.stremiooffline.tv.data.LiveAction
import cz.stremiooffline.tv.data.LiveEvent
import cz.stremiooffline.tv.data.LiveResult
import cz.stremiooffline.tv.data.LiveStateDto
import cz.stremiooffline.tv.data.LiveSubtitle
import cz.stremiooffline.tv.data.LiveTitle
import cz.stremiooffline.tv.data.PartyCommand
import cz.stremiooffline.tv.data.PartyEvent
import cz.stremiooffline.tv.data.PartyStatus
import cz.stremiooffline.tv.data.PartyTimelineDto
import cz.stremiooffline.tv.data.ServerAddress
import cz.stremiooffline.tv.data.SessionPersistence
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Test

class LiveApiTest {
  private val server = MockWebServer()

  @After fun shutdown() = server.shutdown()

  private fun client(): ApiClient {
    server.start()
    val address = ServerAddress.parse(server.url("/").toString())!!
    return ApiClient(address, CookieStore(address.origin, object : SessionPersistence {
      override fun loadSession(origin: String): String? = null
      override fun saveSession(origin: String, value: String?) = Unit
    }))
  }

  private fun stream(body: String) = MockResponse().setHeader("Content-Type", "text/event-stream; charset=utf-8").setBody(body)

  @Test
  fun `every message of the server is read and an unknown one is passed over`() = runBlocking {
    server.enqueue(stream(
      """
      event: hello
      data: {"protocol":1}

      : alive

      event: watched
      data: {"on":true}

      event: later
      data: {"x":1}

      event: probe
      data: {"id":"probe-0001"}

      event: play
      data: {"id":"play-0001","title":{"kind":"title","type":"series","id":"tt9","season":2,"episode":3},"source":"k","position":12.5,"audio":"cs","subtitle":null,"replace":true,"from":"Phone"}

      event: play
      data: {"id":"play-0002","title":{"kind":"file","path":"Films/Heat.mkv"},"from":null}

      event: play
      data: {"id":"play-0003","title":{"kind":"remote","libraryId":"rlib_a","itemId":"7"},"subtitle":"en"}

      event: command
      data: {"id":"cmd-00001","playId":"p","action":"seek","position":60}

      event: command
      data: {"id":"cmd-00002","playId":"p","action":"subtitle","track":null}

      event: command
      data: {"id":"cmd-00003","playId":"p","action":"dance"}

      event: command
      data: {broken


      """.trimIndent(),
    ))
    assertEquals(
      listOf(
        LiveEvent.Hello,
        LiveEvent.Watched(true),
        LiveEvent.Probe("probe-0001"),
        LiveEvent.Play("play-0001", LiveTitle.Title("series", "tt9", 2, 3), "k", 12.5, "cs", LiveSubtitle(null), true, "Phone"),
        LiveEvent.Play("play-0002", LiveTitle.File("Films/Heat.mkv")),
        LiveEvent.Play("play-0003", LiveTitle.Remote("rlib_a", "7"), subtitle = LiveSubtitle("en")),
        LiveEvent.Command("cmd-00001", "p", LiveAction.Seek(60.0)),
        LiveEvent.Command("cmd-00002", "p", LiveAction.Subtitle(null)),
      ),
      client().liveEvents().toList(),
    )
    assertEquals("/api/live?receiver=1", server.takeRequest().path)
  }

  private suspend fun refusal(api: ApiClient): Int? = try {
    api.liveEvents().toList()
    null
  } catch (error: ApiError) {
    error.status
  }

  @Test
  fun `a refusal carries its status and a page instead of the channel reads as none`() = runBlocking {
    server.enqueue(MockResponse().setResponseCode(403).setBody("{}"))
    server.enqueue(MockResponse().setResponseCode(503).setBody("{}"))
    server.enqueue(MockResponse().setHeader("Content-Type", "text/html").setBody("<html>"))
    val api = client()
    assertEquals(listOf(403, 503, 404), List(3) { refusal(api) })
  }

  @Test
  fun `leaving ends a silent connection at once`() = runBlocking {
    server.enqueue(stream("event: hello\ndata: {}\n\n" + ": alive\n\n".repeat(100)).throttleBody(40, 1, TimeUnit.SECONDS).setSocketPolicy(SocketPolicy.KEEP_OPEN))
    val seen = Channel<LiveEvent>(Channel.UNLIMITED)
    val api = client()
    val job = launch(kotlinx.coroutines.Dispatchers.Default) { api.liveEvents().collect { seen.send(it) } }
    withTimeout(5_000) { assertEquals(LiveEvent.Hello, seen.receive()) }
    withTimeout(1_000) { job.cancelAndJoin() }
  }

  @Test
  fun `off is told apart from nothing said, and no play from an empty body`() = runBlocking {
    repeat(3) { server.enqueue(MockResponse().setResponseCode(204)) }
    val api = client()
    api.liveReport(null)
    api.liveReport(LiveStateDto("play-0001", "playing", subtitleTrack = null))
    api.liveReply("cmd-00001", LiveResult.Busy, null)
    server.takeRequest().let {
      assertEquals("PUT /api/live/receiver/state", "${it.method} ${it.path}")
      assertEquals("""{"state":null}""", it.body.readUtf8())
    }
    val report = server.takeRequest().body.readUtf8()
    assertNotNull(report, Regex("\"subtitleTrack\":null").find(report))
    server.takeRequest().let {
      assertEquals("POST /api/live/receiver/reply", "${it.method} ${it.path}")
      assertEquals("""{"id":"cmd-00001","result":"busy","state":null}""", it.body.readUtf8())
    }
  }

  @Test
  fun `the party is read, an unknown message passed over, and the end says why`() = runBlocking {
    server.enqueue(stream(
      """
      event: party
      data: {"id":"p1","you":"m1","host":true,"canControl":true,"canInvite":true,"control":"all","own":{"title":{"kind":"title","type":"series","id":"tt9","season":2,"episode":3},"name":"Show","episode":"S2 E3"},"next":"Show","timeline":{"revision":4,"state":"waiting","position":61.5,"at":1700000000000},"waitingFor":["Ann"],"members":[{"id":"m1","name":"Ben","you":true,"host":true,"child":false,"status":"ready"}],"last":{"seq":2,"by":"Ann","deed":"joined"},"now":1700000000100}

      event: later
      data: {"x":1}

      event: party-end
      data: {"reason":"access"}


      """.trimIndent(),
    ))
    val seen = client().partyEvents("p1").toList()
    val party = (seen.first() as PartyEvent.View).party
    assertEquals(LiveTitle.Title("series", "tt9", 2, 3), party.own.title.title())
    assertEquals("Show · S2 E3", party.own.label)
    assertEquals(PartyTimelineDto(4, "waiting", 61.5, 1_700_000_000_000), party.timeline)
    assertEquals(PartyEvent.End("access"), seen.last())
    assertEquals("/api/live?party=p1", server.takeRequest().path)
  }

  @Test
  fun `what the television asks of a party is written the way the server reads it`() = runBlocking {
    server.enqueue(MockResponse().setBody("""{"id":"p1","code":"ABCD2345","expiresIn":600}"""))
    repeat(5) { server.enqueue(MockResponse().setBody("{}")) }
    val api = client()
    assertEquals("ABCD2345", api.startParty(LiveTitle.Title("movie", "tt1"), null, 12.5).code)
    api.commandParty("p1", PartyCommand.Pause)
    api.commandParty("p1", PartyCommand.Seek(3, 60.0))
    api.controlParty("p1", hostOnly = true)
    api.reportToParty("p1", 3, PartyStatus.Ready, null)
    api.leaveParty("p1")
    val said = List(6) { server.takeRequest().let { "${it.method} ${it.path} ${it.body.readUtf8()}" } }
    assertEquals(
      listOf(
        """POST /api/parties {"title":{"kind":"title","type":"movie","id":"tt1"},"position":12.5}""",
        """POST /api/parties/p1/command {"action":"pause"}""",
        """POST /api/parties/p1/command {"action":"seek","revision":3,"position":60.0}""",
        """PATCH /api/parties/p1 {"control":"host"}""",
        """PUT /api/parties/p1/member {"revision":3,"status":"ready"}""",
        "DELETE /api/parties/p1/member ",
      ),
      said,
    )
  }

  @Test
  fun `progress names the party while the television is in one`() = runBlocking {
    repeat(3) { server.enqueue(MockResponse().setBody("{}")) }
    val api = client()
    suspend fun save() = api.saveProgress("movie:tt1", 5.0, 10.0, title = "Heat", path = null)
    save()
    api.reportForParty("p1")
    save()
    withTimeout(1_000) { api.partyReportsSent() }
    api.reportForParty(null)
    save()
    assertEquals(listOf(null, "p1", null), List(3) { server.takeRequest().getHeader("x-party") })
  }
}
