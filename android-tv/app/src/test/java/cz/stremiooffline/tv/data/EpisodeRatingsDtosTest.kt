package cz.stremiooffline.tv.data

import kotlinx.serialization.decodeFromString
import org.junit.Assert.assertEquals
import org.junit.Test

class EpisodeRatingsDtosTest {

  @Test
  fun `title extras decode season posters and default omitted season fields`() {
    val extras = ApiJson.decodeFromString<TitleExtrasDto>(
      """{"seasons":[{"season":2,"poster":"/api/poster","episodes":10},{}]}""",
    )

    assertEquals(2, extras.seasons.size)
    assertEquals(TitleSeasonDto(2, "/api/poster", 10), extras.seasons[0])
    assertEquals(TitleSeasonDto(), extras.seasons[1])
    assertEquals(emptyList<TitleSeasonDto>(), ApiJson.decodeFromString<TitleExtrasDto>("{}").seasons)
  }

  @Test
  fun `season ratings decode every row and default missing fields`() {
    val ratings = ApiJson.decodeFromString<SeasonRatingsDto>(
      """{"episodes":[{"episode":3,"airDate":"2026-01-03","tmdbEpisodeId":33,"rating":8.5,"votes":42},""" +
        """{}],"seasonAirDates":[{"episode":1,"airDate":"2026-01-01"}],"episodeNumbers":[1,3]}""",
    )

    assertEquals(SeasonRatingEpisodeDto(3, "2026-01-03", 33, 8.5, 42), ratings.episodes[0])
    assertEquals(SeasonRatingEpisodeDto(), ratings.episodes[1])
    assertEquals(SeasonAirDateDto(1, "2026-01-01"), ratings.seasonAirDates.single())
    assertEquals(listOf(1, 3), ratings.episodeNumbers)

    val empty = ApiJson.decodeFromString<SeasonRatingsDto>("{}")
    assertEquals(emptyList<SeasonRatingEpisodeDto>(), empty.episodes)
    assertEquals(emptyList<SeasonAirDateDto>(), empty.seasonAirDates)
    assertEquals(emptyList<Int>(), empty.episodeNumbers)
  }
}
