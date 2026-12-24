package cz.stremiooffline.tv.ui.player

import android.text.format.DateFormat
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import cz.stremiooffline.tv.R
import cz.stremiooffline.tv.playback.SLEEP_LAST
import cz.stremiooffline.tv.playback.Sleep
import cz.stremiooffline.tv.playback.sleepIndex
import cz.stremiooffline.tv.playback.stepSleep
import java.util.Date
import kotlinx.coroutines.delay

/** The sleep timer of one stay in the player. It goes on through the next episodes. */
@Stable
class PlayerSleep internal constructor(private val clock: () -> Long) {
  var timer by mutableStateOf<Sleep?>(null)
    private set

  /** The timer paused the film and nobody has touched the remote since: a start, a source switch
   *  or a recovery still under way must not set it going again. */
  var held = false
    private set

  /** Says on the paused screen why it stands still. */
  var slept by mutableStateOf(false)
    private set

  /** Bumped when the timer fires, so the controls come up with the reason. */
  var fired by mutableIntStateOf(0)
    private set

  val atEnd: Boolean get() = timer == Sleep.AtEnd

  fun step(step: Int) {
    timer = stepSleep(timer, step, clock())
  }

  /** OK goes round the choices; LEFT and RIGHT stop at the ends. */
  fun cycle() = if (sleepIndex(timer) == SLEEP_LAST) timer = null else step(1)

  /** Holds the film; [said] when it was playing until now. */
  internal fun hold(said: Boolean) {
    held = true
    slept = said
    if (said) fired++
  }

  fun noteInput() {
    held = false
  }

  fun played() {
    held = false
    slept = false
  }

  internal fun clear() {
    timer = null
    played()
  }

  internal fun take() {
    timer = null
  }
}

/** [together]: everybody in a party plays by one clock, so one member's timer has no say in it. */
@Composable
fun rememberPlayerSleep(together: Boolean, clock: () -> Long, onSleep: (PlayerSleep) -> Unit): PlayerSleep {
  val sleep = remember { PlayerSleep(clock) }
  val fire by rememberUpdatedState(onSleep)
  LaunchedEffect(together) { if (together) sleep.clear() }
  LaunchedEffect(sleep.timer) {
    val at = (sleep.timer as? Sleep.After)?.at ?: return@LaunchedEffect
    while (clock() < at) delay((at - clock()).coerceIn(1, 1_000))
    sleep.take()
    fire(sleep)
  }
  return sleep
}

/** "Pauses at 23:40", or null without a timer. */
@Composable
internal fun sleepText(timer: Sleep?): String? = when (timer) {
  null -> null
  Sleep.AtEnd -> stringResource(R.string.player_sleeps_at_end)
  is Sleep.After -> {
    val context = LocalContext.current
    stringResource(R.string.player_sleeps_at, remember(context) { DateFormat.getTimeFormat(context) }.format(Date(timer.at)))
  }
}
