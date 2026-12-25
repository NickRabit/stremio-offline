@file:OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)

package cz.stremiooffline.tv.ui.home

import android.content.Context
import android.os.Looper
import android.graphics.drawable.ColorDrawable
import androidx.compose.foundation.focusable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.getBoundsInRoot
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.pressKey
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.dp
import androidx.test.core.app.ApplicationProvider
import coil3.ImageLoader
import coil3.asImage
import coil3.intercept.Interceptor
import coil3.request.ImageResult
import coil3.request.SuccessResult
import cz.stremiooffline.tv.R
import cz.stremiooffline.tv.catalog.ResumeEpisode
import cz.stremiooffline.tv.data.ApiError
import cz.stremiooffline.tv.data.ApiFailure
import cz.stremiooffline.tv.data.HomeCard
import cz.stremiooffline.tv.data.HomeCardsJson
import cz.stremiooffline.tv.data.HomeOrderEntry
import cz.stremiooffline.tv.data.HomeResponseDto
import cz.stremiooffline.tv.data.HomeRowDto
import cz.stremiooffline.tv.data.MetaDto
import cz.stremiooffline.tv.data.SettingsResponse
import cz.stremiooffline.tv.data.TitleRefDto
import cz.stremiooffline.tv.data.episodeCodeText
import cz.stremiooffline.tv.ui.FakeTvApi
import cz.stremiooffline.tv.ui.LocalChildAccount
import cz.stremiooffline.tv.ui.REFRESH_RETRY_MS
import cz.stremiooffline.tv.ui.LocalSessionImageLoader
import cz.stremiooffline.tv.ui.catalog.CatalogDetailArgs
import cz.stremiooffline.tv.ui.catalog.CatalogRef
import cz.stremiooffline.tv.ui.detail.PlayTarget
import java.time.Duration
import kotlinx.coroutines.CompletableDeferred
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

