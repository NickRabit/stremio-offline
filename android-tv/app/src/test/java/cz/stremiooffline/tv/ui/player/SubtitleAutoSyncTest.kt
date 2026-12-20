@file:OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)

package cz.stremiooffline.tv.ui.player

import androidx.activity.ComponentActivity
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.pressKey
import androidx.compose.ui.test.requestFocus
import cz.stremiooffline.tv.data.AddonSubtitleDto
import cz.stremiooffline.tv.data.LibraryTitleDto
import cz.stremiooffline.tv.data.PlaybackDescriptorDto
import cz.stremiooffline.tv.data.SettingsResponse
import cz.stremiooffline.tv.data.StreamDto
import cz.stremiooffline.tv.data.SubtitleSyncDto
import cz.stremiooffline.tv.ui.FakeTvApi
import cz.stremiooffline.tv.ui.SubtitleSyncCall
import cz.stremiooffline.tv.ui.detail.PlayTarget
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class SubtitleAutoSyncTest {
  @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

  private val path = "Filmy/Heat.mkv"
  private val addonSubtitle = AddonSubtitleDto(subtitleId = "sid-cs", lang = "cs", addonName = "OpenSubtitles v3")

  private fun api(enabled: Boolean = true) = FakeTvApi().apply {
    settingsValue = SettingsResponse(subtitleAutoSync = enabled, subtitleLanguage = "cs")
    subtitlesValue = listOf(addonSubtitle)
    libraryTitleValues[path] = LibraryTitleDto(type = "movie", id = "tt0113277", name = "Heat")
    startAnswer = PlaybackDescriptorDto(
      id = "p1",
      url = "/stream.mp4",
      subtitleIds = mapOf(addonSubtitle.subtitleId to "sid-resolved"),
    )
  }

  private fun mount(api: FakeTvApi, library: Boolean = true, offered: Boolean = true) {
    val target = if (library) {
      PlayTarget(key = "file:$path", title = "Heat", resume = false, path = path)
    } else {
      PlayTarget(
        key = "movie:tt0113277",
        title = "Heat",
        resume = false,
        sourceId = "src1",
        subtitleType = "movie",
        subtitleTarget = "tt0113277",
      )
    }
    val sources = if (!offered) {
      emptyList()
    } else if (library) {
      listOf(StreamDto(sourceId = "src:$path", kind = "library", playable = true, localPath = path))
    } else {
      listOf(StreamDto(sourceId = "src1", kind = "http", playable = true))
    }
    compose.setContent { PlayerScreen(api = api, target = target, onExit = {}, sources = sources) }
    compose.waitUntil(5_000) { api.subtitleTextRequests.any { it.first == "sid-resolved" } }
    compose.waitForIdle()
  }

  @Test
  fun `automatic timing posts once with the resolved subtitle id`() {
    val api = api()
    mount(api)

    compose.waitUntil(5_000) { api.subtitleSyncRequests.isNotEmpty() }
    compose.waitForIdle()

    assertEquals(
      listOf(SubtitleSyncCall("p1", "sid-resolved", "cs", 0, "cs OpenSubtitles v3")),
      api.subtitleSyncRequests,
    )
  }

  @Test
  fun `a library file started with no offered source rows is timed too`() {
    val api = api()
    mount(api, offered = false)

    compose.waitUntil(5_000) { api.subtitleSyncRequests.isNotEmpty() }
    assertEquals("sid-resolved", api.subtitleSyncRequests.single().subtitleId)
  }

  @Test
  fun `a shifted subtitle is re-read with the correction and Undo removes it`() {
    val api = api().apply {
      subtitleSyncValue = SubtitleSyncDto(outcome = "shifted", shift = 1.24, stretch = 1.012346)
    }
    mount(api)
    compose.waitUntil(5_000) {
      api.subtitleTextCorrections.any { it.first == 1.24 && it.second == 1.012346 }
    }
    compose.waitForIdle()

    compose.onNodeWithTag(TAG_OSD_TRACKS).requestFocus()
    compose.onNodeWithTag(TAG_OSD_TRACKS).performKeyInput { pressKey(Key.DirectionCenter) }
    compose.waitForIdle()
    compose.onNodeWithTag(addonRowTag(0)).assertIsFocused()
    compose.onNodeWithTag(addonRowTag(0)).performKeyInput { pressKey(Key.DirectionDown) }
    compose.waitForIdle()
    compose.onNodeWithTag(TagAutoSyncRow).assertIsFocused()
    compose.onNodeWithText("Timed automatically: +1.24 s").assertExists()
    compose.onNodeWithText("Undo").assertExists()

    compose.onNodeWithTag(TagAutoSyncRow).performKeyInput { pressKey(Key.DirectionCenter) }
    compose.waitForIdle()

    compose.waitUntil(5_000) { api.subtitleTextCorrections.lastOrNull() == (0.0 to 1.0) }
    compose.waitForIdle()
    compose.onNodeWithTag(TagAutoSyncRow).assertDoesNotExist()
    assertEquals(1, api.subtitleSyncRequests.size)
  }

  @Test
  fun `a non-library stream makes no automatic timing request`() {
    val api = api()
    mount(api, library = false)

    compose.waitForIdle()

    assertTrue(api.subtitleSyncRequests.isEmpty())
  }

  @Test
  fun `the setting off makes no automatic timing request`() {
    val api = api(enabled = false)
    mount(api)

    compose.waitForIdle()

    assertTrue(api.subtitleSyncRequests.isEmpty())
  }

  @Test
  fun `a new session reuses the settled answer and an undone one stays undone`() {
    val api = api().apply { subtitleSyncValue = SubtitleSyncDto(outcome = "shifted", shift = 2.0, stretch = 1.0) }
    val holder = SubtitleAutoSyncState()
    var session by mutableStateOf("p1")
    var view: AutoSyncView? = null
    compose.setContent {
      view = bindSubtitleAutoSync(api, holder, enabled = true, key = "sid-cs|Filmy/Heat.mkv|0", sessionId = session,
        subtitleId = "sid-resolved", listed = addonSubtitle, audioTrack = 0)
    }
    compose.waitUntil(5_000) { view?.sync == 2.0 }

    // A restart or a quality change is a new session on the same key: no new request.
    session = "p2"
    compose.waitForIdle()
    assertEquals(2.0, view!!.sync, 0.0)
    assertEquals(1, api.subtitleSyncRequests.size)

    compose.runOnIdle { view!!.onUndo!!.invoke() }
    compose.waitForIdle()
    assertEquals(0.0, view!!.sync, 0.0)

    session = "p3"
    compose.waitForIdle()
    assertEquals(0.0, view!!.sync, 0.0)
    assertEquals(null, view!!.onUndo)
    assertEquals(1, api.subtitleSyncRequests.size)
  }
}
