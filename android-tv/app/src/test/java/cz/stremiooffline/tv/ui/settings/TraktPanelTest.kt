@file:OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)

package cz.stremiooffline.tv.ui.settings

import android.content.Context
import android.content.Intent
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.State
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertContentDescriptionEquals
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertIsNotFocused
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.pressKey
import androidx.compose.ui.test.requestFocus
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import cz.stremiooffline.tv.R
import cz.stremiooffline.tv.data.ApiError
import cz.stremiooffline.tv.data.ApiFailure
import cz.stremiooffline.tv.data.SettingsResponse
import cz.stremiooffline.tv.data.TrackerConnectStatusDto
import cz.stremiooffline.tv.data.TrackerOverviewDto
import cz.stremiooffline.tv.data.TvApi
import cz.stremiooffline.tv.ui.FakeTvApi
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class TraktPanelTest {

  @get:Rule val compose = createEmptyComposeRule()

  private lateinit var scenario: ActivityScenario<ComponentActivity>

  @Before
  fun launchHost() {
    scenario = ActivityScenario.launch(
      Intent(ApplicationProvider.getApplicationContext(), ComponentActivity::class.java)
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
    )
  }

  @After
  fun closeHost() {
    scenario.close()
  }

  private fun mount(api: TvApi, child: Boolean = false, onHint: (String) -> Unit = {}) {
    scenario.onActivity { activity ->
      activity.setContent {
        SettingsRoute(
          api = api,
          username = "demo",
          focusRequester = remember { FocusRequester() },
          onSignOut = {},
          onLocale = {},
          onHint = onHint,
          child = child,
        )
      }
    }
    compose.waitForIdle()
  }

  private fun press(key: Key) {
    compose.onRoot().performKeyInput { pressKey(key) }
    compose.waitForIdle()
  }

  private fun mountPanel(state: State<TraktState>, onAskDisconnect: () -> Unit = {}) {
    scenario.onActivity { activity ->
      activity.setContent {
        TraktPanel(
          state = state.value,
          onClose = {},
          onConnect = {},
          onCancelConnect = {},
          onSync = {},
          onAskDisconnect = onAskDisconnect,
          onCancelDisconnect = {},
          onConfirmDisconnect = {},
        )
      }
    }
    compose.waitForIdle()
  }

  @Test
  fun `the row is absent when the tracker route is missing`() {
    val tracker = FakeTrackerApi().apply {
      trackersAnswer = { throw ApiError(ApiFailure.NotFound) }
    }

    mount(TrackerTvApi(tracker))

    compose.onNodeWithTag(TagSettingsRowTrakt).assertDoesNotExist()
  }

  @Test
  fun `a child has no row and makes no tracker call`() {
    val tracker = FakeTrackerApi()

    mount(TrackerTvApi(tracker), child = true)

    compose.onNodeWithTag(TagSettingsRowTrakt).assertDoesNotExist()
    assertEquals(0, tracker.trackersCalls)
  }

  @Test
  fun `the adult row follows Avatar and D-pad opens a pending code and returns on Back`() {
    val tracker = FakeTrackerApi().apply { statusAnswer = { pendingTrakt() } }
    mount(TrackerTvApi(tracker))

    compose.onNodeWithTag(TagSettingsRowTrakt).assertTextContains("Not connected.", substring = true)
    press(Key.DirectionDown)
    compose.onNodeWithTag(TagSettingsRowAccount).assertIsFocused()
    press(Key.DirectionDown)
    compose.onNodeWithTag(TagSettingsRowAvatar).assertIsFocused()
    press(Key.DirectionDown)
    compose.onNodeWithTag(TagSettingsRowTrakt).assertIsFocused()
    press(Key.DirectionCenter)

    compose.onNodeWithTag(TagSettingsPanel).assertExists()
    compose.onNodeWithTag(TagTraktCode).assertTextContains("ABCD1234")
    compose.onNodeWithTag(TagTraktQr).assertContentDescriptionEquals("https://trakt.tv/activate")
    compose.onNodeWithTag(TagTraktCancel).assertIsFocused()

    scenario.onActivity { it.onBackPressedDispatcher.onBackPressed() }
    compose.waitForIdle()

    compose.onNodeWithTag(TagSettingsPanel).assertDoesNotExist()
    compose.onNodeWithTag(TagSettingsRowTrakt).assertIsFocused()
  }

  @Test
  fun `connected details ask before disconnect and report the result through onHint`() {
    val tracker = FakeTrackerApi(
      availableTrackers(
        linkedTrakt(
          state = "limit",
          name = "Ada",
          pending = 2,
          couldNotSend = 1,
          lastSyncAt = "2026-01-02T03:04:05Z",
          syncing = false,
          skipped = 3,
        ),
      ),
    )
    val hints = mutableListOf<String>()
    mount(TrackerTvApi(tracker), onHint = hints::add)
    val context = ApplicationProvider.getApplicationContext<Context>()

    compose.onNodeWithTag(TagSettingsRowTrakt).assertTextContains("Connected as Ada.", substring = true)
    compose.onNodeWithTag(TagSettingsRowTrakt).requestFocus()
    press(Key.DirectionCenter)

    compose.onNodeWithTag(TagTraktSyncNow).assertExists().assertIsFocused()
    compose.onNodeWithTag(TagTraktConnect).assertDoesNotExist()
    compose.onNodeWithText(context.getString(R.string.trakt_limit)).assertExists()
    compose.onNodeWithText(context.resources.getQuantityString(R.plurals.trakt_pending, 2, "2")).assertExists()
    compose.onNodeWithText(context.resources.getQuantityString(R.plurals.trakt_could_not_send, 1, "1")).assertExists()
    compose.onNodeWithText(context.getString(R.string.trakt_skipped, "3")).assertExists()

    compose.onNodeWithTag(TagTraktDisconnect).requestFocus()
    press(Key.DirectionCenter)
    compose.onNodeWithText(context.getString(R.string.trakt_disconnect_confirm)).assertExists()
    compose.onNodeWithTag(TagTraktCancel).assertIsFocused()
    press(Key.DirectionCenter)
    assertEquals(0, tracker.disconnectCalls)

    tracker.trackersAnswer = { availableTrackers() }
    compose.onNodeWithTag(TagTraktDisconnect).requestFocus()
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagTraktDisconnectConfirm).requestFocus()
    press(Key.DirectionCenter)

    assertEquals(1, tracker.disconnectCalls)
    assertEquals(listOf(context.getString(R.string.trakt_disconnected)), hints)
    compose.onNodeWithTag(TagTraktConnect).assertExists()
  }

  @Test
  fun `the panel takes focus when its state has no enabled button`() {
    mountPanel(mutableStateOf<TraktState>(TraktState.Ready(availableTrackers().copy(enabled = false))))

    compose.onNode(SemanticsMatcher.expectValue(SemanticsProperties.Focused, true)).assertExists()
  }

  @Test
  fun `focus returns to the panel when its button becomes unavailable`() {
    val state = mutableStateOf<TraktState>(TraktState.Ready(availableTrackers(), pendingTrakt()))
    mountPanel(state)
    compose.onNodeWithTag(TagTraktCancel).assertIsFocused()

    compose.runOnIdle {
      state.value = TraktState.Ready(availableTrackers(), pendingTrakt(), busy = true)
    }
    compose.waitForIdle()

    compose.onNodeWithTag(TagTraktCancel).assertIsNotFocused()
    compose.onNode(SemanticsMatcher.expectValue(SemanticsProperties.Focused, true)).assertExists()
  }

  @Test
  fun `a linked status without its overview focuses Disconnect instead of a no-op Sync now`() {
    val initial = TraktState.Ready(
      overview = availableTrackers(),
      connect = TrackerConnectStatusDto(status = "linked", serviceUserName = "Ada"),
    )
    val state = mutableStateOf<TraktState>(initial)

    mountPanel(state, onAskDisconnect = { state.value = initial.copy(confirmDisconnect = true) })

    compose.onNodeWithTag(TagTraktSyncNow).assertDoesNotExist()
    compose.onNodeWithTag(TagTraktDisconnect).assertIsFocused()
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagTraktDisconnectConfirm).assertExists()
    compose.onNodeWithTag(TagTraktCancel).assertIsFocused()
  }

  private class TrackerTvApi(private val tracker: FakeTrackerApi) : FakeTvApi() {
    init {
      settingsValue = SettingsResponse(uiLanguage = "en", audioLanguage = "en", subtitleLanguage = "cs", startView = "home")
    }

    override suspend fun trackers(): TrackerOverviewDto = tracker.trackers()

    override suspend fun startTraktConnect(): TrackerConnectStatusDto = tracker.startTraktConnect()

    override suspend fun traktConnectStatus(): TrackerConnectStatusDto = tracker.traktConnectStatus()

    override suspend fun cancelTraktConnect() = tracker.cancelTraktConnect()

    override suspend fun disconnectTrakt() = tracker.disconnectTrakt()

    override suspend fun syncTrakt() = tracker.syncTrakt()
  }
}
