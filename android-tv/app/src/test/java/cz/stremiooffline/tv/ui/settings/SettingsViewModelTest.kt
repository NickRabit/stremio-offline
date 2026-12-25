package cz.stremiooffline.tv.ui.settings

import cz.stremiooffline.tv.data.SourceProfileDto
import cz.stremiooffline.tv.data.SearchStateDto
import cz.stremiooffline.tv.data.RecentSearchDto
import cz.stremiooffline.tv.data.LanguageDto
import cz.stremiooffline.tv.data.ApiFailure
import cz.stremiooffline.tv.data.HomeLayoutDto
import cz.stremiooffline.tv.data.HomeLayoutEntryDto
import cz.stremiooffline.tv.data.HomeLayoutResponseDto
import cz.stremiooffline.tv.data.SettingsResponse
import cz.stremiooffline.tv.ui.FakeTvApi
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import cz.stremiooffline.tv.ui.home.ResumeOpenSetting
import org.junit.Before
import org.junit.Test

/** The one-field writes behind the Settings rows: a failure rolls the row back and says so. */
@OptIn(ExperimentalCoroutinesApi::class)
class SettingsViewModelTest {

  private val dispatcher = StandardTestDispatcher()

  @Before fun setUp() = Dispatchers.setMain(dispatcher)

  @After fun tearDown() = Dispatchers.resetMain()

  private fun fake() = FakeTvApi().apply {
    settingsValue = SettingsResponse(uiLanguage = "en", audioLanguage = "en", subtitleLanguage = "cs", startView = "home")
  }

  @Test
  fun `a device name announcement runs in the settings view model scope`() = runTest(dispatcher) {
    val api = fake()
    val viewModel = SettingsViewModel(api, onLocale = {})
    advanceUntilIdle()

    viewModel.announceDeviceName()
    advanceUntilIdle()

    assertEquals(1, api.announceDeviceNameCalls)
  }

  @Test
  fun `a failed write puts the old value back and reports the failure`() = runTest(dispatcher) {
    val api = fake()
    api.settingsFailure = ApiFailure.Forbidden
    val viewModel = SettingsViewModel(api, onLocale = {})
    advanceUntilIdle()
    assertEquals("en", viewModel.state.audioLanguage)

    viewModel.setAudioLanguage("de")
    advanceUntilIdle()

    assertEquals(listOf("audioLanguage" to "de"), api.settingsPatches)
    assertEquals("the row keeps the value the server still has", "en", viewModel.state.audioLanguage)
    assertEquals(ApiFailure.Forbidden, viewModel.state.error)
  }

  @Test
  fun `a failed away source order write restores the old order`() = runTest(dispatcher) {
    val api = fake()
    api.settingsValue = api.settingsValue.copy(streamSortAway = "rule:balanced")
    api.settingsFailure = ApiFailure.Forbidden
    val viewModel = SettingsViewModel(api, onLocale = {})
    advanceUntilIdle()

    viewModel.setStreamSortAway("size-asc")
    advanceUntilIdle()

    assertEquals(listOf("streamSortAway" to "size-asc"), api.settingsPatches)
    assertEquals("rule:balanced", viewModel.state.streamSortAway)
    assertEquals(ApiFailure.Forbidden, viewModel.state.error)
  }

  @Test
  fun `a failed first read says so and is tried again`() = runTest(dispatcher) {
    val api = fake()
    api.settingsReadFailure = ApiFailure.Unreachable
    val viewModel = SettingsViewModel(api, onLocale = {})
    runCurrent()
    assertEquals(ApiFailure.Unreachable, viewModel.state.error)

    api.settingsReadFailure = null
    advanceUntilIdle()
    assertNull(viewModel.state.error)
    assertEquals("cs", viewModel.state.subtitleLanguage)
    assertEquals(2, api.settingsCalls)
  }

  @Test
  fun `the pickers get their languages after an outage that outlasted the first tries`() = runTest(dispatcher) {
    val api = fake()
    val offered = listOf(LanguageDto("cs", "Czech"))
    api.languagesValue = offered
    api.languagesFailure = ApiFailure.Unreachable
    val viewModel = SettingsViewModel(api, onLocale = {})
    advanceUntilIdle()
    assertTrue(viewModel.languages.isEmpty())

    api.languagesFailure = null
    viewModel.readLists()
    advanceUntilIdle()
    assertEquals(offered, viewModel.languages)
  }

  @Test
  fun `a history read before it was cleared does not bring it back`() = runTest(dispatcher) {
    val api = fake()
    api.searchStateValue = SearchStateDto(recent = listOf(RecentSearchDto("Heat", "now")))
    val viewModel = SettingsViewModel(api, onLocale = {})
    advanceUntilIdle()
    val gate = CompletableDeferred<Unit>()
    api.searchStateGate = gate
    viewModel.readLists()
    runCurrent()

    viewModel.clearSearchHistory()
    runCurrent()
    gate.complete(Unit)
    advanceUntilIdle()
    assertTrue(viewModel.searchState!!.recent.isEmpty())
  }

