package cz.stremiooffline.tv.ui

import cz.stremiooffline.tv.data.AddonDto
import cz.stremiooffline.tv.data.AddonSubtitleDto
import cz.stremiooffline.tv.data.AvatarDto
import cz.stremiooffline.tv.data.BulkDownloadRequest
import cz.stremiooffline.tv.data.BulkDownloadResult
import cz.stremiooffline.tv.data.BulkEpisodeDto
import cz.stremiooffline.tv.data.BulkMediaDto
import cz.stremiooffline.tv.data.BulkPrepareRequest
import cz.stremiooffline.tv.data.BulkPrepareResponse
import cz.stremiooffline.tv.data.BulkRemoteOriginDto
import cz.stremiooffline.tv.data.BrowseItem
import cz.stremiooffline.tv.data.BrowseResult
import cz.stremiooffline.tv.data.CatalogDto
import cz.stremiooffline.tv.data.CatalogSearchPollDto
import cz.stremiooffline.tv.data.CatalogSearchSnapshotDto
import cz.stremiooffline.tv.data.CatalogSearchStartDto
import cz.stremiooffline.tv.data.CatalogSearchStartResultDto
import cz.stremiooffline.tv.data.ClientLogBundleDto
import cz.stremiooffline.tv.data.ClientCapabilitiesDto
import cz.stremiooffline.tv.data.CopyDto
import cz.stremiooffline.tv.data.DownloadResult
import cz.stremiooffline.tv.data.DownloadSelectionDto
import cz.stremiooffline.tv.data.DownloadTargetDto
import cz.stremiooffline.tv.data.DownloadsResponseDto
import cz.stremiooffline.tv.data.FavoriteFilter
import cz.stremiooffline.tv.data.FavoriteToggleDto
import cz.stremiooffline.tv.data.FavoritesPage
import cz.stremiooffline.tv.data.FilmSeriesResponseDto
import cz.stremiooffline.tv.data.FollowDto
import cz.stremiooffline.tv.data.HomeResponseDto
import cz.stremiooffline.tv.data.HomeLayoutDto
import cz.stremiooffline.tv.data.HomeLayoutResponseDto
import cz.stremiooffline.tv.data.IntroSegmentsDto
import cz.stremiooffline.tv.data.InspectionDto
import cz.stremiooffline.tv.data.GlobalSearchMemberPageDto
import cz.stremiooffline.tv.data.GlobalSearchPollDto
import cz.stremiooffline.tv.data.GlobalSearchSnapshotDto
import cz.stremiooffline.tv.data.GlobalSearchStartDto
import cz.stremiooffline.tv.data.GlobalSearchStartResultDto
import cz.stremiooffline.tv.data.LanguageDto
import cz.stremiooffline.tv.data.LibraryDto
import cz.stremiooffline.tv.data.LibraryTitleDto
import cz.stremiooffline.tv.data.ListItemView
import cz.stremiooffline.tv.data.ListResponse
import cz.stremiooffline.tv.data.ListSummary
import cz.stremiooffline.tv.data.ListsResponse
import cz.stremiooffline.tv.data.MarkWatchedDto
import cz.stremiooffline.tv.data.MediaDto
import cz.stremiooffline.tv.data.MetaDto
import cz.stremiooffline.tv.data.NextFileDto
import cz.stremiooffline.tv.data.NetworkPlace
import cz.stremiooffline.tv.data.PersonFilmographyDto
import cz.stremiooffline.tv.data.PersonSearchDto
import cz.stremiooffline.tv.data.PersonTitleResolutionDto
import cz.stremiooffline.tv.data.PlaybackDescriptorDto
import cz.stremiooffline.tv.data.ProgressDto
import cz.stremiooffline.tv.data.ProgressEntryDto
import cz.stremiooffline.tv.data.ProfileApi
import cz.stremiooffline.tv.data.ProfilesDto
import cz.stremiooffline.tv.data.ResumeFilter
import cz.stremiooffline.tv.data.ResumePage
import cz.stremiooffline.tv.data.RecentSearchDto
import cz.stremiooffline.tv.data.RemoteItemContext
import cz.stremiooffline.tv.data.RemoteItemDto
import cz.stremiooffline.tv.data.RemoteItemDetailDto
import cz.stremiooffline.tv.data.RemoteItemStateDto
import cz.stremiooffline.tv.data.RemoteItemStatePatch
import cz.stremiooffline.tv.data.RemoteItemsPageDto
import cz.stremiooffline.tv.data.RemoteLibraryDto
import cz.stremiooffline.tv.data.RemotePersonalPage
import cz.stremiooffline.tv.data.PlayingTracks
import cz.stremiooffline.tv.data.RemotePlaybackReport
import cz.stremiooffline.tv.data.RemotePreviewDto
import cz.stremiooffline.tv.data.SearchStateDto
import cz.stremiooffline.tv.data.SearchResultDto
import cz.stremiooffline.tv.data.SearchScope
import cz.stremiooffline.tv.data.SearchableCatalogDto
import cz.stremiooffline.tv.data.SeasonRatingsDto
import cz.stremiooffline.tv.data.SettingsResponse
import cz.stremiooffline.tv.data.SubtitleStyleDto
import cz.stremiooffline.tv.data.SubtitleSyncDto
import cz.stremiooffline.tv.data.ShuffleNextDto
import cz.stremiooffline.tv.data.ShuffleStartDto
import cz.stremiooffline.tv.data.SidecarFetch
import cz.stremiooffline.tv.data.SidecarSeekDto
import cz.stremiooffline.tv.data.SourceDto
import cz.stremiooffline.tv.data.SourceProfileDto
import cz.stremiooffline.tv.data.StreamDto
import cz.stremiooffline.tv.data.TitleStatusDto
import cz.stremiooffline.tv.data.ForgetOutcome
import cz.stremiooffline.tv.data.SwitchOutcome
import cz.stremiooffline.tv.data.StreamSourceDto
import cz.stremiooffline.tv.data.TitleExtrasDto
import cz.stremiooffline.tv.data.TrackChange
import cz.stremiooffline.tv.data.TrackerOverviewDto
import cz.stremiooffline.tv.data.TvApi
import cz.stremiooffline.tv.data.bulkDownloadBody
import cz.stremiooffline.tv.data.WatchlistEntryDto
import cz.stremiooffline.tv.data.WatchlistToggleDto
import cz.stremiooffline.tv.data.WatchedEpisodeDto
import cz.stremiooffline.tv.data.WatchedTitleDto
import cz.stremiooffline.tv.data.ApiError
import cz.stremiooffline.tv.data.ApiFailure
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import okhttp3.OkHttpClient

/** A `TvApi` that answers from memory, so a screen can be tested without a server. */
open class FakeTvApi : TvApi, ProfileApi {
  var profilesValue: ProfilesDto = ProfilesDto()
  var profilesFailure: Throwable? = null
  val switchProfileCalls: MutableList<Triple<String, String?, String?>> = mutableListOf()
  var switchProfileOutcome: SwitchOutcome = SwitchOutcome.Switched("demo", "en")
  val forgetProfileCalls: MutableList<Triple<String, String?, String?>> = mutableListOf()
  var forgetProfileOutcome: ForgetOutcome = ForgetOutcome.Forgotten

  override suspend fun profiles(): ProfilesDto =
    profilesFailure?.let { throw it } ?: profilesValue

  override suspend fun switchProfile(id: String, pin: String?, password: String?): SwitchOutcome {
    switchProfileCalls += Triple(id, pin, password)
    return switchProfileOutcome
  }

  override suspend fun forgetProfile(id: String, pin: String?, password: String?): ForgetOutcome {
    forgetProfileCalls += Triple(id, pin, password)
    return forgetProfileOutcome
  }

