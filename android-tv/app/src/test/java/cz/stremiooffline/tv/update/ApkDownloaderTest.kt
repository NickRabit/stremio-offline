package cz.stremiooffline.tv.update

import java.io.File
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class ApkDownloaderTest {
  @get:Rule val temp = TemporaryFolder()

  private val server = MockWebServer()
  private val downloader = ApkDownloader()
  private lateinit var target: File

  @Before
  fun setUp() {
    server.start()
    target = File(temp.root, "updates/stremio-offline-tv-0.7.272.apk")
  }

  @After
  fun tearDown() {
    server.shutdown()
  }

  @Test
  fun `downloads the exact bytes without cookies and cleans the part file`() = runTest {
    val bytes = byteArrayOf(0, 1, 2, 3, 127, -1)
    server.enqueue(MockResponse().setBody(okio.Buffer().write(bytes)))

    assertEquals(DownloadResult.Done, downloader.download(server.url("/v0.7.272/stremio-offline-tv-0.7.272.apk").toString(), target))

    assertTrue(target.readBytes().contentEquals(bytes))
    assertFalse(File(target.path + ".part").exists())
    val request = server.takeRequest()
    assertEquals("/v0.7.272/stremio-offline-tv-0.7.272.apk", request.path)
    assertNull(request.getHeader("Cookie"))
  }

  @Test
  fun `follows a redirect to another path on the same server`() = runTest {
    server.enqueue(MockResponse().setResponseCode(302).setHeader("Location", server.url("/cdn/app.apk").toString()))
    server.enqueue(MockResponse().setBody("apk"))

    assertEquals(DownloadResult.Done, downloader.download(server.url("/release.apk").toString(), target))

    assertEquals("apk", target.readText())
    server.takeRequest()
    assertEquals("/cdn/app.apk", server.takeRequest().path)
  }

  @Test
  fun `404 and 500 leave no file`() = runTest {
    server.enqueue(MockResponse().setResponseCode(404))
    assertEquals(DownloadResult.NotFound, downloader.download(server.url("/missing").toString(), target))
    assertNoFiles()

    server.enqueue(MockResponse().setResponseCode(500))
    assertTrue(downloader.download(server.url("/failed").toString(), target) is DownloadResult.Failed)
    assertNoFiles()
  }

  @Test
  fun `oversized bodies fail with and without a content length`() = runTest {
    val small = ApkDownloader(maxBytes = 4)
    server.enqueue(MockResponse().setBody("12345"))
    assertEquals(DownloadResult.Failed("too large"), small.download(server.url("/length").toString(), target))
    assertNoFiles()

    server.enqueue(MockResponse().setChunkedBody("12345", 2))
    assertEquals(DownloadResult.Failed("too large"), small.download(server.url("/chunked").toString(), target))
    assertNoFiles()
  }

  @Test
  fun `cancelling while the body is throttled removes both files`() = runTest {
    server.enqueue(
      MockResponse()
        .setBody("x".repeat(200_000))
        .throttleBody(1, 10, TimeUnit.MILLISECONDS),
    )
    val job = launch(Dispatchers.IO) {
      val result = downloader.download(server.url("/slow.apk").toString(), target)
      assertTrue(result is DownloadResult.Failed)
    }
    server.takeRequest()
    Thread.sleep(80)
    job.cancelAndJoin()
    assertNoFiles()
  }

  private fun assertNoFiles() {
    assertFalse(target.exists())
    assertFalse(File(target.path + ".part").exists())
  }
}
