package cz.stremiooffline.tv.data

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class TvPreferencesTest {

  private fun preferences(): TvPreferences =
    TvPreferences(ApplicationProvider.getApplicationContext<Context>())

  @Before
  fun clearDeviceStreamSort() {
    preferences().deviceStreamSort = null
    preferences().deviceName = null
  }

  @Test
  fun `deviceStreamSort round trips and null removes it`() {
    val preferences = preferences()

    preferences.deviceStreamSort = "size-asc"
    assertEquals("size-asc", preferences.deviceStreamSort)

    preferences.deviceStreamSort = null
    assertNull(preferences.deviceStreamSort)
  }

  @Test
  fun `deviceName round trips and null removes it`() {
    val preferences = preferences()

    preferences.deviceName = "Living room TV"
    assertEquals("Living room TV", preferences.deviceName)

    preferences.deviceName = null
    assertNull(preferences.deviceName)
  }
}
