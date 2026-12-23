package cz.stremiooffline.tv.update

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.height
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.Text
import cz.stremiooffline.tv.R
import cz.stremiooffline.tv.ui.catalog.SidePanel
import cz.stremiooffline.tv.ui.components.FocusButton
import cz.stremiooffline.tv.ui.components.FocusButtonKind
import cz.stremiooffline.tv.ui.theme.Tokens

const val TagUpdateOffer = "update_offer"
const val TagUpdateOfferInstall = "update_offer_install"
const val TagUpdateOfferLater = "update_offer_later"

@Composable
fun UpdateOfferPanel(version: String, onInstall: () -> Unit, onLater: () -> Unit, onDismiss: () -> Unit = onLater) {
  val initialFocus = remember { FocusRequester() }
  SidePanel(
    title = stringResource(R.string.tv_update_offer_title, version),
    onClose = onDismiss,
    modifier = Modifier.testTag(TagUpdateOffer),
    initialFocus = initialFocus,
  ) {
    Text(
      stringResource(R.string.tv_update_offer_text),
      color = Tokens.Muted,
      fontSize = 12.sp,
      lineHeight = 17.sp,
    )
    Spacer(Modifier.height(4.dp))
    Row(horizontalArrangement = Arrangement.spacedBy(9.dp)) {
      FocusButton(
        text = stringResource(R.string.tv_update_offer_install),
        onClick = onInstall,
        kind = FocusButtonKind.Primary,
        modifier = Modifier.focusRequester(initialFocus).testTag(TagUpdateOfferInstall),
      )
      FocusButton(
        text = stringResource(R.string.tv_update_offer_later),
        onClick = onLater,
        modifier = Modifier.testTag(TagUpdateOfferLater),
      )
    }
  }
}
