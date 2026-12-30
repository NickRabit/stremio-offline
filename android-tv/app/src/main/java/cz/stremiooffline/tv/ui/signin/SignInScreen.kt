package cz.stremiooffline.tv.ui.signin

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.focus.focusProperties
import cz.stremiooffline.tv.ui.components.ScanBlock
import cz.stremiooffline.tv.ui.components.ScanNote
import androidx.compose.foundation.focusGroup
import androidx.compose.ui.focus.FocusDirection
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.Text
import cz.stremiooffline.tv.R
import cz.stremiooffline.tv.data.ApiFailure
import cz.stremiooffline.tv.data.PairingFailure
import cz.stremiooffline.tv.ui.components.BrandMark
import cz.stremiooffline.tv.ui.components.FocusButton
import cz.stremiooffline.tv.ui.components.FocusButtonKind
import cz.stremiooffline.tv.ui.components.TvTextField
import cz.stremiooffline.tv.ui.theme.Tokens
import cz.stremiooffline.tv.ui.theme.appBackground
import kotlinx.coroutines.android.awaitFrame

private const val DefaultAddress = "http://"

const val TagAddress = "signin_address"
const val TagUsername = "signin_username"
const val TagPassword = "signin_password"
const val TagSignIn = "signin_submit"
const val TagCode = "signin_code"
const val TagCodeBack = "signin_code_back"
const val TagPhone = "signin_phone"
const val TagPairCode = "signin_pair_code"
const val TagPairCancel = "signin_pair_cancel"
const val TagPairRetry = "signin_pair_retry"
const val TagPairQr = "signin_pair_qr"

/**
 * @param prefillAddress the address the sign-in screen was opened with. It decides the initial
 *   focus: a bare `http://` sends focus to the address field, a real address to Sign in.
 */