  var pages: MutableMap<String?, BrowseResult> = mutableMapOf()
  var progressValues: MutableMap<String, ProgressDto> = mutableMapOf()
  var progressFailure: ApiError? = null
  /** When set, `progress()` answers with what was stored when it was asked, once this completes. */
  var progressGate: CompletableDeferred<Unit>? = null
  var watchedAnswers: MutableMap<String, WatchedTitleDto> = mutableMapOf()
  val watchedTitleCalls: MutableList<Pair<String, String>> = mutableListOf()
  val markWatchedCalls: MutableList<MarkWatchedDto> = mutableListOf()
  var watchedTitleFailure: ApiError? = null
  var markWatchedFailure: ApiError? = null
  /** When set, a mark waits on it, so a test can close the screen that asked while it is in flight. */
  var markWatchedGate: kotlinx.coroutines.CompletableDeferred<Unit>? = null
  var browseCalls: MutableList<Pair<String?, Int>> = mutableListOf()
  /** Every browse call with the whole query it carried, so a test can name what was asked. */
  val browseRequests: MutableList<BrowseRequest> = mutableListOf()
  /** Answers for a narrowed level, keyed by `path|query`; a query with no answer is empty. */
  var browseQueries: MutableMap<String, BrowseResult> = mutableMapOf()
  var failBrowse = false
  var favoritesValue: FavoritesPage = FavoritesPage(emptyList(), 0, false)
  var favoritesRequests: MutableList<FavoriteFilter> = mutableListOf()
  var failFavorites = false
  var listSummaries: MutableList<ListSummary> = mutableListOf()
  var listItems: MutableMap<String, MutableList<ListItemView>> = mutableMapOf()
  var listsAvailable = true
  var listsCalls = 0
  val listRequests: MutableList<Triple<String, Int, Int>> = mutableListOf()
  val pinListRequests: MutableList<Pair<String, Boolean>> = mutableListOf()
  val listsContainingRequests: MutableList<Pair<String, String>> = mutableListOf()
  val addToListRequests: MutableList<Pair<String, ListItemView>> = mutableListOf()
  val removeFromListRequests: MutableList<Triple<String, String, String>> = mutableListOf()
  var listsFailure: ApiError? = null
  var listFailure: ApiError? = null
  var pinListFailure: ApiError? = null
  var pinListGate: CompletableDeferred<Unit>? = null
  var listsContainingFailure: ApiError? = null
  var addToListFailure: ApiError? = null
  var addToListGate: CompletableDeferred<Unit>? = null
  var removeFromListFailure: ApiError? = null
  var titleStatusValue: TitleStatusDto = TitleStatusDto()
  val titleStatusAnswers: ArrayDeque<TitleStatusDto> = ArrayDeque()
  val titleStatusRequests: MutableList<Pair<String, String>> = mutableListOf()
  val setTitleStatusRequests: MutableList<TitleStatusPut> = mutableListOf()
  var titleStatusFailure: ApiError? = null
  var titleStatusGate: CompletableDeferred<Unit>? = null
  var setTitleStatusFailure: ApiError? = null
  var setTitleStatusGate: CompletableDeferred<Unit>? = null
  var resumeValue: ResumePage = ResumePage(emptyList(), 0, false)
  /** Per-skip answers; a skip not listed falls back to [resumeValue], so a test can page. */
  var resumePages: MutableMap<Int, ResumePage> = mutableMapOf()
  var resumeRequests: MutableList<ResumeFilter> = mutableListOf()
  var resumeSkips: MutableList<Int> = mutableListOf()
  var failResume = false
  /** Every `forgetProgress()` call in order, so a test can name its keys and flag. */
  var forgetCalls: MutableList<Pair<List<String>, Boolean>> = mutableListOf()
  var forgetFailure: ApiFailure? = null
  var forgetGate: CompletableDeferred<Unit>? = null
  var libraryFavoriteCalls: MutableList<Pair<String, Boolean>> = mutableListOf()
  var favoriteFailure: ApiFailure? = null
  var favoriteGate: CompletableDeferred<Unit>? = null
  var favoriteAnswer: ((Boolean) -> Boolean)? = null

  var catalogsValue: List<CatalogDto> = emptyList()
  var catalogsCalls = 0
  var librariesValue: List<LibraryDto> = emptyList()
  var librariesFailure: ApiFailure? = null
  /** Held open until the test releases it, so a destination read can land after a move. */
  var librariesGate: CompletableDeferred<Unit>? = null
  var librariesCalls = 0
  var catalogPages: MutableMap<String, List<List<MetaDto>>> = mutableMapOf()
  var catalogRequests: MutableList<CatalogRequest> = mutableListOf()
  var catalogPageRequests: MutableList<CatalogPageRequest> = mutableListOf()
  var catalogExtraPages: MutableMap<String, List<List<MetaDto>>> = mutableMapOf()
  /** Holds every `catalogPage()` call, after it is recorded, until the test completes it. */
  var catalogPageGate: CompletableDeferred<Unit>? = null
  var failCatalogs = false
  var failCatalog = false
  var metaValues: MutableMap<String, MetaDto> = mutableMapOf()
  var metaRequests: MutableList<Triple<String, String, String?>> = mutableListOf()
  /** A gate keyed by `type:id` holds a `meta()` call until the test releases it. */
  var metaGates: MutableMap<String, CompletableDeferred<Unit>> = mutableMapOf()
  var streamsValues: MutableMap<String, List<StreamDto>> = mutableMapOf()
  /** Per-addon answers keyed by `type:id|addonKey`; takes precedence over [streamsValues]. */
  var addonStreams: MutableMap<String, List<StreamDto>> = mutableMapOf()
  var streamSourcesValues: MutableMap<String, List<StreamSourceDto>> = mutableMapOf()
  var streamSourcesRequests: MutableList<String> = mutableListOf()
  var titleExtrasValue: TitleExtrasDto = TitleExtrasDto()
  var titleExtrasFailure: ApiError? = null
  val titleExtrasRequests: MutableList<Triple<String, String, String?>> = mutableListOf()
  var seasonRatingsValues: MutableMap<String, SeasonRatingsDto> = mutableMapOf()
  var seasonRatingsGates: MutableMap<String, CompletableDeferred<Unit>> = mutableMapOf()
  var seasonRatingsFailure: ApiError? = null
  val seasonRatingsRequests: MutableList<Pair<String, Int>> = mutableListOf()
  var filmSeriesValue: FilmSeriesResponseDto = FilmSeriesResponseDto()
  var filmSeriesFailure: ApiError? = null
  var filmSeriesAnswer: (String, String, String?) -> FilmSeriesResponseDto = { _, _, _ -> filmSeriesValue }
  var filmSeriesGates: MutableMap<String, CompletableDeferred<Unit>> = mutableMapOf()
  val filmSeriesRequests: MutableList<Triple<String, String, String?>> = mutableListOf()
  var personValue: PersonFilmographyDto = PersonFilmographyDto()
  var personFailure: ApiError? = null
  val personRequests: MutableList<Pair<Long, String?>> = mutableListOf()
  var personTitleValue: PersonTitleResolutionDto = PersonTitleResolutionDto(id = "")
  var personTitleFailure: ApiError? = null
  val personTitleRequests: MutableList<Pair<String, Long>> = mutableListOf()
  var streamsRequests: MutableList<String> = mutableListOf()
  /** Each `streams()` request that has finished answering, in completion order. */
  var streamsCompleted: MutableList<String> = mutableListOf()
  /** How many `streams()` calls are out right now, and the most that ever were: a test watches the
   *  cap on how many addons one panel asks at a time. */
  var streamsInFlight = 0
  var streamsPeakInFlight = 0
  /** A gate keyed by `type:id` blocks a `streams()` call like a slow server would. Releasing it
   *  resumes the caller through the test clock, not a real thread. */
  var streamsGates: MutableMap<String, CompletableDeferred<Unit>> = mutableMapOf()
  var streamFailures: MutableMap<String, ApiFailure> = mutableMapOf()
  var streamSourcesFailures: MutableMap<String, ApiFailure> = mutableMapOf()
  var inspectValues: MutableMap<String, InspectionDto> = mutableMapOf()
  var inspectFailure: ApiFailure? = null
  var inspectGate: CompletableDeferred<Unit>? = null
  val inspectCalls: MutableList<String> = mutableListOf()
  var localStreamsResult: List<StreamDto> = emptyList()
  /** Per-request answers keyed by `type:id`; takes precedence over [localStreamsResult]. */
  var localStreamsValues: MutableMap<String, List<StreamDto>> = mutableMapOf()
  /** Held open until the test releases it, so a local answer can arrive after all addons did. */
  var localStreamsGate: CompletableDeferred<Unit>? = null
  var localStreamsError: ApiError? = null
  val localStreamsRequests: MutableList<String> = mutableListOf()
  var addonsValue: List<AddonDto> = emptyList()
  var addonsCalls = 0
  /** When set, the next `addons()` calls refuse until it is cleared, as a server would. */
  var addonsFailure: ApiFailure? = null
  var settingsValue: SettingsResponse = SettingsResponse()
  var settingsCalls = 0
  var announceDeviceNameCalls = 0
  /** The account's own settings read (`GET /api/settings`); a patch failure is its own field. */
  var settingsReadFailure: ApiFailure? = null
  /** Held open until the test releases it, so a settings answer can land late. */
  var settingsReadGate: CompletableDeferred<Unit>? = null
  /** Each `updateSettings()` call in order, so a test can assert one personal field per body. */
  var settingsPatches: MutableList<Pair<String, String>> = mutableListOf()
  var settingFlagPatches: MutableList<Pair<String, Boolean>> = mutableListOf()
  /** When set, every `updateSettings()` throws it instead of answering. */
  var settingsFailure: ApiFailure? = null

