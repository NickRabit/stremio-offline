@file:OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)

package cz.stremiooffline.tv.ui.settings

import androidx.activity.ComponentActivity
import androidx.compose.runtime.remember
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.getBoundsInRoot
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.pressKey
import androidx.compose.ui.test.requestFocus
import cz.stremiooffline.tv.data.ApiFailure
import cz.stremiooffline.tv.data.LanguageDto
import cz.stremiooffline.tv.data.SettingsResponse
import cz.stremiooffline.tv.ui.FakeTvApi
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class SettingsPlaybackSettingsTest {
  @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

  private fun mount(api: FakeTvApi) {
    compose.setContent {
      SettingsRoute(
        api = api,
        username = "demo",
        focusRequester = remember { FocusRequester() },
        onSignOut = {},
        onLocale = {},
      )
    }
    compose.waitForIdle()
  }

  private fun press(key: Key) {
    compose.onRoot().performKeyInput { pressKey(key) }
    compose.waitForIdle()
  }

  @Test
  fun `one minute before the end is saved as sec60`() {
    val api = FakeTvApi().apply {
      settingsValue = SettingsResponse(upNextAt = "end")
    }
    mount(api)
    compose.onNodeWithTag(TagSettingsRowUpNext).requestFocus()
    press(Key.DirectionCenter)
    listOf("end", "pct97", "pct98", "pct99", "sec30", "sec60", "sec120", "sec180").forEach {
      compose.onNodeWithTag(settingsOptionTag("upNext", it)).assertExists()
    }
    compose.onNodeWithTag(settingsOptionTag("upNext", "end")).assertIsFocused()

    repeat(5) { press(Key.DirectionDown) }
    compose.onNodeWithTag(settingsOptionTag("upNext", "sec60")).assertIsFocused()
    press(Key.DirectionCenter)

    assertEquals(listOf("upNextAt" to "sec60"), api.settingsPatches)
    compose.onNodeWithTag(TagSettingsRowUpNext).assertIsFocused()
  }

  @Test
  fun `still watching shows the default when the server has no value`() {
    mount(FakeTvApi())

    compose.onNodeWithTag(TagSettingsRowStillWatching).performScrollTo()
    compose.onNodeWithTag(TagSettingsRowStillWatching).assertTextContains("Still watching?", substring = true)
    compose.onNodeWithTag(TagSettingsRowStillWatching).assertTextContains("After 3 episodes", substring = true)
  }

  @Test
  fun `still watching can be off`() {
    val api = FakeTvApi().apply {
      settingsValue = SettingsResponse(stillWatching = "3")
    }
    mount(api)
    compose.onNodeWithTag(TagSettingsRowStillWatching).requestFocus()
    press(Key.DirectionCenter)
    listOf("off", "2", "3", "4", "5").forEach {
      compose.onNodeWithTag(settingsOptionTag("stillWatching", it)).assertExists()
    }
    compose.onNodeWithTag(settingsOptionTag("stillWatching", "3")).assertIsFocused()

    repeat(2) { press(Key.DirectionUp) }
    compose.onNodeWithTag(settingsOptionTag("stillWatching", "off")).assertIsFocused()
    press(Key.DirectionCenter)

    assertEquals(listOf("stillWatching" to "off"), api.settingsPatches)
    assertEquals("off", api.settingsValue.stillWatching)
    compose.onNodeWithTag(TagSettingsRowStillWatching).assertTextContains("Never", substring = true)
  }

  @Test
  fun `a failed still watching save rolls the row back`() {
    val api = FakeTvApi().apply {
      settingsValue = SettingsResponse(stillWatching = "3")
      settingsFailure = ApiFailure.Forbidden
    }
    mount(api)
    compose.onNodeWithTag(TagSettingsRowStillWatching).requestFocus()
    press(Key.DirectionCenter)
    repeat(2) { press(Key.DirectionUp) }
    press(Key.DirectionCenter)

    assertEquals(listOf("stillWatching" to "off"), api.settingsPatches)
    compose.onNodeWithTag(TagSettingsRowStillWatching).assertTextContains("After 3 episodes", substring = true)
  }

  @Test
  fun `the automatic skip toggle writes a JSON boolean`() {
    val api = FakeTvApi()
    mount(api)
    compose.onNodeWithTag(TagSettingsRowSkipSegments).requestFocus()

    press(Key.DirectionCenter)

    assertEquals(listOf("skipSegmentsAuto" to true), api.settingFlagPatches)
  }

  @Test
  fun `automatic subtitle timing follows skip and writes the flag`() {
    val api = FakeTvApi()
    mount(api)
    compose.onNodeWithTag(TagSettingsRowSkipSegments).requestFocus()

    press(Key.DirectionDown)

    compose.onNodeWithTag(TagSettingsRowSubtitleAutoSync).assertIsFocused()
    compose.onNodeWithTag(TagSettingsRowSubtitleAutoSync).assertTextContains("Automatic subtitle timing", substring = true)
    compose.onNodeWithTag(TagSettingsRowSubtitleAutoSync).assertTextContains("Measures a subtitle", substring = true)
    press(Key.DirectionCenter)

    assertEquals(listOf("subtitleAutoSync" to true), api.settingFlagPatches)
    compose.onNodeWithTag(TagSettingsRowSubtitleAutoSync).assertTextContains("On", substring = true)
  }

  @Test
  fun `a switch shows its value in the same column as a choice, beside its label`() {
    mount(FakeTvApi().apply { settingsValue = SettingsResponse(upNextAt = "end") })
    compose.onNodeWithTag(TagSettingsRowUpNext).performScrollTo()
    val choice = compose.onNode(hasText("When the episode ends") and hasAnyAncestor(hasTestTag(TagSettingsRowUpNext)), useUnmergedTree = true)
      .getBoundsInRoot()
    compose.onNodeWithTag(TagSettingsRowSkipSegments).performScrollTo()
    val switchValue = compose.onNode(hasText("Off") and hasAnyAncestor(hasTestTag(TagSettingsRowSkipSegments)), useUnmergedTree = true)
      .getBoundsInRoot()
    val switchLabel = compose.onNode(hasText("Skip intro and recap automatically") and hasAnyAncestor(hasTestTag(TagSettingsRowSkipSegments)), useUnmergedTree = true)
      .getBoundsInRoot()

    assertEquals(choice.left.value, switchValue.left.value, 0.5f)
    // No empty note line pushes the label above the value it belongs to.
    assertEquals((switchLabel.top.value + switchLabel.bottom.value) / 2, (switchValue.top.value + switchValue.bottom.value) / 2, 1.5f)
  }

  @Test
  fun `the hide spoilers row follows skip and OK writes the flag`() {
    val api = FakeTvApi()
    mount(api)
    compose.onNodeWithTag(TagSettingsRowSkipSegments).requestFocus()
    press(Key.DirectionDown)
    compose.onNodeWithTag(TagSettingsRowSubtitleAutoSync).assertIsFocused()
    press(Key.DirectionDown)
    compose.onNodeWithTag(TagSettingsRowHideSpoilers).assertIsFocused()
    compose.onNodeWithTag(TagSettingsRowHideSpoilers).assertTextContains("Blur unwatched episode images", substring = true)
    compose.onNodeWithTag(TagSettingsRowHideSpoilers).assertTextContains("Off", substring = true)

    press(Key.DirectionCenter)

    assertEquals(listOf("hideSpoilers" to true), api.settingFlagPatches)
    compose.onNodeWithTag(TagSettingsRowHideSpoilers).assertTextContains("On", substring = true)
    press(Key.DirectionUp)
    compose.onNodeWithTag(TagSettingsRowSubtitleAutoSync).assertIsFocused()
    press(Key.DirectionUp)
    compose.onNodeWithTag(TagSettingsRowSkipSegments).assertIsFocused()
  }

  @Test
  fun `a failed hide spoilers save rolls the row back`() {
    val api = FakeTvApi()
    api.settingsFailure = ApiFailure.Forbidden
    mount(api)
    compose.onNodeWithTag(TagSettingsRowHideSpoilers).requestFocus()
    compose.onNodeWithTag(TagSettingsRowHideSpoilers).assertTextContains("Off", substring = true)

    press(Key.DirectionCenter)

    assertEquals(listOf("hideSpoilers" to true), api.settingFlagPatches)
    compose.onNodeWithTag(TagSettingsRowHideSpoilers).assertTextContains("Off", substring = true)
  }

  @Test
  fun `skip back subtitles starts On and toggles Off`() {
    val api = FakeTvApi()
    mount(api)
    compose.onNodeWithTag(TagSettingsRowSkipBackSubtitles).performScrollTo()
    compose.onNodeWithTag(TagSettingsRowSkipBackSubtitles).assertTextContains("On", substring = true)
    compose.onNodeWithTag(TagSettingsRowSkipBackSubtitles).requestFocus()

    press(Key.DirectionCenter)

    assertEquals(listOf("skipBackSubtitles" to false), api.settingFlagPatches)
    compose.onNodeWithTag(TagSettingsRowSkipBackSubtitles).assertTextContains("Off", substring = true)
  }

  @Test
  fun `a failed skip back subtitles save rolls the row back`() {
    val api = FakeTvApi()
    api.settingsFailure = ApiFailure.Forbidden
    mount(api)
    compose.onNodeWithTag(TagSettingsRowSkipBackSubtitles).performScrollTo()
    compose.onNodeWithTag(TagSettingsRowSkipBackSubtitles).assertTextContains("On", substring = true)
    compose.onNodeWithTag(TagSettingsRowSkipBackSubtitles).requestFocus()

    press(Key.DirectionCenter)

    assertEquals(listOf("skipBackSubtitles" to false), api.settingFlagPatches)
    compose.onNodeWithTag(TagSettingsRowSkipBackSubtitles).assertTextContains("On", substring = true)
  }

  @Test
  fun `second subtitle language and preferred-only rows show the account values`() {
    val api = FakeTvApi().apply {
      settingsValue = SettingsResponse(
        secondSubtitleLanguage = "de",
        subtitleMenuPreferredOnly = true,
      )
    }
    mount(api)

    compose.onNodeWithTag(TagSettingsRowSecondSubtitleLanguage).performScrollTo()
    compose.onNodeWithTag(TagSettingsRowSecondSubtitleLanguage).assertTextContains("Second subtitle language", substring = true)
    compose.onNodeWithTag(TagSettingsRowSecondSubtitleLanguage).assertTextContains("German", substring = true)
    compose.onNodeWithTag(TagSettingsRowSubtitleMenuPreferredOnly).performScrollTo()
    compose.onNodeWithTag(TagSettingsRowSubtitleMenuPreferredOnly)
      .assertTextContains("Only my languages in the subtitle menu", substring = true)
    compose.onNodeWithTag(TagSettingsRowSubtitleMenuPreferredOnly).assertTextContains("On", substring = true)
  }

  @Test
  fun `second subtitle language puts none first and saves the picked code`() {
    val api = FakeTvApi().apply {
      settingsValue = SettingsResponse(secondSubtitleLanguage = "en")
      languagesValue = listOf(
        LanguageDto(code = "en", name = "English"),
        LanguageDto(code = "de", name = "German"),
      )
    }
    mount(api)
    compose.onNodeWithTag(TagSettingsRowSecondSubtitleLanguage).performScrollTo()
    compose.onNodeWithTag(TagSettingsRowSecondSubtitleLanguage).requestFocus()
    press(Key.DirectionCenter)

    compose.onNodeWithTag(settingsOptionTag("subtitle2", "none")).assertExists()
    compose.onNodeWithTag(settingsOptionTag("subtitle2", "en")).assertExists()
    val noneTop = compose.onNodeWithTag(settingsOptionTag("subtitle2", "none")).getBoundsInRoot().top.value
    val englishTop = compose.onNodeWithTag(settingsOptionTag("subtitle2", "en")).getBoundsInRoot().top.value
    assertTrue(noneTop < englishTop)

    compose.onNodeWithTag(settingsOptionTag("subtitle2", "de")).requestFocus()
    press(Key.DirectionCenter)

    assertEquals(listOf("secondSubtitleLanguage" to "de"), api.settingsPatches)
    compose.onNodeWithTag(TagSettingsRowSecondSubtitleLanguage).assertIsFocused()
    compose.onNodeWithTag(TagSettingsRowSecondSubtitleLanguage).assertTextContains("German", substring = true)
  }

  @Test
  fun `second audio language follows audio and saves the picked language`() {
    val api = FakeTvApi().apply {
      settingsValue = SettingsResponse(secondAudioLanguage = "none")
      languagesValue = listOf(
        LanguageDto(code = "en", name = "English"),
        LanguageDto(code = "de", name = "German"),
      )
    }
    mount(api)
    compose.onNodeWithTag(TagSettingsRowAudio).performScrollTo().requestFocus()
    press(Key.DirectionDown)
    compose.onNodeWithTag(TagSettingsRowSecondAudioLanguage).assertIsFocused()
    press(Key.DirectionCenter)

    compose.onNodeWithTag(settingsOptionTag("audio2", "none")).assertExists().assertIsSelected()
    compose.onNodeWithTag(settingsOptionTag("audio2", "en")).assertExists()
    val noneTop = compose.onNodeWithTag(settingsOptionTag("audio2", "none")).getBoundsInRoot().top.value
    val englishTop = compose.onNodeWithTag(settingsOptionTag("audio2", "en")).getBoundsInRoot().top.value
    assertTrue(noneTop < englishTop)

    compose.onNodeWithTag(settingsOptionTag("audio2", "de")).requestFocus()
    press(Key.DirectionCenter)

    assertEquals(listOf("secondAudioLanguage" to "de"), api.settingsPatches)
    compose.onNodeWithTag(TagSettingsRowSecondAudioLanguage).assertIsFocused()
    compose.onNodeWithTag(TagSettingsRowSecondAudioLanguage).assertTextContains("German", substring = true)
  }

  @Test
  fun `preferred-only subtitle menu toggle saves a JSON boolean`() {
    val api = FakeTvApi()
    mount(api)
    compose.onNodeWithTag(TagSettingsRowSubtitleMenuPreferredOnly).performScrollTo()
    compose.onNodeWithTag(TagSettingsRowSubtitleMenuPreferredOnly).requestFocus()

    press(Key.DirectionCenter)

    assertEquals(listOf("subtitleMenuPreferredOnly" to true), api.settingFlagPatches)
    compose.onNodeWithTag(TagSettingsRowSubtitleMenuPreferredOnly).assertTextContains("On", substring = true)
  }
}
