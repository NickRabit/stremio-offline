@file:OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)

package cz.stremiooffline.tv.ui.player

import androidx.activity.ComponentActivity
import androidx.compose.foundation.focusable
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.size
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.assertIsNotFocused
import androidx.compose.ui.test.requestFocus
import androidx.compose.ui.unit.dp
import androidx.compose.ui.input.key.Key
import androidx.lifecycle.Lifecycle
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.pressKey
import cz.stremiooffline.tv.data.ApiError
import cz.stremiooffline.tv.data.ApiFailure
import cz.stremiooffline.tv.data.ClientCapabilitiesDto
import cz.stremiooffline.tv.data.PlaybackDescriptorDto
import cz.stremiooffline.tv.data.StreamDto
import cz.stremiooffline.tv.data.StreamSourceDto
import cz.stremiooffline.tv.playback.WAKE_NETWORK_WAITS_MS
import cz.stremiooffline.tv.ui.FakeTvApi
import cz.stremiooffline.tv.ui.catalog.TagSourcesPanel
import cz.stremiooffline.tv.ui.catalog.sourceRowTag
import cz.stremiooffline.tv.ui.detail.PlayTarget
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * The server forgets a listed source id 30 minutes after listing it. The player's Sources panel
 * holds the rows its episode started with, so a choice made late in a long play must not hand the
 * server an id it no longer knows.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class PlayerExpiredSourcesTest {

  @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

  private val alpha = StreamDto(sourceId = "srcA", kind = "remote", playable = true, name = "small", title = "Czech 1 GB", addonKey = "alpha", addonName = "Alpha", stableKey = "keyA")
  private val beta = StreamDto(sourceId = "srcB", kind = "remote", playable = true, name = "big", title = "Czech 8 GB", addonKey = "beta", addonName = "Beta", stableKey = "keyB")
  private var now = 1_000_000L

  /** Counted down once a test is over, so the requests it held do not outlive it. */
  private val testOver = java.util.concurrent.CountDownLatch(1)

  @After fun reset() {
    PlayerLeave.requested = false
    testOver.countDown()
  }

  /** A title whose addon now lists the alpha row under a new id, as the server does once the old one expired. */
  private open inner class RelistingApi : FakeTvApi() {
    // The stream is never answered. Left to the real network it failed whenever the lookup of its
    // host did, and the restart or the error that follows raced what the tests count.
    override val http: okhttp3.OkHttpClient = okhttp3.OkHttpClient.Builder().addInterceptor {
      testOver.await()
      throw java.io.IOException("test finished")
    }.build()

    init {
      streamSourcesValues["movie:tt1"] = listOf(StreamSourceDto("alpha", "Alpha"))
    }

    fun relist(id: String) {
      addonStreams["movie:tt1|alpha"] = listOf(
        StreamDto(sourceId = id, kind = "remote", playable = true, name = "small", title = "Czech 1 GB", addonKey = "alpha", addonName = "Alpha", stableKey = "keyA"),
      )
    }
  }

  /** Every id in [expired] is refused the way the server refuses an id it dropped. */
  private open inner class ExpiringApi(val expired: MutableSet<String>, private val status: Int = 410) : RelistingApi() {
    fun relistBeta(id: String) {
      streamSourcesValues["movie:tt1"] = listOf(StreamSourceDto("alpha", "Alpha"), StreamSourceDto("beta", "Beta"))
      addonStreams["movie:tt1|beta"] = listOf(
        StreamDto(sourceId = id, kind = "remote", playable = true, name = "big", title = "Czech 8 GB", addonKey = "beta", addonName = "Beta", stableKey = "keyB"),
      )
    }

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
      startedSources += sourceId
      startedTimes += time
      startedSubtitleIds += subtitleIds
      if (sourceId in expired) throw ApiError(ApiFailure.NotFound, serverMessage = "Media resource expired or unavailable. Select the source again.", status = status)
      return PlaybackDescriptorDto(id = "p$sourceId", url = "stream.mp4")
    }
  }

  /** The TV going to standby and waking: the player gives its session up and asks for a new one. */
  private fun standbyAndBack() {
    PlayerLeave.requested = true
    compose.activityRule.scenario.moveToState(Lifecycle.State.CREATED)
    compose.waitForIdle()
    compose.activityRule.scenario.moveToState(Lifecycle.State.RESUMED)
    compose.waitForIdle()
  }

  private fun mount(api: FakeTvApi, resume: Boolean = false, stableKey: String? = null) {
    compose.setContent {
      PlayerScreen(
        api = api,
        target = PlayTarget(
          key = "movie:tt1",
          title = "It",
          resume = resume,
          sourceId = "srcB",
          stableKey = stableKey,
          subtitleType = "movie",
          subtitleTarget = "tt1",
          catalogue = true,
        ),
        onExit = {},
        sources = listOf(alpha, beta),
        clock = { now },
      )
    }
    compose.waitForIdle()
  }

  private fun press(key: Key) {
    compose.onRoot().performKeyInput { pressKey(key) }
    compose.waitForIdle()
  }

  private fun openSources() {
    press(Key.DirectionRight)
    press(Key.DirectionRight)
    press(Key.DirectionRight)
    compose.onNodeWithTag(TAG_OSD_SOURCES).assertIsFocused()
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagSourcesPanel).assertExists()
  }

  /** After a choice the remote is back on the Sources button. */
  private fun reopenSources() {
    compose.onNodeWithTag(TAG_OSD_SOURCES).assertIsFocused()
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagSourcesPanel).assertExists()
  }

  /** The playing beta row leads the panel; alpha is the row below it. */
  private fun chooseAlpha() {
    press(Key.DirectionDown)
    compose.onNodeWithTag(sourceRowTag(1)).assertIsFocused()
    press(Key.DirectionCenter)
  }

  @Test
  fun `a film started from a detail left open too long resumes under its new id`() {
    val gate = kotlinx.coroutines.CompletableDeferred<Unit>()
    val api = ExpiringApi(expired = mutableSetOf("srcB")).apply { relistBeta("srcB2") }
    api.streamsGates["movie:tt1|beta"] = gate
    api.progressValues["movie:tt1"] = cz.stremiooffline.tv.data.ProgressDto(position = 1_190.0, duration = 5_217.0)
    mount(api, resume = true, stableKey = "keyB")
    compose.waitUntil(5_000) { api.startedSources.isNotEmpty() }
    // The addons take a while; the empty player reports its zero several times meanwhile.
    compose.mainClock.advanceTimeBy(1_000)
    compose.waitForIdle()
    gate.complete(Unit)
    compose.waitUntil(5_000) { api.startedSources.size == 2 }

    assertEquals(listOf("srcB", "srcB2"), api.startedSources)
    assertEquals(listOf(1_190.0, 1_190.0), api.startedTimes)
  }

  @Test
  fun `the renewed source starts without waiting for a slow addon`() {
    val api = ExpiringApi(expired = mutableSetOf("srcB")).apply { relist("srcA2"); relistBeta("srcB2") }
    api.progressValues["movie:tt1"] = cz.stremiooffline.tv.data.ProgressDto(position = 1_190.0, duration = 5_217.0)
    api.streamsGates["movie:tt1|alpha"] = kotlinx.coroutines.CompletableDeferred()

    mount(api, resume = true, stableKey = "keyB")
    compose.waitUntil(5_000) { api.startedSources.size == 2 }

    assertEquals(listOf("srcB", "srcB2"), api.startedSources)
    assertEquals(1_190.0, api.startedTimes.last(), 0.001)
    assertEquals(listOf("movie:tt1|beta"), api.streamsCompleted)
    assertEquals("Only the addon of the source is asked", listOf("movie:tt1|beta"), api.streamsRequests)
  }

  @Test
  fun `a refused switch starts its renewed row without waiting for a slow addon`() {
    val api = ExpiringApi(expired = mutableSetOf("srcA")).apply { relist("srcA2"); relistBeta("srcB2") }
    api.streamsGates["movie:tt1|beta"] = kotlinx.coroutines.CompletableDeferred()
    mount(api)

    openSources()
    chooseAlpha()
    compose.waitUntil(5_000) { api.startedSources.size == 3 }

    assertEquals(listOf("srcB", "srcA", "srcA2"), api.startedSources)
    assertEquals(listOf("movie:tt1|alpha"), api.streamsCompleted)
    // The new row is the playing one: it leads the panel, and beta is there to go back to.
    compose.waitForIdle()
    reopenSources()
    compose.onNodeWithTag(sourceRowTag(0)).assertTextContains("Alpha")
    press(Key.DirectionDown)
    press(Key.DirectionCenter)
    compose.waitUntil(5_000) { api.startedSources.size == 4 }
    assertEquals("srcB", api.startedSources.last())
  }

  private fun release(id: String, key: String, title: String) = StreamDto(
    sourceId = id, kind = "remote", playable = true, name = "1080p", title = title, addonKey = "beta", addonName = "Beta", stableKey = key,
  )

  /** Beta's own version is gone from the lists; [left] is what its addon names now. */
  private fun mountGone(expired: MutableSet<String>, left: List<StreamDto>, chosen: MutableList<StreamDto> = mutableListOf(), api: ExpiringApi = ExpiringApi(expired)): ExpiringApi {
    api.streamSourcesValues["movie:tt1"] = listOf(StreamSourceDto("beta", "Beta"))
    api.addonStreams["movie:tt1|beta"] = left
    api.progressValues["movie:tt1"] = cz.stremiooffline.tv.data.ProgressDto(position = 1_190.0, duration = 5_217.0)
    compose.setContent {
      PlayerScreen(
        api = api,
        target = PlayTarget(
          key = "movie:tt1", title = "It", resume = true, sourceId = "gone", stableKey = "keyGone",
          subtitleType = "movie", subtitleTarget = "tt1", catalogue = true,
        ),
        onExit = {},
        sources = listOf(release("gone", "keyGone", "It Czech 8 GB")),
        onSourceChosen = { chosen += it },
        clock = { now },
      )
    }
    compose.waitForIdle()
    return api
  }

  @Test
  fun `a source no list names any more gives way to a similar version at the same place, and says so`() {
    val chosen = mutableListOf<StreamDto>()
    val api = mountGone(mutableSetOf("gone"), listOf(release("en", "keyEn", "It English 8 GB"), release("cs", "keyCs", "It Czech 6 GB")), chosen)
    compose.waitUntil(20_000) { api.startedSources.size == 2 }
    compose.waitForIdle()

    assertEquals(listOf("gone", "cs"), api.startedSources)
    assertEquals(1_190.0, api.startedTimes.last(), 0.001)
    assertEquals("not a pick by hand, so later episodes keep their own rule", emptyList<StreamDto>(), chosen)
    compose.onNodeWithTag(TAG_OVERLAY_SOURCE_REPLACED).assertExists()
  }

  @Test
  fun `a silent addon gets every try before another addon's version stands in`() {
    val api = mountGone(mutableSetOf("gone"), emptyList())
    api.streamSourcesValues["movie:tt1"] = listOf(StreamSourceDto("beta", "Beta"), StreamSourceDto("alpha", "Alpha"))
    api.addonStreams["movie:tt1|alpha"] = listOf(release("other", "keyOther", "It Czech 8 GB").copy(addonKey = "alpha", addonName = "Alpha"))
    compose.mainClock.advanceTimeBy(20_000)
    compose.waitForIdle()
    assertEquals(listOf("gone"), api.startedSources)

    api.addonStreams["movie:tt1|beta"] = listOf(release("back", "keyGone", "It Czech 8 GB"))
    compose.mainClock.advanceTimeBy(60_000)
    compose.waitForIdle()
    assertEquals(listOf("gone", "back"), api.startedSources)
    compose.onNodeWithTag(TAG_OVERLAY_SOURCE_REPLACED).assertDoesNotExist()
  }

  @Test
  fun `a TV put to sleep while the similar version is prepared plays it as its own version after the wake`() {
    val gate = kotlinx.coroutines.CompletableDeferred<Unit>()
    var held = false
    val api = object : ExpiringApi(mutableSetOf("gone")) {
      override suspend fun settings(): cz.stremiooffline.tv.data.SettingsResponse {
        if (startedSources.isNotEmpty() && !held) {
          held = true
          gate.await()
        }
        return super.settings()
      }
    }
    mountGone(mutableSetOf("gone"), listOf(release("cs", "keyCs", "It Czech 6 GB")), api = api)
    compose.waitUntil(20_000) { held }
    standbyAndBack()
    gate.complete(Unit)
    compose.waitUntil(20_000) { api.startedSources.size == 2 }
    compose.waitForIdle()

    assertEquals(listOf("gone", "cs"), api.startedSources)
    compose.onNodeWithTag(TAG_OVERLAY_SOURCE_REPLACED).assertExists()
  }

  @Test
  fun `a similar version that is refused too is not replaced again`() {
    val api = mountGone(mutableSetOf("gone", "cs", "cs2"), listOf(release("cs", "keyCs", "It Czech 6 GB"), release("cs2", "keyCs2", "It Czech 5 GB")))
    compose.waitUntil(20_000) { api.startedSources.size == 2 }
    compose.mainClock.advanceTimeBy(90_000)
    compose.waitForIdle()

    assertEquals(listOf("gone", "cs"), api.startedSources)
    assertEquals(1, compose.onAllNodesWithText("Try again").fetchSemanticsNodes().size)
  }

  @Test
  fun `only a version in another language left starts nothing by itself`() {
    val api = mountGone(mutableSetOf("gone"), listOf(release("en", "keyEn", "It English 8 GB")))
    compose.mainClock.advanceTimeBy(90_000)
    compose.waitForIdle()

    assertEquals(listOf("gone"), api.startedSources)
    assertEquals(1, compose.onAllNodesWithText("Try again").fetchSemanticsNodes().size)
  }

  @Test
  fun `a panel opened while the list is fresh asks nothing again`() {
    val api = RelistingApi().apply { relist("srcA2") }
    mount(api)
    now += 19 * 60_000L

    openSources()

    assertTrue(api.streamSourcesRequests.isEmpty())
    chooseAlpha()
    assertEquals(listOf("srcB", "srcA"), api.startedSources)
  }

  @Test
  fun `a panel opened after the list grew old reads the title again and starts the row under its new id`() {
    val api = RelistingApi().apply { relist("srcA2") }
    mount(api)
    now += 21 * 60_000L

    openSources()
    compose.waitUntil(5_000) { api.streamsCompleted.isNotEmpty() }
    compose.waitForIdle()

    assertEquals(listOf("movie:tt1"), api.streamSourcesRequests)
    chooseAlpha()
    compose.waitUntil(5_000) { api.startedSources.size == 2 }
    assertEquals(listOf("srcB", "srcA2"), api.startedSources)
  }

  @Test
  fun `a row the new listing lost does not make every later open read the title again`() {
    val api = RelistingApi().apply { relist("srcA2") }
    // Beta is never listed again, so it keeps the time it was first offered at.
    mount(api)
    now += 21 * 60_000L
    openSources()
    compose.waitUntil(5_000) { api.streamsCompleted.isNotEmpty() }
    compose.runOnUiThread { compose.activity.onBackPressedDispatcher.onBackPressed() }
    compose.waitForIdle()
    compose.onNodeWithTag(TAG_OSD_SOURCES).assertIsFocused()

    now += 60_000L
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagSourcesPanel).assertExists()
    assertEquals(listOf("movie:tt1"), api.streamSourcesRequests)
  }

  @Test
  fun `a switch refused as expired asks its addon again and starts the same row once more`() {
    val api = ExpiringApi(expired = mutableSetOf("srcA")).apply { relist("srcA2") }
    mount(api)

    openSources()
    chooseAlpha()
    compose.waitUntil(5_000) { api.startedSources.size == 3 }
    compose.waitForIdle()

    assertEquals(listOf("srcB", "srcA", "srcA2"), api.startedSources)
    assertEquals("Only the row's own addon is asked", listOf("movie:tt1|alpha"), api.streamsRequests)
    assertEquals(0, compose.onAllNodesWithText("Try again").fetchSemanticsNodes().size)
  }

  @Test
  fun `an expired switch is looked up again only once, then the playing source stays and a new choice looks it up again`() {
    val api = ExpiringApi(expired = mutableSetOf("srcA", "srcA2")).apply { relist("srcA2") }
    mount(api)

    openSources()
    chooseAlpha()
    compose.waitUntil(5_000) { api.startedSources.size == 3 }
    compose.waitForIdle()
    assertEquals(listOf("srcB", "srcA", "srcA2"), api.startedSources)
    // The running session was never closed for a start that did not happen.
    assertTrue(api.deletedIds.isEmpty())
    assertEquals(0, compose.onAllNodesWithText("Try again").fetchSemanticsNodes().size)
    compose.onNodeWithTag(TAG_OVERLAY_SOURCE_KEPT).assertExists()

    api.relist("srcA3")
    reopenSources()
    chooseAlpha()
    compose.waitUntil(5_000) { api.startedSources.size == 5 }
    compose.waitForIdle()

    assertEquals(listOf("srcB", "srcA", "srcA2", "srcA2", "srcA3"), api.startedSources)
    assertEquals(listOf("psrcB"), api.deletedIds)
  }

  @Test
  fun `a switch the fresh list cannot find keeps the playing source running and says so`() {
    // Alpha is not listed again: its addon timed out or no longer offers the row.
    val api = ExpiringApi(expired = mutableSetOf("srcA"))
    mount(api)

    openSources()
    chooseAlpha()
    compose.waitUntil(5_000) { api.streamsCompleted.isNotEmpty() }
    compose.waitForIdle()

    assertEquals(listOf("srcB", "srcA"), api.startedSources)
    assertTrue(api.deletedIds.isEmpty())
    assertEquals(0, compose.onAllNodesWithText("Try again").fetchSemanticsNodes().size)
    compose.onNodeWithTag(TAG_OVERLAY_SOURCE_KEPT).assertExists()
    // The session is still there, so the Sources button still acts on it.
    compose.onNodeWithTag(TAG_OSD_SOURCES).assertExists()
  }

  @Test
  fun `a renewal that found nothing is asked again at the next open`() {
    val api = RelistingApi()
    mount(api)
    now += 21 * 60_000L
    openSources()
    compose.waitUntil(5_000) { api.streamsCompleted.isNotEmpty() }
    compose.runOnUiThread { compose.activity.onBackPressedDispatcher.onBackPressed() }
    compose.waitForIdle()
    compose.onNodeWithTag(TAG_OSD_SOURCES).assertIsFocused()

    now += 60_000L
    api.relist("srcA2")
    press(Key.DirectionCenter)
    compose.waitUntil(5_000) { api.streamSourcesRequests.size == 2 }
  }

  @Test
  fun `a later choice wins over one still reading the account`() {
    val gamma = StreamDto(sourceId = "srcG", kind = "remote", playable = true, name = "mid", title = "Czech 4 GB", addonKey = "gamma", addonName = "Gamma", stableKey = "keyG")
    val api = RelistingApi()
    compose.setContent {
      PlayerScreen(
        api = api,
        target = PlayTarget(key = "movie:tt1", title = "It", resume = false, sourceId = "srcB", subtitleType = "movie", subtitleTarget = "tt1", catalogue = true),
        onExit = {},
        sources = listOf(alpha, beta, gamma),
        clock = { now },
      )
    }
    compose.waitForIdle()
    val gate = kotlinx.coroutines.CompletableDeferred<Unit>()
    api.settingsReadGate = gate

    openSources()
    chooseAlpha()
    reopenSources()
    press(Key.DirectionDown)
    press(Key.DirectionDown)
    compose.onNodeWithTag(sourceRowTag(2)).assertIsFocused()
    press(Key.DirectionCenter)
    gate.complete(Unit)
    compose.waitUntil(5_000) { api.startedSources.size >= 2 }
    compose.waitForIdle()

    assertEquals(listOf("srcB", "srcG"), api.startedSources)
  }

  @Test
  fun `coming back from standby late in a play finds the playing row again and resumes it`() {
    val api = ExpiringApi(expired = mutableSetOf()).apply { relist("srcA2"); relistBeta("srcB2") }
    mount(api)
    api.expired += "srcB"

    standbyAndBack()
    compose.waitUntil(5_000) { api.startedSources.size == 3 }
    compose.waitForIdle()

    assertEquals(listOf("srcB", "srcB", "srcB2"), api.startedSources)
    assertEquals("Only the row's own addon is asked", listOf("movie:tt1|beta"), api.streamsRequests)
    assertEquals(0, compose.onAllNodesWithText("Try again").fetchSemanticsNodes().size)
  }

  @Test
  fun `an id the server forgot altogether is looked up again like an expired one`() {
    val api = ExpiringApi(expired = mutableSetOf(), status = 404).apply { relist("srcA2"); relistBeta("srcB2") }
    mount(api)
    api.expired += "srcB"

    standbyAndBack()
    compose.waitUntil(5_000) { api.startedSources.size == 3 }

    assertEquals(listOf("srcB", "srcB", "srcB2"), api.startedSources)
  }

  @Test
  fun `a playing row the fresh list lost is looked for again for a while, then said, and Try again looks it up again`() {
    val api = ExpiringApi(expired = mutableSetOf()).apply { relist("srcA2") }
    mount(api)
    api.expired += "srcB"

    standbyAndBack()
    compose.waitUntil(5_000) { api.streamsCompleted.isNotEmpty() }
    compose.waitForIdle()
    assertEquals(listOf("srcB", "srcB"), api.startedSources)
    // Incident 2026-12-09: the lookup found nothing while the provider was paused and ended
    // silently, so every Try again did nothing at all.
    compose.onNodeWithText("Looking for the source again…").assertExists()
    val firstLookups = api.streamsCompleted.size

    passSeconds(70)
    assertEquals(firstLookups * RENEW_PLAYING_WAITS_MS.size, api.streamsCompleted.size)
    compose.onNodeWithText("The source could not be found again. Try again, or go back and choose another source.").assertExists()
    assertEquals(0, compose.onAllNodesWithText("Looking for the source again…").fetchSemanticsNodes().size)
    val asked = api.streamsCompleted.size
    passSeconds(60)
    assertEquals("the looking is bounded", asked, api.streamsCompleted.size)

    api.relistBeta("srcB3")
    compose.onNodeWithText("Try again").assertIsFocused()
    press(Key.DirectionCenter)
    compose.waitUntil(5_000) { api.startedSources.size == 3 }

    assertEquals(listOf("srcB", "srcB", "srcB3"), api.startedSources)
  }

  @Test
  fun `a playing row a paused provider lists again a little later is resumed without the viewer`() {
    val api = ExpiringApi(expired = mutableSetOf()).apply { relist("srcA2") }
    mount(api)
    api.expired += "srcB"

    standbyAndBack()
    compose.waitUntil(5_000) { api.streamsCompleted.isNotEmpty() }
    compose.waitForIdle()
    api.relistBeta("srcB2")
    passSeconds(6)
    compose.waitUntil(5_000) { api.startedSources.size == 3 }
    compose.waitForIdle()

    assertEquals(listOf("srcB", "srcB", "srcB2"), api.startedSources)
    assertEquals(0, compose.onAllNodesWithText("Try again").fetchSemanticsNodes().size)
    assertEquals(0, compose.onAllNodesWithText("Looking for the source again…").fetchSemanticsNodes().size)
  }

  // Review: a standby during the lookup left the allowed retry spent, so the wake showed the
  // generic error instead of looking the row up again.
  @Test
  fun `a standby during the lookup looks the row up again on its own after the wake`() {
    val api = ExpiringApi(expired = mutableSetOf()).apply { relist("srcA2") }
    mount(api)
    api.expired += "srcB"
    standbyAndBack()
    compose.waitUntil(5_000) { api.streamsCompleted.isNotEmpty() }
    compose.onNodeWithText("Looking for the source again…").assertExists()

    api.relistBeta("srcB2")
    standbyAndBack()
    compose.waitUntil(5_000) { "srcB2" in api.startedSources }
    compose.waitForIdle()

    assertEquals("srcB2", api.startedSources.last())
    assertEquals(0, compose.onAllNodesWithText("Looking for the source again…").fetchSemanticsNodes().size)
    assertEquals(0, compose.onAllNodesWithText("Try again").fetchSemanticsNodes().size)
  }

  // DeepSeek review: a standby after the row was found, while the account was still being read,
  // made the wake resend the dead id, and the spent retry left the generic error up.
  @Test
  fun `a standby while a found row is still being handed over looks it up again after the wake`() {
    val api = object : ExpiringApi(expired = mutableSetOf()) {
      var gate: kotlinx.coroutines.CompletableDeferred<Unit>? = null
      // Only the read that follows the lookup's list is held: the found row's hand-over.
      override suspend fun settings(): cz.stremiooffline.tv.data.SettingsResponse {
        if (streamsCompleted.isNotEmpty()) gate?.await()
        return super.settings()
      }
    }.apply { relist("srcA2") }
    mount(api)
    api.expired += "srcB"
    api.relistBeta("srcB2")
    api.gate = kotlinx.coroutines.CompletableDeferred()

    standbyAndBack()
    compose.waitUntil(5_000) { api.streamsCompleted.isNotEmpty() }
    compose.waitForIdle()
    assertTrue("the row is not started before the account is read", "srcB2" !in api.startedSources)

    standbyAndBack()
    api.gate!!.complete(Unit)
    compose.waitUntil(5_000) { "srcB2" in api.startedSources }
    compose.waitForIdle()

    assertEquals("srcB2", api.startedSources.last())
    assertEquals(0, compose.onAllNodesWithText("Try again").fetchSemanticsNodes().size)
  }

  @Test
  fun `a lookup that gave up says so only until the next start, and a wake looks again`() {
    val api = ExpiringApi(expired = mutableSetOf()).apply { relist("srcA2") }
    mount(api)
    api.expired += "srcB"
    standbyAndBack()
    compose.waitUntil(5_000) { api.streamsCompleted.isNotEmpty() }
    passSeconds(70)
    compose.onNodeWithText("The source could not be found again. Try again, or go back and choose another source.").assertExists()

    api.relistBeta("srcB3")
    standbyAndBack()
    compose.waitUntil(5_000) { "srcB3" in api.startedSources }
    compose.waitForIdle()

    assertEquals(0, compose.onAllNodesWithText("The source could not be found again. Try again, or go back and choose another source.").fetchSemanticsNodes().size)
    assertEquals(0, compose.onAllNodesWithText("Try again").fetchSemanticsNodes().size)
  }

  private val gamma = StreamDto(sourceId = "srcG", kind = "remote", playable = true, name = "mid", title = "Czech 4 GB", addonKey = "gamma", addonName = "Gamma", stableKey = "keyG")

  /** Alpha's start is held until [alphaAnswer] lets it fail the way an expired id does. */
  private inner class HeldAlphaApi : RelistingApi() {
    val alphaAnswer = kotlinx.coroutines.CompletableDeferred<Unit>()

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
      startedSources += sourceId
      if (sourceId == "srcA") {
        alphaAnswer.await()
        throw ApiError(ApiFailure.NotFound, serverMessage = "Media resource expired or unavailable. Select the source again.", status = 410)
      }
      return PlaybackDescriptorDto(id = "p$sourceId", url = "stream.mp4")
    }
  }

  private fun mountThree(api: FakeTvApi) {
    compose.setContent {
      PlayerScreen(
        api = api,
        target = PlayTarget(key = "movie:tt1", title = "It", resume = false, sourceId = "srcB", subtitleType = "movie", subtitleTarget = "tt1", catalogue = true),
        onExit = {},
        sources = listOf(alpha, beta, gamma),
        clock = { now },
      )
    }
    compose.waitForIdle()
  }

  @Test
  fun `the refusal of an older choice does not cancel a newer one`() {
    val api = HeldAlphaApi()
    mountThree(api)

    openSources()
    chooseAlpha()
    compose.waitUntil(5_000) { "srcA" in api.startedSources }
    val gate = kotlinx.coroutines.CompletableDeferred<Unit>()
    api.settingsReadGate = gate
    reopenSources()
    press(Key.DirectionDown)
    press(Key.DirectionDown)
    compose.onNodeWithTag(sourceRowTag(2)).assertIsFocused()
    press(Key.DirectionCenter)
    // Alpha is refused while gamma still reads the account.
    api.alphaAnswer.complete(Unit)
    compose.waitForIdle()
    gate.complete(Unit)
    compose.waitUntil(5_000) { "srcG" in api.startedSources }
    compose.waitForIdle()

    assertEquals(listOf("srcB", "srcA", "srcG"), api.startedSources)
    assertEquals(listOf("psrcB"), api.deletedIds)
    compose.onNodeWithTag(TAG_OVERLAY_SOURCE_KEPT).assertDoesNotExist()
  }

  @Test
  fun `a switch still reading the account when the TV sleeps starts nothing, and the wake resumes what played`() {
    val api = RelistingApi()
    mount(api)
    val gate = kotlinx.coroutines.CompletableDeferred<Unit>()
    api.settingsReadGate = gate

    openSources()
    chooseAlpha()
    PlayerLeave.requested = true
    compose.activityRule.scenario.moveToState(Lifecycle.State.CREATED)
    compose.waitForIdle()
    gate.complete(Unit)
    compose.waitForIdle()
    assertEquals(listOf("srcB"), api.startedSources)

    compose.activityRule.scenario.moveToState(Lifecycle.State.RESUMED)
    compose.waitUntil(5_000) { api.startedSources.size == 2 }
    assertEquals(listOf("srcB", "srcB"), api.startedSources)
  }

  /** Alpha's start is held and then succeeds. */
  private inner class HeldAlphaSuccessApi : RelistingApi() {
    val alphaAnswer = kotlinx.coroutines.CompletableDeferred<Unit>()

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
      startedSources += sourceId
      if (sourceId == "srcA") alphaAnswer.await()
      return PlaybackDescriptorDto(id = "p$sourceId", url = "stream.mp4")
    }
  }

  @Test
  fun `choosing the playing row again gives up a switch still on its way`() {
    val api = HeldAlphaSuccessApi()
    mount(api)

    openSources()
    chooseAlpha()
    compose.waitUntil(5_000) { "srcA" in api.startedSources }
    reopenSources()
    compose.onNodeWithTag(sourceRowTag(0)).assertIsFocused()
    press(Key.DirectionCenter)
    api.alphaAnswer.complete(Unit)
    compose.waitUntil(5_000) { "psrcA" in api.deletedIds }
    compose.waitForIdle()

    assertEquals(listOf("psrcA"), api.deletedIds)
    assertEquals(listOf("srcB", "srcA"), api.startedSources)
  }

  @Test
  fun `the playing row read again under a new id is still the one that plays`() {
    val api = ExpiringApi(expired = mutableSetOf()).apply { relist("srcA2"); relistBeta("srcB2") }
    mount(api)
    now += 21 * 60_000L

    openSources()
    compose.waitUntil(5_000) { api.streamsCompleted.size == 2 }
    compose.waitForIdle()
    // The playing beta row still leads the panel; choosing it only closes the panel.
    compose.onNodeWithTag(sourceRowTag(0)).assertIsFocused()
    press(Key.DirectionCenter)
    compose.waitForIdle()

    assertEquals(listOf("srcB"), api.startedSources)
  }

  @Test
  fun `waking late on a media-server version resumes it with the subtitle ids of its new listing`() {
    val context = cz.stremiooffline.tv.data.RemoteItemContext("rlibA", "iA", "ms1", "remote:rlibA:iA")
    val old = StreamDto(sourceId = "old1", kind = "remote", playable = true, name = "Version ms1", remoteItem = context,
      subtitles = listOf(cz.stremiooffline.tv.data.AddonSubtitleDto(subtitleId = "subOld", lang = "cs")))
    val api = ExpiringApi(expired = mutableSetOf()).apply {
      remoteSourcesValue = listOf(old.copy(sourceId = "new1", subtitles = listOf(cz.stremiooffline.tv.data.AddonSubtitleDto(subtitleId = "subNew", lang = "cs"))))
    }
    compose.setContent {
      PlayerScreen(
        api = api,
        target = PlayTarget(key = "remote:rlibA:iA", title = "Heat", resume = false, sourceId = "old1", remoteItem = context, remoteSources = listOf(old)),
        onExit = {},
        sources = listOf(old),
        clock = { now },
      )
    }
    compose.waitForIdle()
    compose.waitUntil(5_000) { api.startedSources.isNotEmpty() }
    // The TV slept past the listing's lifetime: the id and its subtitle ids are gone.
    api.expired += "old1"

    standbyAndBack()
    compose.waitUntil(5_000) { "new1" in api.startedSources }
    compose.waitForIdle()

    assertEquals("new1", api.startedSources.last())
    assertEquals(listOf("subNew"), api.startedSubtitleIds.last())
  }

  @Test
  fun `a refused switch to a local copy after a fresh list leaves the addon marked as playing`() {
    val local = StreamDto(sourceId = "", kind = "library", playable = true, localPath = "Filmy/Heat.mkv", libraryName = "Filmy",
      behaviorHints = cz.stremiooffline.tv.data.BehaviorHintsDto(filename = "Heat.mkv"))
    val api = ExpiringApi(expired = mutableSetOf("src:Filmy/Heat.mkv")).apply { relist("srcA2"); relistBeta("srcB2") }
    compose.setContent {
      PlayerScreen(
        api = api,
        target = PlayTarget(key = "movie:tt1", title = "It", resume = false, sourceId = "srcB", subtitleType = "movie", subtitleTarget = "tt1", catalogue = true),
        onExit = {},
        sources = listOf(beta, alpha, local),
        clock = { now },
      )
    }
    compose.waitForIdle()
    now += 21 * 60_000L
    openSources()
    compose.waitUntil(5_000) { api.streamsCompleted.size == 2 }
    compose.waitForIdle()
    // Beta plays and leads the panel under its new id; the local copy is the last row.
    press(Key.DirectionDown)
    press(Key.DirectionDown)
    compose.onNodeWithTag(sourceRowTag(2)).assertIsFocused()
    press(Key.DirectionCenter)
    compose.waitUntil(5_000) { "src:Filmy/Heat.mkv" in api.startedSources }
    compose.waitForIdle()
    compose.onNodeWithTag(TAG_OVERLAY_SOURCE_KEPT).assertExists()

    // The addon still leads as the playing row; the refused file is a row to try again.
    reopenSources()
    compose.onNodeWithTag(sourceRowTag(0)).assertIsFocused()
    compose.onNodeWithTag(sourceRowTag(0)).assertTextContains("Beta")
    press(Key.DirectionDown)
    press(Key.DirectionDown)
    press(Key.DirectionCenter)
    compose.waitUntil(5_000) { api.startedSources.size == 3 }
    assertEquals(listOf("srcB", "src:Filmy/Heat.mkv", "src:Filmy/Heat.mkv"), api.startedSources)
  }

  @Test
  fun `a playing row still being looked up when the TV sleeps again starts nothing until the wake`() {
    val api = ExpiringApi(expired = mutableSetOf()).apply { relist("srcA2"); relistBeta("srcB2") }
    mount(api)
    api.expired += "srcB"
    val gate = kotlinx.coroutines.CompletableDeferred<Unit>()
    api.settingsReadGate = gate

    standbyAndBack()
    compose.waitUntil(5_000) { api.startedSources.size == 2 }
    compose.waitForIdle()
    // Home while the playing row is still looked up again.
    PlayerLeave.requested = true
    compose.activityRule.scenario.moveToState(Lifecycle.State.CREATED)
    compose.waitForIdle()
    gate.complete(Unit)
    compose.waitForIdle()

    assertEquals(listOf("srcB", "srcB"), api.startedSources)
  }
  @Test
  fun `an addon row reached from a library file is found again after a long standby and resumed`() {
    val path = "Filmy/It.mkv"
    val file = StreamDto(sourceId = "", kind = "library", playable = true, localPath = path, libraryName = "Filmy",
      behaviorHints = cz.stremiooffline.tv.data.BehaviorHintsDto(filename = "It.mkv"))
    val api = ExpiringApi(expired = mutableSetOf()).apply {
      libraryTitleValues[path] = cz.stremiooffline.tv.data.LibraryTitleDto("movie", "tt1", name = "It")
    }
    // Home → library file: the shell hands over the file's own row and the addon rows its binding found.
    compose.setContent {
      PlayerScreen(
        api = api,
        target = PlayTarget(key = cz.stremiooffline.tv.playback.Progress.libraryKey(path), title = "It.mkv", resume = false, path = path),
        onExit = {},
        sources = listOf(file, alpha),
        clock = { now },
      )
    }
    compose.waitForIdle()
    compose.waitUntil(5_000) { api.startedSources.isNotEmpty() }

    openSources()
    compose.onNodeWithTag(sourceRowTag(0)).assertIsFocused()
    press(Key.DirectionDown)
    compose.onNodeWithTag(sourceRowTag(1)).assertIsFocused()
    compose.onNodeWithTag(sourceRowTag(1)).assertTextContains("Alpha")
    press(Key.DirectionCenter)
    compose.waitUntil(5_000) { "srcA" in api.startedSources }
    compose.waitForIdle()
    assertEquals(listOf("src:$path", "srcA"), api.startedSources)

    // A long standby: the alpha id expired and the addon lists the row under a new one.
    api.expired += "srcA"
    api.relist("srcA2")
    standbyAndBack()
    compose.waitUntil(5_000) { "srcA2" in api.startedSources }
    compose.waitForIdle()

    assertEquals(listOf("src:$path", "srcA", "srcA", "srcA2"), api.startedSources)
    assertEquals(listOf("movie:tt1"), api.streamSourcesRequests)
    assertEquals(0, compose.onAllNodesWithText("Try again").fetchSemanticsNodes().size)
  }

  /** The screen the player was opened from stays composed under it, with focusable controls. */
  private fun mountOver(api: FakeTvApi, target: PlayTarget, sources: List<StreamDto>) {
    compose.setContent {
      androidx.compose.foundation.layout.Box(androidx.compose.ui.Modifier.fillMaxSize()) {
        androidx.compose.foundation.layout.Box(
          androidx.compose.ui.Modifier.size(40.dp).testTag(TAG_BEHIND).focusable(),
        )
        PlayerScreen(api = api, target = target, onExit = {}, sources = sources, clock = { now })
      }
    }
    compose.waitForIdle()
  }

  /** After the wake the remote drives the player again, not the screen left under it. */
  private fun assertRemoteOnPlayer() {
    press(Key.DirectionDown)
    compose.onNodeWithTag(TAG_BEHIND).assertIsNotFocused()
    compose.onNodeWithTag(TAG_OSD_PLAY).assertIsFocused()
  }

  /** A library file whose id a long standby let expire: the wake's start is refused, and the
   *  file's new id is asked over the network while the error panel is up. */
  private inner class ExpiringFileApi : RelistingApi() {
    var minted = 0
    val renewal = kotlinx.coroutines.CompletableDeferred<Unit>()
    override suspend fun librarySource(path: String): cz.stremiooffline.tv.data.SourceDto {
      if (++minted > 1) renewal.await()
      return cz.stremiooffline.tv.data.SourceDto(sourceId = "file$minted")
    }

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
      startedSources += sourceId
      // A long standby: the id the file was minted under before the sleep is gone.
      if (sourceId == "file1" && startedSources.size > 1) throw ApiError(ApiFailure.NotFound, serverMessage = "Media resource expired or unavailable. Select the source again.", status = 410)
      return PlaybackDescriptorDto(id = "p$sourceId", url = "stream.mp4")
    }
  }

  /** Plays a library file, runs [beforeSleep], sleeps long enough for its id to expire and wakes
   *  until the file plays again under its new id. */
  private fun wakeOnExpiredFile(beforeSleep: () -> Unit = {}): ExpiringFileApi {
    val path = "Filmy/It.mkv"
    val api = ExpiringFileApi()
    mountOver(api, PlayTarget(key = cz.stremiooffline.tv.playback.Progress.libraryKey(path), title = "It.mkv", resume = false, path = path), emptyList())
    compose.waitUntil(5_000) { api.startedSources.isNotEmpty() }
    beforeSleep()

    standbyAndBack()
    compose.waitUntil(5_000) { api.minted == 2 }
    compose.waitForIdle()
    compose.onNodeWithText("Try again").assertIsFocused()
    api.renewal.complete(Unit)
    compose.waitUntil(5_000) { "file2" in api.startedSources }
    compose.waitForIdle()

    assertEquals(listOf("file1", "file1", "file2"), api.startedSources)
    assertEquals(0, compose.onAllNodesWithText("Try again").fetchSemanticsNodes().size)
    return api
  }

  private fun openPanel(button: String, panel: String) {
    compose.onNodeWithTag(button).requestFocus()
    press(Key.DirectionCenter)
    compose.onNodeWithTag(panel).assertExists()
  }

  @Test
  fun `the remote drives the player again once a wake found the expired library file again`() {
    wakeOnExpiredFile()
    assertRemoteOnPlayer()
  }

  // Emulator: with Audio and subtitles open through the standby, the error panel could not take the
  // remote out of the side panel, and once the panel was closed nothing held it at all.
  @Test
  fun `an error closes the open tracks panel so its retry and then the player take the remote`() {
    wakeOnExpiredFile { openPanel(TAG_OSD_TRACKS, TagTracksPanel) }
    compose.onNodeWithTag(TagTracksPanel).assertDoesNotExist()
    assertRemoteOnPlayer()
  }

  @Test
  fun `an error closes the open diagnostics panel so its retry and then the player take the remote`() {
    wakeOnExpiredFile { openPanel(TAG_OSD_DIAG, TagDiagPanel) }
    compose.onNodeWithTag(TagDiagPanel).assertDoesNotExist()
    assertRemoteOnPlayer()
  }

  /** A library file that plays until a standby; after the wake the network stays down for
   *  [downStarts] starts. */
  private inner class WifiLateApi(var downStarts: Int) : RelistingApi() {
    // The test's stream cannot play. Refused outright, it fails as an ordinary player error and never
    // as lost media, whose own restart would race the wake's tries counted here.
    // Held, the refusal waits: a test can look at the screen before that ordinary error lands.
    @Volatile var holdMedia = false
    val mediaReleased = java.util.concurrent.CountDownLatch(1)
    override val http: okhttp3.OkHttpClient = okhttp3.OkHttpClient.Builder().addInterceptor { chain ->
      if (holdMedia) mediaReleased.await(30, java.util.concurrent.TimeUnit.SECONDS)
      okhttp3.Response.Builder().request(chain.request()).protocol(okhttp3.Protocol.HTTP_1_1).code(403).message("Forbidden")
        .body(okhttp3.ResponseBody.create(null, ByteArray(0))).build()
    }.build()
    var wakeStarts = 0
    var mints = 0
    val startTimes = mutableListOf<Double>()
    override suspend fun librarySource(path: String): cz.stremiooffline.tv.data.SourceDto {
      mints++
      return cz.stremiooffline.tv.data.SourceDto(sourceId = "file1")
    }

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
      startedSources += sourceId
      startTimes += time
      if (startedSources.size > 1 && ++wakeStarts <= downStarts) throw ApiError(ApiFailure.Unreachable)
      // The first session is a converted one that began ten minutes in: its player clock starts at 0.
      val first = startedSources.size == 1
      return PlaybackDescriptorDto(id = "p$sourceId${startedSources.size}", url = "stream.mp4", offset = if (first) PLAYED_TO else 0.0, playlist = first)
    }
  }

  /** Lets the main looper's clock run, where the session's waits are timed, for [seconds]. */
  private fun idleFor(seconds: Int) = repeat(seconds * 2) { idleHalfSecond() }

  /** Runs the screen's own clock, which the waits between lookups of a lost row are on. */
  private fun passSeconds(seconds: Int) = repeat(seconds * 2) {
    compose.mainClock.advanceTimeBy(500)
    idleHalfSecond()
  }

  /** Lets the main looper's clock run until [done], for 40 seconds at most. */
  private fun advanceUntil(done: () -> Boolean) {
    repeat(80) {
      if (done()) return
      idleHalfSecond()
    }
    assertTrue("still waiting after 40 s", done())
  }

  private fun idleHalfSecond() {
    org.robolectric.Shadows.shadowOf(android.os.Looper.getMainLooper()).idleFor(java.time.Duration.ofMillis(500))
    compose.waitForIdle()
  }

  private fun playFileThenWake(api: FakeTvApi) {
    val path = "Filmy/It.mkv"
    mountOver(api, PlayTarget(key = cz.stremiooffline.tv.playback.Progress.libraryKey(path), title = "It.mkv", resume = false, path = path), emptyList())
    compose.waitUntil(5_000) { api.startedSources.isNotEmpty() }
    // The position poll reads the player's clock against the session's offset before the sleep.
    compose.mainClock.advanceTimeBy(500)
    idleHalfSecond()
    standbyAndBack()
  }

  // Emulator: the player restarted about four seconds before the Wi-Fi was back after a standby,
  // and the viewer was left on "could not be played" until they pressed Try again.
  @Test
  fun `a wake that comes before the wifi starts the file again once the network is back`() {
    val api = WifiLateApi(downStarts = 3)
    playFileThenWake(api)
    // Nothing asks the viewer to try again while the network comes up. (Once the session is up,
    // the test's stream itself cannot play, so only the waiting is looked at.)
    advanceUntil {
      api.startedSources.size == 5 || run {
        assertEquals(0, compose.onAllNodesWithText("Try again").fetchSemanticsNodes().size)
        false
      }
    }

    // Each restart aims at the place the play stood, not at the old session's own clock.
    assertEquals(List(4) { PLAYED_TO }, api.startTimes.drop(1))
  }

  @Test
  fun `a wake whose network never comes back offers Try again after a short wait`() {
    val api = WifiLateApi(downStarts = Int.MAX_VALUE)
    // A refused stream offers Try again of its own, and the first session's refusal could land as
    // late as after the restart below. Held from the start, only the wake's prompt is ever shown.
    api.holdMedia = true
    try {
      playFileThenWake(api)
      advanceUntil { compose.onAllNodesWithText("Try again").fetchSemanticsNodes().isNotEmpty() }
      val tries = api.startedSources.size
      idleFor(60)

      // The waiting is bounded: once Try again is offered, nothing starts again on its own.
      assertEquals(tries, api.startedSources.size)
      // The play itself, the wake's restart and one start after each wait.
      assertEquals(2 + WAKE_NETWORK_WAITS_MS.size, tries)
      compose.onNodeWithText("Try again").assertIsFocused()

      // Emulator: Try again once the network was back started the film over from the beginning.
      api.downStarts = 0
      press(Key.DirectionCenter)
      advanceUntil {
        api.startedSources.size == tries + 1 && compose.onAllNodesWithText("Try again").fetchSemanticsNodes().isEmpty()
      }
      assertEquals("the file kept the id it played under", 1, api.mints)
      // Every restart, Try again's too, aims at the place the play stood.
      assertEquals(List(tries) { PLAYED_TO }, api.startTimes.drop(1))
      assertEquals(0, compose.onAllNodesWithText("Try again").fetchSemanticsNodes().size)
    } finally {
      api.mediaReleased.countDown()
    }
  }

  // Astra: a standby while the wake waited for the network left the next try armed, so a session
  // could start while the TV slept.
  @Test
  fun `a standby while the wake waits for the network starts nothing while the TV sleeps`() {
    val api = WifiLateApi(downStarts = Int.MAX_VALUE)
    playFileThenWake(api)
    advanceUntil { api.wakeStarts == 1 }
    PlayerLeave.requested = true
    compose.activityRule.scenario.moveToState(Lifecycle.State.CREATED)
    compose.waitForIdle()
    val asleep = api.startedSources.size
    org.robolectric.Shadows.shadowOf(android.os.Looper.getMainLooper()).idleFor(java.time.Duration.ofSeconds(30))

    assertEquals(asleep, api.startedSources.size)
  }
}

private const val TAG_BEHIND = "behind"
private const val PLAYED_TO = 600.0
