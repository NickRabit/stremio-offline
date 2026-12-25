package cz.stremiooffline.tv.ui.detail

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import android.widget.Toast
import cz.stremiooffline.tv.ui.retrying
import cz.stremiooffline.tv.R
import cz.stremiooffline.tv.data.ApiError
import cz.stremiooffline.tv.data.DetailApi
import cz.stremiooffline.tv.data.MarkEpisodeDto
import cz.stremiooffline.tv.data.MarkWatchedDto
import cz.stremiooffline.tv.data.VideoDto
import cz.stremiooffline.tv.data.WatchedPointDto
import cz.stremiooffline.tv.data.WatchedTitleDto
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch

private val CatalogueId = Regex("^(tt\\d+|tmdb:[1-9]\\d*)$")

private fun compareEpisodes(
  firstSeason: Int,
  firstEpisode: Int,
  secondSeason: Int,
  secondEpisode: Int,
): Int {
  if (firstSeason == secondSeason) return firstEpisode.compareTo(secondEpisode)
  if (firstSeason == 0) return 1
  if (secondSeason == 0) return -1
  return firstSeason.compareTo(secondSeason)
}

private fun markerCovers(marker: WatchedPointDto?, season: Int?, episode: Int?): Boolean {
  if (marker == null || season == null || episode == null) return false
  if (season == 0 || marker.season == 0) {
    return season == 0 &&
      marker.season == 0 &&
      compareEpisodes(season, episode, marker.season, marker.episode) <= 0
  }
  return compareEpisodes(season, episode, marker.season, marker.episode) <= 0
}

internal fun episodeWatched(
  answer: WatchedTitleDto?,
  season: Int?,
  episode: Int?,
): Boolean {
  if (answer?.enabled != true || answer.type != "series") return false
  if (season != null && episode != null) {
    val listed = answer.episodes.firstOrNull { it.season == season && it.episode == episode }
    if (listed != null) return listed.watched
  }
  return markerCovers(answer.floor, season, episode)
}

internal fun filmWatched(answer: WatchedTitleDto?): Boolean =
  answer?.enabled == true && answer.type == "movie" && answer.watched == true

@Stable
internal class WatchMarks(
  private val api: DetailApi,
  private val type: String,
  private val id: String,
  private val scope: CoroutineScope,
  private val localEpisodes: List<MarkEpisodeDto> = emptyList(),
) {
  var answer: WatchedTitleDto? by mutableStateOf(null)
  var panelFor: VideoDto? by mutableStateOf(null)
  var returnFocusTo: String? by mutableStateOf(null)
  var busy: Boolean by mutableStateOf(false)
  /** How many marks the server refused or never answered; each one shows a notice. */
  var failures: Int by mutableStateOf(0)
  /** Counts marks the server took, so whatever is derived from them (the title's status) reads again. */
  var marked: Int by mutableStateOf(0)

  private var sequence = 0
  private var shown = 0

  val active: Boolean get() = answer?.enabled == true

  fun episodeWatched(video: VideoDto): Boolean? {
    val season = video.season
    val episode = video.episode
    if (!active || season == null || episode == null) return null
    return episodeWatched(answer, season, episode)
  }

  fun filmWatched(): Boolean? = if (active) filmWatched(answer) else null

  fun filmUnwatchOnly(forgetKeys: List<String>): Boolean =
    active && filmWatched() == true && forgetKeys.isEmpty()

  fun reload() {
    if (!eligible) {
      answer = null
      return
    }
    val ticket = ++sequence
    scope.launch {
      try {
        retrying { api.watchedTitle(type, id) }?.let { accept(ticket, it) }
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (_: ApiError) {
      }
    }
  }

  suspend fun mark(scope: String, season: Int?, episode: Int?, watched: Boolean): Boolean {
    if (!active) return false
    val ticket = ++sequence
    return try {
      val next = api.markWatched(
        MarkWatchedDto(
          type = type,
          id = id,
          scope = scope,
          season = season,
          episode = episode,
          watched = watched,
          // Only an unbound library series names its own episodes; a bound one is read from the catalogue.
          episodes = localEpisodes.takeIf { type == "series" && id.startsWith("local:") && it.isNotEmpty() },
        ),
      )
      accept(ticket, next)
      marked++
      true
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (_: ApiError) {
      false
    }
  }

  /**
   * Sends a mark on the detail's own scope, so closing the panel that asked for it does not cancel
   * the request half way; a refused mark counts as a failure and the shown state is read again.
   */
  fun launchMark(markScope: String, season: Int?, episode: Int?, watched: Boolean) {
    if (busy || !active) return
    busy = true
    scope.launch {
      try {
        if (!mark(markScope, season, episode, watched)) {
          failures++
          reload()
        }
      } finally {
        busy = false
      }
    }
  }

  private val eligible: Boolean
    get() = (type == "movie" || type == "series") && (CatalogueId.matches(id) || id.startsWith("local:"))

  private fun accept(ticket: Int, next: WatchedTitleDto) {
    if (ticket < shown) return
    shown = ticket
    answer = next
  }
}

internal fun numberedWatchEpisodes(videos: List<VideoDto>?): List<MarkEpisodeDto> =
  videos.orEmpty().mapNotNull { video ->
    val season = video.season ?: return@mapNotNull null
    val episode = video.episode ?: return@mapNotNull null
    MarkEpisodeDto(season = season, episode = episode)
  }.distinct()

@Composable
internal fun rememberWatchMarks(
  api: DetailApi,
  type: String,
  id: String,
  restoreToken: Int = 0,
  videos: List<VideoDto>? = null,
): WatchMarks {
  // Built once per title and list, and only for a library series that sends it.
  val localEpisodes = remember(type, id, videos) {
    if (type == "series" && id.startsWith("local:")) numberedWatchEpisodes(videos) else emptyList()
  }
  val scope = rememberCoroutineScope()
  val context = LocalContext.current
  val marks = remember(api, type, id, localEpisodes) { WatchMarks(api, type, id, scope, localEpisodes) }
  // Read again whenever the player hands the detail back: an episode played to the end is watched.
  LaunchedEffect(marks, restoreToken) { marks.reload() }
  LaunchedEffect(marks, marks.failures) {
    if (marks.failures > 0) Toast.makeText(context, R.string.episodes_mark_failed, Toast.LENGTH_SHORT).show()
  }
  return marks
}
