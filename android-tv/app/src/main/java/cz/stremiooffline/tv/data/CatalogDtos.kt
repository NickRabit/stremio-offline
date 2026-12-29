package cz.stremiooffline.tv.data

import cz.stremiooffline.tv.episodeCode
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/** One entry of `GET /api/catalogs`: an addon's catalogue definition plus its addon. */
@Serializable
data class CatalogDto(
  val addonKey: String = "",
  val addonName: String = "",
  val type: String = "",
  val id: String = "",
  val name: String? = null,
  val extra: List<CatalogExtraDto>? = null,
) {
  /** `addonName · (name ?: id)`, the chip label the web writes. */
  val label: String get() = "$addonName · ${name ?: id}"
  val genreExtra: CatalogExtraDto? get() = extra?.firstOrNull { it.name == "genre" }
  val genreOptions: List<String> get() = genreExtra?.options.orEmpty()
  val needsGenre: Boolean get() = genreExtra?.isRequired == true
  val isBrowsable: Boolean
    get() {
      val required = extra.orEmpty().filter { it.isRequired }.map { it.name }.toSet()
      return required.all { it == "search" || it == "skip" || it == "genre" } &&
        (!needsGenre || genreOptions.isNotEmpty())
    }
  /** The genre the server fills a Home row with when the catalogue needs one. */
  val homeGenre: String get() = if (needsGenre) genreOptions.firstOrNull().orEmpty() else ""
}

@Serializable
data class CatalogExtraDto(
  val name: String = "",
  val isRequired: Boolean = false,
  val options: List<String>? = null,
)

/** One row of `GET /api/searchable`: a catalogue the search can be pointed at, with whether
 *  its addon is searched when nothing is picked. */
@Serializable
data class SearchableCatalogDto(
  val addonKey: String = "",
  val addonName: String = "",
  val globalSearch: Boolean = true,
  val type: String = "",
  val id: String = "",
  val name: String = "",
)

/** The catalogue item the grid draws and the detail opens. Fields the web reads loosely stay
 *  loose here too: `year` and `imdbRating` arrive as a string or a number. */
@Serializable
data class MetaDto(
  val id: String = "",
  val type: String? = null,
  val name: String = "",
  val poster: String? = null,
  val background: String? = null,
  val description: String? = null,
  val releaseInfo: String? = null,
  val nameLanguage: String? = null,
  val year: JsonElement? = null,
  val genres: List<String>? = null,
  val videos: List<VideoDto>? = null,
  val addonName: String? = null,
  val sources: List<String>? = null,
  val language: String? = null,
  val runtime: String? = null,
  val imdbRating: JsonElement? = null,
  val posterShape: String? = null,
) {
  val yearText: String? get() = (releaseInfo ?: year?.text())?.take(4)?.takeIf { it.isNotEmpty() }
  val ratingText: String? get() = imdbRating?.text()?.trim()?.takeIf { Regex("^\\d+(\\.\\d+)?$").matches(it) }
}

@Serializable
data class TitleExtrasDto(
  val people: List<TitlePersonDto> = emptyList(),
  val related: List<RelatedTitleDto> = emptyList(),
  val relatedShape: String? = null,
  val relatedMore: RowMoreDto? = null,
  val rows: List<TitleRowDto> = emptyList(),
  val ageRating: String? = null,
  val ageRatingRegion: String? = null,
  val originalTitle: String? = null,
  val originalLanguage: String? = null,
  val nextEpisode: NextEpisodeDto? = null,
  val ratings: TitleRatingsDto = TitleRatingsDto(),
  val videos: List<TitleVideoDto> = emptyList(),
  val seasons: List<TitleSeasonDto> = emptyList(),
  val source: String = "",
)

@Serializable
data class TitleRowDto(
  val kind: String = "",
  val name: String = "",
  val items: List<RelatedTitleDto> = emptyList(),
  val shape: String? = null,
  val more: RowMoreDto? = null,
)

@Serializable
data class RowMoreDto(
  val addon: String = "",
  val type: String = "",
  val catalog: String = "",
  val extra: Map<String, String> = emptyMap(),
)

