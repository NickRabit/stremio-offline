package cz.stremiooffline.tv.data

import cz.stremiooffline.tv.playback.PlaybackApi
import kotlinx.serialization.json.JsonObject
import okhttp3.OkHttpClient

/** The library browse and paging one screen needs. */
interface LibraryApi {
  /**
   * One page of the library tree. [query] narrows the level to the items whose own name contains
   * it, the server's case-insensitive browse matching (no metadata is consulted); an empty query is
   * the whole level. The filter runs before paging, so a matching item on the second page is never
   * missed and the page's total counts only the matches.
   */
  suspend fun browse(path: String?, limit: Int = 60, skip: Int = 0, query: String = ""): BrowseResult
}

/** The one merged Favourites list: library stars and catalogue stars in one page. */
interface FavoritesApi {
  suspend fun favorites(filter: FavoriteFilter = FavoriteFilter.All, limit: Int = 60, skip: Int = 0): FavoritesPage
}

interface ListsApi {
  suspend fun lists(): ListsResponse = throw ApiError(ApiFailure.Generic)

  suspend fun list(id: String, offset: Int = 0, limit: Int = 60): ListResponse =
    throw ApiError(ApiFailure.Generic)

  suspend fun pinList(id: String, pinned: Boolean): ListSummary = throw ApiError(ApiFailure.Generic)

  suspend fun listsContaining(type: String, id: String): List<String> =
    throw ApiError(ApiFailure.Generic)

  suspend fun addToList(id: String, item: ListItemView): ListItemView =
    throw ApiError(ApiFailure.Generic)

  suspend fun removeFromList(id: String, type: String, titleId: String): Unit =
    throw ApiError(ApiFailure.Generic)
}

interface TitleStatusApi {
  suspend fun titleStatus(type: String, id: String): TitleStatusDto =
    throw ApiError(ApiFailure.Generic)

  suspend fun setTitleStatus(type: String, id: String, status: String?, name: String?): TitleStatusDto =
    throw ApiError(ApiFailure.Generic)
}

interface TrackerApi {
  suspend fun trackers(): TrackerOverviewDto = throw ApiError(ApiFailure.Generic)

  suspend fun startTraktConnect(): TrackerConnectStatusDto = throw ApiError(ApiFailure.Generic)

  suspend fun traktConnectStatus(): TrackerConnectStatusDto = throw ApiError(ApiFailure.Generic)

  suspend fun cancelTraktConnect(): Unit = throw ApiError(ApiFailure.Generic)

  suspend fun disconnectTrakt(): Unit = throw ApiError(ApiFailure.Generic)

  suspend fun syncTrakt(): Unit = throw ApiError(ApiFailure.Generic)
}

/** The one merged Continue watching list: Home's resume row paged and filtered, plus the forget
 *  that drops every stored key one card stands for. */
interface ResumeApi {
  suspend fun resume(filter: ResumeFilter = ResumeFilter.All, limit: Int = 60, skip: Int = 0): ResumePage

  suspend fun forgetProgress(keys: List<String>, unwatched: Boolean = false)
}

/** What the title detail needs: the stored position and the library star. */
interface DetailApi {
  suspend fun progress(key: String): ProgressDto?

  suspend fun setFavorite(path: String, favorite: Boolean): FavoriteToggleDto

  suspend fun watchedTitle(type: String, id: String): WatchedTitleDto

  suspend fun markWatched(request: MarkWatchedDto): WatchedTitleDto
}

/** The account's search history, shared by catalogue and global search. */
interface SearchHistoryApi {
  /** The account's recent searches and whether the server keeps them. */
  suspend fun searchState(): SearchStateDto
  /** Records one committed query; the server trims, dedupes and ignores it while saving is off. */
  suspend fun recordSearch(query: String)
  /** Drops one query from the history, answering the state that is left. */
  suspend fun forgetSearch(query: String): SearchStateDto
  /** Empties the history, answering the state that is left. */
  suspend fun clearSearchHistory(): SearchStateDto
}

