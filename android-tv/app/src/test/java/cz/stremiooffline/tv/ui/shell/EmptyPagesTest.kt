@file:OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)

package cz.stremiooffline.tv.ui.shell

import android.content.Intent
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.pressKey
import androidx.compose.ui.test.requestFocus
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import cz.stremiooffline.tv.data.FavoriteFilter
import cz.stremiooffline.tv.data.FavoritesPage
import cz.stremiooffline.tv.data.ListOwner
import cz.stremiooffline.tv.data.ListSource
import cz.stremiooffline.tv.data.ListSummary
import cz.stremiooffline.tv.ui.FakeTvApi
import cz.stremiooffline.tv.ui.components.TagOpenCatalogue
import cz.stremiooffline.tv.ui.favorites.favoritesFilterTag
import cz.stremiooffline.tv.ui.lists.TagListsPin
import org.junit.After
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** An empty Continue watching or Favourites leads to the catalogue, and Back leads home again. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class EmptyPagesTest {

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

  private fun walk(start: Section, api: FakeTvApi = FakeTvApi()) {
    scenario.onActivity { activity ->
      activity.setContent { Shell(start = start, api = api, username = "demo", onSignOut = {}) }
    }
    compose.waitForIdle()
  }

  private fun thereAndBack(start: Section) {
    walk(start)
    compose.onNodeWithTag(TagOpenCatalogue).assertIsFocused()
    compose.onNodeWithTag(TagOpenCatalogue).performKeyInput { pressKey(Key.DirectionCenter) }
    compose.waitForIdle()
    compose.onNodeWithTag(TagOpenCatalogue).assertDoesNotExist()
    scenario.onActivity { it.onBackPressedDispatcher.onBackPressed() }
    compose.waitForIdle()
    compose.onNodeWithTag(TagOpenCatalogue).assertIsFocused()
  }

  @Test
  fun `an empty Continue watching leads to the catalogue and Back returns`() = thereAndBack(Section.Resume)

  @Test
  fun `an empty Favourites leads to the catalogue and Back returns`() = thereAndBack(Section.Favorites)

  private fun list(source: ListSource? = null) = ListSummary(
    id = "own", name = "Family films", own = true, owner = ListOwner("me", "Ada"), pinned = false, count = 0, source = source,
  )

  private fun openList(list: ListSummary) {
    walk(Section.Lists, FakeTvApi().apply { listSummaries += list; listItems[list.id] = mutableListOf() })
    compose.onRoot().performKeyInput { pressKey(Key.DirectionCenter) }
    compose.waitForIdle()
  }

  @Test
  fun `an empty list leads to the catalogue and Back returns into it`() {
    openList(list())
    compose.onNodeWithTag(TagOpenCatalogue).assertIsFocused()
    compose.onNodeWithTag(TagOpenCatalogue).performKeyInput { pressKey(Key.DirectionCenter) }
    compose.waitForIdle()
    scenario.onActivity { it.onBackPressedDispatcher.onBackPressed() }
    compose.waitForIdle()
    compose.onNodeWithTag(TagOpenCatalogue).assertIsFocused()
  }

  @Test
  fun `an empty linked list is filled elsewhere`() {
    openList(list(ListSource(kind = "mdblist", url = "https://mdblist.com/lists/ada/weekend")))
    compose.onNodeWithTag(TagOpenCatalogue).assertDoesNotExist()
    compose.onNodeWithTag(TagListsPin).assertIsFocused()
  }

  @Test
  fun `an empty list of somebody else offers nothing to fill it with`() {
    openList(list().copy(own = false, owner = ListOwner("bob", "Bob")))
    compose.onNodeWithTag(TagOpenCatalogue).assertDoesNotExist()
    compose.onNodeWithTag(TagListsPin).assertIsFocused()
  }

  @Test
  fun `a refresh that takes the button away hands the remote to the filter`() {
    val api = FakeTvApi()
    walk(Section.Favorites, api)
    compose.onNodeWithTag(TagOpenCatalogue).performKeyInput { pressKey(Key.DirectionCenter) }
    compose.waitForIdle()
    api.favoritesValue = FavoritesPage(emptyList(), 0, false, partial = true)
    scenario.onActivity { it.onBackPressedDispatcher.onBackPressed() }
    compose.waitForIdle()
    compose.onNodeWithTag(TagOpenCatalogue).assertDoesNotExist()
    compose.onNodeWithTag(favoritesFilterTag(FavoriteFilter.All)).assertIsFocused()
  }

  @Test
  fun `Back leaves the catalogue for the rail when it was picked there`() {
    walk(Section.Resume)
    compose.onNodeWithTag(TagOpenCatalogue).performKeyInput { pressKey(Key.DirectionCenter) }
    compose.waitForIdle()
    compose.onNodeWithTag(railTag(Section.Home)).requestFocus()
    compose.onNodeWithTag(railTag(Section.Home)).performKeyInput { pressKey(Key.DirectionCenter) }
    compose.waitForIdle()
    compose.onNodeWithTag(railTag(Section.Catalog)).requestFocus()
    compose.onNodeWithTag(railTag(Section.Catalog)).performKeyInput { pressKey(Key.DirectionCenter) }
    compose.waitForIdle()
    scenario.onActivity { it.onBackPressedDispatcher.onBackPressed() }
    compose.waitForIdle()
    compose.onNodeWithTag(TagOpenCatalogue).assertDoesNotExist()
  }
}