  override suspend fun announceDeviceName() {
    announceDeviceNameCalls++
  }
  /** Keyed by the 0-based `updateSettings()` call: that one call waits for its gate, then fails. */
  val settingsPatchGates: MutableMap<Int, CompletableDeferred<Unit>> = mutableMapOf()
  val settingsPatchFailuresAt: MutableMap<Int, ApiFailure> = mutableMapOf()
  /** Held open until the test releases it, so the Settings screen's first read can land late. */
  var languagesGate: CompletableDeferred<Unit>? = null
  var sourceProfilesValue: List<SourceProfileDto> = emptyList()
  var sourceProfilesFailure: ApiFailure? = null
  var sourceProfilesCalls = 0
  var languagesValue: List<LanguageDto> = listOf(
    LanguageDto("cs", "Čeština"),
    LanguageDto("en", "Angličtina"),
    LanguageDto("de", "Němčina"),
  )
  var avatarPresetsValue: List<String> = listOf("fox", "cat-face")
  var avatarPresetsFailure: ApiFailure? = null
  var avatarPresetCalls = 0
  var avatarValues: MutableList<String?> = mutableListOf()
  var avatarFailure: ApiFailure? = null
  var avatarAnswer: (String?) -> AvatarDto? = { preset ->
    preset?.let { AvatarDto(kind = "preset", id = it) }
  }
  var serverVersionValue: String = "0.5.36"
  /** The server answers nothing a title is read with. */
  var serverAway = false
  /** The title's own reads time out although the server is up. */
  var titleReadsTimeOut = false
  var metaAway = false
  var streamsAway = false
  var networkValue: Boolean = false
  var networkFailure: ApiError? = null
  var networkCalls = 0
  override var serverAddress: String = "http://server:8090"
  var progressEntries: List<ProgressEntryDto> = emptyList()
  var progressListCalls = 0
  var progressListGate: CompletableDeferred<Unit>? = null
  var watchlistValue: MutableList<WatchlistEntryDto> = mutableListOf()
  var watchlistCalls = 0
  var favoriteCalls: MutableList<Triple<String, String, Boolean>> = mutableListOf()
  /** The addon each `setWatchlist` call named, in order. */
  var favoriteAddonKeys: MutableList<String?> = mutableListOf()
  var watchlistGate: CompletableDeferred<Unit>? = null
  var watchlistFailure: ApiFailure? = null
  var watchlistAnswer: ((Boolean) -> Boolean)? = null
  var followByMetaValue: FollowDto? = null
  var followByMetaFailure: ApiError? = null
  var followByMetaGate: CompletableDeferred<Unit>? = null
  val followByMetaRequests: MutableList<Pair<String, String>> = mutableListOf()
  val followRequests: MutableList<FollowCreateRequest> = mutableListOf()
  var followFailure: ApiError? = null
  var followAnswer: (FollowCreateRequest) -> FollowDto = { request ->
    FollowDto(id = "follow_1", type = request.type, metaId = request.id, name = request.name)
  }
  val updateFollowRequests: MutableList<Pair<String, JsonObject>> = mutableListOf()
  var updateFollowFailure: ApiError? = null
  var updateFollowAnswer: (String, JsonObject) -> FollowDto = { id, _ ->
    followByMetaValue?.copy(id = id) ?: FollowDto(id = id, type = "series", enabled = true)
  }
  val unfollowRequests: MutableList<String> = mutableListOf()
  val followPreviewRequests: MutableList<List<Any?>> = mutableListOf()
  var followPreviewAnswer: (String, String, Int?, Int?, Int?) -> Int = { _, _, _, _, _ -> 0 }
  var unfollowFailure: ApiError? = null
  var downloads: MutableList<Pair<String?, MediaDto>> = mutableListOf()
  /** The source id each `download()` was called with, so a test can name the queued source. */
  var queuedSourceIds: MutableList<String> = mutableListOf()
  /** Every `download()` the screen asked for, counted as it arrives, in flight or not. */
  var downloadCalls = 0
  /** When set, `download()` waits for it before answering: a queue request that stays in flight. */
  var downloadGate: CompletableDeferred<Unit>? = null
  var downloadResult: DownloadResult = DownloadResult(status = "queued")
  var downloadFailure: ApiFailure? = null
  var downloadFailureMessage: String? = null
  var searchPages: MutableMap<String, SearchResultDto> = mutableMapOf()
  var searchRequests: MutableList<SearchRequest> = mutableListOf()
  var failSearch = false
  var catalogStartHandler: suspend (CatalogSearchStartDto) -> CatalogSearchStartResultDto = { request ->
    CatalogSearchStartResultDto(
      id = "cs_${request.generation}",
      snapshot = CatalogSearchSnapshotDto(revision = 1, state = "complete"),
    )
  }
  var catalogPollHandler: suspend (String, Int) -> CatalogSearchPollDto = { _, revision ->
    CatalogSearchPollDto(changed = false, revision = revision)
  }
  var catalogPageHandler: suspend (String) -> Int = { 2 }
  var catalogDeleteHandler: suspend (String) -> Unit = {}
  val catalogStartCalls: MutableList<CatalogSearchStartDto> = mutableListOf()
  val catalogPollCalls: MutableList<Pair<String, Int>> = mutableListOf()
  val catalogPageCalls: MutableList<String> = mutableListOf()
  val catalogDeletedIds: MutableList<String> = mutableListOf()
  var searchableValue: List<SearchableCatalogDto> = emptyList()
  var searchableCalls = 0
  var searchableGate: CompletableDeferred<Unit>? = null
  var searchStateValue: SearchStateDto = SearchStateDto()
  var searchStateCalls = 0
  var searchStateFailure: ApiFailure? = null
  /** Every `recordSearch()` the code called, in order, whether or not saving was on. */
  val recordedSearches: MutableList<String> = mutableListOf()
  val forgottenSearches: MutableList<String> = mutableListOf()
  var clearHistoryCalls = 0

  var globalSearchEnabled = false
  var globalSearchEnabledCalls = 0
  var peopleSearchHandler: suspend (String, String?) -> PersonSearchDto = { _, _ -> PersonSearchDto() }
  var globalStartHandler: suspend (GlobalSearchStartDto) -> GlobalSearchStartResultDto = { request ->
    GlobalSearchStartResultDto(
      id = "gs_${request.generation}",
      snapshot = GlobalSearchSnapshotDto(revision = 1, state = "complete"),
    )
  }
  var globalPollHandler: suspend (String, Int) -> GlobalSearchPollDto = { _, revision ->
    GlobalSearchPollDto(changed = false, revision = revision)
  }
  var globalPageHandler: suspend (String) -> Unit = {}
  var globalRetryHandler: suspend (String, String) -> Unit = { _, _ -> }
  var globalMembersHandler: suspend (String, String, Int) -> GlobalSearchMemberPageDto = { _, _, _ ->
    GlobalSearchMemberPageDto()
  }
  var globalDeleteHandler: suspend (String) -> Unit = {}
  val peopleSearchCalls: MutableList<Pair<String, String?>> = mutableListOf()
  val globalStartCalls: MutableList<GlobalSearchStartDto> = mutableListOf()
  val globalPollCalls: MutableList<Pair<String, Int>> = mutableListOf()
  val globalPageCalls: MutableList<String> = mutableListOf()
  val globalRetryCalls: MutableList<Pair<String, String>> = mutableListOf()
  val globalMembersCalls: MutableList<Triple<String, String, Int>> = mutableListOf()
  val globalDeletedIds: MutableList<String> = mutableListOf()

  var homeHandler: (List<String>) -> HomeResponseDto = { HomeResponseDto() }
  var homeRequests: MutableList<List<String>> = mutableListOf()
  var homeGates: MutableMap<List<String>, CompletableDeferred<Unit>> = mutableMapOf()
  var failHome = false
  var homeFailure: ApiFailure? = null
  var homeLayoutValue: HomeLayoutResponseDto = HomeLayoutResponseDto()
  var homeLayoutFailure: ApiFailure? = null
  var homeLayoutFailureMessage: String? = null
  var homeLayoutRequests = 0
  /** Each `updateHomeLayout()` call in order; `null` is the reset that clears the setting. */
  var homeLayoutPatches: MutableList<HomeLayoutDto?> = mutableListOf()
  /** When set, `updateHomeLayout()` holds the PATCH like a slow server would. */
  var homeLayoutPatchGate: CompletableDeferred<Unit>? = null
  var homeLayoutPatchFailure: ApiFailure? = null
  var homeLayoutPatchMessage: String? = null
  var downloadsValue: DownloadsResponseDto = DownloadsResponseDto()
  var downloadsRequests = 0
  var activeDownloadsRequests = 0

  var remoteLibrariesValue: List<RemoteLibraryDto>? = emptyList()
  var remoteLibrariesFailure: ApiFailure? = null
  var remoteLibrariesCalls = 0
  /** Held open until the test releases it, so the discovery deadline can be watched. */
  var remoteLibrariesGate: CompletableDeferred<Unit>? = null
  /** One page per `libraryId|cursor` (`libraryId|` is the first, uncursored page). */
  var remoteItemsPages: MutableMap<String, RemoteItemsPageDto> = mutableMapOf()
  val remoteItemsRequests: MutableList<Pair<String, String?>> = mutableListOf()
  var remoteItemsFailure: ApiError? = null
  /** One page per `itemId|cursor`. */
  var remoteEpisodesPages: MutableMap<String, RemoteItemsPageDto> = mutableMapOf()
  val remoteEpisodesRequests: MutableList<Triple<String, String, String?>> = mutableListOf()
  /** Dedicated browse answers keyed by `libraryId|parentId|cursor`; a miss falls back below. */
  var remoteBrowsePages: MutableMap<String, RemoteItemsPageDto> = mutableMapOf()
  /** Every browse call, with the full query it carried, so a test can name the request. */
  val remoteBrowseRequests: MutableList<RemoteBrowseRequest> = mutableListOf()
  var remoteBrowseFailure: ApiError? = null
  val remoteBrowseGates: MutableMap<String, CompletableDeferred<Unit>> = mutableMapOf()
  /** The posters every preview answers with; a test may gate or fail the call. */
  var remotePreviewValue: List<String> = emptyList()
  var remotePreviewMosaicValue: String? = null
  val remotePreviewRequests: MutableList<Pair<String, String?>> = mutableListOf()
  val remotePreviewChildrenRequests: MutableList<Boolean> = mutableListOf()
  var remotePreviewFailure: ApiError? = null
  /** Held open until the test releases it, so preview concurrency can be watched. */
  var remotePreviewGate: CompletableDeferred<Unit>? = null
  var remoteSourcesValue: List<StreamDto> = emptyList()
  var remoteSourcesFailure: ApiError? = null
  val remoteSourcesRequests: MutableList<Pair<String, String>> = mutableListOf()
  var remotePersonalValue: RemotePersonalPage = RemotePersonalPage(emptyList(), 0, false)
  val remotePersonalRequests: MutableList<Triple<String, Int, Int>> = mutableListOf()
  var remoteStateValue: RemoteItemStateDto = RemoteItemStateDto()
  var remoteStateFailure: ApiError? = null
  var remoteItemValues: MutableMap<String, RemoteItemDetailDto> = mutableMapOf()
  var remoteItemFailure: ApiError? = null
  var remoteItemGates: MutableMap<String, CompletableDeferred<Unit>> = mutableMapOf()
  val remoteItemRequests: MutableList<Pair<String, String>> = mutableListOf()
  /** One answer per `libraryId|type|id`; a key in [remoteMatchFailures] refuses instead. */
  val remoteMatchValues: MutableMap<String, List<StreamDto>> = mutableMapOf()
  val remoteMatchFailures: MutableSet<String> = mutableSetOf()
  val remoteMatchRequests: MutableList<String> = mutableListOf()
  /** The name hint each request carried, in the same order as [remoteMatchRequests]. */
  val remoteMatchHints: MutableList<String?> = mutableListOf()
  /** A gate keyed by `libraryId|type|catalogId` holds one match like a slow provider would. */
  var remoteMatchGates: MutableMap<String, CompletableDeferred<Unit>> = mutableMapOf()
  /** How many matches are out right now, and the most that ever were. */
  var remoteMatchesInFlight = 0
  var remoteMatchesPeakInFlight = 0

