package cz.stremiooffline.tv.ui.components

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.path
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.Border
import androidx.tv.material3.ClickableSurfaceDefaults
import androidx.tv.material3.Glow
import androidx.tv.material3.Icon
import androidx.tv.material3.Surface
import androidx.tv.material3.Text
import cz.stremiooffline.tv.R
import cz.stremiooffline.tv.ui.theme.Tokens

internal val ShowAllIcon: ImageVector = ImageVector.Builder(
  name = "ShowAll",
  defaultWidth = 24.dp,
  defaultHeight = 24.dp,
  viewportWidth = 24f,
  viewportHeight = 24f,
).apply {
  path(
    stroke = SolidColor(Color.White),
    strokeLineWidth = 2f,
    strokeLineCap = StrokeCap.Round,
    strokeLineJoin = StrokeJoin.Round,
  ) {
    moveTo(5f, 12f)
    lineTo(19f, 12f)
    moveTo(13f, 6f)
    lineTo(19f, 12f)
    lineTo(13f, 18f)
  }
}.build()

@Composable
internal fun ShowAllCard(
  wide: Boolean,
  onClick: () -> Unit,
  modifier: Modifier = Modifier,
  tag: String? = null,
  iconTag: String? = null,
) {
  ShowAllCardFrame(
    width = if (wide) WideCardWidth else PosterCardWidth,
    height = if (wide) 107.dp else 165.dp,
    labelGap = 6.dp,
    labelSize = if (wide) 13.sp else 11.sp,
    onClick = onClick,
    modifier = modifier,
    tag = tag,
    iconTag = iconTag,
  )
}

@Composable
internal fun RelatedShowAllCard(
  shape: String?,
  onClick: () -> Unit,
  modifier: Modifier = Modifier,
  tag: String? = null,
  iconTag: String? = null,
) {
  val width = if (shape == "landscape") 168.dp else PosterCardWidth
  val height = when (shape) {
    "landscape" -> width * (9f / 16f)
    "square" -> 110.dp
    else -> 165.dp
  }
  ShowAllCardFrame(
    width = width,
    height = height,
    labelGap = 14.dp,
    labelSize = 10.5.sp,
    onClick = onClick,
    modifier = modifier,
    tag = tag,
    iconTag = iconTag,
  )
}

@Composable
private fun ShowAllCardFrame(
  width: Dp,
  height: Dp,
  labelGap: Dp,
  labelSize: TextUnit,
  onClick: () -> Unit,
  modifier: Modifier = Modifier,
  tag: String? = null,
  iconTag: String? = null,
) {
  val label = stringResource(R.string.detail_row_show_all)
  var focused by remember { mutableStateOf(false) }
  val scale by animateFloatAsState(if (focused) 1.06f else 1f, label = "show-all-card-scale")
  val cardShape = RoundedCornerShape(10.dp)

  Column(Modifier.width(width)) {
    Surface(
      onClick = onClick,
      modifier = modifier
        .width(width)
        .height(height)
        .graphicsLayer {
          scaleX = scale
          scaleY = scale
          transformOrigin = TransformOrigin(0.5f, 0f)
        }
        .then(if (tag != null) Modifier.testTag(tag) else Modifier)
        .onFocusChanged { focused = it.isFocused },
      shape = ClickableSurfaceDefaults.shape(cardShape),
      scale = ClickableSurfaceDefaults.scale(focusedScale = 1f),
      glow = ClickableSurfaceDefaults.glow(focusedGlow = Glow(Tokens.Accent2.copy(alpha = 0.35f), 18.dp)),
      border = ClickableSurfaceDefaults.border(
        border = Border.None,
        focusedBorder = Border(BorderStroke(2.dp, Tokens.Accent2), shape = cardShape),
      ),
      colors = ClickableSurfaceDefaults.colors(
        containerColor = Tokens.Panel2,
        focusedContainerColor = Tokens.Panel2,
      ),
    ) {
      Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
        Icon(
          ShowAllIcon,
          contentDescription = null,
          tint = Tokens.Text,
          modifier = Modifier
            .size(40.dp)
            .then(if (iconTag != null) Modifier.testTag(iconTag) else Modifier),
        )
      }
    }
    Spacer(Modifier.height(labelGap))
    Text(
      label,
      color = if (focused) Tokens.Text else Tokens.Text.copy(alpha = 0.82f),
      fontSize = labelSize,
      fontWeight = FontWeight.SemiBold,
      maxLines = 1,
      overflow = TextOverflow.Ellipsis,
      modifier = Modifier.fillMaxWidth(),
    )
  }
}
