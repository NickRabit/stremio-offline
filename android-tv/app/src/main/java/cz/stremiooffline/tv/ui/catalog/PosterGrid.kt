package cz.stremiooffline.tv.ui.catalog

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.itemsIndexed
import androidx.compose.foundation.lazy.grid.rememberLazyGridState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.unit.dp
import cz.stremiooffline.tv.data.MetaDto
import cz.stremiooffline.tv.ui.components.CardRowInset
import cz.stremiooffline.tv.ui.components.PosterCard
import cz.stremiooffline.tv.ui.components.gridFocusGroup
import kotlinx.coroutines.android.awaitFrame

internal fun posterGridColumns(widthDp: Float): Int =
  (((widthDp + 18f) / 128f).toInt()).coerceAtLeast(1)

/** The poster grid of the catalogue, an opened list and search: focus with the D-pad, ask for more
 *  when focus reaches the last row. A non-zero [restoreToken] focuses [restoreKey] through
 *  [restoreFocus], scrolling that card into view first when it is not composed. */
@Composable
fun PosterGrid(
  items: List<MetaDto>,
  imageUrl: (String?) -> String?,
  onOpen: (MetaDto) -> Unit,
  onNearEnd: () -> Unit,
  gridFocus: FocusRequester,
  firstItemFocus: FocusRequester? = null,
  restoreKey: String? = null,
  restoreFocus: FocusRequester? = null,
  restoreToken: Int = 0,
  modifier: Modifier = Modifier,
) {
  val gridState = rememberLazyGridState()
  LaunchedEffect(restoreToken) {
    if (restoreToken == 0) return@LaunchedEffect
    val key = restoreKey ?: return@LaunchedEffect
    val focus = restoreFocus ?: return@LaunchedEffect
    val index = items.indexOfFirst { posterKey(it) == key }
    if (index < 0) return@LaunchedEffect
    val target = if (index == 0 && firstItemFocus != null) firstItemFocus else focus
    if (gridState.layoutInfo.visibleItemsInfo.none { it.index == index }) {
      gridState.scrollToItem(index)
    }
    // The scrolled card is composed on a later frame; an unattached requester reports failure.
    repeat(4) {
      if (runCatching { target.requestFocus() }.getOrDefault(false)) return@LaunchedEffect
      awaitFrame()
    }
  }
  BoxWithConstraints(modifier) {
    val columns = posterGridColumns(maxWidth.value)
    LazyVerticalGrid(
      columns = GridCells.Fixed(columns),
      state = gridState,
      modifier = Modifier.focusRequester(gridFocus).gridFocusGroup(),
      // Room for the focused card's scale and glow so the first column is not clipped.
      contentPadding = PaddingValues(start = CardRowInset, top = 10.dp, end = CardRowInset, bottom = 40.dp),
      horizontalArrangement = Arrangement.spacedBy(18.dp),
      verticalArrangement = Arrangement.spacedBy(18.dp),
    ) {
      itemsIndexed(items, key = { _, item -> posterKey(item) }) { index, item ->
        val fallback = remember(item.id) { FocusRequester() }
        val requester = when {
          index == 0 && firstItemFocus != null -> firstItemFocus
          restoreFocus != null && posterKey(item) == restoreKey -> restoreFocus
          else -> fallback
        }
        PosterCard(
          name = item.name,
          imageUrl = imageUrl(item.poster ?: item.background),
          progress = null,
          cardTag = posterTag(item),
          onClick = { onOpen(item) },
          modifier = Modifier
            .focusRequester(requester)
            .onFocusChanged { if (it.isFocused && index >= items.size - columns) onNearEnd() },
        )
      }
    }
  }
}

fun posterKey(item: MetaDto): String = "${item.type}:${item.id}"

fun posterTag(item: MetaDto): String = "poster_${item.type ?: ""}_${item.id}"
