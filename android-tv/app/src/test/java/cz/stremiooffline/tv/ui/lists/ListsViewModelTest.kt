package cz.stremiooffline.tv.ui.lists

import cz.stremiooffline.tv.data.ApiError
import cz.stremiooffline.tv.data.ApiFailure
import cz.stremiooffline.tv.data.ListItemView
import cz.stremiooffline.tv.data.ListSummary
import cz.stremiooffline.tv.ui.FakeTvApi
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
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
class ListsViewModelTest {

  private val dispatcher = StandardTestDispatcher()

  @Before fun setUp() = Dispatchers.setMain(dispatcher)

  @After fun tearDown() = Dispatchers.resetMain()

  @Test
  fun `coming back to an open list keeps it on screen until the server answers`() = runTest(dispatcher) {
    val api = FakeTvApi()
    val list = ListSummary(id = "l1", name = "Mine")
    api.listSummaries += list
    api.listItems["l1"] = (1..70).map { ListItemView(id = "tt$it", name = "T$it") }.toMutableList()
    val viewModel = ListsViewModel(api)
    viewModel.start()
    advanceUntilIdle()
    viewModel.openList(list)
    advanceUntilIdle()
    viewModel.loadMore()
    advanceUntilIdle()
    assertEquals(70, viewModel.state.items.size)

    api.listFailure = ApiError(ApiFailure.Unreachable)
    viewModel.refresh()
    runCurrent()
    assertEquals(70, viewModel.state.items.size)
    assertFalse(viewModel.state.detailLoading)
    api.listFailure = null
    api.listItems["l1"]!!.removeAt(0)
    advanceUntilIdle()
    assertEquals(69, viewModel.state.items.size)

    api.listFailure = ApiError(ApiFailure.NotFound)
    viewModel.refresh()
    advanceUntilIdle()
    assertTrue("a list that is gone says so", viewModel.state.detailFailed)
  }

  @Test
  fun `coming back to the lists keeps them when the server is away`() = runTest(dispatcher) {
    val api = FakeTvApi()
    api.listSummaries += ListSummary(id = "l1", name = "Mine")
    val viewModel = ListsViewModel(api)
    viewModel.start()
    advanceUntilIdle()
    api.listsFailure = ApiError(ApiFailure.Unreachable)
    viewModel.refresh()
    advanceUntilIdle()
    assertEquals(1, viewModel.state.lists.size)
    assertFalse(viewModel.state.loading || viewModel.state.failed)
  }
}
