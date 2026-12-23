package cz.stremiooffline.tv.ui.components

import androidx.annotation.StringRes
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.Text
import cz.stremiooffline.tv.R
import cz.stremiooffline.tv.ui.theme.Tokens

const val TagLoadErrorRetry = "load_error_retry"

/** A page whose content could not be read: what happened, and the one way on. [takeFocus] is off
 *  while the person is typing beside it. */
@Composable
fun LoadError(onRetry: () -> Unit, tag: String = TagLoadErrorRetry, @StringRes text: Int = R.string.detail_row_failed, takeFocus: Boolean = true) {
  // The placeholder that held the remote is gone, and the nearest thing left is an icon of the rail.
  val retry = remember { FocusRequester() }
  LaunchedEffect(Unit) { if (takeFocus) runCatching { retry.requestFocus() } }
  Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
    Column(verticalArrangement = Arrangement.spacedBy(11.dp), horizontalAlignment = Alignment.CenterHorizontally) {
      Text(stringResource(text), color = Tokens.Muted, fontSize = 12.sp)
      FocusButton(
        text = stringResource(R.string.tv_try_again),
        onClick = onRetry,
        kind = FocusButtonKind.Primary,
        modifier = Modifier.testTag(tag).focusRequester(retry),
      )
    }
  }
}
