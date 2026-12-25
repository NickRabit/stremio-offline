package cz.stremiooffline.tv.ui.profiles

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.focusGroup
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.focus.FocusDirection
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusProperties
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.Border
import androidx.tv.material3.ClickableSurfaceDefaults
import androidx.tv.material3.Glow
import androidx.tv.material3.Icon
import androidx.tv.material3.Surface
import androidx.tv.material3.Text
import cz.stremiooffline.tv.R
import cz.stremiooffline.tv.data.ApiFailure
import cz.stremiooffline.tv.data.ProfileDto
import cz.stremiooffline.tv.ui.components.FocusButton
import cz.stremiooffline.tv.ui.components.FocusButtonKind
import cz.stremiooffline.tv.ui.components.outlineIcon
import cz.stremiooffline.tv.ui.theme.Tokens
import cz.stremiooffline.tv.ui.theme.appBackground

const val TagProfileSwitcher = "profile_switcher"
const val TagPinPad = "pin_pad"
const val TagPinDots = "pin_dots"
const val TagPinUsePassword = "pin_use_password"
const val TagProfilePassword = "profile_password"
const val TagProfileSubmit = "profile_submit"
const val TagProfileError = "profile_error"
const val TagProfilesRetry = "profiles_retry"
const val TagProfilesEmpty = "profiles_empty"
const val TagProfilesClose = "profiles_close"
const val TagProfilesSignOut = "profiles_sign_out"
const val TagProfilesSignOutDevice = "profiles_sign_out_device"
const val TagProfilesSettings = "profiles_settings"
const val TagProfilesPicture = "profiles_picture"
const val TagProfileAdd = "profile_add_account"
const val TagProfileRemoveConfirm = "profile_remove_confirm"
const val TagProfileRemove = "profile_remove"
const val TagProfileRemoveBack = "profile_remove_back"

fun profileTag(id: String): String = "profile_$id"

fun pinKeyTag(key: String): String = "pin_key_$key"

@Composable
fun ProfileSwitcherScreen(
  viewModel: ProfileSwitcherViewModel,
  onClose: () -> Unit,
  onSignOut: (() -> Unit)? = null,
  onSettings: (() -> Unit)? = null,
  onChangePicture: (() -> Unit)? = null,
  onAddAccount: (() -> Unit)? = null,
  onSignOutDevice: (() -> Unit)? = null,
) {
  BackHandler {
    when {
      viewModel.mode == SwitcherMode.Chooser && viewModel.step is SwitcherStep.Choose -> Unit
      viewModel.mode == SwitcherMode.Chooser && viewModel.step is SwitcherStep.Busy -> Unit
      viewModel.step is SwitcherStep.Choose || viewModel.step is SwitcherStep.Busy -> onClose()
      else -> viewModel.back()
    }
  }
  val errorText = switcherErrorText(viewModel.error, viewModel.waitSeconds)
  var consumeLongPressUp by remember { mutableStateOf(false) }
  Box(
    Modifier
      .fillMaxSize()
      .appBackground()
      .testTag(TagProfileSwitcher)
      .focusGroup()
      .onPreviewKeyEvent { event ->
        val native = event.nativeKeyEvent
        val isOk = native.keyCode == android.view.KeyEvent.KEYCODE_DPAD_CENTER ||
          native.keyCode == android.view.KeyEvent.KEYCODE_ENTER
        if (consumeLongPressUp && isOk) {
          if (event.type == KeyEventType.KeyUp) consumeLongPressUp = false
          true
        } else {
          false
        }
      },
    contentAlignment = Alignment.Center,
  ) {
    when (val step = viewModel.step) {
      SwitcherStep.Choose -> ChooseStep(
        profiles = viewModel.profiles,
        canAdd = viewModel.canAdd,
        canSignOut = viewModel.canSignOut,
        canRemove = viewModel.canRemove,
        child = viewModel.child,
        mode = viewModel.mode,
        focusTarget = viewModel.focusTarget,
        failure = viewModel.loadFailure,
        nobody = viewModel.nobody,
        error = errorText,
        onChoose = viewModel::choose,
        onRemove = viewModel::remove,
        onRetry = viewModel::load,
        onClose = onClose,
        onSignOut = onSignOut,
        onSignOutDevice = onSignOutDevice,
        onSettings = onSettings,
        onChangePicture = onChangePicture,
        onAddAccount = onAddAccount,
        onLongPressStarted = { consumeLongPressUp = true },
      )
      is SwitcherStep.ConfirmRemove -> RemoveConfirmStep(
        profile = step.profile,
        error = errorText,
        onRemove = { viewModel.confirmRemove(step.profile) },
        onBack = viewModel::back,
      )
      is SwitcherStep.Pin -> PinPad(
        profile = step.profile,
        title = stringResource(
          if (step.action == SwitcherAction.Remove) R.string.profiles_remove_title else R.string.profiles_pin_for,
          step.profile.username,
        ),
        pin = viewModel.pin,
        error = errorText,
        confirmEnabled = viewModel.waitSeconds == 0,
        onDigit = viewModel::appendDigit,
        onDelete = viewModel::deleteDigit,
        onConfirm = viewModel::submitPin,
        onUsePassword = viewModel::usePassword,
      )
      is SwitcherStep.Password -> ProfilePasswordStep(
        profile = step.profile,
        title = stringResource(
          if (step.action == SwitcherAction.Remove) R.string.profiles_remove_title else R.string.profiles_password_for,
          step.profile.username,
        ),
        hint = when {
          step.expiredHint -> stringResource(R.string.profiles_expired_hint)
          step.lockedHint -> stringResource(R.string.profiles_pin_locked)
          step.action != SwitcherAction.Remove && step.profile.unlock == "password" ->
            stringResource(R.string.profiles_set_pin_to_switch)
          else -> null
        },
        submitText = stringResource(
          if (step.action == SwitcherAction.Remove) R.string.profiles_remove else R.string.profiles_submit,
        ),
        password = viewModel.password,
        onPasswordChange = viewModel::onPasswordChange,
        error = errorText,
        confirmEnabled = viewModel.waitSeconds == 0,
        onSubmit = viewModel::submitPassword,
      )
      SwitcherStep.Busy -> Text(
        stringResource(R.string.common_loading),
        color = Tokens.Muted,
        fontSize = 16.sp,
      )
    }
  }
}

