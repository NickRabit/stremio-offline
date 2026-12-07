package cz.stremiooffline.tv.ui.detail

import cz.stremiooffline.tv.data.SeasonAirDateDto
import cz.stremiooffline.tv.data.SeasonRatingEpisodeDto
import cz.stremiooffline.tv.data.SeasonRatingsDto
import java.util.Locale
import org.junit.Assert.assertEquals
import org.junit.Test

class EpisodeRatingsTest {

  private fun rating(
    episode: Int,
    airDate: String?,
    tmdbEpisodeId: Long,
    value: Double,
    votes: Int = 100,
  ) = SeasonRatingEpisodeDto(episode, airDate, tmdbEpisodeId, value, votes)

  private fun answer(
    episodes: List<SeasonRatingEpisodeDto>,
    seasonAirDates: List<SeasonAirDateDto>,
    episodeNumbers: List<Int>,
  ) = SeasonRatingsDto(episodes, seasonAirDates, episodeNumbers)

  private fun seasonAirDate(episode: Int, airDate: String) = SeasonAirDateDto(episode, airDate)

  private fun candidate(key: String, episode: Int, released: String?, tmdbEpisodeId: Long? = null) =
    RatingCandidate(key, episode, released, tmdbEpisodeId)

  @Test
  fun `confirms a unique date within two days and keeps the one-decimal rating`() {
    val result = matchSeasonRatings(
      listOf(candidate("first", 1, "2026-01-12")),
      answer(
        listOf(rating(1, "2026-01-10", 101, 8.4, 321)),
        listOf(seasonAirDate(1, "2026-01-10"), seasonAirDate(2, "2026-02-20")),
        listOf(1, 2),
      ),
    )

    assertEquals(mapOf("first" to EpisodeRating(8.4, 321)), result)
  }

  @Test
  fun `drops a pairing whose dates differ by three days`() {
    val result = matchSeasonRatings(
      listOf(
        candidate("one", 1, "2026-01-01"),
        candidate("two", 2, "2026-01-05"),
        candidate("three", 3, "2026-01-10"),
      ),
      answer(
        listOf(
          rating(1, "2026-01-01", 101, 8.1),
          rating(2, "2026-01-06", 102, 8.2),
          rating(3, "2026-01-13", 103, 8.3),
        ),
        listOf(
          seasonAirDate(1, "2026-01-01"),
          seasonAirDate(2, "2026-01-06"),
          seasonAirDate(3, "2026-01-13"),
        ),
        listOf(1, 2, 3, 4),
      ),
    )

    assertEquals(listOf("one", "two"), result.keys.toList())
  }

  @Test
  fun `drops an episode with a missing date on either side when there is no id`() {
    val result = matchSeasonRatings(
      listOf(
        candidate("missing tmdb date", 1, "2026-01-01"),
        candidate("missing addon date", 2, null),
        candidate("three", 3, "2026-01-10"),
        candidate("four", 4, "2026-01-15"),
      ),
      answer(
        listOf(
          rating(1, null, 101, 7.1),
          rating(2, "2026-01-05", 102, 7.2),
          rating(3, "2026-01-10", 103, 7.3),
          rating(4, "2026-01-15", 104, 7.4),
        ),
        listOf(
          seasonAirDate(2, "2026-01-05"),
          seasonAirDate(3, "2026-01-10"),
          seasonAirDate(4, "2026-01-15"),
        ),
        listOf(1, 2, 3, 4, 5),
      ),
    )

    assertEquals(listOf("three", "four"), result.keys.toList())
  }

  @Test
  fun `requires an episode id for same-day episodes and rejects a conflicting id`() {
    val episodes = listOf(
      rating(1, "2026-01-01", 101, 8.1),
      rating(2, "2026-01-01", 102, 8.2),
    )
    val seasonAirDates = listOf(seasonAirDate(1, "2026-01-01"), seasonAirDate(2, "2026-01-01"))
    val season = answer(episodes, seasonAirDates, listOf(1, 2, 3))

    assertEquals(
      emptyMap<String, EpisodeRating>(),
      matchSeasonRatings(
        listOf(candidate("one", 1, "2026-01-01"), candidate("two", 2, "2026-01-01")),
        season,
      ),
    )
    assertEquals(
      mapOf(
        "one" to EpisodeRating(8.1, 100),
        "two" to EpisodeRating(8.2, 100),
      ),
      matchSeasonRatings(
        listOf(
          candidate("one", 1, "2026-01-01", 101),
          candidate("two", 2, "2026-01-01", 102),
        ),
        season,
      ),
    )
    assertEquals(
      emptyMap<String, EpisodeRating>(),
      matchSeasonRatings(
        listOf(candidate("one", 1, "2026-01-01", 999), candidate("two", 2, "2026-01-01")),
        season,
      ),
    )
  }

