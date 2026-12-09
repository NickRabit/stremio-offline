package cz.stremiooffline.tv.ui.idle

import android.os.SystemClock
import android.view.KeyEvent
import kotlinx.coroutines.flow.MutableStateFlow

/** Every input the activity receives, and the idle screen's claim on it while it is shown. */
object IdleInput {
  /** `SystemClock.uptimeMillis()` of the last key or touch. */
  val lastInput = MutableStateFlow(SystemClock.uptimeMillis())

  /** Set by the shown idle screen; returns true when it consumed the event. */
  @Volatile var interceptor: ((KeyEvent) -> Boolean)? = null

  @Volatile var touchInterceptor: (() -> Boolean)? = null

  fun key(event: KeyEvent, now: Long = SystemClock.uptimeMillis()): Boolean {
    lastInput.value = now
    return interceptor?.invoke(event) ?: false
  }

  fun touch(now: Long = SystemClock.uptimeMillis()): Boolean {
    lastInput.value = now
    return touchInterceptor?.invoke() ?: false
  }
}
