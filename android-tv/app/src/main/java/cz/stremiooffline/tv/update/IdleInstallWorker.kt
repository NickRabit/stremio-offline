package cz.stremiooffline.tv.update

import android.content.Context
import android.os.PowerManager
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import cz.stremiooffline.tv.data.ApiClient
import cz.stremiooffline.tv.data.ApiError
import cz.stremiooffline.tv.data.CookieStore
import cz.stremiooffline.tv.data.ServerAddress
import cz.stremiooffline.tv.data.SessionStore
import cz.stremiooffline.tv.data.TvPreferences
import java.io.IOException
import java.util.concurrent.TimeUnit

/** Backup for a process reclaimed during the grace period. Never starts an install on an awake TV:
 *  it comes back until the screen is off or the ticket is a day old. */
class IdleInstallWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
  override suspend fun doWork(): Result {
    val prefs = TvPreferences(applicationContext)
    val version = inputData.getString("version") ?: return Result.success()
    val token = inputData.getLong("token", -1)
    val age = System.currentTimeMillis() - inputData.getLong("created", 0)
    val current = prefs.updateWorkId == id.toString() && prefs.autoUpdate &&
      prefs.updateStagedVersion == version && prefs.updateInstallToken == token
    val interactive = applicationContext.getSystemService(PowerManager::class.java).isInteractive
    when (UpdatePolicy.idleStep(current, age, interactive)) {
      IdleStep.Drop -> return Result.success()
      IdleStep.Wait -> return Result.retry()
      IdleStep.Install -> Unit
    }

    val store = SessionStore(applicationContext)
    val address = store.serverUrl?.let(ServerAddress::parse) ?: return Result.success()
    if (address.display.trimEnd('/') != prefs.updateServerOrigin ||
      (store.loadSession(address.origin) == null && store.loadDevice(address.origin) == null)
    ) return Result.success()
    val target = try {
      ApiClient(address, CookieStore(address.origin, store)).serverVersion()
    } catch (_: ApiError) {
      return Result.retry()
    } catch (_: IOException) {
      return Result.retry()
    }
    if (isStopped) return Result.success()
    val updater = AppUpdater.get(applicationContext)
    when (UpdatePolicy.version(target)) {
      null -> Unit
      version -> updater.recoverIdleInstall(id.toString(), version, token)
      else -> updater.withdrawIdleInstall(id.toString(), version, token)
    }
    // The ticket is spent by an install and withdrawn by a return to the app; otherwise try later.
    return if (prefs.updateWorkId == id.toString()) Result.retry() else Result.success()
  }

  companion object {
    fun schedule(context: Context, version: String, token: Long, delayMs: Long): String {
      val request = OneTimeWorkRequestBuilder<IdleInstallWorker>()
        .setInputData(workDataOf("version" to version, "token" to token, "created" to System.currentTimeMillis()))
        .setInitialDelay(delayMs, TimeUnit.MILLISECONDS)
        .setBackoffCriteria(BackoffPolicy.LINEAR, UpdatePolicy.COMMIT_DELAY_MS, TimeUnit.MILLISECONDS)
        .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
        .build()
      WorkManager.getInstance(context).enqueueUniqueWork("tv-idle-install", ExistingWorkPolicy.REPLACE, request)
      return request.id.toString()
    }
  }
}
