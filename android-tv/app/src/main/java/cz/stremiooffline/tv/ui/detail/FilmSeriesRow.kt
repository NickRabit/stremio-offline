package cz.stremiooffline.tv.ui.detail

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.Border
import androidx.tv.material3.ClickableSurfaceDefaults
import androidx.tv.material3.Glow
import androidx.tv.material3.Surface
import androidx.tv.material3.Text
import coil3.compose.AsyncImage
import cz.stremiooffline.tv.R
import cz.stremiooffline.tv.data.FilmSeriesDto
import cz.stremiooffline.tv.data.FilmSeriesPartDto
import cz.stremiooffline.tv.data.RelatedTitleDto
import cz.stremiooffline.tv.ui.components.CardRowInset
import cz.stremiooffline.tv.ui.sessionImageLoader
import cz.stremiooffline.tv.ui.theme.Tokens
import kotlinx.coroutines.android.awaitFrame

const val TagTitleExtrasFilmSeries = "title_extras_film_series"

fun filmSeriesPartTag(tmdbId: Long): String = "film_series_part_$tmdbId"

internal data class StateLine(
  val labels: List<Int>,
  val watched: Boolean,
  /** The part has no IMDb ID, so it cannot be opened or downloaded. */
  val noId: Boolean = false,
)

internal fun filmSeriesStateLine(part: FilmSeriesPartDto): StateLine {
  // A confirmed copy always shows: one server that could not be asked must not hide the library.
  val confirmed = listOfNotNull(
    R.string.film_series_local.takeIf { "local" in part.available },
    R.string.film_series_jellyfin.takeIf { "jellyfin" in part.available },
    R.string.film_series_emby.takeIf { "emby" in part.available },
    R.string.film_series_plex.takeIf { "plex" in part.available },
    R.string.film_series_remote.takeIf { part.available.any { it != "local" && it != "jellyfin" && it != "emby" && it != "plex" } },
  )
  val labels = when {
    // First, because the library lists a film from the moment one source of it is queued.
    part.download == "downloading" -> listOf(R.string.film_series_downloading)
    part.download != null -> listOf(R.string.film_series_queued)
    confirmed.isNotEmpty() -> confirmed
    !part.released -> listOf(R.string.film_series_unreleased)
    part.availabilityUnknown == true -> listOf(R.string.film_series_unknown)
    else -> listOf(R.string.film_series_missing)
  }
  return StateLine(labels, part.watched, noId = !part.current && part.id.isNullOrBlank() && part.availabilityUnknown != true)
}

internal fun FilmSeriesDto.hasFocusablePart(): Boolean = parts.any { it.isFocusable() }

internal fun FilmSeriesPartDto.isFocusable(): Boolean = !current && !id.isNullOrBlank()

@Composable
internal fun FilmSeriesRow(
  state: TitleExtrasState,
  series: FilmSeriesDto,
  imageUrl: (String?) -> String?,
  videosShown: Boolean,
  relatedShown: Boolean,
  onUpFromRows: () -> Unit,
  onRelated: (RelatedTitleDto) -> Unit,
) {
  val rowState = rememberLazyListState()
  val restoreId = state.restoreSeriesId?.takeIf { it == state.restoreRelatedId }
  val anchorIndex = restoreId?.let { id ->
    series.parts.indexOfFirst { it.id == id && it.isFocusable() }
  }?.takeIf { it >= 0 } ?: series.parts.indexOfFirst { it.isFocusable() }

  LaunchedEffect(series, state.restoreSeriesId, state.restoreRelatedId) {
    val wanted = state.restoreSeriesId ?: return@LaunchedEffect
    if (wanted != state.restoreRelatedId) return@LaunchedEffect
    val index = series.parts.indexOfFirst { it.id == wanted && it.isFocusable() }
    if (index >= 0) {
      rowState.scrollToItem(index)
      awaitFrame()
      runCatching { state.seriesFocus.requestFocus() }
      state.restoreRelatedId = null
      state.restoreSeriesId = null
    }
  }

  Text(
    stringResource(R.string.film_series_title),
    color = Tokens.Text,
    fontSize = 14.sp,
    fontWeight = FontWeight.Bold,
  )
  LazyRow(
    state = rowState,
    contentPadding = PaddingValues(horizontal = CardRowInset, vertical = 18.dp),
    horizontalArrangement = Arrangement.spacedBy(20.dp),
    modifier = Modifier
      .testTag(TagTitleExtrasFilmSeries)
      .onPreviewKeyEvent { event ->
        if (event.type != KeyEventType.KeyDown) return@onPreviewKeyEvent false
        when (event.key) {
          Key.DirectionUp -> when {
            videosShown -> runCatching { state.videoFocus.requestFocus() }.isSuccess
            state.cast.isNotEmpty() -> runCatching { state.castFocus.requestFocus() }.isSuccess
            else -> {
              onUpFromRows()
              true
            }
          }
          Key.DirectionDown -> (relatedShown && runCatching { state.relatedFocus.requestFocus() }.isSuccess) ||
            state.addonRows.focusFirst(follow = true)
          else -> false
        }
      },
  ) {
    itemsIndexed(series.parts, key = { index, part -> "${part.tmdbId}:$index" }) { index, part ->
      FilmSeriesCard(
        part = part,
        imageUrl = imageUrl(part.poster),
        onClick = if (part.isFocusable()) {
          {
            state.restoreSeriesId = part.id
            onRelated(
              RelatedTitleDto(
                type = "movie",
                id = part.id.orEmpty(),
                name = part.name,
                year = part.year,
                poster = part.poster,
              ),
            )
          }
        } else {
          null
        },
        modifier = if (index == anchorIndex) Modifier.focusRequester(state.seriesFocus) else Modifier,
      )
    }
  }
}

