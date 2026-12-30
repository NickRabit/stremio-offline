package cz.stremiooffline.tv.ui.home

import cz.stremiooffline.tv.data.HomeCard
import cz.stremiooffline.tv.data.HomeCardsJson
import cz.stremiooffline.tv.data.HomeOrderEntry
import cz.stremiooffline.tv.data.HomeResponseDto
import cz.stremiooffline.tv.data.HomeRowDto
import cz.stremiooffline.tv.ui.FakeTvApi
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import kotlinx.serialization.json.JsonObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/** The rows the server names are drawn in its order; the ones it cannot answer are skipped. */
@OptIn(ExperimentalCoroutinesApi::class)
class HomeOrderTest {

  private val dispatcher = StandardTestDispatcher()

  @Before fun setUp() = Dispatchers.setMain(dispatcher)

  @After fun tearDown() = Dispatchers.resetMain()

  private fun row(vararg cards: HomeCard): HomeRowDto = HomeRowDto(
    items = cards.map { HomeCardsJson.encodeToJsonElement(HomeCard.serializer(), it) as JsonObject },
  )

  private fun resumeFile(key: String) = HomeCard.ResumeFile(key = key, title = key, path = "browse/$key", progress = null)

  @Test
  fun `rows are drawn in the server's order, without confirm, and unanswered ones are skipped`() = runTest(dispatcher) {
    val order = listOf(
      HomeOrderEntry("resume"),
      HomeOrderEntry("favorites"),
      HomeOrderEntry("tonight"),
      HomeOrderEntry("catalog:addon:movie:top", "Addon · Top"),
      HomeOrderEntry("episodes"),
      HomeOrderEntry("completed"),
      HomeOrderEntry("recent"),
      HomeOrderEntry("confirm"),
    )
    val builtin = listOf("resume", "favorites", "tonight", "episodes", "completed", "recent")
    val api = FakeTvApi()
    api.homeHandler = { rows ->
      if (rows.isEmpty()) HomeResponseDto(order = order)
      else HomeResponseDto(
        order = order,
        rows = buildMap {
          // `recent` is named by the order but the server does not answer it.
          put("favorites", row(resumeFile("favorite")))
          put("episodes", row(resumeFile("episode")))
          put("completed", row(resumeFile("completed")))
        },
      )
    }

    val viewModel = HomeViewModel(api)
    viewModel.start()
    advanceUntilIdle()

    assertEquals(emptyList<String>(), api.homeRequests[0])
    assertEquals(builtin, api.homeRequests[1])
    // The first catalogue rows are asked with the built-ins, so by now the addon has answered.
    assertEquals(listOf("catalog:addon:movie:top"), api.homeRequests[2])
    assertEquals(
      listOf("resume", "favorites", "tonight", "catalog:addon:movie:top", "episodes", "completed", "recent"),
      viewModel.state.rows.map { it.id },
    )
    assertEquals(
      // The catalogue row answered empty, so it is hidden like any other complete empty row.
      listOf("favorites", "episodes", "completed"),
      drawnRowIds(viewModel.state.rows),
    )
  }

  @Test
  fun `an id the client has never seen is requested and drawn`() = runTest(dispatcher) {
    val order = listOf(HomeOrderEntry("resume"), HomeOrderEntry("brandNew"))
    val api = FakeTvApi()
    api.homeHandler = { rows ->
      if (rows.isEmpty()) HomeResponseDto(order = order)
      else HomeResponseDto(order = order, rows = mapOf("brandNew" to row(resumeFile("new"))))
    }

    val viewModel = HomeViewModel(api)
    viewModel.start()
    advanceUntilIdle()

    assertEquals(listOf("resume", "brandNew"), api.homeRequests[1])
    assertEquals(listOf("brandNew"), drawnRowIds(viewModel.state.rows))
  }

