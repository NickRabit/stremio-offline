package cz.stremiooffline.tv.data

import kotlinx.coroutines.test.runTest
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TitleStatusApiTest {

  private val server = MockWebServer()

  @After
  fun shutdown() {
    server.shutdown()
  }

  @Test
  fun `get decodes the answer from the encoded title path`() = runTest {
    server.enqueue(
      MockResponse().setBody(
        """{"enabled":true,"status":"watching","explicit":false,"unknown":true}""",
      ),
    )

    val answer = client(start()).titleStatus("movie", "tt/1")

    val request = server.takeRequest()
    assertEquals("GET", request.method)
    assertEquals("/api/title-status/movie/tt%2F1", request.path)
    assertEquals("", request.body.readUtf8())
    assertTrue(answer.enabled)
    assertEquals("watching", answer.status)
    assertFalse(answer.explicit)
  }

  @Test
  fun `put writes an explicit null for a clear and sends a name only when present`() = runTest {
    server.enqueue(MockResponse().setBody("""{"enabled":true,"status":null,"explicit":false}"""))
    server.enqueue(MockResponse().setBody("""{"enabled":true,"status":"finished","explicit":true}"""))
    server.enqueue(MockResponse().setBody("""{"enabled":true,"status":"finished","explicit":true}"""))

    val client = client(start())
    val cleared = client.setTitleStatus("movie", "tt1", null, "Heat")
    val finished = client.setTitleStatus("series", "tmdb:42", "finished", "Heat")
    client.setTitleStatus("movie", "tt1", "finished", "   ")

    val clear = server.takeRequest()
    assertEquals("PUT", clear.method)
    assertEquals("/api/title-status/movie/tt1", clear.path)
    assertEquals("""{"status":null,"name":"Heat"}""", clear.body.readUtf8())
    assertNull(cleared.status)

    val set = server.takeRequest()
    assertEquals("PUT", set.method)
    assertEquals("/api/title-status/series/tmdb%3A42", set.path)
    assertEquals("""{"status":"finished","name":"Heat"}""", set.body.readUtf8())
    assertEquals("finished", finished.status)
    assertTrue(finished.explicit)

    val withoutName = server.takeRequest()
    assertEquals("""{"status":"finished"}""", withoutName.body.readUtf8())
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
