package cz.stremiooffline.tv.playback

/** When playback stops by itself: at a set moment, or once this title ends. */
sealed interface Sleep {
  data class After(val minutes: Int, val at: Long) : Sleep
  data object AtEnd : Sleep
}

/** The web player's choices (`web/src/player-sleep.ts`). */
val SLEEP_MINUTES = listOf(15, 30, 45, 60, 90, 120)

/** Off, every number of minutes, the end of the title. */
const val SLEEP_LAST = 7

fun sleepIndex(sleep: Sleep?): Int = when (sleep) {
  null -> 0
  is Sleep.After -> SLEEP_MINUTES.indexOf(sleep.minutes) + 1
  Sleep.AtEnd -> SLEEP_LAST
}

/** The choice [step] away, counted from [now]; it stops at both ends. */
fun stepSleep(sleep: Sleep?, step: Int, now: Long): Sleep? =
  when (val index = (sleepIndex(sleep) + step).coerceIn(0, SLEEP_LAST)) {
    0 -> null
    SLEEP_LAST -> Sleep.AtEnd
    else -> SLEEP_MINUTES[index - 1].let { Sleep.After(it, now + it * 60_000L) }
  }