  var clientLogLines: MutableList<Triple<String, String, Map<String, String>?>> = mutableListOf()
  var bundles: MutableList<ClientLogBundleDto> = mutableListOf()
  var bundleResultId: String = "b1"
  var bundleFailure: ApiFailure? = null
  var bundleFailureMessage: String? = null

  override val http: OkHttpClient = OkHttpClient()

  override fun url(path: String): String = "http://server$path"

  override suspend fun browse(path: String?, limit: Int, skip: Int, query: String): BrowseResult {
    browseCalls += path to skip
    browseRequests += BrowseRequest(path, limit, skip, query)
    if (failBrowse) throw ApiError(ApiFailure.Generic)
    if (query.isNotEmpty()) {
      return browseQueries["${path.orEmpty()}|$query"] ?: BrowseResult(path.orEmpty(), emptyList(), 0, false)
    }
    return pages[path] ?: BrowseResult(path.orEmpty(), emptyList(), 0, false)
  }

  override suspend fun favorites(filter: FavoriteFilter, limit: Int, skip: Int): FavoritesPage {
    favoritesRequests += filter
    if (failFavorites) throw ApiError(ApiFailure.Generic)
    return favoritesValue
  }

  override suspend fun lists(): ListsResponse {
    listsCalls += 1
    listsFailure?.let { throw it }
    return ListsResponse(listSummaries.toList(), listsAvailable)
  }

  override suspend fun list(id: String, offset: Int, limit: Int): ListResponse {
    listRequests += Triple(id, offset, limit)
    listFailure?.let { throw it }
    val summary = listSummaries.firstOrNull { it.id == id } ?: throw ApiError(ApiFailure.NotFound)
    val items = listItems[id].orEmpty()
    return ListResponse(summary, items.drop(offset).take(limit), items.size)
  }

  override suspend fun pinList(id: String, pinned: Boolean): ListSummary {
    pinListRequests += id to pinned
    pinListGate?.await()
    pinListFailure?.let { throw it }
    val index = listSummaries.indexOfFirst { it.id == id }
    if (index < 0) throw ApiError(ApiFailure.NotFound)
    listSummaries[index] = listSummaries[index].copy(pinned = pinned)
    return listSummaries[index]
  }

  override suspend fun listsContaining(type: String, id: String): List<String> {
    listsContainingRequests += type to id
    listsContainingFailure?.let { throw it }
    return listSummaries
      .filter { summary -> listItems[summary.id].orEmpty().any { it.type == type && it.id == id } }
      .map { it.id }
  }

  override suspend fun titleStatus(type: String, id: String): TitleStatusDto {
    titleStatusRequests += type to id
    val next = titleStatusAnswers.removeFirstOrNull() ?: titleStatusValue
    titleStatusGate?.await()
    titleStatusFailure?.let { throw it }
    return next
  }

  override suspend fun setTitleStatus(
    type: String,
    id: String,
    status: String?,
    name: String?,
  ): TitleStatusDto {
    setTitleStatusRequests += TitleStatusPut(type, id, status, name)
    setTitleStatusGate?.await()
    setTitleStatusFailure?.let { throw it }
    return titleStatusValue.copy(enabled = true, status = status, explicit = status != null).also {
      titleStatusValue = it
    }
  }

  override suspend fun addToList(id: String, item: ListItemView): ListItemView {
    addToListRequests += id to item
    addToListGate?.await()
    addToListFailure?.let { throw it }
    val items = listItems.getOrPut(id) { mutableListOf() }
    val indexed = items.indexOfFirst { it.type == item.type && it.id == item.id }
    val stored = item.copy(addedAt = item.addedAt.ifBlank { "now" })
    if (indexed >= 0) items[indexed] = stored else items += stored
    updateListCount(id, items)
    return stored
  }

  override suspend fun removeFromList(id: String, type: String, titleId: String) {
    removeFromListRequests += Triple(id, type, titleId)
    removeFromListFailure?.let { throw it }
    val items = listItems.getOrPut(id) { mutableListOf() }
    items.removeAll { it.type == type && it.id == titleId }
    updateListCount(id, items)
  }

  private fun updateListCount(id: String, items: List<ListItemView>) {
    val index = listSummaries.indexOfFirst { it.id == id }
    if (index < 0) return
    listSummaries[index] = listSummaries[index].copy(
      count = items.size,
      posters = items.mapNotNull { it.poster }.take(4),
    )
  }

  override suspend fun resume(filter: ResumeFilter, limit: Int, skip: Int): ResumePage {
    resumeRequests += filter
    resumeSkips += skip
    if (failResume) throw ApiError(ApiFailure.Generic)
    return resumePages[skip] ?: resumeValue
  }

  override suspend fun forgetProgress(keys: List<String>, unwatched: Boolean) {
    forgetCalls += keys to unwatched
    forgetGate?.await()
    forgetFailure?.let { throw ApiError(it) }
    keys.forEach { progressValues.remove(it) }
    progressEntries = progressEntries.filterNot { it.key in keys }
  }

  override suspend fun setFavorite(path: String, favorite: Boolean): FavoriteToggleDto {
    libraryFavoriteCalls += path to favorite
    favoriteGate?.await()
    favoriteFailure?.let { throw ApiError(it) }
    return FavoriteToggleDto(path, favoriteAnswer?.invoke(favorite) ?: favorite)
  }

  override suspend fun librarySource(path: String): SourceDto = SourceDto(sourceId = "src:$path")

  /** The title each library path is bound to; a path not listed here is unbound. */
  var libraryTitleValues: MutableMap<String, LibraryTitleDto> = mutableMapOf()
  val libraryTitleRequests: MutableList<String> = mutableListOf()
  var libraryTitleFailure: ApiError? = null
  /** Held open until the test releases it, so a play can be watched while the lookup is out. */
  var libraryTitleGate: CompletableDeferred<Unit>? = null

  override suspend fun libraryTitle(path: String): LibraryTitleDto? {
    libraryTitleRequests += path
    libraryTitleGate?.let { withContext(currentCoroutineContext()) { it.await() } }
    libraryTitleFailure?.let { throw it }
    return libraryTitleValues[path]
  }

  val progressRequests: MutableList<String> = mutableListOf()

  override suspend fun progress(key: String): ProgressDto? {
    progressRequests += key
    progressFailure?.let { throw it }
    val answer = progressValues[key]
    progressGate?.await()
    return answer
  }

  override suspend fun watchedTitle(type: String, id: String): WatchedTitleDto {
    watchedTitleCalls += type to id
    watchedTitleFailure?.let { throw it }
    return watchedAnswers["$type:$id"] ?: WatchedTitleDto()
  }

  override suspend fun markWatched(request: MarkWatchedDto): WatchedTitleDto {
    markWatchedCalls += request
    markWatchedGate?.await()
    markWatchedFailure?.let { throw it }
    val key = "${request.type}:${request.id}"
    val current = watchedAnswers[key] ?: WatchedTitleDto()
    val next = when {
      !current.enabled -> current
      request.type == "movie" -> current.copy(watched = request.watched)
      request.scope == "title" -> current.copy(episodes = current.episodes.map { it.copy(watched = request.watched) })
      request.scope == "episode" -> {
        current.copy(episodes = current.episodes.upsertWatched(request.season, request.episode, request.watched))
      }
      request.scope == "season" -> {
        current.copy(
          episodes = current.episodes.map {
            if (it.season == request.season) it.copy(watched = request.watched, source = "row") else it
          },
        )
      }
      request.scope == "upTo" -> {
        val season = request.season
        val episode = request.episode
        current.copy(
          episodes = current.episodes.map {
            val covered = season != null && episode != null && it.season != 0 &&
              (it.season < season || (it.season == season && it.episode <= episode))
            if (covered) it.copy(watched = request.watched, source = "row") else it
          },
        )
      }
      else -> current
    }
    watchedAnswers[key] = next
    return next
  }

  override suspend fun catalogs(): List<CatalogDto> {
    catalogsCalls += 1
    if (failCatalogs) throw ApiError(ApiFailure.Generic)
    return catalogsValue
  }

  override suspend fun libraries(): List<LibraryDto> {
    librariesCalls += 1
    librariesGate?.await()
    librariesFailure?.let { throw ApiError(it) }
    return librariesValue
  }

