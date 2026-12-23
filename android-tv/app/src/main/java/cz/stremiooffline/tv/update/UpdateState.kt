package cz.stremiooffline.tv.update

enum class UpdateFailure { NotPublished, Download, Storage, Verify, Install }

data class UpdateCheck(
  val result: String,
  val attemptedAt: Long?,
  val checkedAt: Long?,
) {
  companion object {
    const val UNKNOWN = "unknown"
    const val CHECKING = "checking"
    const val OK = "ok"
    const val UNAVAILABLE = "unavailable"
    const val INVALID = "invalid"
  }
}

sealed interface UpdateState {
  data object Off : UpdateState
  data object Current : UpdateState
  data class Downloading(val version: String) : UpdateState
  data class Ready(val version: String, val silent: Boolean) : UpdateState
  data class NeedsConfirmation(val version: String) : UpdateState
  data class Installing(val version: String) : UpdateState
  data class Failed(val version: String, val failure: UpdateFailure) : UpdateState
}

/** The version a state carries, or null for Off/Current. */
fun UpdateState.versionOrNull(): String? = when (this) {
  UpdateState.Off, UpdateState.Current -> null
  is UpdateState.Downloading -> version
  is UpdateState.Ready -> version
  is UpdateState.NeedsConfirmation -> version
  is UpdateState.Installing -> version
  is UpdateState.Failed -> version
}
