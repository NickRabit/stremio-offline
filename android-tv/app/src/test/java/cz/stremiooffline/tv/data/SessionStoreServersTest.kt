package cz.stremiooffline.tv.data

import android.content.Context
import android.content.SharedPreferences
import androidx.test.core.app.ApplicationProvider
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** The real store over a plain file: Robolectric has no Android Keystore. */
class PlainSessionStore(private val context: Context) : SessionStore(context) {
  val file: SharedPreferences get() = context.getSharedPreferences("plain", Context.MODE_PRIVATE)
  override fun openPrefs(): SharedPreferences = file
}

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class SessionStoreServersTest {

  private val store = PlainSessionStore(ApplicationProvider.getApplicationContext())
  private val home = "http://home:8090"
  private val cabin = "http://cabin:8090"

  @Test
  fun `each server keeps the accounts this TV remembers there`() {
    store.serverUrl = home
    store.saveDevice(home, "a")
    store.serverUrl = cabin
    store.saveDevice(cabin, "b")
    assertEquals("a", store.loadDevice(home))
    assertEquals("b", store.loadDevice(cabin))

    store.clearDevice()
    assertEquals("a", store.loadDevice(home))
    assertNull(store.loadDevice(cabin))
  }

  @Test
  fun `the device an older version stored is found, replaced and forgotten`() {
    fun old() = store.file.edit().clear().putString("server_url", home).putString("device", "old").putString("device_origin", home).commit()
    old()
    assertEquals("old", store.loadDevice(home))
    assertNull(store.loadDevice(cabin))
    store.saveDevice(cabin, "b")
    assertEquals("old", store.loadDevice(home))
    store.saveDevice(home, "new")
    assertEquals("new", store.loadDevice(home))

    old()
    store.clearDevice()
    assertNull(store.loadDevice(home))
  }
}
