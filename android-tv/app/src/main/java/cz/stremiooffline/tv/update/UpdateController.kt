package cz.stremiooffline.tv.update

import androidx.compose.runtime.staticCompositionLocalOf
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow

interface UpdateController {
  val state: StateFlow<UpdateState>
  val enabled: StateFlow<Boolean>
  val check: StateFlow<UpdateCheck>
  fun checkNow()
  fun setEnabled(enabled: Boolean)
  /** User asked: commit now (re-staging first if needed). No-op unless Ready, NeedsConfirmation or Failed(Install). */
  fun installNow()
  /** For TV-UPD-2: true when (Ready && !silent) or NeedsConfirmation, and offerDue(updateOfferShownAt, now). */
  fun offerDue(): Boolean
  /** For TV-UPD-2: records now as the offer time. */
  fun offerShown()
}

object NoUpdates : UpdateController {
  override val state: StateFlow<UpdateState> = MutableStateFlow(UpdateState.Off)
  override val enabled: StateFlow<Boolean> = MutableStateFlow(false)
  override val check = MutableStateFlow(UpdateCheck(UpdateCheck.UNKNOWN, null, null))
  override fun checkNow() = Unit
  override fun setEnabled(enabled: Boolean) = Unit
  override fun installNow() = Unit
  override fun offerDue(): Boolean = false
  override fun offerShown() = Unit
}

val LocalUpdates = staticCompositionLocalOf<UpdateController> { NoUpdates }