  @Test
  fun `source profiles added while the app runs are offered on the next visit`() = runTest(dispatcher) {
    val api = fake()
    api.sourceProfilesValue = listOf(SourceProfileDto(id = "rule:first"))
    val viewModel = SettingsViewModel(api, onLocale = {})
    advanceUntilIdle()
    val profiles = listOf(SourceProfileDto(id = "rule:added"))
    api.sourceProfilesValue = profiles

    viewModel.readLists()
    advanceUntilIdle()
    assertEquals(profiles, viewModel.sourceProfiles)
  }

  @Test
  fun `a late read does not become what a failed save goes back to`() = runTest(dispatcher) {
    val api = fake()
    val rows = listOf("resume", "favorites").map { HomeLayoutEntryDto(id = it, kind = "builtin", label = it, shown = true, added = true) }
    api.homeLayoutValue = HomeLayoutResponseDto(rows = rows, layout = HomeLayoutDto(order = listOf("resume", "favorites")))
    val viewModel = SettingsViewModel(api, onLocale = {})
    advanceUntilIdle()
    val gate = CompletableDeferred<Unit>()
    api.homeLayoutGate = gate
    viewModel.refreshHomeLayout()
    runCurrent()
    viewModel.toggleHomeRow("resume")
    viewModel.flushHomeLayout()
    runCurrent()
    gate.complete(Unit)
    advanceUntilIdle()

    api.homeLayoutPatchFailure = ApiFailure.Unreachable
    api.homeLayoutFailure = ApiFailure.Unreachable
    viewModel.toggleHomeRow("favorites")
    viewModel.flushHomeLayout()
    advanceUntilIdle()
    val shown = (viewModel.homeLayout as HomeLayoutState.Ready).rows.associate { it.id to it.shown }
    assertEquals(mapOf("resume" to false, "favorites" to true), shown)
  }

  @Test
  fun `a history that could not be cleared says so`() = runTest(dispatcher) {
    val api = fake()
    api.searchStateValue = SearchStateDto(recent = listOf(RecentSearchDto("Heat", "now")))
    val viewModel = SettingsViewModel(api, onLocale = {})
    advanceUntilIdle()
    api.searchStateFailure = ApiFailure.Unreachable

    viewModel.clearSearchHistory()
    advanceUntilIdle()
    assertEquals(ApiFailure.Unreachable, viewModel.state.error)
    assertEquals(0, viewModel.historyCleared)
    assertEquals(1, viewModel.searchState!!.recent.size)
  }

  @Test
  fun `the rows show the account's values without waiting for the language list`() = runTest(dispatcher) {
    val api = fake()
    api.languagesGate = CompletableDeferred()
    val viewModel = SettingsViewModel(api, onLocale = {})
    advanceUntilIdle()
    assertEquals("cs", viewModel.state.subtitleLanguage)
  }

  @Test
  fun `the app takes a new interface language only once the server has it`() = runTest(dispatcher) {
    val api = fake()
    api.settingsFailure = ApiFailure.Generic
    val spoken = mutableListOf<String>()
    val viewModel = SettingsViewModel(api, onLocale = { spoken += it })
    advanceUntilIdle()

    viewModel.setUiLanguage("de")
    advanceUntilIdle()

    assertEquals("en", viewModel.state.uiLanguage)
    assertFalse("a refused language never reaches the app", "de" in spoken)

    api.settingsFailure = null
    viewModel.setUiLanguage("de")
    assertFalse("de" in spoken)
    advanceUntilIdle()
    assertEquals("de", spoken.last())
  }

  @Test
  fun `a language the server took but could not confirm is applied on the next visit`() = runTest(dispatcher) {
    val api = fake()
    val spoken = mutableListOf<String>()
    val viewModel = SettingsViewModel(api, onLocale = { spoken += it })
    advanceUntilIdle()
    viewModel.setUiLanguage("cs")
    advanceUntilIdle()

    api.settingsFailure = ApiFailure.Unreachable
    viewModel.setUiLanguage("de")
    advanceUntilIdle()
    assertEquals("cs", viewModel.state.uiLanguage)
    api.settingsFailure = null
    api.settingsValue = api.settingsValue.copy(uiLanguage = "de")

    viewModel.readSettings()
    advanceUntilIdle()
    assertEquals("de", viewModel.state.uiLanguage)
    assertEquals("de", spoken.last())
  }

