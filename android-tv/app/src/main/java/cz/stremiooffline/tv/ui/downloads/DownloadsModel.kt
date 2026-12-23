package cz.stremiooffline.tv.ui.downloads

import androidx.annotation.StringRes
import cz.stremiooffline.tv.R
import cz.stremiooffline.tv.data.DownloadDto
import kotlin.math.ceil
import kotlin.math.floor

/** Downloading, checking sources, or waiting for Real-Debrid. */
fun isActive(job: DownloadDto): Boolean = job.status in ActiveStatuses

/** The active jobs in queue order (`order`, then `id`), so a poll never shuffles rows. */
fun activeJobs(jobs: List<DownloadDto>): List<DownloadDto> =
  jobs.filter(::isActive).sortedWith(compareBy<DownloadDto> { it.order }.thenBy { it.id })

/** What the screen lists: the active jobs, then the failed ones, which wait for somebody to act. */
fun listedJobs(jobs: List<DownloadDto>): List<DownloadDto> =
  activeJobs(jobs) + jobs.filter { it.status == "failed" }.sortedWith(compareBy<DownloadDto> { it.order }.thenBy { it.id })

/** The text of a failure this client has a translation for; the rest point to the web, never raw English. */
@StringRes fun failureRes(job: DownloadDto): Int = when (job.errorKey) {
  "err.noMatchingSource" -> R.string.err_no_matching_source
  "err.sourceHttp" -> R.string.err_source_http
  "err.sourceConnectionLost" -> R.string.err_source_connection_lost
  "err.sourceStalled" -> R.string.err_source_stalled
  "err.noSpace" -> R.string.err_no_space
  "err.quotaSpent" -> R.string.err_quota_spent
  "err.downloadIncomplete" -> R.string.err_download_incomplete
  "err.libraryNotWritable" -> R.string.err_library_not_writable
  "err.chosenLibraryGone" -> R.string.err_chosen_library_gone
  "err.debridTimeout" -> R.string.err_debrid_timeout
  "err.mediaServerUnavailable" -> R.string.err_media_server_unavailable
  "err.storageUnresponsive" -> R.string.err_storage_unresponsive
  "err.downloadCleanupFailed" -> R.string.err_download_cleanup_failed
  "err.debridTokenMissing" -> R.string.err_debrid_token_missing
  "err.debridWrongEpisode" -> R.string.err_debrid_wrong_episode
  else -> R.string.tv_downloads_failed_other
}

fun hasActiveDownloads(jobs: List<DownloadDto>): Boolean = activeJobs(jobs).isNotEmpty()

private val ActiveStatuses = setOf("downloading", "checking", "waiting")

data class QueueCounts(val queued: Int, val paused: Int, val failed: Int)

/** queued = status "queued"; paused = "paused"; failed = "failed". Completed and active are not counted. */
fun queueCounts(jobs: List<DownloadDto>): QueueCounts = QueueCounts(
  queued = jobs.count { it.status == "queued" },
  paused = jobs.count { it.status == "paused" },
  failed = jobs.count { it.status == "failed" },
)

/** 0..100, floor. `waiting` -> `debridProgress` (coerced 0..100) or null;
 *  otherwise received/total when total > 0, else null. */
fun activePercent(job: DownloadDto): Int? {
  if (job.status == "waiting") return job.debridProgress?.coerceIn(0.0, 100.0)?.let(::floor)?.toInt()
  val total = job.total ?: return null
  if (total <= 0.0) return null
  return floor((job.received ?: 0.0) / total * 100.0).toInt().coerceIn(0, 100)
}

/** Sum of `speed` over active jobs with status "downloading". */
fun totalSpeed(jobs: List<DownloadDto>): Double =
  jobs.filter { it.status == "downloading" }.sumOf { it.speed ?: 0.0 }

/** Seconds left: (total - received) / speed, only for "downloading" with speed > 0 and total > 0. */
fun etaSeconds(job: DownloadDto): Double? {
  if (job.status != "downloading") return null
  val total = job.total ?: return null
  val speed = job.speed ?: return null
  if (total <= 0.0 || speed <= 0.0) return null
  return (total - (job.received ?: 0.0)) / speed
}

/** Same rounding as web `fmtEta` in web/src/download-format.ts. */
fun formatEta(seconds: Double): String {
  val whole = ceil(seconds).coerceAtLeast(0.0).toLong()
  if (whole < 60) return "$whole s"
  val minutes = ceil(whole / 60.0).toLong()
  return if (minutes < 60) "$minutes min" else "${minutes / 60} h ${minutes % 60} min"
}

@StringRes fun queueStatusRes(job: DownloadDto): Int = when (job.status) {
  "waiting" -> R.string.downloads_status_waiting
  "checking" -> R.string.downloads_status_checking
  "downloading" -> R.string.downloads_status_downloading
  "paused" -> R.string.downloads_status_paused
  "failed" -> R.string.downloads_status_failed
  else -> R.string.downloads_status_queued
}
