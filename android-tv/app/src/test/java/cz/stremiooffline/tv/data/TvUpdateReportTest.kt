package cz.stremiooffline.tv.data

import cz.stremiooffline.tv.BuildConfig
import cz.stremiooffline.tv.update.UpdateCheck
import cz.stremiooffline.tv.update.UpdateFailure
import cz.stremiooffline.tv.update.UpdateState
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [31])
class TvUpdateReportTest {
  @Test
  fun `a failed check cannot replace the installed version with the target`() {
    val check = UpdateCheck(UpdateCheck.UNAVAILABLE, 200, 100)
    val report = tvUpdateReport(UpdateState.Ready("9.0.0", true), check, "blocked")
    assertEquals(BuildConfig.VERSION_NAME, report.getValue("installed").jsonPrimitive.content)
    assertEquals("9.0.0", report.getValue("target").jsonPrimitive.content)
    assertEquals("ready", report.getValue("phase").jsonPrimitive.content)
    assertEquals("unavailable", report.getValue("check").jsonPrimitive.content)
    assertEquals("100", report.getValue("checkedAt").jsonPrimitive.content)
    assertEquals(JsonNull, report.getValue("failure"))
  }

  @Test
  fun `reports distinguish no check and verification failure`() {
    val check = UpdateCheck(UpdateCheck.UNKNOWN, null, null)
    val idle = tvUpdateReport(UpdateState.Current, check, "unknown")
    assertEquals(JsonNull, idle.getValue("target"))
    assertEquals(JsonNull, idle.getValue("checkedAt"))
    val failed = tvUpdateReport(UpdateState.Failed("9.0.0", UpdateFailure.Verify), check, "allowed")
    assertEquals("verification", failed.getValue("failure").jsonPrimitive.content)
  }

  @Test
  fun `a requested check carries its one-use request id`() {
    val id = "a".repeat(24)
    val report = tvUpdateReport(UpdateState.Current, UpdateCheck(UpdateCheck.CHECKING, 200, 100), "allowed", id)
    assertEquals(id, report.getValue("requestId").jsonPrimitive.content)
  }
}
