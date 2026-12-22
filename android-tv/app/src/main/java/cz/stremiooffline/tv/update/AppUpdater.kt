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
import kotlinx.coroutines.CoroutineStart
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
  private val mainScope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate),
  private val scheduleBackup: ((Context, String, Long, Long) -> String)? = null,
  private val interactive: () -> Boolean = { appContext.getSystemService(android.os.PowerManager::class.java).isInteractive },
  private val updatesDir: File = File(appContext.filesDir, "updates"),
) : UpdateController {
  private val mutableState = MutableStateFlow<UpdateState>(UpdateState.Off)
  override val state: StateFlow<UpdateState> = mutableState
  private val mutableEnabled = MutableStateFlow(preferences.autoUpdate)
  override val enabled: StateFlow<Boolean> = mutableEnabled
  private val mutableCheck = MutableStateFlow(initialCheck())
  override val check: StateFlow<UpdateCheck> = mutableCheck
  private val mutableUpdateRequestId = MutableStateFlow(
    preferences.updateRequestId?.takeIf { it.matches(Regex("[A-Za-z0-9_-]{24}")) },
  )
  internal val updateRequestId: StateFlow<String?> = mutableUpdateRequestId

  private val lock = Any()
  private var foreground = false
  private var dreaming = false
  private var eligibleExit = false
  private var screenOff = false
  private var boundOrigin: String? = null
  private var boundSession: Any? = null
  private var scopeGeneration = 0L
  private var requestGeneration = 0L
  private var confirmedTarget: String? = null
  private var refreshJob: Job? = null
  private var rehydrateJob: Job? = null
  private var installJob: Job? = null
  private var commitJob: Job? = null
  private var commitSerial = 0L
  private var manualToken: Long? = null
  /** The install whose Android dialog was opened and has not reported back. */
  private var dialogToken: Long? = null
  private var dialogJob: Job? = null
  private var lastServerVersion: (suspend () -> String)? = null

  init {
    if (preferences.updateRequestId != mutableUpdateRequestId.value) {
      preferences.updateRequestId = mutableUpdateRequestId.value
    }
    preferences.lastInstallAttempt?.let {
      AppLog.info("Previous install attempt", mapOf("attempt" to it, "installed" to appVersion))
    }
    rehydrate()
  }

  /**
   * Binds all new work to the selected server. [session] names the account: a reopened app has a new
   * API client for the same one, and keeps what is staged. Passing null discharges the signed-in scope and
   * invalidates anything that could otherwise install after sign-out or a profile change.
   */
  fun bindServer(origin: String?, session: Any? = null) {
    val next = origin?.trim()?.trimEnd('/')?.takeIf { it.isNotEmpty() }
    synchronized(lock) {
      if (next == boundOrigin && next != null && boundSession == session) return
      if (next == null && boundOrigin == null && !hasScopedUpdateLocked()) return
      val stored = preferences.updateServerOrigin
      val keep = next != null && boundOrigin == null && stored == next
      if (!keep) {
        scopeGeneration++
        requestGeneration++
        cancelJobsLocked()
        eligibleExit = false
        confirmedTarget = null
        manualToken = null
        mutableUpdateRequestId.value = null
        preferences.updateRequestId = null
        preferences.updateLastCheckAt = null
        discardStagedLocked()
        clearFailureLocked()
        preferences.updateDeferredAt = null
        publishCheckLocked(UpdateCheck(UpdateCheck.UNKNOWN, null, null))
        transition(if (enabled.value) UpdateState.Current else UpdateState.Off)
      }
      boundSession = session
      boundOrigin = next
      preferences.updateServerOrigin = next
      lastServerVersion = null
    }
  }

  /**
   * Called by AppRoot when a server is available. A force skips the throttle and replaces a check
   * already in flight; checkNow never replaces one.
   */
  fun refresh(force: Boolean = false, serverVersion: suspend () -> String) {
    requestCheck(serverVersion, force = force, bypassRetry = false, replace = force)
  }

  /** One explicit lookup, bypassing its throttle and the current download retry window. */
  override fun checkNow() {
    val ask = synchronized(lock) {
      if (!enabled.value) return
      preferences.updateDeferredAt = null
      lastServerVersion ?: return
    }
    requestCheck(ask, force = true, bypassRetry = true, replace = false)
  }

  /** A browser asked for this TV to check now. It changes no local policy or install eligibility. */
  internal fun requestUpdate(id: String, serverVersion: suspend () -> String) {
    val ask = synchronized(lock) {
      lastServerVersion = serverVersion
      preferences.updateDeferredAt = null
      if (!enabled.value || state.value is UpdateState.Installing ||
        state.value is UpdateState.Downloading && refreshJob?.isActive == true
      ) {
        acceptRequestLocked(id)
        return
      }
      serverVersion
    }
    // The check starts first: a report must not pair this request with the previous result.
    requestCheck(ask, force = true, bypassRetry = true, replace = true)
    synchronized(lock) { acceptRequestLocked(id) }
  }

  private fun acceptRequestLocked(id: String) {
    mutableUpdateRequestId.value = id
    preferences.updateRequestId = id
  }

  private fun requestCheck(
    serverVersion: suspend () -> String,
    force: Boolean,
    bypassRetry: Boolean,
    replace: Boolean,
  ) {
    var toStart: Job? = null
    synchronized(lock) {
      lastServerVersion = serverVersion
      if (!enabled.value) return
      if (state.value is UpdateState.Installing) return
      if (refreshJob != null) {
        if (!replace) return
        refreshJob?.cancel()
      }
      val now = clock()
      val answered = mutableCheck.value.result == UpdateCheck.OK
      if (!force && !UpdatePolicy.checkDue(preferences.updateLastCheckAt, now, answered)) return
      cancelTimerLocked()
      val request = ++requestGeneration
      val scopeId = scopeGeneration
      preferences.updateLastCheckAt = now
      publishCheckLocked(UpdateCheck(UpdateCheck.CHECKING, now, mutableCheck.value.checkedAt))
      lateinit var job: Job
      job = scope.launch(start = CoroutineStart.LAZY) {
        try {
          runCheck(serverVersion, request, scopeId, bypassRetry)
        } finally {
          synchronized(lock) {
            if (refreshJob === job) refreshJob = null
          }
        }
      }
      refreshJob = job
      toStart = job
    }
    toStart?.start()
  }

  private suspend fun runCheck(
    serverVersion: suspend () -> String,
    request: Long,
    scopeId: Long,
    bypassRetry: Boolean,
  ) {
    val recovering = synchronized(lock) { rehydrateJob }
    recovering?.join()
    currentCoroutineContext().ensureActive()
    val server = try {
      serverVersion()
    } catch (error: CancellationException) {
      throw error
    } catch (_: Exception) {
      completeCheckFailure(UpdateCheck.UNAVAILABLE, request, scopeId)
      return
    }
    currentCoroutineContext().ensureActive()
    val version = UpdatePolicy.version(server)
    if (version == null) {
      completeCheckFailure(UpdateCheck.INVALID, request, scopeId)
      return
    }

    var fetch: String? = null
    synchronized(lock) {
      if (!isCurrent(request, scopeId)) return
      AppLog.info("Update versions", mapOf("installed" to appVersion, "server" to version))
      val target = UpdatePolicy.target(appVersion, version)
      if (target == null) {
        confirmedTarget = null
        cancelCommitLocked()
        if (state.value !is UpdateState.Installing) {
          discardStagedLocked()
          clearFailureLocked()
          transition(UpdateState.Current)
        }
        publishAnsweredLocked()
        return
      }
      val failedVersion = preferences.updateFailedVersion
      if (failedVersion == target && !bypassRetry) {
        val reason = failedReasonLocked()
        if (reason == UpdateFailure.Verify ||
          !retryDueLocked(reason)
        ) {
          publishAnsweredLocked()
          return
        }
      }
      if (failedVersion == target && bypassRetry) clearFailureLocked()
      fetch = target
    }
    fetch?.let { fetch(it, request, scopeId) }
  }

  /** Published only once the state holds what the answer led to: a report pairing "ok" with an idle
   *  state tells the server there was nothing to update. */
  private fun publishAnsweredLocked() {
    publishCheckLocked(UpdateCheck(UpdateCheck.OK, mutableCheck.value.attemptedAt, clock()))
  }

  private fun completeCheckFailure(result: String, request: Long, scopeId: Long) {
    var toStart: Job? = null
    synchronized(lock) {
      if (!isCurrent(request, scopeId)) return
      publishCheckLocked(
        UpdateCheck(result, mutableCheck.value.attemptedAt, mutableCheck.value.checkedAt),
      )
      confirmedTarget = null
      cancelTimerLocked()
      // An update staged earlier still goes in; the commit asks the server once more first.
      toStart = maybeScheduleCommitLocked()
    }
    toStart?.start()
  }

  private suspend fun fetch(target: String, request: Long, scopeId: Long) {
    var scheduleJob: Job? = null
    var retained = false
    synchronized(lock) {
      if (!isCurrent(request, scopeId)) return
      val staged = preferences.updateStagedVersion
      val session = preferences.updateSessionId
      if (staged == target && preferences.updateNeedsConfirmation == target && verifiedFile(target).isFile) {
        confirmedTarget = target
        transition(UpdateState.NeedsConfirmation(target))
        publishAnsweredLocked()
        return
      }
      if (staged == target && session != null && installer.exists(appContext, session)) {
        retained = true
        clearFailureLocked()
        preferences.updateServerOrigin = boundOrigin ?: preferences.updateServerOrigin
        confirmedTarget = target
        if (preferences.updateNeedsConfirmation == target) {
          transition(UpdateState.NeedsConfirmation(target))
          publishAnsweredLocked()
        } else {
          transition(UpdateState.Ready(target, UpdatePolicy.silent(sdk)))
          publishAnsweredLocked()
          scheduleJob = maybeScheduleCommitLocked()
        }
      }
      if (staged != null && staged != target) discardStagedLocked()
    }
    scheduleJob?.start()
    if (retained) return

    val file = verifiedFile(target)
    if (file.isFile) {
      synchronized(lock) {
        if (!isCurrent(request, scopeId)) return
        transition(UpdateState.Downloading(target))
        publishAnsweredLocked()
      }
      stageAndPublish(target, file, request, scopeId, confirm = true)
      return
    }

    synchronized(lock) {
      if (!isCurrent(request, scopeId)) return
      abandonSessionLocked()
      clearStagedFieldsLocked()
      clearUpdatesDir()
      confirmedTarget = null
      transition(UpdateState.Downloading(target))
      publishAnsweredLocked()
      // A process that dies here starts over at the next launch instead of waiting out the interval.
      preferences.updateLastCheckAt = null
    }
    val targetFile = verifiedFile(target)
    val result = try {
      downloader.download(UpdatePolicy.downloadUrl(baseUrl, target), targetFile)
    } catch (error: CancellationException) {
      throw error
    } catch (_: Exception) {
      DownloadResult.Failed("download failed")
    }
    currentCoroutineContext().ensureActive()
    synchronized(lock) {
      if (isCurrent(request, scopeId)) preferences.updateLastCheckAt = clock()
    }
    when (result) {
      DownloadResult.NotFound -> {
        targetFile.delete()
        fail(target, UpdateFailure.NotPublished, request, scopeId)
        return
      }
      DownloadResult.Storage -> {
        targetFile.delete()
        fail(target, UpdateFailure.Storage, request, scopeId)
        return
      }
      is DownloadResult.Failed -> {
        targetFile.delete()
        fail(target, UpdateFailure.Download, request, scopeId)
        return
      }
      DownloadResult.Done -> Unit
    }
    synchronized(lock) {
      if (!isCurrent(request, scopeId)) {
        targetFile.delete()
        return
      }
      clearUpdatesDir(except = targetFile)
    }
    stageAndPublish(target, targetFile, request, scopeId, confirm = true)
  }

  private suspend fun stageAndPublish(
    version: String,
    file: File,
    request: Long,
    scopeId: Long,
    confirm: Boolean,
  ) {
    try {
      val staged = stageVerified(version, file, scopeId)
      var scheduleJob: Job? = null
      val accepted = synchronized(lock) {
        if (!isCurrent(request, scopeId) || !enabled.value) {
          false
        } else {
          preferences.updateStagedVersion = version
          preferences.updateSessionId = staged.sessionId
          preferences.updateInstallToken = staged.token
          preferences.updateNeedsConfirmation = null
          preferences.updateServerOrigin = boundOrigin ?: preferences.updateServerOrigin
          clearFailureLocked()
          confirmedTarget = if (confirm) version else null
          transition(UpdateState.Ready(version, UpdatePolicy.silent(sdk)))
          issueTicketLocked()
          scheduleJob = maybeScheduleCommitLocked()
          true
        }
      }
      if (!accepted) {
        runCatching { installer.abandon(appContext, staged.sessionId) }
      } else {
        scheduleJob?.start()
      }
    } catch (error: CancellationException) {
      throw error
    } catch (_: VerifyFailed) {
      file.delete()
      fail(version, UpdateFailure.Verify, request, scopeId)
    } catch (_: Exception) {
      fail(version, UpdateFailure.Install, request, scopeId)
    }
  }

  private suspend fun stageVerified(version: String, file: File, scopeId: Long): Staged {
    val matches = runCatching { ApkCheck.matches(facts(file), installedFacts(), version) }.getOrDefault(false)
    currentCoroutineContext().ensureActive()
    synchronized(lock) {
      if (!enabled.value || scopeGeneration != scopeId) throw CancellationException("Update scope changed")
    }
    if (!matches) {
      file.delete()
      throw VerifyFailed()
    }
    val token = allocateTokenLocked()
    val sessionId = installer.stage(appContext, file, UpdatePolicy.silent(sdk))
    try {
      currentCoroutineContext().ensureActive()
      synchronized(lock) {
        if (!enabled.value || scopeGeneration != scopeId) throw CancellationException("Update scope changed")
      }
    } catch (error: Throwable) {
      runCatching { installer.abandon(appContext, sessionId) }
      throw error
    }
    return Staged(sessionId, token)
  }

  private fun allocateTokenLocked(): Long {
    synchronized(lock) {
      val next = maxOf(preferences.updateInstallToken ?: 0L, 0L) + 1L
      preferences.updateInstallToken = next
      return next
    }
  }

  override fun setEnabled(enabled: Boolean) {
    synchronized(lock) {
      if (this.enabled.value == enabled) return
      mutableEnabled.value = enabled
      preferences.autoUpdate = enabled
      if (enabled) {
        transition(UpdateState.Current)
        preferences.updateLastCheckAt = null
      } else {
        scopeGeneration++
        requestGeneration++
        cancelJobsLocked()
        eligibleExit = false
        confirmedTarget = null
        manualToken = null
        discardStagedLocked()
        clearFailureLocked()
        preferences.updateDeferredAt = null
        preferences.updateServerOrigin = boundOrigin
        transition(UpdateState.Off)
      }
    }
    if (enabled) {
      setUnknownCheck()
      lastServerVersion?.let { refresh(force = true, serverVersion = it) }
    } else {
      setUnknownCheck()
    }
  }

  override fun installNow() {
    var toStart: Job? = null
    synchronized(lock) {
      if (!enabled.value || installJob != null || state.value is UpdateState.Installing) return
      val current = state.value
      if (current !is UpdateState.Ready &&
        current !is UpdateState.NeedsConfirmation &&
        !(current is UpdateState.Failed && current.failure == UpdateFailure.Install)
      ) {
        return
      }
      val version = current.versionOrNull() ?: return
      if (mutableCheck.value.result == UpdateCheck.CHECKING) stopCheckLocked()
      if (boundSession != null && !serverUsableLocked()) return
      if (boundSession != null && current !is UpdateState.Failed && confirmedTarget != version &&
        !cachedForServer(version)
      ) return
      val scopeId = scopeGeneration
      cancelCommitLocked()
      dialogToken = null
      transition(UpdateState.Installing(version))
      manualToken = if (current is UpdateState.Ready) preferences.updateInstallToken else null
      lateinit var job: Job
      job = scope.launch(start = CoroutineStart.LAZY) {
        try {
          manualInstall(version, current is UpdateState.Ready, scopeId)
        } finally {
          synchronized(lock) {
            if (installJob === job) installJob = null
          }
        }
      }
      installJob = job
      toStart = job
    }
    toStart?.start()
  }

  private suspend fun manualInstall(version: String, mayReuse: Boolean, scopeId: Long) {
    try {
      val session = preferences.updateSessionId
      val savedToken = preferences.updateInstallToken
      val staged = if (mayReuse && session != null && savedToken != null &&
        preferences.updateStagedVersion == version && installer.exists(appContext, session)
      ) {
        Staged(session, savedToken)
      } else {
        synchronized(lock) {
          if (!isScope(scopeId) || state.value !is UpdateState.Installing) {
            throw CancellationException("Install scope changed")
          }
          abandonSessionLocked()
          preferences.updateSessionId = null
          preferences.updateNeedsConfirmation = null
        }
        val fresh = stageVerified(version, verifiedFile(version), scopeId)
        synchronized(lock) {
          if (!isScope(scopeId) || state.value !is UpdateState.Installing) {
            runCatching { installer.abandon(appContext, fresh.sessionId) }
            throw CancellationException("Install scope changed")
          }
          preferences.updateStagedVersion = version
          preferences.updateSessionId = fresh.sessionId
          preferences.updateInstallToken = fresh.token
          preferences.updateNeedsConfirmation = null
        }
        fresh
      }
      synchronized(lock) {
        if (!isScope(scopeId) || state.value !is UpdateState.Installing) {
          throw CancellationException("Install scope changed")
        }
        manualToken = staged.token
        recordAttempt(version, "manual")
      }
      installer.commit(appContext, staged.sessionId, version, staged.token)
    } catch (error: CancellationException) {
      throw error
    } catch (_: VerifyFailed) {
      fail(version, UpdateFailure.Verify, requestGeneration, scopeId)
    } catch (_: Exception) {
      fail(version, UpdateFailure.Install, requestGeneration, scopeId)
    }
  }

  override fun offerDue(): Boolean {
    if (!enabled.value || (boundSession != null && !serverUsableLocked())) return false
    return needsViewer() && UpdatePolicy.offerDue(preferences.updateDeferredAt, clock())
  }

  private fun needsViewer(): Boolean = state.value is UpdateState.NeedsConfirmation ||
    (state.value as? UpdateState.Ready)?.silent == false

  override fun offerShown() {
    AppLog.info("Update offered", mapOf("version" to (state.value.versionOrNull() ?: "-")))
  }

  override fun deferOffer(version: String) {
    synchronized(lock) {
      // Later answers the offer on screen, whatever a check does behind it.
      if (enabled.value && state.value.versionOrNull() == version && needsViewer()) {
        preferences.updateDeferredAt = clock()
      }
    }
  }

  fun onForeground(foreground: Boolean) {
    var toStart: Job? = null
    synchronized(lock) {
      this.foreground = foreground
      if (foreground) {
        screenOff = false
        dreaming = false
        eligibleExit = false
        cancelCommitLocked()
        toStart = awaitDialogResultLocked()
      } else {
        dialogJob?.cancel()
        dialogJob = null
      }
    }
    toStart?.start()
  }

  /** Home closes Android's install dialog without a result, which would leave Installing for good. */
  private fun awaitDialogResultLocked(): Job? {
    val token = dialogToken ?: return null
    if (dialogJob?.isActive == true) return null
    val job = mainScope.launch(start = CoroutineStart.LAZY) {
      delay(UpdatePolicy.DIALOG_RESULT_MS)
      synchronized(lock) {
        val installing = state.value as? UpdateState.Installing ?: return@launch
        if (!foreground || dialogToken != token || preferences.updateInstallToken != token) return@launch
        dialogToken = null
        manualToken = null
        preferences.updateNeedsConfirmation = installing.version
        transition(UpdateState.NeedsConfirmation(installing.version))
      }
    }
    dialogJob = job
    return job
  }

  fun onDreaming(dreaming: Boolean) {
    var toStart: Job? = null
    synchronized(lock) {
      this.dreaming = dreaming
      // Android may report the screen off before the end of the screensaver it interrupts.
      if (dreaming) cancelTimerLocked() else toStart = maybeScheduleCommitLocked()
    }
    toStart?.start()
  }

  fun onStop(userLeaving: Boolean, screenInteractive: Boolean) {
    var toStart: Job? = null
    synchronized(lock) {
      if (!enabled.value) return
      if (UpdatePolicy.installOnStop(sdk, userLeaving, screenInteractive, dreaming)) {
        val turningOff = !screenInteractive
        if (screenOff != turningOff) cancelTimerLocked()
        screenOff = turningOff
        eligibleExit = true
        toStart = maybeScheduleCommitLocked()
      }
      issueTicketLocked()
    }
    toStart?.start()
  }

  fun onScreenOn() {
    synchronized(lock) {
      if (screenOff || boundOrigin == null) {
        eligibleExit = false
        screenOff = false
        cancelTimerLocked()
      }
    }
  }

  fun onScreenOff() {
    var toStart: Job? = null
    synchronized(lock) {
      if (!enabled.value || foreground || sdk < UpdatePolicy.SILENT_MIN_SDK) return
      if (!screenOff) cancelTimerLocked()
      screenOff = true
      eligibleExit = true
      issueTicketLocked()
      toStart = maybeScheduleCommitLocked()
    }
    toStart?.start()
  }

  fun onInstallStatus(
    sessionId: Int,
    version: String,
    status: Int,
    confirm: Intent?,
    message: String?,
  ) = reportInstallStatus(sessionId, version, status, confirm, null)

  internal fun onInstallStatus(
    sessionId: Int,
    version: String,
    status: Int,
    confirm: Intent?,
    message: String?,
    token: Long?,
  ) = reportInstallStatus(sessionId, version, status, confirm, token)

  private fun reportInstallStatus(
    sessionId: Int,
    version: String,
    status: Int,
    confirm: Intent?,
    suppliedToken: Long?,
  ) {
    var launch: Intent? = null
    var launchToken: Long? = null
    synchronized(lock) {
      val savedSession = preferences.updateSessionId ?: return
      val savedVersion = preferences.updateStagedVersion ?: return
      val savedToken = preferences.updateInstallToken ?: return
      if (sessionId != savedSession || version != savedVersion || (suppliedToken != null && suppliedToken != savedToken)) {
        return
      }
      AppLog.info("Update installer result", mapOf("version" to version, "status" to status.toString()))
      dialogToken = null
      when (status) {
        PackageInstaller.STATUS_PENDING_USER_ACTION -> {
          if (manualToken == savedToken && foreground && confirm != null) {
            launch = confirm
            launchToken = savedToken
            dialogToken = savedToken
          } else {
            preferences.updateNeedsConfirmation = version
            manualToken = null
            transition(UpdateState.NeedsConfirmation(version))
          }
        }
        PackageInstaller.STATUS_FAILURE_ABORTED -> {
          // A dismissed Android dialog leaves the verified APK usable, but its session is finished.
          manualToken = null
          eligibleExit = false
          cancelCommitLocked()
          preferences.updateSessionId = null
          preferences.updateNeedsConfirmation = version
          preferences.updateDeferredAt = null
          clearFailureLocked()
          transition(UpdateState.NeedsConfirmation(version))
        }
        PackageInstaller.STATUS_SUCCESS -> {
          confirmedTarget = null
          eligibleExit = false
          manualToken = null
          clearStagedFieldsLocked()
          clearFailureLocked()
          transition(UpdateState.Current)
        }
        else -> {
          manualToken = null
          preferences.updateSessionId = null
          preferences.updateNeedsConfirmation = null
          failLocked(version, UpdateFailure.Install)
        }
      }
    }
    val intent = launch ?: return
    try {
      appContext.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    } catch (_: Exception) {
      synchronized(lock) {
        if (launchToken == preferences.updateInstallToken) {
          manualToken = null
          preferences.updateSessionId = null
          preferences.updateNeedsConfirmation = null
          failLocked(version, UpdateFailure.Install)
        }
      }
    }
  }

  private fun rehydrate() {
    var toStart: Job? = null
    synchronized(lock) {
      if (!enabled.value) {
        discardStagedLocked()
        transition(UpdateState.Off)
        return
      }
      val version = preferences.updateStagedVersion
      if (version == null) {
        val failed = preferences.updateFailedVersion
        if (failed != null && Versions.code(failed) > Versions.code(appVersion)) {
          transition(UpdateState.Failed(failed, failedReasonLocked()))
        } else {
          clearFailureLocked()
          transition(UpdateState.Current)
        }
        return
      }
      if (Versions.code(version) <= Versions.code(appVersion)) {
        discardStagedLocked()
        clearFailureLocked()
        transition(UpdateState.Current)
        return
      }
      val sessionId = preferences.updateSessionId
      if (sessionId != null && installer.exists(appContext, sessionId)) {
        if (preferences.updateInstallToken == null) preferences.updateInstallToken = allocateTokenLocked()
        confirmedTarget = null
        if (preferences.updateNeedsConfirmation == version) transition(UpdateState.NeedsConfirmation(version))
        else transition(UpdateState.Ready(version, UpdatePolicy.silent(sdk)))
        return
      }

      val file = verifiedFile(version)
      if (!file.isFile) {
        discardStagedLocked()
        if (preferences.updateFailedVersion == version) {
          transition(UpdateState.Failed(version, failedReasonLocked()))
        } else {
          clearFailureLocked()
          transition(UpdateState.Current)
        }
        return
      }

      if (preferences.updateNeedsConfirmation == version) {
        preferences.updateSessionId = null
        transition(UpdateState.NeedsConfirmation(version))
        return
      }
      val reason = failedReasonLocked()
      val blocked = preferences.updateFailedVersion == version &&
        (reason == UpdateFailure.Verify ||
          !retryDueLocked(reason))
      if (blocked) {
        preferences.updateSessionId = null
        preferences.updateNeedsConfirmation = null
        transition(UpdateState.Failed(version, reason))
        return
      }

      preferences.updateSessionId = null
      preferences.updateNeedsConfirmation = null
      confirmedTarget = null
      transition(UpdateState.Current)
      val scopeId = scopeGeneration
      lateinit var job: Job
      job = scope.launch(start = CoroutineStart.LAZY) {
        try {
          stageAndPublish(version, file, requestGeneration, scopeId, confirm = false)
        } finally {
          synchronized(lock) {
            if (rehydrateJob === job) rehydrateJob = null
          }
        }
      }
      rehydrateJob = job
      toStart = job
    }
    toStart?.start()
  }

  private fun cachedForServer(version: String): Boolean =
    boundOrigin != null && preferences.updateServerOrigin == boundOrigin &&
      preferences.updateStagedVersion == version && serverUsableLocked()

  /** A server that is merely out of reach does not withdraw what it offered before. */
  private fun serverUsableLocked(): Boolean =
    mutableCheck.value.result == UpdateCheck.OK || mutableCheck.value.result == UpdateCheck.UNAVAILABLE

  private fun stopCheckLocked() {
    refreshJob?.cancel()
    refreshJob = null
    requestGeneration++
    val last = mutableCheck.value
    publishCheckLocked(
      last.copy(result = if (last.checkedAt == null) UpdateCheck.UNAVAILABLE else UpdateCheck.OK),
    )
  }

  private fun maybeScheduleCommitLocked(): Job? {
    if (!enabled.value || !eligibleExit || foreground || dreaming || commitJob?.isActive == true) return null
    val ready = state.value as? UpdateState.Ready ?: return null
    if (!ready.silent || !serverUsableLocked()) return null
    // The server may have moved on since the last check, so nothing goes in unattended unasked.
    val validate = lastServerVersion ?: return null
    if (preferences.updateStagedVersion != ready.version || preferences.updateSessionId == null) return null
    val token = preferences.updateInstallToken ?: return null
    if (preferences.updateServerOrigin != boundOrigin) return null
    val forScreenOff = screenOff
    val wait = if (forScreenOff) UpdatePolicy.SCREEN_OFF_DELAY_MS else UpdatePolicy.COMMIT_DELAY_MS
    val reason = if (screenOff) "screen-off" else "background"
    AppLog.info("Update scheduled", mapOf("reason" to reason, "delayMs" to wait.toString()))
    val serial = ++commitSerial
    val scopeId = scopeGeneration
    val request = requestGeneration
    lateinit var job: Job
    job = mainScope.launch(start = CoroutineStart.LAZY) {
      try {
        // A frozen process wakes with this long overdue; the pause lets a return to the app go first.
        delay(wait - UpdatePolicy.SETTLE_MS)
        delay(UpdatePolicy.SETTLE_MS)
        val target = try {
          UpdatePolicy.version(validate())
        } catch (error: CancellationException) {
          throw error
        } catch (_: Exception) {
          null
        }
        synchronized(lock) {
          if (serial != commitSerial || !isCurrent(request, scopeId) || target == null) return@launch
          if (target != ready.version) {
            withdrawLocked()
            return@launch
          }
          confirmedTarget = target
        }
        if (forScreenOff && interactive()) return@launch
        val attempt = beginAutomaticCommit(ready.version, token, serial, request, scopeId) ?: return@launch
        commitAttempt(attempt)
      } finally {
        synchronized(lock) {
          if (commitJob === job) commitJob = null
        }
      }
    }
    commitJob = job
    return job
  }

  private fun beginAutomaticCommit(
    version: String,
    token: Long,
    serial: Long,
    request: Long,
    scopeId: Long,
  ): CommitAttempt? {
    synchronized(lock) {
      if (!enabled.value || serial != commitSerial || !eligibleExit || foreground || dreaming) return null
      if (!isCurrent(request, scopeId) || confirmedTarget != version) return null
      val ready = state.value as? UpdateState.Ready ?: return null
      val session = preferences.updateSessionId ?: return null
      if (!ready.silent || ready.version != version || preferences.updateInstallToken != token) return null
      if (preferences.updateStagedVersion != version || preferences.updateServerOrigin != boundOrigin) return null
      if (!installer.exists(appContext, session)) return null
      eligibleExit = false
      preferences.updateWorkId = null
      manualToken = null
      recordAttempt(version, if (screenOff) "screen-off" else "background")
      transition(UpdateState.Installing(version))
      return CommitAttempt(version, session, token, request, scopeId)
    }
  }

  private fun recordAttempt(version: String, reason: String) {
    preferences.lastInstallAttempt = "${clock()} $appVersion -> $version ($reason)"
    AppLog.info("Install requested", mapOf("version" to version, "reason" to reason))
  }

  /** Called by the background job right after the server confirmed [version]. */
  internal fun recoverIdleInstall(workId: String, version: String, token: Long) {
    synchronized(lock) {
      if (preferences.updateWorkId != workId || !enabled.value || foreground || interactive() ||
        preferences.updateServerOrigin == null || preferences.updateInstallToken != token ||
        (boundOrigin != null && boundOrigin != preferences.updateServerOrigin) ||
        state.value != UpdateState.Ready(version, true)
      ) return
      val session = preferences.updateSessionId ?: return
      if (!installer.exists(appContext, session)) return
      if (mutableCheck.value.result == UpdateCheck.CHECKING) stopCheckLocked()
      cancelCommitLocked()
      recordAttempt(version, "idle-recovery")
      transition(UpdateState.Installing(version))
      commitAttempt(CommitAttempt(version, session, token, requestGeneration, scopeGeneration))
    }
  }

  /** Called by the background job when the server answered with another version than the staged one. */
  internal fun withdrawIdleInstall(workId: String, version: String, token: Long) {
    synchronized(lock) {
      if (preferences.updateWorkId != workId || foreground || preferences.updateInstallToken != token ||
        state.value.versionOrNull() != version || state.value is UpdateState.Installing
      ) return
      cancelTimerLocked()
      withdrawLocked()
    }
  }

  /** Drops the staged version the server no longer offers; the next look asks again at once. */
  private fun withdrawLocked() {
    discardStagedLocked()
    transition(UpdateState.Current)
    if (mutableCheck.value.result == UpdateCheck.CHECKING) return
    setUnknownCheck()
    preferences.updateLastCheckAt = null
  }

  private fun commitAttempt(attempt: CommitAttempt) {
    try {
      installer.commit(appContext, attempt.sessionId, attempt.version, attempt.token)
    } catch (_: Exception) {
      fail(attempt.version, UpdateFailure.Install, attempt.request, attempt.scopeId, attempt.token)
    }
  }

  private fun discardStagedLocked() {
    dropTicketLocked()
    abandonSessionLocked()
    clearStagedFieldsLocked()
    clearUpdatesDir()
    confirmedTarget = null
  }

  private fun abandonSessionLocked() {
    preferences.updateSessionId?.let { sessionId ->
      runCatching { installer.abandon(appContext, sessionId) }
    }
  }

  private fun clearStagedFieldsLocked() {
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

  private fun failedReasonLocked(): UpdateFailure =
    preferences.updateFailedReason?.let { stored ->
      UpdateFailure.values().firstOrNull { it.name == stored }
    } ?: UpdateFailure.Install

  private fun fail(
    version: String,
    failure: UpdateFailure,
    request: Long,
    scopeId: Long,
    token: Long? = null,
  ) {
    synchronized(lock) {
      if (!enabled.value || !isCurrent(request, scopeId)) return
      if (token != null && preferences.updateInstallToken != token) return
      failLocked(version, failure)
    }
  }

  private fun failLocked(version: String, failure: UpdateFailure) {
    if (!enabled.value) return
    abandonSessionLocked()
    preferences.updateSessionId = null
    preferences.updateNeedsConfirmation = null
    manualToken = null
    AppLog.info("Update failure", mapOf("version" to version, "reason" to failure.name))
    val attempts = if (preferences.updateFailedVersion == version) preferences.updateFailureCount + 1 else 1
    preferences.updateFailedVersion = version
    preferences.updateFailedAt = clock()
    preferences.updateFailureCount = attempts
    preferences.updateFailedReason = failure.name
    confirmedTarget = null
    eligibleExit = false
    cancelCommitLocked()
    transition(UpdateState.Failed(version, failure))
  }

  /** Only a failed download waits longer each time; the file of a failed install is already here. */
  private fun retryDueLocked(reason: UpdateFailure): Boolean = UpdatePolicy.retryDue(
    preferences.updateFailedAt, clock(), if (reason == UpdateFailure.Install) 1 else preferences.updateFailureCount,
  )

  private fun clearFailureLocked() {
    preferences.updateFailedVersion = null
    preferences.updateFailedAt = null
    preferences.updateFailureCount = 0
    preferences.updateFailedReason = null
  }

  /** Stops the timer of this process and keeps the ticket: Android freezes an app soon after it is
   *  left, and from then on only the background job gets to run. */
  private fun cancelTimerLocked() {
    commitSerial++
    commitJob?.cancel()
    commitJob = null
  }

  private fun cancelCommitLocked() {
    dropTicketLocked()
    cancelTimerLocked()
  }

  private fun dropTicketLocked() {
    if (preferences.updateWorkId != null) preferences.updateWorkId = null
  }

  /** Hands a staged silent update to the background job, which installs only behind a dark screen and
   *  asks the server first, so no more than the app being out of the way is needed here. */
  private fun issueTicketLocked() {
    val backup = scheduleBackup ?: return
    val ready = state.value as? UpdateState.Ready ?: return
    val token = preferences.updateInstallToken ?: return
    // An app opened out of the server's reach has bound nothing yet; the job checks the stored session.
    val origin = preferences.updateServerOrigin ?: return
    if (!enabled.value || foreground || !ready.silent || preferences.updateStagedVersion != ready.version ||
      (boundOrigin != null && boundOrigin != origin)
    ) return
    val wait = if (screenOff) UpdatePolicy.SCREEN_OFF_DELAY_MS else UpdatePolicy.COMMIT_DELAY_MS
    preferences.updateWorkId = runCatching { backup(appContext, ready.version, token, wait) }
      .onFailure { AppLog.warn("Idle install backup unavailable") }.getOrNull()
  }

  private fun cancelJobsLocked() {
    refreshJob?.cancel()
    rehydrateJob?.cancel()
    installJob?.cancel()
    cancelCommitLocked()
    refreshJob = null
    rehydrateJob = null
    installJob = null
  }

  private fun hasScopedUpdateLocked(): Boolean =
    refreshJob?.isActive == true || rehydrateJob?.isActive == true || installJob?.isActive == true ||
      commitJob?.isActive == true || preferences.updateStagedVersion != null || preferences.updateFailedVersion != null ||
      preferences.updateServerOrigin != null || preferences.updateRequestId != null ||
      mutableCheck.value.result != UpdateCheck.UNKNOWN

  private fun isCurrent(request: Long, scopeId: Long): Boolean =
    enabled.value && request == requestGeneration && scopeId == scopeGeneration

  private fun isScope(scopeId: Long): Boolean =
    enabled.value && scopeId == scopeGeneration

  private fun initialCheck(): UpdateCheck {
    val stored = preferences.updateCheckResult
    val result = when (stored) {
      UpdateCheck.CHECKING -> UpdateCheck.UNAVAILABLE
      UpdateCheck.OK, UpdateCheck.UNAVAILABLE, UpdateCheck.INVALID -> stored
      else -> UpdateCheck.UNKNOWN
    }
    return UpdateCheck(result, preferences.updateCheckAttemptedAt, preferences.updateCheckCheckedAt)
  }

  private fun setUnknownCheck() {
    synchronized(lock) {
      publishCheckLocked(UpdateCheck(UpdateCheck.UNKNOWN, null, null))
    }
  }

  private fun publishCheckLocked(next: UpdateCheck) {
    AppLog.info("Update check", mapOf("result" to next.result))
    mutableCheck.value = next
    preferences.updateCheckResult = next.result
    preferences.updateCheckAttemptedAt = next.attemptedAt
    preferences.updateCheckCheckedAt = next.checkedAt
  }

  private fun verifiedFile(version: String): File = File(updatesDir, UpdatePolicy.assetName(version))

  private fun transition(next: UpdateState) {
    synchronized(lock) {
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

  private data class Staged(val sessionId: Int, val token: Long)

  private data class CommitAttempt(
    val version: String,
    val sessionId: Int,
    val token: Long,
    val request: Long,
    val scopeId: Long,
  )

  private class VerifyFailed : Exception("The APK does not match this app")

  companion object {
    @Volatile private var instance: AppUpdater? = null

    private val receiver = object : BroadcastReceiver() {
      override fun onReceive(context: Context, intent: Intent) {
        when (intent.action) {
          Intent.ACTION_DREAMING_STARTED -> instance?.onDreaming(true)
          Intent.ACTION_DREAMING_STOPPED -> instance?.onDreaming(false)
          Intent.ACTION_SCREEN_ON -> instance?.onScreenOn()
          Intent.ACTION_SCREEN_OFF -> instance?.onScreenOff()
        }
      }
    }

    fun get(context: Context): AppUpdater {
      val app = context.applicationContext
      instance?.let { return it }
      return synchronized(this) {
        instance ?: AppUpdater(app, TvPreferences(app), BuildConfig.VERSION_NAME, scheduleBackup = IdleInstallWorker::schedule).also { updater ->
          instance = updater
          val filter = IntentFilter().apply {
            addAction(Intent.ACTION_DREAMING_STARTED)
            addAction(Intent.ACTION_DREAMING_STOPPED)
            addAction(Intent.ACTION_SCREEN_ON)
            addAction(Intent.ACTION_SCREEN_OFF)
          }
          ContextCompat.registerReceiver(app, receiver, filter, ContextCompat.RECEIVER_NOT_EXPORTED)
        }
      }
    }
  }
}