  override suspend fun catalog(addonKey: String, type: String, id: String, skip: Int, genre: String?): List<MetaDto> {
    catalogRequests += CatalogRequest(addonKey, type, id, skip, genre)
    if (failCatalog) throw ApiError(ApiFailure.Generic)
    val pages = catalogPages[addonKey].orEmpty()
    var offset = 0
    for (page in pages) {
      if (offset == skip) return page
      offset += page.size
    }
    return emptyList()
  }

  override suspend fun catalogPage(
    addonKey: String,
    type: String,
    id: String,
    extra: Map<String, String>,
    skip: Int,
  ): List<MetaDto> {
    catalogPageRequests += CatalogPageRequest(addonKey, type, id, extra, skip)
    catalogPageGate?.await()
    if (failCatalog) throw ApiError(ApiFailure.Generic)
    val key = catalogPageKey(addonKey, type, id, extra)
    val pages = catalogExtraPages[key] ?: catalogPages[addonKey].orEmpty()
    var offset = 0
    for (page in pages) {
      if (offset == skip) return page
      offset += page.size
    }
    return emptyList()
  }

  override suspend fun searchable(): List<SearchableCatalogDto> {
    searchableCalls += 1
    searchableGate?.await()
    return searchableValue
  }

  override suspend fun searchEverywhereEnabled(): Boolean {
    globalSearchEnabledCalls += 1
    return globalSearchEnabled
  }

  override suspend fun searchPeople(query: String, language: String?): PersonSearchDto {
    peopleSearchCalls += query to language
    return peopleSearchHandler(query, language)
  }

  override suspend fun startGlobalSearch(body: GlobalSearchStartDto): GlobalSearchStartResultDto {
    globalStartCalls += body
    return globalStartHandler(body)
  }

  override suspend fun pollGlobalSearch(id: String, revision: Int): GlobalSearchPollDto {
    globalPollCalls += id to revision
    return globalPollHandler(id, revision)
  }

  override suspend fun pageGlobalSearch(id: String) {
    globalPageCalls += id
    globalPageHandler(id)
  }

  override suspend fun retryGlobalSearchSource(id: String, sourceId: String) {
    globalRetryCalls += id to sourceId
    globalRetryHandler(id, sourceId)
  }

  override suspend fun globalSearchMembers(id: String, memberKey: String, from: Int): GlobalSearchMemberPageDto {
    globalMembersCalls += Triple(id, memberKey, from)
    return globalMembersHandler(id, memberKey, from)
  }

  override suspend fun deleteGlobalSearch(id: String) {
    globalDeletedIds += id
    globalDeleteHandler(id)
  }

  override suspend fun search(query: String, cursor: String?, scope: SearchScope): SearchResultDto {
    searchRequests += SearchRequest(query, cursor, scope)
    if (failSearch) throw ApiError(ApiFailure.Generic)
    return searchPages[cursor ?: ""] ?: SearchResultDto()
  }

  override suspend fun startCatalogSearch(body: CatalogSearchStartDto): CatalogSearchStartResultDto {
    catalogStartCalls += body
    return catalogStartHandler(body)
  }

  override suspend fun pollCatalogSearch(id: String, revision: Int): CatalogSearchPollDto {
    catalogPollCalls += id to revision
    return catalogPollHandler(id, revision)
  }

  override suspend fun pageCatalogSearch(id: String): Int {
    catalogPageCalls += id
    return catalogPageHandler(id)
  }

  override suspend fun deleteCatalogSearch(id: String) {
    catalogDeletedIds += id
    catalogDeleteHandler(id)
  }

  var searchStateGate: CompletableDeferred<Unit>? = null

  override suspend fun searchState(): SearchStateDto {
    searchStateCalls += 1
    searchStateFailure?.let { throw ApiError(it) }
    val answer = searchStateValue
    searchStateGate?.await()
    return answer
  }

  /** Mirrors the server: trims, dedupes, caps at twenty and ignores a query while saving is off. */
  override suspend fun recordSearch(query: String) {
    recordedSearches += query
    val trimmed = query.trim()
    if (!searchStateValue.saveHistory || trimmed.isEmpty()) return
    val recent = searchStateValue.recent.filterNot { it.query == trimmed }
    searchStateValue = searchStateValue.copy(recent = (listOf(RecentSearchDto(trimmed, usedAt = "now")) + recent).take(20))
  }

  override suspend fun forgetSearch(query: String): SearchStateDto {
    forgottenSearches += query
    searchStateValue = searchStateValue.copy(recent = searchStateValue.recent.filterNot { it.query == query })
    return searchStateValue
  }

  override suspend fun clearSearchHistory(): SearchStateDto {
    clearHistoryCalls += 1
    searchStateFailure?.let { throw ApiError(it) }
    searchStateValue = searchStateValue.copy(recent = emptyList())
    return searchStateValue
  }

  override suspend fun meta(type: String, id: String, language: String?): MetaDto {
    metaRequests += Triple(type, id, language)
    metaGates["$type:$id"]?.await()
    if (serverAway || titleReadsTimeOut || metaAway) throw ApiError(ApiFailure.Unreachable)
    return metaValues["$type:$id"] ?: throw ApiError(ApiFailure.NotFound)
  }

  override suspend fun titleExtras(type: String, id: String, language: String?): TitleExtrasDto {
    titleExtrasRequests += Triple(type, id, language)
    titleExtrasFailure?.let { throw it }
    return titleExtrasValue
  }

  override suspend fun seasonRatings(id: String, season: Int): SeasonRatingsDto {
    seasonRatingsRequests += id to season
    seasonRatingsGates["$id:$season"]?.await()
    seasonRatingsFailure?.let { throw it }
    return seasonRatingsValues["$id:$season"] ?: SeasonRatingsDto()
  }

  override suspend fun filmSeries(type: String, id: String, language: String?): FilmSeriesResponseDto {
    filmSeriesRequests += Triple(type, id, language)
    filmSeriesGates["$type:$id"]?.await()
    filmSeriesFailure?.let { throw it }
    return filmSeriesAnswer(type, id, language)
  }

  override suspend fun person(tmdbId: Long, language: String?): PersonFilmographyDto {
    personRequests += tmdbId to language
    personFailure?.let { throw it }
    return personValue
  }

  override suspend fun personTitle(type: String, tmdbId: Long): PersonTitleResolutionDto {
    personTitleRequests += type to tmdbId
    personTitleFailure?.let { throw it }
    return personTitleValue
  }

  override suspend fun streamSources(type: String, id: String): List<StreamSourceDto> {
    val key = "$type:$id"
    streamSourcesRequests += key
    if (serverAway || titleReadsTimeOut) throw ApiError(ApiFailure.Unreachable)
    streamSourcesFailures[key]?.let { throw ApiError(it) }
    return streamSourcesValues[key] ?: listOf(StreamSourceDto(key = "", name = ""))
  }

  override suspend fun streams(type: String, id: String, addon: String?): List<StreamDto> {
    val key = "$type:$id"
    val request = if (addon.isNullOrEmpty()) key else "$key|$addon"
    streamsRequests += request
    streamsInFlight += 1
    streamsPeakInFlight = maxOf(streamsPeakInFlight, streamsInFlight)
    try {
      (streamsGates[request] ?: streamsGates[key])?.await()
      if (streamsAway) throw ApiError(ApiFailure.Unreachable)
      (streamFailures[request] ?: streamFailures[key])?.let { throw ApiError(it) }
      streamsCompleted += request
      return addonStreams[request] ?: streamsValues[key] ?: emptyList()
    } finally {
      streamsInFlight -= 1
    }
  }

  override suspend fun inspect(sourceId: String): InspectionDto {
    inspectCalls += sourceId
    inspectGate?.await()
    inspectFailure?.let { throw ApiError(it) }
    return inspectValues[sourceId] ?: InspectionDto()
  }

  override suspend fun localStreams(type: String, id: String): List<StreamDto> {
    localStreamsRequests += "$type:$id"
    // A real request suspends cancellably; holding the gate on the current context keeps a
    // cancelled (stale) lookup from answering, which a plain `await` on UNDISPATCHED would not.
    localStreamsGate?.let { withContext(currentCoroutineContext()) { it.await() } }
    localStreamsError?.let { throw it }
    return localStreamsValues["$type:$id"] ?: localStreamsResult
  }

  override suspend fun addons(): List<AddonDto> {
    addonsCalls += 1
    addonsFailure?.let { throw ApiError(it) }
    return addonsValue
  }

  override suspend fun settings(): SettingsResponse {
    settingsCalls += 1
    settingsReadGate?.let { withContext(currentCoroutineContext()) { it.await() } }
    settingsReadFailure?.let { throw ApiError(it) }
    return settingsValue
  }

  var languagesFailure: ApiFailure? = null

  override suspend fun languages(): List<LanguageDto> {
    languagesFailure?.let { throw ApiError(it) }
    languagesGate?.let { withContext(currentCoroutineContext()) { it.await() } }
    return languagesValue
  }

  override suspend fun avatarPresets(): List<String> {
    avatarPresetCalls += 1
    avatarPresetsFailure?.let { throw ApiError(it) }
    return avatarPresetsValue
  }

  override suspend fun setAvatar(preset: String?): AvatarDto? {
    avatarValues += preset
    avatarFailure?.let { throw ApiError(it) }
    return avatarAnswer(preset)
  }

