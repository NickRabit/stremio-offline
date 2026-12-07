package cz.stremiooffline.tv.ui.detail

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.tv.material3.Text
import cz.stremiooffline.tv.data.SeasonRatingEpisodeDto
import cz.stremiooffline.tv.data.SeasonRatingsDto
import cz.stremiooffline.tv.data.VideoDto
import cz.stremiooffline.tv.ui.FakeTvApi
import kotlinx.coroutines.CompletableDeferred
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class SeasonRatingsStateTest {

  @get:Rule val compose = createComposeRule()

  @Test
  fun `a held new season never reuses the previous season rating`() {
    val api = FakeTvApi()
    val heldSecondSeason = CompletableDeferred<Unit>()
    api.seasonRatingsValues["stale-series:1"] = SeasonRatingsDto(
      episodes = listOf(SeasonRatingEpisodeDto(episode = 1, rating = 8.5, votes = 100)),
      episodeNumbers = listOf(1),
    )
    api.seasonRatingsValues["stale-series:2"] = SeasonRatingsDto()
    api.seasonRatingsGates["stale-series:2"] = heldSecondSeason
    val videos = listOf(
      VideoDto(id = "s1e1", title = "First season", season = 1, episode = 1),
      VideoDto(id = "s2e1", title = "Second season", season = 2, episode = 1),
    )
    var season by mutableIntStateOf(1)
    val observed = mutableListOf<Pair<Int, Double?>>()

    compose.setContent {
      val ratings = rememberEpisodeRatings(api, "stale-series", season, videos, enabled = true)
      SideEffect { observed += season to ratings.values.firstOrNull()?.rating }
      Column {
        SeriesRows(
          videos = videos,
          season = season,
          onSeason = { season = it },
          resumeEpisode = null,
          focusVideo = null,
          seriesPosition = 0.0,
          seriesDuration = 0.0,
          imageUrl = { it },
          onSelect = {},
          focusRequester = remember { FocusRequester() },
          seasonFocus = remember { FocusRequester() },
          extras = remember { TitleExtrasState() },
          ratings = ratings,
        )
        Text("Switch season", modifier = Modifier.testTag("switch-season").clickable { season = 2 })
      }
    }
    compose.waitUntil(5_000) { observed.contains(1 to 8.5) }

    compose.onNodeWithTag("switch-season").performClick()
    compose.waitForIdle()
    assertTrue("the season change did not compose", observed.any { it.first == 2 })
    compose.waitUntil(5_000) { api.seasonRatingsRequests.contains("stale-series" to 2) }

    assertFalse("season 2 briefly received season 1's rating", observed.contains(2 to 8.5))
    compose.onNodeWithText("★ 8.5", substring = true).assertDoesNotExist()
    heldSecondSeason.complete(Unit)
  }
}