/** The catalogue calls: browse, search, metadata, streams, the watchlist and To library. */
interface CatalogApi : SearchHistoryApi {
  suspend fun catalogs(): List<CatalogDto>
  /** The libraries this account may see, each carrying whether it may queue a download there. */
  suspend fun libraries(): List<LibraryDto>
  suspend fun catalog(addonKey: String, type: String, id: String, skip: Int, genre: String?): List<MetaDto>
  suspend fun catalogPage(
    addonKey: String,
    type: String,
    id: String,
    extra: Map<String, String>,
    skip: Int,
  ): List<MetaDto>
  /** The catalogues search can be scoped to, as `GET /api/searchable` lists them. */
  suspend fun searchable(): List<SearchableCatalogDto>
  suspend fun search(query: String, cursor: String?, scope: SearchScope): SearchResultDto
  suspend fun startCatalogSearch(body: CatalogSearchStartDto): CatalogSearchStartResultDto =
    throw ApiError(ApiFailure.Generic)
  suspend fun pollCatalogSearch(id: String, revision: Int): CatalogSearchPollDto =
    throw ApiError(ApiFailure.Generic)
  suspend fun pageCatalogSearch(id: String): Int = throw ApiError(ApiFailure.Generic)
  suspend fun deleteCatalogSearch(id: String): Unit = throw ApiError(ApiFailure.Generic)
  suspend fun meta(type: String, id: String, language: String?): MetaDto
  suspend fun titleExtras(type: String, id: String, language: String?): TitleExtrasDto =
    throw ApiError(ApiFailure.Generic)
  suspend fun seasonRatings(id: String, season: Int): SeasonRatingsDto =
    throw ApiError(ApiFailure.Generic)
  suspend fun filmSeries(type: String, id: String, language: String?): FilmSeriesResponseDto =
    throw ApiError(ApiFailure.Generic)
  suspend fun person(tmdbId: Long, language: String?): PersonFilmographyDto =
    throw ApiError(ApiFailure.Generic)
  suspend fun personTitle(type: String, tmdbId: Long): PersonTitleResolutionDto =
    throw ApiError(ApiFailure.Generic)
  suspend fun streamSources(type: String, id: String): List<StreamSourceDto>
  suspend fun streams(type: String, id: String, addon: String? = null): List<StreamDto>
  suspend fun inspect(sourceId: String): InspectionDto = throw ApiError(ApiFailure.Generic)
  /** The viewer's own library copies of one title or episode (`GET /api/local-streams`). */
  suspend fun localStreams(type: String, id: String): List<StreamDto>
  suspend fun addons(): List<AddonDto>
  suspend fun settings(): SettingsResponse
  suspend fun sourceProfiles(): List<SourceProfileDto>
  /** The content languages `GET /api/languages` offers, codes only. */
  suspend fun languages(): List<LanguageDto>
  /** Writes exactly one personal preference; the server refuses an instance key in the body. */
  suspend fun updateSettings(field: String, value: String): SettingsResponse
  /** Writes one personal Boolean, preserving its JSON type. */
  suspend fun updateSettingFlag(field: String, value: Boolean): SettingsResponse
  /** Writes the whole personal Home arrangement, or clears it with a `null`. */
  suspend fun updateHomeLayout(layout: HomeLayoutDto?): SettingsResponse
  /** Writes the subtitle looks named in [styles] (`subtitleStyle`, `subtitleStyleHdr`); a null
   *  value clears that look. */
  suspend fun updateSubtitleStyles(styles: Map<String, SubtitleStyleDto?>): SettingsResponse =
    throw ApiError(ApiFailure.Generic)
  suspend fun progressList(): List<ProgressEntryDto>
  suspend fun watchlist(): List<WatchlistEntryDto>
  /** [addonKey] is the addon the title was starred from, so that addon's Home switch can hide it. */
  suspend fun setWatchlist(type: String, id: String, name: String, poster: String?, favorite: Boolean, addonKey: String? = null): WatchlistToggleDto
  /** Queues one source; [target] names the library the viewer picked, or is null to let the
   *  server pick the addon's own default. */
  suspend fun download(title: String, sourceId: String, media: MediaDto, target: DownloadTargetDto? = null): DownloadResult
  /** Queues a whole series at once; each episode picks its own source when it downloads. */
  suspend fun downloadBulk(
    title: String,
    type: String,
    episodes: List<BulkEpisodeDto>,
    selection: DownloadSelectionDto,
    media: BulkMediaDto,
    target: DownloadTargetDto? = null,
    origin: BulkRemoteOriginDto? = null,
  ): BulkDownloadResult
}

interface FollowApi {
  suspend fun followByMeta(type: String, id: String): FollowDto? = throw ApiError(ApiFailure.Generic)

  suspend fun follow(type: String, id: String, name: String, poster: String?, addonKey: String?): FollowDto =
    throw ApiError(ApiFailure.Generic)

