package cz.stremiooffline.tv.ui.player

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.Text
import cz.stremiooffline.tv.R
import cz.stremiooffline.tv.playback.STILL_WATCHING_TIMEOUT_MS
import cz.stremiooffline.tv.ui.components.FocusButton
import cz.stremiooffline.tv.ui.components.FocusButtonKind
import cz.stremiooffline.tv.ui.theme.Tokens
import kotlinx.coroutines.delay

const val TagStillWatching = "still_watching"
const val TagStillWatchingContinue = "still_watching_continue"
const val TagStillWatchingStop = "still_watching_stop"

@Composable
fun StillWatchingPrompt(
  nextTitle: String?,
  onContinue: () -> Unit,
  onStop: () -> Unit,
  onDismiss: () -> Unit,
) {
  val continueFocus = remember { FocusRequester() }
  BackHandler { onDismiss() }
  LaunchedEffect(Unit) { runCatching { continueFocus.requestFocus() } }
  LaunchedEffect(Unit) {
    delay(STILL_WATCHING_TIMEOUT_MS)
    onStop()
  }

  Column(
    modifier = Modifier
      .width(360.dp)
      .testTag(TagStillWatching)
      .background(Brush.verticalGradient(listOf(Tokens.Panel, Color(0xFF11161E))), RoundedCornerShape(14.dp))
      .border(1.5.dp, Tokens.Accent2, RoundedCornerShape(14.dp))
      .padding(horizontal = 22.dp, vertical = 18.dp),
    verticalArrangement = Arrangement.spacedBy(8.dp),
  ) {
    Text(
      stringResource(R.string.player_still_watching_title),
      color = Tokens.Text,
      fontSize = 18.sp,
      fontWeight = FontWeight.ExtraBold,
    )
    Text(
      stringResource(R.string.player_still_watching_body),
      color = Tokens.Muted,
      fontSize = 13.sp,
      lineHeight = 18.sp,
    )
    if (nextTitle != null) {
      Text(
        "${stringResource(R.string.player_up_next)} $nextTitle",
        color = Tokens.Accent,
        fontSize = 12.sp,
        fontWeight = FontWeight.Bold,
      )
    }
    Row(
      modifier = Modifier.padding(top = 4.dp),
      horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
      FocusButton(
        text = stringResource(R.string.player_still_watching_continue),
        onClick = onContinue,
        kind = FocusButtonKind.Primary,
        modifier = Modifier.focusRequester(continueFocus).testTag(TagStillWatchingContinue),
      )
      FocusButton(
        text = stringResource(R.string.player_still_watching_stop),
        onClick = onStop,
        modifier = Modifier.testTag(TagStillWatchingStop),
      )
    }
  }
}