  @Test
  fun `quick presses are written in order and the newest one stays`() = runTest(dispatcher) {
    val api = fake()
    val viewModel = SettingsViewModel(api, onLocale = {})
    advanceUntilIdle()
    val first = CompletableDeferred<Unit>()
    api.settingsPatchGates[0] = first

    viewModel.setAudioLanguage("de")
    viewModel.setAudioLanguage("fr")
    advanceUntilIdle()
    assertEquals(listOf("audioLanguage" to "de"), api.settingsPatches)
    assertEquals("fr", viewModel.state.audioLanguage)

    api.settingsPatchFailuresAt[1] = ApiFailure.Generic
    first.complete(Unit)
    advanceUntilIdle()
    assertEquals("the refused press goes back to what the server keeps", "de", viewModel.state.audioLanguage)
    assertEquals("de", api.settingsValue.audioLanguage)
  }

  @Test
  fun `a choice made before the first read answers wins over it`() = runTest(dispatcher) {
    val api = fake()
    val read = CompletableDeferred<Unit>()
    api.settingsReadGate = read
    val viewModel = SettingsViewModel(api, onLocale = {})
    runCurrent()
    api.settingsPatchGates[0] = CompletableDeferred()
    viewModel.setAudioLanguage("de")
    read.complete(Unit)
    advanceUntilIdle()
    assertEquals("de", viewModel.state.audioLanguage)
    assertEquals("cs", viewModel.state.subtitleLanguage)
  }

  @Test
  fun `a write that lands clears an earlier failure`() = runTest(dispatcher) {
    val api = fake()
    api.settingsFailure = ApiFailure.Generic
    val viewModel = SettingsViewModel(api, onLocale = {})
    advanceUntilIdle()
    viewModel.setStartView("library")
    advanceUntilIdle()
    assertEquals(ApiFailure.Generic, viewModel.state.error)

    api.settingsFailure = null
    viewModel.setStartView("library")
    advanceUntilIdle()

    assertNull(viewModel.state.error)
    assertEquals("library", viewModel.state.startView)
  }

  @Test
  fun `saves are serialized so the newest arrangement lands last`() = runTest(dispatcher) {
    val api = fake()
    api.homeLayoutValue = HomeLayoutResponseDto(
      rows = listOf(
        HomeLayoutEntryDto("resume", "builtin", "home.continue"),
        HomeLayoutEntryDto("favorites", "builtin", "home.favorites"),
        HomeLayoutEntryDto("tonight", "builtin", "home.tonight"),
      ),
      layout = HomeLayoutDto(order = listOf("resume", "favorites", "tonight")),
    )
    val gate = CompletableDeferred<Unit>()
    api.homeLayoutPatchGate = gate
    val viewModel = SettingsViewModel(api, onLocale = {})
    advanceUntilIdle()

    viewModel.toggleHomeRow("resume")
    viewModel.flushHomeLayout()
    advanceUntilIdle()
    assertEquals("one PATCH is in flight, not two", 1, api.homeLayoutPatches.size)

    // Two edits while the first PATCH is still in flight; only the newest one waits.
    viewModel.moveHomeRow("tonight", -1)
    viewModel.flushHomeLayout()
    viewModel.moveHomeRowToTop("tonight")
    viewModel.flushHomeLayout()

    gate.complete(Unit)
    advanceUntilIdle()

    assertEquals(2, api.homeLayoutPatches.size)
    assertEquals(listOf("resume"), api.homeLayoutPatches[0]!!.hidden)
    assertEquals(listOf("tonight", "resume", "favorites"), api.homeLayoutPatches[1]!!.order)
  }

  @Test
  fun `a slow first read does not undo a Continue watching choice that landed`() = runTest(dispatcher) {
    val api = fake()
    val languages = CompletableDeferred<Unit>()
    api.languagesGate = languages
    val viewModel = SettingsViewModel(api, onLocale = {})
    advanceUntilIdle()

    viewModel.toggleResumePlays()
    advanceUntilIdle()
    assertEquals(listOf("resumeOpen" to "play"), api.settingsPatches)

    // The settings were read before the press; that older answer must not win now.
    languages.complete(Unit)
    advanceUntilIdle()

    assertTrue(viewModel.state.resumePlays)
    assertTrue(ResumeOpenSetting.lastKnown)
  }

  @Test
  fun `a failed early press never leaves the row against the server`() = runTest(dispatcher) {
    val api = fake()
    val viewModel = SettingsViewModel(api, onLocale = {})
    advanceUntilIdle()
    val first = CompletableDeferred<Unit>()
    api.settingsPatchGates[0] = first
    api.settingsPatchFailuresAt[0] = ApiFailure.Generic

    viewModel.toggleResumePlays() // Play, fails
    viewModel.toggleResumePlays() // Detail
    viewModel.toggleResumePlays() // Play
    first.complete(Unit)
    advanceUntilIdle()

    assertEquals("play", api.settingsValue.resumeOpen)
    assertTrue("the row shows what the server keeps", viewModel.state.resumePlays)
    assertTrue(ResumeOpenSetting.lastKnown)
  }

