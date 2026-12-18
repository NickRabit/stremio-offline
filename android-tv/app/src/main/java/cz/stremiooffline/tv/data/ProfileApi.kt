package cz.stremiooffline.tv.data

interface ProfileApi {
  suspend fun profiles(): ProfilesDto
  suspend fun switchProfile(id: String, pin: String? = null, password: String? = null): SwitchOutcome
  suspend fun forgetProfile(id: String, pin: String? = null, password: String? = null): ForgetOutcome
}

sealed interface SwitchOutcome {
  data class Switched(val username: String, val language: String?) : SwitchOutcome
  data object WrongPin : SwitchOutcome
  data object WrongPassword : SwitchOutcome
  data object PinLocked : SwitchOutcome
  data class Wait(val seconds: Int) : SwitchOutcome
  data object Unavailable : SwitchOutcome
  data object SecondFactor : SwitchOutcome
  data class Failed(val failure: ApiFailure) : SwitchOutcome
}

sealed interface ForgetOutcome {
  data object Forgotten : ForgetOutcome
  data object WrongPin : ForgetOutcome
  data object WrongPassword : ForgetOutcome
  data object PinLocked : ForgetOutcome
  data class Wait(val seconds: Int) : ForgetOutcome
  data object Unavailable : ForgetOutcome
  data class Failed(val failure: ApiFailure) : ForgetOutcome
}
