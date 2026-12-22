@file:OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)

package cz.stremiooffline.tv.ui.favorites

import android.content.Intent
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.focusable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusDirection
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.isFocused
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.pressKey
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import cz.stremiooffline.tv.data.BrowseItem
import cz.stremiooffline.tv.data.BrowseResult
import cz.stremiooffline.tv.data.FavoriteFilter
import cz.stremiooffline.tv.data.FavoriteItemDto
import cz.stremiooffline.tv.data.FavoritesPage
import cz.stremiooffline.tv.data.TitleRefDto
import cz.stremiooffline.tv.ui.FakeTvApi
import cz.stremiooffline.tv.ui.catalog.CatalogDetailArgs
import cz.stremiooffline.tv.ui.detail.DetailData
import cz.stremiooffline.tv.ui.detail.RemoteDetailData
import cz.stremiooffline.tv.ui.file
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** The one Favourites grid: the filter chips, where OK goes and how the remote keeps its place. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class FavoritesScreenTest {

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

  private fun library(path: String, label: String = path, kind: String = "file") =
    FavoriteItemDto.Library(path = path, label = label, itemKind = kind)

  private fun bound(path: String, label: String, type: String = "movie", id: String = "tt1", kind: String = "file") =
    FavoriteItemDto.Library(path = path, label = label, itemKind = kind, title = TitleRefDto(type = type, id = id))

  private fun catalog(id: String, name: String = id, type: String = "movie") =
    FavoriteItemDto.Catalog(type = type, id = id, name = name)

  private fun remote(id: String = "m1", title: String = "Alien") =
    FavoriteItemDto.Remote(libraryId = "rlib_a", itemId = id, title = title, provider = "jellyfin", libraryName = "Server")

  private fun mount(
    api: FakeTvApi,
    onOpenDetail: (DetailData) -> Unit = {},
    onOpenCatalog: (CatalogDetailArgs) -> Unit = {},
    onOpenRemote: (RemoteDetailData) -> Unit = {},
    onOpenLibrary: (String) -> Unit = {},
  ) {
    scenario.onActivity { activity ->
      activity.setContent {
        FavoritesRoute(api = api, onOpenDetail = onOpenDetail, onOpenCatalog = onOpenCatalog, onOpenRemote = onOpenRemote, onOpenLibrary = onOpenLibrary)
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

  private fun focusBy(tag: String, key: Key, times: Int = 8) {
    repeat(times) {
      if (focused(tag)) return
      press(key)
    }
    compose.onNodeWithTag(tag).assertIsFocused()
  }

  @Test
  fun `the filter chips send the filter they name`() {
    val api = FakeTvApi()
    api.favoritesValue = FavoritesPage(emptyList(), 0, false)
    mount(api)

    compose.onNodeWithTag(favoritesFilterTag(FavoriteFilter.All)).assertIsFocused()
    focusBy(favoritesFilterTag(FavoriteFilter.Movies), Key.DirectionRight)
    press(Key.DirectionCenter)

    assertEquals(listOf(FavoriteFilter.All, FavoriteFilter.Movies), api.favoritesRequests)
  }

  @Test
  fun `up from the grid reaches the chips and narrows the list`() {
    val api = FakeTvApi()
    api.favoritesValue = FavoritesPage(listOf(library("browse/A.mkv", "A")), 1, false)
    mount(api)

    compose.onNodeWithTag(favoriteCardTag(library("browse/A.mkv"))).assertIsFocused()
    press(Key.DirectionUp)
    focusBy(favoritesFilterTag(FavoriteFilter.All), Key.DirectionLeft)
    focusBy(favoritesFilterTag(FavoriteFilter.Movies), Key.DirectionRight)
    press(Key.DirectionCenter)

    assertEquals(listOf(FavoriteFilter.All, FavoriteFilter.Movies), api.favoritesRequests)
  }

  @Test
  fun `ok on a copy bound to a title opens that title's detail`() {
    val api = FakeTvApi()
    val copy = bound("browse/It.mkv", "It")
    api.favoritesValue = FavoritesPage(listOf(copy), 1, false)
    val opened = mutableListOf<CatalogDetailArgs>()
    val details = mutableListOf<DetailData>()
    mount(api, onOpenCatalog = { opened += it }, onOpenDetail = { details += it })

    compose.onNodeWithTag(favoriteCardTag(copy)).assertIsFocused()
    press(Key.DirectionCenter)

    assertEquals(1, opened.size)
    assertEquals("tt1", opened[0].meta.id)
    assertEquals("movie", opened[0].type)
    assertEquals("It", opened[0].meta.name)
    assertEquals("the file's own detail is not opened", 0, details.size)
  }

  @Test
  fun `ok on a bound folder favourite opens the title's detail too`() {
    val api = FakeTvApi()
    val folder = bound("browse/Show", "Show", type = "series", id = "tt2", kind = "folder")
    api.favoritesValue = FavoritesPage(listOf(folder), 1, false)
    val opened = mutableListOf<CatalogDetailArgs>()
    val details = mutableListOf<DetailData>()
    mount(api, onOpenCatalog = { opened += it }, onOpenDetail = { details += it })

    compose.onNodeWithTag(favoriteCardTag(folder)).assertIsFocused()
    press(Key.DirectionCenter)

    assertEquals(1, opened.size)
    assertEquals("tt2", opened[0].meta.id)
    assertEquals("series", opened[0].type)
    assertEquals(0, details.size)
  }

  @Test
  fun `ok on a library file favourite opens its detail`() {
    val api = FakeTvApi()
    api.favoritesValue = FavoritesPage(listOf(library("browse/It.mkv", "It")), 1, false)
    val details = mutableListOf<DetailData>()
    mount(api, onOpenDetail = { details += it })

    compose.onNodeWithTag(favoriteCardTag(library("browse/It.mkv"))).assertIsFocused()
    press(Key.DirectionCenter)

    assertEquals(1, details.size)
    assertEquals("browse/It.mkv", details[0].gridPath)
    assertEquals("It", details[0].title)
  }

  @Test
  fun `ok on a library folder favourite opens the folder's detail`() {
    val api = FakeTvApi()
    api.pages["browse/Show"] = BrowseResult("browse/Show", listOf(file("browse/Show/S1E1.mkv")), 1, false)
    api.favoritesValue = FavoritesPage(listOf(library("browse/Show", "Show", kind = "folder")), 1, false)
    val details = mutableListOf<DetailData>()
    mount(api, onOpenDetail = { details += it })

    compose.onNodeWithTag(favoriteCardTag(library("browse/Show", kind = "folder"))).assertIsFocused()
    press(Key.DirectionCenter)
    compose.waitForIdle()

    assertEquals(1, details.size)
    assertEquals("browse/Show", details[0].gridPath)
    assertEquals(1, details[0].files.size)
  }

  @Test
  fun `a folder favourite that holds folders opens the library instead`() {
    val api = FakeTvApi()
    api.pages["browse/Show"] = BrowseResult("browse/Show", listOf(BrowseItem.Folder(path = "browse/Show/S1", name = "S1")), 1, false)
    api.favoritesValue = FavoritesPage(listOf(library("browse/Show", "Show", kind = "folder")), 1, false)
    val paths = mutableListOf<String>()
    mount(api, onOpenLibrary = { paths += it })

    compose.onNodeWithTag(favoriteCardTag(library("browse/Show", kind = "folder"))).assertIsFocused()
    press(Key.DirectionCenter)
    compose.waitForIdle()

    assertEquals(listOf("browse/Show"), paths)
  }

  @Test
  fun `ok on a catalogue favourite opens the catalogue detail`() {
    val api = FakeTvApi()
    api.favoritesValue = FavoritesPage(listOf(catalog("tt2", "Show", type = "series")), 1, false)
    val opened = mutableListOf<CatalogDetailArgs>()
    mount(api, onOpenCatalog = { opened += it })

    compose.onNodeWithTag(favoriteCardTag(catalog("tt2", type = "series"))).assertIsFocused()
    press(Key.DirectionCenter)

    assertEquals(1, opened.size)
    assertEquals("tt2", opened[0].meta.id)
    assertEquals("series", opened[0].type)
    assertEquals("", opened[0].addonName)
  }

  @Test
  fun `the one grid carries a media-server star and its filter`() {
    val api = FakeTvApi()
    api.favoritesValue = FavoritesPage(listOf(remote()), 1, false)
    val opened = mutableListOf<RemoteDetailData>()
    mount(api, onOpenRemote = { opened += it })

    // The grid holds the focus while the one list is on screen, and the chips sit above it: the
    // three filters are the list's own, with no Local / Media servers switch beside them.
    compose.onNodeWithTag(favoriteCardTag(remote())).assertIsFocused()
    press(Key.DirectionUp)
    focusBy(favoritesFilterTag(FavoriteFilter.All), Key.DirectionLeft)
    focusBy(favoritesFilterTag(FavoriteFilter.Series), Key.DirectionRight)
    press(Key.DirectionCenter)
    assertEquals(listOf(FavoriteFilter.All, FavoriteFilter.Series), api.favoritesRequests)
    compose.onNodeWithTag(favoriteCardTag(remote())).assertIsFocused()
    press(Key.DirectionCenter)
    compose.waitForIdle()

    assertEquals(1, opened.size)
    assertEquals("rlib_a", opened[0].libraryId)
    assertEquals("m1", opened[0].item.id)
    assertEquals("Alien", opened[0].item.name)
  }

  @Test
  fun `a media-server favourite's caption names neither the server nor its library`() {
    val api = FakeTvApi()
    api.favoritesValue = FavoritesPage(listOf(remote(title = "Alien")), 1, false)
    mount(api)

    compose.onNodeWithTag(favoriteCardTag(remote())).assertIsFocused()
    assertTrue(compose.onAllNodesWithText("Jellyfin", substring = true).fetchSemanticsNodes().isEmpty())
    assertTrue(compose.onAllNodesWithText("Server", substring = true).fetchSemanticsNodes().isEmpty())
    // The title is still drawn, so the card is not simply empty.
    assertTrue(compose.onAllNodesWithText("Alien", substring = true).fetchSemanticsNodes().isNotEmpty())
  }

  @Test
  fun `closing a detail focuses the card that was opened`() {
    val api = FakeTvApi()
    api.favoritesValue = FavoritesPage(('A'..'I').map { library("browse/$it.mkv", "$it") }, 9, false)
    var token by mutableIntStateOf(0)
    var detail by mutableStateOf(false)
    scenario.onActivity { activity ->
      activity.setContent {
        Box {
          FavoritesRoute(api = api, onOpenDetail = { detail = true }, onOpenCatalog = {}, onOpenRemote = {}, onOpenLibrary = {}, restoreToken = token)
          if (detail) {
            val focus = remember { FocusRequester() }
            val manager = LocalFocusManager.current
            LaunchedEffect(Unit) { focus.requestFocus() }
            // A TV hands focus to the first card itself as the detail goes; here nothing would.
            DisposableEffect(Unit) {
              onDispose { repeat(FavoriteFilter.entries.size + 1) { manager.moveFocus(FocusDirection.Next) } }
            }
            Box(Modifier.fillMaxSize().focusRequester(focus).focusable())
          }
        }
      }
    }
    compose.waitForIdle()
    press(Key.DirectionDown)
    focusBy(favoriteCardTag(library("browse/I.mkv")), Key.DirectionRight)
    press(Key.DirectionCenter)
    compose.runOnIdle { assertEquals(true, detail) }

    compose.runOnIdle {
      detail = false
      token = 1
    }
    compose.waitForIdle()
    compose.onNodeWithTag(favoriteCardTag(library("browse/I.mkv"))).assertIsFocused()
  }
}
