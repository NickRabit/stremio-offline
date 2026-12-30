package cz.stremiooffline.tv.playback

import androidx.media3.common.C
import androidx.media3.common.TrackSelectionParameters
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull

/** One track the server lists for a file. `index` is the position within its own type, which is
 *  also what `/track` answers with; the flags are only read for the panel's labels. */
data class DescriptorTrack(
  val index: Int = 0,
  val language: String? = null,
  val codec: String? = null,
  val channels: Int = 0,
  val title: String? = null,
  val forced: Boolean = false,
  val default: Boolean = false,
  /** What else tells two tracks of an online film apart, such as sound for the blind. */
  val roles: Int = 0,
  /** Nothing names the language of the sound, and the viewer said they understand it. */
  val said: Boolean = false,
)

val DescriptorTrack.unnamed: Boolean
  get() = normalizeLanguage(language).let { it == null || it == "und" }

/** One track the player offers, in the player's own order. */
data class PlayerTrack(
  val language: String? = null,
  val mimeType: String? = null,
  val channels: Int = 0,
)

/** The player's tracks of one kind, grouped the way the player groups them. */
data class PlayerTrackGroup(val type: Int, val tracks: List<PlayerTrack>)

/** Where the matching track sits: the group and the track inside it. */
data class TrackMatch(val groupIndex: Int, val trackIndex: Int)

/** The server's chosen track of one descriptor list, or null when the index or the entry is gone. */
fun descriptorTrack(tracks: List<JsonObject>, index: Int): DescriptorTrack? {
  val track = tracks.getOrNull(index) ?: return null
  return trackOf(track, index)
}

/** Every track of one descriptor list, in the server's order. */
fun descriptorTracks(tracks: List<JsonObject>): List<DescriptorTrack> =
  tracks.mapIndexed { position, track -> trackOf(track, position) }

private fun trackOf(track: JsonObject, position: Int): DescriptorTrack = DescriptorTrack(
  index = (track["index"] as? JsonPrimitive)?.intOrNull ?: position,
  language = (track["language"] as? JsonPrimitive)?.contentOrNull,
  codec = (track["codec"] as? JsonPrimitive)?.contentOrNull,
  channels = (track["channels"] as? JsonPrimitive)?.intOrNull ?: 0,
  title = (track["title"] as? JsonPrimitive)?.contentOrNull,
  forced = (track["forced"] as? JsonPrimitive)?.booleanOrNull ?: false,
  default = (track["default"] as? JsonPrimitive)?.booleanOrNull ?: false,
  said = (track["said"] as? JsonPrimitive)?.booleanOrNull ?: false,
)

/**
 * The track the server meant, matched by language, then codec MIME, then channels. An attribute
 * the server did not state is not used. The file's ordinal is never trusted: the player drops a
 * track it cannot decode, which shifts every later one. Tracks the server lists as equal on all
 * three attributes are told apart by their order among equals. Null means the target could not be
 * identified, so the caller leaves the player's own choice alone.
 */
fun matchTrack(tracks: List<DescriptorTrack>, index: Int, groups: List<PlayerTrackGroup>, type: Int): TrackMatch? {
  val target = tracks.getOrNull(index) ?: return null
  val wantedLanguage = normalizeLanguage(target.language)
  val wantedChannels = target.channels
  if (wantedLanguage == null && mimeOf(target.codec) == null && wantedChannels <= 0) return null
  val rank = tracks.take(index.coerceAtLeast(0)).count { it.sameAttributes(target) }
  var seen = 0
  for ((groupIndex, group) in groups.withIndex()) {
    if (group.type != type) continue
    for ((trackIndex, track) in group.tracks.withIndex()) {
      if (wantedLanguage != null && normalizeLanguage(track.language) != wantedLanguage) continue
      if (!mimeMatches(target.codec, track.mimeType, type)) continue
      if (wantedChannels > 0 && track.channels != wantedChannels) continue
      if (seen == rank) return TrackMatch(groupIndex, trackIndex)
      seen++
    }
  }
  return null
}

/**
 * Points the player's own choice at the server's track before it knows the file's tracks, so the
 * first selection is already that track. An override can only follow once the tracks are known,
 * and switching the audio after it started reconfigures the output, which some TVs (Philips on
 * Android 9) answer with their volume overlay. Language decides first, then codec MIME.
 */
fun TrackSelectionParameters.Builder.preferAudio(track: DescriptorTrack?): TrackSelectionParameters.Builder =
  setPreferredAudioLanguage(normalizeLanguage(track?.language))
    .setPreferredAudioMimeType(mimeOf(track?.codec)?.takeIf { it.startsWith("audio/") })

/** Whether two descriptor rows carry the same language, codec and channel count. */
private fun DescriptorTrack.sameAttributes(other: DescriptorTrack): Boolean =
  normalizeLanguage(language) == normalizeLanguage(other.language) &&
    mimeOf(codec) == mimeOf(other.codec) &&
    channels == other.channels

