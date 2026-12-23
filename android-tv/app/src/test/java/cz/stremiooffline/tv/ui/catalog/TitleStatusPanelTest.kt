@file:OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)

package cz.stremiooffline.tv.ui.catalog

import androidx.compose.ui.input.key.Key
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertContentDescriptionEquals
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertIsNotSelected
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.hasAnyDescendant
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isFocused
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.pressKey
import cz.stremiooffline.tv.data.ApiError
import cz.stremiooffline.tv.data.ApiFailure
import cz.stremiooffline.tv.data.FollowDto
import cz.stremiooffline.tv.data.MetaDto
import cz.stremiooffline.tv.data.TitleStatusDto
import cz.stremiooffline.tv.ui.FakeTvApi
import cz.stremiooffline.tv.ui.TitleStatusPut
import kotlinx.coroutines.CompletableDeferred
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "cs-rCZ-w960dp-h540dp-xhdpi")
class TitleStatusPanelTest {

  @get:Rule val compose = createAndroidComposeRule<androidx.activity.ComponentActivity>()

  private val optionValues = listOf("watching", "planned", "finished", "dropped", "none")

  private fun mount(api: FakeTvApi, type: String = "movie", child: Boolean = false) {
    compose.setContent {
      CatalogDetailScreen(
        api = api,
        args = CatalogDetailArgs(
          MetaDto(id = "tt1", type = type, name = "Heat", poster = "poster.jpg", releaseInfo = "1995"),
          "Cinemeta",
          type,
        ),
        child = child,
        imageUrl = { null },
        onPlay = {},
        onBack = {},
      )
    }
    compose.waitForIdle()
  }

  private fun press(key: Key) {
    compose.onRoot().performKeyInput { pressKey(key) }
    compose.waitForIdle()
  }

  private fun hasTag(tag: String): Boolean =
    compose.onAllNodes(hasTestTag(tag)).fetchSemanticsNodes().isNotEmpty()

  private fun waitForAction() {
    compose.waitUntil(5_000) { hasTag(TagCatalogTitleStatus) }
  }

  private fun waitForLabel(label: String) {
    compose.waitUntil(5_000) {
      compose.onAllNodes(hasTestTag(TagCatalogTitleStatus) and hasContentDescription(label))
        .fetchSemanticsNodes().isNotEmpty()
    }
  }

  private fun waitForOption(value: String) {
    compose.waitUntil(5_000) { hasTag(titleStatusOptionTag(value)) }
  }

