package cz.stremiooffline.tv.ui.detail

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.ClickableSurfaceDefaults
import androidx.tv.material3.Surface
import androidx.tv.material3.Text
import coil3.compose.AsyncImage
import cz.stremiooffline.tv.R
import cz.stremiooffline.tv.data.VideoDto
import cz.stremiooffline.tv.ui.catalog.episodeCardTag
import cz.stremiooffline.tv.ui.catalog.seasonChipTag
import cz.stremiooffline.tv.ui.catalog.seasonsOf
import cz.stremiooffline.tv.ui.components.CardRowInset
import cz.stremiooffline.tv.ui.components.WideCard
import cz.stremiooffline.tv.ui.sessionImageLoader
import cz.stremiooffline.tv.ui.theme.Tokens
import kotlinx.coroutines.android.awaitFrame

@Composable
internal fun SeriesRows(
  videos: List<VideoDto>,
  season: Int?,
  onSeason: (Int) -> Unit,
  resumeEpisode: VideoDto?,
  focusVideo: VideoDto?,
  seriesPosition: Double,
  seriesDuration: Double,
  imageUrl: (String?) -> String?,
  onSelect: (VideoDto) -> Unit,
  focusRequester: FocusRequester,
  seasonFocus: FocusRequester,
  extras: TitleExtrasState,
  onUpFromSeasons: (() -> Boolean)? = null,
  onEpisodeFocused: (VideoDto) -> Unit = {},
  onNearEnd: () -> Unit = {},
  onMenu: ((VideoDto) -> Unit)? = null,
  onLongPress: ((VideoDto) -> Unit)? = null,
  cardTag: (VideoDto) -> String = ::episodeCardTag,
  /** A card's own progress and finished mark, when every episode keeps its own position; left
   *  null, only [resumeEpisode] shows progress and the episodes before it read as finished. */
  cardProgress: ((VideoDto) -> Float?)? = null,
  cardCompleted: ((VideoDto) -> Boolean?)? = null,
  hideSpoilers: Boolean = false,
  seasonPosters: Map<Int, String> = emptyMap(),
  ratings: Map<String, EpisodeRating> = emptyMap(),
  returnFocusTo: String? = null,
  onFocusReturned: () -> Unit = {},
) {
  val seasons = seasonsOf(videos)
  val current = season ?: seasons.firstOrNull()
  val posterTabs = seasons.any { seasonPosters[it] != null }
  val seasonState = remember { LazyListState() }
  var focusedSeason by remember { mutableIntStateOf(seasons.indexOf(current)) }
  // The season also changes without the remote: the player goes on to the next one.
  LaunchedEffect(current, seasons.size) { focusedSeason = seasons.indexOf(current) }
  LaunchedEffect(focusedSeason) {
    if (focusedSeason >= 0) seasonState.animateScrollToItem(focusedSeason)
  }
  LazyRow(
    state = seasonState,
    // The tabs' own padding lines their text up with the cards below.
    contentPadding = PaddingValues(horizontal = CardRowInset - SeasonTabPadding),
    horizontalArrangement = Arrangement.spacedBy(4.dp),
    modifier = Modifier.onPreviewKeyEvent { event ->
      if (event.type != KeyEventType.KeyDown) return@onPreviewKeyEvent false
      when (event.key) {
        Key.DirectionDown -> runCatching { focusRequester.requestFocus() }.isSuccess
        Key.DirectionUp -> onUpFromSeasons?.invoke() ?: false
        else -> false
      }
    },
  ) {
    itemsIndexed(seasons, key = { _, value -> value }) { index, value ->
      SeasonTab(
        text = if (value == 0) stringResource(R.string.episodes_specials) else stringResource(R.string.episodes_season_number, value.toString()),
        number = value,
        poster = seasonPosters[value],
        posterTabs = posterTabs,
        imageUrl = imageUrl,
        current = value == current,
        onClick = { onSeason(value) },
        modifier = Modifier
          .testTag(seasonChipTag(value))
          .then(if (index == focusedSeason) Modifier.focusRequester(seasonFocus) else Modifier)
          .onFocusChanged { if (it.hasFocus) focusedSeason = index },
      )
    }
  }
  val episodes = videos.filter { it.season == current }.ifEmpty { videos }
  // The episode the detail stands for (the one to continue) is in view from the start, not only
  // once focus walks down to the row; while the viewer moves inside the row, focus scrolls it.
  val episodeState = remember(current) { LazyListState() }
  var episodesFocused by remember { mutableStateOf(false) }
  val focusIndex = episodes.indexOfFirst { focusVideo?.id != null && it.id == focusVideo.id }
  val focusAnchor = focusIndex.takeIf { it >= 0 } ?: episodes.indices.firstOrNull()
  // A focus return names a card of this row: bring it into the row so its own effect can take
  // focus, and drop a request whose card is not in the season on screen, so it cannot fire later.
  LaunchedEffect(returnFocusTo, current) {
    if (returnFocusTo == null) return@LaunchedEffect
    val target = episodes.indexOfFirst { it.id == returnFocusTo }
    when {
      target < 0 -> onFocusReturned()
      episodeState.layoutInfo.visibleItemsInfo.none { it.index == target } -> episodeState.scrollToItem(target)
    }
  }
  LaunchedEffect(current, focusIndex) {
    // One earlier card stays fully in view, so the row still reads as a sequence.
    if (focusIndex > 1 && !episodesFocused) episodeState.scrollToItem(focusIndex - 1)
  }
  LazyRow(
    state = episodeState,
    contentPadding = PaddingValues(horizontal = CardRowInset),
    horizontalArrangement = Arrangement.spacedBy(18.dp),
    modifier = Modifier
      .onFocusChanged { episodesFocused = it.hasFocus }
      .onPreviewKeyEvent { event ->
        if (event.type == KeyEventType.KeyDown && event.key == Key.DirectionUp) {
          runCatching { seasonFocus.requestFocus() }.isSuccess
        } else {
          false
        }
      }
      .downIntoExtras(extras),
  ) {
    itemsIndexed(episodes, key = { _, video -> video.id ?: video.label }) { index, video ->
      val returnFocus = remember(video.id) { FocusRequester() }
      LaunchedEffect(returnFocusTo, video.id) {
        if (returnFocusTo != null && returnFocusTo == video.id) {
          awaitFrame()
          runCatching { returnFocus.requestFocus() }
          onFocusReturned()
        }
      }
      val resumeIndex = episodes.indexOfFirst { resumeEpisode != null && it.id != null && it.id == resumeEpisode.id }
      val progress = if (cardProgress != null) {
        cardProgress(video)
      } else if (video.id != null && video.id == resumeEpisode?.id && seriesDuration > 0) {
        (seriesPosition / seriesDuration).toFloat()
      } else {
        null
      }
      val ownCompleted = cardCompleted?.invoke(video)
      val completed = ownCompleted ?: (resumeIndex >= 0 && index < resumeIndex)
      val spoilerHidden = hideSpoilers && ownCompleted != true && (progress == null || progress <= 0f)
      val rating = if (spoilerHidden) null else video.id?.let(ratings::get)
      WideCard(
        label = video.numbered ?: video.label,
        caption = video.title ?: video.name,
        imageUrl = imageUrl(video.thumbnail),
        progress = progress,
        completed = completed,
        // Only the episode's own mark or progress reveals it: the finished mark guessed from
        // the resume position says nothing about episodes a viewer may have skipped.
        spoilerHidden = spoilerHidden,
        ratingLabel = rating?.let { ratingText(it.rating, LocalConfiguration.current.locales[0]) },
        cardTag = cardTag(video),
        selected = index == focusIndex,
        onClick = { onSelect(video) },
        onLongClick = onLongPress?.let { action -> { action(video) } },
        modifier = Modifier
          .then(if (index == focusAnchor) Modifier.focusRequester(focusRequester) else Modifier)
          .then(
            if (returnFocusTo != null && returnFocusTo == video.id) {
              Modifier.focusRequester(returnFocus)
            } else {
              Modifier
            },
          )
          .onFocusChanged {
            if (it.isFocused) {
              onEpisodeFocused(video)
              if (index >= episodes.size - 2) onNearEnd()
            }
          }
          .onPreviewKeyEvent { event ->
            val action = onMenu ?: onLongPress
            if (event.type == KeyEventType.KeyDown && (event.key == Key.Menu || event.key == Key.Info) && action != null) {
              action(video)
              true
            } else {
              false
            }
          },
      )
    }
  }
}
private val SeasonTabPadding = 14.dp

