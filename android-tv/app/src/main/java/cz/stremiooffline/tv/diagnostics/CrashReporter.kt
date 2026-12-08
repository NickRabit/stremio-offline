package cz.stremiooffline.tv.diagnostics

import java.io.File

object CrashReporter {
  private const val MARKER_NAME = "tv-crash.reported"

  suspend fun sendOnce(
    crashFile: File,
    appVersion: String,
    clientLog: suspend (level: String, message: String, context: Map<String, String>?) -> Unit,
  ): Boolean {
    if (!crashFile.isFile) return false
    val modified = crashFile.lastModified()
    if (modified <= 0L) return false
    val marker = File(crashFile.parentFile, MARKER_NAME)
    val reported = runCatching { marker.readText().trim().toLongOrNull() }.getOrNull()
    if (reported == modified) return false
    val summary = CrashSummary.parse(AppLog.readCrash(crashFile) ?: return false) ?: return false
    clientLog("ERROR", "App crashed in the previous run", summary + ("app" to appVersion))
    runCatching { marker.writeText(modified.toString()) }
    return true
  }
}
