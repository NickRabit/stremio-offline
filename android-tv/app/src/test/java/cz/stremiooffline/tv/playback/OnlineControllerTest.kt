package cz.stremiooffline.tv.playback

import androidx.media3.common.PlaybackException
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.HttpDataSource
import androidx.media3.exoplayer.ExoPlaybackException
import android.net.Uri
import androidx.media3.common.C
import androidx.media3.exoplayer.source.LoadEventInfo
import androidx.media3.exoplayer.source.MediaLoadData
import androidx.media3.exoplayer.upstream.LoadErrorHandlingPolicy
import cz.stremiooffline.tv.data.AddonSubtitleDto
import cz.stremiooffline.tv.data.ApiError
import cz.stremiooffline.tv.data.ApiFailure
import cz.stremiooffline.tv.data.ClientCapabilitiesDto
import cz.stremiooffline.tv.data.PlaybackDescriptorDto
import cz.stremiooffline.tv.data.TrackChange
import cz.stremiooffline.tv.data.PlayingTracks
import cz.stremiooffline.tv.ui.FakeTvApi
import java.io.IOException
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class OnlineControllerTest {
  private class Api : FakeTvApi() {
    var starts = 0
    var conversions = 0
    var refusal: ApiError? = null
    override suspend fun startPlayback(
      sourceId: String, capabilities: ClientCapabilitiesDto, time: Double, subtitleIds: List<String>, audioLanguage: String?,
      subtitleLanguage: String?, subtitleOff: Boolean, subtitleForced: Boolean?, quality: Int?, addonSubtitleLanguages: List<String>,
    ): PlaybackDescriptorDto {
      starts++
      refusal?.let { throw it }
      return PlaybackDescriptorDto(id = "online:p$starts", mode = "online", url = "/m$starts.mpd", licenseUrl = "/l$starts")
    }
    override suspend fun trackPlayback(id: String, change: TrackChange): PlaybackDescriptorDto { conversions++; error("never asked") }
    override suspend fun escalatePlayback(id: String, time: Double, playing: PlayingTracks?, copy: Boolean): PlaybackDescriptorDto { conversions++; error("never asked") }
  }

  private val cs = DescriptorTrack(language = "cs", codec = "aac")
  private val en = DescriptorTrack(language = "en", codec = "opus")
  private val api = Api()

  private fun TestScope.started(subtitles: List<AddonSubtitleDto> = emptyList()): PlaybackController {
    val controller = PlaybackController(api, backgroundScope, { 0L }, ClientCapabilitiesDto())
    controller.start("online:s", "movie:tt1", "It", null, resume = false, subtitles = subtitles, audioPreference = "cs", subtitlePreference = "cs", secondSubtitlePreference = "en")
    runCurrent()
    return controller
  }

  @Test
  fun `the film is played by the television and its tracks follow the viewer's languages`() = runTest {
    val controller = started()
    assertEquals(PlaybackMode.Online, controller.state.value.mode)
    assertEquals("/l1", controller.state.value.licenseUrl)
    assertEquals("cs", controller.state.value.preferredAudio)
    controller.onOnlineTracks(listOf(en, cs), 0, listOf(en, cs.copy(forced = true)))
    assertEquals(1, controller.state.value.audioTrackIndex)
    assertEquals(SubtitleChoice.Embedded(1), controller.state.value.subtitle)
    controller.onOnlineDuration(5400.0)
    assertEquals(5400.0, controller.state.value.duration, 0.0)
  }

  @Test
  fun `nothing the viewer picks asks the server to convert`() = runTest {
    val controller = started()
    controller.onOnlineTracks(listOf(cs, en), 0, listOf(cs, en))
    controller.selectAudio(1)
    controller.selectSubtitle(SubtitleChoice.Embedded(0))
    controller.selectQuality(720)
    controller.escalate()
    controller.seekTo(60.0)
    runCurrent()
    assertEquals(1, controller.state.value.audioTrackIndex)
    assertEquals(SubtitleChoice.Embedded(0), controller.state.value.subtitle)
    controller.onDecoderError(container = true)
    runCurrent()
    assertEquals(PlaybackError.Decoder, controller.state.value.error)
    assertEquals(0, api.conversions)
  }

  @Test
  fun `a playback that takes over from a lost one goes on with the picked tracks and place`() = runTest {
    val controller = started()
    controller.onOnlineTracks(listOf(cs, en), 0, listOf(cs, en))
    controller.selectAudio(1)
    controller.selectSubtitle(SubtitleChoice.Embedded(1))
    controller.onPlayerReady()
    controller.onPlaying()
    controller.onPlayerPosition(600.0)
    controller.onMediaLost()
    runCurrent()
    assertEquals(2, api.starts)
    assertEquals(600.0, controller.state.value.target, 0.0)
    controller.onOnlineTracks(listOf(en, cs), 0, listOf(en, cs))
    assertEquals(0, controller.state.value.audioTrackIndex)
    assertEquals(SubtitleChoice.Embedded(0), controller.state.value.subtitle)
  }

  @Test
  fun `a forced subtitle stays forced in the playback that takes over`() = runTest {
    val controller = started()
    val full = cs
    val forced = cs.copy(forced = true)
    controller.onOnlineTracks(listOf(en, cs), 0, listOf(full, forced))
    assertEquals(SubtitleChoice.Embedded(1), controller.state.value.subtitle)
    controller.onPlayerReady()
    controller.onPlaying()
    controller.onPlayerPosition(600.0)

    controller.onMediaLost()
    runCurrent()
    controller.onOnlineTracks(listOf(en, cs), 0, listOf(full, forced))

    assertEquals(2, api.starts)
    assertEquals(SubtitleChoice.Embedded(1), controller.state.value.subtitle)
  }

  @Test
  fun `a full subtitle the next film does not have is filled in by an addon`() = runTest {
    val controller = PlaybackController(api, backgroundScope, { 0L }, ClientCapabilitiesDto())
    val offered = AddonSubtitleDto(subtitleId = "sid", lang = "cs", addonName = "Subs")
    controller.start(
      "online:s", "movie:tt1", "It", null, resume = false, subtitles = listOf(offered),
      audioPreference = "cs", subtitlePreference = "cs",
      trackChoice = TrackPreferences("en", "cs", subtitleOff = false, subtitleForced = false),
    )
    runCurrent()
    controller.onOnlineTracks(listOf(en), 0, listOf(cs.copy(forced = true)))

    assertEquals(SubtitleChoice.Addon("sid"), controller.state.value.subtitle)
  }

  @Test
  fun `forced lines picked by hand give way to full ones when the sound changes its language`() = runTest {
    val controller = started()
    controller.onOnlineTracks(listOf(cs), 0, listOf(cs, cs.copy(forced = true)))
    controller.selectSubtitle(SubtitleChoice.Embedded(1))
    controller.onMediaLost()
    runCurrent()
    controller.onOnlineTracks(listOf(en), 0, listOf(cs, cs.copy(forced = true)))
    assertEquals(SubtitleChoice.Embedded(0), controller.state.value.subtitle)
  }

  @Test
  fun `forced lines are not replaced by a full addon when the sound only spells its language differently`() = runTest {
    for (heard in listOf("en", null)) {
      val controller = PlaybackController(api, backgroundScope, { 0L }, ClientCapabilitiesDto())
      controller.start(
        "online:s", "movie:tt1", "It", null, resume = false, subtitles = listOf(AddonSubtitleDto("sid", "cs")),
        audioPreference = "en", subtitlePreference = "cs",
        trackChoice = TrackPreferences(heard, "cs", subtitleOff = false, subtitleForced = true),
      )
      runCurrent()
      controller.onOnlineTracks(listOf(en.copy(language = "en-US")), 0, emptyList())
      assertEquals(SubtitleChoice.Off, controller.state.value.subtitle)
    }
  }

  @Test
  fun `subtitles turned off stay off in the playback that takes over`() = runTest {
    val controller = started()
    controller.onOnlineTracks(listOf(en), 0, listOf(cs))
    assertEquals(SubtitleChoice.Embedded(0), controller.state.value.subtitle)
    controller.selectSubtitle(SubtitleChoice.Off)
    controller.onMediaLost()
    runCurrent()
    controller.onOnlineTracks(listOf(en), 0, listOf(cs))
    assertEquals(SubtitleChoice.Off, controller.state.value.subtitle)
  }

  @Test
  fun `an addon fills in only the language the film has no subtitles in`() = runTest {
    val controller = started(listOf(AddonSubtitleDto("a1", "cs")))
    assertEquals("nothing is picked before the film names its own", SubtitleChoice.Off, controller.state.value.subtitle)
    controller.onOnlineTracks(listOf(en), 0, listOf(en))
    assertEquals(SubtitleChoice.Addon("a1"), controller.state.value.subtitle)
  }

  @Test
  fun `a start the service refused says why`() = runTest {
    api.refusal = ApiError(ApiFailure.Generic, status = 409, messageKey = "err.onlineNotEntitled")
    assertEquals(PlaybackError.Online("err.onlineNotEntitled"), started().state.value.error)
  }

  private fun answer(status: Int, key: String?) = HttpDataSource.InvalidResponseCodeException(
    status, null, null, emptyMap(), DataSpec(Uri.parse("http://nas/l1")), key?.let { """{"error":"x","messageKey":"$it"}""" }.orEmpty().toByteArray(),
  )
  private fun failure(cause: Throwable, code: Int) = ExoPlaybackException.createForSource(IOException(cause), code)
  private val licence = PlaybackException.ERROR_CODE_DRM_LICENSE_ACQUISITION_FAILED

  @Test
  fun `a refused licence is final, one that did not arrive is asked for once more`() = runTest {
    val controller = started()
    assertTrue(controller.onOnlineError(failure(answer(409, "err.onlineLicenseRefused"), licence), emptyMap()))
    runCurrent()
    assertEquals(PlaybackError.Online("err.onlineLicenseRefused"), controller.state.value.error)
    assertEquals(1, api.starts)

    val other = started()
    val before = api.starts
    assertTrue(other.onOnlineError(failure(answer(502, "err.onlineUnavailable"), licence), emptyMap()))
    runCurrent()
    assertEquals(before + 1, api.starts)
    assertNull(other.state.value.error)
    assertTrue(other.onOnlineError(failure(answer(502, "err.onlineUnavailable"), licence), emptyMap()))
    runCurrent()
    assertEquals(before + 1, api.starts)
    assertEquals(PlaybackError.Network, other.state.value.error)
  }

  @Test
  fun `an account that may not play the film is told so instead of a lost connection`() = runTest {
    val controller = started()
    assertTrue(controller.onOnlineError(failure(answer(403, "err.notAllowed"), PlaybackException.ERROR_CODE_IO_BAD_HTTP_STATUS), emptyMap()))
    runCurrent()
    assertEquals(PlaybackError.Online("err.notAllowed"), controller.state.value.error)
    assertEquals(1, api.starts)
  }

  @Test
  fun `a protection that fails by itself is not tried again, lost pieces follow the common rules`() = runTest {
    val controller = started()
    assertFalse(controller.onOnlineError(failure(answer(404, null), PlaybackException.ERROR_CODE_IO_BAD_HTTP_STATUS), emptyMap()))
    assertTrue(controller.onOnlineError(failure(IOException(), PlaybackException.ERROR_CODE_DRM_PROVISIONING_FAILED), emptyMap()))
    runCurrent()
    assertEquals(PlaybackError.Decoder, controller.state.value.error)
    assertEquals(1, api.starts)
  }

  @Test
  fun `the player does not ask again after a refusal`() {
    fun delay(error: IOException) = RefusalsAreFinal.getRetryDelayMsFor(
      LoadErrorHandlingPolicy.LoadErrorInfo(LoadEventInfo(1, DataSpec(Uri.EMPTY), 0), MediaLoadData(C.DATA_TYPE_DRM), error, 1),
    )
    assertEquals(C.TIME_UNSET, delay(answer(409, "err.onlineLicenseRefused")))
    assertNotEquals(C.TIME_UNSET, delay(answer(502, null)))
  }

  @Test
  fun `subtitles asked for by a phone or kept from the source before are shown`() = runTest {
    val controller = PlaybackController(api, backgroundScope, { 0L }, ClientCapabilitiesDto())
    controller.start("online:s", "movie:tt1", "It", null, resume = false, audioPreference = "cs", subtitlePreference = "cs", trackChoice = TrackPreferences(audio = null, subtitle = "en", subtitleOff = false))
    runCurrent()
    controller.onOnlineTracks(listOf(cs), 0, listOf(cs, en))
    assertEquals(SubtitleChoice.Embedded(1), controller.state.value.subtitle)
  }

  @Test
  fun `a licence is asked for from the server alone, and not after a redirect`() {
    val server = okhttp3.mockwebserver.MockWebServer()
    server.enqueue(okhttp3.mockwebserver.MockResponse().setResponseCode(302).setHeader("Location", "https://licence.example/"))
    server.start()
    val http = onlyServerOf(okhttp3.OkHttpClient(), server.url("/l").toString())
    fun ask(url: String) = http.newCall(okhttp3.Request.Builder().url(url).build()).execute().use { it.code }
    assertEquals(302, ask(server.url("/l").toString()))
    org.junit.Assert.assertThrows(java.io.IOException::class.java) { ask("https://licence.example/") }
    server.shutdown()
  }
}
