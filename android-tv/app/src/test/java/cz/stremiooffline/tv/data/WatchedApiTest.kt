package cz.stremiooffline.tv.data

import kotlinx.coroutines.test.runTest
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class WatchedApiTest {

  private val server = MockWebServer()

  @After
  fun shutdown() {
    server.shutdown()
  }

  @Test
  fun `the title read decodes the series answer and encodes its id`() = runTest {
    server.enqueue(
      MockResponse().setBody(
        """{"enabled":true,"type":"series","id":"tt/1","unknown":"ignored","floor":{"season":1,"episode":2},"episodes":[{"season":1,"episode":2,"watched":false,"plays":0,"source":"row"}]}""",
      ),
    )

    val answer = client(start()).watchedTitle("series", "tt/1")

    assertEquals("/api/watched/title/series/tt%2F1", server.takeRequest().path)
    assertTrue(answer.enabled)
    assertEquals(WatchedPointDto(1, 2), answer.floor)
    assertFalse(answer.episodes.single().watched)
  }

  @Test
  fun `marking watches the requested scope without null fields`() = runTest {
    server.enqueue(MockResponse().setBody("""{"enabled":true,"type":"series","id":"tt1","episodes":[]}"""))

    client(start()).markWatched(
      MarkWatchedDto(
        type = "series",
        id = "tt1",
        scope = "episode",
        season = 1,
        episode = 2,
        watched = true,
      ),
    )

    val request = server.takeRequest()
    assertEquals("POST", request.method)
    assertEquals("/api/watched", request.path)
    assertEquals(
      """{"type":"series","id":"tt1","scope":"episode","season":1,"episode":2,"watched":true}""",
      request.body.readUtf8(),
    )
  }

  @Test
  fun `marking a local series sends its numbered episodes`() = runTest {
    server.enqueue(MockResponse().setBody("""{"enabled":true,"type":"series","id":"local:Show","episodes":[]}"""))

    client(start()).markWatched(
      MarkWatchedDto(
        type = "series",
        id = "local:Show",
        scope = "season",
        season = 1,
        watched = true,
        episodes = listOf(WatchedPointDto(season = 1, episode = 1), WatchedPointDto(season = 1, episode = 2)),
      ),
    )

    assertEquals(
      """{"type":"series","id":"local:Show","scope":"season","season":1,"watched":true,"episodes":[{"season":1,"episode":1},{"season":1,"episode":2}]}""",
      server.takeRequest().body.readUtf8(),
    )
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
