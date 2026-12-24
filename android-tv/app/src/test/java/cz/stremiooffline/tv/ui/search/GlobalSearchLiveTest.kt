package cz.stremiooffline.tv.ui.search

import cz.stremiooffline.tv.R
import cz.stremiooffline.tv.data.ApiError
import cz.stremiooffline.tv.data.ApiFailure
import cz.stremiooffline.tv.data.GlobalSearchClusterDto
import cz.stremiooffline.tv.data.GlobalSearchPollDto
import cz.stremiooffline.tv.data.GlobalSearchSnapshotDto
import cz.stremiooffline.tv.data.GlobalSearchStartResultDto
import cz.stremiooffline.tv.data.SearchStateDto
import cz.stremiooffline.tv.ui.FakeTvApi
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/** Searching while typing, and a search that lives through failures. */
@OptIn(ExperimentalCoroutinesApi::class)
class GlobalSearchLiveTest {

  private val dispatcher = StandardTestDispatcher()
  private lateinit var viewModel: GlobalSearchViewModel
  private val api = FakeTvApi()
  private val offline = ApiError(ApiFailure.Unreachable)
  private val lost = ApiError(ApiFailure.NotFound, status = 404)

  @Before
  fun setUp() {
    Dispatchers.setMain(dispatcher)
    api.globalStartHandler = { answer(it.query) }
  }

  @After
  fun tearDown() {
    Dispatchers.resetMain()
  }

  private fun answer(key: String, state: String = "complete") = GlobalSearchStartResultDto(
    id = "gs_$key",
    snapshot = GlobalSearchSnapshotDto(
      revision = 1,
      state = state,
      clusters = listOf(GlobalSearchClusterDto(key = key, kind = "movie", title = key, memberCount = 1, primaryMemberKey = key, memberKeys = listOf(key))),
    ),
  )

  /** An open search polls for ever, so it is left before the test clock runs out its tasks. */
  private fun searching(body: suspend TestScope.() -> Unit) = runTest(dispatcher) {
    try { body() } finally { viewModel.leave() }
  }

  private fun TestScope.wait(ms: Long) {
    advanceTimeBy(ms)
    runCurrent()
  }

  private fun TestScope.open(live: Boolean = true) {
    api.searchStateValue = SearchStateDto(liveSearch = live)
    viewModel = GlobalSearchViewModel(api, "slot", now = { testScheduler.currentTime })
    viewModel.setActive(true)
    viewModel.refreshRecent()
    runCurrent()
  }

  private val queries get() = api.globalStartCalls.map { it.query }

  @Test
  fun `three letters search once the typing rests`() = searching {
    open()
    viewModel.typed("ma")
    wait(5_000)
    viewModel.typed("mat")
    wait(700)
    viewModel.typed("matr")
    wait(799)
    assertEquals(emptyList<String>(), queries)
    wait(1)
    assertEquals(listOf("matr"), queries)
    assertEquals(listOf("matr"), viewModel.state.order)
    viewModel.typed("matr ")
    wait(5_000)
    assertEquals(1, queries.size)
  }

  @Test
  fun `an account without live search waits for Done`() = searching {
    open(live = false)
    viewModel.typed("matrix")
    wait(5_000)
    assertEquals(emptyList<String>(), queries)
  }

  @Test
  fun `letters typed before the setting arrived are searched too`() = searching {
    viewModel = GlobalSearchViewModel(api, "slot")
    viewModel.setActive(true)
    viewModel.typed("matrix")
    wait(2_000)
    assertEquals(emptyList<String>(), queries)
    viewModel.refreshRecent()
    wait(800)
    assertEquals(listOf("matrix"), queries)
  }

  @Test
  fun `Done, a filter, leaving and a covered page all drop the waiting search`() = searching {
    open()
    viewModel.typed("matrix")
    viewModel.submit("matrix")
    wait(2_000)
    viewModel.typed("heat")
    viewModel.setKind(KindFilter.Movies, "heat")
    wait(2_000)
    assertEquals(listOf("matrix", "heat"), queries)
    viewModel.typed("alien")
    viewModel.setActive(false)
    wait(2_000)
    viewModel.setActive(true)
    viewModel.typed("aliens")
    viewModel.reset()
    wait(2_000)
    assertEquals(2, queries.size)
  }

  @Test
  fun `a search made while typing is remembered only when confirmed, without searching again`() = searching {
    open()
    viewModel.typed("matr")
    wait(1_000)
    viewModel.typed("matrix")
    wait(1_000)
    assertEquals(emptyList<String>(), api.recordedSearches)
    viewModel.submit("matrix")
    wait(100)
    assertEquals(listOf("matr", "matrix"), queries)
    assertEquals(listOf("matrix"), api.recordedSearches)
    viewModel.submit("matrix")
    wait(100)
    assertEquals(3, queries.size)
  }

  @Test
  fun `Done pressed before the first answer remembers the query once it arrives`() = searching {
    open()
    viewModel.typed("alien")
    wait(1_000)
    val gate = CompletableDeferred<Unit>()
    api.globalStartHandler = { gate.await(); answer(it.query) }
    viewModel.typed("matrix")
    wait(800)
    viewModel.submit("matrix")
    wait(100)
    assertEquals(emptyList<String>(), api.recordedSearches)
    gate.complete(Unit)
    wait(100)
    assertEquals(listOf("alien", "matrix"), queries)
    assertEquals(listOf("matrix"), api.recordedSearches)
  }

