package cz.stremiooffline.tv.ui.catalog

import cz.stremiooffline.tv.ui.retrying
import cz.stremiooffline.tv.ui.sent
import cz.stremiooffline.tv.ui.genreLabeler
import cz.stremiooffline.tv.ui.runtimeLabel
import androidx.compose.ui.platform.LocalConfiguration
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.SemanticsPropertyKey
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.Text
import coil3.compose.AsyncImage
import cz.stremiooffline.tv.R
import cz.stremiooffline.tv.catalog.Languages
import cz.stremiooffline.tv.catalog.ProgressKey
import cz.stremiooffline.tv.catalog.Resume
import cz.stremiooffline.tv.catalog.ResumeEpisode
import cz.stremiooffline.tv.catalog.Streams
import cz.stremiooffline.tv.data.LiveTitle
import cz.stremiooffline.tv.data.AddonDto
import cz.stremiooffline.tv.data.ApiError
import cz.stremiooffline.tv.data.ApiFailure
import cz.stremiooffline.tv.data.BulkMediaDto
import cz.stremiooffline.tv.data.DownloadTargetDto
import cz.stremiooffline.tv.data.LibraryDto
import cz.stremiooffline.tv.data.MediaDto
import cz.stremiooffline.tv.data.UNKNOWN_MEDIA_SERVER_LABEL
import cz.stremiooffline.tv.data.mediaServerJoinedLabel
import cz.stremiooffline.tv.data.MetaDto
import cz.stremiooffline.tv.data.NetworkPlace
import cz.stremiooffline.tv.data.ProgressDto
import cz.stremiooffline.tv.data.ProgressEntryDto
import cz.stremiooffline.tv.data.RemoteItemContext
import cz.stremiooffline.tv.data.RemoteItemStateDto
import cz.stremiooffline.tv.data.RemoteLibraryDto
import cz.stremiooffline.tv.data.RelatedTitleDto
import cz.stremiooffline.tv.data.SettingsResponse
import cz.stremiooffline.tv.data.StreamDto
import cz.stremiooffline.tv.data.TvApi
import cz.stremiooffline.tv.data.TitlePersonDto
import cz.stremiooffline.tv.data.TvPreferences
import cz.stremiooffline.tv.data.VideoDto
import cz.stremiooffline.tv.playback.Progress
import cz.stremiooffline.tv.playback.VersionProgress
import cz.stremiooffline.tv.ui.components.CardRowInset
import cz.stremiooffline.tv.ui.components.FocusButton
import cz.stremiooffline.tv.ui.components.WhenServerReturns
import cz.stremiooffline.tv.ui.components.serverAway
import cz.stremiooffline.tv.ui.components.FocusButtonKind
import cz.stremiooffline.tv.ui.components.TvSpinner
import cz.stremiooffline.tv.ui.components.WideCard
import cz.stremiooffline.tv.ui.detail.SavedPlaybackProgress
import cz.stremiooffline.tv.ui.detail.PlayTarget
import cz.stremiooffline.tv.ui.detail.SeriesRows
import cz.stremiooffline.tv.ui.detail.rememberHideSpoilers
import cz.stremiooffline.tv.ui.detail.TitleExtraFacts
import cz.stremiooffline.tv.ui.detail.TitleExtrasRows
import cz.stremiooffline.tv.ui.detail.TitleExtrasState
import cz.stremiooffline.tv.ui.detail.InspectedTitleTechBlock
import cz.stremiooffline.tv.ui.player.sameSource
import cz.stremiooffline.tv.ui.detail.CatalogueNextOfferEffect
import cz.stremiooffline.tv.ui.detail.downIntoExtras
import cz.stremiooffline.tv.ui.detail.rememberEpisodeRatings
import cz.stremiooffline.tv.ui.detail.rememberWatchMarks
import cz.stremiooffline.tv.ui.detail.seasonPosterMap
import cz.stremiooffline.tv.ui.detail.scrollToTopOnFocus
import cz.stremiooffline.tv.ui.library.RemoteSeriesBulkHost
import cz.stremiooffline.tv.ui.sessionImageLoader
import cz.stremiooffline.tv.ui.theme.Tokens
import java.text.ParsePosition
import java.text.SimpleDateFormat
import java.util.Locale
import java.util.TimeZone
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.android.awaitFrame
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeoutOrNull

const val TagCatalogPrimary = "catalog_primary"
const val TagCatalogStartOver = "catalog_start_over"
const val TagCatalogFavourite = "catalog_favourite"
const val TagCatalogToLibrary = "catalog_to_library"
const val TagCatalogSources = "catalog_sources"
const val TagCatalogMessage = "catalog_message"
const val TagCatalogEpisode = "catalog_episode"
const val TagCatalogChosenSource = "catalog_chosen_source"
const val TagCatalogWatched = "catalog_watched"
const val TagCatalogLibraryPanel = "catalog_library_panel"
const val TagCatalogShowInLibrary = "catalog_show_in_library"
const val TagCatalogForget = "catalog_forget"
const val TagCatalogMarkWatched = "catalog_mark_watched"
const val TagCatalogForgetPanel = "catalog_forget_panel"
const val TagCatalogForgetCancel = "catalog_forget_cancel"
const val TagCatalogForgetRemove = "catalog_forget_remove"

fun libraryOptionTag(libraryId: String): String = "catalog_library_$libraryId"

internal fun originRow(args: CatalogDetailArgs, rows: List<StreamDto>): StreamDto? =
  args.preferredRemote?.let {
    Streams.originRemoteRow(rows, it.libraryId, it.itemId, it.mediaSourceId)
  } ?: args.preferredLocalPath?.let { Streams.originLocalRow(rows, it) }
    ?: args.preferredStableKey?.takeIf { it.isNotBlank() }?.let { key -> rows.firstOrNull { it.stableKey == key } }

/** The row a stored position names, only while that position is still worth resuming. */
internal fun storedResumeRow(
  rows: List<StreamDto>,
  stored: ProgressEntryDto?,
  movie: ProgressDto?,
): StreamDto? {
  if (stored?.pending == true) return null
  val stableKey = stored?.stableKey ?: movie?.stableKey ?: return null
  val position = stored?.position ?: movie?.position ?: return null
  val duration = stored?.duration ?: movie?.duration ?: return null
  if (Progress.resumePosition(position, duration) == null) return null
  return stableKey.takeIf { it.isNotBlank() }?.let { key -> rows.firstOrNull { it.stableKey == key } }
}

private val UPDATED_AT_PATTERNS = listOf(
  "yyyy-MM-dd'T'HH:mm:ss.SSSX",
  "yyyy-MM-dd'T'HH:mm:ssX",
)

internal fun updatedAtMillis(value: String?): Long? {
  val text = value?.takeIf { it.isNotBlank() } ?: return null
  return UPDATED_AT_PATTERNS.firstNotNullOfOrNull { pattern ->
    val position = ParsePosition(0)
    val format = SimpleDateFormat(pattern, Locale.US).apply {
      timeZone = TimeZone.getTimeZone("UTC")
      isLenient = false
    }
    format.parse(text, position)?.time?.takeIf { position.index == text.length }
  }
}

/** The episode a card named, standing in when the catalogue does not list it (or did not answer):
 *  its own copies still load by its id, so a card never loses the episode it was opened for. */
internal fun cardEpisode(metaId: String, episode: ResumeEpisode?): VideoDto? =
  episode?.let { VideoDto(id = "$metaId:${it.season}:${it.number}", season = it.season, episode = it.number) }

/** The media-server item this detail was opened from, while [videoId] is that item: always for a
 *  film, and for a series only on the episode the detail was opened on. */
internal fun originFor(args: CatalogDetailArgs, videoId: String): RemoteItemRef? {
  val origin = args.preferredRemote?.takeIf { it.itemId.isNotBlank() } ?: return null
  val episode = args.episode ?: return origin.takeIf { args.type != "series" }
  return origin.takeIf { videoId == "${args.meta.id}:${episode.season}:${episode.number}" }
}

/**
 * A library's matched rows, plus the versions of the item the detail was opened from when the
 * match by catalogue id missed it: the copy the viewer chose never drops out of the list.
 */
internal suspend fun withOriginVersions(
  api: TvApi,
  origin: RemoteItemRef?,
  libraryId: String,
  matched: List<StreamDto>?,
): List<StreamDto>? {
  if (origin == null || origin.libraryId != libraryId) return matched
  if (matched.orEmpty().any { it.remoteItem?.itemId == origin.itemId }) return matched
  val read = try {
    withTimeoutOrNull(REMOTE_MATCH_TIMEOUT_MS) { remoteRows(api, libraryId, origin.itemId) }
  } catch (cancelled: CancellationException) {
    throw cancelled
  } catch (_: ApiError) {
    null
  }
  val own = read.orEmpty()
  return if (own.isEmpty()) matched else matched.orEmpty() + own
}

/** What the message line under the actions tells the viewer; the kind picks its colour. */
internal enum class CatalogNotice { Neutral, Success, Failure }

internal fun catalogNoticeColour(kind: CatalogNotice): Color = when (kind) {
  CatalogNotice.Success -> Tokens.Green
  CatalogNotice.Failure -> Tokens.Red
  CatalogNotice.Neutral -> Tokens.Muted
}

/** The colour is not readable from a test, so the kind behind it is exposed as a semantics
 *  property, the way the player exposes focus through its own. */
internal val CatalogNoticeKind = SemanticsPropertyKey<CatalogNotice>("CatalogNoticeKind")

/** One slow addon must not hold a play back longer once something playable has arrived. */
const val PLAY_WHEN_READY_TIMEOUT_MS = 8_000L

/** The independent remote group deadlines: listing the libraries is quick, matching one is not. */
const val REMOTE_DISCOVERY_TIMEOUT_MS = 3_000L
const val REMOTE_MATCH_TIMEOUT_MS = 8_000L

fun seasonChipTag(season: Int): String = "season_chip_$season"
fun episodeCardTag(video: VideoDto): String = "episode_card_${video.id ?: video.label}"

/** A remote source-group failure the player's panel names: the libraries that could not be
 *  reached, or a general failure when even the library list was unavailable. */
data class RemoteSourcesFailure(val labels: List<String> = emptyList(), val discovery: Boolean = false)

/** The Sources panel's rows as the loader gathered them, whether more are still owed, and any
 *  remote group that failed. */
data class OfferedSources(
  val streams: List<StreamDto> = emptyList(),
  val loading: Boolean = false,
  val remoteFailure: RemoteSourcesFailure? = null,
  /** The rules profile the player's rows name a break against, or null when the sort shows none. */
  val ruleNoteProfileId: String? = null,
)

