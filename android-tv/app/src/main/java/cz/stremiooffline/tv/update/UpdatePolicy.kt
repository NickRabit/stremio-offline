package cz.stremiooffline.tv.update

import cz.stremiooffline.tv.Versions
import cz.stremiooffline.tv.ui.player.releasePlaybackOnStop

enum class IdleStep { Drop, Wait, Install }

object UpdatePolicy {
  const val CHECK_INTERVAL_MS = 30 * 60_000L
  /** A server that did not answer is asked again soon: a TV often wakes before its network. */
  const val UNANSWERED_INTERVAL_MS = 2 * 60_000L
  /** How often an open app looks whether a check is due. */
  const val CHECK_TICK_MS = 60_000L
  const val RETRY_INTERVAL_MS = 60 * 60 * 1000L
  const val MAX_RETRY_INTERVAL_MS = 6 * 60 * 60 * 1000L
  const val OFFER_INTERVAL_MS = 24 * 60 * 60 * 1000L
  const val COMMIT_DELAY_MS = 15 * 60_000L
  const val SCREEN_OFF_DELAY_MS = 60_000L
  /** How long a return from Android's dialog waits for its result. Home leaves none, while an accepted
   *  install brings the app back too and may take a slow TV a while. */
  const val DIALOG_RESULT_MS = 30_000L
  const val SETTLE_MS = 2_000L
  const val IDLE_INSTALL_WINDOW_MS = 24 * 60 * 60_000L
  const val SILENT_MIN_SDK = 31
  const val MAX_APK_BYTES = 100L * 1024 * 1024

  private val VERSION = Regex("^v?(\\d+)\\.(\\d+)\\.(\\d+)$")

  fun version(server: String?): String? {
    val match = VERSION.matchEntire(server ?: return null) ?: return null
    val major = match.groupValues[1].toIntOrNull() ?: return null
    val minor = match.groupValues[2].toIntOrNull() ?: return null
    val patch = match.groupValues[3].toIntOrNull() ?: return null
    if (minor > 999 || patch > 999 || major * 1_000_000L + minor * 1000L + patch > Int.MAX_VALUE) return null
    return "$major.$minor.$patch"
  }

  fun target(app: String, server: String?): String? =
    version(server)?.takeIf { Versions.code(it) > Versions.code(app) }

  fun checkDue(lastCheckAt: Long?, now: Long, answered: Boolean = true): Boolean =
    elapsed(lastCheckAt, now, if (answered) CHECK_INTERVAL_MS else UNANSWERED_INTERVAL_MS)

  fun retryDue(failedAt: Long?, now: Long, attempts: Int = 1): Boolean {
    return elapsed(failedAt, now, if (attempts <= 1) RETRY_INTERVAL_MS else MAX_RETRY_INTERVAL_MS)
  }

  fun offerDue(lastOfferAt: Long?, now: Long): Boolean = elapsed(lastOfferAt, now, OFFER_INTERVAL_MS)

  /** A stored time ahead of the clock was written while the clock was wrong, so it holds nothing back. */
  private fun elapsed(since: Long?, now: Long, intervalMs: Long): Boolean =
    since == null || now < since || now - since >= intervalMs

  /** What the idle-install backup does with one run. */
  fun idleStep(current: Boolean, ageMs: Long, interactive: Boolean): IdleStep = when {
    !current || ageMs !in 0L..IDLE_INSTALL_WINDOW_MS -> IdleStep.Drop
    interactive -> IdleStep.Wait
    else -> IdleStep.Install
  }

  fun silent(sdk: Int): Boolean = sdk >= SILENT_MIN_SDK

  fun installOnStop(sdk: Int, userLeaving: Boolean, screenInteractive: Boolean, dreaming: Boolean): Boolean =
    silent(sdk) && releasePlaybackOnStop(userLeaving, screenInteractive, dreaming)

  fun assetName(version: String): String = "stremio-offline-tv-$version.apk"

  fun downloadUrl(base: String, version: String): String =
    "${base.trimEnd('/')}/v$version/${assetName(version)}"
}