  @Test
  fun `opening a result remembers the query it was found by`() = searching {
    open()
    viewModel.typed("matrix")
    wait(1_000)
    viewModel.opened()
    viewModel.opened()
    wait(100)
    assertEquals(listOf("matrix"), api.recordedSearches)
  }

  @Test
  fun `a dropped connection keeps the results and the polling goes on`() = searching {
    open()
    viewModel.submit("matrix")
    runCurrent()
    var down = true
    api.globalPollHandler = { _, revision ->
      if (down) throw offline
      GlobalSearchPollDto(changed = false, revision = revision)
    }
    wait(1_000)
    assertEquals(listOf("matrix"), viewModel.state.order)
    assertNull(viewModel.state.error)
    val before = api.globalPollCalls.size
    wait(60_000)
    val failed = api.globalPollCalls.size - before
    assertTrue("$failed polls in a minute without a server", failed in 3..8)
    down = false
    wait(15_000)
    val back = api.globalPollCalls.size
    wait(20_000)
    assertTrue(api.globalPollCalls.size > back)
  }

  @Test
  fun `an empty page says what failed and takes it back once the server answers`() = searching {
    open()
    api.globalStartHandler = { GlobalSearchStartResultDto(id = "gs", snapshot = GlobalSearchSnapshotDto(revision = 1, state = "partial")) }
    var down = true
    api.globalPollHandler = { _, revision ->
      if (down) throw ApiError(ApiFailure.Generic, status = 502)
      GlobalSearchPollDto(changed = false, revision = revision)
    }
    viewModel.submit("matrix")
    runCurrent()
    assertEquals(R.string.detail_row_failed, viewModel.state.error)
    down = false
    wait(1_000)
    assertNull(viewModel.state.error)
  }

  @Test
  fun `a refused poll is not repeated`() = searching {
    open()
    api.globalPollHandler = { _, _ -> throw ApiError(ApiFailure.Forbidden, status = 403) }
    viewModel.submit("matrix")
    wait(60_000)
    assertEquals(1, api.globalPollCalls.size)
  }

  @Test
  fun `a lost session whose replacement cannot start is replaced once the server is back`() = searching {
    open()
    viewModel.submit("matrix")
    runCurrent()
    var starts = 0
    api.globalStartHandler = {
      starts += 1
      if (starts < 3) throw offline
      answer("fresh")
    }
    api.globalPollHandler = { id, revision ->
      if (id == "gs_matrix") throw lost
      GlobalSearchPollDto(changed = false, revision = revision)
    }
    wait(1_000)
    assertEquals(listOf("matrix"), viewModel.state.order)
    wait(4_000)
    assertEquals(3, starts)
    assertEquals(listOf("fresh"), viewModel.state.order)
    assertNull(viewModel.state.error)
  }

  @Test
  fun `a replacement that failed while the page was covered goes on at the return`() = searching {
    open()
    viewModel.submit("matrix")
    runCurrent()
    api.globalPollHandler = { _, _ -> throw lost }
    api.globalStartHandler = { throw offline }
    wait(1_000)
    viewModel.setActive(false)
    wait(60_000)
    val before = queries.size
    api.globalStartHandler = { answer("fresh") }
    api.globalPollHandler = { _, revision -> GlobalSearchPollDto(changed = false, revision = revision) }
    viewModel.setActive(true)
    wait(100)
    assertEquals(before + 1, queries.size)
    assertEquals(listOf("fresh"), viewModel.state.order)
  }

  @Test
  fun `the previous session is never polled under a query that failed to start`() = searching {
    open()
    viewModel.submit("matrix")
    runCurrent()
    api.globalStartHandler = { throw offline }
    viewModel.submit("heat")
    runCurrent()
    val before = api.globalPollCalls.size
    viewModel.setActive(false)
    viewModel.setActive(true)
    viewModel.loadMore()
    wait(5_000)
    assertEquals(before, api.globalPollCalls.size)
    assertEquals(emptyList<String>(), api.globalPageCalls)
  }

  @Test
  fun `a failed page keeps the results and is asked for again`() = searching {
    open()
    viewModel.submit("matrix")
    runCurrent()
    api.globalPageHandler = { if (api.globalPageCalls.size < 3) throw offline }
    viewModel.loadMore()
    wait(1_000)
    assertEquals(listOf("matrix"), viewModel.state.order)
    assertNull(viewModel.state.error)
    wait(10_000)
    assertEquals(3, api.globalPageCalls.size)
  }

  @Test
  fun `retries of two sources both end with a new search`() = searching {
    open()
    viewModel.submit("matrix")
    runCurrent()
    api.globalRetryHandler = { _, _ -> throw offline }
    viewModel.retry("one")
    viewModel.retry("two")
    wait(1_000)
    viewModel.submit("heat")
    val before = api.globalRetryCalls.size
    wait(60_000)
    assertEquals(before, api.globalRetryCalls.size)
  }

  @Test
  fun `a source retry the server refuses leaves the results alone`() = searching {
    open()
    viewModel.submit("matrix")
    runCurrent()
    api.globalRetryHandler = { _, _ -> throw ApiError(ApiFailure.TooMany, status = 429) }
    viewModel.retry("src")
    wait(5_000)
    assertEquals(1, api.globalRetryCalls.size)
    assertNull(viewModel.state.error)
    assertEquals(listOf("matrix"), viewModel.state.order)
  }
}
