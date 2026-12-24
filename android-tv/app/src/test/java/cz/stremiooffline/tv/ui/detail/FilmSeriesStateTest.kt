package cz.stremiooffline.tv.ui.detail

import cz.stremiooffline.tv.R
import cz.stremiooffline.tv.data.FilmSeriesPartDto
import org.junit.Assert.assertEquals
import org.junit.Test

class FilmSeriesStateTest {

  @Test
  fun `unreleased wins over unknown and missing availability`() {
    val line = filmSeriesStateLine(
      FilmSeriesPartDto(
        released = false,
        availabilityUnknown = true,
        watched = true,
      ),
    )

    assertEquals(listOf(R.string.film_series_unreleased), line.labels)
    assertEquals(true, line.watched)
  }

  @Test
  fun `a confirmed local copy shows even when a media server could not be asked`() {
    val line = filmSeriesStateLine(
      FilmSeriesPartDto(
        released = true,
        available = listOf("local"),
        availabilityUnknown = true,
      ),
    )

    assertEquals(listOf(R.string.film_series_local), line.labels)
    assertEquals(false, line.watched)
  }

  @Test
  fun `unknown availability shows only when no source was confirmed`() {
    val line = filmSeriesStateLine(FilmSeriesPartDto(released = true, availabilityUnknown = true))

    assertEquals(listOf(R.string.film_series_unknown), line.labels)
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
  fun `plex keeps its own label`() {
    val line = filmSeriesStateLine(
      FilmSeriesPartDto(
        released = true,
        available = listOf("plex", "emby", "local"),
      ),
    )

    assertEquals(
      listOf(
        R.string.film_series_local,
        R.string.film_series_emby,
        R.string.film_series_plex,
      ),
      line.labels,
    )
  }

  @Test
  fun `an unknown provider is one remote label`() {
    val line = filmSeriesStateLine(
      FilmSeriesPartDto(
        released = true,
        available = listOf("kodi"),
      ),
    )

    assertEquals(listOf(R.string.film_series_remote), line.labels)
  }

  @Test
  fun `a film on its way says so instead of missing`() {
    fun labels(part: FilmSeriesPartDto) = filmSeriesStateLine(part).labels

    assertEquals(listOf(R.string.film_series_queued), labels(FilmSeriesPartDto(released = true, download = "queued")))
    assertEquals(listOf(R.string.film_series_downloading), labels(FilmSeriesPartDto(released = true, download = "downloading")))
    assertEquals(
      listOf(R.string.film_series_queued),
      labels(FilmSeriesPartDto(released = true, available = listOf("local"), download = "queued")),
    )
  }

  @Test
  fun `a part without an id says it cannot be opened`() {
    assertEquals(true, filmSeriesStateLine(FilmSeriesPartDto(released = true)).noId)
    assertEquals(false, filmSeriesStateLine(FilmSeriesPartDto(id = "tt2", released = true)).noId)
    assertEquals(false, filmSeriesStateLine(FilmSeriesPartDto(released = true, current = true)).noId)
    // A lookup that failed is not a film without an id.
    assertEquals(false, filmSeriesStateLine(FilmSeriesPartDto(released = true, availabilityUnknown = true)).noId)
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