@Composable
private fun switcherErrorText(error: SwitcherError?, waitSeconds: Int): String? {
  if (error == null) return null
  if (error.messageRes == R.string.err_too_many_attempts) {
    return stringResource(R.string.err_too_many_attempts, (if (waitSeconds > 0) waitSeconds else error.arg?.toIntOrNull() ?: 0).toString())
  }
  return error.arg?.let { stringResource(error.messageRes, it) } ?: stringResource(error.messageRes)
}

@Composable
private fun RemoveConfirmStep(
  profile: ProfileDto,
  error: String?,
  onRemove: () -> Unit,
  onBack: () -> Unit,
) {
  val backFocus = remember { FocusRequester() }
  LaunchedEffect(Unit) { runCatching { backFocus.requestFocus() } }
  Column(
    horizontalAlignment = Alignment.CenterHorizontally,
    verticalArrangement = Arrangement.spacedBy(22.dp),
  ) {
    Text(
      stringResource(R.string.profiles_remove_title, profile.username),
      color = Tokens.Text,
      fontSize = 28.sp,
      fontWeight = FontWeight.ExtraBold,
    )
    Text(
      stringResource(R.string.profiles_remove_confirm, profile.username),
      color = Tokens.Muted,
      fontSize = 16.sp,
      modifier = Modifier.testTag(TagProfileRemoveConfirm),
    )
    if (!error.isNullOrEmpty()) Text(error, color = Tokens.Red, fontSize = 14.sp)
    Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
      FocusButton(
        text = stringResource(R.string.profiles_back),
        onClick = onBack,
        modifier = Modifier.focusRequester(backFocus).testTag(TagProfileRemoveBack),
      )
      FocusButton(
        text = stringResource(R.string.profiles_remove),
        onClick = onRemove,
        modifier = Modifier.testTag(TagProfileRemove),
        kind = FocusButtonKind.Primary,
      )
    }
  }
}

