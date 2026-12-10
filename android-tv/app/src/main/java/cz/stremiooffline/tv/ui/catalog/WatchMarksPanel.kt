package cz.stremiooffline.tv.ui.catalog

import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import cz.stremiooffline.tv.R
import cz.stremiooffline.tv.data.VideoDto
import cz.stremiooffline.tv.ui.detail.WatchMarks
import kotlinx.coroutines.launch

const val TagWatchMarksPanel = "watch_marks_panel"

fun watchMarksOptionTag(name: String): String = "watch_marks_option_$name"

@Composable
internal fun WatchMarksPanel(
  marks: WatchMarks,
  video: VideoDto,
  videos: List<VideoDto>,
  onDone: () -> Unit,
) {
  val scope = rememberCoroutineScope()
  val initialFocus = remember { FocusRequester() }
  val season = video.season
  val episode = video.episode
  val seasonWatchedText = if (season == 0) {
    stringResource(R.string.episodes_mark_specials_watched)
  } else {
    stringResource(R.string.episodes_mark_season_watched, season?.toString().orEmpty())
  }
  val seasonUnwatchedText = if (season == 0) {
    stringResource(R.string.episodes_mark_specials_unwatched)
  } else {
    stringResource(R.string.episodes_mark_season_unwatched, season?.toString().orEmpty())
  }

  fun close() {
    marks.returnFocusTo = video.id
    marks.panelFor = null
    onDone()
  }

  fun mark(actionScope: String, actionSeason: Int?, actionEpisode: Int?, watched: Boolean) {
    if (marks.busy) return
    marks.busy = true
    scope.launch {
      try {
        marks.mark(actionScope, actionSeason, actionEpisode, watched)
      } finally {
        close()
        marks.busy = false
      }
    }
  }

  SidePanel(
    title = stringResource(R.string.episodes_watched_menu),
    onClose = ::close,
    modifier = Modifier.testTag(TagWatchMarksPanel),
    initialFocus = initialFocus,
  ) {
    PanelOption(
      text = stringResource(
        if (marks.episodeWatched(video) == true) {
          R.string.media_server_unwatch
        } else {
          R.string.media_server_mark_watched
        },
      ),
      onClick = {
        mark("episode", season, episode, marks.episodeWatched(video) != true)
      },
      modifier = Modifier
        .focusRequester(initialFocus)
        .testTag(watchMarksOptionTag("episode")),
    )
    PanelOption(
      text = seasonWatchedText,
      onClick = { mark("season", season, null, true) },
      modifier = Modifier.testTag(watchMarksOptionTag("season_watched")),
    )
    PanelOption(
      text = seasonUnwatchedText,
      onClick = { mark("season", season, null, false) },
      modifier = Modifier.testTag(watchMarksOptionTag("season_unwatched")),
    )
    if (season != 0) {
      PanelOption(
        text = stringResource(
          R.string.episodes_mark_up_to_watched,
          video.numbered ?: video.label,
        ),
        onClick = { mark("upTo", season, episode, true) },
        modifier = Modifier.testTag(watchMarksOptionTag("up_to")),
      )
    }
    PanelOption(
      text = stringResource(R.string.episodes_mark_show_watched),
      onClick = { mark("title", null, null, true) },
      modifier = Modifier.testTag(watchMarksOptionTag("show_watched")),
    )
    PanelOption(
      text = stringResource(R.string.episodes_mark_show_unwatched),
      onClick = { mark("title", null, null, false) },
      modifier = Modifier.testTag(watchMarksOptionTag("show_unwatched")),
    )
  }
}
