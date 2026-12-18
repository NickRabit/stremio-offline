package cz.stremiooffline.tv.update

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageInstaller
import android.os.Build
import androidx.core.content.ContextCompat
import cz.stremiooffline.tv.BuildConfig
import cz.stremiooffline.tv.Versions
import cz.stremiooffline.tv.data.TvPreferences
import cz.stremiooffline.tv.diagnostics.AppLog
import java.io.File
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch

class AppUpdater internal constructor(
  private val appContext: Context,
  private val preferences: TvPreferences,
  private val appVersion: String,
  private val sdk: Int = Build.VERSION.SDK_INT,
  private val downloader: Downloader = ApkDownloader(),
  private val installer: Installer = ApkInstaller,
  private val facts: (File) -> PackageFacts? = { ApkCheck.archiveFacts(appContext, it) },
  private val installedFacts: () -> PackageFacts = { ApkCheck.installedFacts(appContext) },
  private val baseUrl: String = BuildConfig.UPDATE_BASE_URL,
  private val clock: () -> Long = System::currentTimeMillis,
  private val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.IO),
  /** Where the delayed silent commit runs; the main thread in production. */
  private val mainScope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate),
  private val updatesDir: File = File(appContext.filesDir, "updates"),
) : UpdateController {
  private val mutableState = MutableStateFlow<UpdateState>(UpdateState.Off)
  override val state: StateFlow<UpdateState> = mutableState
  private val mutableEnabled = MutableStateFlow(preferences.autoUpdate)
  override val enabled: StateFlow<Boolean> = mutableEnabled

  @Volatile private var foreground = false
  @Volatile private var dreaming = false
  @Volatile private var userInitiated = false

  private val stateLock = Any()
  private val commitLock = Any()
  private var refreshJob: Job? = null
  private var rehydrateJob: Job? = null
  private var installJob: Job? = null
  private var commitJob: Job? = null
  /** The last way AppRoot gave to ask the server, so turning updates back on can check at once. */
  @Volatile private var lastServerVersion: (suspend () -> String)? = null

  init {
    rehydrate()
  }

  /**
   * Called by AppRoot. Asks [serverVersion] only when the toggle is on and checkDue says so.
   * [force] skips the throttle and replaces a check in flight: a new sign-in or server must
   * confirm the target itself instead of inheriting what the previous server asked for.
   */
  fun refresh(force: Boolean = false, serverVersion: suspend () -> String) {
    lastServerVersion = serverVersion
    if (!enabled.value) return
    if (refreshJob?.isActive == true) {
      if (!force) return
      refreshJob?.cancel()
    }
    val now = clock()
    if (!force && !UpdatePolicy.checkDue(preferences.updateLastCheckAt, now)) return
    preferences.updateLastCheckAt = now
    val recovering = rehydrateJob
    lateinit var job: Job
    job = scope.launch {
      try {
        // Recovery after a restart stages the cached APK; let it finish so the two never race.
        recovering?.join()
        val server = try {
          serverVersion()
        } catch (error: CancellationException) {
          throw error
        } catch (_: Exception) {
          return@launch
        }
        ensureActive()
        if (!enabled.value) return@launch
        val target = UpdatePolicy.target(appVersion, server)
        if (target == null) {
          discardStaged()
          transition(UpdateState.Current)
          return@launch
        }
        val failedVersion = preferences.updateFailedVersion
        if (failedVersion == target && !UpdatePolicy.retryDue(preferences.updateFailedAt, clock())) return@launch
        fetch(target)
      } finally {
        if (refreshJob === job) refreshJob = null
      }
    }
    refreshJob = job
  }

  override fun setEnabled(enabled: Boolean) {
    // Under stateLock: a job that is publishing a result either finishes first (and its
    // staged session is discarded below) or sees the toggle off and publishes nothing.
    synchronized(stateLock) {
      if (this.enabled.value == enabled) return
      mutableEnabled.value = enabled
      preferences.autoUpdate = enabled
    }
    if (enabled) {
      transition(UpdateState.Current)
      preferences.updateLastCheckAt = null
      lastServerVersion?.let { refresh(force = true, serverVersion = it) }
      return
    }

    refreshJob?.cancel()
    rehydrateJob?.cancel()
    installJob?.cancel()
    cancelCommit()
    discardStaged()
    transition(UpdateState.Off)
  }

  override fun installNow() {
    if (!enabled.value) return
    val current = state.value
    if (current !is UpdateState.Ready &&
      current !is UpdateState.NeedsConfirmation &&
      !(current is UpdateState.Failed && current.failure == UpdateFailure.Install)
    ) {
      return
    }
    if (installJob?.isActive == true) return
    val version = current.versionOrNull() ?: return
    cancelCommit()
    transition(UpdateState.Installing(version))
    installJob = scope.launch {
      try {
        ensureActive()
        if (!enabled.value) return@launch
        val currentSession = preferences.updateSessionId
        val reuse = current is UpdateState.Ready && currentSession != null && installer.exists(appContext, currentSession)
        val sessionId = if (reuse) {
          currentSession!!
        } else {
          if (currentSession != null) {
            runCatching { installer.abandon(appContext, currentSession) }
            preferences.updateSessionId = null
          }
          preferences.updateNeedsConfirmation = null
          stageVerified(version, verifiedFile(version))
        }
        ensureActive()
        if (!enabled.value) return@launch
        userInitiated = true
        clearFailure(version)
        commit(version, sessionId)
      } catch (error: CancellationException) {
        throw error
      } catch (_: VerifyFailed) {
        userInitiated = false
        fail(version, UpdateFailure.Verify)
      } catch (error: Exception) {
        userInitiated = false
        fail(version, UpdateFailure.Install)
      } finally {
        installJob = null
      }
    }
  }

  override fun offerDue(): Boolean {
    if (!enabled.value) return false
    val eligible = state.value is UpdateState.NeedsConfirmation ||
      (state.value as? UpdateState.Ready)?.silent == false
    return eligible && UpdatePolicy.offerDue(preferences.updateOfferShownAt, clock())
  }

  override fun offerShown() {
    preferences.updateOfferShownAt = clock()
  }

  fun onForeground(foreground: Boolean) {
    this.foreground = foreground
    if (foreground) {
      dreaming = false
      cancelCommit()
    }
  }

  fun onDreaming(dreaming: Boolean) {
    this.dreaming = dreaming
    if (dreaming) cancelCommit()
  }

  fun onStop(userLeaving: Boolean, screenInteractive: Boolean) {
    if (!enabled.value) return
    val ready = state.value as? UpdateState.Ready ?: return
    if (!ready.silent || !UpdatePolicy.installOnStop(sdk, userLeaving, screenInteractive, dreaming)) return
    scheduleCommit()
  }

  fun onScreenOff() {
    if (!enabled.value || foreground || sdk < UpdatePolicy.SILENT_MIN_SDK) return
    val ready = state.value as? UpdateState.Ready ?: return
    if (ready.silent) scheduleCommit()
  }

  fun onInstallStatus(sessionId: Int, version: String, status: Int, confirm: Intent?, message: String?) {
    if (sessionId != preferences.updateSessionId) return
    when (status) {
      PackageInstaller.STATUS_PENDING_USER_ACTION -> {
        if (userInitiated && foreground && confirm != null) {
          try {
            appContext.startActivity(confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
          } catch (_: Exception) {
            userInitiated = false
            preferences.updateSessionId = null
            preferences.updateNeedsConfirmation = null
            fail(version, UpdateFailure.Install)
          }
        } else {
          preferences.updateNeedsConfirmation = version
          transition(UpdateState.NeedsConfirmation(version))
        }
      }
      PackageInstaller.STATUS_SUCCESS -> {
        userInitiated = false
        transition(UpdateState.Current)
      }
      else -> {
        userInitiated = false
        preferences.updateSessionId = null
        preferences.updateNeedsConfirmation = null
        fail(version, UpdateFailure.Install)
      }
    }
  }

  private fun rehydrate() {
    if (!enabled.value) {
      discardStaged()
      return
    }
    val version = preferences.updateStagedVersion
    if (version == null) {
      transition(UpdateState.Current)
      return
    }
    if (Versions.code(version) <= Versions.code(appVersion)) {
      discardStaged()
      transition(UpdateState.Current)
      return
    }

    val sessionId = preferences.updateSessionId
    if (sessionId != null && installer.exists(appContext, sessionId)) {
      if (preferences.updateNeedsConfirmation == version) transition(UpdateState.NeedsConfirmation(version))
      else transition(UpdateState.Ready(version, UpdatePolicy.silent(sdk)))
      return
    }

    val file = verifiedFile(version)
    if (!file.isFile) {
      discardStaged()
      transition(UpdateState.Current)
      return
    }

    preferences.updateSessionId = null
    preferences.updateNeedsConfirmation = null
    if (preferences.updateFailedVersion == version &&
      !UpdatePolicy.retryDue(preferences.updateFailedAt, clock())
    ) {
      // A failed or cancelled install waits out its backoff across restarts too; Settings can
      // still retry it by hand.
      transition(UpdateState.Failed(version, UpdateFailure.Install))
      return
    }
    transition(UpdateState.Current)
    rehydrateJob = scope.launch {
      try {
        ensureActive()
        if (!enabled.value) return@launch
        val staged = stageVerified(version, file)
        ensureActive()
        if (!enabled.value) return@launch
        markReady(version, staged)
      } catch (error: CancellationException) {
        throw error
      } catch (_: VerifyFailed) {
        fail(version, UpdateFailure.Verify)
      } catch (_: Exception) {
        fail(version, UpdateFailure.Install)
      } finally {
        rehydrateJob = null
      }
    }
  }

  private suspend fun fetch(target: String) {
    val stagedVersion = preferences.updateStagedVersion
    val stagedSession = preferences.updateSessionId
    if (stagedVersion == target && stagedSession != null && installer.exists(appContext, stagedSession)) {
      clearFailure(target)
      if (preferences.updateNeedsConfirmation == target) transition(UpdateState.NeedsConfirmation(target))
      else transition(UpdateState.Ready(target, UpdatePolicy.silent(sdk)))
      return
    }

    if (stagedVersion != null && stagedVersion != target) {
      discardStaged()
    }

    val file = verifiedFile(target)
    if (file.isFile) {
      stageAndPublish(target, file)
      return
    }

    abandonSession()
    clearStagedFields()
    clearUpdatesDir()
    transition(UpdateState.Downloading(target))
    val targetFile = verifiedFile(target)
    val result = try {
      downloader.download(UpdatePolicy.downloadUrl(baseUrl, target), targetFile)
    } catch (error: CancellationException) {
      throw error
    } catch (_: Exception) {
      DownloadResult.Failed("download failed")
    }
    when (result) {
      DownloadResult.NotFound -> {
        targetFile.delete()
        fail(target, UpdateFailure.NotPublished)
        return
      }
      is DownloadResult.Failed -> {
        targetFile.delete()
        fail(target, UpdateFailure.Download)
        return
      }
      DownloadResult.Done -> Unit
    }
    currentCoroutineContext().ensureActive()
    if (!enabled.value) return
    clearUpdatesDir(except = targetFile)
    stageAndPublish(target, targetFile)
  }

  private suspend fun stageAndPublish(version: String, file: File) {
    try {
      val sessionId = stageVerified(version, file)
      currentCoroutineContext().ensureActive()
      markReady(version, sessionId)
    } catch (error: CancellationException) {
      throw error
    } catch (_: VerifyFailed) {
      fail(version, UpdateFailure.Verify)
    } catch (_: Exception) {
      fail(version, UpdateFailure.Install)
    }
  }

  /**
   * Every path to PackageInstaller goes through here, so a file is checked right before it is
   * staged even when it was left on disk by an earlier run that died before checking it.
   */
  private suspend fun stageVerified(version: String, file: File): Int {
    val matches = runCatching { ApkCheck.matches(facts(file), installedFacts(), version) }.getOrDefault(false)
    currentCoroutineContext().ensureActive()
    if (!enabled.value) throw CancellationException("Updates disabled")
    if (!matches) {
      file.delete()
      throw VerifyFailed()
    }
    val sessionId = installer.stage(appContext, file, UpdatePolicy.silent(sdk))
    try {
      currentCoroutineContext().ensureActive()
      if (!enabled.value) throw CancellationException("Updates disabled")
    } catch (error: Throwable) {
      runCatching { installer.abandon(appContext, sessionId) }
      throw error
    }
    preferences.updateStagedVersion = version
    preferences.updateSessionId = sessionId
    preferences.updateNeedsConfirmation = null
    clearFailure(version)
    return sessionId
  }

  private fun markReady(version: String, sessionId: Int) {
    synchronized(stateLock) {
      if (!enabled.value) {
        runCatching { installer.abandon(appContext, sessionId) }
        return
      }
      preferences.updateStagedVersion = version
      preferences.updateSessionId = sessionId
      preferences.updateNeedsConfirmation = null
      clearFailure(version)
      transition(UpdateState.Ready(version, UpdatePolicy.silent(sdk)))
    }
  }

  private fun commit(version: String, sessionId: Int) {
    transition(UpdateState.Installing(version))
    try {
      installer.commit(appContext, sessionId, version)
    } catch (error: CancellationException) {
      throw error
    } catch (error: Exception) {
      preferences.updateSessionId = null
      preferences.updateNeedsConfirmation = null
      runCatching { installer.abandon(appContext, sessionId) }
      userInitiated = false
      fail(version, UpdateFailure.Install)
    }
  }

  private fun scheduleCommit() {
    synchronized(commitLock) {
      commitJob?.cancel()
      lateinit var job: Job
      job = mainScope.launch {
        try {
          delay(UpdatePolicy.COMMIT_DELAY_MS)
          val ready = state.value as? UpdateState.Ready ?: return@launch
          if (!enabled.value || foreground || dreaming || !ready.silent) return@launch
          val sessionId = preferences.updateSessionId ?: return@launch
          if (!installer.exists(appContext, sessionId)) return@launch
          userInitiated = false
          commit(ready.version, sessionId)
        } finally {
          synchronized(commitLock) {
            if (commitJob === job) commitJob = null
          }
        }
      }
      commitJob = job
    }
  }

  private fun cancelCommit() {
    synchronized(commitLock) {
      commitJob?.cancel()
      commitJob = null
    }
  }

  private fun fail(version: String, failure: UpdateFailure) {
    synchronized(stateLock) {
      // A job finishing after the toggle went off must not turn Off back into a failure.
      if (!enabled.value) return
      preferences.updateFailedVersion = version
      preferences.updateFailedAt = clock()
      transition(UpdateState.Failed(version, failure))
    }
  }

  private fun clearFailure(version: String) {
    if (preferences.updateFailedVersion != version) return
    preferences.updateFailedVersion = null
    preferences.updateFailedAt = null
  }

  private fun discardStaged() {
    abandonSession()
    clearStagedFields()
    clearUpdatesDir()
  }

  private fun abandonSession() {
    preferences.updateSessionId?.let { sessionId ->
      runCatching { installer.abandon(appContext, sessionId) }
    }
  }

  private fun clearStagedFields() {
    preferences.updateStagedVersion = null
    preferences.updateSessionId = null
    preferences.updateNeedsConfirmation = null
  }

  private fun clearUpdatesDir(except: File? = null) {
    val keep = except?.canonicalFile
    updatesDir.listFiles()?.forEach { file ->
      if (keep == null || file.canonicalFile != keep) runCatching { file.deleteRecursively() }
    }
  }

  private fun verifiedFile(version: String): File = File(updatesDir, UpdatePolicy.assetName(version))

  private fun transition(next: UpdateState) {
    synchronized(stateLock) {
      if (mutableState.value == next) return
      mutableState.value = next
      AppLog.info(
        "App update",
        mapOf(
          "version" to (next.versionOrNull() ?: "-"),
          "state" to (next::class.simpleName ?: next.toString()),
        ),
      )
    }
  }

  private class VerifyFailed : Exception("The APK does not match this app")

  companion object {
    @Volatile private var instance: AppUpdater? = null

    private val receiver = object : BroadcastReceiver() {
      override fun onReceive(context: Context, intent: Intent) {
        when (intent.action) {
          Intent.ACTION_DREAMING_STARTED -> instance?.onDreaming(true)
          Intent.ACTION_DREAMING_STOPPED -> instance?.onDreaming(false)
          Intent.ACTION_SCREEN_OFF -> instance?.onScreenOff()
        }
      }
    }

    fun get(context: Context): AppUpdater {
      val app = context.applicationContext
      instance?.let { return it }
      return synchronized(this) {
        instance ?: AppUpdater(app, TvPreferences(app), BuildConfig.VERSION_NAME).also { updater ->
          instance = updater
          val filter = IntentFilter().apply {
            addAction(Intent.ACTION_DREAMING_STARTED)
            addAction(Intent.ACTION_DREAMING_STOPPED)
            addAction(Intent.ACTION_SCREEN_OFF)
          }
          ContextCompat.registerReceiver(app, receiver, filter, ContextCompat.RECEIVER_NOT_EXPORTED)
        }
      }
    }
  }
}