@Serializable
data class TitleSeasonDto(
  val season: Int = 0,
  val poster: String? = null,
  val episodes: Int? = null,
)

@Serializable
data class SeasonRatingsDto(
  val episodes: List<SeasonRatingEpisodeDto> = emptyList(),
  val seasonAirDates: List<SeasonAirDateDto> = emptyList(),
  val episodeNumbers: List<Int> = emptyList(),
)

@Serializable
data class SeasonRatingEpisodeDto(
  val episode: Int = 0,
  val airDate: String? = null,
  val tmdbEpisodeId: Long = 0,
  val rating: Double = 0.0,
  val votes: Int = 0,
)

@Serializable
data class SeasonAirDateDto(
  val episode: Int = 0,
  val airDate: String = "",
)

@Serializable
data class FilmSeriesResponseDto(
  val series: FilmSeriesDto? = null,
)

@Serializable
data class FilmSeriesDto(
  val tmdbId: Long = 0,
  val name: String = "",
  val poster: String? = null,
  val backdrop: String? = null,
  val partial: Boolean? = null,
  val parts: List<FilmSeriesPartDto> = emptyList(),
)

@Serializable
data class FilmSeriesPartDto(
  val tmdbId: Long = 0,
  val id: String? = null,
  val name: String = "",
  val year: String? = null,
  val poster: String? = null,
  val released: Boolean = false,
  val current: Boolean = false,
  val available: List<String> = emptyList(),
  val availabilityUnknown: Boolean? = null,
  val download: String? = null,
  val watched: Boolean = false,
)

@Serializable
data class TitleRatingsDto(
  val imdb: String? = null,
  val tmdb: Double? = null,
  val tmdbVotes: Long? = null,
  val rottenTomatoes: Int? = null,
  val metacritic: Int? = null,
  val letterboxd: Double? = null,
)

@Serializable
data class TitleVideoDto(
  val key: String = "",
  val name: String = "",
  val kind: String = "",
  val thumbnail: String? = null,
  val language: String? = null,
)

@Serializable
data class TitlePersonDto(
  val id: Long? = null,
  val name: String = "",
  val role: String = "",
  val character: String? = null,
  val photo: String? = null,
)

@Serializable
data class PersonHitDto(
  val id: Long = 0,
  val name: String = "",
  val photo: String? = null,
  val knownFor: String = "acting",
  val knownTitles: List<String> = emptyList(),
)

@Serializable
data class PersonSearchDto(
  val people: List<PersonHitDto> = emptyList(),
)

@Serializable
data class PersonTitleDto(
  val type: String = "",
  val tmdbId: Long = 0,
  val id: String = "",
  val name: String = "",
  val year: String? = null,
  val poster: String? = null,
  val background: String? = null,
  /** `director`, `writer`, `creator` or `novel`, as the detail's crew roles name them. */
  val jobs: List<String> = emptyList(),
  val character: String? = null,
  val inLibrary: Boolean = false,
)

@Serializable
data class PersonSectionDto(
  val key: String = "",
  val titles: List<PersonTitleDto> = emptyList(),
)

@Serializable
data class PersonFilmographyDto(
  val id: Long = 0,
  val name: String = "",
  val photo: String? = null,
  val knownFor: String = "acting",
  val total: Int = 0,
  val sections: List<PersonSectionDto> = emptyList(),
)

@Serializable
data class PersonTitleResolutionDto(
  val id: String,
  val imdb: String? = null,
)

@Serializable
data class RelatedTitleDto(
  val type: String = "",
  val id: String = "",
  val name: String = "",
  val year: String? = null,
  val poster: String? = null,
  val inLibrary: Boolean = false,
)

@Serializable
data class NextEpisodeDto(
  val season: Int = 0,
  val episode: Int = 0,
  val name: String? = null,
  val released: String? = null,
)

private fun JsonElement.text(): String? = (this as? JsonPrimitive)?.contentOrNull

