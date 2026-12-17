@file:OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)

package cz.stremiooffline.tv.ui.settings

import android.content.Intent
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.remember
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.pressKey
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import cz.stremiooffline.tv.data.SettingsResponse
import cz.stremiooffline.tv.data.SubtitleStyleDto
import cz.stremiooffline.tv.ui.FakeTvApi
import cz.stremiooffline.tv.ui.player.TagSubtitleOverlay
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** The Subtitle appearance panel driven with the remote: OK and Right move a field on, Left back. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class SubtitleStylePanelTest {

  @get:Rule val compose = createEmptyComposeRule()

  private lateinit var scenario: ActivityScenario<ComponentActivity>

  @Before
  fun launchHost() {
    scenario = ActivityScenario.launch(
      Intent(ApplicationProvider.getApplicationContext(), ComponentActivity::class.java)
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
    )
  }

  @After fun closeHost() = scenario.close()

  private fun fake(style: SubtitleStyleDto? = null, hdr: SubtitleStyleDto? = null) = FakeTvApi().apply {
    settingsValue = SettingsResponse(uiLanguage = "en", audioLanguage = "en", subtitleLanguage = "cs", startView = "home", subtitleStyle = style, subtitleStyleHdr = hdr)
  }

  private fun mount(api: FakeTvApi) {
    scenario.onActivity { activity ->
      activity.setContent {
        SettingsRoute(api = api, username = "demo", focusRequester = remember { FocusRequester() }, onSignOut = {}, onLocale = {})
      }
    }
    compose.waitForIdle()
  }

  private fun press(key: Key, times: Int = 1) = repeat(times) {
    compose.onRoot().performKeyInput { pressKey(key) }
    compose.waitForIdle()
  }

  private fun focused(tag: String) = compose.onNodeWithTag(tag).assertIsFocused()

  /** From the first row down to Subtitle appearance, then OK. */
  private fun openPanel() {
    press(Key.DirectionDown, 8)
    focused(TagSettingsRowSubtitleStyle)
    press(Key.DirectionCenter)
    focused(subtitleFieldTag(SubtitleField.Size))
  }

  @Test
  fun `the row follows the subtitle preference rows and says default with nothing saved`() {
    mount(fake())
    press(Key.DirectionDown, 5)
    focused(TagSettingsRowSubtitle)
    press(Key.DirectionDown)
    focused(TagSettingsRowSecondSubtitleLanguage)
    press(Key.DirectionDown)
    focused(TagSettingsRowSubtitleMenuPreferredOnly)
    press(Key.DirectionDown)
    focused(TagSettingsRowSubtitleStyle)
    compose.onNodeWithTag(TagSettingsRowSubtitleStyle).assertTextContains("Default", substring = true)
  }

  @Test
  fun `OK on size saves the next size of a full look`() {
    val api = fake()
    mount(api)
    openPanel()

    press(Key.DirectionCenter)

    assertEquals(SubtitleStyleDto(size = 125), api.subtitleStylePatches.single()["subtitleStyle"])
    compose.onNodeWithTag(subtitleFieldTag(SubtitleField.Size)).assertTextContains("125", substring = true)
    focused(subtitleFieldTag(SubtitleField.Size))
  }

  @Test
  fun `right and left move the colour both ways and wrap`() {
    val api = fake()
    mount(api)
    openPanel()
    press(Key.DirectionDown)
    focused(subtitleFieldTag(SubtitleField.Color))

    press(Key.DirectionRight)
    press(Key.DirectionLeft)
    press(Key.DirectionLeft)

    assertEquals(listOf("yellow", "white", "grey"), api.subtitleStylePatches.map { it["subtitleStyle"]?.color })
    focused(subtitleFieldTag(SubtitleField.Color))
  }

  @Test
  fun `the background opacity row appears only with a background`() {
    val api = fake()
    mount(api)
    openPanel()
    compose.onNodeWithTag(subtitleFieldTag(SubtitleField.BackgroundOpacity)).assertDoesNotExist()

    press(Key.DirectionDown, 3)
    focused(subtitleFieldTag(SubtitleField.Background))
    press(Key.DirectionCenter)

    assertEquals("box", api.subtitleStylePatches.single()["subtitleStyle"]?.background)
    compose.onNodeWithTag(subtitleFieldTag(SubtitleField.BackgroundOpacity)).assertExists()
    press(Key.DirectionDown)
    focused(subtitleFieldTag(SubtitleField.BackgroundOpacity))
  }

  @Test
  fun `an own HDR look starts from the base one dimmed and is then the one edited`() {
    val base = SubtitleStyleDto(size = 150, color = "yellow")
    val api = fake(style = base)
    mount(api)
    openPanel()
    // Size, colour, text opacity, background, edge, position, then the HDR row.
    press(Key.DirectionDown, 6)
    focused(TagSubtitleStyleHdr)
    press(Key.DirectionCenter)

    assertEquals(base.copy(textOpacity = 75), api.subtitleStylePatches.single()["subtitleStyleHdr"])
    compose.onNodeWithTag(TagSubtitleStyleEditing).assertTextContains("HDR", substring = true)
    focused(TagSubtitleStyleHdr)

    // Up to the size row, which now edits the HDR look and leaves the base one alone.
    press(Key.DirectionUp, 6)
    focused(subtitleFieldTag(SubtitleField.Size))
    press(Key.DirectionCenter)
    val second = api.subtitleStylePatches[1]
    assertEquals(setOf("subtitleStyleHdr"), second.keys)
    assertEquals(200, second["subtitleStyleHdr"]?.size)
  }

  @Test
  fun `the HDR row back to the same look clears it`() {
    val api = fake(style = SubtitleStyleDto(size = 150), hdr = SubtitleStyleDto(textOpacity = 50))
    mount(api)
    openPanel()
    // The editing row sits above the size row while an HDR look is saved.
    compose.onNodeWithTag(TagSubtitleStyleEditing).assertExists()
    press(Key.DirectionDown, 6)
    focused(TagSubtitleStyleHdr)

    press(Key.DirectionCenter)

    assertEquals(mapOf("subtitleStyleHdr" to null), api.subtitleStylePatches.single())
    compose.onNodeWithTag(TagSubtitleStyleEditing).assertDoesNotExist()
    focused(TagSubtitleStyleHdr)
  }

  @Test
  fun `reset clears both looks and keeps the remote on the row`() {
    val api = fake(style = SubtitleStyleDto(size = 150, background = "line"), hdr = SubtitleStyleDto(textOpacity = 50))
    mount(api)
    openPanel()
    // Size, colour, text opacity, background, background opacity, edge, position, HDR, reset.
    press(Key.DirectionDown, 8)
    focused(TagSubtitleStyleReset)

    press(Key.DirectionCenter)

    assertEquals(mapOf("subtitleStyle" to null, "subtitleStyleHdr" to null), api.subtitleStylePatches.single())
    assertNull(api.settingsValue.subtitleStyle)
    focused(TagSubtitleStyleReset)
  }

  @Test
  fun `the preview shows the cue and Back returns to the row`() {
    mount(fake())
    openPanel()
    compose.onNodeWithTag(TagSubtitleStylePreview).assertExists()
    compose.onNodeWithTag(TagSubtitleOverlay, useUnmergedTree = true).assertExists()

    press(Key.Back)

    compose.onNodeWithTag(TagSubtitleStylePreview).assertDoesNotExist()
    focused(TagSettingsRowSubtitleStyle)
  }
}
