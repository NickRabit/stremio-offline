@file:OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)

package cz.stremiooffline.tv.ui.player

import androidx.activity.ComponentActivity
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.pressKey
import androidx.compose.ui.test.requestFocus
import cz.stremiooffline.tv.data.AddonSubtitleDto
import cz.stremiooffline.tv.data.DownloadTargetSettingsDto
import cz.stremiooffline.tv.data.LibraryTitleDto
import cz.stremiooffline.tv.data.NextFileDto
import cz.stremiooffline.tv.data.PlaybackDescriptorDto
import cz.stremiooffline.tv.data.RemoteCapabilitiesDto
import cz.stremiooffline.tv.data.StreamDto
import cz.stremiooffline.tv.data.StreamSourceDto
import cz.stremiooffline.tv.playback.Progress
import cz.stremiooffline.tv.ui.FakeTvApi
import cz.stremiooffline.tv.ui.catalog.TagSourcesPanel
import cz.stremiooffline.tv.ui.catalog.sourceRowTag
import cz.stremiooffline.tv.ui.detail.PlayTarget
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * Bug on the emulator: the next episode played with the ended episode's name on the OSD, because
 * only the controller learned the new title. The screen's title follows it too.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class PlayerScreenNextTest {

  @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

  private val api = FakeTvApi().apply {
    startAnswer = PlaybackDescriptorDto(id = "p1", url = "/stream.mp4", duration = 600.0)
    libraryNextValue = NextFileDto(path = "Films/B.mkv", title = "B \u00b7 S1 \u00b7 E2")
  }

  @Test
  fun `the OSD names the next episode once it starts`() {
    compose.setContent {
      PlayerScreen(
        api = api,
        target = PlayTarget(
          key = Progress.libraryKey("Films/A.mkv"),
          title = "A \u00b7 S1 \u00b7 E1",
          resume = false,
          path = "Films/A.mkv",
        ),
        onExit = {},
      )
    }
    compose.waitForIdle()
    compose.waitUntil(5_000) { api.libraryNextRequests.isNotEmpty() }
    compose.onNodeWithText("A \u00b7 S1 \u00b7 E1").assertExists()

    compose.onNodeWithTag(TAG_OSD_NEXT).requestFocus()
    compose.onNodeWithTag(TAG_OSD_NEXT).performKeyInput { pressKey(Key.DirectionCenter) }
    compose.waitForIdle()

    compose.onNodeWithText("B \u00b7 S1 \u00b7 E2").assertExists()
  }

  @Test
  fun `the next episode asks for its own addon subtitles and starts without the old ones`() {
    api.libraryTitleValues["Films/A.mkv"] = LibraryTitleDto(type = "series", id = "tt9", videoId = "tt9:1:1")
    api.libraryTitleValues["Films/B.mkv"] = LibraryTitleDto(type = "series", id = "tt9", videoId = "tt9:1:2")
    api.subtitlesValue = listOf(AddonSubtitleDto(subtitleId = "minted", lang = "cs", addonName = "OpenSubtitles"))
    compose.setContent {
      PlayerScreen(
        api = api,
        target = PlayTarget(
          key = Progress.libraryKey("Films/A.mkv"),
          title = "A \u00b7 S1 \u00b7 E1",
          resume = false,
          path = "Films/A.mkv",
        ),
        onExit = {},
      )
    }
    compose.waitUntil(5_000) { api.libraryNextRequests.isNotEmpty() && api.subtitlesRequests.isNotEmpty() }
    compose.waitForIdle()

    compose.onNodeWithTag(TAG_OSD_NEXT).requestFocus()
    compose.onNodeWithTag(TAG_OSD_NEXT).performKeyInput { pressKey(Key.DirectionCenter) }
    compose.waitUntil(5_000) { api.startedSources.size == 2 && api.subtitlesRequests.size == 2 }

    assertEquals(listOf("series" to "tt9:1:1", "series" to "tt9:1:2"), api.subtitlesRequests)
    assertEquals(emptyList<String>(), api.startedSubtitleIds.last())
  }

  @Test
  fun `the local next episode offers its sources and saves under its own file key`() {
    api.libraryTitleValues["Films/A.mkv"] = LibraryTitleDto(type = "series", id = "tt9", videoId = "tt9:1:1")
    api.libraryTitleValues["Films/B.mkv"] = LibraryTitleDto(type = "series", id = "tt9", videoId = "tt9:1:2")
    api.streamSourcesValues["series:tt9:1:2"] = listOf(StreamSourceDto("alpha", "Alpha"))
    api.addonStreams["series:tt9:1:2|alpha"] = listOf(
      StreamDto(
        sourceId = "next-addon",
        kind = "remote",
        playable = true,
        name = "Next addon",
        addonKey = "alpha",
        capabilities = RemoteCapabilitiesDto(downloadToLibrary = true),
        downloadTarget = DownloadTargetSettingsDto(libraryId = "lib-target", layout = "structured"),
      ),
    )
    compose.setContent {
      PlayerScreen(
        api = api,
        target = PlayTarget(
          key = Progress.libraryKey("Films/A.mkv"),
          title = "A · S1 · E1",
          resume = false,
          path = "Films/A.mkv",
        ),
        onExit = {},
      )
    }
    compose.waitUntil(5_000) { api.libraryNextRequests.isNotEmpty() }

    compose.onNodeWithTag(TAG_OSD_NEXT).requestFocus()
    compose.onNodeWithTag(TAG_OSD_NEXT).performKeyInput { pressKey(Key.DirectionCenter) }
    compose.waitUntil(5_000) { api.startedSources.size == 2 }
    compose.waitUntil(5_000) { api.streamSourcesRequests.contains("series:tt9:1:2") }
    compose.onNodeWithTag(TAG_OSD_SOURCES).requestFocus()
    compose.onNodeWithTag(TAG_OSD_SOURCES).performKeyInput { pressKey(Key.DirectionCenter) }
    compose.waitForIdle()
    compose.onNodeWithTag(TagSourcesPanel).assertExists()
    compose.onNodeWithTag(sourceRowTag(1)).assertExists()
    compose.onNodeWithTag(sourceRowTag(0)).performKeyInput { pressKey(Key.DirectionCenter) }
    compose.waitForIdle()

    compose.onNodeWithTag(TAG_OSD_SEEK_FORWARD).performSemanticsAction(SemanticsActions.OnClick) { it() }
    compose.waitUntil(5_000) { api.progressSaves.any { it.key == "file:Films/B.mkv" } }
  }

  @Test
  fun `a source chosen for the episode that ended never starts over the next one`() {
    val addonRow = cz.stremiooffline.tv.data.StreamDto(sourceId = "srcX", kind = "remote", playable = true, name = "Addon", title = "Czech", addonKey = "alpha", addonName = "Alpha")
    compose.setContent {
      PlayerScreen(
        api = api,
        target = PlayTarget(
          key = Progress.libraryKey("Films/A.mkv"),
          title = "A \u00b7 S1 \u00b7 E1",
          resume = false,
          path = "Films/A.mkv",
        ),
        onExit = {},
        sources = listOf(addonRow),
      )
    }
    compose.waitForIdle()
    compose.waitUntil(5_000) { api.libraryNextRequests.isNotEmpty() && api.startedSources.size == 1 }
    val gate = kotlinx.coroutines.CompletableDeferred<Unit>()
    api.settingsReadGate = gate

    compose.onNodeWithTag(TAG_OSD_SOURCES).requestFocus()
    compose.onNodeWithTag(TAG_OSD_SOURCES).performKeyInput { pressKey(Key.DirectionCenter) }
    compose.waitForIdle()
    compose.onNodeWithTag(TagSourcesPanel).assertExists()
    compose.onNodeWithTag(sourceRowTag(0)).performKeyInput { pressKey(Key.DirectionCenter) }
    compose.waitForIdle()

    compose.onNodeWithTag(TAG_OSD_NEXT).requestFocus()
    compose.onNodeWithTag(TAG_OSD_NEXT).performKeyInput { pressKey(Key.DirectionCenter) }
    compose.waitUntil(5_000) { api.startedSources.size == 2 }
    gate.complete(Unit)
    compose.waitForIdle()

    assertEquals(false, "srcX" in api.startedSources)
    compose.onNodeWithText("B \u00b7 S1 \u00b7 E2").assertExists()
  }
}