@Serializable
data class VideoDto(
  val id: String? = null,
  val title: String? = null,
  val name: String? = null,
  val season: Int? = null,
  val episode: Int? = null,
  val released: String? = null,
  val overview: String? = null,
  val thumbnail: String? = null,
) {
  /** The web's `episodeLabel`: the episode's own title, else its number pair. */
  val label: String
    get() = title ?: name ?: if (season != null || episode != null) {
      "${(season ?: 0).toString().padStart(2, '0')}×${(episode ?: 0).toString().padStart(2, '0')}"
    } else {
      ""
    }

  val numbered: String? get() = episodeCode(season, episode)
}

@Serializable
data class BehaviorHintsDto(
  val filename: String? = null,
  val videoSize: Double? = null,
  val bingeGroup: String? = null,
)

/** One rules profile's verdict for a source. Unknown JSON keys stay ignored. */
@Serializable
data class SourceRuleVerdictDto(
  val profileId: String = "",
  val status: String = "",
  val reasons: List<String> = emptyList(),
  val rank: List<Double> = emptyList(),
)

/** The main sound track as ffprobe read it out of a library file. */
@Serializable
data class AudioFactsDto(val codec: String? = null, val channels: Int? = null)

/** The video evidence the source rules evaluated. Unknown JSON keys stay ignored. */
@Serializable
data class VideoFactsDto(
  val heightPixels: Int? = null,
  val codec: String? = null,
  val range: String? = null,
)

/** One `GET /api/streams/:type/:id` entry, the `Stream` shape the web reads. */
@Serializable
data class StreamDto(
  val sourceId: String = "",
  val kind: String = "",
  val playable: Boolean = false,
  /** Plays only while its service is online; [kind] is [ONLINE_KIND] where this television can play it. */
  val onlineOnly: Boolean = false,
  /** Named only while the server lets protected sources be played. */
  val online: OnlineHandleDto? = null,
  val name: String? = null,
  val title: String? = null,
  val description: String? = null,
  val addonKey: String? = null,
  val addonName: String? = null,
  val behaviorHints: BehaviorHintsDto? = null,
  /** A copy already in one of the viewer's libraries: the wire path and the library it sits in. */
  val localPath: String? = null,
  val libraryName: String? = null,
  /** The destination the server preselected for a copy of this version: the remote library's own
   *  setting or the default for its kind. A preselection only; the queue call re-resolves it. */
  val downloadLibraryId: String? = null,
  /** The whole destination the server projected for a copy of this version: the library, its
   *  subfolder and the storage layout. A preselection only; the queue call re-resolves it. No
   *  local root path is ever carried here. */
  val downloadTarget: DownloadTargetSettingsDto? = null,
  /** Set only for a media-server version. [provider] and [libraryId] name where it comes from,
   *  [capabilities] say what the app may do with it (nothing today) and [remoteItem] carries the
   *  opaque remote identity and the stable progress key of the item this stream is one version of. */
  val provider: String? = null,
  val libraryId: String? = null,
  val capabilities: RemoteCapabilitiesDto? = null,
  val remoteItem: RemoteItemContext? = null,
  /** Source-owned external subtitles this version carries (an addon's own list, or the SRT a
   *  media server minted for one remote version), each with an opaque id. */
  val subtitles: List<AddonSubtitleDto> = emptyList(),
  /** A media-server version's own track languages; [audioLanguagesGuessed] when read from its name. */
  val audioLanguages: List<String> = emptyList(),
  val subtitleLanguages: List<String> = emptyList(),
  val audioLanguagesGuessed: Boolean = false,
  val videoFacts: VideoFactsDto? = null,
  /** The main sound track as the server read it out of a library file. */
  val audioFacts: AudioFactsDto? = null,
  /** The same source's handle in every session; the server mints it and the app never computes it. */
  val stableKey: String? = null,
  /** One verdict per rules profile, keyed by profile id. */
  val rules: Map<String, SourceRuleVerdictDto> = emptyMap(),
)

@Serializable
data class InspectionTrackDto(
  val language: String? = null,
  val title: String? = null,
  val codec: String? = null,
  val channels: Int? = null,
)

@Serializable
data class InspectionVideoDto(val codec: String? = null, val width: Int? = null, val height: Int? = null)