  @Test
  fun `skip back subtitles defaults On and writes a false flag`() = runTest(dispatcher) {
    val api = fake()
    val viewModel = SettingsViewModel(api, onLocale = {})
    advanceUntilIdle()
    assertTrue(viewModel.state.skipBackSubtitles)

    viewModel.toggleSkipBackSubtitles()
    advanceUntilIdle()

    assertEquals(listOf("skipBackSubtitles" to false), api.settingFlagPatches)
    assertFalse(viewModel.state.skipBackSubtitles)
  }

  @Test
  fun `a failed skip back subtitles write restores On`() = runTest(dispatcher) {
    val api = fake()
    api.settingsFailure = ApiFailure.Forbidden
    val viewModel = SettingsViewModel(api, onLocale = {})
    advanceUntilIdle()

    viewModel.toggleSkipBackSubtitles()
    advanceUntilIdle()

    assertEquals(listOf("skipBackSubtitles" to false), api.settingFlagPatches)
    assertTrue(viewModel.state.skipBackSubtitles)
    assertEquals(ApiFailure.Forbidden, viewModel.state.error)
  }

  @Test
  fun `automatic subtitle timing writes its flag and rolls back on failure`() = runTest(dispatcher) {
    val api = fake()
    val viewModel = SettingsViewModel(api, onLocale = {})
    advanceUntilIdle()
    assertFalse(viewModel.state.subtitleAutoSync)

    viewModel.toggleSubtitleAutoSync()
    advanceUntilIdle()

    assertEquals(listOf("subtitleAutoSync" to true), api.settingFlagPatches)
    assertTrue(viewModel.state.subtitleAutoSync)

    api.settingsFailure = ApiFailure.Forbidden
    viewModel.toggleSubtitleAutoSync()
    advanceUntilIdle()

    assertEquals(listOf("subtitleAutoSync" to true, "subtitleAutoSync" to false), api.settingFlagPatches)
    assertTrue(viewModel.state.subtitleAutoSync)
    assertEquals(ApiFailure.Forbidden, viewModel.state.error)
  }

  @Test
  fun `second subtitle language saves and rolls back on failure`() = runTest(dispatcher) {
    val api = fake()
    api.settingsValue = api.settingsValue.copy(secondSubtitleLanguage = "en")
    val viewModel = SettingsViewModel(api, onLocale = {})
    advanceUntilIdle()
    assertEquals("en", viewModel.state.secondSubtitleLanguage)

    viewModel.setSecondSubtitleLanguage("de")
    advanceUntilIdle()
    assertEquals(listOf("secondSubtitleLanguage" to "de"), api.settingsPatches)
    assertEquals("de", viewModel.state.secondSubtitleLanguage)

    api.settingsFailure = ApiFailure.Forbidden
    viewModel.setSecondSubtitleLanguage("fr")
    advanceUntilIdle()
    assertEquals("de", viewModel.state.secondSubtitleLanguage)
    assertEquals(ApiFailure.Forbidden, viewModel.state.error)
  }

  @Test
  fun `second audio language saves and rolls back on failure`() = runTest(dispatcher) {
    val api = fake()
    api.settingsValue = api.settingsValue.copy(secondAudioLanguage = "en")
    val viewModel = SettingsViewModel(api, onLocale = {})
    advanceUntilIdle()
    assertEquals("en", viewModel.state.secondAudioLanguage)

    viewModel.setSecondAudioLanguage("de")
    advanceUntilIdle()
    assertEquals(listOf("secondAudioLanguage" to "de"), api.settingsPatches)
    assertEquals("de", viewModel.state.secondAudioLanguage)

    api.settingsFailure = ApiFailure.Forbidden
    viewModel.setSecondAudioLanguage("fr")
    advanceUntilIdle()
    assertEquals("de", viewModel.state.secondAudioLanguage)
    assertEquals(ApiFailure.Forbidden, viewModel.state.error)
  }

  @Test
  fun `preferred-only subtitle menu defaults off and rolls back a failed toggle`() = runTest(dispatcher) {
    val api = fake()
    val viewModel = SettingsViewModel(api, onLocale = {})
    advanceUntilIdle()
    assertFalse(viewModel.state.subtitleMenuPreferredOnly)

    viewModel.toggleSubtitleMenuPreferredOnly()
    advanceUntilIdle()
    assertTrue(viewModel.state.subtitleMenuPreferredOnly)
    assertEquals(listOf("subtitleMenuPreferredOnly" to true), api.settingFlagPatches)

    api.settingsFailure = ApiFailure.Forbidden
    viewModel.toggleSubtitleMenuPreferredOnly()
    advanceUntilIdle()
    assertTrue(viewModel.state.subtitleMenuPreferredOnly)
  }
}