internal fun seasonPosterTag(season: Int): String = "season_poster_$season"

/** One season in the picker: plain text, the current season underlined, the focused one filled. */
@Composable
private fun SeasonTab(
  text: String,
  number: Int,
  poster: String?,
  posterTabs: Boolean,
  imageUrl: (String?) -> String?,
  current: Boolean,
  onClick: () -> Unit,
  modifier: Modifier = Modifier,
) {
  var focused by remember { mutableStateOf(false) }
  val shape = RoundedCornerShape(if (posterTabs) 8.dp else 999.dp)
  Surface(
    onClick = onClick,
    modifier = modifier.onFocusChanged { focused = it.isFocused },
    shape = ClickableSurfaceDefaults.shape(shape = shape),
    scale = ClickableSurfaceDefaults.scale(focusedScale = 1.04f),
    colors = ClickableSurfaceDefaults.colors(
      containerColor = Color.Transparent,
      focusedContainerColor = Tokens.Accent,
    ),
  ) {
    Column(
      Modifier.padding(horizontal = if (posterTabs) 6.dp else SeasonTabPadding, vertical = 6.dp),
      horizontalAlignment = Alignment.CenterHorizontally,
    ) {
      if (posterTabs) {
        Box(
          Modifier
            .width(56.dp)
            .height(84.dp)
            .clip(RoundedCornerShape(6.dp))
            .background(Tokens.Panel2),
          contentAlignment = Alignment.Center,
        ) {
          if (poster == null) {
            Text(number.toString(), color = if (focused || current) Tokens.Text else Tokens.Muted, fontSize = 20.sp, fontWeight = FontWeight.Bold)
          } else {
            AsyncImage(
              model = imageUrl(poster),
              contentDescription = null,
              imageLoader = sessionImageLoader(),
              contentScale = ContentScale.Crop,
              modifier = Modifier.fillMaxSize().testTag(seasonPosterTag(number)),
            )
          }
        }
        Spacer(Modifier.height(5.dp))
      }
      Text(
        text,
        color = if (focused || current) Tokens.Text else Tokens.Muted,
        fontSize = 13.sp,
        fontWeight = if (current) FontWeight.Bold else FontWeight.Medium,
        maxLines = 1,
      )
      Spacer(Modifier.height(3.dp))
      Box(
        Modifier
          .width(18.dp)
          .height(2.dp)
          .background(if (current && !focused) Tokens.Accent else Color.Transparent, shape),
      )
    }
  }
}
