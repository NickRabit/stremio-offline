package cz.stremiooffline.tv.ui.components

import androidx.compose.runtime.Composable
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import cz.stremiooffline.tv.R

const val TagOpenCatalogue = "open_catalogue"

/** Opens the catalogue from a page with nothing in it; null where the account has none. */
val LocalOpenCatalogue = compositionLocalOf<(() -> Unit)?> { null }

@Composable
fun OpenCatalogueButton(focus: FocusRequester) {
  val open = LocalOpenCatalogue.current ?: return
  FocusButton(
    text = stringResource(R.string.nav_catalog),
    onClick = open,
    kind = FocusButtonKind.Primary,
    modifier = Modifier.focusRequester(focus).testTag(TagOpenCatalogue),
  )
}
