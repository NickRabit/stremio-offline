@file:OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)

package cz.stremiooffline.tv.ui.shell

import android.content.Intent
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.pressKey
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import cz.stremiooffline.tv.ui.FakeTvApi
import cz.stremiooffline.tv.ui.components.TagOpenCatalogue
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

  private fun walk(start: Section) {
    scenario.onActivity { activity ->
      activity.setContent { Shell(start = start, api = FakeTvApi(), username = "demo", onSignOut = {}) }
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
}
