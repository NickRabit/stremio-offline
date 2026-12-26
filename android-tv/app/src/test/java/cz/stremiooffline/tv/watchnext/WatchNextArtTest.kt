package cz.stremiooffline.tv.watchnext

import android.annotation.SuppressLint
import android.content.ContentProvider
import android.content.ContentUris
import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.database.MatrixCursor
import android.net.Uri
import android.provider.BaseColumns
import androidx.test.core.app.ApplicationProvider
import androidx.tvprovider.media.tv.TvContractCompat.WatchNextPrograms
import cz.stremiooffline.tv.data.ApiClient
import cz.stremiooffline.tv.data.CookieStore
import cz.stremiooffline.tv.data.MemorySessionPersistence
import cz.stremiooffline.tv.data.ServerAddress
import java.io.File
import java.io.FileNotFoundException
import java.security.MessageDigest
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okio.Buffer
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowContentResolver

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [30])
@SuppressLint("RestrictedApi")
class WatchNextArtTest {
  private val context = ApplicationProvider.getApplicationContext<Context>()
  private val server = MockWebServer()
  private val directory = File(context.filesDir, "watchnext")
  private var picture = "a picture".toByteArray()
  private var pictureStatus = 200
  private val launcher = LauncherRows()

  @Before
  fun start() {
    server.dispatcher = object : Dispatcher() {
      override fun dispatch(request: RecordedRequest): MockResponse =
        if (request.path!!.startsWith("/api/image/")) {
          // Without a length, as a server that streams the picture would send it.
          MockResponse().setResponseCode(pictureStatus).setChunkedBody(Buffer().write(picture), 64 * 1024)
        } else {
          MockResponse().setHeader("content-type", "application/json").setBody(
            """{"items":[{"kind":"resume-catalogue","key":"movie:tt1","type":"movie","id":"tt1","name":"A film",
              "title":"A film","poster":"$POSTER","progress":{"position":100,"duration":1000}}],"hasMore":false,"total":1}""",
          )
        }
    }
    server.start()
    ShadowContentResolver.registerProviderInternal(WatchNextPrograms.CONTENT_URI.authority, launcher)
  }

  @After
  fun stop() = server.shutdown()

  private fun publish(): Boolean = runBlocking {
    val address = ServerAddress.parse(server.url("/").toString())!!
    WatchNextPublisher.publish(context, ApiClient(address, CookieStore(address.origin, MemorySessionPersistence())))
  }

  private fun open(name: String) =
    context.contentResolver.openInputStream(Uri.parse("content://${context.packageName}.watchnextart/$name"))!!

  @Test
  fun `the launcher can open a published picture but nobody can work its name out`() {
    assertTrue(publish())

    val stored = directory.list()!!.single()
    assertArrayEquals(picture, open(stored).use { it.readBytes() })
    assertEquals(stored, Uri.parse(launcher.posterAddress()).lastPathSegment)
    val guessed = MessageDigest.getInstance("SHA-1").digest(POSTER.toByteArray())
      .joinToString("") { "%02x".format(it) } + ".jpg"
    assertThrows(FileNotFoundException::class.java) { open(guessed) }
  }

  @Test
  fun `a picture keeps its name between two rounds`() {
    publish()
    val first = directory.list()!!.toList()
    publish()
    assertEquals(first, directory.list()!!.toList())
  }

  @Test
  fun `a picture over the limit is not stored and the title is published without it`() {
    picture = ByteArray(8 * 1024 * 1024 + 1)
    assertTrue(publish())
    assertEquals(emptyList<String>(), directory.list()!!.toList())
    assertEquals("A film", launcher.rows.single().getAsString(WatchNextPrograms.COLUMN_TITLE))
    assertNull(launcher.posterAddress())
  }

  @Test
  fun `a row loses the address of a picture that is gone`() {
    directory.mkdirs()
    File(directory, "0".repeat(40) + ".jpg").writeText("from an older version")
    launcher.rows += ContentValues().apply {
      put(BaseColumns._ID, 1L)
      put(WatchNextPrograms.COLUMN_INTERNAL_PROVIDER_ID, "movie:tt1")
      put(WatchNextPrograms.COLUMN_BROWSABLE, 1)
      put(WatchNextPrograms.COLUMN_POSTER_ART_URI, "content://older/picture.jpg")
    }
    pictureStatus = 503
    assertTrue(publish())
    assertEquals("A film", launcher.rows.single().getAsString(WatchNextPrograms.COLUMN_TITLE))
    assertNull(launcher.posterAddress())

    pictureStatus = 200
    assertTrue(publish())
    assertArrayEquals(picture, open(Uri.parse(launcher.posterAddress()).lastPathSegment!!).use { it.readBytes() })
  }

  @Test
  fun `a secret that cannot be stored does not stop the row`() {
    assertTrue(File(context.filesDir, "watchnext-secret").mkdirs())
    assertTrue(publish())
    val first = launcher.posterAddress()
    assertArrayEquals(picture, open(Uri.parse(first).lastPathSegment!!).use { it.readBytes() })
    assertTrue(publish())
    assertEquals(first, launcher.posterAddress())
  }

  /** The television's own list, which changes only the columns an update names. */
  private class LauncherRows : ContentProvider() {
    val rows = mutableListOf<ContentValues>()

    fun posterAddress(): String? = rows.single().getAsString(WatchNextPrograms.COLUMN_POSTER_ART_URI)

    override fun onCreate() = true

    override fun query(uri: Uri, projection: Array<out String>?, selection: String?, args: Array<out String>?, order: String?): Cursor =
      MatrixCursor(projection!!).apply { rows.forEach { row -> addRow(projection.map { row.get(it) }) } }

    override fun insert(uri: Uri, values: ContentValues?): Uri {
      val id = rows.size + 1L
      rows += ContentValues(values).apply { put(BaseColumns._ID, id); put(WatchNextPrograms.COLUMN_BROWSABLE, 1) }
      return ContentUris.withAppendedId(uri, id)
    }

    override fun update(uri: Uri, values: ContentValues?, selection: String?, args: Array<out String>?): Int {
      rows.single { it.getAsLong(BaseColumns._ID) == ContentUris.parseId(uri) }.putAll(values)
      return 1
    }

    override fun delete(uri: Uri, selection: String?, args: Array<out String>?): Int =
      if (rows.removeAll { it.getAsLong(BaseColumns._ID) == ContentUris.parseId(uri) }) 1 else 0

    override fun getType(uri: Uri): String? = null
  }

  private companion object {
    const val POSTER = "/api/image/poster"
  }
}
