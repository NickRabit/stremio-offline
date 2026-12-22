@file:OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)

package cz.stremiooffline.tv.ui.settings

import android.content.Intent
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.remember
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.pressKey
import androidx.compose.ui.test.requestFocus
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.lifecycle.Lifecycle
import cz.stremiooffline.tv.data.SettingsResponse
import cz.stremiooffline.tv.ui.FakeTvApi
import cz.stremiooffline.tv.update.FakeUpdateController
import cz.stremiooffline.tv.update.LocalUpdates
import cz.stremiooffline.tv.update.UpdateController
import cz.stremiooffline.tv.update.UpdateCheck
import cz.stremiooffline.tv.update.UpdateFailure
import cz.stremiooffline.tv.update.UpdateState
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class SettingsAutoUpdateTest {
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

  @Test
  fun `an adult toggles automatic updates with the center key`() {
    val updates = FakeUpdateController(state = UpdateState.Current, enabled = true)
    mount(updates)

    compose.onNodeWithTag(TagSettingsRowAutoUpdate)
      .assertTextContains("Automatic updates", substring = true)
      .assertTextContains("On", substring = true)
      .requestFocus()
      .assertIsFocused()
    press(Key.DirectionCenter)

    assertEquals(1, updates.setEnabledCalls)
    assertFalse(updates.enabled.value)
  }

  @Test
  fun `child accounts and a missing provider hide both update rows`() {
    mount(
      FakeUpdateController(state = UpdateState.Ready("0.7.272", silent = false), enabled = true),
      child = true,
      installPermission = { "blocked" },
    )
    compose.onNodeWithTag(TagSettingsRowAutoUpdate).assertDoesNotExist()
    compose.onNodeWithTag(TagSettingsRowInstallPermission).assertDoesNotExist()
    compose.onNodeWithTag(TagSettingsRowUpdateAction).assertDoesNotExist()
  }

  @Test
  fun `the default provider has no update toggle`() {
    mount(updates = null, installPermission = { "blocked" })

    compose.onNodeWithTag(TagSettingsRowAutoUpdate).assertDoesNotExist()
    compose.onNodeWithTag(TagSettingsRowInstallPermission).assertDoesNotExist()
    compose.onNodeWithTag(TagSettingsRowUpdateAction).assertDoesNotExist()
  }

  @Test
  fun `blocked install permission can be opened before an update is available`() {
    val updates = FakeUpdateController(state = UpdateState.Current, enabled = false)
    mount(updates, installPermission = { "blocked" })

    compose.onNodeWithTag(TagSettingsRowInstallPermission)
      .assertTextContains("Allow installs from this app", substring = true)
      .requestFocus()
      .assertIsFocused()
    press(Key.DirectionCenter)

    scenario.onActivity { activity ->
      val started = shadowOf(activity).nextStartedActivity
      assertEquals(android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, started.action)
      assertEquals("package:${activity.packageName}", started.dataString)
    }
  }

  @Test
  fun `install permission is read again after returning from Android settings`() {
    var permission = "blocked"
    mount(
      FakeUpdateController(state = UpdateState.Current, enabled = true),
      installPermission = { permission },
    )
    compose.onNodeWithTag(TagSettingsRowInstallPermission).assertExists()

    permission = "allowed"
    scenario.moveToState(Lifecycle.State.STARTED)
    scenario.moveToState(Lifecycle.State.RESUMED)
    compose.waitForIdle()

    compose.onNodeWithTag(TagSettingsRowInstallPermission).assertDoesNotExist()
  }

  @Test
  fun `granting install permission returns focus to automatic updates`() {
    var permission = "blocked"
    mount(
      FakeUpdateController(state = UpdateState.Current, enabled = true),
      installPermission = { permission },
      openPermissionSettings = { true },
    )
    compose.onNodeWithTag(TagSettingsRowInstallPermission).requestFocus().assertIsFocused()
    press(Key.DirectionCenter)

    permission = "allowed"
    scenario.moveToState(Lifecycle.State.STARTED)
    scenario.moveToState(Lifecycle.State.RESUMED)
    compose.waitForIdle()

    compose.onNodeWithTag(TagSettingsRowAutoUpdate).assertIsFocused()
  }

  @Test
  fun `granting permission from install update keeps focus on the install row`() {
    var permission = "blocked"
    val updates = FakeUpdateController(state = UpdateState.Ready("0.7.272", silent = true), enabled = true)
    mount(
      updates,
      installPermission = { permission },
      openPermissionSettings = { true },
    )
    compose.onNodeWithTag(TagSettingsRowUpdateAction).requestFocus().assertIsFocused()
    press(Key.DirectionCenter)
    assertEquals(0, updates.installNowCalls)

    permission = "allowed"
    scenario.moveToState(Lifecycle.State.STARTED)
    scenario.moveToState(Lifecycle.State.RESUMED)
    compose.waitForIdle()

    compose.onNodeWithTag(TagSettingsRowUpdateAction).assertIsFocused()
  }

  @Test
  fun `a silent ready update is reachable with the D-pad and installs on center`() {
    val updates = FakeUpdateController(state = UpdateState.Ready("0.7.272", silent = true), enabled = true)
    mount(updates)

    compose.onNodeWithTag(TagSettingsRowUpdateAction)
      .assertTextContains("0.7.272", substring = true)
    compose.onNodeWithTag(TagSettingsRowAutoUpdate).requestFocus().assertIsFocused()
    press(Key.DirectionDown)
    compose.onNodeWithTag(TagSettingsRowUpdateAction).assertIsFocused()
    press(Key.DirectionCenter)

    assertEquals(1, updates.installNowCalls)
  }

  @Test
  fun `focus stays on install while Android asks and after the user cancels`() {
    val updates = FakeUpdateController(state = UpdateState.NeedsConfirmation("0.7.272"), enabled = true)
    updates.onInstallNow = { updates.state.value = UpdateState.Installing("0.7.272") }
    mount(updates)

    compose.onNodeWithTag(TagSettingsRowAutoUpdate).requestFocus().assertIsFocused()
    press(Key.DirectionDown)
    compose.onNodeWithTag(TagSettingsRowUpdateAction).assertIsFocused()
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagSettingsRowUpdateAction).assertIsFocused()

    updates.state.value = UpdateState.Failed("0.7.272", UpdateFailure.Install)
    compose.waitForIdle()
    compose.onNodeWithTag(TagSettingsRowUpdateAction).assertIsFocused()
    press(Key.DirectionCenter)
    assertEquals(2, updates.installNowCalls)
  }

  @Test
  fun `one row checks first and installs once there is something to install`() {
    val updates = FakeUpdateController(state = UpdateState.Current, enabled = true)
    mount(updates)
    val action = compose.onNodeWithTag(TagSettingsRowUpdateAction)
    compose.onNodeWithTag(TagSettingsRowAutoUpdate).requestFocus().assertIsFocused()
    press(Key.DirectionDown)
    action.assertIsFocused().assertTextContains("Check for updates")
    press(Key.DirectionCenter)
    assertEquals(1, updates.checkCalls)

    updates.state.value = UpdateState.Failed("0.7.272", UpdateFailure.Download)
    compose.waitForIdle()
    action.assertTextContains("Check for updates").assertTextContains("Download failed")

    updates.state.value = UpdateState.Ready("0.7.272", silent = false)
    compose.waitForIdle()
    action.assertIsFocused().assertTextContains("Install version 0.7.272")
    press(Key.DirectionCenter)
    assertEquals(1, updates.checkCalls)
    assertEquals(1, updates.installNowCalls)
  }

  @Test
  fun `a server out of reach keeps the install and an invalid one takes it away`() {
    val updates = FakeUpdateController(state = UpdateState.Ready("0.7.272", silent = false), enabled = true)
    updates.check.value = UpdateCheck(UpdateCheck.UNAVAILABLE, 200, 100)
    mount(updates)
    val action = compose.onNodeWithTag(TagSettingsRowUpdateAction)
    action.assertTextContains("Install version 0.7.272")

    updates.check.value = UpdateCheck(UpdateCheck.INVALID, 200, 100)
    compose.waitForIdle()
    action.assertTextContains("Check for updates").assertTextContains("Invalid server version")
  }

  @Test
  fun `the action row describes a download in progress`() {
    mount(FakeUpdateController(state = UpdateState.Downloading("0.7.272"), enabled = true))

    compose.onNodeWithTag(TagSettingsRowUpdateAction)
      .assertTextContains("Downloading version 0.7.272", substring = true)
  }

  @Test
  fun `a failed server check is visible and can be retried with the remote`() {
    val updates = FakeUpdateController(state = UpdateState.Current)
    updates.check.value = UpdateCheck(UpdateCheck.UNAVAILABLE, 100, null)
    mount(updates)
    val action = compose.onNodeWithTag(TagSettingsRowUpdateAction)
    action.assertTextContains("Could not reach the server", substring = true).requestFocus()
    press(Key.DirectionCenter)
    assertEquals(1, updates.checkCalls)
    updates.check.value = UpdateCheck(UpdateCheck.OK, 200, 201)
    action.assertTextContains("The server does not offer a newer version", substring = true)
    updates.enabled.value = false
    action.assertDoesNotExist()
  }

  private fun mount(
    updates: UpdateController?,
    child: Boolean = false,
    installPermission: (android.content.Context) -> String = { "unknown" },
    openPermissionSettings: (android.content.Context) -> Boolean = ::openInstallPermissionSettings,
  ) {
    val api = FakeTvApi().apply {
      settingsValue = SettingsResponse(uiLanguage = "en", audioLanguage = "en", subtitleLanguage = "cs", startView = "home")
    }
    scenario.onActivity { activity ->
      activity.setContent {
        if (updates == null) {
          SettingsRoute(
            api = api,
            username = "demo",
            focusRequester = remember { FocusRequester() },
            onSignOut = {},
            onLocale = {},
            child = child,
            installPermission = installPermission,
            openPermissionSettings = openPermissionSettings,
          )
        } else {
          CompositionLocalProvider(LocalUpdates provides updates) {
            SettingsRoute(
              api = api,
              username = "demo",
              focusRequester = remember { FocusRequester() },
              onSignOut = {},
              onLocale = {},
              child = child,
              installPermission = installPermission,
              openPermissionSettings = openPermissionSettings,
            )
          }
        }
      }
    }
    compose.waitForIdle()
  }

  private fun press(key: Key) {
    compose.onRoot().performKeyInput { pressKey(key) }
    compose.waitForIdle()
  }
}