  /** `autoDownload`: absent = leave, JsonNull = turn off, object = set. */
  suspend fun updateFollow(id: String, patch: JsonObject): FollowDto =
    throw ApiError(ApiFailure.Generic)

  suspend fun unfollow(id: String): Unit = throw ApiError(ApiFailure.Generic)

  /** How many already released episodes a saved follow would queue now with [start]
   *  (`GET /api/follows/{id}/preview`); the server reads the owner's watched marker. */
  suspend fun followPreview(id: String, startMode: String, startSeason: Int?, startEpisode: Int?, aheadCount: Int?): Int =
    throw ApiError(ApiFailure.Generic)
}

interface GlobalSearchApi : SearchHistoryApi {
  suspend fun searchEverywhereEnabled(): Boolean
  suspend fun searchable(): List<SearchableCatalogDto>
  suspend fun searchPeople(query: String, language: String?): PersonSearchDto =
    throw ApiError(ApiFailure.Generic)
  suspend fun startGlobalSearch(body: GlobalSearchStartDto): GlobalSearchStartResultDto
  suspend fun pollGlobalSearch(id: String, revision: Int): GlobalSearchPollDto
  suspend fun pageGlobalSearch(id: String)
  suspend fun retryGlobalSearchSource(id: String, sourceId: String)
  suspend fun globalSearchMembers(id: String, memberKey: String, from: Int): GlobalSearchMemberPageDto
  suspend fun deleteGlobalSearch(id: String)
}

/** The Home rows, asked by name so a retry touches only the row it names. */
interface HomeApi {
  suspend fun home(rows: List<String>): HomeResponseDto
  /** Every Home row the account may arrange, with its own order, hidden rows and feeds. */
  suspend fun homeLayout(): HomeLayoutResponseDto
}

/** The account's download queue, read for the Home summary. */
interface DownloadsApi {
  suspend fun downloads(): DownloadsResponseDto
  suspend fun activeDownloads(): DownloadsResponseDto

  suspend fun prepareBulk(body: BulkPrepareRequest): BulkPrepareResponse
}

/**
 * The read-only media-server libraries this account may browse, every identifier opaque and
 * round-tripped exactly as the server minted it. A method carries no path, URL or credential: the
 * local server is the only thing that ever talks to the provider.
 *
 * Every method defaults to a [ApiError] so an existing test double still compiles; a default that
 * silently answered empty would let a screen present "nothing" for a call that was never made.
 * [ApiClient] overrides each with the real request.
 */
interface RemoteLibraryApi {
  suspend fun remoteLibraries(): List<RemoteLibraryDto> = throw ApiError(ApiFailure.Generic)

  suspend fun remoteItems(
    libraryId: String,
    limit: Int = 100,
    cursor: String? = null,
    search: String? = null,
    type: String? = null,
  ): RemoteItemsPageDto = throw ApiError(ApiFailure.Generic)

  /**
   * One lazy page of a remote directory: the attached library root ([parentId] null) or one folder
   * inside it. The server pages, filters and sorts; nothing is scanned ahead.
   */
  suspend fun remoteBrowse(
    libraryId: String,
    limit: Int = 60,
    cursor: String? = null,
    search: String? = null,
    type: String? = null,
    parentId: String? = null,
    mode: String? = null,
    sort: String? = null,
    order: String? = null,
  ): RemoteItemsPageDto = throw ApiError(ApiFailure.Generic)

  /** Up to four same-origin authorized poster URLs for one library root or folder; empty when the
   *  library's mosaic is off or the directory has no artwork. [childrenArtwork] asks a root for its
   *  children even when the provider also supplies a root poster. */
  suspend fun remotePreview(
    libraryId: String,
    parentId: String? = null,
    childrenArtwork: Boolean = false,
  ): RemotePreviewDto =
    throw ApiError(ApiFailure.Generic)

  suspend fun remoteItem(libraryId: String, itemId: String): RemoteItemDetailDto =
    throw ApiError(ApiFailure.Generic)

  suspend fun remoteEpisodes(
    libraryId: String,
    itemId: String,
    limit: Int = 100,
    cursor: String? = null,
  ): RemoteItemsPageDto = throw ApiError(ApiFailure.Generic)

  suspend fun remoteSources(libraryId: String, itemId: String): List<StreamDto> =
    throw ApiError(ApiFailure.Generic)

