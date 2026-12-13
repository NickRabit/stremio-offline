package cz.stremiooffline.tv.ui.catalog

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import cz.stremiooffline.tv.data.StreamDto
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "cs-rCZ-w960dp-h540dp-xhdpi")
class SourceRowNameTest {

  @get:Rule val compose = createComposeRule()

  @Test
  fun `a multi-line addon name is drawn whole on one line, as the web does`() {
    val streams = listOf(
      StreamDto(sourceId = "http", kind = "http", playable = true, addonName = "Sosáč", name = "Sosáč\nSK  720p"),
    )
    compose.setContent {
      SourcesPanel(streams = streams, focusIndex = 0, onChoose = {}, onClose = {})
    }
    compose.waitForIdle()

    compose.onNodeWithText("Sosáč SK 720p").assertIsDisplayed()
  }
}