  private fun openPanel() {
    compose.onNodeWithTag(TagCatalogTitleStatus).performSemanticsAction(SemanticsActions.RequestFocus)
    compose.waitForIdle()
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagTitleStatusPanel).assertExists()
  }

  private fun choose(value: String) {
    compose.onNodeWithTag(titleStatusOptionTag(value))
      .performSemanticsAction(SemanticsActions.OnClick)
    compose.waitForIdle()
  }

  private fun optionOrder(): List<String> {
    val matcher = optionValues
      .map { hasTestTag(titleStatusOptionTag(it)) }
      .reduce { left, right -> left or right }
    return compose.onAllNodes(matcher).fetchSemanticsNodes()
      .sortedBy { it.boundsInRoot.top }
      .mapNotNull { it.config.getOrNull(SemanticsProperties.TestTag) }
  }

  @Test
  fun `disabled status draws no action`() {
    val fake = FakeTvApi().apply { titleStatusValue = TitleStatusDto(enabled = false) }
    mount(fake)

    compose.waitUntil(5_000) { fake.titleStatusRequests.size == 1 }
    compose.waitForIdle()
    compose.onNodeWithTag(TagCatalogTitleStatus).assertDoesNotExist()
  }

  @Test
  fun `enabled status without a choice is labelled Stav`() {
    val fake = FakeTvApi().apply { titleStatusValue = TitleStatusDto(enabled = true) }
    mount(fake)
    waitForAction()

    compose.onNodeWithTag(TagCatalogTitleStatus).assertContentDescriptionEquals("Stav")
    compose.onNodeWithText("Stav").assertExists()
  }

  @Test
  fun `a derived watching status names its source`() {
    val fake = FakeTvApi().apply {
      titleStatusValue = TitleStatusDto(enabled = true, status = "watching", explicit = false)
    }
    mount(fake)
    waitForAction()

    compose.onNodeWithTag(TagCatalogTitleStatus)
      .assertContentDescriptionEquals("Rozkoukáno · Podle sledování")
    // The name under the icon is the status itself: a television has no hover to reveal it.
    compose.onNodeWithText("Rozkoukáno").assertExists()
    compose.onNodeWithText("Stav").assertDoesNotExist()
  }

  @Test
  fun `status sits between list and follow`() {
    val fake = FakeTvApi().apply {
      titleStatusValue = TitleStatusDto(enabled = true, status = "planned", explicit = true)
      followByMetaValue = FollowDto(id = "f1", type = "series", metaId = "tt1", name = "Heat")
    }
    mount(fake, type = "series")
    compose.waitUntil(5_000) {
      hasTag(TagCatalogTitleStatus) && hasTag(TagCatalogFollow) && hasTag(TagCatalogAddToList)
    }

    assertEquals(
      listOf(TagCatalogAddToList, TagCatalogTitleStatus, TagCatalogFollow),
      compose.actionRowOrder(TagCatalogAddToList, TagCatalogTitleStatus, TagCatalogFollow),
    )
  }

  @Test
  fun `children see the status action`() {
    val fake = FakeTvApi().apply {
      titleStatusValue = TitleStatusDto(enabled = true, status = "planned", explicit = true)
    }
    mount(fake, child = true)
    waitForAction()

    compose.onNodeWithTag(TagCatalogTitleStatus).assertContentDescriptionEquals("Plánuji")
    assertEquals(listOf("movie" to "tt1"), fake.titleStatusRequests)
  }

  @Test
  fun `panel lists the five choices and a derived status checks none`() {
    val fake = FakeTvApi().apply {
      titleStatusValue = TitleStatusDto(enabled = true, status = "planned", explicit = false)
    }
    mount(fake)
    waitForAction()
    openPanel()
    optionValues.forEach(::waitForOption)

    assertEquals(
      optionValues.map(::titleStatusOptionTag),
      optionOrder(),
    )
    compose.onNodeWithTag(titleStatusOptionTag("none")).assertIsSelected()
    compose.onNode(hasTestTag(titleStatusOptionTag("none")) and hasAnyDescendant(hasText("✓")), useUnmergedTree = true)
      .assertExists()
    compose.onAllNodes(hasText("✓"), useUnmergedTree = true).assertCountEquals(1)
  }

  @Test
  fun `an explicit planned status checks planned`() {
    val fake = FakeTvApi().apply {
      titleStatusValue = TitleStatusDto(enabled = true, status = "planned", explicit = true)
    }
    mount(fake)
    waitForAction()
    openPanel()
    waitForOption("planned")

    compose.onNodeWithTag(titleStatusOptionTag("planned")).assertIsSelected()
    compose.onNodeWithTag(titleStatusOptionTag("none")).assertIsNotSelected()
    compose.onNode(hasTestTag(titleStatusOptionTag("planned")) and hasAnyDescendant(hasText("✓")), useUnmergedTree = true)
      .assertExists()
    compose.onAllNodes(hasText("✓"), useUnmergedTree = true).assertCountEquals(1)
  }

  @Test
  fun `choosing dropped updates the label directly and returns focus`() {
    val gate = CompletableDeferred<Unit>()
    val fake = FakeTvApi().apply {
      titleStatusValue = TitleStatusDto(enabled = true, status = "planned", explicit = true)
      setTitleStatusGate = gate
    }
    mount(fake)
    waitForAction()
    openPanel()
    waitForOption("dropped")

    choose("dropped")

    compose.onNodeWithTag(TagTitleStatusPanel).assertDoesNotExist()
    compose.waitUntil(5_000) {
      compose.onAllNodes(hasTestTag(TagCatalogTitleStatus) and hasContentDescription("Zahozeno"))
        .fetchSemanticsNodes().isNotEmpty()
    }
    compose.waitUntil(5_000) { fake.setTitleStatusRequests.size == 1 }
    assertEquals(TitleStatusPut("movie", "tt1", "dropped", "Heat"), fake.setTitleStatusRequests.single())
    compose.waitUntil(5_000) {
      compose.onAllNodes(hasTestTag(TagCatalogTitleStatus) and isFocused())
        .fetchSemanticsNodes().isNotEmpty()
    }
    compose.onNodeWithTag(TagCatalogTitleStatus).assertIsFocused()

    gate.complete(Unit)
    compose.waitForIdle()
    compose.onNodeWithTag(TagCatalogTitleStatus).assertContentDescriptionEquals("Zahozeno")
  }

  @Test
  fun `a failing save restores the previous label and raises the failure notice`() {
    val fake = FakeTvApi().apply {
      titleStatusValue = TitleStatusDto(enabled = true, status = "planned", explicit = true)
      setTitleStatusFailure = ApiError(ApiFailure.Generic)
    }
    mount(fake)
    waitForAction()
    openPanel()
    waitForOption("dropped")

    choose("dropped")

    compose.waitUntil(5_000) { hasTag(TagCatalogMessage) }
    compose.onNodeWithTag(TagCatalogTitleStatus).assertContentDescriptionEquals("Plánuji")
    compose.onNodeWithTag(TagCatalogMessage)
      .assertTextContains("Stav se nepodařilo uložit.")
      .assert(SemanticsMatcher.expectValue(CatalogNoticeKind, CatalogNotice.Failure))
  }

  @Test
  fun `a failing save reads the status again`() {
    val fake = FakeTvApi().apply {
      titleStatusAnswers += TitleStatusDto(enabled = true, status = "planned", explicit = true)
      // What the server holds by the time the save fails: a play elsewhere made it watching.
      titleStatusValue = TitleStatusDto(enabled = true, status = "watching", explicit = false)
      setTitleStatusFailure = ApiError(ApiFailure.Generic)
    }
    mount(fake)
    waitForLabel("Plánuji")
    openPanel()
    waitForOption("dropped")

    choose("dropped")

    waitForLabel("Rozkoukáno · Podle sledování")
    assertEquals(2, fake.titleStatusRequests.size)
  }

  @Test
  fun `choosing the already explicit status sends no request`() {
    val fake = FakeTvApi().apply {
      titleStatusValue = TitleStatusDto(enabled = true, status = "planned", explicit = true)
    }
    mount(fake)
    waitForAction()
    openPanel()
    waitForOption("planned")

    choose("planned")

    compose.onNodeWithTag(TagTitleStatusPanel).assertDoesNotExist()
    compose.waitUntil(5_000) {
      compose.onAllNodes(hasTestTag(TagCatalogTitleStatus) and isFocused())
        .fetchSemanticsNodes().isNotEmpty()
    }
    assertEquals(0, fake.setTitleStatusRequests.size)
  }

  @Test
  fun `the dropped hint follows the shown status`() {
    val fake = FakeTvApi().apply {
      titleStatusValue = TitleStatusDto(enabled = true, status = "planned", explicit = true)
    }
    mount(fake)
    waitForAction()
    openPanel()
    waitForOption("planned")
    compose.onNodeWithTag(TagTitleStatusHint).assertDoesNotExist()

    choose("dropped")
    compose.waitUntil(5_000) {
      compose.onAllNodes(hasTestTag(TagCatalogTitleStatus) and hasContentDescription("Zahozeno"))
        .fetchSemanticsNodes().isNotEmpty()
    }
    openPanel()
    compose.onNodeWithTag(TagTitleStatusHint)
      .assertTextEquals("Zahozený titul zmizí z Pokračovat ve sledování, dokud ho znovu nespustíte.")
  }

  @Test
  fun `reload after a favourite change follows the newly derived status`() {
    val fake = FakeTvApi().apply {
      titleStatusAnswers += TitleStatusDto(enabled = true, status = "planned", explicit = false)
      titleStatusAnswers += TitleStatusDto(enabled = true)
    }
    mount(fake)
    waitForAction()
    waitForLabel("Plánuji · Podle sledování")

    compose.onNodeWithTag(TagCatalogFavourite).performSemanticsAction(SemanticsActions.RequestFocus)
    compose.waitForIdle()
    press(Key.DirectionCenter)

    compose.waitUntil(5_000) {
      fake.favoriteCalls.size == 1 && fake.titleStatusRequests.size == 2
    }
    waitForLabel("Stav")
    assertEquals(listOf("movie" to "tt1", "movie" to "tt1"), fake.titleStatusRequests)
  }

  @Test
  fun `a stale load does not overwrite a newer choice`() {
    val gate = CompletableDeferred<Unit>()
    val fake = FakeTvApi().apply {
      titleStatusValue = TitleStatusDto(enabled = true, status = "planned", explicit = true)
    }
    mount(fake)
    waitForAction()

    fake.titleStatusAnswers += TitleStatusDto(enabled = true, status = "planned", explicit = true)
    fake.titleStatusGate = gate
    compose.onNodeWithTag(TagCatalogFavourite).performSemanticsAction(SemanticsActions.RequestFocus)
    compose.waitForIdle()
    press(Key.DirectionCenter)
    compose.waitUntil(5_000) { fake.titleStatusRequests.size == 2 }

    openPanel()
    waitForOption("dropped")
    choose("dropped")
    compose.waitUntil(5_000) { fake.setTitleStatusRequests.isNotEmpty() }
    gate.complete(Unit)
    compose.waitForIdle()

    compose.onNodeWithTag(TagCatalogTitleStatus).assertContentDescriptionEquals("Zahozeno")
    assertTrue(fake.titleStatusRequests.size == 2)
  }
}