  override suspend fun sourceProfiles(): List<SourceProfileDto> {
    sourceProfilesCalls += 1
    sourceProfilesFailure?.let { throw ApiError(it) }
    return sourceProfilesValue
  }

  override suspend fun serverVersion(): String {
    if (serverAway) throw ApiError(ApiFailure.Unreachable)
    return serverVersionValue
  }

  override suspend fun network(): Boolean {
    networkCalls += 1
    networkFailure?.let { throw it }
    NetworkPlace.note(networkValue)
    return networkValue
  }

  override suspend fun trackers(): TrackerOverviewDto = throw ApiError(ApiFailure.NotFound)

  override suspend fun updateSettings(field: String, value: String): SettingsResponse {
    val call = settingsPatches.size
    settingsPatches += field to value
    settingsPatchGates[call]?.let { withContext(currentCoroutineContext()) { it.await() } }
    settingsPatchFailuresAt[call]?.let { throw ApiError(it) }
    settingsFailure?.let { throw ApiError(it) }
    settingsValue = when (field) {
      "uiLanguage" -> settingsValue.copy(uiLanguage = value)
      "audioLanguage" -> settingsValue.copy(audioLanguage = value)
      "secondAudioLanguage" -> settingsValue.copy(secondAudioLanguage = value)
      "subtitleLanguage" -> settingsValue.copy(subtitleLanguage = value)
      "secondSubtitleLanguage" -> settingsValue.copy(secondSubtitleLanguage = value)
      "streamSort" -> settingsValue.copy(streamSort = value)
      "streamSortAway" -> settingsValue.copy(streamSortAway = value.ifBlank { null })
      "startView" -> settingsValue.copy(startView = value)
      "upNextAt" -> settingsValue.copy(upNextAt = value)
      "stillWatching" -> settingsValue.copy(stillWatching = value)
      "resumeOpen" -> settingsValue.copy(resumeOpen = value)
      else -> settingsValue
    }
    return settingsValue
  }

  override suspend fun updateSettingFlag(field: String, value: Boolean): SettingsResponse {
    settingFlagPatches += field to value
    settingsFailure?.let { throw ApiError(it) }
    settingsValue = when (field) {
      "skipSegmentsAuto" -> settingsValue.copy(skipSegmentsAuto = value)
      "subtitleAutoSync" -> settingsValue.copy(subtitleAutoSync = value)
      "askUnderstood" -> settingsValue.copy(askUnderstood = value)
      "hideSpoilers" -> settingsValue.copy(hideSpoilers = value)
      "skipBackSubtitles" -> settingsValue.copy(skipBackSubtitles = value)
      "subtitleMenuPreferredOnly" -> settingsValue.copy(subtitleMenuPreferredOnly = value)
      else -> settingsValue
    }
    return settingsValue
  }

  /** Each `updateSubtitleStyles()` body in order. */
  var subtitleStylePatches: MutableList<Map<String, SubtitleStyleDto?>> = mutableListOf()
  /** Keyed by the 0-based `updateSubtitleStyles()` call: that call waits for its gate. */
  val subtitleStyleGates: MutableMap<Int, CompletableDeferred<Unit>> = mutableMapOf()
  /** Keyed by the 0-based `updateSubtitleStyles()` call: that call fails. */
  val subtitleStyleFailuresAt: MutableMap<Int, ApiFailure> = mutableMapOf()

  override suspend fun updateSubtitleStyles(styles: Map<String, SubtitleStyleDto?>): SettingsResponse {
    val index = subtitleStylePatches.size
    subtitleStylePatches += styles
    subtitleStyleGates[index]?.await()
    subtitleStyleFailuresAt[index]?.let { throw ApiError(it) }
    var next = settingsValue
    if ("subtitleStyle" in styles) next = next.copy(subtitleStyle = styles["subtitleStyle"])
    if ("subtitleStyleHdr" in styles) next = next.copy(subtitleStyleHdr = styles["subtitleStyleHdr"])
    settingsValue = next
    return settingsValue
  }

  override suspend fun progressList(): List<ProgressEntryDto> {
    progressListCalls += 1
    progressListGate?.await()
    return progressEntries
  }

  override suspend fun watchlist(): List<WatchlistEntryDto> {
    watchlistCalls += 1
    return watchlistValue
  }

  override suspend fun setWatchlist(
    type: String,
    id: String,
    name: String,
    poster: String?,
    favorite: Boolean,
    addonKey: String?,
  ): WatchlistToggleDto {
    favoriteCalls += Triple(type, id, favorite)
    favoriteAddonKeys += addonKey
    watchlistGate?.await()
    watchlistFailure?.let { throw ApiError(it) }
    return WatchlistToggleDto("$type:$id", watchlistAnswer?.invoke(favorite) ?: favorite)
  }

  override suspend fun followByMeta(type: String, id: String): FollowDto? {
    followByMetaRequests += type to id
    followByMetaGate?.let { withContext(currentCoroutineContext()) { it.await() } }
    followByMetaFailure?.let { throw it }
    return followByMetaValue
  }

  override suspend fun follow(type: String, id: String, name: String, poster: String?, addonKey: String?): FollowDto {
    val request = FollowCreateRequest(type, id, name, poster, addonKey)
    followRequests += request
    followFailure?.let { throw it }
    return followAnswer(request).also { followByMetaValue = it }
  }

  override suspend fun updateFollow(id: String, patch: JsonObject): FollowDto {
    updateFollowRequests += id to patch
    updateFollowFailure?.let { throw it }
    return updateFollowAnswer(id, patch).also { followByMetaValue = it }
  }

  override suspend fun followPreview(id: String, startMode: String, startSeason: Int?, startEpisode: Int?, aheadCount: Int?): Int {
    followPreviewRequests += listOf(id, startMode, startSeason, startEpisode, aheadCount)
    return followPreviewAnswer(id, startMode, startSeason, startEpisode, aheadCount)
  }

  override suspend fun unfollow(id: String) {
    unfollowRequests += id
    unfollowFailure?.let { throw it }
    followByMetaValue = null
  }

  override suspend fun download(title: String, sourceId: String, media: MediaDto, target: DownloadTargetDto?): DownloadResult {
    downloadCalls += 1
    downloadGate?.await()
    downloadFailure?.let { throw ApiError(it, serverMessage = downloadFailureMessage) }
    downloads += title to media
    queuedSourceIds += sourceId
    queuedTargets += target
    return downloadResult
  }

  val queuedTargets: MutableList<DownloadTargetDto?> = mutableListOf()

  /** Every bulk body the panel posted, in order. */
  val bulkDownloads: MutableList<BulkDownloadRequest> = mutableListOf()
  /** Counted as it arrives, in flight or not, so a double press is visible to a test. */
  var bulkDownloadCalls = 0
  var bulkDownloadResult: BulkDownloadResult = BulkDownloadResult(added = 1)
  /** When set, `downloadBulk()` waits for it before answering. */
  var bulkDownloadGate: CompletableDeferred<Unit>? = null
  var bulkDownloadFailure: ApiFailure? = null
  var bulkDownloadFailureMessage: String? = null
  val bulkPrepareRequests: MutableList<BulkPrepareRequest> = mutableListOf()
  var bulkPrepareCalls = 0
  var bulkPrepareCancelled = false
  var bulkPrepareGate: CompletableDeferred<Unit>? = null
  var bulkPrepareFailure: ApiFailure? = null
  var bulkPrepareFailureMessage: String? = null
  var bulkPrepareAnswer: (BulkPrepareRequest) -> BulkPrepareResponse = {
    BulkPrepareResponse(
      origin = it.origin.kind,
      series = cz.stremiooffline.tv.data.BulkPreparedSeriesDto(title = it.title),
      target = cz.stremiooffline.tv.data.BulkPreparedTargetDto(
        libraryId = it.target?.libraryId.orEmpty(),
        libraryName = librariesValue.firstOrNull { library -> library.id == it.target?.libraryId }?.name.orEmpty(),
      ),
      listing = cz.stremiooffline.tv.data.BulkPrepareListingDto(complete = true),
    )
  }

  override suspend fun downloadBulk(
    title: String,
    type: String,
    episodes: List<BulkEpisodeDto>,
    selection: DownloadSelectionDto,
    media: BulkMediaDto,
    target: DownloadTargetDto?,
    origin: BulkRemoteOriginDto?,
  ): BulkDownloadResult {
    bulkDownloadCalls += 1
    bulkDownloadGate?.await()
    bulkDownloadFailure?.let { throw ApiError(it, serverMessage = bulkDownloadFailureMessage) }
    bulkDownloads += bulkDownloadBody(title, type, episodes, selection, media, target, origin)
    return bulkDownloadResult
  }

  override suspend fun prepareBulk(body: BulkPrepareRequest): BulkPrepareResponse {
    bulkPrepareCalls += 1
    bulkPrepareRequests += body
    try {
      bulkPrepareGate?.await()
    } catch (cancelled: kotlinx.coroutines.CancellationException) {
      bulkPrepareCancelled = true
      throw cancelled
    }
    bulkPrepareFailure?.let { throw ApiError(it, serverMessage = bulkPrepareFailureMessage) }
    return bulkPrepareAnswer(body)
  }

  override suspend fun home(rows: List<String>): HomeResponseDto {
    homeRequests += rows
    homeGates[rows]?.await()
    if (failHome) throw ApiError(ApiFailure.Generic)
    homeFailure?.let { throw ApiError(it) }
    return homeHandler(rows)
  }

  var homeLayoutGate: CompletableDeferred<Unit>? = null

