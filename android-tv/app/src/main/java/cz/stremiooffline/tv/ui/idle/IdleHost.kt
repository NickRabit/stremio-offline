package cz.stremiooffline.tv.ui.idle

import android.os.SystemClock
import android.view.KeyEvent
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshots.Snapshot
import cz.stremiooffline.tv.data.HomeRow
import cz.stremiooffline.tv.data.TvApi
import cz.stremiooffline.tv.data.decodeHomeRow
import cz.stremiooffline.tv.ui.home.HomeAction
import cz.stremiooffline.tv.ui.home.actionFor
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest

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
  var showing by remember { mutableStateOf(false) }
  var slides by remember { mutableStateOf<List<IdleSlide>>(emptyList()) }
  var index by remember { mutableIntStateOf(0) }
  val active = showing && !blocked
  val blockedNow by rememberUpdatedState(blocked)
  val actionNow by rememberUpdatedState(onAction)

  LaunchedEffect(blocked) {
    if (blocked) showing = false else IdleInput.lastInput.value = now()
  }

  // Input is followed inside the coroutine, not read in composition: a key press, a held seek key
  // in the player included, only restarts this wait and never recomposes anything.
  LaunchedEffect(minutes, blocked, showing) {
    if (minutes <= 0 || blocked || showing) return@LaunchedEffect
    val waitMs = minutes * 60_000L
    IdleInput.lastInput.collectLatest { lastInput ->
      val remaining = lastInput + waitMs - now()
      if (remaining > 0) delay(remaining)
      if (IdleInput.lastInput.value + waitMs > now()) return@collectLatest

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
        return@collectLatest
      }
      index = 0
      showing = true
    }
  }

  LaunchedEffect(active, slides) {
    if (!active || slides.isEmpty()) return@LaunchedEffect
    while (true) {
      delay(SlideDurationMs)
      index = (index + 1) % slides.size
    }
  }

  // The interceptors run from the activity, outside composition: a hide is announced at once, or the
  // shell would not hear of it until something else in Compose changed.
  fun hide() {
    showing = false
    Snapshot.sendApplyNotifications()
  }

  DisposableEffect(Unit) {
    val keyInterceptor: (KeyEvent) -> Boolean = key@{ event ->
      if (!showing || blockedNow) return@key false
      if (event.action == KeyEvent.ACTION_UP) {
        val card = slides.getOrNull(index)?.card
        hide()
        if (event.keyCode in OpenTitleKeys && !event.isCanceled && card != null) actionNow(actionFor(card))
      }
      true
    }
    val touchInterceptor = touch@{
      if (!showing || blockedNow) return@touch false
      hide()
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
