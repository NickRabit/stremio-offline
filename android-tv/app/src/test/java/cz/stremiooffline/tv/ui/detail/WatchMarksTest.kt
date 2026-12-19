package cz.stremiooffline.tv.ui.detail

import cz.stremiooffline.tv.data.WatchedEpisodeDto
import cz.stremiooffline.tv.data.MarkEpisodeDto
import cz.stremiooffline.tv.data.VideoDto
import cz.stremiooffline.tv.data.WatchedPointDto
import cz.stremiooffline.tv.data.WatchedTitleDto
import cz.stremiooffline.tv.ui.FakeTvApi
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class WatchMarksTest {

  private fun series(
    floor: WatchedPointDto? = null,
    episodes: List<WatchedEpisodeDto> = emptyList(),
  ) = WatchedTitleDto(
    enabled = true,
    type = "series",
    id = "tt1",
    floor = floor,
    episodes = episodes,
  )

  @Test
  fun `a listed episode wins over the floor`() {
    val answer = series(
      floor = WatchedPointDto(season = 1, episode = 3),
      episodes = listOf(
        WatchedEpisodeDto(season = 1, episode = 1, watched = true),
        WatchedEpisodeDto(season = 1, episode = 2, watched = false),
      ),
    )

    assertTrue(episodeWatched(answer, 1, 1))
    assertFalse(episodeWatched(answer, 1, 2))
    assertTrue(episodeWatched(answer, 1, 3))
  }

  @Test
  fun `the floor covers regular episodes in season and episode order`() {
    val answer = series(floor = WatchedPointDto(season = 2, episode = 2))

    assertTrue(episodeWatched(answer, 1, 99))
    assertTrue(episodeWatched(answer, 2, 2))
    assertFalse(episodeWatched(answer, 2, 3))
    assertFalse(episodeWatched(answer, 3, 1))
  }

  @Test
  fun `specials sort after regular seasons and only a special floor covers them`() {
    val regularFloor = series(floor = WatchedPointDto(season = 5, episode = 5))
    val specialFloor = series(floor = WatchedPointDto(season = 0, episode = 2))

    assertFalse(episodeWatched(regularFloor, 0, 1))
    assertTrue(episodeWatched(specialFloor, 0, 1))
    assertTrue(episodeWatched(specialFloor, 0, 2))
    assertFalse(episodeWatched(specialFloor, 0, 3))
    assertFalse(episodeWatched(specialFloor, 1, 1))
  }

  @Test
  fun `a film is watched only when the enabled movie answer says so`() {
    assertTrue(filmWatched(WatchedTitleDto(enabled = true, type = "movie", watched = true)))
    assertFalse(filmWatched(WatchedTitleDto(enabled = true, type = "movie", watched = false)))
    assertFalse(filmWatched(WatchedTitleDto(enabled = false, type = "movie", watched = true)))
    assertFalse(filmWatched(WatchedTitleDto(enabled = true, type = "series", watched = true)))
  }

  @Test
  fun `a local title is eligible and sends its numbered episodes`() = runTest {
    val episodes = listOf(MarkEpisodeDto(season = 1, episode = 1), MarkEpisodeDto(season = 1, episode = 2))
    val api = FakeTvApi().apply {
      watchedAnswers["series:local:Shows/Dark"] = WatchedTitleDto(enabled = true, type = "series")
    }
    val marks = WatchMarks(api, "series", "local:Shows/Dark", this, episodes)

    marks.reload()
    advanceUntilIdle()

    assertTrue(marks.active)
    assertTrue(marks.mark("season", 1, null, true))
    assertEquals(episodes, api.markWatchedCalls.single().episodes)
  }

  @Test
  fun `a mark the server took counts, a refused one does not`() = runTest {
    val api = FakeTvApi().apply {
      watchedAnswers["series:tt1"] = WatchedTitleDto(enabled = true, type = "series")
    }
    val marks = WatchMarks(api, "series", "tt1", this)
    marks.reload()
    advanceUntilIdle()

    // The title's status is derived from marks and reads again whenever this count moves.
    assertTrue(marks.mark("episode", 1, 1, true))
    assertEquals(1, marks.marked)
    api.markWatchedFailure = cz.stremiooffline.tv.data.ApiError(cz.stremiooffline.tv.data.ApiFailure.Generic)
    assertTrue(!marks.mark("episode", 1, 2, true))
    assertEquals(1, marks.marked)
  }

  @Test
  fun `a catalogue title never sends local episodes`() = runTest {
    val api = FakeTvApi().apply {
      watchedAnswers["series:tt1"] = WatchedTitleDto(enabled = true, type = "series")
    }
    val marks = WatchMarks(
      api,
      "series",
      "tt1",
      this,
      listOf(MarkEpisodeDto(season = 1, episode = 1)),
    )

    marks.reload()
    advanceUntilIdle()

    assertTrue(marks.mark("episode", 1, 1, true))
    assertNull(api.markWatchedCalls.single().episodes)
  }

  @Test
  fun `a bound library film never sends an episode list`() = runTest {
    val api = FakeTvApi().apply {
      watchedAnswers["movie:local:Films/Heat.mkv"] = WatchedTitleDto(enabled = true, type = "movie")
    }
    val marks = WatchMarks(api, "movie", "local:Films/Heat.mkv", this, emptyList())

    marks.reload()
    advanceUntilIdle()

    assertTrue(marks.mark("title", null, null, true))
    assertNull(api.markWatchedCalls.single().episodes)
  }

  @Test
  fun `numbered episodes keep specials and drop unnumbered files`() {
    val videos = listOf(
      VideoDto(id = "a", season = 0, episode = 1),
      VideoDto(id = "b", season = 1, episode = 1),
      VideoDto(id = "c", season = null, episode = null),
      VideoDto(id = "d", season = 1, episode = 1),
    )
    assertEquals(
      listOf(MarkEpisodeDto(season = 0, episode = 1), MarkEpisodeDto(season = 1, episode = 1)),
      numberedWatchEpisodes(videos),
    )
  }
}
