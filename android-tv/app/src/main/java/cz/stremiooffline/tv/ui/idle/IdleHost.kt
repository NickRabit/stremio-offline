package cz.stremiooffline.tv.ui.idle

import android.os.SystemClock
import android.view.KeyEvent
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import cz.stremiooffline.tv.data.HomeRow
import cz.stremiooffline.tv.data.TvApi
import cz.stremiooffline.tv.data.decodeHomeRow
import cz.stremiooffline.tv.ui.home.HomeAction
import cz.stremiooffline.tv.ui.home.actionFor
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay

private const val SlideDurationMs = 12_000L
private val IdleRows = listOf("tonight", "recent")
private val OpenTitleKeys = setOf(KeyEvent.KEYCODE_DPAD_CENTER, KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER)

@Composable
fun IdleHost(
  api: TvApi,
  minutes: Int,
  blocked: Boolean,
  onAction: (HomeAction) -> Unit,
  now: () -> Long = SystemClock::uptimeMillis,
) {
  val lastInput by IdleInput.lastInput.collectAsState()
  var showing by remember { mutableStateOf(false) }
  var slides by remember { mutableStateOf<List<IdleSlide>>(emptyList()) }
  var index by remember { mutableIntStateOf(0) }
  val active = showing && !blocked

  LaunchedEffect(blocked) {
    if (blocked) showing = false else IdleInput.lastInput.value = now()
  }

  LaunchedEffect(minutes, blocked, lastInput, showing) {
    if (minutes <= 0 || blocked || showing) return@LaunchedEffect
    val waitMs = minutes * 60_000L
    val remaining = lastInput + waitMs - now()
    if (remaining > 0) delay(remaining)
    if (IdleInput.lastInput.value + waitMs > now()) return@LaunchedEffect

    val fetched = try {
      val response = api.home(IdleRows)
      IdleRows.mapNotNull { id -> response.rows[id]?.let(::decodeHomeRow) }
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (_: Exception) {
      emptyList<HomeRow>()
    }
    slides = idleSlides(fetched)
    if (slides.isEmpty() || blocked) {
      if (!blocked) IdleInput.lastInput.value = now()
      return@LaunchedEffect
    }
    index = 0
    showing = true
  }

  LaunchedEffect(active, slides) {
    if (!active || slides.isEmpty()) return@LaunchedEffect
    while (true) {
      delay(SlideDurationMs)
      index = (index + 1) % slides.size
    }
  }

  DisposableEffect(active) {
    if (!active) return@DisposableEffect onDispose {}
    val keyInterceptor: (KeyEvent) -> Boolean = { event ->
      if (event.action == KeyEvent.ACTION_UP) {
        val card = slides.getOrNull(index)?.card
        showing = false
        if (event.keyCode in OpenTitleKeys && card != null) onAction(actionFor(card))
      }
      true
    }
    val touchInterceptor = {
      showing = false
      true
    }
    IdleInput.interceptor = keyInterceptor
    IdleInput.touchInterceptor = touchInterceptor
    onDispose {
      if (IdleInput.interceptor === keyInterceptor) IdleInput.interceptor = null
      if (IdleInput.touchInterceptor === touchInterceptor) IdleInput.touchInterceptor = null
    }
  }

  if (active) {
    IdleScreen(
      slides = slides,
      index = index,
      imageUrl = { path -> api.url(path) },
    )
  }
}