  override suspend fun homeLayout(): HomeLayoutResponseDto {
    homeLayoutRequests += 1
    homeLayoutGate?.await()
    homeLayoutFailure?.let { throw ApiError(it, serverMessage = homeLayoutFailureMessage) }
    return homeLayoutValue
  }

  override suspend fun updateHomeLayout(layout: HomeLayoutDto?): SettingsResponse {
    homeLayoutPatches += layout
    homeLayoutPatchGate?.await()
    homeLayoutPatchFailure?.let { throw ApiError(it, serverMessage = homeLayoutPatchMessage) }
    return settingsValue
  }

  override suspend fun downloads(): DownloadsResponseDto {
    downloadsRequests += 1
    return downloadsValue
  }

  override suspend fun activeDownloads(): DownloadsResponseDto {
    activeDownloadsRequests += 1
    return downloadsValue
  }

  override suspend fun remoteLibraries(): List<RemoteLibraryDto> {
    remoteLibrariesCalls += 1
    remoteLibrariesGate?.let { withContext(currentCoroutineContext()) { it.await() } }
    remoteLibrariesFailure?.let { throw ApiError(it) }
    return remoteLibrariesValue ?: throw ApiError(ApiFailure.Generic)
  }

  override suspend fun remoteItems(
    libraryId: String,
    limit: Int,
    cursor: String?,
    search: String?,
    type: String?,
  ): RemoteItemsPageDto {
    remoteItemsRequests += libraryId to cursor
    remoteItemsFailure?.let { throw it }
    return remoteItemsPages["$libraryId|${cursor ?: ""}"] ?: RemoteItemsPageDto()
  }

  override suspend fun remoteItem(libraryId: String, itemId: String): RemoteItemDetailDto {
    remoteItemRequests += libraryId to itemId
    remoteItemGates["$libraryId:$itemId"]?.let { withContext(currentCoroutineContext()) { it.await() } }
    remoteItemFailure?.let { throw it }
    return remoteItemValues["$libraryId:$itemId"] ?: throw ApiError(ApiFailure.NotFound)
  }

  override suspend fun remoteBrowse(
    libraryId: String,
    limit: Int,
    cursor: String?,
    search: String?,
    type: String?,
    parentId: String?,
    mode: String?,
    sort: String?,
    order: String?,
  ): RemoteItemsPageDto {
    remoteBrowseRequests += RemoteBrowseRequest(libraryId, limit, cursor, search, type, parentId, mode, sort, order)
    remoteBrowseGates[parentId ?: ""]?.await()
    remoteBrowseFailure?.let { throw it }
    remoteBrowsePages["$libraryId|${parentId ?: ""}|${cursor ?: ""}"]?.let { return it }
    // The older suites only seeded the snapshot maps; answer from those and keep their counters
    // alive, so a pre-browse test still drives the same listing through the new route.
    return when {
      parentId != null && (type == "episode" || mode == "titles") -> {
        remoteEpisodesRequests += Triple(libraryId, parentId, cursor)
        remoteEpisodesPages["$parentId|${cursor ?: ""}"] ?: RemoteItemsPageDto()
      }
      else -> {
        remoteItemsRequests += libraryId to cursor
        remoteItemsPages["$libraryId|${cursor ?: ""}"] ?: RemoteItemsPageDto()
      }
    }
  }

  override suspend fun remotePreview(
    libraryId: String,
    parentId: String?,
    childrenArtwork: Boolean,
  ): RemotePreviewDto {
    remotePreviewRequests += libraryId to parentId
    remotePreviewChildrenRequests += childrenArtwork
    remotePreviewGate?.await()
    remotePreviewFailure?.let { throw it }
    return RemotePreviewDto(remotePreviewValue, remotePreviewMosaicValue)
  }

  override suspend fun remoteEpisodes(
    libraryId: String,
    itemId: String,
    limit: Int,
    cursor: String?,
  ): RemoteItemsPageDto {
    remoteEpisodesRequests += Triple(libraryId, itemId, cursor)
    remoteItemsFailure?.let { throw it }
    return remoteEpisodesPages["$itemId|${cursor ?: ""}"] ?: RemoteItemsPageDto()
  }

  override suspend fun remoteSources(libraryId: String, itemId: String): List<StreamDto> {
    remoteSourcesRequests += libraryId to itemId
    remoteSourcesFailure?.let { throw it }
    return remoteSourcesValue
  }

  override suspend fun remotePersonal(filter: String, skip: Int, limit: Int): RemotePersonalPage {
    remotePersonalRequests += Triple(filter, skip, limit)
    return remotePersonalValue
  }

  var remoteStateReadGate: CompletableDeferred<Unit>? = null

  override suspend fun remoteItemState(libraryId: String, itemId: String): RemoteItemStateDto {
    remoteStateReadGate?.await()
    remoteStateFailure?.let { throw it }
    return remoteStateValue
  }

  /** Every state PATCH in order, so a test can name the fields the screen wrote. */
  var remoteStatePatches: MutableList<RemoteItemStatePatch> = mutableListOf()
  val remoteStatePatchRequests: MutableList<Triple<String, String, RemoteItemStatePatch>> = mutableListOf()
  var remoteStatePatchFailure: ApiError? = null

  val remotePlaybackReports: MutableList<Triple<String, String, RemotePlaybackReport>> = mutableListOf()

  override suspend fun reportRemotePlayback(libraryId: String, itemId: String, report: RemotePlaybackReport) {
    remotePlaybackReports += Triple(libraryId, itemId, report)
  }

  override suspend fun patchRemoteItemState(
    libraryId: String,
    itemId: String,
    patch: RemoteItemStatePatch,
  ): RemoteItemStateDto {
    remoteStatePatches += patch
    remoteStatePatchRequests += Triple(libraryId, itemId, patch)
    remoteStatePatchFailure?.let { throw it }
    // Mirrors the server: only the fields the patch set travel and the rest stay as they were.
    remoteStateValue = remoteStateValue.copy(
      position = patch.position ?: remoteStateValue.position,
      duration = patch.duration ?: remoteStateValue.duration,
      favorite = patch.favorite ?: remoteStateValue.favorite,
      watched = patch.watched ?: remoteStateValue.watched,
      mediaSourceId = patch.mediaSourceId ?: remoteStateValue.mediaSourceId,
    )
    return remoteStateValue
  }

  override suspend fun remoteMatchedStreams(libraryId: String, type: String, catalogId: String, nameHint: String?): List<StreamDto> {
    val key = "$libraryId|$type|$catalogId"
    remoteMatchRequests += key
    remoteMatchHints += nameHint
    remoteMatchesInFlight += 1
    remoteMatchesPeakInFlight = maxOf(remoteMatchesPeakInFlight, remoteMatchesInFlight)
    try {
      remoteMatchGates[key]?.let { withContext(currentCoroutineContext()) { it.await() } }
      if (key in remoteMatchFailures) throw ApiError(ApiFailure.Generic)
      return remoteMatchValues[key] ?: emptyList()
    } finally {
      remoteMatchesInFlight -= 1
    }
  }

  override suspend fun clientLog(level: String, message: String, context: Map<String, String>?): Boolean {
    clientLogLines += Triple(level, message, context)
    return true
  }

  override suspend fun sendClientLogBundle(bundle: ClientLogBundleDto): String {
    bundleFailure?.let { throw ApiError(it, serverMessage = bundleFailureMessage) }
    bundles += bundle
    return bundleResultId
  }

  override suspend fun startPlayback(
    sourceId: String,
    capabilities: ClientCapabilitiesDto,
    time: Double,
    subtitleIds: List<String>,
    audioLanguage: String?,
    subtitleLanguage: String?,
    subtitleOff: Boolean,
    subtitleForced: Boolean?,
    quality: Int?,
    addonSubtitleLanguages: List<String>,
  ): PlaybackDescriptorDto {
    startedSources += sourceId
    startedTimes += time
    startedCapabilities += capabilities
    startedSubtitleIds += subtitleIds
    startedLanguages += StartLanguages(audioLanguage, subtitleLanguage, subtitleOff, subtitleForced)
    startGates[sourceId]?.await()
    startFailures.remove(sourceId)?.let { throw it }
    return startAnswers[sourceId] ?: startAnswer
  }

  /** Holds the answer to one source's start back until it is completed. */
  val startGates: MutableMap<String, CompletableDeferred<Unit>> = mutableMapOf()
  /** The next start of a source answers with this error, once. */
  val startFailures: MutableMap<String, ApiError> = mutableMapOf()

  var startAnswer: PlaybackDescriptorDto = PlaybackDescriptorDto(id = "p1", url = "stream.mp4")
  /** A session of its own for a source, so two episodes are two different streams. */
  val startAnswers: MutableMap<String, PlaybackDescriptorDto> = mutableMapOf()
  val startedSubtitleIds: MutableList<List<String>> = mutableListOf()
  /** The track choices each start named on the wire, in order. */
  val startedLanguages: MutableList<StartLanguages> = mutableListOf()
  /** Every start, in order: which source, at what time and with what the client claimed. */
  val startedSources: MutableList<String> = mutableListOf()
  val startedTimes: MutableList<Double> = mutableListOf()
  val startedCapabilities: MutableList<ClientCapabilitiesDto> = mutableListOf()
  val deletedIds: MutableList<String> = mutableListOf()

  override suspend fun trackPlayback(id: String, change: TrackChange): PlaybackDescriptorDto {
    trackChanges += change
    return trackAnswer ?: PlaybackDescriptorDto(id = id, url = "stream.mp4")
  }