/** The catalogue title detail: the library's layout for a movie or a series, with sources. */
@Composable
fun CatalogDetailScreen(
  api: TvApi,
  args: CatalogDetailArgs,
  child: Boolean = false,
  childCatalogue: Boolean = false,
  imageUrl: (String?) -> String?,
  onPlay: (PlayTarget) -> Unit,
  onBack: () -> Unit,
  restoreToken: Int = 0,
  /** Bumped from outside while the player is up, so its Sources panel can re-read the groups. */
  retryToken: Int = 0,
  /** The source the player was left on, if it was left on one; the caption and the next Play
   *  then name it, the way they do a row the viewer picked here. */
  playedSourceId: String? = null,
  /** The merged list the player's own Sources panel shows, kept current while addons answer. */
  onSources: (OfferedSources) -> Unit = {},
  /** Opens one local file's folder in the Library view. */
  onShowInLibrary: (String) -> Unit = {},
  onSearchPerson: (TitlePersonDto) -> Unit = {},
  onOpenRelated: (RelatedTitleDto) -> Unit = {},
  /** The player above asks here for the episode after the one it plays. */
  nextBridge: CatalogueNextBridge? = null,
) {
  // An OK while the sources load waits for them; Back or a second OK drops the wait.
  var pendingPlay by remember { mutableStateOf(args.autoPlay) }
  var playTimeoutReached by remember { mutableStateOf(false) }
  fun cancelPendingPlay() {
    pendingPlay = false
    playTimeoutReached = false
  }
  BackHandler { if (pendingPlay) cancelPendingPlay() else onBack() }

  val scope = rememberCoroutineScope()
  var settings by remember { mutableStateOf(SettingsResponse()) }
  var meta by remember { mutableStateOf(args.meta) }
  var entries by remember { mutableStateOf<List<ProgressEntryDto>>(emptyList()) }
  var addons by remember { mutableStateOf<List<AddonDto>>(emptyList()) }
  var movieProgress by remember { mutableStateOf<ProgressDto?>(null) }
  // The source filters are not saved: they live while a title or episode is on screen and reset
  // when either changes. A null sort follows the account's `streamSort`.
  val sourceFilters = remember { SourceFilterState() }
  val access = remember(args.backend, child, childCatalogue) {
    detailAccess(args.backend is LibraryBackend, child, childCatalogue)
  }
  BindSourceProfiles(api.takeIf { args.backend.catalogue && access.catalogueCalls }, sourceFilters)
  var favourite by remember { mutableStateOf(false) }
  var favouriteBusy by remember { mutableStateOf(false) }
  var message by remember { mutableStateOf<String?>(null) }
  var noticeKind by remember { mutableStateOf(CatalogNotice.Neutral) }
  // The sources list and its pick, and the save flow a pick feeds, in one object each so the screen
  // keeps a single local for them: this composable sits close to the limit ART can verify, and
  // every one of these used to cost a register of its own.
  val pick = remember { SourcePickState() }
  val save = remember { LibrarySaveState() }
  val remoteProgress = remember { RemoteProgressState() }
  val ui = remember { DetailUiState() }
  // The remote source groups load on their own, so a slow or offline media server cannot hold
  // back the local copy or the addons; held in one object to keep this screen's local count low.
  val remote = remember { RemoteSourcesState() }

  val context = LocalContext.current
  val preferences = remember(context) { TvPreferences(context) }
  val texts = detailTexts()

  /** The one place the message line is set, so its kind -- which is what picks the colour --
   *  travels with the text instead of being read back off the drawn string. */
  fun notice(text: String?, kind: CatalogNotice = CatalogNotice.Neutral) {
    message = text
    noticeKind = if (text == null) CatalogNotice.Neutral else kind
  }

  val focus = remember { DetailFocus() }

  val streamType = meta.type ?: args.type
  val isSeries = streamType == "series"
  val marks = rememberWatchMarks(api, streamType, args.meta.id, restoreToken, args.meta.videos)
  val follow = rememberCatalogFollow(api, args.meta.id, access.follow && args.backend.catalogue && isSeries)
  val addToList = rememberCatalogAddToList(
    api,
    args.type,
    args.meta.id,
    access.addToList && args.backend.catalogue && args.type in setOf("movie", "series"),
  )
  val titleStatus = rememberCatalogTitleStatus(api, args.type, args.meta.id, args.backend.catalogue && args.type in setOf("movie", "series"), marks.marked)
  // The libraries this account may save this kind of title to. A server too old to answer
  // /api/libraries leaves the list empty and the TV keeps the addon's own destination.
  val libraryCandidates = remember(save.libraries, streamType) {
    save.libraries.filter { it.canWrite && (it.type == streamType || it.type == "mixed") }
  }
  // Streams belong to a video; a series asks for nothing until an episode is chosen.
  val streamVideoId = if (isSeries) pick.selectedVideo?.id else meta.id
  val streamsKey = streamVideoId?.let { "$streamType:$it" }
  // Without the title a series has no episode either, and nothing could be asked for its sources.
  val sourcesUnread = pick.sourcesFailed || (pick.titleAway && streamVideoId == null)
  val namedTitle = namedTitle(streamType, meta.id, pick.selectedVideo).takeIf { args.backend.catalogue }
  // The key the title's own position (and the source it was played from) is stored under.
  val progressKey = ProgressKey.of(streamType, meta.id, pick.selectedVideo?.id)

  LaunchedEffect(args.meta.id, args.focusRelatedId, args.focusPersonKey) {
    ui.extras.restoreRelatedId = args.focusRelatedId
    ui.extras.restorePersonKey = args.focusPersonKey
  }

  // The title's own requests do not depend on each other, so they all leave at once; only the
  // metadata waits for the settings it takes its language from.
  LaunchedEffect(args.meta.id, pick.titleRetry) {
    pick.titleAway = false
    pick.titleReading = args.backend.catalogue && access.catalogueCalls
    // Reading the same title again keeps what the viewer has opened and chosen meanwhile.
    if (pick.titleShown != args.meta.id) {
      pick.titleShown = args.meta.id
      pick.episodeChosen = false
      // The episode of the title before would keep its sources, and Play would start them.
      pick.selectedVideo = null
      pick.season = null
      // Back to an earlier title must not keep the one it left when its metadata cannot be read.
      meta = args.meta
      save.queuedSourceId = null
      notice(null)
      save.libraryPanelOpen = false
      ui.series.open = false
      ui.titleDownload = false
      save.pendingLibraryStream = null
      sourceFilters.reset()
      ui.extras.clear()
      remoteProgress.preferred = null
    }
    favourite = if (access.favourite) args.backend.favourite(api) ?: false else false
    ui.episodeProgress = args.backend.initialEpisodeProgress(api)
    if (!args.backend.catalogue) {
      val videos = meta.videos.orEmpty()
      val wanted = args.episode
      pick.selectedVideo = Resume.resumeVideo(videos, wanted)
        ?: cardEpisode(meta.id, wanted)
        ?: firstReleased(videos)
      pick.season = wanted?.season ?: defaultSeason(videos)
      return@LaunchedEffect
    }
    if (!access.catalogueCalls) return@LaunchedEffect
    coroutineScope {
      val settingsJob = async { runCatching { api.settings() }.getOrDefault(SettingsResponse()) }
      val addonsJob = async { runCatching { api.addons() }.getOrDefault(emptyList()) }
      val librariesJob = async { runCatching { api.libraries() }.getOrNull() }
      val entriesJob = async { runCatching { api.progressList() }.getOrDefault(emptyList()) }
      val watchlistJob = async { runCatching { api.watchlist() }.getOrDefault(emptyList()) }
      val progressJob = async {
        if (args.type == "series") null else runCatching { api.progress(ProgressKey.of(args.type, args.meta.id)) }.getOrNull()
      }
      val loadedSettings = settingsJob.await()
      settings = loadedSettings
      if (access.extras) {
        launch { ui.extras.load(api, args.type, args.meta.id, loadedSettings.uiLanguage) }
      }
      val metaJob = async {
        runCatching { api.meta(args.type, args.meta.id, loadedSettings.uiLanguage) }
          .onFailure { pick.titleAway = it.serverAway }
          .getOrNull()
      }
      val detail = metaJob.await()
      pick.titleReading = false
      if (detail != null) meta = mergeMeta(args.meta, detail)
      addons = addonsJob.await()
      librariesJob.await()?.let { save.libraries = it; save.librariesLoaded = true }
      entries = entriesJob.await()
      favourite = watchlistJob.await().any { it.key == "${args.type}:${args.meta.id}" }
      movieProgress = progressJob.await()
      if (args.type == "series") {
        val videos = meta.videos.orEmpty()
        val stored = seriesEntry(entries, meta.id)
        val storedEpisode = stored?.let { Resume.resumeTarget(it).episode }
        val resuming = stored?.let {
          !it.pending && it.position > Progress.MIN_RESUME_SECONDS &&
            Progress.resumePosition(it.position, it.duration) != null
        } == true
        val cardIsNewer = updatedAtMillis(args.episode?.updatedAt)?.let { cardTime ->
          updatedAtMillis(stored?.updatedAt)?.let { storedTime -> cardTime > storedTime } ?: true
        } ?: false
        // A card without a time loses to a title position known to be in progress.
        val wanted = when {
          !resuming -> args.episode
          args.episode == null || storedEpisode == null -> args.episode ?: storedEpisode
          cardIsNewer -> args.episode
          else -> storedEpisode
        }
        val watched = Resume.resumeVideo(videos, wanted)
        val chosen = pick.selectedVideo?.takeIf { pick.episodeChosen }
        if (chosen != null) {
          videos.firstOrNull { it.id == chosen.id }?.let { pick.selectedVideo = it }
          pick.season = pick.season ?: chosen.season ?: defaultSeason(videos)
          return@coroutineScope
        }
        pick.selectedVideo = watched
          ?: cardEpisode(meta.id, args.episode)
          // A pending row already names the episode after the finished one, and a row the server
          // still keeps is an episode in progress, however briefly it was played.
          ?: stored?.takeIf { it.pending || !Progress.isCompleted(it.position, it.duration) }
            ?.let { Resume.resumeVideo(videos, storedEpisode) }
          ?: nextRelevantEpisode(videos, Resume.resumeVideo(videos, storedEpisode))
          ?: firstReleased(videos)
        pick.season = wanted?.season ?: pick.selectedVideo?.season ?: defaultSeason(videos)
      }
    }
  }

  LaunchedEffect(args.meta.id, pick.sourcesRetry) {
    if (args.backend.catalogue || !isSeries || meta.videos.orEmpty().isNotEmpty()) return@LaunchedEffect
    remote.episodes = null
    pick.sourcesLoaded = false
    pick.sourcesFailed = false
    pick.sourcesAway = false
    try {
      remote.episodes = args.backend.loadEpisodes(api)
      if (remote.episodes?.videos.orEmpty().isEmpty()) {
        pick.sourcesLoaded = true
        return@LaunchedEffect
      }
      meta = meta.copy(videos = remote.episodes?.videos)
      pick.selectedVideo = remoteEpisodeChoice(remote.episodes, args.episode)
      pick.season = pick.selectedVideo?.season ?: defaultSeason(remote.episodes?.videos.orEmpty())
      ui.episodeProgress = args.backend.episodeProgress(api)
      notice(null)
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (error: ApiError) {
      pick.sourcesFailed = true
      pick.sourcesAway = error.serverAway
      pick.sourcesLoaded = true
      notice(error.serverMessage ?: texts.loadError, CatalogNotice.Failure)
    }
  }

  // Each source addon is asked on its own so the first answer is usable without waiting for the
  // slowest, and a change of video clears the list at once so nothing plays a stale source.
  LaunchedEffect(streamsKey, pick.sourcesRetry) {
    if (
      !args.backend.catalogue &&
      isSeries &&
      meta.videos.orEmpty().isEmpty() &&
      pick.selectedVideo == null
    ) {
      return@LaunchedEffect
    }
    val request = ++pick.localRequest
    pick.streams = emptyList()
    pick.localStreams = emptyList()
    pick.localLoading = false
    pick.selectedStream = null
    pick.pickedStream = false
    pick.chosenInPanel = false
    pick.pendingSources = 0
    pick.sourcesLoaded = false
    pick.sourcesFailed = false
    pick.sourcesAway = false
    pick.lookupLost = false
    pick.addonFailed = false
    save.queuedSourceId = null
    notice(null)
    val id = streamVideoId
    if (id == null) {
      pick.sourcesLoaded = true
      return@LaunchedEffect
    }
    val ownRows = try {
      args.backend.ownRows(api, id)
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (error: ApiError) {
      pick.sourcesFailed = true
      pick.sourcesAway = error.serverAway
      pick.sourcesLoaded = true
      return@LaunchedEffect
    }
    if (ownRows != null) {
      pick.localStreams = ownRows
      pick.sourcesLoaded = true
      return@LaunchedEffect
    }
    if (!access.catalogueCalls) {
      pick.localStreams = try {
        api.localStreams(streamType, id)
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (error: ApiError) {
        pick.sourcesFailed = error.serverAway
        pick.sourcesAway = error.serverAway
        emptyList()
      }
      pick.sourcesLoaded = true
      return@LaunchedEffect
    }
    coroutineScope {
      // The local lookup is its own child coroutine, started before the addons are asked, so a
      // failed addon discovery neither cancels it nor skips it.
      launch {
        pick.localLoading = true
        val found = try {
          api.localStreams(streamType, id)
        } catch (cancelled: CancellationException) {
          throw cancelled
        } catch (error: ApiError) {
          if (error.serverAway) null else emptyList()
        }
        // A cancelled (stale) effect must not write state; the next run resets it anyway.
        currentCoroutineContext().ensureActive()
        if (request == pick.localRequest) {
          if (found == null) pick.lookupLost = true
          pick.localStreams = found.orEmpty()
          pick.localLoading = false
          pick.settle()
        }
      }
      val sources = try {
        api.streamSources(streamType, id)
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (error: ApiError) {
        pick.sourcesFailed = true
        pick.sourcesAway = error.serverAway
        pick.sourcesLoaded = true
        return@coroutineScope
      }
      pick.sourcesLoaded = true
      pick.pendingSources = sources.size
      pick.settle()
      // Addon answers can resume on different threads, so their updates take a lock: a lost
      // decrement would leave the button spinning on "Finding sources…" forever.
      val updates = Mutex()
      coroutineScope {
        sources.forEach { source ->
          launch {
            val part = try {
              api.streams(streamType, id, source.key.ifEmpty { null })
            } catch (cancelled: CancellationException) {
              throw cancelled
            } catch (error: ApiError) {
              if (error.serverAway) pick.lookupLost = true else pick.addonFailed = true
              emptyList()
            }
            updates.withLock {
              if (request != pick.localRequest) return@withLock
              if (part.isNotEmpty()) pick.streams = pick.streams + part
              pick.pendingSources -= 1
              pick.settle()
            }
          }
        }
      }
    }
  }

  WhenServerReturns(
    api,
    args.meta.id to streamsKey,
    away = pick.titleAway || pick.sourcesAway,
    read = pick.titleRead && pick.sourcesRead,
  ) {
    if (pick.titleAway) {
      pick.titleRetry += 1
      titleStatus.reload()
      marks.reload()
    }
    if (pick.sourcesAway && !pick.pickedStream) pick.sourcesRetry += 1
  }

  // The remote groups load on their own: the authorized libraries are listed once, then each is
  // asked for its externally matched versions in its own child, and a group publishes the moment
  // it answers. This effect is separate from the local/addon one, so a slow or offline media
  // server can neither cancel a sibling nor hold a playable source back. A retry of the same
  // title (the player's own Sources Retry bumps it) keeps the groups already answered, so a healthy
  // remote row is never hidden while the failed library is asked again; a new title starts clean.
  LaunchedEffect(streamsKey, pick.sourcesRetry, retryToken) {
    val request = ++remote.request
    if (remote.key != streamsKey) remote.groups = emptyList()
    remote.key = streamsKey
    remote.pending = 0
    remote.discoveryFailed = false
    val id = streamVideoId
    if (id == null) return@LaunchedEffect
    if (!args.backend.catalogue) return@LaunchedEffect
    // The library list is asked too: until it answers, the version a card names may still be out.
    remote.pending = 1
    val foundLibraries = try {
      withTimeoutOrNull(REMOTE_DISCOVERY_TIMEOUT_MS) { api.remoteLibraries() }
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (_: ApiError) {
      null
    }
    if (request != remote.request) return@LaunchedEffect
    if (foundLibraries == null) {
      remote.pending = 0
      remote.discoveryFailed = true
      return@LaunchedEffect
    }
    remote.libraries = foundLibraries
    remote.pending = foundLibraries.size
    if (foundLibraries.isEmpty()) return@LaunchedEffect
    val updates = Mutex()
    coroutineScope {
      foundLibraries.forEach { library ->
        launch {
          val matched = try {
            // The resolved catalogue title, never the episode's own, is the provider's name filter.
            withTimeoutOrNull(REMOTE_MATCH_TIMEOUT_MS) { api.remoteMatchedStreams(library.id, streamType, id, nameHint = meta.name) }
          } catch (cancelled: CancellationException) {
            throw cancelled
          } catch (_: ApiError) {
            null
          }
          val part = withOriginVersions(api, originFor(args, id), library.id, matched)
          updates.withLock {
            if (request != remote.request) return@withLock
            val match = RemoteMatch(library.id, library.provider, library.name, part.orEmpty(), failed = part == null)
            // Configured order is kept whatever order the answers arrive in.
            remote.groups = (remote.groups.filterNot { it.libraryId == library.id } + match)
              .sortedBy { entry -> remote.libraries.indexOfFirst { it.id == entry.libraryId } }
            remote.pending -= 1
          }
        }
      }
    }
  }

  LaunchedEffect(meta.id) { runCatching { focus.primary.requestFocus() } }
  // The player covers this screen, so on return re-read the stored position to keep Resume honest.
  LaunchedEffect(restoreToken) {
    if (restoreToken == 0) return@LaunchedEffect
    runCatching { focus.primary.requestFocus() }
    if (!args.backend.catalogue) {
      ui.episodeProgress = args.backend.episodeProgress(api)
      ownEpisodeAfterPlay(meta.videos.orEmpty(), pick.selectedVideo, ui.episodeProgress)?.let {
        pick.selectedVideo = it
        pick.season = it.season ?: pick.season
      }
      return@LaunchedEffect
    }
    // A server away for a moment must not turn Resume back into Play from the start. An answer that
    // comes late must not touch the title opened since, nor bring back a position changed since.
    val shown = args.meta.id
    val key = ProgressKey.of(streamType, meta.id)
    val writes = ui.progressWrites
    val current = { pick.titleShown == shown && ui.progressWrites == writes }
    try {
      if (isSeries) {
        retrying { api.progressList() }?.takeIf { current() }?.let { entries = it }
      } else {
        retrying { listOfNotNull(api.progress(key)) }?.takeIf { current() }
          ?.let { movieProgress = it.firstOrNull() }
      }
    } catch (_: ApiError) {
      // Refused: what is on screen stays.
    }
  }

  val sourceProfileIds = sourceFilters.profiles.map { it.id }.filter { it.isNotBlank() }
  val sortOrders = Streams.effectiveOrders(
    account = settings.streamSort,
    accountAway = settings.streamSortAway,
    device = preferences.deviceStreamSort,
    deviceAway = preferences.deviceStreamSortAway,
    profileIds = sourceProfileIds,
    away = NetworkPlace.away.collectAsState().value,
  )
  pick.trackOrders(
    "${sortOrders.order}|${sortOrders.home}|${sortOrders.awayInForce}",
    sourceFilters.isDefaultSort(),
  )
  val filters = sourceFilters.filters(sortOrders.order)
  val unknownProviderLabel = stringResource(R.string.media_server_provider_unknown)
  // Merged, sorted and filtered once per change of the raw list or the filters, never on a
  // focus-driven recomposition: parsing hundreds of sizes and languages on every move is what
  // ground the real TV to a halt.
  val lists = remember(pick.streams, addons, settings, meta.language, filters, pick.localStreams, remote.groups, unknownProviderLabel) {
    Streams.sourceLists(
      streams = pick.streams,
      addons = addons,
      filters = filters,
      preferredLanguage = settings.audioLanguage ?: "en",
      showTorrents = settings.realDebridConfigured,
      metaLanguage = meta.language,
      local = pick.localStreams,
      remote = remote.groups.map { it.group() },
      unknownProviderLabel = unknownProviderLabel,
    )
  }
  val offered = lists.offered
  val visible = lists.visible
  val notices = lists.notices
  val titleLanguage = lists.titleLanguage
  // The list that is drawn and picked from: the library copies arranged with the addon streams the
  // way the web does (Streams.catalogSourceList); counts and notices keep using the addon streams.
  val rows = lists.rows
  val playbackFilters = filters.copy(addon = "", language = "")
  val playbackRows = remember(pick.streams, addons, settings, meta.language, playbackFilters, pick.localStreams, remote.groups, unknownProviderLabel) {
    Streams.sourceLists(
      streams = pick.streams,
      addons = addons,
      filters = playbackFilters,
      preferredLanguage = settings.audioLanguage ?: "en",
      showTorrents = settings.realDebridConfigured,
      metaLanguage = meta.language,
      local = pick.localStreams,
      remote = remote.groups.map { it.group() },
      unknownProviderLabel = unknownProviderLabel,
    ).rows
  }
  // The row of the source last played leads, so Resume continues in it. A rule with verdicts
  // then takes a row that meets it; the call lives in Streams so this screen only passes the sort.
  val resumeEntry = if (isSeries) seriesEntry(entries, meta.id) else null
  val storedPosition = if (isSeries) resumeEntry?.position ?: 0.0 else movieProgress?.position ?: 0.0
  val storedDuration = if (isSeries) resumeEntry?.duration ?: 0.0 else movieProgress?.duration ?: 0.0
  val preferredStream = storedResumeRow(
    rows,
    if (isSeries) entries.firstOrNull { it.key == progressKey } else null,
    if (isSeries) null else movieProgress,
  ) ?: (if (!args.backend.catalogue) {
    rows.firstOrNull { stream ->
      val item = stream.remoteItem
      item != null &&
        remoteProgress.preferred == listOf(item.libraryId, item.itemId, item.mediaSourceId.orEmpty())
    }
  } else {
    null
  }) ?: originRow(args, rows) ?: Streams.pickDefaultStream(
      Streams.remoteFirst(rows, args.preferRemote),
      if (isSeries) entries.firstOrNull { it.key == progressKey }?.stableKey else movieProgress?.stableKey,
      Streams.ruleIdOf(filters.sort),
      fallback = pick.homeFallback(
        filters = filters,
        preferRemote = args.preferRemote,
        homeSort = sortOrders.home,
        profileIds = sourceProfileIds,
        addons = addons,
        settings = settings,
        metaLanguage = meta.language,
        remoteGroups = remote.groups,
        unknownProviderLabel = unknownProviderLabel,
        awayInForce = sortOrders.awayInForce,
        followingDefault = sourceFilters.isDefaultSort(),
      ),
    )
  val chosenStream = pick.selectedStream?.takeIf { pick.pickedStream && rows.contains(it) }
  val activeStream = Streams.selectedPlayRow(
    chosenStream,
    pick.selectedStream?.takeIf { rows.contains(it) },
    preferredStream,
    Streams.ruleIdOf(filters.sort),
  )
  RenewSourcesEffect(
    key = streamsKey,
    origin = renewalOrigin(activeStream),
    listed = streamVideoId != null && pick.sourcesSettled,
    busy = pick.sourcesOpen || save.libraryPanelOpen || ui.titleDownload,
  ) {
    streamVideoId == null || renewDetailSources(api, args, streamType, streamVideoId, meta.name, activeStream, access.catalogueCalls, pick, remote, save)
  }

  val remoteAsking = remote.pending > 0
  val remoteStreams = remote.groups.flatMap { it.streams }
  val remoteFailedLabels = remote.groups.filter { it.failed }.map { it.label(unknownProviderLabel) }
  val remoteFailed = remote.discoveryFailed || remoteFailedLabels.isNotEmpty()
  // Asking covers both "the addon list has not answered" and "some addon still owes a list".
  val sourcesAsking = !pick.sourcesFailed && (!pick.sourcesLoaded || pick.pendingSources > 0)
  val anyAsking = sourcesAsking || pick.localLoading || remoteAsking ||
    (!args.backend.catalogue && activeStream?.remoteItem != null && remoteProgress.loading)
  // While no playable stream has arrived the primary action is a spinner, not a promise to play.
  val findingSources = activeStream?.playable != true && anyAsking
  val canQueueActive = activeStream != null && Streams.canQueue(activeStream, settings.realDebridConfigured)
  // The tick belongs to the source that was actually queued, and only while it is still the pick.
  val queued = save.queuedSourceId != null && activeStream?.sourceId == save.queuedSourceId
  // A local pick can always be played, and keeps the "no sources" note away: a local copy is a
  // source even before the addons answered.
  val localActive = activeStream != null && Streams.isLocalStream(activeStream)
  // Nothing visible to play: no local copy, no remote match and no addon source at all. A chosen
  // remote group that matched nothing reads the same way -- no addon silently stands in for it.
  val remoteOnly = Streams.remoteFilterLibrary(filters.addon) != null
  val nothingAtAll = (offered.isEmpty() && pick.localStreams.isEmpty() && remoteStreams.isEmpty()) || remoteOnly
  val emptyText = if (nothingAtAll) texts.noSources else texts.torrent
  // The empty state is a note; a list holding only torrents is a failure.
  val emptyKind = if (nothingAtAll) CatalogNotice.Neutral else CatalogNotice.Failure
  val totalSources = offered.size + pick.localStreams.size + remoteStreams.size

  // A later addon may outrank the one already picked, but only while the viewer has not chosen.
  LaunchedEffect(
    rows,
    anyAsking,
    preferredStream?.stableKey,
    remoteProgress.preferred,
    sortOrders.order,
    sortOrders.home,
    sortOrders.awayInForce,
  ) {
    val storedRow = storedResumeRow(
      rows,
      if (isSeries) entries.firstOrNull { it.key == progressKey } else null,
      if (isSeries) null else movieProgress,
    )
    val origin = originRow(args, rows)
    val next = Streams.repickStream(
      playing = false,
      picked = pick.pickedStream,
      // The last answers land in the same frame that ends the loading: they still count as arriving,
      // or the first addon to answer keeps the pick over every better row the last one brought.
      pending = (if (anyAsking) maxOf(pick.pendingSources, 1) else 0).let { now ->
        maxOf(now, pick.pendingBefore).also { pick.pendingBefore = now }
      },
      visible = rows,
      selected = pick.selectedStream,
      preferred = preferredStream,
      orderChanged = pick.orderChanged,
      upgrade = preferredStream?.let(Streams::isLocalStream) == true && pick.selectedStream?.let(Streams::isLocalStream) != true,
      restore = (storedRow != null && preferredStream == storedRow) ||
        (origin != null && preferredStream == origin) ||
        (
          !args.backend.catalogue &&
            preferredStream?.remoteItem?.let {
              listOf(it.libraryId, it.itemId, it.mediaSourceId.orEmpty()) == remoteProgress.preferred
            } == true
          ),
    )
    if (next.move) pick.selectedStream = next.to
    pick.orderChanged = false
  }

  // The player applies its own filters to the complete list while the addons keep answering.
  LaunchedEffect(
    playbackRows,
    anyAsking,
    remoteFailed,
    remote.discoveryFailed,
    filters,
    sortOrders.order,
    sortOrders.home,
    sortOrders.awayInForce,
  ) {
    // A title of the viewer's own with a single file has nothing to switch to: no Sources button.
    if (!args.backend.catalogue && playbackRows.size < 2) {
      onSources(OfferedSources())
      return@LaunchedEffect
    }
    onSources(
      OfferedSources(
        playbackRows,
        anyAsking,
        if (remoteFailed) RemoteSourcesFailure(remoteFailedLabels, remote.discoveryFailed) else null,
        sourceFilters.noteProfileId(sortOrders.order),
      ),
    )
  }

  // A switch made inside the player has to carry back: the detail keeps naming the source the
  // viewer actually watched, and Play offers it again.
  LaunchedEffect(playedSourceId, rows) {
    val id = playedSourceId ?: return@LaunchedEffect
    val stream = rows.firstOrNull { it.sourceId == id } ?: return@LaunchedEffect
    pick.selectedStream = stream
    pick.pickedStream = true
    pick.chosenInPanel = true
  }

  val resumeEpisode = if (isSeries) Resume.resumeVideo(meta.videos.orEmpty(), resumeEntry?.let { Resume.resumeTarget(it).episode }) else null
  // A matched remote version carries its own row, keyed by its opaque identity and the version the
  // viewer picked: the read below fills [remoteProgress] for exactly that identity.
  val activeRemoteItem = activeStream?.remoteItem
  val remoteIdentity = activeRemoteItem?.let { listOf(it.libraryId, it.itemId, it.mediaSourceId.orEmpty()) }
  val remoteRow = remoteProgress.row.takeIf { remoteProgress.key == remoteIdentity }
  // A local file and a remote version each keep their own progress; only an addon row falls back to
  // the catalogue. A remote row still arriving, or one that failed, reads as no progress at all.
  val resuming = when {
    localActive -> pick.localProgress?.let { Progress.resumePosition(it.position, it.duration) != null } == true
    // Only the version that stored the position may resume, and never an item marked watched.
    activeRemoteItem != null -> remoteRow?.let {
      !it.watched && it.mediaSourceId != null && it.mediaSourceId == activeRemoteItem.mediaSourceId &&
        Progress.resumePosition(it.position, it.duration) != null
    } == true
    else -> Progress.resumePosition(storedPosition, storedDuration) != null &&
      (pick.selectedVideo == null || pick.selectedVideo?.id == resumeEpisode?.id)
  }

  // A local pick resumes from the file's own progress, read when it becomes the active row.
  LaunchedEffect(activeStream?.localPath, restoreToken) {
    val path = activeStream?.takeIf(Streams::isLocalStream)?.localPath
    pick.localProgress = if (path == null) null else runCatching { api.progress(Progress.libraryKey(path)) }.getOrNull()
  }

  // The active remote version's row, re-read for its identity, the chosen version and the restore
  // token. The row is cleared first, so a replaced source or a read still under way shows Play, and
  // a late answer for an earlier identity is dropped. A version the catalogue can name reads the
  // title's own key first, so every version of the title resumes the position the title holds; the
  // item's own remote state is the fallback for what was stored before.
  LaunchedEffect(remoteIdentity, restoreToken) {
    val request = ++remoteProgress.request
    remoteProgress.key = null
    remoteProgress.row = null
    remoteProgress.loading = true
    val item = activeRemoteItem ?: run {
      remoteProgress.loading = false
      return@LaunchedEffect
    }
    if (item.libraryId.isBlank() || item.itemId.isBlank()) {
      remoteProgress.loading = false
      return@LaunchedEffect
    }
    // Computed here rather than in a local of the body: this composable sits at the limit of the
    // registers Android's verifier allows.
    val titleKey = if (args.backend.catalogue) ProgressKey.of(streamType, meta.id, pick.selectedVideo?.id) else null
    val loaded = VersionProgress.savedState(
      titleKey,
      item,
      { key -> api.progress(key) },
      { libraryId, itemId -> api.remoteItemState(libraryId, itemId) },
    )
    if (request == remoteProgress.request) {
      remoteProgress.row = loaded
      remoteProgress.key = remoteIdentity
      remoteProgress.preferred = loaded?.mediaSourceId?.let {
        listOf(item.libraryId, item.itemId, it)
      }
      remoteProgress.loading = false
    }
  }

  val baseTitle = localizedTitle(args.meta, meta, settings.uiLanguage)
  val playerTitle = if (pick.selectedVideo != null) "$baseTitle · ${episodeLine(pick.selectedVideo!!)}" else baseTitle
  // The stored position of what Play would play, and the one key Mark as unwatched clears: the
  // card's own keys when the detail came from Continue watching, that key otherwise.
  val forgetKeys: List<String> = if (args.forgetKeys.isNotEmpty() && ui.forget.done != args.meta.id) {
    args.forgetKeys
  } else {
    listOfNotNull(
      playProgress(
        local = activeStream?.takeIf(Streams::isLocalStream),
        localProgress = pick.localProgress,
        remoteItem = activeRemoteItem,
        remoteRow = remoteRow,
        seriesEpisodeMatches = pick.selectedVideo == null || pick.selectedVideo?.id == resumeEpisode?.id,
        cataloguePosition = storedPosition,
        catalogueDuration = storedDuration,
        catalogueKey = activeRemoteItem?.progressKey?.takeIf { !args.backend.catalogue } ?: progressKey,
      )?.key,
    )
  }

  fun closeSources() {
    if (!pick.sourcesOpen) return
    pick.sourcesOpen = false
  }

  // The opener gets the remote back on the frame the panel and its focus trap are gone; a picked
  // source sends it to Play instead, so the action row is where the viewer carries on.
  LaunchedEffect(pick.sourcesOpen) {
    if (pick.sourcesOpen) {
      pick.sourcesWasOpen = true
    } else if (pick.sourcesWasOpen) {
      pick.sourcesWasOpen = false
      if (pick.closeToPlay) {
        pick.closeToPlay = false
        runCatching { focus.primary.requestFocus() }
      } else {
        runCatching { focus.sourcesOpener.requestFocus() }
      }
    }
  }

  // Kept, the position still has its button; removed, it takes the button with it.
  LaunchedEffect(ui.forget.panelOpen) {
    if (ui.forget.panelOpen) {
      ui.forget.wasOpen = true
    } else if (ui.forget.wasOpen) {
      ui.forget.wasOpen = false
      runCatching { (if (ui.forget.busy == args.meta.id) focus.primary else focus.forgetOpener).requestFocus() }
    }
  }

  // Back on the library panel hands the remote back to the To library button that opened it.
  LaunchedEffect(save.libraryPanelOpen) {
    if (save.libraryPanelOpen) {
      save.libraryWasOpen = true
    } else if (save.libraryWasOpen) {
      save.libraryWasOpen = false
      // The button cannot hold the remote while its request runs.
      runCatching { (if (save.queueBusy) focus.primary else focus.libraryOpener).requestFocus() }
    }
  }

  LaunchedEffect(ui.copyRequest) {
    if (ui.copyRequest != null) {
      ui.copyWasOpen = true
    } else if (ui.copyWasOpen) {
      ui.copyWasOpen = false
      runCatching { focus.libraryOpener.requestFocus() }
    }
  }

  LaunchedEffect(ui.seriesCopy) {
    if (ui.seriesCopy != null) {
      ui.seriesCopyWasOpen = true
    } else if (ui.seriesCopyWasOpen) {
      ui.seriesCopyWasOpen = false
      runCatching { focus.libraryOpener.requestFocus() }
    }
  }

  // Closing the bulk panel, whether it queued or the viewer backed out, returns the remote to
  // the button that opened it.
  LaunchedEffect(ui.series.open) {
    if (ui.series.open) {
      ui.series.wasOpen = true
    } else if (ui.series.wasOpen) {
      ui.series.wasOpen = false
      runCatching { ui.series.focus.requestFocus() }
    }
  }

  fun play(stream: StreamDto) {
    nextBridge?.played(stream, pick.chosenInPanel)
    pick.pickedStream = true
    pick.selectedStream = stream
    closeSources()
    notice(null)
    val path = stream.localPath
    if (Streams.isLocalStream(stream) && path != null) {
      // A local play is a library play: the file's own key, the library source minted from the
      // path and no catalogue subtitles.
      onPlay(
        PlayTarget(
          key = Progress.libraryKey(path),
          title = playerTitle,
          resume = true,
          path = path,
          sourceId = null,
          stableKey = stream.stableKey,
          playedFor = streamVideoId,
          named = namedTitle,
          poster = args.meta.poster ?: meta.poster,
          catalogue = true,
        ),
      )
    } else {
      // A remote-matched version carries its own opaque identity and its own version list; its
      // resume flag follows the remote row the detail read, and the controller re-checks it.
      val remoteItem = stream.remoteItem
      onPlay(
        PlayTarget(
          key = activeRemoteItem?.progressKey?.takeIf { !args.backend.catalogue } ?: progressKey,
          title = playerTitle,
          // A Continue watching card that plays at once can beat its own progress read: the
          // controller then looks the position up itself.
          resume = resuming || args.autoPlay,
          sourceId = stream.sourceId,
          stableKey = stream.stableKey,
          playedFor = streamVideoId,
          named = namedTitle,
          poster = args.meta.poster ?: meta.poster,
          addonKey = args.addonKey ?: stream.addonKey?.takeIf { it.isNotBlank() },
          subtitleType = streamType.takeIf { args.backend.catalogue },
          subtitleTarget = streamVideoId.takeIf { args.backend.catalogue },
          catalogue = true,
          remoteItem = remoteItem,
          remoteSources = Streams.remoteVersionsOf(remoteItem, remoteStreams).ifEmpty { listOf(stream) },
        ),
      )
    }
  }

  /** Queues one source with [target], or with no target when the server should resolve its own
   *  configured destination. */
  fun queueTo(stream: StreamDto, target: DownloadTargetDto?) {
    val media = mediaFor(meta, args, pick.selectedVideo, settings)
    val title = playerTitle
    val shown = args.meta.id
    save.queueBusy = true
    scope.launch {
      try {
        val job = sent { api.download(title, stream.sourceId, media, target) }
        if (pick.titleShown != shown) return@launch
        save.queuedSourceId = stream.sourceId
        notice(if (job.status == "waiting") texts.waiting else texts.queued, CatalogNotice.Success)
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (error: ApiError) {
        // A refusal carries the server's own explanation; the catalogue line is the fallback.
        if (pick.titleShown == shown) notice(error.serverMessage ?: texts.notAllowed.takeIf { error.failure == ApiFailure.Forbidden }, CatalogNotice.Failure)
      } finally {
        save.queueBusy = false
      }
    }
  }

  fun queue(stream: StreamDto) {
    if (save.queueBusy) return
    pick.selectedStream = stream
    pick.pickedStream = true
    notice(null)
    if (!Streams.canQueue(stream, settings.realDebridConfigured)) {
      notice(texts.torrent, CatalogNotice.Failure)
      return
    }
    when {
      // A media-server original goes to the destination the server projected for it, or to the
      // server's own default for the kind. A destination list that never came back or holds no
      // writable library still refuses: nothing is queued blind, and no first candidate is taken.
      Streams.isRemoteStream(stream) -> {
        if (!save.librariesLoaded || libraryCandidates.isEmpty()) notice(texts.noLibrary, CatalogNotice.Failure)
        // With a projected destination the copy carries no target at all, so the server resolves
        // its own configured subfolder and layout. A source with no projection opens the library
        // panel instead: nothing is queued blind and no first candidate is taken.
        else if (libraryCandidates.any { it.id == (stream.downloadTarget?.libraryId ?: stream.downloadLibraryId) }) queueTo(stream, null)
        else { save.pendingLibraryStream = stream; save.libraryPanelOpen = true }
      }
      // The server that could not answer keeps the old behaviour: queue and let it pick.
      !save.librariesLoaded -> queueTo(stream, null)
      libraryCandidates.isEmpty() -> notice(texts.noLibrary, CatalogNotice.Failure)
      libraryCandidates.size == 1 -> queueTo(stream, DownloadTargetDto(libraryCandidates.first().id))
      // More than one usable library: let the viewer choose, the addon's own default preselected.
      else -> {
        save.pendingLibraryStream = stream
        save.libraryPanelOpen = true
      }
    }
  }

  /** OK in the panel picks a row; Play or To library in the action row then acts on it. */
  fun chooseSource(stream: StreamDto) {
    pick.selectedStream = stream
    pick.pickedStream = true
    pick.chosenInPanel = true
    notice(null)
    pick.closeToPlay = true
    closeSources()
  }

  /** OK while the sources are still coming; the wait ends when they all answer or the deadline passes. */
  fun armPendingPlay() {
    notice(null)
    playTimeoutReached = false
    pendingPlay = true
  }

  fun resolvePendingPlay() {
    cancelPendingPlay()
    val carried = nextBridge?.carriedRow(rows, titleLanguage, settings.audioLanguage)
    if (carried != null) {
      pick.selectedStream = carried
      pick.chosenInPanel = true
    }
    val stream = carried ?: preferredStream
    if (stream?.playable != true) nextBridge?.fail(choice = rows.any { it.playable })
    if (stream?.playable == true) {
      play(stream)
    } else if (Streams.needsSourceChoice(rows, Streams.ruleIdOf(filters.sort), stream)) {
      notice(null)
      pick.closeToPlay = true
      pick.sourcesOpen = true
    } else if (sourcesUnread) {
      notice(texts.sourcesFailed, CatalogNotice.Failure)
    } else if (pick.localStreams.isEmpty()) {
      notice(if (offered.isEmpty()) texts.noSources else texts.torrent, CatalogNotice.Failure)
    }
  }

  fun playPressed() {
    val stream = activeStream
    when {
      pendingPlay -> cancelPendingPlay()
      // A local copy needs no addon and no discovery, so a failed addon lookup must not block it.
      localActive && stream?.localPath != null -> play(stream)
      pick.titleAway && streamVideoId == null -> {
        notice(texts.sourcesFailed, CatalogNotice.Failure)
        pick.titleRetry += 1
      }
      // The lookup failed, not the title: Play asks once more and starts when the sources are there.
      // A copy from a media server that did arrive plays without them.
      pick.sourcesFailed && !findingSources && stream?.playable != true -> {
        pick.sourcesFailed = false
        pick.sourcesLoaded = false
        pick.sourcesRetry += 1
        armPendingPlay()
      }
      // Once a row is chosen, Play acts on that row alone: a playable pick plays, an unplayable
      // one says why, and the wait for another addon never overrides the pick.
      pick.pickedStream -> when {
        stream?.playable == true -> play(stream)
        stream != null -> notice(texts.torrent, CatalogNotice.Failure)
        else -> notice(emptyText, emptyKind)
      }
      stream?.playable == true -> play(stream)
      findingSources -> armPendingPlay()
      // Nothing meets the rule. The panel is the choice; a breaking row is not started.
      Streams.needsSourceChoice(rows, Streams.ruleIdOf(filters.sort), stream) -> {
        notice(null)
        pick.closeToPlay = true
        pick.sourcesOpen = true
      }
      // A chosen stream that cannot be played is what the torrent message is for; queuing it is
      // the To library button's job.
      stream != null -> if (pick.localStreams.isEmpty()) notice(texts.torrent, CatalogNotice.Failure)
      else -> if (pick.localStreams.isEmpty()) notice(emptyText, emptyKind)
    }
  }

  fun startOverPressed() {
    notice(null)
    val stream = activeStream
    val path = stream?.localPath
    when {
      stream != null && Streams.isLocalStream(stream) && path != null -> {
        pick.pickedStream = true
        pick.selectedStream = stream
        nextBridge?.played(stream, pick.chosenInPanel)
        onPlay(
          PlayTarget(
            key = Progress.libraryKey(path),
            title = playerTitle,
            resume = false,
            path = path,
            sourceId = null,
            stableKey = stream.stableKey,
            playedFor = streamVideoId,
            named = namedTitle,
            poster = args.meta.poster ?: meta.poster,
            catalogue = true,
          ),
        )
      }
      sourcesUnread && stream?.playable != true -> notice(texts.sourcesFailed, CatalogNotice.Failure)
      stream?.playable == true -> {
        pick.pickedStream = true
        pick.selectedStream = stream
        val remoteItem = stream.remoteItem
        nextBridge?.played(stream, pick.chosenInPanel)
        onPlay(
          PlayTarget(
            key = activeRemoteItem?.progressKey?.takeIf { !args.backend.catalogue } ?: progressKey,
            title = playerTitle,
            resume = false,
            sourceId = stream.sourceId,
            stableKey = stream.stableKey,
            playedFor = streamVideoId,
            named = namedTitle,
            poster = args.meta.poster ?: meta.poster,
            addonKey = args.addonKey ?: stream.addonKey?.takeIf { it.isNotBlank() },
            subtitleType = streamType.takeIf { args.backend.catalogue },
            subtitleTarget = streamVideoId.takeIf { args.backend.catalogue },
            catalogue = true,
            remoteItem = remoteItem,
            remoteSources = Streams.remoteVersionsOf(remoteItem, remoteStreams).ifEmpty { listOf(stream) },
          ),
        )
      }
      pick.pickedStream -> notice(if (stream != null) texts.torrent else emptyText, if (stream != null) CatalogNotice.Failure else emptyKind)
      anyAsking -> Unit
      Streams.needsSourceChoice(rows, Streams.ruleIdOf(filters.sort), stream) -> {
        pick.closeToPlay = true
        pick.sourcesOpen = true
      }
      else -> if (pick.localStreams.isEmpty()) notice(emptyText, emptyKind)
    }
  }

  /** Serialised so two quick presses cannot leave the star disagreeing with the server. */
  fun toggleFavourite() {
    if (favouriteBusy) return
    favouriteBusy = true
    val wanted = !favourite
    val shown = args.meta.id
    favourite = wanted
    scope.launch {
      try {
        val stored = sent {
          args.backend.setFavourite(api, wanted) ?: run {
            // The addon is picked as the position's is: the catalogue's, else the source's.
            val addonKey = args.addonKey ?: activeStream?.addonKey?.takeIf { it.isNotBlank() }
            api.setWatchlist(args.type, meta.id, meta.name, meta.poster, wanted, addonKey).favorite
          }
        }
        // Another title may have been opened meanwhile, and the star on screen is its own.
        if (pick.titleShown == shown) favourite = stored
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (error: ApiError) {
        if (pick.titleShown == shown) {
          favourite = !wanted
          notice(error.serverMessage ?: texts.actionError, CatalogNotice.Failure)
        }
      } finally {
        favouriteBusy = false
        titleStatus.reload()
      }
    }
  }

  /** Forgets this title's stored positions, then re-reads them so the action turns back to Play. */
  fun forgetNow() {
    val shown = args.meta.id
    if (ui.forget.busy == shown || forgetKeys.isEmpty()) return
    ui.forget.busy = shown
    ui.progressWrites += 1
    ui.forget.panelOpen = false
    scope.launch {
      try {
        val stream = activeStream
        val keys = forgetKeys
        val key = ProgressKey.of(streamType, meta.id)
        sent {
          val handled = args.backend.forget(api, stream)
          if (!handled && args.backend.catalogue) api.forgetProgress(keys, unwatched = true)
        }
        ui.progressWrites += 1
        if (pick.titleShown != shown) return@launch
        ui.forget.done = shown
        if (!args.backend.catalogue) {
          ui.episodeProgress = args.backend.episodeProgress(api)
          pick.localProgress = null
          activeRemoteItem?.let { item ->
            remoteProgress.row = VersionProgress.savedState(
              null,
              item,
              { key -> api.progress(key) },
              { libraryId, itemId -> api.remoteItemState(libraryId, itemId) },
            )
            remoteProgress.key = remoteIdentity
          }
        } else if (isSeries) {
          entries = runCatching { api.progressList() }.getOrDefault(entries)
        } else {
          val row = runCatching { api.progress(key) }.getOrNull()
          if (pick.titleShown == shown) movieProgress = row
        }
        if (pick.titleShown != shown) return@launch
        marks.reload()
        titleStatus.reload()
        if (pick.titleShown == shown) runCatching { focus.primary.requestFocus() }
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (error: ApiError) {
        if (pick.titleShown == shown) notice(error.serverMessage ?: texts.actionError, CatalogNotice.Failure)
      } finally {
        if (ui.forget.busy == shown) ui.forget.busy = null
      }
    }
  }

  /** Selecting an episode drops the list, the queued state and any message at once. */
  fun selectVideo(video: VideoDto) {
    pick.episodeChosen = true
    if (video.id == pick.selectedVideo?.id) return
    cancelPendingPlay()
    pick.selectedVideo = video
    pick.selectedStream = null
    pick.pickedStream = false
    pick.chosenInPanel = false
    // A new episode starts from the account's own sort and an unfiltered list.
    sourceFilters.reset()
    pick.streams = emptyList()
    pick.localStreams = emptyList()
    pick.localLoading = false
    pick.pendingSources = 0
    pick.sourcesLoaded = false
    pick.sourcesFailed = false
    remote.groups = emptyList()
    remote.pending = 0
    remote.discoveryFailed = false
    save.queuedSourceId = null
    notice(null)
  }

  // The player above moves on to the episode after the selected one, picked by this detail's rules.
  CatalogueNextOfferEffect(
    api = api,
    bridge = nextBridge,
    seriesId = args.meta.id,
    videos = meta.videos.orEmpty(),
    currentVideo = pick.selectedVideo,
    enabled = access.extras && ui.extras.extras != null,
    hideSpoilers = settings.hideSpoilers,
    offerKey = baseTitle,
    offer = { video, rating ->
      CatalogueNextOffer(
        title = "$baseTitle · ${episodeLine(video)}",
        advance = { selectVideo(video); pick.season = video.season ?: pick.season; armPendingPlay() },
        cancel = { cancelPendingPlay() },
        rating = rating,
      )
    },
  )

  // The deadline starts when OK arms the wait, not when the first stream lands.
  LaunchedEffect(pendingPlay) {
    if (!pendingPlay) return@LaunchedEffect
    delay(PLAY_WHEN_READY_TIMEOUT_MS)
    playTimeoutReached = true
  }

  // Resolves the armed play once every addon answered, or at the deadline with something playable.
  LaunchedEffect(pendingPlay, anyAsking, preferredStream, playTimeoutReached) {
    if (!pendingPlay) return@LaunchedEffect
    // A series opened to play has asked for nothing until its episode is chosen: the wait holds
    // until that episode's own sources answer. Read inside the effect, so the screen grows no local.
    if (args.autoPlay && isSeries && pick.selectedVideo == null) return@LaunchedEffect
    val playable =
      (nextBridge?.carriedRow(rows, titleLanguage, settings.audioLanguage) ?: preferredStream)?.playable == true
    if (anyAsking && !(playTimeoutReached && playable)) return@LaunchedEffect
    // The episode can arrive in the very frame that drew "nothing to ask for". Its own sources then
    // start this effect again, so the empty list is only believed once it has stood for a moment.
    if (!playable) repeat(2) { withFrameNanos { } }
    resolvePendingPlay()
  }

  // A button that disappears while it holds the remote hands it back to Play. The flag is read
  // during composition, before the button is dropped, so losing focus on disposal does not hide it.
  val toLibraryWasFocused = focus.toLibraryFocused
  val startOverWasFocused = focus.startOverFocused
  LaunchedEffect(canQueueActive) {
    if (!canQueueActive && toLibraryWasFocused) {
      focus.toLibraryFocused = false
      runCatching { focus.primary.requestFocus() }
    }
  }
  // A queue request in the air disables the button, so the remote it was holding goes back to Play
  // instead of being left on nothing.
  LaunchedEffect(save.queueBusy) {
    if (save.queueBusy && toLibraryWasFocused) {
      focus.toLibraryFocused = false
      runCatching { focus.primary.requestFocus() }
    }
  }
  // Start over stands beside Play while a position is stored for the row both of them act on.
  LaunchedEffect(forgetKeys.isNotEmpty()) {
    if (forgetKeys.isEmpty() && startOverWasFocused) {
      focus.startOverFocused = false
      runCatching { focus.primary.requestFocus() }
    }
  }

  Box(
    Modifier
      .fillMaxSize()
      .background(Tokens.Bg)
      .onPreviewKeyEvent { event ->
        // DOWN drops into the title's rows from the action row only; inside an open panel it must
        // reach the next source instead.
        if (event.type == KeyEventType.KeyDown && event.key == Key.DirectionDown &&
          !pick.sourcesOpen && !ui.series.open && !ui.titleDownload && focus.actionRowFocused
        ) {
          // A series goes to its seasons first, the way a media-server series does; an episode
          // card off screen could not take the focus at all.
          if (ui.caption.focusLineBelow()) {
            true
          } else if (isSeries && meta.videos.orEmpty().isNotEmpty()) {
            runCatching { focus.season.requestFocus() }.isSuccess || runCatching { focus.row.requestFocus() }.isSuccess
          } else {
            ui.extras.focusFirst()
          }
        } else {
          false
        }
      },
  ) {
    AsyncImage(
      model = imageUrl(meta.background ?: meta.poster),
      contentDescription = null,
      imageLoader = sessionImageLoader(),
      contentScale = ContentScale.Crop,
      modifier = Modifier.fillMaxSize(),
    )
    Box(Modifier.fillMaxSize().background(Brush.horizontalGradient(listOf(Tokens.Bg, Tokens.Bg.copy(alpha = 0.8f), Tokens.Bg.copy(alpha = 0f)))))
    Box(Modifier.fillMaxSize().background(Brush.verticalGradient(listOf(Tokens.Bg.copy(alpha = 0f), Tokens.Bg.copy(alpha = 0.7f), Tokens.Bg))))

    Column(
      modifier = Modifier
        .fillMaxSize()
        .clipToBounds()
        .verticalScroll(ui.extras.scroll)
        .padding(start = 60.dp, top = Tokens.SafeY, end = 60.dp),
      verticalArrangement = Arrangement.spacedBy(9.dp),
    ) {
      Text(
        eyebrow(args.addonName, isSeries).uppercase(),
        color = Tokens.Accent,
        fontSize = 10.sp,
        fontWeight = FontWeight.Bold,
        letterSpacing = 1.8.sp,
      )
      Text(
        meta.name,
        color = Tokens.Text,
        fontSize = 42.sp,
        fontWeight = FontWeight.ExtraBold,
        letterSpacing = (-1.2).sp,
        maxLines = 2,
        overflow = TextOverflow.Ellipsis,
        modifier = Modifier.width(760.dp),
      )
      TitleExtraFacts(
        state = ui.extras,
        name = meta.name,
        metaLine = metaLine(meta, genreLabeler(), LocalConfiguration.current.locales[0]),
        uiLanguage = settings.uiLanguage,
        imdbFallback = meta.ratingText,
      )
      val selectedEpisodeLine = if (isSeries) pick.selectedVideo?.let { episodeLine(it) } else null
      if (selectedEpisodeLine != null) {
        Text(
          selectedEpisodeLine,
          color = Tokens.Muted,
          fontSize = 11.5.sp,
          fontWeight = FontWeight.Medium,
          modifier = Modifier.testTag(TagCatalogEpisode),
        )
      }
      val description = meta.description
      if (description != null) {
        Text(
          description,
          color = Tokens.Text.copy(alpha = 0.82f),
          fontSize = 12.5.sp,
          lineHeight = 18.sp,
          maxLines = 3,
          overflow = TextOverflow.Ellipsis,
          modifier = Modifier.width(700.dp),
        )
      }
      playProgress(
        local = activeStream?.takeIf(Streams::isLocalStream),
        localProgress = pick.localProgress,
        remoteItem = activeRemoteItem,
        remoteRow = remoteRow,
        seriesEpisodeMatches = pick.selectedVideo == null || pick.selectedVideo?.id == resumeEpisode?.id,
        cataloguePosition = storedPosition,
        catalogueDuration = storedDuration,
        catalogueKey = progressKey,
      )?.let { saved ->
        SavedPlaybackProgress(position = saved.position, duration = saved.duration, tag = TagCatalogWatched)
      }
      Spacer(Modifier.height(3.dp))
      DetailActionRow(
        primary = {
          FocusButton(
            text = when {
              pendingPlay -> texts.playWhenReady
              findingSources -> texts.findingSources
              resuming -> stringResource(R.string.tv_resume)
              else -> stringResource(R.string.player_play)
            },
            onClick = { playPressed() },
            kind = FocusButtonKind.Primary,
            leading = if (pendingPlay || findingSources) ({ TvSpinner() }) else null,
            height = DetailActionHeight,
            modifier = Modifier.focusRequester(focus.primary).testTag(TagCatalogPrimary),
          )
        },
        // A stored position is what offers a fresh start beside Play, for the row Play would play.
        startOver = if (forgetKeys.isNotEmpty()) catalogAction(
          TagCatalogStartOver, stringResource(R.string.tv_start_over), ReplayIcon,
          modifier = Modifier.onFocusChanged { focus.startOverFocused = it.isFocused },
        ) { startOverPressed() } else null,
        sources = {
          FocusButton(
            // A lookup that failed counted nothing, so it must not read as "none".
            text = if (sourcesUnread && rows.isEmpty()) stringResource(R.string.sources_heading)
            else stringResource(R.string.tv_sources_count, rows.size.toString()),
            onClick = {
              cancelPendingPlay()
              pick.sourcesOpen = true
            },
            leading = if (anyAsking) ({ TvSpinner() }) else null,
            height = DetailActionHeight,
            modifier = Modifier.focusRequester(focus.sourcesOpener).testTag(TagCatalogSources),
          )
        },
        // A series opens one panel for this episode's chosen source, a season or the whole show.
        toLibrary = when {
          !access.toLibrary -> null
          !args.backend.catalogue -> args.backend.toLibrary(activeStream)?.let { copy ->
            catalogAction(
              TagCatalogToLibrary,
              texts.toLibrary,
              DownloadIcon,
              enabled = !ui.copyBusy && !ui.copyResolving,
              modifier = Modifier
                .focusRequester(focus.libraryOpener)
                .onFocusChanged { focus.toLibraryFocused = it.isFocused },
            ) {
              when (copy) {
                is LibraryCopy.Series -> ui.seriesCopy = copy
                is LibraryCopy.Native -> scope.launch {
                  ui.copyResolving = true
                  ui.copyNotice = null
                  try {
                    ui.copyRequest = resolveLibraryCopy(
                      api,
                      if (copy.sources == null) copy else copy.copy(sources = rows),
                    )
                  } catch (cancelled: CancellationException) {
                    throw cancelled
                  } catch (error: ApiError) {
                    notice(
                      error.serverMessage
                        ?: if (error.failure == ApiFailure.Forbidden) texts.notAllowed else texts.loadError,
                      CatalogNotice.Failure,
                    )
                  } finally {
                    ui.copyResolving = false
                  }
                }
              }
            }
          }
          canQueueActive || seriesBulkAvailable(isSeries, meta.videos) -> catalogAction(
            TagCatalogToLibrary,
            if (queued) texts.queued else texts.toLibrary,
            if (queued) CheckIcon else DownloadIcon,
            enabled = !save.queueBusy,
            modifier = Modifier
              .focusRequester(focus.libraryOpener)
              .focusRequester(ui.series.focus)
              .onFocusChanged { focus.toLibraryFocused = it.isFocused },
          ) {
            if (seriesBulkAvailable(isSeries, meta.videos)) {
              cancelPendingPlay()
              ui.series.open = true
            } else {
              ui.titleDownload = true
            }
          }
          else -> null
        },
        favourite = if (access.favourite) {
          catalogAction(
            TagCatalogFavourite,
            stringResource(if (favourite) R.string.favorite_remove else R.string.favorite_add),
            glyph = if (favourite) "★" else "☆",
          ) { toggleFavourite() }
        } else null,
        addToList = addToListAction(addToList, stringResource(R.string.lists_add_to)),
        titleStatus = titleStatusAction(titleStatus),
        follow = followAction(
          follow,
          stringResource(R.string.follow_follow),
          stringResource(R.string.follow_following),
        ),
        unwatched = if (forgetKeys.isNotEmpty() || marks.filmUnwatchOnly(forgetKeys)) catalogAction(
          TagCatalogForget, stringResource(R.string.media_server_unwatch), EyeOffIcon,
          enabled = ui.forget.busy != args.meta.id,
          modifier = Modifier.focusRequester(focus.forgetOpener),
        ) {
          if (marks.filmUnwatchOnly(forgetKeys)) {
            // This button goes once the film reads as unwatched: hand focus to Play first.
            runCatching { focus.primary.requestFocus() }
            marks.launchMark("title", null, null, false)
          } else {
            ui.forget.panelOpen = true
          }
        } else null,
        // Anything with a row to play can be marked finished: the server then drops it from
        // Continue watching and, for an episode, moves the show on to the next one.
        watched = if (activeStream != null) catalogAction(
          TagCatalogMarkWatched,
          stringResource(R.string.media_server_mark_watched),
          EyeIcon,
        ) {
            val shown = args.meta.id
            if (ui.watchedBusy == shown) return@catalogAction
            val key = ProgressKey.of(streamType, meta.id)
            ui.watchedBusy = shown
            ui.progressWrites += 1
            scope.launch {
              try {
                sent { if (
                  !args.backend.markWatched(
                    api,
                    activeStream,
                    playerTitle,
                    args.meta.poster ?: meta.poster,
                  ) &&
                  args.backend.catalogue
                ) {
                  api.saveProgress(
                    progressKey,
                    1.0,
                    1.0,
                    playerTitle,
                    null,
                    args.meta.poster ?: meta.poster,
                    null,
                    null,
                    final = true,
                  )
                } }
                ui.progressWrites += 1
                if (pick.titleShown != shown) return@launch
                if (!args.backend.catalogue) {
                  ui.episodeProgress = runCatching { args.backend.episodeProgress(api) }
                    .getOrDefault(ui.episodeProgress)
                  pick.localProgress = activeStream?.takeIf(Streams::isLocalStream)?.localPath
                    ?.let { path -> runCatching { api.progress(Progress.libraryKey(path)) }.getOrNull() }
                  activeRemoteItem?.let { item ->
                    remoteProgress.row = VersionProgress.savedState(
                      null,
                      item,
                      { key -> api.progress(key) },
                      { libraryId, itemId -> api.remoteItemState(libraryId, itemId) },
                    )
                    remoteProgress.key = remoteIdentity
                  }
                } else if (isSeries) {
                  entries = runCatching { api.progressList() }.getOrDefault(entries)
                } else {
                  val row = runCatching { api.progress(key) }.getOrNull()
                  if (pick.titleShown == shown) movieProgress = row
                }
                if (pick.titleShown != shown) return@launch
                marks.reload()
                titleStatus.reload()
              } catch (cancelled: CancellationException) {
                throw cancelled
              } catch (error: ApiError) {
                if (pick.titleShown == shown) notice(error.serverMessage ?: texts.actionError, CatalogNotice.Failure)
              } finally {
                if (ui.watchedBusy == shown) ui.watchedBusy = null
              }
            }
        } else null,
        caption = ui.caption,
        modifier = Modifier
          .scrollToTopOnFocus(ui.extras, scope)
          .onFocusChanged { focus.actionRowFocused = it.hasFocus },
        extras = listOfNotNull(
          // Show in library is offered whenever the list holds a copy on disk, not only while that
          // copy is the active pick: it opens the active row's folder when that row is the copy.
          if (showInLibraryFolder(activeStream, rows) != null) {
            catalogAction(
              TagCatalogShowInLibrary,
              stringResource(R.string.library_show_in_library),
              FolderIcon,
            ) { showInLibraryFolder(activeStream, rows)?.let(onShowInLibrary) }
          } else null,
        ),
      )
      activeStream?.let { stream ->
        InspectedTitleTechBlock(
          api = api,
          stream = stream,
          modifier = Modifier.testTag(TagCatalogChosenSource),
          uiLanguage = settings.uiLanguage,
          titleLanguage = titleLanguage,
          preferredLanguage = settings.audioLanguage,
        )
      }
      val shown = message ?: texts.sourcesFailed.takeIf { sourcesUnread && rows.isEmpty() && !pick.sourcesOpen }
      if (shown != null) {
        Text(
          shown,
          color = catalogNoticeColour(if (message == null) CatalogNotice.Failure else noticeKind),
          fontSize = 11.sp,
          modifier = Modifier
            .testTag(TagCatalogMessage)
            .semantics { this[CatalogNoticeKind] = if (message == null) CatalogNotice.Failure else noticeKind },
        )
      }
      val videos = meta.videos.orEmpty()
      if (isSeries && videos.isNotEmpty()) {
        SeriesRows(
          videos = videos,
          season = pick.season,
          onSeason = { pick.season = it },
          resumeEpisode = resumeEpisode,
          focusVideo = pick.selectedVideo ?: nextRelevantEpisode(videos, resumeEpisode),
          seriesPosition = storedPosition,
          seriesDuration = storedDuration,
          imageUrl = imageUrl,
          onSelect = { video ->
            selectVideo(video)
            scope.launch {
              awaitFrame()
              runCatching { focus.primary.requestFocus() }
            }
          },
          focusRequester = focus.row,
          seasonFocus = focus.season,
          extras = ui.extras,
          // A title of the viewer's own keeps every episode's position, as the library detail did.
          cardProgress = if (!args.backend.catalogue) {
            { video -> ownEpisodeProgress(ui.episodeProgress, video.id) }
          } else null,
          cardCompleted = if (!args.backend.catalogue) {
            { video -> marks.episodeWatched(video) ?: ownEpisodeCompleted(ui.episodeProgress, video.id) }
          } else if (marks.active) {
            fun(video: VideoDto): Boolean? = marks.episodeWatched(video)
          } else {
            null
          },
          onLongPress = if (marks.active) {
            { video -> marks.panelFor = video }
          } else {
            null
          },
          returnFocusTo = marks.returnFocusTo,
          onFocusReturned = { marks.returnFocusTo = null },
          hideSpoilers = rememberHideSpoilers(api, args.meta.id),
          seasonPosters = ui.extras.extras?.seasons.orEmpty().seasonPosterMap(),
          ratings = rememberEpisodeRatings(
            api = api,
            seriesId = args.meta.id,
            season = pick.season ?: defaultSeason(videos),
            videos = videos,
            enabled = access.extras && ui.extras.extras != null,
          ),
        )
      }
      if (access.extras) {
        TitleExtrasRows(
          state = ui.extras,
          imageUrl = imageUrl,
          onPerson = onSearchPerson,
          onRelated = onOpenRelated,
          onUpFromRows = {
            runCatching { (if (isSeries) focus.row else focus.primary).requestFocus() }
          },
        )
      }
    }

    marks.panelFor?.let { video ->
      WatchMarksPanel(
        marks = marks,
        video = video,
        videos = meta.videos.orEmpty(),
        onDone = {},
      )
    }

    if (pick.sourcesOpen) {
      // Reopening lands on what the viewer picked; without a pick, on the default.
      val focusIndex = rows.indexOfFirst { it === (chosenStream ?: preferredStream) }.let { if (it >= 0) it else 0 }
      // Like the web, the filter bar is only worth showing once more than one source is offered.
      val chips = sourceFilterChips(filters, lists.options, sourceFilters.profiles)
      SourcesPanel(
        streams = rows,
        focusIndex = focusIndex,
        onChoose = { chooseSource(it) },
        onClose = { closeSources() },
        default = preferredStream,
        chosen = chosenStream,
        anyChosen = chosenStream != null,
        titleLanguage = titleLanguage,
        asking = anyAsking,
        // A failure only stands in for the list when there is nothing to show: a nonempty filtered
        // list is never hidden by a group that failed, which stays a note beside the rows instead.
        failed = (sourcesUnread || remoteFailed) && rows.isEmpty(),
        notices = notices,
        emptyText = emptyText,
        failureText = if (remoteFailed && rows.isEmpty()) remoteFailureText(remoteFailedLabels) else texts.sourcesFailed,
        onRetry = {
          if (pick.titleAway) pick.titleRetry++
          pick.sourcesRetry++
        },
        retryTag = TagCatalogRetry,
        filters = if (totalSources > 1) chips else emptyList(),
        onFilterSelect = { chip, key ->
          sourceFilters.select(chip, key)
        },
        countText = if (totalSources > 1) {
          stringResource(R.string.sources_of_total, rows.size, totalSources)
        } else {
          null
        },
        remoteNote = remoteNotice(remoteFailed, remoteFailedLabels),
        ruleNoteProfileId = sourceFilters.noteProfileId(sortOrders.order),
        awayOrder = if (totalSources > 1 && sortOrders.awayInForce && sourceFilters.isDefaultSort()) {
          stringResource(
            R.string.sources_away_order,
            chips.firstOrNull { it.key == "sort" }?.value.orEmpty(),
          )
        } else {
          null
        },
        initialFocus = focus.sourcesPanel,
      )
    }

    if (save.libraryPanelOpen && access.toLibrary) {
      // The preselection follows the web's `ruleTarget`: the addon's own rule first, then the
      // library the account flagged as its default for this kind, then the first usable one.
      val addonDefault = addons.firstOrNull { it.key == save.pendingLibraryStream?.addonKey }?.defaultLibraryId(streamType)
      val flaggedDefault = libraryCandidates.firstOrNull { if (streamType == "series") it.defaultSeries else it.defaultMovie }?.id
      val preferredLibraryId = addonDefault?.takeIf { id -> libraryCandidates.any { it.id == id } }
        ?: flaggedDefault
        ?: libraryCandidates.firstOrNull()?.id
      val focusIndex = libraryCandidates.indexOfFirst { it.id == preferredLibraryId }.let { if (it >= 0) it else 0 }
      SidePanel(
        title = stringResource(R.string.save_to_library),
        onClose = { save.libraryPanelOpen = false },
        modifier = Modifier.testTag(TagCatalogLibraryPanel),
        initialFocus = focus.libraryPanel,
      ) {
        libraryCandidates.forEachIndexed { index, library ->
          PanelOption(
            text = library.name,
            selected = library.id == preferredLibraryId,
            onClick = {
              val stream = save.pendingLibraryStream
              save.libraryPanelOpen = false
              stream?.let { queueTo(it, DownloadTargetDto(library.id)) }
            },
            modifier = Modifier
              .testTag(libraryOptionTag(library.id))
              .then(if (index == focusIndex) Modifier.focusRequester(focus.libraryPanel) else Modifier),
          )
        }
      }
    }

    if (ui.forget.panelOpen) {
      SidePanel(
        title = stringResource(R.string.tv_forget_title),
        onClose = { ui.forget.panelOpen = false },
        modifier = Modifier.testTag(TagCatalogForgetPanel),
        initialFocus = focus.forgetPanel,
      ) {
        PanelOption(
          text = stringResource(R.string.common_cancel),
          onClick = { ui.forget.panelOpen = false },
          modifier = Modifier.testTag(TagCatalogForgetCancel).focusRequester(focus.forgetPanel),
        )
        PanelOption(
          text = stringResource(R.string.tv_forget_remove),
          onClick = { forgetNow() },
          modifier = Modifier.testTag(TagCatalogForgetRemove),
        )
      }
    }

    ui.copyRequest?.takeIf { access.toLibrary }?.let { request ->
      NativeQueuePanel(
        versions = request.versions,
        libraries = request.destinations.filter {
          it.canWrite && (
            it.type == (if (request.subject.kind == "episode") "series" else "movie") ||
              it.type == "mixed"
            )
        },
        preferred = activeStream,
        busy = ui.copyBusy,
        notice = ui.copyNotice,
        onQueue = { stream, libraryId ->
          if (!ui.copyBusy) {
            ui.copyBusy = true
            ui.copyNotice = null
            scope.launch {
              try {
                api.download(
                  nativeCopyTitle(request.subject),
                  stream.sourceId,
                  request.subject.media(),
                  nativeQueueTarget(stream, libraryId),
                )
                ui.copyRequest = null
                notice(texts.queued, CatalogNotice.Success)
              } catch (cancelled: CancellationException) {
                throw cancelled
              } catch (error: ApiError) {
                ui.copyNotice = error.serverMessage
                  ?: if (error.failure == ApiFailure.Forbidden) texts.notAllowed else texts.loadError
              } finally {
                ui.copyBusy = false
              }
            }
          }
        },
        onClose = {
          ui.copyRequest = null
          ui.copyNotice = null
        },
      )
    }

    ui.seriesCopy?.takeIf { access.toLibrary }?.let { copy ->
      RemoteSeriesBulkHost(
        api = api,
        origin = copy.origin,
        title = copy.title,
        loadDestinations = api::libraries,
        onQueued = { added, skipped ->
          ui.seriesCopy = null
          notice(bulkQueuedText(context.resources, added, skipped), CatalogNotice.Success)
        },
        onClose = { ui.seriesCopy = null },
        onThisEpisode = copy.selected?.let { selected ->
          {
            ui.seriesCopy = null
            scope.launch {
              ui.copyResolving = true
              try {
                ui.copyRequest = resolveLibraryCopy(api, selected)
              } catch (cancelled: CancellationException) {
                throw cancelled
              } catch (error: ApiError) {
                notice(
                  error.serverMessage
                    ?: if (error.failure == ApiFailure.Forbidden) texts.notAllowed else texts.loadError,
                  CatalogNotice.Failure,
                )
              } finally {
                ui.copyResolving = false
              }
            }
          }
        },
        thisEpisodeLabel = pick.selectedVideo?.let(::episodeLine),
      )
    }

    if (ui.series.open && access.toLibrary) {
      // The batch carries the title and its artwork, and the addon's own destination unless the
      // viewer picks another library inside the panel.
      SeriesDownloadPanel(
        api = api,
        type = streamType,
        title = baseTitle,
        origin = BulkOrigin.Catalogue(
          videos = meta.videos.orEmpty(),
          media = BulkMediaDto(
            id = meta.id,
            metaType = streamType,
            poster = args.meta.poster ?: meta.poster,
            background = args.meta.background ?: args.meta.poster ?: meta.background,
          ),
        ),
        selected = pick.selectedVideo,
        settings = settings,
        addons = addons,
        libraries = save.libraries,
        onQueued = { added, skipped ->
          ui.series.open = false
          val addedText = context.resources.getQuantityString(R.plurals.episodes_bulk_added, added, added)
          val skippedText = if (skipped > 0) {
            " " + context.resources.getQuantityString(R.plurals.episodes_bulk_skipped, skipped, skipped)
          } else {
            ""
          }
          notice(addedText + skippedText, CatalogNotice.Success)
        },
        onClose = { ui.series.open = false },
        onThisEpisode = if (canQueueActive) ({
          // The chosen-source panel takes focus over, so closing this one must not pull it back.
          ui.series.wasOpen = false
          ui.series.open = false
          ui.titleDownload = true
        }) else null,
        thisEpisodeLabel = pick.selectedVideo?.let(::episodeLine),
      )
    }

    if (ui.titleDownload && activeStream != null && access.toLibrary) {
      TitleDownloadPanel(
        api = api,
        type = streamType,
        title = baseTitle,
        catalogueId = meta.id,
        video = if (isSeries) pick.selectedVideo else null,
        stream = activeStream,
        // ↓ saves the selected source in one press; the rules sit below it in the same panel.
        explicitPick = true,
        media = BulkMediaDto(
          id = meta.id,
          metaType = streamType,
          poster = args.meta.poster ?: meta.poster,
          background = args.meta.background ?: args.meta.poster ?: meta.background,
        ),
        settings = settings,
        addons = addons,
        libraries = save.libraries,
        opener = focus.libraryOpener,
        openerScope = scope,
        onUseSelected = {
          ui.titleDownload = false
          queue(activeStream)
          // The library list takes the remote itself. Every other result waits until the button
          // can hold it again, so an in-flight job is not asked to focus while it is disabled.
          if (!save.libraryPanelOpen) {
            scope.launch {
              snapshotFlow { save.queueBusy }.first { !it }
              awaitFrame()
              runCatching { focus.libraryOpener.requestFocus() }
            }
          }
        },
        onQueued = { added, skipped ->
          ui.titleDownload = false
          notice(bulkQueuedText(context.resources, added, skipped), CatalogNotice.Success)
        },
        onClose = { ui.titleDownload = false },
      )
    }
    CatalogFollowPanelHost(
      state = follow,
      api = api,
      metaId = args.meta.id,
      title = baseTitle,
      poster = args.meta.poster ?: meta.poster,
      addonKey = args.addonKey ?: activeStream?.addonKey?.takeIf { it.isNotBlank() },
      selected = pick.selectedVideo,
      videos = meta.videos.orEmpty(),
      settings = settings,
      libraries = save.libraries,
      onNotice = { text, kind -> notice(text, kind) },
    )
    AddToListPanelHost(
      state = addToList,
      api = api,
      type = args.type,
      titleId = args.meta.id,
      title = baseTitle,
      year = meta.yearText,
      poster = args.meta.poster ?: meta.poster,
      onNotice = { text, kind -> notice(text, kind) },
    )
    TitleStatusPanelHost(titleStatus, baseTitle) { text, kind -> notice(text, kind) }
  }
}

/** The type line over the title: `Movie · Cinemeta`, or just `Movie` for a title with no addon. */
@Composable
private fun eyebrow(addonName: String, series: Boolean): String =
  if (addonName.isBlank()) {
    stringResource(if (series) R.string.catalog_type_series else R.string.catalog_type_movie)
  } else {
    stringResource(if (series) R.string.tv_detail_eyebrow_series else R.string.tv_detail_eyebrow_movie, addonName)
  }

/** The selected episode under the title: the card's `S1 · E1` label and the episode's name. */
internal fun episodeLine(video: VideoDto): String {
  val name = video.title ?: video.name
  return listOfNotNull(video.numbered, name?.takeIf { it.isNotBlank() })
    .joinToString(" · ")
    .ifEmpty { video.label }
}

internal fun formatSize(size: Double?): String? = when {
  size == null -> null
  size >= 1e9 -> String.format(Locale.getDefault(), "%.1f GB", size / 1e9)
  size >= 1e6 -> String.format(Locale.getDefault(), "%.0f MB", size / 1e6)
  size > 0 -> String.format(Locale.getDefault(), "%.0f kB", size / 1e3)
  else -> null
}

internal fun metaLine(meta: MetaDto, genre: (String) -> String = { it }, locale: Locale = Locale.getDefault()): String {
  val parts = mutableListOf<String>()
  meta.yearText?.let(parts::add)
  meta.genres?.take(3)?.let { genres -> parts.addAll(genres.map(genre)) }
  runtimeLabel(meta.runtime, locale)?.let(parts::add)
  meta.ratingText?.let { parts.add("★ $it") }
  return parts.joinToString(" · ")
}

internal fun mergeMeta(summary: MetaDto, detail: MetaDto): MetaDto = summary.copy(
  // A card that knows only an episode's caption opens the series without a name of its own.
  name = summary.name.ifEmpty { detail.name },
  poster = detail.poster ?: summary.poster,
  background = detail.background ?: summary.background,
  description = detail.description ?: summary.description,
  releaseInfo = detail.releaseInfo ?: summary.releaseInfo,
  nameLanguage = detail.nameLanguage ?: summary.nameLanguage,
  year = detail.year ?: summary.year,
  genres = detail.genres ?: summary.genres,
  videos = detail.videos ?: summary.videos,
  language = detail.language ?: summary.language,
  runtime = detail.runtime ?: summary.runtime,
  imdbRating = detail.imdbRating ?: summary.imdbRating,
)

internal fun localizedTitle(summary: MetaDto, detail: MetaDto, language: String?): String =
  if (detail.nameLanguage != null && detail.nameLanguage == language) detail.name.ifEmpty { summary.name } else summary.name.ifEmpty { detail.name }

internal fun mediaFor(meta: MetaDto, args: CatalogDetailArgs, video: VideoDto?, settings: SettingsResponse): MediaDto {
  val poster = args.meta.poster ?: meta.poster
  val background = args.meta.background ?: poster ?: meta.background
  val title = localizedTitle(args.meta, meta, settings.uiLanguage)
  val metaType = meta.type ?: args.type
  return if (video != null) {
    MediaDto(
      kind = "episode",
      title = title,
      id = meta.id,
      metaType = metaType,
      poster = poster,
      background = background,
      season = video.season,
      episode = video.episode,
      episodeTitle = video.title ?: video.name,
    )
  } else {
    MediaDto(
      kind = "movie",
      title = title,
      year = movieYear(args.meta, meta),
      id = meta.id,
      metaType = metaType,
      poster = poster,
      background = background,
    )
  }
}

internal fun movieYear(summary: MetaDto, detail: MetaDto): Int? {
  val raw = (summary.releaseInfo ?: summary.yearText ?: detail.releaseInfo ?: detail.yearText)?.take(4) ?: return null
  val year = raw.toIntOrNull() ?: return null
  return year.takeIf { it in 1900..2100 }
}

/** Seasons with 0 (specials) last. */
internal fun seasonsOf(videos: List<VideoDto>): List<Int> =
  videos.mapNotNull { it.season }.distinct().sortedWith(compareBy({ if (it == 0) 1 else 0 }, { it }))

internal fun defaultSeason(videos: List<VideoDto>): Int? {
  val seasons = seasonsOf(videos)
  return seasons.firstOrNull { it > 0 } ?: seasons.firstOrNull()
}

internal fun orderedEpisodes(videos: List<VideoDto>): List<VideoDto> {
  val seasons = seasonsOf(videos)
  return seasons.flatMap { value -> videos.filter { it.season == value }.sortedBy { it.episode ?: Int.MAX_VALUE } }
}

/** The release day of an episode as `yyyy-MM-dd`, comparably ordered; null when it says nothing. */
internal fun releasedDate(video: VideoDto): String? {
  val date = (video.released ?: return null).take(10)
  return date.takeIf { Regex("^\\d{4}-\\d{2}-\\d{2}$").matches(it) }
}

internal fun utcToday(): String {
  val format = java.text.SimpleDateFormat("yyyy-MM-dd", Locale.US)
  format.timeZone = java.util.TimeZone.getTimeZone("UTC")
  return format.format(java.util.Date())
}

/** The episode after the last watched one, skipping anything not released yet; else the first. */
internal fun nextRelevantEpisode(videos: List<VideoDto>, lastWatched: VideoDto?, today: String = utcToday()): VideoDto? {
  if (videos.isEmpty()) return null
  val ordered = orderedEpisodes(videos)
  val released = { video: VideoDto -> (releasedDate(video) ?: "0000-01-01") <= today }
  val index = ordered.indexOfFirst { lastWatched != null && it.id != null && it.id == lastWatched.id }
  val after = if (index >= 0) ordered.drop(index + 1) else emptyList()
  return after.firstOrNull(released) ?: ordered.firstOrNull(released)
}

internal fun firstReleased(videos: List<VideoDto>, today: String = utcToday()): VideoDto? =
  orderedEpisodes(videos).firstOrNull { (releasedDate(it) ?: "0000-01-01") <= today }

private fun remoteEpisodeChoice(loaded: RemoteEpisodes?, wanted: ResumeEpisode?): VideoDto? {
  val card = loaded?.resume?.firstOrNull { resume ->
    resume.itemType == "episode" &&
      loaded.videos.any { it.id == remoteVideoId(resume.libraryId, resume.itemId) }
  }
  return Resume.resumeVideo(loaded?.videos, wanted)
    ?: loaded?.videos?.firstOrNull { it.id == card?.let { remoteVideoId(it.libraryId, it.itemId) } }
    ?: firstReleased(loaded?.videos.orEmpty())
}

/** The stored row of one series, from the field first and from the key second. */
internal fun seriesEntry(entries: List<ProgressEntryDto>, metaId: String): ProgressEntryDto? =
  entries.firstOrNull { it.series?.id == metaId }
    ?: entries.firstOrNull { it.key.startsWith("series:") && Resume.resumeTarget(it).meta.id == metaId }

/** The Forget flow's three flags, in one object: this screen is one composable close to the
 *  limit ART can verify, so each extra local would risk a VerifyError on a real device. */
private class ForgetState {
  var panelOpen by mutableStateOf(false)
  var wasOpen by mutableStateOf(false)
  /** The title whose positions are being forgotten; another one may be opened meanwhile. */
  var busy by mutableStateOf<String?>(null)
  /** The title already forgotten: its card's own keys stop counting. */
  var done by mutableStateOf<String?>(null)
}

/** A catalogue series offers season and whole-show downloads whichever source is active. */
private fun seriesBulkAvailable(isSeries: Boolean, videos: List<VideoDto>?): Boolean =
  isSeries && !videos.isNullOrEmpty()

/** The series-download panel's flags and its opener's focus, in one object: this screen is one
 *  composable close to the limit ART can verify, so every extra local risks a VerifyError. */
private class SeriesDownloadState {
  var open by mutableStateOf(false)
  var wasOpen by mutableStateOf(false)
  val focus = FocusRequester()
}

/** The screen's fixed labels, read together so the composable keeps one local instead of ten; the
 *  interface is translated, so they are resolved in composition and passed down as plain strings. */
private data class DetailTexts(
  val queued: String,
  val waiting: String,
  val notAllowed: String,
  val noLibrary: String,
  val torrent: String,
  val noSources: String,
  val loadError: String,
  val sourcesFailed: String,
  val actionError: String,
  val toLibrary: String,
  val findingSources: String,
  val playWhenReady: String,
)

@Composable
private fun detailTexts(): DetailTexts = DetailTexts(
  queued = stringResource(R.string.save_queued),
  waiting = stringResource(R.string.downloads_waiting_debrid),
  notAllowed = stringResource(R.string.err_download_library_not_allowed),
  noLibrary = stringResource(R.string.tv_no_library_to_save),
  torrent = stringResource(R.string.err_torrent_not_playable),
  noSources = stringResource(R.string.sources_none),
  loadError = stringResource(R.string.tv_load_error),
  sourcesFailed = stringResource(R.string.player_sources_failed),
  actionError = stringResource(R.string.tv_err_generic),
  toLibrary = stringResource(R.string.save_to_library),
  findingSources = stringResource(R.string.tv_finding_sources),
  playWhenReady = stringResource(R.string.tv_play_when_ready),
)

/** The focus requesters the screen hands the remote between and the three flags that say which
 *  action holds it, in one object so the screen keeps a single local for all eleven. */
private class DetailFocus {
  val primary = FocusRequester()
  val row = FocusRequester()
  val season = FocusRequester()
  val sourcesOpener = FocusRequester()
  val sourcesPanel = FocusRequester()
  val libraryOpener = FocusRequester()
  val libraryPanel = FocusRequester()
  val forgetPanel = FocusRequester()
  val forgetOpener = FocusRequester()
  var actionRowFocused by mutableStateOf(false)
  var toLibraryFocused by mutableStateOf(false)
  var startOverFocused by mutableStateOf(false)
}

/** Everything the detail screen keeps besides its data, in one object so the screen holds a single
 *  local for it: the Forget flow, the series-download panel and the focused action's caption. */
private class DetailUiState {
  /** Every episode's stored position, re-read on return. */
  var episodeProgress by mutableStateOf<Map<String, ProgressDto>>(emptyMap())
  var copyRequest by mutableStateOf<NativeCopyRequest?>(null)
  var copyResolving by mutableStateOf(false)
  var copyBusy by mutableStateOf(false)
  var copyNotice by mutableStateOf<String?>(null)
  var copyWasOpen by mutableStateOf(false)
  var seriesCopy by mutableStateOf<LibraryCopy.Series?>(null)
  var seriesCopyWasOpen by mutableStateOf(false)
  val forget = ForgetState()
  val series = SeriesDownloadState()
  val caption = ActionCaption()
  val extras = TitleExtrasState()
  /** The ↓ button's panel for this film or the selected episode. */
  var titleDownload by mutableStateOf(false)
  /** The title being marked watched. */
  var watchedBusy by mutableStateOf<String?>(null)
  /** Goes up around every change of a stored position, so that a slow read knows it is out of date. */
  var progressWrites = 0
}

/** One remote library's matched versions of the open title or episode, and whether it failed. */
data class RemoteMatch(
  val libraryId: String,
  val provider: String,
  val libraryName: String,
  val streams: List<StreamDto> = emptyList(),
  val failed: Boolean = false,
) {
  fun label(unknownProviderLabel: String = UNKNOWN_MEDIA_SERVER_LABEL): String =
    mediaServerJoinedLabel(provider, libraryName, unknownProviderLabel)
  fun group(): Streams.RemoteGroup = Streams.RemoteGroup(libraryId, provider, libraryName, streams)
}

/** The remote source groups of one title or episode, in one object so the screen keeps a single
 *  local: the libraries it found, the groups that answered, whether discovery failed, how many
 *  are still owed and the request generation a late answer is checked against. */
private class RemoteSourcesState {
  var libraries by mutableStateOf<List<RemoteLibraryDto>>(emptyList())
  var groups by mutableStateOf<List<RemoteMatch>>(emptyList())
  var discoveryFailed by mutableStateOf(false)
  var pending by mutableIntStateOf(0)
  var request by mutableIntStateOf(0)
  /** The title or episode the groups belong to, so a retry of the same one can keep them. */
  var key: String? = null
  var episodes by mutableStateOf<RemoteEpisodes?>(null)
}

/** The local remote-state row and the identity/generation it was read for. */
private class RemoteProgressState {
  var key: List<String>? by mutableStateOf<List<String>?>(null)
  var row: RemoteItemStateDto? by mutableStateOf<RemoteItemStateDto?>(null)
  var preferred: List<String>? by mutableStateOf<List<String>?>(null)
  var loading by mutableStateOf(false)
  var request by mutableIntStateOf(0)
}

/** The sources list, the pick made from it and its Sources panel, plus the episode pick that
 *  selects them, in one object so the screen keeps a single local for all of them: this composable
 *  sits close to the limit ART can verify, and every delegate here used to cost a register. */
private class SourcePickState {
  var streams by mutableStateOf<List<StreamDto>>(emptyList())
  var localStreams by mutableStateOf<List<StreamDto>>(emptyList())
  var localLoading by mutableStateOf(false)
  var localProgress by mutableStateOf<ProgressDto?>(null)
  var localRequest by mutableIntStateOf(0)
  var pendingSources by mutableIntStateOf(0)
  var sourcesLoaded by mutableStateOf(false)
  var sourcesFailed by mutableStateOf(false)
  /** The server itself did not answer, so the lookup is worth repeating once it does. */
  var sourcesAway by mutableStateOf(false)
  var titleAway by mutableStateOf(false)
  var titleShown: String? = null
  var titleReading by mutableStateOf(false)
  val titleRead get() = !titleReading && !titleAway
  val sourcesRead get() = sourcesSettled && !sourcesFailed
  /** Everybody answered, if only with a failure: a copy from a media server still needs renewing. */
  val sourcesSettled get() = sourcesLoaded && pendingSources == 0 && !localLoading && !sourcesAway
  /** The viewer picked this episode; reading the title again must not move them off it. */
  var episodeChosen = false
  /** A part of the lookup was lost with the server, rather than answered with nothing. */
  var lookupLost = false
  /** An addon failed while the server was there, so asking again is up to the viewer. */
  var addonFailed = false

  /** Rows that did arrive are worth more than a fresh start, so only an empty lookup has failed. */
  fun settle() {
    if (!(lookupLost || addonFailed) || !sourcesLoaded || pendingSources > 0 || localLoading) return
    if (Streams.offeredStreams(streams).isNotEmpty() || localStreams.isNotEmpty()) return
    sourcesFailed = true
    sourcesAway = lookupLost
  }
  var titleRetry by mutableIntStateOf(0)
  var sourcesRetry by mutableIntStateOf(0)
  var selectedVideo by mutableStateOf<VideoDto?>(null)
  var season by mutableStateOf<Int?>(null)
  var selectedStream by mutableStateOf<StreamDto?>(null)
  var pickedStream by mutableStateOf(false)
  var chosenInPanel by mutableStateOf(false)
  var sourcesOpen by mutableStateOf(false)
  var sourcesWasOpen by mutableStateOf(false)
  var closeToPlay by mutableStateOf(false)
  /** The loading count the last repick saw: answers that land as the loading ends still count. */
  var pendingBefore = 0
  private var lastOrderSignature: String? = null
  var orderChanged = false

  /** Notes a change of the order in force for the repick effect, which clears it once it has
   *  acted. Composition only ever raises the flag: a recomposition that lands before the effect
   *  runs must not lower it, or a late away answer would never move an automatic pick. */
  fun trackOrders(signature: String, followingDefault: Boolean) {
    if (lastOrderSignature != null && lastOrderSignature != signature && followingDefault) orderChanged = true
    lastOrderSignature = signature
  }

  /** Play's pick under the home order when the away order leaves nothing to start: the same
   *  visible rows (the viewer's addon and language filters kept), arranged by the home order. */
  fun homeFallback(
    filters: Streams.StreamFilters,
    preferRemote: Boolean,
    homeSort: String?,
    profileIds: List<String>,
    addons: List<AddonDto>,
    settings: SettingsResponse,
    metaLanguage: String?,
    remoteGroups: List<RemoteMatch>,
    unknownProviderLabel: String,
    awayInForce: Boolean,
    followingDefault: Boolean,
  ): (() -> StreamDto?)? {
    if (!awayInForce || !followingDefault) return null
    return Streams.homeFallback(filters, homeSort, profileIds) { homeFilters ->
      val rows = Streams.sourceLists(
        streams = streams,
        addons = addons,
        filters = homeFilters,
        preferredLanguage = settings.audioLanguage ?: "en",
        showTorrents = settings.realDebridConfigured,
        metaLanguage = metaLanguage,
        local = localStreams,
        remote = remoteGroups.map { it.group() },
        unknownProviderLabel = unknownProviderLabel,
      ).rows
      Streams.remoteFirst(rows, preferRemote)
    }
  }
}

/**
 * Lists the source Play would start again, from the one addon or library it came from, and puts the
 * answer in place of the rows it renews. Nothing on the screen says so. Another row chosen later is
 * looked up by the player the same way. Returns false when no answer came.
 */
private suspend fun renewDetailSources(
  api: TvApi,
  args: CatalogDetailArgs,
  type: String,
  id: String,
  name: String?,
  active: StreamDto?,
  addonsAllowed: Boolean,
  pick: SourcePickState,
  remote: RemoteSourcesState,
  save: LibrarySaveState,
): Boolean {
  val video = pick.selectedVideo
  val request = pick.localRequest
  val remoteRequest = remote.request
  suspend fun <T> read(call: suspend () -> T): T? = try {
    call()
  } catch (cancelled: CancellationException) {
    throw cancelled
  } catch (_: ApiError) {
    null
  }
  fun take(fresh: List<StreamDto>, place: () -> Unit) {
    if (fresh.isEmpty() || pick.selectedVideo !== video || pick.localRequest != request) return
    // The rows and the pick made from them change together, or Play would lose its row in between.
    Snapshot.withMutableSnapshot {
      place()
      val chosen = pick.selectedStream ?: return@withMutableSnapshot
      val renewed = fresh.firstOrNull { sameSource(chosen, it) } ?: return@withMutableSnapshot
      if (save.queuedSourceId == chosen.sourceId) save.queuedSourceId = renewed.sourceId
      pick.selectedStream = renewed
    }
  }
  if (!args.backend.catalogue) {
    val own = read { args.backend.ownRows(api, id) } ?: return false
    take(own) { pick.localStreams = renewedGroup(pick.localStreams, own) { true } }
    return true
  }
  // A local copy is started by its path, so its row never grows old.
  if (active == null || Streams.isLocalStream(active)) return true
  val libraryId = active.remoteItem?.libraryId
  val addonKey = active.addonKey?.takeIf { it.isNotBlank() }
  if (libraryId != null) {
    val matched = read {
      withTimeoutOrNull(REMOTE_MATCH_TIMEOUT_MS) { api.remoteMatchedStreams(libraryId, type, id, nameHint = name) }
    } ?: return false
    val fresh = withOriginVersions(api, originFor(args, id), libraryId, matched).orEmpty()
    take(fresh) {
      if (remote.request == remoteRequest) {
        remote.groups = remote.groups.map { if (it.libraryId == libraryId) it.copy(streams = fresh, failed = false) else it }
      }
    }
  } else if (addonsAllowed && addonKey != null) {
    val fresh = read { api.streams(type, id, addonKey) } ?: return false
    take(fresh) { pick.streams = renewedGroup(pick.streams, fresh) { it.addonKey == addonKey } }
  }
  return true
}

/** The save-to-library flow a pick feeds: the libraries, the panel that chooses one, the stream a
 *  queued job belongs to and the single queue slot, in one object for the same reason as above. */
private class LibrarySaveState {
  var libraries by mutableStateOf<List<LibraryDto>>(emptyList())
  var librariesLoaded by mutableStateOf(false)
  var libraryPanelOpen by mutableStateOf(false)
  var pendingLibraryStream by mutableStateOf<StreamDto?>(null)
  var libraryWasOpen by mutableStateOf(false)
  var queuedSourceId by mutableStateOf<String?>(null)
  var queueBusy by mutableStateOf(false)
}

/** The group a stream belongs to, for the caption: the library for a local copy, `provider ·
 *  library` for a remote version, the addon otherwise. */
internal fun sourceGroupName(stream: StreamDto, unknownProviderLabel: String = UNKNOWN_MEDIA_SERVER_LABEL): String? = when {
  Streams.isLocalStream(stream) -> stream.libraryName
  Streams.isRemoteStream(stream) -> mediaServerJoinedLabel(stream.provider, stream.libraryName, unknownProviderLabel)
  else -> stream.addonName
}.takeIf { !it.isNullOrBlank() }

/** The stored position behind what Play would play, with the one key Mark as unwatched clears. */
internal class PlayProgress(val position: Double, val duration: Double, val key: String)

/**
 * One action of the catalogue's own row. Built here rather than inline in the screen's body: that
 * composable sits at the limit of the registers Android's verifier allows.
 */
private fun catalogAction(
  tag: String,
  label: String,
  icon: ImageVector? = null,
  glyph: String = "",
  enabled: Boolean = true,
  modifier: Modifier = Modifier,
  onClick: () -> Unit,
): DetailAction = DetailAction(
  label = label,
  icon = icon,
  onClick = onClick,
  tag = tag,
  enabled = enabled,
  glyph = glyph,
  modifier = modifier,
)

/**
 * The stored position of the row Play would play, with the key it is stored under: a copy on disk
 * its own key, a media-server version the title's catalogue key, every other row that key too. Null
 * when the position the detail read belongs to another row -- another version, another episode --
 * or to nothing at all, so the watched bar, Start over and Mark as unwatched all agree.
 *
 * A function rather than a local: this screen is one composable close to the limit of the registers
 * Android's verifier allows.
 */
internal fun playProgress(
  local: StreamDto?,
  localProgress: ProgressDto?,
  remoteItem: RemoteItemContext?,
  remoteRow: RemoteItemStateDto?,
  seriesEpisodeMatches: Boolean,
  cataloguePosition: Double,
  catalogueDuration: Double,
  catalogueKey: String,
): PlayProgress? = when {
  local != null -> local.localPath?.takeIf { it.isNotBlank() }?.let { path ->
    localProgress?.takeIf { it.position > 0.0 }
      ?.let { PlayProgress(it.position, it.duration, Progress.libraryKey(path)) }
  }
  // Only the version that stored the position owns it, and never an item marked watched.
  remoteItem != null -> remoteRow
    ?.takeIf { !it.watched && it.mediaSourceId != null && it.mediaSourceId == remoteItem.mediaSourceId }
    ?.takeIf { it.position > 0.0 }
    ?.let { PlayProgress(it.position, it.duration, catalogueKey) }
  seriesEpisodeMatches -> cataloguePosition.takeIf { it > 0.0 }
    ?.let { PlayProgress(it, catalogueDuration, catalogueKey) }
  else -> null
}

/** The library folder Show in library opens: the active row's own when that row is a copy on disk,
 *  else the first copy the list holds. Null when the list holds no copy on disk at all. */
internal fun showInLibraryFolder(active: StreamDto?, rows: List<StreamDto>): String? {
  val copies = rows.filter { Streams.isLocalStream(it) && it.localPath != null }
  val chosen = active?.takeIf { Streams.isLocalStream(it) && it.localPath != null } ?: copies.firstOrNull()
  return chosen?.localPath?.substringBeforeLast('/', "")
}

/** The remote failure line: which libraries could not be reached, else a plain failure. */
@Composable
internal fun remoteNotice(failed: Boolean, labels: List<String>): String? = when {
  !failed -> null
  labels.isEmpty() -> stringResource(R.string.media_server_error)
  else -> stringResource(R.string.media_server_group_failed, labels.joinToString(", "))
}

/** The failure text for the panel's own block when only the remote groups failed. */
@Composable
internal fun remoteFailureText(labels: List<String>): String =
  if (labels.isEmpty()) stringResource(R.string.media_server_error)
  else stringResource(R.string.media_server_group_failed, labels.joinToString(", "))

/** The title as a phone or another member of a party would open it. */
internal fun namedTitle(type: String, id: String, episode: VideoDto?): LiveTitle.Title? = when {
  type != "series" -> LiveTitle.Title(type, id)
  episode?.season == null || episode.episode == null -> null
  else -> LiveTitle.Title(type, id, episode.season, episode.episode)
}
