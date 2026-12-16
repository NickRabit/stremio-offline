@file:OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)

package cz.stremiooffline.tv.ui.detail

import androidx.compose.ui.input.key.Key
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertIsNotFocused
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.isFocusable
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.pressKey
import cz.stremiooffline.tv.data.ApiError
import cz.stremiooffline.tv.data.ApiFailure
import cz.stremiooffline.tv.data.FilmSeriesDto
import cz.stremiooffline.tv.data.FilmSeriesPartDto
import cz.stremiooffline.tv.data.FilmSeriesResponseDto
import cz.stremiooffline.tv.data.NextEpisodeDto
import cz.stremiooffline.tv.data.RelatedTitleDto
import cz.stremiooffline.tv.data.RemoteItemContext
import cz.stremiooffline.tv.data.StreamDto
import cz.stremiooffline.tv.data.TitleExtrasDto
import cz.stremiooffline.tv.data.TitlePersonDto
import cz.stremiooffline.tv.data.TitleRatingsDto
import cz.stremiooffline.tv.data.TitleVideoDto
import cz.stremiooffline.tv.data.VideoFactsDto
import cz.stremiooffline.tv.ui.FakeTvApi
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class TitleExtrasTest {

  @get:Rule val compose = createComposeRule()

  private fun extras() = TitleExtrasDto(
    people = listOf(
      TitlePersonDto(name = "Tom Hanks", role = "cast", character = "Woody"),
      TitlePersonDto(name = "Jane Doe", role = "director"),
    ),
    related = listOf(
      RelatedTitleDto(
        type = "movie",
        id = "tt2",
        name = "Toy Story 2",
        year = "1999",
        inLibrary = true,
      ),
    ),
  )

  private fun filmSeries(vararg parts: FilmSeriesPartDto) = FilmSeriesDto(
    tmdbId = 119,
    name = "A Film Series",
    parts = parts.toList(),
  )

  private fun focusableSeries() = filmSeries(
    FilmSeriesPartDto(tmdbId = 1, id = "tt1", name = "Current", released = true, current = true),
    FilmSeriesPartDto(tmdbId = 2, id = "tt2", name = "Second", released = true),
    FilmSeriesPartDto(tmdbId = 3, id = "tt3", name = "Third", released = true),
  )

  private fun mount(
    state: TitleExtrasState,
    onPerson: (TitlePersonDto) -> Unit = {},
    onRelated: (RelatedTitleDto) -> Unit = {},
    onUpFromRows: () -> Unit = {},
    videoResolver: ((String) -> Boolean)? = null,
    onVideo: ((TitleVideoDto) -> Unit)? = null,
  ) {
    compose.setContent {
      TitleExtrasRows(
        state = state,
        imageUrl = { null },
        onPerson = onPerson,
        onRelated = onRelated,
        onUpFromRows = onUpFromRows,
        videoResolver = videoResolver,
        onVideo = onVideo,
      )
    }
    compose.waitForIdle()
  }

  @Test
  fun `rows render portraits with initials and related library titles`() {
    val state = TitleExtrasState().apply { this.extras = extras() }
    mount(state)

    compose.onNodeWithText("Cast and crew").assertExists()
    compose.onNodeWithText("TH").assertExists()
    compose.onNodeWithText("Tom Hanks").assertExists()
    compose.onNodeWithText("Woody").assertExists()
    compose.onNodeWithText("More like this").assertExists()
    compose.onNodeWithTag(relatedTitleTag("tt2")).assertExists()
    compose.onNodeWithText("1999").assertExists()
    compose.onNodeWithText("In a library").assertExists()
  }

  @Test
  fun `the director leads the strip with the role where a character would be`() {
    val state = TitleExtrasState().apply { this.extras = extras() }
    mount(state)

    assertEquals(listOf("Jane Doe", "Tom Hanks"), state.cast.map { it.name })
    compose.onNodeWithText("Jane Doe").assertExists()
    compose.onNodeWithText("Director").assertExists()
    compose.onNodeWithText("JD").assertExists()
  }

  @Test
  fun `empty and failed replies draw no rows`() {
    val empty = TitleExtrasState()
    val api = FakeTvApi()
    api.titleExtrasFailure = ApiError(ApiFailure.Generic)
    runBlocking { empty.load(api, "movie", "tt1", "en") }
    assertNull(empty.extras)
    assertFalse(empty.loading)

    mount(empty)
    compose.onNodeWithText("Cast and crew").assertDoesNotExist()
    compose.onNodeWithText("More like this").assertDoesNotExist()
  }

  @Test
  fun `loading draws a skeleton`() {
    val state = TitleExtrasState().apply { loading = true }
    mount(state)

    compose.onNodeWithTag(TagTitleExtrasSkeleton).assertExists()
    compose.onNodeWithText("Cast and crew").assertDoesNotExist()
  }

  @Test
  fun `focus first chooses the cast strip`() {
    val cast = TitleExtrasState().apply { extras = extras() }
    mount(cast)
    compose.runOnIdle { assertTrue(cast.focusFirst()) }
    compose.onNodeWithTag(titlePersonTag("Jane Doe")).assertIsFocused()
  }

  @Test
  fun `focus first falls back to related and then false`() {
    val related = TitleExtrasState().apply {
      extras = TitleExtrasDto(
        related = listOf(RelatedTitleDto(type = "movie", id = "tt2", name = "Toy Story 2")),
      )
    }
    compose.setContent {
      TitleExtrasRows(related, imageUrl = { null }, onPerson = {}, onRelated = {}, onUpFromRows = {})
    }
    compose.waitForIdle()
    compose.runOnIdle { assertTrue(related.focusFirst()) }
    compose.onNodeWithTag(relatedTitleTag("tt2")).assertIsFocused()

    val empty = TitleExtrasState()
    compose.runOnIdle { assertFalse(empty.focusFirst()) }
  }

  @Test
  fun `UP from the cast strip returns to the title rows`() {
    var ups = 0
    val state = TitleExtrasState().apply { extras = extras() }
    mount(state, onUpFromRows = { ups++ })
    compose.runOnIdle { state.focusFirst() }

    compose.onRoot().performKeyInput { pressKey(Key.DirectionUp) }
    compose.waitForIdle()

    assertEquals(1, ups)
  }

  @Test
  fun `UP from related returns when there is no cast`() {
    var ups = 0
    val state = TitleExtrasState().apply {
      extras = TitleExtrasDto(
        related = listOf(RelatedTitleDto(type = "movie", id = "tt2", name = "Toy Story 2")),
      )
    }
    mount(state, onUpFromRows = { ups++ })
    compose.runOnIdle { state.focusFirst() }

    compose.onRoot().performKeyInput { pressKey(Key.DirectionUp) }
    compose.waitForIdle()

    assertEquals(1, ups)
  }

  @Test
  fun `OK on a person and a related card carries their identity`() {
    var person: TitlePersonDto? = null
    var related: RelatedTitleDto? = null
    val state = TitleExtrasState().apply {
      extras = extras().copy(
        people = listOf(TitlePersonDto(id = 31, name = "Tom Hanks", role = "cast", character = "Woody")),
      )
    }
    mount(state, onPerson = { person = it }, onRelated = { related = it })

    compose.onNodeWithTag(titlePersonTag("Tom Hanks"))
      .performSemanticsAction(SemanticsActions.RequestFocus)
    compose.onRoot().performKeyInput { pressKey(Key.DirectionCenter) }
    compose.waitForIdle()
    assertEquals(31L, person?.id)
    assertEquals("Tom Hanks", person?.name)

    compose.onNodeWithTag(relatedTitleTag("tt2"))
      .performSemanticsAction(SemanticsActions.RequestFocus)
    compose.onRoot().performKeyInput { pressKey(Key.DirectionCenter) }
    compose.waitForIdle()
    assertEquals("tt2", related?.id)
  }

  @Test
  fun `related cards follow the server shape and landscape cards open their title`() {
    var opened: RelatedTitleDto? = null
    val state = TitleExtrasState().apply {
      extras = extras().copy(relatedShape = "landscape")
    }
    mount(state, onRelated = { opened = it })

    val landscape = compose.onNodeWithTag(relatedTitleTag("tt2")).getUnclippedBoundsInRoot()
    val landscapeWidth = landscape.right - landscape.left
    val landscapeHeight = landscape.bottom - landscape.top
    assertEquals(168f, landscapeWidth.value, 0.01f)
    assertEquals(168f * 9f / 16f, landscapeHeight.value, 0.01f)

    state.extras = extras().copy(relatedShape = "square")
    compose.waitForIdle()
    val square = compose.onNodeWithTag(relatedTitleTag("tt2")).getUnclippedBoundsInRoot()
    val squareWidth = square.right - square.left
    val squareHeight = square.bottom - square.top
    assertEquals(110f, squareWidth.value, 0.01f)
    assertEquals(squareWidth.value, squareHeight.value, 0.01f)

    state.extras = extras().copy(relatedShape = null)
    compose.waitForIdle()
    val poster = compose.onNodeWithTag(relatedTitleTag("tt2")).getUnclippedBoundsInRoot()
    assertEquals(110f, (poster.right - poster.left).value, 0.01f)
    assertEquals(165f, (poster.bottom - poster.top).value, 0.01f)

    state.extras = extras().copy(relatedShape = "landscape")
    compose.waitForIdle()
    compose.onNodeWithTag(relatedTitleTag("tt2"))
      .performSemanticsAction(SemanticsActions.RequestFocus)
    compose.onRoot().performKeyInput { pressKey(Key.DirectionCenter) }
    compose.waitForIdle()
    assertEquals("tt2", opened?.id)
    assertEquals("Toy Story 2", opened?.name)
  }

  @Test
  fun `the people hint changes when a person has a TMDB id`() {
    val state = TitleExtrasState().apply {
      extras = extras().copy(
        people = listOf(TitlePersonDto(id = 31, name = "Tom Hanks", role = "cast")),
      )
    }
    mount(state)

    compose.onNodeWithText("OK shows what the person made").assertExists()
    compose.onNodeWithText("OK searches for the name").assertDoesNotExist()
  }

  @Test
  fun `the next episode pill disappears after its release time`() {
    val released = "2026-11-07T00:00:00.000Z"
    val releaseMillis = parseReleaseTime(released)!!
    var now = releaseMillis - 1
    val state = TitleExtrasState().apply {
      extras = TitleExtrasDto(
        nextEpisode = NextEpisodeDto(season = 6, episode = 3, name = "Last", released = released),
      )
    }
    compose.setContent {
      TitleExtraFacts(
        state = state,
        name = "Show",
        metaLine = "2026",
        uiLanguage = "en",
        clock = { now },
      )
    }
    compose.waitForIdle()
    compose.onNodeWithTag(TagTitleExtrasNextEpisode).assertExists()

    now = releaseMillis + 1
    compose.mainClock.advanceTimeBy(60_001)
    compose.waitForIdle()

    compose.onNodeWithTag(TagTitleExtrasNextEpisode).assertDoesNotExist()
  }

  @Test
  fun `ratings draw the age IMDb and TMDB pills and remove the duplicate facts rating`() {
    val state = TitleExtrasState().apply {
      extras = TitleExtrasDto(
        ageRating = "15",
        ratings = TitleRatingsDto(imdb = "9.3", tmdb = 8.7, tmdbVotes = 31_720),
      )
    }
    compose.setContent {
      TitleExtraFacts(
        state = state,
        name = "Movie",
        metaLine = "1994 · Drama · ★ 9.3",
        uiLanguage = "en",
      )
    }
    compose.waitForIdle()

    compose.onNodeWithTag(TagTitleExtrasAge).assertExists()
    compose.onNodeWithTag(TagTitleExtrasImdb).assertExists()
    compose.onNodeWithTag(TagTitleExtrasTmdb).assertExists()
    compose.onNodeWithText("1994 · Drama").assertExists()
    compose.onNodeWithText("1994 · Drama · ★ 9.3").assertDoesNotExist()
  }

  @Test
  fun `critic ratings draw Rotten Tomatoes Metacritic and Letterboxd after TMDB`() {
    val state = TitleExtrasState().apply {
      extras = TitleExtrasDto(
        ratings = TitleRatingsDto(
          tmdb = 8.7,
          rottenTomatoes = 91,
          metacritic = 82,
          letterboxd = 4.3,
        ),
      )
    }
    compose.setContent {
      TitleExtraFacts(
        state = state,
        name = "Movie",
        metaLine = "1994 · Drama",
        uiLanguage = "en",
      )
    }
    compose.waitForIdle()

    compose.onNodeWithTag(TagTitleExtrasTmdb).assertExists()
    compose.onNodeWithTag(TagTitleExtrasRottenTomatoes).assertExists()
    compose.onNodeWithTag(TagTitleExtrasMetacritic).assertExists()
    compose.onNodeWithTag(TagTitleExtrasLetterboxd).assertExists()
    fun left(tag: String) = compose.onNodeWithTag(tag).fetchSemanticsNode().boundsInRoot.left
    val order = listOf(TagTitleExtrasTmdb, TagTitleExtrasRottenTomatoes, TagTitleExtrasMetacritic, TagTitleExtrasLetterboxd)
    assertEquals(order, order.sortedBy(::left))
    // Every score reads out of ten: 91 % → 9.1, Metascore 82 → 8.2, Letterboxd 4.3 of five → 8.6.
    val locale = java.util.Locale.getDefault()
    compose.onNodeWithText(ratingText("9.1", locale)).assertExists()
    compose.onNodeWithText(ratingText("8.2", locale)).assertExists()
    compose.onNodeWithText(ratingText("8.6", locale)).assertExists()
    compose.onNodeWithText("82").assertDoesNotExist()
    compose.onNodeWithText("4.3").assertDoesNotExist()
  }

  @Test
  fun `critic rating pills stay absent when the DTO has no critic scores`() {
    val state = TitleExtrasState().apply {
      extras = TitleExtrasDto(ratings = TitleRatingsDto(imdb = "9.3", tmdb = 8.7))
    }
    compose.setContent {
      TitleExtraFacts(
        state = state,
        name = "Movie",
        metaLine = "1994 · Drama",
        uiLanguage = "en",
      )
    }
    compose.waitForIdle()

    compose.onNodeWithTag(TagTitleExtrasRottenTomatoes).assertDoesNotExist()
    compose.onNodeWithTag(TagTitleExtrasMetacritic).assertDoesNotExist()
    compose.onNodeWithTag(TagTitleExtrasLetterboxd).assertDoesNotExist()
  }

  @Test
  fun `a lone Letterboxd score still draws the ratings row`() {
    val state = TitleExtrasState().apply {
      extras = TitleExtrasDto(ratings = TitleRatingsDto(letterboxd = 4.3))
    }
    compose.setContent {
      TitleExtraFacts(
        state = state,
        name = "Movie",
        metaLine = "1994 · Drama",
        uiLanguage = "en",
      )
    }
    compose.waitForIdle()

    compose.onNodeWithTag(TagTitleExtrasRatings).assertExists()
    compose.onNodeWithTag(TagTitleExtrasLetterboxd).assertExists()
    compose.onNodeWithText(ratingText("8.6", java.util.Locale.getDefault())).assertExists()
  }

  @Test
  fun `the original title and language share one line under the title`() {
    val state = TitleExtrasState().apply {
      extras = TitleExtrasDto(
        originalTitle = "Original",
        originalLanguage = "en",
      )
    }
    compose.setContent {
      TitleExtraFacts(
        state = state,
        name = "Movie",
        metaLine = "1994 · Drama",
        uiLanguage = "cs",
      )
    }
    compose.waitForIdle()

    compose.onNodeWithText("Original title Original · English").assertExists()
    compose.onNodeWithText("Original language English").assertDoesNotExist()
  }

  @Test
  fun `the technical block names source video audio and subtitle facts`() {
    val stream = StreamDto(
      sourceId = "s1",
      kind = "remote",
      playable = true,
      name = "Movie.2026.2160p.HEVC.HDR10.DTS-HD.MA.5.1.mkv",
      provider = "plex",
      libraryName = "Tišnov",
      remoteItem = RemoteItemContext(libraryId = "l1", itemId = "i1", progressKey = "remote:l1:i1"),
      audioLanguages = listOf("cs", "en"),
      subtitleLanguages = listOf("cs"),
      videoFacts = VideoFactsDto(heightPixels = 2160, codec = "hevc", range = "hdr"),
      behaviorHints = cz.stremiooffline.tv.data.BehaviorHintsDto(videoSize = 6_700_000_000.0),
    )
    compose.setContent {
      TitleTechBlock(stream, uiLanguage = "en", versionCount = 1)
    }
    compose.waitForIdle()

    compose.onNodeWithText("Plex", substring = true).assertExists()
    compose.onNodeWithText("6.7 GB", substring = true).assertExists()
    compose.onNodeWithText("2160p", substring = true).assertExists()
    compose.onNodeWithText("HDR10", substring = true).assertExists()
    compose.onNodeWithText("HEVC", substring = true).assertExists()
    compose.onNodeWithText("Czech, English", substring = true).assertExists()
    compose.onNodeWithText("DTS-HD MA 5.1", substring = true).assertExists()
    compose.onNodeWithText("Subtitles", substring = true).assertExists()
    compose.onNodeWithText("1 version available", substring = true).assertExists()
    compose.onNodeWithText("versions available", substring = true).assertDoesNotExist()
  }

  @Test
  fun aReadFileWithoutLanguageTagsKeepsTheGuessMarkedAndFillsSoundAndPicture() {
    val stream = StreamDto(sourceId = "s1", kind = "remote", playable = true, name = "Film.2013.CZ.EN.avi", addonName = "Cineshare")
    val read = detectedTracks(
      cz.stremiooffline.tv.data.InspectionDto(
        video = cz.stremiooffline.tv.data.InspectionVideoDto(codec = "mpeg4", width = 720, height = 576),
        audioTracks = listOf(cz.stremiooffline.tv.data.InspectionTrackDto(codec = "mp3", channels = 2)),
      ),
    )
    compose.setContent {
      TitleTechBlock(stream, uiLanguage = "en", inspection = SourceInspection.Done(read))
    }
    compose.waitForIdle()

    compose.onNodeWithText("Czech, English", substring = true).assertExists()
    compose.onNodeWithText("language not stated in the file", substring = true).assertExists()
    compose.onNodeWithText("MP3 2.0", substring = true).assertExists()
    compose.onNodeWithText("576p", substring = true).assertExists()
    compose.onNodeWithText("from the file", substring = true).assertDoesNotExist()
  }

  @Test
  fun `the videos row is hidden without a resolving activity`() {
    val state = TitleExtrasState().apply {
      extras = extras().copy(
        videos = listOf(
          TitleVideoDto(
            key = "abcdefghijk",
            name = "Official trailer",
            kind = "trailer",
            thumbnail = "https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg",
          ),
        ),
      )
    }
    mount(state, videoResolver = { false })
    compose.onNodeWithTag(TagTitleExtrasVideos).assertDoesNotExist()
  }

  @Test
  fun `the videos row is shown with a resolving activity`() {
    val state = TitleExtrasState().apply {
      extras = extras().copy(
        videos = listOf(
          TitleVideoDto(
            key = "abcdefghijk",
            name = "Official trailer",
            kind = "trailer",
            thumbnail = "https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg",
          ),
        ),
      )
    }
    mount(state, videoResolver = { true })
    compose.onNodeWithTag(TagTitleExtrasVideos).assertExists()
    compose.onNodeWithTag(videoCardTag("abcdefghijk")).assertExists()
    compose.onNodeWithText("Trailer").assertExists()
  }

  @Test
  fun `the activity check is cached on the state`() {
    val state = TitleExtrasState().apply {
      extras = extras().copy(videos = listOf(TitleVideoDto(key = "abcdefghijk")))
    }
    var checks = 0

    assertTrue(state.videosShown { checks++; true })
    assertTrue(state.videosShown { checks++; false })
    assertEquals(1, checks)
  }

  @Test
  fun `OK on a video fires the injected intent callback`() {
    var opened: TitleVideoDto? = null
    val state = TitleExtrasState().apply {
      extras = extras().copy(videos = listOf(TitleVideoDto(key = "abcdefghijk", name = "Trailer", kind = "trailer")))
    }
    mount(state, videoResolver = { true }, onVideo = { opened = it })

    compose.onNodeWithTag(videoCardTag("abcdefghijk"))
      .performSemanticsAction(SemanticsActions.RequestFocus)
    compose.onRoot().performKeyInput { pressKey(Key.DirectionCenter) }
    compose.waitForIdle()

    assertEquals("abcdefghijk", opened?.key)
  }

  @Test
  fun `a film series row needs at least two parts`() {
    val state = TitleExtrasState().apply {
      extras = TitleExtrasDto()
      filmSeries = filmSeries(
        FilmSeriesPartDto(tmdbId = 1, id = "tt1", name = "One", released = true),
        FilmSeriesPartDto(tmdbId = 2, id = "tt2", name = "Two", released = true),
      )
    }
    mount(state)
    compose.onNodeWithTag(TagTitleExtrasFilmSeries).assertExists()

    compose.runOnIdle {
      state.filmSeries = filmSeries(
        FilmSeriesPartDto(tmdbId = 1, id = "tt1", name = "One", released = true),
      )
    }
    compose.waitForIdle()
    compose.onNodeWithTag(TagTitleExtrasFilmSeries).assertDoesNotExist()
  }

  @Test
  fun `videos are above the film series which is above related`() {
    val state = TitleExtrasState().apply {
      extras = extras().copy(videos = listOf(TitleVideoDto(key = "abcdefghijk", name = "Trailer")))
      filmSeries = focusableSeries()
    }
    mount(state, videoResolver = { true })

    // Positions, not bounds: the related row lies below the test window, where its clipped bounds are empty.
    val videos = compose.onNodeWithTag(TagTitleExtrasVideos).fetchSemanticsNode().positionInRoot.y
    val series = compose.onNodeWithTag(TagTitleExtrasFilmSeries).fetchSemanticsNode().positionInRoot.y
    val related = compose.onNodeWithTag(TagTitleExtrasRelated).fetchSemanticsNode().positionInRoot.y
    assertTrue("videos at $videos are above the series at $series", videos < series)
    assertTrue("the series at $series is above related at $related", series < related)
  }

  @Test
  fun `the current and unidentified film series parts are not focusable`() {
    val state = TitleExtrasState().apply {
      extras = TitleExtrasDto()
      filmSeries = filmSeries(
        FilmSeriesPartDto(tmdbId = 1, id = "tt1", name = "Current", released = true, current = true),
        FilmSeriesPartDto(tmdbId = 2, id = null, name = "Unidentified", released = true),
        FilmSeriesPartDto(tmdbId = 3, id = "tt3", name = "Openable", released = true),
      )
    }
    mount(state)

    assertTrue(
      compose.onAllNodes(hasTestTag(filmSeriesPartTag(1)) and isFocusable()).fetchSemanticsNodes().isEmpty(),
    )
    assertTrue(
      compose.onAllNodes(hasTestTag(filmSeriesPartTag(2)) and isFocusable()).fetchSemanticsNodes().isEmpty(),
    )
  }

  @Test
  fun `D-pad walks cast videos film series and related in both directions`() {
    val state = TitleExtrasState().apply {
      extras = extras().copy(videos = listOf(TitleVideoDto(key = "abcdefghijk", name = "Trailer")))
      filmSeries = focusableSeries()
    }
    mount(state, videoResolver = { true })
    compose.runOnIdle { assertTrue(state.focusFirst()) }

    compose.onRoot().performKeyInput { pressKey(Key.DirectionDown) }
    compose.waitForIdle()
    compose.onNodeWithTag(videoCardTag("abcdefghijk")).assertIsFocused()

    compose.onRoot().performKeyInput { pressKey(Key.DirectionDown) }
    compose.waitForIdle()
    compose.onNodeWithTag(filmSeriesPartTag(2)).assertIsFocused()

    compose.onRoot().performKeyInput { pressKey(Key.DirectionDown) }
    compose.waitForIdle()
    compose.onNodeWithTag(relatedTitleTag("tt2")).assertIsFocused()

    compose.onRoot().performKeyInput { pressKey(Key.DirectionUp) }
    compose.waitForIdle()
    compose.onNodeWithTag(filmSeriesPartTag(2)).assertIsFocused()

    compose.onRoot().performKeyInput { pressKey(Key.DirectionUp) }
    compose.waitForIdle()
    compose.onNodeWithTag(videoCardTag("abcdefghijk")).assertIsFocused()
  }

  @Test
  fun `down from cast reaches the series when there are no videos`() {
    val state = TitleExtrasState().apply {
      extras = extras()
      filmSeries = focusableSeries()
    }
    mount(state, videoResolver = { false })
    compose.runOnIdle { assertTrue(state.focusFirst()) }
    compose.onNodeWithTag(titlePersonTag("Jane Doe")).assertIsFocused()

    compose.onRoot().performKeyInput { pressKey(Key.DirectionDown) }
    compose.waitForIdle()
    compose.onNodeWithTag(filmSeriesPartTag(2)).assertIsFocused()
  }

  @Test
  fun `OK on a series part opens it as a movie`() {
    var opened: RelatedTitleDto? = null
    val state = TitleExtrasState().apply {
      extras = TitleExtrasDto()
      filmSeries = filmSeries(
        FilmSeriesPartDto(tmdbId = 1, id = "tt1", name = "Current", year = "2001", released = true, current = true),
        FilmSeriesPartDto(tmdbId = 2, id = "tt2", name = "Second", year = "2002", poster = "/api/p2", released = true),
      )
    }
    mount(state, onRelated = { opened = it })

    compose.onNodeWithTag(filmSeriesPartTag(2))
      .performSemanticsAction(SemanticsActions.RequestFocus)
    compose.onRoot().performKeyInput { pressKey(Key.DirectionCenter) }
    compose.waitForIdle()

    assertEquals("movie", opened?.type)
    assertEquals("tt2", opened?.id)
    assertEquals("Second", opened?.name)
    assertEquals("2002", opened?.year)
    assertEquals("/api/p2", opened?.poster)
    assertEquals("tt2", state.restoreSeriesId)
  }

  @Test
  fun `returning from a part restores its series card even when related has the same id`() {
    val state = TitleExtrasState().apply {
      extras = extras()
      filmSeries = focusableSeries()
      restoreSeriesId = "tt2"
      restoreRelatedId = "tt2"
    }
    mount(state)

    compose.waitForIdle()
    compose.onNodeWithTag(filmSeriesPartTag(2)).assertIsFocused()
    assertNull(state.restoreSeriesId)
    assertNull(state.restoreRelatedId)
  }

  @Test
  fun `returning to a part waits for the series when the related answer lands first`() {
    // On the television the extras (with related titles) answer before the series does. The part
    // opened from the series row is often a related title too; focus must go back to the row the
    // viewer left, not to the related card that happened to be drawn first.
    val api = FakeTvApi().apply {
      titleExtrasValue = extras()
      filmSeriesValue = FilmSeriesResponseDto(series = focusableSeries())
      filmSeriesGates["movie:tt1"] = CompletableDeferred()
    }
    val state = TitleExtrasState().apply {
      restoreSeriesId = "tt2"
      restoreRelatedId = "tt2"
    }
    mount(state)
    CoroutineScope(Dispatchers.Unconfined).launch { state.load(api, "movie", "tt1", "cs") }

    compose.waitForIdle()
    compose.onNodeWithTag(relatedTitleTag("tt2")).assertIsNotFocused()
    assertEquals("the related row leaves the restore to the series", "tt2", state.restoreRelatedId)

    compose.runOnIdle { api.filmSeriesGates.getValue("movie:tt1").complete(Unit) }
    compose.waitForIdle()
    compose.onNodeWithTag(filmSeriesPartTag(2)).assertIsFocused()
    assertNull(state.restoreSeriesId)
    assertNull(state.restoreRelatedId)
  }

  @Test
  fun `returning to a related title still focuses it once the series lacks it`() {
    val api = FakeTvApi().apply {
      titleExtrasValue = extras()
      filmSeriesValue = FilmSeriesResponseDto(series = null)
      filmSeriesGates["movie:tt1"] = CompletableDeferred()
    }
    val state = TitleExtrasState().apply {
      restoreSeriesId = "tt2"
      restoreRelatedId = "tt2"
    }
    mount(state)
    CoroutineScope(Dispatchers.Unconfined).launch { state.load(api, "movie", "tt1", "cs") }

    compose.runOnIdle { api.filmSeriesGates.getValue("movie:tt1").complete(Unit) }
    compose.waitForIdle()
    compose.onNodeWithTag(relatedTitleTag("tt2")).assertIsFocused()
    assertNull(state.restoreRelatedId)
  }

  @Test
  fun `focus walks cast to videos to related and back up`() {
    val state = TitleExtrasState().apply {
      extras = extras().copy(
        videos = listOf(TitleVideoDto(key = "abcdefghijk", name = "Trailer", kind = "trailer")),
      )
    }
    mount(state, videoResolver = { true })
    compose.runOnIdle { assertTrue(state.focusFirst()) }
    compose.onNodeWithTag(titlePersonTag("Jane Doe")).assertIsFocused()

    compose.onRoot().performKeyInput { pressKey(Key.DirectionDown) }
    compose.waitForIdle()
    compose.onNodeWithTag(videoCardTag("abcdefghijk")).assertIsFocused()

    compose.onRoot().performKeyInput { pressKey(Key.DirectionDown) }
    compose.waitForIdle()
    compose.onNodeWithTag(relatedTitleTag("tt2")).assertIsFocused()

    compose.onRoot().performKeyInput { pressKey(Key.DirectionUp) }
    compose.waitForIdle()
    compose.onNodeWithTag(videoCardTag("abcdefghijk")).assertIsFocused()

    compose.onRoot().performKeyInput { pressKey(Key.DirectionUp) }
    compose.waitForIdle()
    compose.onNodeWithTag(titlePersonTag("Jane Doe")).assertIsFocused()
  }

  @Test
  fun `metascore colour follows Metacritic's own bands`() {
    assertEquals(metascoreColor(61), metascoreColor(100))
    assertEquals(metascoreColor(40), metascoreColor(60))
    assertEquals(metascoreColor(0), metascoreColor(39))
    assertTrue(metascoreColor(61) != metascoreColor(60) && metascoreColor(40) != metascoreColor(39))
  }
}
