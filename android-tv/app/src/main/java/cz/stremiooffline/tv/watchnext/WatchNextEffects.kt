package cz.stremiooffline.tv.watchnext

import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import cz.stremiooffline.tv.data.ResumeFilter
import cz.stremiooffline.tv.data.TvApi
import cz.stremiooffline.tv.diagnostics.AppLog
import cz.stremiooffline.tv.ui.REFRESH_RETRY_MS
import cz.stremiooffline.tv.ui.home.HomeAction
import cz.stremiooffline.tv.ui.home.actionFor
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

@Composable
fun WatchNextEffects(
  api: TvApi,
  playerOpen: Boolean,
  onAction: (HomeAction) -> Unit,
  onMissing: () -> Unit,
) {
  val context = LocalContext.current.applicationContext
  val scope = remember {
    CoroutineScope(SupervisorJob() + Dispatchers.IO)
  }
  DisposableEffect(scope) {
    onDispose { scope.cancel() }
  }

  var publishing by remember { mutableStateOf<Job?>(null) }
  fun publish() {
    publishing?.cancel()
    publishing = scope.launch {
      for (wait in listOf(0L) + REFRESH_RETRY_MS) {
        delay(wait)
        if (WatchNextPublisher.publish(context, api)) break
      }
    }
  }

  // On entry, and every time the app comes back: the launcher keeps what was published last.
  val lifecycle = LocalLifecycleOwner.current.lifecycle
  DisposableEffect(lifecycle) {
    val observer = LifecycleEventObserver { _, event -> if (event == Lifecycle.Event.ON_START) publish() }
    lifecycle.addObserver(observer)
    onDispose { lifecycle.removeObserver(observer) }
  }

  var wasPlayerOpen by remember { mutableStateOf(playerOpen) }
  LaunchedEffect(playerOpen) {
    // The player saves its last position as it closes; the list is read once that has landed.
    if (wasPlayerOpen && !playerOpen) {
      delay(PUBLISH_AFTER_PLAYER_MS)
      publish()
    }
    wasPlayerOpen = playerOpen
  }

  LaunchedEffect(WatchNextLaunch.pendingKey) {
    val key = WatchNextLaunch.pendingKey ?: return@LaunchedEffect
    try {
      val card = api.resume(ResumeFilter.All, 60, 0).items.firstOrNull { it.key == key }
      if (card == null) onMissing() else onAction(actionFor(card))
    } catch (error: Throwable) {
      if (error is CancellationException) throw error
      AppLog.error("Watch Next link failed", mapOf("type" to error.javaClass.name))
      onMissing()
    } finally {
      WatchNextLaunch.pendingKey = null
    }
  }
}

private const val PUBLISH_AFTER_PLAYER_MS = 2_000L
