package cz.stremiooffline.tv.ui.player

import androidx.activity.ComponentActivity
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.media3.common.TrackSelectionParameters
import androidx.media3.exoplayer.ExoPlayer
import cz.stremiooffline.tv.data.PlaybackDescriptorDto
import cz.stremiooffline.tv.playback.ChosenAudio
import cz.stremiooffline.tv.playback.ChosenAudioTrackSelector
import cz.stremiooffline.tv.ui.FakeTvApi
import cz.stremiooffline.tv.ui.detail.PlayTarget
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * Bug on the owner's Philips: the volume overlay flashed a moment after a film started, because the
 * player started on its own audio pick and switched to the server's track once the tracks were
 * known. The server's choice has to reach the player before `prepare` makes the first selection.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class PlayerAudioStartTest {

  @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

  private val atPrepare = mutableListOf<TrackSelectionParameters>()
  private val chosenAtPrepare = mutableListOf<ChosenAudio?>()

  /** The real player, noting what the track selector is told when preparation starts. */
  private class PrepareSpy(private val inner: ExoPlayer, private val seen: (TrackSelectionParameters, ChosenAudio?) -> Unit) : ExoPlayer by inner {
    override fun prepare() {
      seen(inner.trackSelectionParameters, (inner.trackSelector as? ChosenAudioTrackSelector)?.chosen)
      inner.prepare()
    }
  }

  private fun mount(descriptor: PlaybackDescriptorDto) {
    val api = FakeTvApi().apply { startAnswer = descriptor }
    compose.setContent {
      PlayerScreen(
        api = api,
        target = PlayTarget(key = "movie:tt0107290", title = "Jurassic Park", resume = false, sourceId = "src1"),
        onExit = {},
        createPlayer = { context, http, night -> PrepareSpy(buildExoPlayer(context, http, night)) { params, chosen ->
            atPrepare += params
            chosenAtPrepare += chosen
          } },
      )
    }
    compose.waitForIdle()
  }

  private val jurassic = tracks(
    """{"index":0,"language":"cze","codec":"dts","channels":6,"default":true}""",
    """{"index":1,"language":"cze","codec":"ac3","channels":6}""",
    """{"index":2,"language":"eng","codec":"ac3","channels":6}""",
  )

  @Test
  fun `direct play prepares with the server's audio language and codec already preferred`() {
    mount(PlaybackDescriptorDto(id = "p1", url = "/stream.mkv", audioTracks = jurassic, audioTrack = 0))

    val params = atPrepare.single()
    assertEquals(listOf("cs"), params.preferredAudioLanguages)
    assertEquals(listOf("audio/vnd.dts"), params.preferredAudioMimeTypes)
    assertEquals(0, chosenAtPrepare.single()?.index)
    assertEquals(3, chosenAtPrepare.single()?.tracks?.size)
  }

  @Test
  fun `the English track the server chose is preferred before prepare`() {
    mount(PlaybackDescriptorDto(id = "p1", url = "/stream.mkv", audioTracks = jurassic, audioTrack = 2))

    val params = atPrepare.single()
    assertEquals(listOf("en"), params.preferredAudioLanguages)
    assertEquals(listOf("audio/ac3"), params.preferredAudioMimeTypes)
    assertEquals(2, chosenAtPrepare.single()?.index)
  }

  @Test
  fun `a converted stream leaves the player without an audio preference`() {
    mount(
      PlaybackDescriptorDto(
        id = "p1",
        mode = "transcode",
        url = "/transcode.m3u8",
        playlist = true,
        audioTracks = jurassic,
        audioTrack = 2,
      ),
    )

    val params = atPrepare.single()
    assertEquals(emptyList<String>(), params.preferredAudioLanguages)
    assertEquals(emptyList<String>(), params.preferredAudioMimeTypes)
    assertNull(chosenAtPrepare.single())
  }

  private fun tracks(vararg items: String): List<JsonObject> =
    items.map { Json.parseToJsonElement(it).jsonObject }
}