@Composable
fun SignInScreen(
  viewModel: SignInActions,
  prefillAddress: String,
  modifier: Modifier = Modifier,
  onBack: (() -> Unit)? = null,
) {
  val state = viewModel.state
  val shape = RoundedCornerShape(12.dp)
  val addressFocus = remember { FocusRequester() }
  val signInFocus = remember { FocusRequester() }
  val phoneFocus = remember { FocusRequester() }
  val pairingCancelFocus = remember { FocusRequester() }

  val usernameFocus = remember { FocusRequester() }
  val passwordFocus = remember { FocusRequester() }
  val codeFocus = remember { FocusRequester() }
  // A sign-in checks the server again before it sends the password; that brief check must not make
  // the buttons unfocusable, or focus falls back to the address field and OK starts editing it.
  val ready = state.check is ServerCheck.Found || (state.busy && state.check is ServerCheck.Checking)
  // Where focus goes once the server answers; the fields below the address stay closed until then.
  val pendingFocus = remember { mutableStateOf<FocusRequester?>(null) }

  LaunchedEffect(Unit) {
    addressFocus.requestFocus()
    if (prefillAddress != DefaultAddress) {
      pendingFocus.value = signInFocus
      viewModel.checkServer()
    }
  }
  LaunchedEffect(state.check) {
    when (state.check) {
      is ServerCheck.Found -> pendingFocus.value?.let { target ->
        pendingFocus.value = null
        target.requestFocus()
      }
      is ServerCheck.Failed, ServerCheck.Same -> pendingFocus.value = null
      else -> Unit
    }
  }
  val pairingShown = state.pairing !is PairingState.Idle
  val wasPairing = remember { mutableStateOf(false) }
  LaunchedEffect(pairingShown) {
    if (!pairingShown && wasPairing.value) phoneFocus.requestFocus()
    wasPairing.value = pairingShown
  }
  // Retry disappears the moment a failed pairing starts again; focus stays in the panel on Cancel
  // instead of falling back to the address field.
  val pairingFailed = state.pairing is PairingState.Failed
  LaunchedEffect(pairingFailed) {
    if (!pairingFailed && pairingShown) runCatching { pairingCancelFocus.requestFocus() }
  }
  LaunchedEffect(state.challenge) {
    if (state.challenge != null && state.pairing is PairingState.Idle) runCatching { codeFocus.requestFocus() }
  }
  LaunchedEffect(state.missing) {
    when (state.missing) {
      SignInField.Username -> runCatching { usernameFocus.requestFocus() }
      SignInField.Password -> runCatching { passwordFocus.requestFocus() }
      null -> Unit
    }
  }
  DisposableEffect(Unit) {
    onDispose { viewModel.onScreenLeave() }
  }
  BackHandler(enabled = state.pairing !is PairingState.Idle || (state.mode.returns && onBack != null)) {
    when {
      state.mode.returns && state.busy -> Unit
      state.mode.returns && onBack != null -> onBack()
      state.pairing !is PairingState.Idle -> viewModel.cancelPairing()
      state.challenge != null -> viewModel.cancelCode()
    }
  }

  Box(modifier.fillMaxSize().appBackground(), contentAlignment = Alignment.Center) {
    Column(
      modifier = Modifier
        .width(430.dp)
        .background(Brush.verticalGradient(listOf(Tokens.Panel, Color(0xFF11161E))), shape)
        .border(1.dp, Tokens.Line, shape)
        .padding(horizontal = 32.dp, vertical = 28.dp),
      verticalArrangement = Arrangement.spacedBy(11.dp),
    ) {
      BrandMark(dimension = 38.dp, corner = 10.dp)
      Text(
        stringResource(R.string.auth_brand_eyebrow),
        color = Tokens.Accent,
        fontSize = 8.sp,
        fontWeight = FontWeight.Bold,
        letterSpacing = 1.5.sp,
      )
      Text(
        stringResource(
          when {
            pairingShown -> R.string.pair_phone
            state.mode == SignInMode.AddAccount -> R.string.auth_add_account
            state.mode == SignInMode.ChangeServer -> R.string.tv_change_server
            else -> R.string.tv_connect_title
          },
        ),
        color = Tokens.Text,
        fontSize = 23.sp,
        fontWeight = FontWeight.ExtraBold,
        letterSpacing = (-0.6).sp,
      )
      // The code takes the room of the form it stands in for.
      if (!pairingShown) {
        TvTextField(
          label = stringResource(R.string.tv_server_address),
          value = state.server,
          onValueChange = viewModel::onServerChange,
          keyboardType = KeyboardType.Uri,
          surfaceRequester = addressFocus,
          onFocusLost = {
            if (state.check !is ServerCheck.Found) pendingFocus.value = usernameFocus
            viewModel.checkServer()
          },
          testTag = TagAddress,
        ) { ServerStatusLine(state.check) }
      }

      if (state.pairing is PairingState.Idle) {
        if (state.challenge != null) {
          CodeStep(
            code = state.code,
            onCodeChange = viewModel::onCodeChange,
            onSubmit = viewModel::submitCode,
            onPhone = viewModel::startPairing,
            onBack = viewModel::cancelCode,
            codeFocus = codeFocus,
            submitFocus = signInFocus,
            phoneFocus = phoneFocus,
            enabled = ready,
            busy = state.busy,
          )
        } else {
          TvTextField(
            label = stringResource(R.string.auth_username),
            value = state.username,
            onValueChange = viewModel::onUsernameChange,
            surfaceRequester = usernameFocus,
            testTag = TagUsername,
            enabled = ready,
          )
          TvTextField(
            label = stringResource(R.string.auth_password),
            value = state.password,
            onValueChange = viewModel::onPasswordChange,
            password = true,
            imeAction = ImeAction.Done,
            surfaceRequester = passwordFocus,
            testTag = TagPassword,
            enabled = ready,
          )
          Row(
            // Coming down from the password, focus lands on Sign in, not on whichever button is nearer.
            modifier = Modifier
              .focusProperties { onEnter = { if (requestedFocusDirection == FocusDirection.Down) signInFocus.requestFocus() } }
              .focusGroup(),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
          ) {
            FocusButton(
              text = stringResource(R.string.auth_sign_in),
              onClick = viewModel::signIn,
              modifier = Modifier.focusRequester(signInFocus).focusProperties { canFocus = ready }.testTag(TagSignIn),
              kind = FocusButtonKind.Primary,
              enabled = ready,
            )
            FocusButton(
              text = stringResource(R.string.pair_phone),
              onClick = viewModel::startPairing,
              modifier = Modifier.focusRequester(phoneFocus).focusProperties { canFocus = ready }.testTag(TagPhone),
              enabled = ready,
            )
          }
        }
        val error = state.error
        if (error != null) {
          Text(
            if (error == ApiFailure.TooMany || error == ApiFailure.SourceBanned) {
              stringResource(error.messageRes(), (state.errorSeconds ?: 0).toString())
            }
            else stringResource(error.messageRes()),
            color = Tokens.Red,
            fontSize = 10.sp,
            lineHeight = 14.sp,
          )
        }
        Text(
          stringResource(R.string.tv_signin_note),
          color = Tokens.Muted,
          fontSize = 9.5.sp,
          lineHeight = 14.sp,
        )
      } else {
        PairingPanel(
          state = state.pairing,
          cancelFocus = pairingCancelFocus,
          onCancel = viewModel::cancelPairing,
          onRetry = viewModel::startPairing,
        )
      }
    }
  }
}