/** Home's focus contract, its lazy carousels, its retries and where OK goes. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class HomeScreenTest {

  @get:Rule val compose = createComposeRule()

  private val context: Context get() = ApplicationProvider.getApplicationContext()

  private fun row(
    vararg cards: HomeCard,
    partial: Boolean = false,
    status: String = "ok",
    hasMore: Boolean = false,
  ) = HomeRowDto(
    status = status,
    items = cards.map { HomeCardsJson.encodeToJsonElement(HomeCard.serializer(), it) as JsonObject },
    partial = partial,
    hasMore = hasMore,
  )

  private fun serve(api: FakeTvApi, order: List<HomeOrderEntry>, rows: Map<String, HomeRowDto>) {
    api.homeHandler = { asked -> if (asked.isEmpty()) HomeResponseDto(order = order) else HomeResponseDto(order = order, rows = rows) }
  }

  private fun mount(
    api: FakeTvApi,
    refreshToken: MutableState<Int> = mutableIntStateOf(0),
    onAction: (HomeAction) -> Unit = {},
    onHint: (String) -> Unit = {},
    catalogue: Boolean = true,
    child: Boolean = false,
  ) {
    compose.setContent {
      CompositionLocalProvider(LocalChildAccount provides child) {
        HomeScreen(
          api = api,
          onAction = onAction,
          onHint = onHint,
          refreshToken = refreshToken.value,
          catalogue = catalogue,
        )
      }
    }
  }

  private fun resumeFile(key: String, title: String, path: String = "browse/$key") =
    HomeCard.ResumeFile(key = key, title = title, path = path, progress = null)

  private fun discovery(key: String, id: String, name: String = key) =
    HomeCard.Discovery(key = key, type = "movie", id = id, name = name, title = name)

  private fun order(vararg ids: String) = ids.map { HomeOrderEntry(it) }

  private class RecordingInterceptor(private val requested: MutableList<String>) : Interceptor {
    override suspend fun intercept(chain: Interceptor.Chain): ImageResult {
      requested += chain.request.data.toString()
      return SuccessResult(
        ColorDrawable(android.graphics.Color.RED).asImage(),
        chain.request,
        isSampled = false,
        dataSource = coil3.decode.DataSource.MEMORY,
      )
    }
  }

  private fun loader(requested: MutableList<String>): ImageLoader =
    ImageLoader.Builder(context)
      .components { add(RecordingInterceptor(requested)) }
      .build()

  @Test
  fun `the first card of the first row takes focus and the backdrop shows its title`() {
    val api = FakeTvApi()
    serve(api, order("resume"), mapOf("resume" to row(resumeFile("a", "First"), resumeFile("b", "Second"))))
    mount(api)
    compose.waitForIdle()

    compose.onNodeWithTag(homeCardTag("a")).assertIsFocused()
    compose.onNodeWithTag(TagBackdropTitle).assertTextEquals("First")
  }

  @Test
  fun `a filtered row shows its name, is asked with the built-in rows and opens a title`() {
    val api = FakeTvApi()
    val opened = mutableListOf<HomeAction>()
    serve(
      api,
      listOf(HomeOrderEntry("resume"), HomeOrderEntry("filter:abc12345", "Unwatched comedies")),
      mapOf(
        "resume" to row(resumeFile("a", "First")),
        "filter:abc12345" to row(
          HomeCard.Tonight(
            key = "lib:Films/Heat", path = "browse/Films/Heat", itemKind = "folder", label = "Heat", year = "1995",
            title = TitleRefDto(type = "movie", id = "tt0113277"),
          ),
        ),
      ),
    )
    mount(api, onAction = { opened += it })
    compose.waitForIdle()

    compose.onNodeWithText("Unwatched comedies").assertExists()
    compose.onNodeWithTag(homeCardTag("a")).performKeyInput { pressKey(Key.DirectionDown) }
    compose.waitForIdle()
    compose.onNodeWithTag(homeCardTag("lib:Films/Heat")).assertIsFocused()
    compose.onNodeWithTag(homeCardTag("lib:Films/Heat")).performKeyInput { pressKey(Key.DirectionCenter) }

    assertEquals("tt0113277", (opened.single() as HomeAction.OpenCatalog).args.meta.id)
  }

  @Test
  fun `a list row shows the order title and its cards`() {
    val api = FakeTvApi()
    val opened = mutableListOf<HomeAction>()
    serve(
      api,
      listOf(HomeOrderEntry("list:l1", "Family films")),
      mapOf(
        "list:l1" to row(
          HomeCard.ListTitle(key = "list:l1:movie:tt1", type = "movie", id = "tt1", name = "Heat", title = "Heat"),
        ),
      ),
    )
    mount(api, onAction = { opened += it })
    compose.waitForIdle()

    compose.onNodeWithText("Family films").assertExists()
    compose.onNodeWithTag(homeCardTag("list:l1:movie:tt1")).assertIsFocused()
    compose.onNodeWithTag(TagBackdropTitle).assertTextEquals("Heat")
    compose.onNodeWithTag(homeCardTag("list:l1:movie:tt1")).performKeyInput { pressKey(Key.DirectionCenter) }

    assertEquals("tt1", (opened.single() as HomeAction.OpenCatalog).args.meta.id)
  }

  @Test
  fun `because shows its source title and opens its first card`() {
    val api = FakeTvApi()
    val opened = mutableListOf<HomeAction>()
    serve(
      api,
      order("resume", "because", "favorites"),
      mapOf(
        "resume" to row(resumeFile("a", "First")),
        "because" to HomeRowDto(
          title = "Dune",
          items = listOf(
            HomeCard.ListTitle(key = "movie:tt1", type = "movie", id = "tt1", name = "Heat", title = "Heat"),
            HomeCard.ListTitle(key = "movie:tt2", type = "movie", id = "tt2", name = "Alien", title = "Alien"),
          ).map { HomeCardsJson.encodeToJsonElement(HomeCard.serializer(), it) as JsonObject },
        ),
        "favorites" to row(resumeFile("f", "Favourite")),
      ),
    )
    mount(api, onAction = { opened += it })
    compose.waitForIdle()

    compose.onAllNodesWithText("Because you watched Dune").onFirst().assertExists()
    compose.onNodeWithTag(homeCardTag("a")).performKeyInput { pressKey(Key.DirectionDown) }
    compose.waitForIdle()
    compose.onNodeWithTag(homeCardTag("movie:tt1")).assertIsFocused()
    compose.onNodeWithTag(homeCardTag("movie:tt1")).performKeyInput { pressKey(Key.DirectionCenter) }

    val args = (opened.single() as HomeAction.OpenCatalog).args
    assertEquals("movie", args.type)
    assertEquals("tt1", args.meta.id)
  }

  @Test
  fun `because is hidden while pending and when empty`() {
    val api = FakeTvApi()
    val becauseGate = CompletableDeferred<Unit>()
    serve(
      api,
      order("resume", "because", "favorites"),
      mapOf(
        "resume" to row(resumeFile("a", "First")),
        "because" to HomeRowDto(),
        "favorites" to row(resumeFile("f", "Favourite")),
      ),
    )
    api.homeGates[listOf("because")] = becauseGate
    mount(api)
    compose.waitForIdle()

    compose.onAllNodesWithText("Because you watched").assertCountEquals(0)
    compose.onNodeWithTag(homeCardTag("a")).performKeyInput { pressKey(Key.DirectionDown) }
    compose.waitForIdle()
    compose.onNodeWithTag(homeCardTag("f")).assertIsFocused()

    becauseGate.complete(Unit)
    compose.waitForIdle()

    compose.onAllNodesWithText("Because you watched").assertCountEquals(0)
    compose.onNodeWithTag(homeCardTag("f")).assertIsFocused()
    compose.onNodeWithTag(homeCardTag("f")).performKeyInput { pressKey(Key.DirectionDown) }
    compose.waitForIdle()
    compose.onNodeWithTag(homeCardTag("f")).assertIsFocused()
  }

  @Test
  fun `right moves within the row and the backdrop follows`() {
    val api = FakeTvApi()
    serve(api, order("resume"), mapOf("resume" to row(resumeFile("a", "First"), resumeFile("b", "Second"))))
    mount(api)
    compose.waitForIdle()

    compose.onNodeWithTag(homeCardTag("a")).performKeyInput { pressKey(Key.DirectionRight) }
    compose.waitForIdle()

    compose.onNodeWithTag(homeCardTag("b")).assertIsFocused()
    compose.onNodeWithTag(TagBackdropTitle).assertTextEquals("Second")
  }

  @Test
  fun `a catalogue row shows Show all and opens that encoded catalogue`() {
    val api = FakeTvApi()
    val catalog = "catalog:addon%3Aone:movie:top%20rated"
    val actions = mutableListOf<HomeAction>()
    serve(api, order(catalog), mapOf(catalog to row(discovery("movie:tt1", "tt1"))))
    mount(api, onAction = { actions += it })
    compose.waitForIdle()

    compose.onNodeWithTag(homeCardTag("movie:tt1")).performKeyInput { pressKey(Key.DirectionRight) }
    compose.waitForIdle()
    compose.onNodeWithTag(homeShowAllTag(catalog)).assertIsFocused()
    compose.onNodeWithTag(homeShowAllTag(catalog)).performKeyInput { pressKey(Key.DirectionCenter) }

    val action = actions.single() as HomeAction.OpenCatalogSection
    assertEquals(CatalogRef("addon:one", "movie", "top rated"), action.catalogue)
  }

  @Test
  fun `Continue watching and Favourites always offer their sections`() {
    val api = FakeTvApi()
    val actions = mutableListOf<HomeAction>()
    serve(
      api,
      order("resume", "favorites"),
      mapOf(
        "resume" to row(resumeFile("a", "First")),
        "favorites" to row(HomeCard.Favorite(key = "file:f", path = "browse/f", itemKind = "file", label = "Fav")),
      ),
    )
    mount(api, onAction = { actions += it })
    compose.waitForIdle()

    compose.onNodeWithTag(homeCardTag("a")).performKeyInput { pressKey(Key.DirectionRight) }
    compose.waitForIdle()
    compose.onNodeWithTag(homeShowAllTag("resume")).assertIsFocused()
    compose.onNodeWithTag(homeShowAllTag("resume")).performKeyInput { pressKey(Key.DirectionCenter) }

    compose.onNodeWithTag(homeShowAllTag("resume")).performKeyInput { pressKey(Key.DirectionDown) }
    compose.waitForIdle()
    compose.onNodeWithTag(homeCardTag("file:f")).assertIsFocused()
    compose.onNodeWithTag(homeCardTag("file:f")).performKeyInput { pressKey(Key.DirectionRight) }
    compose.waitForIdle()
    compose.onNodeWithTag(homeShowAllTag("favorites")).assertIsFocused()
    compose.onNodeWithTag(homeShowAllTag("favorites")).performKeyInput { pressKey(Key.DirectionUp) }
    compose.waitForIdle()
    compose.onNodeWithTag(homeShowAllTag("resume")).assertIsFocused()
    compose.onNodeWithTag(homeShowAllTag("resume")).performKeyInput { pressKey(Key.DirectionDown) }
    compose.waitForIdle()
    compose.onNodeWithTag(homeShowAllTag("favorites")).assertIsFocused()
    compose.onNodeWithTag(homeShowAllTag("favorites")).performKeyInput { pressKey(Key.DirectionCenter) }

    assertEquals(
      listOf(
        HomeAction.OpenSection(HomeSectionTarget.Resume),
        HomeAction.OpenSection(HomeSectionTarget.Favorites),
      ),
      actions,
    )
  }

  @Test
  fun `Recently added shows Show all only when there is more`() {
    val api = FakeTvApi()
    val token = mutableIntStateOf(0)
    val actions = mutableListOf<HomeAction>()
    val recent = HomeCard.Recent(key = "file:d", path = "browse/New.mkv", label = "New")
    serve(api, order("recent"), mapOf("recent" to row(recent)))
    mount(api, refreshToken = token, onAction = { actions += it })
    compose.waitForIdle()

    compose.onNodeWithTag(homeCardTag("file:d")).performKeyInput { pressKey(Key.DirectionRight) }
    compose.waitForIdle()
    compose.onNodeWithTag(homeCardTag("file:d")).assertIsFocused()
    compose.onNodeWithTag(homeShowAllTag("recent")).assertDoesNotExist()

    serve(api, order("recent"), mapOf("recent" to row(recent, hasMore = true)))
    token.value = 1
    compose.waitForIdle()
    compose.onNodeWithTag(homeCardTag("file:d")).performKeyInput { pressKey(Key.DirectionRight) }
    compose.waitForIdle()
    compose.onNodeWithTag(homeShowAllTag("recent")).assertIsFocused()
    compose.onNodeWithTag(homeShowAllTag("recent")).performKeyInput { pressKey(Key.DirectionCenter) }

    assertEquals(listOf(HomeAction.OpenSection(HomeSectionTarget.Library)), actions)
  }

  @Test
  fun `New episodes has no section and Ready to play opens Downloads when there is more`() {
    val api = FakeTvApi()
    val actions = mutableListOf<HomeAction>()
    serve(
      api,
      order("episodes", "completed"),
      mapOf(
        "episodes" to row(HomeCard.Episode(key = "episode:f:v", type = "series", metaId = "tt2", name = "Show")),
        "completed" to row(
          HomeCard.Completed(key = "file:b", title = "Done", path = "browse/Done.mkv"),
          hasMore = true,
        ),
      ),
    )
    mount(api, onAction = { actions += it })
    compose.waitForIdle()

    compose.onNodeWithTag(homeCardTag("episode:f:v")).assertIsFocused()
    compose.onNodeWithTag(homeCardTag("episode:f:v")).performKeyInput { pressKey(Key.DirectionRight) }
    compose.waitForIdle()
    compose.onNodeWithTag(homeCardTag("episode:f:v")).assertIsFocused()
    compose.onNodeWithTag(homeShowAllTag("episodes")).assertDoesNotExist()

    compose.onNodeWithTag(homeCardTag("episode:f:v")).performKeyInput { pressKey(Key.DirectionDown) }
    compose.waitForIdle()
    compose.onNodeWithTag(homeCardTag("file:b")).assertIsFocused()
    compose.onNodeWithTag(homeCardTag("file:b")).performKeyInput { pressKey(Key.DirectionRight) }
    compose.waitForIdle()
    compose.onNodeWithTag(homeShowAllTag("completed")).assertIsFocused()
    compose.onNodeWithTag(homeShowAllTag("completed")).performKeyInput { pressKey(Key.DirectionCenter) }

    assertEquals(listOf(HomeAction.OpenSection(HomeSectionTarget.Downloads)), actions)
  }

  @Test
  fun `Tonight and Because never show a Show all card`() {
    val api = FakeTvApi()
    serve(
      api,
      order("tonight", "because"),
      mapOf(
        "tonight" to row(HomeCard.Tonight(key = "file:t", path = "browse/T.mkv", label = "Tonight")),
        "because" to HomeRowDto(
          title = "Dune",
          items = listOf(
            HomeCardsJson.encodeToJsonElement(HomeCard.serializer(), discovery("movie:tt1", "tt1", "Heat")) as JsonObject,
          ),
        ),
      ),
    )
    mount(api)
    compose.waitForIdle()

    compose.onNodeWithTag(homeCardTag("file:t")).assertIsFocused()
    compose.onNodeWithTag(homeCardTag("file:t")).performKeyInput { pressKey(Key.DirectionRight) }
    compose.waitForIdle()
    compose.onNodeWithTag(homeCardTag("file:t")).assertIsFocused()
    compose.onNodeWithTag(homeShowAllTag("tonight")).assertDoesNotExist()

    compose.onNodeWithTag(homeCardTag("file:t")).performKeyInput { pressKey(Key.DirectionDown) }
    compose.waitForIdle()
    compose.onNodeWithTag(homeCardTag("movie:tt1")).assertIsFocused()
    compose.onNodeWithTag(homeCardTag("movie:tt1")).performKeyInput { pressKey(Key.DirectionRight) }
    compose.waitForIdle()
    compose.onNodeWithTag(homeCardTag("movie:tt1")).assertIsFocused()
    compose.onNodeWithTag(homeShowAllTag("because")).assertDoesNotExist()
  }

  @Test
  fun `loading and failed rows never show a Show all card`() {
    val api = FakeTvApi()
    val catalog = "catalog:addon:movie:top"
    val gate = CompletableDeferred<Unit>()
    serve(
      api,
      order(catalog, "completed"),
      mapOf(
        catalog to row(discovery("movie:tt1", "tt1")),
        "completed" to row(status = "error"),
      ),
    )
    api.homeGates[listOf(catalog)] = gate
    mount(api)
    compose.waitForIdle()

    compose.onNodeWithTag("$catalog:0").assertIsFocused()
    compose.onNodeWithTag("$catalog:0").performKeyInput { repeat(4) { pressKey(Key.DirectionRight) } }
    compose.waitForIdle()
    compose.onNodeWithTag("$catalog:4").assertIsFocused()
    compose.onNodeWithTag("$catalog:4").performKeyInput { pressKey(Key.DirectionRight) }
    compose.waitForIdle()
    compose.onNodeWithTag("$catalog:4").assertIsFocused()
    compose.onNodeWithTag(homeShowAllTag(catalog)).assertDoesNotExist()

    compose.onNodeWithTag("$catalog:4").performKeyInput { pressKey(Key.DirectionDown) }
    compose.waitForIdle()
    compose.onNodeWithTag(homeRetryTag("completed")).assertIsFocused()
    compose.onNodeWithTag(homeShowAllTag("completed")).assertDoesNotExist()
    gate.complete(Unit)
  }

  @Test
  fun `Show all keeps the last real card in the hero`() {
    val api = FakeTvApi()
    serve(api, order("resume"), mapOf("resume" to row(resumeFile("a", "First"), resumeFile("b", "Second"))))
    mount(api)
    compose.waitForIdle()

    compose.onNodeWithTag(homeCardTag("a")).performKeyInput { pressKey(Key.DirectionRight) }
    compose.waitForIdle()
    compose.onNodeWithTag(homeCardTag("b")).assertIsFocused()
    compose.onNodeWithTag(TagBackdropTitle).assertTextEquals("Second")

    compose.onNodeWithTag(homeCardTag("b")).performKeyInput { pressKey(Key.DirectionRight) }
    compose.waitForIdle()
    compose.onNodeWithTag(homeShowAllTag("resume")).assertIsFocused()
    compose.onNodeWithTag(TagBackdropTitle).assertTextEquals("Second")
  }

  @Test
  fun `focus stays on Show all after a refresh`() {
    val api = FakeTvApi()
    val token = mutableIntStateOf(0)
    val cards = row(resumeFile("a", "First"), resumeFile("b", "Second"))
    serve(api, order("resume"), mapOf("resume" to cards))
    mount(api, refreshToken = token)
    compose.waitForIdle()

    compose.onNodeWithTag(homeCardTag("a")).performKeyInput { pressKey(Key.DirectionRight) }
    compose.waitForIdle()
    compose.onNodeWithTag(homeCardTag("b")).performKeyInput { pressKey(Key.DirectionRight) }
    compose.waitForIdle()
    compose.onNodeWithTag(homeShowAllTag("resume")).assertIsFocused()

    serve(api, order("resume"), mapOf("resume" to cards))
    token.value = 1
    compose.waitForIdle()

    compose.onNodeWithTag(homeShowAllTag("resume")).assertIsFocused()
  }

  @Test
  fun `a child without the catalogue cannot reach it from a Show all card`() {
    val api = FakeTvApi()
    val catalog = "catalog:addon:movie:top"
    val actions = mutableListOf<HomeAction>()
    serve(
      api,
      order("recent", catalog),
      mapOf(
        "recent" to row(
          HomeCard.Recent(key = "file:d", path = "browse/New.mkv", label = "New"),
          hasMore = true,
        ),
        catalog to row(discovery("movie:tt1", "tt1")),
      ),
    )
    mount(api, onAction = { actions += it }, catalogue = false, child = true)
    compose.waitForIdle()

    compose.onNodeWithTag(homeCardTag("file:d")).performKeyInput { pressKey(Key.DirectionRight) }
    compose.waitForIdle()
    compose.onNodeWithTag(homeShowAllTag("recent")).assertIsFocused()
    compose.onNodeWithTag(homeShowAllTag("recent")).performKeyInput { pressKey(Key.DirectionCenter) }
    assertEquals(listOf(HomeAction.OpenSection(HomeSectionTarget.Library)), actions)

    compose.onNodeWithTag(homeShowAllTag("recent")).performKeyInput { pressKey(Key.DirectionDown) }
    compose.waitForIdle()
    compose.onNodeWithTag(homeCardTag("movie:tt1")).assertIsFocused()
    compose.onNodeWithTag(homeCardTag("movie:tt1")).performKeyInput { pressKey(Key.DirectionRight) }
    compose.waitForIdle()
    compose.onNodeWithTag(homeCardTag("movie:tt1")).assertIsFocused()
    compose.onNodeWithTag(homeShowAllTag(catalog)).assertDoesNotExist()
  }

  @Test
  fun `down then up returns to the card last focused in the first row`() {
    val api = FakeTvApi()
    serve(
      api,
      order("resume", "episodes"),
      mapOf(
        "resume" to row(resumeFile("a", "First"), resumeFile("b", "Second")),
        "episodes" to row(resumeFile("c", "Third")),
      ),
    )
    mount(api)
    compose.waitForIdle()

    compose.onNodeWithTag(homeCardTag("a")).performKeyInput { pressKey(Key.DirectionRight) }
    compose.onNodeWithTag(homeCardTag("b")).assertIsFocused()
    compose.onNodeWithTag(homeCardTag("b")).performKeyInput { pressKey(Key.DirectionDown) }
    compose.waitForIdle()
    compose.onNodeWithTag(homeCardTag("c")).assertIsFocused()
    compose.onNodeWithTag(homeCardTag("c")).performKeyInput { pressKey(Key.DirectionUp) }
    compose.waitForIdle()

    compose.onNodeWithTag(homeCardTag("b")).assertIsFocused()
  }

  @Test
  fun `the focused row stays inside the rows area as focus walks down eight rows`() {
    val api = FakeTvApi()
    val ids = listOf("resume", "favorites", "tonight", "episodes", "completed", "recent", "r7", "r8")
    serve(api, order(*ids.toTypedArray()), ids.associateWith { row(resumeFile(it, it)) })
    mount(api)
    compose.waitForIdle()

    var current = "resume"
    compose.onNodeWithTag(homeCardTag(current)).assertIsFocused()
    ids.drop(1).forEach { id ->
      compose.onNodeWithTag(homeCardTag(current)).performKeyInput { pressKey(Key.DirectionDown) }
      compose.waitForIdle()
      compose.onNodeWithTag(homeCardTag(id)).assertIsFocused()
      compose.onNodeWithTag(homeCardTag(id)).assertIsDisplayed()
      // The whole card, not just a sliver: the row is scrolled fully into the rows area.
      val root = compose.onRoot().fetchSemanticsNode().boundsInRoot
      val card = compose.onNodeWithTag(homeCardTag(id)).fetchSemanticsNode().boundsInRoot
      assertTrue(
        "card $id $card is not inside the root $root",
        card.left >= root.left && card.top >= root.top && card.right <= root.right && card.bottom <= root.bottom,
      )
      current = id
    }
  }

  @Test
  fun `a catalogue row is a placeholder until focus is one row above it`() {
    val api = FakeTvApi()
    val catalog = "catalog:addon:movie:top"
    serve(
      api,
      order("resume", catalog),
      mapOf(
        "resume" to row(resumeFile("a", "First")),
        catalog to row(discovery("movie:tt1", "tt1")),
      ),
    )
    mount(api)
    compose.waitForIdle()

    assertEquals(1, api.homeRequests.count { it == listOf(catalog) })
  }

  @Test
  fun `a partial catalogue row is retried at 2,5 s and stops after three`() {
    val api = FakeTvApi()
    val catalog = "catalog:addon:movie:top"
    serve(
      api,
      order("resume", catalog),
      mapOf(
        "resume" to row(resumeFile("a", "First")),
        catalog to row(discovery("movie:tt1", "tt1"), partial = true),
      ),
    )
    mount(api)
    compose.waitForIdle()
    assertEquals(1, api.homeRequests.count { it == listOf(catalog) })

    repeat(PARTIAL_RETRIES) {
      compose.mainClock.advanceTimeBy(PARTIAL_RETRY_MS + 100)
      compose.waitForIdle()
    }
    assertEquals(1 + PARTIAL_RETRIES, api.homeRequests.count { it == listOf(catalog) })

    compose.mainClock.advanceTimeBy(PARTIAL_RETRY_MS + 100)
    compose.waitForIdle()
    assertEquals(1 + PARTIAL_RETRIES, api.homeRequests.count { it == listOf(catalog) })
  }

  @Test
  fun `the D-pad reaches an error row and OK retries that row only`() {
    val api = FakeTvApi()
    serve(
      api,
      order("resume", "episodes", "tonight"),
      mapOf(
        "resume" to row(resumeFile("a", "First")),
        "episodes" to row(status = "error"),
        "tonight" to row(resumeFile("c", "Third")),
      ),
    )
    mount(api)
    compose.waitForIdle()

    compose.onNodeWithTag(homeCardTag("a")).assertIsFocused()
    compose.onNodeWithTag(homeCardTag("a")).performKeyInput { pressKey(Key.DirectionDown) }
    compose.waitForIdle()
    compose.onNodeWithText(context.getString(R.string.home_row_failed)).assertExists()
    compose.onNodeWithTag(homeRetryTag("episodes")).assertIsFocused()

    // The retry button does not trap the remote: DOWN still reaches the row below it.
    compose.onNodeWithTag(homeRetryTag("episodes")).performKeyInput { pressKey(Key.DirectionDown) }
    compose.waitForIdle()
    compose.onNodeWithTag(homeCardTag("c")).assertIsFocused()

    compose.onNodeWithTag(homeCardTag("c")).performKeyInput { pressKey(Key.DirectionUp) }
    compose.waitForIdle()
    compose.onNodeWithTag(homeRetryTag("episodes")).performKeyInput { pressKey(Key.DirectionCenter) }
    compose.waitForIdle()

    assertEquals(listOf("episodes"), api.homeRequests.last())
  }

  @Test
  fun `an error row in the first slot still gives the panel something to focus`() {
    val api = FakeTvApi()
    serve(api, order("resume"), mapOf("resume" to row(status = "error")))
    mount(api)
    compose.waitForIdle()

    compose.onNodeWithTag(homeRetryTag("resume")).assertIsFocused()
  }

  @Test
  fun `the D-pad reaches a partial row and its Try again retries it`() {
    val api = FakeTvApi()
    val catalog = "catalog:addon:movie:top"
    serve(
      api,
      order("resume", catalog),
      mapOf(
        "resume" to row(resumeFile("a", "First")),
        catalog to row(partial = true),
      ),
    )
    mount(api)
    compose.waitForIdle()

    compose.onNodeWithTag(homeCardTag("a")).performKeyInput { pressKey(Key.DirectionDown) }
    compose.waitForIdle()
    compose.onNodeWithText(context.getString(R.string.home_partial)).assertExists()
    compose.onNodeWithTag(homeRetryTag(catalog)).assertIsFocused()
    val before = api.homeRequests.count { it == listOf(catalog) }
    compose.onNodeWithTag(homeRetryTag(catalog)).performKeyInput { pressKey(Key.DirectionCenter) }
    compose.waitForIdle()

    assertEquals(before + 1, api.homeRequests.count { it == listOf(catalog) })
  }

  @Test
  fun `the whole page failure shows its panel and Try again recovers`() {
    val api = FakeTvApi()
    serve(api, order("resume"), mapOf("resume" to row(resumeFile("a", "First"))))
    api.failHome = true
    mount(api)
    compose.waitForIdle()

    compose.onNodeWithText(context.getString(R.string.tv_home_load_error)).assertExists()

    api.failHome = false
    compose.onNodeWithText(context.getString(R.string.home_retry)).performKeyInput { pressKey(Key.DirectionCenter) }
    compose.waitForIdle()

    compose.onNodeWithTag(homeCardTag("a")).assertIsFocused()
  }

  @Test
  fun `a refresh that fails keeps the page and asks again on its own`() {
    val api = FakeTvApi()
    val catalog = "catalog:addon:movie:top"
    serve(
      api,
      order("resume", catalog),
      mapOf("resume" to row(resumeFile("a", "First")), catalog to row(discovery("movie:tt1", "tt1"))),
    )
    val token = mutableIntStateOf(0)
    mount(api, refreshToken = token)
    compose.waitForIdle()

    api.failHome = true
    token.value = 1
    compose.waitForIdle()
    compose.onNodeWithText(context.getString(R.string.tv_home_load_error)).assertDoesNotExist()
    compose.onNodeWithTag(homeCardTag("a")).assertIsFocused()

    api.failHome = false
    serve(api, order("resume"), mapOf("resume" to row(resumeFile("b", "Second"))))
    shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(REFRESH_RETRY_MS.first() + 100))
    compose.waitForIdle()
    compose.onNodeWithTag(homeCardTag("b")).assertExists()
  }

  @Test
  fun `a row that fails on a refresh keeps the cards it had`() {
    val api = FakeTvApi()
    serve(api, order("resume"), mapOf("resume" to row(resumeFile("a", "First"))))
    val token = mutableIntStateOf(0)
    mount(api, refreshToken = token)
    compose.waitForIdle()

    serve(api, order("resume"), mapOf("resume" to row(status = "error")))
    token.value = 1
    compose.waitForIdle()
    compose.onNodeWithTag(homeCardTag("a")).assertIsFocused()

    serve(api, order("resume"), mapOf("resume" to row(resumeFile("b", "Second"))))
    shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(REFRESH_RETRY_MS.first() + 100))
    compose.waitForIdle()
    compose.onNodeWithTag(homeCardTag("b")).assertExists()
  }

  @Test
  fun `an account with every row empty shows the empty panel`() {
    val api = FakeTvApi()
    serve(api, order("resume", "favorites"), mapOf("resume" to row(), "favorites" to row()))
    mount(api)
    compose.waitForIdle()

    compose.onNodeWithText(context.getString(R.string.home_empty_title)).assertExists()
    compose.onNodeWithText(context.getString(R.string.home_empty_text)).assertExists()
  }

  // A server whose Home refuses an ordinary account: the panel names the reason instead of a
  // generic load error, and Try again keeps working.
  @Test
  fun `a refused home names the refusal`() {
    val api = FakeTvApi()
    api.homeFailure = cz.stremiooffline.tv.data.ApiFailure.Forbidden
    mount(api)
    compose.waitForIdle()

    compose.onNodeWithText(context.getString(R.string.tv_home_unavailable)).assertExists()
    compose.onNodeWithText(context.getString(R.string.tv_home_load_error)).assertDoesNotExist()
  }

  @Test
  fun `a home that is simply broken keeps the load error`() {
    val api = FakeTvApi()
    api.failHome = true
    mount(api)
    compose.waitForIdle()

    compose.onNodeWithText(context.getString(R.string.tv_home_load_error)).assertExists()
    compose.onNodeWithText(context.getString(R.string.tv_home_unavailable)).assertDoesNotExist()
  }

  @Test
  fun `the partial retry counter starts again when Home is entered again`() {
    val api = FakeTvApi()
    val catalog = "catalog:addon:movie:top"
    serve(
      api,
      order("resume", catalog),
      mapOf(
        "resume" to row(resumeFile("a", "First")),
        catalog to row(discovery("movie:tt1", "tt1"), partial = true),
      ),
    )
    val token = mutableIntStateOf(0)
    mount(api, refreshToken = token)
    compose.waitForIdle()

    compose.mainClock.advanceTimeBy(PARTIAL_RETRY_MS + 100)
    compose.waitForIdle()
    assertEquals(2, api.homeRequests.count { it == listOf(catalog) })

    token.value = 1
    compose.waitForIdle()
    val afterRefresh = api.homeRequests.count { it == listOf(catalog) }
    repeat(PARTIAL_RETRIES) {
      compose.mainClock.advanceTimeBy(PARTIAL_RETRY_MS + 100)
      compose.waitForIdle()
    }
    assertEquals(afterRefresh + PARTIAL_RETRIES, api.homeRequests.count { it == listOf(catalog) })
  }

  @Test
  fun `ok on a resume-file card opens the file detail directly`() {
    val api = FakeTvApi()
    serve(api, order("resume"), mapOf("resume" to row(resumeFile("a", "It", path = "browse/Films/It.mkv"))))
    val actions = mutableListOf<HomeAction>()
    mount(api, onAction = { actions += it })
    compose.waitForIdle()

    compose.onNodeWithTag(homeCardTag("a")).performKeyInput { pressKey(Key.DirectionCenter) }

    val action = actions.single() as HomeAction.OpenDetail
    assertEquals("It", action.detail.title)
    assertEquals("browse/Films/It.mkv", action.detail.files.single().path)
  }

  @Test
  fun `ok on a file favourite plays it`() {
    val api = FakeTvApi()
    serve(
      api,
      order("favorites"),
      mapOf("favorites" to row(HomeCard.Favorite(key = "file:c", path = "browse/c", itemKind = "file", label = "Fav"))),
    )
    val actions = mutableListOf<HomeAction>()
    mount(api, onAction = { actions += it })
    compose.waitForIdle()
    compose.onNodeWithTag(homeCardTag("file:c")).performKeyInput { pressKey(Key.DirectionCenter) }

    assertEquals(
      HomeAction.Play(PlayTarget(key = "file:browse/c", title = "Fav", resume = true, path = "browse/c")),
      actions.single(),
    )
  }

  @Test
  fun `ok on a folder favourite opens the library at that folder`() {
    val api = FakeTvApi()
    serve(
      api,
      order("favorites"),
      mapOf("favorites" to row(HomeCard.Favorite(key = "folder:f", path = "browse/Films", itemKind = "folder", label = "Films"))),
    )
    val actions = mutableListOf<HomeAction>()
    mount(api, onAction = { actions += it })
    compose.waitForIdle()
    compose.onNodeWithTag(homeCardTag("folder:f")).performKeyInput { pressKey(Key.DirectionCenter) }

    assertEquals(HomeAction.OpenLibrary("browse/Films"), actions.single())
  }

  @Test
  fun `ok on a catalogue favourite opens the catalogue detail`() {
    val api = FakeTvApi()
    serve(
      api,
      order("favorites"),
      mapOf(
        "favorites" to row(
          HomeCard.FavoriteCatalogue(key = "series:tt2", type = "series", id = "tt2", name = "Show", year = "2020"),
        ),
      ),
    )
    val actions = mutableListOf<HomeAction>()
    mount(api, onAction = { actions += it })
    compose.waitForIdle()
    compose.onNodeWithTag(homeCardTag("series:tt2")).performKeyInput { pressKey(Key.DirectionCenter) }

    val action = actions.single()
    assertTrue(action is HomeAction.OpenCatalog)
    val args = (action as HomeAction.OpenCatalog).args
    assertEquals("tt2", args.meta.id)
    assertEquals("series", args.type)
    assertEquals("", args.addonName)
  }

  @Test
  fun `ok on a completed card opens the file detail`() {
    val api = FakeTvApi()
    serve(
      api,
      order("completed"),
      mapOf("completed" to row(HomeCard.Completed(key = "file:b", title = "Done", path = "browse/Films/Done.mkv"))),
    )
    val actions = mutableListOf<HomeAction>()
    mount(api, onAction = { actions += it })
    compose.waitForIdle()

    compose.onNodeWithTag(homeCardTag("file:b")).performKeyInput { pressKey(Key.DirectionCenter) }

    val action = actions.single() as HomeAction.OpenDetail
    assertEquals("Done", action.detail.title)
    assertEquals("browse/Films/Done.mkv", action.detail.files.single().path)
  }

  @Test
  fun `ok on a recent card opens the file detail`() {
    val api = FakeTvApi()
    serve(
      api,
      order("recent"),
      mapOf("recent" to row(HomeCard.Recent(key = "file:d", path = "browse/New.mkv", label = "New"))),
    )
    val actions = mutableListOf<HomeAction>()
    mount(api, onAction = { actions += it })
    compose.waitForIdle()

    compose.onNodeWithTag(homeCardTag("file:d")).performKeyInput { pressKey(Key.DirectionCenter) }

    val action = actions.single() as HomeAction.OpenDetail
    assertEquals("New", action.detail.title)
    assertEquals("browse/New.mkv", action.detail.files.single().path)
  }

  @Test
  fun `ok on a tonight file plays it and a tonight folder opens the library`() {
    val api = FakeTvApi()
    serve(
      api,
      order("tonight"),
      mapOf(
        "tonight" to row(
          HomeCard.Tonight(key = "file:e", path = "browse/Ton.mkv", itemKind = "file", label = "Ton", year = "1999"),
          HomeCard.Tonight(key = "folder:f", path = "browse/Films", itemKind = "folder", label = "Films", year = "2001"),
        ),
      ),
    )
    val actions = mutableListOf<HomeAction>()
    mount(api, onAction = { actions += it })
    compose.waitForIdle()

    compose.onNodeWithTag(homeCardTag("file:e")).performKeyInput { pressKey(Key.DirectionCenter) }
    assertEquals(
      HomeAction.Play(PlayTarget(key = "file:browse/Ton.mkv", title = "Ton", resume = true, path = "browse/Ton.mkv")),
      actions.single(),
    )

    compose.onNodeWithTag(homeCardTag("file:e")).performKeyInput { pressKey(Key.DirectionRight) }
    compose.onNodeWithTag(homeCardTag("folder:f")).performKeyInput { pressKey(Key.DirectionCenter) }
    assertEquals(HomeAction.OpenLibrary("browse/Films"), actions.last())
  }

  @Test
  fun `ok on a resume-catalogue card opens the catalogue at its episode without playing`() {
    val api = FakeTvApi()
    serve(
      api,
      order("resume"),
      mapOf(
        "resume" to row(
          HomeCard.ResumeCatalogue(
            key = "series:x:1:2",
            title = "Show",
            type = "series",
            id = "tt1",
            name = "Show",
            season = 1,
            episode = 2,
          ),
        ),
      ),
    )
    val actions = mutableListOf<HomeAction>()
    mount(api, onAction = { actions += it })
    compose.waitForIdle()

    compose.onNodeWithTag(homeCardTag("series:x:1:2")).performKeyInput { pressKey(Key.DirectionCenter) }

    val action = actions.single() as HomeAction.OpenCatalog
    assertEquals("series", action.args.type)
    assertEquals("tt1", action.args.meta.id)
    assertEquals(ResumeEpisode("series:x:1:2", 1, 2), action.args.episode)
    assertEquals(false, action.args.autoPlay)
  }

  @Test
  fun `ok on an episode card opens the catalogue at the episode`() {
    val api = FakeTvApi()
    serve(
      api,
      order("episodes"),
      mapOf(
        "episodes" to row(
          HomeCard.Episode(key = "episode:f:v", type = "series", metaId = "tt2", name = "Show", season = 2, episode = 4),
        ),
      ),
    )
    val actions = mutableListOf<HomeAction>()
    mount(api, onAction = { actions += it })
    compose.waitForIdle()

    compose.onNodeWithTag(homeCardTag("episode:f:v")).performKeyInput { pressKey(Key.DirectionCenter) }

    val action = actions.single() as HomeAction.OpenCatalog
    assertEquals("series", action.args.type)
    assertEquals("tt2", action.args.meta.id)
    assertEquals(ResumeEpisode("episode:f:v", 2, 4), action.args.episode)
  }

  @Test
  fun `ok on a discovery card opens the catalogue title`() {
    val api = FakeTvApi()
    serve(api, order("tonight"), mapOf("tonight" to row(discovery("movie:tt3", "tt3", "Dis"))))
    val actions = mutableListOf<HomeAction>()
    mount(api, onAction = { actions += it })
    compose.waitForIdle()

    compose.onNodeWithTag(homeCardTag("movie:tt3")).performKeyInput { pressKey(Key.DirectionCenter) }

    val action = actions.single() as HomeAction.OpenCatalog
    assertEquals("movie", action.args.type)
    assertEquals("tt3", action.args.meta.id)
    assertNull(action.args.episode)
  }

  @Test
  fun `after returning the same card is focused, and a gone card leaves its neighbour`() {
    val api = FakeTvApi()
    val order = order("resume")
    serve(api, order, mapOf("resume" to row(resumeFile("a", "First"), resumeFile("b", "Second"), resumeFile("c", "Third"))))
    val token = mutableIntStateOf(0)
    mount(api, refreshToken = token)
    compose.waitForIdle()

    compose.onNodeWithTag(homeCardTag("a")).performKeyInput { pressKey(Key.DirectionRight) }
    compose.onNodeWithTag(homeCardTag("b")).assertIsFocused()

    token.value = 1
    compose.waitForIdle()
    compose.onNodeWithTag(homeCardTag("b")).assertIsFocused()

    // The server no longer returns the focused card; the neighbour in the same row takes over.
    serve(api, order, mapOf("resume" to row(resumeFile("a", "First"), resumeFile("c", "Third"))))
    token.value = 2
    compose.waitForIdle()
    assertEquals(3, api.homeRequests.count { it == listOf("resume") })
    compose.onNodeWithTag(homeCardTag("b")).assertDoesNotExist()
    compose.onNodeWithTag(homeCardTag("c")).assertIsFocused()
  }

  @Test
  fun `a card that moved along its row while a detail was open is still the one described`() {
    val api = FakeTvApi()
    serve(api, order("favorites"), mapOf("favorites" to row(discovery("b", "tt2"), discovery("c", "tt3"))))
    val token = mutableIntStateOf(0)
    mount(api, refreshToken = token)
    compose.waitForIdle()
    compose.onNodeWithTag(homeCardTag("b")).assertIsFocused()

    // Another device put a title in front of it.
    serve(api, order("favorites"), mapOf("favorites" to row(discovery("a", "tt1"), discovery("b", "tt2"), discovery("c", "tt3"))))
    token.value = 1
    compose.waitForIdle()
    step(1_000)

    compose.onNodeWithTag(homeCardTag("b")).assertIsFocused()
    compose.onNodeWithTag(TagBackdropTitle).assertTextEquals("b")
  }

  @Test
  fun `closing a detail over a scrolled row focuses the opened card, not the one peeking beside it`() {
    val api = FakeTvApi()
    val keys = listOf("a", "b", "c", "d", "e", "f", "g", "h")
    serve(api, order("resume"), mapOf("resume" to row(*keys.map { resumeFile(it, it) }.toTypedArray())))
    val token = mutableIntStateOf(0)
    var detail by mutableStateOf(false)
    compose.setContent {
      Box {
        HomeScreen(api = api, onAction = { detail = true }, onHint = {}, refreshToken = token.value, restoreToken = token.value)
        if (detail) {
          val focus = remember { FocusRequester() }
          LaunchedEffect(Unit) { focus.requestFocus() }
          Box(Modifier.fillMaxSize().focusRequester(focus).focusable())
        }
      }
    }
    compose.waitForIdle()
    listOf("a", "b", "c").forEach { key ->
      compose.onNodeWithTag(homeCardTag(key)).performKeyInput { pressKey(Key.DirectionRight) }
      compose.waitForIdle()
    }
    compose.onNodeWithTag(homeCardTag("d")).assertIsFocused().performKeyInput { pressKey(Key.DirectionCenter) }
    compose.waitForIdle()

    detail = false
    token.value = 1
    compose.waitForIdle()
    compose.onNodeWithTag(homeCardTag("d")).assertIsFocused()
  }

  private fun assertAtRowStart(rowId: String, key: String) {
    val row = compose.onNodeWithTag(homeRowTag(rowId)).getUnclippedBoundsInRoot()
    val card = compose.onNodeWithTag(homeCardTag(key)).getUnclippedBoundsInRoot()
    assertTrue("card $key at ${card.left} is not at the start of the row ${row.left}", card.left >= row.left && card.left - row.left < 40.dp)
  }

  @Test
  fun `a film started from another row shows at the start of Continue watching`() {
    val api = FakeTvApi()
    val order = order("resume", "recent")
    val watched = listOf("a", "b", "c", "d", "e", "f", "g", "h").map { resumeFile(it, it) }
    val recent = row(discovery("film", "tt1"))
    serve(api, order, mapOf("resume" to row(*watched.toTypedArray()), "recent" to recent))
    val token = mutableIntStateOf(0)
    mount(api, refreshToken = token)
    compose.waitForIdle()
    compose.onNodeWithTag(homeCardTag("a")).performKeyInput { pressKey(Key.DirectionDown) }
    compose.waitForIdle()
    compose.onNodeWithTag(homeCardTag("film")).assertIsFocused()

    serve(api, order, mapOf("resume" to row(resumeFile("new", "new"), *watched.toTypedArray()), "recent" to recent))
    token.value = 1
    compose.waitForIdle()

    assertAtRowStart("resume", "new")
    compose.onNodeWithTag(homeCardTag("film")).assertIsFocused().performKeyInput { pressKey(Key.DirectionUp) }
    compose.waitForIdle()
    compose.onNodeWithTag(homeCardTag("new")).assertIsFocused()
    assertAtRowStart("resume", "new")
  }

  @Test
  fun `a row left scrolled starts over once another card comes first`() {
    val api = FakeTvApi()
    val order = order("resume", "recent")
    val watched = listOf("a", "b", "c", "d", "e", "f", "g", "h").map { resumeFile(it, it) }
    val recent = row(discovery("film", "tt1"))
    serve(api, order, mapOf("resume" to row(*watched.toTypedArray()), "recent" to recent))
    val token = mutableIntStateOf(0)
    mount(api, refreshToken = token)
    compose.waitForIdle()
    listOf("a", "b", "c", "d").forEach { key ->
      compose.onNodeWithTag(homeCardTag(key)).performKeyInput { pressKey(Key.DirectionRight) }
      compose.waitForIdle()
    }
    compose.onNodeWithTag(homeCardTag("e")).performKeyInput { pressKey(Key.DirectionDown) }
    compose.waitForIdle()

    serve(api, order, mapOf("resume" to row(resumeFile("new", "new"), *watched.toTypedArray()), "recent" to recent))
    token.value = 1
    compose.waitForIdle()

    assertAtRowStart("resume", "new")
    compose.onNodeWithTag(homeCardTag("film")).performKeyInput { pressKey(Key.DirectionUp) }
    compose.waitForIdle()
    compose.onNodeWithTag(homeCardTag("new")).assertIsFocused()
  }

  @Test
  fun `a film added in front of the focused first card stays in view`() {
    val api = FakeTvApi()
    val watched = listOf("a", "b", "c", "d", "e", "f", "g", "h").map { resumeFile(it, it) }
    serve(api, order("resume"), mapOf("resume" to row(*watched.toTypedArray())))
    val token = mutableIntStateOf(0)
    mount(api, refreshToken = token)
    compose.waitForIdle()

    serve(api, order("resume"), mapOf("resume" to row(resumeFile("new", "new"), *watched.toTypedArray())))
    token.value = 1
    compose.waitForIdle()

    compose.onNodeWithTag(homeCardTag("a")).assertIsFocused()
    assertAtRowStart("resume", "new")
  }

  @Test
  fun `a card played from a scrolled row leads the row it moved to the front of`() {
    val api = FakeTvApi()
    val keys = listOf("a", "b", "c", "d", "e", "f", "g", "h")
    serve(api, order("resume"), mapOf("resume" to row(*keys.map { resumeFile(it, it) }.toTypedArray())))
    val token = mutableIntStateOf(0)
    mount(api, refreshToken = token)
    compose.waitForIdle()
    listOf("a", "b", "c", "d").forEach { key ->
      compose.onNodeWithTag(homeCardTag(key)).performKeyInput { pressKey(Key.DirectionRight) }
      compose.waitForIdle()
    }

    serve(api, order("resume"), mapOf("resume" to row(*(listOf("e") + (keys - "e")).map { resumeFile(it, it) }.toTypedArray())))
    token.value = 1
    compose.waitForIdle()

    compose.onNodeWithTag(homeCardTag("e")).assertIsFocused()
    assertAtRowStart("resume", "e")
  }

  @Test
  fun `a focused poster behind wide cards stays in view when another card comes first`() {
    val api = FakeTvApi()
    fun episode(key: String) = HomeCard.Remote(key = key, title = key, itemType = "episode")
    val cards = listOf(episode("a"), episode("b"), episode("c"), discovery("poster", "tt1")) +
      (1..8).map { discovery("p$it", "tt-$it") }
    serve(api, order("favorites"), mapOf("favorites" to row(*cards.toTypedArray())))
    val token = mutableIntStateOf(0)
    mount(api, refreshToken = token)
    compose.waitForIdle()
    listOf("a", "b", "c").forEach { key ->
      compose.onNodeWithTag(homeCardTag(key)).performKeyInput { pressKey(Key.DirectionRight) }
      compose.waitForIdle()
    }
    compose.onNodeWithTag(homeCardTag("poster")).assertIsFocused()

    serve(api, order("favorites"), mapOf("favorites" to row(episode("new"), *cards.toTypedArray())))
    token.value = 1
    compose.waitForIdle()

    compose.onNodeWithTag(homeCardTag("poster")).assertIsFocused()
    val row = compose.onNodeWithTag(homeRowTag("favorites")).getUnclippedBoundsInRoot()
    val card = compose.onNodeWithTag(homeCardTag("poster")).getUnclippedBoundsInRoot()
    assertTrue("the focused card ${card.left}..${card.right} left the row ${row.left}..${row.right}", card.left >= row.left && card.right <= row.right)
  }

  @Test
  fun `home never loads the downloads queue`() {
    val api = FakeTvApi()
    serve(api, order("resume"), mapOf("resume" to row(resumeFile("a", "First"))))
    mount(api)
    compose.waitForIdle()

    assertEquals(0, api.downloadsRequests)
  }

  // Found on the owner's server: the focused first card's left border and glow were cut off.
  @Test
  fun `the focused first card is not clipped by its row`() {
    val api = FakeTvApi()
    serve(api, order("resume"), mapOf("resume" to row(resumeFile("a", "First"), resumeFile("b", "Second"))))
    mount(api)
    compose.waitForIdle()

    compose.onNodeWithTag(homeCardTag("a")).assertIsFocused()
    val card = compose.onNodeWithTag(homeCardTag("a")).getBoundsInRoot()
    val row = compose.onNodeWithTag(homeRowTag("resume")).getBoundsInRoot()
    // A poster grows by 8 % on focus; the whole scaled card has to stay inside the row viewport.
    val half = (card.right - card.left) * 0.08f / 2
    assertTrue(
      "the scaled card ${card.left - half}..${card.right + half} does not fit the row ${row.left}..${row.right}",
      card.left - half >= row.left && card.right + half <= row.right,
    )
  }

  @Test
  fun `the Favourites row renders its items in the server's order`() {
    val api = FakeTvApi()
    serve(
      api,
      order("favorites"),
      mapOf(
        "favorites" to row(
          HomeCard.Favorite(key = "file:a", path = "browse/A.mkv", label = "A"),
          HomeCard.Favorite(key = "file:b", path = "browse/B.mkv", label = "B"),
        ),
      ),
    )
    mount(api)
    compose.waitForIdle()

    compose.onNodeWithTag(homeCardTag("file:a")).assertIsFocused()
    compose.onNodeWithTag(TagBackdropTitle).assertTextEquals("A")
    compose.onNodeWithTag(homeCardTag("file:a")).performKeyInput { pressKey(Key.DirectionRight) }
    compose.waitForIdle()
    compose.onNodeWithTag(homeCardTag("file:b")).assertIsFocused()
    compose.onNodeWithTag(TagBackdropTitle).assertTextEquals("B")
  }

  @Test
  fun `a favourites row of folders shows each folder's artwork`() {
    val urls = mutableListOf<String>()
    val api = object : FakeTvApi() {
      override fun url(path: String): String {
        urls += path
        return super.url(path)
      }
    }
    serve(
      api,
      order("favorites"),
      mapOf(
        "favorites" to row(
          HomeCard.Favorite(
            key = "folder:f",
            path = "browse/Films",
            itemKind = "folder",
            label = "Films",
            poster = "lib_1/Films/cover.jpg",
          ),
        ),
      ),
    )
    mount(api)
    compose.waitForIdle()

    compose.onNodeWithTag(homeCardTag("folder:f")).assertIsFocused()
    assertTrue("the folder poster was not resolved: $urls", "lib_1/Films/cover.jpg" in urls)
  }

  /** The text layout a tagged `Text` drew, so a test can see its lines and overflow. */
  private fun layoutOf(tag: String): TextLayoutResult {
    val results = mutableListOf<TextLayoutResult>()
    compose.onNodeWithTag(tag).fetchSemanticsNode().config[SemanticsActions.GetTextLayoutResult].action!!.invoke(results)
    return results.single()
  }

  /** Moves the virtual clock and lets the composition catch up. With auto-advance off a step
   *  shorter than the debounce really is shorter than the debounce, which a test can rely on. */
  private fun step(ms: Long) {
    compose.mainClock.advanceTimeBy(ms)
    repeat(3) { compose.mainClock.advanceTimeByFrame() }
    compose.waitForIdle()
  }

  private fun catalogueMeta() = MetaDto(
    id = "tt3",
    type = "movie",
    name = "Dis",
    description = "A quiet film about a loud room.",
    releaseInfo = "2019-05-01",
    genres = listOf("Drama", "Crime", "Mystery", "Thriller"),
    runtime = "1 h 42 min",
    imdbRating = JsonPrimitive("8.1"),
  )

  @Test
  fun `the hero asks the catalogue only after the debounce`() {
    val api = FakeTvApi()
    serve(api, order("tonight"), mapOf("tonight" to row(discovery("movie:tt3", "tt3"))))
    api.metaValues["movie:tt3"] = catalogueMeta()
    compose.mainClock.autoAdvance = false
    mount(api)
    step(100)

    assertEquals(0, api.metaRequests.size)

    step(HERO_META_DEBOUNCE_MS)

    assertEquals(listOf(Triple("movie", "tt3", null)), api.metaRequests)
  }

  @Test
  fun `moving across five cards quickly asks only the card focus lands on`() {
    val api = FakeTvApi()
    val cards = (1..5).map { discovery("movie:tt$it", "tt$it") }
    serve(api, order("tonight"), mapOf("tonight" to row(*cards.toTypedArray())))
    compose.mainClock.autoAdvance = false
    mount(api)
    step(100)

    // One burst of presses, so no card on the way is ever the settled one.
    compose.onNodeWithTag(homeCardTag("movie:tt1")).performKeyInput { repeat(4) { pressKey(Key.DirectionRight) } }
    compose.mainClock.advanceTimeByFrame()
    step(HERO_META_DEBOUNCE_MS)

    compose.onNodeWithTag(homeCardTag("movie:tt5")).assertIsFocused()
    assertEquals(listOf(Triple("movie", "tt5", null)), api.metaRequests)
  }

  @Test
  fun `moving across five cards quickly loads only the last backdrop`() {
    val api = FakeTvApi()
    val requested = mutableListOf<String>()
    val cards = (1..5).map { index ->
      discovery("movie:tt$index", "tt$index").copy(
        poster = "/poster/$index.jpg",
        wide = "/wide/$index.jpg",
      )
    }
    serve(api, order("tonight"), mapOf("tonight" to row(*cards.toTypedArray())))
    val imageLoader = loader(requested)
    compose.mainClock.autoAdvance = false
    compose.setContent {
      CompositionLocalProvider(LocalSessionImageLoader provides imageLoader) {
        HomeScreen(api = api, onAction = {}, onHint = {})
      }
    }
    step(100)

    compose.onNodeWithTag(homeCardTag("movie:tt1")).performKeyInput {
      repeat(4) { pressKey(Key.DirectionRight) }
    }
    step(100)
    assertEquals(listOf("http://server/wide/1.jpg"), requested.filter { "/wide/" in it })
    compose.onNodeWithTag(TagBackdropTitle).assertTextEquals("movie:tt5")

    step(HERO_META_DEBOUNCE_MS)
    compose.waitUntil(5_000) {
      requested.count { it == "http://server/wide/5.jpg" } == 1
    }
    assertEquals(listOf("http://server/wide/1.jpg", "http://server/wide/5.jpg"), requested.filter { "/wide/" in it })
  }

  @Test
  fun `returning to a visited card asks the catalogue nothing`() {
    val api = FakeTvApi()
    val cards = listOf(discovery("movie:tt1", "tt1"), discovery("movie:tt2", "tt2"))
    serve(api, order("tonight"), mapOf("tonight" to row(*cards.toTypedArray())))
    api.metaValues["movie:tt1"] = catalogueMeta().copy(id = "tt1")
    api.metaValues["movie:tt2"] = catalogueMeta().copy(id = "tt2")
    compose.mainClock.autoAdvance = false
    mount(api)
    step(100)

    step(HERO_META_DEBOUNCE_MS)
    assertEquals(listOf(Triple("movie", "tt1", null)), api.metaRequests)

    compose.onNodeWithTag(homeCardTag("movie:tt1")).performKeyInput { pressKey(Key.DirectionRight) }
    step(HERO_META_DEBOUNCE_MS)
    assertEquals(listOf(Triple("movie", "tt1", null), Triple("movie", "tt2", null)), api.metaRequests)

    compose.onNodeWithTag(homeCardTag("movie:tt2")).performKeyInput { pressKey(Key.DirectionLeft) }
    step(HERO_META_DEBOUNCE_MS)

    assertEquals(2, api.metaRequests.size)
  }

  @Test
  fun `the catalogue line and description appear once the title answers`() {
    val api = FakeTvApi()
    serve(api, order("tonight"), mapOf("tonight" to row(discovery("movie:tt3", "tt3"))))
    api.metaValues["movie:tt3"] = catalogueMeta()
    mount(api)
    compose.waitForIdle()

    compose.mainClock.advanceTimeBy(HERO_META_DEBOUNCE_MS + 200)
    compose.waitForIdle()

    compose.onNodeWithText("2019 · Drama · Crime · Mystery · 1 hr 42 min · ★ 8.1").assertExists()
    compose.onNodeWithText("A quiet film about a loud room.").assertExists()
  }

  @Test
  fun `a failing catalogue answer leaves the card's own line`() {
    val api = FakeTvApi()
    val card = HomeCard.ResumeCatalogue(
      key = "series:x:1:2",
      title = "Show",
      type = "series",
      id = "tt1",
      name = "Show",
      season = 1,
      episode = 2,
    )
    serve(api, order("resume"), mapOf("resume" to row(card)))
    mount(api)
    compose.waitForIdle()

    compose.mainClock.advanceTimeBy(HERO_META_DEBOUNCE_MS + 200)
    compose.waitForIdle()

    assertEquals(1, api.metaRequests.size)
    compose.onAllNodesWithText(card.episodeCodeText!!).onFirst().assertExists()
  }

  @Test
  fun `a forty character title keeps to two lines inside the wider column`() {
    val api = FakeTvApi()
    val title = "The Greatest Story Ever Told In One Line"
    assertEquals(40, title.length)
    serve(api, order("resume"), mapOf("resume" to row(resumeFile("a", title))))
    mount(api)
    compose.waitForIdle()

    val layout = layoutOf(TagBackdropTitle)
    assertTrue("the title took ${layout.lineCount} lines", layout.lineCount <= 2)
    assertFalse("the title overflowed its height", layout.didOverflowHeight)

    val root = compose.onRoot().fetchSemanticsNode().boundsInRoot
    val hero = compose.onNodeWithTag(TagBackdropHero).fetchSemanticsNode().boundsInRoot
    assertEquals("the hero column is not 62 % of the screen", root.width * 0.62f, hero.width, 2f)
    val titleBounds = compose.onNodeWithTag(TagBackdropTitle).fetchSemanticsNode().boundsInRoot
    assertTrue("the title $titleBounds escapes the hero $hero", titleBounds.left >= hero.left - 2f && titleBounds.right <= hero.right + 2f)
  }

  @Test
  fun `the hero keeps its height as the title metadata arrives`() {
    val api = FakeTvApi()
    serve(api, order("tonight"), mapOf("tonight" to row(discovery("movie:tt3", "tt3"))))
    api.metaValues["movie:tt3"] = catalogueMeta()
    // Hold the answer so the "before" bounds are read with the hero still bare.
    val gate = CompletableDeferred<Unit>()
    api.metaGates["movie:tt3"] = gate
    mount(api)
    compose.waitForIdle()
    val before = compose.onNodeWithTag(TagBackdropHero).fetchSemanticsNode().boundsInRoot

    gate.complete(Unit)
    compose.mainClock.advanceTimeBy(HERO_META_DEBOUNCE_MS + 200)
    compose.waitForIdle()

    compose.onNodeWithText("A quiet film about a loud room.").assertExists()
    val after = compose.onNodeWithTag(TagBackdropHero).fetchSemanticsNode().boundsInRoot
    assertEquals("the hero moved when the metadata arrived", before.height, after.height, 0.5f)
  }

  @Test
  fun `the hero shimmers until the focused title answers`() {
    val api = FakeTvApi()
    serve(api, order("tonight"), mapOf("tonight" to row(discovery("movie:tt3", "tt3"))))
    api.metaValues["movie:tt3"] = catalogueMeta()
    val gate = CompletableDeferred<Unit>()
    api.metaGates["movie:tt3"] = gate
    mount(api)
    compose.waitForIdle()

    compose.onNodeWithTag(TagHeroMetaLoading).assertExists()

    // The ask is out and still unanswered: the placeholder stays where the line and the
    // description will land.
    compose.mainClock.advanceTimeBy(HERO_META_DEBOUNCE_MS + 200)
    compose.waitForIdle()
    assertEquals(listOf(Triple("movie", "tt3", null)), api.metaRequests)
    compose.onNodeWithTag(TagHeroMetaLoading).assertExists()

    gate.complete(Unit)
    compose.waitForIdle()

    compose.onNodeWithTag(TagHeroMetaLoading).assertDoesNotExist()
    compose.onNodeWithText("A quiet film about a loud room.").assertExists()
  }

  @Test
  fun `a remote film in the Continue watching row is drawn as a wide card`() {
    val api = FakeTvApi()
    val remote = HomeCard.Remote(
      key = "remote:1",
      title = "Heat",
      provider = "jellyfin",
      libraryId = "rlibA",
      libraryName = "Filmy",
      itemId = "iA",
      itemType = "movie",
    )
    serve(api, order("resume"), mapOf("resume" to row(remote)))
    mount(api)
    compose.waitForIdle()

    val card = compose.onNodeWithTag(homeCardTag("remote:1")).getBoundsInRoot()
    val width = card.right - card.left
    val height = card.bottom - card.top
    assertTrue("the card is $width x $height, not a wide one", width > height)
  }

  @Test
  fun `ok on a remote continue card opens its detail without auto-playing`() {
    val api = FakeTvApi()
    val remote = HomeCard.Remote(
      key = "remote:1",
      title = "Heat",
      provider = "jellyfin",
      libraryId = "rlibA",
      libraryName = "Filmy",
      itemId = "iA",
      itemType = "movie",
    )
    serve(api, order("resume"), mapOf("resume" to row(remote)))
    val actions = mutableListOf<HomeAction>()
    mount(api, onAction = { actions += it })
    compose.waitForIdle()

    compose.onNodeWithTag(homeCardTag("remote:1")).performKeyInput { pressKey(Key.DirectionCenter) }

    val action = actions.single() as HomeAction.OpenRemote
    assertEquals("rlibA", action.data.libraryId)
    assertEquals("iA", action.data.item.id)
    assertFalse(action.data.autoPlay)
  }

  @Test
  fun `the first two catalogue rows are asked right after the built-in rows`() {
    val api = FakeTvApi()
    val top = "catalog:cinemeta:movie:top"
    val popular = "catalog:cinemeta:series:popular"
    val later = "catalog:cinemeta:movie:later"
    serve(
      api,
      order("resume", top, popular, later),
      mapOf("resume" to row(resumeFile("a", "First")), top to row(discovery("movie:tt1", "tt1"))),
    )
    mount(api)
    compose.waitForIdle()

    assertEquals(1, api.homeRequests.count { it == listOf(top, popular) })
  }

  @Test
  fun `a library card shows its own subtitle and asks the catalogue for nothing`() {
    val api = FakeTvApi()
    val card = HomeCard.ResumeFile(key = "a", title = "First", subtitle = "Films/First.mkv", path = "browse/a", progress = null)
    serve(api, order("resume"), mapOf("resume" to row(card)))
    mount(api)
    compose.waitForIdle()
    compose.mainClock.advanceTimeBy(HERO_META_DEBOUNCE_MS + 200)
    compose.waitForIdle()

    assertTrue(api.metaRequests.isEmpty())
    // The hero and the card caption both carry the line now that the card has no Resume word.
    compose.onAllNodesWithText("Films/First.mkv").onFirst().assertExists()
  }

  @Test
  fun `the hero asks the catalogue in the account's language, read once`() {
    val api = FakeTvApi()
    api.settingsValue = SettingsResponse(uiLanguage = "cs")
    val cards = listOf(discovery("movie:tt1", "tt1"), discovery("movie:tt2", "tt2"))
    serve(api, order("tonight"), mapOf("tonight" to row(*cards.toTypedArray())))
    api.metaValues["movie:tt1"] = catalogueMeta().copy(id = "tt1")
    api.metaValues["movie:tt2"] = catalogueMeta().copy(id = "tt2")
    compose.mainClock.autoAdvance = false
    mount(api)
    step(100)

    step(HERO_META_DEBOUNCE_MS)
    compose.onNodeWithTag(homeCardTag("movie:tt1")).performKeyInput { pressKey(Key.DirectionRight) }
    step(HERO_META_DEBOUNCE_MS)

    assertEquals(listOf(Triple("movie", "tt1", "cs"), Triple("movie", "tt2", "cs")), api.metaRequests)
    assertEquals(1, api.settingsCalls)
  }

  @Test
  fun `a failing settings read leaves the hero's language unset`() {
    val api = object : FakeTvApi() {
      override suspend fun settings(): SettingsResponse = throw ApiError(ApiFailure.Generic)
    }
    serve(api, order("tonight"), mapOf("tonight" to row(discovery("movie:tt3", "tt3"))))
    api.metaValues["movie:tt3"] = catalogueMeta()
    compose.mainClock.autoAdvance = false
    mount(api)
    step(100)

    step(HERO_META_DEBOUNCE_MS)

    assertEquals(listOf(Triple("movie", "tt3", null)), api.metaRequests)
  }

  @Test
  fun `catalogue rows name their type so twin names are told apart`() {
    val api = FakeTvApi()
    val movie = "catalog:cinemeta:movie:popular"
    val series = "catalog:cinemeta:series:popular"
    serve(
      api,
      listOf(HomeOrderEntry(movie, "Cinemeta · Popular"), HomeOrderEntry(series, "Cinemeta · Popular")),
      mapOf(
        movie to row(discovery("movie:tt1", "tt1")),
        series to row(HomeCard.Discovery(key = "series:tt2", type = "series", id = "tt2", name = "Show", title = "Show")),
      ),
    )
    mount(api)
    compose.waitForIdle()

    compose.onNodeWithText("Cinemeta · Popular (movie)").assertExists()
    compose.onNodeWithText("Cinemeta · Popular (series)").assertExists()
  }
}
