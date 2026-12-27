package cz.stremiooffline.tv.ui.player

import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import android.hardware.display.DisplayManager
import android.os.Handler
import android.os.Looper
import android.view.Display
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.platform.LocalContext
import cz.stremiooffline.tv.data.TvPreferences
import kotlin.math.abs
import kotlin.math.roundToInt
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withTimeoutOrNull

internal data class ScreenMode(val id: Int, val width: Int, val height: Int, val rate: Float)

/**
 * The mode a film of [film] pictures a second is even in: the same size, and a rate that shows
 * every picture equally long. Null when the screen already does so, or cannot.
 */
internal fun screenModeFor(film: Double, now: ScreenMode, modes: List<ScreenMode>): ScreenMode? {
  if (film <= 0) return null
  // 0 shows the film exactly, 1 is off by the 0.1 % between 23.976 and 24, null is uneven.
  fun fit(mode: ScreenMode): Int? {
    val times = (mode.rate / film).roundToInt()
    if (times < 1) return null
    val off = abs(mode.rate / (film * times) - 1)
    return if (off < 0.0005) 0 else if (off < 0.002) 1 else null
  }
  // Only cinema film runs at its own rate; menus over 25 or 30 pictures are smoother at double.
  val floor = if (film < 24.5) 0 else 49
  val best = modes.filter { it.width == now.width && it.height == now.height && fit(it) != null }
    .minWithOrNull(compareBy({ fit(it) }, { it.rate < floor }, { it.rate })) ?: return null
  val stays = fit(now)
  return best.takeIf { stays == null || fit(best)!! < stays }
}

/** Switches the television to the frame rate of what is played, and back when the player closes. */
internal class ScreenRate(private val activity: Activity?, private val enabled: Boolean) {
  suspend fun match(film: Double?) {
    val display = activity?.let(::displayOf) ?: return
    if (!enabled || film == null) return
    val modes = display.supportedModes.map { it.toScreenMode() }
    val wanted = screenModeFor(film, display.mode.toScreenMode(), modes) ?: return
    ask(wanted.id)
    val switched = withTimeoutOrNull(SWITCH_TIMEOUT_MS) { activity.modes(display).first { it == wanted.id } }
    // The television is dark for a moment after the change, and the film would run unseen.
    if (switched != null) delay(SETTLE_MS)
  }

  fun release() = ask(0)

  private fun ask(mode: Int) {
    val window = activity?.window ?: return
    if (window.attributes.preferredDisplayModeId == mode) return
    window.attributes = window.attributes.apply { preferredDisplayModeId = mode }
  }

  private fun Context.modes(display: Display) = callbackFlow {
    val manager = getSystemService(Context.DISPLAY_SERVICE) as DisplayManager
    val listener = object : DisplayManager.DisplayListener {
      override fun onDisplayAdded(id: Int) = Unit
      override fun onDisplayRemoved(id: Int) = Unit
      override fun onDisplayChanged(id: Int) {
        if (id == display.displayId) trySend(display.mode.modeId)
      }
    }
    manager.registerDisplayListener(listener, Handler(Looper.getMainLooper()))
    send(display.mode.modeId)
    awaitClose { manager.unregisterDisplayListener(listener) }
  }

  companion object {
    const val SWITCH_TIMEOUT_MS = 3_000L
    const val SETTLE_MS = 1_500L
  }
}

@Suppress("DEPRECATION")
private fun displayOf(activity: Activity): Display? = activity.windowManager.defaultDisplay

private fun Display.Mode.toScreenMode() = ScreenMode(modeId, physicalWidth, physicalHeight, refreshRate)

private tailrec fun Context.activity(): Activity? = when (this) {
  is Activity -> this
  is ContextWrapper -> baseContext.activity()
  else -> null
}

@Composable
internal fun rememberScreenRate(): ScreenRate {
  val context = LocalContext.current
  val rate = remember(context) { ScreenRate(context.activity(), TvPreferences(context).matchFrameRate) }
  DisposableEffect(rate) { onDispose { rate.release() } }
  return rate
}
