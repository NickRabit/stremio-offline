@file:OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)

package cz.stremiooffline.tv.ui.detail

import androidx.compose.ui.input.key.Key
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.pressKey
import cz.stremiooffline.tv.data.MetaDto
import cz.stremiooffline.tv.data.RowMoreDto
import cz.stremiooffline.tv.data.TitleRowDto
import cz.stremiooffline.tv.ui.FakeTvApi
import cz.stremiooffline.tv.ui.catalogPageKey
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class AddonRowScreenTest {

  @get:Rule val compose = createComposeRule()

  private val extra = mapOf("studio" to "studio")
  private val more = RowMoreDto("addon", "movie", "studio", extra)
  private val args = AddonRowArgs(
    row = TitleRowDto(
      kind = "studio",
      name = "Alpha",
      more = more,
    ),
    type = "movie",
    id = "current",
  )
  private val key = catalogPageKey("addon", "movie", "studio", extra)

  private fun meta(id: String) = MetaDto(id = id, type = "movie", name = "Title $id")

  private fun mount(api: FakeTvApi, args: AddonRowArgs = this.args) {
    compose.setContent {
      AddonRowScreen(
        api = api,
        args = args,
        imageUrl = { null },
        onOpenTitle = { _, _ -> },
        onBack = {},
      )
    }
    compose.waitForIdle()
  }

  private fun focus(tag: String) {
    compose.onNodeWithTag(TagAddonRowGrid).performScrollToNode(hasTestTag(tag))
    compose.onNodeWithTag(tag).performSemanticsAction(SemanticsActions.RequestFocus)
    compose.waitForIdle()
  }

  @Test
  fun `a related row shows the related heading and loads its related extra`() {
    val relatedExtra = mapOf("related" to "example-title")
    val relatedMore = RowMoreDto("example-addon", "movie", "example-related", relatedExtra)
    val relatedArgs = AddonRowArgs(
      row = TitleRowDto(kind = "related", more = relatedMore),
      type = "movie",
      id = "current",
    )
    val api = FakeTvApi().apply {
      catalogExtraPages[catalogPageKey("example-addon", "movie", "example-related", relatedExtra)] =
        listOf(listOf(meta("m1")))
    }

    mount(api, relatedArgs)
    compose.waitUntil(5_000) { api.catalogPageRequests.isNotEmpty() }
    compose.onNodeWithText("More like this").assertExists()
    compose.onNodeWithTag(relatedTitleTag("m1")).assertExists()
    assertEquals(relatedExtra, api.catalogPageRequests.first().extra)
  }

  @Test
  fun `focus near the end pages with skip and stops when a page adds nothing new`() {
    val first = (0 until 8).map { meta("m$it") }
    val api = FakeTvApi().apply {
      catalogExtraPages[key] = listOf(first, listOf(meta("m8")), listOf(meta("m8")))
    }
    mount(api)
    compose.waitUntil(5_000) { api.catalogPageRequests.size == 1 }
    compose.onNodeWithText("Studio: Alpha").assertExists()

    focus(relatedTitleTag("m4"))
    compose.waitUntil(5_000) { api.catalogPageRequests.size == 2 }
    focus(relatedTitleTag("m8"))
    compose.waitUntil(5_000) { api.catalogPageRequests.size == 3 }
    focus(relatedTitleTag("m0"))
    focus(relatedTitleTag("m8"))

    assertEquals(listOf(0, 8, 9), api.catalogPageRequests.map { it.skip })
  }

  @Test
  fun `a failed first page can be retried`() {
    val api = FakeTvApi().apply {
      failCatalog = true
      catalogExtraPages[key] = listOf(listOf(meta("m1")))
    }
    mount(api)
    compose.waitUntil(5_000) {
      compose.onAllNodes(hasTestTag(TagAddonRowRetry)).fetchSemanticsNodes().isNotEmpty()
    }
    compose.onNodeWithText("These titles could not be loaded.").assertExists()
    api.failCatalog = false

    compose.onNodeWithTag(TagAddonRowRetry).performSemanticsAction(SemanticsActions.RequestFocus)
    compose.onRoot().performKeyInput { pressKey(Key.DirectionCenter) }
    compose.waitUntil(5_000) { api.catalogPageRequests.size == 2 }
    compose.onNodeWithTag(relatedTitleTag("m1")).assertExists()
  }

  @Test
  fun `an empty first page reports the empty message`() {
    val api = FakeTvApi().apply {
      catalogExtraPages[key] = emptyList()
    }
    mount(api)
    compose.waitUntil(5_000) { api.catalogPageRequests.size == 1 }
    compose.onNodeWithText("No titles here.").assertExists()
  }

  @Test
  fun `a restored focus key loads forward until its card is available`() {
    val api = FakeTvApi().apply {
      catalogExtraPages[key] = listOf(
        listOf(meta("m0"), meta("m1")),
        (2 until 10).map { meta("m$it") },
      )
    }
    mount(api, args.copy(focusKey = "movie:m2"))
    compose.waitUntil(5_000) { api.catalogPageRequests.size == 2 }

    compose.onNodeWithTag(relatedTitleTag("m2")).assertIsFocused()
    assertEquals(listOf(0, 2), api.catalogPageRequests.map { it.skip })
  }
}