@OptIn(ExperimentalComposeUiApi::class)
@Composable
private fun ChooseStep(
  profiles: List<ProfileDto>,
  canAdd: Boolean,
  canSignOut: Boolean,
  canRemove: Boolean,
  child: Boolean,
  mode: SwitcherMode,
  focusTarget: String?,
  failure: ApiFailure?,
  nobody: Boolean,
  error: String?,
  onChoose: (ProfileDto) -> Unit,
  onRemove: (ProfileDto) -> Unit,
  onRetry: () -> Unit,
  onClose: () -> Unit,
  onSignOut: (() -> Unit)?,
  onSignOutDevice: (() -> Unit)?,
  onSettings: (() -> Unit)?,
  onChangePicture: (() -> Unit)?,
  onAddAccount: (() -> Unit)?,
  onLongPressStarted: () -> Unit,
) {
  val requesters = remember(profiles) {
    profiles.associate { it.id to FocusRequester() }
  }
  val addFocus = remember { FocusRequester() }
  val retryFocus = remember { FocusRequester() }
  val closeFocus = remember { FocusRequester() }
  LaunchedEffect(failure) {
    if (failure != null) runCatching { retryFocus.requestFocus() }
  }
  LaunchedEffect(nobody) {
    if (nobody) runCatching { closeFocus.requestFocus() }
  }
  val showAdd = canAdd && !child && onAddAccount != null
  val firstSelectable = profiles.indexOfFirst { !it.current }
  LaunchedEffect(profiles, focusTarget, showAdd) {
    val requested = focusTarget?.let { target ->
      if (target == FocusAddAccount && showAdd) addFocus else requesters[target]
    }
    if (requested == null || runCatching { requested.requestFocus() }.isFailure) {
      when {
        firstSelectable >= 0 -> runCatching { requesters[profiles[firstSelectable].id]?.requestFocus() }
        showAdd -> runCatching { addFocus.requestFocus() }
      }
    }
  }
  val showSignOut = mode == SwitcherMode.Normal && canSignOut && onSignOut != null
  val showSignOutDevice = mode == SwitcherMode.Chooser && canSignOut && onSignOutDevice != null
  val hasActions = showSignOutDevice ||
    (mode == SwitcherMode.Normal && (onSettings != null || onChangePicture != null || showSignOut))
  val firstAction = remember { FocusRequester() }
  Column(
    horizontalAlignment = Alignment.CenterHorizontally,
    verticalArrangement = Arrangement.spacedBy(28.dp),
  ) {
    Text(
      stringResource(if (mode == SwitcherMode.Chooser) R.string.profiles_who_is_watching else R.string.profiles_switch),
      color = Tokens.Text,
      fontSize = 32.sp,
      fontWeight = FontWeight.ExtraBold,
      letterSpacing = (-0.8).sp,
    )
    if (!error.isNullOrEmpty()) {
      Text(error, color = Tokens.Red, fontSize = 16.sp)
    }
    if (failure != null) {
      Text(
        stringResource(if (failure == ApiFailure.Unreachable) R.string.tv_err_unreachable else R.string.tv_err_generic),
        color = Tokens.Red,
        fontSize = 16.sp,
        modifier = Modifier.testTag(TagProfileError),
      )
      FocusButton(
        text = stringResource(R.string.common_retry),
        onClick = onRetry,
        modifier = Modifier.focusRequester(retryFocus).testTag(TagProfilesRetry),
      )
    }
    if (nobody) {
      Text(
        stringResource(R.string.profiles_empty),
        color = Tokens.Muted,
        fontSize = 16.sp,
        modifier = Modifier.padding(horizontal = 48.dp).testTag(TagProfilesEmpty),
      )
      FocusButton(
        text = stringResource(R.string.common_close),
        onClick = onClose,
        modifier = Modifier.focusRequester(closeFocus).testTag(TagProfilesClose),
      )
    }
    Row(
      // LEFT and RIGHT stay among the profiles, and DOWN always lands on the first action.
      modifier = Modifier
        .horizontalScroll(rememberScrollState())
        .padding(horizontal = 24.dp)
        .focusProperties {
          exit = { direction ->
            when {
              direction == FocusDirection.Left || direction == FocusDirection.Right -> FocusRequester.Cancel
              direction == FocusDirection.Down && hasActions -> firstAction
              else -> FocusRequester.Default
            }
          }
        }
        .focusGroup(),
      horizontalArrangement = Arrangement.spacedBy(28.dp),
      verticalAlignment = Alignment.Top,
    ) {
      profiles.forEach { profile ->
        ProfileAvatar(
          profile = profile,
          onClick = { onChoose(profile) },
          onLongClick = if (!profile.current) ({ if (!child && canRemove) onRemove(profile) }) else null,
          onLongPressStarted = onLongPressStarted,
          modifier = Modifier.focusRequester(requesters.getValue(profile.id)),
        )
      }
      if (showAdd) {
        AddAccountTile(
          onClick = onAddAccount,
          modifier = Modifier.focusRequester(addFocus).testTag(TagProfileAdd),
        )
      }
    }
    if (hasActions) {
      val first = when {
        showSignOutDevice -> TagProfilesSignOutDevice
        onSettings != null -> TagProfilesSettings
        onChangePicture != null -> TagProfilesPicture
        else -> TagProfilesSignOut
      }
      fun Modifier.action(tag: String): Modifier =
        (if (tag == first) focusRequester(firstAction) else this).testTag(tag)
      Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        if (mode == SwitcherMode.Normal) {
          if (onSettings != null) {
            FocusButton(text = stringResource(R.string.nav_settings), onClick = onSettings, modifier = Modifier.action(TagProfilesSettings))
          }
          if (onChangePicture != null) {
            FocusButton(text = stringResource(R.string.avatar_change), onClick = onChangePicture, modifier = Modifier.action(TagProfilesPicture))
          }
          if (showSignOut) {
            FocusButton(text = stringResource(R.string.auth_sign_out), onClick = onSignOut, modifier = Modifier.action(TagProfilesSignOut))
          }
        } else if (showSignOutDevice) {
          FocusButton(
            text = stringResource(R.string.profiles_sign_out_device),
            onClick = onSignOutDevice,
            modifier = Modifier.action(TagProfilesSignOutDevice),
          )
        }
      }
    }
  }
}

