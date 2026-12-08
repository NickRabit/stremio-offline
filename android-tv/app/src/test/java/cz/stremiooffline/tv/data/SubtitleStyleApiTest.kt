package cz.stremiooffline.tv.data

import kotlinx.coroutines.test.runTest
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Test

/** The server accepts a look only with all seven fields (`isSubtitleStyle`), defaults included. */
class SubtitleStyleApiTest {

  private val server = MockWebServer()

  @After fun shutdown() = server.shutdown()

  @Test
  fun `a look travels with every field, defaults included`() = runTest {
    server.enqueue(MockResponse().setBody("""{"subtitleStyle":{"size":125}}"""))

    val answer = client(start()).updateSubtitleStyles(mapOf("subtitleStyle" to SubtitleStyleDto(size = 125)))

    val request = server.takeRequest()
    assertEquals("PATCH", request.method)
    assertEquals("/api/settings", request.path)
    assertEquals(
      """{"subtitleStyle":{"size":125,"color":"white","textOpacity":100,"background":"none","backgroundOpacity":75,"edge":"shadow","position":0}}""",
      request.body.readUtf8(),
    )
    assertEquals(125, answer.subtitleStyle?.size)
  }

  @Test
  fun `a reset clears both looks in one body`() = runTest {
    server.enqueue(MockResponse().setBody("""{}"""))

    client(start()).updateSubtitleStyles(mapOf("subtitleStyle" to null, "subtitleStyleHdr" to null))

    assertEquals("""{"subtitleStyle":null,"subtitleStyleHdr":null}""", server.takeRequest().body.readUtf8())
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
