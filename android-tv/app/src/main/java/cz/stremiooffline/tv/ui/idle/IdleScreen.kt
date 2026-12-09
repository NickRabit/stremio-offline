package cz.stremiooffline.tv.ui.idle

import androidx.compose.animation.Crossfade
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.Text
import coil3.compose.AsyncImage
import coil3.request.ImageRequest
import cz.stremiooffline.tv.R
import cz.stremiooffline.tv.ui.sessionImageLoader
import cz.stremiooffline.tv.ui.theme.Tokens

private val NarrowWidth = 600.dp

const val TagIdleScreen = "idle-screen"
const val TagIdleTitle = "idle-title"

private const val SlideFadeMs = 1_500

@Composable
fun IdleScreen(
  slides: List<IdleSlide>,
  index: Int,
  imageUrl: (String) -> String?,
  modifier: Modifier = Modifier,
) {
  val loader = sessionImageLoader()
  val context = LocalContext.current
  val screen = LocalContext.current.resources.displayMetrics
  // The next picture is fetched while this one is shown, so the fade never goes to black first.
  LaunchedEffect(slides, index) {
    if (slides.size < 2) return@LaunchedEffect
    val next = imageUrl(slides[(index + 1).mod(slides.size)].image) ?: return@LaunchedEffect
    loader.enqueue(ImageRequest.Builder(context).data(next).size(screen.widthPixels, screen.heightPixels).build())
  }
  Box(modifier.fillMaxSize().background(Color.Black).testTag(TagIdleScreen)) {
    if (slides.isEmpty()) return@Box
    Crossfade(
      targetState = index,
      animationSpec = tween(SlideFadeMs),
      label = "idle-slide",
    ) { target ->
      val slide = slides[target.mod(slides.size)]
      Box(Modifier.fillMaxSize()) {
        AsyncImage(
          model = imageUrl(slide.image),
          contentDescription = null,
          imageLoader = sessionImageLoader(),
          contentScale = ContentScale.Crop,
          modifier = Modifier.fillMaxSize(),
        )
        Box(
          Modifier
            .align(Alignment.BottomCenter)
            .fillMaxWidth()
            .height(210.dp)
            .background(
              Brush.verticalGradient(
                colors = listOf(Color.Transparent, Color.Black.copy(alpha = 0.92f)),
              ),
            ),
        )
        // A phone is too narrow for the title and the hint side by side: the hint goes under it.
        BoxWithConstraints(
          Modifier
            .align(Alignment.BottomCenter)
            .fillMaxWidth()
            .padding(horizontal = Tokens.SafeX, vertical = Tokens.SafeY),
        ) {
          val narrow = maxWidth < NarrowWidth
          val title: @Composable () -> Unit = {
            Text(
              slide.title,
              color = Tokens.Text,
              fontSize = if (narrow) 28.sp else 36.sp,
              fontWeight = FontWeight.ExtraBold,
              maxLines = 2,
              overflow = TextOverflow.Ellipsis,
              modifier = Modifier.testTag(TagIdleTitle),
            )
            slide.year?.takeIf { it.isNotBlank() }?.let { year ->
              Text(year, color = Tokens.Text.copy(alpha = 0.78f), fontSize = 18.sp, fontWeight = FontWeight.Medium)
            }
          }
          val hint: @Composable (Modifier) -> Unit = { hintModifier ->
            Text(
              stringResource(R.string.tv_idle_screen_hint),
              color = Tokens.Muted,
              fontSize = 13.sp,
              textAlign = if (narrow) TextAlign.Start else TextAlign.End,
              maxLines = 2,
              modifier = hintModifier,
            )
          }
          if (narrow) {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
              title()
              hint(Modifier.padding(top = 6.dp))
            }
          } else {
            Row(
              modifier = Modifier.fillMaxWidth(),
              horizontalArrangement = Arrangement.spacedBy(32.dp),
              verticalAlignment = Alignment.Bottom,
            ) {
              Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(6.dp)) { title() }
              hint(Modifier.weight(0.55f, fill = false))
            }
          }
        }
      }
    }
  }
}