  @Test
  fun `only an ok, empty and complete row is hidden`() = runTest(dispatcher) {
    val order = listOf(
      HomeOrderEntry("resume"),
      HomeOrderEntry("favorites"),
      HomeOrderEntry("tonight"),
      HomeOrderEntry("episodes"),
    )
    val api = FakeTvApi()
    api.homeHandler = { rows ->
      if (rows.isEmpty()) {
        HomeResponseDto(order = order)
      } else {
        HomeResponseDto(
          order = order,
          rows = mapOf(
            "resume" to HomeRowDto(items = emptyList()),
            "favorites" to HomeRowDto(items = emptyList(), partial = true),
            "tonight" to HomeRowDto(status = "error", items = emptyList()),
            "episodes" to row(resumeFile("e")),
          ),
        )
      }
    }

    val viewModel = HomeViewModel(api)
    viewModel.start()
    advanceUntilIdle()

    assertEquals(listOf("favorites", "tonight", "episodes"), drawnRowIds(viewModel.state.rows))
  }

  @Test
  fun `an older answer cannot overwrite a newer one`() = runTest(dispatcher) {
    val order = listOf(HomeOrderEntry("resume"))
    val gate = CompletableDeferred<Unit>()
    var resumeCalls = 0
    val api = object : FakeTvApi() {
      override suspend fun home(rows: List<String>): HomeResponseDto {
        homeRequests += rows
        if (rows != listOf("resume")) return HomeResponseDto(order = order)
        resumeCalls += 1
        val item = when (resumeCalls) {
          2 -> {
            gate.await()
            "old"
          }
          3 -> "new"
          else -> "first"
        }
        return HomeResponseDto(order = order, rows = mapOf("resume" to row(resumeFile(item))))
      }
    }

    val viewModel = HomeViewModel(api)
    viewModel.start()
    advanceUntilIdle()

    viewModel.retry("resume")
    advanceUntilIdle()
    viewModel.retry("resume")
    advanceUntilIdle()

    val keys = { (viewModel.state.rows.first { it.id == "resume" }.content as RowContent.Cards).items.map { it.key } }
    assertEquals(listOf("new"), keys())

    // The slow, superseded answer still lands in the view model: it must not replace the newer one.
    gate.complete(Unit)
    advanceUntilIdle()
    assertEquals(listOf("new"), keys())
  }

  @Test
  fun `a catalogue row revealed while another reveal is in flight is still requested`() = runTest(dispatcher) {
    // Two rows ahead of the pair the reveal drives: the start asks those and leaves these alone.
    val order = listOf(
      HomeOrderEntry("resume"),
      HomeOrderEntry("catalog:w1"),
      HomeOrderEntry("catalog:w2"),
      HomeOrderEntry("catalog:a"),
      HomeOrderEntry("catalog:b"),
    )
    val gate = CompletableDeferred<Unit>()
    val api = object : FakeTvApi() {
      override suspend fun home(rows: List<String>): HomeResponseDto {
        homeRequests += rows
        if (rows == listOf("catalog:a")) gate.await()
        return HomeResponseDto(
          order = order,
          rows = mapOf(
            "resume" to row(resumeFile("r")),
            "catalog:a" to row(resumeFile("a")),
            "catalog:b" to row(resumeFile("b")),
          ),
        )
      }
    }

    val viewModel = HomeViewModel(api)
    viewModel.start()
    advanceUntilIdle()

    viewModel.reveal("catalog:a")
    advanceUntilIdle()
    viewModel.reveal("catalog:b")
    advanceUntilIdle()
    gate.complete(Unit)
    advanceUntilIdle()

    assertTrue(api.homeRequests.contains(listOf("catalog:b")))
    val content = viewModel.state.rows.first { it.id == "catalog:b" }.content
    assertEquals(listOf("b"), (content as RowContent.Cards).items.map { it.key })
  }

