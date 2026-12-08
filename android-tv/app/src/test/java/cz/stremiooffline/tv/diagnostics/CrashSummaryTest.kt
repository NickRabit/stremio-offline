package cz.stremiooffline.tv.diagnostics

import java.nio.file.Files
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class CrashSummaryTest {

  @Test
  fun `a crashText output names the exceptions, app frame and thread`() {
    val error = try {
      throwOuter()
    } catch (error: RuntimeException) {
      error
    }
    val file = AppLog.crashFile(Files.createTempDirectory("crash-summary").toFile())
    AppLog.writeCrash(file, "main", error)

    val summary = CrashSummary.parse(AppLog.readCrash(file)!!)!!

    assertEquals("java.lang.RuntimeException: outer", summary["exception"])
    assertEquals("java.lang.IllegalStateException: inner", summary["cause"])
    assertTrue(summary.getValue("at").startsWith("cz.stremiooffline."))
    assertTrue(summary.getValue("at").contains("CrashSummaryTest"))
    assertEquals("main", summary["thread"])
  }

  @Test
  fun `garbage and empty crash text produce no summary`() {
    assertNull(CrashSummary.parse(""))
    assertNull(CrashSummary.parse("not a crash"))
  }

  private fun throwOuter(): Nothing =
    throw RuntimeException("outer", IllegalStateException("inner"))
}