@Composable
private fun AddAccountTile(
  onClick: () -> Unit,
  modifier: Modifier = Modifier,
) {
  Column(
    horizontalAlignment = Alignment.CenterHorizontally,
    verticalArrangement = Arrangement.spacedBy(12.dp),
  ) {
    val shape = CircleShape
    Surface(
      onClick = onClick,
      modifier = modifier.size(100.dp),
      shape = ClickableSurfaceDefaults.shape(shape = shape),
      scale = ClickableSurfaceDefaults.scale(focusedScale = 1.08f),
      glow = ClickableSurfaceDefaults.glow(focusedGlow = Glow(Tokens.Accent2.copy(alpha = 0.35f), 18.dp)),
      border = ClickableSurfaceDefaults.border(
        border = Border.None,
        focusedBorder = Border(BorderStroke(2.dp, Tokens.Accent2), shape = shape),
      ),
      colors = ClickableSurfaceDefaults.colors(
        containerColor = Color.Transparent,
        focusedContainerColor = Color.Transparent,
      ),
    ) {
      ProfileFace(name = "+", avatar = null, size = 100.dp, background = AddAccountBrush)
    }
    Text(
      stringResource(R.string.profiles_add_account),
      color = Tokens.Text,
      fontSize = 15.sp,
      fontWeight = FontWeight.Bold,
    )
    Box(Modifier.size(14.dp))
  }
}

