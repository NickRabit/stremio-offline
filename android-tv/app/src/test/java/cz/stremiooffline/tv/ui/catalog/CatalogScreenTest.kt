@file:OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)

package cz.stremiooffline.tv.ui.catalog

import org.robolectric.shadows.ShadowLooper
import cz.stremiooffline.tv.data.ApiFailure
import cz.stremiooffline.tv.data.ApiError
import android.content.Intent
import android.content.Context
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.assertIsNotFocused
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasScrollAction
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.isFocused
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.pressKey
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import cz.stremiooffline.tv.data.CatalogDto
import cz.stremiooffline.tv.data.CatalogExtraDto
import cz.stremiooffline.tv.data.MetaDto
import cz.stremiooffline.tv.data.SearchScope
import cz.stremiooffline.tv.ui.FakeTvApi
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class CatalogScreenTest {

  @get:Rule val compose = createEmptyComposeRule()

  private lateinit var scenario: ActivityScenario<ComponentActivity>
  private var host: ComponentActivity? = null

  private val context: Context get() = ApplicationProvider.getApplicationContext()

  @Before
  fun launchHost() {
    scenario = ActivityScenario.launch(
      Intent(ApplicationProvider.getApplicationContext(), ComponentActivity::class.java)
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
    )
  }

  @After
  fun closeHost() {
    scenario.close()
  }

  private fun feature(name: String, addonKey: String = "a", id: String = "top", genres: List<String> = emptyList()) =
    CatalogDto(addonKey = addonKey, addonName = name, type = "movie", id = id, name = name, extra = genreExtra(genres))

  private fun genreExtra(genres: List<String>): List<CatalogExtraDto>? =
    if (genres.isEmpty()) null else listOf(CatalogExtraDto(name = "genre", options = genres))

  private fun requiredGenreExtra(genres: List<String>): List<CatalogExtraDto> =
    listOf(CatalogExtraDto(name = "genre", isRequired = true, options = genres))

  private fun meta(id: String, name: String = id, type: String = "movie") = MetaDto(id = id, type = type, name = name)

  private fun mount(
    api: FakeTvApi,
    onOpenDetail: (CatalogDetailArgs) -> Unit = {},
    onOpenSearch: (SearchScope) -> Unit = {},
    openCatalog: CatalogRef? = null,
    onOpenCatalogConsumed: () -> Unit = {},
  ) {
    scenario.onActivity { activity ->
      host = activity
      activity.setContent {
        CatalogScreen(
          api = api,
          onOpenDetail = onOpenDetail,
          onOpenSearch = onOpenSearch,
          imageUrl = { null },
          openCatalog = openCatalog,
          onOpenCatalogConsumed = onOpenCatalogConsumed,
        )
      }
    }
  }

  // Every interaction goes through the remote: a key at the root reaches whatever holds focus.
  private fun press(key: Key) {
    compose.onRoot().performKeyInput { pressKey(key) }
    compose.waitForIdle()
  }

  private fun focused(tag: String): Boolean =
    compose.onAllNodes(isFocused()).fetchSemanticsNodes()
      .any { it.config.getOrElse(SemanticsProperties.TestTag) { "" } == tag }

  private fun focusBy(tag: String, key: Key, times: Int = 8) {
    repeat(times) {
      if (focused(tag)) return
      press(key)
    }
    compose.onNodeWithTag(tag).assertIsFocused()
  }

  @Test
  fun `chips focus left and right`() {
    val api = FakeTvApi()
    api.catalogsValue = listOf(feature("Open Movies"))
    api.catalogPages["a"] = listOf(listOf(meta("tt1")))
    mount(api)
    compose.waitForIdle()

    compose.onNodeWithTag(TagCatalogChip).assertIsFocused()
    press(Key.DirectionLeft)
    compose.onNodeWithTag(TagCatalogSearchChip).assertIsFocused()
    press(Key.DirectionRight)
    compose.onNodeWithTag(TagCatalogChip).assertIsFocused()
  }

  @Test
  fun `the catalog chip opens the panel and choosing one reloads the grid and returns focus`() {
    val api = FakeTvApi()
    api.catalogsValue = listOf(feature("Open Movies", addonKey = "a"), feature("Films", addonKey = "b", id = "films"))
    api.catalogPages["a"] = listOf(listOf(meta("ttA", name = "Alpha")))
    api.catalogPages["b"] = listOf(listOf(meta("ttB", name = "Beta")))
    mount(api)
    compose.waitForIdle()

    compose.onNodeWithTag(TagCatalogChip).assertIsFocused()
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagCatalogPanel).assertExists()
    // The panel moves the remote into itself, onto the chosen catalogue.
    compose.onNodeWithTag(catalogOptionTag(0)).assertIsFocused()
    press(Key.DirectionDown)
    compose.onNodeWithTag(catalogOptionTag(1)).assertIsFocused()

    press(Key.DirectionCenter)

    compose.onNodeWithTag(posterTag(meta("ttB", name = "Beta"))).assertExists()
    compose.onNodeWithTag(TagCatalogChip).assertIsFocused()
  }

  @Test
  fun `a catalogue chosen from Home opens its own grid`() {
    val api = FakeTvApi()
    api.catalogsValue = listOf(
      feature("Open Movies", addonKey = "a"),
      feature("Films", addonKey = "b", id = "films"),
    )
    api.catalogPages["a"] = listOf(listOf(meta("ttA", name = "Alpha")))
    api.catalogPages["b"] = listOf(listOf(meta("ttB", name = "Beta")))
    mount(api, openCatalog = CatalogRef("b", "movie", "films"))
    compose.waitForIdle()

    assertEquals("b", api.catalogRequests.last().addonKey)
    compose.onNodeWithTag(posterTag(meta("ttB", name = "Beta"))).assertExists()
  }

  @Test
  fun `the catalog panel keeps the remote inside itself`() {
    val api = FakeTvApi()
    api.catalogsValue = listOf(feature("Open Movies"))
    api.catalogPages["a"] = listOf(listOf(meta("ttA", name = "Alpha")))
    mount(api)
    compose.waitForIdle()

    press(Key.DirectionCenter)
    compose.onNodeWithTag(catalogOptionTag(0)).assertIsFocused()
    press(Key.DirectionLeft)

    compose.onNodeWithTag(catalogOptionTag(0)).assertIsFocused()
    compose.onNodeWithTag(TagCatalogChip).assertIsNotFocused()
  }

  @Test
  fun `back closes the panel without changing the grid`() {
    val api = FakeTvApi()
    api.catalogsValue = listOf(feature("Open Movies"))
    api.catalogPages["a"] = listOf(listOf(meta("ttA", name = "Alpha")))
    mount(api)
    compose.waitForIdle()

    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagCatalogPanel).assertExists()

    host!!.onBackPressedDispatcher.onBackPressed()
    compose.waitForIdle()

    compose.onNodeWithTag(TagCatalogPanel).assertDoesNotExist()
    compose.onNodeWithTag(posterTag(meta("ttA", name = "Alpha"))).assertExists()
    compose.onNodeWithTag(TagCatalogChip).assertIsFocused()
  }

  @Test
  fun `the genre chip asks the catalogue for the chosen genre`() {
    val api = FakeTvApi()
    api.catalogsValue = listOf(feature("Open Movies", genres = listOf("Action", "Comedy")))
    api.catalogPages["a"] = listOf(listOf(meta("ttA", name = "Alpha")))
    mount(api)
    compose.waitForIdle()

    press(Key.DirectionRight)
    compose.onNodeWithTag(TagCatalogGenreChip).assertIsFocused()
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagGenreAll).assertIsFocused()
    press(Key.DirectionDown)
    compose.onNodeWithTag(genreOptionTag(0)).assertIsFocused()
    press(Key.DirectionCenter)

    assertEquals("Action", api.catalogRequests.last().genre)
    compose.onNodeWithTag(TagCatalogGenreChip).assertIsFocused()
  }

  @Test
  fun `the genre panel opens on the chosen genre, not on All`() {
    val api = FakeTvApi()
    api.catalogsValue = listOf(feature("Open Movies", genres = listOf("Action", "Comedy")))
    api.catalogPages["a"] = listOf(listOf(meta("ttA", name = "Alpha")))
    mount(api)
    compose.waitForIdle()

    press(Key.DirectionRight)
    press(Key.DirectionCenter)
    press(Key.DirectionDown)
    press(Key.DirectionCenter)
    assertEquals("Action", api.catalogRequests.last().genre)

    // Open the panel again; the chosen genre is where the remote lands.
    press(Key.DirectionCenter)
    compose.onNodeWithTag(genreOptionTag(0)).assertIsFocused()
  }

  @Test
  fun `focus reaching the last row asks for the next skip`() {
    val api = FakeTvApi()
    api.catalogsValue = listOf(feature("Open Movies"))
    api.catalogPages["a"] = listOf((1..7).map { meta("tt$it") }, listOf(meta("tt8")))
    mount(api)
    compose.waitForIdle()

    press(Key.DirectionDown)
    // Six columns here, so the seventh poster starts the last row.
    press(Key.DirectionDown)
    compose.onNodeWithTag(posterTag(meta("tt7"))).assertIsFocused()

    assertEquals(7, api.catalogRequests.last().skip)
  }

  @Test
  fun `the error state shows Try again and retries`() {
    val api = FakeTvApi()
    api.catalogsValue = listOf(feature("Open Movies"))
    api.failCatalog = true
    mount(api)
    compose.waitForIdle()

    compose.onNodeWithTag(TagCatalogRetry).assertIsDisplayed()

    api.failCatalog = false
    api.catalogPages["a"] = listOf(listOf(meta("ttA", name = "Alpha")))
    focusBy(TagCatalogRetry, Key.DirectionDown)
    press(Key.DirectionCenter)

    compose.onNodeWithTag(posterTag(meta("ttA", name = "Alpha"))).assertExists()
  }

  @Test
  fun `a catalogue the server was away for comes back by itself with the remote in place`() {
    val api = object : FakeTvApi() {
      override suspend fun catalog(addonKey: String, type: String, id: String, skip: Int, genre: String?): List<MetaDto> {
        if (serverAway) throw ApiError(ApiFailure.Unreachable)
        return super.catalog(addonKey, type, id, skip, genre)
      }
    }
    api.catalogsValue = listOf(feature("Open Movies"))
    api.catalogPages["a"] = listOf(listOf(meta("ttA", name = "Alpha")))
    api.serverAway = true
    mount(api)
    compose.waitForIdle()
    focusBy(TagCatalogRetry, Key.DirectionDown)

    api.serverAway = false
    compose.mainClock.advanceTimeBy(5_000)
    ShadowLooper.idleMainLooper(5_000, java.util.concurrent.TimeUnit.MILLISECONDS)
    compose.waitForIdle()
    compose.onNodeWithTag(posterTag(meta("ttA", name = "Alpha"))).assertExists()
    compose.onNodeWithTag(TagCatalogChip).assertIsFocused()
  }

  @Test
  fun `twin catalogues say which one is films and which series`() {
    val api = FakeTvApi()
    api.catalogsValue = listOf(
      feature("Popular", addonKey = "a"),
      feature("Popular", addonKey = "a", id = "top-series").copy(type = "series"),
    )
    api.catalogPages["a"] = listOf(listOf(meta("tt1")))
    mount(api)
    compose.waitForIdle()

    compose.onNodeWithTag(TagCatalogChip).assertIsFocused().assertTextContains("(movie)", substring = true)
    press(Key.DirectionCenter)
    compose.onNodeWithTag(catalogOptionTag(0)).assertTextContains("(movie)", substring = true)
    compose.onNodeWithTag(catalogOptionTag(1)).assertTextContains("(series)", substring = true)
  }

  @Test
  fun `catalogues are grouped under indented addon headers`() {
    val api = FakeTvApi()
    api.catalogsValue = listOf(
      feature("Popular", addonKey = "a"),
      feature("New", addonKey = "a", id = "new"),
      feature("Films", addonKey = "b", id = "films"),
    )
    mount(api)
    compose.waitForIdle()

    compose.onNodeWithTag(TagCatalogChip)
      .assertTextContains("Popular · Popular (movie)", substring = true)
    press(Key.DirectionCenter)

    compose.onNodeWithTag(catalogHeaderTag("a")).assertExists()
    compose.onNodeWithTag(catalogHeaderTag("b")).assertExists()
    compose.onNodeWithText("Popular").assertExists()
    compose.onNodeWithText("Films").assertExists()

    val optionText = compose.onNodeWithTag(catalogOptionTag(0))
      .fetchSemanticsNode().config[SemanticsProperties.Text].joinToString("") { it.text }
    assertFalse(optionText, optionText.contains(" · "))
    val headerLeft = compose.onNodeWithTag(catalogHeaderTag("a")).getUnclippedBoundsInRoot().left
    val optionLeft = compose.onNodeWithTag(catalogOptionTag(0)).getUnclippedBoundsInRoot().left
    assertTrue("catalogue option should be indented from its addon header", optionLeft > headerLeft)
  }

  @Test
  fun `D-pad Down crosses from one addon group to the next`() {
    val api = FakeTvApi()
    api.catalogsValue = listOf(
      feature("Popular", addonKey = "a"),
      feature("New", addonKey = "a", id = "new"),
      feature("Films", addonKey = "b", id = "films"),
    )
    api.catalogPages["a"] = listOf(listOf(meta("ttA", name = "Alpha")))
    api.catalogPages["b"] = listOf(listOf(meta("ttB", name = "Beta")))
    mount(api)
    compose.waitForIdle()

    press(Key.DirectionCenter)
    press(Key.DirectionDown)
    compose.onNodeWithTag(catalogOptionTag(1)).assertIsFocused()
    press(Key.DirectionDown)
    compose.onNodeWithTag(catalogOptionTag(2)).assertIsFocused()
    press(Key.DirectionCenter)

    compose.onNodeWithTag(posterTag(meta("ttB", name = "Beta"))).assertExists()
  }

  @Test
  fun `the catalogue picker offers no My list row`() {
    val api = FakeTvApi()
    api.catalogsValue = listOf(feature("Open Movies"))
    api.catalogPages["a"] = listOf(listOf(meta("ttA", name = "Alpha")))
    mount(api)
    compose.waitForIdle()

    press(Key.DirectionCenter)

    compose.onNodeWithTag(catalogOptionTag(0)).assertExists()
    compose.onNodeWithText("★ My list", substring = true).assertDoesNotExist()
  }

  @Test
  fun `the Hledat chip hands the catalogue it shows to Search`() {
    val api = FakeTvApi()
    api.catalogsValue = listOf(
      feature("Open Movies", addonKey = "a", id = "top"),
      feature("Films", addonKey = "b", id = "films"),
    )
    api.catalogPages["a"] = listOf(listOf(meta("ttA", name = "Alpha")))
    api.catalogPages["b"] = listOf(listOf(meta("ttB", name = "Beta")))
    val scopes = mutableListOf<SearchScope>()
    mount(api, onOpenSearch = { scopes += it })
    compose.waitForIdle()

    // Pick the second catalogue, so the handover is not just the default one.
    press(Key.DirectionCenter)
    press(Key.DirectionDown)
    press(Key.DirectionCenter)
    press(Key.DirectionLeft)
    compose.onNodeWithTag(TagCatalogSearchChip).assertIsFocused()
    press(Key.DirectionCenter)

    assertEquals(listOf(SearchScope(addonKey = "b", catalogType = "movie", catalogId = "films")), scopes)
  }

  @Test
  fun `a required genre opens on its first one and does not offer All`() {
    val api = FakeTvApi()
    api.catalogsValue = listOf(
      CatalogDto(
        addonKey = "a",
        addonName = "Open Movies",
        type = "movie",
        id = "top",
        name = "Open Movies",
        extra = requiredGenreExtra(listOf("Drama", "Comedy")),
      ),
    )
    api.catalogPages["a"] = listOf(listOf(meta("ttA", name = "Alpha")))
    mount(api)
    compose.waitForIdle()

    compose.onNodeWithTag(TagCatalogGenreChip)
      .assertTextContains("Drama", substring = true)
    assertEquals("Drama", api.catalogRequests.first().genre)

    press(Key.DirectionRight)
    compose.onNodeWithTag(TagCatalogGenreChip).assertIsFocused()
    press(Key.DirectionCenter)
    compose.onNodeWithTag(genreOptionTag(0)).assertIsFocused()
    compose.onNodeWithTag(TagGenreAll).assertDoesNotExist()
  }

  @Test
  fun `an empty catalogue shows nothing under the chips`() {
    val api = FakeTvApi()
    api.catalogsValue = listOf(feature("Open Movies"))
    api.catalogPages["a"] = listOf(emptyList())
    mount(api)
    compose.waitForIdle()

    compose.onNodeWithText(context.getString(cz.stremiooffline.tv.R.string.detail_row_empty)).assertDoesNotExist()
  }

  @Test
  fun `returning from a poster that scrolled away focuses that poster`() {
    val api = FakeTvApi()
    api.catalogsValue = listOf(feature("Open Movies"))
    api.catalogPages["a"] = listOf((1..30).map { meta("tt$it", "Title $it") })
    val opened = mutableListOf<String>()
    val token = mutableIntStateOf(0)
    scenario.onActivity { activity ->
      activity.setContent {
        CatalogScreen(
          api = api,
          onOpenDetail = { opened += it.meta.id },
          onOpenSearch = {},
          imageUrl = { null },
          restoreToken = token.intValue,
        )
      }
    }
    compose.waitUntil(5_000) { focused(TagCatalogChip) }

    press(Key.DirectionDown)
    val first = posterTag(meta("tt1"))
    compose.onNodeWithTag(first).assertIsFocused()
    repeat(4) { press(Key.DirectionDown) }
    val far = posterTag(meta("tt25"))
    compose.onNodeWithTag(far).assertIsFocused()
    press(Key.DirectionCenter)
    assertEquals(listOf("tt25"), opened)

    // Scrolling back to the top keeps the focused card in the tree until focus leaves it.
    compose.onNode(hasScrollAction()).performScrollToNode(hasTestTag(first))
    compose.waitForIdle()
    compose.onNodeWithTag(first).performSemanticsAction(SemanticsActions.RequestFocus)
    compose.waitForIdle()
    compose.onNodeWithTag(first).assertIsFocused()
    compose.onNodeWithTag(far).assertDoesNotExist()

    token.intValue = 1
    compose.waitUntil(5_000) { focused(far) }
    compose.onNodeWithTag(far).assertIsFocused()
  }
}
