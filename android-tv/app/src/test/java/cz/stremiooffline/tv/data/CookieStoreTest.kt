package cz.stremiooffline.tv.data

import android.content.Context
import android.content.SharedPreferences
import androidx.test.core.app.ApplicationProvider
import okhttp3.Cookie
import okhttp3.Cookie.Companion.parse
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class CookieStoreTest {

  private class PlainStore(context: Context) : SessionStore(context) {
    private val context = context.applicationContext

    override fun openPrefs(): SharedPreferences =
      context.getSharedPreferences("cookie_store_test", Context.MODE_PRIVATE)

    override fun deleteMasterKey() {}
  }

  private val session = Cookie.Builder()
    .name(CookieStore.SESSION_COOKIE)
    .value("token")
    .hostOnlyDomain("nas")
    .path("/")
    .build()

  @Test
  fun `the cookie is returned to its own origin`() {
    val store = CookieStore("http://nas:8090", MemorySessionPersistence())
    store.saveFromResponse("http://nas:8090".toHttpUrl(), listOf(session))
    assertEquals(listOf(session), store.loadForRequest("http://nas:8090/api/x".toHttpUrl()))
  }

  @Test
  fun `another host and another scheme get nothing`() {
    val store = CookieStore("http://nas:8090", MemorySessionPersistence())
    store.saveFromResponse("http://nas:8090".toHttpUrl(), listOf(session))
    assertTrue(store.loadForRequest("http://other:8090/".toHttpUrl()).isEmpty())
    assertTrue(store.loadForRequest("https://nas:8090/".toHttpUrl()).isEmpty())
  }

  @Test
  fun `the device cookie is restored and sent only under api`() {
    val persistence = MemorySessionPersistence().apply {
      saveDevice("http://nas:8090", "nas.device")
    }
    val store = CookieStore("http://nas:8090", persistence)

    assertEquals("nas.device", store.currentDevice())
    assertEquals(
      listOf("nas.device"),
      store.loadForRequest("http://nas:8090/api/profiles".toHttpUrl()).map { it.value },
    )
    assertTrue(store.loadForRequest("http://nas:8090/assets/avatar.png".toHttpUrl()).isEmpty())
  }

  @Test
  fun `a response persists the device cookie for a later store`() {
    val persistence = MemorySessionPersistence()
    val url = "http://nas:8090/api/auth/device".toHttpUrl()
    val device = parse(url, "${CookieStore.DEVICE_COOKIE}=new-device; Path=/api; HttpOnly; Max-Age=3600")!!
    val store = CookieStore("http://nas:8090", persistence)
    store.saveFromResponse(url, listOf(device))

    assertEquals("new-device", persistence.loadDevice("http://nas:8090"))
    val restored = CookieStore("http://nas:8090", persistence)
    assertEquals(
      listOf("new-device"),
      restored.loadForRequest("http://nas:8090/api/profiles".toHttpUrl()).map { it.value },
    )
  }

  @Test
  fun `max age zero removes the persisted device cookie`() {
    val persistence = MemorySessionPersistence().apply {
      saveDevice("http://nas:8090", "old-device")
    }
    val url = "http://nas:8090/api/auth/logout".toHttpUrl()
    val cleared = parse(url, "${CookieStore.DEVICE_COOKIE}=; Path=/api; Max-Age=0")!!
    val store = CookieStore("http://nas:8090", persistence)
    store.saveFromResponse(url, listOf(cleared))

    assertNull(store.currentDevice())
    assertNull(persistence.loadDevice("http://nas:8090"))
    assertTrue(store.loadForRequest("http://nas:8090/api/profiles".toHttpUrl()).isEmpty())
  }

  @Test
  fun `clearing the session keeps the device cookie`() {
    val context: Context = ApplicationProvider.getApplicationContext()
    val persistence = PlainStore(context)
    val origin = "http://nas:8090"
    persistence.serverUrl = origin
    persistence.saveSession(origin, "session")
    persistence.saveDevice(origin, "device")

    persistence.clearSession()

    assertNull(persistence.loadSession(origin))
    assertEquals("device", persistence.loadDevice(origin))
    val restored = CookieStore(origin, persistence)
    assertEquals(
      listOf(CookieStore.DEVICE_COOKIE to "device"),
      restored.loadForRequest("$origin/api/profiles".toHttpUrl()).map { it.name to it.value },
    )

    persistence.clearDevice()
    assertNull(persistence.loadDevice(origin))
  }
}
