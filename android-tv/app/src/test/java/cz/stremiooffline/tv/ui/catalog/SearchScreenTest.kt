@file:OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)

package cz.stremiooffline.tv.ui.catalog

import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.input.key.Key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertIsNotFocused
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.getBoundsInRoot
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.isFocused
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performImeAction
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.pressKey
import androidx.compose.ui.unit.dp
import cz.stremiooffline.tv.data.MetaDto
import cz.stremiooffline.tv.data.RecentSearchDto
import cz.stremiooffline.tv.data.SearchStateDto
import cz.stremiooffline.tv.data.SearchScope
import cz.stremiooffline.tv.data.SearchResultDto
import cz.stremiooffline.tv.data.SearchableCatalogDto
import cz.stremiooffline.tv.ui.FakeTvApi
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class SearchScreenTest {

  @get:Rule val compose = createComposeRule()

  private fun meta(id: String, name: String = id) = MetaDto(id = id, type = "movie", name = name)

  private var scope = mutableStateOf(SearchScope())

  private fun searchable(
    addonKey: String,
    addonName: String,
    type: String = "movie",
    id: String = "top",
    name: String = id,
    globalSearch: Boolean = true,
  ) = SearchableCatalogDto(addonKey, addonName, globalSearch, type, id, name)

  private fun mount(api: FakeTvApi, initial: SearchScope = SearchScope()) {
    scope = mutableStateOf(initial)
    compose.setContent {
      SearchScreen(
        api = api,
        scope = scope.value,
        onScopeChange = { scope.value = it },
        onOpenDetail = {},
        imageUrl = { null },
      )
    }
  }

  private fun type(query: String) {
    focusBy(TagSearchField, Key.DirectionLeft)
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagSearchInput).performTextInput(query)
    compose.onNodeWithTag(TagSearchInput).performImeAction()
    compose.waitForIdle()
  }

  private fun recent(vararg queries: String): List<RecentSearchDto> = queries.map { RecentSearchDto(it, "now") }

  private fun press(key: Key) {
    compose.onRoot().performKeyInput { pressKey(key) }
    compose.waitForIdle()
  }

  private fun focused(tag: String): Boolean =
    compose.onAllNodes(isFocused()).fetchSemanticsNodes()
      .any { it.config.getOrElse(SemanticsProperties.TestTag) { "" } == tag }

  private fun focusBy(tag: String, key: Key, times: Int = 10) {
    repeat(times) {
      if (focused(tag)) return
      press(key)
    }
    compose.onNodeWithTag(tag).assertIsFocused()
  }

  @Test
  fun `the field takes focus without opening the IME`() {
    mount(FakeTvApi())
    compose.waitForIdle()

    compose.onNodeWithTag(TagSearchField).assertIsFocused()
    compose.onNodeWithText("Type a title, then press Done.").assertExists()
  }

  @Test
  fun `the recent searches are under the field while it is empty`() {
    val api = FakeTvApi()
    api.searchStateValue = SearchStateDto(recent = recent("Heat", "Ronin"))
    mount(api)
    compose.waitForIdle()

    compose.onNodeWithText("Recent search").assertExists()
    compose.onNodeWithTag(recentSearchTag("Heat")).assertExists()
    compose.onNodeWithTag(recentSearchTag("Ronin")).assertExists()
  }

  @Test
  fun `down from the field enters the first recent search`() {
    val api = FakeTvApi()
    api.searchStateValue = SearchStateDto(recent = recent("Heat", "Ronin"))
    mount(api)
    compose.waitForIdle()

    press(Key.DirectionDown)

    compose.onNodeWithTag(recentSearchTag("Heat")).assertIsFocused()
  }

  @Test
  fun `up from the first row returns to the field`() {
    val api = FakeTvApi()
    api.searchStateValue = SearchStateDto(recent = recent("Heat", "Ronin"))
    mount(api)
    compose.waitForIdle()

    press(Key.DirectionDown)
    press(Key.DirectionUp)

    compose.onNodeWithTag(TagSearchField).assertIsFocused()
  }

  @Test
  fun `OK on a recent search fills the field and runs it`() {
    val api = FakeTvApi()
    api.searchStateValue = SearchStateDto(recent = recent("Heat", "Ronin"))
    api.searchPages[""] = SearchResultDto(items = listOf(meta("tt9", "Heat")), cursor = "", hasMore = false)
    mount(api)
    compose.waitForIdle()

    press(Key.DirectionDown)
    press(Key.DirectionCenter)
    compose.waitForIdle()

    compose.onNodeWithTag(TagSearchInput).assertTextContains("Heat", substring = true)
    assertEquals("Heat", api.searchRequests.last().query)
    compose.onNodeWithTag(TagSearchRecentList).assertDoesNotExist()
  }

  @Test
  fun `right reaches a row's remove button and OK lands focus on the next row`() {
    val api = FakeTvApi()
    api.searchStateValue = SearchStateDto(recent = recent("Heat", "Ronin", "Alien"))
    mount(api)
    compose.waitForIdle()

    press(Key.DirectionDown)
    press(Key.DirectionRight)
    compose.onNodeWithTag(recentRemoveTag("Heat")).assertIsFocused()

    // LEFT steps back to the row; OK then drops it.
    press(Key.DirectionLeft)
    compose.onNodeWithTag(recentSearchTag("Heat")).assertIsFocused()
    press(Key.DirectionRight)
    press(Key.DirectionCenter)
    compose.waitForIdle()

    compose.onNodeWithTag(recentSearchTag("Heat")).assertDoesNotExist()
    compose.onNodeWithTag(recentSearchTag("Ronin")).assertIsFocused()
    assertEquals(listOf("Heat"), api.forgottenSearches)
  }

  @Test
  fun `prepending history moves the shared entry requester to the new first row`() {
    val history = mutableStateOf(recent("Heat"))
    val first = FocusRequester()
    val field = FocusRequester()
    compose.setContent {
      RecentSearches(
        items = history.value,
        fieldFocus = field,
        firstRowFocus = first,
        onPick = {},
        onForget = {},
      )
    }
    compose.runOnIdle { first.requestFocus() }
    compose.onNodeWithTag(recentSearchTag("Heat")).assertIsFocused()

    compose.runOnIdle { history.value = recent("Ronin", "Heat") }
    compose.waitForIdle()
    compose.runOnIdle { first.requestFocus() }
    compose.onNodeWithTag(recentSearchTag("Ronin")).assertIsFocused()
  }

  @Test
  fun `removing a middle row returns focus to the next middle row`() {
    val api = FakeTvApi()
    api.searchStateValue = SearchStateDto(recent = recent("Heat", "Ronin", "Alien"))
    mount(api)
    compose.waitForIdle()

    focusBy(recentSearchTag("Ronin"), Key.DirectionDown)
    press(Key.DirectionRight)
    press(Key.DirectionCenter)
    compose.waitForIdle()

    compose.onNodeWithTag(recentSearchTag("Ronin")).assertDoesNotExist()
    compose.onNodeWithTag(recentSearchTag("Alien")).assertIsFocused()
    assertEquals(listOf("Ronin"), api.forgottenSearches)
  }

  @Test
  fun `search and remove controls have equal height, padded text and a visible gap`() {
    val api = FakeTvApi()
    api.searchStateValue = SearchStateDto(recent = recent("Heat"))
    mount(api)
    compose.waitForIdle()

    val row = compose.onNodeWithTag(recentSearchTag("Heat")).getBoundsInRoot()
    val text = compose.onNodeWithText("Heat", useUnmergedTree = true).getBoundsInRoot()
    val remove = compose.onNodeWithTag(recentRemoveTag("Heat")).getBoundsInRoot()

    assertEquals((row.bottom - row.top).value, (remove.bottom - remove.top).value, 0.5f)
    assertTrue("text starts at ${text.left}, row at ${row.left}", text.left >= row.left + 8.dp)
    assertTrue("row ends at ${row.right}, remove begins at ${remove.left}", remove.left >= row.right + 4.dp)
  }

  @Test
  fun `removing the last row returns focus to the field`() {
    val api = FakeTvApi()
    api.searchStateValue = SearchStateDto(recent = recent("Heat"))
    mount(api)
    compose.waitForIdle()

    press(Key.DirectionDown)
    press(Key.DirectionRight)
    press(Key.DirectionCenter)
    compose.waitForIdle()

    compose.onNodeWithTag(TagSearchRecentList).assertDoesNotExist()
    compose.onNodeWithTag(TagSearchField).assertIsFocused()
  }

  @Test
  fun `the recent searches are gone once a query is submitted`() {
    val api = FakeTvApi()
    api.searchStateValue = SearchStateDto(recent = recent("Heat"))
    api.searchPages[""] = SearchResultDto(items = listOf(meta("tt9", "Matrix")), cursor = "", hasMore = false)
    mount(api)
    compose.waitForIdle()
    compose.onNodeWithTag(TagSearchRecentList).assertExists()

    type("matrix")

    compose.onNodeWithTag(TagSearchRecentList).assertDoesNotExist()
  }

  @Test
  fun `Done runs one search with the typed query`() {
    val api = FakeTvApi()
    api.searchPages[""] = SearchResultDto(items = listOf(meta("tt9", "Matrix")), cursor = "c1", hasMore = true)
    mount(api)
    compose.waitForIdle()

    type("matrix")

    val request = api.searchRequests.single()
    assertEquals("matrix", request.query)
    assertEquals(null, request.cursor)
    assertEquals(SearchScope(), request.scope)
  }

  @Test
  fun `the results grid shows what the search answered`() {
    val api = FakeTvApi()
    api.searchPages[""] = SearchResultDto(items = listOf(meta("tt9", "Matrix")), cursor = "c1", hasMore = false)
    mount(api)
    compose.waitForIdle()

    type("matrix")

    compose.onNodeWithTag(posterTag(meta("tt9", "Matrix"))).assertExists()
  }

  @Test
  fun `hasMore loads the next cursor`() {
    val api = FakeTvApi()
    api.searchPages[""] = SearchResultDto(items = (1..7).map { meta("tt$it") }, cursor = "c1", hasMore = true)
    api.searchPages["c1"] = SearchResultDto(items = listOf(meta("tt8")), cursor = "c2", hasMore = false)
    mount(api)
    compose.waitForIdle()

    type("it")
    press(Key.DirectionDown)
    // Six columns at 960 dp: from the first row, left to the first poster, then down to the last row.
    press(Key.DirectionLeft)
    press(Key.DirectionDown)
    compose.onNodeWithTag(posterTag(meta("tt7"))).assertIsFocused()

    assertTrue(api.searchRequests.any { it.query == "it" && it.cursor == "c1" })
  }

  @Test
  fun `the scope panel lists the addon groups from searchable`() {
    val api = FakeTvApi()
    api.searchableValue = listOf(
      searchable("a", "Alpha", type = "movie", id = "popular", name = "Popular"),
      searchable("a", "Alpha", type = "series", id = "shows", name = "Shows"),
      searchable("b", "Beta", type = "movie", id = "films", name = "Films", globalSearch = false),
    )
    mount(api)
    compose.waitForIdle()

    press(Key.DirectionRight)
    compose.onNodeWithTag(TagSearchScopeChip).assertIsFocused().assertTextContains("all addons", substring = true)
    press(Key.DirectionCenter)

    compose.onNodeWithTag(TagSearchScopePanel).assertExists()
    compose.onNodeWithTag(TagSearchScopeAll).assertIsFocused()
    compose.onNodeWithText("Alpha").assertExists()
    compose.onNodeWithTag(scopeAddonTag("a")).assertTextContains("All catalogs", substring = true)
    compose.onNodeWithTag(scopeCatalogTag("series", "shows")).assertTextContains("Shows (series)", substring = true)
    compose.onNodeWithText("Beta ·").assertExists()
    compose.onNodeWithText("Only searched when picked").assertExists()
  }

  @Test
  fun `choosing a catalogue points the search scope at it`() {
    val api = FakeTvApi()
    api.searchableValue = listOf(
      searchable("a", "Alpha", type = "movie", id = "popular", name = "Popular"),
      searchable("a", "Alpha", type = "series", id = "shows", name = "Shows"),
    )
    api.searchPages[""] = SearchResultDto(items = listOf(meta("tt9", "Matrix")), cursor = "", hasMore = false)
    mount(api)
    compose.waitForIdle()

    press(Key.DirectionRight)
    press(Key.DirectionCenter)
    focusBy(scopeCatalogTag("series", "shows"), Key.DirectionDown)
    press(Key.DirectionCenter)

    compose.onNodeWithTag(TagSearchScopeChip).assertIsFocused().assertTextContains("Alpha · Shows (series)", substring = true)
    type("matrix")

    val request = api.searchRequests.last()
    assertEquals("matrix", request.query)
    assertEquals(SearchScope("a", "series", "shows"), request.scope)
  }

  @Test
  fun `changing the scope re-runs a submitted query`() {
    val api = FakeTvApi()
    api.searchableValue = listOf(searchable("a", "Alpha"))
    api.searchPages[""] = SearchResultDto(items = listOf(meta("tt9", "Matrix")), cursor = "", hasMore = false)
    mount(api)
    compose.waitForIdle()

    type("matrix")
    assertEquals(SearchScope(), api.searchRequests.last().scope)

    press(Key.DirectionRight)
    press(Key.DirectionCenter)
    focusBy(scopeAddonTag("a"), Key.DirectionDown)
    press(Key.DirectionCenter)

    assertEquals(SearchScope(addonKey = "a"), api.searchRequests.last().scope)
    assertEquals("matrix", api.searchRequests.last().query)
  }

  @Test
  fun `the chip shows the scope the shell preset`() {
    val api = FakeTvApi()
    api.searchableValue = listOf(searchable("a", "Alpha", type = "series", id = "shows", name = "Shows"))
    mount(api, initial = SearchScope("a", "series", "shows"))
    compose.waitForIdle()

    compose.onNodeWithTag(TagSearchScopeChip).assertTextContains("Alpha · Shows (series)", substring = true)
  }

  @Test
  fun `the panel re-reads searchable every time it opens`() {
    val api = FakeTvApi()
    api.searchableValue = listOf(searchable("a", "Alpha"))
    mount(api)
    compose.waitForIdle()
    val afterInit = api.searchableCalls

    api.searchableValue = listOf(searchable("a", "Alpha"), searchable("b", "Beta"))
    press(Key.DirectionRight)
    press(Key.DirectionCenter)
    compose.waitForIdle()

    assertTrue("the panel did not re-read searchable", api.searchableCalls > afterInit)
    compose.onNodeWithTag(scopeAddonTag("b")).assertExists()
  }

  @Test
  fun `an empty searchable leaves only the all addons row`() {
    mount(FakeTvApi())
    compose.waitForIdle()

    press(Key.DirectionRight)
    press(Key.DirectionCenter)

    compose.onNodeWithTag(TagSearchScopeAll).assertIsFocused()
    val options = compose.onAllNodes(
      hasClickAction() and hasAnyAncestor(hasTestTag(TagSearchScopePanel)),
    ).fetchSemanticsNodes()
    assertEquals(1, options.size)
  }

  @Test
  fun `a long scope label stays within the chip width`() {
    val api = FakeTvApi()
    api.searchableValue = listOf(
      searchable(
        "a",
        "An addon whose name runs far past the row",
        type = "series",
        id = "shows",
        name = "A catalogue whose name runs even further past the row",
      ),
    )
    mount(api, initial = SearchScope("a", "series", "shows"))
    compose.waitForIdle()

    val bounds = compose.onNodeWithTag(TagSearchScopeChip).getBoundsInRoot()
    val width = bounds.right - bounds.left
    assertTrue("the chip is $width wide", width <= 300.dp)
  }

  @Test
  fun `returning focuses the result that was opened`() {
    val api = FakeTvApi()
    api.searchPages[""] = SearchResultDto(
      items = (1..6).map { meta("tt$it", "Title $it") },
      cursor = "",
      hasMore = false,
    )
    val opened = mutableListOf<String>()
    val token = mutableIntStateOf(0)
    compose.setContent {
      SearchScreen(
        api = api,
        scope = SearchScope(),
        onScopeChange = {},
        onOpenDetail = { opened += it.meta.id },
        imageUrl = { null },
        restoreToken = token.intValue,
      )
    }
    compose.waitForIdle()

    type("heat")
    press(Key.DirectionDown)
    press(Key.DirectionLeft)
    compose.onNodeWithTag(posterTag(meta("tt1"))).assertIsFocused()
    repeat(4) { press(Key.DirectionRight) }
    val fifth = posterTag(meta("tt5"))
    compose.onNodeWithTag(fifth).assertIsFocused()
    press(Key.DirectionCenter)
    assertEquals(listOf("tt5"), opened)

    press(Key.DirectionUp)
    compose.onNodeWithTag(fifth).assertIsNotFocused()

    token.intValue = 1
    compose.waitUntil(5_000) { focused(fifth) }
    compose.onNodeWithTag(fifth).assertIsFocused()
  }
}
