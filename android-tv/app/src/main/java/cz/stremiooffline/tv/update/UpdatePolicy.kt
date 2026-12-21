package cz.stremiooffline.tv.update

import cz.stremiooffline.tv.Versions
import cz.stremiooffline.tv.ui.player.releasePlaybackOnStop

object UpdatePolicy {
  const val CHECK_INTERVAL_MS = 30 * 60 * 1000L
  const val RETRY_INTERVAL_MS = 60 * 60 * 1000L
  const val MAX_RETRY_INTERVAL_MS = 6 * 60 * 60 * 1000L
  const val OFFER_INTERVAL_MS = 24 * 60 * 60 * 1000L
  const val COMMIT_DELAY_MS = 15 * 60_000L
  const val SCREEN_OFF_DELAY_MS = 60_000L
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

  fun checkDue(lastCheckAt: Long?, now: Long): Boolean =
    lastCheckAt == null || now - lastCheckAt >= CHECK_INTERVAL_MS

  fun retryDue(failedAt: Long?, now: Long, attempts: Int = 1): Boolean {
    val delay = if (attempts <= 1) RETRY_INTERVAL_MS else MAX_RETRY_INTERVAL_MS
    return failedAt == null || now - failedAt >= delay
  }

  fun offerDue(lastOfferAt: Long?, now: Long): Boolean =
    lastOfferAt == null || now - lastOfferAt >= OFFER_INTERVAL_MS

  fun silent(sdk: Int): Boolean = sdk >= SILENT_MIN_SDK

  fun installOnStop(sdk: Int, userLeaving: Boolean, screenInteractive: Boolean, dreaming: Boolean): Boolean =
    silent(sdk) && releasePlaybackOnStop(userLeaving, screenInteractive, dreaming)

  fun assetName(version: String): String = "stremio-offline-tv-$version.apk"

  fun downloadUrl(base: String, version: String): String =
    "${base.trimEnd('/')}/v$version/${assetName(version)}"
}
