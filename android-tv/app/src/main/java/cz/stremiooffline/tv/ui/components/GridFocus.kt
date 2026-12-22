package cz.stremiooffline.tv.ui.components

import androidx.compose.foundation.focusGroup
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusDirection
import androidx.compose.ui.focus.focusProperties

/** A grid's focus group. Right on the last card of a row stays there: the nearest thing further
 *  right is a filter above the grid, which is not where the key points. */
fun Modifier.gridFocusGroup(): Modifier = focusProperties {
  onExit = { if (requestedFocusDirection == FocusDirection.Right) cancelFocusChange() }
}.focusGroup()
