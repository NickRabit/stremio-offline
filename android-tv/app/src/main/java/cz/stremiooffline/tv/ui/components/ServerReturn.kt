package cz.stremiooffline.tv.ui.components

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import cz.stremiooffline.tv.data.ApiError
import cz.stremiooffline.tv.data.ApiFailure
import cz.stremiooffline.tv.data.TvApi
import kotlinx.coroutines.delay

internal const val SERVER_RETURN_FIRST_MS = 3_000L
internal const val SERVER_RETURN_LAST_MS = 30_000L
/** Longer than any read waits, so what has not failed by then has been read. */
internal const val SERVER_RETURN_SETTLED_MS = 120_000L

/** The server did not answer at all; a refusal is an answer and asking again would not change it. */
internal val Throwable.serverAway get() = (this as? ApiError)?.failure == ApiFailure.Unreachable

private class ServerReturnState {
  var wait = SERVER_RETURN_FIRST_MS
  var due = true
}

/**
 * While [away], asks the server whether it is back and calls [onReturn] once it answers. Once for
 * each outage: a server that answers while the call itself keeps timing out is not asked again and
 * again. [key] is what was being read; another one starts afresh.
 */
@Composable
internal fun WhenServerReturns(api: TvApi, key: Any, away: Boolean, onReturn: () -> Unit) {
  val returned by rememberUpdatedState(onReturn)
  val owner = LocalLifecycleOwner.current
  val state = remember(api, key) { ServerReturnState() }
  LaunchedEffect(state, away, owner) {
    if (!away) {
      delay(SERVER_RETURN_SETTLED_MS)
      state.wait = SERVER_RETURN_FIRST_MS
      state.due = true
      return@LaunchedEffect
    }
    owner.lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
      while (true) {
        delay(state.wait)
        state.wait = (state.wait * 2).coerceAtMost(SERVER_RETURN_LAST_MS)
        val answered = try {
          api.serverVersion()
          true
        } catch (_: ApiError) {
          false
        }
        if (!answered) {
          state.due = true
        } else if (state.due) {
          state.due = false
          returned()
        }
      }
    }
  }
}
