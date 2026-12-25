package cz.stremiooffline.tv.ui.profiles

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import cz.stremiooffline.tv.R
import cz.stremiooffline.tv.data.ApiError
import cz.stremiooffline.tv.data.ApiFailure
import cz.stremiooffline.tv.data.ForgetOutcome
import cz.stremiooffline.tv.data.ProfileApi
import cz.stremiooffline.tv.data.ProfileDto
import cz.stremiooffline.tv.data.SwitchOutcome
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

enum class SwitcherMode { Normal, Chooser }

enum class SwitcherAction { Switch, Remove }

sealed interface SwitcherStep {
  data object Choose : SwitcherStep
  data class ConfirmRemove(val profile: ProfileDto) : SwitcherStep
  data class Pin(val profile: ProfileDto, val action: SwitcherAction = SwitcherAction.Switch) : SwitcherStep
  data class Password(
    val profile: ProfileDto,
    val lockedHint: Boolean,
    val expiredHint: Boolean = false,
    val action: SwitcherAction = SwitcherAction.Switch,
  ) : SwitcherStep
  data object Busy : SwitcherStep
}

data class SwitcherError(val messageRes: Int, val arg: String? = null)

const val FocusAddAccount = "add_account"

class ProfileSwitcherViewModel(
  private val api: ProfileApi,
  private val onSwitched: () -> Unit = {},
  /** The list came back with nobody to switch to: the entry that opened this is out of date. */
  private val onNobody: () -> Unit = {},
  val mode: SwitcherMode = SwitcherMode.Normal,
  val child: Boolean = false,
  private val onEmpty: () -> Unit = {},
) : ViewModel() {

  var profiles by mutableStateOf<List<ProfileDto>>(emptyList())
    private set
  var canAdd by mutableStateOf(false)
    private set
  var canSignOut by mutableStateOf(false)
    private set
  var canRemove by mutableStateOf(false)
    private set
  var step by mutableStateOf<SwitcherStep>(SwitcherStep.Choose)
    private set
  var error by mutableStateOf<SwitcherError?>(null)
    private set
  var waitSeconds by mutableIntStateOf(0)
    private set
  var pin by mutableStateOf("")
    private set
  var password by mutableStateOf("")
    private set
  var focusTarget by mutableStateOf<String?>(null)
    private set

  private var resumeStep: SwitcherStep = SwitcherStep.Choose
  private var waitJob: Job? = null
  private var loadJob: Job? = null

  /** Why the list could not be read; an empty row with nothing said is no answer. */
  var loadFailure by mutableStateOf<ApiFailure?>(null)
    private set

  var nobody by mutableStateOf(false)
    private set

  // Below every property it writes: load() can run to its end inside this call.
  init {
    load()
  }

  fun load() {
    loadJob?.cancel()
    loadJob = viewModelScope.launch {
      refreshProfiles()
    }
  }

  fun choose(profile: ProfileDto) {
    if (profile.current) return
    start(profile, SwitcherAction.Switch)
  }

  fun remove(profile: ProfileDto) {
    if (profile.current || child || !canRemove) return
    start(profile, SwitcherAction.Remove)
  }

  private fun start(profile: ProfileDto, action: SwitcherAction) {
    clearUnlock()
    when {
      profile.expired -> {
        step = SwitcherStep.Password(profile, lockedHint = false, expiredHint = true, action = action)
      }
      profile.unlock == "none" -> {
        if (action == SwitcherAction.Remove) step = SwitcherStep.ConfirmRemove(profile)
        else switch(profile.id)
      }
      profile.unlock == "pin" && profile.pinLocked -> {
        step = SwitcherStep.Password(profile, lockedHint = true, action = action)
      }
      profile.unlock == "pin" -> {
        step = SwitcherStep.Pin(profile, action)
      }
      else -> {
        step = SwitcherStep.Password(profile, lockedHint = false, action = action)
      }
    }
  }

  fun appendDigit(digit: Char) {
    if (step !is SwitcherStep.Pin) return
    if (pin.length >= 8) return
    pin += digit
    if (error?.messageRes == R.string.err_bad_pin) error = null
  }

  fun deleteDigit() {
    if (step !is SwitcherStep.Pin) return
    if (pin.isNotEmpty()) pin = pin.dropLast(1)
  }

  fun submitPin() {
    val pinStep = step as? SwitcherStep.Pin ?: return
    if (waitSeconds > 0) return
    val supplied = pin.takeIf { it.isNotEmpty() }
    when (pinStep.action) {
      SwitcherAction.Switch -> switch(pinStep.profile.id, pin = supplied)
      SwitcherAction.Remove -> forget(pinStep.profile, pin = supplied)
    }
  }

  fun usePassword() {
    val pinStep = step as? SwitcherStep.Pin ?: return
    password = ""
    error = null
    waitJob?.cancel()
    waitSeconds = 0
    step = SwitcherStep.Password(pinStep.profile, lockedHint = false, action = pinStep.action)
  }

  fun onPasswordChange(value: String) {
    password = value
    if (error?.messageRes == R.string.err_bad_credentials) error = null
  }

  fun submitPassword() {
    val passwordStep = step as? SwitcherStep.Password ?: return
    if (waitSeconds > 0) return
    val supplied = password.takeIf { it.isNotEmpty() }
    when (passwordStep.action) {
      SwitcherAction.Switch -> switch(passwordStep.profile.id, password = supplied)
      SwitcherAction.Remove -> forget(passwordStep.profile, password = supplied)
    }
  }

  fun confirmRemove(profile: ProfileDto) {
    val confirm = step as? SwitcherStep.ConfirmRemove ?: return
    if (confirm.profile.id != profile.id) return
    forget(profile)
  }

  fun back() {
    val previous = when (val current = step) {
      is SwitcherStep.ConfirmRemove -> current.profile.id
      is SwitcherStep.Pin -> current.profile.id
      is SwitcherStep.Password -> current.profile.id
      else -> null
    }
    clearUnlock()
    focusTarget = previous
    step = SwitcherStep.Choose
  }

  private fun clearUnlock() {
    error = null
    pin = ""
    password = ""
    waitJob?.cancel()
    waitSeconds = 0
  }

  private fun switch(id: String, pin: String? = null, password: String? = null) {
    if (step is SwitcherStep.Busy) return
    resumeStep = step
    step = SwitcherStep.Busy
    viewModelScope.launch {
      val outcome = try {
        api.switchProfile(id, pin, password)
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (_: Exception) {
        SwitchOutcome.Failed(ApiFailure.Generic)
      }
      when (outcome) {
        is SwitchOutcome.Switched -> onSwitched()
        SwitchOutcome.WrongPin -> {
          this@ProfileSwitcherViewModel.pin = ""
          error = SwitcherError(R.string.err_bad_pin)
          step = resumeStep
        }
        SwitchOutcome.WrongPassword -> {
          this@ProfileSwitcherViewModel.password = ""
          error = SwitcherError(R.string.err_bad_credentials)
          step = resumeStep
        }
        SwitchOutcome.PinLocked -> {
          val profile = unlockingProfile() ?: return@launch
          this@ProfileSwitcherViewModel.password = ""
          error = null
          step = SwitcherStep.Password(profile, lockedHint = true, action = actionOf(resumeStep))
        }
        is SwitchOutcome.Wait -> {
          error = SwitcherError(R.string.err_too_many_attempts, outcome.seconds.toString())
          startWait(outcome.seconds)
          step = resumeStep
        }
        SwitchOutcome.Unavailable -> {
          error = SwitcherError(R.string.err_profile_unavailable)
          step = SwitcherStep.Choose
        }
        SwitchOutcome.SecondFactor -> {
          error = SwitcherError(R.string.tv_switch_second_factor)
          this@ProfileSwitcherViewModel.password = ""
          this@ProfileSwitcherViewModel.pin = ""
          step = SwitcherStep.Choose
        }
        is SwitchOutcome.Failed -> {
          error = SwitcherError(
            when (outcome.failure) {
              ApiFailure.Unreachable -> R.string.tv_err_unreachable
              else -> R.string.tv_err_generic
            },
          )
          step = resumeStep
        }
      }
    }
  }

  private fun forget(profile: ProfileDto, pin: String? = null, password: String? = null) {
    if (step is SwitcherStep.Busy) return
    resumeStep = step
    step = SwitcherStep.Busy
    viewModelScope.launch {
      val outcome = try {
        api.forgetProfile(profile.id, pin, password)
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (_: Exception) {
        ForgetOutcome.Failed(ApiFailure.Generic)
      }
      when (outcome) {
        ForgetOutcome.Forgotten -> {
          val previous = profiles
          this@ProfileSwitcherViewModel.pin = ""
          this@ProfileSwitcherViewModel.password = ""
          error = null
          refreshProfiles(profile.id, previous)
          step = SwitcherStep.Choose
        }
        ForgetOutcome.WrongPin -> {
          this@ProfileSwitcherViewModel.pin = ""
          error = SwitcherError(R.string.err_bad_pin)
          step = resumeStep
        }
        ForgetOutcome.WrongPassword -> {
          this@ProfileSwitcherViewModel.password = ""
          error = SwitcherError(R.string.err_bad_credentials)
          step = resumeStep
        }
        ForgetOutcome.PinLocked -> {
          this@ProfileSwitcherViewModel.password = ""
          error = null
          step = SwitcherStep.Password(profile, lockedHint = true, action = SwitcherAction.Remove)
        }
        is ForgetOutcome.Wait -> {
          error = SwitcherError(R.string.err_too_many_attempts, outcome.seconds.toString())
          startWait(outcome.seconds)
          step = resumeStep
        }
        ForgetOutcome.Unavailable -> {
          error = SwitcherError(R.string.err_profile_unavailable)
          step = SwitcherStep.Choose
        }
        is ForgetOutcome.Failed -> {
          error = SwitcherError(
            when (outcome.failure) {
              ApiFailure.Unreachable -> R.string.tv_err_unreachable
              else -> R.string.tv_err_generic
            },
          )
          step = resumeStep
        }
      }
    }
  }

  private suspend fun refreshProfiles(removedId: String? = null, before: List<ProfileDto> = profiles) {
    loadFailure = null
    nobody = false
    val answer = try {
      api.profiles()
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (error: ApiError) {
      if (mode == SwitcherMode.Chooser && (error.status == 401 || error.failure == ApiFailure.SessionExpired)) {
        onEmpty()
        return
      }
      loadFailure = error.failure
      canAdd = false
      canSignOut = false
      canRemove = false
      profiles = emptyList()
      return
    } catch (_: Exception) {
      loadFailure = ApiFailure.Generic
      canAdd = false
      canSignOut = false
      canRemove = false
      profiles = emptyList()
      return
    }
    if (mode == SwitcherMode.Chooser && answer.profiles.isEmpty()) {
      onEmpty()
      return
    }
    profiles = answer.profiles
    canAdd = answer.canAdd
    canSignOut = answer.canSignOut
    canRemove = answer.canRemove
    focusTarget = removedId?.let { neighbour(it, before) }
    val alone = profiles.none { !it.current }
    if (mode == SwitcherMode.Normal && alone && !(canAdd && !child)) {
      nobody = true
      onNobody()
    }
  }

  private fun neighbour(removedId: String, before: List<ProfileDto>): String? {
    val previous = before.filter { !it.current }
    val index = previous.indexOfFirst { it.id == removedId }
    val after = profiles.filter { !it.current }
    after.getOrNull(index)?.let { return it.id }
    if (canAdd && !child && index == after.size) return FocusAddAccount
    return after.getOrNull(index - 1)?.id
      ?: after.lastOrNull()?.id
      ?: FocusAddAccount.takeIf { canAdd && !child }
  }

  private fun unlockingProfile(): ProfileDto? = when (val current = resumeStep) {
    is SwitcherStep.Pin -> current.profile
    is SwitcherStep.Password -> current.profile
    else -> null
  }

  private fun actionOf(step: SwitcherStep): SwitcherAction = when (step) {
    is SwitcherStep.Pin -> step.action
    is SwitcherStep.Password -> step.action
    else -> SwitcherAction.Switch
  }

  private fun startWait(seconds: Int) {
    waitJob?.cancel()
    waitSeconds = seconds
    waitJob = viewModelScope.launch {
      while (waitSeconds > 0) {
        delay(1_000)
        waitSeconds--
      }
    }
  }

  companion object {
    fun factory(
      api: ProfileApi,
      onNobody: () -> Unit = {},
      mode: SwitcherMode = SwitcherMode.Normal,
      child: Boolean = false,
      onEmpty: () -> Unit = {},
      onSwitched: () -> Unit = {},
    ) = viewModelFactory {
      initializer { ProfileSwitcherViewModel(api, onSwitched, onNobody, mode, child, onEmpty) }
    }
  }
}
