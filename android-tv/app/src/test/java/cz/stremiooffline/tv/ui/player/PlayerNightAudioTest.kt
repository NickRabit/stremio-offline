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
 * Boost dialogue and Even out loudness as the remote reaches them: two rows under the audio tracks
 * that switch the player's own processor, are kept on this device, and say when the sound bypasses it.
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
  private fun openDialogueRow() {
    press(Key.DirectionRight)
    press(Key.DirectionRight)
    compose.onNodeWithTag(TAG_OSD_TRACKS).assertIsFocused()
    press(Key.DirectionCenter)
    compose.onNodeWithTag(audioRowTag(0)).assertIsFocused()
    press(Key.DirectionDown)
    press(Key.DirectionDown)
    compose.onNodeWithTag(TagDialogueBoostRow).assertIsFocused()
  }

  private fun assertSound(boost: Boolean, level: Boolean) {
    assertEquals("dialogue boost in the player", boost, processor!!.dialogueBoost)
    assertEquals("loudness in the player", level, processor!!.loudnessLevel)
    val kept = TvPreferences(context)
    assertEquals("dialogue boost kept", boost, kept.dialogueBoost)
    assertEquals("loudness kept", level, kept.loudnessLevel)
    compose.onNodeWithTag(TagDialogueBoostRow).assertTextContains(if (boost) "On · " else "Off · ", substring = true)
    compose.onNodeWithTag(TagLoudnessLevelRow).assertTextContains(if (level) "On · " else "Off · ", substring = true)
  }

  @Test
  fun `both switches are off on a new device and the processor stays out of the player`() {
    mount()

    assertNull(enabledNightAudio(processor))
    openDialogueRow()
    assertSound(boost = false, level = false)
    compose.onNodeWithTag(TagDialogueBoostRow).assertTextContains("Boost dialogue")
    compose.onNodeWithTag(TagLoudnessLevelRow).assertTextContains("Even out loudness")
  }

  @Test
  fun `OK turns each switch on and off by itself and focus stays on its row`() {
    mount()
    val first = processor!!
    openDialogueRow()

    press(Key.DirectionCenter)
    assertSound(boost = true, level = false)
    assertNotSame(first, processor)
    compose.onNodeWithTag(TagDialogueBoostRow).assertIsFocused()

    press(Key.DirectionDown)
    compose.onNodeWithTag(TagLoudnessLevelRow).assertIsFocused()
    press(Key.DirectionCenter)
    assertSound(boost = true, level = true)
    compose.onNodeWithTag(TagLoudnessLevelRow).assertIsFocused()

    press(Key.DirectionUp)
    compose.onNodeWithTag(TagDialogueBoostRow).assertIsFocused()
    press(Key.DirectionCenter)
    assertSound(boost = false, level = true)

    press(Key.DirectionDown)
    press(Key.DirectionCenter)
    assertSound(boost = false, level = false)
    // Every press builds a new player with a processor of its own.
    assertEquals(5, processors.toSet().size)
  }

  @Test
  fun `a device that had night audio on starts with both switches on`() {
    context.getSharedPreferences(TvPreferences.FILE, Context.MODE_PRIVATE)
      .edit().putBoolean(TvPreferences.KEY_NIGHT_AUDIO, true).commit()

    mount()
    openDialogueRow()
    assertSound(boost = true, level = true)

    // Turning one off leaves the other as night audio had it.
    press(Key.DirectionCenter)
    assertSound(boost = false, level = true)
  }

  @Test
  fun `the processor joins the sink while either switch is on`() {
    val boost = NightAudioProcessor().apply { dialogueBoost = true }
    val level = NightAudioProcessor().apply { loudnessLevel = true }

    assertNull(enabledNightAudio(NightAudioProcessor()))
    assertSame(boost, enabledNightAudio(boost))
    assertSame(level, enabledNightAudio(level))
    assertNull(enabledNightAudio(null))
  }

  @Test
  fun `the player swap keeps the absolute position instead of the last poll`() {
    assertEquals(125.0, absolutePlayerPosition(125_000, offset = 0.0), 0.001)
    assertEquals(130.0, absolutePlayerPosition(125_000, offset = 5.0), 0.001)
    assertEquals(5.0, absolutePlayerPosition(-1, offset = 5.0), 0.001)
  }

  @Test
  fun `the next film starts with the switch the viewer left on`() {
    TvPreferences(context).loudnessLevel = true

    mount()

    assertTrue(processor!!.loudnessLevel)
    assertFalse(processor!!.dialogueBoost)
  }

  @Test
  fun `the subtitle rows are still reached below the switches`() {
    mount()
    openDialogueRow()

    press(Key.DirectionDown)
    press(Key.DirectionDown)

    compose.onNodeWithTag(TagSubtitleOffRow).assertIsFocused()
  }

  @Test
  fun `a panel opened on a subtitle lands on that subtitle, not one row off`() {
    // No audio tracks: the entry row is the embedded subtitle in use, below the sound switches.
    assertEquals(5, tracksRowIndex(TracksEntry.Off, audioCount = 0, embeddedCount = 1))
    assertEquals(6, tracksRowIndex(TracksEntry.Embedded(0), audioCount = 0, embeddedCount = 1))
    assertEquals(6, tracksRowIndex(TracksEntry.Off, audioCount = 2, embeddedCount = 1))
    assertEquals(1, tracksRowIndex(TracksEntry.Audio(0), audioCount = 2, embeddedCount = 1))
  }

  @Test
  fun `passthrough sound says neither switch can reach it`() {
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
        dialogueBoost = true,
        soundHeld = true,
      )
    }

    for ((row, value) in listOf(TagDialogueBoostRow to "On", TagLoudnessLevelRow to "Off")) {
      compose.onNodeWithTag(row)
        .assertTextContains("$value · The sound goes to the amplifier unchanged, so this cannot adjust it.")
    }
  }

  @Test
  fun `the sound bypasses the processor only when a passed through codec reaches the TV as it is`() {
    val caps = ClientCapabilitiesDto(audioPassthrough = listOf("eac3", "ac3"))
    assertTrue(soundPassesThrough(PlaybackMode.Direct, copyAudio = true, codec = "eac3", capabilities = caps))
    // The server remuxes and copies the audio: the bitstream still goes out untouched.
    assertTrue(soundPassesThrough(PlaybackMode.Remux, copyAudio = true, codec = "ac3", capabilities = caps))
    // The server converted the audio to AAC: the TV decodes it, so the switches work.
    assertFalse(soundPassesThrough(PlaybackMode.Transcode, copyAudio = false, codec = "eac3", capabilities = caps))
    assertFalse(soundPassesThrough(PlaybackMode.Direct, copyAudio = true, codec = "aac", capabilities = caps))
    assertFalse(soundPassesThrough(PlaybackMode.Direct, copyAudio = true, codec = null, capabilities = caps))
    assertFalse(soundPassesThrough(PlaybackMode.Direct, copyAudio = true, codec = "eac3", capabilities = ClientCapabilitiesDto()))
  }

  private fun tracks(vararg items: String): List<JsonObject> =
    items.map { Json.parseToJsonElement(it).jsonObject }
}
