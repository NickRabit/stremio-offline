package cz.stremiooffline.tv.update

enum class UpdateFailure { NotPublished, Download, Verify, Install }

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
