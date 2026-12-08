@file:OptIn(androidx.compose.ui.ExperimentalComposeUiApi::class)

package cz.stremiooffline.tv.ui.catalog

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.background
import androidx.compose.foundation.focusable
import androidx.compose.foundation.focusGroup
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusProperties
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.Border
import androidx.tv.material3.ClickableSurfaceDefaults
import androidx.tv.material3.Surface
import androidx.tv.material3.Text
import cz.stremiooffline.tv.ui.theme.Tokens
import kotlinx.coroutines.android.awaitFrame

const val TagSidePanelList = "side_panel_list"

private val PanelShape = RoundedCornerShape(topStart = 14.dp, bottomStart = 14.dp)

/** How much of the screen's right side a panel covers; the rest still shows what is beneath. */
val SidePanelWidth = 360.dp

/**
 * A panel from the right, the TV's replacement for a dialog. Back closes it, and while it is up
 * it keeps the D-pad inside itself: [initialFocus] is taken a frame after it opens so the panel
 * never leaves the background focused, and focus cannot walk back out behind it.
 */
@Composable
fun SidePanel(
  title: String,
  onClose: () -> Unit,
  modifier: Modifier = Modifier,
  initialFocus: FocusRequester? = null,
  scrollState: ScrollState? = null,
  /** True for a short list the panel scrolls itself. A long list (the sources, the tracks) passes
   *  false and draws its own `LazyColumn` in the space the panel hands it. */
  scroll: Boolean = true,
  content: @Composable ColumnScope.() -> Unit,
) {
  BackHandler { onClose() }
  // A panel whose rows carry no requester of their own still has to hold the remote: the panel
  // itself takes focus and the D-pad then walks into the rows.
  val panelFocus = remember { FocusRequester() }
  val ownScroll = rememberScrollState()
  val target = initialFocus ?: panelFocus
  LaunchedEffect(target) {
    awaitFrame()
    runCatching { target.requestFocus() }
  }
  Box(
    modifier
      .fillMaxSize()
      // The rows declare an exit target, which makes the focus system swallow the remote's Back
      // before the dispatcher sees it. The panel claims the key itself, so Back always closes it.
      .onPreviewKeyEvent { event ->
        if (event.type == KeyEventType.KeyDown && event.key == Key.Back) { onClose(); true }
        else false
      },
    contentAlignment = Alignment.CenterEnd,
  ) {
    Box(Modifier.fillMaxSize().background(Color.Black.copy(alpha = 0.45f)))
    Column(
      modifier = Modifier
        .fillMaxHeight()
        .width(SidePanelWidth)
        .focusGroup()
        .focusProperties { exit = { FocusRequester.Cancel } }
        .focusRequester(panelFocus)
        // Focusable even when the caller names its first row: a disabled focus target puts the
        // panel's own controls (the source filter chips) out of the focus system's reach.
        .focusable()
        .background(Brush.verticalGradient(listOf(Tokens.Panel, Color(0xFF11161E))), PanelShape)
        .padding(horizontal = 24.dp, vertical = Tokens.SafeY),
      verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
      Text(title, color = Tokens.Text, fontSize = 20.sp, fontWeight = FontWeight.ExtraBold)
      Spacer(Modifier.height(2.dp))
      Column(
        modifier = Modifier
          .fillMaxWidth()
          .then(if (scroll) Modifier.verticalScroll(scrollState ?: ownScroll) else Modifier.weight(1f))
          .testTag(TagSidePanelList),
        verticalArrangement = if (scroll) Arrangement.spacedBy(8.dp) else Arrangement.Top,
        content = content,
      )
    }
  }
}

/** One row of a panel: focus draws the accent border, the selected row is tinted. */
@Composable
fun PanelOption(
  text: String,
  onClick: () -> Unit,
  modifier: Modifier = Modifier,
  selected: Boolean = false,
  supportingText: String? = null,
  /** For a row in a multiple choice: draws a check mark that stays visible under focus. */
  checked: Boolean? = null,
) {
  val shape = RoundedCornerShape(8.dp)
  Surface(
    onClick = onClick,
    modifier = modifier.fillMaxWidth().semantics { this.selected = selected },
    shape = ClickableSurfaceDefaults.shape(shape = shape),
    colors = ClickableSurfaceDefaults.colors(
      containerColor = if (selected) Tokens.Panel2 else Color.Transparent,
      contentColor = Tokens.Text,
      focusedContainerColor = Tokens.Panel2,
      focusedContentColor = Tokens.Text,
      pressedContainerColor = Tokens.Panel2,
      pressedContentColor = Tokens.Text,
    ),
    // Panel rows do not scale on focus: the list viewport would clip the first and last row.
    scale = ClickableSurfaceDefaults.scale(focusedScale = 1f, pressedScale = 1f),
    border = ClickableSurfaceDefaults.border(
      border = Border.None,
      focusedBorder = Border(BorderStroke(1.5.dp, Tokens.Accent2), shape = shape),
    ),
  ) {
    Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 10.dp)) {
      Column(Modifier.weight(1f)) {
        Text(text, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
        if (supportingText != null) {
          Text(
            supportingText,
            color = Tokens.Muted,
            fontSize = 11.sp,
            lineHeight = 15.sp,
            maxLines = 3,
            overflow = TextOverflow.Ellipsis,
          )
        }
      }
      if (checked == true) {
        Text("✓", color = Tokens.Accent2, fontSize = 15.sp, fontWeight = FontWeight.Bold, modifier = Modifier.padding(start = 8.dp))
      }
    }
  }
}