  @Test
  fun `confirms a whole season by shape and falls back when the counts differ`() {
    val eight = (1..8).toList()
    val whole = answer(
      eight.map { episode -> rating(episode, "2026-01-01", 100L + episode, 8 + episode / 10.0) },
      eight.map { episode -> seasonAirDate(episode, "2026-01-01") },
      eight,
    )
    val candidates = eight.map { episode -> candidate("episode-$episode", episode, "2026-01-01") }

    assertEquals(8, matchSeasonRatings(candidates, whole).size)
    assertEquals(
      emptyMap<String, EpisodeRating>(),
      matchSeasonRatings(candidates + candidate("episode-9", 9, "2026-01-01"), whole),
    )
  }

  @Test
  fun `does not treat equal episode numbers as a whole season when one dated pair is five days apart`() {
    val episodes = listOf(1, 2, 3, 4)
    val season = answer(
      episodes.map { episode ->
        rating(episode, if (episode == 4) "2026-01-06" else "2026-01-01", 100L + episode, 8 + episode / 10.0)
      },
      episodes.map { episode -> seasonAirDate(episode, if (episode == 4) "2026-01-06" else "2026-01-01") },
      episodes,
    )

    assertEquals(
      emptyMap<String, EpisodeRating>(),
      matchSeasonRatings(
        episodes.map { episode -> candidate("episode-$episode", episode, "2026-01-01") },
        season,
      ),
    )
  }

  @Test
  fun `drops only the episode shifted by five days when the rest are weekly`() {
    val episodes = listOf(1, 2, 3, 4)
    val dates = listOf("2026-01-01", "2026-01-08", "2026-01-15", "2026-01-22")
    val tmdbDates = listOf("2026-01-01", "2026-01-08", "2026-01-15", "2026-01-27")
    val result = matchSeasonRatings(
      episodes.map { episode -> candidate("episode-$episode", episode, dates[episode - 1]) },
      answer(
        episodes.map { episode -> rating(episode, tmdbDates[episode - 1], 100L + episode, 8 + episode / 10.0) },
        episodes.map { episode -> seasonAirDate(episode, tmdbDates[episode - 1]) },
        episodes,
      ),
    )

    assertEquals(listOf("episode-1", "episode-2", "episode-3"), result.keys.toList())
  }

  @Test
  fun `hides the whole season when more than half of the number matches fail`() {
    val season = answer(
      listOf(
        rating(1, "2026-01-01", 11, 8.1),
        rating(2, "2026-01-01", 21, 8.2),
        rating(3, "2026-01-01", 31, 8.3),
      ),
      (1..3).map { episode -> seasonAirDate(episode, "2026-01-01") },
      listOf(1, 2, 3),
    )

    assertEquals(
      emptyMap<String, EpisodeRating>(),
      matchSeasonRatings(
        listOf(
          candidate("one", 1, "2026-01-01", 11),
          candidate("two", 2, "2026-01-01", 22),
          candidate("three", 3, "2026-01-01", 33),
        ),
        season,
      ),
    )
  }

  @Test
  fun `matches a season 0 special by its unique date`() {
    val result = matchSeasonRatings(
      listOf(candidate("special", 1, "2026-01-01")),
      answer(
        listOf(rating(1, "2026-01-01", 101, 9.1)),
        listOf(seasonAirDate(1, "2026-01-01"), seasonAirDate(2, "2026-01-10")),
        listOf(1, 2),
      ),
    )

    assertEquals(EpisodeRating(9.1, 100), result["special"])
  }

  @Test
  fun `reads only the calendar date from an ISO release timestamp`() {
    val result = matchSeasonRatings(
      listOf(candidate("iso", 1, "2008-03-10T05:00:00.000Z")),
      answer(
        listOf(rating(1, "2008-03-10", 101, 8.7)),
        listOf(seasonAirDate(1, "2008-03-10"), seasonAirDate(2, "2008-03-20")),
        listOf(1, 2),
      ),
    )

    assertEquals(EpisodeRating(8.7, 100), result["iso"])
  }

  @Test
  fun `rating text uses the locale decimal separator`() {
    assertEquals("8,5", ratingText(8.5, Locale.forLanguageTag("cs")))
    assertEquals("8.5", ratingText(8.5, Locale.forLanguageTag("en")))
  }
}
