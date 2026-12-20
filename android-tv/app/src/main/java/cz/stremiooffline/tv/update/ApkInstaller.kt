package cz.stremiooffline.tv.update

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.os.Build
import java.io.File

interface Installer {
  /** Creates a session (MODE_FULL_INSTALL, setAppPackageName, and on API 31+
   *  setRequireUserAction(if (silent) USER_ACTION_NOT_REQUIRED else USER_ACTION_UNSPECIFIED)),
   *  copies [file] in with fsync, does NOT commit; returns the session id. Blocking: call on IO.
   *  On any exception the half-made session is abandoned and the exception rethrown. */
  fun stage(context: Context, file: File, silent: Boolean): Int
  /** Commits [sessionId] with a PendingIntent to [UpdateInstallReceiver]; quick, main-thread safe. */
  fun commit(context: Context, sessionId: Int, version: String, token: Long)
  fun abandon(context: Context, sessionId: Int)
  fun exists(context: Context, sessionId: Int): Boolean
}

object ApkInstaller : Installer {
  override fun stage(context: Context, file: File, silent: Boolean): Int {
    val manager = context.packageManager.packageInstaller
    var sessionId: Int? = null
    try {
      val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
        setAppPackageName(context.packageName)
        if (Build.VERSION.SDK_INT >= 31) {
          setRequireUserAction(
            if (silent) PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED
            else PackageInstaller.SessionParams.USER_ACTION_UNSPECIFIED,
          )
        }
      }
      sessionId = manager.createSession(params)
      manager.openSession(sessionId).use { session ->
        file.inputStream().use { input ->
          session.openWrite("base.apk", 0, file.length()).use { output ->
            input.copyTo(output)
            session.fsync(output)
          }
        }
      }
      return sessionId
    } catch (error: Exception) {
      sessionId?.let { runCatching { manager.abandonSession(it) } }
      throw error
    }
  }

  override fun commit(context: Context, sessionId: Int, version: String, token: Long) {
    val flags = PendingIntent.FLAG_UPDATE_CURRENT or
      if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0
    val intent = Intent(context, UpdateInstallReceiver::class.java)
      .putExtra(UpdateInstallReceiver.EXTRA_VERSION, version)
      .putExtra(UpdateInstallReceiver.EXTRA_TOKEN, token)
    val pending = PendingIntent.getBroadcast(context, sessionId, intent, flags)
    context.packageManager.packageInstaller.openSession(sessionId).use { session ->
      session.commit(pending.intentSender)
    }
  }

  override fun abandon(context: Context, sessionId: Int) {
    val manager = context.packageManager.packageInstaller
    runCatching {
      if (manager.getSessionInfo(sessionId) != null) manager.abandonSession(sessionId)
    }
  }

  override fun exists(context: Context, sessionId: Int): Boolean =
    context.packageManager.packageInstaller.getSessionInfo(sessionId) != null
}

/** Manifest-registered, not exported. */
class UpdateInstallReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    val sessionId = intent.getIntExtra(PackageInstaller.EXTRA_SESSION_ID, -1)
    val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
    val message = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE)
    @Suppress("DEPRECATION")
    val confirm = intent.getParcelableExtra<Intent>(Intent.EXTRA_INTENT)
    val version = intent.getStringExtra(EXTRA_VERSION).orEmpty()
    val token = intent.getLongExtra(EXTRA_TOKEN, -1L).takeIf { it >= 0 }
    AppUpdater.get(context).onInstallStatus(sessionId, version, status, confirm, message, token)
  }

  companion object {
    const val EXTRA_VERSION = "cz.stremiooffline.tv.update.VERSION"
    const val EXTRA_TOKEN = "cz.stremiooffline.tv.update.TOKEN"
  }
}
