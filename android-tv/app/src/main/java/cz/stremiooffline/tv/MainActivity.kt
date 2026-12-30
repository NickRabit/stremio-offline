package cz.stremiooffline.tv

import android.content.Intent
import android.os.PowerManager
import android.os.Bundle
import android.view.KeyEvent
import android.view.MotionEvent
import androidx.activity.compose.setContent
import androidx.appcompat.app.AppCompatActivity
import androidx.compose.runtime.CompositionLocalProvider
import cz.stremiooffline.tv.data.TelevisionPicture
import cz.stremiooffline.tv.data.onlineDevice
import cz.stremiooffline.tv.diagnostics.AppLog
import cz.stremiooffline.tv.ui.AppRoot
import cz.stremiooffline.tv.ui.idle.IdleInput
import cz.stremiooffline.tv.ui.idle.IdleTouchGate
import cz.stremiooffline.tv.ui.player.PlayerLeave
import cz.stremiooffline.tv.ui.theme.StremioTheme
import cz.stremiooffline.tv.update.AppUpdater
import cz.stremiooffline.tv.update.LocalUpdates
import cz.stremiooffline.tv.watchnext.WatchNextLaunch
import cz.stremiooffline.tv.watchnext.watchNextKey

/** An AppCompatActivity so `AppCompatDelegate.setApplicationLocales` can carry the per-app
 *  interface language on every API level, not only from Android 13 up. */
class MainActivity : AppCompatActivity() {
  private val touchGate = IdleTouchGate()

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    AppUpdater.get(this).onForeground(true)
    WatchNextLaunch.pendingKey = watchNextKey(intent?.dataString)
    val app = applicationContext
    TelevisionPicture.read = { onlineDevice(app) }
    // The crash of a run that dies is written before the process goes, for the next start to send.
    AppLog.installCrashHandler(AppLog.crashFile(filesDir))
    setContent {
      StremioTheme {
        CompositionLocalProvider(LocalUpdates provides AppUpdater.get(this)) {
          AppRoot()
        }
      }
    }
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    WatchNextLaunch.pendingKey = watchNextKey(intent.dataString)
  }

  override fun onStart() {
    AppUpdater.get(this).onForeground(true)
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
    AppUpdater.get(this).onForeground(true)
  }

  override fun onPause() {
    super.onPause()
    AppUpdater.get(this).onForeground(false)
  }

  override fun onStop() {
    AppLog.info("App stop")
    AppUpdater.get(this).onStop(
      // Back out of the app finishes it without a leave hint.
      PlayerLeave.requested || isFinishing,
      getSystemService(PowerManager::class.java).isInteractive,
    )
    super.onStop()
  }

  override fun dispatchKeyEvent(event: KeyEvent): Boolean =
    if (IdleInput.key(event)) true else super.dispatchKeyEvent(event)

  override fun dispatchTouchEvent(ev: MotionEvent): Boolean {
    if (touchGate.consume(ev.actionMasked)) return true
    return super.dispatchTouchEvent(ev)
  }
}
