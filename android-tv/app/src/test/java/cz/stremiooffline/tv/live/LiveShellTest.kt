@file:OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)

package cz.stremiooffline.tv.live

import android.content.Context
import android.content.Intent
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.text.TextLayoutResult
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import cz.stremiooffline.tv.data.HomeResponseDto
import cz.stremiooffline.tv.data.LibraryTitleDto
import cz.stremiooffline.tv.data.LiveAction
import cz.stremiooffline.tv.data.LiveEvent
import cz.stremiooffline.tv.data.LiveResult
import cz.stremiooffline.tv.data.LiveStateDto
import cz.stremiooffline.tv.data.LiveSubtitle
import cz.stremiooffline.tv.data.LiveTitle
import cz.stremiooffline.tv.data.MetaDto
import cz.stremiooffline.tv.data.ProgressEntryDto
import cz.stremiooffline.tv.data.SettingsResponse
import cz.stremiooffline.tv.data.StreamDto
import cz.stremiooffline.tv.data.StreamSourceDto
import cz.stremiooffline.tv.data.TvPreferences
import cz.stremiooffline.tv.data.VideoDto
import cz.stremiooffline.tv.ui.FakeTvApi
import cz.stremiooffline.tv.ui.catalog.TagCatalogPrimary
import cz.stremiooffline.tv.ui.idle.IdleInput
import cz.stremiooffline.tv.ui.player.TAG_OVERLAY_ROOT
import cz.stremiooffline.tv.ui.shell.Section
import cz.stremiooffline.tv.ui.shell.Shell
import cz.stremiooffline.tv.ui.theme.Tokens
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** A phone sends titles to the whole app: the detail and the player are the real ones. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class LiveShellTest {
  @get:Rule val compose = createEmptyComposeRule()

  private lateinit var scenario: ActivityScenario<ComponentActivity>
  private val preferences get() = TvPreferences(ApplicationProvider.getApplicationContext<Context>())

  private class Phone : FakeTvApi() {
    private val line = Channel<LiveEvent>(Channel.UNLIMITED)
    var connections = 0
    var open = 0
    val replies = mutableListOf<Triple<String, LiveResult, LiveStateDto?>>()
    var state: LiveStateDto? = null

    fun say(event: LiveEvent) { line.trySend(event) }

    override fun liveEvents(): Flow<LiveEvent> = flow {
      connections++
      open++
      try {
        emit(LiveEvent.Hello)
        for (event in line) emit(event)
        awaitCancellation()
      } finally {
        open--
      }
    }

    override suspend fun liveReply(id: String, result: LiveResult, state: LiveStateDto?) {
      replies += Triple(id, result, state)
      this.state = state
    }

    override suspend fun liveReport(state: LiveStateDto?) { this.state = state }

    override suspend fun home(rows: List<String>) = HomeResponseDto()
  }

  @Before
  fun launchHost() {
    scenario = ActivityScenario.launch(
      Intent(ApplicationProvider.getApplicationContext(), ComponentActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
    )
  }

  @After
  fun closeHost() {
    scenario.close()
    preferences.playFromPhone = true
    IdleInput.interceptor = null
    IdleInput.touchInterceptor = null
  }

  private fun row(id: String) =
    StreamDto(sourceId = id, stableKey = "key-$id", kind = "remote", playable = true, title = "1080p", addonName = "Source")

  private fun phone() = Phone().apply {
    settingsValue = SettingsResponse(uiLanguage = "en", audioLanguage = "en", streamSort = "recommended")
    metaValues["movie:tt1"] = MetaDto(id = "tt1", type = "movie", name = "Night Harbour")
    streamSourcesValues["movie:tt1"] = listOf(StreamSourceDto("s", "Source"))
    addonStreams["movie:tt1|s"] = listOf(row("first"), row("second"))
  }

  private fun mount(api: Phone) {
    scenario.onActivity { it.setContent { Shell(start = Section.Home, api = api, username = "demo", onSignOut = {}) } }
    compose.waitUntil(5_000) { api.connections == 1 || !preferences.playFromPhone }
  }

  private fun shown(tag: String) = compose.onAllNodes(hasTestTag(tag)).fetchSemanticsNodes().isNotEmpty()

  private val movie = LiveEvent.Play("play-0001", LiveTitle.Title("movie", "tt1"), source = "key-second", from = "Phone")

  @Test
  fun `a sent title plays from the phone's source, place and languages, and names the phone`() {
    val api = phone()
    mount(api)
    api.say(movie.copy(position = 1234.0, audio = "cs", subtitle = LiveSubtitle(null)))
    compose.waitUntil(5_000) { shown(TagLiveSender) }
    val line = mutableListOf<TextLayoutResult>()
    compose.onNodeWithText("Playing from Phone").performSemanticsAction(SemanticsActions.GetTextLayoutResult) { it(line) }
    assertEquals(Tokens.Text, line.single().layoutInput.style.color)
    compose.waitUntil(10_000) { api.startedSources.isNotEmpty() }
    assertEquals(listOf("second"), api.startedSources)
    assertEquals(listOf(1234.0), api.startedTimes)
    assertEquals("cs", api.startedLanguages.single().audio)
    assertTrue(api.startedLanguages.single().subtitleOff)
    assertTrue(shown(TAG_OVERLAY_ROOT))
    val sent = api.replies.single()
    assertEquals(LiveResult.Accepted, sent.second)
    compose.waitUntil(5_000) { api.state?.title == "Night Harbour" && api.state?.phase != "opening" }
    assertEquals(sent.third?.playId, api.state?.playId)
  }

  @Test
  fun `the same title sent again starts again`() {
    val api = phone()
    mount(api)
    api.say(movie)
    compose.waitUntil(10_000) { api.startedSources.size == 1 }
    api.say(movie.copy(id = "play-0002"))
    compose.waitUntil(5_000) { api.replies.size == 2 }
    assertEquals(LiveResult.Busy, api.replies.last().second)
    api.say(movie.copy(id = "play-0003", replace = true, source = "key-first"))
    compose.waitUntil(10_000) { api.startedSources.size == 2 }
    assertEquals(listOf("second", "first"), api.startedSources)
    // The first session is over before the second one starts.
    assertTrue(api.deletedIds.isNotEmpty())
  }

  @Test
  fun `the sent episode plays, not the one the account watched last`() {
    val api = phone().apply {
      metaValues["series:tt9"] = MetaDto(
        id = "tt9", type = "series", name = "Show",
        videos = (1..3).map { VideoDto(id = "tt9:1:$it", season = 1, episode = it, title = "E$it") },
      )
      progressEntries = listOf(
        ProgressEntryDto(key = "series:tt9:1:3", position = 600.0, duration = 3000.0, updatedAt = "2098-01-01T00:00:00.000Z", series = ProgressEntryDto.Series("tt9", "Show", 1, 3)),
      )
      for (episode in 1..3) {
        streamSourcesValues["series:tt9:1:$episode"] = listOf(StreamSourceDto("s", "Source"))
        addonStreams["series:tt9:1:$episode|s"] = listOf(row("e$episode"))
      }
    }
    mount(api)
    api.say(LiveEvent.Play("play-0001", LiveTitle.Title("series", "tt9", 1, 2)))
    compose.waitUntil(10_000) { api.startedSources.isNotEmpty() }
    assertEquals(listOf("e2"), api.startedSources)
  }

  @Test
  fun `a sent file plays at once under the name of its title`() {
    val api = phone().apply { libraryTitleValues["Shows/a.mkv"] = LibraryTitleDto("series", "tt9", "tt9:1:2", "Show") }
    mount(api)
    api.say(LiveEvent.Play("play-0001", LiveTitle.File("Shows/a.mkv"), position = 60.0))
    compose.waitUntil(10_000) { api.startedSources.isNotEmpty() }
    assertEquals(listOf("src:Shows/a.mkv"), api.startedSources)
    assertEquals(listOf(60.0), api.startedTimes)
    compose.waitUntil(5_000) { api.state?.title == "Show · S1 · E2" }
  }

  @Test
  fun `a title without a source says that it cannot play, until it is left`() {
    val api = phone().apply { addonStreams["movie:tt1|s"] = emptyList() }
    mount(api)
    api.say(movie)
    compose.waitUntil(10_000) { api.state?.phase == "failed" }
    assertTrue(shown(TagCatalogPrimary))
    scenario.onActivity { it.onBackPressedDispatcher.onBackPressed() }
    compose.waitUntil(5_000) { api.state == null }
  }

  @Test
  fun `stop takes a title away wherever on its way to the player it is`() {
    val api = phone()
    mount(api)
    compose.mainClock.autoAdvance = false
    repeat(12) { frames ->
      api.say(LiveEvent.Play("play-10$frames", LiveTitle.File("Show/E$frames.mkv")))
      repeat(frames) { compose.mainClock.advanceTimeByFrame() }
      compose.waitUntil(5_000) { api.replies.any { it.first == "play-10$frames" } }
      api.say(LiveEvent.Command("stop-10$frames", api.replies.last { it.first == "play-10$frames" }.third!!.playId, LiveAction.Stop))
      compose.waitUntil(5_000) { api.replies.any { it.first == "stop-10$frames" } }
      repeat(30) { compose.mainClock.advanceTimeByFrame() }
      assertEquals("after $frames frames", false, shown(TAG_OVERLAY_ROOT))
    }
  }

  @Test
  fun `stop closes the player and the phone hears that nothing plays`() {
    val api = phone()
    mount(api)
    api.say(movie)
    compose.waitUntil(10_000) { api.startedSources.isNotEmpty() }
    compose.waitUntil(5_000) { api.state?.title == "Night Harbour" }
    api.say(LiveEvent.Command("cmd-00001", api.state!!.playId, LiveAction.Stop))
    compose.waitUntil(5_000) { !shown(TAG_OVERLAY_ROOT) }
    compose.waitUntil(5_000) { api.state == null }
    compose.onNodeWithTag(TagCatalogPrimary).assertExists()
  }

  @Test
  fun `the setting closes the channel at once and opens it again`() {
    val api = phone()
    mount(api)
    preferences.playFromPhone = false
    compose.waitUntil(5_000) { api.open == 0 }
    preferences.playFromPhone = true
    compose.waitUntil(5_000) { api.open == 1 }
    assertEquals(2, api.connections)
  }

  @Test
  fun `turning the setting off takes back a title that has not started yet`() {
    val api = phone()
    val sources = CompletableDeferred<Unit>()
    api.streamsGates["movie:tt1"] = sources
    mount(api)
    api.say(movie)
    compose.waitUntil(5_000) { api.streamsInFlight > 0 }
    preferences.playFromPhone = false
    compose.waitUntil(5_000) { api.open == 0 }
    sources.complete(Unit)
    compose.mainClock.advanceTimeBy(5_000)
    compose.waitForIdle()
    assertEquals(emptyList<String>(), api.startedSources)
  }

  @Test
  fun `a television with the setting off never connects`() {
    preferences.playFromPhone = false
    val api = phone()
    mount(api)
    compose.mainClock.advanceTimeBy(5_000)
    compose.waitForIdle()
    assertEquals(0, api.connections)
  }

  @Test
  fun `the channel closes when the app leaves the screen`() {
    val api = phone()
    mount(api)
    scenario.moveToState(androidx.lifecycle.Lifecycle.State.CREATED)
    compose.waitUntil(5_000) { api.open == 0 }
    scenario.moveToState(androidx.lifecycle.Lifecycle.State.RESUMED)
    compose.waitUntil(5_000) { api.open == 1 }
  }
}
