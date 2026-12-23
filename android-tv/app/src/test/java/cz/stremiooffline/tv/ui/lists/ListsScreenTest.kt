@file:OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)

package cz.stremiooffline.tv.ui.lists

import android.content.Intent
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.isFocused
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.pressKey
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import cz.stremiooffline.tv.data.ListItemView
import cz.stremiooffline.tv.data.ListOwner
import cz.stremiooffline.tv.data.MetaDto
import cz.stremiooffline.tv.data.ListSummary
import cz.stremiooffline.tv.data.ListSource
import cz.stremiooffline.tv.data.TvApi
import cz.stremiooffline.tv.data.ApiError
import cz.stremiooffline.tv.data.ApiFailure
import cz.stremiooffline.tv.ui.FakeTvApi
import cz.stremiooffline.tv.ui.catalog.CatalogDetailArgs
import cz.stremiooffline.tv.ui.catalog.posterTag
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class ListsScreenTest {

  @get:Rule val compose = createEmptyComposeRule()

  private lateinit var scenario: ActivityScenario<ComponentActivity>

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

  private fun api(): FakeTvApi {
    val own = ListSummary(
      id = "own",
      name = "Family films",
      own = true,
      owner = ListOwner("me", "Ada"),
      pinned = false,
      count = 2,
      posters = listOf("family.jpg"),
    )
    val shared = ListSummary(
      id = "shared",
      name = "Weekend",
      own = false,
      owner = ListOwner("bob", "Bob"),
      pinned = true,
      count = 3,
      posters = listOf("weekend.jpg"),
    )
    return FakeTvApi().apply {
      listSummaries += listOf(own, shared)
      listItems[own.id] = mutableListOf(
        ListItemView(type = "movie", id = "tt1", name = "Heat", year = "1995", poster = "heat.jpg"),
        ListItemView(type = "series", id = "tt2", name = "Dark", year = "2017", poster = "dark.jpg"),
      )
    }
  }

  private fun mount(
    api: TvApi,
    onOpenCatalog: (CatalogDetailArgs) -> Unit = {},
    onHint: (String) -> Unit = {},
  ) {
    scenario.onActivity { activity ->
      activity.setContent {
        ListsRoute(api = api, onOpenCatalog = onOpenCatalog, onHint = onHint)
      }
    }
    compose.waitForIdle()
  }

  private fun press(key: Key) {
    compose.onRoot().performKeyInput { pressKey(key) }
    compose.waitForIdle()
  }

  private fun focused(tag: String): Boolean =
    compose.onAllNodes(isFocused()).fetchSemanticsNodes()
      .any { it.config.getOrElse(SemanticsProperties.TestTag) { "" } == tag }

  @Test
  fun `overview shows own and shared sections with counts and the owner`() {
    mount(api())

    compose.onNodeWithText("My lists").assertExists()
    compose.onNodeWithText("Shared with me").assertExists()
    compose.onNodeWithText("Family films").assertExists()
    compose.onNodeWithText("Weekend").assertExists()
    compose.onNodeWithText("2 titles", substring = true).assertExists()
    compose.onNodeWithText("From Bob", substring = true).assertExists()
  }

  @Test
  fun `a linked list shows the MDBList badge`() {
    val api = api().apply {
      listSummaries[0] = listSummaries[0].copy(
        source = ListSource(kind = "mdblist", url = "https://mdblist.com/lists/ada/weekend"),
      )
    }
    mount(api)

    compose.onNodeWithText("MDBList", substring = true).assertExists()
  }

  @Test
  @Config(qualifiers = "w320dp-h640dp-mdpi")
  fun `on a narrow phone the pin button sits below the list name, not beside it`() {
    val api = api().apply {
      listSummaries[0] = listSummaries[0].copy(name = "Films for a long weekend")
    }
    mount(api)
    press(Key.DirectionCenter)
    compose.waitUntil(5_000) { focused(TagListsPin) }

    // Beside the button the name was squeezed to one letter per line.
    val title = compose.onNodeWithText("Films for a long weekend").fetchSemanticsNode().boundsInRoot
    val pin = compose.onNodeWithTag(TagListsPin).fetchSemanticsNode().boundsInRoot
    assertTrue("pin ${pin.top} must start below the name ${title.bottom}", pin.top >= title.bottom)
  }

  @Test
  fun `an unavailable server says lists cannot be stored`() {
    val api = api().apply { listsAvailable = false }
    mount(api)

    compose.onNodeWithText("Lists cannot be stored on this server right now.", substring = true).assertExists()
  }

  @Test
  fun `OK opens a list, pin has first focus, and Back restores the tile`() {
    val api = api()
    mount(api)

    compose.onNodeWithTag(listTileTag("own")).assertIsFocused()
    press(Key.DirectionCenter)
    compose.waitUntil(5_000) { focused(TagListsPin) }
    compose.onNodeWithTag(TagListsPin).assertIsFocused()

    press(Key.DirectionCenter)
    compose.waitForIdle()
    assertEquals(listOf("own" to true), api.pinListRequests)
    compose.onNodeWithTag(TagListsPin).assertTextContains("Unpin from Home", substring = true)

    scenario.onActivity { it.onBackPressedDispatcher.onBackPressed() }
    compose.waitForIdle()
    compose.onNodeWithTag(listTileTag("own")).assertIsFocused()
  }

  @Test
  fun `Down reaches the retry of a list that could not be read`() {
    val api = api()
    api.listFailure = ApiError(ApiFailure.Generic)
    mount(api)

    compose.onNodeWithTag(listTileTag("own")).assertIsFocused()
    press(Key.DirectionCenter)
    compose.waitUntil(5_000) { focused(TagListsPin) }
    press(Key.DirectionDown)
    compose.onNodeWithTag(TagListsDetailRetry).assertIsFocused()

    api.listFailure = null
    press(Key.DirectionCenter)
    compose.waitUntil(5_000) { focused(TagListsPin) }
  }

  @Test
  fun `OK on a title opens the catalogue detail`() {
    val api = api()
    val opened = mutableListOf<CatalogDetailArgs>()
    mount(api, onOpenCatalog = { opened += it })

    compose.onNodeWithTag(listTileTag("own")).assertIsFocused()
    press(Key.DirectionCenter)
    compose.waitUntil(5_000) { focused(TagListsPin) }
    press(Key.DirectionDown)
    compose.onNodeWithTag(posterTag(cz.stremiooffline.tv.data.MetaDto(type = "movie", id = "tt1"))).assertIsFocused()
    press(Key.DirectionCenter)

    assertEquals(1, opened.size)
    assertEquals("tt1", opened.single().meta.id)
    assertEquals("movie", opened.single().type)
    assertEquals("Heat", opened.single().meta.name)
  }

  @Test
  fun `a rejected pin reverts at once and uses the existing notice`() {
    val api = api()
    val gate = kotlinx.coroutines.CompletableDeferred<Unit>()
    api.pinListGate = gate
    api.pinListFailure = ApiError(ApiFailure.Generic, serverMessage = "Pinning is turned off.")
    val hints = mutableListOf<String>()
    mount(api, onHint = { hints += it })

    compose.onNodeWithTag(listTileTag("own")).assertIsFocused()
    press(Key.DirectionCenter)
    compose.waitUntil(5_000) { focused(TagListsPin) }
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagListsPin).assertTextContains("Unpin from Home", substring = true)
    compose.waitUntil(5_000) { api.pinListRequests.size == 1 }

    gate.complete(Unit)
    compose.waitForIdle()
    compose.waitUntil(5_000) { hints.isNotEmpty() }
    compose.onNodeWithTag(TagListsPin).assertTextContains("Pin to Home", substring = true)
    assertEquals(listOf("Pinning is turned off."), hints)
  }

  @Test
  fun `returning from a title focuses the poster that was opened`() {
    val api = api()
    val opened = mutableListOf<String>()
    val token = mutableIntStateOf(0)
    scenario.onActivity { activity ->
      activity.setContent {
        ListsRoute(
          api = api,
          onOpenCatalog = { opened += it.meta.id },
          onHint = {},
          restoreToken = token.intValue,
        )
      }
    }
    compose.waitForIdle()

    compose.onNodeWithTag(listTileTag("own")).assertIsFocused()
    press(Key.DirectionCenter)
    compose.waitUntil(5_000) { focused(TagListsPin) }
    press(Key.DirectionDown)
    press(Key.DirectionRight)
    val second = posterTag(MetaDto(type = "series", id = "tt2"))
    compose.onNodeWithTag(second).assertIsFocused()
    press(Key.DirectionCenter)
    assertEquals(listOf("tt2"), opened)

    token.intValue = 1
    compose.waitUntil(5_000) { focused(second) }
    compose.onNodeWithTag(second).assertIsFocused()

    // A list opened afresh starts at its top, not at a poster remembered from an earlier visit.
    scenario.onActivity { it.onBackPressedDispatcher.onBackPressed() }
    compose.waitUntil(5_000) { focused(listTileTag("own")) }
    press(Key.DirectionCenter)
    compose.waitUntil(5_000) { compose.onAllNodesWithTag(TagListsPin).fetchSemanticsNodes().isNotEmpty() }
    compose.waitForIdle()
    compose.onNodeWithTag(TagListsPin).assertIsFocused()
  }
}
