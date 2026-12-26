@file:OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)

package cz.stremiooffline.tv.ui.detail

import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertIsNotFocused
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.pressKey
import cz.stremiooffline.tv.data.MetaDto
import cz.stremiooffline.tv.data.RelatedTitleDto
import cz.stremiooffline.tv.data.RowMoreDto
import cz.stremiooffline.tv.data.TitleExtrasDto
import cz.stremiooffline.tv.data.TitlePersonDto
import cz.stremiooffline.tv.data.TitleRowDto
import cz.stremiooffline.tv.ui.FakeTvApi
import cz.stremiooffline.tv.ui.catalogPageKey
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class AddonRowsTest {

  @get:Rule val compose = createComposeRule()

  private val related = RelatedTitleDto(type = "movie", id = "related", name = "Related")
  private val first = RelatedTitleDto(type = "movie", id = "first", name = "First")
  private val second = RelatedTitleDto(type = "movie", id = "second", name = "Second")

  private fun more(catalog: String = "studio") = RowMoreDto(
    addon = "addon",
    type = "movie",
    catalog = catalog,
    extra = mapOf("studio" to catalog),
  )

  private fun row(
    kind: String = "studio",
    name: String = "Alpha",
    items: List<RelatedTitleDto> = emptyList(),
    more: RowMoreDto? = null,
  ) = TitleRowDto(kind = kind, name = name, items = items, more = more)

  private fun loaded(
    api: FakeTvApi = FakeTvApi(),
    rows: List<TitleRowDto>,
    related: List<RelatedTitleDto> = listOf(this.related),
    relatedMore: RowMoreDto? = null,
    relatedShape: String? = null,
  ): TitleExtrasState {
    api.titleExtrasValue = TitleExtrasDto(
      related = related,
      relatedShape = relatedShape,
      relatedMore = relatedMore,
      rows = rows,
    )
    return TitleExtrasState().also { state ->
      runBlocking { state.load(api, "movie", "current", "en") }
    }
  }

  private fun mount(
    state: TitleExtrasState,
    opener: ((TitleRowDto, String) -> Unit)? = null,
    restoreKey: () -> String? = { null },
    titleOpener: ((RelatedTitleDto, String) -> Unit)? = null,
  ) {
    compose.setContent {
      CompositionLocalProvider(
        LocalAddonRowOpener provides opener,
        LocalAddonRowTitleOpener provides titleOpener,
        LocalAddonRowRestoreKey provides restoreKey(),
      ) {
        TitleExtrasRows(
          state = state,
          imageUrl = { null },
          onPerson = {},
          onRelated = {},
          onUpFromRows = {},
          videoResolver = { false },
        )
      }
    }
    compose.waitForIdle()
  }

  @Test
  fun `rows render after related with their heading and cards`() {
    val state = loaded(rows = listOf(row(items = listOf(first))))
    mount(state)

    compose.onNodeWithText("Studio: Alpha").assertExists()
    compose.onNodeWithTag(relatedTitleTag("first")).assertExists()
    val relatedTop = compose.onNodeWithTag(relatedTitleTag("related")).getUnclippedBoundsInRoot().top
    val addonTop = compose.onNodeWithTag(relatedTitleTag("first")).getUnclippedBoundsInRoot().top
    assertTrue(addonTop > relatedTop)
  }

  @Test
  fun `an items-less row waits for the related row to take focus and requests once`() {
    val api = FakeTvApi()
    api.catalogExtraPages[catalogPageKey("addon", "movie", "studio", mapOf("studio" to "studio"))] =
      listOf(listOf(MetaDto(id = "loaded", type = "movie", name = "Loaded", posterShape = "landscape")))
    val state = loaded(api, rows = listOf(row(more = more())))
    mount(state)

    assertTrue(api.catalogPageRequests.isEmpty())
    compose.runOnIdle { assertTrue(state.focusFirst()) }
    compose.waitUntil(5_000) { api.catalogPageRequests.size == 1 }
    compose.onNodeWithTag(relatedTitleTag("loaded")).assertExists()

    compose.onRoot().performKeyInput { pressKey(Key.DirectionDown) }
    compose.waitForIdle()
    assertEquals(1, api.catalogPageRequests.size)
    assertEquals(0, api.catalogPageRequests.single().skip)
  }

  @Test
  fun `a lazy row keeps a short preview of different titles so Show all stays near`() {
    val api = FakeTvApi()
    api.catalogExtraPages[catalogPageKey("addon", "movie", "studio", mapOf("studio" to "studio"))] =
      listOf((listOf(0, 1, 0) + (2 until 15)).map { MetaDto(id = "loaded$it", type = "movie", name = "Loaded $it") })
    val state = loaded(api, rows = listOf(row(more = more())))
    mount(state)

    compose.runOnIdle { assertTrue(state.focusFirst()) }
    compose.waitUntil(5_000) { state.addonRows.rows.single().load == AddonRowLoad.Ready }
    assertEquals(
      (0 until AddonRowPreview).map { "loaded$it" },
      state.addonRows.rows.single().items.map { it.id },
    )
  }

  @Test
  fun `an inline row with a grid keeps the same short preview`() {
    val inline = (0 until 15).map { RelatedTitleDto(type = "movie", id = "inline$it", name = "Inline $it") }
    val state = loaded(rows = listOf(row(items = inline, more = more()), row(kind = "cast", name = "Beta", items = inline)))
    mount(state)

    assertEquals(inline.take(AddonRowPreview), state.addonRows.rows[0].items)
    assertEquals(inline, state.addonRows.rows[1].items)
  }

  @Test
  fun `a failed lazy row hides itself`() {
    val api = FakeTvApi().apply { failCatalog = true }
    val state = loaded(api, rows = listOf(row(more = more())))
    mount(state)

    compose.runOnIdle { assertTrue(state.focusFirst()) }
    compose.waitUntil(5_000) { api.catalogPageRequests.size == 1 }
    compose.waitUntil(5_000) {
      compose.onAllNodes(hasText("Studio: Alpha")).fetchSemanticsNodes().isEmpty()
    }
  }

  @Test
  fun `D-pad walks related and two addon rows in both directions`() {
    val state = loaded(
      rows = listOf(
        row(name = "Alpha", items = listOf(first)),
        row(kind = "collection", name = "Beta", items = listOf(second)),
      ),
    )
    mount(state)
    compose.onNodeWithTag(relatedTitleTag("related"))
      .performSemanticsAction(SemanticsActions.RequestFocus)

    compose.onRoot().performKeyInput { pressKey(Key.DirectionDown) }
    compose.waitForIdle()
    compose.onNodeWithTag(relatedTitleTag("first")).assertIsFocused()

    compose.onRoot().performKeyInput { pressKey(Key.DirectionDown) }
    compose.waitForIdle()
    compose.onNodeWithTag(relatedTitleTag("second")).assertIsFocused()

    compose.onRoot().performKeyInput { pressKey(Key.DirectionUp) }
    compose.waitForIdle()
    compose.onNodeWithTag(relatedTitleTag("first")).assertIsFocused()

    compose.onRoot().performKeyInput { pressKey(Key.DirectionUp) }
    compose.waitForIdle()
    compose.onNodeWithTag(relatedTitleTag("related")).assertIsFocused()
  }

  @Test
  fun `Show all calls the opener and is absent without one`() {
    var opened: Pair<TitleRowDto, String>? = null
    val openedState = loaded(rows = listOf(row(items = listOf(first), more = more())))
    mount(openedState, opener = { row, key -> opened = row to key })

    compose.onNodeWithTag(addonRowShowAllTag(0)).assertExists()
    compose.onNodeWithTag(addonRowShowAllTag(0))
      .performSemanticsAction(SemanticsActions.RequestFocus)
    compose.onRoot().performKeyInput { pressKey(Key.DirectionCenter) }
    compose.waitForIdle()

    assertNotNull(opened)
    assertEquals("studio", opened!!.first.kind)
    assertTrue(opened!!.second.isNotBlank())
  }

  @Test
  fun `Show all is not drawn with the default null opener`() {
    val state = loaded(rows = listOf(row(items = listOf(first), more = more())))
    mount(state)

    compose.onNodeWithTag(addonRowShowAllTag(0)).assertDoesNotExist()
  }

  @Test
  fun `related Show all requires both relatedMore and an opener`() {
    var opener by mutableStateOf<((TitleRowDto, String) -> Unit)?>(null)
    val state = loaded(rows = emptyList(), related = listOf(first))
    compose.setContent {
      CompositionLocalProvider(LocalAddonRowOpener provides opener) {
        TitleExtrasRows(
          state = state,
          imageUrl = { null },
          onPerson = {},
          onRelated = {},
          onUpFromRows = {},
          videoResolver = { false },
        )
      }
    }
    compose.waitForIdle()
    compose.onNodeWithTag(RELATED_SHOW_ALL_KEY).assertDoesNotExist()

    compose.runOnIdle { opener = { _, _ -> } }
    compose.waitForIdle()
    compose.onNodeWithTag(RELATED_SHOW_ALL_KEY).assertDoesNotExist()

    compose.runOnIdle {
      state.extras = state.extras?.copy(
        relatedMore = RowMoreDto(
          addon = "example-addon",
          type = "movie",
          catalog = "example-related",
          extra = mapOf("related" to "example-title"),
        ),
      )
    }
    compose.waitForIdle()
    compose.onNodeWithTag(RELATED_SHOW_ALL_KEY).assertExists()
  }

  @Test
  fun `related Show all follows the preview, is reachable with the D-pad and opens the related row`() {
    val relatedTitles = (0 until 15).map {
      RelatedTitleDto(type = "movie", id = "related-$it", name = "Related $it")
    }
    val relatedMore = RowMoreDto(
      addon = "example-addon",
      type = "movie",
      catalog = "example-related",
      extra = mapOf("related" to "example-title"),
    )
    var opened: Pair<TitleRowDto, String>? = null
    val state = loaded(
      rows = emptyList(),
      related = relatedTitles,
      relatedMore = relatedMore,
      relatedShape = "landscape",
    )
    mount(state, opener = { row, key -> opened = row to key })

    compose.onNodeWithTag(relatedTitleTag("related-0"))
      .performSemanticsAction(SemanticsActions.RequestFocus)
    for (index in 1 until AddonRowPreview) {
      compose.onRoot().performKeyInput { pressKey(Key.DirectionRight) }
      compose.waitForIdle()
      compose.onNodeWithTag(relatedTitleTag("related-$index")).assertIsFocused()
    }
    compose.onRoot().performKeyInput { pressKey(Key.DirectionRight) }
    compose.waitForIdle()
    compose.onNodeWithTag(RELATED_SHOW_ALL_KEY).assertIsFocused()

    compose.onRoot().performKeyInput { pressKey(Key.DirectionCenter) }
    compose.waitForIdle()
    assertEquals(
      TitleRowDto(
        kind = "related",
        name = "",
        items = emptyList(),
        shape = "landscape",
        more = relatedMore,
      ),
      opened?.first,
    )
    assertEquals(RELATED_SHOW_ALL_KEY, opened?.second)
  }

  @Test
  fun `the restore key focuses the row card after it is ready`() {
    var openedKey: String? = null
    var restoreKey by mutableStateOf<String?>(null)
    val state = loaded(rows = listOf(row(items = listOf(first), more = more())))
    mount(
      state = state,
      opener = { _, key -> openedKey = key },
      restoreKey = { restoreKey },
    )
    compose.onNodeWithTag(addonRowShowAllTag(0))
      .performSemanticsAction(SemanticsActions.RequestFocus)
    compose.onRoot().performKeyInput { pressKey(Key.DirectionCenter) }
    compose.waitForIdle()
    compose.runOnIdle {
      state.focusFirst()
      restoreKey = openedKey
    }
    compose.waitForIdle()

    compose.onNodeWithTag(addonRowShowAllTag(0)).assertIsFocused()
  }

  @Test
  fun `without related titles Down from the cast reaches a lazy row and focuses it once loaded`() {
    val api = FakeTvApi()
    api.catalogExtraPages[catalogPageKey("addon", "movie", "studio", mapOf("studio" to "studio"))] =
      listOf(listOf(MetaDto(id = "loaded", type = "movie", name = "Loaded")))
    api.titleExtrasValue = TitleExtrasDto(
      people = listOf(TitlePersonDto(name = "Actor", role = "cast")),
      rows = listOf(row(more = more())),
    )
    val state = TitleExtrasState().also { runBlocking { it.load(api, "movie", "current", "en") } }
    mount(state)
    assertTrue(api.catalogPageRequests.isEmpty())
    compose.onNodeWithTag(titlePersonTag("Actor")).performSemanticsAction(SemanticsActions.RequestFocus)
    compose.onRoot().performKeyInput { pressKey(Key.DirectionDown) }
    compose.waitUntil(5_000) { api.catalogPageRequests.size == 1 }
    compose.waitForIdle()
    compose.onNodeWithTag(relatedTitleTag("loaded")).assertIsFocused()
  }

  @Test
  fun `a card opened from an addon row goes through the row title opener with its key`() {
    var opened: Pair<String, String>? = null
    val state = loaded(rows = listOf(row(items = listOf(first))))
    mount(state, titleOpener = { title, key -> opened = title.id to key })
    compose.onNodeWithTag(relatedTitleTag("first")).performSemanticsAction(SemanticsActions.OnClick)
    compose.waitForIdle()
    assertEquals("first", opened?.first)
    assertTrue(opened!!.second.startsWith("addon-row:0:title:movie:first"))
  }

  @Test
  fun `a row that finishes loading after the viewer moved back up does not take focus`() {
    val api = FakeTvApi()
    val gate = kotlinx.coroutines.CompletableDeferred<Unit>()
    api.catalogPageGate = gate
    api.catalogExtraPages[catalogPageKey("addon", "movie", "studio", mapOf("studio" to "studio"))] =
      listOf(listOf(MetaDto(id = "loaded", type = "movie", name = "Loaded")))
    val state = loaded(api, rows = listOf(row(more = more())))
    mount(state)
    compose.onNodeWithTag(relatedTitleTag("related")).performSemanticsAction(SemanticsActions.RequestFocus)
    compose.onRoot().performKeyInput { pressKey(Key.DirectionDown) }
    compose.waitUntil(5_000) { api.catalogPageRequests.size == 1 }
    compose.onRoot().performKeyInput { pressKey(Key.DirectionLeft) }
    gate.complete(Unit)
    compose.waitUntil(5_000) {
      compose.onAllNodes(hasTestTag(relatedTitleTag("loaded"))).fetchSemanticsNodes().isNotEmpty()
    }
    compose.waitForIdle()
    compose.onNodeWithTag(relatedTitleTag("related")).assertIsFocused()
  }

  @Test
  fun `Back to a card of a lazy row loads the row again and focuses that card`() {
    val api = FakeTvApi()
    api.catalogExtraPages[catalogPageKey("addon", "movie", "studio", mapOf("studio" to "studio"))] =
      listOf(listOf(MetaDto(id = "a", type = "movie", name = "A"), MetaDto(id = "b", type = "movie", name = "B")))
    val state = loaded(api, rows = listOf(row(more = more())))
    mount(state, restoreKey = { "addon-row:0:title:movie:b" })
    compose.waitUntil(5_000) { api.catalogPageRequests.size == 1 }
    compose.waitForIdle()
    compose.onNodeWithTag(relatedTitleTag("b")).assertIsFocused()
  }

  @Test
  fun `the Show all card draws its arrow instead of repeating the label`() {
    val state = loaded(rows = listOf(row(items = listOf(first), more = more())))
    mount(state, opener = { _, _ -> })
    compose.onNodeWithTag(addonRowShowAllIconTag(0), useUnmergedTree = true).assertExists()
    assertEquals(1, compose.onAllNodes(hasText("Show all"), useUnmergedTree = true).fetchSemanticsNodes().size)
  }

  @Test
  fun `Down from a later related card enters the first card of the addon row`() {
    val other = RelatedTitleDto(type = "movie", id = "other", name = "Other")
    val state = loaded(
      rows = listOf(row(items = listOf(first, second))),
      related = listOf(related, other),
    )
    mount(state)
    compose.onNodeWithTag(relatedTitleTag("other")).performSemanticsAction(SemanticsActions.RequestFocus)
    compose.onRoot().performKeyInput { pressKey(Key.DirectionDown) }
    compose.waitForIdle()
    compose.onNodeWithTag(relatedTitleTag("first")).assertIsFocused()
  }

  @Test
  fun `a lazy row started from the detail's own rows does not take focus by itself`() {
    val api = FakeTvApi()
    val gate = kotlinx.coroutines.CompletableDeferred<Unit>()
    api.catalogPageGate = gate
    api.catalogExtraPages[catalogPageKey("addon", "movie", "studio", mapOf("studio" to "studio"))] =
      listOf(listOf(MetaDto(id = "loaded", type = "movie", name = "Loaded")))
    val state = loaded(api, rows = listOf(row(more = more())), related = emptyList())
    mount(state)
    compose.runOnIdle { assertTrue(state.focusFirst()) }
    compose.waitForIdle()
    compose.waitUntil(5_000) { api.catalogPageRequests.size == 1 }
    gate.complete(Unit)
    compose.waitUntil(5_000) {
      compose.onAllNodes(hasTestTag(relatedTitleTag("loaded"))).fetchSemanticsNodes().isNotEmpty()
    }
    compose.waitForIdle()
    compose.onNodeWithTag(relatedTitleTag("loaded")).assertIsNotFocused()
    compose.runOnIdle { assertTrue(state.focusFirst()) }
    compose.waitForIdle()
    compose.onNodeWithTag(relatedTitleTag("loaded")).assertIsFocused()
  }
}