/** ffprobe writes the ISO 639-2 code and the container tag may write it too; both are one code. */
private val LANGUAGE_CODES = mapOf(
  "cze" to "cs", "ces" to "cs",
  "slo" to "sk", "slk" to "sk",
  "eng" to "en",
  "ger" to "de", "deu" to "de",
  "fre" to "fr", "fra" to "fr",
  "spa" to "es",
  "ita" to "it",
  "rus" to "ru",
  "ukr" to "uk",
  "pol" to "pl",
  "hun" to "hu",
  "por" to "pt",
  "dut" to "nl", "nld" to "nl",
  "jpn" to "ja",
  "kor" to "ko",
  "chi" to "zh", "zho" to "zh",
  "dan" to "da",
  "swe" to "sv",
  "nor" to "no",
  "fin" to "fi",
  "gre" to "el", "ell" to "el",
  "tur" to "tr",
  "ara" to "ar",
  "heb" to "he",
  "hin" to "hi",
  "rum" to "ro", "ron" to "ro",
  "bul" to "bg",
  "hrv" to "hr",
  "srp" to "sr",
  // The rest of the server's `ALIASES` (server/src/language.ts): the server reads the subtitle
  // languages the player reports with that table, so the player has to match them by it as well.
  "cz" to "cs", "czech" to "cs", "cesky" to "cs", "ceski" to "cs", "cestina" to "cs", "čeština" to "cs",
  "český" to "cs", "české" to "cs",
  "slovak" to "sk", "slovensky" to "sk", "slovenčina" to "sk", "slovenský" to "sk",
  "english" to "en", "anglicky" to "en", "angličtina" to "en",
  "german" to "de", "deutsch" to "de", "němčina" to "de",
  "polish" to "pl", "polski" to "pl", "polština" to "pl",
  "hungarian" to "hu", "magyar" to "hu",
  "french" to "fr", "francais" to "fr", "français" to "fr",
  "spanish" to "es", "espanol" to "es", "español" to "es",
  "italian" to "it", "italiano" to "it",
  "russian" to "ru", "ukrainian" to "uk", "japanese" to "ja", "korean" to "ko", "chinese" to "zh",
  "portuguese" to "pt", "pob" to "pt", "dutch" to "nl", "danish" to "da", "swedish" to "sv",
  "norwegian" to "no", "finnish" to "fi", "romanian" to "ro", "bulgarian" to "bg", "croatian" to "hr",
  "serbian" to "sr", "greek" to "el", "turkish" to "tr", "arabic" to "ar", "hebrew" to "he", "hindi" to "hi",
)

internal fun normalizeLanguage(value: String?): String? {
  val cleaned = value?.trim()?.lowercase()?.replace(Regex("[_-].*$"), "")?.takeIf { it.isNotEmpty() }
    ?: return null
  return LANGUAGE_CODES[cleaned] ?: cleaned
}

/** The MIME the player reports for an ffprobe codec; an unknown codec leaves MIME out of it. */
private val MIME_TYPES = mapOf(
  "aac" to "audio/mp4a-latm",
  "ac3" to "audio/ac3",
  "eac3" to "audio/eac3",
  "dts" to "audio/vnd.dts",
  "truehd" to "audio/true-hd",
  "flac" to "audio/flac",
  "opus" to "audio/opus",
  "vorbis" to "audio/vorbis",
  "mp3" to "audio/mpeg",
  "subrip" to "application/x-subrip",
  "srt" to "application/x-subrip",
  "ass" to "text/x-ssa",
  "ssa" to "text/x-ssa",
  "webvtt" to "text/vtt",
  "mov_text" to "application/x-quicktime-tx3g",
  "hdmv_pgs_subtitle" to "application/pgs",
  "dvd_subtitle" to "application/vobsub",
)

/** The codec as the server names it for a file, read from the MIME the player reports. */
internal fun codecOf(mime: String?): String? = MIME_TYPES.entries.firstOrNull { it.value == mime }?.key ?: mime?.substringAfter('/')

internal fun mimeOf(codec: String?): String? = codec?.let { MIME_TYPES[it.trim().lowercase()] }

/** The MIME the text renderer reports after Media3 transcodes a subtitle track: the original
 *  Media3 MIME moves to `Format.codecs`, so the sample MIME alone cannot tell two text codecs
 *  apart. A text target still counts when the player reports this one. */
private const val CUES_MIME = "application/x-media3-cues"

private fun mimeMatches(codec: String?, sampleMimeType: String?, type: Int): Boolean {
  val wanted = mimeOf(codec) ?: return true
  if (sampleMimeType == wanted) return true
  return type == C.TRACK_TYPE_TEXT && sampleMimeType == CUES_MIME
}
