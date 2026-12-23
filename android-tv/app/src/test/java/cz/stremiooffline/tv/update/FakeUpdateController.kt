package cz.stremiooffline.tv.update

import kotlinx.coroutines.flow.MutableStateFlow

class FakeUpdateController(
  state: UpdateState = UpdateState.Off,
  enabled: Boolean = true,
) : UpdateController {
  override val state = MutableStateFlow(state)
  override val enabled = MutableStateFlow(enabled)
  override val check = MutableStateFlow(UpdateCheck(UpdateCheck.UNKNOWN, null, null))
  var checkCalls = 0
  override fun checkNow() { checkCalls++ }
  var offerDue: Boolean = false
  var installNowCalls = 0
  var offerShownCalls = 0
  var setEnabledCalls = 0
  var onInstallNow: () -> Unit = {}

  override fun setEnabled(enabled: Boolean) {
    setEnabledCalls++
    this.enabled.value = enabled
  }

  override fun installNow() {
    installNowCalls++
    onInstallNow()
  }

  override fun offerDue(): Boolean = offerDue

  override fun deferOffer(version: String) { offerDue = false }

  override fun offerShown() {
    offerShownCalls++
  }
}
