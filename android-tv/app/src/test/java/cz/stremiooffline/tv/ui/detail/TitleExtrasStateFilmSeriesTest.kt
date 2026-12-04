package cz.stremiooffline.tv.ui.detail

import cz.stremiooffline.tv.data.ApiError
import cz.stremiooffline.tv.data.ApiFailure
import cz.stremiooffline.tv.data.FilmSeriesDto
import cz.stremiooffline.tv.data.FilmSeriesPartDto
import cz.stremiooffline.tv.data.FilmSeriesResponseDto
import cz.stremiooffline.tv.data.TitleExtrasDto
import cz.stremiooffline.tv.data.TitlePersonDto
import cz.stremiooffline.tv.ui.FakeTvApi
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TitleExtrasStateFilmSeriesTest {

  @Test
  fun `a series failure leaves the extras answer and loading untouched`() = runTest {
    val extras = TitleExtrasDto(people = listOf(TitlePersonDto(name = "Tom Hanks", role = "cast")))
    val api = FakeTvApi().apply {
      titleExtrasValue = extras
      filmSeriesFailure = ApiError(ApiFailure.Generic)
    }
    val state = TitleExtrasState()

    state.load(api, "movie", "tt1", "en")

    assertEquals(extras, state.extras)
    assertFalse(state.loading)
    assertNull(state.filmSeries)
    assertEquals(Triple("movie", "tt1", "en"), api.filmSeriesRequests.single())
  }

  @Test
  fun `a stale series answer for a previous title is dropped`() = runTest {
    val gate = CompletableDeferred<Unit>()
    val api = FakeTvApi().apply {
      titleExtrasValue = TitleExtrasDto(people = listOf(TitlePersonDto(name = "Tom Hanks", role = "cast")))
      filmSeriesGates["movie:tt1"] = gate
      filmSeriesAnswer = { _, id, _ ->
        FilmSeriesResponseDto(
          FilmSeriesDto(
            tmdbId = if (id == "tt1") 1 else 2,
            name = id,
            parts = listOf(FilmSeriesPartDto(tmdbId = 1, id = id, name = id, released = true)),
          ),
        )
      }
    }
    val state = TitleExtrasState()
    val previous = launch { state.load(api, "movie", "tt1", "en") }
    runCurrent()
    assertTrue(api.filmSeriesRequests.contains(Triple("movie", "tt1", "en")))

    state.load(api, "movie", "tt2", "en")
    assertEquals("tt2", state.filmSeries?.name)

    gate.complete(Unit)
    previous.join()
    assertEquals("tt2", state.filmSeries?.name)
  }

  @Test
  fun `a series type never asks for a film series`() = runTest {
    val api = FakeTvApi()
    val state = TitleExtrasState()

    state.load(api, "series", "tt1", "en")

    assertEquals(Triple("series", "tt1", "en"), api.titleExtrasRequests.single())
    assertTrue(api.filmSeriesRequests.isEmpty())
  }
}
