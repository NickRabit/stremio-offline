package cz.stremiooffline.tv.data

import cz.stremiooffline.tv.catalog.Streams
import cz.stremiooffline.tv.ui.player.similarSource
import kotlinx.coroutines.test.runTest
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class OnlineSourcesTest {
  private val server = MockWebServer()

  @After fun shutdown() = server.shutdown()

  private fun client(widevine: Boolean = true): ApiClient {
    server.start()
    val address = ServerAddress.parse(server.url("/").toString())!!
    val memory = object : SessionPersistence {
      override fun loadSession(origin: String): String? = null
      override fun saveSession(origin: String, token: String?) = Unit
      override fun loadDevice(origin: String): String? = null
      override fun saveDevice(origin: String, token: String?) = Unit
    }
    return ApiClient(address, CookieStore(address.origin, memory), protectedPlayback = { widevine })
  }

  private val listing = """[
    {"sourceId":"s1","kind":"unsupported","playable":false,"onlineOnly":true,"title":"1080p CZ","stableKey":"o:1","online":{"version":1,"kind":"online-drm","provider":"demo","assetId":"a","sourceId":"film","drm":["widevine","fairplay"]}},
    {"sourceId":"s2","kind":"unsupported","playable":false,"onlineOnly":true,"online":{"version":1,"kind":"online-drm","provider":"demo","assetId":"a","sourceId":"film","drm":["fairplay"]}},
    {"sourceId":"s3","kind":"unsupported","playable":false,"onlineOnly":true,"online":{"version":1,"kind":"online-drm","provider":"demo","assetId":"a","sourceId":"film"}},
    {"sourceId":"s4","kind":"unsupported","playable":false,"onlineOnly":true},
    {"sourceId":"s5","kind":"remote","playable":true}]"""

  @Test
  fun `a film protected by Widevine is offered on a television that has it`() = runTest {
    server.enqueue(MockResponse().setBody(listing))
    val rows = client().streams("movie", "tt1", null)
    assertEquals(listOf("online:s1", "online:s3", "s5"), Streams.offeredStreams(rows).map { it.sourceId })
    val online = rows.first()
    assertTrue(online.playable)
    assertEquals("ONLINE", Streams.streamBadge(online))
    assertFalse("it cannot be saved", Streams.canQueue(online, debridConfigured = true))
    assertFalse("nor read ahead", Streams.inspectable(online))
  }

  @Test
  fun `a television without the protection is offered nothing it cannot play`() = runTest {
    server.enqueue(MockResponse().setBody(listing))
    assertEquals(listOf("s5"), Streams.offeredStreams(client(widevine = false).streams("movie", "tt1", null)).map { it.sourceId })
  }

  @Test
  fun `an online film is started, kept alive and ended in its own place on the server`() = runTest {
    server.enqueue(MockResponse().setResponseCode(201).setBody("""{"id":"p1","manifestUrl":"/api/online/p1/manifest.mpd","licenseUrl":"/api/online/p1/license","drm":"widevine","protocol":"dash"}"""))
    repeat(3) { server.enqueue(MockResponse().setBody("{}")) }
    val api = client()
    val started = api.startPlayback("online:s1", ClientCapabilitiesDto(), 5.0, emptyList(), null, null, false, null, null, emptyList())
    assertEquals(PlaybackDescriptorDto(id = "online:p1", mode = "online", url = "/api/online/p1/manifest.mpd", licenseUrl = "/api/online/p1/license"), started)
    api.pingPlayback(started.id, paused = true)
    api.deletePlayback(started.id)
    api.pingPlayback("p2", paused = null)
    val sent = List(4) { server.takeRequest() }
    assertEquals(listOf("POST /api/online", "POST /api/online/p1/ping", "DELETE /api/online/p1", "POST /api/playback/p2/ping"), sent.map { "${it.method} ${it.path}" })
    assertEquals("""{"sourceId":"s1","drm":"widevine"}""", sent.first().body.readUtf8())
  }

  @Test
  fun `an online film neither stands in for a lost source nor gets one`() {
    val file = StreamDto(sourceId = "a", kind = "remote", playable = true, title = "Film 1080p CZ", addonKey = "x")
    val online = file.copy(sourceId = "online:b", kind = ONLINE_KIND)
    assertEquals("c", similarSource(file, listOf(online, file.copy(sourceId = "c", title = "Film 1080p CZ BluRay")), null)?.sourceId)
    assertNull(similarSource(file, listOf(online), null))
    assertNull(similarSource(online, listOf(file), null))
  }
}