  suspend fun remoteItemState(libraryId: String, itemId: String): RemoteItemStateDto =
    throw ApiError(ApiFailure.Generic)

  suspend fun patchRemoteItemState(
    libraryId: String,
    itemId: String,
    patch: RemoteItemStatePatch,
  ): RemoteItemStateDto = throw ApiError(ApiFailure.Generic)

  suspend fun reportRemotePlayback(
    libraryId: String,
    itemId: String,
    report: RemotePlaybackReport,
  ): Unit = throw ApiError(ApiFailure.Generic)

  /**
   * The remote versions of one catalogue title or episode, matched by external id only.
   * [nameHint] is the resolved catalogue title of the title being opened -- a series name for an
   * episode, never the episode's own -- and is sent only as the provider's supported name filter.
   */
  suspend fun remoteMatchedStreams(libraryId: String, type: String, catalogId: String, nameHint: String? = null): List<StreamDto> =
    throw ApiError(ApiFailure.Generic)

  /** One page of the remote personal lists; [filter] is `favorites` or `resume`. */
  suspend fun remotePersonal(filter: String, skip: Int = 0, limit: Int = 40): RemotePersonalPage =
    throw ApiError(ApiFailure.Generic)
}

/** Everything a signed-in screen does: library, detail, catalogue, Home, images and playback. */
interface TvApi : LibraryApi, FavoritesApi, ListsApi, TitleStatusApi, TrackerApi, ResumeApi, DetailApi, PlaybackApi, CatalogApi, FollowApi, GlobalSearchApi, HomeApi, DownloadsApi, RemoteLibraryApi, LiveApi, PartyApi {
  suspend fun announceDeviceName(): Unit = throw ApiError(ApiFailure.Generic)
  val http: OkHttpClient
  /** The address as the user typed it, shown on the Settings screen. */
  val serverAddress: String
  fun url(path: String): String
  /** The server's own version from `/api/status`. */
  suspend fun serverVersion(): String
  /** Whether this device is outside the home networks (`GET /api/network`). */
  suspend fun network(): Boolean
  suspend fun librarySource(path: String): SourceDto
  suspend fun avatarPresets(): List<String>
  suspend fun setAvatar(preset: String?): AvatarDto?

  /** The catalogue title the library file at [path] is bound to (`GET /api/library/title`), or
   *  null when it has no binding, the path names nothing this account may see, or the call
   *  failed. Either way the file offers no addon sources. */
  suspend fun libraryTitle(path: String): LibraryTitleDto?

  /** The addon subtitles offered for one catalogue title or episode. */
  suspend fun subtitles(type: String, id: String): List<AddonSubtitleDto>

  /** One subtitle as WebVTT, with the automatic and manual timing the web asks for. */
  suspend fun subtitleText(
    id: String,
    offset: Double,
    delay: Double,
    lang: String? = null,
    sync: Double = 0.0,
    stretch: Double = 1.0,
  ): String?

  suspend fun subtitleSync(
    sessionId: String,
    subtitleId: String,
    lang: String?,
    audioTrack: Int,
    label: String?,
  ): SubtitleSyncDto = throw ApiError(ApiFailure.Generic)

  /** The next library file after this source, or null when there is none. */
  suspend fun libraryNext(sourceId: String): NextFileDto?

  /** Starts a random run for one visible library folder or root. */
  suspend fun startShuffle(path: String): ShuffleStartDto

  /** Starts a random run for one visible media-server library or folder. */
  suspend fun startRemoteShuffle(libraryId: String, parentId: String? = null): ShuffleStartDto

  /** Advances one random run; an exhausted answer has no item. */
  suspend fun shuffleNext(id: String): ShuffleNextDto

  /** Ends one random run. Callers treat this as best effort. */
  suspend fun deleteShuffle(id: String)

  /** IntroDB segments for a movie or one series episode. */
  suspend fun introSegments(imdb: String, season: Int?, episode: Int?): IntroSegmentsDto

  /** One poll of the sidecar URL the descriptor named, at the current position and delay. */
  suspend fun sidecar(url: String, position: Double, delay: Double): SidecarFetch?

  /** One rate-limited line for the server's log; best effort, so a failure is swallowed and
   *  reported only as false. */
  suspend fun clientLog(level: String, message: String, context: Map<String, String>? = null): Boolean

  /** Uploads the app's diagnostics bundle; answers the id the server filed it under. */
  suspend fun sendClientLogBundle(bundle: ClientLogBundleDto): String
}
