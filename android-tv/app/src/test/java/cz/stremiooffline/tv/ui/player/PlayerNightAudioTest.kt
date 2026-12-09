@file:OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)

package cz.stremiooffline.tv.ui.player

import android.content.Context
import androidx.activity.ComponentActivity
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.pressKey
import androidx.test.core.app.ApplicationProvider
import cz.stremiooffline.tv.data.ClientCapabilitiesDto
import cz.stremiooffline.tv.data.PlaybackDescriptorDto
import cz.stremiooffline.tv.data.TvPreferences
import cz.stremiooffline.tv.playback.NightAudioProcessor
import cz.stremiooffline.tv.playback.PlaybackMode
import cz.stremiooffline.tv.playback.SubtitleChoice
import cz.stremiooffline.tv.ui.FakeTvApi
import cz.stremiooffline.tv.ui.detail.PlayTarget
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * Night audio as the remote reaches it: a row under the audio tracks that switches the player's
 * own processor, is kept on this device, and says when the sound bypasses it.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class PlayerNightAudioTest {

  @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

  private val context: Context get() = ApplicationProvider.getApplicationContext()
  private var processor: NightAudioProcessor? = null
  private val processors = mutableListOf<NightAudioProcessor>()

  private val api = FakeTvApi().apply {
    startAnswer = PlaybackDescriptorDto(
      id = "p1",
      url = "/stream.mp4",
      audioTracks = tracks(
        """{"index":0,"language":"en","codec":"aac","channels":2}""",
        """{"index":1,"language":"cs","codec":"eac3","channels":6}""",
      ),
      audioTrack = 0,
      subtitleTracks = tracks("""{"index":0,"language":"cs","codec":"subrip"}"""),
      subtitleTrack = 0,
    )
  }

  private fun mount() {
    compose.setContent {
      PlayerScreen(
        api = api,
        target = PlayTarget(key = "movie:tt1", title = "It", resume = false, sourceId = "src1"),
        onExit = {},
        createPlayer = { context, http, night ->
          processor = night
          processors += night
          buildExoPlayer(context, http, night)
        },
      )
    }
    compose.waitForIdle()
  }

  private fun press(key: Key) {
    compose.onRoot().performKeyInput { pressKey(key) }
    compose.waitForIdle()
  }

  /** Play, then Right twice is Tracks; the panel opens on the audio in use, two rows above. */
  private fun openNightAudioRow() {
    press(Key.DirectionRight)
    press(Key.DirectionRight)
    compose.onNodeWithTag(TAG_OSD_TRACKS).assertIsFocused()
    press(Key.DirectionCenter)
    compose.onNodeWithTag(audioRowTag(0)).assertIsFocused()
    press(Key.DirectionDown)
    press(Key.DirectionDown)
    compose.onNodeWithTag(TagNightAudioRow).assertIsFocused()
  }

  @Test
  fun `night audio is off on a new device and the player's processor passes sound unchanged`() {
    mount()

    assertFalse(processor!!.enabled)
    openNightAudioRow()
    compose.onNodeWithTag(TagNightAudioRow).assertTextContains("Off", substring = true)
    compose.onNodeWithTag(TagNightAudioRow).assertTextContains("Quieter loud scenes, clearer dialogue.", substring = true)
  }

  @Test
  fun `OK turns night audio on in the running player and the device keeps it`() {
    mount()
    val offProcessor = processor!!
    openNightAudioRow()

    press(Key.DirectionCenter)

    assertTrue(processor!!.enabled)
    assertNotSame(offProcessor, processor)
    assertEquals(2, processors.size)
    assertTrue(TvPreferences(context).nightAudio)
    compose.onNodeWithTag(TagNightAudioRow).assertTextContains("On", substring = true)
    // The panel stays open on the row, so a second press can take it back at once.
    compose.onNodeWithTag(TagNightAudioRow).assertIsFocused()

    press(Key.DirectionCenter)
    assertFalse(processor!!.enabled)
    assertNotSame(offProcessor, processor)
    assertEquals(3, processors.size)
    assertFalse(TvPreferences(context).nightAudio)
  }

  @Test
  fun `the night audio processor joins the sink only while night audio is enabled`() {
    val off = NightAudioProcessor()
    val on = NightAudioProcessor().apply { enabled = true }

    assertNull(enabledNightAudio(off))
    assertSame(on, enabledNightAudio(on))
    assertNull(enabledNightAudio(null))
  }

  @Test
  fun `the player swap keeps the absolute position instead of the last poll`() {
    assertEquals(125.0, absolutePlayerPosition(125_000, offset = 0.0), 0.001)
    assertEquals(130.0, absolutePlayerPosition(125_000, offset = 5.0), 0.001)
    assertEquals(5.0, absolutePlayerPosition(-1, offset = 5.0), 0.001)
  }

  @Test
  fun `the next film starts with night audio already on`() {
    TvPreferences(context).nightAudio = true

    mount()

    assertTrue(processor!!.enabled)
  }

  @Test
  fun `the subtitle rows are still reached below the new row`() {
    mount()
    openNightAudioRow()

    press(Key.DirectionDown)

    compose.onNodeWithTag(TagSubtitleOffRow).assertIsFocused()
  }

  @Test
  fun `a panel opened on a subtitle lands on that subtitle, not one row off`() {
    // No audio tracks: the entry row is the embedded subtitle in use, below Night audio.
    assertEquals(4, tracksRowIndex(TracksEntry.Off, audioCount = 0, embeddedCount = 1))
    assertEquals(5, tracksRowIndex(TracksEntry.Embedded(0), audioCount = 0, embeddedCount = 1))
    assertEquals(5, tracksRowIndex(TracksEntry.Off, audioCount = 2, embeddedCount = 1))
    assertEquals(1, tracksRowIndex(TracksEntry.Audio(0), audioCount = 2, embeddedCount = 1))
  }

  @Test
  fun `passthrough sound says night audio cannot reach it`() {
    compose.setContent {
      PlayerTracksPanel(
        audioTracks = emptyList(),
        audioTrackIndex = 0,
        subtitleTracks = emptyList(),
        subtitle = SubtitleChoice.Off,
        addonSubtitles = emptyList(),
        capabilities = ClientCapabilitiesDto(),
        delay = 0.0,
        delayEnabled = false,
        onAudio = {},
        onSubtitle = {},
        onDelay = {},
        onClose = {},
        nightAudio = true,
        nightAudioHeld = true,
      )
    }

    compose.onNodeWithTag(TagNightAudioRow)
      .assertTextContains("The sound goes to the amplifier unchanged, so night audio cannot change it.", substring = true)
  }

  @Test
  fun `the sound bypasses the processor only when a passed through codec reaches the TV as it is`() {
    val caps = ClientCapabilitiesDto(audioPassthrough = listOf("eac3", "ac3"))
    assertTrue(soundPassesThrough(PlaybackMode.Direct, copyAudio = true, codec = "eac3", capabilities = caps))
    // The server remuxes and copies the audio: the bitstream still goes out untouched.
    assertTrue(soundPassesThrough(PlaybackMode.Remux, copyAudio = true, codec = "ac3", capabilities = caps))
    // The server converted the audio to AAC: the TV decodes it, so night audio works.
    assertFalse(soundPassesThrough(PlaybackMode.Transcode, copyAudio = false, codec = "eac3", capabilities = caps))
    assertFalse(soundPassesThrough(PlaybackMode.Direct, copyAudio = true, codec = "aac", capabilities = caps))
    assertFalse(soundPassesThrough(PlaybackMode.Direct, copyAudio = true, codec = null, capabilities = caps))
    assertFalse(soundPassesThrough(PlaybackMode.Direct, copyAudio = true, codec = "eac3", capabilities = ClientCapabilitiesDto()))
  }

  private fun tracks(vararg items: String): List<JsonObject> =
    items.map { Json.parseToJsonElement(it).jsonObject }
}
