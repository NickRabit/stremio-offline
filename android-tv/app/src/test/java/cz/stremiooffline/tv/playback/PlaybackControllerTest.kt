package cz.stremiooffline.tv.playback

import cz.stremiooffline.tv.data.ClientCapabilitiesDto
import cz.stremiooffline.tv.data.CopyDto
import cz.stremiooffline.tv.data.AddonSubtitleDto
import cz.stremiooffline.tv.data.PlaybackChapterDto
import cz.stremiooffline.tv.data.PlaybackDescriptorDto
import cz.stremiooffline.tv.data.PlaybackFactsDto
import cz.stremiooffline.tv.data.PlaybackStatusDto
import cz.stremiooffline.tv.data.PlayingTracks
import cz.stremiooffline.tv.data.ProgressDto
import cz.stremiooffline.tv.data.RemoteItemContext
import cz.stremiooffline.tv.data.RemoteLibraryApi
import cz.stremiooffline.tv.data.RemotePlaybackReport
import cz.stremiooffline.tv.data.SidecarSeekDto
import cz.stremiooffline.tv.data.TrackChange
import cz.stremiooffline.tv.data.ApiError
import cz.stremiooffline.tv.data.ApiFailure
import cz.stremiooffline.tv.diagnostics.AppLog
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlin.coroutines.resume
import kotlin.coroutines.suspendCoroutine
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PlaybackControllerTest {

  private val capabilities = ClientCapabilitiesDto(
    h264 = true,
    containers = listOf("mp4", "mkv", "webm", "ts"),
    audioDecode = listOf("ac3"),
  )

  private val remoteItem = RemoteItemContext(
    libraryId = "rlibA",
    itemId = "iA",
    mediaSourceId = "ms1",
    progressKey = "remote:rlibA:iA",
  )

  private fun startRemote(controller: PlaybackController) {
    controller.start(
      sourceId = "src",
      key = remoteItem.progressKey,
      title = "It",
      path = null,
      resume = false,
      remoteItem = remoteItem,
    )
  }

  private open class FakeApi(private val now: () -> Long = { 0L }) : PlaybackApi, RemoteLibraryApi {
    val started = mutableListOf<Triple<String, ClientCapabilitiesDto, Double>>()
    val seeks = mutableListOf<Double>()
    val sidecarSeeks = mutableListOf<Triple<String, Double, Long>>()
    val escalates = mutableListOf<Double>()
    val pings = mutableListOf<String>()
    val pingPaused = mutableListOf<Boolean?>()
    val deleted = mutableListOf<String>()
    val saved = mutableListOf<Pair<String, Double>>()
    /** The stable handle every save carried, in the order the saves arrived. */
    val savedStableKeys = mutableListOf<String?>()
    /** Whether each save was the last report of its playback, in arrival order. */
    val savedFinals = mutableListOf<Boolean>()
    val statusCalls = mutableListOf<String>()
    val playbackReports = mutableListOf<Triple<String, String, RemotePlaybackReport>>()
    val playbackReportTimes = mutableListOf<Long>()
    var status: PlaybackStatusDto? = null
    /** Every mutating call in the order it arrived, so a stop's save-then-delete is visible. */
    val calls = mutableListOf<String>()

    var stored: ProgressDto? = null
    var failSave = false
    var failStart = false
    var seekFailure: Throwable? = null
    var seekAnswer: PlaybackDescriptorDto? = null
    var sidecarSeekAnswer: SidecarSeekDto? = null
    var sidecarSeekGate: CompletableDeferred<Unit>? = null
    var sidecarSeekFailures = 0
    /** Thrown by every sidecar seek while set, as a server that refuses or lacks the route does. */
    var sidecarSeekRefusal: Throwable? = null
    var seekGate: CompletableDeferred<Unit>? = null
    var trackFailure: Throwable? = null
    var seekDelayMs = 0L
    var trackDelayMs = 0L
    var startDelayMs = 0L
    var descriptor = PlaybackDescriptorDto(id = "p1", mode = "direct", url = "direct.mp4", offset = 0.0, duration = 1_000.0)

    val subtitleIds = mutableListOf<List<String>>()
    val addonLanguages = mutableListOf<List<String>>()
    /** What each start named on the wire, in the order the starts arrived. */
    val languages = mutableListOf<StartLanguages>()

    override suspend fun startPlayback(
      sourceId: String,
      capabilities: ClientCapabilitiesDto,
      time: Double,
      subtitleIds: List<String>,
      audioLanguage: String?,
      subtitleLanguage: String?,
      subtitleOff: Boolean,
      subtitleForced: Boolean?,
      quality: Int?,
      addonSubtitleLanguages: List<String>,
    ): PlaybackDescriptorDto {
      calls += "start"
      started += Triple(sourceId, capabilities, time)
      this.subtitleIds += subtitleIds
      this.addonLanguages += addonSubtitleLanguages
      this.languages += StartLanguages(audioLanguage, subtitleLanguage, subtitleOff, subtitleForced)
      if (startDelayMs > 0) delay(startDelayMs)
      if (failStart) throw IllegalStateException("the server said no")
      startFailure?.let { throw it }
      return descriptor
    }

    val tracks = mutableListOf<TrackChange>()
    var trackAnswer: PlaybackDescriptorDto? = null

    override suspend fun trackPlayback(id: String, change: TrackChange): PlaybackDescriptorDto {
      tracks += change
      if (trackDelayMs > 0) delay(trackDelayMs)
      trackFailure?.let { throw it }
      return trackAnswer ?: descriptor
    }

    val understood = mutableListOf<Triple<String, Int, Boolean>>()
    var understoodFailure: Throwable? = null
    var understoodGate: CompletableDeferred<Unit>? = null

    override suspend fun understoodSound(id: String, audioTrack: Int, understood: Boolean) {
      this.understood += Triple(id, audioTrack, understood)
      understoodGate?.await()
      understoodFailure?.let { throw it }
    }

    override suspend fun seekPlayback(id: String, time: Double): PlaybackDescriptorDto {
      seeks += time
      if (seekDelayMs > 0) delay(seekDelayMs)
      seekGate?.await()
      seekFailure?.let { throw it }
      return seekAnswer ?: descriptor.copy(mode = "remux", url = "playlist-$time.m3u8", offset = time, playlist = true, copy = CopyDto(video = true, audio = true))
    }

    override suspend fun seekSidecar(id: String, position: Double, seekId: Long): SidecarSeekDto {
      sidecarSeeks += Triple(id, position, seekId)
      sidecarSeekRefusal?.let { throw it }
      if (sidecarSeekFailures > 0) {
        sidecarSeekFailures -= 1
        throw IllegalStateException("sidecar answer lost")
      }
      sidecarSeekGate?.await()
      return sidecarSeekAnswer ?: SidecarSeekDto(sidecarUrl = "sidecar-$seekId.vtt", seekId = seekId)
    }

    val escalatedWith = mutableListOf<PlayingTracks?>()
    val escalatedCopies = mutableListOf<Boolean>()
    var startFailure: Throwable? = null
    var escalateFailure: Throwable? = null
    var repackFailure: Throwable? = null
    var escalateGate: CompletableDeferred<Unit>? = null

    override suspend fun escalatePlayback(id: String, time: Double, playing: PlayingTracks?, copy: Boolean): PlaybackDescriptorDto {
      escalates += time
      escalatedWith += playing
      escalatedCopies += copy
      escalateGate?.await()
      escalateFailure?.let { throw it }
      if (copy) repackFailure?.let { throw it }
      // The server never copies this session again once it is escalated.
      return descriptor.copy(
        mode = "transcode",
        url = "transcode.m3u8",
        offset = time,
        playlist = true,
        copy = CopyDto(video = false, audio = false),
      )
    }

    override suspend fun pingPlayback(id: String, paused: Boolean?) {
      pings += id
      pingPaused += paused
      pingFailure?.let { throw it }
    }

    override suspend fun playbackStatus(id: String): PlaybackStatusDto? {
      statusCalls += id
      statusFailure?.let { throw it }
      return status
    }

    var pingFailure: Throwable? = null
    var statusFailure: Throwable? = null

    /** Holds every delete until it completes, the way a slow server would. */
    var deleteGate: kotlinx.coroutines.CompletableDeferred<Unit>? = null

    override suspend fun deletePlayback(id: String) {
      calls += "delete"
      deleted += id
      deleteGate?.await()
    }

    override suspend fun reportRemotePlayback(libraryId: String, itemId: String, report: RemotePlaybackReport) {
      playbackReports += Triple(libraryId, itemId, report)
      playbackReportTimes += now()
    }

    override suspend fun progress(key: String): ProgressDto? = stored

    override suspend fun saveProgress(
      key: String,
      position: Double,
      duration: Double,
      title: String,
      path: String?,
      poster: String?,
      addonKey: String?,
      remote: RemoteItemContext?,
      stableKey: String?,
      final: Boolean,
      shuffle: Boolean,
    ) {
      if (failSave) throw IllegalStateException("the server said no")
      calls += "save"
      saved += key to position
      savedStableKeys += stableKey
      savedFinals += final
    }
  }

  @Test
  fun `a disconnected receiver is left out of the next session`() = runTest {
    val api = FakeApi()
    val receiver = capabilities.copy(audioPassthrough = listOf("eac3"))
    val controller = PlaybackController(api, backgroundScope, { 0L }, receiver)
    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.updateCapabilities(capabilities, capabilities)
    controller.retry()
    runCurrent()
    assertEquals(listOf(receiver, capabilities), api.started.map { it.second })
  }

  @Test
  fun `start sends the capabilities and the stored resume time`() = runTest {
    val api = FakeApi()
    api.stored = ProgressDto(position = 120.0, duration = 1_000.0)
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)

    controller.start("src", "file:Films/It.mkv", "It", "Films/It.mkv", resume = true)
    runCurrent()

    assertEquals(1, api.started.size)
    assertEquals("src", api.started[0].first)
    assertEquals(capabilities, api.started[0].second)
    assertEquals(120.0, api.started[0].third, 0.001)
  }

  @Test
  fun `a place kept from a longer version starts a shorter one from its beginning`() = runTest {
    val api = FakeApi()
    api.stored = ProgressDto(position = 1_800.0, duration = 3_600.0)
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)

    controller.start("src", "movie:tt12345", "It", path = null, resume = true)
    runCurrent()

    assertEquals(1_800.0, api.started[0].third, 0.001)
    assertEquals(0.0, controller.state.value.target, 0.001)
    assertEquals(0.0, controller.position, 0.001)
  }

  @Test
  fun `the descriptor chapters and playing facts reach the screen state`() = runTest {
    val api = FakeApi()
    val chapters = listOf(PlaybackChapterDto(0.0, 300.0, "Opening"))
    val playing = PlaybackFactsDto(resolution = 2160, hdr = "hdr10")
    api.descriptor = api.descriptor.copy(chapters = chapters, playing = playing)
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)

    controller.start("src", "movie:tt12345", "It", path = null, resume = false)
    runCurrent()

    assertEquals(chapters, controller.state.value.chapters)
    assertEquals(playing, controller.state.value.playing)
  }

  @Test
  fun `a stored position is not overwritten before the player reports one`() = runTest {
    val api = FakeApi()
    api.stored = ProgressDto(position = 120.0, duration = 1_000.0)
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)

    controller.start("src", "file:Films/It.mkv", "It", "Films/It.mkv", resume = true)
    runCurrent()
    controller.onPlaying()
    advanceTimeBy(10_001)
    runCurrent()

    assertTrue(api.saved.isEmpty())
  }

  @Test
  fun `the ping carries whether the player is paused`() = runTest {
    val api = FakeApi()
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)

    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    advanceTimeBy(30_001)
    runCurrent()
    assertEquals(listOf(true), api.pingPaused)

    controller.onPlaying()
    advanceTimeBy(30_000)
    runCurrent()
    assertEquals(listOf(true, false), api.pingPaused)
  }

  @Test
  fun `pings at thirty and sixty seconds while paused`() = runTest {
    val api = FakeApi()
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)

    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    advanceTimeBy(30_001)
    runCurrent()
    assertEquals(1, api.pings.size)
    advanceTimeBy(30_000)
    runCurrent()
    assertEquals(2, api.pings.size)
  }

  @Test
  fun `progress is saved at ten seconds and on pause`() = runTest {
    val api = FakeApi()
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)

    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.onPlayerReady()
    controller.onPlayerPosition(10.0)
    controller.onPlaying()
    advanceTimeBy(10_001)
    runCurrent()
    assertEquals(1, api.saved.size)
    assertEquals(10.0, api.saved[0].second, 0.001)

    controller.onPaused()
    runCurrent()
    assertEquals(2, api.saved.size)
  }

  @Test
  fun `an hls seek is debounced and the offset becomes the position`() = runTest {
    val api = FakeApi()
    api.descriptor = PlaybackDescriptorDto(
      id = "p1", mode = "remux", url = "start.m3u8", offset = 0.0, duration = 1_000.0,
      playlist = true, copy = CopyDto(video = true, audio = true),
    )
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)

    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.seekTo(100.0)
    controller.seekTo(105.0)
    controller.seekTo(110.0)
    advanceTimeBy(601)
    runCurrent()

    assertEquals(listOf(110.0), api.seeks)
    controller.onPlayerPosition(5.0)
    assertEquals(115.0, controller.position, 0.001)
  }

  @Test
  fun `an unanswered hls seek is shown at its target without moving the real position`() = runTest {
    val api = FakeApi()
    api.descriptor = PlaybackDescriptorDto(
      id = "p1", mode = "remux", url = "old.m3u8", offset = 0.0, duration = 1_000.0,
      playlist = true, copy = CopyDto(video = true, audio = true),
    )
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.onPlayerPosition(100.0)

    val answer = CompletableDeferred<Unit>()
    api.seekGate = answer
    controller.seekTo(900.0)
    assertEquals(900.0, controller.shownPosition, 0.001)
    assertEquals(100.0, controller.position, 0.001)

    advanceTimeBy(PlaybackController.SEEK_DEBOUNCE_MS + 1)
    runCurrent()
    assertEquals(listOf(900.0), api.seeks)
    assertEquals(900.0, controller.shownPosition, 0.001)
    assertEquals(100.0, controller.position, 0.001)

    answer.complete(Unit)
    runCurrent()
    assertEquals(900.0, controller.shownPosition, 0.001)
    assertEquals(900.0, controller.position, 0.001)
  }

  @Test
  fun `the old player position does not move an unanswered seek target`() = runTest {
    val api = FakeApi()
    api.descriptor = PlaybackDescriptorDto(
      id = "p1", mode = "remux", url = "old.m3u8", offset = 0.0, duration = 1_000.0,
      playlist = true, copy = CopyDto(video = true, audio = true),
    )
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.onPlayerPosition(100.0)
    controller.seekTo(900.0)

    controller.onPlayerPosition(100.0)

    assertEquals(900.0, controller.shownPosition, 0.001)
    assertEquals(100.0, controller.position, 0.001)
  }

  @Test
  fun `kept and failed hls seeks return the shown position to the playing position`() = runTest {
    val api = FakeApi()
    api.descriptor = PlaybackDescriptorDto(
      id = "p1", mode = "remux", url = "old.m3u8", offset = 0.0, duration = 1_000.0,
      playlist = true, copy = CopyDto(video = true, audio = true),
    )
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.onPlayerPosition(100.0)

    api.seekAnswer = api.descriptor.copy(seekRestored = true)
    controller.seekTo(900.0)
    advanceTimeBy(PlaybackController.SEEK_DEBOUNCE_MS + 1)
    runCurrent()
    assertEquals(100.0, controller.shownPosition, 0.001)
    assertEquals(100.0, controller.position, 0.001)

    api.seekAnswer = null
    api.seekFailure = ApiError(ApiFailure.Generic)
    controller.seekTo(800.0)
    advanceTimeBy(PlaybackController.SEEK_DEBOUNCE_MS + 1)
    runCurrent()
    assertEquals(100.0, controller.shownPosition, 0.001)
    assertEquals(100.0, controller.position, 0.001)
  }

  @Test
  fun `a replaced hls seek cannot drop the newer target`() = runTest {
    val api = object : FakeApi() {
      private val answers = mutableListOf<kotlin.coroutines.Continuation<PlaybackDescriptorDto>>()

      override suspend fun seekPlayback(id: String, time: Double): PlaybackDescriptorDto {
        seeks += time
        return suspendCoroutine { answers += it }
      }

      fun answer(index: Int, descriptor: PlaybackDescriptorDto) {
        answers[index].resume(descriptor)
      }
    }
    api.descriptor = PlaybackDescriptorDto(
      id = "p1", mode = "remux", url = "old.m3u8", offset = 0.0, duration = 1_000.0,
      playlist = true, copy = CopyDto(video = true, audio = true),
    )
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.onPlayerPosition(100.0)

    controller.seekTo(500.0)
    advanceTimeBy(PlaybackController.SEEK_DEBOUNCE_MS + 1)
    runCurrent()
    controller.seekTo(700.0)
    api.answer(0, api.descriptor.copy(offset = 500.0, url = "playlist-500.m3u8"))
    runCurrent()

    assertEquals(700.0, controller.shownPosition, 0.001)
    assertEquals(100.0, controller.position, 0.001)
  }

  /** A converted stream whose seeks the test answers one by one. */
  private class SlowSeeks : FakeApi() {
    val gates = mutableListOf<CompletableDeferred<PlaybackDescriptorDto>>()

    init {
      descriptor = PlaybackDescriptorDto(id = "p1", mode = "transcode", url = "old.m3u8", offset = 0.0, duration = 1_000.0, playlist = true)
    }

    override suspend fun seekPlayback(id: String, time: Double): PlaybackDescriptorDto {
      seeks += time
      return CompletableDeferred<PlaybackDescriptorDto>().also { gates += it }.await()
    }

    fun answer(index: Int) = gates[index].complete(descriptor.copy(offset = seeks[index], url = "at-${seeks[index]}.m3u8"))
  }

  private fun TestScope.converted(api: FakeApi) = PlaybackController(api, backgroundScope, { 0L }, capabilities).also {
    it.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    playing(it, 100.0)
  }

  private fun TestScope.seek(controller: PlaybackController, target: Double) {
    controller.seekTo(target)
    advanceTimeBy(PlaybackController.SEEK_DEBOUNCE_MS + 1)
    runCurrent()
  }

  @Test
  fun `seeks made while the server prepares one wait, and only the last is sent`() = runTest {
    val api = SlowSeeks()
    val controller = converted(api)
    seek(controller, 200.0)
    seek(controller, 300.0)
    seek(controller, 400.0)
    assertEquals(listOf(200.0), api.seeks)
    assertEquals(400.0, controller.shownPosition, 0.001)

    api.answer(0)
    runCurrent()
    assertEquals(listOf(200.0, 400.0), api.seeks)
    assertEquals("old.m3u8", controller.state.value.url)
    api.answer(1)
    runCurrent()
    assertEquals("at-400.0.m3u8", controller.state.value.url)
    assertFalse(controller.movingOnServer)
  }

  @Test
  fun `the old stream running out during a seek does not end the play`() = runTest {
    val api = SlowSeeks()
    val controller = converted(api)
    seek(controller, 200.0)
    seek(controller, 400.0)
    var ended = 0
    controller.onEnded { ended++ }
    controller.onMediaLost()
    runCurrent()
    assertEquals(0, ended)
    assertEquals(1, api.started.size)

    api.answer(0)
    runCurrent()
    api.answer(1)
    runCurrent()
    assertEquals("at-400.0.m3u8", controller.state.value.url)
    assertEquals(0, ended)

    // At its own end the play still ends.
    controller.onEnded { ended++ }
    runCurrent()
    assertEquals(1, ended)
  }

  @Test
  fun `a refused seek whose old stream ran out meanwhile is asked for once more`() = runTest {
    val api = SlowSeeks()
    val controller = converted(api)
    seek(controller, 400.0)
    controller.onEnded { error("the play has not ended") }
    api.gates[0].completeExceptionally(ApiError(ApiFailure.Generic))
    runCurrent()
    assertEquals(listOf(400.0, 400.0), api.seeks)
    api.answer(1)
    runCurrent()
    assertEquals("at-400.0.m3u8", controller.state.value.url)
    assertNull(controller.state.value.error)
  }

  @Test
  fun `a refused seek that comes back to an earlier place stands at that place`() = runTest {
    val api = SlowSeeks()
    val controller = converted(api)
    seek(controller, 200.0)
    seek(controller, 400.0)
    api.answer(0)
    runCurrent()
    // The server had moved to the first place already, and that is the stream it kept.
    api.gates[1].complete(api.descriptor.copy(offset = 200.0, url = "at-200.0.m3u8", seekRestored = true))
    runCurrent()
    assertEquals("at-200.0.m3u8", controller.state.value.url)
    assertEquals(200.0, controller.position, 0.001)
    assertEquals(200.0, controller.state.value.target!!, 0.001)
    assertEquals(1, controller.state.value.seekKept)
  }

  @Test
  fun `a seek outlives a subtitle change that leaves the stream as it is`() = runTest {
    val api = SlowSeeks()
    api.descriptor = api.descriptor.copy(sidecarUrl = "subtitles.vtt")
    api.trackAnswer = api.descriptor.copy(sidecarUrl = null)
    val controller = converted(api)
    seek(controller, 400.0)
    controller.selectSubtitle(SubtitleChoice.Off)
    runCurrent()
    assertEquals(400.0, controller.shownPosition, 0.001)
    advanceTimeBy(PlaybackController.SEEK_DEBOUNCE_MS + 1)
    runCurrent()
    assertEquals(listOf(400.0, 400.0), api.seeks)
    api.answer(1)
    runCurrent()
    assertEquals("at-400.0.m3u8", controller.state.value.url)
  }

  @Test
  fun `a seek outlives a track change the server refuses`() = runTest {
    val api = SlowSeeks()
    api.trackFailure = ApiError(ApiFailure.Generic)
    val controller = converted(api)
    seek(controller, 400.0)
    controller.selectQuality(720)
    runCurrent()
    advanceTimeBy(PlaybackController.SEEK_DEBOUNCE_MS + 1)
    runCurrent()
    assertEquals(listOf(400.0, 400.0), api.seeks)
    assertEquals(400.0, controller.shownPosition, 0.001)
  }

  @Test
  fun `the end of a stream a seek has replaced does not end the play`() = runTest {
    val gate = CompletableDeferred<Unit>()
    val api = object : FakeApi() {
      override suspend fun playbackStatus(id: String): PlaybackStatusDto? { gate.await(); return null }
    }
    val controller = convertedAt1000(api)
    controller.onEnded { error("the play has not ended") }
    seek(controller, 300.0)
    assertEquals(300.0, controller.position, 0.001)
    gate.complete(Unit)
    runCurrent()
  }

  @Test
  fun `the end of a replaced stream is not kept for a later change either`() = runTest {
    val gate = CompletableDeferred<Unit>()
    val api = object : FakeApi() {
      override suspend fun playbackStatus(id: String): PlaybackStatusDto? { gate.await(); return null }
    }
    val controller = convertedAt1000(api)
    controller.onEnded { error("the play has not ended") }
    api.seekAnswer = api.descriptor.copy(url = "at-300.m3u8", offset = 300.0, sidecarUrl = "subtitles.vtt")
    seek(controller, 300.0)
    api.trackDelayMs = 1_000
    api.trackAnswer = api.seekAnswer!!.copy(sidecarUrl = null)
    controller.selectSubtitle(SubtitleChoice.Off)
    runCurrent()
    assertTrue(controller.movingOnServer)
    gate.complete(Unit)
    runCurrent()
    advanceTimeBy(1_001L)
    runCurrent()
    assertEquals(SubtitleChoice.Off, controller.state.value.subtitle)
  }

  @Test
  fun `a subtitle change answered from an earlier seek still goes to the last one`() = runTest {
    val api = SlowSeeks()
    api.descriptor = api.descriptor.copy(sidecarUrl = "subtitles.vtt")
    val controller = converted(api)
    seek(controller, 400.0)
    controller.seekTo(100.0)
    // The first seek has landed on the server, and the subtitle change leaves it there.
    api.trackAnswer = api.descriptor.copy(url = "at-400.0.m3u8", offset = 400.0, sidecarUrl = null)
    controller.selectSubtitle(SubtitleChoice.Off)
    runCurrent()
    advanceTimeBy(PlaybackController.SEEK_DEBOUNCE_MS + 1)
    runCurrent()
    assertEquals(listOf(400.0, 100.0), api.seeks)
    api.answer(1)
    runCurrent()
    assertEquals("at-100.0.m3u8", controller.state.value.url)
    assertEquals(100.0, controller.position, 0.001)
  }

  @Test
  fun `a seek made before a chosen source is even asked for lands in that source`() = runTest {
    val api = FakeApi()
    val controller = convertedAt1000(api)
    val seeks = controller.seekCount
    seek(controller, 2_000.0)
    api.descriptor = api.descriptor.copy(id = "p2", url = "other.m3u8")
    controller.start("other", "file:a", "A", null, resume = false, at = 1_012.0, keepRunning = true, seeksBefore = seeks)
    advanceTimeBy(1_000)
    runCurrent()
    assertEquals("p2", controller.state.value.sessionId)
    assertEquals(listOf(2_000.0, 2_000.0), api.seeks)
  }

  @Test
  fun `a direct film that ends while a track change fails still ends`() = runTest {
    val api = FakeApi()
    api.trackDelayMs = 1_000
    api.trackFailure = ApiError(ApiFailure.Generic)
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.onPlayerPosition(990.0)
    controller.selectQuality(720)
    runCurrent()
    var ended = 0
    controller.onEnded { ended++ }
    assertEquals(0, ended)
    advanceTimeBy(1_001L)
    runCurrent()
    assertEquals(1, ended)
  }

  @Test
  fun `a seek made while another source starts lands in that source`() = runTest {
    val api = FakeApi()
    val controller = convertedAt1000(api)
    api.startDelayMs = 3_000
    controller.switchSource("other")
    runCurrent()
    seek(controller, 2_000.0)
    api.descriptor = api.descriptor.copy(id = "p2", url = "other.m3u8")
    advanceTimeBy(4_000)
    runCurrent()
    assertEquals("p2", controller.state.value.sessionId)
    assertEquals(2_000.0, controller.shownPosition, 0.001)
    assertEquals(2_000.0, api.seeks.last(), 0.001)
    assertEquals(2, api.seeks.size)
  }

  @Test
  fun `a track changed during a seek starts at its target, and a later seek waits for the track`() = runTest {
    val api = SlowSeeks()
    api.trackDelayMs = 5_000
    val controller = converted(api)
    seek(controller, 400.0)
    controller.selectQuality(720)
    runCurrent()
    assertEquals(400.0, api.tracks.single().time, 0.001)
    assertTrue(controller.movingOnServer)
    controller.onEnded { error("the play has not ended") }

    seek(controller, 600.0)
    assertEquals(listOf(400.0), api.seeks)
    advanceTimeBy(5_000)
    runCurrent()
    assertEquals(listOf(400.0, 600.0), api.seeks)
    assertEquals(600.0, controller.shownPosition, 0.001)
    api.answer(1)
    runCurrent()
    assertEquals("at-600.0.m3u8", controller.state.value.url)
  }

  @Test
  fun `a direct seek never hits the server`() = runTest {
    val api = FakeApi()
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)

    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.onPlayerPosition(20.0)
    controller.seekTo(50.0)
    advanceTimeBy(1_001)
    runCurrent()

    assertTrue(api.seeks.isEmpty())
    assertEquals(50.0, controller.position, 0.001)
    assertEquals(controller.position, controller.shownPosition, 0.001)
  }

  @Test
  fun `a direct subtitle seek beyond coverage adopts the new sidecar before polling it`() = runTest {
    val api = FakeApi()
    api.descriptor = PlaybackDescriptorDto(
      id = "p1", mode = "direct", url = "direct.mp4", offset = 0.0, duration = 600.0,
      subtitleTrack = 0, sidecarUrl = "sidecar-old.vtt",
      subtitleTracks = trackList("""[{"index":0,"language":"en","codec":"mov_text"}]"""),
    )
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.onSidecarCoverage(100.0, complete = false)
    val revision = controller.state.value.sidecarRevision

    controller.seekTo(200.0)
    advanceTimeBy(PlaybackController.SEEK_DEBOUNCE_MS + 1)
    runCurrent()

    assertEquals(listOf(Triple("p1", 200.0, 1L)), api.sidecarSeeks)
    assertEquals("sidecar-1.vtt", controller.state.value.sidecarUrl)
    assertTrue(controller.state.value.sidecarRevision > revision)
    assertTrue(api.seeks.isEmpty())
  }

  @Test
  fun `a direct subtitle seek inside known coverage sends nothing`() = runTest {
    val api = FakeApi()
    api.descriptor = PlaybackDescriptorDto(
      id = "p1", mode = "direct", url = "direct.mp4", offset = 0.0, duration = 600.0,
      subtitleTrack = 0, sidecarUrl = "sidecar.vtt",
      subtitleTracks = trackList("""[{"index":0,"language":"en","codec":"mov_text"}]"""),
    )
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.onSidecarCoverage(300.0, complete = false)

    controller.seekTo(250.0)
    advanceTimeBy(PlaybackController.SEEK_DEBOUNCE_MS + 1)
    runCurrent()

    assertTrue(api.sidecarSeeks.isEmpty())
    assertEquals("sidecar.vtt", controller.state.value.sidecarUrl)
  }

  @Test
  fun `a subtitle track change wins over a pending direct sidecar seek`() = runTest {
    val api = FakeApi()
    api.descriptor = PlaybackDescriptorDto(
      id = "p1", mode = "direct", url = "direct.mp4", offset = 0.0, duration = 600.0,
      subtitleTrack = 1, sidecarUrl = "sidecar-old.vtt",
      subtitleTracks = trackList(
        """[{"index":0,"language":"en","codec":"mov_text"},
            {"index":1,"language":"cs","codec":"mov_text"}]""",
      ),
    )
    api.trackAnswer = api.descriptor.copy(subtitleTrack = 0, sidecarUrl = "sidecar-track.vtt")
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.onSidecarCoverage(100.0, complete = false)
    val gate = CompletableDeferred<Unit>()
    api.sidecarSeekGate = gate

    controller.seekTo(200.0)
    advanceTimeBy(PlaybackController.SEEK_DEBOUNCE_MS + 1)
    runCurrent()
    assertEquals(1, api.sidecarSeeks.size)

    controller.selectSubtitle(SubtitleChoice.Embedded(0))
    runCurrent()
    gate.complete(Unit)
    runCurrent()

    assertEquals(1, api.tracks.size)
    assertEquals("sidecar-track.vtt", controller.state.value.sidecarUrl)
  }

  @Test
  fun `a seek back inside the old range still replaces a request that was already sent`() = runTest {
    val api = FakeApi()
    api.descriptor = PlaybackDescriptorDto(
      id = "p1", mode = "direct", url = "direct.mp4", offset = 0.0, duration = 600.0,
      subtitleTrack = 0, sidecarUrl = "sidecar-old.vtt",
      subtitleTracks = trackList("""[{"index":0,"language":"en","codec":"mov_text"}]"""),
    )
    val gate = CompletableDeferred<Unit>()
    api.sidecarSeekGate = gate
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.onSidecarCoverage(100.0, complete = false)

    controller.seekTo(200.0)
    advanceTimeBy(PlaybackController.SEEK_DEBOUNCE_MS + 1)
    runCurrent()
    assertTrue(controller.state.value.sidecarPending)

    controller.seekTo(50.0)
    advanceTimeBy(PlaybackController.SEEK_DEBOUNCE_MS + 1)
    runCurrent()
    assertEquals(listOf(200.0, 50.0), api.sidecarSeeks.map { it.second })

    gate.complete(Unit)
    runCurrent()
    assertEquals(false, controller.state.value.sidecarPending)
  }

  @Test
  fun `a same-url sidecar answer keeps the same revision`() = runTest {
    val api = FakeApi()
    api.descriptor = PlaybackDescriptorDto(
      id = "p1", mode = "direct", url = "direct.mp4", offset = 0.0, duration = 600.0,
      subtitleTrack = 0, sidecarUrl = "sidecar-old.vtt",
      subtitleTracks = trackList("""[{"index":0,"language":"en","codec":"mov_text"}]"""),
    )
    api.sidecarSeekAnswer = SidecarSeekDto(sidecarUrl = "sidecar-old.vtt", seekId = 1)
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.onSidecarCoverage(100.0, complete = false)
    val revision = controller.state.value.sidecarRevision

    controller.seekTo(200.0)
    advanceTimeBy(PlaybackController.SEEK_DEBOUNCE_MS + 1)
    runCurrent()

    assertEquals("sidecar-old.vtt", controller.state.value.sidecarUrl)
    assertEquals(revision, controller.state.value.sidecarRevision)
    assertEquals(false, controller.state.value.sidecarPending)
  }

  @Test
  fun `a seek during a quality change of a direct film follows it`() = runTest {
    val api = FakeApi()
    api.descriptor = PlaybackDescriptorDto(
      id = "p1", mode = "direct", url = "direct.mp4", offset = 0.0, duration = 600.0,
      subtitleTrack = 0, sidecarUrl = "sidecar-old.vtt",
      subtitleTracks = trackList("""[{"index":0,"language":"en","codec":"mov_text"}]"""),
    )
    api.trackAnswer = api.descriptor.copy(
      mode = "transcode", url = "quality.m3u8", offset = 100.0, playlist = true,
      quality = 720, sidecarUrl = "sidecar-quality.vtt",
    )
    api.trackDelayMs = 2_000
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.onSidecarCoverage(100.0, complete = false)

    controller.selectQuality(720)
    runCurrent()
    controller.seekTo(300.0)
    advanceTimeBy(PlaybackController.SEEK_DEBOUNCE_MS + 1)
    runCurrent()
    assertEquals(300.0, controller.shownPosition, 0.001)
    api.seekAnswer = api.trackAnswer!!.copy(url = "quality-300.m3u8", offset = 300.0)
    advanceTimeBy(1_600)
    runCurrent()

    assertEquals(1, api.tracks.size)
    assertEquals(listOf(300.0), api.seeks)
    assertEquals("quality-300.m3u8", controller.state.value.url)
    assertEquals(720, controller.state.value.quality)
  }

  @Test
  fun `a lost sidecar answer is retried with the same id and keeps polling held`() = runTest {
    val api = FakeApi()
    api.descriptor = PlaybackDescriptorDto(
      id = "p1", mode = "direct", url = "direct.mp4", offset = 0.0, duration = 600.0,
      subtitleTrack = 0, sidecarUrl = "sidecar-old.vtt",
      subtitleTracks = trackList("""[{"index":0,"language":"en","codec":"mov_text"}]"""),
    )
    api.sidecarSeekFailures = 2
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.onSidecarCoverage(100.0, complete = false)

    controller.seekTo(200.0)
    advanceTimeBy(PlaybackController.SEEK_DEBOUNCE_MS + 1)
    runCurrent()
    assertTrue(controller.state.value.sidecarPending)
    advanceTimeBy(1_001)
    runCurrent()
    advanceTimeBy(2_001)
    runCurrent()

    assertEquals(listOf(1L, 1L, 1L), api.sidecarSeeks.map { it.third })
    assertEquals(listOf(200.0, 200.0, 200.0), api.sidecarSeeks.map { it.second })
    assertEquals("sidecar-1.vtt", controller.state.value.sidecarUrl)
    assertEquals(false, controller.state.value.sidecarPending)
  }

  @Test
  fun `a server that refuses the sidecar seek lets the old track play on`() = runTest {
    val api = FakeApi()
    api.descriptor = PlaybackDescriptorDto(
      id = "p1", mode = "direct", url = "direct.mp4", offset = 0.0, duration = 600.0,
      subtitleTrack = 0, sidecarUrl = "sidecar-old.vtt",
      subtitleTracks = trackList("""[{"index":0,"language":"en","codec":"mov_text"}]"""),
    )
    // An older server without the route answers 404.
    api.sidecarSeekRefusal = ApiError(ApiFailure.NotFound, status = 404)
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.onSidecarCoverage(100.0, complete = false)
    val revisionBefore = controller.state.value.sidecarRevision

    controller.seekTo(200.0)
    advanceTimeBy(PlaybackController.SEEK_DEBOUNCE_MS + 1)
    runCurrent()
    advanceTimeBy(20_000)
    runCurrent()

    assertEquals(1, api.sidecarSeeks.size)
    assertEquals("sidecar-old.vtt", controller.state.value.sidecarUrl)
    assertEquals(false, controller.state.value.sidecarPending)
    // The cues were cleared while the move was pending: a new revision makes the screen read the
    // same track again, even if its poll had already finished.
    assertTrue(controller.state.value.sidecarRevision > revisionBefore)
  }

  @Test
  fun `too many requests on a sidecar seek is asked again`() = runTest {
    val api = FakeApi()
    api.descriptor = PlaybackDescriptorDto(
      id = "p1", mode = "direct", url = "direct.mp4", offset = 0.0, duration = 600.0,
      subtitleTrack = 0, sidecarUrl = "sidecar-old.vtt",
      subtitleTracks = trackList("""[{"index":0,"language":"en","codec":"mov_text"}]"""),
    )
    api.sidecarSeekRefusal = ApiError(ApiFailure.Generic, status = 429)
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.onSidecarCoverage(100.0, complete = false)

    controller.seekTo(200.0)
    advanceTimeBy(PlaybackController.SEEK_DEBOUNCE_MS + 1)
    runCurrent()
    api.sidecarSeekRefusal = null
    advanceTimeBy(1_001)
    runCurrent()

    assertEquals(2, api.sidecarSeeks.size)
    assertEquals("sidecar-1.vtt", controller.state.value.sidecarUrl)
    assertEquals(false, controller.state.value.sidecarPending)
  }

  @Test
  fun `a sidecar seek that stays unanswered leaves the old revision hidden`() = runTest {
    val api = FakeApi()
    api.descriptor = PlaybackDescriptorDto(
      id = "p1", mode = "direct", url = "direct.mp4", offset = 0.0, duration = 600.0,
      subtitleTrack = 0, sidecarUrl = "sidecar-old.vtt",
      subtitleTracks = trackList("""[{"index":0,"language":"en","codec":"mov_text"}]"""),
    )
    api.sidecarSeekFailures = 3
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.onSidecarCoverage(100.0, complete = false)

    controller.seekTo(200.0)
    advanceTimeBy(PlaybackController.SEEK_DEBOUNCE_MS + 1)
    runCurrent()
    advanceTimeBy(3_002)
    runCurrent()

    assertEquals(3, api.sidecarSeeks.size)
    assertEquals(1, api.sidecarSeeks.map { it.third }.distinct().size)
    assertEquals("sidecar-old.vtt", controller.state.value.sidecarUrl)
    assertTrue(controller.state.value.sidecarPending)
  }

  @Test
  fun `a failed track change clears the timeline target left by a direct seek`() = runTest {
    val api = FakeApi()
    api.descriptor = PlaybackDescriptorDto(
      id = "p1", mode = "direct", url = "direct.mp4", offset = 0.0, duration = 600.0,
      subtitleTrack = 1, sidecarUrl = "sidecar-old.vtt",
      subtitleTracks = trackList(
        """[{"index":0,"language":"en","codec":"mov_text"},
            {"index":1,"language":"cs","codec":"mov_text"}]""",
      ),
    )
    api.trackFailure = IllegalStateException("track failed")
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.onPlayerPosition(20.0)

    controller.seekTo(50.0)
    controller.onPlayerPosition(20.0)
    controller.selectSubtitle(SubtitleChoice.Embedded(0))
    runCurrent()

    assertEquals(20.0, controller.shownPosition, 0.001)
    assertEquals(20.0, controller.position, 0.001)
  }

  @Test
  fun `stop saves the position and then deletes the session`() = runTest {
    val api = FakeApi()
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)

    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.onPlayerReady()
    controller.onPlayerPosition(42.0)
    controller.stop()
    runCurrent()

    assertEquals(1, api.saved.size)
    assertEquals(42.0, api.saved[0].second, 0.001)
    assertEquals(listOf("p1"), api.deleted)
  }

  @Test
  fun `stop still deletes the session when the save fails`() = runTest {
    val api = FakeApi()
    api.failSave = true
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)

    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.onPlayerReady()
    controller.onPlayerPosition(42.0)
    controller.stop()
    runCurrent()

    assertEquals(listOf("p1"), api.deleted)
  }

  @Test
  fun `stop after a failed start still deletes the session`() = runTest {
    val api = FakeApi()
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)

    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    api.failStart = true
    controller.retry()
    runCurrent()
    controller.stop()
    runCurrent()

    assertEquals(listOf("p1"), api.deleted)
  }

  @Test
  fun `leaving while the start is in flight still deletes the session`() = runTest {
    val api = FakeApi()
    api.startDelayMs = 1_000
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)

    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.stop()
    runCurrent()
    advanceTimeBy(1_001)
    runCurrent()

    assertEquals(listOf("p1"), api.deleted)
  }

  @Test
  fun `escalate happens at most once`() = runTest {
    val api = FakeApi()
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)

    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.onPlayerPosition(30.0)
    controller.onDecoderError()
    runCurrent()
    controller.onDecoderError()
    runCurrent()

    assertEquals(1, api.escalates.size)
    assertEquals(PlaybackError.Decoder, controller.state.value.error)
  }

  /** A film the TV plays itself, with the second audio and subtitle track picked in the player. */
  private fun twoTracks() = PlaybackDescriptorDto(
    id = "p1", mode = "direct", url = "direct.mp4", offset = 0.0, duration = 1_000.0,
    audioTracks = trackList("""[{"index":0,"language":"en","codec":"ac3","channels":2},{"index":1,"language":"cs","codec":"ac3","channels":2}]"""),
    audioTrack = 0,
    subtitleTracks = trackList("""[{"index":0,"language":"en","codec":"subrip"},{"index":1,"language":"cs","codec":"subrip"}]"""),
  )

  private fun TestScope.pickedTracks(api: FakeApi): PlaybackController {
    api.descriptor = twoTracks()
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities.copy(subtitles = listOf("subrip")))
    controller.start("src", "movie:tt1", "It", null, resume = false)
    runCurrent()
    playing(controller, 300.0)
    controller.selectAudio(1)
    controller.selectSubtitle(SubtitleChoice.Embedded(1))
    runCurrent()
    assertEquals("both are chosen inside the player", emptyList<TrackChange>(), api.tracks)
    return controller
  }

  @Test
  fun `a lower quality keeps the tracks picked during direct play`() = runTest {
    val api = FakeApi()
    val controller = pickedTracks(api)

    controller.selectQuality(720)
    runCurrent()

    assertEquals(listOf(TrackChange.Quality(720, 300.0, PlayingTracks(1, 1))), api.tracks)
  }

  @Test
  fun `a conversion after a decoder error keeps the tracks picked during direct play`() = runTest {
    val api = FakeApi()
    pickedTracks(api).onDecoderError()
    runCurrent()

    assertEquals(listOf(PlayingTracks(1, 1)), api.escalatedWith)
  }

  @Test
  fun `a conversion the viewer asks for keeps the tracks picked during direct play`() = runTest {
    val api = FakeApi()
    pickedTracks(api).escalate()
    runCurrent()

    assertEquals(listOf(PlayingTracks(1, 1)), api.escalatedWith)
  }

  @Test
  fun `Original after a forced conversion keeps the language being heard`() = runTest {
    val api = FakeApi()
    val controller = pickedTracks(api)
    api.descriptor = twoTracks().copy(audioTrack = 1)
    controller.escalate()
    runCurrent()

    controller.selectQuality(null)
    runCurrent()

    assertEquals("cs", api.languages.last().audio)
  }

  @Test
  fun `a restart after a switch keeps the language chosen since the switch`() = runTest {
    val api = FakeApi()
    api.descriptor = twoTracks()
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("srcA", "movie:tt1", "It", null, resume = false)
    runCurrent()
    playing(controller, 300.0)
    controller.switchSource("srcB")
    runCurrent()
    playing(controller, 300.0)
    controller.selectAudio(1)

    controller.onMediaLost()
    runCurrent()

    assertEquals(listOf("en", "cs"), api.languages.takeLast(2).map { it.audio })
  }

  @Test
  fun `a decoder error during a seek converts from the place asked for`() = runTest {
    val api = FakeApi()
    api.descriptor = PlaybackDescriptorDto(
      id = "p1", mode = "remux", url = "old.m3u8", offset = 0.0, duration = 1_000.0,
      playlist = true, copy = CopyDto(video = true, audio = true),
    )
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    playing(controller, 100.0)
    api.seekGate = CompletableDeferred()
    controller.seekTo(900.0)
    advanceTimeBy(PlaybackController.SEEK_DEBOUNCE_MS + 1)
    runCurrent()

    controller.onDecoderError()
    runCurrent()
    assertEquals(listOf(900.0), api.escalates)
    assertEquals(900.0, controller.position, 0.001)

    // The answer of the seek the conversion replaced changes nothing any more.
    api.seekGate!!.complete(Unit)
    runCurrent()
    assertEquals("transcode.m3u8", controller.state.value.url)
    assertEquals(900.0, controller.shownPosition, 0.001)
  }

  @Test
  fun `a container the player cannot read is repacked first and transcoded only after that`() = runTest {
    val api = FakeApi()
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()

    controller.onDecoderError(container = true)
    runCurrent()
    assertEquals(listOf(true), api.escalatedCopies)
    assertNull(controller.state.value.error)

    controller.onDecoderError(container = true)
    runCurrent()
    assertEquals(listOf(true, false), api.escalatedCopies)
    assertNull(controller.state.value.error)

    controller.onDecoderError(container = true)
    runCurrent()
    assertEquals(2, api.escalates.size)
    assertEquals(PlaybackError.Decoder, controller.state.value.error)
  }

  @Test
  fun `a repack the server cannot do is followed by a transcode, an answer that never came is not`() = runTest {
    for ((failure, copies) in listOf(ApiError(ApiFailure.Generic, status = 400) to listOf(true, false), ApiError(ApiFailure.Unreachable) to listOf(true))) {
      val api = FakeApi()
      val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
      controller.start("src", "file:a", "A", "a", resume = false)
      runCurrent()
      api.repackFailure = failure
      controller.onDecoderError(container = true)
      runCurrent()
      assertEquals(copies, api.escalatedCopies)
      assertEquals(if (copies.size == 2) null else PlaybackError.Decoder, controller.state.value.error)
    }
  }

  @Test
  fun `a source the server cannot open is shown at once, not waited for like a server that is away`() = runTest {
    val api = FakeApi()
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    playing(controller, 60.0)

    api.startFailure = ApiError(ApiFailure.Generic, status = 400)
    controller.onMediaLost(mapOf("http" to "502"))
    runCurrent()
    assertEquals(PlaybackError.Network, controller.state.value.error)
    assertEquals(2, api.started.size)

    // A gateway in front of a server that is starting is waited for.
    api.startFailure = null
    controller.retry()
    runCurrent()
    playing(controller, 60.0)
    api.startFailure = ApiError(ApiFailure.Generic, status = 502)
    controller.onMediaLost(mapOf("http" to "502"))
    runCurrent()
    assertNull(controller.state.value.error)
    api.startFailure = null
    advanceTimeBy(2_001L)
    runCurrent()
    assertNull(controller.state.value.error)
    assertEquals(false, controller.state.value.loading)
  }

  @Test
  fun `a seek made while a direct film is being converted follows the conversion`() = runTest {
    val api = FakeApi()
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    playing(controller, 100.0)
    api.escalateGate = CompletableDeferred()
    controller.onDecoderError()
    runCurrent()
    controller.seekTo(700.0)
    advanceTimeBy(PlaybackController.SEEK_DEBOUNCE_MS + 1)
    runCurrent()
    assertEquals(emptyList<Double>(), api.seeks)

    api.escalateGate!!.complete(Unit)
    runCurrent()

    assertEquals(listOf(700.0), api.seeks)
    assertEquals(700.0, controller.position, 0.001)
  }

  @Test
  fun `a conversion asked of a session the server forgot starts the title again`() = runTest {
    val api = FakeApi()
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    playing(controller, 300.0)
    api.escalateFailure = ApiError(ApiFailure.NotFound)

    controller.onDecoderError()
    runCurrent()

    assertNull(controller.state.value.error)
    assertEquals(listOf(0.0, 300.0), api.started.map { it.third })
  }

  @Test
  fun `network error details join the log context with the source`() = runTest {
    AppLog.clear()
    val api = FakeApi()
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()

    controller.onNetworkError(mapOf("http" to "404", "code" to "ERROR_CODE_IO_BAD_HTTP_STATUS"))

    val line = AppLog.snapshot().single { it.message == "Player network error" }
    assertEquals("404", line.context?.get("http"))
    assertEquals("ERROR_CODE_IO_BAD_HTTP_STATUS", line.context?.get("code"))
    assertEquals("src", line.context?.get("source"))
    assertEquals(line.context, controller.state.value.lastErrorDetails)
  }

  @Test
  fun `closing a still loading resume must not overwrite stored progress`() = runTest {
    val api = FakeApi()
    api.stored = ProgressDto(position = 120.0, duration = 1_000.0)
    api.startDelayMs = 5_000L
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("src", "file:a", "A", "a", resume = true)
    runCurrent()
    controller.onPlayerPosition(0.0)
    controller.stop()
    runCurrent()
    assertTrue("Opening and closing an unprepared player must preserve resume; saved=${api.saved}", api.saved.isEmpty())
  }

  @Test
  fun `a position the player reported after becoming ready is saved`() = runTest {
    val api = FakeApi()
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)

    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.onPlayerReady()
    controller.onPlayerPosition(12.0)
    controller.stop()
    runCurrent()

    assertEquals(listOf(12.0), api.saved.map { it.second })
  }

  @Test
  fun `a refused seek must retain the playing position`() = runTest {
    val api = FakeApi()
    api.descriptor = PlaybackDescriptorDto(id = "p1", mode = "remux", url = "old.m3u8", offset = 0.0, duration = 1_000.0, playlist = true)
    val restoredApi = object : PlaybackApi by api {
      override suspend fun seekPlayback(id: String, time: Double): PlaybackDescriptorDto =
        kotlinx.serialization.json.Json { ignoreUnknownKeys = true }.decodeFromString(
          PlaybackDescriptorDto.serializer(),
          """{"id":"p1","mode":"remux","url":"old.m3u8","offset":0,"duration":1000,"playlist":true,"seekRestored":true}""",
        )
    }
    val controller = PlaybackController(restoredApi, backgroundScope, { 0L }, capabilities)
    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.onPlayerPosition(100.0)
    controller.seekTo(900.0)
    advanceTimeBy(601L)
    runCurrent()
    assertEquals("The server retained the old stream; the requested position was never reached", 100.0, controller.position, 0.001)
  }

  @Test
  fun `a refused seek asks the screen to show the message`() = runTest {
    val api = FakeApi()
    api.descriptor = PlaybackDescriptorDto(id = "p1", mode = "remux", url = "old.m3u8", offset = 0.0, duration = 1_000.0, playlist = true)
    val restoredApi = object : PlaybackApi by api {
      override suspend fun seekPlayback(id: String, time: Double): PlaybackDescriptorDto =
        api.descriptor.copy(seekRestored = true)
    }
    val controller = PlaybackController(restoredApi, backgroundScope, { 0L }, capabilities)
    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.onPlayerPosition(100.0)
    controller.seekTo(900.0)
    advanceTimeBy(601L)
    runCurrent()

    assertEquals(1, controller.state.value.seekKept)
  }

  @Test
  fun `a failed seek reports the notice and leaves the playing position alone`() = runTest {
    val api = FakeApi()
    api.descriptor = PlaybackDescriptorDto(
      id = "p1", mode = "remux", url = "old.m3u8", offset = 0.0, duration = 1_000.0, playlist = true,
    )
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)

    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.onPlayerReady()
    controller.onPlayerPosition(100.0)
    val revision = controller.state.value.revision

    api.seekFailure = ApiError(ApiFailure.Generic)
    controller.seekTo(900.0)
    advanceTimeBy(601L)
    runCurrent()

    assertEquals(1, controller.state.value.seekKept)
    assertEquals(100.0, controller.position, 0.001)
    assertEquals(revision, controller.state.value.revision)
  }

  @Test
  fun `a failed track change reports the notice and keeps the playing audio`() = runTest {
    val api = FakeApi()
    api.descriptor = PlaybackDescriptorDto(
      id = "p1", mode = "remux", url = "old.m3u8", offset = 0.0, duration = 1_000.0, playlist = true,
      audioTracks = trackList(
        """[{"index":0,"language":"en","codec":"aac","channels":2},
            {"index":1,"language":"cs","codec":"aac","channels":2}]""",
      ),
      audioTrack = 1,
    )
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)

    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.onPlayerReady()
    controller.onPlayerPosition(100.0)

    api.trackFailure = ApiError(ApiFailure.Generic)
    controller.selectAudio(0)
    runCurrent()

    assertEquals(1, controller.state.value.trackKept)
    assertEquals(1, controller.state.value.audioTrackIndex)
  }

  @Test
  fun `a seek replaced while its request is in flight shows no notice`() = runTest {
    val api = FakeApi()
    api.descriptor = PlaybackDescriptorDto(
      id = "p1", mode = "remux", url = "old.m3u8", offset = 0.0, duration = 1_000.0, playlist = true,
    )
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)

    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.onPlayerReady()
    controller.onPlayerPosition(100.0)

    api.seekDelayMs = 5_000L
    controller.seekTo(500.0)
    advanceTimeBy(601L)
    runCurrent()
    controller.seekTo(700.0)
    advanceTimeBy(11_000L)
    runCurrent()

    assertEquals(listOf(500.0, 700.0), api.seeks)
    assertEquals(0, controller.state.value.seekKept)
    assertEquals(700.0, controller.state.value.target, 0.001)
  }

  @Test
  fun `a track change replaced while its request is in flight shows no notice`() = runTest {
    val api = FakeApi()
    api.descriptor = PlaybackDescriptorDto(
      id = "p1", mode = "remux", url = "old.m3u8", offset = 0.0, duration = 1_000.0, playlist = true,
      audioTracks = trackList(
        """[{"index":0,"language":"en","codec":"aac","channels":2},
            {"index":1,"language":"cs","codec":"aac","channels":2}]""",
      ),
      audioTrack = 1,
    )
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)

    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.onPlayerReady()
    controller.onPlayerPosition(100.0)

    api.trackDelayMs = 5_000L
    controller.selectAudio(0)
    runCurrent()
    controller.selectAudio(1)
    advanceTimeBy(6_000L)
    runCurrent()

    assertEquals(2, api.tracks.size)
    assertEquals(0, controller.state.value.trackKept)
  }

  @Test
  fun `media the server forgot while playing starts the same source again at the place reached`() = runTest {
    val api = FakeApi()
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.onPlayerReady()
    controller.onPlayerPosition(175.0)

    controller.onMediaLost(mapOf("http" to "404"))
    runCurrent()

    assertEquals(2, api.started.size)
    assertEquals("src", api.started.last().first)
    assertEquals(175.0, api.started.last().third, 0.001)
    assertNull("Nothing is shown while the same source starts again", controller.state.value.error)
  }

  @Test
  fun `a source the restarted server no longer knows is reported as expired, not as a network error`() = runTest {
    val api = object : FakeApi() {
      var refuse = false
      override suspend fun startPlayback(
        sourceId: String, capabilities: ClientCapabilitiesDto, time: Double, subtitleIds: List<String>,
        audioLanguage: String?, subtitleLanguage: String?, subtitleOff: Boolean, subtitleForced: Boolean?, quality: Int?,
        addonSubtitleLanguages: List<String>,
      ): PlaybackDescriptorDto {
        val answer = super.startPlayback(
          sourceId, capabilities, time, subtitleIds, audioLanguage, subtitleLanguage, subtitleOff, subtitleForced, quality,
          addonSubtitleLanguages,
        )
        if (refuse) throw ApiError(ApiFailure.NotFound, status = 404)
        return answer
      }
    }
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.onPlayerReady()
    controller.onPlayerPosition(175.0)

    api.refuse = true
    controller.onMediaLost(mapOf("http" to "404"))
    runCurrent()

    assertEquals(PlaybackError.Expired, controller.state.value.error)
  }

  @Test
  fun `a resume refused as expired starts the renewed source at the stored position`() = runTest {
    val api = object : FakeApi() {
      override suspend fun startPlayback(
        sourceId: String, capabilities: ClientCapabilitiesDto, time: Double, subtitleIds: List<String>,
        audioLanguage: String?, subtitleLanguage: String?, subtitleOff: Boolean, subtitleForced: Boolean?, quality: Int?,
        addonSubtitleLanguages: List<String>,
      ): PlaybackDescriptorDto {
        val answer = super.startPlayback(
          sourceId, capabilities, time, subtitleIds, audioLanguage, subtitleLanguage, subtitleOff, subtitleForced, quality,
          addonSubtitleLanguages,
        )
        if (sourceId == "old") throw ApiError(ApiFailure.NotFound, status = 410)
        return answer
      }
    }
    api.stored = ProgressDto(position = 1_190.0, duration = 5_217.0)
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("old", "movie:tt1", "It", path = null, resume = true)
    runCurrent()
    assertEquals(PlaybackError.Expired, controller.state.value.error)
    // The empty player keeps reporting its zero while the source is looked up again.
    controller.onPlayerPosition(0.0)

    controller.retry(sourceId = "new")
    runCurrent()

    assertEquals(listOf("old", "new"), api.started.map { it.first })
    assertEquals(1_190.0, api.started.last().third, 0.001)
  }

  @Test
  fun `a resume that failed before its position was read still resumes on Try again`() = runTest {
    val api = FakeApi()
    api.stored = ProgressDto(position = 1_190.0, duration = 5_217.0)
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    var reachable = false
    controller.start(null, "file:a", "A", "a", resume = true, mint = { if (reachable) "src" else null })
    runCurrent()
    assertEquals(PlaybackError.Network, controller.state.value.error)
    controller.onPlayerPosition(0.0)

    reachable = true
    controller.retry()
    runCurrent()

    assertEquals(1_190.0, api.started.single().third, 0.001)
  }

  @Test
  fun `a server still away while it restarts is waited for before anything is shown`() = runTest {
    val api = FakeApi()
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.onPlayerReady()
    controller.onPlayerPosition(60.0)

    api.failStart = true
    controller.onMediaLost(mapOf("code" to "ERROR_CODE_IO_NETWORK_CONNECTION_FAILED"))
    runCurrent()
    controller.onNetworkError(mapOf("code" to "late error of the old session"))
    advanceTimeBy(2_001L)
    runCurrent()
    assertNull(controller.state.value.error)

    api.failStart = false
    advanceTimeBy(3_001L)
    runCurrent()
    // The lost session, a refused try while the server was away, and the one that landed.
    assertEquals(4, api.started.size)
    assertNull(controller.state.value.error)
    assertEquals(60.0, api.started.last().third, 0.001)
  }

  @Test
  fun `a NAS redeploy that keeps the server away for most of a minute is still waited out`() = runTest {
    val api = FakeApi()
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.onPlayerReady()
    controller.onPlayerPosition(60.0)

    api.failStart = true
    controller.onMediaLost(mapOf("code" to "ERROR_CODE_IO_NETWORK_CONNECTION_FAILED"))
    runCurrent()
    advanceTimeBy(45_000L)
    runCurrent()
    assertNull("Still waiting for the server after 45 s", controller.state.value.error)

    api.failStart = false
    advanceTimeBy(15_001L)
    runCurrent()
    assertNull(controller.state.value.error)
    assertEquals(60.0, api.started.last().third, 0.001)
    assertEquals("one start for the lost session, the play's own and one after each wait", 2 + MEDIA_LOST_WAITS_MS.size, api.started.size)
  }

  // Review: a restart that had to wait for the network lost its once-only guard, so a connection
  // that kept failing restarted the play again and again and never showed the error.
  @Test
  fun `lost media right after a recovery that waited for the network is shown, not restarted again`() = runTest {
    val api = FakeApi()
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.onPlayerReady()
    controller.onPlayerPosition(60.0)

    api.failStart = true
    controller.onMediaLost(mapOf("code" to "ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT"))
    runCurrent()
    api.failStart = false
    advanceTimeBy(2_001L)
    runCurrent()
    assertEquals(3, api.started.size)

    controller.onMediaLost(mapOf("code" to "ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT"))
    runCurrent()

    assertEquals(3, api.started.size)
    assertEquals(PlaybackError.Network, controller.state.value.error)
  }

  @Test
  fun `after a restart that landed the player's own network errors are shown again`() = runTest {
    val api = FakeApi()
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.onPlayerReady()
    controller.onPlayerPosition(60.0)
    controller.onMediaLost(mapOf("http" to "404"))
    runCurrent()
    controller.onPlayerReady()
    controller.onPlayerPosition(200.0)

    controller.onNetworkError(mapOf("code" to "ERROR_CODE_IO_UNSPECIFIED"))

    assertEquals(PlaybackError.Network, controller.state.value.error)
  }

  @Test
  fun `lost media right after a recovery is shown instead of restarting again and again`() = runTest {
    val api = FakeApi()
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.onPlayerReady()
    controller.onPlayerPosition(60.0)
    controller.onMediaLost(mapOf("http" to "404"))
    runCurrent()

    controller.onMediaLost(mapOf("http" to "404"))
    runCurrent()

    assertEquals(2, api.started.size)
    assertEquals(PlaybackError.Network, controller.state.value.error)
  }

  @Test
  fun `a dead session seek still asks for a restart`() = runTest {
    val api = FakeApi()
    api.descriptor = PlaybackDescriptorDto(
      id = "p1", mode = "remux", url = "old.m3u8", offset = 0.0, duration = 1_000.0, playlist = true,
    )
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)

    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.onPlayerReady()
    controller.onPlayerPosition(100.0)

    api.seekFailure = ApiError(ApiFailure.NotFound)
    controller.seekTo(900.0)
    advanceTimeBy(601L)
    runCurrent()

    assertEquals(2, api.started.size)
  }

  /** A converted session playing at 1000 s whose player has reported in. */
  private fun TestScope.convertedAt1000(api: FakeApi): PlaybackController {
    api.descriptor = PlaybackDescriptorDto(
      id = "p1", mode = "transcode", url = "old.m3u8", offset = 1_000.0, duration = 7_000.0, playlist = true,
      copy = CopyDto(video = false, audio = false), audioTracks = tracks("aac"),
    )
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.onPlayerReady()
    controller.onPlayerPosition(12.0)
    return controller
  }

  @Test
  fun `a seek the forgotten session refuses reopens at the wanted place`() = runTest {
    val api = FakeApi()
    val controller = convertedAt1000(api)

    api.seekFailure = ApiError(ApiFailure.NotFound)
    controller.seekTo(300.0)
    advanceTimeBy(601L)
    runCurrent()

    assertEquals(2, api.started.size)
    assertEquals(300.0, api.started.last().third, 0.001)
  }

  @Test
  fun `media lost while a seek is unanswered reopens at the wanted place`() = runTest {
    val api = FakeApi()
    val controller = convertedAt1000(api)

    api.seekFailure = ApiError(ApiFailure.NotFound)
    controller.seekTo(300.0)
    controller.onMediaLost(mapOf("http" to "404"))
    advanceTimeBy(601L)
    runCurrent()

    assertEquals(2, api.started.size)
    assertEquals(300.0, api.started.last().third, 0.001)
  }

  @Test
  fun `a server out of reach during a seek is waited for, and the title goes on at the target`() = runTest {
    val api = FakeApi()
    val controller = convertedAt1000(api)

    api.seekFailure = ApiError(ApiFailure.Unreachable)
    controller.seekTo(300.0)
    controller.onMediaLost(mapOf("http" to "404"))
    advanceTimeBy(601L)
    runCurrent()

    assertEquals(2, api.started.size)
    assertEquals(300.0, api.started.last().third, 0.001)
    assertNull(controller.state.value.error)
  }

  @Test
  fun `a server out of reach during a track change is waited for as well`() = runTest {
    val api = FakeApi()
    val controller = convertedAt1000(api)

    api.trackDelayMs = 1_000
    api.trackFailure = ApiError(ApiFailure.Unreachable)
    controller.selectQuality(720)
    controller.onMediaLost(mapOf("http" to "404"))
    advanceTimeBy(1_001L)
    runCurrent()

    assertEquals(2, api.started.size)
    assertEquals(1_012.0, api.started.last().third, 0.001)
    assertNull(controller.state.value.error)
  }

  @Test
  fun `the end of the title during a subtitle change still ends the play`() = runTest {
    val api = FakeApi()
    api.trackDelayMs = 1_000
    // Subtitles read from the server: turning them off is a change it has to answer.
    api.descriptor = api.descriptor.copy(sidecarUrl = "subtitles.vtt")
    api.trackAnswer = api.descriptor.copy(sidecarUrl = null)
    // The screen's scope runs on Main.immediate, which starts a launch in place as this one does.
    val controller = PlaybackController(api, CoroutineScope(backgroundScope.coroutineContext + UnconfinedTestDispatcher(testScheduler)), { 0L }, capabilities)
    controller.start("src", "file:a", "A", "a", resume = false)
    controller.onPlayerPosition(990.0)
    controller.selectSubtitle(SubtitleChoice.Off)
    assertEquals(1, api.tracks.size)
    var ended = 0
    controller.onEnded { ended++ }
    assertEquals(0, ended)
    advanceTimeBy(1_001L)
    runCurrent()

    assertEquals(1, ended)
  }

  @Test
  fun `a track change the forgotten session refuses keeps the pending seek`() = runTest {
    val api = FakeApi()
    val controller = convertedAt1000(api)

    api.trackFailure = ApiError(ApiFailure.NotFound)
    controller.seekTo(300.0)
    controller.selectAudio(0)
    runCurrent()

    assertEquals(2, api.started.size)
    assertEquals(300.0, api.started.last().third, 0.001)
  }

  @Test
  fun `a track change carries a seek whose request is already on its way`() = runTest {
    val api = FakeApi()
    val controller = convertedAt1000(api)

    api.seekGate = CompletableDeferred()
    controller.seekTo(300.0)
    advanceTimeBy(601L)
    runCurrent()
    assertEquals(listOf(300.0), api.seeks)
    controller.selectAudio(0)
    runCurrent()

    assertEquals(300.0, (api.tracks.single() as TrackChange.Audio).time, 0.001)
  }

  @Test
  fun `leaving while a seek is unanswered comes back at the wanted place`() = runTest {
    val api = FakeApi()
    val controller = convertedAt1000(api)

    controller.seekTo(300.0)
    controller.stop()
    runCurrent()
    controller.retryAfterWake()
    runCurrent()

    assertEquals(2, api.started.size)
    assertEquals(300.0, api.started.last().third, 0.001)
  }

  @Test
  fun `a copied picture is timed from the keyframe it starts on, its subtitles from the wanted place`() = runTest {
    val api = FakeApi()
    val controller = convertedAt1000(api)

    api.seekAnswer = PlaybackDescriptorDto(
      id = "p1", mode = "remux", url = "new.m3u8", offset = 607.0, streamStart = 600.0, duration = 7_000.0, playlist = true,
    )
    controller.seekTo(607.0)
    advanceTimeBy(601L)
    runCurrent()

    assertEquals(607.0, controller.position, 0.001)
    assertEquals(600.0, controller.state.value.streamStart, 0.001)
    assertEquals(607.0, controller.state.value.offset, 0.001)
    controller.onPlayerPosition(9.0)
    assertEquals(609.0, controller.position, 0.001)
  }

  @Test
  fun `coming back from the background stops and starts again at the position left behind`() = runTest {
    val api = FakeApi()
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)

    controller.start("src", "file:a", "A", "a", resume = true)
    runCurrent()
    controller.onPlayerReady()
    controller.onPlayerPosition(42.0)
    controller.stop()
    runCurrent()
    assertEquals(listOf("start", "save", "delete"), api.calls)

    controller.retry()
    runCurrent()
    assertEquals(listOf("start", "save", "delete", "start"), api.calls)
    assertEquals(42.0, api.started.last().third, 0.001)
    assertTrue("The restart resumes at the position, not from the server's stored value", api.saved.size == 1)
  }

  @Test
  fun `a track answer keeps the absolute position through a regenerated playlist`() = runTest {
    val api = FakeApi()
    api.descriptor = PlaybackDescriptorDto(
      id = "p1", mode = "direct", url = "direct.mp4", offset = 0.0, duration = 600.0,
      audioTracks = tracks("dts"),
    )
    api.trackAnswer = PlaybackDescriptorDto(
      id = "p1", mode = "remux", url = "remux.m3u8", offset = 120.0, duration = 600.0,
      playlist = true, copy = CopyDto(video = true, audio = false), audioTracks = tracks("dts"),
    )
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)

    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.onPlayerReady()
    controller.onPlayerPosition(120.0)
    controller.selectAudio(0)
    runCurrent()

    assertEquals(1, api.tracks.size)
    // The server restarted the stream at 120 s; the answer's offset and target keep the picture there.
    assertEquals(120.0, api.tracks.single().let { (it as TrackChange.Audio).time }, 0.001)
    assertEquals(120.0, controller.state.value.target, 0.001)
    assertEquals(120.0, controller.position, 0.001)
  }

  @Test
  fun `starting the next episode saves and deletes the old session before the new start`() = runTest {
    val api = FakeApi()
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)

    controller.start("src1", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.onPlayerReady()
    controller.onPlayerPosition(300.0)
    api.calls.clear()

    controller.playNext("file:b", "B", "b", resume = false) { api.calls += "mint"; "src2" }
    runCurrent()

    assertEquals(listOf("save", "delete", "mint", "start"), api.calls)
    assertEquals("src2", api.started.last().first)
  }

  @Test
  fun `the next episode starts without the previous episode's addon subtitles`() = runTest {
    val api = FakeApi()
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    val old = AddonSubtitleDto(subtitleId = "minted-for-a", lang = "cs", addonName = "OpenSubtitles")

    controller.start("src1", "file:a", "A", "a", resume = false, subtitles = listOf(old))
    runCurrent()
    controller.onPlayerReady()
    controller.onPlayerPosition(300.0)

    controller.playNext("file:b", "B", "b", resume = false) { "src2" }
    runCurrent()

    // An id minted for the first file expires 30 minutes later and names that file's text; sending
    // it with the next start made the server refuse the whole start with 410.
    assertEquals(emptyList<String>(), api.subtitleIds.last())
    assertTrue(controller.state.value.addonSubtitles.isEmpty())
  }

  @Test
  fun `a start sends the distinct normalised addon languages`() = runTest {
    val api = FakeApi()
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    val subtitles = listOf(
      AddonSubtitleDto(subtitleId = "a", lang = "cs-CZ"),
      AddonSubtitleDto(subtitleId = "b", lang = "ces"),
      AddonSubtitleDto(subtitleId = "c", lang = "ger"),
      AddonSubtitleDto(subtitleId = "d", lang = " "),
      AddonSubtitleDto(subtitleId = "e", lang = "und"),
      AddonSubtitleDto(subtitleId = "f", lang = "cz"),
    )

    controller.start("src", "file:a", "A", "a", resume = false, subtitles = subtitles, subtitlePreference = "cs")
    runCurrent()

    assertEquals(listOf(listOf("cs", "de")), api.addonLanguages)
  }

  @Test
  fun `a start that fills no addon subtitle names no addon languages`() = runTest {
    // A source switch carries no subtitle preference, so nothing would fill the gap the server
    // leaves for an addon subtitle: it has to choose among the file's own tracks as before.
    val api = FakeApi()
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)

    controller.start(
      "src", "file:a", "A", "a", resume = false,
      subtitles = listOf(AddonSubtitleDto(subtitleId = "a", lang = "cs")),
    )
    runCurrent()

    assertEquals(listOf(emptyList<String>()), api.addonLanguages)
  }

  @Test
  fun `a next episode whose source cannot be minted reports the error instead of starting`() = runTest {
    val api = FakeApi()
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)

    controller.start("src1", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.onPlayerReady()
    controller.onPlayerPosition(300.0)
    api.calls.clear()
    api.started.clear()

    controller.playNext("file:b", "B", "b", resume = false) { api.calls += "mint"; null }
    runCurrent()

    assertEquals(listOf("save", "delete", "mint"), api.calls)
    assertTrue("No source may be started when none was minted", api.started.isEmpty())
    assertEquals(PlaybackError.Network, controller.state.value.error)
  }

  @Test
  fun `a subtitle-only track answer keeps the direct-play audio choice`() = runTest {
    val api = FakeApi()
    api.descriptor = PlaybackDescriptorDto(
      id = "p1", mode = "direct", url = "direct.mp4", offset = 0.0, duration = 600.0,
      audioTracks = trackList(
        """[{"index":0,"language":"en","codec":"aac","channels":2},
            {"index":1,"language":"cs","codec":"aac","channels":2}]""",
      ),
      audioTrack = 0,
      subtitleTracks = trackList("""[{"index":0,"language":"en","codec":"mov_text"}]"""),
    )
    api.trackAnswer = api.descriptor
    val caps = ClientCapabilitiesDto(h264 = true, containers = listOf("mp4"), audioDecode = listOf("aac"))
    val controller = PlaybackController(api, backgroundScope, { 0L }, caps)

    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.onPlayerReady()
    controller.onPlayerPosition(30.0)
    controller.selectAudio(1)
    runCurrent()
    assertEquals("Direct play selected the audio inside the player", 1, controller.state.value.audioTrackIndex)

    // The subtitle the client does not render goes to the server, whose answer names its own audio
    // default 0. A same-item subtitle answer may not re-tick the client's audio choice.
    controller.selectSubtitle(SubtitleChoice.Embedded(0))
    runCurrent()

    assertEquals(1, api.tracks.size)
    assertEquals(1, controller.state.value.audioTrackIndex)
  }

  @Test
  fun `an addon subtitle survives an audio conversion restart`() = runTest {
    val api = FakeApi()
    api.descriptor = PlaybackDescriptorDto(
      id = "p1", mode = "direct", url = "direct.mp4", offset = 0.0, duration = 600.0,
      audioTracks = trackList(
        """[{"index":0,"language":"en","codec":"aac","channels":2},
            {"index":1,"language":"en","codec":"dts","channels":6}]""",
      ),
      audioTrack = 0,
    )
    api.trackAnswer = PlaybackDescriptorDto(
      id = "p1", mode = "remux", url = "remux.m3u8", offset = 30.0, duration = 600.0,
      playlist = true, copy = CopyDto(video = true, audio = false),
      audioTracks = api.descriptor.audioTracks, audioTrack = 1, subtitleTrack = 0, sidecarUrl = "sidecar.vtt",
    )
    val caps = ClientCapabilitiesDto(h264 = true, containers = listOf("mp4"), audioDecode = listOf("aac"))
    val controller = PlaybackController(api, backgroundScope, { 0L }, caps)
    val addon = AddonSubtitleDto(subtitleId = "sid", lang = "cs", addonName = "OpenSubtitles")

    controller.start("src", "file:a", "A", "a", resume = false, subtitles = listOf(addon), subtitlePreference = "cs")
    runCurrent()
    assertEquals(SubtitleChoice.Addon("sid"), controller.state.value.subtitle)
    controller.onPlayerReady()
    controller.onPlayerPosition(30.0)

    controller.selectAudio(1)
    runCurrent()

    val audio = api.tracks.single() as TrackChange.Audio
    assertTrue("The audio change tells the server to drop its own subtitle", audio.subtitleOff)
    assertEquals("The app keeps drawing the addon it chose", SubtitleChoice.Addon("sid"), controller.state.value.subtitle)
  }

  @Test
  fun `a late first-language addon replaces an automatic embedded second-language track and turns it off`() = runTest {
    val api = FakeApi()
    api.descriptor = PlaybackDescriptorDto(
      id = "p1",
      mode = "remux",
      url = "start.m3u8",
      offset = 0.0,
      duration = 600.0,
      playlist = true,
      audioTracks = trackList("""[{"index":0,"language":"en","codec":"aac","channels":2}]"""),
      audioTrack = 0,
      subtitleTracks = trackList("""[{"index":0,"language":"de","codec":"subrip"}]"""),
      subtitleTrack = 0,
      sidecarUrl = "/api/playback/p1/sidecar.vtt",
    )
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    val czech = AddonSubtitleDto(subtitleId = "cs", lang = "cs", addonName = "OpenSubtitles")

    controller.start(
      "src",
      "file:a",
      "A",
      "a",
      resume = false,
      audioPreference = "cs",
      subtitlePreference = "cs",
      secondSubtitlePreference = "de",
    )
    runCurrent()
    assertEquals(SubtitleChoice.Embedded(0), controller.state.value.subtitle)
    api.trackAnswer = api.descriptor.copy(subtitleTrack = null, sidecarUrl = null)

    controller.offerSubtitles("file:a", listOf(czech))
    runCurrent()

    assertEquals(SubtitleChoice.Addon("cs"), controller.state.value.subtitle)
    assertEquals(listOf<TrackChange>(TrackChange.Subtitle(null, 0.0)), api.tracks)
  }

  @Test
  fun `a sound the viewer said they understand gets no addon subtitles, at the start or later`() = runTest {
    for (said in listOf(false, true)) {
      val api = FakeApi()
      api.descriptor = PlaybackDescriptorDto(
        id = "p1",
        mode = "remux",
        url = "start.m3u8",
        offset = 0.0,
        duration = 600.0,
        playlist = true,
        audioTracks = trackList("""[{"index":0,"codec":"aac","channels":2,"said":$said}]"""),
        audioTrack = 0,
      )
      val czech = AddonSubtitleDto(subtitleId = "cs", lang = "cs", addonName = "OpenSubtitles")
      val choices = listOf(null, TrackPreferences("en", null, subtitleOff = false), TrackPreferences("en", "cs", subtitleOff = false))
      for ((late, choice) in listOf(false, true).flatMap { late -> choices.map { late to it } }) {
        val expected = if (choice?.subtitle == null && said) SubtitleChoice.Off else SubtitleChoice.Addon("cs")
        val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
        controller.start(
          "src",
          "file:a",
          "A",
          "a",
          resume = false,
          subtitles = if (late) emptyList() else listOf(czech),
          audioPreference = "cs",
          subtitlePreference = "cs",
          trackChoice = choice,
        )
        runCurrent()
        if (late) controller.offerSubtitles("file:a", listOf(czech))
        runCurrent()
        assertEquals("said $said, late $late, carried $choice", expected, controller.state.value.subtitle)
      }
    }
  }

  @Test
  fun `a late first-language addon does not replace a second-language track the viewer chose`() = runTest {
    val api = FakeApi()
    api.descriptor = PlaybackDescriptorDto(
      id = "p1",
      mode = "remux",
      url = "start.m3u8",
      offset = 0.0,
      duration = 600.0,
      playlist = true,
      audioTracks = trackList("""[{"index":0,"language":"en","codec":"aac","channels":2}]"""),
      audioTrack = 0,
      subtitleTracks = trackList("""[{"index":0,"language":"de","codec":"subrip"}]"""),
      subtitleTrack = 0,
      sidecarUrl = "/api/playback/p1/sidecar.vtt",
    )
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    val czech = AddonSubtitleDto(subtitleId = "cs", lang = "cs", addonName = "OpenSubtitles")

    controller.start(
      "src",
      "file:a",
      "A",
      "a",
      resume = false,
      audioPreference = "cs",
      subtitlePreference = "cs",
      secondSubtitlePreference = "de",
    )
    runCurrent()
    controller.selectSubtitle(SubtitleChoice.Embedded(0))
    runCurrent()
    api.tracks.clear()

    controller.offerSubtitles("file:a", listOf(czech))
    runCurrent()

    assertEquals(SubtitleChoice.Embedded(0), controller.state.value.subtitle)
    assertTrue(api.tracks.isEmpty())
  }

  // The server's descriptor never names an app-drawn addon, so its seek answer must not turn the
  // viewer's choice Off.
  @Test
  fun `an addon subtitle survives an hls seek`() = runTest {
    val api = FakeApi()
    api.descriptor = PlaybackDescriptorDto(
      id = "p1", mode = "remux", url = "start.m3u8", offset = 0.0, duration = 1_000.0,
      playlist = true, copy = CopyDto(video = true, audio = true),
    )
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    val addon = AddonSubtitleDto(subtitleId = "sid", lang = "cs", addonName = "OpenSubtitles")

    controller.start("src", "movie:tt1", "It", null, resume = false, subtitles = listOf(addon))
    runCurrent()
    controller.selectSubtitle(SubtitleChoice.Addon("sid"))
    runCurrent()
    assertEquals(SubtitleChoice.Addon("sid"), controller.state.value.subtitle)

    controller.onPlayerReady()
    controller.onPlayerPosition(30.0)
    controller.seekTo(120.0)
    advanceTimeBy(601)
    runCurrent()

    assertEquals(listOf(120.0), api.seeks)
    assertEquals(SubtitleChoice.Addon("sid"), controller.state.value.subtitle)
  }

  @Test
  fun `an addon subtitle survives a quality change`() = runTest {
    val api = FakeApi()
    api.trackAnswer = api.descriptor.copy(
      mode = "transcode",
      url = "720.m3u8",
      playlist = true,
      copy = CopyDto(video = false, audio = true),
      quality = 720,
    )
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    val addon = AddonSubtitleDto(subtitleId = "sid", lang = "cs", addonName = "OpenSubtitles")

    controller.start("src", "movie:tt1", "It", null, resume = false, subtitles = listOf(addon))
    runCurrent()
    controller.selectSubtitle(SubtitleChoice.Addon("sid"))
    runCurrent()
    playing(controller, 100.0)

    controller.selectQuality(720)
    runCurrent()

    assertEquals(listOf(TrackChange.Quality(720, 100.0)), api.tracks)
    assertEquals(SubtitleChoice.Addon("sid"), controller.state.value.subtitle)
  }

  @Test
  fun `an addon subtitle survives a dead-session restart`() = runTest {
    val api = FakeApi()
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    val addon = AddonSubtitleDto(subtitleId = "sid", lang = "cs", addonName = "OpenSubtitles")

    controller.start("src", "movie:tt1", "It", null, resume = false, subtitles = listOf(addon))
    runCurrent()
    controller.selectSubtitle(SubtitleChoice.Addon("sid"))
    runCurrent()
    controller.onPlayerReady()
    controller.onPlayerPosition(50.0)
    controller.onPlaying()

    api.pingFailure = ApiError(ApiFailure.NotFound)
    advanceTimeBy(30_001)
    runCurrent()

    assertEquals(2, api.started.size)
    assertEquals(SubtitleChoice.Addon("sid"), controller.state.value.subtitle)
  }

  @Test
  fun `a restarted session ticks the embedded track its answer names, not the old one`() = runTest {
    val api = FakeApi()
    api.descriptor = PlaybackDescriptorDto(
      id = "p1", mode = "transcode", url = "start.m3u8", offset = 0.0, duration = 1_000.0, playlist = true,
      subtitleTrack = 1, sidecarUrl = "/api/playback/p1/sidecar.vtt",
    )
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)

    controller.start("src", "movie:tt1", "It", null, resume = false)
    runCurrent()
    controller.onPlayerReady()
    controller.onPlayerPosition(50.0)
    controller.onPlaying()
    assertEquals(SubtitleChoice.Embedded(1), controller.state.value.subtitle)

    api.descriptor = api.descriptor.copy(id = "p2", subtitleTrack = 0, sidecarUrl = "/api/playback/p2/sidecar.vtt")
    api.pingFailure = ApiError(ApiFailure.NotFound)
    advanceTimeBy(30_001)
    runCurrent()

    assertEquals(2, api.started.size)
    assertEquals(SubtitleChoice.Embedded(0), controller.state.value.subtitle)
  }

  @Test
  fun `a track change during a pending seek carries the seek target`() = runTest {
    val api = FakeApi()
    api.descriptor = PlaybackDescriptorDto(
      id = "p1", mode = "remux", url = "start.m3u8", offset = 0.0, duration = 1_000.0,
      playlist = true, copy = CopyDto(video = true, audio = true), audioTracks = tracks("dts"),
    )
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)

    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.onPlayerReady()
    controller.onPlayerPosition(10.0)
    controller.seekTo(200.0)
    controller.selectAudio(0)
    runCurrent()

    assertEquals(200.0, (api.tracks.single() as TrackChange.Audio).time, 0.001)
  }

  @Test
  fun `a session the server has forgotten is restarted once at the position`() = runTest {
    val api = FakeApi()
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)

    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.onPlayerReady()
    controller.onPlayerPosition(50.0)
    controller.onPlaying()
    api.pingFailure = ApiError(ApiFailure.NotFound)
    advanceTimeBy(30_001)
    runCurrent()

    assertEquals(2, api.started.size)
    assertEquals(50.0, api.started.last().third, 0.001)
  }

  @Test
  fun `a dead session found by the ping while paused waits for play`() = runTest {
    val api = FakeApi()
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)

    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.onPlayerReady()
    controller.onPlayerPosition(50.0)
    controller.onPaused()
    api.pingFailure = ApiError(ApiFailure.NotFound)
    advanceTimeBy(30_001)
    runCurrent()

    assertEquals(1, api.started.size)
    assertEquals(null, controller.state.value.error)

    controller.onPlayRequested()
    runCurrent()

    assertEquals(2, api.started.size)
    assertEquals(50.0, api.started.last().third, 0.001)
    assertEquals(null, controller.state.value.error)
  }

  @Test
  fun `two releases while paused each recover after play and thirty seconds of playback`() = runTest {
    val api = FakeApi()
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)

    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.onPlayerReady()
    controller.onPlayerPosition(50.0)
    controller.onPaused()

    api.pingFailure = ApiError(ApiFailure.NotFound)
    advanceTimeBy(30_001)
    runCurrent()
    assertEquals(1, api.started.size)

    controller.onPlayRequested()
    runCurrent()
    assertEquals(2, api.started.size)

    api.pingFailure = null
    controller.onPlaying()
    controller.onPlayerPosition(80.0)
    controller.onPaused()

    api.pingFailure = ApiError(ApiFailure.NotFound)
    advanceTimeBy(30_001)
    runCurrent()
    assertEquals(2, api.started.size)

    controller.onPlayRequested()
    runCurrent()
    assertEquals(3, api.started.size)
    assertEquals(null, controller.state.value.error)
  }

  @Test
  fun `a restart that fails too leaves the error panel`() = runTest {
    val api = FakeApi()
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)

    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.onPlayerReady()
    controller.onPlayerPosition(50.0)
    controller.onPlaying()
    api.pingFailure = ApiError(ApiFailure.NotFound)
    api.failStart = true
    advanceTimeBy(30_001)
    runCurrent()

    assertEquals(PlaybackError.Network, controller.state.value.error)
  }

  @Test
  fun `a retry sends the account's fresh addon subtitle ids`() = runTest {
    val api = FakeApi()
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    val first = AddonSubtitleDto(subtitleId = "sid", lang = "cs", addonName = "OpenSubtitles")
    val fresh = AddonSubtitleDto(subtitleId = "sid2", lang = "cs", addonName = "OpenSubtitles")

    controller.start("src", "file:a", "A", "a", resume = false, subtitles = listOf(first))
    runCurrent()
    controller.onPlayerReady()
    controller.onPlayerPosition(50.0)
    controller.retry(subtitles = listOf(fresh), audioPreference = "en", subtitlePreference = "cs")
    runCurrent()

    assertEquals(listOf(listOf("sid"), listOf("sid2")), api.subtitleIds)
    assertEquals(50.0, api.started.last().third, 0.001)
  }

  private fun tracks(codec: String): List<JsonObject> =
    listOf(Json.parseToJsonElement("""{"index":0,"codec":"$codec"}""").jsonObject)

  private fun trackList(json: String): List<JsonObject> =
    Json.parseToJsonElement(json).jsonArray.map { it.jsonObject }

  // --- What a source switch must carry ------------------------------------------------------

  @Test
  fun `trackPreferences answers the languages on screen, or off`() = runTest {
    val api = FakeApi()
    api.descriptor = PlaybackDescriptorDto(
      id = "p1", mode = "direct", url = "direct.mp4", offset = 0.0, duration = 600.0,
      audioTracks = trackList(
        """[{"index":0,"language":"en","codec":"aac","channels":2},
            {"index":1,"language":"cs","codec":"aac","channels":2}]""",
      ),
      audioTrack = 0,
      subtitleTracks = trackList(
        """[{"index":0,"language":"en","codec":"mov_text"},
            {"index":1,"language":"cs","codec":"mov_text"}]""",
      ),
    )
    val caps = ClientCapabilitiesDto(h264 = true, containers = listOf("mp4"), audioDecode = listOf("aac"), subtitles = listOf("mov_text"))
    val controller = PlaybackController(api, backgroundScope, { 0L }, caps)

    controller.start("src", "file:a", "A", "a", resume = false, audioPreference = "en", subtitlePreference = "cs")
    runCurrent()
    controller.onPlayerReady()
    controller.onPlayerPosition(30.0)

    // Nothing chosen: the spoken language the session started on, and no subtitle at all.
    assertEquals(TrackPreferences("en", null, subtitleOff = true), controller.trackPreferences())

    controller.selectSubtitle(SubtitleChoice.Embedded(1))
    runCurrent()
    assertEquals(TrackPreferences("en", "cs", subtitleOff = false, subtitleForced = false), controller.trackPreferences())

    controller.selectAudio(1)
    runCurrent()
    assertEquals(TrackPreferences("cs", "cs", subtitleOff = false, subtitleForced = false), controller.trackPreferences())

    controller.selectSubtitle(SubtitleChoice.Off)
    runCurrent()
    assertEquals(TrackPreferences("cs", null, subtitleOff = true), controller.trackPreferences())
  }

  @Test
  fun `a restart keeps whether the embedded subtitle was full or forced`() = runTest {
    for (selected in 0..1) {
      val api = FakeApi()
      api.descriptor = PlaybackDescriptorDto(
        id = "p1", mode = "direct", url = "direct.mp4", offset = 0.0, duration = 600.0,
        audioTracks = trackList("""[{"index":0,"language":"cs","codec":"aac","channels":2}]"""),
        audioTrack = 0,
        subtitleTracks = trackList(
          """[{"index":0,"language":"cs","codec":"subrip"},
              {"index":1,"language":"cs","codec":"subrip","forced":true}]""",
        ),
        subtitleTrack = selected,
      )
      val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)

      controller.start("src", "file:a", "A", "a", resume = false, audioPreference = "cs", subtitlePreference = "cs")
      runCurrent()
      controller.onPlayerReady()
      controller.onPlayerPosition(30.0)
      controller.retry()
      runCurrent()

      assertEquals(StartLanguages("cs", "cs", false, subtitleForced = selected == 1), api.languages.last())
    }
  }

  @Test
  fun `a restart does not mark addon or missing subtitles as embedded`() = runTest {
    val addonApi = FakeApi()
    val addonController = PlaybackController(addonApi, backgroundScope, { 0L }, capabilities)
    val addon = AddonSubtitleDto(subtitleId = "sid", lang = "cs", addonName = "OpenSubtitles")

    addonController.start("src", "file:a", "A", "a", resume = false, subtitles = listOf(addon), subtitlePreference = "cs")
    runCurrent()
    assertEquals(SubtitleChoice.Addon("sid"), addonController.state.value.subtitle)
    addonController.onPlayerReady()
    addonController.onPlayerPosition(30.0)
    addonController.retry()
    runCurrent()
    assertNull(addonApi.languages.last().subtitleForced)

    val noneApi = FakeApi()
    val noneController = PlaybackController(noneApi, backgroundScope, { 0L }, capabilities)
    noneController.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    assertEquals(SubtitleChoice.Off, noneController.state.value.subtitle)
    noneController.onPlayerReady()
    noneController.onPlayerPosition(30.0)
    noneController.retry()
    runCurrent()
    assertNull(noneApi.languages.last().subtitleForced)
  }

  @Test
  fun `a film without forced lines gets no full addon subtitle over speech the viewer follows`() = runTest {
    for ((forced, shown) in listOf(true to SubtitleChoice.Off, false to SubtitleChoice.Addon("sid"))) {
      val api = FakeApi()
      api.descriptor = PlaybackDescriptorDto(
        id = "p1", mode = "direct", url = "direct.mp4", offset = 0.0, duration = 600.0,
        audioTracks = trackList("""[{"index":0,"language":"cs","codec":"aac","channels":2}]"""), audioTrack = 0,
      )
      val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)

      controller.start(
        "src", "file:a", "A", "a", resume = false,
        subtitles = listOf(AddonSubtitleDto(subtitleId = "sid", lang = "cs", addonName = "OpenSubtitles")),
        audioPreference = "cs", subtitlePreference = "cs",
        trackChoice = TrackPreferences("cs", "cs", subtitleOff = false, subtitleForced = forced),
      )
      runCurrent()

      assertEquals(shown, controller.state.value.subtitle)
    }
  }

  private val englishOnly = PlaybackDescriptorDto(
    id = "p2", mode = "direct", url = "direct.mp4", offset = 0.0, duration = 600.0,
    audioTracks = trackList("""[{"index":0,"language":"en","codec":"aac","channels":2}]"""), audioTrack = 0,
  )
  private val czechAddon = AddonSubtitleDto(subtitleId = "sid", lang = "cs", addonName = "Subs")

  @Test
  fun `a retry fills the subtitle its new file no longer has from an addon`() = runTest {
    val api = FakeApi()
    api.descriptor = englishOnly.copy(
      id = "p1",
      subtitleTracks = trackList("""[{"index":0,"language":"cs","codec":"subrip"}]"""), subtitleTrack = 0,
    )
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("src", "file:a", "A", "a", resume = false, subtitles = listOf(czechAddon), audioPreference = "cs", subtitlePreference = "cs")
    runCurrent()
    assertEquals(SubtitleChoice.Embedded(0), controller.state.value.subtitle)

    api.descriptor = englishOnly
    controller.retry(subtitles = listOf(czechAddon))
    runCurrent()

    assertEquals(SubtitleChoice.Addon("sid"), controller.state.value.subtitle)
  }

  @Test
  fun `an addon that comes after a change of source still fills the carried subtitle, until the viewer turns it off`() = runTest {
    for (turnedOff in listOf(false, true)) {
      val api = FakeApi()
      api.descriptor = englishOnly.copy(audioTracks = trackList("""[{"index":0,"codec":"aac","channels":2}]"""))
      val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
      controller.start(
        "src", "file:a", "A", "a", resume = false, audioPreference = "en", subtitlePreference = "de",
        trackChoice = TrackPreferences("en", "cs", subtitleOff = false, subtitleForced = false),
      )
      runCurrent()
      if (turnedOff) controller.selectSubtitle(SubtitleChoice.Off)
      controller.offerSubtitles("file:a", listOf(czechAddon))
      runCurrent()
      assertFalse("nobody asks about a subtitle the viewer brought along", controller.state.value.offersSound)
      assertEquals(if (turnedOff) SubtitleChoice.Off else SubtitleChoice.Addon("sid"), controller.state.value.subtitle)
    }
  }

  @Test
  fun `the language heard before a standby is still known when the wake is refused`() = runTest {
    val api = object : FakeApi() {
      var refuse = false

      override suspend fun startPlayback(
        sourceId: String, capabilities: ClientCapabilitiesDto, time: Double, subtitleIds: List<String>,
        audioLanguage: String?, subtitleLanguage: String?, subtitleOff: Boolean, subtitleForced: Boolean?, quality: Int?,
        addonSubtitleLanguages: List<String>,
      ): PlaybackDescriptorDto {
        if (refuse) throw ApiError(ApiFailure.NotFound, status = 410)
        return super.startPlayback(
          sourceId, capabilities, time, subtitleIds, audioLanguage, subtitleLanguage, subtitleOff, subtitleForced, quality,
          addonSubtitleLanguages,
        )
      }
    }
    api.descriptor = PlaybackDescriptorDto(
      id = "p1", mode = "direct", url = "direct.mp4", offset = 0.0, duration = 600.0,
      audioTracks = trackList("""[{"index":0,"language":"cs","codec":"aac","channels":2},{"index":1,"language":"en","codec":"aac","channels":2}]"""),
      audioTrack = 1,
    )
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("src", "file:a", "A", "a", resume = false, audioPreference = "cs")
    runCurrent()
    controller.onPlayerReady()
    controller.onPlayerPosition(30.0)
    assertEquals("en", controller.heardLanguage)

    controller.stop()
    api.refuse = true
    controller.retryAfterWake()
    runCurrent()

    assertEquals(PlaybackError.Expired, controller.state.value.error)
    assertEquals("en", controller.heardLanguage)
  }

  @Test
  fun `trackPreferences names the language of the addon subtitle that is drawn`() = runTest {
    val api = FakeApi()
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    val addon = AddonSubtitleDto(subtitleId = "sid", lang = "cs", addonName = "OpenSubtitles")

    controller.start("src", "file:a", "A", "a", resume = false, subtitles = listOf(addon), subtitlePreference = "cs")
    runCurrent()

    assertEquals(SubtitleChoice.Addon("sid"), controller.state.value.subtitle)
    // The session named no audio language, and its own descriptor carries no track to name one.
    assertEquals(TrackPreferences(null, "cs", subtitleOff = false), controller.trackPreferences())
  }

  @Test
  fun `every progress write names the row the session plays`() = runTest {
    val api = FakeApi()
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)

    controller.start("src", "file:a", "A", "a", resume = false, stableKey = "f:${"a".repeat(24)}")
    runCurrent()
    controller.onPlayerReady()
    controller.onPlayerPosition(10.0)
    controller.onPaused()
    runCurrent()

    assertEquals(listOf("f:${"a".repeat(24)}"), api.savedStableKeys)
  }

  @Test
  fun `a switch starts the new source with the tracks that were on screen`() = runTest {
    val api = FakeApi()
    api.descriptor = PlaybackDescriptorDto(
      id = "p1", mode = "direct", url = "direct.mp4", offset = 0.0, duration = 600.0,
      audioTracks = trackList("""[{"index":0,"language":"en","codec":"aac","channels":2}]"""),
      audioTrack = 0,
    )
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    val addon = AddonSubtitleDto(subtitleId = "sid", lang = "cs", addonName = "OpenSubtitles")

    controller.start(
      "srcA", "movie:tt1", "It", null, resume = false,
      subtitles = listOf(addon), subtitlePreference = "cs",
    )
    runCurrent()
    controller.onPlayerReady()
    controller.onPlayerPosition(300.0)
    // The Czech addon is what the viewer is reading; the track itself is English.
    assertEquals(SubtitleChoice.Addon("sid"), controller.state.value.subtitle)
    // The first start names no language: the account's own settings decide its tracks.
    assertEquals(listOf(StartLanguages(null, null, subtitleOff = false)), api.languages)

    assertEquals(TrackPreferences("en", "cs", subtitleOff = false), controller.trackPreferences())
    controller.switchSource("srcB")
    runCurrent()

    // The new source still draws the Czech subtitle the viewer was reading, not nothing and not
    // another language: the switch carried the session's own choices.
    assertEquals(SubtitleChoice.Addon("sid"), controller.state.value.subtitle)
    // And the server was told the same, so it does not put the account's own subtitle back.
    assertEquals(
      listOf(StartLanguages(null, null, false), StartLanguages("en", "cs", false)),
      api.languages,
    )
    assertEquals(listOf("srcA", "srcB"), api.started.map { it.first })
    assertEquals(300.0, api.started.last().third, 0.001)
  }

  @Test
  fun `a switch with subtitles off tells the server so and draws no addon`() = runTest {
    val api = FakeApi()
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    val addon = AddonSubtitleDto(subtitleId = "sid", lang = "cs", addonName = "OpenSubtitles")

    controller.start("srcA", "movie:tt1", "It", null, resume = false, subtitles = listOf(addon), subtitlePreference = "cs")
    runCurrent()
    assertEquals(SubtitleChoice.Addon("sid"), controller.state.value.subtitle)
    controller.onPlayerReady()
    controller.onPlayerPosition(300.0)

    controller.selectSubtitle(SubtitleChoice.Off)
    runCurrent()
    assertEquals(TrackPreferences(null, null, subtitleOff = true), controller.trackPreferences())

    controller.switchSource("srcB")
    runCurrent()

    // The explicit null travels, and the addon the session still carries is not switched on behind
    // the viewer's back.
    assertEquals(StartLanguages(null, null, subtitleOff = true), api.languages.last())
    assertEquals(SubtitleChoice.Off, controller.state.value.subtitle)
  }

  @Test
  fun `an addon subtitle never comes back behind an explicit off`() = runTest {
    val api = FakeApi()
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    val addon = AddonSubtitleDto(subtitleId = "sid", lang = "cs", addonName = "OpenSubtitles")

    controller.start(
      "srcA", "movie:tt1", "It", null, resume = false,
      subtitles = listOf(addon), subtitlePreference = "cs",
      trackChoice = TrackPreferences(audio = null, subtitle = null, subtitleOff = true),
    )
    runCurrent()

    assertEquals(SubtitleChoice.Off, controller.state.value.subtitle)
  }

  // --- Source switching and the Quality panel ------------------------------------------------

  private fun playing(controller: PlaybackController, at: Double) {
    controller.onPlayerReady()
    controller.onPlayerPosition(at)
    controller.onPlaying()
  }

  @Test
  fun `a source switch starts the new session first, then saves and deletes the outgoing one`() = runTest {
    val api = FakeApi()
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("srcA", "movie:tt1", "It", null, resume = false)
    runCurrent()
    playing(controller, 300.0)
    api.calls.clear()
    api.savedFinals.clear()

    controller.switchSource("srcB")
    runCurrent()

    assertEquals(listOf("start", "save", "delete"), api.calls)
    assertEquals("srcB", api.started.last().first)
    assertEquals(300.0, api.started.last().third, 0.001)
    // The same progress key and title carry over to the new source.
    assertEquals("movie:tt1", api.saved.last().first)    // The outgoing playback ended with the switch: the server writes it at once.
    assertEquals(listOf(true), api.savedFinals)
  }

  @Test
  fun `a refused switch names its own token, which a newer switch no longer has`() = runTest {
    val api = FakeApi()
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("srcA", "movie:tt1", "It", null, resume = false)
    runCurrent()
    playing(controller, 300.0)

    api.failStart = true
    controller.switchSource("srcB")
    val refused = controller.lastSwitch
    runCurrent()
    assertEquals(refused, controller.state.value.switchKept)

    controller.switchSource("srcC")
    assertTrue(controller.lastSwitch != refused)
  }

  @Test
  fun `an accepted switch interrupted by sleep resumes the new source where it was chosen`() = runTest {
    val api = FakeApi()
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("srcA", "movie:tt1", "It", null, resume = false)
    runCurrent()
    playing(controller, 300.0)
    val gate = kotlinx.coroutines.CompletableDeferred<Unit>()
    api.deleteGate = gate

    controller.switchSource("srcB")
    runCurrent()
    // The new session exists; the old one is still being closed when the TV sleeps.
    assertTrue(controller.state.value.handover)
    controller.stop()
    gate.complete(Unit)
    runCurrent()
    api.deleteGate = null

    controller.retry()
    runCurrent()

    assertEquals("srcB", api.started.last().first)
    assertEquals(300.0, api.started.last().third, 0.001)
  }

  @Test
  fun `a landed switch ends its handover, so a later refused one is rolled back`() = runTest {
    val api = FakeApi()
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("srcA", "movie:tt1", "It", null, resume = false)
    runCurrent()
    playing(controller, 300.0)

    controller.switchSource("srcB")
    runCurrent()
    assertEquals(true, controller.state.value.started)
    assertEquals(false, controller.state.value.handover)

    api.failStart = true
    controller.switchSource("srcC")
    runCurrent()
    assertEquals(false, controller.state.value.handover)
    assertTrue(controller.state.value.switchKept != 0)
  }

  @Test
  fun `a playback that reaches its end saves as the final report`() = runTest {
    val api = FakeApi()
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.onPlayerReady()
    controller.onPlayerPosition(995.0)
    api.savedFinals.clear()

    var ended = 0
    controller.onEnded { ended++ }
    runCurrent()

    assertEquals(listOf(true), api.savedFinals)
    assertEquals(1, ended)
  }

  @Test
  fun `a short conversion restarts at the reached position without ending the play`() = runTest {
    val api = FakeApi()
    api.descriptor = PlaybackDescriptorDto(
      id = "p1",
      mode = "remux",
      url = "master.m3u8",
      duration = 1_000.0,
      playlist = true,
    )
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    playing(controller, 900.0)
    api.savedFinals.clear()
    api.status = PlaybackStatusDto(1, "short", 900.0)
    var ended = 0

    controller.onEnded { ended++ }
    runCurrent()

    assertEquals(listOf("p1"), api.statusCalls)
    assertEquals(listOf(900.0), api.seeks)
    assertEquals(0, ended)
    assertTrue(api.savedFinals.none { it })
  }

  @Test
  fun `a complete conversion saves and ends normally`() = runTest {
    val api = FakeApi()
    api.descriptor = PlaybackDescriptorDto(
      id = "p1",
      mode = "remux",
      url = "master.m3u8",
      duration = 1_000.0,
      playlist = true,
    )
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    playing(controller, 990.0)
    api.savedFinals.clear()
    api.status = PlaybackStatusDto(1, "complete")
    var ended = 0

    controller.onEnded { ended++ }
    runCurrent()

    assertEquals(listOf(true), api.savedFinals)
    assertEquals(1, ended)
  }

  @Test
  fun `four short conversions fail on the fourth without another seek`() = runTest {
    val api = FakeApi()
    api.descriptor = PlaybackDescriptorDto(
      id = "p1",
      mode = "remux",
      url = "master.m3u8",
      duration = 1_000.0,
      playlist = true,
    )
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    playing(controller, 900.0)
    api.status = PlaybackStatusDto(1, "short", 900.0)
    var ended = 0

    repeat(4) {
      controller.onEnded { ended++ }
      runCurrent()
    }

    assertEquals(3, api.seeks.size)
    assertEquals(PlaybackError.SourceStopped, controller.state.value.error)
    assertEquals(0, ended)
  }

  @Test
  fun `a fourth short conversion restarts after playback made progress`() = runTest {
    val api = FakeApi()
    api.descriptor = PlaybackDescriptorDto(
      id = "p1",
      mode = "remux",
      url = "master.m3u8",
      duration = 1_000.0,
      playlist = true,
    )
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    playing(controller, 900.0)
    api.status = PlaybackStatusDto(1, "short", 900.0)
    var ended = 0

    repeat(3) {
      controller.onEnded { ended++ }
      runCurrent()
    }
    controller.onPlayerPosition(61.0)
    controller.onEnded { ended++ }
    runCurrent()

    assertEquals(4, api.seeks.size)
    assertEquals(null, controller.state.value.error)
    assertEquals(0, ended)
  }

  @Test
  fun `a failed conversion restarts like a short one`() = runTest {
    val api = FakeApi()
    api.descriptor = PlaybackDescriptorDto(
      id = "p1",
      mode = "remux",
      url = "master.m3u8",
      duration = 1_000.0,
      playlist = true,
    )
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    playing(controller, 900.0)
    api.status = PlaybackStatusDto(1, "failed", 900.0)
    var ended = 0

    controller.onEnded { ended++ }
    runCurrent()

    assertEquals(listOf(900.0), api.seeks)
    assertEquals(0, ended)
    assertEquals(null, controller.state.value.error)
  }

  @Test
  fun `cancelling the status read does not end or count the conversion`() = runTest {
    val api = FakeApi()
    api.descriptor = PlaybackDescriptorDto(
      id = "p1",
      mode = "remux",
      url = "master.m3u8",
      duration = 1_000.0,
      playlist = true,
    )
    api.statusFailure = kotlinx.coroutines.CancellationException("cancelled")
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    playing(controller, 900.0)
    api.savedFinals.clear()
    var ended = 0

    controller.onEnded { ended++ }
    runCurrent()

    assertEquals(0, ended)
    assertEquals(emptyList<Boolean>(), api.savedFinals)
    assertEquals(null, controller.state.value.error)
  }

  @Test
  fun `cancelling the short-end restart does not show an error`() = runTest {
    val api = FakeApi()
    api.descriptor = PlaybackDescriptorDto(
      id = "p1",
      mode = "remux",
      url = "master.m3u8",
      duration = 1_000.0,
      playlist = true,
    )
    api.status = PlaybackStatusDto(1, "short", 900.0)
    api.seekFailure = kotlinx.coroutines.CancellationException("cancelled")
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    playing(controller, 900.0)

    controller.onEnded {}
    runCurrent()

    assertEquals(null, controller.state.value.error)
  }

  @Test
  fun `direct play asks for no status and ends normally`() = runTest {
    val api = FakeApi()
    api.status = PlaybackStatusDto(1, "short", 500.0)
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.onPlayerReady()
    controller.onPlayerPosition(990.0)
    var ended = 0

    controller.onEnded { ended++ }
    runCurrent()

    assertEquals(emptyList<String>(), api.statusCalls)
    assertEquals(listOf(true), api.savedFinals)
    assertEquals(1, ended)
  }

  @Test
  fun `a failed switch keeps the session that was playing`() = runTest {
    val api = FakeApi()
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("srcA", "movie:tt1", "It", null, resume = false)
    runCurrent()
    playing(controller, 300.0)
    api.calls.clear()

    api.failStart = true
    controller.switchSource("srcB")
    runCurrent()
    val kept = controller.state.value
    assertEquals(null, kept.error)
    assertTrue(kept.switchKept != 0)
    assertEquals(PlaybackError.Network, kept.switchRefused)
    assertEquals(false, kept.switching)
    assertEquals(true, kept.started)
    assertEquals("srcA", kept.sourceId)
    assertEquals("srcB", api.started.last().first)
    // Nothing of the running session was closed for a start that did not happen.
    assertEquals(listOf("start"), api.calls)

    // The kept session plays on; the next switch starts from where the viewer is now.
    playing(controller, 360.0)
    api.failStart = false
    controller.switchSource("srcB")
    runCurrent()

    assertEquals("srcB", api.started.last().first)
    assertEquals(360.0, api.started.last().third, 0.001)
    assertEquals(null, controller.state.value.error)
  }

  // Another source of the same title can be one of the viewer's own library files: minted from
  // its path, started at the position the viewer is watching, and saving under the file's key.
  @Test
  fun `a switch to a library file starts at the position and keeps the file's key`() = runTest {
    val api = FakeApi()
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("srcA", "movie:tt1", "It", null, resume = false)
    runCurrent()
    playing(controller, 300.0)
    api.calls.clear()

    controller.start(null, "file:Films/B.mkv", "B", "Films/B.mkv", resume = false, at = 300.0, mint = { "src:Films/B.mkv" })
    runCurrent()

    assertEquals(listOf("save", "delete", "start"), api.calls)
    assertEquals("src:Films/B.mkv", api.started.last().first)
    assertEquals(300.0, api.started.last().third, 0.001)

    playing(controller, 320.0)
    controller.onPaused()
    runCurrent()
    assertEquals("file:Films/B.mkv", api.saved.last().first)
  }

  // The other direction: an addon source chosen while a library file plays keeps that file's key,
  // so the same viewing does not split into a catalogue entry and a file entry.
  @Test
  fun `an addon switch from a library file keeps the file's key`() = runTest {
    val api = FakeApi()
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("src:Films/B.mkv", "file:Films/B.mkv", "B", "Films/B.mkv", resume = false)
    runCurrent()
    playing(controller, 300.0)

    controller.start("srcA", "file:Films/B.mkv", "B", "Films/B.mkv", resume = false, at = 300.0)
    runCurrent()

    assertEquals("srcA", api.started.last().first)
    playing(controller, 320.0)
    controller.onPaused()
    runCurrent()
    assertEquals("file:Films/B.mkv", api.saved.last().first)
  }

  @Test
  fun `a chosen height changes the track at the absolute position`() = runTest {
    val api = FakeApi()
    api.trackAnswer = api.descriptor.copy(
      mode = "transcode",
      url = "720.m3u8",
      playlist = true,
      copy = CopyDto(video = false, audio = true),
      quality = 720,
    )
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("src", "movie:tt1", "It", null, resume = false)
    runCurrent()
    playing(controller, 500.0)

    controller.selectQuality(720)
    runCurrent()

    assertEquals(listOf(TrackChange.Quality(720, 500.0)), api.tracks)
    assertEquals(720, controller.state.value.quality)
    assertEquals(QualityChoice.P720, qualityChoice(controller.state.value.quality, controller.state.value.escalatedByViewer))
  }

  @Test
  fun `the quality choice follows the viewer's own escalation only`() {
    assertEquals(QualityChoice.Original, qualityChoice(null, escalatedByViewer = false))
    // A height the viewer picked always wins.
    assertEquals(QualityChoice.P480, qualityChoice(480, escalatedByViewer = false))
    assertEquals(QualityChoice.P1080, qualityChoice(1080, escalatedByViewer = true))
    assertEquals(QualityChoice.Force, qualityChoice(null, escalatedByViewer = true))
  }

  // Bug on the emulator: the server transcodes only because the account's subtitle is burned in,
  // so the panel wrongly ticked the forced conversion. Only the viewer's own escalate ticks it.
  @Test
  fun `a server transcode for another reason is not the viewer's forced conversion`() = runTest {
    val api = FakeApi()
    api.descriptor = PlaybackDescriptorDto(
      id = "p1", mode = "transcode", url = "subtitle.m3u8", offset = 0.0, duration = 1_000.0,
      playlist = true, copy = CopyDto(video = false, audio = false), quality = null,
    )
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("src", "movie:tt1", "It", null, resume = false)
    runCurrent()

    assertEquals(false, controller.state.value.escalatedByViewer)
    assertEquals(QualityChoice.Original, qualityChoice(controller.state.value.quality, controller.state.value.escalatedByViewer))
  }

  // A decoder-error recovery also escalates the session, but the viewer never asked for it.
  @Test
  fun `a decoder recovery does not tick the forced conversion`() = runTest {
    val api = FakeApi()
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("src", "movie:tt1", "It", null, resume = false)
    runCurrent()
    playing(controller, 30.0)

    controller.onDecoderError()
    runCurrent()

    assertEquals(1, api.escalates.size)
    assertEquals(false, controller.state.value.escalatedByViewer)
    assertEquals(QualityChoice.Original, qualityChoice(controller.state.value.quality, controller.state.value.escalatedByViewer))
  }

  @Test
  fun `Original after a forced conversion starts a new session at the same position`() = runTest {
    val api = FakeApi()
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("src", "movie:tt1", "It", null, resume = false)
    runCurrent()
    playing(controller, 300.0)

    controller.escalate()
    runCurrent()
    assertEquals(1, api.escalates.size)
    assertEquals(true, controller.state.value.escalatedByViewer)
    assertEquals(QualityChoice.Force, qualityChoice(controller.state.value.quality, controller.state.value.escalatedByViewer))

    api.calls.clear()
    controller.selectQuality(null)
    runCurrent()

    assertEquals(listOf("save", "delete", "start"), api.calls)
    assertEquals(300.0, api.started.last().third, 0.001)
    assertEquals(QualityChoice.Original, qualityChoice(controller.state.value.quality, controller.state.value.escalatedByViewer))
  }

  // The outgoing session was HLS with an offset, so the absolute position is not the player's own
  // place in the stream. A refused switch leaves that session and its offset in place.
  @Test
  fun `a failed switch recovers at the absolute position`() = runTest {
    val api = FakeApi()
    api.descriptor = PlaybackDescriptorDto(
      id = "p1", mode = "remux", url = "start.m3u8", offset = 100.0, duration = 1_000.0,
      playlist = true, copy = CopyDto(video = true, audio = true),
    )
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("srcA", "movie:tt1", "It", null, resume = false)
    runCurrent()
    playing(controller, 200.0)
    assertEquals(300.0, controller.position, 0.001)

    api.failStart = true
    controller.switchSource("srcB")
    runCurrent()
    assertEquals(null, controller.state.value.error)
    assertEquals(300.0, controller.position, 0.001)

    api.failStart = false
    controller.switchSource("srcB")
    runCurrent()

    assertEquals("srcB", api.started.last().first)
    assertEquals(300.0, api.started.last().third, 0.001)
    assertEquals(null, controller.state.value.error)
  }

  // "Prefer server conversion" empties the lists the start declares; the device's real decoders
  // still decide how a chosen audio track is applied, so the labels and the routing stay honest.
  @Test
  fun `prefer conversion only changes the start body`() = runTest {
    val api = FakeApi()
    api.descriptor = PlaybackDescriptorDto(
      id = "p1", mode = "direct", url = "direct.mp4", offset = 0.0, duration = 600.0,
      audioTracks = tracks("ac3"),
    )
    val real = ClientCapabilitiesDto(h264 = true, containers = listOf("mp4"), audioDecode = listOf("ac3"))
    val controller = PlaybackController(api, backgroundScope, { 0L }, real, browserCapabilities(real))

    controller.start("src", "file:a", "A", "a", resume = false)
    runCurrent()
    controller.onPlayerReady()
    controller.onPlayerPosition(30.0)
    controller.selectAudio(0)
    runCurrent()

    assertTrue("the start declares no native lists", api.started.single().second.containers.isEmpty())
    assertTrue("the device's own decoder still selects the audio inside the player", api.tracks.isEmpty())
  }

  @Test
  fun `choosing the ticked quality row only closes the panel`() = runTest {
    val api = FakeApi()
    api.trackAnswer = api.descriptor.copy(
      mode = "transcode",
      url = "720.m3u8",
      playlist = true,
      quality = 720,
      copy = CopyDto(video = false, audio = true),
    )
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("src", "movie:tt1", "It", null, resume = false)
    runCurrent()
    playing(controller, 100.0)

    controller.selectQuality(720)
    runCurrent()
    assertEquals(1, api.tracks.size)

    controller.selectQuality(720)
    runCurrent()
    assertEquals("the ticked row must not run the conversion again", 1, api.tracks.size)
  }

  // The server's own choice is already in use; pressing it must not spend a round trip on nothing.
  @Test
  fun `the original that is already in use only closes the panel`() = runTest {
    val api = FakeApi()
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    controller.start("src", "movie:tt1", "It", null, resume = false)
    runCurrent()
    playing(controller, 100.0)

    controller.selectQuality(null)
    runCurrent()

    assertTrue("nothing is sent when the server's own choice is already in use", api.tracks.isEmpty())
  }

  @Test
  fun `a remote pause reports every twenty seconds for three minutes`() = runTest {
    val api = FakeApi { testScheduler.currentTime }
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    startRemote(controller)
    runCurrent()
    controller.onPlaying()
    runCurrent()
    controller.onPaused()
    runCurrent()

    advanceTimeBy(180_001)
    runCurrent()

    val pausedProgress = api.playbackReports.indices
      .filter { api.playbackReports[it].third.event == "progress" && api.playbackReports[it].third.paused }
      .map { api.playbackReports[it] to api.playbackReportTimes[it] }
    assertTrue(pausedProgress.size <= 10)
    assertTrue(pausedProgress.size > 1)
    assertEquals(1, pausedProgress.mapNotNull { it.first.third.playId }.distinct().size)
    assertEquals(api.playbackReports.first().third.playId, pausedProgress.first().first.third.playId)
    val gaps = pausedProgress.zipWithNext { (_, previousAt), (_, at) -> at - previousAt }
    assertTrue(gaps.all { it in 15_000L..30_000L })
  }

  @Test
  fun `a remote seek during a pause reports at once and waits between fifteen and thirty seconds for the next periodic report`() = runTest {
    val api = FakeApi { testScheduler.currentTime }
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    startRemote(controller)
    runCurrent()

    controller.seekTo(321.0)
    runCurrent()
    val afterSeek = api.playbackReports.size
    val seekAt = api.playbackReportTimes.last()
    assertEquals("progress", api.playbackReports.last().third.event)
    assertEquals(321L, api.playbackReports.last().third.position)
    assertTrue(api.playbackReports.last().third.paused)

    advanceTimeBy(11_001)
    runCurrent()
    assertEquals(afterSeek, api.playbackReports.size)

    advanceTimeBy(9_001)
    runCurrent()
    assertEquals(afterSeek + 1, api.playbackReports.size)
    assertTrue(api.playbackReportTimes.last() - seekAt in 15_000L..30_000L)
    assertEquals("progress", api.playbackReports.last().third.event)
    assertTrue(api.playbackReports.last().third.paused)
    assertEquals(api.playbackReports.first().third.playId, api.playbackReports.last().third.playId)
  }

  @Test
  fun `a remote resume reports at once and returns to the ten-second playing cadence`() = runTest {
    val api = FakeApi()
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    startRemote(controller)
    runCurrent()
    advanceTimeBy(10_001)
    runCurrent()
    assertEquals(1, api.playbackReports.size)

    controller.onPlaying()
    runCurrent()
    assertEquals("progress", api.playbackReports.last().third.event)
    assertEquals(false, api.playbackReports.last().third.paused)
    assertEquals(api.playbackReports.first().third.playId, api.playbackReports.last().third.playId)
    val afterResume = api.playbackReports.size

    advanceTimeBy(30_001)
    runCurrent()
    val playingProgress = api.playbackReports.drop(afterResume)
    assertEquals(3, playingProgress.size)
    assertTrue(playingProgress.all { it.third.event == "progress" && !it.third.paused })
    assertEquals(1, playingProgress.mapNotNull { it.third.playId }.distinct().size)
    assertEquals(api.playbackReports.first().third.playId, playingProgress.first().third.playId)
  }

  @Test
  fun `an unchanged remote pause stays quiet until close stops the same play id`() = runTest {
    val api = FakeApi()
    val controller = PlaybackController(api, backgroundScope, { 0L }, capabilities)
    startRemote(controller)
    runCurrent()
    controller.onPlaying()
    runCurrent()
    controller.onPaused()
    runCurrent()
    val afterPause = api.playbackReports.size

    advanceTimeBy(10_001)
    runCurrent()
    assertEquals(afterPause, api.playbackReports.size)

    controller.stop()
    runCurrent()
    assertEquals("stop", api.playbackReports.last().third.event)
    assertEquals(api.playbackReports.first().third.playId, api.playbackReports.last().third.playId)
  }

  // --- Saying whether the viewer understands an unnamed sound -------------------------------

  private fun soundDescriptor(
    audio: String = """[{"index":0,"codec":"ac3","channels":2}]""",
    subtitles: String = """[{"index":0,"language":"cs","codec":"subrip"}]""",
    subtitleTrack: Int? = 0,
    mode: String = "direct",
    audioTrack: Int = 0,
  ) = PlaybackDescriptorDto(
    id = "p1",
    mode = mode,
    url = "direct.mp4",
    offset = 0.0,
    duration = 1_000.0,
    audioTracks = trackList(audio),
    audioTrack = audioTrack,
    subtitleTracks = trackList(subtitles),
    subtitleTrack = subtitleTrack,
  )

  private fun subtitlesCapabilities() = capabilities.copy(subtitles = listOf("subrip"))

  @Test
  fun `an unnamed sound with an automatic subtitle is offered, until fifteen seconds pass and not again after a seek`() = runTest {
    val api = FakeApi()
    api.descriptor = soundDescriptor()
    val controller = PlaybackController(api, backgroundScope, { 0L }, subtitlesCapabilities())

    controller.start("src", "file:a", "A", "a", resume = false, subtitlePreference = "cs")
    runCurrent()
    assertTrue(controller.state.value.offersSound)

    advanceTimeBy(15_000)
    runCurrent()
    assertFalse(controller.state.value.offersSound)

    controller.seekTo(100.0)
    runCurrent()
    advanceTimeBy(15_000)
    runCurrent()
    assertFalse(controller.state.value.offersSound)
  }

  @Test
  fun `only an unnamed sound without an answer and an automatic subtitle asks`() = runTest {
    val cases = listOf(
      Triple("named", soundDescriptor(audio = """[{"index":0,"language":"en","codec":"ac3","channels":2}]"""), null),
      Triple("said", soundDescriptor(audio = """[{"index":0,"codec":"ac3","channels":2,"said":true}]"""), null),
      Triple("off", soundDescriptor(subtitleTrack = null), null),
      Triple("online", soundDescriptor(mode = "online"), null),
      Triple("picked", soundDescriptor(), TrackPreferences("en", "cs", subtitleOff = false)),
      Triple("carried", soundDescriptor(), TrackPreferences("en", null, subtitleOff = true)),
    )

    for ((name, descriptor, choice) in cases) {
      val api = FakeApi()
      api.descriptor = descriptor
      val controller = PlaybackController(api, backgroundScope, { 0L }, subtitlesCapabilities())
      controller.start(
        "src", "file:$name", "A", "a",
        resume = false,
        subtitlePreference = "cs",
        trackChoice = choice,
      )
      runCurrent()
      assertFalse(name, controller.state.value.offersSound)
    }

    val api = FakeApi()
    api.descriptor = soundDescriptor()
    val controller = PlaybackController(api, backgroundScope, { 0L }, subtitlesCapabilities())
    controller.start("src", "file:picked", "A", "a", resume = false, subtitlePreference = "cs")
    runCurrent()
    assertTrue(controller.state.value.offersSound)
    controller.selectSubtitle(SubtitleChoice.Embedded(0))
    runCurrent()
    assertFalse(controller.state.value.offersSound)
  }

  @Test
  fun `another unnamed sound asks anew after the first sound was answered`() = runTest {
    val api = FakeApi()
    api.descriptor = soundDescriptor(audio = """[{"index":0,"codec":"ac3","channels":2},{"index":1,"codec":"ac3","channels":2}]""")
    val controller = PlaybackController(api, backgroundScope, { 0L }, subtitlesCapabilities())
    controller.start("src", "file:a", "A", "a", resume = false, subtitlePreference = "cs")
    runCurrent()
    advanceTimeBy(15_000)
    runCurrent()
    assertFalse(controller.state.value.offersSound)

    controller.selectAudio(1)
    runCurrent()
    assertTrue(controller.state.value.offersSound)

    controller.selectAudio(0)
    runCurrent()
    assertFalse(controller.state.value.offersSound)
  }

  @Test
  fun `an addon that answers while the film is being prepared replaces forced lines`() = runTest {
    val api = FakeApi().also { it.startDelayMs = 1_000 }
    api.descriptor = soundDescriptor(
      audio = """[{"index":0,"language":"de","codec":"ac3","channels":2}]""",
      subtitles = """[{"index":0,"language":"cs","codec":"subrip","forced":true}]""",
    )
    val controller = PlaybackController(api, backgroundScope, { 0L }, subtitlesCapabilities())
    controller.start("src", "file:a", "A", "a", resume = false, audioPreference = "cs", subtitlePreference = "cs")
    runCurrent()
    controller.offerSubtitles("file:a", listOf(czechAddon))
    advanceTimeBy(1_100)
    runCurrent()
    assertEquals(SubtitleChoice.Addon("sid"), controller.state.value.subtitle)
  }

  private val twoSounds = """[{"index":0,"codec":"ac3","channels":2},{"index":1,"codec":"ac3","channels":2}]"""

  @Test
  fun `an answer belongs to the sound it was given for`() = runTest {
    val api = FakeApi().also { it.descriptor = soundDescriptor(audio = twoSounds) }
    val controller = PlaybackController(api, backgroundScope, { 0L }, subtitlesCapabilities())
    controller.start("src", "file:a", "A", "a", resume = false, subtitlePreference = "cs")
    runCurrent()
    val first = controller.state.value.soundMark
    controller.selectAudio(1)
    runCurrent()
    controller.sayUnderstood(true, first)
    runCurrent()
    assertTrue(api.understood.isEmpty())
  }

  @Test
  fun `a slow answer about one sound does not hold the next one`() = runTest {
    val api = FakeApi().also { it.descriptor = soundDescriptor(audio = twoSounds); it.understoodGate = CompletableDeferred() }
    val controller = PlaybackController(api, backgroundScope, { 0L }, subtitlesCapabilities())
    controller.start("src", "file:a", "A", "a", resume = false, subtitlePreference = "cs")
    runCurrent()
    controller.sayUnderstood(true)
    runCurrent()
    controller.selectAudio(1)
    runCurrent()
    controller.sayUnderstood(true)
    controller.sayUnderstood(true)
    runCurrent()
    assertEquals(listOf(0, 1), api.understood.map { it.second })
  }

  @Test
  fun `a refused change of source leaves the question of the film that stays able to answer`() = runTest {
    val api = FakeApi().also { it.descriptor = soundDescriptor() }
    val controller = PlaybackController(api, backgroundScope, { 0L }, subtitlesCapabilities())
    controller.start("src", "file:a", "A", "a", resume = false, subtitlePreference = "cs")
    runCurrent()
    controller.onPlayerReady()
    controller.onPlaying()
    controller.onPlayerPosition(5.0)
    api.failStart = true
    controller.switchSource("other")
    runCurrent()
    assertTrue(controller.state.value.switchKept != 0)
    assertTrue(controller.state.value.offersSound)
    controller.sayUnderstood(true)
    runCurrent()
    assertEquals(SubtitleChoice.Off, controller.state.value.subtitle)
  }

  @Test
  fun `saying it posts the sound and the answer, turns the automatic subtitle off and keeps a forced one`() = runTest {
    val plainApi = FakeApi().also { it.descriptor = soundDescriptor() }
    val plain = PlaybackController(plainApi, backgroundScope, { 0L }, subtitlesCapabilities())
    plain.start("src", "file:a", "A", "a", resume = false, subtitlePreference = "cs")
    runCurrent()
    plain.sayUnderstood(true)
    runCurrent()

    assertEquals(listOf(Triple("p1", 0, true)), plainApi.understood)
    assertTrue(plain.state.value.audioTrack?.said == true)
    assertEquals(SubtitleChoice.Off, plain.state.value.subtitle)
    assertTrue(plain.state.value.soundNoticed > 0)

    val forcedApi = FakeApi().also {
      it.descriptor = soundDescriptor(subtitles = """[{"index":0,"language":"cs","codec":"subrip","forced":true}]""")
    }
    val forced = PlaybackController(forcedApi, backgroundScope, { 0L }, subtitlesCapabilities())
    forced.start("src", "file:a", "A", "a", resume = false, subtitlePreference = "cs")
    runCurrent()
    forced.sayUnderstood(true)
    runCurrent()

    assertEquals(SubtitleChoice.Embedded(0), forced.state.value.subtitle)
  }

  @Test
  fun `saying it leaves a subtitle the viewer picked and taking it back restores an automatic addon without offering again`() = runTest {
    val pickedApi = FakeApi().also {
      it.descriptor = soundDescriptor(
        subtitles = """[{"index":0,"language":"cs","codec":"subrip"},{"index":1,"language":"cs","codec":"subrip","forced":true}]""",
      )
    }
    val picked = PlaybackController(pickedApi, backgroundScope, { 0L }, subtitlesCapabilities())
    picked.start("src", "file:a", "A", "a", resume = false, subtitlePreference = "cs")
    runCurrent()
    picked.selectSubtitle(SubtitleChoice.Embedded(0))
    runCurrent()
    picked.sayUnderstood(true)
    runCurrent()
    assertEquals(SubtitleChoice.Embedded(0), picked.state.value.subtitle)

    val addon = AddonSubtitleDto(subtitleId = "sid", lang = "cs", addonName = "OpenSubtitles")
    val addonApi = FakeApi().also {
      it.descriptor = soundDescriptor(
        audio = """[{"index":0,"codec":"ac3","channels":2,"said":true}]""",
        subtitles = "[]",
        subtitleTrack = null,
      )
    }
    val addonController = PlaybackController(addonApi, backgroundScope, { 0L }, subtitlesCapabilities())
    addonController.start(
      "src", "file:a", "A", "a",
      resume = false,
      subtitles = listOf(addon),
      subtitlePreference = "cs",
    )
    runCurrent()
    assertEquals(SubtitleChoice.Off, addonController.state.value.subtitle)

    addonController.sayUnderstood(false)
    runCurrent()

    assertEquals(listOf(Triple("p1", 0, false)), addonApi.understood)
    assertEquals(SubtitleChoice.Addon("sid"), addonController.state.value.subtitle)
    assertFalse(addonController.state.value.audioTrack?.said == true)
    assertFalse(addonController.state.value.offersSound)
    advanceTimeBy(15_000)
    runCurrent()
    assertFalse(addonController.state.value.offersSound)
  }

  @Test
  fun `a refused or unanswered answer leaves the sound and subtitle alone and says the track was kept`() = runTest {
    val gate = CompletableDeferred<Unit>()
    val api = FakeApi().also {
      it.descriptor = soundDescriptor()
      it.understoodGate = gate
      it.understoodFailure = IllegalStateException("the server said no")
    }
    val controller = PlaybackController(api, backgroundScope, { 0L }, subtitlesCapabilities())
    controller.start("src", "file:a", "A", "a", resume = false, subtitlePreference = "cs")
    runCurrent()

    controller.sayUnderstood(true)
    runCurrent()
    assertEquals(listOf(Triple("p1", 0, true)), api.understood)
    assertFalse(controller.state.value.audioTrack?.said == true)
    assertEquals(SubtitleChoice.Embedded(0), controller.state.value.subtitle)
    assertEquals(0, controller.state.value.trackKept)
    assertTrue(controller.state.value.offersSound)

    gate.complete(Unit)
    runCurrent()
    assertFalse(controller.state.value.audioTrack?.said == true)
    assertEquals(SubtitleChoice.Embedded(0), controller.state.value.subtitle)
    assertEquals(1, controller.state.value.trackKept)
    assertTrue(controller.state.value.offersSound)
  }
}

/** What one start asked the server for: a null language is one the account's settings decide. */
private data class StartLanguages(
  val audio: String?,
  val subtitle: String?,
  val subtitleOff: Boolean,
  val subtitleForced: Boolean? = null,
)
