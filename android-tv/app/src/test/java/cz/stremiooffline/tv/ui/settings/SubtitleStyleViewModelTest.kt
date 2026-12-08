package cz.stremiooffline.tv.ui.settings

import cz.stremiooffline.tv.data.ApiFailure
import cz.stremiooffline.tv.data.SettingsResponse
import cz.stremiooffline.tv.data.SubtitleStyleDto
import cz.stremiooffline.tv.ui.FakeTvApi
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/** Subtitle looks edited on the TV: written in order, the newest change decides what shows. */
@OptIn(ExperimentalCoroutinesApi::class)
class SubtitleStyleViewModelTest {

  private val dispatcher = StandardTestDispatcher()

  @Before fun setUp() = Dispatchers.setMain(dispatcher)

  @After fun tearDown() = Dispatchers.resetMain()

  private val saved = SubtitleStyleDto(size = 150, color = "yellow")

  private fun fake() = FakeTvApi().apply { settingsValue = SettingsResponse(uiLanguage = "en", subtitleStyle = saved) }

  @Test
  fun `the panel starts from the saved looks`() = runTest(dispatcher) {
    val viewModel = SettingsViewModel(fake(), onLocale = {})
    advanceUntilIdle()
    assertEquals(SubtitleStyles(saved, null), viewModel.state.subtitleStyles)
  }

  @Test
  fun `only the look that changed is written`() = runTest(dispatcher) {
    val api = fake()
    val viewModel = SettingsViewModel(api, onLocale = {})
    advanceUntilIdle()

    val hdr = saved.copy(textOpacity = 75)
    viewModel.saveSubtitleStyles(SubtitleStyles(saved, hdr))
    viewModel.saveSubtitleStyles(SubtitleStyles(saved, hdr))
    advanceUntilIdle()

    assertEquals(listOf(mapOf("subtitleStyleHdr" to hdr)), api.subtitleStylePatches)
    assertEquals(hdr, viewModel.state.subtitleStyles.hdr)
  }

  @Test
  fun `a reset clears both looks in one write`() = runTest(dispatcher) {
    val api = fake().apply { settingsValue = settingsValue.copy(subtitleStyleHdr = saved) }
    val viewModel = SettingsViewModel(api, onLocale = {})
    advanceUntilIdle()

    viewModel.saveSubtitleStyles(SubtitleStyles())
    advanceUntilIdle()

    assertEquals(listOf(mapOf("subtitleStyle" to null, "subtitleStyleHdr" to null)), api.subtitleStylePatches)
    assertNull(api.settingsValue.subtitleStyle)
    assertEquals(SubtitleStyles(), viewModel.state.subtitleStyles)
  }

  @Test
  fun `quick changes land in order and the last one stays`() = runTest(dispatcher) {
    val api = fake()
    val viewModel = SettingsViewModel(api, onLocale = {})
    advanceUntilIdle()
    val first = CompletableDeferred<Unit>()
    api.subtitleStyleGates[0] = first

    viewModel.saveSubtitleStyles(SubtitleStyles(saved.copy(size = 200), null))
    viewModel.saveSubtitleStyles(SubtitleStyles(saved.copy(size = 75), null))
    viewModel.saveSubtitleStyles(SubtitleStyles(saved.copy(size = 100), null))
    first.complete(Unit)
    advanceUntilIdle()

    assertEquals(listOf(200, 75, 100), api.subtitleStylePatches.map { it["subtitleStyle"]?.size })
    assertEquals(100, api.settingsValue.subtitleStyle?.size)
    assertEquals(100, viewModel.state.subtitleStyles.sdr?.size)
  }

  @Test
  fun `a failed newest change goes back to what the server keeps`() = runTest(dispatcher) {
    val api = fake()
    val viewModel = SettingsViewModel(api, onLocale = {})
    advanceUntilIdle()
    api.subtitleStyleFailuresAt[1] = ApiFailure.Generic

    viewModel.saveSubtitleStyles(SubtitleStyles(saved.copy(size = 200), null))
    viewModel.saveSubtitleStyles(SubtitleStyles(saved.copy(size = 75), null))
    advanceUntilIdle()

    assertEquals("the server kept the first change", 200, api.settingsValue.subtitleStyle?.size)
    assertEquals(200, viewModel.state.subtitleStyles.sdr?.size)
    assertEquals(ApiFailure.Generic, viewModel.state.error)
  }

  @Test
  fun `a failed early change never leaves the panel against the server`() = runTest(dispatcher) {
    val api = fake()
    val viewModel = SettingsViewModel(api, onLocale = {})
    advanceUntilIdle()
    val first = CompletableDeferred<Unit>()
    api.subtitleStyleGates[0] = first
    api.subtitleStyleFailuresAt[0] = ApiFailure.Generic

    viewModel.saveSubtitleStyles(SubtitleStyles(saved.copy(size = 200), null))
    viewModel.saveSubtitleStyles(SubtitleStyles(saved.copy(size = 75), null))
    first.complete(Unit)
    advanceUntilIdle()

    assertEquals(75, api.settingsValue.subtitleStyle?.size)
    assertEquals(75, viewModel.state.subtitleStyles.sdr?.size)
    // The lost change still says so, though the newest one decides what shows.
    assertEquals(ApiFailure.Generic, viewModel.state.error)
  }

  // Review finding: a press before the read stepped the default look and sent all seven
  // fields, so the account's saved yellow 150 % look became "default plus one change".
  @Test
  fun `a press before the saved looks arrive changes nothing on the server`() = runTest(dispatcher) {
    val api = fake()
    val read = CompletableDeferred<Unit>()
    api.settingsReadGate = read
    val viewModel = SettingsViewModel(api, onLocale = {})
    advanceUntilIdle()

    viewModel.saveSubtitleStyles(SubtitleStyles(SubtitleStyleDto(color = "cyan"), null))
    advanceUntilIdle()
    read.complete(Unit)
    advanceUntilIdle()

    assertTrue(api.subtitleStylePatches.isEmpty())
    assertEquals(saved, api.settingsValue.subtitleStyle)
    assertEquals(SubtitleStyles(saved, null), viewModel.state.subtitleStyles)

    // Once the looks are known, a press is written as usual.
    viewModel.saveSubtitleStyles(SubtitleStyles(saved.copy(color = "cyan"), null))
    advanceUntilIdle()
    assertEquals("cyan", api.settingsValue.subtitleStyle?.color)
  }

  // Review finding: the looks waited for the languages, source profiles and version reads too.
  @Test
  fun `the looks can be edited while the slower reads are still out`() = runTest(dispatcher) {
    val api = fake()
    val languages = CompletableDeferred<Unit>()
    api.languagesGate = languages
    val viewModel = SettingsViewModel(api, onLocale = {})
    advanceUntilIdle()

    assertEquals(SubtitleStyles(saved, null), viewModel.state.subtitleStyles)
    viewModel.saveSubtitleStyles(SubtitleStyles(saved.copy(color = "cyan"), null))
    advanceUntilIdle()
    languages.complete(Unit)
    advanceUntilIdle()

    assertEquals("cyan", api.settingsValue.subtitleStyle?.color)
    assertEquals("cyan", viewModel.state.subtitleStyles.sdr?.color)
  }
}
