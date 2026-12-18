@file:OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)

package cz.stremiooffline.tv.update

import androidx.activity.ComponentActivity
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.pressKey
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class UpdateOfferPanelTest {
  @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

  private var installs = 0
  private var later = 0

  private fun mount() {
    compose.setContent {
      UpdateOfferPanel(
        version = "0.7.272",
        onInstall = { installs++ },
        onLater = { later++ },
      )
    }
    compose.waitForIdle()
  }

  @Test
  fun `focus starts on Update and right moves to Later`() {
    mount()

    compose.onNodeWithTag(TagUpdateOfferInstall).assertIsFocused()
    compose.onRoot().performKeyInput { pressKey(Key.DirectionRight) }
    compose.waitForIdle()

    compose.onNodeWithTag(TagUpdateOfferLater).assertIsFocused()
  }

  @Test
  fun `center on Update calls install`() {
    mount()

    compose.onNodeWithTag(TagUpdateOfferInstall).performKeyInput { pressKey(Key.DirectionCenter) }
    compose.waitForIdle()

    assertEquals(1, installs)
  }

  @Test
  fun `Back calls later`() {
    mount()

    compose.onRoot().performKeyInput { pressKey(Key.Back) }
    compose.waitForIdle()

    assertEquals(1, later)
  }

  @Test
  fun `the title includes the version`() {
    mount()

    compose.onNodeWithText("New version 0.7.272").assertExists()
  }
}
