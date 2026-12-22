package cz.stremiooffline.tv.ui.player

import android.content.Context
import android.os.Looper
import androidx.activity.ComponentActivity
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.media3.common.Timeline
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.test.utils.TestExoPlayerBuilder
import cz.stremiooffline.tv.data.PlaybackDescriptorDto
import cz.stremiooffline.tv.playback.NightAudioProcessor
import cz.stremiooffline.tv.playback.PlaybackMode
import cz.stremiooffline.tv.playback.PlaybackState
import cz.stremiooffline.tv.ui.FakeTvApi
import cz.stremiooffline.tv.ui.detail.PlayTarget
import java.io.IOException
import java.util.concurrent.CountDownLatch
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

/** The real HLS source reads a conversion's playlist, which is still growing when it is opened. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class PlayerScreenConvertedStartTest {

  @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

  private class GrowingApi : FakeTvApi() {
    val released = CountDownLatch(1)

    // Ten finished segments of two seconds and no end tag; the segments themselves are never
    // answered, so nothing but the start position moves the player.
    override val http: OkHttpClient = OkHttpClient.Builder()
      .addInterceptor { chain ->
        val request = chain.request()
        if (!request.url.encodedPath.endsWith(".m3u8")) {
          released.await()
          throw IOException("test finished")
        }
        val playlist = buildString {
          append("#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:0\n")
          append("#EXT-X-PLAYLIST-TYPE:EVENT\n#EXT-X-MAP:URI=\"init.mp4\"\n")
          repeat(10) { append("#EXTINF:2.000000,\nseg-0-00000$it.m4s\n") }
        }
        Response.Builder().request(request).protocol(Protocol.HTTP_1_1).code(200).message("OK")
          .body(playlist.toResponseBody("application/vnd.apple.mpegurl".toMediaType())).build()
      }
      .build()
  }

  private val api = GrowingApi()

  @After
  fun releaseParkedRequests() {
    api.released.countDown()
  }

  private fun openedAt(descriptor: PlaybackDescriptorDto): Long {
    api.startAnswer = descriptor
    lateinit var player: ExoPlayer
    compose.setContent {
      PlayerScreen(
        api = api,
        target = PlayTarget(key = "movie:tt1", title = "It", resume = false, sourceId = "src1"),
        onExit = {},
        createPlayer = { context: Context, _: OkHttpClient, _: NightAudioProcessor ->
          TestExoPlayerBuilder(context).build().also { player = it }
        },
      )
    }
    compose.waitUntil(10_000) {
      shadowOf(Looper.getMainLooper()).idle()
      compose.runOnUiThread {
        val timeline = player.currentTimeline
        !timeline.isEmpty && !timeline.getWindow(0, Timeline.Window()).isPlaceholder
      }
    }
    return compose.runOnUiThread<Long> { player.currentPosition }
  }

  private fun converted(mode: String, offset: Double, streamStart: Double? = null) = PlaybackDescriptorDto(
    id = "p1", mode = mode, url = "/stream.m3u8", offset = offset, streamStart = streamStart,
    duration = 7_000.0, playlist = true,
  )

  @Test
  fun `a converted stream opens at its first frame, not near its live end`() {
    // The start asks for 0:00, which is the stream's own zero, the place every plain seek lands on.
    assertEquals(0.0, openedAt(converted("transcode", 0.0)) / 1000.0, 0.1)
  }

  @Test
  fun `the wanted place is found inside a stream that starts on an earlier keyframe`() {
    val state = PlaybackState(playlist = true, mode = PlaybackMode.Remux, offset = 607.0, streamStart = 600.0)
    assertEquals(7_000L, playerStartMs(607.0, state))
    assertEquals(1L, playerStartMs(600.0, state))
  }

  @Test
  fun `direct playback keeps its own zero`() {
    assertEquals(0L, playerStartMs(0.0, PlaybackState(mode = PlaybackMode.Direct)))
    assertEquals(0L, playerStartMs(0.0, PlaybackState(playlist = true, mode = PlaybackMode.Direct)))
    assertEquals(90_000L, playerStartMs(90.0, PlaybackState(mode = PlaybackMode.Direct)))
  }
}
