package cz.stremiooffline.tv.update

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class UpdatePolicyTest {
  @Test
  fun `target accepts plain and v-prefixed semantic versions newer than the app`() {
    assertEquals("0.7.272", UpdatePolicy.target("0.7.271", "0.7.272"))
    assertEquals("0.7.272", UpdatePolicy.target("0.7.271", "v0.7.272"))
    assertEquals("0.8.0", UpdatePolicy.target("0.7.999", "0.8.0"))
  }

  @Test
  fun `target rejects equal older malformed and missing versions`() {
    assertNull(UpdatePolicy.target("0.7.271", "0.7.271"))
    assertNull(UpdatePolicy.target("0.7.271", "0.7.270"))
    assertNull(UpdatePolicy.target("0.7.271", "0.7.0"))
    assertNull(UpdatePolicy.target("0.7.271", "0.7.272-beta"))
    assertNull(UpdatePolicy.target("0.9.0", "1.0"))
    assertNull(UpdatePolicy.target("0.7.271", ""))
    assertNull(UpdatePolicy.target("0.7.271", null))
  }

  @Test
  fun `intervals are inclusive`() {
    assertTrue(UpdatePolicy.checkDue(null, 10))
    assertFalse(UpdatePolicy.checkDue(10, 10 + UpdatePolicy.CHECK_INTERVAL_MS - 1))
    assertTrue(UpdatePolicy.checkDue(10, 10 + UpdatePolicy.CHECK_INTERVAL_MS))

    assertFalse(UpdatePolicy.checkDue(10, 10 + UpdatePolicy.UNANSWERED_INTERVAL_MS - 1, answered = false))
    assertTrue(UpdatePolicy.checkDue(10, 10 + UpdatePolicy.UNANSWERED_INTERVAL_MS, answered = false))

    assertTrue(UpdatePolicy.retryDue(null, 10))
    assertTrue(UpdatePolicy.retryDue(10, 9))
    assertFalse(UpdatePolicy.retryDue(10, 10 + UpdatePolicy.RETRY_INTERVAL_MS - 1))
    assertTrue(UpdatePolicy.retryDue(10, 10 + UpdatePolicy.RETRY_INTERVAL_MS))
    assertFalse(UpdatePolicy.retryDue(10, 10 + UpdatePolicy.RETRY_INTERVAL_MS, attempts = 2))
    assertTrue(UpdatePolicy.retryDue(10, 10 + UpdatePolicy.MAX_RETRY_INTERVAL_MS, attempts = 2))

    assertTrue(UpdatePolicy.offerDue(null, 10))
    assertFalse(UpdatePolicy.offerDue(10, 10 + UpdatePolicy.OFFER_INTERVAL_MS - 1))
    assertTrue(UpdatePolicy.offerDue(10, 10 + UpdatePolicy.OFFER_INTERVAL_MS))
  }

  @Test
  fun `the idle backup waits for the screen to go off for a day`() {
    assertEquals(IdleStep.Wait, UpdatePolicy.idleStep(current = true, ageMs = 0, interactive = true))
    assertEquals(IdleStep.Install, UpdatePolicy.idleStep(current = true, ageMs = UpdatePolicy.IDLE_INSTALL_WINDOW_MS, interactive = false))
    assertEquals(IdleStep.Drop, UpdatePolicy.idleStep(current = true, ageMs = UpdatePolicy.IDLE_INSTALL_WINDOW_MS + 1, interactive = true))
    assertEquals(IdleStep.Drop, UpdatePolicy.idleStep(current = true, ageMs = -1, interactive = false))
    assertEquals(IdleStep.Drop, UpdatePolicy.idleStep(current = false, ageMs = 0, interactive = false))
  }

  @Test
  fun `silent commits are available only on API 31 and when playback would be released`() {
    for (userLeaving in listOf(false, true)) {
      for (interactive in listOf(false, true)) {
        for (dreaming in listOf(false, true)) {
          assertFalse(UpdatePolicy.installOnStop(30, userLeaving, interactive, dreaming))
        }
      }
    }
    assertTrue(UpdatePolicy.installOnStop(31, userLeaving = true, screenInteractive = true, dreaming = false))
    assertTrue(UpdatePolicy.installOnStop(31, userLeaving = false, screenInteractive = false, dreaming = false))
    assertFalse(UpdatePolicy.installOnStop(31, userLeaving = true, screenInteractive = true, dreaming = true))
    assertFalse(UpdatePolicy.installOnStop(31, userLeaving = false, screenInteractive = true, dreaming = false))
  }

  @Test
  fun `download URL names the release tag and APK asset`() {
    assertEquals(
      "https://x/releases/download/v0.7.272/stremio-offline-tv-0.7.272.apk",
      UpdatePolicy.downloadUrl("https://x/releases/download/", "0.7.272"),
    )
  }

  @Test
  fun `version distinguishes malformed values from valid current versions`() {
    assertEquals("0.7.272", UpdatePolicy.version("v0.7.272"))
    assertNull(UpdatePolicy.version("0.7.272-beta"))
    assertNull(UpdatePolicy.version("999999999999.0.0"))
  }
}
