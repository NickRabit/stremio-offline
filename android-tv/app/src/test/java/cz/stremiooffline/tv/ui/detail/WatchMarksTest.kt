package cz.stremiooffline.tv.ui.detail

import cz.stremiooffline.tv.data.WatchedEpisodeDto
import cz.stremiooffline.tv.data.WatchedPointDto
import cz.stremiooffline.tv.data.WatchedTitleDto
import org.junit.Assert.assertFalse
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
}
