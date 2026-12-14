package cz.stremiooffline.tv.ui.settings

import cz.stremiooffline.tv.data.ApiError
import cz.stremiooffline.tv.data.ApiFailure
import cz.stremiooffline.tv.data.TrackerConnectStatusDto
import kotlin.coroutines.resume
import kotlin.coroutines.suspendCoroutine
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class TraktViewModelTest {

  private val dispatcher = StandardTestDispatcher()

  @Before fun setUp() = Dispatchers.setMain(dispatcher)

  @After fun tearDown() = Dispatchers.resetMain()

  @Test
  fun `connect pending then linked emits one notice reloads and stops polling`() = runTest(dispatcher) {
    val api = FakeTrackerApi()
    val viewModel = TraktViewModel(api)
    runCurrent()
    viewModel.openPanel()
    runCurrent()
    val events = mutableListOf<TraktEvent>()
    backgroundScope.launch { viewModel.events.collect { events += it } }
    runCurrent()

    viewModel.startConnect()
    runCurrent()
    assertEquals("pending", ready(viewModel).connect.status)
    assertEquals(1, api.startCalls)

    api.statusAnswer = { TrackerConnectStatusDto(status = "linked", serviceUserName = "Ada") }
    api.trackersAnswer = { availableTrackers(linkedTrakt()) }
    advanceTimeBy(POLL_MS)
    runCurrent()

    assertEquals(listOf<TraktEvent>(TraktEvent.Linked("Ada")), events)
    assertEquals("Ada", traktLink(ready(viewModel).overview)?.serviceUserName)
    assertEquals(3, api.trackersCalls)
    val statusCalls = api.statusCalls

    advanceTimeBy(POLL_MS * 3)
    runCurrent()

    assertEquals(statusCalls, api.statusCalls)
  }

  @Test
  fun `a pending code found on open is polled until the panel closes`() = runTest(dispatcher) {
    val api = FakeTrackerApi().apply { statusAnswer = { pendingTrakt() } }
    val viewModel = TraktViewModel(api)
    runCurrent()

    viewModel.openPanel()
    runCurrent()
    assertTrue(ready(viewModel).connect.status == "pending")
    assertEquals(1, api.statusCalls)

    advanceTimeBy(POLL_MS)
    runCurrent()
    assertEquals(2, api.statusCalls)

    viewModel.closePanel()
    advanceTimeBy(POLL_MS * 3)
    runCurrent()

    assertEquals(2, api.statusCalls)
  }

  @Test
  fun `cancel calls the server and stops the pending poll`() = runTest(dispatcher) {
    val api = FakeTrackerApi().apply { statusAnswer = { pendingTrakt() } }
    val viewModel = TraktViewModel(api)
    runCurrent()
    viewModel.openPanel()
    runCurrent()

    viewModel.cancelConnect()
    runCurrent()

    assertEquals(1, api.cancelCalls)
    assertEquals("none", ready(viewModel).connect.status)
    val statusCalls = api.statusCalls
    advanceTimeBy(POLL_MS * 3)
    runCurrent()
    assertEquals(statusCalls, api.statusCalls)
  }

  @Test
  fun `denied expired and failed answers stop polling and allow a new connect`() = runTest(dispatcher) {
    for (status in listOf("denied", "expired", "failed")) {
      val api = FakeTrackerApi()
      val viewModel = TraktViewModel(api)
      runCurrent()
      viewModel.openPanel()
      runCurrent()
      viewModel.startConnect()
      runCurrent()

      api.statusAnswer = { TrackerConnectStatusDto(status = status) }
      advanceTimeBy(POLL_MS)
      runCurrent()

      assertEquals(status, ready(viewModel).connect.status)
      val stoppedAt = api.statusCalls
      advanceTimeBy(POLL_MS * 2)
      runCurrent()
      assertEquals(stoppedAt, api.statusCalls)

      viewModel.startConnect()
      runCurrent()
      assertEquals("pending", ready(viewModel).connect.status)
      viewModel.closePanel()
    }
  }

  @Test
  fun `only a missing or forbidden tracker route hides the row`() = runTest(dispatcher) {
    val notFound = TraktViewModel(FakeTrackerApi().apply {
      trackersAnswer = { throw ApiError(ApiFailure.NotFound) }
    })
    val forbidden = TraktViewModel(FakeTrackerApi().apply {
      trackersAnswer = { throw ApiError(ApiFailure.Forbidden) }
    })
    val failed = TraktViewModel(FakeTrackerApi().apply {
      trackersAnswer = { throw ApiError(ApiFailure.Generic) }
    })
    runCurrent()

    assertEquals(TraktState.Hidden, notFound.state)
    assertEquals(TraktState.Hidden, forbidden.state)
    assertEquals(TraktState.Failed(ApiFailure.Generic), failed.state)
  }

  @Test
  fun `sync now re-reads until the server finishes and retries a failed read`() = runTest(dispatcher) {
    val api = FakeTrackerApi(availableTrackers(linkedTrakt())).apply {
      statusAnswer = { TrackerConnectStatusDto() }
    }
    val viewModel = TraktViewModel(api)
    runCurrent()
    viewModel.openPanel()
    runCurrent()
    val readsBefore = api.trackersCalls
    var reads = 0
    api.trackersAnswer = {
      reads += 1
      when (reads) {
        1 -> availableTrackers(linkedTrakt(syncing = true))
        2 -> throw ApiError(ApiFailure.Generic)
        3 -> availableTrackers(linkedTrakt(syncing = true))
        else -> availableTrackers(linkedTrakt(lastSyncAt = "2026-01-01T12:34:56Z"))
      }
    }

    viewModel.syncNow()
    runCurrent()
    assertEquals(1, api.syncCalls)
    assertEquals(1, reads)
    assertEquals(true, traktLink(ready(viewModel).overview)?.syncing)

    advanceTimeBy(POLL_MS)
    runCurrent()
    assertEquals(2, reads)
    assertEquals(true, traktLink(ready(viewModel).overview)?.syncing)

    advanceTimeBy(POLL_MS)
    runCurrent()
    assertEquals(3, reads)

    advanceTimeBy(POLL_MS)
    runCurrent()
    assertEquals(4, reads)
    assertFalse(traktLink(ready(viewModel).overview)?.syncing == true)

    advanceTimeBy(POLL_MS * 3)
    runCurrent()
    assertEquals(4, reads)
    assertEquals(readsBefore + 4, api.trackersCalls)
  }

  @Test
  fun `disconnect waits for the in-panel confirmation and then reloads`() = runTest(dispatcher) {
    val api = FakeTrackerApi(availableTrackers(linkedTrakt()))
    val viewModel = TraktViewModel(api)
    runCurrent()
    viewModel.openPanel()
    runCurrent()
    val events = mutableListOf<TraktEvent>()
    backgroundScope.launch { viewModel.events.collect { events += it } }
    runCurrent()

    viewModel.requestDisconnect()
    runCurrent()
    assertTrue(ready(viewModel).confirmDisconnect)
    assertEquals(0, api.disconnectCalls)

    viewModel.cancelDisconnect()
    runCurrent()
    assertFalse(ready(viewModel).confirmDisconnect)
    assertEquals(0, api.disconnectCalls)

    viewModel.requestDisconnect()
    api.trackersAnswer = { availableTrackers() }
    viewModel.confirmDisconnect()
    runCurrent()

    assertEquals(1, api.disconnectCalls)
    assertEquals(null, traktLink(ready(viewModel).overview))
    assertFalse(ready(viewModel).confirmDisconnect)
    assertEquals(listOf<TraktEvent>(TraktEvent.Disconnected), events)
  }

  @Test
  fun `a late connect response cannot overwrite the panel reopened after it`() = runTest(dispatcher) {
    val api = FakeTrackerApi()
    val viewModel = TraktViewModel(api)
    runCurrent()
    viewModel.openPanel()
    runCurrent()
    val gate = CompletableDeferred<Unit>()
    api.startAnswer = { late(gate, pendingTrakt(code = "STALE")) }

    viewModel.startConnect()
    runCurrent()
    viewModel.closePanel()
    viewModel.openPanel()
    runCurrent()
    val statusCalls = api.statusCalls

    gate.complete(Unit)
    runCurrent()

    assertEquals("none", ready(viewModel).connect.status)
    assertFalse(ready(viewModel).busy)
    advanceTimeBy(POLL_MS)
    runCurrent()
    assertEquals(statusCalls, api.statusCalls)
    viewModel.closePanel()
  }

  @Test
  fun `a late cancel response cannot clear a newer pending code`() = runTest(dispatcher) {
    val api = FakeTrackerApi().apply { statusAnswer = { pendingTrakt(code = "OLD") } }
    val viewModel = TraktViewModel(api)
    runCurrent()
    viewModel.openPanel()
    runCurrent()
    val gate = CompletableDeferred<Unit>()
    api.cancelAnswer = { late(gate, Unit) }

    viewModel.cancelConnect()
    runCurrent()
    viewModel.closePanel()
    api.statusAnswer = { pendingTrakt(code = "NEW") }
    viewModel.openPanel()
    runCurrent()
    gate.complete(Unit)
    runCurrent()

    assertEquals("pending", ready(viewModel).connect.status)
    assertEquals("NEW", ready(viewModel).connect.userCode)
    viewModel.closePanel()
  }

  @Test
  fun `a late sync response cannot resurrect the link after a newer panel state`() = runTest(dispatcher) {
    val api = FakeTrackerApi(availableTrackers(linkedTrakt()))
    val viewModel = TraktViewModel(api)
    runCurrent()
    viewModel.openPanel()
    runCurrent()
    val gate = CompletableDeferred<Unit>()
    api.syncAnswer = { late(gate, Unit) }

    viewModel.syncNow()
    runCurrent()
    viewModel.closePanel()
    api.trackersAnswer = { availableTrackers() }
    viewModel.openPanel()
    runCurrent()
    val reads = api.trackersCalls
    api.trackersAnswer = { availableTrackers(linkedTrakt(name = "Stale")) }

    gate.complete(Unit)
    runCurrent()

    assertEquals(null, traktLink(ready(viewModel).overview))
    assertEquals(reads, api.trackersCalls)
    viewModel.closePanel()
  }

  @Test
  fun `a late linked reload cannot resurrect the link after disconnect`() = runTest(dispatcher) {
    val api = FakeTrackerApi()
    val viewModel = TraktViewModel(api)
    runCurrent()
    viewModel.openPanel()
    runCurrent()
    viewModel.startConnect()
    runCurrent()
    val gate = CompletableDeferred<Unit>()
    var reads = 0
    api.statusAnswer = { TrackerConnectStatusDto(status = "linked", serviceUserName = "Ada") }
    api.trackersAnswer = {
      reads += 1
      if (reads == 1) {
        late(gate, availableTrackers(linkedTrakt(name = "Stale")))
      } else {
        availableTrackers()
      }
    }
    advanceTimeBy(POLL_MS)
    runCurrent()

    viewModel.requestDisconnect()
    viewModel.confirmDisconnect()
    runCurrent()
    gate.complete(Unit)
    runCurrent()

    assertEquals(1, api.disconnectCalls)
    assertEquals(null, traktLink(ready(viewModel).overview))
    viewModel.closePanel()
  }

  @Test
  fun `a late disconnect response cannot replace a newer link after reopen`() = runTest(dispatcher) {
    val api = FakeTrackerApi(availableTrackers(linkedTrakt()))
    val viewModel = TraktViewModel(api)
    runCurrent()
    viewModel.openPanel()
    runCurrent()
    val events = mutableListOf<TraktEvent>()
    backgroundScope.launch { viewModel.events.collect { events += it } }
    runCurrent()
    val gate = CompletableDeferred<Unit>()
    api.disconnectAnswer = { late(gate, Unit) }

    viewModel.requestDisconnect()
    viewModel.confirmDisconnect()
    runCurrent()
    viewModel.closePanel()
    api.trackersAnswer = { availableTrackers(linkedTrakt(name = "New")) }
    viewModel.openPanel()
    runCurrent()
    val reads = api.trackersCalls
    api.trackersAnswer = { availableTrackers() }

    gate.complete(Unit)
    runCurrent()

    assertEquals("New", traktLink(ready(viewModel).overview)?.serviceUserName)
    assertEquals(reads, api.trackersCalls)
    assertTrue(events.isEmpty())
    viewModel.closePanel()
  }

  @Test
  fun `missing or forbidden panel calls stay visible failures instead of hiding the row`() = runTest(dispatcher) {
    val api = FakeTrackerApi()
    val viewModel = TraktViewModel(api)
    runCurrent()
    fun reopen() {
      viewModel.openPanel()
      runCurrent()
      assertTrue(viewModel.state is TraktState.Ready)
    }
    fun reset() {
      api.trackersAnswer = { availableTrackers(linkedTrakt()) }
      api.statusAnswer = { TrackerConnectStatusDto() }
      api.startAnswer = { pendingTrakt() }
      api.cancelAnswer = {}
      api.disconnectAnswer = {}
      api.syncAnswer = {}
    }

    api.statusAnswer = { throw ApiError(ApiFailure.NotFound) }
    viewModel.openPanel()
    runCurrent()
    assertEquals(TraktState.Failed(ApiFailure.NotFound), viewModel.state)

    reset()
    reopen()
    api.startAnswer = { throw ApiError(ApiFailure.Forbidden) }
    viewModel.startConnect()
    runCurrent()
    assertEquals(TraktState.Failed(ApiFailure.Forbidden), viewModel.state)

    reset()
    api.statusAnswer = { pendingTrakt() }
    reopen()
    api.cancelAnswer = { throw ApiError(ApiFailure.NotFound) }
    viewModel.cancelConnect()
    runCurrent()
    assertEquals(TraktState.Failed(ApiFailure.NotFound), viewModel.state)

    reset()
    reopen()
    api.syncAnswer = { throw ApiError(ApiFailure.Forbidden) }
    viewModel.syncNow()
    runCurrent()
    assertEquals(TraktState.Failed(ApiFailure.Forbidden), viewModel.state)

    reset()
    reopen()
    api.disconnectAnswer = { throw ApiError(ApiFailure.NotFound) }
    viewModel.requestDisconnect()
    viewModel.confirmDisconnect()
    runCurrent()
    assertEquals(TraktState.Failed(ApiFailure.NotFound), viewModel.state)

    reset()
    reopen()
    api.startAnswer = { TrackerConnectStatusDto(status = "linked", serviceUserName = "Ada") }
    api.trackersAnswer = { throw ApiError(ApiFailure.Forbidden) }
    viewModel.startConnect()
    runCurrent()
    assertEquals(TraktState.Failed(ApiFailure.Forbidden), viewModel.state)

    reset()
    reopen()
    api.startAnswer = { pendingTrakt() }
    viewModel.startConnect()
    runCurrent()
    api.statusAnswer = { throw ApiError(ApiFailure.NotFound) }
    advanceTimeBy(POLL_MS)
    runCurrent()
    assertEquals(TraktState.Failed(ApiFailure.NotFound), viewModel.state)
    viewModel.closePanel()
  }

  @Test
  fun `a child never calls a tracker route`() = runTest(dispatcher) {
    val api = FakeTrackerApi()
    val viewModel = TraktViewModel(api, child = true)
    runCurrent()
    viewModel.openPanel()
    viewModel.startConnect()
    viewModel.syncNow()
    viewModel.requestDisconnect()
    runCurrent()

    assertEquals(TraktState.Hidden, viewModel.state)
    assertEquals(0, api.trackersCalls + api.startCalls + api.statusCalls + api.cancelCalls + api.disconnectCalls + api.syncCalls)
  }

  private fun ready(viewModel: TraktViewModel): TraktState.Ready =
    viewModel.state as TraktState.Ready

  private suspend fun <T> late(gate: CompletableDeferred<Unit>, value: T): T =
    suspendCoroutine { continuation ->
      gate.invokeOnCompletion { continuation.resume(value) }
    }
}
