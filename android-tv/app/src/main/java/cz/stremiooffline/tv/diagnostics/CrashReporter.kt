package cz.stremiooffline.tv.diagnostics

import java.io.File

object CrashReporter {
  private const val MARKER_NAME = "tv-crash.reported"

  suspend fun sendOnce(
    crashFile: File,
    appVersion: String,
    clientLog: suspend (level: String, message: String, context: Map<String, String>?) -> Boolean,
  ): Boolean {
    if (!crashFile.isFile) return false
    val modified = crashFile.lastModified()
    if (modified <= 0L) return false
    val marker = File(crashFile.parentFile, MARKER_NAME)
    val reported = runCatching { marker.readText().trim().toLongOrNull() }.getOrNull()
    if (reported == modified) return false
    val summary = CrashSummary.parse(AppLog.readCrash(crashFile) ?: return false) ?: return false
    // Only a line the server took marks the crash: a television often starts before its network.
    if (!clientLog("ERROR", "App crashed in the previous run", summary + ("app" to appVersion))) return false
    runCatching { marker.writeText(modified.toString()) }
    return true
  }
}
