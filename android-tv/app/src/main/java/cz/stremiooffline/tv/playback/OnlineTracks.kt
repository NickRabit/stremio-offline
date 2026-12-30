package cz.stremiooffline.tv.playback

/** One track group of an online film as the player lists it: the same sound or text in several bitrates. */
data class OnlineTrackGroup(
  /** Its place among all groups of the player. */
  val position: Int,
  val track: DescriptorTrack,
  /** What else tells two tracks apart, such as sound for the blind. */
  val roles: Int = 0,
  val selected: Boolean = false,
)

/** A track the viewer can tell apart, and the groups it comes in: one speech in two codecs is one row. */
data class OnlineTrack(val track: DescriptorTrack, val groups: List<OnlineTrackGroup>) {
  val selected: Boolean get() = groups.any { it.selected }
}

data class OnlineTracks(val audio: List<OnlineTrack> = emptyList(), val subtitles: List<OnlineTrack> = emptyList()) {
  /** The group an override names for a chosen row: the one already playing, or the first. */
  fun group(rows: List<OnlineTrack>, index: Int): Int? = rows.getOrNull(index)?.let { row -> (row.groups.firstOrNull { it.selected } ?: row.groups.first()).position }
}

fun onlineRows(groups: List<OnlineTrackGroup>): List<OnlineTrack> =
  groups.groupBy { listOf(normalizeLanguage(it.track.language), it.track.title, it.track.channels, it.track.forced, it.roles) }.values
    .mapIndexed { index, same -> OnlineTrack((same.firstOrNull { it.selected } ?: same.first()).track.copy(index = index), same) }

/** Where a track picked by hand is now: a new playback may list the same ones in another order. */
fun sameOnlineTrack(tracks: List<DescriptorTrack>, wanted: DescriptorTrack): Int? {
  fun alike(track: DescriptorTrack) = normalizeLanguage(track.language) == normalizeLanguage(wanted.language) && track.forced == wanted.forced
  val exact = tracks.indexOfFirst { alike(it) && it.title == wanted.title && it.channels == wanted.channels && it.roles == wanted.roles }
    .takeIf { it >= 0 } ?: tracks.indexOfFirst { alike(it) && it.roles == wanted.roles }
  return (if (exact >= 0) exact else tracks.indexOfFirst(::alike)).takeIf { it >= 0 }
}

data class OnlineChoice(val audio: Int, val subtitle: Int?)

/**
 * The tracks an online film starts with, by the rules the server has for a file it has read: the
 * viewer's language, and subtitles only for speech they do not follow. A language the film has no
 * subtitles in is left to the addons. The web has the same rules in `pickOnlineTracks`.
 */
fun pickOnlineTracks(
  audio: List<DescriptorTrack>,
  active: Int,
  subtitles: List<DescriptorTrack>,
  preferredAudio: String?,
  /** The language that needs no subtitles; null while the viewer's own choice decides. */
  understood: String?,
  subtitleOff: Boolean,
  preferredSubtitle: String?,
  secondSubtitle: String?,
  addonLanguages: List<String>,
  secondAudio: String? = null,
): OnlineChoice {
  val wanted = listOfNotNull(normalizeLanguage(preferredAudio), normalizeLanguage(secondAudio?.takeIf { it != "none" }))
    .firstOrNull { language -> audio.any { normalizeLanguage(it.language) == language } }
  val spoken = if (wanted != null && normalizeLanguage(audio.getOrNull(active)?.language) != wanted) audio.indexOfFirst { normalizeLanguage(it.language) == wanted } else active
  if (subtitleOff) return OnlineChoice(spoken, null)
  fun inLanguage(language: String?, forced: Boolean): Int? =
    if (language == null) null else subtitles.indexOfFirst { normalizeLanguage(it.language) == language && it.forced == forced }.takeIf { it >= 0 }
  val first = normalizeLanguage(preferredSubtitle)
  val second = normalizeLanguage(secondSubtitle?.takeIf { it != "none" })
  if (audio.getOrNull(spoken)?.said == true ||
    understood != null && normalizeLanguage(audio.getOrNull(spoken)?.language) == normalizeLanguage(understood)
  ) {
    return OnlineChoice(spoken, inLanguage(first, forced = true))
  }
  for (language in listOf(first, second)) {
    inLanguage(language, forced = false)?.let { return OnlineChoice(spoken, it) }
    if (language != null && addonLanguages.any { normalizeLanguage(it) == language }) return OnlineChoice(spoken, null)
  }
  return OnlineChoice(spoken, inLanguage(first, forced = true) ?: inLanguage(second, forced = true))
}
