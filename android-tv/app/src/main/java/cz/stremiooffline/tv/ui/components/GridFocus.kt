package cz.stremiooffline.tv.ui.components

import androidx.compose.foundation.focusGroup
import androidx.compose.foundation.gestures.animateScrollBy
import androidx.compose.foundation.lazy.grid.LazyGridState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusDirection
import androidx.compose.ui.focus.focusProperties
import kotlinx.coroutines.android.awaitFrame
import kotlinx.coroutines.flow.first

/** A grid's focus group. Right on the last card of a row stays there: the nearest thing further
 *  right is a filter above the grid, which is not where the key points. */
fun Modifier.gridFocusGroup(): Modifier = focusProperties {
  onExit = { if (requestedFocusDirection == FocusDirection.Right) cancelFocusChange() }
}.focusGroup()

/** Shows the whole [key] card once a closed detail bumps [returns]. The card the window picked first
 *  may still be scrolling into view, and that scroll leaves the restored one cut by the edge. */
@Composable
fun SettleOnReturn(grid: LazyGridState, returns: Int, key: String?) {
  val seen = remember(grid) { returns }
  LaunchedEffect(grid, returns) { if (returns != seen && key != null) grid.settleOn(key) }
}

private suspend fun LazyGridState.settleOn(key: String) {
  repeat(2) { awaitFrame() }
  snapshotFlow { isScrollInProgress }.first { !it }
  val card = layoutInfo.visibleItemsInfo.firstOrNull { it.key == key } ?: return
  val below = card.offset.y + card.size.height - (layoutInfo.viewportEndOffset - layoutInfo.afterContentPadding)
  val above = card.offset.y - layoutInfo.viewportStartOffset
  if (below > 0) animateScrollBy(below.toFloat()) else if (above < 0) animateScrollBy(above.toFloat())
}
