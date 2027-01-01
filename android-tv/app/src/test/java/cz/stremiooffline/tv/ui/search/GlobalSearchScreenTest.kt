@file:OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)

package cz.stremiooffline.tv.ui.search

import android.os.Looper
import androidx.activity.ComponentActivity
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertIsNotFocused
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.isFocused
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performImeAction
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.pressKey
import androidx.compose.runtime.getValue
import androidx.compose.runtime.setValue
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.LifecycleRegistry
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.compose.LocalLifecycleOwner
import cz.stremiooffline.tv.data.GlobalSearchAliasDto
import cz.stremiooffline.tv.data.GlobalSearchCanonicalDto
import cz.stremiooffline.tv.data.GlobalSearchClusterDto
import cz.stremiooffline.tv.data.GlobalSearchLocatorDto
import cz.stremiooffline.tv.data.GlobalSearchMemberDto
import cz.stremiooffline.tv.data.GlobalSearchMemberPageDto
import cz.stremiooffline.tv.data.GlobalSearchLibraryDto
import cz.stremiooffline.tv.data.GlobalSearchPollDto
import cz.stremiooffline.tv.data.GlobalSearchSnapshotDto
import cz.stremiooffline.tv.data.GlobalSearchSourceDto
import cz.stremiooffline.tv.data.GlobalSearchStartResultDto
import cz.stremiooffline.tv.data.RecentSearchDto
import cz.stremiooffline.tv.data.RemoteItemDetailDto
import cz.stremiooffline.tv.data.RemoteItemDto
import cz.stremiooffline.tv.data.PersonHitDto
import cz.stremiooffline.tv.data.PersonSearchDto
import cz.stremiooffline.tv.data.SearchScope
import cz.stremiooffline.tv.data.SearchStateDto
import cz.stremiooffline.tv.data.SearchableCatalogDto
import cz.stremiooffline.tv.data.TitlePersonDto
import cz.stremiooffline.tv.ui.FakeTvApi
import cz.stremiooffline.tv.ui.catalog.TagSearchRecentList
import cz.stremiooffline.tv.ui.catalog.TagSearchScopeAll
import cz.stremiooffline.tv.ui.catalog.TagSearchScopePanel
import cz.stremiooffline.tv.ui.catalog.VoiceLauncher
import cz.stremiooffline.tv.ui.catalog.recentRemoveTag
import cz.stremiooffline.tv.ui.catalog.recentSearchTag
import cz.stremiooffline.tv.ui.catalog.scopeAddonTag
import cz.stremiooffline.tv.ui.detail.DetailData
import cz.stremiooffline.tv.ui.detail.RemoteDetailData
import java.time.Duration
import kotlinx.coroutines.CompletableDeferred
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.Shadows.shadowOf

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class GlobalSearchScreenTest {

  @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

  private class Owner : LifecycleOwner {
    val registry = LifecycleRegistry.createUnsafe(this)
    override val lifecycle: Lifecycle get() = registry
  }

  private val lifecycleOwner = Owner().apply { registry.currentState = Lifecycle.State.RESUMED }

  private var catalogOpened: cz.stremiooffline.tv.ui.catalog.CatalogDetailArgs? = null
  private var remoteOpened: RemoteDetailData? = null
  private var libraryOpened: String? = null
  private val detailOpened = mutableListOf<DetailData>()
  private var personOpened: TitlePersonDto? = null

  private class Voice {
    val calls = mutableListOf<(String) -> Unit>()
    fun answer(text: String) = calls.last()(text)
  }

  private fun cluster(key: String, vararg members: String, title: String = key) = GlobalSearchClusterDto(
    key = key,
    kind = "movie",
    title = title,
    memberCount = members.size,
    primaryMemberKey = members.first(),
    memberKeys = members.toList(),
  )

  private fun source(
    id: String = "src",
    state: String = "exhausted",
    retryable: Boolean = false,
    hasMore: Boolean = false,
  ) = GlobalSearchSourceDto(
    id = id,
    sourceClass = "catalog",
    label = "Catalog $id",
    state = state,
    retryable = retryable,
    hasMore = hasMore,
  )

  private fun snapshot(
    revision: Int,
    cards: List<GlobalSearchClusterDto>,
    state: String = "complete",
    aliases: List<GlobalSearchAliasDto> = emptyList(),
    unidentified: List<GlobalSearchClusterDto> = emptyList(),
    sources: List<GlobalSearchSourceDto> = listOf(source()),
  ) = GlobalSearchSnapshotDto(
    revision = revision,
    state = state,
    sources = sources,
    clusters = cards,
    unidentified = unidentified,
    aliases = aliases,
  )

  private fun mount(
    api: FakeTvApi,
    voiceAvailable: Boolean = false,
    voiceLauncher: VoiceLauncher? = null,
    preset: SearchPreset? = null,
    onBack: (() -> Unit)? = null,
    catalogueAvailable: Boolean = true,
  ) {
    compose.setContent {
      CompositionLocalProvider(LocalLifecycleOwner provides lifecycleOwner) {
        GlobalSearchScreen(
          api = api,
          onOpenCatalog = { catalogOpened = it },
          onOpenRemote = { remoteOpened = it },
          onOpenLibrary = { libraryOpened = it },
          onOpenDetail = { detailOpened += it },
          onOpenPerson = { personOpened = it },
          imageUrl = { null },
          overlayOpen = false,
          preset = preset,
          catalogueAvailable = catalogueAvailable,
          onBack = onBack,
          voiceAvailable = voiceAvailable,
          voiceLauncher = voiceLauncher,
        )
      }
    }
    compose.waitForIdle()
  }

  private fun libraryPreset(title: String = "Films  ›  Shows") = SearchPreset(
    sources = LibrarySources,
    library = LibraryFilter(
      library = GlobalSearchLibraryDto("lib1", path = "Shows"),
      source = SourceClass.Local,
      title = title,
    ),
  )

  private fun start(api: FakeTvApi, cards: List<GlobalSearchClusterDto>, state: String = "complete") {
    api.globalStartHandler = {
      GlobalSearchStartResultDto(id = "gs", snapshot = snapshot(1, cards, state))
    }
  }

  private fun people(api: FakeTvApi, vararg people: PersonHitDto) {
    api.peopleSearchHandler = { _, _ -> PersonSearchDto(people.toList()) }
  }

  private fun press(key: Key) {
    compose.onRoot().performKeyInput { pressKey(key) }
    compose.waitForIdle()
  }

  private fun advance(milliseconds: Long) {
    shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(milliseconds))
    compose.waitForIdle()
  }

  @Test
  fun `a child without catalogue browsing searches libraries without reading searchable catalogues`() {
    val api = FakeTvApi()
    mount(api, catalogueAvailable = false)

    assertEquals(0, api.searchableCalls)
    compose.onNodeWithTag(globalSearchFilterTag("source_catalog")).assertDoesNotExist()
    compose.onNodeWithTag(globalSearchFilterTag("source_libraries")).assertExists()
    compose.onNodeWithTag(TagGlobalSearchScopeChip).assertDoesNotExist()
  }

  private fun focused(tag: String): Boolean =
    compose.onAllNodes(isFocused()).fetchSemanticsNodes()
      .any { it.config.getOrElse(SemanticsProperties.TestTag) { "" } == tag }

  private fun focus(tag: String) {
    compose.onNodeWithTag(tag).performSemanticsAction(SemanticsActions.RequestFocus)
    compose.waitForIdle()
  }

  private fun search(query: String = "matrix") {
    focus(TagGlobalSearchField)
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagGlobalSearchInput).performTextInput(query)
    compose.onNodeWithTag(TagGlobalSearchInput).performImeAction()
    compose.waitForIdle()
  }

  private fun recent(vararg queries: String): List<RecentSearchDto> =
    queries.map { RecentSearchDto(it, "now") }

  private fun searchable(
    addonKey: String,
    addonName: String,
    type: String = "movie",
    id: String = "top",
    name: String = id,
    globalSearch: Boolean = true,
  ) = SearchableCatalogDto(addonKey, addonName, globalSearch, type, id, name)

  private fun chooseCatalogSource() {
    focus(globalSearchFilterTag("source_catalog"))
    press(Key.DirectionCenter)
  }

  private fun openScopePanel() {
    focus(TagGlobalSearchScopeChip)
    press(Key.DirectionCenter)
    compose.waitForIdle()
  }

  private fun assertCardBefore(first: String, second: String) {
    val firstBounds = compose.onNodeWithTag(globalSearchCardTag(first)).fetchSemanticsNode().boundsInRoot
    val secondBounds = compose.onNodeWithTag(globalSearchCardTag(second)).fetchSemanticsNode().boundsInRoot
    assertTrue(
      "$first is before $second",
      firstBounds.top < secondBounds.top || firstBounds.top == secondBounds.top && firstBounds.left < secondBounds.left,
    )
  }

  @Test
  fun `typing searches by itself and leaves the field being edited`() {
    val api = FakeTvApi()
    start(api, listOf(cluster("matrix", "m1")))
    mount(api)

    focus(TagGlobalSearchField)
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagGlobalSearchInput).performTextInput("mat")
    advance(1_000)
    assertEquals(listOf("mat"), api.globalStartCalls.map { it.query })
    compose.onNodeWithTag(globalSearchCardTag("m1")).assertExists()
    compose.onNodeWithTag(TagGlobalSearchInput).assertIsFocused()

    compose.onNodeWithTag(TagGlobalSearchInput).performTextInput("rix")
    advance(1_000)
    assertEquals(listOf("mat", "matrix"), api.globalStartCalls.map { it.query })
    compose.onNodeWithTag(TagGlobalSearchInput).assertIsFocused()

    press(Key.DirectionDown)
    press(Key.DirectionDown)
    compose.onNodeWithTag(globalSearchCardTag("m1")).assertIsFocused()
    press(Key.DirectionCenter)
    assertEquals(listOf("matrix"), api.recordedSearches)
  }

  @Test
  fun `opening a person remembers the query that was only typed`() {
    val api = FakeTvApi()
    start(api, listOf(cluster("matrix", "m1")))
    people(api, PersonHitDto(id = 138, name = "Quentin Tarantino"))
    mount(api)
    focus(TagGlobalSearchField)
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagGlobalSearchInput).performTextInput("tarantino")
    advance(1_000)
    assertEquals(emptyList<String>(), api.recordedSearches)
    focus(globalSearchPersonTag(138))
    press(Key.DirectionCenter)
    assertEquals(listOf("tarantino"), api.recordedSearches)
  }

  @Test
  fun `the microphone drops the search that was waiting for the typing to rest`() {
    val api = FakeTvApi()
    mount(api, voiceAvailable = true, voiceLauncher = {})
    focus(TagGlobalSearchField)
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagGlobalSearchInput).performTextInput("matrix")
    focus(TagGlobalSearchVoice)
    press(Key.DirectionCenter)
    advance(5_000)
    assertEquals(emptyList<String>(), api.globalStartCalls.map { it.query })
  }

  @Test
  fun `the status row says how many sources did not answer`() {
    val api = FakeTvApi()
    api.globalStartHandler = {
      GlobalSearchStartResultDto(
        id = "gs",
        snapshot = snapshot(1, listOf(cluster("matrix", "m1")), sources = listOf(source(), source("two", "failed", retryable = true))),
      )
    }
    mount(api)
    search()
    compose.onNodeWithText("1 source did not answer").assertExists()
  }

  @Test
  fun `typing waits for Done when the account has live search off`() {
    val api = FakeTvApi()
    api.searchStateValue = api.searchStateValue.copy(liveSearch = false)
    mount(api)

    focus(TagGlobalSearchField)
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagGlobalSearchInput).performTextInput("matrix")
    advance(5_000)
    assertEquals(0, api.globalStartCalls.size)

    compose.onNodeWithTag(TagGlobalSearchInput).performImeAction()
    compose.waitForIdle()
    assertEquals("matrix", api.globalStartCalls.single().query)
  }

  @Test
  fun `picking a source searches for text that was typed but not sent`() {
    val api = FakeTvApi()
    mount(api)

    focus(TagGlobalSearchField)
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagGlobalSearchInput).performTextInput("matrix")
    chooseCatalogSource()
    compose.waitForIdle()

    assertEquals("matrix", api.globalStartCalls.single().query)
  }

  @Test
  fun `picking a source after editing the text runs one search with the new text`() {
    val api = FakeTvApi()
    mount(api)
    search()
    val before = api.globalStartCalls.size

    focus(TagGlobalSearchField)
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagGlobalSearchInput).performTextReplacement("heat")
    chooseCatalogSource()
    compose.waitForIdle()

    assertEquals(listOf("heat"), api.globalStartCalls.drop(before).map { it.query })
  }

  @Test
  fun `People sits above results and the D-pad moves through people to the first result`() {
    val api = FakeTvApi()
    start(api, listOf(cluster("matrix", "m1", title = "The Matrix")))
    people(api, PersonHitDto(id = 138, name = "Quentin Tarantino", knownTitles = listOf("Pulp Fiction")))
    mount(api)

    search()
    compose.waitUntil(5_000) { api.peopleSearchCalls.isNotEmpty() }

    val peopleBounds = compose.onNodeWithTag(TagGlobalSearchPeople).fetchSemanticsNode().boundsInRoot
    val resultBounds = compose.onNodeWithTag(globalSearchCardTag("m1")).fetchSemanticsNode().boundsInRoot
    assertTrue("People is above results", peopleBounds.top < resultBounds.top)

    focus(TagGlobalSearchField)
    press(Key.DirectionDown)
    compose.onNodeWithTag(globalSearchPersonTag(138)).assertIsFocused()
    press(Key.DirectionDown)
    compose.onNodeWithTag(globalSearchCardTag("m1")).assertIsFocused()
    press(Key.DirectionUp)
    compose.onNodeWithTag(globalSearchPersonTag(138)).assertIsFocused()
  }

  @Test
  fun `OK on a person opens that person`() {
    val api = FakeTvApi()
    start(api, listOf(cluster("matrix", "m1")))
    people(api, PersonHitDto(id = 138, name = "Quentin Tarantino"))
    mount(api)

    search()
    compose.waitUntil(5_000) { api.peopleSearchCalls.isNotEmpty() }
    focus(globalSearchPersonTag(138))
    press(Key.DirectionCenter)

    assertEquals(138L, personOpened?.id)
    assertEquals("Quentin Tarantino", personOpened?.name)
  }

  @Test
  fun `recent searches show on an empty field`() {
    val api = FakeTvApi()
    api.searchStateValue = SearchStateDto(recent = recent("Heat", "Ronin"))
    mount(api)

    compose.onNodeWithText("Recent search").assertIsDisplayed()
    compose.onNodeWithTag(recentSearchTag("Heat")).assertIsDisplayed()
    compose.onNodeWithTag(recentSearchTag("Ronin")).assertIsDisplayed()
  }

  @Test
  fun `removing the externally focused first recent row focuses the next row`() {
    val api = FakeTvApi()
    api.searchStateValue = SearchStateDto(recent = recent("Heat", "Ronin", "Alien"))
    mount(api)

    focus(recentSearchTag("Heat"))
    press(Key.DirectionRight)
    compose.onNodeWithTag(recentRemoveTag("Heat")).assertIsFocused()
    press(Key.DirectionCenter)
    compose.waitForIdle()

    compose.onNodeWithTag(recentSearchTag("Heat")).assertDoesNotExist()
    compose.onNodeWithTag(recentSearchTag("Ronin")).assertIsFocused()
    assertEquals(listOf("Heat"), api.forgottenSearches)
  }

  @Test
  fun `OK on a recent search submits it`() {
    val api = FakeTvApi()
    api.searchStateValue = SearchStateDto(recent = recent("Heat", "Ronin"))
    mount(api)

    focus(recentSearchTag("Heat"))
    press(Key.DirectionCenter)

    assertEquals("Heat", api.globalStartCalls.single().query)
    compose.onNodeWithTag(TagSearchRecentList).assertDoesNotExist()
  }

  @Test
  fun `the cross forgets one recent search`() {
    val api = FakeTvApi()
    api.searchStateValue = SearchStateDto(recent = recent("Heat", "Ronin"))
    mount(api)

    focus(recentSearchTag("Heat"))
    press(Key.DirectionRight)
    compose.onNodeWithTag(recentRemoveTag("Heat")).assertIsFocused()
    press(Key.DirectionCenter)

    assertEquals(listOf("Heat"), api.forgottenSearches)
    compose.onNodeWithTag(recentSearchTag("Heat")).assertDoesNotExist()
    compose.onNodeWithTag(recentSearchTag("Ronin")).assertExists()
  }

  @Test
  fun `typing hides the recent list`() {
    val api = FakeTvApi()
    api.searchStateValue = SearchStateDto(recent = recent("Heat", "Ronin"))
    mount(api)

    focus(TagGlobalSearchField)
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagGlobalSearchInput).performTextInput("mat")
    compose.waitForIdle()

    compose.onNodeWithTag(TagSearchRecentList).assertDoesNotExist()
  }

  @Test
  fun `Down from the field reaches the first recent search`() {
    val api = FakeTvApi()
    api.searchStateValue = SearchStateDto(recent = recent("Heat", "Ronin"))
    mount(api)

    focus(TagGlobalSearchField)
    for (attempt in 1..3) {
      if (focused(recentSearchTag("Heat"))) break
      press(Key.DirectionDown)
    }
    compose.onNodeWithTag(recentSearchTag("Heat")).assertIsFocused()

    press(Key.DirectionUp)

    compose.onNodeWithTag(recentSearchTag("Heat")).assertIsNotFocused()
    compose.onNodeWithTag(globalSearchFilterTag("source_all")).assertIsFocused()
    press(Key.DirectionUp)
    compose.onNodeWithTag(TagGlobalSearchField).assertIsFocused()
  }

  @Test
  fun `a submitted search is remembered`() {
    val api = FakeTvApi()
    mount(api)

    search("matrix")

    assertEquals(listOf("matrix"), api.recordedSearches)
  }

  @Test
  fun `a background search makes no polls`() {
    val api = FakeTvApi()
    start(api, emptyList())
    mount(api)
    search("matrix")
    compose.waitUntil(5_000) { api.globalPollCalls.isNotEmpty() }
    val pollsBeforeBackground = api.globalPollCalls.size
    advance(1_000)
    assertTrue(api.globalPollCalls.size > pollsBeforeBackground)

    lifecycleOwner.registry.currentState = Lifecycle.State.CREATED
    compose.waitForIdle()
    val pollsBeforePause = api.globalPollCalls.size
    advance(10_000)

    assertEquals(pollsBeforePause, api.globalPollCalls.size)
  }

  @Test
  fun `Libraries is the third source filter and searches local and remote`() {
    val api = FakeTvApi()
    start(api, listOf(cluster("c1", "m1", title = "One")))
    mount(api)

    compose.onNodeWithTag(globalSearchFilterTag("source_all")).assertExists()
    compose.onNodeWithTag(globalSearchFilterTag("source_catalog")).assertExists()
    compose.onNodeWithTag(globalSearchFilterTag("source_libraries")).assertExists()
    compose.onNodeWithTag(globalSearchFilterTag("source_local")).assertDoesNotExist()
    compose.onNodeWithTag(globalSearchFilterTag("source_remote")).assertDoesNotExist()

    focus(globalSearchFilterTag("source_libraries"))
    press(Key.DirectionCenter)
    search("matrix")
    compose.waitUntil(5_000) { api.globalStartCalls.isNotEmpty() }
    val body = api.globalStartCalls.single()
    assertEquals(listOf("local", "remote"), body.sources)
    assertNull(body.library)
    assertNull(body.scope)
  }

  @Test
  fun `a library preset keeps the filters, selects Libraries and shows the library chip`() {
    val api = FakeTvApi()
    api.searchStateValue = SearchStateDto(recent = recent("Heat", "Ronin"))
    start(api, listOf(cluster("c1", "m1", title = "One")))
    var backs = 0
    val preset = libraryPreset()
    mount(api, preset = preset, onBack = { backs++ })
    val context = androidx.test.core.app.ApplicationProvider.getApplicationContext<android.content.Context>()

    compose.onNodeWithTag(globalSearchFilterTag("source_all")).assertExists()
    compose.onNodeWithTag(globalSearchFilterTag("source_libraries")).assertExists()
    compose.onNodeWithTag(globalSearchFilterTag("source_local")).assertDoesNotExist()
    compose.onNodeWithTag(globalSearchFilterTag("source_remote")).assertDoesNotExist()
    compose.onNodeWithTag(TagGlobalSearchLibraryChip)
      .assertTextContains(preset.library!!.title, substring = true)
    focus(globalSearchFilterTag("source_libraries"))
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagGlobalSearchLibraryChip).assertExists()
    compose.onNodeWithText(context.getString(cz.stremiooffline.tv.R.string.tv_global_search_library_hint)).assertExists()
    compose.onNodeWithText(context.getString(cz.stremiooffline.tv.R.string.tv_global_search_hint)).assertDoesNotExist()
    compose.onNodeWithTag(recentSearchTag("Heat")).assertExists()
    compose.onNodeWithTag(recentSearchTag("Ronin")).assertExists()

    search("matrix")
    compose.waitUntil(5_000) { api.globalStartCalls.isNotEmpty() }
    val body = api.globalStartCalls.single()
    assertEquals("matrix", body.query)
    assertEquals(GlobalSearchLibraryDto("lib1", path = "Shows"), body.library)
    assertEquals(listOf("local"), body.sources)
    assertEquals(listOf("matrix"), api.recordedSearches)

    compose.waitForIdle()
    focus(globalSearchCardTag("m1"))
    compose.runOnUiThread { compose.activity.onBackPressedDispatcher.onBackPressed() }
    compose.waitForIdle()
    assertEquals(1, backs)
  }

  @Test
  fun `OK on the library chip clears it and focus lands on Libraries`() {
    val api = FakeTvApi()
    start(api, listOf(cluster("c1", "m1", title = "One")))
    mount(api, preset = libraryPreset())
    search("matrix")
    compose.waitUntil(5_000) { api.globalStartCalls.isNotEmpty() }

    focus(TagGlobalSearchLibraryChip)
    press(Key.DirectionCenter)
    compose.mainClock.advanceTimeBy(100)
    compose.waitForIdle()

    compose.onNodeWithTag(TagGlobalSearchLibraryChip).assertDoesNotExist()
    compose.onNodeWithTag(globalSearchFilterTag("source_libraries")).assertIsFocused()
    compose.waitUntil(5_000) { api.globalStartCalls.size >= 2 }
    assertNull(api.globalStartCalls.last().library)
    assertEquals(listOf("local", "remote"), api.globalStartCalls.last().sources)
  }

  @Test
  fun `LEFT from the library chip returns to the Series filter`() {
    val api = FakeTvApi()
    mount(api, preset = libraryPreset())

    focus(globalSearchFilterTag("source_libraries"))
    press(Key.DirectionRight)
    compose.onNodeWithTag(TagGlobalSearchKindChip).assertIsFocused()
    press(Key.DirectionCenter)
    press(Key.DirectionDown)
    press(Key.DirectionDown)
    compose.onNodeWithTag(globalSearchFilterTag("kind_series")).assertIsFocused()
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagGlobalSearchKindChip).assertIsFocused().assertTextContains("Series", substring = true)
    press(Key.DirectionRight)
    compose.onNodeWithTag(TagGlobalSearchLibraryChip).assertIsFocused()
    press(Key.DirectionLeft)
    compose.onNodeWithTag(TagGlobalSearchKindChip).assertIsFocused().assertTextContains("Series", substring = true)
  }

  @Test
  fun `a catalogue preset selects Catalog and names the scope in the chip`() {
    val api = FakeTvApi()
    api.searchableValue = listOf(searchable("a", "Cinemeta", type = "movie", id = "top", name = "Popular"))
    mount(api, preset = SearchPreset(setOf(SourceClass.Catalog), SearchScope(addonKey = "a", catalogType = "movie", catalogId = "top")))
    compose.waitUntil(5_000) { api.searchableCalls > 0 }
    compose.waitForIdle()

    compose.onNodeWithTag(TagGlobalSearchScopeChip).assertTextContains("Cinemeta · Popular (movie)", substring = true)
    compose.onNodeWithTag(TagGlobalSearchLibraryChip).assertDoesNotExist()
    search("matrix")
    compose.waitUntil(5_000) { api.globalStartCalls.isNotEmpty() }
    assertEquals(listOf("catalog"), api.globalStartCalls.last().sources)
    assertEquals(SearchScope(addonKey = "a", catalogType = "movie", catalogId = "top"), api.globalStartCalls.last().scope)
  }

  @Test
  fun `a query preset sets the draft and submits it once`() {
    val api = FakeTvApi()
    start(api, listOf(cluster("c1", "m1", title = "Tom Hanks")))
    mount(api, preset = SearchPreset(query = "Tom Hanks"))
    compose.waitUntil(5_000) { api.globalStartCalls.isNotEmpty() }
    compose.waitForIdle()

    compose.onNodeWithTag(TagGlobalSearchInput).assertTextContains("Tom Hanks")
    assertEquals("Tom Hanks", api.globalStartCalls.single().query)
    assertEquals(listOf("Tom Hanks"), api.recordedSearches)
  }

  @Test
  fun `RIGHT from the mic reaches the reset, which brings the page back to its defaults`() {
    val api = FakeTvApi()
    api.searchStateValue = SearchStateDto(recent = recent("Heat"))
    start(api, listOf(cluster("c1", "m1", title = "One")))
    mount(api, preset = libraryPreset(), voiceAvailable = true, voiceLauncher = {})
    search("matrix")
    compose.waitUntil(5_000) { api.globalStartCalls.isNotEmpty() }
    focus(TagGlobalSearchKindChip)
    press(Key.DirectionCenter)
    press(Key.DirectionDown)
    press(Key.DirectionDown)
    press(Key.DirectionCenter)
    compose.waitUntil(5_000) { api.globalStartCalls.size >= 2 }
    compose.onNodeWithTag(globalSearchCardTag("m1")).assertExists()

    focus(TagGlobalSearchVoice)
    press(Key.DirectionRight)
    compose.onNodeWithTag(TagGlobalSearchReset).assertIsFocused()
    press(Key.DirectionCenter)
    compose.waitForIdle()

    compose.onNodeWithTag(TagGlobalSearchLibraryChip).assertDoesNotExist()
    compose.onNodeWithTag(globalSearchCardTag("m1")).assertDoesNotExist()
    compose.onNodeWithTag(TagGlobalSearchKindChip).assertTextContains("All", substring = true)
    compose.onNodeWithTag(TagGlobalSearchScopeChip).assertExists()
    compose.onNodeWithTag(recentSearchTag("Heat")).assertExists()
    assertEquals(listOf("gs"), api.globalDeletedIds)

    search("heat")
    compose.waitUntil(5_000) { api.globalStartCalls.size >= 3 }
    val body = api.globalStartCalls.last()
    assertEquals("heat", body.query)
    assertEquals("all", body.kind)
    assertEquals(setOf("catalog", "local", "remote"), body.sources.toSet())
    assertNull(body.library)
    assertNull(body.scope)
  }

  @Test
  fun `the reset is there without a microphone too`() {
    mount(FakeTvApi(), voiceAvailable = false)
    compose.onNodeWithTag(TagGlobalSearchVoice).assertDoesNotExist()
    compose.onNodeWithTag(TagGlobalSearchReset).assertExists()
    focus(TagGlobalSearchField)
    press(Key.DirectionRight)
    compose.onNodeWithTag(TagGlobalSearchReset).assertIsFocused()
  }

  @Test
  fun `the library scope keeps the page's own voice search`() {
    val api = FakeTvApi()
    start(api, listOf(cluster("c1", "m1", title = "One")))
    val voice = Voice()
    mount(api, preset = libraryPreset(), voiceAvailable = true, voiceLauncher = { voice.calls += it })

    focus(TagGlobalSearchVoice)
    press(Key.DirectionCenter)
    voice.answer("heat")
    compose.waitForIdle()

    val body = api.globalStartCalls.single()
    assertEquals("heat", body.query)
    assertEquals(GlobalSearchLibraryDto("lib1", path = "Shows"), body.library)
    assertEquals(listOf("local"), body.sources)
  }

  @Test
  fun `the scope chip appears for All and Catalog but not a non-catalog source`() {
    val api = FakeTvApi()
    mount(api)

    compose.onNodeWithTag(TagGlobalSearchScopeChip).assertExists().assertTextContains("all addons", substring = true)
    chooseCatalogSource()
    compose.onNodeWithTag(TagGlobalSearchScopeChip).assertExists().assertTextContains("all addons", substring = true)

    focus(globalSearchFilterTag("source_libraries"))
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagGlobalSearchScopeChip).assertDoesNotExist()
  }

  @Test
  fun `an addon scope chosen under All keeps local and remote sources`() {
    val api = FakeTvApi()
    api.searchableValue = listOf(searchable("a", "Alpha"))
    mount(api)
    search()
    openScopePanel()

    focus(scopeAddonTag("a"))
    press(Key.DirectionCenter)
    compose.waitForIdle()

    val request = api.globalStartCalls.last()
    assertEquals(listOf("catalog", "local", "remote"), request.sources)
    assertEquals(SearchScope(addonKey = "a"), request.scope)
  }

  @Test
  fun `source chips and both dropdowns are reachable on one toolbar`() {
    val api = FakeTvApi()
    api.searchableValue = listOf(searchable("a", "Alpha"))
    mount(api)

    focus(TagGlobalSearchField)
    press(Key.DirectionDown)
    compose.onNodeWithTag(globalSearchFilterTag("source_all")).assertIsFocused()
    press(Key.DirectionRight)
    compose.onNodeWithTag(globalSearchFilterTag("source_catalog")).assertIsFocused()
    press(Key.DirectionCenter)
    compose.waitUntil(5_000) { api.searchableCalls == 1 }
    press(Key.DirectionRight)
    compose.onNodeWithTag(globalSearchFilterTag("source_libraries")).assertIsFocused()
    press(Key.DirectionLeft)
    compose.onNodeWithTag(globalSearchFilterTag("source_catalog")).assertIsFocused()
    press(Key.DirectionRight)
    compose.onNodeWithTag(globalSearchFilterTag("source_libraries")).assertIsFocused()
    press(Key.DirectionRight)
    compose.onNodeWithTag(TagGlobalSearchKindChip).assertIsFocused()
    press(Key.DirectionCenter)
    compose.onNodeWithTag(globalSearchFilterTag("kind_all")).assertIsFocused()
    press(Key.DirectionDown)
    compose.onNodeWithTag(globalSearchFilterTag("kind_movie")).assertIsFocused()
    press(Key.DirectionDown)
    compose.onNodeWithTag(globalSearchFilterTag("kind_series")).assertIsFocused()
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagGlobalSearchKindChip).assertIsFocused().assertTextContains("Series", substring = true)
    press(Key.DirectionRight)
    compose.onNodeWithTag(TagGlobalSearchScopeChip).assertIsFocused().assertIsDisplayed()
    press(Key.DirectionRight)
    compose.onNodeWithTag(TagGlobalSearchScopeChip).assertIsFocused()
    press(Key.DirectionUp)
    compose.onNodeWithTag(TagGlobalSearchField).assertIsFocused()
  }

  @Test
  fun `selecting Catalog loads searchable names without opening the scope panel`() {
    val api = FakeTvApi()
    api.searchableValue = listOf(searchable("a", "Alpha"))
    mount(api)

    chooseCatalogSource()
    compose.waitUntil(5_000) { api.searchableCalls == 1 }

    compose.onNodeWithTag(TagGlobalSearchScopeChip).assertTextContains("all addons", substring = true)
  }

  @Test
  fun `the type dropdown changes the submitted kind and returns focus`() {
    val api = FakeTvApi()
    start(api, listOf(cluster("c1", "m1")))
    mount(api)
    search()
    focus(TagGlobalSearchKindChip)
    press(Key.DirectionCenter)
    press(Key.DirectionDown)
    compose.onNodeWithTag(globalSearchFilterTag("kind_movie")).assertIsFocused()
    press(Key.DirectionCenter)

    assertEquals("movie", api.globalStartCalls.last().kind)
    compose.onNodeWithTag(TagGlobalSearchKindChip).assertIsFocused().assertTextContains("Movies", substring = true)
    press(Key.DirectionCenter)
    compose.onNodeWithTag(globalSearchFilterTag("kind_movie")).assertIsFocused()
  }

  @Test
  @Config(sdk = [34], qualifiers = "cs-rCZ-w960dp-h540dp-xhdpi")
  fun `Czech toolbar keeps a long addon label inside the safe viewport`() {
    val api = FakeTvApi()
    api.searchableValue = listOf(searchable("a", "A very long addon name ".repeat(12)))
    val restored = ViewModelProvider(compose.activity, GlobalSearchViewModel.factory(api))[GlobalSearchViewModel::class.java]
    restored.setScope(SearchScope(addonKey = "a"))
    mount(api)
    compose.waitUntil(5_000) { api.searchableCalls > 0 }
    compose.waitForIdle()

    val source = compose.onNodeWithTag(globalSearchFilterTag("source_all")).fetchSemanticsNode().boundsInRoot
    val kind = compose.onNodeWithTag(TagGlobalSearchKindChip).assertIsDisplayed().fetchSemanticsNode().boundsInRoot
    val scope = compose.onNodeWithTag(TagGlobalSearchScopeChip).assertIsDisplayed().fetchSemanticsNode().boundsInRoot
    val root = compose.onRoot().fetchSemanticsNode().boundsInRoot
    assertTrue(kotlin.math.abs(source.center.y - kind.center.y) < 2f)
    assertTrue(kotlin.math.abs(kind.center.y - scope.center.y) < 2f)
    assertTrue(kind.right <= scope.left)
    assertTrue(scope.right < root.right)
  }

  @Test
  fun `a restored Catalog scope loads its persisted label after recomposition`() {
    val api = FakeTvApi()
    val gate = CompletableDeferred<Unit>()
    api.searchableGate = gate
    api.searchableValue = listOf(searchable("a", "Alpha"))
    val restored = ViewModelProvider(
      compose.activity,
      GlobalSearchViewModel.factory(api),
    )[GlobalSearchViewModel::class.java]
    restored.setScope(SearchScope(addonKey = "a"))

    mount(api)
    gate.complete(Unit)
    compose.waitUntil(5_000) {
      compose.onAllNodes(androidx.compose.ui.test.hasText("Alpha", substring = true))
        .fetchSemanticsNodes().isNotEmpty()
    }

    compose.onNodeWithTag(TagGlobalSearchScopeChip).assertTextContains("Alpha", substring = true)
  }

  @Test
  fun `while sources still answer, the first result returns through status to the toolbar`() {
    val api = FakeTvApi()
    start(api, listOf(cluster("c1", "m1", title = "One")), state = "partial")
    mount(api)
    search()

    focus(globalSearchCardTag("m1"))
    press(Key.DirectionUp)
    compose.onNodeWithTag(TagGlobalSearchSourceStrip).assertIsFocused()
    press(Key.DirectionUp)
    compose.onNodeWithTag(TagGlobalSearchKindChip).assertIsFocused()
    press(Key.DirectionUp)
    compose.onNodeWithTag(TagGlobalSearchField).assertIsFocused()
  }

  @Test
  fun `once every source answered there is no status row and the first result returns to the toolbar`() {
    val api = FakeTvApi()
    start(api, listOf(cluster("c1", "m1", title = "One")))
    mount(api)
    search()

    compose.onNodeWithTag(TagGlobalSearchSourceStrip).assertDoesNotExist()
    focus(globalSearchCardTag("m1"))
    press(Key.DirectionUp)
    compose.onNodeWithTag(TagGlobalSearchKindChip).assertIsFocused()
    press(Key.DirectionDown)
    compose.onNodeWithTag(globalSearchCardTag("m1")).assertIsFocused()
  }

  @Test
  fun `the status row leaves without losing focus when the last source answers`() {
    val api = FakeTvApi()
    start(api, listOf(cluster("c1", "m1", title = "One")), state = "partial")
    var done = false
    api.globalPollHandler = { _, revision ->
      if (done && revision < 2) GlobalSearchPollDto(changed = true, revision = 2, snapshot = snapshot(2, listOf(cluster("c1", "m1", title = "One"))))
      else GlobalSearchPollDto(changed = false, revision = revision)
    }
    mount(api)
    search()
    focus(TagGlobalSearchSourceStrip)

    done = true
    compose.waitUntil(5_000) {
      compose.onAllNodes(androidx.compose.ui.test.hasTestTag(TagGlobalSearchSourceStrip)).fetchSemanticsNodes().isEmpty()
    }
    compose.mainClock.advanceTimeBy(100)
    compose.waitForIdle()
    compose.onNodeWithTag(globalSearchCardTag("m1")).assertIsFocused()
  }

  @Test
  fun `picking an addon re-submits the query with its scope`() {
    val api = FakeTvApi()
    api.searchableValue = listOf(searchable("a", "Alpha"))
    mount(api)
    search()
    chooseCatalogSource()
    openScopePanel()

    focus(scopeAddonTag("a"))
    press(Key.DirectionCenter)
    compose.waitForIdle()

    val request = api.globalStartCalls.last()
    assertEquals("matrix", request.query)
    assertEquals(listOf("catalog"), request.sources)
    assertEquals(SearchScope(addonKey = "a"), request.scope)
    compose.onNodeWithTag(TagGlobalSearchScopeChip).assertTextContains("Alpha", substring = true)
  }

  @Test
  fun `all addons clears the scope and re-submits without one`() {
    val api = FakeTvApi()
    api.searchableValue = listOf(searchable("a", "Alpha"))
    mount(api)
    search()
    chooseCatalogSource()
    openScopePanel()
    focus(scopeAddonTag("a"))
    press(Key.DirectionCenter)
    compose.waitForIdle()

    openScopePanel()
    focus(TagSearchScopeAll)
    press(Key.DirectionCenter)
    compose.waitForIdle()

    val request = api.globalStartCalls.last()
    assertEquals(listOf("catalog"), request.sources)
    assertNull(request.scope)
    compose.onNodeWithTag(TagGlobalSearchScopeChip).assertTextContains("all addons", substring = true)
  }

  @Test
  fun `leaving the catalog source clears the scope`() {
    val api = FakeTvApi()
    api.searchableValue = listOf(searchable("a", "Alpha"))
    mount(api)
    search()
    chooseCatalogSource()
    openScopePanel()
    focus(scopeAddonTag("a"))
    press(Key.DirectionCenter)
    compose.waitForIdle()

    focus(globalSearchFilterTag("source_libraries"))
    press(Key.DirectionCenter)
    compose.waitForIdle()

    assertNull(api.globalStartCalls.last().scope)
    assertEquals(listOf("local", "remote"), api.globalStartCalls.last().sources)
    compose.onNodeWithTag(TagGlobalSearchScopeChip).assertDoesNotExist()

    chooseCatalogSource()
    compose.onNodeWithTag(TagGlobalSearchScopeChip).assertTextContains("all addons", substring = true)
  }

  @Test
  fun `Back closes the scope panel and focuses the chip`() {
    val api = FakeTvApi()
    mount(api)
    chooseCatalogSource()
    openScopePanel()
    compose.onNodeWithTag(TagSearchScopePanel).assertExists()

    compose.runOnUiThread { compose.activity.onBackPressedDispatcher.onBackPressed() }
    compose.waitForIdle()

    compose.onNodeWithTag(TagSearchScopePanel).assertDoesNotExist()
    compose.onNodeWithTag(TagGlobalSearchScopeChip).assertIsFocused()
  }

  @Test
  fun `the scope panel reads searchable only on its first open`() {
    val api = FakeTvApi()
    api.searchableValue = listOf(searchable("a", "Alpha"))
    mount(api)
    chooseCatalogSource()
    openScopePanel()
    compose.onNodeWithTag(TagSearchScopePanel).assertExists()
    assertEquals(1, api.searchableCalls)

    compose.runOnUiThread { compose.activity.onBackPressedDispatcher.onBackPressed() }
    compose.waitForIdle()
    openScopePanel()

    assertEquals(1, api.searchableCalls)
  }

  @Test
  fun `the D-pad moves between the type and scope dropdowns`() {
    val api = FakeTvApi()
    mount(api)
    chooseCatalogSource()

    focus(TagGlobalSearchKindChip)
    press(Key.DirectionRight)
    compose.onNodeWithTag(TagGlobalSearchScopeChip).assertIsFocused()
    press(Key.DirectionLeft)
    compose.onNodeWithTag(TagGlobalSearchKindChip).assertIsFocused()
    press(Key.DirectionCenter)
    compose.runOnUiThread { compose.activity.onBackPressedDispatcher.onBackPressed() }
    compose.waitForIdle()
    compose.onNodeWithTag(TagGlobalSearchKindChip).assertIsFocused()
    compose.onNodeWithTag(globalSearchFilterTag("kind_all")).assertDoesNotExist()
  }

  @Test
  fun `a completed voice result starts the search`() {
    val api = FakeTvApi()
    val voice = Voice()
    mount(api, voiceAvailable = true, voiceLauncher = { voice.calls += it })

    focus(TagGlobalSearchVoice)
    press(Key.DirectionCenter)
    voice.answer("  heat  ")
    compose.waitForIdle()

    assertEquals("heat", api.globalStartCalls.single().query)
  }

  @Test
  fun `appending cards keeps focus on the same anchor`() {
    val api = FakeTvApi()
    start(api, listOf(cluster("c1", "m1", title = "One"), cluster("c2", "m2", title = "Two")))
    val gate = CompletableDeferred<Unit>()
    var next: GlobalSearchPollDto? = null
    api.globalPollHandler = { _, revision ->
      gate.await()
      next.also { next = null } ?: GlobalSearchPollDto(changed = false, revision = revision)
    }
    mount(api)
    search()
    focus(globalSearchCardTag("m1"))

    next = GlobalSearchPollDto(
      changed = true,
      snapshot = snapshot(
        2,
        listOf(cluster("c1", "m1", title = "One"), cluster("c2", "m2", title = "Two"), cluster("c3", "m3", title = "Three")),
      ),
    )
    gate.complete(Unit)
    compose.waitForIdle()

    compose.onNodeWithTag(globalSearchCardTag("m1")).assertIsFocused()
  }

  @Test
  fun `a folder card counts its items and the toggle names what is left`() {
    val api = FakeTvApi()
    val folder = GlobalSearchClusterDto(
      key = "folder",
      kind = "folder",
      title = "GirlsDoPorn",
      memberCount = 1,
      primaryMemberKey = "m1",
      memberKeys = listOf("m1"),
      itemCount = 5,
    )
    val file = GlobalSearchClusterDto(
      key = "file",
      kind = "file",
      title = "818",
      memberCount = 1,
      primaryMemberKey = "m2",
      memberKeys = listOf("m2"),
    )
    api.globalStartHandler = {
      GlobalSearchStartResultDto(id = "gs", snapshot = snapshot(1, listOf(folder), unidentified = listOf(file)))
    }
    mount(api)
    search()

    compose.onNodeWithText("5 items").assertExists()
    compose.onNodeWithTag(TagGlobalSearchUnidentified)
      .assertTextContains("More files and folders", substring = true)
  }

  @Test
  fun `server relevance order is shown until a result card is focused`() {
    val api = FakeTvApi()
    start(api, listOf(cluster("c2", "m2", title = "Two"), cluster("c1", "m1", title = "One")))
    val gate = CompletableDeferred<Unit>()
    var next: GlobalSearchPollDto? = null
    api.globalPollHandler = { _, revision ->
      gate.await()
      next.also { next = null } ?: GlobalSearchPollDto(changed = false, revision = revision)
    }
    mount(api)
    search()
    assertCardBefore("m2", "m1")

    next = GlobalSearchPollDto(
      changed = true,
      snapshot = snapshot(2, listOf(cluster("c1", "m1", title = "One"), cluster("c2", "m2", title = "Two"))),
    )
    gate.complete(Unit)
    compose.waitForIdle()

    assertCardBefore("m1", "m2")
  }

  @Test
  fun `a focused result card stays in place when a later snapshot reorders`() {
    val api = FakeTvApi()
    start(api, listOf(cluster("c2", "m2", title = "Two"), cluster("c1", "m1", title = "One")))
    val gate = CompletableDeferred<Unit>()
    var next: GlobalSearchPollDto? = null
    api.globalPollHandler = { _, revision ->
      gate.await()
      next.also { next = null } ?: GlobalSearchPollDto(changed = false, revision = revision)
    }
    mount(api)
    search()
    focus(globalSearchCardTag("m2"))
    assertCardBefore("m2", "m1")

    next = GlobalSearchPollDto(
      changed = true,
      snapshot = snapshot(2, listOf(cluster("c1", "m1", title = "One"), cluster("c2", "m2", title = "Two"))),
    )
    gate.complete(Unit)
    compose.waitForIdle()

    compose.onNodeWithTag(globalSearchCardTag("m2")).assertIsFocused()
    assertCardBefore("m2", "m1")
  }

  @Test
  fun `a merge keeps focus on the merged card that contains the anchor`() {
    val api = FakeTvApi()
    start(api, listOf(cluster("c1", "m1", title = "One"), cluster("c2", "m2", title = "Two")))
    val gate = CompletableDeferred<Unit>()
    var next: GlobalSearchPollDto? = null
    api.globalPollHandler = { _, revision ->
      gate.await()
      next.also { next = null } ?: GlobalSearchPollDto(changed = false, revision = revision)
    }
    mount(api)
    search()
    focus(globalSearchCardTag("m1"))

    next = GlobalSearchPollDto(
      changed = true,
      snapshot = snapshot(
        2,
        listOf(cluster("c2", "m1", "m2", title = "Merged")),
        aliases = listOf(GlobalSearchAliasDto("c1", "c2")),
      ),
    )
    gate.complete(Unit)
    compose.waitForIdle()

    compose.onNodeWithTag(globalSearchCardTag("m1")).assertIsFocused()
  }

  @Test
  fun `a split keeps focus on the side containing the anchor`() {
    val api = FakeTvApi()
    start(api, listOf(cluster("cOld", "m1", "m2", title = "Both")))
    val gate = CompletableDeferred<Unit>()
    var next: GlobalSearchPollDto? = null
    api.globalPollHandler = { _, revision ->
      gate.await()
      next.also { next = null } ?: GlobalSearchPollDto(changed = false, revision = revision)
    }
    mount(api)
    search()
    focus(globalSearchCardTag("m1"))

    next = GlobalSearchPollDto(
      changed = true,
      snapshot = snapshot(
        2,
        listOf(cluster("cNewB", "m2", title = "Two"), cluster("cNewA", "m1", title = "One")),
        aliases = listOf(GlobalSearchAliasDto("cOld", "cNewB")),
      ),
    )
    gate.complete(Unit)
    compose.waitForIdle()

    compose.onNodeWithTag(globalSearchCardTag("m1")).assertIsFocused()
  }

  @Test
  fun `a partial snapshot leaves focus in the filter row`() {
    val api = FakeTvApi()
    start(api, listOf(cluster("c1", "m1")))
    val gate = CompletableDeferred<Unit>()
    var next: GlobalSearchPollDto? = null
    api.globalPollHandler = { _, revision ->
      gate.await()
      next.also { next = null } ?: GlobalSearchPollDto(changed = false, revision = revision)
    }
    mount(api)
    search()
    focus(TagGlobalSearchKindChip)

    next = GlobalSearchPollDto(
      changed = true,
      snapshot = snapshot(2, listOf(cluster("c1", "m1"), cluster("c2", "m2")), state = "partial"),
    )
    gate.complete(Unit)
    compose.waitForIdle()

    compose.onNodeWithTag(TagGlobalSearchKindChip).assertIsFocused()
  }

  @Test
  fun `retry is reachable with the D-pad and calls the source retry`() {
    val api = FakeTvApi()
    api.globalStartHandler = {
      GlobalSearchStartResultDto(
        id = "gs",
        snapshot = snapshot(1, listOf(cluster("c1", "m1")), sources = listOf(source("broken", "failed", retryable = true))),
      )
    }
    mount(api)
    search()

    focus(TagGlobalSearchSourceStrip)
    press(Key.DirectionCenter)
    press(Key.DirectionDown)
    press(Key.DirectionRight)
    compose.onNodeWithTag(globalSearchSourceRetryTag("broken")).assertIsFocused()
    press(Key.DirectionCenter)

    assertEquals(listOf("gs" to "broken"), api.globalRetryCalls)
  }

  @Test
  fun `the chooser accepts the remote as soon as the catalogues arrive`() {
    val api = FakeTvApi()
    val gate = CompletableDeferred<Unit>()
    val update = CompletableDeferred<Unit>()
    val hit = cluster("c1", "m1", "m2", title = "One")
    start(api, listOf(hit), state = "partial")
    api.globalPollHandler = { _, revision ->
      update.await()
      if (revision < 2) GlobalSearchPollDto(changed = true, revision = 2, snapshot = snapshot(2, listOf(hit, cluster("c2", "m3"))))
      else GlobalSearchPollDto(changed = false, revision = revision)
    }
    api.globalMembersHandler = { _, _, _ ->
      gate.await()
      GlobalSearchMemberPageDto(
        clusterKey = "c1",
        members = listOf("first", "second").mapIndexed { index, addon ->
          member("m${index + 1}", GlobalSearchLocatorDto(kind = "catalog", type = "movie", id = "tt1", addonKey = addon))
            .copy(sourceLabel = addon)
        },
      )
    }
    mount(api)
    search()
    focus(globalSearchCardTag("m1"))
    press(Key.DirectionCenter)
    gate.complete(Unit)
    compose.waitForIdle()
    compose.onNodeWithTag(globalSearchMemberTag("m1")).assertIsFocused()
    press(Key.DirectionDown)
    update.complete(Unit)
    compose.waitForIdle()
    compose.onNodeWithTag(globalSearchCardTag("m3")).assertIsDisplayed()
    compose.onNodeWithTag(globalSearchMemberTag("m2")).assertIsFocused()
    press(Key.DirectionCenter)
    assertEquals("second", catalogOpened?.addonName)
    assertEquals(1, api.globalMembersCalls.size)
  }

  @Test
  fun `Back closes the chooser and returns focus to the anchor card`() {
    val api = FakeTvApi()
    start(api, listOf(cluster("c1", "m1", title = "One")))
    api.globalMembersHandler = { _, _, _ ->
      GlobalSearchMemberPageDto(
        clusterKey = "c1",
        members = listOf(
          member("m1"),
          member("m2", locator = GlobalSearchLocatorDto(kind = "local", key = "lib/one", libraryId = "lib", itemKind = "folder")),
        ),
      )
    }
    mount(api)
    search()
    focus(globalSearchCardTag("m1"))
    press(Key.DirectionCenter)
    compose.waitForIdle()
    compose.onNodeWithTag(TagGlobalSearchChooser).assertExists()

    compose.runOnUiThread { compose.activity.onBackPressedDispatcher.onBackPressed() }
    compose.waitForIdle()

    compose.onNodeWithTag(TagGlobalSearchChooser).assertDoesNotExist()
    compose.onNodeWithTag(globalSearchCardTag("m1")).assertIsFocused()
  }

  @Test
  fun `the chooser takes focus after a delayed retry and the remote can go back`() {
    val api = FakeTvApi()
    val gate = CompletableDeferred<Unit>()
    start(api, listOf(cluster("c1", "m1", title = "One")))
    api.globalMembersHandler = { _, _, _ ->
      if (api.globalMembersCalls.size == 1) throw java.io.IOException()
      gate.await()
      GlobalSearchMemberPageDto(
        clusterKey = "c1",
        members = listOf(
          member("m1"),
          member("m2", locator = GlobalSearchLocatorDto(kind = "local", key = "lib/one", libraryId = "lib", itemKind = "folder")),
        ),
      )
    }
    mount(api)
    search()
    focus(globalSearchCardTag("m1"))
    press(Key.DirectionCenter)
    compose.waitForIdle()
    compose.onNodeWithTag(TagGlobalSearchChooser).assertExists()

    gate.complete(Unit)
    compose.waitForIdle()
    compose.onNodeWithTag(globalSearchMemberTag("m1")).assertIsFocused()
    press(Key.Back)
    compose.waitForIdle()

    compose.onNodeWithTag(TagGlobalSearchChooser).assertDoesNotExist()
    compose.onNodeWithTag(globalSearchCardTag("m1")).assertIsFocused()
  }

  @Test
  fun `a library file in search opens its own title page instead of the Files browser`() {
    val api = FakeTvApi()
    val path = "lib/Films/Heat.mkv"
    start(api, listOf(cluster("heat", "m1", title = "Heat")))
    api.globalMembersHandler = { _, _, _ ->
      GlobalSearchMemberPageDto(
        clusterKey = "heat",
        members = listOf(
          member("m1", locator = GlobalSearchLocatorDto(kind = "local", key = path, libraryId = "lib", itemKind = "file"))
            .copy(sourceClass = "local", sourceLabel = "Library", title = "Heat", poster = "/heat.jpg"),
        ),
      )
    }
    mount(api)
    search()
    focus(globalSearchCardTag("m1"))
    press(Key.DirectionCenter)
    compose.waitUntil(5_000) { detailOpened.isNotEmpty() }

    assertNull(libraryOpened)
    val detail = detailOpened.single()
    assertEquals(path, detail.gridPath)
    assertEquals("Heat", detail.title)
    assertEquals(path, detail.files.single().path)
    assertEquals("/heat.jpg", detail.files.single().poster)
  }

  @Test
  fun `a library folder in search still opens in the Files browser`() {
    val api = FakeTvApi()
    val path = "lib/Films/Heat"
    start(api, listOf(cluster("heat", "m1", title = "Heat")))
    api.globalMembersHandler = { _, _, _ ->
      GlobalSearchMemberPageDto(
        clusterKey = "heat",
        members = listOf(
          member("m1", locator = GlobalSearchLocatorDto(kind = "local", key = path, libraryId = "lib", itemKind = "folder"))
            .copy(sourceClass = "local", sourceLabel = "Library"),
        ),
      )
    }
    mount(api)
    search()
    focus(globalSearchCardTag("m1"))
    press(Key.DirectionCenter)
    compose.waitUntil(5_000) { libraryOpened != null }

    assertEquals(path, libraryOpened)
    assertTrue(detailOpened.isEmpty())
  }

  @Test
  fun `a title with a shared id opens its title page without asking`() {
    val api = FakeTvApi()
    start(api, listOf(cluster("c1", "m1", "m2", title = "One")))
    api.globalMembersHandler = { _, _, _ ->
      GlobalSearchMemberPageDto(
        clusterKey = "c1",
        members = listOf(
          member("m1"),
          member("m2", locator = GlobalSearchLocatorDto(kind = "local", key = "lib/one", libraryId = "lib", itemKind = "folder")),
        ),
        canonical = GlobalSearchCanonicalDto("movie", "tt1", "One"),
      )
    }
    mount(api)
    search()
    focus(globalSearchCardTag("m1"))
    press(Key.DirectionCenter)
    compose.waitForIdle()

    compose.onNodeWithTag(TagGlobalSearchChooser).assertDoesNotExist()
    assertEquals("tt1", catalogOpened?.meta?.id)
    assertEquals("movie", catalogOpened?.type)
    assertNull(catalogOpened?.preferredRemote)
    assertNull(catalogOpened?.preferredLocalPath)
    assertEquals(false, catalogOpened?.preferRemote)
  }

  @Test
  fun `a series card opens the series itself, not one of its episodes`() {
    val api = FakeTvApi()
    start(api, listOf(cluster("c1", "m1", title = "Jiste pane ministře").copy(kind = "series")))
    val series = member("m1", locator = GlobalSearchLocatorDto(kind = "remote", libraryId = "lib", itemId = "s9", itemType = "series", provider = "jellyfin")).copy(kind = "series")
    val episode = member("e1", locator = GlobalSearchLocatorDto(kind = "remote", libraryId = "lib", itemId = "e1", itemType = "episode", provider = "jellyfin")).copy(kind = "episode", season = 1, episode = 1)
    api.globalMembersHandler = { _, _, _ -> GlobalSearchMemberPageDto(clusterKey = "c1", members = listOf(series, episode)) }
    api.remoteItemValues["lib:s9"] = RemoteItemDetailDto(RemoteItemDto(id = "s9", name = "Jiste pane ministře", type = "series"))
    mount(api)
    search()
    focus(globalSearchCardTag("m1"))
    press(Key.DirectionCenter)
    compose.waitForIdle()

    compose.onNodeWithTag(TagGlobalSearchChooser).assertDoesNotExist()
    assertEquals(listOf("lib" to "s9"), api.remoteItemRequests)
    assertEquals("s9", remoteOpened?.item?.id)
  }

  @Test
  fun `several catalogues of one addon are one copy that opens directly`() {
    val api = FakeTvApi()
    start(api, listOf(cluster("c1", "m1", title = "One")))
    api.globalMembersHandler = { _, _, _ ->
      GlobalSearchMemberPageDto(
        clusterKey = "c1",
        members = listOf(
          member(
            "m1",
            locator = GlobalSearchLocatorDto(kind = "catalog", addonKey = "a", type = "movie", id = "tt9", catalogId = "films"),
          ),
          member(
            "m2",
            locator = GlobalSearchLocatorDto(kind = "catalog", addonKey = "a", type = "movie", id = "tt9", catalogId = "netflix"),
          ),
        ),
      )
    }
    mount(api)
    search()
    focus(globalSearchCardTag("m1"))
    press(Key.DirectionCenter)
    compose.waitForIdle()

    compose.onNodeWithTag(TagGlobalSearchChooser).assertDoesNotExist()
    assertEquals("tt9", catalogOpened?.meta?.id)
    assertEquals("movie", catalogOpened?.meta?.type)
    assertEquals("Catalog", catalogOpened?.addonName)
  }

  @Test
  fun `a single remote copy is hydrated before its detail opens`() {
    val api = FakeTvApi()
    start(api, listOf(cluster("c1", "m1", title = "One")))
    api.globalMembersHandler = { _, _, _ ->
      GlobalSearchMemberPageDto(
        clusterKey = "c1",
        members = listOf(
          member(
            "m1",
            locator = GlobalSearchLocatorDto(
              kind = "remote",
              libraryId = "lib",
              itemId = "item",
              provider = "jellyfin",
            ),
          ),
        ),
      )
    }
    api.remoteItemValues["lib:item"] = RemoteItemDetailDto(RemoteItemDto(id = "item", name = "One", type = "movie"))
    mount(api)
    search()
    focus(globalSearchCardTag("m1"))
    press(Key.DirectionCenter)
    compose.waitForIdle()

    assertEquals(listOf("lib" to "item"), api.remoteItemRequests)
    assertEquals("jellyfin", remoteOpened?.provider)
    assertEquals("Catalog", remoteOpened?.libraryName)
    assertEquals("item", remoteOpened?.item?.id)
    assertNull(libraryOpened)
  }

  private fun member(
    key: String,
    locator: GlobalSearchLocatorDto = GlobalSearchLocatorDto(kind = "catalog", type = "movie", id = key),
  ) = GlobalSearchMemberDto(
    memberKey = key,
    sourceId = "src",
    sourceClass = "catalog",
    sourceLabel = "Catalog",
    kind = "movie",
    title = "Member $key",
    locator = locator,
  )

  @Test
  fun `results come back after the player when the server forgot the search`() {
    val api = FakeTvApi()
    start(api, listOf(cluster("matrix", "m1", title = "The Matrix")))
    var overlay by androidx.compose.runtime.mutableStateOf(false)
    compose.setContent {
      GlobalSearchScreen(
        api = api,
        onOpenCatalog = { catalogOpened = it },
        onOpenRemote = { remoteOpened = it },
        onOpenLibrary = { libraryOpened = it },
        onOpenPerson = {},
        imageUrl = { null },
        overlayOpen = overlay,
        voiceAvailable = false,
      )
    }
    compose.waitForIdle()
    search()
    compose.onNodeWithTag(globalSearchCardTag("m1")).assertIsDisplayed()

    // A film plays over the search for longer than the server keeps an idle search.
    overlay = true
    compose.waitForIdle()
    api.globalPollHandler = { _, _ -> throw cz.stremiooffline.tv.data.ApiError(cz.stremiooffline.tv.data.ApiFailure.NotFound, status = 404) }
    val startsBefore = api.globalStartCalls.size
    api.globalStartHandler = {
      api.globalPollHandler = { _, revision -> GlobalSearchPollDto(changed = false, revision = revision) }
      GlobalSearchStartResultDto(id = "gs2", snapshot = snapshot(1, listOf(cluster("matrix", "m1", title = "The Matrix"))))
    }
    overlay = false
    compose.waitForIdle()

    assertEquals(startsBefore + 1, api.globalStartCalls.size)
    assertEquals("matrix", api.globalStartCalls.last().query)
    compose.onNodeWithTag(TagGlobalSearchInput).assertTextContains("matrix")
    compose.onNodeWithTag(globalSearchCardTag("m1")).assertIsDisplayed()
  }
}