  override suspend fun understoodSound(id: String, audioTrack: Int, understood: Boolean) {}

  var trackAnswer: PlaybackDescriptorDto? = null
  val trackChanges: MutableList<TrackChange> = mutableListOf()

  override suspend fun subtitles(type: String, id: String): List<AddonSubtitleDto> {
    subtitlesRequests += type to id
    return subtitlesValue
  }

  var subtitlesValue: List<AddonSubtitleDto> = emptyList()
  val subtitlesRequests: MutableList<Pair<String, String>> = mutableListOf()

  override suspend fun subtitleText(
    id: String,
    offset: Double,
    delay: Double,
    lang: String?,
    sync: Double,
    stretch: Double,
  ): String? {
    subtitleTextRequests += Triple(id, offset, delay)
    subtitleTextLanguages += lang
    subtitleTextCorrections += sync to stretch
    return subtitleTextValue
  }

  var subtitleTextValue: String? = null
  val subtitleTextRequests: MutableList<Triple<String, Double, Double>> = mutableListOf()
  val subtitleTextLanguages: MutableList<String?> = mutableListOf()
  val subtitleTextCorrections: MutableList<Pair<Double, Double>> = mutableListOf()

  var subtitleSyncValue = SubtitleSyncDto(outcome = "unsure")
  var subtitleSyncFailure: ApiFailure? = null
  val subtitleSyncRequests: MutableList<SubtitleSyncCall> = mutableListOf()

  override suspend fun subtitleSync(
    sessionId: String,
    subtitleId: String,
    lang: String?,
    audioTrack: Int,
    label: String?,
  ): SubtitleSyncDto {
    subtitleSyncRequests += SubtitleSyncCall(sessionId, subtitleId, lang, audioTrack, label)
    subtitleSyncFailure?.let { throw ApiError(it) }
    return subtitleSyncValue
  }

  override suspend fun libraryNext(sourceId: String): NextFileDto? {
    libraryNextRequests += sourceId
    return libraryNextValue
  }

  var libraryNextValue: NextFileDto? = null
  val libraryNextRequests: MutableList<String> = mutableListOf()

  var shuffleStartValue: ShuffleStartDto? = null
  var shuffleStartFailure: ApiFailure? = null
  val shuffleStarts: MutableList<String> = mutableListOf()
  val remoteShuffleStarts: MutableList<Pair<String, String?>> = mutableListOf()
  var shuffleNextValue: ShuffleNextDto = ShuffleNextDto()
  var shuffleNextFailure: ApiFailure? = null
  val shuffleNextRequests: MutableList<String> = mutableListOf()
  val deletedShuffleIds: MutableList<String> = mutableListOf()

  override suspend fun startShuffle(path: String): ShuffleStartDto {
    shuffleStarts += path
    shuffleStartFailure?.let { throw ApiError(it) }
    return shuffleStartValue ?: throw ApiError(ApiFailure.NotFound)
  }

  override suspend fun startRemoteShuffle(libraryId: String, parentId: String?): ShuffleStartDto {
    remoteShuffleStarts += libraryId to parentId
    shuffleStartFailure?.let { throw ApiError(it) }
    return shuffleStartValue ?: throw ApiError(ApiFailure.NotFound)
  }

  override suspend fun shuffleNext(id: String): ShuffleNextDto {
    shuffleNextRequests += id
    shuffleNextFailure?.let { throw ApiError(it) }
    return shuffleNextValue
  }

  override suspend fun deleteShuffle(id: String) {
    deletedShuffleIds += id
  }

  var introSegmentsValue: IntroSegmentsDto = IntroSegmentsDto()
  val introSegmentRequests: MutableList<cz.stremiooffline.tv.playback.IntroQuery> = mutableListOf()
  var introSegmentsFailure: ApiFailure? = null

  override suspend fun introSegments(imdb: String, season: Int?, episode: Int?): IntroSegmentsDto {
    introSegmentRequests += cz.stremiooffline.tv.playback.IntroQuery(imdb, season, episode)
    introSegmentsFailure?.let { throw ApiError(it) }
    return introSegmentsValue
  }

  override suspend fun sidecar(url: String, position: Double, delay: Double): SidecarFetch? {
    sidecarRequests += Triple(url, position, delay)
    return sidecarAnswers.removeFirstOrNull() ?: sidecarValue
  }

  var sidecarValue: SidecarFetch? = null
  val sidecarAnswers = ArrayDeque<SidecarFetch?>()
  val sidecarRequests: MutableList<Triple<String, Double, Double>> = mutableListOf()

  val seekTimes: MutableList<Double> = mutableListOf()
  var seekAnswer: PlaybackDescriptorDto? = null

  override suspend fun seekPlayback(id: String, time: Double): PlaybackDescriptorDto {
    seekTimes += time
    return seekAnswer ?: PlaybackDescriptorDto(id = id, url = "stream.m3u8", playlist = true, offset = time)
  }

  val sidecarSeeks: MutableList<Triple<String, Double, Long>> = mutableListOf()
  var sidecarSeekAnswer: SidecarSeekDto? = null

  override suspend fun seekSidecar(id: String, position: Double, seekId: Long): SidecarSeekDto {
    sidecarSeeks += Triple(id, position, seekId)
    return sidecarSeekAnswer ?: SidecarSeekDto(sidecarUrl = "sidecar-$seekId.vtt", seekId = seekId)
  }

  val escalatedTimes: MutableList<Double> = mutableListOf()

  /** A forced conversion, as the server answers it: no copy left in the session. */
  override suspend fun escalatePlayback(id: String, time: Double, playing: PlayingTracks?, copy: Boolean): PlaybackDescriptorDto {
    escalatedTimes += time
    return PlaybackDescriptorDto(
      id = id,
      mode = "transcode",
      url = "escalated.m3u8",
      playlist = true,
      offset = time,
      copy = CopyDto(video = false, audio = false),
    )
  }

  override suspend fun pingPlayback(id: String, paused: Boolean?) {}

  override suspend fun deletePlayback(id: String) {
    deletedIds += id
  }

  override suspend fun saveProgress(
    key: String,
    position: Double,
    duration: Double,
    title: String,
    path: String?,
    poster: String?,
    addonKey: String?,
    remote: RemoteItemContext?,
    stableKey: String?,
    final: Boolean,
    shuffle: Boolean,
  ) {
    progressSaveGate?.await()
    progressSaveFailure?.let { throw ApiError(it) }
    progressSaves += ProgressSave(key, position, duration, title, path, poster, addonKey, remote, stableKey, final, shuffle)
  }

  var progressSaveFailure: ApiFailure? = null
  var progressSaveGate: CompletableDeferred<Unit>? = null

  /** Every `saveProgress()` call in order, so a test can name the key and the numbers behind it. */
  val progressSaves: MutableList<ProgressSave> = mutableListOf()
}

data class ProgressSave(
  val key: String,
  val position: Double,
  val duration: Double,
  val title: String,
  val path: String?,
  val poster: String?,
  val addonKey: String?,
  val remote: RemoteItemContext?,
  val stableKey: String?,
  val final: Boolean,
  val shuffle: Boolean,
)

private fun List<WatchedEpisodeDto>.upsertWatched(season: Int?, episode: Int?, watched: Boolean): List<WatchedEpisodeDto> {
  if (season == null || episode == null) return this
  val row = WatchedEpisodeDto(season = season, episode = episode, watched = watched, source = "row")
  val index = indexOfFirst { it.season == season && it.episode == episode }
  return if (index >= 0) toMutableList().apply { set(index, row) } else this + row
}

data class FollowCreateRequest(
  val type: String,
  val id: String,
  val name: String,
  val poster: String?,
  val addonKey: String?,
)

data class TitleStatusPut(
  val type: String,
  val id: String,
  val status: String?,
  val name: String?,
)

data class CatalogRequest(val addonKey: String, val type: String, val id: String, val skip: Int, val genre: String?)

data class CatalogPageRequest(
  val addonKey: String,
  val type: String,
  val id: String,
  val extra: Map<String, String>,
  val skip: Int,
)

fun catalogPageKey(addonKey: String, type: String, id: String, extra: Map<String, String>): String =
  listOf(addonKey, type, id, extra.toSortedMap().entries.joinToString("&") { "${it.key}=${it.value}" })
    .joinToString("|")

/** What one start asked the server for: a null language is one the account's settings decide. */
data class StartLanguages(
  val audio: String?,
  val subtitle: String?,
  val subtitleOff: Boolean,
  val subtitleForced: Boolean? = null,
)

data class SubtitleSyncCall(
  val sessionId: String,
  val subtitleId: String,
  val lang: String?,
  val audioTrack: Int,
  val label: String?,
)

data class BrowseRequest(val path: String?, val limit: Int, val skip: Int, val query: String)

data class SearchRequest(val query: String, val cursor: String?, val scope: SearchScope)

data class RemoteBrowseRequest(
  val libraryId: String,
  val limit: Int,
  val cursor: String?,
  val search: String?,
  val type: String?,
  val parentId: String?,
  val mode: String?,
  val sort: String?,
  val order: String?,
)

fun file(
  path: String,
  label: String = path.substringAfterLast('/'),
  season: Int? = null,
  episode: Int? = null,
  progress: ProgressDto? = null,
): BrowseItem.File = BrowseItem.File(
  path = path,
  label = label,
  season = season,
  episode = episode,
  progress = progress,
)

fun progress(position: Double, duration: Double): ProgressDto = ProgressDto(position, duration)
