package cz.stremiooffline.tv.data

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject

/** What the native client tells the server it can play: boolean codecs for a browser and the
 *  container, audio and subtitle lists that let a native client take the file untouched. */
@Serializable
data class ClientCapabilitiesDto(
  val h264: Boolean = false,
  val hevc: Boolean = false,
  val hevc10: Boolean = false,
  val vp8: Boolean = false,
  val vp9: Boolean = false,
  val av1: Boolean = false,
  val aac: Boolean = false,
  val mp3: Boolean = false,
  val opus: Boolean = false,
  val vorbis: Boolean = false,
  val ac3: Boolean = false,
  val eac3: Boolean = false,
  val flac: Boolean = false,
  val containers: List<String> = emptyList(),
  val audioDecode: List<String> = emptyList(),
  val audioPassthrough: List<String> = emptyList(),
  val subtitles: List<String> = emptyList(),
  val deepColor: List<String> = emptyList(),
  /** The player seeks to the wanted place itself when a copied picture has to start before it. */
  val startsInside: Boolean = false,
)

/** `POST /api/library/source` mints one playable source for a library file. */
@Serializable
data class SourceDto(val sourceId: String = "", val kind: String? = null, val playable: Boolean = true)

/** One addon subtitle offered for a catalogue title (`GET /api/subtitles/:type/:id`). */
@Serializable
data class AddonSubtitleDto(
  val subtitleId: String = "",
  val lang: String? = null,
  val addonName: String? = null,
)

/** The library neighbour `GET /api/library/next/:sourceId` answers with, or null. */
@Serializable
data class NextFileDto(val path: String = "", val title: String = "")

@Serializable
data class ShuffleItemDto(
  val path: String? = null,
  val title: String = "",
  val season: Int? = null,
  val episode: Int? = null,
  val remote: ShuffleRemoteDto? = null,
)

@Serializable
data class ShuffleRemoteDto(val libraryId: String = "", val itemId: String = "")

@Serializable
data class ShuffleUpcomingDto(val title: String = "")

@Serializable
data class ShuffleStartDto(
  val id: String = "",
  val item: ShuffleItemDto = ShuffleItemDto(),
  val total: Int = 0,
  val capped: Boolean = false,
  val hasNext: Boolean = false,
  val hasPrevious: Boolean = false,
  val upcoming: ShuffleUpcomingDto? = null,
)

@Serializable
data class ShuffleNextDto(
  val item: ShuffleItemDto? = null,
  val hasNext: Boolean = false,
  val hasPrevious: Boolean = false,
  val exhausted: Boolean = false,
  val upcoming: ShuffleUpcomingDto? = null,
)

/** One `POST /api/playback/:id/track` change, with the absolute position it applies at. */
sealed interface TrackChange {
  val time: Double
  /** A stable name for the logs; class names do not survive a release build's minification. */
  val wire: String get() = when (this) {
    is Audio -> "audio"
    is Subtitle -> "subtitle"
    is Quality -> "quality"
  }
  /** [subtitleOff] also clears the server's own subtitle, so a conversion restart cannot take an
   *  app-drawn addon subtitle with it. */
  data class Audio(val index: Int, override val time: Double, val subtitleOff: Boolean = false) : TrackChange
  /** A null index asks the server for Off. */
  data class Subtitle(val index: Int?, override val time: Double) : TrackChange
  /** A chosen picture height; null is the server's own choice. A height always means a real
   *  transcode at that height, which is what a slow network needs. */
  data class Quality(val quality: Int?, override val time: Double, val playing: PlayingTracks? = null) : TrackChange
}

/** The tracks chosen inside the player during direct play. The server hears of them only when a
 *  conversion takes over; without them it would go back to the ones the play started with. */
data class PlayingTracks(val audio: Int, val subtitle: Int?)

/** One read of the progressively written sidecar: its WebVTT plus how far it reaches. */
data class SidecarFetch(
  val text: String,
  val complete: Boolean,
  val coverage: Double,
  val replacementUrl: String? = null,
)

@Serializable
data class SubtitleSyncDto(
  val outcome: String,
  val shift: Double = 0.0,
  val stretch: Double = 1.0,
)

@Serializable
data class CopyDto(val video: Boolean = true, val audio: Boolean = true)

@Serializable
data class PlaybackChapterDto(val start: Double = 0.0, val end: Double = 0.0, val title: String? = null)

@Serializable
data class PlaybackFactsDto(
  val resolution: Int? = null,
  val hdr: String? = null,
  /** Pictures a second; null from a server older than 0.9.13 or for a file with an uneven rate. */
  val frameRate: Double? = null,
  val videoCodec: String? = null,
  val audioCodec: String? = null,
  val audioChannels: Int? = null,
)

@Serializable
data class SegmentRangeDto(val start: Double = 0.0, val end: Double = 0.0)

@Serializable
data class IntroSegmentsDto(
  val intro: SegmentRangeDto? = null,
  val recap: SegmentRangeDto? = null,
  val outro: SegmentRangeDto? = null,
)

/** One playback session as `POST /api/playback` and its seek/escalate replies describe it. */
@Serializable
data class PlaybackDescriptorDto(
  val id: String,
  val mode: String = "direct",
  val url: String,
  val offset: Double = 0.0,
  /** Film time of the stream's first frame when a copied picture starts before [offset]. */
  val streamStart: Double? = null,
  val duration: Double? = null,
  val playlist: Boolean = false,
  /** Where an online film gets its licence from, on this server. */
  val licenseUrl: String? = null,
  /** The server kept the stream it had when a seek was refused. */
  val seekRestored: Boolean = false,
  val audioTracks: List<JsonObject> = emptyList(),
  val audioTrack: Int = 0,
  val subtitleTracks: List<JsonObject> = emptyList(),
  /** The server's chosen embedded subtitle, or null when it chose Off. */
  val subtitleTrack: Int? = null,
  /** The progressively written WebVTT the server reads beside the picture, when it renders it. */
  val sidecarUrl: String? = null,
  /** The codecs of the chosen streams, for the diagnostics panel. */
  val video: String? = null,
  val audio: String? = null,
  val copy: CopyDto? = null,
  /** The picture height that was chosen, or null for the server's own choice. */
  val quality: Int? = null,
  /** The height the server caps this session at away from home; null when no limit applies. */
  val limit: Int? = null,
  val chapters: List<PlaybackChapterDto> = emptyList(),
  val playing: PlaybackFactsDto? = null,
  /** `POST /api/playback` maps each offered addon subtitle id to the id this session must use. */
  val subtitleIds: Map<String, String> = emptyMap(),
)

@Serializable
data class SidecarSeekDto(
  val sidecarUrl: String? = null,
  val seekId: Long = 0,
)

@Serializable
data class PlaybackStatusDto(
  val generation: Int,
  /** `direct`, `running`, `complete`, `short`, or `failed`. */
  val conversion: String,
  val reached: Double? = null,
)
