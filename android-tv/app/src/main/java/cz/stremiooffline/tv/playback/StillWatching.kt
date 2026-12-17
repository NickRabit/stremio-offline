package cz.stremiooffline.tv.playback

const val STILL_WATCHING_DEFAULT = "3"
const val STILL_WATCHING_TIMEOUT_MS = 10 * 60_000L
val STILL_WATCHING_VALUES = listOf("off", "2", "3", "4", "5")

fun shouldAskStillWatching(setting: String?, autoAdvances: Int): Boolean {
  val value = setting?.takeIf { it in STILL_WATCHING_VALUES } ?: STILL_WATCHING_DEFAULT
  return value != "off" && autoAdvances + 1 >= value.toInt()
}

class StillWatchingGate {
  var autoAdvances: Int = 0
    private set

  fun noteInput() {
    autoAdvances = 0
  }

  fun autoAdvanced() {
    autoAdvances += 1
  }

  fun shouldAsk(setting: String?): Boolean = shouldAskStillWatching(setting, autoAdvances)
}
