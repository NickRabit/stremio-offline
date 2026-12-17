package cz.stremiooffline.tv.ui.profiles

import cz.stremiooffline.tv.data.ForgetOutcome
import cz.stremiooffline.tv.data.ProfileApi
import cz.stremiooffline.tv.data.ProfileDto
import cz.stremiooffline.tv.data.ProfilesDto
import cz.stremiooffline.tv.data.SwitchOutcome

class FakeProfileApi(
  var profilesValue: List<ProfileDto> = emptyList(),
  var switchOutcome: SwitchOutcome = SwitchOutcome.Switched("jana", "cs"),
  var canAddValue: Boolean = false,
  var canSignOutValue: Boolean = true,
  var canRemoveValue: Boolean = true,
) : ProfileApi {
  val switchCalls = mutableListOf<Triple<String, String?, String?>>()
  var switchResults: ArrayDeque<SwitchOutcome> = ArrayDeque()
  val forgetCalls = mutableListOf<Triple<String, String?, String?>>()
  var forgetResults: ArrayDeque<ForgetOutcome> = ArrayDeque()
  var forgetOutcome: ForgetOutcome = ForgetOutcome.Forgotten
  var forgetError: Throwable? = null
  var removeOnForget = true

  var profilesError: Throwable? = null

  override suspend fun profiles(): ProfilesDto =
    profilesError?.let { throw it } ?: ProfilesDto(profilesValue, canAddValue, canSignOutValue, canRemoveValue)

  override suspend fun switchProfile(id: String, pin: String?, password: String?): SwitchOutcome {
    switchCalls += Triple(id, pin, password)
    return if (switchResults.isNotEmpty()) switchResults.removeFirst() else switchOutcome
  }

  override suspend fun forgetProfile(id: String, pin: String?, password: String?): ForgetOutcome {
    forgetCalls += Triple(id, pin, password)
    forgetError?.let { throw it }
    val outcome = forgetResults.removeFirstOrNull() ?: forgetOutcome
    if (outcome == ForgetOutcome.Forgotten && removeOnForget) {
      profilesValue = profilesValue.filterNot { it.id == id }
    }
    return outcome
  }
}
