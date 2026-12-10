package cz.stremiooffline.tv.ui.idle

import android.view.MotionEvent

/** Swallows the rest of a gesture whose down dismissed the idle screen. */
class IdleTouchGate(private val touch: () -> Boolean = { IdleInput.touch() }) {
  private var swallowing = false

  /** True when the event must not reach the window. */
  fun consume(action: Int): Boolean {
    if (swallowing) {
      if (action == MotionEvent.ACTION_UP || action == MotionEvent.ACTION_CANCEL) swallowing = false
      return true
    }
    if (action != MotionEvent.ACTION_DOWN || !touch()) return false
    swallowing = true
    return true
  }
}
