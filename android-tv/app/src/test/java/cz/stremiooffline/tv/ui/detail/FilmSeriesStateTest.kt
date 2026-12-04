package cz.stremiooffline.tv.ui.detail

import cz.stremiooffline.tv.R
import cz.stremiooffline.tv.data.FilmSeriesPartDto
import org.junit.Assert.assertEquals
import org.junit.Test

class FilmSeriesStateTest {

  @Test
  fun `unreleased wins over every availability state`() {
    val line = filmSeriesStateLine(
      FilmSeriesPartDto(
        released = false,
        available = listOf("local", "jellyfin", "emby"),
        availabilityUnknown = true,
        watched = true,
      ),
    )

    assertEquals(listOf(R.string.film_series_unreleased), line.labels)
    assertEquals(true, line.watched)
  }

  @Test
  fun `unknown availability wins over a nonempty playable list`() {
    val line = filmSeriesStateLine(
      FilmSeriesPartDto(
        released = true,
        available = listOf("local"),
        availabilityUnknown = true,
      ),
    )

    assertEquals(listOf(R.string.film_series_unknown), line.labels)
    assertEquals(false, line.watched)
  }

  @Test
  fun `available labels keep the local jellyfin and emby order`() {
    val line = filmSeriesStateLine(
      FilmSeriesPartDto(
        released = true,
        available = listOf("emby", "jellyfin", "local"),
      ),
    )

    assertEquals(
      listOf(
        R.string.film_series_local,
        R.string.film_series_jellyfin,
        R.string.film_series_emby,
      ),
      line.labels,
    )
  }

  @Test
  fun `watched is independent from every availability line`() {
    val states = listOf(
      FilmSeriesPartDto(released = false) to R.string.film_series_unreleased,
      FilmSeriesPartDto(released = true, availabilityUnknown = true) to R.string.film_series_unknown,
      FilmSeriesPartDto(released = true, available = listOf("local", "jellyfin")) to R.string.film_series_local,
      FilmSeriesPartDto(released = true, available = listOf("emby")) to R.string.film_series_emby,
      FilmSeriesPartDto(released = true) to R.string.film_series_missing,
    )

    states.forEach { (part, firstLabel) ->
      val line = filmSeriesStateLine(part.copy(watched = true))
      assertEquals(firstLabel, line.labels.first())
      assertEquals(true, line.watched)
    }
  }
}