@Composable
private fun CodeStep(
  code: String,
  onCodeChange: (String) -> Unit,
  onSubmit: () -> Unit,
  onPhone: () -> Unit,
  onBack: () -> Unit,
  codeFocus: FocusRequester,
  submitFocus: FocusRequester,
  phoneFocus: FocusRequester,
  enabled: Boolean,
  busy: Boolean = false,
) {
  Text(
    stringResource(R.string.auth_code_title),
    color = Tokens.Text,
    fontSize = 15.sp,
    fontWeight = FontWeight.Bold,
  )
  Text(
    stringResource(R.string.tv_code_or_recovery_hint),
    color = Tokens.Muted,
    fontSize = 10.sp,
    lineHeight = 14.sp,
  )
  TvTextField(
    label = stringResource(R.string.auth_code),
    value = code,
    onValueChange = onCodeChange,
    imeAction = ImeAction.Done,
    onSubmit = onSubmit,
    surfaceRequester = codeFocus,
    testTag = TagCode,
    enabled = enabled,
  )
  Column(
    // Down from the code field lands on Sign in; another down reaches the phone.
    modifier = Modifier
      .focusProperties { onEnter = { if (requestedFocusDirection == FocusDirection.Down) submitFocus.requestFocus() } }
      .focusGroup(),
    verticalArrangement = Arrangement.spacedBy(10.dp),
  ) {
    FocusButton(
      text = stringResource(R.string.auth_sign_in),
      onClick = onSubmit,
      modifier = Modifier.focusRequester(submitFocus).focusProperties { canFocus = enabled }.testTag(TagSignIn),
      kind = FocusButtonKind.Primary,
      enabled = enabled,
    )
    FocusButton(
      text = stringResource(R.string.pair_phone),
      onClick = onPhone,
      modifier = Modifier.focusRequester(phoneFocus).focusProperties { canFocus = enabled }.testTag(TagPhone),
      enabled = enabled,
    )
    FocusButton(
      text = stringResource(R.string.auth_back),
      onClick = onBack,
      modifier = Modifier.focusProperties { canFocus = enabled && !busy }.testTag(TagCodeBack),
      enabled = enabled && !busy,
    )
  }
}

@Composable
private fun PairingPanel(
  state: PairingState,
  cancelFocus: FocusRequester,
  onCancel: () -> Unit,
  onRetry: () -> Unit,
) {
  // The form this stands in for took the focus with it. Android would give it to Cancel before the button listens, and it
  // would not show that it is chosen.
  var drawn by remember { mutableStateOf(false) }
  LaunchedEffect(Unit) {
    awaitFrame()
    drawn = true
    awaitFrame()
    runCatching { cancelFocus.requestFocus() }
  }
  when (state) {
    PairingState.Idle -> Unit
    PairingState.Starting -> Text(stringResource(R.string.common_loading), color = Tokens.Muted, fontSize = 11.sp)
    is PairingState.Waiting -> ScanBlock(
      lead = stringResource(R.string.pair_instructions),
      link = state.link,
      code = state.code.chunked(4).joinToString(" "),
      pictureTag = TagPairQr,
      codeTag = TagPairCode,
    ) {
      ScanNote(stringResource(R.string.pair_expires, state.expiresIn.toString()))
      state.banSeconds?.let { ScanNote(stringResource(R.string.err_sign_in_banned, it.toString()), Tokens.Red) }
    }
    is PairingState.Failed -> Text(
      if (state.error.failure == PairingFailure.SourceBanned && state.error.seconds != null) {
        stringResource(state.error.failure.messageRes(), state.error.seconds.toString())
      } else if (state.error.failure == PairingFailure.SourceBanned) {
        stringResource(R.string.err_sign_in_banned_permanent)
      } else {
        stringResource(state.error.failure.messageRes())
      },
      color = Tokens.Red,
      fontSize = 10.sp,
      lineHeight = 14.sp,
    )
  }
  Row(horizontalArrangement = Arrangement.spacedBy(10.dp, Alignment.CenterHorizontally), modifier = Modifier.fillMaxWidth()) {
    FocusButton(
      text = stringResource(R.string.common_cancel),
      onClick = onCancel,
      modifier = Modifier.focusRequester(cancelFocus).focusProperties { canFocus = drawn }.testTag(TagPairCancel),
    )
    if (state is PairingState.Failed) {
      FocusButton(
        text = stringResource(R.string.common_retry),
        onClick = onRetry,
        modifier = Modifier.testTag(TagPairRetry),
        kind = FocusButtonKind.Primary,
      )
    }
  }
}

@Composable
private fun ServerStatusLine(check: ServerCheck) {
  when (check) {
    ServerCheck.Idle -> Spacer(Modifier.height(13.dp))
    ServerCheck.Checking -> Text(
      stringResource(R.string.common_loading),
      modifier = Modifier.height(13.dp),
      color = Tokens.Muted,
      fontSize = 10.sp,
    )
    is ServerCheck.Found -> Row(
      modifier = Modifier.height(13.dp),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
      Box(Modifier.size(6.dp).clip(CircleShape).background(Tokens.Green))
      Text(stringResource(R.string.tv_server_found, check.version), color = Tokens.Muted, fontSize = 10.sp)
    }
    ServerCheck.Same -> Text(
      stringResource(R.string.tv_same_server),
      color = Tokens.Muted,
      fontSize = 10.sp,
      lineHeight = 14.sp,
    )
    is ServerCheck.Failed -> Text(
      stringResource(check.failure.messageRes()),
      color = Tokens.Red,
      fontSize = 10.sp,
      lineHeight = 14.sp,
    )
  }
}
