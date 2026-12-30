@file:OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)

package cz.stremiooffline.tv.ui.signin

import androidx.activity.ComponentActivity
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.test.assertIsFocused
import cz.stremiooffline.tv.data.ApiFailure
import org.junit.Assert.assertEquals
import androidx.compose.ui.test.assertContentDescriptionEquals
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsNotFocused
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.pressKey
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import org.junit.Rule
import org.junit.Test
import cz.stremiooffline.tv.data.PairingErrorInfo
import cz.stremiooffline.tv.data.PairingFailure
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class SignInScreenTest {

  @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

  private val Ready = SignInState(server = "http://nas:8090", check = ServerCheck.Found("0.7.61"))

  private class FakeActions(initial: SignInState) : SignInActions {
    override var state: SignInState by mutableStateOf(initial)
    val changed = mutableListOf<Pair<String, String>>()

    override fun onServerChange(value: String) {
      changed += "server" to value
      state = state.copy(server = value)
    }

    override fun onUsernameChange(value: String) {
      state = state.copy(username = value)
    }

    override fun onPasswordChange(value: String) {
      state = state.copy(password = value)
    }

    override fun checkServer() {}

    var onSignIn: () -> Unit = {}

    override fun signIn() = onSignIn()

    val submittedCodes = mutableListOf<String>()

    override fun onCodeChange(value: String) {
      state = state.copy(code = value)
    }

    override fun submitCode() {
      submittedCodes += state.code
    }

    override fun cancelCode() {
      state = state.copy(challenge = null, code = "", error = null)
    }

    var onStartPairing: () -> Unit = {
      state = state.copy(pairing = PairingState.Waiting("ABCDEF23", 300, 5, "http://nas:8090/?pair=ABCDEF23"))
    }

    override fun startPairing() = onStartPairing()

    override fun cancelPairing() {
      state = state.copy(pairing = PairingState.Idle)
    }

    override fun onScreenLeave() {}
  }

  private fun mount(actions: SignInActions = FakeActions(Ready), onBack: (() -> Unit)? = null) {
    compose.setContent {
      SignInScreen(viewModel = actions, prefillAddress = "http://", onBack = onBack)
    }
  }

  @Test
  fun `the address field is focused and the text field is not editing`() {
    mount()

    compose.onNodeWithTag(TagAddress).assertIsFocused()
    // Nothing is editing yet, so the inner text field is not focusable.
    compose.onNodeWithTag(TagUsername).assertIsNotFocused()
  }

  @Test
  fun `add account Back returns to the caller without signing out`() {
    var backs = 0
    val actions = FakeActions(Ready.copy(mode = SignInMode.AddAccount))
    mount(actions, onBack = { backs += 1 })

    compose.onNodeWithText(compose.activity.getString(cz.stremiooffline.tv.R.string.auth_add_account)).assertExists()
    compose.runOnIdle { compose.activity.onBackPressedDispatcher.onBackPressed() }

    assertEquals(1, backs)
    assertEquals(SignInMode.AddAccount, actions.state.mode)
  }

  @Test
  fun `changing the server says so, and an address already in use opens nothing`() {
    var backs = 0
    mount(FakeActions(Ready.copy(mode = SignInMode.ChangeServer, check = ServerCheck.Same)), onBack = { backs += 1 })

    compose.onNodeWithText(compose.activity.getString(cz.stremiooffline.tv.R.string.tv_change_server)).assertExists()
    compose.onNodeWithText(compose.activity.getString(cz.stremiooffline.tv.R.string.tv_same_server)).assertExists()
    compose.onNodeWithTag(TagAddress).assertIsFocused()
    compose.runOnIdle { compose.activity.onBackPressedDispatcher.onBackPressed() }
    assertEquals(1, backs)
  }

  @Test
  fun `add account ignores Back until the sign-in is no longer busy`() {
    var backs = 0
    val actions = FakeActions(Ready.copy(mode = SignInMode.AddAccount, busy = true))
    mount(actions, onBack = { backs += 1 })

    compose.runOnIdle { compose.activity.onBackPressedDispatcher.onBackPressed() }
    compose.waitForIdle()
    assertEquals(0, backs)

    compose.runOnIdle { actions.state = actions.state.copy(busy = false) }
    compose.waitForIdle()
    compose.runOnIdle { compose.activity.onBackPressedDispatcher.onBackPressed() }
    assertEquals(1, backs)
  }

  @Test
  fun `down moves address to username to password to sign in without OK`() {
    mount()

    compose.onNodeWithTag(TagAddress).performKeyInput { pressKey(Key.DirectionDown) }
    compose.onNodeWithTag(TagUsername).assertIsFocused()

    compose.onNodeWithTag(TagUsername).performKeyInput { pressKey(Key.DirectionDown) }
    compose.onNodeWithTag(TagPassword).assertIsFocused()

    compose.onNodeWithTag(TagPassword).performKeyInput { pressKey(Key.DirectionDown) }
    compose.onNodeWithTag(TagSignIn).assertIsFocused()
  }

  @Test
  fun `the phone action sits right of sign in`() {
    mount()
    for (tag in listOf(TagAddress, TagUsername, TagPassword)) {
      compose.onNodeWithTag(tag).performKeyInput { pressKey(Key.DirectionDown) }
    }
    compose.onNodeWithTag(TagSignIn).performKeyInput { pressKey(Key.DirectionRight) }
    compose.onNodeWithTag(TagPhone).assertIsFocused()
  }

  @Test
  fun `ok starts editing and down ends it and moves to the next field`() {
    val actions = FakeActions(Ready)
    mount(actions)

    compose.onNodeWithTag(TagAddress).performKeyInput { pressKey(Key.DirectionCenter) }
    compose.onNodeWithTag(TagAddress).performKeyInput { pressKey(Key.A) }
    // Editing typed into the field, so the value is no longer the untouched default.
    assert(actions.state.server.contains("a") && actions.state.server != "http://") {
      "expected the typed letter: ${actions.state.server}"
    }

    compose.onNodeWithTag(TagAddress).performKeyInput { pressKey(Key.DirectionDown) }
    compose.onNodeWithTag(TagUsername).assertIsFocused()
  }

  @Test
  fun `a sign-in without a password moves focus to the password`() {
    val actions = FakeActions(Ready.copy(username = "admin"))
    actions.onSignIn = { actions.state = actions.state.copy(missing = SignInField.Password) }
    mount(actions)
    for (tag in listOf(TagAddress, TagUsername, TagPassword)) {
      compose.onNodeWithTag(tag).performKeyInput { pressKey(Key.DirectionDown) }
    }
    compose.onNodeWithTag(TagSignIn).performKeyInput { pressKey(Key.DirectionCenter) }
    compose.waitForIdle()
    compose.onNodeWithTag(TagPassword).assertIsFocused()
  }

  @Test
  fun `a refused sign-in leaves focus on sign in while the server is checked again`() {
    val actions = FakeActions(Ready.copy(username = "admin", password = "secret"))
    // The view model checks the server again before it signs in, so the check is briefly not Found.
    actions.onSignIn = { actions.state = actions.state.copy(busy = true, check = ServerCheck.Checking) }
    mount(actions)
    for (tag in listOf(TagAddress, TagUsername, TagPassword)) {
      compose.onNodeWithTag(tag).performKeyInput { pressKey(Key.DirectionDown) }
    }
    compose.onNodeWithTag(TagSignIn).performKeyInput { pressKey(Key.DirectionCenter) }
    compose.waitForIdle()
    compose.runOnIdle {
      actions.state = actions.state.copy(busy = false, check = ServerCheck.Found("0.7.61"), error = ApiFailure.SourceBannedPermanent)
    }
    compose.waitForIdle()
    compose.onNodeWithTag(TagSignIn).assertIsFocused()
  }

  @Test
  fun `retrying a failed pairing keeps focus inside the pairing panel`() {
    val actions = FakeActions(Ready.copy(pairing = PairingState.Failed(PairingErrorInfo(PairingFailure.SourceBanned, seconds = 600))))
    actions.onStartPairing = { actions.state = actions.state.copy(busy = true, pairing = PairingState.Starting) }
    mount(actions)
    compose.onNodeWithTag(TagPairCancel).performKeyInput { pressKey(Key.DirectionRight) }
    compose.onNodeWithTag(TagPairRetry).assertIsFocused()
    compose.onNodeWithTag(TagPairRetry).performKeyInput { pressKey(Key.DirectionCenter) }
    compose.waitForIdle()
    compose.onNodeWithTag(TagPairCancel).assertIsFocused()
  }

  @Test
  fun `pairing shows the grouped code and gives focus to cancel`() {
    mount(FakeActions(Ready.copy(pairing = PairingState.Waiting("ABCDEF23", 300, 5, "http://nas:8090/?pair=ABCDEF23"))))

    compose.onNodeWithTag(TagPairCode).assertTextContains("ABCD EF23")
    compose.onNodeWithTag(TagPairCancel).assertIsFocused()
  }

  @Test
  fun `cancel returns to password sign in`() {
    val actions = FakeActions(Ready.copy(pairing = PairingState.Waiting("ABCDEF23", 300, 5, "http://nas:8090/?pair=ABCDEF23")))
    mount(actions)

    compose.onNodeWithTag(TagPairCancel).performKeyInput { pressKey(Key.DirectionCenter) }
    compose.onNodeWithTag(TagPairCode).assertDoesNotExist()
    compose.onNodeWithTag(TagPhone).assertIsFocused()
    assert(actions.state.pairing == PairingState.Idle)
  }

  @Test
  fun `ok on the phone action shows the code and back returns to sign in`() {
    val actions = FakeActions(Ready)
    mount(actions)
    for (tag in listOf(TagAddress, TagUsername, TagPassword)) {
      compose.onNodeWithTag(tag).performKeyInput { pressKey(Key.DirectionDown) }
    }
    compose.onNodeWithTag(TagSignIn).performKeyInput { pressKey(Key.DirectionRight) }
    compose.onNodeWithTag(TagPhone).performKeyInput { pressKey(Key.DirectionCenter) }
    compose.onNodeWithTag(TagPairCode).assertTextContains("ABCD EF23")
    compose.onNodeWithTag(TagPairCancel).assertIsFocused()

    compose.runOnIdle { compose.activity.onBackPressedDispatcher.onBackPressed() }
    compose.onNodeWithTag(TagPairCode).assertDoesNotExist()
    compose.onNodeWithTag(TagPhone).assertIsFocused()
    assert(actions.state.pairing == PairingState.Idle)
  }

  @Test
  fun `without an answering server the d-pad stays on the address`() {
    val actions = FakeActions(SignInState(server = "http://nas:8090", check = ServerCheck.Failed(ApiFailure.Unreachable)))
    mount(actions)

    compose.onNodeWithTag(TagAddress).performKeyInput { pressKey(Key.DirectionDown) }
    compose.onNodeWithTag(TagAddress).assertIsFocused()
    compose.onNodeWithTag(TagUsername).assertIsNotFocused()
    compose.onNodeWithTag(TagSignIn).assertIsNotEnabled()
    compose.onNodeWithTag(TagPhone).assertIsNotEnabled()
  }

  @Test
  fun `the waiting code shows a qr code for the link`() {
    mount(FakeActions(Ready.copy(pairing = PairingState.Waiting("ABCDEF23", 300, 5, "http://nas:8090/?pair=ABCDEF23"))))

    compose.onNodeWithTag(TagPairQr).assertContentDescriptionEquals("http://nas:8090/?pair=ABCDEF23")
  }

  @Test
  fun `a second-factor error without a challenge keeps the password fields`() {
    mount(FakeActions(Ready.copy(error = ApiFailure.SecondFactor)))
    compose.waitForIdle()

    compose.onNodeWithTag(TagUsername).assertExists()
    compose.onNodeWithTag(TagPassword).assertExists()
    compose.onNodeWithTag(TagCode).assertDoesNotExist()
    compose.onNodeWithTag(TagAddress).assertIsFocused()
  }

  @Test
  fun `a source ban shows its wait on the password form`() {
    mount(FakeActions(Ready.copy(error = ApiFailure.SourceBanned, errorSeconds = 23)))
    compose.waitForIdle()

    compose.onNodeWithText("Sign-in from this address is blocked. Try again in 23 s.").assertExists()
  }

  @Test
  fun `a waiting pairing view shows a short source ban`() {
    mount(FakeActions(Ready.copy(
      pairing = PairingState.Waiting("ABCDEF23", 300, 5, "http://nas:8090/?pair=ABCDEF23", banSeconds = 12),
    )))
    compose.waitForIdle()

    compose.onNodeWithText("Sign-in from this address is blocked. Try again in 12 s.").assertExists()
  }

  @Test
  fun `a challenge focuses the code field`() {
    mount(FakeActions(Ready.copy(challenge = "tok")))
    compose.waitForIdle()

    compose.onNodeWithTag(TagCode).assertIsFocused()
    compose.onNodeWithTag(TagUsername).assertDoesNotExist()
    compose.onNodeWithTag(TagPassword).assertDoesNotExist()
  }

  @Test
  fun `typing a code and the centre key on submit sends it`() {
    val actions = FakeActions(Ready.copy(challenge = "tok"))
    mount(actions)
    compose.waitForIdle()

    compose.onNodeWithTag(TagCode).performKeyInput { pressKey(Key.DirectionCenter) }
    for (key in listOf(Key.One, Key.Two, Key.Three, Key.Four, Key.Five, Key.Six)) {
      compose.onNodeWithTag(TagCode).performKeyInput { pressKey(key) }
    }
    compose.onNodeWithTag(TagCode).performKeyInput { pressKey(Key.DirectionDown) }
    compose.onNodeWithTag(TagSignIn).assertIsFocused()
    compose.onNodeWithTag(TagSignIn).performKeyInput { pressKey(Key.DirectionCenter) }

    assertEquals(listOf("123456"), actions.submittedCodes)
  }

  @Test
  fun `back on the code step returns to the password fields`() {
    val actions = FakeActions(Ready.copy(challenge = "tok", username = "demo"))
    mount(actions)
    compose.waitForIdle()

    compose.onNodeWithTag(TagCode).performKeyInput { pressKey(Key.DirectionDown) }
    compose.onNodeWithTag(TagSignIn).performKeyInput { pressKey(Key.DirectionDown) }
    compose.onNodeWithTag(TagPhone).performKeyInput { pressKey(Key.DirectionDown) }
    compose.onNodeWithTag(TagCodeBack).performKeyInput { pressKey(Key.DirectionCenter) }

    compose.onNodeWithTag(TagCode).assertDoesNotExist()
    compose.onNodeWithTag(TagUsername).assertExists()
    compose.onNodeWithTag(TagPassword).assertExists()
    assertEquals(null, actions.state.challenge)
  }

  @Test
  fun `sign in with phone is reachable with d-pad down from the code field`() {
    val actions = FakeActions(Ready.copy(challenge = "tok"))
    mount(actions)
    compose.waitForIdle()

    compose.onNodeWithTag(TagCode).performKeyInput { pressKey(Key.DirectionDown) }
    compose.onNodeWithTag(TagSignIn).performKeyInput { pressKey(Key.DirectionDown) }
    compose.onNodeWithTag(TagPhone).assertIsFocused()
    compose.onNodeWithTag(TagPhone).performKeyInput { pressKey(Key.DirectionCenter) }
    compose.onNodeWithTag(TagPairCode).assertTextContains("ABCD EF23")
    assert(actions.state.pairing is PairingState.Waiting)
  }
}
