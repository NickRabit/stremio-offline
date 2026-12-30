@file:OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)

package cz.stremiooffline.tv.ui.settings

import android.content.Context
import android.content.Intent
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.remember
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.pressKey
import androidx.compose.ui.test.requestFocus
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import cz.stremiooffline.tv.R
import cz.stremiooffline.tv.data.ApiFailure
import cz.stremiooffline.tv.data.NetworkPlace
import cz.stremiooffline.tv.data.RecentSearchDto
import cz.stremiooffline.tv.data.SearchStateDto
import cz.stremiooffline.tv.data.SettingsResponse
import cz.stremiooffline.tv.data.SourceProfileDto
import cz.stremiooffline.tv.data.TvPreferences
import cz.stremiooffline.tv.ui.FakeTvApi
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** The Settings screen the account rail item opens: focus order, the panels and the one-field
 *  settings writes. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class SettingsScreenTest {

  @get:Rule val compose = createEmptyComposeRule()

  private lateinit var scenario: ActivityScenario<ComponentActivity>
  private var signOuts = 0
  private val appliedLocales = mutableListOf<String>()
  private var serverChanges = 0

  @Before
  fun launchHost() {
    preferences().deviceStreamSort = null
    preferences().deviceStreamSortAway = null
    preferences().deviceName = null
    NetworkPlace.resetForTests()
    scenario = ActivityScenario.launch(
      Intent(ApplicationProvider.getApplicationContext(), ComponentActivity::class.java)
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
    )
  }

  @After
  fun closeHost() {
    NetworkPlace.resetForTests()
    scenario.close()
  }

  private fun fake() = FakeTvApi().apply {
    settingsValue = SettingsResponse(uiLanguage = "en", audioLanguage = "en", subtitleLanguage = "cs", startView = "home")
  }

  private fun preferences(): TvPreferences =
    TvPreferences(ApplicationProvider.getApplicationContext<Context>())

  private fun mount(api: FakeTvApi) {
    scenario.onActivity { activity ->
      activity.setContent {
        SettingsRoute(
          api = api,
          username = "demo",
          focusRequester = remember { FocusRequester() },
          onSignOut = { signOuts++ },
          onChangeServer = { serverChanges++ },
          onLocale = { appliedLocales += it },
        )
      }
    }
    compose.waitForIdle()
  }

  private fun press(key: Key) {
    compose.onRoot().performKeyInput { pressKey(key) }
    compose.waitForIdle()
  }

  private fun focusRow(tag: String) {
    compose.onNodeWithTag(tag).assertIsFocused()
  }

  private fun back() {
    scenario.onActivity { it.onBackPressedDispatcher.onBackPressed() }
    compose.waitForIdle()
  }

  /** The rows of a section the D-pad has to stand on: all but the facts and what this account lacks. */
  private fun expected(section: SettingsSection): List<String> = settingsRows.getValue(section) - setOf(
    TagSettingsRowDevice, TagSettingsRowVersion, TagSettingsNetworkPlace,
    TagSettingsRowTrakt, TagSettingsRowSwitchProfile, TagSettingsRowClearHistory,
    TagSettingsRowAutoUpdate, TagSettingsRowInstallPermission, TagSettingsRowUpdateAction,
  )

  @Test
  fun `the settings open on the first section and moving in the list shows each one`() {
    mount(fake())
    focusRow(settingsSectionTag(SettingsSection.Account))
    SettingsSection.entries.forEachIndexed { index, section ->
      if (index > 0) press(Key.DirectionDown)
      focusRow(settingsSectionTag(section))
      val first = settingsRows.getValue(section).first()
      compose.onNodeWithTag(first).assertIsDisplayed()
      SettingsSection.entries.filter { it != section }.forEach {
        compose.onNodeWithTag(settingsRows.getValue(it).first()).assertDoesNotExist()
      }
    }
    press(Key.DirectionDown)
    focusRow(settingsSectionTag(SettingsSection.Device))
  }

  @Test
  fun `every row is reachable in its section and sits fully in the viewport`() {
    mount(fake())
    val root = compose.onRoot().fetchSemanticsNode().size
    SettingsSection.entries.forEach { section ->
      compose.openSettings(section)
      press(Key.DirectionRight)
      val rows = expected(section)
      rows.forEachIndexed { index, tag ->
        if (index > 0) press(Key.DirectionDown)
        focusRow(tag)
        val bounds = compose.onNodeWithTag(tag).fetchSemanticsNode().boundsInRoot
        assertTrue("$tag is outside the viewport: $bounds of $root", bounds.top >= 0f && bounds.bottom <= root.height && bounds.right <= root.width)
      }
      press(Key.DirectionDown)
      focusRow(rows.last())
    }
    // The row's own note has to come with it; the row is focused whole, not just its label.
    compose.onNodeWithText(
      ApplicationProvider.getApplicationContext<Context>().getString(R.string.tv_send_diagnostics_note),
      useUnmergedTree = true,
    ).assertIsDisplayed()
  }

  @Test
  fun `Left and Back lead from every row to its own section, and OK steps in like Right`() {
    mount(fake())
    SettingsSection.entries.forEach { section ->
      val rows = expected(section)
      rows.forEach { row ->
        compose.goToSetting(row)
        press(Key.DirectionLeft)
        focusRow(settingsSectionTag(section))
        press(Key.DirectionCenter)
        focusRow(rows.first())
        repeat(rows.indexOf(row)) { press(Key.DirectionDown) }
        focusRow(row)
        back()
        focusRow(settingsSectionTag(section))
      }
    }
  }

  @Test
  fun `the device and version rows are skipped by the D-pad`() {
    mount(fake())
    compose.goToSetting(TagSettingsRowIdleScreen)
    val notFocusable = SemanticsMatcher.keyNotDefined(SemanticsProperties.Focused)
    compose.onNodeWithTag(TagSettingsRowDevice).assertExists().assert(notFocusable)
    compose.onNodeWithTag(TagSettingsRowVersion).assertExists().assert(notFocusable)
    press(Key.DirectionDown)
    focusRow(TagSettingsRowDiagnostics)
  }

  @Test
  fun `OK on the account asks before it signs out`() {
    mount(fake())
    compose.goToSetting(TagSettingsRowAccount)
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagSettingsSignOutCancel).assertIsFocused()
    assertEquals(0, signOuts)

    back()
    compose.onNodeWithTag(TagSettingsPanel).assertDoesNotExist()
    focusRow(TagSettingsRowAccount)
    assertEquals(0, signOuts)
  }

  @Test
  fun `OK on the server address offers another server and signs nobody out`() {
    mount(fake())
    compose.goToSetting(TagSettingsRowServer)
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagSettingsChangeServerCancel).assertIsFocused()
    press(Key.DirectionRight)
    compose.onNodeWithTag(TagSettingsChangeServerConfirm).assertIsFocused()
    press(Key.DirectionCenter)
    assertEquals(1, serverChanges)
    assertEquals(0, signOuts)

    press(Key.DirectionCenter)

    back()
    compose.onNodeWithTag(TagSettingsPanel).assertDoesNotExist()
    focusRow(TagSettingsRowServer)
    assertEquals(0, signOuts)
  }

  @Test
  fun `OK on the Continue watching row switches to play at once and back, and Home follows`() {
    val api = fake()
    mount(api)
    compose.goToSetting(TagSettingsRowResumeOpen)
    compose.onNodeWithTag(TagSettingsRowResumeOpen).assertTextContains("Open the title detail", substring = true)

    press(Key.DirectionCenter)
    compose.waitForIdle()

    compose.onNodeWithTag(TagSettingsRowResumeOpen).assertTextContains("Play from where you stopped", substring = true)
    assertEquals(listOf("resumeOpen" to "play"), api.settingsPatches)
    assertTrue(cz.stremiooffline.tv.ui.home.ResumeOpenSetting.lastKnown)

    press(Key.DirectionCenter)
    compose.waitForIdle()

    assertEquals(listOf("resumeOpen" to "play", "resumeOpen" to "detail"), api.settingsPatches)
    assertFalse(cz.stremiooffline.tv.ui.home.ResumeOpenSetting.lastKnown)
    focusRow(TagSettingsRowResumeOpen)
  }

  @Test
  fun `the Continue watching row shows the account's stored choice`() {
    mount(fake().apply { settingsValue = settingsValue.copy(resumeOpen = "play") })
    compose.openSettingsOf(TagSettingsRowResumeOpen)
    compose.onNodeWithTag(TagSettingsRowResumeOpen).assertTextContains("Play from where you stopped", substring = true)
    assertTrue(cz.stremiooffline.tv.ui.home.ResumeOpenSetting.lastKnown)
    cz.stremiooffline.tv.ui.home.ResumeOpenSetting.lastKnown = false
  }

  @Test
  fun `OK on the prefer conversion row flips it and stores it on the device`() {
    preferences().preferConversion = false
    mount(fake())
    compose.goToSetting(TagSettingsRowPreferConversion)
    compose.onNodeWithTag(TagSettingsRowPreferConversion).assertTextContains("Off", substring = true)

    press(Key.DirectionCenter)

    compose.onNodeWithTag(TagSettingsRowPreferConversion).assertTextContains("On", substring = true)
    assertTrue(preferences().preferConversion)
  }

  @Test
  fun `OK on the frame rate row flips it and stores it on the device`() {
    val api = fake()
    mount(api)
    compose.goToSetting(TagSettingsRowMatchFrameRate)
    compose.onNodeWithTag(TagSettingsRowMatchFrameRate).assertTextContains("Off", substring = true)

    press(Key.DirectionCenter)

    compose.onNodeWithTag(TagSettingsRowMatchFrameRate).assertTextContains("On", substring = true)
    assertTrue(preferences().matchFrameRate)
    assertTrue(api.settingsPatches.isEmpty())
  }

  @Test
  fun `toggling the prefer conversion row writes nothing to the server`() {
    val api = fake()
    mount(api)
    compose.goToSetting(TagSettingsRowPreferConversion)

    press(Key.DirectionCenter)

    assertTrue(api.settingsPatches.isEmpty())
  }

  @Test
  fun `the idle screen row shows ten minutes and cycles its stored choice`() {
    preferences().idleScreenMinutes = 10
    mount(fake())
    compose.goToSetting(TagSettingsRowIdleScreen)
    val context = ApplicationProvider.getApplicationContext<Context>()
    compose.onNodeWithTag(TagSettingsRowIdleScreen)
      .assertTextContains(context.getString(R.string.tv_idle_screen_after, "10"), substring = true)
    compose.onNodeWithTag(TagSettingsRowIdleScreen)
      .assertTextContains(context.getString(R.string.tv_idle_screen_note), substring = true)

    listOf(15, 30, 0, 5, 10).forEach { expected ->
      press(Key.DirectionCenter)
      assertEquals(expected, preferences().idleScreenMinutes)
      val value = if (expected == 0) {
        context.getString(R.string.tv_off)
      } else {
        context.getString(R.string.tv_idle_screen_after, expected.toString())
      }
      compose.onNodeWithTag(TagSettingsRowIdleScreen).assertTextContains(value, substring = true)
    }
  }

  @Test
  fun `OK on the play from the phone row turns it off on this device only`() {
    val api = fake()
    mount(api)
    compose.goToSetting(TagSettingsRowPlayFromPhone)
    compose.onNodeWithTag(TagSettingsRowPlayFromPhone).assertTextContains("On", substring = true)

    press(Key.DirectionCenter)

    compose.onNodeWithTag(TagSettingsRowPlayFromPhone).assertTextContains("Off", substring = true)
    assertFalse(preferences().playFromPhone)
    press(Key.DirectionCenter)
    assertTrue(preferences().playFromPhone)
    assertTrue(api.settingsPatches.isEmpty())
  }

  @Test
  fun `the interface language panel lists ten languages and the pick is patched`() {
    val api = fake()
    mount(api)
    compose.goToSetting(TagSettingsRowUiLanguage)
    press(Key.DirectionCenter)

    UI_LOCALE_NAMES.forEach { (code, _) -> compose.onNodeWithTag(settingsOptionTag("ui", code)).assertExists() }

    // The panel opens on the current language (English, first); one step down is Czech.
    press(Key.DirectionDown)
    press(Key.DirectionCenter)

    compose.onNodeWithTag(TagSettingsPanel).assertDoesNotExist()
    assertEquals(listOf("uiLanguage" to "cs"), api.settingsPatches)
    // The language the server keeps is told once it is read; the session ignores its own.
    assertEquals(listOf("en", "cs"), appliedLocales)
    focusRow(TagSettingsRowUiLanguage)
  }

  @Test
  fun `Back closes an open panel without writing anything`() {
    val api = fake()
    mount(api)
    compose.goToSetting(TagSettingsRowUiLanguage)
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagSettingsPanel).assertExists()

    scenario.onActivity { it.onBackPressedDispatcher.onBackPressed() }
    compose.waitForIdle()

    compose.onNodeWithTag(TagSettingsPanel).assertDoesNotExist()
    assertTrue(api.settingsPatches.isEmpty())
    focusRow(TagSettingsRowUiLanguage)
  }

  @Test
  fun `choosing a preferred audio language writes only that field`() {
    val api = fake()
    mount(api)
    compose.goToSetting(TagSettingsRowAudio)
    press(Key.DirectionCenter)

    // The panel opens on the current language (English, the fake's second row); one step down
    // is the next offered language.
    press(Key.DirectionDown)
    press(Key.DirectionCenter)

    assertEquals(listOf("audioLanguage" to "de"), api.settingsPatches)
    focusRow(TagSettingsRowAudio)
  }

  @Test
  fun `starting a sign-out opens a panel and only the confirm button signs out`() {
    mount(fake())
    compose.goToSetting(TagSettingsRowAccount)
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagSettingsSignOutCancel).assertExists()
    compose.onNodeWithTag(TagSettingsSignOutConfirm).assertExists()
    assertEquals(0, signOuts)

    // Cancel closes the panel and changes nothing.
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagSettingsPanel).assertDoesNotExist()
    assertEquals(0, signOuts)
    focusRow(TagSettingsRowAccount)

    // Reopening and stepping to Sign out confirms.
    press(Key.DirectionCenter)
    press(Key.DirectionRight)
    press(Key.DirectionCenter)
    assertEquals(1, signOuts)
  }

  @Test
  fun `the profile picture row opens the shared picker`() {
    val api = fake()
    mount(api)
    compose.goToSetting(TagSettingsRowAvatar)

    press(Key.DirectionCenter)
    compose.waitUntil(5_000) { api.avatarPresetCalls == 1 }

    compose.onNodeWithTag(cz.stremiooffline.tv.ui.profiles.TagAvatarPicker).assertExists()
  }

  @Test
  fun `the clear history row opens the confirm panel and only confirm clears`() {
    val api = fake()
    api.searchStateValue = SearchStateDto(recent = listOf(RecentSearchDto("Heat", "now")))
    mount(api)
    compose.goToSetting(TagSettingsRowClearHistory)
    focusRow(TagSettingsRowClearHistory)

    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagSettingsClearHistoryCancel).assertExists()
    compose.onNodeWithTag(TagSettingsClearHistoryConfirm).assertExists()
    assertEquals(0, api.clearHistoryCalls)

    // Cancel closes the panel and clears nothing.
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagSettingsPanel).assertDoesNotExist()
    assertEquals(0, api.clearHistoryCalls)
    focusRow(TagSettingsRowClearHistory)

    // Reopening and stepping to the confirm button clears the history.
    press(Key.DirectionCenter)
    press(Key.DirectionRight)
    press(Key.DirectionCenter)
    assertEquals(1, api.clearHistoryCalls)
    compose.onNodeWithTag(TagSettingsRowClearHistory).assertDoesNotExist()
    focusRow(TagSettingsRowHideSpoilers)
  }

  @Test
  fun `a held OK flips a switch once`() {
    val api = fake()
    mount(api)
    compose.goToSetting(TagSettingsRowHideSpoilers)

    compose.onRoot().performKeyInput { keyDown(Key.DirectionCenter); advanceEventTime(1_500); keyUp(Key.DirectionCenter) }
    compose.waitForIdle()
    assertEquals(1, api.settingFlagPatches.size)
  }

  @Test
  fun `the clear history row is hidden when nothing is kept`() {
    mount(fake())
    compose.openSettingsOf(TagSettingsRowClearHistory)
    compose.onNodeWithTag(TagSettingsRowUiLanguage).assertExists()
    compose.onNodeWithTag(TagSettingsRowClearHistory).assertDoesNotExist()
  }

  @Test
  fun `the clear history row is hidden while the account saves no history`() {
    val api = fake()
    api.searchStateValue = SearchStateDto(saveHistory = false, recent = listOf(RecentSearchDto("Heat", "now")))
    mount(api)
    compose.openSettingsOf(TagSettingsRowClearHistory)
    compose.onNodeWithTag(TagSettingsRowUiLanguage).assertExists()
    compose.onNodeWithTag(TagSettingsRowClearHistory).assertDoesNotExist()
  }

  @Test
  fun `the start page panel writes the start view`() {
    val api = fake()
    mount(api)
    compose.goToSetting(TagSettingsRowStartView)
    press(Key.DirectionCenter)

    // Opens on the current page (Home); one step down is Catalog.
    press(Key.DirectionDown)
    press(Key.DirectionCenter)

    assertEquals(listOf("startView" to "catalog"), api.settingsPatches)
    compose.onNodeWithTag(settingsOptionTag("start", "catalog")).assertDoesNotExist()
  }

  @Test
  fun `the start page panel opens on the fallback when the setting is unknown`() {
    val api = FakeTvApi().apply { settingsValue = SettingsResponse(startView = "following") }
    mount(api)
    compose.goToSetting(TagSettingsRowStartView)
    press(Key.DirectionCenter)

    // The server would answer Home for an unknown value, so that is where the panel opens.
    compose.onNodeWithTag(settingsOptionTag("start", "home")).assertIsFocused()
    press(Key.DirectionCenter)
    assertEquals(listOf("startView" to "home"), api.settingsPatches)
  }

  @Test
  fun `the version row names the app and the server`() {
    val api = fake()
    mount(api)
    compose.openSettingsOf(TagSettingsRowVersion)
    // The bare join read "0.5.36 · 0.5.36"; the row now says which number is which.
    compose.onNodeWithText("server ${api.serverVersionValue}", substring = true).assertExists()
  }

  @Test
  fun `a write that fails puts the row back and shows the error line`() {
    val api = fake()
    api.settingsFailure = ApiFailure.Forbidden
    mount(api)
    compose.goToSetting(TagSettingsRowAudio)
    press(Key.DirectionCenter)
    press(Key.DirectionDown)
    press(Key.DirectionCenter)

    compose.onNodeWithTag(TagSettingsError).assertExists()
    // The row keeps the language the server still has instead of the one that did not stick.
    compose.onNodeWithTag(TagSettingsRowAudio).assertTextContains("English")
  }

  @Test
  fun `OK on Send diagnostics posts the buffer and shows the returned id`() {
    val api = fake()
    cz.stremiooffline.tv.diagnostics.AppLog.clear()
    cz.stremiooffline.tv.diagnostics.AppLog.record("WARN", "API GET /api/home", mapOf("status" to "403"))
    mount(api)
    compose.goToSetting(TagSettingsRowDiagnostics)

    press(Key.DirectionCenter)
    compose.waitForIdle()

    compose.onNodeWithTag(TagSettingsRowDiagnostics).assertTextContains("Sent · b1", substring = true)
    val bundle = api.bundles.single()
    assertEquals("tv", bundle.client)
    assertTrue(bundle.lines.any { it.message == "API GET /api/home" })
  }

  /** The server may explain why it refused the bundle; that explanation is what the row says. */
  @Test
  fun `a failed Send diagnostics shows the server's own error`() {
    val api = fake()
    api.bundleFailure = ApiFailure.Forbidden
    api.bundleFailureMessage = "Client logs are turned off on this server."
    mount(api)
    compose.goToSetting(TagSettingsRowDiagnostics)

    press(Key.DirectionCenter)
    compose.waitForIdle()

    compose.onNodeWithTag(TagSettingsRowDiagnostics).assertTextContains("Client logs are turned off on this server.", substring = true)
  }

  /** Without an explanation the row still names the failure instead of a fixed line. */
  @Test
  fun `a failed Send diagnostics with no explanation names the failure`() {
    val api = fake()
    api.bundleFailure = ApiFailure.Unreachable
    mount(api)
    compose.goToSetting(TagSettingsRowDiagnostics)

    press(Key.DirectionCenter)
    compose.waitForIdle()

    val unreachable = ApplicationProvider.getApplicationContext<Context>()
      .getString(cz.stremiooffline.tv.R.string.tv_err_unreachable)
    compose.onNodeWithTag(TagSettingsRowDiagnostics).assertTextContains(unreachable, substring = true)
  }

  private fun sortProfiles() = listOf(
    SourceProfileDto(id = "balanced", nameKey = "rules.preset.balanced"),
    SourceProfileDto(id = "nightly", name = "Nightly"),
  )

  /** The source-order row leads its section; OK opens its picker. */
  private fun openStreamSort(api: FakeTvApi) {
    compose.waitUntil(5_000) { api.sourceProfilesCalls >= 1 }
    compose.waitForIdle()
    compose.goToSetting(TagSettingsRowStreamSort)
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagSettingsPanel).assertExists()
  }

  @Test
  fun `the source order row shows the current rule's name`() {
    val api = fake()
    api.settingsValue = api.settingsValue.copy(streamSort = "rule:best")
    api.sourceProfilesValue = listOf(
      SourceProfileDto(id = "balanced", nameKey = "rules.preset.balanced"),
      SourceProfileDto(id = "best", nameKey = "rules.preset.best"),
    )
    mount(api)
    compose.waitUntil(5_000) { api.sourceProfilesCalls >= 1 }
    compose.waitForIdle()

    val context = ApplicationProvider.getApplicationContext<Context>()
    compose.openSettingsOf(TagSettingsRowStreamSort)
    compose.onNodeWithTag(TagSettingsRowStreamSort).assertTextContains("Best quality", substring = true)
    compose.onNodeWithTag(TagSettingsRowStreamSort).assertTextContains(context.getString(R.string.settings_stream_sort), substring = true)
    compose.onNodeWithTag(TagSettingsRowStreamSort).assertTextContains(context.getString(R.string.settings_default_rules_hint), substring = true)
  }

  @Test
  fun `the source order picker lists the rules before the fixed orders`() {
    val api = fake()
    api.settingsValue = api.settingsValue.copy(streamSort = "rule:balanced")
    api.sourceProfilesValue = sortProfiles()
    mount(api)
    openStreamSort(api)

    val balanced = settingsOptionTag("sort", "rule:balanced")
    val nightly = settingsOptionTag("sort", "rule:nightly")
    val largest = settingsOptionTag("sort", "size-desc")
    val smallest = settingsOptionTag("sort", "size-asc")
    val addon = settingsOptionTag("sort", "addon")
    compose.onNodeWithTag(balanced).assertTextContains("Balanced", substring = true)
    compose.onNodeWithTag(nightly).assertTextContains("Nightly", substring = true)
    compose.onNodeWithTag(largest).assertTextContains("Largest first", substring = true)
    compose.onNodeWithTag(smallest).assertTextContains("Smallest first", substring = true)
    compose.onNodeWithTag(addon).assertTextContains("By addon priority", substring = true)

    fun top(tag: String) = compose.onNodeWithTag(tag).fetchSemanticsNode().boundsInRoot.top
    assertTrue(top(balanced) < top(nightly))
    assertTrue(top(nightly) < top(largest))
    assertTrue(top(largest) < top(smallest))
    assertTrue(top(smallest) < top(addon))

    compose.onNodeWithTag(balanced).assertIsFocused()
    press(Key.DirectionDown)
    compose.onNodeWithTag(nightly).assertIsFocused()
    press(Key.DirectionDown)
    compose.onNodeWithTag(largest).assertIsFocused()

    scenario.onActivity { it.onBackPressedDispatcher.onBackPressed() }
    compose.waitForIdle()
    compose.onNodeWithTag(TagSettingsPanel).assertDoesNotExist()
    assertTrue(api.settingsPatches.isEmpty())
    focusRow(TagSettingsRowStreamSort)
  }

  @Test
  fun `choosing a rule or largest first sends streamSort`() {
    val api = fake()
    api.settingsValue = api.settingsValue.copy(streamSort = "rule:balanced")
    api.sourceProfilesValue = sortProfiles()
    mount(api)
    openStreamSort(api)

    press(Key.DirectionDown)
    compose.onNodeWithTag(settingsOptionTag("sort", "rule:nightly")).assertIsFocused()
    press(Key.DirectionCenter)

    assertEquals(listOf("streamSort" to "rule:nightly"), api.settingsPatches)
    focusRow(TagSettingsRowStreamSort)
    compose.onNodeWithTag(TagSettingsRowStreamSort).assertTextContains("Nightly", substring = true)

    press(Key.DirectionCenter)
    compose.onNodeWithTag(settingsOptionTag("sort", "rule:nightly")).assertIsFocused()
    press(Key.DirectionDown)
    compose.onNodeWithTag(settingsOptionTag("sort", "size-desc")).assertIsFocused()
    press(Key.DirectionCenter)

    assertEquals(
      listOf("streamSort" to "rule:nightly", "streamSort" to "size-desc"),
      api.settingsPatches,
    )
    focusRow(TagSettingsRowStreamSort)
    compose.onNodeWithTag(TagSettingsRowStreamSort).assertTextContains("Largest first", substring = true)
  }

  @Test
  fun `a legacy recommended source order shows the first rule`() {
    val api = fake()
    api.settingsValue = api.settingsValue.copy(streamSort = "recommended")
    api.sourceProfilesValue = listOf(
      SourceProfileDto(id = "nightly", name = "Nightly"),
      SourceProfileDto(id = "balanced", nameKey = "rules.preset.balanced"),
    )
    mount(api)
    compose.waitUntil(5_000) { api.sourceProfilesCalls >= 1 }
    compose.waitForIdle()

    compose.goToSetting(TagSettingsRowStreamSort)
    compose.onNodeWithTag(TagSettingsRowStreamSort).assertTextContains("Nightly", substring = true)
    press(Key.DirectionCenter)

    compose.onNodeWithTag(settingsOptionTag("sort", "rule:nightly")).assertIsFocused()
    compose.onNodeWithTag(settingsOptionTag("sort", "rule:nightly")).assertTextContains("Nightly", substring = true)
    compose.onNodeWithTag(settingsOptionTag("sort", "rule:balanced")).assertTextContains("Balanced", substring = true)
  }

  @Test
  fun `the device source order is stored locally and can return to the account order`() {
    val api = fake()
    api.settingsValue = api.settingsValue.copy(streamSort = "rule:balanced")
    api.sourceProfilesValue = sortProfiles()
    mount(api)
    compose.waitUntil(5_000) { api.sourceProfilesCalls >= 1 }
    compose.waitForIdle()

    compose.goToSetting(TagSettingsRowStreamSort)
    press(Key.DirectionDown)
    focusRow(TagSettingsRowDeviceStreamSort)
    val accountLabel = ApplicationProvider.getApplicationContext<Context>()
      .getString(R.string.settings_stream_sort_device_account)
    compose.onNodeWithTag(TagSettingsRowDeviceStreamSort).assertTextContains(accountLabel, substring = true)
    press(Key.DirectionCenter)
    compose.onNodeWithTag(settingsOptionTag("device-sort", "account")).assertIsFocused()

    repeat(4) { press(Key.DirectionDown) }
    compose.onNodeWithTag(settingsOptionTag("device-sort", "size-asc")).assertIsFocused()
    press(Key.DirectionCenter)

    assertEquals("size-asc", preferences().deviceStreamSort)
    assertTrue(api.settingsPatches.isEmpty())
    focusRow(TagSettingsRowDeviceStreamSort)
    compose.onNodeWithTag(TagSettingsRowDeviceStreamSort).assertTextContains("Smallest first", substring = true)

    press(Key.DirectionCenter)
    compose.onNodeWithTag(settingsOptionTag("device-sort", "size-asc")).assertIsFocused()
    repeat(4) { press(Key.DirectionUp) }
    compose.onNodeWithTag(settingsOptionTag("device-sort", "account")).assertIsFocused()
    press(Key.DirectionCenter)

    assertNull(preferences().deviceStreamSort)
    assertTrue(api.settingsPatches.isEmpty())
    focusRow(TagSettingsRowDeviceStreamSort)
    compose.onNodeWithTag(TagSettingsRowDeviceStreamSort).assertTextContains(accountLabel, substring = true)
  }

  @Test
  fun `away source orders save through the account and device and the readout follows the network`() {
    val api = fake()
    api.settingsValue = api.settingsValue.copy(streamSortAway = "rule:balanced")
    api.sourceProfilesValue = sortProfiles()
    NetworkPlace.note(false)
    mount(api)
    compose.waitUntil(5_000) { api.sourceProfilesCalls >= 1 }
    compose.waitForIdle()
    val context = ApplicationProvider.getApplicationContext<Context>()

    compose.openSettingsOf(TagSettingsRowStreamSortAway)
    compose.onNodeWithTag(TagSettingsRowStreamSortAway).assertTextContains(
      context.getString(R.string.settings_stream_sort_away),
      substring = true,
    )
    compose.onNodeWithTag(TagSettingsRowStreamSortAway).assertTextContains("Balanced", substring = true)
    compose.onNodeWithTag(TagSettingsRowStreamSortAway).assertTextContains(
      context.getString(R.string.settings_stream_sort_away_hint),
      substring = true,
    )

    compose.goToSetting(TagSettingsRowStreamSortAway)
    press(Key.DirectionCenter)
    compose.onNodeWithTag(settingsOptionTag("away-sort", "rule:balanced")).assertIsFocused()
    compose.onNodeWithTag(settingsOptionTag("away-sort", "same"))
      .assertTextContains(context.getString(R.string.settings_stream_sort_away_same), substring = true)
    repeat(3) { press(Key.DirectionDown) }
    compose.onNodeWithTag(settingsOptionTag("away-sort", "size-asc")).assertIsFocused()
    press(Key.DirectionCenter)

    assertEquals(listOf("streamSortAway" to "size-asc"), api.settingsPatches)
    focusRow(TagSettingsRowStreamSortAway)
    compose.onNodeWithTag(TagSettingsRowStreamSortAway).assertTextContains("Smallest first", substring = true)

    press(Key.DirectionCenter)
    repeat(4) { press(Key.DirectionUp) }
    compose.onNodeWithTag(settingsOptionTag("away-sort", "same")).assertIsFocused()
    press(Key.DirectionCenter)
    assertEquals(listOf("streamSortAway" to "size-asc", "streamSortAway" to ""), api.settingsPatches)
    focusRow(TagSettingsRowStreamSortAway)
    compose.onNodeWithTag(TagSettingsRowStreamSortAway).assertTextContains(
      context.getString(R.string.settings_stream_sort_away_same),
      substring = true,
    )

    val accountLabel = context.getString(R.string.settings_stream_sort_device_account)
    press(Key.DirectionDown)
    focusRow(TagSettingsRowDeviceStreamSortAway)
    compose.onNodeWithTag(TagSettingsRowDeviceStreamSortAway).assertTextContains(accountLabel, substring = true)
    press(Key.DirectionCenter)
    compose.onNodeWithTag(settingsOptionTag("device-away-sort", "account")).assertIsFocused()
    repeat(4) { press(Key.DirectionDown) }
    compose.onNodeWithTag(settingsOptionTag("device-away-sort", "size-asc")).assertIsFocused()
    press(Key.DirectionCenter)
    assertEquals("size-asc", preferences().deviceStreamSortAway)
    assertEquals(listOf("streamSortAway" to "size-asc", "streamSortAway" to ""), api.settingsPatches)
    focusRow(TagSettingsRowDeviceStreamSortAway)
    compose.onNodeWithTag(TagSettingsRowDeviceStreamSortAway).assertTextContains("Smallest first", substring = true)

    compose.onNodeWithTag(TagSettingsNetworkPlace).assertTextContains(
      context.getString(R.string.settings_network_home),
      substring = true,
    )
    NetworkPlace.note(true)
    compose.waitForIdle()
    compose.onNodeWithTag(TagSettingsNetworkPlace).assertTextContains(
      context.getString(R.string.settings_network_away),
      substring = true,
    )
    compose.onNodeWithText(context.getString(R.string.settings_network_home)).assertDoesNotExist()
  }

  @Test
  fun `the device name is edited saved and cleared from its row`() {
    val api = fake()
    mount(api)
    val context = ApplicationProvider.getApplicationContext<Context>()
    val placeholder = context.getString(R.string.settings_device_name_placeholder)

    compose.goToSetting(TagSettingsRowDeviceName)
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagSettingsDeviceNameInput).assertIsFocused()
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagSettingsDeviceNameText).performTextInput("Living room TV")
    compose.onNodeWithTag(TagSettingsDeviceNameSave).requestFocus()
    press(Key.DirectionCenter)

    assertEquals("Living room TV", preferences().deviceName)
    assertEquals(1, api.announceDeviceNameCalls)
    focusRow(TagSettingsRowDeviceName)
    compose.onNodeWithTag(TagSettingsRowDeviceName).assertTextContains("Living room TV", substring = true)

    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagSettingsDeviceNameClear).requestFocus()
    press(Key.DirectionCenter)

    assertNull(preferences().deviceName)
    assertEquals(2, api.announceDeviceNameCalls)
    focusRow(TagSettingsRowDeviceName)
    compose.onNodeWithTag(TagSettingsRowDeviceName).assertTextContains(placeholder, substring = true)
    assertTrue(api.settingsPatches.isEmpty())
  }
}
