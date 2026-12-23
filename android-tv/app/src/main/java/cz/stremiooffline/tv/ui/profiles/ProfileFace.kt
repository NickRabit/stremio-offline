package cz.stremiooffline.tv.ui.profiles

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.Text
import coil3.compose.AsyncImage
import coil3.request.CachePolicy
import coil3.request.ImageRequest
import cz.stremiooffline.tv.data.AvatarDto
import cz.stremiooffline.tv.ui.sessionImageLoader
import cz.stremiooffline.tv.ui.theme.Tokens
import java.util.Locale
import kotlin.math.abs

internal val LocalProfileServer = staticCompositionLocalOf { "" }

@Composable
fun ProfileFace(
  name: String,
  avatar: AvatarDto?,
  size: Dp,
  modifier: Modifier = Modifier,
  background: Brush = SolidColor(profileColor(name)),
) {
  val model = avatarModel(avatar, LocalProfileServer.current)
  var loaded by remember(model) { mutableStateOf(false) }
  var failed by remember(model) { mutableStateOf(false) }
  val preset = avatar?.kind == "preset"
  val context = LocalContext.current
  val request = remember(context, model, preset) {
    if (model == null || preset) model
    else ImageRequest.Builder(context)
      .data(model)
      .memoryCachePolicy(CachePolicy.DISABLED)
      .diskCachePolicy(CachePolicy.DISABLED)
      .build()
  }
  Box(
    modifier
      .size(size)
      .clip(CircleShape)
      .then(
        if (preset && loaded) Modifier.background(Tokens.Panel2)
        else Modifier.background(background),
      ),
    contentAlignment = Alignment.Center,
  ) {
    Text(
      name.take(1).uppercase(),
      color = Color.White,
      fontSize = (size.value / 2.4f).sp,
      fontWeight = FontWeight.ExtraBold,
    )
    if (model != null && !failed) {
      AsyncImage(
        model = request,
        contentDescription = null,
        imageLoader = sessionImageLoader(),
        contentScale = if (preset) ContentScale.Fit else ContentScale.Crop,
        onLoading = { loaded = false },
        onSuccess = { loaded = true },
        onError = {
          loaded = false
          failed = true
        },
        modifier = if (preset) Modifier.size(size * 0.72f) else Modifier.fillMaxSize(),
      )
    }
  }
}

private val ProfileColors = listOf(
  0xFF9B3F36, 0xFF8A5A2B, 0xFF477A48, 0xFF2F7474, 0xFF3B63A0, 0xFF704C9B, 0xFF9A3F6E, 0xFF666B75,
).map(::Color)

/** The web's `avatarColor`: one account keeps one colour on every device. */
internal fun profileColor(name: String): Color {
  val value = name.trim().lowercase(Locale.ROOT).codePoints().toArray()
    .fold(7L) { hash, character -> (hash.toInt() * 31).toLong() + character }
  return ProfileColors[(abs(value) % ProfileColors.size).toInt()]
}

internal fun avatarModel(avatar: AvatarDto?, server: String): String? {
  val base = server.trim().trimEnd('/')
  if (base.isBlank()) return null
  return when (avatar?.kind) {
    "preset" -> avatar.id?.takeIf { it.isNotBlank() }?.let { "$base/avatars/$it.svg" }
    "custom" -> avatar.url?.takeIf { it.isNotBlank() }?.let { url ->
      if (url.startsWith("http://") || url.startsWith("https://")) url
      else "$base/${url.trimStart('/')}"
    }
    else -> null
  }
}
