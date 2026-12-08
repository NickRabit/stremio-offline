package cz.stremiooffline.tv.ui.player

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shadow
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.Text
import cz.stremiooffline.tv.ui.theme.Tokens

const val TagSubtitleOverlay = "subtitle_overlay"

private const val OPAQUE = 0xFF000000.toInt()

/** The web's cue clearance: above the controls while they are up, the bottom margin without them. */
val SUBTITLE_LIFTED_BOTTOM = 132.dp
val SUBTITLE_BOTTOM = 24.dp

/** The web's `clamp(16px, 2.2vw, 28px)` on a 1080p screen: about 4.5 % of the screen height. */
const val SUBTITLE_HEIGHT_FRACTION = 0.045f

/**
 * The one subtitle layer for server-delivered WebVTT. It is drawn over the picture and the OSD
 * scrim and lifted clear of the controls, in the account's [look] the way the web draws its cues.
 * The default look draws exactly what this layer always drew.
 */
@Composable
fun SubtitleOverlay(text: String, lifted: Boolean, look: SubtitleLook = DEFAULT_SUBTITLE_LOOK, modifier: Modifier = Modifier) {
  val screenHeightDp = LocalConfiguration.current.screenHeightDp
  val size = (screenHeightDp * SUBTITLE_HEIGHT_FRACTION).sp * (look.size / 100f)
  val density = LocalDensity.current
  val strokeFactor = when (look.edge) {
    SubtitleEdge.Shadow -> 0.08f
    SubtitleEdge.Outline -> 0.12f
    SubtitleEdge.None -> 0f
  }
  val stroke = with(density) { (size.value * strokeFactor).sp.toPx() }
  val base = TextStyle(
    fontFamily = FontFamily.SansSerif,
    fontWeight = FontWeight.SemiBold,
    fontSize = size,
    lineHeight = size * 1.3f,
    textAlign = TextAlign.Center,
  )
  val fillColor = Color(OPAQUE or look.color.rgb).copy(alpha = look.textOpacity / 100f)
  val outline = base.copy(color = Color.Black, drawStyle = Stroke(stroke, cap = StrokeCap.Round, join = StrokeJoin.Round))
  val fill = base.copy(
    color = fillColor,
    shadow = if (look.edge == SubtitleEdge.Shadow) Shadow(Color.Black, Offset(0f, 2f), blurRadius = 8f) else null,
  )
  val backdrop = Color.Black.copy(alpha = look.backgroundOpacity / 100f)
  // A per-line background sits on the lowest text layer, so it never covers the outline.
  val lineText = if (look.background == SubtitleBackground.Line) {
    AnnotatedString(text, spanStyle = SpanStyle(background = backdrop))
  } else {
    AnnotatedString(text)
  }
  val drawsOutline = look.edge != SubtitleEdge.None
  val boxed = look.background == SubtitleBackground.Box
  val textPadding = if (boxed) Modifier else Modifier.padding(horizontal = Tokens.SafeX)
  val extraLift = (screenHeightDp * look.position / 100f).dp

  Box(
    modifier.fillMaxSize().padding(bottom = (if (lifted) SUBTITLE_LIFTED_BOTTOM else SUBTITLE_BOTTOM) + extraLift),
    contentAlignment = Alignment.BottomCenter,
  ) {
    val layers: @Composable () -> Unit = {
      if (drawsOutline) {
        Text(
          lineText,
          style = outline,
          modifier = Modifier.clearAndSetSemantics {}.then(textPadding),
        )
      }
      Text(
        if (drawsOutline) AnnotatedString(text) else lineText,
        style = fill,
        modifier = Modifier.testTag(TagSubtitleOverlay).then(textPadding),
      )
    }
    if (boxed) {
      val (padX, padY) = with(density) { (size * 0.45f).toDp() to (size * 0.15f).toDp() }
      Box(
        Modifier
          .padding(horizontal = Tokens.SafeX)
          .background(backdrop, RoundedCornerShape(4.dp))
          .padding(horizontal = padX, vertical = padY),
        contentAlignment = Alignment.Center,
      ) { layers() }
    } else {
      layers()
    }
  }
}
