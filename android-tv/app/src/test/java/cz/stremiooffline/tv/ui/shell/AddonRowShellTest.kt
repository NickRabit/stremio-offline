@file:OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)

package cz.stremiooffline.tv.ui.shell

import android.content.Intent
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.pressKey
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import cz.stremiooffline.tv.data.BrowseItem
import cz.stremiooffline.tv.data.BrowseResult
import cz.stremiooffline.tv.data.LibraryTitleDto
import cz.stremiooffline.tv.data.MetaDto
import cz.stremiooffline.tv.data.RelatedTitleDto
import cz.stremiooffline.tv.data.RowMoreDto
import cz.stremiooffline.tv.data.TitleExtrasDto
import cz.stremiooffline.tv.data.TitleRowDto
import cz.stremiooffline.tv.ui.FakeTvApi
import cz.stremiooffline.tv.ui.catalog.TagCatalogPrimary
import cz.stremiooffline.tv.ui.catalogPageKey
import cz.stremiooffline.tv.ui.detail.TagAddonRowScreen
import cz.stremiooffline.tv.ui.detail.RELATED_SHOW_ALL_KEY
import cz.stremiooffline.tv.ui.detail.addonRowShowAllTag
import cz.stremiooffline.tv.ui.detail.relatedTitleTag
import org.junit.After
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class AddonRowShellTest {

  @get:Rule val compose = createEmptyComposeRule()

  private lateinit var scenario: ActivityScenario<ComponentActivity>

  @After
  fun closeHost() {
    scenario.close()
  }

  private fun api(): FakeTvApi {
    val path = "It/It.mkv"
    val extra = mapOf("studio" to "studio")
    return FakeTvApi().apply {
      pages[null] = BrowseResult(
        path = "",
        items = listOf(BrowseItem.Folder(path = "It", name = "It", fileCount = 1)),
        total = 1,
        pending = false,
      )
      pages["It"] = BrowseResult(
        path = "It",
        items = listOf(BrowseItem.File(path = path, label = "It.mkv")),
        total = 1,
        pending = false,
      )
      libraryTitleValues[path] = LibraryTitleDto(type = "movie", id = "tt1", name = "It")
      metaValues["movie:tt1"] = MetaDto(id = "tt1", type = "movie", name = "It")
      metaValues["movie:tt2"] = MetaDto(id = "tt2", type = "movie", name = "Pulp Fiction")
      titleExtrasValue = TitleExtrasDto(
        rows = listOf(
          TitleRowDto(
            kind = "studio",
            name = "Alpha",
            items = listOf(RelatedTitleDto(type = "movie", id = "tt2", name = "Pulp Fiction")),
            more = RowMoreDto("addon", "movie", "studio", extra),
          ),
        ),
      )
      catalogExtraPages[catalogPageKey("addon", "movie", "studio", extra)] =
        listOf(listOf(MetaDto(id = "tt2", type = "movie", name = "Pulp Fiction")))
    }
  }

  private fun relatedApi(): FakeTvApi = api().apply {
    val extra = mapOf("related" to "example-title")
    titleExtrasValue = TitleExtrasDto(
      related = listOf(
        RelatedTitleDto(type = "movie", id = "tt2", name = "Pulp Fiction"),
        RelatedTitleDto(type = "movie", id = "tt3", name = "Related Other"),
      ),
      relatedMore = RowMoreDto("example-addon", "movie", "example-related", extra),
    )
    catalogExtraPages[catalogPageKey("example-addon", "movie", "example-related", extra)] =
      listOf(listOf(MetaDto(id = "tt2", type = "movie", name = "Pulp Fiction")))
  }

  private fun launch(api: FakeTvApi) {
    scenario = ActivityScenario.launch(
      Intent(ApplicationProvider.getApplicationContext(), ComponentActivity::class.java)
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
    )
    scenario.onActivity { activity ->
      activity.setContent { Shell(start = Section.Library, api = api, username = "demo", onSignOut = {}) }
    }
    compose.waitForIdle()
  }

  private fun openDetail(api: FakeTvApi) {
    compose.onNodeWithText("Files").performSemanticsAction(SemanticsActions.RequestFocus)
    press(Key.DirectionCenter)
    compose.onNodeWithTag("It").performSemanticsAction(SemanticsActions.RequestFocus)
    press(Key.DirectionCenter)
    compose.waitUntil(5_000) { api.titleExtrasRequests.isNotEmpty() }
    compose.waitForIdle()
  }

  private fun press(key: Key) {
    compose.onRoot().performKeyInput { pressKey(key) }
    compose.waitForIdle()
  }

  private fun back() {
    scenario.onActivity { it.onBackPressedDispatcher.onBackPressed() }
    compose.waitForIdle()
    compose.mainClock.advanceTimeBy(200)
    compose.waitForIdle()
  }

  private fun waitFocused(tag: String) {
    compose.waitUntil(5_000) {
      runCatching { compose.onNodeWithTag(tag).assertIsFocused() }.isSuccess
    }
  }

  @Test
  fun `Back from a grid title restores its tile and then restores Show all`() {
    val api = api()
    launch(api)
    openDetail(api)

    compose.onNodeWithTag(addonRowShowAllTag(0))
      .performSemanticsAction(SemanticsActions.RequestFocus)
    press(Key.DirectionCenter)
    compose.waitUntil(5_000) { api.catalogPageRequests.isNotEmpty() }
    compose.onNodeWithTag(TagAddonRowScreen).assertExists()
    waitFocused(relatedTitleTag("tt2"))

    press(Key.DirectionCenter)
    compose.waitUntil(5_000) { api.titleExtrasRequests.any { it.second == "tt2" } }
    compose.onNodeWithTag(TagCatalogPrimary).assertExists()

    back()
    compose.onNodeWithTag(TagAddonRowScreen).assertExists()
    waitFocused(relatedTitleTag("tt2"))

    back()
    compose.onNodeWithTag(TagAddonRowScreen).assertDoesNotExist()
    compose.onNodeWithTag(TagCatalogPrimary).assertExists()
    waitFocused(addonRowShowAllTag(0))
  }

  @Test
  fun `Back from the related grid restores focus to its Show all card`() {
    val api = relatedApi()
    launch(api)
    openDetail(api)

    compose.onNodeWithTag(RELATED_SHOW_ALL_KEY)
      .performSemanticsAction(SemanticsActions.RequestFocus)
    press(Key.DirectionCenter)
    compose.waitUntil(5_000) { api.catalogPageRequests.isNotEmpty() }
    compose.onNodeWithTag(TagAddonRowScreen).assertExists()

    back()
    compose.onNodeWithTag(TagAddonRowScreen).assertDoesNotExist()
    compose.onNodeWithTag(TagCatalogPrimary).assertExists()
    waitFocused(RELATED_SHOW_ALL_KEY)
  }
}
