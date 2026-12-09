package cz.stremiooffline.tv

import android.content.Intent
import android.os.Bundle
import android.view.KeyEvent
import android.view.MotionEvent
import androidx.activity.compose.setContent
import androidx.appcompat.app.AppCompatActivity
import cz.stremiooffline.tv.diagnostics.AppLog
import cz.stremiooffline.tv.ui.AppRoot
import cz.stremiooffline.tv.ui.idle.IdleInput
import cz.stremiooffline.tv.ui.player.PlayerLeave
import cz.stremiooffline.tv.ui.theme.StremioTheme
import cz.stremiooffline.tv.watchnext.WatchNextLaunch
import cz.stremiooffline.tv.watchnext.watchNextKey

/** An AppCompatActivity so `AppCompatDelegate.setApplicationLocales` can carry the per-app
 *  interface language on every API level, not only from Android 13 up. */
class MainActivity : AppCompatActivity() {
  private var consumingDismissTouch = false

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    WatchNextLaunch.pendingKey = watchNextKey(intent?.dataString)
    // The crash of a run that dies is written before the process goes, for the next start to send.
    AppLog.installCrashHandler(AppLog.crashFile(filesDir))
    setContent {
      StremioTheme {
        AppRoot()
      }
    }
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    WatchNextLaunch.pendingKey = watchNextKey(intent.dataString)
  }

  override fun onStart() {
    super.onStart()
    AppLog.info("App start")
  }

  /** Home and Recents. A screensaver does not come through here, so a stop that follows one keeps
   *  the playback session. A hint that only paused the activity (a dialog) is dropped on resume,
   *  or the next screensaver would be treated as a leave. */
  override fun onUserLeaveHint() {
    PlayerLeave.requested = true
    super.onUserLeaveHint()
  }

  override fun onResume() {
    super.onResume()
    PlayerLeave.requested = false
  }

  override fun onStop() {
    AppLog.info("App stop")
    super.onStop()
  }

  override fun dispatchKeyEvent(event: KeyEvent): Boolean =
    if (IdleInput.key(event)) true else super.dispatchKeyEvent(event)

  override fun dispatchTouchEvent(ev: MotionEvent): Boolean {
    if (consumingDismissTouch) {
      if (ev.action == MotionEvent.ACTION_UP || ev.action == MotionEvent.ACTION_CANCEL) {
        consumingDismissTouch = false
      }
      return true
    }
    if (ev.action == MotionEvent.ACTION_DOWN && IdleInput.touch()) {
      consumingDismissTouch = true
      return true
    }
    return super.dispatchTouchEvent(ev)
  }
}
