package cz.stremiooffline.tv.data

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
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
  fun clearDevicePreferences() {
    preferences().deviceStreamSort = null
    preferences().deviceStreamSortAway = null
    preferences().deviceName = null
    preferences().updateOfferShownAt = null
    preferences().updateLastCheckAt = null
    preferences().updateFailedVersion = null
    preferences().updateFailedAt = null
    preferences().updateFailureCount = 0
    preferences().updateFailedReason = null
    preferences().updateStagedVersion = null
    preferences().updateSessionId = null
    preferences().updateNeedsConfirmation = null
    preferences().updateServerOrigin = null
    preferences().updateInstallToken = null
    preferences().updateCheckResult = null
    preferences().updateCheckAttemptedAt = null
    preferences().updateCheckCheckedAt = null
  }

  @Test
  fun `autoUpdate defaults to true and round trips`() {
    val preferences = preferences()

    assertTrue(preferences.autoUpdate)
    preferences.autoUpdate = false
    assertFalse(preferences.autoUpdate)
    preferences.autoUpdate = true
    assertTrue(preferences.autoUpdate)
  }

  @Test
  fun `nullable update fields round trip and null removes them`() {
    val preferences = preferences()
    preferences.updateOfferShownAt = 1L
    preferences.updateLastCheckAt = 2L
    preferences.updateFailedVersion = "0.7.272"
    preferences.updateFailedAt = 3L
    preferences.updateFailureCount = 2
    preferences.updateFailedReason = "Storage"
    preferences.updateStagedVersion = "0.7.273"
    preferences.updateSessionId = 17
    preferences.updateNeedsConfirmation = "0.7.273"
    preferences.updateServerOrigin = "https://example.test"
    preferences.updateInstallToken = 19L
    preferences.updateCheckResult = "ok"
    preferences.updateCheckAttemptedAt = 4L
    preferences.updateCheckCheckedAt = 5L

    assertEquals(1L, preferences.updateOfferShownAt)
    assertEquals(2L, preferences.updateLastCheckAt)
    assertEquals("0.7.272", preferences.updateFailedVersion)
    assertEquals(3L, preferences.updateFailedAt)
    assertEquals(2, preferences.updateFailureCount)
    assertEquals("Storage", preferences.updateFailedReason)
    assertEquals("0.7.273", preferences.updateStagedVersion)
    assertEquals(17, preferences.updateSessionId)
    assertEquals("0.7.273", preferences.updateNeedsConfirmation)
    assertEquals("https://example.test", preferences.updateServerOrigin)
    assertEquals(19L, preferences.updateInstallToken)
    assertEquals("ok", preferences.updateCheckResult)
    assertEquals(4L, preferences.updateCheckAttemptedAt)
    assertEquals(5L, preferences.updateCheckCheckedAt)

    preferences.updateOfferShownAt = null
    preferences.updateLastCheckAt = null
    preferences.updateFailedVersion = null
    preferences.updateFailedAt = null
    preferences.updateFailureCount = 0
    preferences.updateFailedReason = null
    preferences.updateStagedVersion = null
    preferences.updateSessionId = null
    preferences.updateNeedsConfirmation = null
    preferences.updateServerOrigin = null
    preferences.updateInstallToken = null
    preferences.updateCheckResult = null
    preferences.updateCheckAttemptedAt = null
    preferences.updateCheckCheckedAt = null

    assertNull(preferences.updateOfferShownAt)
    assertNull(preferences.updateLastCheckAt)
    assertNull(preferences.updateFailedVersion)
    assertNull(preferences.updateFailedAt)
    assertEquals(0, preferences.updateFailureCount)
    assertNull(preferences.updateFailedReason)
    assertNull(preferences.updateStagedVersion)
    assertNull(preferences.updateSessionId)
    assertNull(preferences.updateNeedsConfirmation)
    assertNull(preferences.updateServerOrigin)
    assertNull(preferences.updateInstallToken)
    assertNull(preferences.updateCheckResult)
    assertNull(preferences.updateCheckAttemptedAt)
    assertNull(preferences.updateCheckCheckedAt)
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
  fun `deviceStreamSortAway round trips under its own key and null removes it`() {
    val preferences = preferences()

    preferences.deviceStreamSort = "size-desc"
    preferences.deviceStreamSortAway = "rule:balanced"
    assertEquals("rule:balanced", preferences.deviceStreamSortAway)
    assertEquals("size-desc", preferences.deviceStreamSort)

    preferences.deviceStreamSortAway = null
    assertNull(preferences.deviceStreamSortAway)
    assertEquals("size-desc", preferences.deviceStreamSort)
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
