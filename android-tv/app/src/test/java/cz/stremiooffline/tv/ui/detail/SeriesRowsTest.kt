package cz.stremiooffline.tv.ui.detail

import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.foundation.layout.Column
import androidx.compose.runtime.remember
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertWidthIsAtLeast
import androidx.compose.ui.unit.dp
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertIsNotFocused
import androidx.compose.ui.test.assertContentDescriptionEquals
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.pressKey
import androidx.compose.ui.test.requestFocus
import androidx.compose.ui.input.key.Key
import cz.stremiooffline.tv.data.VideoDto
import cz.stremiooffline.tv.ui.catalog.episodeCardTag
import cz.stremiooffline.tv.ui.catalog.seasonChipTag
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/** The season picker and episode row a series detail draws under its actions. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class SeriesRowsTest {

  @get:Rule val compose = createComposeRule()

  private val videos = (1..12).map { VideoDto(id = "s1e$it", title = "Episode $it", season = 1, episode = it) } +
    VideoDto(id = "s0e1", title = "Special", season = 0, episode = 1)

  private fun mount(
    focusVideo: VideoDto?,
    hideSpoilers: Boolean = false,
    seasonPosters: Map<Int, String> = emptyMap(),
    ratings: Map<String, EpisodeRating> = emptyMap(),
    episodeVideos: List<VideoDto> = videos,
    selectedSeason: Int = 1,
    returnFocusTo: String? = null,
    onFocusReturned: () -> Unit = {},
  ) {
    compose.setContent {
      Column {
        SeriesRows(
          videos = episodeVideos,
          season = selectedSeason,
          onSeason = {},
          resumeEpisode = focusVideo,
          focusVideo = focusVideo,
          seriesPosition = 0.0,
          seriesDuration = 0.0,
          imageUrl = { it },
          onSelect = {},
          focusRequester = remember { FocusRequester() },
          seasonFocus = remember { FocusRequester() },
          extras = remember { TitleExtrasState() },
          hideSpoilers = hideSpoilers,
          seasonPosters = seasonPosters,
          ratings = ratings,
          returnFocusTo = returnFocusTo,
          onFocusReturned = onFocusReturned,
        )
      }
    }
    compose.waitForIdle()
  }

  @Test
  fun `the episode to continue is in view before focus reaches the row`() {
    val tenth = videos.first { it.id == "s1e10" }
    mount(tenth)

    compose.onNodeWithTag(episodeCardTag(tenth)).assertIsDisplayed().assertIsNotFocused()
  }

  @Test
  fun `the season picker follows a season changed by the player`() {
    val next = VideoDto(id = "s2e1", title = "Next", season = 2, episode = 1)
    val season = mutableIntStateOf(1)
    val seasonFocus = FocusRequester()
    compose.setContent {
      Column {
        SeriesRows(
          videos = videos + next,
          season = season.intValue,
          onSeason = {},
          resumeEpisode = null,
          focusVideo = null,
          seriesPosition = 0.0,
          seriesDuration = 0.0,
          imageUrl = { it },
          onSelect = {},
          focusRequester = remember { FocusRequester() },
          seasonFocus = seasonFocus,
          extras = remember { TitleExtrasState() },
        )
      }
    }
    compose.runOnIdle { season.intValue = 2 }
    compose.waitForIdle()
    compose.runOnIdle { seasonFocus.requestFocus() }
    compose.onNodeWithTag(seasonChipTag(2)).assertIsFocused()
  }

  @Test
  fun `season zero is named specials`() {
    mount(null)

    compose.onNodeWithText("Specials").assertExists()
    compose.onNodeWithText("Season 0").assertDoesNotExist()
  }

  @Test
  fun `an episode card shows its rating and reads it out in full`() {
    mount(null, ratings = mapOf("s1e1" to EpisodeRating(8.5, 123)))

    compose.onNodeWithText("★ 8.5", substring = true).assertExists()
    compose.onNodeWithText("★ 8.5", substring = true).assertContentDescriptionEquals("Episode 1, Rating 8.5 out of 10, TMDB")
  }

  @Test
  @GraphicsMode(GraphicsMode.Mode.NATIVE) // real text measuring, so the long title takes its true width
  fun `a long episode title shortens and keeps the rating visible`() {
    val long = VideoDto(id = "s1e1", title = "...And the Bag's in the River and Then Some More Words", season = 1, episode = 1)
    mount(null, ratings = mapOf("s1e1" to EpisodeRating(8.5, 123)), episodeVideos = listOf(long))

    compose.onNodeWithText("★ 8.5", useUnmergedTree = true).assertIsDisplayed().assertWidthIsAtLeast(20.dp)
  }

  @Test
  fun `hiding spoilers hides the rating of an unwatched episode`() {
    mount(null, hideSpoilers = true, ratings = mapOf("s1e1" to EpisodeRating(8.5, 123)))

    compose.onNodeWithText("★ 8.5", substring = true).assertDoesNotExist()
  }

  @Test
  fun `poster tabs keep the season and episode D-pad path`() {
    mount(null, seasonPosters = mapOf(1 to "http://server/season-1.jpg"))

    compose.onNodeWithTag(seasonPosterTag(1), useUnmergedTree = true).assertExists()
    compose.onNodeWithTag(seasonChipTag(1)).requestFocus()
    compose.onNodeWithTag(seasonChipTag(1)).assertIsFocused()
      .performKeyInput { pressKey(Key.DirectionRight) }
    compose.onNodeWithTag(seasonChipTag(0)).assertIsFocused()
      .performKeyInput { pressKey(Key.DirectionDown) }
    compose.onNodeWithTag(episodeCardTag(videos.first())).assertIsFocused()
      .performKeyInput { pressKey(Key.DirectionUp) }
    compose.onNodeWithTag(seasonChipTag(0)).assertIsFocused()
  }

  @Test
  fun `Up from the episodes returns to the last focused off-screen season tab`() {
    val manySeasons = (1..15).map { season ->
      VideoDto(id = "s${season}e1", title = "Episode $season", season = season, episode = 1)
    }
    mount(null, episodeVideos = manySeasons, selectedSeason = 1)

    compose.onNodeWithTag(seasonChipTag(1)).requestFocus()
    repeat(12) {
      compose.onRoot().performKeyInput { pressKey(Key.DirectionRight) }
    }
    compose.waitForIdle()
    compose.onNodeWithTag(seasonChipTag(13)).assertIsFocused()

    compose.onRoot().performKeyInput { pressKey(Key.DirectionDown) }
    compose.waitForIdle()
    compose.onNodeWithTag(episodeCardTag(manySeasons.first())).assertIsFocused()

    compose.onRoot().performKeyInput { pressKey(Key.DirectionUp) }
    compose.waitForIdle()
    compose.onNodeWithTag(seasonChipTag(13)).assertIsFocused()
  }

  @Test
  fun `a focus return reaches a card scrolled out of the row`() {
    var returned = 0
    mount(null, returnFocusTo = "s1e12", onFocusReturned = { returned++ })

    compose.onNodeWithTag(episodeCardTag(videos.first { it.id == "s1e12" })).assertIsFocused()
    assertEquals(1, returned)
  }

  @Test
  fun `a focus return for a card outside the season is dropped`() {
    var returned = 0
    mount(null, returnFocusTo = "s0e1", onFocusReturned = { returned++ })

    assertEquals(1, returned)
  }
}
