package cz.stremiooffline.tv.data

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

object NetworkPlace {
  private val state = MutableStateFlow(false)

  val away: StateFlow<Boolean> = state.asStateFlow()

  fun note(value: String?) {
    when (value) {
      "away" -> note(true)
      "home" -> note(false)
    }
  }

  fun note(away: Boolean) {
    state.value = away
  }

  fun resetForTests() {
    state.value = false
  }
}
