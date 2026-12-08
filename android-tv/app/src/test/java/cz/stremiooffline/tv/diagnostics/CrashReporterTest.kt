package cz.stremiooffline.tv.diagnostics

import java.nio.file.Files
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class CrashReporterTest {

  @Test
  fun `the same crash is sent once and a newer crash is sent again`() = runTest {
    val file = AppLog.crashFile(Files.createTempDirectory("crash-reporter").toFile())
    val sent = mutableListOf<Triple<String, String, Map<String, String>?>>()
    suspend fun clientLog(level: String, message: String, context: Map<String, String>?): Boolean {
      sent += Triple(level, message, context)
      return true
    }

    AppLog.writeCrash(file, "main", RuntimeException("outer", IllegalStateException("inner")))
    assertTrue(CrashReporter.sendOnce(file, "1.2.3", ::clientLog))
    assertEquals(1, sent.size)
    assertEquals("ERROR", sent[0].first)
    assertEquals("App crashed in the previous run", sent[0].second)
    assertEquals("1.2.3", sent[0].third?.get("app"))
    assertTrue(sent[0].third?.containsKey("exception") == true)
    assertTrue(sent[0].third?.containsKey("cause") == true)
    assertTrue(sent[0].third?.containsKey("at") == true)
    assertTrue(sent[0].third?.containsKey("thread") == true)

    assertEquals(false, CrashReporter.sendOnce(file, "1.2.3", ::clientLog))
    assertEquals(1, sent.size)

    val previousModified = file.lastModified()
    AppLog.writeCrash(file, "main", IllegalStateException("new crash"))
    assertTrue(file.setLastModified(previousModified + 1_000))
    assertEquals(true, CrashReporter.sendOnce(file, "1.2.3", ::clientLog))
    assertEquals(2, sent.size)
  }

  @Test
  fun `a crash whose report failed is sent again on the next start`() = runTest {
    val file = AppLog.crashFile(Files.createTempDirectory("crash-reporter-retry").toFile())
    AppLog.writeCrash(file, "main", IllegalStateException("offline at start"))
    var attempts = 0
    var accept = false
    suspend fun clientLog(level: String, message: String, context: Map<String, String>?): Boolean {
      attempts++
      return accept
    }

    assertEquals(false, CrashReporter.sendOnce(file, "1.2.3", ::clientLog))
    accept = true
    assertEquals(true, CrashReporter.sendOnce(file, "1.2.3", ::clientLog))
    assertEquals(false, CrashReporter.sendOnce(file, "1.2.3", ::clientLog))
    assertEquals(2, attempts)
  }
}