@Serializable
data class InspectionDto(
  val video: InspectionVideoDto? = null,
  val audioTracks: List<InspectionTrackDto> = emptyList(),
  val subtitleTracks: List<InspectionTrackDto> = emptyList(),
)

/** One `GET /api/stream-sources/:type/:id` entry: a source addon the streams are asked from. */
@Serializable
data class StreamSourceDto(val key: String = "", val name: String = "")

/** One `GET /api/library/title` answer: the catalogue title the library file at a path is bound
 *  to. A file with no binding, a path this account may see nothing of and an invalid path all
 *  answer `{}`, which is a blank [id]. [videoId] is the id the addon stream endpoint takes for an
 *  episode, and is absent when the file's season and episode cannot be told. */
@Serializable
data class LibraryTitleDto(
  val type: String = "",
  val id: String = "",
  val videoId: String? = null,
  val name: String? = null,
)

@Serializable
data class SearchResultDto(
  val items: List<MetaDto> = emptyList(),
  val cursor: String? = null,
  val hasMore: Boolean = false,
  val sources: Int = 0,
)

/** One entry of the account's recent searches, as `GET /api/search/state` lists them. */
@Serializable
data class RecentSearchDto(val query: String = "", val usedAt: String? = null)

/** The account's search preferences and history, shared with the web. [recent] is newest first
 *  and empty while [saveHistory] is off. */
@Serializable
data class SearchStateDto(
  val saveHistory: Boolean = true,
  val liveSearch: Boolean = true,
  val defaultOrder: String = "source",
  val recent: List<RecentSearchDto> = emptyList(),
)

/** One row of `GET /api/progress`, the list resume and next-episode come from. */
@Serializable
data class ProgressEntryDto(
  val key: String = "",
  val position: Double = 0.0,
  val duration: Double = 0.0,
  val title: String = "",
  /** The source the stored position was played from, as the player named it. */
  val stableKey: String? = null,
  val poster: String? = null,
  val addonKey: String? = null,
  val updatedAt: String? = null,
  val pending: Boolean = false,
  val series: Series? = null,
) {
  @Serializable
  data class Series(val id: String = "", val name: String = "", val season: Int = 0, val episode: Int = 0)
}

@Serializable
data class WatchlistEntryDto(
  val key: String = "",
  val type: String = "",
  val id: String = "",
  val name: String = "",
  val poster: String? = null,
  val addedAt: String? = null,
)

@Serializable
data class WatchlistToggleDto(val key: String = "", val favorite: Boolean = false)

/** One addon, for the priority `arrangeStreams` reads off the listing order and the default
 *  download library the To library panel preselects. */
@Serializable
data class AddonDto(
  val key: String = "",
  val manifest: AddonManifestDto = AddonManifestDto(),
  val downloadSettings: AddonDownloadSettingsDto? = null,
) {
  /** Where this addon saves a title of [kind] by default, or null when it names none. */
  fun defaultLibraryId(kind: String): String? =
    (if (kind == "series") downloadSettings?.series else downloadSettings?.movie)?.libraryId?.ifEmpty { null }
}

@Serializable
data class AddonManifestDto(val id: String = "", val name: String = "")

/** The per-kind save rules an addon carries in `GET /api/addons`. */
@Serializable
data class AddonDownloadSettingsDto(
  val movie: DownloadTargetSettingsDto? = null,
  val series: DownloadTargetSettingsDto? = null,
)

@Serializable
data class DownloadTargetSettingsDto(
  val libraryId: String? = null,
  val layout: String? = null,
  val subfolder: String? = null,
)

/** The `media` object `POST /api/downloads` carries, the fields `selectedMedia()` sends. */
@Serializable
data class MediaDto(
  val kind: String,
  val title: String,
  val year: Int? = null,
  val id: String? = null,
  val metaType: String? = null,
  val poster: String? = null,
  val background: String? = null,
  val season: Int? = null,
  val episode: Int? = null,
  val episodeTitle: String? = null,
)

/** What `POST /api/downloads` answers with; `status == "waiting"` is a debrid job. */
@Serializable
data class DownloadResult(val id: String = "", val status: String? = null)
