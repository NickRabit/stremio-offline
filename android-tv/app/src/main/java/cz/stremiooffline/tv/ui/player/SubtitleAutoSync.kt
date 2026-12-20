package cz.stremiooffline.tv.ui.player

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.res.stringResource
import cz.stremiooffline.tv.R
import cz.stremiooffline.tv.data.AddonSubtitleDto
import cz.stremiooffline.tv.data.TvApi
import cz.stremiooffline.tv.playback.SubtitleDelay
import kotlinx.coroutines.CancellationException

/** The server's automatic timing of one subtitle, source and audio track (`docs/subtitle-sync-spec.md`). */
sealed interface AutoSync {
  val key: String

  data class Measuring(override val key: String) : AutoSync
  data class Shifted(
    override val key: String,
    val sync: Double,
    val stretch: Double,
    val undone: Boolean,
  ) : AutoSync
  data class InStep(override val key: String) : AutoSync
  data class Unsure(override val key: String) : AutoSync
}

/**
 * What the player keeps for one playback: the answer on screen and every key already settled, so
 * a restart or a quality change reuses its answer and an undone key is never asked again. Kept out
 * of `PlayerScreen`, whose one method is close to ART's register limit.
 */
class SubtitleAutoSyncState {
  var current by mutableStateOf<AutoSync?>(null)
  val settled = mutableStateMapOf<String, AutoSync>()

  fun clear() {
    current = null
    settled.clear()
  }
}

/** The correction to serve, the line for the tracks panel and its Undo, for the key on screen. */
class AutoSyncView(val sync: Double, val stretch: Double, val line: String?, val onUndo: (() -> Unit)?)

/**
 * Asks the server once per key while the setting is on and a session plays, and turns what is
 * settled into the view. A null [key] means there is nothing to time: no library file, or no
 * addon subtitle chosen.
 */
@Composable
fun bindSubtitleAutoSync(
  api: TvApi,
  holder: SubtitleAutoSyncState,
  enabled: Boolean,
  key: String?,
  sessionId: String?,
  subtitleId: String?,
  listed: AddonSubtitleDto?,
  audioTrack: Int,
): AutoSyncView {
  val currentKey by rememberUpdatedState(key)
  LaunchedEffect(key, sessionId, enabled) {
    if (!enabled || key == null || sessionId == null || subtitleId == null) {
      holder.current = null
      return@LaunchedEffect
    }
    val settled = holder.settled[key]
    if (settled != null) {
      holder.current = settled
      return@LaunchedEffect
    }
    // The listing's own text: the server looks for a "forced" marking in it.
    val label = listOfNotNull(listed?.lang, listed?.addonName).filter { it.isNotBlank() }.joinToString(" ")
    holder.current = AutoSync.Measuring(key)
    val answer = try {
      api.subtitleSync(sessionId = sessionId, subtitleId = subtitleId, lang = listed?.lang, audioTrack = audioTrack, label = label)
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (_: Throwable) {
      null
    }
    if (currentKey != key) return@LaunchedEffect
    val next = when (answer?.outcome) {
      "shifted" -> AutoSync.Shifted(key, answer.shift, answer.stretch, undone = false)
      "inStep" -> AutoSync.InStep(key)
      "unsure" -> AutoSync.Unsure(key)
      else -> null
    }
    if (next != null) holder.settled[key] = next
    holder.current = next
  }

  val current = holder.current?.takeIf { it.key == key }
  val applied = (current as? AutoSync.Shifted)?.takeIf { !it.undone }
  val line = when (current) {
    is AutoSync.Measuring -> stringResource(R.string.player_subtitle_sync_measuring)
    is AutoSync.Shifted -> if (current.undone) null else stringResource(R.string.player_subtitle_sync_shifted, SubtitleDelay.format(current.sync))
    is AutoSync.InStep -> stringResource(R.string.player_subtitle_sync_in_step)
    is AutoSync.Unsure -> stringResource(R.string.player_subtitle_sync_unsure)
    null -> null
  }
  val onUndo = applied?.let { shifted ->
    {
      val undone = shifted.copy(undone = true)
      holder.settled[undone.key] = undone
      holder.current = undone
    }
  }
  return AutoSyncView(applied?.sync ?: 0.0, applied?.stretch ?: 1.0, line, onUndo)
}
