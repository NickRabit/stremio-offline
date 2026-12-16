@file:OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)

package cz.stremiooffline.tv.ui.catalog

import androidx.compose.ui.input.key.Key
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertIsNotSelected
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.hasAnyDescendant
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.pressKey
import cz.stremiooffline.tv.data.ApiError
import cz.stremiooffline.tv.data.ApiFailure
import cz.stremiooffline.tv.data.ListItemView
import cz.stremiooffline.tv.data.ListOwner
import cz.stremiooffline.tv.data.ListSummary
import cz.stremiooffline.tv.data.ListSource
import cz.stremiooffline.tv.data.MetaDto
import cz.stremiooffline.tv.ui.FakeTvApi
import kotlinx.coroutines.CompletableDeferred
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class AddToListPanelTest {

  @get:Rule val compose = createAndroidComposeRule<androidx.activity.ComponentActivity>()

  private fun list(id: String = "own", own: Boolean = true) = ListSummary(
    id = id,
    name = if (own) "Family films" else "Shared",
    own = own,
    editable = true,
    owner = ListOwner("owner", "Ada"),
    count = 0,
  )

  private fun api(vararg lists: ListSummary): FakeTvApi = FakeTvApi().apply {
    listSummaries += lists
  }

  private fun mount(api: FakeTvApi, child: Boolean = false) {
    compose.setContent {
      CatalogDetailScreen(
        api = api,
        args = CatalogDetailArgs(
          MetaDto(id = "tt1", type = "movie", name = "Heat", poster = "poster.jpg", releaseInfo = "1995"),
          "Cinemeta",
          "movie",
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

  private fun openPanel() {
    compose.onNodeWithTag(TagCatalogAddToList)
      .performSemanticsAction(SemanticsActions.RequestFocus)
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagAddToListPanel).assertExists()
  }

  private fun waitForOption(id: String) {
    compose.waitUntil(5_000) {
      compose.onAllNodes(hasTestTag(addToListOptionTag(id))).fetchSemanticsNodes().isNotEmpty()
    }
  }

  @Test
  fun `checked state comes from containing and OK removes then adds the catalogue title`() {
    val fake = api(list())
    fake.listItems["own"] = mutableListOf(ListItemView(type = "movie", id = "tt1", name = "Heat"))
    mount(fake)
    openPanel()
    waitForOption("own")

    compose.onNodeWithTag(addToListOptionTag("own")).assertIsSelected()
    // The focused row is tinted whether or not it is checked, so the check mark carries the state.
    compose.onNode(hasTestTag(addToListOptionTag("own")) and hasAnyDescendant(hasText("✓")), useUnmergedTree = true).assertExists()
    press(Key.DirectionCenter)
    compose.waitUntil(5_000) { fake.removeFromListRequests.size == 1 }
    compose.onNodeWithTag(addToListOptionTag("own")).assertIsNotSelected()
    compose.onAllNodes(hasText("✓"), useUnmergedTree = true).assertCountEquals(0)
    assertEquals(Triple("own", "movie", "tt1"), fake.removeFromListRequests.single())

    press(Key.DirectionCenter)
    compose.waitUntil(5_000) { fake.addToListRequests.size == 1 }
    compose.onNodeWithTag(addToListOptionTag("own")).assertIsSelected()
    val item = fake.addToListRequests.single().second
    assertEquals("movie", item.type)
    assertEquals("tt1", item.id)
    assertEquals("Heat", item.name)
    assertEquals("1995", item.year)
    assertEquals("poster.jpg", item.poster)
  }

  @Test
  fun `a rejected add reverts at once and shows the existing notice`() {
    val fake = api(list())
    val gate = CompletableDeferred<Unit>()
    fake.addToListGate = gate
    fake.addToListFailure = ApiError(ApiFailure.Generic, serverMessage = "Lists are turned off.")
    mount(fake)
    openPanel()
    waitForOption("own")

    press(Key.DirectionCenter)
    compose.onNodeWithTag(addToListOptionTag("own")).assertIsSelected()
    gate.complete(Unit)

    compose.waitUntil(5_000) { fake.addToListRequests.size == 1 }
    compose.onNodeWithTag(addToListOptionTag("own")).assertIsNotSelected()
    compose.onNodeWithTag(TagAddToListError).assertTextContains("Lists are turned off.", substring = true)
  }

  @Test
  fun `no own list points to the web and Back returns focus to the action`() {
    val fake = api(list("shared", own = false))
    mount(fake)
    openPanel()
    compose.waitUntil(5_000) { fake.listsCalls == 1 && fake.listsContainingRequests.size == 1 }

    compose.onNodeWithTag(TagAddToListCreateOnWeb).assertExists()
    compose.runOnUiThread { compose.activity.onBackPressedDispatcher.onBackPressed() }
    compose.waitForIdle()

    compose.onNodeWithTag(TagAddToListPanel).assertDoesNotExist()
    compose.onNodeWithTag(TagCatalogAddToList).assertIsFocused()
  }

  @Test
  fun `a read-only linked own list is not offered for adding titles`() {
    val linked = list().copy(
      name = "MDBList weekend",
      editable = false,
      source = ListSource(kind = "mdblist", url = "https://mdblist.com/lists/ada/weekend"),
    )
    val fake = api(linked)
    mount(fake)
    openPanel()
    compose.waitUntil(5_000) { fake.listsCalls == 1 }

    compose.onNodeWithTag(addToListOptionTag("own")).assertDoesNotExist()
    compose.onNodeWithTag(TagAddToListCreateOnWeb).assertExists()
  }

  @Test
  fun `an editable linked Trakt list is offered for adding titles`() {
    val linked = list().copy(
      name = "Trakt watchlist",
      editable = true,
      source = ListSource(kind = "trakt", url = "https://trakt.tv/users/ada/watchlist"),
    )
    val fake = api(linked)
    mount(fake)
    openPanel()
    waitForOption("own")

    compose.onNodeWithTag(addToListOptionTag("own")).assertExists()
  }

  @Test
  fun `an older server without editable still offers unlinked own lists`() {
    val own = ListSummary(
      id = "own",
      name = "Family films",
      own = true,
      owner = ListOwner("owner", "Ada"),
      count = 0,
    )
    val linked = own.copy(
      id = "linked",
      name = "Trakt watchlist",
      source = ListSource(kind = "trakt", url = "https://trakt.tv/users/ada/watchlist"),
    )
    val fake = api(own, linked)
    mount(fake)
    openPanel()
    waitForOption("own")

    compose.onNodeWithTag(addToListOptionTag("own")).assertExists()
    compose.onNodeWithTag(addToListOptionTag("linked")).assertDoesNotExist()
  }

  @Test
  fun `a child detail never offers or asks for lists`() {
    val fake = api(list())
    mount(fake, child = true)

    compose.onNodeWithTag(TagCatalogAddToList).assertDoesNotExist()
    assertEquals(0, fake.listsCalls)
    assertEquals(0, fake.listsContainingRequests.size)
  }
}
