package cz.stremiooffline.tv.playback

import cz.stremiooffline.tv.data.AddonSubtitleDto
import cz.stremiooffline.tv.data.ClientCapabilitiesDto

const val REPLAY_MAX_BACK_S = 30.0

/** `until`: the absolute position the viewer skipped back from (the first one of a chain of
 *  skips). `reached`: playback has been seen below `until` since the skip. */
data class SubtitleReplay(val until: Double, val reached: Boolean)

/** A skip back from `from` to `to` (absolute seconds). A chain of skips keeps the first
 *  `until`. Returns null when the skip is not backward, or when it lands more than
 *  REPLAY_MAX_BACK_S before `until` -- that is navigation, not "what did they say". */
fun replayAfterSkip(current: SubtitleReplay?, from: Double, to: Double): SubtitleReplay? {
  if (to >= from) return current
  val base = current?.until ?: from
  if (to >= base || base - to > REPLAY_MAX_BACK_S) return null
  return SubtitleReplay(base, reached = false)
}

/** One playback tick. Marks `reached` once position < until; ends the replay (null) once
 *  reached && position >= until. Returns the very same object when nothing changed. */
fun replayAtPosition(current: SubtitleReplay?, position: Double): SubtitleReplay? {
  if (current == null) return null
  if (position < current.until) return if (current.reached) current else current.copy(reached = true)
  return if (current.reached) null else current
}

/** Whether subtitles are shown for the replay at `position`. */
fun replayShowing(current: SubtitleReplay?, position: Double): Boolean =
  current != null && current.reached && position < current.until

sealed interface ReplaySource {
  /** A position in the descriptor's subtitle list, as SubtitleChoice.Embedded uses it. */
  data class Embedded(val index: Int) : ReplaySource
  data class Addon(val subtitle: AddonSubtitleDto) : ReplaySource
}

fun replaySource(
  subtitle: SubtitleChoice,
  mode: PlaybackMode,
  sidecarUrl: String?,
  subtitleTracks: List<DescriptorTrack>,
  addonSubtitles: List<AddonSubtitleDto>,
  preferred: String?,
  second: String?,
  spoken: String?,
  capabilities: ClientCapabilitiesDto,
): ReplaySource? {
  if (subtitle != SubtitleChoice.Off) return null
  val languages = (
    subtitleLanguageOrder(preferred, second) +
      listOfNotNull(normalizeLanguage(spoken))
    ).distinct()
  if (mode == PlaybackMode.Direct && sidecarUrl == null) {
    for (language in languages) {
      val match = subtitleTracks.withIndex().firstOrNull { (_, track) ->
        !track.forced &&
          normalizeLanguage(track.language) == language &&
          subtitleRoute(mode, track, addon = false, capabilities) == SubtitleRoute.EmbeddedDirect
      }
      if (match != null) return ReplaySource.Embedded(match.index)
    }
  }
  for (language in languages) {
    val match = addonSubtitles.firstOrNull { normalizeLanguage(it.lang) == language }
    if (match != null) return ReplaySource.Addon(match)
  }
  return null
}
