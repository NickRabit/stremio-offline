@file:OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)

package cz.stremiooffline.tv.ui.profiles

import android.content.Context
import android.content.Intent
import android.view.KeyEvent as AndroidKeyEvent
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEvent
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsNotFocused
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.performKeyPress
import androidx.compose.ui.test.pressKey
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import cz.stremiooffline.tv.R
import cz.stremiooffline.tv.data.ProfileDto
import cz.stremiooffline.tv.data.SwitchOutcome
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import androidx.compose.ui.test.assertIsDisplayed
import cz.stremiooffline.tv.data.ApiFailure
import cz.stremiooffline.tv.data.ApiError
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class ProfileSwitcherScreenTest {

  @get:Rule val compose = createEmptyComposeRule()

  private lateinit var scenario: ActivityScenario<ComponentActivity>
  private val dispatcher = UnconfinedTestDispatcher()
  private val context: Context get() = ApplicationProvider.getApplicationContext()

  @Before
  fun launchHost() {
    Dispatchers.setMain(dispatcher)
    scenario = ActivityScenario.launch(
      Intent(ApplicationProvider.getApplicationContext(), ComponentActivity::class.java)
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
    )
  }

  @After
  fun closeHost() {
    scenario.close()
    Dispatchers.resetMain()
  }

  private val household = listOf(
    ProfileDto("usr_ondra", "Ondra", "password", current = true),
    ProfileDto("usr_jana", "Jana", "pin"),
    ProfileDto("usr_kids", "Kids", "none"),
  )

  private fun mount(
    api: FakeProfileApi,
    onClose: () -> Unit = {},
    onSwitched: () -> Unit = {},
    onNobody: () -> Unit = {},
    onSignOut: (() -> Unit)? = null,
    onSettings: (() -> Unit)? = null,
    onChangePicture: (() -> Unit)? = null,
    onAddAccount: (() -> Unit)? = null,
    onSignOutDevice: (() -> Unit)? = null,
    mode: SwitcherMode = SwitcherMode.Normal,
    child: Boolean = false,
    onEmpty: () -> Unit = {},
  ): ProfileSwitcherViewModel {
    val viewModel = ProfileSwitcherViewModel(api, onSwitched, onNobody, mode, child, onEmpty)
    scenario.onActivity { activity ->
      activity.setContent {
        ProfileSwitcherScreen(
          viewModel,
          onClose = onClose,
          onSignOut = onSignOut,
          onSettings = onSettings,
          onChangePicture = onChangePicture,
          onAddAccount = onAddAccount,
          onSignOutDevice = onSignOutDevice,
        )
      }
    }
    compose.waitForIdle()
    return viewModel
  }

  private fun press(key: Key) {
    compose.onRoot().performKeyInput { pressKey(key) }
    compose.waitForIdle()
  }

  private fun longPress(tag: String, heldFromBefore: Boolean = false) {
    if (!heldFromBefore) compose.onNodeWithTag(tag).performKeyPress(
      KeyEvent(AndroidKeyEvent(AndroidKeyEvent.ACTION_DOWN, AndroidKeyEvent.KEYCODE_DPAD_CENTER)),
    )
    compose.onNodeWithTag(tag).performKeyPress(
      KeyEvent(
        AndroidKeyEvent(
          0L,
          0L,
          AndroidKeyEvent.ACTION_DOWN,
          AndroidKeyEvent.KEYCODE_DPAD_CENTER,
          1,
        ),
      ),
    )
    compose.onRoot().performKeyPress(
      KeyEvent(AndroidKeyEvent(AndroidKeyEvent.ACTION_UP, AndroidKeyEvent.KEYCODE_DPAD_CENTER)),
    )
    compose.waitForIdle()
  }

  @Test
  fun `the current profile is skipped by focus and left right move`() {
    mount(FakeProfileApi(household))
    compose.onNodeWithTag(profileTag("usr_jana")).assertIsFocused()
    press(Key.DirectionLeft)
    compose.onNodeWithTag(profileTag("usr_jana")).assertIsFocused()
    press(Key.DirectionRight)
    compose.onNodeWithTag(profileTag("usr_kids")).assertIsFocused()
    press(Key.DirectionLeft)
    compose.onNodeWithTag(profileTag("usr_jana")).assertIsFocused()
  }

  @Test
  fun `a list that cannot be read says so and OK on Try again reads it again`() {
    val api = FakeProfileApi(household).apply { profilesError = ApiError(ApiFailure.Unreachable) }
    mount(api)
    compose.onNodeWithTag(TagProfileError).assertIsDisplayed()
    compose.onNodeWithTag(TagProfilesRetry).assertIsFocused()
    api.profilesError = null
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagProfileError).assertDoesNotExist()
    compose.onNodeWithTag(profileTag("usr_jana")).assertIsFocused()
  }

  @Test
  fun `a list with nobody to switch to says so, reports it and OK on Close leaves`() {
    var gone = 0
    var closed = 0
    mount(FakeProfileApi(household.take(1)), onClose = { closed++ }, onNobody = { gone++ })
    compose.onNodeWithTag(TagProfilesEmpty).assertIsDisplayed()
    compose.onNodeWithTag(TagProfilesClose).assertIsFocused()
    assertEquals(1, gone)
    press(Key.DirectionCenter)
    assertEquals(1, closed)
  }

  @Test
  fun `LEFT and RIGHT never leave the profiles for sign out`() {
    var signedOut = 0
    mount(FakeProfileApi(household), onSignOut = { signedOut += 1 })
    repeat(household.size + 2) { press(Key.DirectionRight) }
    compose.onNodeWithTag(TagProfilesSignOut).assertIsNotFocused()
    repeat(household.size + 2) { press(Key.DirectionLeft) }
    compose.onNodeWithTag(TagProfilesSignOut).assertIsNotFocused()
    press(Key.DirectionCenter)
    assertEquals(0, signedOut)
  }

  @Test
  fun `sign out is reachable by DOWN without taking initial focus`() {
    var signedOut = 0
    mount(FakeProfileApi(household), onSignOut = { signedOut += 1 })
    compose.onNodeWithTag(profileTag("usr_jana")).assertIsFocused()
    compose.onNodeWithTag(TagProfilesSignOut).assertIsNotFocused()

    press(Key.DirectionDown)
    compose.onNodeWithTag(TagProfilesSignOut).assertIsFocused()
    press(Key.DirectionCenter)
    assertEquals(1, signedOut)
  }

  @Test
  fun `Settings and Sign out share a row reached by DOWN then RIGHT`() {
    var settings = 0
    var signedOut = 0
    mount(
      FakeProfileApi(household),
      onSignOut = { signedOut += 1 },
      onSettings = { settings += 1 },
    )
    compose.onNodeWithTag(profileTag("usr_jana")).assertIsFocused()

    press(Key.DirectionDown)
    compose.onNodeWithTag(TagProfilesSettings).assertIsFocused()
    press(Key.DirectionRight)
    compose.onNodeWithTag(TagProfilesSignOut).assertIsFocused()
    press(Key.DirectionCenter)

    assertEquals(0, settings)
    assertEquals(1, signedOut)
  }

  @Test
  fun `Settings is absent without a settings action`() {
    mount(FakeProfileApi(household), onSignOut = {})

    compose.onNodeWithTag(TagProfilesSettings).assertDoesNotExist()
    press(Key.DirectionDown)
    compose.onNodeWithTag(TagProfilesSignOut).assertIsFocused()
  }

  @Test
  fun `Change picture exists only for a child action`() {
    mount(FakeProfileApi(household), onSignOut = {})
    compose.onNodeWithTag(TagProfilesPicture).assertDoesNotExist()

    var changes = 0
    mount(
      FakeProfileApi(household),
      onSignOut = {},
      onChangePicture = { changes += 1 },
    )
    // DOWN lands on the first action whichever profile was focused; Sign out is the last one.
    press(Key.DirectionDown)
    compose.onNodeWithTag(TagProfilesPicture).assertIsFocused()
    press(Key.DirectionRight)
    compose.onNodeWithTag(TagProfilesSignOut).assertIsFocused()
    press(Key.DirectionLeft)
    press(Key.DirectionCenter)
    assertEquals(1, changes)
  }

  @Test
  fun `the empty state puts sign out below Close`() {
    var signedOut = 0
    mount(FakeProfileApi(household.take(1)), onSignOut = { signedOut += 1 })
    compose.onNodeWithTag(TagProfilesClose).assertIsFocused()
    compose.onNodeWithTag(TagProfilesSignOut).assertIsNotFocused()

    press(Key.DirectionDown)
    compose.onNodeWithTag(TagProfilesSignOut).assertIsFocused()
    press(Key.DirectionCenter)
    assertEquals(1, signedOut)
  }

  @Test
  fun `a list with another profile shows no empty notice`() {
    var gone = 0
    mount(FakeProfileApi(household), onNobody = { gone++ })
    compose.onNodeWithTag(TagProfilesEmpty).assertDoesNotExist()
    assertEquals(0, gone)
  }

  @Test
  fun `OK on a none profile calls switchProfile with no secret and reports the switch`() {
    val api = FakeProfileApi(household)
    var switched = 0
    mount(api, onSwitched = { switched++ })
    press(Key.DirectionRight)
    compose.onNodeWithTag(profileTag("usr_kids")).assertIsFocused()
    press(Key.DirectionCenter)
    compose.waitForIdle()
    assertEquals(listOf(Triple("usr_kids", null, null)), api.switchCalls)
    assertEquals(1, switched)
  }

  @Test
  fun `PIN pad focus starts on 5 and D-pad 2-4-6-8 then confirm sends the pin`() {
    val api = FakeProfileApi(household)
    mount(api)
    press(Key.DirectionCenter)
    compose.waitForIdle()
    compose.onNodeWithTag(pinKeyTag("5")).assertIsFocused()
    press(Key.DirectionUp); press(Key.DirectionCenter)
    press(Key.DirectionDown); press(Key.DirectionLeft); press(Key.DirectionCenter)
    press(Key.DirectionRight); press(Key.DirectionRight); press(Key.DirectionCenter)
    press(Key.DirectionDown); press(Key.DirectionLeft); press(Key.DirectionCenter)
    press(Key.DirectionDown); press(Key.DirectionRight); press(Key.DirectionCenter)
    compose.waitForIdle()
    assertEquals(listOf(Triple("usr_jana", "2468", null)), api.switchCalls)
  }

  @Test
  fun `number keys and Enter send the pin`() {
    val api = FakeProfileApi(household)
    mount(api)
    press(Key.DirectionCenter)
    compose.waitForIdle()
    compose.onNodeWithTag(pinKeyTag("5")).assertIsFocused()
    press(Key.Two); press(Key.Four); press(Key.Six); press(Key.Eight)
    press(Key.Enter)
    compose.waitForIdle()
    assertEquals(listOf(Triple("usr_jana", "2468", null)), api.switchCalls)
  }

  @Test
  fun `DEL deletes a digit`() {
    val api = FakeProfileApi(household, SwitchOutcome.WrongPin)
    mount(api)
    press(Key.DirectionCenter)
    compose.waitForIdle()
    press(Key.Two); press(Key.Four); press(Key.Six)
    press(Key.Backspace)
    press(Key.Eight)
    press(Key.Enter)
    compose.waitForIdle()
    assertEquals("248", api.switchCalls.single().second)
  }

  @Test
  fun `wrong PIN clears the dots and shows err_bad_pin`() {
    val api = FakeProfileApi(household, SwitchOutcome.WrongPin)
    mount(api)
    press(Key.DirectionCenter)
    compose.waitForIdle()
    press(Key.One); press(Key.Two); press(Key.Three); press(Key.Four)
    press(Key.Enter)
    compose.waitForIdle()
    compose.onNodeWithTag(TagPinDots).assertCountEquals(0)
    compose.onNodeWithText(context.getString(R.string.err_bad_pin)).assertExists()
  }

  @Test
  fun `PinLocked moves to the password step with the hint`() {
    val api = FakeProfileApi(household, SwitchOutcome.PinLocked)
    mount(api)
    press(Key.DirectionCenter)
    compose.waitForIdle()
    press(Key.One); press(Key.Two); press(Key.Three); press(Key.Four)
    press(Key.Enter)
    compose.waitForIdle()
    compose.onNodeWithText(context.getString(R.string.profiles_pin_locked)).assertExists()
    compose.onNodeWithTag(TagProfilePassword).assertExists()
  }

  @Test
  fun `a password switch for an account without a PIN suggests setting one`() {
    val profiles = listOf(
      ProfileDto("usr_ondra", "Ondra", "none", current = true),
      ProfileDto("usr_password", "Password", "password"),
    )
    mount(FakeProfileApi(profiles))

    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagProfilePassword).assertExists()
    compose.onNodeWithText(context.getString(R.string.profiles_set_pin_to_switch)).assertExists()
  }

  @Test
  fun `a PIN lockout password fallback does not suggest setting a PIN`() {
    val profiles = listOf(
      ProfileDto("usr_ondra", "Ondra", "none", current = true),
      ProfileDto("usr_pin", "PIN", "pin", pinLocked = true),
    )
    mount(FakeProfileApi(profiles))

    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagProfilePassword).assertExists()
    compose.onNodeWithText(context.getString(R.string.profiles_set_pin_to_switch)).assertDoesNotExist()
  }

  @Test
  fun `Wait disables confirm`() {
    val api = FakeProfileApi(household, SwitchOutcome.Wait(30))
    mount(api)
    press(Key.DirectionCenter)
    compose.waitForIdle()
    press(Key.One); press(Key.Two); press(Key.Three); press(Key.Four)
    press(Key.Enter)
    compose.waitForIdle()
    compose.onNodeWithTag(pinKeyTag("confirm")).assertIsNotEnabled()
  }

  @Test
  fun `Back from the PIN pad returns to the row`() {
    mount(FakeProfileApi(household))
    press(Key.DirectionCenter)
    compose.waitForIdle()
    compose.onNodeWithTag(TagPinPad).assertExists()
    scenario.onActivity { it.onBackPressedDispatcher.onBackPressed() }
    compose.waitForIdle()
    compose.onNodeWithTag(profileTag("usr_jana")).assertExists()
    compose.onNodeWithTag(TagPinPad).assertDoesNotExist()
  }

  @Test
  fun `a password switch answered second factor stays on the list and does not switch`() {
    val profiles = listOf(
      ProfileDto("usr_ondra", "Ondra", "none", current = true),
      ProfileDto("usr_admin", "Admin", "password"),
    )
    val api = FakeProfileApi(profiles, SwitchOutcome.SecondFactor)
    var switched = 0
    mount(api, onSwitched = { switched++ })
    press(Key.DirectionCenter)
    compose.waitForIdle()
    compose.onNodeWithTag(TagProfilePassword).assertExists()
    press(Key.DirectionCenter)
    press(Key.A)
    press(Key.DirectionDown)
    press(Key.DirectionCenter)
    compose.waitForIdle()

    compose.onNodeWithTag(profileTag("usr_admin")).assertExists()
    compose.onNodeWithTag(TagProfilePassword).assertDoesNotExist()
    compose.onNodeWithText(context.getString(R.string.tv_switch_second_factor)).assertExists()
    assertEquals(1, api.switchCalls.size)
    assertEquals("usr_admin", api.switchCalls.single().first)
    assertEquals(0, switched)
  }

  @Test
  fun `Add account is right of the last account and OK opens add mode`() {
    var added = 0
    val api = FakeProfileApi(household, canAddValue = true)
    mount(api, onAddAccount = { added += 1 })

    compose.onNodeWithTag(profileTag("usr_jana")).assertIsFocused()
    press(Key.DirectionRight)
    compose.onNodeWithTag(profileTag("usr_kids")).assertIsFocused()
    press(Key.DirectionRight)
    compose.onNodeWithTag(TagProfileAdd).assertIsFocused()
    press(Key.DirectionCenter)

    assertEquals(1, added)
  }

  @Test
  fun `long press on a PIN tile and a D-pad PIN removes it and focuses its neighbour`() {
    val api = FakeProfileApi(household)
    mount(api)
    compose.onNodeWithTag(profileTag("usr_jana")).assertIsFocused()

    longPress(profileTag("usr_jana"))

    compose.onNodeWithTag(TagPinPad).assertExists()
    compose.onNodeWithTag(pinKeyTag("5")).assertIsFocused()
    press(Key.DirectionUp); press(Key.DirectionCenter)
    press(Key.DirectionDown); press(Key.DirectionLeft); press(Key.DirectionCenter)
    press(Key.DirectionRight); press(Key.DirectionRight); press(Key.DirectionCenter)
    press(Key.DirectionDown); press(Key.DirectionLeft); press(Key.DirectionCenter)
    press(Key.DirectionDown); press(Key.DirectionRight); press(Key.DirectionCenter)
    compose.waitForIdle()

    assertEquals(listOf(Triple("usr_jana", "2468", null)), api.forgetCalls)
    compose.onNodeWithTag(profileTag("usr_kids")).assertIsFocused()
  }

  @Test
  fun `the press that opened the switcher neither removes nor switches`() {
    val api = FakeProfileApi(household)
    val viewModel = mount(api)
    press(Key.DirectionRight)
    longPress(profileTag("usr_kids"), heldFromBefore = true)
    assertEquals(SwitcherStep.Choose, viewModel.step)
    assertTrue(api.switchCalls.isEmpty())
    longPress(profileTag("usr_kids"))
    assertTrue(viewModel.step is SwitcherStep.ConfirmRemove)
  }

  @Test
  fun `long press on a none account asks to confirm before removal`() {
    val api = FakeProfileApi(household)
    mount(api)
    press(Key.DirectionRight)
    compose.onNodeWithTag(profileTag("usr_kids")).assertIsFocused()

    longPress(profileTag("usr_kids"))

    compose.onNodeWithTag(TagProfileRemoveConfirm).assertExists()
    compose.onNodeWithTag(TagProfileRemoveBack).assertIsFocused()
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagProfileRemoveConfirm).assertDoesNotExist()
    assertTrue(api.forgetCalls.isEmpty())

    longPress(profileTag("usr_kids"))
    compose.onNodeWithTag(TagProfileRemoveConfirm).assertExists()
    press(Key.DirectionRight)
    compose.onNodeWithTag(TagProfileRemove).assertIsFocused()
    press(Key.DirectionCenter)
    compose.waitForIdle()

    assertEquals(listOf(Triple("usr_kids", null, null)), api.forgetCalls)
  }

  @Test
  fun `an expired account shows the badge and opens the password step`() {
    val profiles = listOf(
      ProfileDto("usr_ondra", "Ondra", "none", current = true),
      ProfileDto("usr_expired", "Host", "password", expired = true),
    )
    mount(FakeProfileApi(profiles))

    compose.onNodeWithTag(profileTag("usr_expired")).assertIsFocused()
    compose.onNodeWithText(context.getString(R.string.profiles_expired)).assertExists()
    press(Key.DirectionCenter)

    compose.onNodeWithTag(TagProfilePassword).assertExists()
    compose.onNodeWithText(context.getString(R.string.profiles_expired_hint)).assertExists()
  }

  @Test
  fun `a child sees no Add tile and cannot remove an account by long press`() {
    val api = FakeProfileApi(household, canAddValue = true)
    mount(api, child = true)

    compose.onNodeWithTag(TagProfileAdd).assertDoesNotExist()
    compose.onNodeWithTag(profileTag("usr_jana")).assertIsFocused()
    longPress(profileTag("usr_jana"))

    compose.onNodeWithTag(TagPinPad).assertDoesNotExist()
    compose.onNodeWithTag(TagProfileRemoveConfirm).assertDoesNotExist()
    assertTrue(api.forgetCalls.isEmpty())
  }

  @Test
  fun `chooser ignores long press when the server does not allow removal`() {
    val profiles = listOf(
      ProfileDto("usr_jana", "Jana", "pin"),
      ProfileDto("usr_kids", "Kids", "none"),
    )
    val api = FakeProfileApi(profiles, canSignOutValue = true, canRemoveValue = false)
    mount(api, mode = SwitcherMode.Chooser, onSignOutDevice = {})

    compose.onNodeWithTag(profileTag("usr_jana")).assertIsFocused()
    longPress(profileTag("usr_jana"))

    compose.onNodeWithTag(TagProfileSwitcher).assertExists()
    compose.onNodeWithTag(TagPinPad).assertDoesNotExist()
    compose.onNodeWithTag(TagProfileRemoveConfirm).assertDoesNotExist()
    assertTrue(api.forgetCalls.isEmpty())
  }

  @Test
  fun `chooser reports an empty account list`() {
    var gone = 0
    mount(
      FakeProfileApi(emptyList(), canSignOutValue = true),
      mode = SwitcherMode.Chooser,
      onEmpty = { gone += 1 },
    )

    assertEquals(1, gone)
  }

  @Test
  fun `chooser reports an unauthorized account list`() {
    var gone = 0
    val api = FakeProfileApi().apply {
      profilesError = ApiError(ApiFailure.SessionExpired, status = 401)
    }
    mount(
      api,
      mode = SwitcherMode.Chooser,
      onEmpty = { gone += 1 },
    )

    assertEquals(1, gone)
  }

  @Test
  fun `chooser ignores Back and DOWN reaches sign out of all accounts`() {
    val profiles = listOf(
      ProfileDto("usr_jana", "Jana", "pin"),
      ProfileDto("usr_kids", "Kids", "none"),
    )
    val api = FakeProfileApi(profiles, canSignOutValue = true)
    var closed = 0
    var signedOut = 0
    mount(
      api,
      onClose = { closed += 1 },
      onSignOutDevice = { signedOut += 1 },
      mode = SwitcherMode.Chooser,
    )

    scenario.onActivity { it.onBackPressedDispatcher.onBackPressed() }
    compose.waitForIdle()
    compose.onNodeWithTag(TagProfileSwitcher).assertExists()
    assertEquals(0, closed)
    compose.onNodeWithTag(profileTag("usr_jana")).assertIsFocused()

    press(Key.DirectionDown)
    compose.onNodeWithTag(TagProfilesSignOutDevice).assertIsFocused()
    press(Key.DirectionCenter)
    assertEquals(1, signedOut)
  }
}

private fun androidx.compose.ui.test.SemanticsNodeInteraction.assertCountEquals(count: Int) {
  val actual = fetchSemanticsNode().children.size
  assertEquals(count, actual)
}