@Composable
internal fun FilmSeriesCard(
  part: FilmSeriesPartDto,
  imageUrl: String?,
  onClick: (() -> Unit)?,
  modifier: Modifier = Modifier,
) {
  var focused by remember { mutableStateOf(false) }
  val scale by animateFloatAsState(if (focused) 1.06f else 1f, label = "film-series-card-scale")
  val shape = RoundedCornerShape(10.dp)
  val cardModifier = modifier
    .width(110.dp)
    .height(165.dp)
    .graphicsLayer {
      scaleX = scale
      scaleY = scale
      transformOrigin = TransformOrigin(0.5f, 0f)
    }
    .testTag(filmSeriesPartTag(part.tmdbId))
    .onFocusChanged { focused = it.isFocused }

  Column(Modifier.width(110.dp)) {
    if (onClick != null) {
      Surface(
        onClick = onClick,
        modifier = cardModifier,
        shape = ClickableSurfaceDefaults.shape(shape),
        scale = ClickableSurfaceDefaults.scale(focusedScale = 1f),
        glow = ClickableSurfaceDefaults.glow(focusedGlow = Glow(Tokens.Accent2.copy(alpha = 0.35f), 18.dp)),
        border = ClickableSurfaceDefaults.border(
          border = Border.None,
          focusedBorder = Border(BorderStroke(2.dp, Tokens.Accent2), shape = shape),
        ),
        colors = ClickableSurfaceDefaults.colors(
          containerColor = Tokens.Panel2,
          focusedContainerColor = Tokens.Panel2,
        ),
      ) {
        FilmSeriesPoster(part, imageUrl)
      }
    } else {
      Box(
        cardModifier
          .then(if (part.current) Modifier.border(2.dp, Tokens.Accent2, shape) else Modifier)
          .clip(shape)
          .background(Tokens.Panel2),
      ) {
        FilmSeriesPoster(part, imageUrl)
      }
    }

    Spacer(Modifier.height(12.dp))
    Text(
      part.name,
      color = if (focused) Tokens.Text else Tokens.Text.copy(alpha = 0.82f),
      fontSize = 10.5.sp,
      fontWeight = FontWeight.SemiBold,
      maxLines = 1,
      overflow = TextOverflow.Ellipsis,
      modifier = Modifier.fillMaxWidth(),
    )
    part.year?.trim()?.takeIf { it.isNotEmpty() }?.let { year ->
      Text(
        year,
        color = Tokens.Muted,
        fontSize = 9.5.sp,
        maxLines = 1,
        modifier = Modifier.fillMaxWidth(),
      )
    }
    val stateLine = filmSeriesStateLine(part)
    Text(
      stateLine.labels.map { stringResource(it) }.joinToString(", "),
      color = Tokens.Muted,
      fontSize = 9.5.sp,
      lineHeight = 12.sp,
      maxLines = 2,
      overflow = TextOverflow.Ellipsis,
      modifier = Modifier.fillMaxWidth(),
    )
    if (stateLine.noId) {
      Text(
        stringResource(R.string.film_series_no_id),
        color = Tokens.Muted,
        fontSize = 9.5.sp,
        lineHeight = 12.sp,
        maxLines = 4,
        overflow = TextOverflow.Ellipsis,
        modifier = Modifier.fillMaxWidth(),
      )
    }
    if (stateLine.watched) {
      Text(
        stringResource(R.string.film_series_watched),
        color = Tokens.Green,
        fontSize = 9.5.sp,
        maxLines = 1,
        modifier = Modifier.fillMaxWidth(),
      )
    }
  }
}

@Composable
private fun FilmSeriesPoster(part: FilmSeriesPartDto, imageUrl: String?) {
  Box(Modifier.fillMaxSize().background(Tokens.Panel2)) {
    if (imageUrl != null) {
      AsyncImage(
        model = imageUrl,
        contentDescription = null,
        imageLoader = sessionImageLoader(),
        contentScale = ContentScale.Crop,
        modifier = Modifier.fillMaxSize(),
      )
    } else {
      Text(
        part.name,
        color = Tokens.Text,
        fontSize = 11.sp,
        fontWeight = FontWeight.Bold,
        modifier = Modifier.align(Alignment.Center).padding(8.dp),
      )
    }
    if (part.current) {
      Text(
        stringResource(R.string.film_series_current),
        color = Tokens.Bg,
        fontSize = 9.sp,
        fontWeight = FontWeight.Bold,
        modifier = Modifier
          .align(Alignment.BottomStart)
          .padding(8.dp)
          .clip(RoundedCornerShape(999.dp))
          .background(Tokens.Accent2)
          .padding(horizontal = 7.dp, vertical = 3.dp),
      )
    }
  }
}
