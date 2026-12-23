package cz.stremiooffline.tv.update

import android.app.Application
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import androidx.test.core.app.ApplicationProvider
import cz.stremiooffline.tv.Versions
import cz.stremiooffline.tv.data.TvPreferences
import java.io.File
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.android.asCoroutineDispatcher
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class AppUpdaterTest {
  private val dispatcher = StandardTestDispatcher()
  private lateinit var application: Application
  private lateinit var preferences: TvPreferences
  private lateinit var downloader: FakeDownloader
  private lateinit var installer: FakeInstaller
  private var archiveFacts: (File) -> PackageFacts? = { file -> factsFor(file.name) }
  private var now = 1_700_000_000_000L

  private val updatesDir: File
    get() = File(application.filesDir, "updates")

  @Before
  fun setUp() {
    application = ApplicationProvider.getApplicationContext()
    preferences = TvPreferences(application)
    preferences.autoUpdate = true
    preferences.updateWorkId = null
    preferences.lastInstallAttempt = null
    preferences.updateDeferredAt = null
    preferences.updateLastCheckAt = null
    preferences.updateFailedVersion = null
    preferences.updateFailedAt = null
    preferences.updateFailureCount = 0
    preferences.updateFailedReason = null
    preferences.updateStagedVersion = null
    preferences.updateSessionId = null
    preferences.updateNeedsConfirmation = null
    preferences.updateServerOrigin = null
    preferences.updateRequestId = null
    preferences.updateInstallToken = null
    preferences.updateCheckResult = null
    preferences.updateCheckAttemptedAt = null
    preferences.updateCheckCheckedAt = null
    updatesDir.deleteRecursively()
    downloader = FakeDownloader()
    installer = FakeInstaller()
    archiveFacts = { file -> factsFor(file.name) }
    now = 1_700_000_000_000L
    nextSessionId = 51
  }

  @Test
  fun `toggle off never asks the server`() = runTest(dispatcher) {
    preferences.autoUpdate = false
    val updater = updater()
    var asks = 0

    updater.refresh {
      asks++
      TARGET
    }
    runCurrent()

    assertEquals(UpdateState.Off, updater.state.value)
    assertEquals(0, asks)
    assertTrue(downloader.calls.isEmpty())
    assertTrue(installer.stages.isEmpty())
  }

  @Test
  fun `turning updates on asks the server at once`() = runTest(dispatcher) {
    preferences.autoUpdate = false
    preferences.updateLastCheckAt = now
    val updater = updater()
    var asks = 0
    updater.refresh {
      asks++
      APP_VERSION
    }
    runCurrent()
    assertEquals(0, asks)

    updater.setEnabled(true)
    runCurrent()

    assertEquals(1, asks)
    assertEquals(UpdateState.Current, updater.state.value)
  }

  @Test
  fun `the interval holds back open-app checks but not browser and manual requests or another server`() = runTest(dispatcher) {
    var checks = 0
    val updater = updater()
    updater.bindServer("https://tv.example", Any())
    updater.refresh { checks++; APP_VERSION }
    runCurrent()
    updater.refresh { checks++; APP_VERSION }
    runCurrent()
    assertEquals(1, checks)
    updater.checkNow()
    runCurrent()
    updater.requestUpdate("a".repeat(24)) { checks++; APP_VERSION }
    runCurrent()
    assertEquals(3, checks)
    updater.bindServer("https://other.example", Any())
    updater.refresh { checks++; APP_VERSION }
    runCurrent()
    assertEquals(4, checks)
  }

  @Test
  fun `a restored staged update checks for withdrawal only when installation is due`() = runTest(dispatcher) {
    val first = updater()
    first.bindServer("https://tv.example", Any())
    first.refresh { TARGET }
    runCurrent()
    var checks = 0
    val second = updater()
    second.bindServer("https://tv.example", Any())
    second.refresh { checks++; APP_VERSION }
    runCurrent()
    assertEquals(0, checks)
    second.onStop(true, true)
    advanceTimeBy(UpdatePolicy.COMMIT_DELAY_MS)
    runCurrent()
    assertEquals(1, checks)
    assertTrue(installer.commits.isEmpty())
    assertEquals(UpdateState.Current, second.state.value)
  }

  @Test
  fun `Later holds for a day across releases until somebody asks again`() = runTest(dispatcher) {
    val updater = updater(sdk = 30)
    updater.bindServer("https://tv.example", Any())
    updater.refresh { TARGET }
    runCurrent()
    updater.deferOffer(TARGET)
    updater.refresh(force = true) { "0.7.273" }
    runCurrent()
    assertEquals(UpdateState.Ready("0.7.273", silent = false), updater.state.value)
    assertFalse(updater.offerDue())

    updater.requestUpdate("a".repeat(24)) { "0.7.273" }
    runCurrent()
    assertTrue(updater.offerDue())

    updater.deferOffer("0.7.273")
    assertFalse(updater.offerDue())
    updater.checkNow()
    runCurrent()
    assertTrue(updater.offerDue())
  }

  @Test
  fun `a newer server version downloads and stages silently on API 31`() = runTest(dispatcher) {
    val updater = updater(sdk = 31)

    updater.refresh { TARGET }
    runCurrent()

    assertEquals(UpdateState.Ready(TARGET, silent = true), updater.state.value)
    assertEquals(1, downloader.calls.size)
    assertEquals(1, installer.stages.size)
    assertEquals(TARGET, preferences.updateStagedVersion)
    assertEquals(installer.stages.single(), preferences.updateSessionId)
    assertTrue(updatesDir.resolve(UpdatePolicy.assetName(TARGET)).isFile)
  }

  @Test
  fun `a newer server version waits for confirmation on API 30`() = runTest(dispatcher) {
    val updater = updater(sdk = 30)

    updater.refresh { TARGET }
    runCurrent()

    assertEquals(UpdateState.Ready(TARGET, silent = false), updater.state.value)
    assertEquals(1, installer.stages.size)
  }

  @Test
  fun `a current server version abandons a stale staged session and empties the directory`() = runTest(dispatcher) {
    seedStaged(version = "0.7.270", sessionId = 40)
    val file = updatesDir.resolve("old.apk").also {
      it.parentFile?.mkdirs()
      it.writeText("old")
    }

    val updater = updater()
    runCurrent()
    updater.refresh { APP_VERSION }
    runCurrent()

    assertEquals(UpdateState.Current, updater.state.value)
    assertTrue(40 in installer.abandoned)
    assertFalse(file.exists())
    assertTrue(updatesDir.listFiles().isNullOrEmpty())
    assertNull(preferences.updateStagedVersion)
  }

  @Test
  fun `malformed server version keeps staged work but blocks its automatic commit`() = runTest(dispatcher) {
    seedStaged(version = TARGET, sessionId = 41)
    val file = updatesDir.resolve(UpdatePolicy.assetName(TARGET)).apply {
      parentFile?.mkdirs()
      writeText("old")
    }
    val updater = updater()

    updater.refresh { "0.7.272-beta" }
    runCurrent()

    assertEquals(UpdateState.Ready(TARGET, silent = true), updater.state.value)
    assertEquals(UpdateCheck.INVALID, updater.check.value.result)
    assertTrue(downloader.calls.isEmpty())
    assertFalse(41 in installer.abandoned)
    assertTrue(file.exists())
  }

  @Test
  fun `the check interval survives a new updater`() = runTest(dispatcher) {
    val first = updater()
    var asks = 0
    first.refresh {
      asks++
      APP_VERSION
    }
    runCurrent()
    first.refresh {
      asks++
      APP_VERSION
    }
    runCurrent()
    assertEquals(1, asks)

    now += UpdatePolicy.CHECK_INTERVAL_MS - 1
    val early = updater()
    early.refresh {
      asks++
      APP_VERSION
    }
    runCurrent()
    assertEquals(1, asks)

    now += 1
    val due = updater()
    due.refresh {
      asks++
      APP_VERSION
    }
    runCurrent()
    assertEquals(2, asks)
  }

  @Test
  fun `an unreachable server is asked again after two minutes`() = runTest(dispatcher) {
    val updater = updater()
    updater.bindServer("https://tv.example", Any())
    updater.refresh { error("no network yet") }
    runCurrent()
    assertEquals(UpdateCheck.UNAVAILABLE, updater.check.value.result)

    now += UpdatePolicy.UNANSWERED_INTERVAL_MS - 1
    updater.refresh { TARGET }
    runCurrent()
    assertEquals(UpdateState.Current, updater.state.value)
    now += 1
    updater.refresh { TARGET }
    runCurrent()
    assertEquals(UpdateState.Ready(TARGET, silent = true), updater.state.value)
  }

  @Test
  fun `an unreachable server leaves a staged update offered and installable`() = runTest(dispatcher) {
    val updater = updater(sdk = 30)
    updater.bindServer("https://tv.example", Any())
    updater.refresh { TARGET }
    runCurrent()

    updater.refresh(force = true) { error("server unavailable") }
    runCurrent()

    assertEquals(UpdateCheck.UNAVAILABLE, updater.check.value.result)
    assertTrue(updater.offerDue())
    updater.installNow()
    runCurrent()
    assertEquals(1, installer.commits.size)
  }

  @Test
  fun `after a failed check the automatic install asks the server once more`() = runTest(dispatcher) {
    for ((answer, commits) in listOf(TARGET to 1, APP_VERSION to 0, null to 0)) {
      setUp()
      val updater = updater()
      updater.bindServer("https://tv.example", Any())
      updater.refresh { TARGET }
      runCurrent()
      var up = false
      updater.refresh(force = true) { if (up && answer != null) answer else error("server unavailable") }
      runCurrent()
      up = true
      updater.onStop(userLeaving = true, screenInteractive = true)
      advanceTimeBy(UpdatePolicy.COMMIT_DELAY_MS)
      runCurrent()
      assertEquals("$answer", commits, installer.commits.size)
    }
  }

  @Test
  fun `a check that fails after the app was left still schedules the staged update`() = runTest(dispatcher) {
    val updater = updater()
    updater.bindServer("https://tv.example", Any())
    updater.refresh { TARGET }
    runCurrent()
    val gate = CompletableDeferred<Unit>()
    var asks = 0
    updater.refresh(force = true) {
      if (asks++ == 0) { gate.await(); error("server unavailable") }
      TARGET
    }
    runCurrent()
    updater.onStop(userLeaving = true, screenInteractive = true)
    gate.complete(Unit)
    runCurrent()
    advanceTimeBy(UpdatePolicy.COMMIT_DELAY_MS)
    runCurrent()

    assertEquals(1, installer.commits.size)
  }

  @Test
  fun `install does not wait for a check in flight`() = runTest(dispatcher) {
    val updater = updater(sdk = 30)
    updater.bindServer("https://tv.example", Any())
    updater.refresh { TARGET }
    runCurrent()
    val gate = CompletableDeferred<String>()
    updater.refresh(force = true) { gate.await() }
    runCurrent()
    assertEquals(UpdateCheck.CHECKING, updater.check.value.result)

    updater.installNow()
    gate.complete(TARGET)
    runCurrent()

    assertEquals(1, installer.commits.size)
    assertEquals(UpdateState.Installing(TARGET), updater.state.value)
    assertEquals(UpdateCheck.OK, updater.check.value.result)
  }

  @Test
  fun `a process that dies while downloading asks again at the next launch`() = runTest(dispatcher) {
    downloader.block()
    val first = updater()
    first.bindServer("https://tv.example", Any())
    first.refresh { TARGET }
    runCurrent()
    assertEquals(UpdateState.Downloading(TARGET), first.state.value)

    downloader = FakeDownloader()
    val next = updater()
    next.bindServer("https://tv.example", Any())
    next.refresh { TARGET }
    runCurrent()

    assertEquals(UpdateState.Ready(TARGET, silent = true), next.state.value)
  }

  @Test
  fun `an answered check is never published beside an idle state while an update follows`() = runTest(dispatcher) {
    for (cached in listOf(false, true)) {
      setUp()
      if (cached) {
        updatesDir.mkdirs()
        updatesDir.resolve(UpdatePolicy.assetName(TARGET)).writeText("apk")
      }
      val updater = updater()
      val idle = mutableListOf<UpdateCheck>()
      val watch = launch(UnconfinedTestDispatcher(testScheduler)) { updater.check.collect { if (it.result == UpdateCheck.OK && updater.state.value == UpdateState.Current) idle += it } }
      updater.refresh { TARGET }
      runCurrent()
      assertEquals(UpdateState.Ready(TARGET, silent = true), updater.state.value)
      assertTrue(idle.isEmpty())
      watch.cancel()
    }
  }

  @Test
  fun `a browser request is not paired with the previous check`() = runTest(dispatcher) {
    val updater = updater()
    updater.refresh { APP_VERSION }
    runCurrent()
    val gate = CompletableDeferred<String>()

    updater.requestUpdate("a".repeat(24)) { gate.await() }

    assertEquals(UpdateCheck.CHECKING, updater.check.value.result)
    assertEquals("a".repeat(24), updater.updateRequestId.value)
    gate.complete(APP_VERSION)
    runCurrent()
    assertEquals(UpdateCheck.OK, updater.check.value.result)
  }

  @Test
  fun `a failure stored by a clock running ahead does not hold retries back`() = runTest(dispatcher) {
    downloader.result = DownloadResult.Failed("offline")
    val updater = updater()
    now += 30 * 86_400_000L
    updater.refresh { TARGET }
    runCurrent()
    now -= 30 * 86_400_000L
    updater.refresh { TARGET }
    runCurrent()

    assertEquals(2, downloader.calls.size)
  }

  @Test
  fun `check now bypasses the throttle and leaves the one active request alone`() = runTest(dispatcher) {
    var asks = 0
    val updater = updater()
    updater.refresh {
      asks++
      APP_VERSION
    }
    runCurrent()

    updater.checkNow()
    runCurrent()
    assertEquals(2, asks)

    val gate = CompletableDeferred<Unit>()
    updater.refresh(force = true) {
      asks++
      gate.await()
      TARGET
    }
    runCurrent()
    updater.checkNow()
    runCurrent()
    assertEquals(3, asks)
    gate.complete(Unit)
    runCurrent()
    assertEquals(UpdateState.Ready(TARGET, silent = true), updater.state.value)
  }

  @Test
  fun `a failed download backs off for six hours after the first retry`() = runTest(dispatcher) {
    downloader.result = DownloadResult.Failed("offline")
    val updater = updater()

    updater.refresh { TARGET }
    runCurrent()
    assertEquals(UpdateState.Failed(TARGET, UpdateFailure.Download), updater.state.value)
    assertEquals(1, preferences.updateFailureCount)

    now += UpdatePolicy.RETRY_INTERVAL_MS
    updater.refresh { TARGET }
    runCurrent()
    assertEquals(2, downloader.calls.size)
    assertEquals(2, preferences.updateFailureCount)

    now += UpdatePolicy.RETRY_INTERVAL_MS
    updater.refresh { TARGET }
    runCurrent()
    assertEquals(2, downloader.calls.size)

    now += UpdatePolicy.MAX_RETRY_INTERVAL_MS - UpdatePolicy.RETRY_INTERVAL_MS
    updater.refresh { TARGET }
    runCurrent()
    assertEquals(3, downloader.calls.size)
  }

  @Test
  fun `a browser request bypasses the retry window and keeps its id for the report`() = runTest(dispatcher) {
    downloader.result = DownloadResult.Failed("offline")
    val updater = updater()
    updater.refresh { TARGET }
    runCurrent()
    assertEquals(1, downloader.calls.size)

    val id = "a".repeat(24)
    updater.requestUpdate(id) { TARGET }
    runCurrent()

    assertEquals(id, updater.updateRequestId.value)
    assertEquals(id, preferences.updateRequestId)
    assertEquals(2, downloader.calls.size)
  }

  @Test
  fun `a browser request id survives restart and clears when the update scope changes`() = runTest(dispatcher) {
    val id = "c".repeat(24)
    val updater = updater()
    updater.bindServer("https://tv.example", Any())
    updater.requestUpdate(id) { APP_VERSION }
    runCurrent()

    val restored = updater()
    assertEquals(id, restored.updateRequestId.value)
    restored.bindServer("https://other.example", Any())

    assertNull(restored.updateRequestId.value)
    assertNull(preferences.updateRequestId)
  }

  @Test
  fun `a browser request while updates are off only publishes the disabled outcome`() = runTest(dispatcher) {
    preferences.autoUpdate = false
    val updater = updater()
    updater.refresh { TARGET }
    runCurrent()

    val id = "b".repeat(24)
    updater.requestUpdate(id) { TARGET }
    runCurrent()

    assertEquals(id, updater.updateRequestId.value)
    assertEquals(UpdateState.Off, updater.state.value)
    assertTrue(downloader.calls.isEmpty())
  }

  @Test
  fun `storage failure has its own persisted outcome`() = runTest(dispatcher) {
    downloader.result = DownloadResult.Storage
    val updater = updater()

    updater.refresh { TARGET }
    runCurrent()

    assertEquals(UpdateState.Failed(TARGET, UpdateFailure.Storage), updater.state.value)
    assertEquals("Storage", preferences.updateFailedReason)
    assertEquals(
      UpdateState.Failed(TARGET, UpdateFailure.Storage),
      updater().state.value,
    )
  }

  @Test
  fun `a missing release waits an hour before another download across restarts`() = runTest(dispatcher) {
    downloader.result = DownloadResult.NotFound
    val first = updater()
    first.refresh { TARGET }
    runCurrent()
    assertEquals(UpdateState.Failed(TARGET, UpdateFailure.NotPublished), first.state.value)
    assertEquals(TARGET, preferences.updateFailedVersion)
    assertEquals(1, downloader.calls.size)

    now += 30 * 60_000L
    val throttled = updater()
    throttled.refresh { TARGET }
    runCurrent()
    assertEquals(1, downloader.calls.size)

    now += 30 * 60_000L
    val due = updater()
    due.refresh { TARGET }
    runCurrent()
    assertEquals(2, downloader.calls.size)
  }

  @Test
  fun `an archive with the wrong version code fails verification and is deleted`() = runTest(dispatcher) {
    archiveFacts = {
      PackageFacts(PACKAGE, Versions.code(APP_VERSION).toLong(), emptySet())
    }
    val updater = updater()

    updater.refresh { TARGET }
    runCurrent()

    assertEquals(UpdateState.Failed(TARGET, UpdateFailure.Verify), updater.state.value)
    assertFalse(updatesDir.resolve(UpdatePolicy.assetName(TARGET)).exists())
    assertNull(preferences.updateStagedVersion)
    assertEquals(TARGET, preferences.updateFailedVersion)
  }

  @Test
  fun `a cached file left by an earlier run is verified before it is staged`() = runTest(dispatcher) {
    updatesDir.mkdirs()
    val file = updatesDir.resolve(UpdatePolicy.assetName(TARGET)).apply { writeText("never checked") }
    archiveFacts = { PackageFacts("other.package", Versions.code(TARGET).toLong(), setOf("installer")) }
    val updater = updater()

    updater.refresh { TARGET }
    runCurrent()

    assertEquals(UpdateState.Failed(TARGET, UpdateFailure.Verify), updater.state.value)
    assertTrue(installer.stages.isEmpty())
    assertFalse(file.exists())
  }

  @Test
  fun `recovery after a restart verifies the file before staging it`() = runTest(dispatcher) {
    seedStaged(sessionId = 47)
    installer.live.remove(47)
    updatesDir.mkdirs()
    val file = updatesDir.resolve(UpdatePolicy.assetName(TARGET)).apply { writeText("never checked") }
    archiveFacts = { PackageFacts(PACKAGE, Versions.code(APP_VERSION).toLong(), setOf("installer")) }

    val updater = updater()
    runCurrent()

    assertEquals(UpdateState.Failed(TARGET, UpdateFailure.Verify), updater.state.value)
    assertTrue(installer.stages.isEmpty())
    assertFalse(file.exists())
  }

  @Test
  fun `a failed install keeps its one hour backoff across a restart`() = runTest(dispatcher) {
    seedStaged(sessionId = 47)
    installer.live.remove(47)
    preferences.updateSessionId = null
    preferences.updateFailedVersion = TARGET
    preferences.updateFailedAt = now
    updatesDir.mkdirs()
    updatesDir.resolve(UpdatePolicy.assetName(TARGET)).writeText("verified")

    val early = updater()
    runCurrent()
    assertEquals(UpdateState.Failed(TARGET, UpdateFailure.Install), early.state.value)
    assertTrue(installer.stages.isEmpty())

    early.installNow()
    runCurrent()
    assertEquals(1, installer.stages.size)

    preferences.updateSessionId = null
    preferences.updateFailedVersion = TARGET
    preferences.updateFailedAt = now
    now += UpdatePolicy.RETRY_INTERVAL_MS
    val due = updater()
    runCurrent()
    assertEquals(UpdateState.Ready(TARGET, silent = true), due.state.value)
  }

  @Test
  fun `a forced check skips the throttle`() = runTest(dispatcher) {
    val updater = updater()
    var asks = 0
    updater.refresh {
      asks++
      APP_VERSION
    }
    runCurrent()
    updater.refresh(force = true) {
      asks++
      APP_VERSION
    }
    runCurrent()

    assertEquals(2, asks)
  }

  @Test
  fun `turning updates off during verification publishes nothing`() = runTest(dispatcher) {
    lateinit var updater: AppUpdater
    archiveFacts = {
      updater.setEnabled(false)
      null
    }
    updater = updater()

    updater.refresh { TARGET }
    runCurrent()

    assertEquals(UpdateState.Off, updater.state.value)
    assertNull(preferences.updateFailedVersion)
    assertNull(preferences.updateStagedVersion)
    assertTrue(installer.stages.isEmpty())
  }

  @Test
  fun `a live staged session is restored without work`() {
    seedStaged(sessionId = 45)

    val updater = updater()

    assertEquals(UpdateState.Ready(TARGET, silent = true), updater.state.value)
    assertTrue(downloader.calls.isEmpty())
    assertTrue(installer.stages.isEmpty())
  }

  @Test
  fun `a pending silent commit is restored as needing confirmation`() {
    seedStaged(sessionId = 46, needsConfirmation = true)

    assertEquals(UpdateState.NeedsConfirmation(TARGET), updater().state.value)
  }

  @Test
  fun `a missing session is restaged from its verified file`() = runTest(dispatcher) {
    seedStaged(sessionId = 47)
    installer.live.remove(47)
    updatesDir.mkdirs()
    updatesDir.resolve(UpdatePolicy.assetName(TARGET)).writeText("verified")

    val updater = updater()
    runCurrent()

    assertEquals(UpdateState.Ready(TARGET, silent = true), updater.state.value)
    assertEquals(1, installer.stages.size)
    assertTrue(downloader.calls.isEmpty())
    assertEquals(installer.stages.single(), preferences.updateSessionId)
  }

  @Test
  fun `a staged version equal to the app is cleaned during construction`() {
    seedStaged(version = APP_VERSION, sessionId = 48)
    updatesDir.mkdirs()
    val file = updatesDir.resolve("old.apk").apply { writeText("old") }

    val updater = updater()

    assertEquals(UpdateState.Current, updater.state.value)
    assertTrue(48 in installer.abandoned)
    assertFalse(file.exists())
    assertNull(preferences.updateStagedVersion)
  }

  @Test
  fun `silent stop commits after fifteen minutes`() = runTest(dispatcher) {
    val updater = readyUpdater(sdk = 31)
    updater.refresh(force = true) { TARGET }
    runCurrent()

    updater.onStop(userLeaving = true, screenInteractive = true)
    runCurrent()
    advanceTimeBy(UpdatePolicy.COMMIT_DELAY_MS - 1)
    runCurrent()
    assertTrue(installer.commits.isEmpty())

    advanceTimeBy(1)
    runCurrent()
    assertEquals(listOf(51 to TARGET), installer.commits)
    assertEquals(UpdateState.Installing(TARGET), updater.state.value)
  }

  @Test
  fun `staging completion after an eligible stop schedules the commit`() = runTest(dispatcher) {
    downloader.block()
    val updater = updater(sdk = 31)
    updater.refresh { TARGET }
    runCurrent()
    assertTrue(downloader.entered.isCompleted)
    assertEquals(UpdateState.Downloading(TARGET), updater.state.value)

    updater.onStop(userLeaving = true, screenInteractive = true)
    downloader.release()
    runCurrent()
    assertEquals(UpdateState.Ready(TARGET, silent = true), updater.state.value)
    advanceTimeBy(UpdatePolicy.COMMIT_DELAY_MS)
    runCurrent()

    assertEquals(listOf(installer.stages.single() to TARGET), installer.commits)
  }

  @Test
  fun `manual install wins a scheduled automatic commit without committing twice`() = runTest(dispatcher) {
    val updater = readyUpdater(sdk = 31)
    updater.refresh(force = true) { TARGET }
    runCurrent()
    updater.onStop(userLeaving = true, screenInteractive = true)
    advanceTimeBy(UpdatePolicy.COMMIT_DELAY_MS - 1)
    runCurrent()

    updater.installNow()
    runCurrent()
    advanceTimeBy(1)
    runCurrent()

    assertEquals(1, installer.commits.size)
    assertEquals(UpdateState.Installing(TARGET), updater.state.value)
  }

  @Test
  fun `changing server abandons staging and clears its scoped state`() = runTest(dispatcher) {
    val first = "https://first.example"
    val second = "https://second.example"
    val updater = updater()
    updater.bindServer(first)
    updater.refresh { TARGET }
    runCurrent()
    assertTrue(preferences.updateSessionId != null)

    updater.bindServer(second)
    runCurrent()

    assertEquals(UpdateState.Current, updater.state.value)
    assertEquals(UpdateCheck.UNKNOWN, updater.check.value.result)
    assertNull(updater.check.value.attemptedAt)
    assertNull(preferences.updateStagedVersion)
    assertTrue(installer.abandoned.isNotEmpty())
    assertTrue(updatesDir.listFiles().isNullOrEmpty())
  }

  @Test
  fun `returning to the foreground cancels a delayed silent commit`() = runTest(dispatcher) {
    val updater = readyUpdater(sdk = 31)
    updater.refresh(force = true) { TARGET }
    runCurrent()
    updater.onStop(userLeaving = true, screenInteractive = true)
    runCurrent()

    updater.onForeground(true)
    advanceTimeBy(UpdatePolicy.COMMIT_DELAY_MS)
    runCurrent()

    assertTrue(installer.commits.isEmpty())
    assertEquals(UpdateState.Ready(TARGET, silent = true), updater.state.value)
  }

  @Test
  fun `a screensaver holds the install back until it ends`() = runTest(dispatcher) {
    val updater = readyUpdater(sdk = 31)
    updater.refresh(force = true) { TARGET }
    runCurrent()
    updater.onStop(userLeaving = true, screenInteractive = true)
    runCurrent()

    updater.onDreaming(true)
    advanceTimeBy(UpdatePolicy.COMMIT_DELAY_MS)
    runCurrent()
    assertTrue(installer.commits.isEmpty())

    updater.onDreaming(false)
    advanceTimeBy(UpdatePolicy.COMMIT_DELAY_MS)
    runCurrent()
    assertEquals(1, installer.commits.size)
  }

  @Test
  fun `a TV going to sleep from the screensaver installs whichever broadcast comes first`() = runTest(dispatcher) {
    for (screenFirst in listOf(false, true)) {
      setUp()
      val updater = readyUpdater(sdk = 31)
      updater.refresh(force = true) { TARGET }
      runCurrent()
      updater.onDreaming(true)
      if (screenFirst) updater.onScreenOff() else updater.onDreaming(false)
      if (screenFirst) updater.onDreaming(false) else updater.onScreenOff()
      advanceTimeBy(UpdatePolicy.SCREEN_OFF_DELAY_MS)
      runCurrent()
      assertEquals("screen off first: $screenFirst", 1, installer.commits.size)
    }
  }

  @Test
  fun `a screensaver over the open app never leads to an install`() = runTest(dispatcher) {
    val updater = readyUpdater(sdk = 31)
    updater.refresh(force = true) { TARGET }
    runCurrent()
    updater.onForeground(true)
    updater.onDreaming(true)
    updater.onForeground(false)
    updater.onStop(userLeaving = false, screenInteractive = true)
    updater.onDreaming(false)
    advanceTimeBy(UpdatePolicy.COMMIT_DELAY_MS)
    runCurrent()

    assertTrue(installer.commits.isEmpty())
  }

  @Test
  fun `a stop without user leave on an interactive screen schedules nothing`() = runTest(dispatcher) {
    val updater = readyUpdater(sdk = 31)
    updater.refresh(force = true) { TARGET }
    runCurrent()

    updater.onStop(userLeaving = false, screenInteractive = true)
    advanceTimeBy(UpdatePolicy.COMMIT_DELAY_MS)
    runCurrent()

    assertTrue(installer.commits.isEmpty())
  }

  @Test
  fun `screen off schedules only while the app is not in front`() = runTest(dispatcher) {
    val background = readyUpdater(sdk = 31)
    background.refresh(force = true) { TARGET }
    runCurrent()
    background.onScreenOff()
    runCurrent()
    advanceTimeBy(UpdatePolicy.COMMIT_DELAY_MS)
    runCurrent()
    assertEquals(1, installer.commits.size)

    setUp()
    val foreground = readyUpdater(sdk = 31)
    foreground.refresh(force = true) { TARGET }
    runCurrent()
    foreground.onForeground(true)
    foreground.onScreenOff()
    advanceTimeBy(UpdatePolicy.COMMIT_DELAY_MS)
    runCurrent()
    assertTrue(installer.commits.isEmpty())
  }

  @Test
  fun `screen off shortens background grace and screen on cancels it`() = runTest(dispatcher) {
    val updater = readyUpdater(31)
    updater.refresh(force = true) { TARGET }
    runCurrent()
    updater.onStop(true, true)
    advanceTimeBy(30_000)
    updater.onScreenOff()
    advanceTimeBy(59_999)
    runCurrent()
    assertTrue(installer.commits.isEmpty())
    updater.onScreenOn()
    advanceTimeBy(15 * 60_000L)
    runCurrent()
    assertTrue(installer.commits.isEmpty())
    updater.onStop(false, false)
    advanceTimeBy(60_000)
    runCurrent()
    assertEquals(1, installer.commits.size)
    assertTrue(preferences.lastInstallAttempt.orEmpty().contains("screen-off"))
  }

  @Test
  fun `a return invalidates the persisted backup before a cold recovery`() = runTest(dispatcher) {
    val updater = updater()
    updater.bindServer("https://example.test")
    updater.refresh(force = true) { TARGET }
    runCurrent()
    updater.onStop(true, true)
    assertEquals("backup-900000", preferences.updateWorkId)
    updater.onScreenOff()
    assertEquals("backup-60000", preferences.updateWorkId)
    updater.onForeground(true)
    assertNull(preferences.updateWorkId)
    advanceTimeBy(UpdatePolicy.COMMIT_DELAY_MS)
    runCurrent()
    assertTrue(installer.commits.isEmpty())
  }

  @Test
  fun `only the current work ticket can recover the staged session once after process loss`() = runTest(dispatcher) {
    seedStaged(sessionId = 51)
    preferences.updateServerOrigin = "https://example.test"
    preferences.updateInstallToken = 7L
    preferences.updateCheckResult = UpdateCheck.OK
    preferences.updateWorkId = "scheduled"
    val updater = updater()
    updater.recoverIdleInstall("old", TARGET, 7L)
    updater.recoverIdleInstall("scheduled", TARGET, 6L)
    assertTrue(installer.commits.isEmpty())
    updater.recoverIdleInstall("scheduled", TARGET, 7L)
    updater.recoverIdleInstall("scheduled", TARGET, 7L)
    assertEquals(listOf(51 to TARGET), installer.commits)
    assertNull(preferences.updateWorkId)
  }

  @Test
  fun `the background job installs for a live process that Android froze`() = runTest(dispatcher) {
    val updater = updater()
    updater.onForeground(true)
    updater.bindServer("https://tv.example", "demo")
    updater.refresh { TARGET }
    runCurrent()
    updater.onDreaming(true)
    updater.onForeground(false)
    updater.onStop(userLeaving = false, screenInteractive = true)
    val ticket = preferences.updateWorkId

    assertEquals("backup-900000", ticket)
    updater.recoverIdleInstall(ticket!!, TARGET, preferences.updateInstallToken!!)
    updater.onScreenOff()
    updater.onDreaming(false)
    advanceTimeBy(UpdatePolicy.COMMIT_DELAY_MS)
    runCurrent()

    assertEquals(1, installer.commits.size)
    assertNull(preferences.updateWorkId)
  }

  @Test
  fun `waking the TV keeps the background job for the next time it sleeps`() = runTest(dispatcher) {
    val updater = updater()
    updater.bindServer("https://tv.example", "demo")
    updater.refresh { TARGET }
    runCurrent()
    updater.onStop(userLeaving = false, screenInteractive = false)
    updater.onScreenOn()
    advanceTimeBy(UpdatePolicy.COMMIT_DELAY_MS)
    runCurrent()

    assertTrue(installer.commits.isEmpty())
    assertEquals("backup-60000", preferences.updateWorkId)
    updater.onForeground(true)
    assertNull(preferences.updateWorkId)
  }

  @Test
  fun `leaving during a check still hands over the staged update`() = runTest(dispatcher) {
    val updater = updater()
    updater.onForeground(true)
    updater.bindServer("https://tv.example", "demo")
    updater.refresh { TARGET }
    runCurrent()
    val gate = CompletableDeferred<String>()
    updater.refresh(force = true) { gate.await() }
    runCurrent()
    updater.onForeground(false)
    updater.onStop(userLeaving = true, screenInteractive = true)

    val ticket = preferences.updateWorkId
    assertEquals("backup-900000", ticket)
    updater.recoverIdleInstall(ticket!!, TARGET, preferences.updateInstallToken!!)
    gate.complete(TARGET)
    runCurrent()
    assertEquals(1, installer.commits.size)
    assertEquals(UpdateState.Installing(TARGET), updater.state.value)
  }

  @Test
  fun `an unattended install asks the server even after an answered check`() = runTest(dispatcher) {
    for (off in listOf(false, true)) {
      setUp()
      val updater = updater()
      updater.bindServer("https://tv.example", "demo")
      var offered = TARGET
      updater.refresh { offered }
      runCurrent()
      offered = APP_VERSION
      updater.onStop(userLeaving = true, screenInteractive = !off)
      advanceTimeBy(UpdatePolicy.COMMIT_DELAY_MS)
      runCurrent()

      assertTrue("screen off $off", installer.commits.isEmpty())
      assertEquals(UpdateState.Current, updater.state.value)
      assertNull(preferences.updateStagedVersion)
      assertNull(preferences.updateWorkId)
      assertNull(preferences.updateLastCheckAt)
    }
  }

  @Test
  fun `the background job drops a version the server no longer offers`() = runTest(dispatcher) {
    val updater = updater()
    updater.bindServer("https://tv.example", "demo")
    updater.refresh { TARGET }
    runCurrent()
    updater.onStop(userLeaving = true, screenInteractive = true)
    val ticket = preferences.updateWorkId!!
    val token = preferences.updateInstallToken!!

    updater.withdrawIdleInstall("another ticket", TARGET, token)
    assertEquals(UpdateState.Ready(TARGET, silent = true), updater.state.value)
    updater.withdrawIdleInstall(ticket, TARGET, token)

    assertEquals(UpdateState.Current, updater.state.value)
    assertNull(preferences.updateStagedVersion)
    assertNull(preferences.updateWorkId)
    assertNull(preferences.updateLastCheckAt)
    advanceTimeBy(UpdatePolicy.COMMIT_DELAY_MS)
    runCurrent()
    assertTrue(installer.commits.isEmpty())
  }

  @Test
  fun `leaving an app that never reached its server keeps the background job`() = runTest(dispatcher) {
    val first = updater()
    first.bindServer("https://tv.example", "demo")
    first.refresh { TARGET }
    runCurrent()
    first.onStop(userLeaving = true, screenInteractive = true)

    val next = updater()
    next.onForeground(true)
    assertNull(preferences.updateWorkId)
    next.onForeground(false)
    next.onStop(userLeaving = true, screenInteractive = true)
    assertEquals("backup-900000", preferences.updateWorkId)

    next.bindServer(null)
    next.onStop(userLeaving = true, screenInteractive = true)
    assertNull(preferences.updateWorkId)
  }

  @Test
  fun `an install that keeps failing is tried again every hour`() = runTest(dispatcher) {
    installer.stageFailure = IllegalStateException("no space")
    val updater = updater()
    repeat(3) {
      updater.refresh(force = true) { TARGET }
      runCurrent()
      assertEquals(UpdateState.Failed(TARGET, UpdateFailure.Install), updater.state.value)
      now += UpdatePolicy.RETRY_INTERVAL_MS
    }
    installer.stageFailure = null
    updater.refresh(force = true) { TARGET }
    runCurrent()

    assertEquals(UpdateState.Ready(TARGET, silent = true), updater.state.value)
    assertEquals(1, downloader.calls.size)
  }

  @Test
  fun `Later chosen while a check runs still counts`() = runTest(dispatcher) {
    val updater = updater(sdk = 30)
    updater.bindServer("https://tv.example", "demo")
    updater.refresh { TARGET }
    runCurrent()
    assertTrue(updater.offerDue())
    val gate = CompletableDeferred<String>()
    updater.refresh(force = true) { gate.await() }
    runCurrent()
    updater.deferOffer(TARGET)
    gate.complete(TARGET)
    runCurrent()

    assertEquals(UpdateCheck.OK, updater.check.value.result)
    assertFalse(updater.offerDue())
  }

  @Test
  fun `a withdrawn version takes its background job along`() = runTest(dispatcher) {
    val updater = updater()
    updater.bindServer("https://tv.example", "demo")
    updater.refresh { TARGET }
    runCurrent()
    updater.onStop(userLeaving = true, screenInteractive = true)
    updater.refresh(force = true) { APP_VERSION }
    runCurrent()

    assertNull(preferences.updateWorkId)
  }

  @Test
  fun `an overdue timer lets a return to the app go first`() = runTest(dispatcher) {
    val main = shadowOf(android.os.Looper.getMainLooper())
    val updater = updater(mainScope = CoroutineScope(SupervisorJob() + android.os.Handler(android.os.Looper.getMainLooper()).asCoroutineDispatcher()))
    updater.bindServer("https://tv.example", "demo")
    updater.refresh { TARGET }
    runCurrent()
    updater.onStop(userLeaving = true, screenInteractive = true)
    main.idle()
    org.robolectric.shadows.ShadowSystemClock.advanceBy(java.time.Duration.ofMillis(2 * UpdatePolicy.COMMIT_DELAY_MS))
    android.os.Handler(android.os.Looper.getMainLooper()).post { updater.onForeground(true) }
    main.idle()
    main.idleFor(java.time.Duration.ofMillis(2 * UpdatePolicy.SETTLE_MS))
    assertTrue(installer.commits.isEmpty())

    // The same timer does install when nobody came back.
    updater.onForeground(false)
    updater.onStop(userLeaving = true, screenInteractive = true)
    main.idleFor(java.time.Duration.ofMillis(UpdatePolicy.COMMIT_DELAY_MS))
    assertEquals(1, installer.commits.size)
  }

  @Test
  fun `reopening the app for the same account keeps the staged update and Later`() = runTest(dispatcher) {
    val updater = updater(sdk = 30)
    updater.bindServer("https://tv.example", String("demo".toCharArray()))
    updater.refresh { TARGET }
    runCurrent()
    updater.deferOffer(TARGET)

    updater.bindServer("https://tv.example", String("demo".toCharArray()))
    updater.refresh(force = true) { TARGET }
    runCurrent()

    assertEquals(1, downloader.calls.size)
    assertTrue(installer.abandoned.isEmpty())
    assertFalse(updater.offerDue())
  }

  @Test
  fun `returning to the foreground clears a stuck dreaming flag`() = runTest(dispatcher) {
    val updater = readyUpdater(sdk = 31)
    updater.refresh(force = true) { TARGET }
    runCurrent()
    updater.onDreaming(true)
    updater.onForeground(true)
    updater.onForeground(false)

    updater.onStop(userLeaving = true, screenInteractive = true)
    advanceTimeBy(UpdatePolicy.COMMIT_DELAY_MS)
    runCurrent()

    assertEquals(1, installer.commits.size)
  }

  @Test
  fun `API 30 never commits on stop or screen off`() = runTest(dispatcher) {
    val updater = readyUpdater(sdk = 30)
    updater.refresh(force = true) { TARGET }
    runCurrent()

    updater.onStop(userLeaving = true, screenInteractive = true)
    updater.onScreenOff()
    advanceTimeBy(UpdatePolicy.COMMIT_DELAY_MS)
    runCurrent()

    assertTrue(installer.commits.isEmpty())
    assertEquals(UpdateState.Ready(TARGET, silent = false), updater.state.value)
  }

  @Test
  fun `install now reuses a live session and re-stages one that disappeared`() = runTest(dispatcher) {
    val reuse = readyUpdater(sdk = 31, file = true)
    reuse.installNow()
    runCurrent()
    assertEquals(listOf(51 to TARGET), installer.commits)
    assertTrue(installer.stages.isEmpty())

    setUp()
    val restage = readyUpdater(sdk = 31, file = true)
    installer.live.remove(51)
    restage.installNow()
    runCurrent()
    assertEquals(1, installer.stages.size)
    assertEquals(installer.stages.last() to TARGET, installer.commits.single())
  }

  @Test
  fun `a user initiated pending result opens confirmation in the foreground`() = runTest(dispatcher) {
    val updater = readyUpdater(sdk = 31, file = true)
    updater.onForeground(true)
    updater.installNow()
    runCurrent()
    val confirm = Intent("cz.stremiooffline.tv.CONFIRM")

    updater.onInstallStatus(51, TARGET, PackageInstaller.STATUS_PENDING_USER_ACTION, confirm, null)

    val started = shadowOf(application).nextStartedActivity
    assertEquals("cz.stremiooffline.tv.CONFIRM", started.action)
    assertEquals(Intent.FLAG_ACTIVITY_NEW_TASK, started.flags and Intent.FLAG_ACTIVITY_NEW_TASK)
    assertEquals(UpdateState.Installing(TARGET), updater.state.value)
  }

  @Test
  fun `an Android dialog left without a result asks for confirmation again on return`() = runTest(dispatcher) {
    val updater = readyUpdater(sdk = 30, file = true)
    updater.onForeground(true)
    updater.installNow()
    runCurrent()
    updater.onInstallStatus(51, TARGET, PackageInstaller.STATUS_PENDING_USER_ACTION, Intent("confirm"), null)
    updater.onForeground(false)
    advanceTimeBy(UpdatePolicy.DIALOG_RESULT_MS)
    runCurrent()
    assertEquals(UpdateState.Installing(TARGET), updater.state.value)

    updater.onForeground(true)
    advanceTimeBy(UpdatePolicy.DIALOG_RESULT_MS)
    runCurrent()
    assertEquals(UpdateState.NeedsConfirmation(TARGET), updater.state.value)
    assertTrue(updater.offerDue())

    updater.installNow()
    runCurrent()
    assertEquals(2, installer.commits.size)
  }

  @Test
  fun `a background user pending result becomes needs confirmation without opening an activity`() = runTest(dispatcher) {
    val updater = readyUpdater(sdk = 31, file = true)
    updater.installNow()
    runCurrent()

    updater.onInstallStatus(
      51,
      TARGET,
      PackageInstaller.STATUS_PENDING_USER_ACTION,
      Intent("cz.stremiooffline.tv.CONFIRM"),
      null,
    )

    assertNull(shadowOf(application).nextStartedActivity)
    assertEquals(UpdateState.NeedsConfirmation(TARGET), updater.state.value)
    assertEquals(TARGET, preferences.updateNeedsConfirmation)
  }

  @Test
  fun `a silent pending result becomes needs confirmation and is persisted`() = runTest(dispatcher) {
    val updater = readyUpdater(sdk = 31)
    updater.refresh(force = true) { TARGET }
    runCurrent()
    updater.onStop(userLeaving = true, screenInteractive = true)
    advanceTimeBy(UpdatePolicy.COMMIT_DELAY_MS)
    runCurrent()

    updater.onInstallStatus(
      51,
      TARGET,
      PackageInstaller.STATUS_PENDING_USER_ACTION,
      Intent("cz.stremiooffline.tv.CONFIRM"),
      null,
    )

    assertNull(shadowOf(application).nextStartedActivity)
    assertEquals(UpdateState.NeedsConfirmation(TARGET), updater.state.value)
    assertEquals(TARGET, preferences.updateNeedsConfirmation)
  }

  @Test
  fun `a status for another session changes nothing`() {
    val updater = readyUpdater(sdk = 31)

    updater.onInstallStatus(99, TARGET, PackageInstaller.STATUS_SUCCESS, null, null)

    assertEquals(UpdateState.Ready(TARGET, silent = true), updater.state.value)
    assertNull(preferences.updateFailedVersion)
  }

  @Test
  fun `a callback with another install token changes nothing`() {
    val updater = readyUpdater(sdk = 31)
    updater.installNow()

    updater.onInstallStatus(
      51,
      TARGET,
      PackageInstaller.STATUS_SUCCESS,
      null,
      null,
      token = 999L,
    )

    assertEquals(UpdateState.Installing(TARGET), updater.state.value)
    assertTrue(preferences.updateStagedVersion != null)
  }

  @Test
  fun `an aborted install keeps the file and install now stages a new session`() = runTest(dispatcher) {
    val updater = readyUpdater(sdk = 31, file = true)
    updater.installNow()
    runCurrent()
    updater.offerShown()
    updater.onInstallStatus(51, TARGET, PackageInstaller.STATUS_FAILURE_ABORTED, null, "cancelled")

    assertEquals(UpdateState.NeedsConfirmation(TARGET), updater.state.value)
    assertTrue(updater.offerDue())
    assertNull(preferences.updateFailedAt)
    assertNull(preferences.updateSessionId)
    assertTrue(updatesDir.resolve(UpdatePolicy.assetName(TARGET)).isFile)

    updater.installNow()
    runCurrent()
    assertEquals(1, installer.stages.size)
    assertEquals(installer.stages.last(), installer.commits.last().first)
  }

  @Test
  fun `cancelling Android confirmation survives restart without a silent retry or download`() = runTest(dispatcher) {
    val first = readyUpdater(sdk = 31, file = true)
    first.refresh(force = true) { TARGET }
    runCurrent()
    first.offerShown()
    first.installNow()
    runCurrent()
    first.onInstallStatus(51, TARGET, PackageInstaller.STATUS_FAILURE_ABORTED, null, null)
    val next = updater(sdk = 31)
    next.refresh(force = true) { TARGET }
    runCurrent()
    assertEquals(UpdateState.NeedsConfirmation(TARGET), next.state.value)
    assertTrue(next.offerDue())
    next.deferOffer(TARGET)
    next.onStop(userLeaving = true, screenInteractive = true)
    advanceTimeBy(UpdatePolicy.COMMIT_DELAY_MS)
    runCurrent()
    assertFalse(next.offerDue())
    assertEquals(1, installer.commits.size)
    assertTrue(installer.stages.isEmpty())
    next.installNow()
    runCurrent()
    assertEquals(2, installer.commits.size)
    assertEquals(1, installer.stages.size)
  }

  @Test
  fun `a staging exception leaves a failed state and the verified file`() = runTest(dispatcher) {
    val updater = readyUpdater(sdk = 31, file = true)
    installer.live.remove(51)
    installer.stageFailure = IllegalStateException("stage failed")

    updater.installNow()
    runCurrent()

    assertEquals(UpdateState.Failed(TARGET, UpdateFailure.Install), updater.state.value)
    assertTrue(updatesDir.resolve(UpdatePolicy.assetName(TARGET)).isFile)
  }

  @Test
  fun `turning updates off cancels a suspended download and cleans everything`() = runTest(dispatcher) {
    seedStaged(version = "0.7.272", sessionId = 52)
    updatesDir.mkdirs()
    updatesDir.resolve("old.apk").writeText("old")
    downloader.block()
    val updater = updater()

    updater.refresh { "0.7.273" }
    runCurrent()
    assertTrue(downloader.entered.isCompleted)
    assertTrue(52 in installer.abandoned)
    installer.live += 77
    preferences.updateStagedVersion = "0.7.273"
    preferences.updateSessionId = 77

    updater.setEnabled(false)
    runCurrent()

    assertTrue(downloader.cancelled)
    assertTrue(77 in installer.abandoned)
    assertEquals(UpdateState.Off, updater.state.value)
    assertFalse(preferences.autoUpdate)
    assertTrue(updatesDir.listFiles().isNullOrEmpty())
    assertNull(preferences.updateStagedVersion)
    assertTrue(installer.stages.isEmpty())
  }

  @Test
  fun `offer throttle follows the twenty four hour interval`() = runTest(dispatcher) {
    seedStaged(sessionId = 53, needsConfirmation = true)
    val updater = updater()
    assertTrue(updater.offerDue())

    updater.offerShown()
    assertTrue(updater.offerDue())
    updater.deferOffer(TARGET)
    assertFalse(updater.offerDue())
    now += UpdatePolicy.OFFER_INTERVAL_MS - 1
    assertFalse(updater.offerDue())
    now += 1
    assertTrue(updater.offerDue())
  }

  @Test
  fun `silent ready state never offers confirmation`() {
    seedStaged(sessionId = 54)

    assertFalse(updater(sdk = 31).offerDue())
  }

  @Test
  fun `a different account on the same origin cancels pending automatic work`() = runTest(dispatcher) {
    val updater = updater()
    val first = Any()
    updater.bindServer("https://tv.example", first)
    updater.refresh(force = true) { TARGET }
    runCurrent()
    updater.onStop(userLeaving = true, screenInteractive = true)
    updater.bindServer("https://tv.example", first)
    assertTrue(updater.state.value is UpdateState.Ready)
    updater.bindServer("https://tv.example", Any())
    advanceTimeBy(UpdatePolicy.COMMIT_DELAY_MS)
    runCurrent()
    assertTrue(installer.commits.isEmpty())
    assertEquals(UpdateState.Current, updater.state.value)
    assertNull(preferences.updateSessionId)
  }

  private fun readyUpdater(sdk: Int, file: Boolean = false): AppUpdater {
    seedStaged(sessionId = nextSessionId++)
    if (file) {
      updatesDir.mkdirs()
      updatesDir.resolve(UpdatePolicy.assetName(TARGET)).writeText("verified")
    }
    return updater(sdk = sdk)
  }

  private fun seedStaged(
    version: String = TARGET,
    sessionId: Int,
    needsConfirmation: Boolean = false,
  ) {
    preferences.updateStagedVersion = version
    preferences.updateSessionId = sessionId
    preferences.updateNeedsConfirmation = if (needsConfirmation) version else null
    installer.live += sessionId
    if (sessionId >= nextSessionId) nextSessionId = sessionId + 1
  }

  private fun updater(
    sdk: Int = 31,
    mainScope: CoroutineScope = CoroutineScope(SupervisorJob() + dispatcher),
  ): AppUpdater = AppUpdater(
    appContext = application,
    preferences = preferences,
    appVersion = APP_VERSION,
    sdk = sdk,
    downloader = downloader,
    installer = installer,
    facts = { file -> archiveFacts(file) },
    installedFacts = { PackageFacts(PACKAGE, Versions.code(APP_VERSION).toLong(), setOf("installer")) },
    baseUrl = BASE_URL,
    clock = { now },
    scope = CoroutineScope(SupervisorJob() + dispatcher),
    mainScope = mainScope,
    scheduleBackup = { _, _, _, wait -> "backup-$wait" },
    interactive = { false },
    updatesDir = updatesDir,
  )

  private var nextSessionId = 51

  private fun factsFor(name: String): PackageFacts? {
    val match = Regex("stremio-offline-tv-(.+)\\.apk").matchEntire(name) ?: return null
    return PackageFacts(PACKAGE, Versions.code(match.groupValues[1]).toLong(), setOf("installer"))
  }

  private class FakeDownloader : Downloader {
    val calls = mutableListOf<Pair<String, File>>()
    var result: DownloadResult = DownloadResult.Done
    private var gate: CompletableDeferred<Unit>? = null
    lateinit var entered: CompletableDeferred<Unit>
    var cancelled = false

    fun block() {
      entered = CompletableDeferred()
      gate = CompletableDeferred()
    }

    fun release() {
      gate?.complete(Unit)
    }

    override suspend fun download(url: String, target: File): DownloadResult {
      calls += url to target
      val waiting = gate
      if (waiting != null) {
        entered.complete(Unit)
        try {
          waiting.await()
        } catch (error: CancellationException) {
          cancelled = true
          throw error
        }
      }
      if (result == DownloadResult.Done) {
        target.parentFile?.mkdirs()
        target.writeText("apk")
      }
      return result
    }
  }

  private class FakeInstaller : Installer {
    val live = mutableSetOf<Int>()
    val stages = mutableListOf<Int>()
    val commits = mutableListOf<Pair<Int, String>>()
    val abandoned = mutableListOf<Int>()
    var stageFailure: Exception? = null
    private var nextId = 100

    override fun stage(context: Context, file: File, silent: Boolean): Int {
      stageFailure?.let { throw it }
      require(file.isFile) { "The staged file must exist" }
      val id = nextId++
      stages += id
      live += id
      return id
    }

    override fun commit(context: Context, sessionId: Int, version: String, token: Long) {
      commits += sessionId to version
    }

    override fun abandon(context: Context, sessionId: Int) {
      abandoned += sessionId
      live.remove(sessionId)
    }

    override fun exists(context: Context, sessionId: Int): Boolean = sessionId in live
  }

  companion object {
    private const val PACKAGE = "cz.stremiooffline.tv"
    private const val APP_VERSION = "0.7.271"
    private const val TARGET = "0.7.272"
    private const val BASE_URL = "https://x/releases/download"
  }
}