@Composable
internal fun ProfileAvatar(
  profile: ProfileDto,
  onClick: () -> Unit,
  onLongClick: (() -> Unit)? = null,
  onLongPressStarted: () -> Unit = {},
  modifier: Modifier = Modifier,
  size: Int = 100,
  interactive: Boolean = true,
) {
  // The switcher opens under a key still held down; only a press that began here is a long press.
  var pressed by remember { mutableStateOf(false) }
  Column(
    modifier = Modifier
      .then(if (profile.current) Modifier.alpha(0.45f) else Modifier)
      .then(
        if (interactive && !profile.current && onLongClick != null) {
          Modifier.onPreviewKeyEvent { event ->
            val native = event.nativeKeyEvent
            val isOk = native.keyCode == android.view.KeyEvent.KEYCODE_DPAD_CENTER ||
              native.keyCode == android.view.KeyEvent.KEYCODE_ENTER
            if (!isOk) return@onPreviewKeyEvent false
            when (event.type) {
              KeyEventType.KeyDown -> {
                if (native.isLongPress || native.repeatCount > 0) {
                  if (pressed) {
                    pressed = false
                    onLongPressStarted()
                    onLongClick()
                  }
                  true
                } else {
                  pressed = true
                  false
                }
              }
              KeyEventType.KeyUp -> {
                val own = pressed
                pressed = false
                !own
              }
              else -> false
            }
          }
        } else {
          Modifier
        },
      ),
    horizontalAlignment = Alignment.CenterHorizontally,
    verticalArrangement = Arrangement.spacedBy(12.dp),
  ) {
    val face = @Composable {
      ProfileFace(
        name = profile.username,
        avatar = profile.avatar,
        size = size.dp,
      )
    }
    if (!interactive || profile.current) {
      Box(Modifier.testTag(profileTag(profile.id)).focusProperties { canFocus = false }) { face() }
    } else {
      val shape = CircleShape
      Surface(
        onClick = onClick,
        onLongClick = onLongClick,
        modifier = modifier
          .size(size.dp)
          .testTag(profileTag(profile.id)),
        shape = ClickableSurfaceDefaults.shape(shape = shape),
        scale = ClickableSurfaceDefaults.scale(focusedScale = 1.08f),
        glow = ClickableSurfaceDefaults.glow(focusedGlow = Glow(Tokens.Accent2.copy(alpha = 0.35f), 18.dp)),
        border = ClickableSurfaceDefaults.border(
          border = Border.None,
          focusedBorder = Border(BorderStroke(2.dp, Tokens.Accent2), shape = shape),
        ),
        colors = ClickableSurfaceDefaults.colors(
          containerColor = Color.Transparent,
          focusedContainerColor = Color.Transparent,
        ),
      ) { face() }
    }
    Text(profile.username, color = Tokens.Text, fontSize = 15.sp, fontWeight = FontWeight.Bold)
    when {
      profile.current -> Text(
        stringResource(R.string.profiles_current),
        color = Tokens.Green,
        fontSize = 11.sp,
      )
      profile.expired -> ProfileBadge(ProfileKeyIcon, stringResource(R.string.profiles_expired), showLabel = true)
      profile.unlock == "pin" -> ProfileBadge(ProfileLockIcon, stringResource(R.string.profiles_needs_pin))
      profile.unlock == "password" -> ProfileBadge(ProfileKeyIcon, stringResource(R.string.profiles_needs_password))
      else -> Box(Modifier.size(14.dp))
    }
  }
}

@Composable
private fun ProfileBadge(
  icon: androidx.compose.ui.graphics.vector.ImageVector,
  label: String,
  showLabel: Boolean = false,
) {
  Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
    Icon(icon, contentDescription = label, tint = Tokens.Muted, modifier = Modifier.size(14.dp))
    if (showLabel) Text(label, color = Tokens.Muted, fontSize = 11.sp)
  }
}

private val AddAccountBrush = Brush.linearGradient(listOf(Tokens.Accent, Tokens.Plum))

internal val ProfileLockIcon = outlineIcon("ProfileLock") {
  moveTo(4f, 11f)
  lineTo(20f, 11f)
  lineTo(20f, 21f)
  lineTo(4f, 21f)
  close()
  moveTo(8f, 11f)
  lineTo(8f, 7f)
  arcTo(4f, 4f, 0f, isMoreThanHalf = false, isPositiveArc = true, x1 = 16f, y1 = 7f)
  lineTo(16f, 11f)
}

internal val ProfileKeyIcon = outlineIcon("ProfileKey") {
  moveTo(4f, 15f)
  arcTo(4f, 4f, 0f, isMoreThanHalf = true, isPositiveArc = true, x1 = 12f, y1 = 15f)
  arcTo(4f, 4f, 0f, isMoreThanHalf = true, isPositiveArc = true, x1 = 4f, y1 = 15f)
  moveTo(10.8f, 12.2f)
  lineTo(20f, 3f)
  moveTo(16f, 7f)
  lineTo(19f, 10f)
}