  @Test
  fun `a list row uses the order title and is requested with built-ins`() = runTest(dispatcher) {
    val order = listOf(HomeOrderEntry("resume"), HomeOrderEntry("list:l1", "Family films"))
    val api = FakeTvApi()
    api.homeHandler = { rows ->
      if (rows.isEmpty()) {
        HomeResponseDto(order = order)
      } else {
        HomeResponseDto(
          order = order,
          rows = mapOf(
            "resume" to row(resumeFile("resume")),
            "list:l1" to row(
              HomeCard.ListTitle(key = "list:l1:movie:tt1", id = "tt1", name = "Heat", title = "Heat"),
            ),
          ),
        )
      }
    }

    val viewModel = HomeViewModel(api)
    viewModel.start()
    advanceUntilIdle()

    assertEquals(listOf("resume", "list:l1"), api.homeRequests[1])
    assertEquals(2, api.homeRequests.size)
    val list = viewModel.state.rows.first { it.id == "list:l1" }
    assertEquals("Family films", list.title)
    assertEquals(false, list.catalog)
    assertEquals(listOf("list:l1:movie:tt1"), (list.content as RowContent.Cards).items.map { it.key })
  }

  @Test
  fun `because is asked separately without holding the built-in rows`() = runTest(dispatcher) {
    val order = listOf(HomeOrderEntry("resume"), HomeOrderEntry("because"))
    val becauseGate = CompletableDeferred<Unit>()
    val api = FakeTvApi().apply {
      homeHandler = { rows ->
        HomeResponseDto(
          order = order,
          rows = when (rows) {
            emptyList<String>() -> emptyMap()
            listOf("because") -> mapOf(
              "because" to HomeRowDto(
                title = "Dune",
                items = listOf(
                  HomeCardsJson.encodeToJsonElement(
                    HomeCard.serializer(),
                    HomeCard.ListTitle(key = "movie:tt1", type = "movie", id = "tt1", name = "Heat", title = "Heat"),
                  ) as JsonObject,
                ),
              ),
            )
            else -> mapOf("resume" to row(resumeFile("resume")))
          },
        )
      }
      homeGates[listOf("because")] = becauseGate
    }

    val viewModel = HomeViewModel(api)
    viewModel.start()
    advanceUntilIdle()

    val firstBuiltin = api.homeRequests.first { it.isNotEmpty() && it != listOf("because") }
    assertFalse("because" in firstBuiltin)
    assertEquals(listOf("because"), api.homeRequests.single { it == listOf("because") })
    assertFalse(viewModel.state.loading)
    assertTrue(viewModel.state.rows.first { it.id == "resume" }.content is RowContent.Cards)
    val pendingBecause = viewModel.state.rows.first { it.id == "because" }
    assertFalse(drawnContent(pendingBecause))

    becauseGate.complete(Unit)
    advanceUntilIdle()

    val because = viewModel.state.rows.first { it.id == "because" }.content as RowContent.Cards
    assertEquals("Dune", because.rowTitle)
    assertEquals(listOf("movie:tt1"), because.items.map { it.key })
  }

  @Test
  fun `a catalogue row reached before the built-in rows land is asked once`() = runTest(dispatcher) {
    val gate = CompletableDeferred<Unit>()
    val order = listOf(HomeOrderEntry("resume"), HomeOrderEntry("catalog:c1"), HomeOrderEntry("catalog:c2"))
    val api = FakeTvApi().apply {
      homeHandler = { rows -> HomeResponseDto(order = order, rows = rows.associateWith { row(resumeFile(it)) }) }
      homeGates[listOf("resume")] = gate
    }
    val viewModel = HomeViewModel(api)
    viewModel.start()
    advanceUntilIdle()
    viewModel.reveal("catalog:c1")
    advanceUntilIdle()

    gate.complete(Unit)
    advanceUntilIdle()

    assertEquals(1, api.homeRequests.count { "catalog:c1" in it })
    assertEquals(1, api.homeRequests.count { "catalog:c2" in it })
    assertTrue(viewModel.state.rows.all { it.content is RowContent.Cards })
  }
}
