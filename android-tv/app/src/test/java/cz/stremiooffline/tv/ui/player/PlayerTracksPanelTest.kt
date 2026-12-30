@file:OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)

package cz.stremiooffline.tv.ui.player

import androidx.activity.ComponentActivity
import androidx.compose.foundation.background
import androidx.compose.foundation.focusable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.isFocused
import androidx.compose.ui.test.isFocusable
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.pressKey
import androidx.compose.ui.test.requestFocus
import cz.stremiooffline.tv.data.AddonSubtitleDto
import cz.stremiooffline.tv.data.ClientCapabilitiesDto
import cz.stremiooffline.tv.playback.DescriptorTrack
import cz.stremiooffline.tv.playback.SubtitleChoice
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class PlayerTracksPanelTest {

  @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

  private val capabilities = ClientCapabilitiesDto(audioDecode = listOf("aac"), audioPassthrough = listOf("eac3"), subtitles = listOf("subrip"))
  private val audio = listOf(
    DescriptorTrack(index = 0, language = "en", codec = "aac", channels = 2),
    DescriptorTrack(index = 1, language = "cs", codec = "eac3", channels = 6),
  )
  private val embedded = listOf(DescriptorTrack(index = 0, language = "en", codec = "subrip"))
  private val addons = listOf(AddonSubtitleDto(subtitleId = "sid", lang = "cs", addonName = "OpenSubtitles"))

  private var audioCalls = mutableListOf<Int>()
  private var subtitleCalls = mutableListOf<SubtitleChoice>()
  private var delayCalls = mutableListOf<Double>()
  private var closes = 0
  private var undoAutoSyncCalls = 0
  private var understandCalls = mutableListOf<Boolean>()

  private fun mount(
    subtitle: SubtitleChoice = SubtitleChoice.Embedded(0),
    delayEnabled: Boolean = true,
    autoSyncLine: String? = null,
    onUndoAutoSync: (() -> Unit)? = null,
    subtitleFailed: Boolean = false,
    soundUnnamed: Boolean = false,
    soundUnderstood: Boolean = false,
  ) {
    compose.setContent {
      PlayerTracksPanel(
        audioTracks = audio,
        audioTrackIndex = 1,
        subtitleTracks = embedded,
        subtitle = subtitle,
        addonSubtitles = addons,
        capabilities = capabilities,
        delay = 0.0,
        delayEnabled = delayEnabled,
        autoSyncLine = autoSyncLine,
        onUndoAutoSync = onUndoAutoSync,
        subtitleFailed = subtitleFailed,
        onAudio = { audioCalls += it },
        onSubtitle = { subtitleCalls += it },
        soundUnnamed = soundUnnamed,
        soundUnderstood = soundUnderstood,
        onSoundUnderstood = { understandCalls += it },
        onDelay = { delayCalls += it },
        onClose = { closes += 1 },
      )
    }
  }

  @Test
  fun `the panel lists audio, subtitles and the addon with the current choices ticked`() {
    mount()

    compose.onNodeWithTag(TagTracksPanel).assertIsDisplayed()
    compose.onNodeWithTag(audioRowTag(0)).assertExists()
    compose.onNodeWithTag(audioRowTag(1)).assertIsSelected()
    compose.onNodeWithTag(TagSubtitleOffRow).assertExists()
    compose.onNodeWithTag(embeddedRowTag(0)).assertIsSelected()
    compose.onNodeWithTag(addonRowTag(0)).assertExists()
    // The capability of each audio track is spelled out.
    compose.onNodeWithText("Czech · eac3 · 5.1 · passthrough to the receiver").assertExists()
  }

  @Test
  fun `a subtitle that could not be read says so in the panel`() {
    mount(subtitle = SubtitleChoice.Addon("sid"), subtitleFailed = true)

    compose.onNodeWithText("These subtitles could not be loaded. Choose others.").assertExists()
    compose.onNodeWithText("Czech · OpenSubtitles").assertExists()
  }

  @Test
  fun `an unnamed sound has the understand switch under its rows`() {
    mount(soundUnnamed = true)

    compose.onNodeWithTag(TagUnderstandSoundRow).assertExists()
    compose.onNodeWithText("I understand this sound").assertExists()
    compose.onNodeWithText("Off · The file does not say what language it is in. Subtitles won't start by themselves for it.").assertExists()
  }

  @Test
  fun `the understand switch says when it is on and takes the answer back`() {
    mount(soundUnnamed = true, soundUnderstood = true)

    compose.onNodeWithText("On · The file does not say what language it is in. Subtitles won't start by themselves for it.").assertExists()
    compose.onNodeWithTag(TagUnderstandSoundRow).requestFocus()
    compose.onRoot().performKeyInput { pressKey(Key.DirectionCenter) }
    compose.waitForIdle()

    assertEquals(listOf(false), understandCalls)
  }

  @Test
  fun `a named or protected sound has no understand switch`() {
    mount(soundUnnamed = false, soundUnderstood = false)

    compose.onNodeWithTag(TagUnderstandSoundRow).assertDoesNotExist()
  }

  @Test
  fun `OK on an audio row asks for it and the subtitle rows ask for their choice`() {
    mount()

    compose.onNodeWithTag(audioRowTag(0)).requestFocus()
    compose.onRoot().performKeyInput { pressKey(Key.DirectionCenter) }
    compose.waitForIdle()
    assertEquals(listOf(0), audioCalls)

    compose.onNodeWithTag(addonRowTag(0)).requestFocus()
    compose.onRoot().performKeyInput { pressKey(Key.DirectionCenter) }
    compose.waitForIdle()
    assertEquals(listOf<SubtitleChoice>(SubtitleChoice.Addon("sid")), subtitleCalls)
  }

  @Test
  fun `LEFT and RIGHT on the delay row move it by a quarter of a second`() {
    mount()

    compose.onNodeWithTag(TagDelayRow).requestFocus()
    compose.onRoot().performKeyInput { pressKey(Key.DirectionRight) }
    compose.onRoot().performKeyInput { pressKey(Key.DirectionLeft) }
    compose.waitForIdle()

    assertEquals(listOf(0.25, -0.25), delayCalls)
  }

  @Test
  fun `DOWN reaches the automatic timing row before the delay row`() {
    mount(autoSyncLine = "Timed automatically: +1.24 s", onUndoAutoSync = { undoAutoSyncCalls += 1 })

    compose.onNodeWithTag(addonRowTag(0)).requestFocus()
    compose.onRoot().performKeyInput { pressKey(Key.DirectionDown) }
    compose.waitForIdle()

    compose.onNodeWithTag(TagAutoSyncRow).assertIsFocused()
    compose.onRoot().performKeyInput { pressKey(Key.DirectionDown) }
    compose.waitForIdle()
    compose.onNodeWithTag(TagDelayRow).assertIsFocused()
  }

  @Test
  fun `ENTER on the automatic timing row undoes it`() {
    mount(autoSyncLine = "Timed automatically: +1.24 s", onUndoAutoSync = { undoAutoSyncCalls += 1 })

    compose.onNodeWithTag(TagAutoSyncRow).requestFocus()
    compose.onRoot().performKeyInput { pressKey(Key.Enter) }
    compose.waitForIdle()

    assertEquals(1, undoAutoSyncCalls)
    compose.onNodeWithText("Undo").assertExists()
  }

  @Test
  fun `undoing the automatic timing hands focus to the delay row, not to the player behind`() {
    var line by mutableStateOf<String?>("Timed automatically: +1.24 s")
    compose.setContent {
      PlayerTracksPanel(
        audioTracks = audio,
        audioTrackIndex = 1,
        subtitleTracks = embedded,
        subtitle = SubtitleChoice.Addon("sid"),
        addonSubtitles = addons,
        capabilities = capabilities,
        delay = 0.0,
        delayEnabled = true,
        autoSyncLine = line,
        onUndoAutoSync = { undoAutoSyncCalls += 1; line = null },
        onAudio = {},
        onSubtitle = {},
        onDelay = { delayCalls += it },
        onClose = {},
      )
    }

    compose.onNodeWithTag(TagAutoSyncRow).requestFocus()
    compose.onRoot().performKeyInput { pressKey(Key.Enter) }
    compose.waitForIdle()

    assertEquals(1, undoAutoSyncCalls)
    compose.onNodeWithTag(TagAutoSyncRow).assertDoesNotExist()
    compose.onNodeWithTag(TagDelayRow).assertIsFocused()
    compose.onRoot().performKeyInput { pressKey(Key.DirectionRight) }
    compose.waitForIdle()
    assertEquals(listOf(0.25), delayCalls)
  }

  @Test
  fun `an automatic timing line without undo is not focusable`() {
    mount(autoSyncLine = "Timing the subtitle…")

    compose.onNodeWithTag(TagAutoSyncRow).assertExists()
    assertTrue(compose.onAllNodes(hasTestTag(TagAutoSyncRow) and isFocusable()).fetchSemanticsNodes().isEmpty())
  }

  @Test
  fun `the delay row is disabled while the client draws the embedded track itself`() {
    mount(delayEnabled = false)

    assertTrue(compose.onAllNodes(hasTestTag(TagDelayRow) and isFocusable()).fetchSemanticsNodes().isEmpty())
    compose.onNodeWithText("Delay works for server and addon subtitles.").assertExists()
  }

  // On a television the long hint took the whole row and squeezed the label beside it to one
  // letter per line. The hint now sits under the label, which keeps its own line.
  @Test
  @GraphicsMode(GraphicsMode.Mode.NATIVE) // real text measuring, so the hint takes its true width
  fun `the disabled delay row keeps its label on one line above the hint`() {
    mount(delayEnabled = false)

    val label = compose.onNodeWithText("Subtitle timing", useUnmergedTree = true).fetchSemanticsNode().boundsInRoot
    val hint = compose.onNodeWithText("Delay works for server and addon subtitles.", useUnmergedTree = true)
      .fetchSemanticsNode().boundsInRoot
    assertTrue("the hint sits under the label, not beside it: label=$label hint=$hint", hint.top >= label.bottom)
    val oneLine = compose.onNodeWithText("Subtitle timing", useUnmergedTree = true).fetchSemanticsNode()
      .let { node -> node.layoutInfo.height }
    val hintLine = compose.onNodeWithText("Delay works for server and addon subtitles.", useUnmergedTree = true)
      .fetchSemanticsNode().layoutInfo.height
    assertTrue("the label is one line high: label=$oneLine hint=$hintLine", oneLine <= hintLine * 1.5)
  }

  // Same bug as the OSD buttons: the row wrote `onFocusChanged` after `focusable()`, so its
  // focused background never drew.
  @Test
  fun `the delay row shows it holds the remote`() {
    mount()

    compose.onNodeWithTag(TagDelayRow).requestFocus()
    compose.waitForIdle()

    compose.onNodeWithTag(TagDelayRow).assert(SemanticsMatcher.expectValue(OsdFocused, true))
  }

  @Test
  fun `a title with no audio draws one non-focusable dash`() {
    compose.setContent {
      PlayerTracksPanel(
        audioTracks = emptyList(),
        audioTrackIndex = 0,
        subtitleTracks = emptyList(),
        subtitle = SubtitleChoice.Off,
        addonSubtitles = emptyList(),
        capabilities = capabilities,
        delay = 0.0,
        delayEnabled = false,
        onAudio = {},
        onSubtitle = {},
        onDelay = {},
        onClose = {},
      )
    }
    compose.onNodeWithTag(audioRowTag(0)).assertDoesNotExist()
    compose.onNodeWithText(DIAGNOSTIC_UNKNOWN).assertExists()
  }

  @Test
  fun `several releases of one language are numbered so the rows can be told apart`() {
    compose.setContent {
      PlayerTracksPanel(
        audioTracks = emptyList(),
        audioTrackIndex = 0,
        subtitleTracks = emptyList(),
        subtitle = SubtitleChoice.Off,
        addonSubtitles = listOf(
          AddonSubtitleDto(subtitleId = "a", lang = "en", addonName = "OpenSubtitles v3"),
          AddonSubtitleDto(subtitleId = "b", lang = "en", addonName = "OpenSubtitles v3"),
        ),
        capabilities = capabilities,
        delay = 0.0,
        delayEnabled = false,
        onAudio = {},
        onSubtitle = {},
        onDelay = {},
        onClose = {},
      )
    }

    compose.onNodeWithTag(addonRowTag(0)).assertExists()
    compose.onNodeWithTag(addonRowTag(1)).assertExists()
    compose.onNodeWithText("English · OpenSubtitles v3 · 1").assertExists()
    compose.onNodeWithText("English · OpenSubtitles v3 · 2").assertExists()
  }

  @Test
  fun `Back closes the panel and the opener takes the remote back`() {
    compose.setContent {
      var open by remember { mutableStateOf(true) }
      val opener = remember { FocusRequester() }
      Box(Modifier.fillMaxSize()) {
        Box(
          Modifier
            .testTag("opener")
            .focusRequester(opener)
            .focusable()
            .background(Color.Black),
        )
        if (open) {
          PlayerTracksPanel(
            audioTracks = audio,
            audioTrackIndex = 0,
            subtitleTracks = embedded,
            subtitle = SubtitleChoice.Off,
            addonSubtitles = emptyList(),
            capabilities = capabilities,
            delay = 0.0,
            delayEnabled = false,
            onAudio = {},
            onSubtitle = {},
            onDelay = {},
            onClose = {
              open = false
              runCatching { opener.requestFocus() }
            },
          )
        }
      }
    }

    compose.runOnUiThread { compose.activity.onBackPressedDispatcher.onBackPressed() }
    compose.waitForIdle()

    compose.onNodeWithTag(TagTracksPanel).assertDoesNotExist()
    assertTrue(compose.onAllNodes(hasTestTag("opener") and isFocused()).fetchSemanticsNodes().isNotEmpty())
  }

  private fun mountPreferredLanguages(preferredOnly: Boolean) {
    compose.setContent {
      PlayerTracksPanel(
        audioTracks = emptyList(),
        audioTrackIndex = 0,
        subtitleTracks = listOf(
          DescriptorTrack(index = 0, language = "de", codec = "subrip"),
          DescriptorTrack(index = 1, language = " ", codec = "subrip"),
        ),
        subtitle = SubtitleChoice.Off,
        addonSubtitles = listOf(
          AddonSubtitleDto(subtitleId = "fr", lang = "fr", addonName = "French"),
          AddonSubtitleDto(subtitleId = "blank", lang = " ", addonName = "Untagged"),
        ),
        capabilities = capabilities,
        delay = 0.0,
        delayEnabled = false,
        onAudio = {},
        onSubtitle = { subtitleCalls += it },
        onDelay = {},
        onClose = {},
        preferredOnly = preferredOnly,
        preferred = "cs",
        second = "en",
      )
    }
    compose.waitForIdle()
  }

  @Test
  fun `preferred languages hide other rows and the more row reveals them with original indices`() {
    mountPreferredLanguages(preferredOnly = true)

    compose.onNodeWithTag(TagSubtitleOffRow).assertExists()
    compose.onNodeWithTag(embeddedRowTag(0)).assertDoesNotExist()
    compose.onNodeWithTag(addonRowTag(0)).assertDoesNotExist()
    compose.onNodeWithTag(embeddedRowTag(1)).assertExists()
    compose.onNodeWithTag(addonRowTag(1)).assertExists()
    compose.onNodeWithTag(TagSubtitleMoreRow).assertExists()

    compose.onNodeWithTag(TagSubtitleMoreRow).requestFocus()
    compose.onRoot().performKeyInput { pressKey(Key.DirectionCenter) }
    compose.waitForIdle()

    compose.onNodeWithTag(TagSubtitleMoreRow).assertDoesNotExist()
    compose.onNodeWithTag(embeddedRowTag(0)).assertExists().assertIsFocused()
    compose.onNodeWithTag(addonRowTag(0)).requestFocus()
    compose.onRoot().performKeyInput { pressKey(Key.DirectionCenter) }
    compose.onNodeWithTag(embeddedRowTag(0)).requestFocus()
    compose.onRoot().performKeyInput { pressKey(Key.DirectionCenter) }
    compose.waitForIdle()

    assertEquals(
      listOf<SubtitleChoice>(SubtitleChoice.Addon("fr"), SubtitleChoice.Embedded(0)),
      subtitleCalls,
    )
  }

  @Test
  fun `without preferred-only every subtitle row stays in the menu`() {
    mountPreferredLanguages(preferredOnly = false)

    compose.onNodeWithTag(embeddedRowTag(0)).assertExists()
    compose.onNodeWithTag(addonRowTag(0)).assertExists()
    compose.onNodeWithTag(embeddedRowTag(1)).assertExists()
    compose.onNodeWithTag(addonRowTag(1)).assertExists()
    compose.onNodeWithTag(TagSubtitleMoreRow).assertDoesNotExist()
  }
}
