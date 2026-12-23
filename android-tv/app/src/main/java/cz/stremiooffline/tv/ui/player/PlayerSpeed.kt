package cz.stremiooffline.tv.ui.player

import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import androidx.media3.common.PlaybackParameters
import androidx.media3.common.Player
import androidx.media3.common.Timeline
import cz.stremiooffline.tv.data.TvPreferences
import java.text.NumberFormat
import java.util.Locale

/** The web player's steps (`web/src/player-speed.ts`): nothing above 2×. */
val PLAYBACK_SPEEDS = listOf(0.5f, 0.75f, 1f, 1.25f, 1.5f, 1.75f, 2f)

/** A supported speed, or 1 for anything else -- a stored value from an older build included. */
fun parseSpeed(value: Float?): Float = value?.takeIf { it in PLAYBACK_SPEEDS } ?: 1f

/** The next step up or down, stopping at the ends rather than wrapping round to 0.5× from 2×. */
fun stepSpeed(current: Float, step: Int): Float {
  val index = PLAYBACK_SPEEDS.indexOf(parseSpeed(current))
  return PLAYBACK_SPEEDS[(index + step).coerceIn(0, PLAYBACK_SPEEDS.lastIndex)]
}

/** "1,5×" in Czech, "1.5×" in English, as the web formats it. */
fun formatSpeed(speed: Float, locale: Locale): String {
  val format = NumberFormat.getNumberInstance(locale).apply { maximumFractionDigits = 2 }
  return format.format(speed.toDouble()) + "×"
}

/**
 * The speed the viewer asked for and the one the player really runs at. They differ while the
 * sound goes to the amplifier as a bitstream (AC-3, E-AC-3, DTS passthrough): the sink cannot
 * stretch it, so Media3 keeps 1× and says so through [Player.Listener.onPlaybackParametersChanged].
 */
@Stable
class PlayerSpeed internal constructor(requested: Float, private val apply: (Float) -> Unit, private val store: (Float) -> Unit) {
  var requested by mutableFloatStateOf(requested)
    private set
  var effective by mutableFloatStateOf(1f)
    internal set

  /** The asked-for speed could not be applied: the panel explains why, the badge shows the real one. */
  val held: Boolean get() = requested != effective

  fun choose(speed: Float) {
    val next = parseSpeed(speed)
    requested = next
    store(next)
    reapply()
  }

  fun step(step: Int) = choose(stepSpeed(requested, step))

  /** Watching together goes at the normal speed; the viewer's own comes back afterwards. */
  internal var locked = false
    set(on) {
      if (field == on) return
      field = on
      reapply()
    }
  internal val wanted: Float get() = if (locked) 1f else requested

  internal fun reapply() = apply(wanted)
}

/**
 * The player's speed, remembered per device like the web's `player-speed`: the TV is the living
 * room's, not the account's. It is set once on the player, which keeps it across every source the
 * screen loads; a new source, which Media3 may have held at 1× for the one before, is asked for
 * the chosen speed again. Not on every return to ready: a passthrough track would flick to the
 * chosen speed after each seek until the sink held it at 1× again.
 */
@Composable
fun rememberPlayerSpeed(player: Player): PlayerSpeed {
  val context = LocalContext.current
  val preferences = remember(context) { TvPreferences(context) }
  val speed = remember(player, preferences) {
    PlayerSpeed(
      requested = parseSpeed(preferences.playbackSpeed),
      apply = { player.setPlaybackSpeed(it) },
      store = { preferences.playbackSpeed = it },
    )
  }
  DisposableEffect(player, speed) {
    speed.reapply()
    speed.effective = player.playbackParameters.speed
    val listener = object : Player.Listener {
      override fun onPlaybackParametersChanged(playbackParameters: PlaybackParameters) {
        speed.effective = playbackParameters.speed
      }

      override fun onTimelineChanged(timeline: Timeline, reason: Int) {
        if (reason == Player.TIMELINE_CHANGE_REASON_PLAYLIST_CHANGED && player.playbackParameters.speed != speed.wanted) speed.reapply()
      }
    }
    player.addListener(listener)
    onDispose { player.removeListener(listener) }
  }
  return speed
}
