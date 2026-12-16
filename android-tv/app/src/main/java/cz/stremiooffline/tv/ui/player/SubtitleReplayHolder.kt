package cz.stremiooffline.tv.ui.player

import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import cz.stremiooffline.tv.playback.ReplaySource
import cz.stremiooffline.tv.playback.SubtitleReplay
import cz.stremiooffline.tv.playback.VttCue
import cz.stremiooffline.tv.playback.activeCue
import cz.stremiooffline.tv.playback.replayAfterSkip
import cz.stremiooffline.tv.playback.replayAtPosition
import cz.stremiooffline.tv.playback.replayShowing

@Stable
class SubtitleReplayHolder {
  var replay: SubtitleReplay? by mutableStateOf(null)
    private set

  /** The source picked when the replay was armed; null when none is armed. */
  var source: ReplaySource? by mutableStateOf(null)
    private set

  /** Addon cues already read, absolute, with the key they were read for. */
  var addonCues: List<VttCue> by mutableStateOf(emptyList())
    private set

  private var cuesKey: String? = null

  fun onSkip(enabled: Boolean, sourceNow: ReplaySource?, from: Double, to: Double) {
    if (to >= from) return
    if (enabled && sourceNow != null) {
      replay = replayAfterSkip(replay, from, to)
      source = if (replay == null) null else source ?: sourceNow
    } else {
      end()
    }
  }

  fun onTick(position: Double) {
    replay = replayAtPosition(replay, position)
    if (replay == null) source = null
  }

  fun end() {
    replay = null
    source = null
  }

  fun reset() {
    replay = null
    source = null
    addonCues = emptyList()
    cuesKey = null
  }

  fun onAddonCues(key: String, cues: List<VttCue>) {
    cuesKey = key
    addonCues = cues
  }

  fun addonCuesKey(): String? = cuesKey

  /** The replay's own addon cue at [position], only while replayShowing and the source is Addon. */
  fun addonCue(position: Double): String? =
    if (replayShowing(replay, position) && source is ReplaySource.Addon) activeCue(addonCues, position) else null

  /** The embedded index ExoPlayer should select for the replay, or null. Only once playback is
   *  back below the skip's start: a skip still waiting for the server, or one it refused, never
   *  turns the text track on. (A reached replay ends as soon as playback passes `until`.) */
  fun embeddedIndex(): Int? = if (replay?.reached == true) (source as? ReplaySource.Embedded)?.index else null
}
