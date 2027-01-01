@file:OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)

package cz.stremiooffline.tv.ui.catalog

import androidx.compose.foundation.layout.width
import androidx.compose.ui.unit.dp
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.isFocused
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performSemanticsAction
import cz.stremiooffline.tv.ui.components.FocusButton
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/** The one action row every detail draws: one order, whatever a detail happens to offer. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class DetailActionRowTest {

  @get:Rule val compose = createComposeRule()

  private val primaryTag = "row_primary"
  private val primaryLabel = "Play"
  private val caption = ActionCaption()

  private fun action(tag: String, label: String = tag) =
    DetailAction(label = label, icon = null, onClick = {}, tag = tag)

  private val everything = listOf(
    "row_start_over",
    "row_sources",
    "row_to_library",
    "row_favourite",
    "row_add_to_list",
    "row_unwatched",
    "row_watched",
    "row_extra_a",
    "row_extra_b",
  )

  private fun mount(
    startOver: DetailAction? = action("row_start_over"),
    toLibrary: DetailAction? = action("row_to_library"),
    addToList: DetailAction? = action("row_add_to_list"),
    titleStatus: DetailAction? = null,
    follow: DetailAction? = null,
    unwatched: DetailAction? = action("row_unwatched"),
    watched: DetailAction? = action("row_watched"),
    extras: List<DetailAction> = listOf(action("row_extra_a"), action("row_extra_b")),
  ) {
    compose.setContent {
      DetailActionRow(
        primary = { FocusButton(primaryLabel, {}, Modifier.testTag(primaryTag), height = DetailActionHeight) },
        startOver = startOver,
        sources = { FocusButton("Sources", {}, Modifier.testTag("row_sources"), height = DetailActionHeight) },
        toLibrary = toLibrary,
        favourite = DetailAction(
          label = "row_favourite",
          icon = null,
          glyph = "☆",
          onClick = {},
          tag = "row_favourite",
        ),
        addToList = addToList,
        titleStatus = titleStatus,
        follow = follow,
        unwatched = unwatched,
        watched = watched,
        caption = caption,
        extras = extras,
      )
    }
  }

  /** The row's own buttons as the tree draws them: left to right. */
  private fun drawnOrder(): List<String> {
    val tags = listOf(primaryTag) + everything
    val matcher = tags.map { hasTestTag(it) }
      .reduce { left, right -> left or right }
    return compose.onAllNodes(matcher).fetchSemanticsNodes()
      .mapNotNull { it.config.getOrNull(SemanticsProperties.TestTag) }
  }

  @Test
  fun `the row draws every action in the shared order`() {
    mount()

    assertEquals(
      listOf(
        primaryTag,
        "row_sources",
        "row_start_over",
        "row_to_library",
        "row_favourite",
        "row_add_to_list",
        "row_unwatched",
        "row_watched",
        "row_extra_a",
        "row_extra_b",
      ),
      drawnOrder(),
    )
  }

  @Test
  fun `an action a detail does not offer is not drawn`() {
    mount(startOver = null, unwatched = null, extras = emptyList())

    assertEquals(
      listOf(primaryTag, "row_sources", "row_to_library", "row_favourite", "row_add_to_list", "row_watched"),
      drawnOrder(),
    )
  }

  @Test
  @Config(qualifiers = "cs-w840dp-h540dp-xhdpi")
  @GraphicsMode(GraphicsMode.Mode.NATIVE)
  fun `a resumed series keeps the folder on the same line while sources load`() {
    val loading = mutableStateOf(true)
    val pending = mutableStateOf(false)
    val finding = mutableStateOf(false)
    compose.setContent {
      DetailActionRow(
        modifier = Modifier.width(840.dp),
        primary = { DetailPlayButton(pending.value, finding.value, true) {} },
        sources = { DetailSourcesButton(26, loading.value) {} },
        startOver = action("start"),
        toLibrary = action("save"),
        favourite = action("star"),
        addToList = action("list"),
        titleStatus = action("status"),
        follow = action("follow", "Sledovat"),
        unwatched = action("forget"),
        watched = action("watched"),
        extras = listOf(action(TagCatalogShowInLibrary)),
        caption = caption,
      )
    }
    fun position(tag: String) = compose.onNodeWithTag(tag).fetchSemanticsNode().positionInRoot
    val folder = position(TagCatalogShowInLibrary)
    assertEquals(position(TagCatalogPrimary).y, folder.y)
    compose.runOnIdle { loading.value = false }
    assertEquals(folder, position(TagCatalogShowInLibrary))
    compose.runOnIdle {
      loading.value = true
      finding.value = true
    }
    assertEquals(folder.y, position(TagCatalogShowInLibrary).y)
    compose.runOnIdle { pending.value = true }
    assertEquals(folder.y, position(TagCatalogShowInLibrary).y)
  }

  @Test
  @Config(qualifiers = "cs-w840dp-h540dp-xhdpi")
  fun `a full row squeezes none of its buttons`() {
    mount(
      titleStatus = action("row_status"),
      follow = action("row_follow", "Sledujete"),
      extras = listOf(action("row_extra_a", "Složka"), action("row_extra_b", "Něco dalšího")),
    )

    val widths = (everything - "row_sources" + "row_status" + "row_follow")
      .associateWith { compose.onNodeWithTag(it).fetchSemanticsNode().size.width }
    assertEquals(widths.toString(), 1, widths.values.distinct().size)
  }

  @Test
  @Config(qualifiers = "w640dp-h540dp-xhdpi")
  fun `the line below is reached from either end of the first line, and left from the last`() {
    mount(
      titleStatus = action("row_status"),
      follow = action("row_follow"),
      extras = listOf(action("row_extra_a"), action("row_extra_b")),
    )
    fun top(tag: String) = compose.onNodeWithTag(tag).fetchSemanticsNode().positionInRoot.y
    val first = top("row_start_over")
    val icons = everything - "row_sources" + "row_status" + "row_follow"
    val firstLineEnd = icons.filter { top(it) == first }
      .maxBy { compose.onNodeWithTag(it).fetchSemanticsNode().positionInRoot.x }

    for (from in listOf(primaryTag, firstLineEnd)) {
      compose.onNodeWithTag(from).performSemanticsAction(SemanticsActions.RequestFocus)
      compose.waitForIdle()
      assertTrue(from, compose.runOnIdle { caption.focusLineBelow() })
      compose.waitForIdle()
      assertTrue(from, compose.onNode(isFocused()).fetchSemanticsNode().positionInRoot.y > first)
      assertFalse(from, compose.runOnIdle { caption.focusLineBelow() })
    }
  }

  @Test
  @Config(qualifiers = "w500dp-h540dp-xhdpi")
  fun `the line below is entered at its left end, past what cannot be pressed`() {
    // Status and Follow are drawn once their answers arrive, after everything to their right.
    val answered = mutableStateOf(false)
    val follows = mutableStateOf(true)
    compose.setContent {
      fun late(tag: String, enabled: Boolean = true) =
        if (answered.value) DetailAction(tag, null, {}, tag, enabled = enabled) else null
      DetailActionRow(
        primary = { FocusButton(primaryLabel, {}, Modifier.testTag(primaryTag), height = DetailActionHeight) },
        startOver = action("row_start_over"),
        sources = { FocusButton("Sources", {}, Modifier.testTag("row_sources"), height = DetailActionHeight) },
        toLibrary = action("row_to_library"),
        favourite = action("row_favourite"),
        addToList = action("row_add_to_list"),
        titleStatus = late("row_status", follows.value),
        follow = late("row_follow", follows.value),
        unwatched = action("row_unwatched"),
        watched = action("row_watched"),
        caption = caption,
        extras = listOf(action("row_extra_a"), action("row_extra_b")),
      )
    }
    compose.runOnIdle { answered.value = true }
    fun at(tag: String) = compose.onNodeWithTag(tag).fetchSemanticsNode().positionInRoot
    fun enter(): String {
      compose.onNodeWithTag(primaryTag).performSemanticsAction(SemanticsActions.RequestFocus)
      compose.waitForIdle()
      assertTrue(compose.runOnIdle { caption.focusLineBelow() })
      compose.waitForIdle()
      return compose.onNode(isFocused()).fetchSemanticsNode().config[SemanticsProperties.TestTag]
    }
    val icons = everything - "row_sources" + "row_status" + "row_follow"
    val below = icons.filter { at(it).y > at("row_start_over").y }.sortedWith(compareBy({ at(it).y }, { at(it).x }))
    assertTrue(below.toString(), below.first() in listOf("row_status", "row_follow"))

    assertEquals(below.first(), enter())
    compose.runOnIdle { follows.value = false }
    assertEquals(below.first { it != "row_status" && it != "row_follow" }, enter())
  }

  @Test
  fun `a row on one line lets Down out of it`() {
    mount()

    compose.onNodeWithTag("row_sources").performSemanticsAction(SemanticsActions.RequestFocus)
    compose.waitForIdle()
    assertFalse(compose.runOnIdle { caption.focusLineBelow() })
  }

  @Test
  fun `every action is the same height and every icon carries its short name under it, as on the web`() {
    mount()

    val heights = (listOf(primaryTag, "row_sources") + everything)
      .associateWith { compose.onNodeWithTag(it).fetchSemanticsNode().size.height }
    assertEquals(1, heights.values.distinct().size)

    // The row's own slots take the web's short names; an extra keeps the name it was given.
    listOf("From start", "To library", "Favourite", "To list", "Unwatched", "Watched", "row_extra_a", "row_extra_b")
      .forEach { compose.onNodeWithText(it).assertExists() }
  }

  @Test
  fun `the caption names the focused icon and clears on the primary`() {
    mount()

    compose.onNodeWithTag("row_watched").performSemanticsAction(SemanticsActions.RequestFocus)
    compose.waitForIdle()
    compose.onNodeWithTag(TagActionCaption).assertTextEquals("Watched")

    compose.onNodeWithTag(primaryTag).performSemanticsAction(SemanticsActions.RequestFocus)
    compose.waitForIdle()
    compose.onNodeWithTag(TagActionCaption).assertDoesNotExist()
  }
}
