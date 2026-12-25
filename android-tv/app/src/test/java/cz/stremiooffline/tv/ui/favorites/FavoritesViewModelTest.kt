package cz.stremiooffline.tv.ui.favorites

import cz.stremiooffline.tv.data.ApiError
import cz.stremiooffline.tv.data.ApiFailure
import cz.stremiooffline.tv.data.FavoriteFilter
import cz.stremiooffline.tv.data.FavoriteItemDto
import cz.stremiooffline.tv.data.FavoritesPage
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
class FavoritesViewModelTest {

  private val dispatcher = StandardTestDispatcher()

  @Before fun setUp() = Dispatchers.setMain(dispatcher)

  @After fun tearDown() = Dispatchers.resetMain()

  private fun one() = FavoriteItemDto.Catalog(type = "movie", id = "tt1", name = "One")

  @Test
  fun `choosing a filter asks the server for it`() = runTest(dispatcher) {
    val api = FakeTvApi()
    api.favoritesValue = FavoritesPage(listOf(one()), 1, false)
    val viewModel = FavoritesViewModel(api)
    viewModel.start()
    advanceUntilIdle()
    assertEquals(listOf(FavoriteFilter.All), api.favoritesRequests)

    viewModel.select(FavoriteFilter.Series)
    advanceUntilIdle()

    assertEquals(listOf(FavoriteFilter.All, FavoriteFilter.Series), api.favoritesRequests)
    assertEquals(FavoriteFilter.Series, viewModel.state.filter)
    assertEquals(1, viewModel.state.items.size)
  }

  @Test
  fun `a refusal shows the error state and retry asks again`() = runTest(dispatcher) {
    val api = FakeTvApi()
    api.failFavorites = true
    val viewModel = FavoritesViewModel(api)
    viewModel.start()
    advanceUntilIdle()
    assertTrue(viewModel.state.error)

    api.failFavorites = false
    api.favoritesValue = FavoritesPage(listOf(one()), 1, false)
    viewModel.retry()
    advanceUntilIdle()

    assertFalse(viewModel.state.error)
    assertEquals(1, viewModel.state.items.size)
  }

  @Test
  fun `coming back keeps the pages already read, and asks again when the server is away`() = runTest(dispatcher) {
    var all = (1..90).map { FavoriteItemDto.Catalog(type = "movie", id = "tt$it", name = "T$it") }
    val api = object : FakeTvApi() {
      override suspend fun favorites(filter: FavoriteFilter, limit: Int, skip: Int): FavoritesPage {
        if (failFavorites) throw ApiError(ApiFailure.Unreachable)
        return FavoritesPage(all.drop(skip).take(limit), all.size, false)
      }
    }
    val viewModel = FavoritesViewModel(api)
    viewModel.start()
    advanceUntilIdle()
    viewModel.loadMore()
    advanceUntilIdle()
    assertEquals(90, viewModel.state.items.size)

    all = all.drop(1)
    api.failFavorites = true
    viewModel.refresh()
    runCurrent()
    assertEquals(90, viewModel.state.items.size)
    api.failFavorites = false
    advanceUntilIdle()
    assertEquals(all, viewModel.state.items)
  }

  @Test
  fun `an entry of an unknown kind moves the next page and nothing comes twice`() = runTest(dispatcher) {
    val all = (1..61).map { FavoriteItemDto.Catalog(type = "movie", id = "tt$it", name = "T$it") }
    val skips = mutableListOf<Int>()
    val api = object : FakeTvApi() {
      override suspend fun favorites(filter: FavoriteFilter, limit: Int, skip: Int): FavoritesPage {
        skips += skip
        val page = all.drop(skip).take(limit)
        return FavoritesPage(page.filterNot { it.id == "tt5" }, all.size, false, received = page.size)
      }
    }
    val viewModel = FavoritesViewModel(api)
    viewModel.start()
    advanceUntilIdle()
    viewModel.loadMore()
    advanceUntilIdle()
    viewModel.loadMore()
    advanceUntilIdle()
    assertEquals(listOf(0, 60), skips)
    assertEquals(60, viewModel.state.items.map { it.key }.distinct().size)
  }

  @Test
  fun `load more appends the second page`() = runTest(dispatcher) {
    val all = (1..61).map { FavoriteItemDto.Catalog(type = "movie", id = "tt$it", name = "T$it") }
    val api = object : FakeTvApi() {
      override suspend fun favorites(filter: FavoriteFilter, limit: Int, skip: Int): FavoritesPage {
        favoritesRequests += filter
        return FavoritesPage(all.drop(skip).take(limit), all.size, false)
      }
    }
    val viewModel = FavoritesViewModel(api)
    viewModel.start()
    advanceUntilIdle()
    assertEquals(60, viewModel.state.items.size)
    assertEquals(61, viewModel.state.total)

    viewModel.loadMore()
    advanceUntilIdle()

    assertEquals(61, viewModel.state.items.size)
  }
}
