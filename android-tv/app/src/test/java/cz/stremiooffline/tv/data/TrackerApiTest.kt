package cz.stremiooffline.tv.data

import kotlinx.coroutines.test.runTest
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class TrackerApiTest {

  private val server = MockWebServer()

  @After
  fun shutdown() {
    server.shutdown()
  }

  @Test
  fun `every tracker call uses its method path and body and decodes connect answers`() = runTest {
    server.enqueue(
      MockResponse().setBody(
        """{"enabled":true,"clientIdConfigured":true,"keyAvailable":true,"unknown":1,"links":[{"provider":"trakt","serviceUserName":"Ada","state":"ok","linkedAt":"2026-01-02T03:04:05Z","pending":2,"couldNotSend":1,"lastSyncAt":"2026-01-03T04:05:06Z","syncing":true,"imported":8,"skipped":3,"unknown":true}]}""",
      ),
    )
    server.enqueue(
      MockResponse().setBody(
        """{"status":"pending","userCode":"ABCD1234","verificationUrl":"https://trakt.tv/activate","expiresAt":"2026-01-02T03:09:05Z","unknown":true}""",
      ),
    )
    server.enqueue(MockResponse().setBody("""{"status":"linked","serviceUserName":"Ada","unknown":true}"""))
    server.enqueue(MockResponse().setResponseCode(204))
    server.enqueue(MockResponse().setResponseCode(204))
    server.enqueue(MockResponse().setResponseCode(202).setBody("""{"syncing":true}"""))

    val api = client(start())
    val overview = api.trackers()
    val started = api.startTraktConnect()
    val linked = api.traktConnectStatus()
    api.cancelTraktConnect()
    api.disconnectTrakt()
    api.syncTrakt()

    assertTrue(overview.enabled)
    assertTrue(overview.clientIdConfigured)
    assertTrue(overview.keyAvailable)
    val link = overview.links.single()
    assertEquals("Ada", link.serviceUserName)
    assertEquals(2, link.pending)
    assertEquals(1, link.couldNotSend)
    assertEquals("2026-01-03T04:05:06Z", link.lastSyncAt)
    assertEquals(true, link.syncing)
    assertEquals(3, link.skipped)

    assertEquals("pending", started.status)
    assertEquals("ABCD1234", started.userCode)
    assertEquals("https://trakt.tv/activate", started.verificationUrl)
    assertEquals("linked", linked.status)
    assertEquals("Ada", linked.serviceUserName)

    val overviewRequest = server.takeRequest()
    assertEquals("GET", overviewRequest.method)
    assertEquals("/api/trackers", overviewRequest.path)
    assertEquals("", overviewRequest.body.readUtf8())

    val startRequest = server.takeRequest()
    assertEquals("POST", startRequest.method)
    assertEquals("/api/trackers/trakt/connect", startRequest.path)
    assertEquals("{}", startRequest.body.readUtf8())

    val statusRequest = server.takeRequest()
    assertEquals("GET", statusRequest.method)
    assertEquals("/api/trackers/trakt/connect", statusRequest.path)
    assertEquals("", statusRequest.body.readUtf8())

    val cancelRequest = server.takeRequest()
    assertEquals("DELETE", cancelRequest.method)
    assertEquals("/api/trackers/trakt/connect", cancelRequest.path)
    assertEquals("", cancelRequest.body.readUtf8())

    val disconnectRequest = server.takeRequest()
    assertEquals("DELETE", disconnectRequest.method)
    assertEquals("/api/trackers/trakt", disconnectRequest.path)
    assertEquals("", disconnectRequest.body.readUtf8())

    val syncRequest = server.takeRequest()
    assertEquals("POST", syncRequest.method)
    assertEquals("/api/trackers/trakt/sync", syncRequest.path)
    assertEquals("{}", syncRequest.body.readUtf8())
  }

  @Test
  fun `an unknown connect status stays decodable for the view model to ignore`() = runTest {
    server.enqueue(MockResponse().setBody("""{"status":"tomorrow","unknown":true}"""))

    val answer = client(start()).traktConnectStatus()

    assertEquals("tomorrow", answer.status)
    assertEquals("/api/trackers/trakt/connect", server.takeRequest().path)
  }

  private fun start(): ServerAddress {
    server.start()
    return ServerAddress.parse(server.url("/").toString())!!
  }

  private fun client(address: ServerAddress) = ApiClient(address, CookieStore(address.origin, Memory()))

  private class Memory : SessionPersistence {
    override fun loadSession(origin: String): String? = null
    override fun saveSession(origin: String, value: String?) = Unit
  }
}
