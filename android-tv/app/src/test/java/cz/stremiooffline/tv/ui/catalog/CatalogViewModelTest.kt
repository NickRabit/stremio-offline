package cz.stremiooffline.tv.ui.catalog

import cz.stremiooffline.tv.data.CatalogDto
import cz.stremiooffline.tv.data.CatalogExtraDto
import cz.stremiooffline.tv.data.MetaDto
import cz.stremiooffline.tv.ui.CatalogRequest
import cz.stremiooffline.tv.ui.FakeTvApi
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class CatalogViewModelTest {

  private val dispatcher = StandardTestDispatcher()

  @Before fun setUp() = Dispatchers.setMain(dispatcher)

  @After fun tearDown() = Dispatchers.resetMain()

  private fun meta(id: String, type: String = "movie") = MetaDto(id = id, type = type, name = id)

  private fun api(vararg pages: List<MetaDto>): FakeTvApi {
    val api = FakeTvApi()
    api.catalogsValue = listOf(CatalogDto(addonKey = "a", addonName = "A", type = "movie", id = "top"))
    api.catalogPages["a"] = pages.toList()
    return api
  }

  @Test
  fun `an empty page stops paging`() = runTest(dispatcher) {
    val api = api(listOf(meta("tt1"), meta("tt2")))
    val viewModel = CatalogViewModel(api)
    viewModel.start()
    advanceUntilIdle()
    assertEquals(2, viewModel.state.items.size)
    assertTrue(viewModel.state.hasMore)

    viewModel.loadMore()
    advanceUntilIdle()

    assertFalse(viewModel.state.hasMore)
    assertEquals(2, viewModel.state.items.size)
  }

  @Test
  fun `a catalogue opened from Home waits for the list and asks only for itself`() = runTest(dispatcher) {
    val api = FakeTvApi()
    api.catalogsValue = listOf(
      CatalogDto(addonKey = "a", addonName = "A", type = "movie", id = "top"),
      CatalogDto(addonKey = "b", addonName = "B", type = "series", id = "popular"),
    )
    api.catalogPages["a"] = listOf(listOf(meta("tt1")))
    api.catalogPages["b"] = listOf(listOf(meta("tt2", type = "series")))
    val viewModel = CatalogViewModel(api)

    viewModel.start()
    viewModel.open(CatalogRef("b", "series", "popular"))
    advanceUntilIdle()

    assertEquals("b", viewModel.state.current?.addonKey)
    assertEquals(listOf(CatalogRequest("b", "series", "popular", 0, null)), api.catalogRequests)
    assertEquals(listOf("tt2"), viewModel.state.items.map { it.id })
  }

  @Test
  fun `a catalogue the list does not know yet is found by reading the list again`() = runTest(dispatcher) {
    val api = api(listOf(meta("tt1")))
    val viewModel = CatalogViewModel(api)
    viewModel.start()
    advanceUntilIdle()
    api.catalogsValue = api.catalogsValue + CatalogDto(addonKey = "b", addonName = "B", type = "series", id = "new")
    api.catalogPages["b"] = listOf(listOf(meta("tt2", type = "series")))

    viewModel.open(CatalogRef("b", "series", "new"))
    advanceUntilIdle()

    assertEquals("b", viewModel.state.current?.addonKey)
    assertEquals(listOf("tt2"), viewModel.state.items.map { it.id })
  }

  @Test
  fun `a catalogue that is not offered says so instead of showing another one`() = runTest(dispatcher) {
    val api = api(listOf(meta("tt1")))
    val fresh = CatalogViewModel(api)
    fresh.start()
    fresh.open(CatalogRef("gone", "movie", "top"))
    advanceUntilIdle()
    assertTrue(fresh.state.error)
    assertTrue(fresh.state.items.isEmpty())

    fresh.retry()
    advanceUntilIdle()
    assertEquals("a", fresh.state.current?.addonKey)
    fresh.open(CatalogRef("gone", "movie", "top"))
    advanceUntilIdle()
    assertTrue(fresh.state.error)
    assertTrue(fresh.state.items.isEmpty())
  }

  @Test
  fun `a catalogue that needs a genre opens from Home on the one its row shows`() = runTest(dispatcher) {
    val api = api(listOf(meta("tt1")))
    api.catalogsValue = listOf(api.catalogsValue.single().copy(
      extra = listOf(CatalogExtraDto(name = "genre", isRequired = true, options = listOf("Drama", "Comedy"))),
    ))
    val viewModel = CatalogViewModel(api)
    viewModel.start()
    advanceUntilIdle()
    viewModel.open(CatalogRef("a", "movie", "top"))
    advanceUntilIdle()

    assertEquals("Drama", viewModel.state.genre)
    assertEquals(listOf("Drama", "Drama"), api.catalogRequests.map { it.genre })
  }

  @Test
  fun `a catalogue that needs a genre opens on its first one without coming from Home`() = runTest(dispatcher) {
    val api = api(listOf(meta("tt1")))
    api.catalogsValue = listOf(api.catalogsValue.single().copy(
      extra = listOf(CatalogExtraDto(name = "genre", isRequired = true, options = listOf("Drama", "Comedy"))),
    ))
    val viewModel = CatalogViewModel(api)

    viewModel.start()
    advanceUntilIdle()

    assertEquals("Drama", viewModel.state.genre)
    assertEquals(listOf("Drama"), api.catalogRequests.map { it.genre })
  }

  @Test
  fun `switching to a catalogue that needs a genre picks its first one`() = runTest(dispatcher) {
    val api = FakeTvApi()
    api.catalogsValue = listOf(
      CatalogDto(addonKey = "a", addonName = "A", type = "movie", id = "top"),
      CatalogDto(
        addonKey = "b",
        addonName = "B",
        type = "movie",
        id = "genre",
        extra = listOf(CatalogExtraDto(name = "genre", isRequired = true, options = listOf("Comedy", "Drama"))),
      ),
    )
    api.catalogPages["a"] = listOf(listOf(meta("tt1")))
    api.catalogPages["b"] = listOf(listOf(meta("tt2")))
    val viewModel = CatalogViewModel(api)
    viewModel.start()
    advanceUntilIdle()

    viewModel.select(1)
    advanceUntilIdle()

    assertEquals("Comedy", viewModel.state.genre)
    assertEquals(listOf(null, "Comedy"), api.catalogRequests.map { it.genre })
  }

  @Test
  fun `a catalogue that needs a named extra is not offered`() = runTest(dispatcher) {
    val api = api(listOf(meta("tt1")))
    val normal = api.catalogsValue.single()
    api.catalogsValue = listOf(
      normal,
      normal.copy(
        id = "studio",
        extra = listOf(CatalogExtraDto(name = "studio", isRequired = true)),
      ),
    )
    val viewModel = CatalogViewModel(api)

    viewModel.start()
    advanceUntilIdle()

    assertEquals(listOf("top"), viewModel.state.catalogs.map { it.id })
    assertEquals(listOf("top"), api.catalogRequests.map { it.id })
  }

  @Test
  fun `a catalogue whose required genre has no choices is not offered`() = runTest(dispatcher) {
    val api = api(listOf(meta("tt1")))
    api.catalogsValue = listOf(api.catalogsValue.single().copy(
      extra = listOf(CatalogExtraDto(name = "genre", isRequired = true)),
    ))
    val viewModel = CatalogViewModel(api)

    viewModel.start()
    advanceUntilIdle()

    assertTrue(viewModel.state.catalogs.isEmpty())
    assertTrue(api.catalogRequests.isEmpty())
  }

  @Test
  fun `a catalogue that needs only a search query is still offered, as the web offers it`() = runTest(dispatcher) {
    val api = api(listOf(meta("tt1")))
    api.catalogsValue = listOf(api.catalogsValue.single().copy(
      id = "search",
      extra = listOf(CatalogExtraDto(name = "search", isRequired = true)),
    ))
    val viewModel = CatalogViewModel(api)

    viewModel.start()
    advanceUntilIdle()

    assertEquals(listOf("search"), viewModel.state.catalogs.map { it.id })
    assertEquals(listOf("search"), api.catalogRequests.map { it.id })
  }

  @Test
  fun `an addon that ignores skip stops paging once nothing new arrives`() = runTest(dispatcher) {
    val api = api(listOf(meta("tt1"), meta("tt2")), listOf(meta("tt1"), meta("tt2")))
    val viewModel = CatalogViewModel(api)
    viewModel.start()
    advanceUntilIdle()

    viewModel.loadMore()
    advanceUntilIdle()

    assertFalse(viewModel.state.hasMore)
    assertEquals(listOf("tt1", "tt2"), viewModel.state.items.map { it.id })
  }

  @Test
  fun `a failed next page says so, keeps the rows and can be asked for again`() = runTest(dispatcher) {
    val api = api(listOf(meta("tt1")), listOf(meta("tt2")))
    val viewModel = CatalogViewModel(api)
    viewModel.start()
    advanceUntilIdle()

    api.failCatalog = true
    viewModel.loadMore()
    advanceUntilIdle()
    assertTrue(viewModel.state.appendFailed)
    assertEquals(listOf("tt1"), viewModel.state.items.map { it.id })

    api.failCatalog = false
    viewModel.loadMore()
    advanceUntilIdle()
    assertFalse(viewModel.state.appendFailed)
    assertEquals(listOf("tt1", "tt2"), viewModel.state.items.map { it.id })
  }
}
