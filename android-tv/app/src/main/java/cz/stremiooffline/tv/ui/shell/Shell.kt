package cz.stremiooffline.tv.ui.shell

import android.os.SystemClock
import cz.stremiooffline.tv.ui.LocalChildAccount
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.focusGroup
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusDirection
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusProperties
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
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.Border
import androidx.tv.material3.ClickableSurfaceDefaults
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.tv.material3.Icon
import androidx.tv.material3.Surface
import androidx.tv.material3.Text
import cz.stremiooffline.tv.R
import cz.stremiooffline.tv.catalog.Streams
import cz.stremiooffline.tv.data.ApiError
import cz.stremiooffline.tv.data.AvatarDto
import cz.stremiooffline.tv.data.ProfileApi
import cz.stremiooffline.tv.data.TvApi
import cz.stremiooffline.tv.data.SearchScope
import cz.stremiooffline.tv.data.TitlePersonDto
import cz.stremiooffline.tv.data.TitleRowDto
import cz.stremiooffline.tv.data.DownloadTargetDto
import cz.stremiooffline.tv.data.LibraryDto
import cz.stremiooffline.tv.data.MediaDto
import cz.stremiooffline.tv.data.MetaDto
import cz.stremiooffline.tv.data.NetworkPlace
import cz.stremiooffline.tv.data.RelatedTitleDto
import cz.stremiooffline.tv.data.TvPreferences
import cz.stremiooffline.tv.data.installPermission
import cz.stremiooffline.tv.diagnostics.AppLog
import cz.stremiooffline.tv.diagnostics.CrashReporter
import cz.stremiooffline.tv.ui.components.BrandMark
import cz.stremiooffline.tv.ui.components.LocalOpenCatalogue
import cz.stremiooffline.tv.ui.components.outlineIcon
import cz.stremiooffline.tv.ui.catalog.CatalogDetailArgs
import cz.stremiooffline.tv.ui.catalog.CatalogDetailScreen
import cz.stremiooffline.tv.ui.catalog.CatalogRef
import cz.stremiooffline.tv.ui.catalog.LocalPlayerCovers
import cz.stremiooffline.tv.ui.catalog.CatalogueNextBridge
import cz.stremiooffline.tv.playback.CatalogueNext
import cz.stremiooffline.tv.ui.catalog.CatalogScreen
import cz.stremiooffline.tv.ui.catalog.OfferedSources
import cz.stremiooffline.tv.ui.catalog.remoteResumeCards
import cz.stremiooffline.tv.ui.catalog.SearchScreen
import cz.stremiooffline.tv.ui.detail.DetailData
import cz.stremiooffline.tv.ui.detail.AddonRowArgs
import cz.stremiooffline.tv.ui.detail.AddonRowScreen
import cz.stremiooffline.tv.ui.detail.LocalAddonRowOpener
import cz.stremiooffline.tv.ui.detail.LocalAddonRowRestoreKey
import cz.stremiooffline.tv.ui.detail.LocalAddonRowTitleOpener
import cz.stremiooffline.tv.ui.detail.initialRemoteMetadata
import cz.stremiooffline.tv.ui.detail.personKey
import cz.stremiooffline.tv.ui.detail.PlayTarget
import cz.stremiooffline.tv.ui.detail.RemoteDetailData
import cz.stremiooffline.tv.ui.detail.remoteExtrasIdentity
import cz.stremiooffline.tv.ui.detail.remoteMetadataNeedsItem
import cz.stremiooffline.tv.ui.detail.resolveRemoteMetadata
import cz.stremiooffline.tv.ui.downloads.DownloadsScreen
import cz.stremiooffline.tv.ui.downloads.hasActiveDownloads
import cz.stremiooffline.tv.ui.favorites.FavoritesRoute
import cz.stremiooffline.tv.ui.home.HomeAction
import cz.stremiooffline.tv.ui.home.HomeSectionTarget
import cz.stremiooffline.tv.ui.home.HomeScreen
import cz.stremiooffline.tv.ui.idle.IdleHost
import cz.stremiooffline.tv.ui.library.LibraryRoute
import cz.stremiooffline.tv.ui.lists.ListsRoute
import cz.stremiooffline.tv.ui.player.LibraryPlaySources
import cz.stremiooffline.tv.ui.player.PlayerScreen
import cz.stremiooffline.tv.ui.resume.ResumeRoute
import cz.stremiooffline.tv.ui.search.GlobalSearchScreen
import cz.stremiooffline.tv.ui.search.SearchPreset
import cz.stremiooffline.tv.ui.search.SourceClass
import cz.stremiooffline.tv.ui.search.toPreset
import cz.stremiooffline.tv.ui.person.PersonArgs
import cz.stremiooffline.tv.ui.person.PersonScreen
import cz.stremiooffline.tv.ui.profiles.ProfileSwitcherScreen
import cz.stremiooffline.tv.ui.profiles.ProfileSwitcherViewModel
import cz.stremiooffline.tv.ui.profiles.AvatarPickerScreen
import cz.stremiooffline.tv.ui.profiles.ProfileFace
import cz.stremiooffline.tv.ui.settings.SettingsRoute
import cz.stremiooffline.tv.ui.settings.openInstallPermissionSettings
import cz.stremiooffline.tv.ui.theme.Tokens
import cz.stremiooffline.tv.ui.theme.appBackground
import cz.stremiooffline.tv.live.LiveReceiverEffects
import cz.stremiooffline.tv.live.LocalLiveReceiver
import cz.stremiooffline.tv.live.rememberLiveReceiver
import cz.stremiooffline.tv.update.LocalUpdates
import cz.stremiooffline.tv.update.NoUpdates
import cz.stremiooffline.tv.update.UpdateState
import cz.stremiooffline.tv.update.UpdateOfferPanel
import cz.stremiooffline.tv.update.versionOrNull
import cz.stremiooffline.tv.watchnext.WatchNextEffects
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import java.util.concurrent.atomic.AtomicBoolean

enum class Section(val route: String) {
  Search("search"),
  Home("home"),
  Catalog("catalog"),
  Library("library"),
  Resume("resume"),
  Favorites("favorites"),
  Lists("lists"),
  Downloads("downloads"),
  Account("account"),
}

/** `startView` from GET /api/settings; an absent or unknown one starts on Home. */
fun startSection(startView: String?): Section = when (startView) {
  "catalog" -> Section.Catalog
  "library" -> Section.Library
  else -> Section.Home
}

private val Section.labelRes: Int
  get() = when (this) {
    Section.Search -> R.string.tv_nav_search
    Section.Home -> R.string.nav_home
    Section.Catalog -> R.string.nav_catalog
    Section.Library -> R.string.nav_library
    Section.Resume -> R.string.nav_resume
    Section.Favorites -> R.string.nav_favorites
    Section.Lists -> R.string.nav_lists
    Section.Downloads -> R.string.nav_downloads
    Section.Account -> R.string.nav_settings
  }

const val TAG_RAIL_PREFIX = "rail_"

private enum class SearchOrigin { Rail, Catalog, Library }
private enum class CatalogReturnOrigin { Local, Remote }

/** The rail item of the section on screen, which LEFT out of the content goes to. A focus group in
 *  the content does not inherit the shell's own LEFT, so one that has to leave by it reads this. */
val LocalRailFocus = compositionLocalOf<FocusRequester?> { null }

/** The rail is always icons only: it never widens on focus. */
private val CollapsedRail = 60.dp

internal sealed interface CatalogStackEntry {
  data class Detail(val args: CatalogDetailArgs) : CatalogStackEntry
  data class Person(val args: PersonArgs) : CatalogStackEntry
  data class Row(val args: AddonRowArgs) : CatalogStackEntry
}

internal class CatalogDetailStack {
  var entries by mutableStateOf<List<CatalogStackEntry>>(emptyList())
    private set

  fun clear() {
    entries = emptyList()
  }

  // A title opened to play is saved without that wish: Back returns to its detail, never to a
  // second start of the film the viewer already closed.
  fun pushRelated(current: CatalogDetailArgs, related: RelatedTitleDto) {
    entries = (entries + CatalogStackEntry.Detail(current.copy(focusRelatedId = related.id, focusRowKey = null, autoPlay = false))).takeLast(10)
  }

  fun pushPerson(current: CatalogDetailArgs, person: TitlePersonDto) {
    entries = (entries + CatalogStackEntry.Detail(current.copy(focusPersonKey = personKey(person), focusRowKey = null, autoPlay = false))).takeLast(10)
  }

  fun pushPersonScreen(args: PersonArgs) {
    entries = (entries + CatalogStackEntry.Person(args)).takeLast(10)
  }

  fun pushRow(current: CatalogDetailArgs, rowKey: String) {
    entries = (entries + CatalogStackEntry.Detail(
      current.copy(
        focusRelatedId = null,
        focusPersonKey = null,
        focusRowKey = rowKey,
        autoPlay = false,
      ),
    )).takeLast(10)
  }

  fun pushRowScreen(args: AddonRowArgs) {
    entries = (entries + CatalogStackEntry.Row(args)).takeLast(10)
  }

  fun pop(): CatalogStackEntry? {
    val previous = entries.lastOrNull() ?: return null
    entries = entries.dropLast(1)
    return previous
  }

  fun detailFor(related: RelatedTitleDto, current: CatalogDetailArgs? = null): CatalogDetailArgs = CatalogDetailArgs(
    meta = MetaDto(
      id = related.id,
      type = related.type,
      name = related.name,
      poster = related.poster,
      releaseInfo = related.year,
    ),
    addonName = current?.addonName.orEmpty(),
    type = related.type,
    addonKey = current?.addonKey,
  )
}

@Composable
fun Shell(
  start: Section,
  api: TvApi,
  username: String,
  onSignOut: () -> Unit,
  /** The confirmed Back on the rail closes the app; the stored session stays signed in. */
  onExitApp: () -> Unit = {},
  address: String = "http://",
  onLocale: (String) -> Unit = {},
  canSwitch: Boolean = false,
  child: Boolean = false,
  childCatalogue: Boolean = false,
  avatar: AvatarDto? = null,
  profileApi: ProfileApi? = null,
  onSwitched: () -> Unit = {},
  /** The switcher found nobody to switch to; the session re-reads whether it may still switch. */
  onProfilesGone: () -> Unit = {},
  onAddAccount: (() -> Unit)? = null,
  onChangeServer: () -> Unit = {},
  onAvatarChanged: (AvatarDto?) -> Unit = {},
  idleNow: () -> Long = SystemClock::uptimeMillis,
) {
  val lifecycle = LocalLifecycleOwner.current.lifecycle
  val lifecycleState by lifecycle.currentStateFlow.collectAsState()
  val away by NetworkPlace.away.collectAsState()
  LaunchedEffect(api, lifecycle) {
    lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
      runCatching { api.network() }
    }
  }
  val preferencesContext = LocalContext.current
  val idlePreferences = remember(preferencesContext) { TvPreferences(preferencesContext) }
  var idleScreenMinutes by remember(idlePreferences) { mutableStateOf(idlePreferences.idleScreenMinutes) }
  val shellState = rememberSaveable(start, saver = ShellStateSaver) { ShellState(start) }
  val childSections = remember(child, childCatalogue) { sectionsFor(child, childCatalogue).map { it.first }.toSet() }
  val current = shellState.selected.takeUnless { child && it !in childSections } ?: Section.Home
  val sectionStates = rememberSaveableStateHolder()

  // The one binding lookup still out. A newer choice, another detail or another section replaces
  // it, so a late answer never opens a detail over what the viewer moved on to.
  val detailLookup = remember { DetailLookup() }
  var catalogDetail by remember { mutableStateOf<CatalogDetailArgs?>(null) }
  var catalogTarget by remember { mutableStateOf<CatalogRef?>(null) }
  val catalogStack = remember { CatalogDetailStack() }
  var personScreen by remember { mutableStateOf<PersonArgs?>(null) }
  var rowScreen by remember { mutableStateOf<AddonRowArgs?>(null) }
  var catalogReturnOrigin by remember { mutableStateOf<CatalogReturnOrigin?>(null) }
  var player by remember { mutableStateOf<PlayTarget?>(null) }
  // The next catalogue episode: the detail offers it, the player asks for it, and the play the
  // detail resolves is handed to the running player instead of opening a new one.
  val nextBridge = remember { CatalogueNextBridge() }
  var playerNext by remember { mutableStateOf<PlayTarget?>(null) }
  var downloading by remember { mutableStateOf(false) }
  /** The streams of the title the player is on: the catalogue reports them while addons answer. */
  var playerSources by remember { mutableStateOf(OfferedSources()) }
  /** The same for a play that started from the library: the title its file is bound to is looked
   *  up under the player and reported here, and stays empty for a file with no binding. */
  var librarySources by remember { mutableStateOf(OfferedSources()) }
  /** Bumped by the panel's own Try again, so the library-bound discovery reloads on its own. */
  var librarySourcesRetry by remember { mutableIntStateOf(0) }
  /** Bumped by the panel's own Try again, so a catalogue title's remote discovery reloads. */
  var catalogueSourcesRetry by remember { mutableIntStateOf(0) }
  // The native copy action's two catalogue collaborators: the destinations this account may write
  // to, read once when the action is used, and the queue call itself. A failed read is thrown so
  // the screen can say so; both stay off the remote screens' own RemoteLibraryApi.
  val nativeDestinations: (suspend () -> List<LibraryDto>)? = if (child) null else ({ api.libraries() })
  // The caller resolves the target DTO: a library equal to the version's projected destination
  // travels as no target, so the server resolves its own configured subfolder and layout.
  val nativeQueue: (suspend (String, String, MediaDto, DownloadTargetDto?) -> Unit)? =
    if (child) null else ({ title, sourceId, media, target ->
      api.download(title, sourceId, media, target)
    })
  /** The source the player ended on, so the title underneath keeps naming what was watched. */
  var playedSourceId by remember { mutableStateOf<String?>(null) }
  // A section takes the remote back when a detail or a player over it closes; a detail takes it
  // back when the player over it closes. One shared token let the hidden section underneath an open
  // detail grab the focus after the player, and the visible detail looked frozen.
  var returnToken by remember { mutableIntStateOf(0) }
  var detailReturnToken by remember { mutableIntStateOf(0) }
  // Bumped each time Home comes back into view, so re-entering refreshes the rows.
  var homeRefreshToken by remember { mutableIntStateOf(0) }
  var homeSeen by remember { mutableStateOf(false) }
  // A folder a Home card asked for; the library opens it once and clears it.
  var libraryPush by remember { mutableStateOf<String?>(null) }
  var hint by remember { mutableStateOf<String?>(null) }
  var switcherOpen by remember { mutableStateOf(false) }
  var switcherGeneration by remember { mutableIntStateOf(0) }
  var avatarPickerOpen by remember { mutableStateOf(false) }
  // Installing an app is a grown-up's call, as in Settings.
  val updates = if (child) NoUpdates else LocalUpdates.current
  val updateState by updates.state.collectAsState()
  val updateCheck by updates.check.collectAsState()
  var updateOffer by remember { mutableStateOf<String?>(null) }
  // Back closes the offer until Home is left; the checks of an open app must not bring it back.
  var closedOffer by remember { mutableStateOf<String?>(null) }
  var idleShowing by remember { mutableStateOf(false) }
  val homeClear = current == Section.Home && player == null && catalogDetail == null &&
    personScreen == null && rowScreen == null && !switcherOpen && !avatarPickerOpen &&
    !idleShowing && lifecycleState == Lifecycle.State.RESUMED
  LaunchedEffect(homeClear, updateState, updateCheck) {
    if (!homeClear) closedOffer = null
    // An open offer goes away once Home is covered (a Watch Next link opening the player, say)
    // or the update it names is no longer the one Install would start.
    if (updateOffer != null && (!homeClear || updateState.versionOrNull() != updateOffer)) {
      updateOffer = null
      return@LaunchedEffect
    }
    if (homeClear && updateOffer == null && updates.offerDue()) {
      val version = updateState.versionOrNull() ?: return@LaunchedEffect
      if (version == closedOffer) return@LaunchedEffect
      updateOffer = version
      updates.offerShown()
    }
  }
  fun openSwitcher() {
    if ((!canSwitch && !child) || profileApi == null) return
    switcherGeneration++
    switcherOpen = true
  }
  val hintScope = rememberCoroutineScope()
  // A short notice over the content: Home's own messages and Settings' confirmed actions.
  fun showHint(text: String) {
    hint = text
    hintScope.launch {
      delay(2_500)
      if (hint == text) hint = null
    }
  }
  // A crash the previous run left is worth one line on the way in; sending it is a Settings row.
  val crashContext = LocalContext.current
  val appVersion = remember(crashContext) {
    runCatching { crashContext.packageManager.getPackageInfo(crashContext.packageName, 0).versionName }.getOrNull().orEmpty()
  }
  val crashHint = stringResource(R.string.tv_crash_hint)
  LaunchedEffect(Unit) {
    val crashFile = AppLog.crashFile(crashContext.filesDir)
    if (AppLog.readCrash(crashFile) == null) return@LaunchedEffect
    hint = crashHint
    hintScope.launch {
      delay(4_000)
      if (hint == crashHint) hint = null
    }
    CrashReporter.sendOnce(crashFile, appVersion) { level, message, context -> api.clientLog(level, message, context) }
  }
  // Bumped each time Library comes back into view, so re-entering refreshes without losing focus.
  var libraryRefreshToken by remember { mutableIntStateOf(0) }
  var librarySeen by remember { mutableStateOf(false) }
  // Bumped each time Favourites comes back into view, so a star removed elsewhere disappears.
  var favoritesRefreshToken by remember { mutableIntStateOf(0) }
  var favoritesSeen by remember { mutableStateOf(false) }
  var listsRefreshToken by remember { mutableIntStateOf(0) }
  var listsSeen by remember { mutableStateOf(false) }
  var resumeRefreshToken by remember { mutableIntStateOf(0) }
  var resumeSeen by remember { mutableStateOf(false) }
  // Where the flag-off catalogue search looks, kept across a rail switch.
  var searchScope by remember { mutableStateOf(SearchScope()) }
  var searchOrigin by remember { mutableStateOf(SearchOrigin.Rail) }
  var searchPreset by remember { mutableStateOf<SearchPreset?>(null) }
  var librarySearchReturnToken by remember { mutableIntStateOf(0) }
  var searchEverywhereEnabled by remember { mutableStateOf(false) }
  fun clearCatalogHistory() {
    catalogStack.clear()
    catalogReturnOrigin = null
    personScreen = null
    rowScreen = null
  }
  fun openCatalog(args: CatalogDetailArgs) {
    detailLookup.cancel()
    clearCatalogHistory()
    catalogDetail = args
  }
  fun openLibraryFolder(path: String) {
    detailLookup.cancel()
    clearCatalogHistory()
    catalogDetail = null
    libraryPush = path
    shellState.pick(Section.Library)
  }
  fun openLibraryDetail(data: DetailData) {
    detailLookup.cancel()
    if (data.files.isEmpty()) {
      openLibraryFolder(data.gridPath)
      return
    }
    if (child && !childCatalogue) {
      openCatalog(ownCatalogueArgs(data))
      return
    }
    val own = ownCatalogueArgs(data)
    // One file stands for itself; a folder of several only for a title bound to the folder as a
    // whole -- a folder of different films never opens as the first one's title.
    val lookupPath = if (data.files.size == 1) data.files.single().path else data.gridPath.takeIf { data.files.isNotEmpty() }
    if (lookupPath.isNullOrBlank()) {
      openCatalog(own)
      return
    }
    detailLookup.job = hintScope.launch {
      try {
        val binding = try {
          withTimeoutOrNull(2_000) { api.libraryTitle(lookupPath) }
        } catch (cancelled: CancellationException) {
          throw cancelled
        } catch (_: Exception) {
          null
        }
        if (binding != null && binding.type.isNotBlank() && binding.id.isNotBlank()) {
          openCatalog(libraryCatalogueArgs(data, binding))
        } else {
          openCatalog(own)
        }
      } finally {
        detailLookup.done(coroutineContext[Job])
      }
    }
  }
  fun openRemoteDetail(data: RemoteDetailData) {
    detailLookup.cancel()
    detailLookup.job = hintScope.launch {
      try {
        val resolved = try {
          withTimeoutOrNull(2_500) {
            val resolvedItem = if (remoteMetadataNeedsItem(data.item)) {
              try {
                api.remoteItem(data.libraryId, data.item.id).item
                  .takeIf { it.type.isNotBlank() && (it.type == "episode" || it.type == "season" || it.name.isNotBlank()) }
                  ?: return@withTimeoutOrNull null
              } catch (cancelled: CancellationException) {
                throw cancelled
              } catch (_: ApiError) {
                return@withTimeoutOrNull null
              }
            } else {
              data.item
            }
            val metadata = if (resolvedItem.type == "movie" || resolvedItem.type == "series") {
              initialRemoteMetadata(data.copy(item = resolvedItem))
            } else {
              resolveRemoteMetadata(api, data.copy(item = resolvedItem))
            }
            if (child && !childCatalogue) {
              val own = try {
                remoteOwnCatalogueArgs(api, data, metadata)
              } catch (cancelled: CancellationException) {
                throw cancelled
              } catch (_: Exception) {
                null
              }
              return@withTimeoutOrNull own ?: remoteFallbackCatalogueArgs(data)
            }
            val identity = remoteExtrasIdentity(metadata)
            if (identity == null) {
              remoteOwnCatalogueArgs(api, data, metadata)
            } else {
              val resume = if (identity.first == "series" && metadata.item.type == "series") {
                try {
                  remoteResumeCards(api, data.libraryId)
                } catch (cancelled: CancellationException) {
                  throw cancelled
                } catch (_: Exception) {
                  emptyList()
                }
              } else {
                emptyList()
              }
              remoteCatalogueArgs(data, metadata, identity, resume)
            }
          }
        } catch (cancelled: CancellationException) {
          throw cancelled
        } catch (_: Exception) {
          null
        }
        if (resolved == null) {
          openCatalog(remoteFallbackCatalogueArgs(data))
        } else {
          openCatalog(resolved)
        }
      } finally {
        detailLookup.done(coroutineContext[Job])
      }
    }
  }
  fun onHomeAction(action: HomeAction) {
    when (action) {
      is HomeAction.Play -> {
        playerSources = OfferedSources()
        playedSourceId = null
        player = action.target
      }
      is HomeAction.OpenLibrary -> {
        libraryPush = action.path
        shellState.pick(Section.Library)
      }
      is HomeAction.OpenDetail -> openLibraryDetail(action.detail)
      is HomeAction.OpenCatalog -> openCatalog(action.args)
      is HomeAction.OpenRemote -> openRemoteDetail(action.data)
      is HomeAction.OpenSection -> shellState.pick(
        when (action.target) {
          HomeSectionTarget.Resume -> Section.Resume
          HomeSectionTarget.Favorites -> Section.Favorites
          HomeSectionTarget.Library -> Section.Library
        },
      )
      is HomeAction.OpenCatalogSection -> {
        catalogTarget = action.catalogue
        shellState.pick(Section.Catalog)
      }
    }
  }
  WatchNextEffects(
    api = api,
    playerOpen = player != null,
    onAction = ::onHomeAction,
    onMissing = { shellState.pick(Section.Home) },
  )
  val live = rememberLiveReceiver(api, mayStartParty = !child)
  fun openPersonSearch(name: String) {
    if (child) return
    catalogDetail = null
    clearCatalogHistory()
    searchScope = SearchScope()
    searchOrigin = SearchOrigin.Rail
    searchPreset = SearchPreset(query = name)
    shellState.pick(Section.Search)
  }
  fun openPerson(person: TitlePersonDto) {
    if (child) return
    val id = person.id
    if (id == null) {
      openPersonSearch(person.name)
      return
    }
    detailLookup.cancel()
    val current = catalogDetail
    if (current == null) {
      catalogDetail = null
      clearCatalogHistory()
    } else {
      catalogStack.pushPerson(current, person)
      catalogDetail = null
    }
    personScreen = PersonArgs(id = id, name = person.name, fromTitle = current?.meta?.name)
  }
  fun openRelatedFromUnderlying(related: RelatedTitleDto, origin: CatalogReturnOrigin) {
    clearCatalogHistory()
    catalogReturnOrigin = origin
    catalogDetail = catalogStack.detailFor(related).copy(preferRemote = origin == CatalogReturnOrigin.Remote)
  }
  LaunchedEffect(Unit) {
    searchEverywhereEnabled = runCatching { api.searchEverywhereEnabled() }.getOrDefault(false)
  }
  LaunchedEffect(player == null, child, lifecycle) {
    if (player != null || child) return@LaunchedEffect
    lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
      while (true) {
        try {
          downloading = hasActiveDownloads(api.activeDownloads().jobs)
        } catch (cancelled: CancellationException) {
          throw cancelled
        } catch (_: ApiError) {
        }
        delay(15_000L)
      }
    }
  }
  LaunchedEffect(child, current) {
    if (child && shellState.selected != current) shellState.pick(current)
  }
  LaunchedEffect(current) {
    AppLog.info("Screen", mapOf("section" to current.route))
    detailLookup.cancel()
    if (current == Section.Library) {
      if (librarySeen) libraryRefreshToken++
      librarySeen = true
    }
    if (current == Section.Home) {
      if (homeSeen) homeRefreshToken++
      homeSeen = true
    }
    if (current == Section.Favorites) {
      if (favoritesSeen) favoritesRefreshToken++
      favoritesSeen = true
    }
    if (current == Section.Lists) {
      if (listsSeen) listsRefreshToken++
      listsSeen = true
    }
    if (current == Section.Resume) {
      if (resumeSeen) resumeRefreshToken++
      resumeSeen = true
    }
  }

  // Hours later, or after watching elsewhere, the kept rows are no longer what to continue with.
  val sectionNow by rememberUpdatedState(current)
  LaunchedEffect(lifecycle) {
    var leftAt = 0L
    lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
      if (leftAt > 0 && SystemClock.elapsedRealtime() - leftAt >= RefreshAfterAwayMs) {
        if (sectionNow == Section.Home) homeRefreshToken++
        if (sectionNow == Section.Resume) resumeRefreshToken++
      }
      try {
        awaitCancellation()
      } finally {
        leftAt = SystemClock.elapsedRealtime()
      }
    }
  }

  // Where the button of an empty page led to the catalogue from; Back goes there again.
  var catalogueFrom by rememberSaveable { mutableStateOf<Section?>(null) }
  LaunchedEffect(current) { if (current != Section.Catalog && current != Section.Search) catalogueFrom = null }

  // A detail or the player covers the section it was opened from; the hidden section's own Back
  // handlers must not consume Back while it is up.
  val visibleDetail = when {
    personScreen != null -> "person"
    rowScreen != null -> "row"
    catalogDetail != null -> "detail"
    else -> null
  }
  LaunchedEffect(visibleDetail, catalogDetail, personScreen, rowScreen) {
    if (visibleDetail != null) AppLog.info("Detail open", mapOf("kind" to visibleDetail))
  }
  val overlayOpen = catalogDetail != null || player != null || personScreen != null || rowScreen != null || avatarPickerOpen
  val noImdbNotice = stringResource(R.string.person_no_imdb)

  ShellScaffold(
    username = username,
    start = start,
    current = current,
    downloading = downloading,
    hint = hint.takeUnless { catalogDetail != null && it == noImdbNotice },
    onSection = { section ->
      // The rail's Search is not the catalogue's or a library's: it starts with no preset.
      if (section == Section.Search) {
        searchOrigin = SearchOrigin.Rail
        searchPreset = null
      }
      catalogueFrom = null
      shellState.pick(section)
      true
    },
    onBackToExit = onExitApp,
    covered = {
      catalogDetail != null || player != null || personScreen != null || rowScreen != null || switcherOpen || avatarPickerOpen
    },
    railHidden = catalogDetail != null || personScreen != null || rowScreen != null || switcherOpen || avatarPickerOpen,
    canSwitch = canSwitch,
    child = child,
    childCatalogue = childCatalogue,
    avatar = avatar,
    onAccountLongPress = ::openSwitcher,
    openCatalogue = if (child && !childCatalogue) null else ({
      catalogueFrom = current
      shellState.pick(Section.Catalog)
    }),
  ) { focusRequester ->
    val section = current
    val accountFocus = remember { FocusRequester() }
    BackHandler(enabled = section == Section.Catalog && catalogueFrom != null && !overlayOpen) {
      catalogueFrom?.let(shellState::pick)
    }
    // The holder keeps each section's list state and selection across the swap.
    sectionStates.SaveableStateProvider(section) {
      when (section) {
        Section.Library -> LibraryRoute(
          api = api,
          onOpenDetail = ::openLibraryDetail,
          onPlay = { target ->
            playerSources = OfferedSources()
            playedSourceId = null
            player = target
          },
          onOpenRemoteItem = { libraryId, libraryName, provider, item ->
            openRemoteDetail(RemoteDetailData(libraryId = libraryId, libraryName = libraryName, provider = provider, item = item))
          },
          restoreToken = returnToken,
          refreshToken = libraryRefreshToken,
          pushPath = libraryPush,
          onPushConsumed = { libraryPush = null },
          backEnabled = !overlayOpen,
          loadDestinations = nativeDestinations,
          onQueue = nativeQueue,
          searchEverywhereEnabled = searchEverywhereEnabled,
          onOpenSearch = { scope ->
            searchOrigin = SearchOrigin.Library
            searchPreset = scope.toPreset()
            shellState.pick(Section.Search)
          },
          searchReturnToken = librarySearchReturnToken,
        )
        Section.Resume -> ResumeRoute(
          api = api,
          onPlay = { target ->
            playerSources = OfferedSources()
            playedSourceId = null
            player = target
          },
          onOpenCatalog = ::openCatalog,
          onOpenRemote = ::openRemoteDetail,
          onOpenDetail = ::openLibraryDetail,
          restoreToken = returnToken,
          refreshToken = resumeRefreshToken,
        )
        Section.Favorites -> FavoritesRoute(
          api = api,
          onOpenDetail = ::openLibraryDetail,
          onOpenCatalog = ::openCatalog,
          onOpenRemote = ::openRemoteDetail,
          onOpenLibrary = { path ->
            libraryPush = path
            shellState.pick(Section.Library)
          },
          restoreToken = returnToken,
          refreshToken = favoritesRefreshToken,
        )
        Section.Lists -> ListsRoute(
          api = api,
          onOpenCatalog = ::openCatalog,
          onHint = ::showHint,
          restoreToken = returnToken,
          refreshToken = listsRefreshToken,
        )
        Section.Downloads -> DownloadsScreen(api = api)
        Section.Catalog -> CatalogScreen(
          api = api,
          onOpenDetail = ::openCatalog,
          onOpenSearch = { scope ->
            searchScope = scope
            searchOrigin = SearchOrigin.Catalog
            searchPreset = SearchPreset(setOf(SourceClass.Catalog), scope)
            shellState.pick(Section.Search)
          },
          imageUrl = { path -> path?.let(api::url) },
          restoreToken = returnToken,
          openCatalog = catalogTarget,
          onOpenCatalogConsumed = { catalogTarget = null },
        )
        Section.Search -> {
          if (child || searchOrigin == SearchOrigin.Library || searchEverywhereEnabled) {
            GlobalSearchScreen(
              api = api,
              onOpenCatalog = ::openCatalog,
              onOpenRemote = ::openRemoteDetail,
              onOpenLibrary = { path ->
                libraryPush = path
                shellState.pick(Section.Library)
              },
              onOpenDetail = ::openLibraryDetail,
              onOpenPerson = ::openPerson,
              imageUrl = { path -> path?.let(api::url) },
              overlayOpen = overlayOpen,
              preset = searchPreset,
              catalogueAvailable = !child || childCatalogue,
              peopleAvailable = !child,
              onBack = when (searchOrigin) {
                SearchOrigin.Library -> {
                  {
                    searchOrigin = SearchOrigin.Rail
                    searchPreset = null
                    librarySearchReturnToken++
                    shellState.pick(Section.Library)
                  }
                }
                SearchOrigin.Catalog -> {
                  {
                    searchOrigin = SearchOrigin.Rail
                    searchPreset = null
                    shellState.pick(Section.Catalog)
                  }
                }
                SearchOrigin.Rail -> null
              },
            )
          } else {
            SearchScreen(
              api = api,
              scope = searchScope,
              onScopeChange = { searchScope = it },
              onOpenDetail = ::openCatalog,
              imageUrl = { path -> path?.let(api::url) },
              onBackToCatalog = if (searchOrigin == SearchOrigin.Catalog) {
                {
                  searchOrigin = SearchOrigin.Rail
                  shellState.pick(Section.Catalog)
                }
              } else null,
              restoreToken = returnToken,
            )
          }
        }
        Section.Home -> HomeScreen(
          api = api,
          refreshToken = homeRefreshToken + returnToken,
          restoreToken = returnToken,
          onHint = ::showHint,
          onAction = ::onHomeAction,
          catalogue = !child || childCatalogue,
        )
        Section.Account -> SettingsRoute(
          api = api,
          username = username,
          focusRequester = accountFocus,
          onSignOut = onSignOut,
          onChangeServer = onChangeServer,
          onLocale = onLocale,
          onHint = ::showHint,
          canSwitch = canSwitch,
          onSwitchProfile = ::openSwitcher,
          avatar = avatar,
          onAvatarChanged = onAvatarChanged,
          onIdleScreenMinutes = { idleScreenMinutes = it },
          child = child,
        )
      }
    }
  }

  val openPersonScreen = personScreen
  if (openPersonScreen != null) OverlayFocusTrap(fenced = catalogDetail == null && player == null) {
    PersonScreen(
      api = api,
      args = openPersonScreen,
      language = null,
      imageUrl = { path -> path?.let(api::url) },
      onOpenTitle = { related, focusKey, noImdb ->
        catalogStack.pushPersonScreen(openPersonScreen.copy(focusKey = focusKey))
        personScreen = null
        catalogDetail = catalogStack.detailFor(related)
        if (noImdb) showHint(noImdbNotice)
      },
      onUnavailable = { name ->
        personScreen = null
        openPersonSearch(name)
      },
      onSearchText = { query ->
        personScreen = null
        openPersonSearch(query)
      },
      onBack = {
        when (val previous = catalogStack.pop()) {
          is CatalogStackEntry.Detail -> {
            catalogDetail = previous.args
            personScreen = null
          }
          is CatalogStackEntry.Person -> personScreen = previous.args
          is CatalogStackEntry.Row -> {
            personScreen = null
            rowScreen = previous.args
          }
          null -> {
            personScreen = null
            returnToken++
          }
        }
      },
    )
  }

  val openRowScreen = rowScreen
  if (openRowScreen != null) OverlayFocusTrap(fenced = catalogDetail == null && player == null) {
    AddonRowScreen(
      api = api,
      args = openRowScreen,
      imageUrl = { path -> path?.let(api::url) },
      onOpenTitle = { related, focusKey ->
        catalogStack.pushRowScreen(openRowScreen.copy(focusKey = focusKey))
        rowScreen = null
        catalogDetail = catalogStack.detailFor(related)
      },
      onBack = {
        when (val previous = catalogStack.pop()) {
          is CatalogStackEntry.Detail -> {
            catalogDetail = previous.args
            rowScreen = null
          }
          is CatalogStackEntry.Row -> rowScreen = previous.args
          is CatalogStackEntry.Person -> {
            rowScreen = null
            personScreen = previous.args
          }
          null -> {
            rowScreen = null
            returnToken++
          }
        }
      },
    )
  }

  val openCatalogDetail = catalogDetail
  if (openCatalogDetail != null) OverlayFocusTrap(fenced = player == null) {
    val rowOpener: ((TitleRowDto, String) -> Unit)? = if (child) {
      null
    } else {
      { row, focusKey ->
        catalogStack.pushRow(openCatalogDetail, focusKey)
        catalogDetail = null
        rowScreen = AddonRowArgs(
          row = row,
          type = openCatalogDetail.type,
          id = openCatalogDetail.meta.id,
        )
      }
    }
    val rowTitleOpener: ((RelatedTitleDto, String) -> Unit)? = if (child) {
      null
    } else {
      { related, focusKey ->
        catalogStack.pushRow(openCatalogDetail, focusKey)
        catalogDetail = catalogStack.detailFor(related, openCatalogDetail)
      }
    }
    CompositionLocalProvider(
      LocalAddonRowOpener provides rowOpener,
      LocalAddonRowTitleOpener provides rowTitleOpener,
      LocalAddonRowRestoreKey provides openCatalogDetail.focusRowKey,
      LocalPlayerCovers provides (player != null),
    ) {
      CatalogDetailScreen(
        api = api,
        args = openCatalogDetail,
        child = child,
        childCatalogue = childCatalogue,
        imageUrl = { path -> path?.let(api::url) },
        onPlay = {
          if (player != null && nextBridge.take()) {
            playerNext = it
          } else {
            playedSourceId = null
            player = live.dress(it, openCatalogDetail.meta.id)
          }
        },
        onSources = { playerSources = it },
        nextBridge = nextBridge,
        playedSourceId = playedSourceId,
        onShowInLibrary = { folder ->
          openLibraryFolder(folder)
        },
        onBack = {
          when (val previous = catalogStack.pop()) {
            is CatalogStackEntry.Detail -> catalogDetail = previous.args
            is CatalogStackEntry.Person -> {
              catalogDetail = null
              personScreen = previous.args
            }
            is CatalogStackEntry.Row -> {
              catalogDetail = null
              rowScreen = previous.args
            }
            null -> {
              catalogDetail = null
              if (catalogReturnOrigin != null) {
                clearCatalogHistory()
              } else {
                clearCatalogHistory()
                returnToken++
              }
            }
          }
        },
        onSearchPerson = if (child) ({}) else ::openPerson,
        onOpenRelated = if (child) ({}) else ({ related ->
          catalogStack.pushRelated(openCatalogDetail, related)
          catalogDetail = catalogStack.detailFor(related, openCatalogDetail)
        }),
        restoreToken = detailReturnToken,
        retryToken = catalogueSourcesRetry,
      )
    }
  }

  val openPlayer = player
  if (openPlayer != null) {
    // A play from the library asks the addons about the title its file is bound to. The loading
    // runs beside the session, never before it: Play starts at once and the list arrives under
    // it. Leaving the player takes the effect out of the composition and cancels the loading.
    val unknownProviderLabel = stringResource(R.string.media_server_provider_unknown)
    LaunchedEffect(openPlayer, librarySourcesRetry) {
      librarySources = OfferedSources()
      LibraryPlaySources(
        api,
        catalogue = !child || childCatalogue,
        unknownProviderLabel = unknownProviderLabel,
        deviceStreamSort = TvPreferences(preferencesContext).deviceStreamSort,
        deviceStreamSortAway = TvPreferences(preferencesContext).deviceStreamSortAway,
        away = away,
      )
        .load(openPlayer) { librarySources = it }
    }
    val sourcesNow = playerSourcesFor(openPlayer, playerSources, librarySources)
    // The next episode had nothing playable: the player closes on its detail, which shows why.
    nextBridge.onFailed = {
      playedSourceId = null
      playerNext = null
      player = null
      detailReturnToken++
    }
    val offer = nextBridge.offer.takeIf { openPlayer.catalogue && catalogDetail != null }
    val catalogueNext = remember(offer) { offer?.let { CatalogueNext(it.title, it.rating) { nextBridge.advance() } } }
    CompositionLocalProvider(LocalLiveReceiver provides live) {
      PlayerScreen(
        api = api,
        target = openPlayer,
        catalogue = !child || childCatalogue,
        sources = sourcesNow.streams,
        sourcesLoading = sourcesNow.loading,
        sourcesRemoteFailure = sourcesNow.remoteFailure,
        ruleNoteProfileId = sourcesNow.ruleNoteProfileId,
        // The catalogue detail owns its own discovery; its Retry re-reads it through the token, and
        // a library-bound play reloads the loader it is bound to.
        onSourcesRetry = if (openPlayer.catalogue) ({ catalogueSourcesRetry++ }) else ({ librarySourcesRetry++ }),
        catalogueNext = catalogueNext,
        onSourceChosen = { if (openPlayer.catalogue) nextBridge.choseInPlayer(it) },
        nextTarget = playerNext,
        onNextTargetTaken = { playerNext = null },
        onExit = { endedSourceId ->
          nextBridge.cancel()
          playerNext = null
          playedSourceId = endedSourceId
          player = null
          if (catalogDetail != null) detailReturnToken++ else returnToken++
        },
      )
    }
  }

  if (switcherOpen && profileApi != null) OverlayFocusTrap(fenced = true) {
    val switcher = viewModel<ProfileSwitcherViewModel>(
      key = "profile-switcher-$switcherGeneration",
      factory = ProfileSwitcherViewModel.factory(profileApi, onNobody = onProfilesGone, child = child) {
        switcherOpen = false
        onSwitched()
      },
    )
    ProfileSwitcherScreen(
      viewModel = switcher,
      onClose = { switcherOpen = false },
      onSignOut = { switcherOpen = false; onSignOut() },
      onSettings = if (child) null else ({
        switcherOpen = false
        shellState.pick(Section.Account)
      }),
      onChangePicture = if (child) ({ switcherOpen = false; avatarPickerOpen = true }) else null,
      onAddAccount = onAddAccount?.let {
        {
          switcherOpen = false
          it()
        }
      },
    )
  }

  if (avatarPickerOpen) OverlayFocusTrap(fenced = true) {
    AvatarPickerScreen(
      api = api,
      name = username,
      avatar = avatar,
      onChanged = onAvatarChanged,
      onClose = { avatarPickerOpen = false },
    )
  }

  // The scaffold's notice sits below an overlay, where a person's no-IMDb detail would cover it.
  if (catalogDetail != null && hint == noImdbNotice) {
    Box(
      Modifier.fillMaxSize().padding(bottom = 40.dp),
      contentAlignment = Alignment.BottomCenter,
    ) {
      Hint(noImdbNotice)
    }
  }

  updateOffer?.takeIf { homeClear }?.let { version ->
    OverlayFocusTrap(fenced = true) {
      UpdateOfferPanel(
        version = version,
        onInstall = {
          updateOffer = null
          // Without the permission Android only refuses; the offer is back on the return from its settings.
          val blocked = preferencesContext.installPermission() == "blocked"
          if (!blocked || !openInstallPermissionSettings(preferencesContext)) updates.installNow()
        },
        onLater = {
          updates.deferOffer(version)
          updateOffer = null
        },
        onDismiss = {
          updateOffer = null
          closedOffer = version
        },
      )
    }
  }

  IdleHost(
    api = api,
    minutes = idleScreenMinutes,
    blocked = player != null || updateOffer != null || lifecycleState != Lifecycle.State.RESUMED,
    onAction = ::onHomeAction,
    now = idleNow,
    isBlocked = {
      player != null || updateOffer != null || !lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)
    },
    onShowingChange = { idleShowing = it },
  )

  LiveReceiverEffects(
    receiver = live,
    api = api,
    bridge = nextBridge,
    detailOpen = catalogDetail != null,
    playerOpen = player != null,
    onClear = {
      detailLookup.cancel()
      clearCatalogHistory()
      catalogDetail = null
      switcherOpen = false
      avatarPickerOpen = false
      updateOffer = null
    },
    onDropPlayer = {
      // The sent title's detail goes with its player, so the remote belongs to what is under both.
      if (player != null || catalogDetail != null) returnToken++
      player = null
    },
    onAction = ::onHomeAction,
  )
}

/** A detail covers the section it was opened from, which stays composed underneath. Without this
 *  fence a sideways move past the last button jumps into the hidden section's cards. The fence
 *  is lifted while the player is up: a fenced detail refuses to hand the remote to anything
 *  outside it, the player's own root included, and the controls then never answered. */
@OptIn(ExperimentalComposeUiApi::class)
@Composable
private fun OverlayFocusTrap(fenced: Boolean, content: @Composable () -> Unit) {
  Box(
    Modifier
      .fillMaxSize()
      .then(if (fenced) Modifier.focusProperties { exit = { FocusRequester.Cancel } } else Modifier)
      .focusGroup(),
  ) { content() }
}

/** The list of sources a play is offered. A catalogue play keeps the list its detail owns. Every
 *  other play starts with the rows it carried and merges the groups the library loader discovers,
 *  so late answers grow the same list and an identified native play keeps its original version. */
internal fun playerSourcesFor(target: PlayTarget, catalogue: OfferedSources, library: OfferedSources): OfferedSources {
  if (target.catalogue) return catalogue
  val carried = OfferedSources(Streams.deduped(target.initialSources ?: target.remoteSources))
  val rows = Streams.deduped(carried.streams + library.streams)
  return if (rows.isEmpty()) library else library.copy(
    streams = rows,
    ruleNoteProfileId = library.ruleNoteProfileId ?: carried.ruleNoteProfileId,
  )
}


/**
 * The rail plus the content of the current section, with the focus contract between them. The
 * slot receives the focus requester the rail's RIGHT returns to; the modifier that points its LEFT
 * back at the rail is applied around it. Extracted from [Shell] so a test can drive the rail
 * against fake content.
 */
@Composable
fun ShellScaffold(
  username: String,
  start: Section,
  current: Section,
  downloading: Boolean = false,
  onSection: (Section) -> Boolean = { false },
  onBackToExit: () -> Unit,
  railHidden: Boolean = false,
  /** A transient notice over the content; the shell's own exit warning shows when it is null. */
  hint: String? = null,
  canSwitch: Boolean = false,
  child: Boolean = false,
  childCatalogue: Boolean = false,
  avatar: AvatarDto? = null,
  onAccountLongPress: () -> Unit = {},
  /** Whether a detail, the player or an account screen lies over the section, which stays composed.
   *  Asked at the moment the focus moves, since the last cover is already gone when its focus is
   *  handed back. */
  covered: () -> Boolean = { false },
  openCatalogue: (() -> Unit)? = null,
  content: @Composable (FocusRequester) -> Unit,
) {
  val railFocusRequesters = remember { Section.entries.associateWith { FocusRequester() } }
  val contentFocusRequester = remember { FocusRequester() }
  var focusedRail by remember { mutableStateOf<Section?>(null) }
  // Set while the viewer is on the rail by their own keys: rows that land then do not take them away.
  val railKept = remember { AtomicBoolean() }
  var exitArmed by remember { mutableStateOf(false) }
  val scope = rememberCoroutineScope()

  BackHandler {
    when (railBackAction(railFocused = focusedRail != null, exitArmed = exitArmed)) {
      RailBackAction.FocusRail -> {
        runCatching { railFocusRequesters.getValue(current).requestFocus() }
        railKept.set(true)
      }
      RailBackAction.Exit -> onBackToExit()
      RailBackAction.ArmExit -> {
        exitArmed = true
        scope.launch {
          delay(2_000)
          exitArmed = false
        }
      }
    }
  }

  Box(Modifier.fillMaxSize().appBackground()) {
    Box(
      Modifier
        .fillMaxSize()
        .padding(start = CollapsedRail)
        .focusProperties {
          // A player closing over a detail leaves the window to pick a focus; a hidden card it picked
          // would scroll the section and become the card it returns to.
          onEnter = {
            val kept = railKept.get() && focusedRail != null && requestedFocusDirection == FocusDirection.Enter
            if (kept || covered()) cancelFocusChange()
          }
          onExit = {
            when (requestedFocusDirection) {
              FocusDirection.Left -> {
                runCatching { railFocusRequesters.getValue(current).requestFocus() }
                railKept.set(true)
                cancelFocusChange()
              }
              // A short row has nothing past its last card; these would land on a rail icon beside it.
              FocusDirection.Down, FocusDirection.Up, FocusDirection.Right -> cancelFocusChange()
              else -> Unit
            }
          }
        }
        .focusRequester(contentFocusRequester)
        .onFocusChanged { if (it.hasFocus) railKept.set(false) }
        .focusGroup(),
    ) {
      CompositionLocalProvider(
        LocalRailFocus provides railFocusRequesters.getValue(current),
        LocalChildAccount provides child,
        LocalOpenCatalogue provides openCatalogue,
      ) {
        content(contentFocusRequester)
      }
    }

    if (!railHidden) {
      Rail(
        username = username,
        current = current,
        downloading = downloading,
        requesters = railFocusRequesters,
        contentRequester = { contentFocusRequester },
        onKept = railKept::set,
        onFocusChanged = { section, focused ->
          if (focused) focusedRail = section else if (focusedRail == section) focusedRail = null
        },
        onSelect = { section ->
          railKept.set(false)
          if (section == Section.Account && (canSwitch || child)) {
            onAccountLongPress()
          } else if (section != current && !onSection(section)) {
            runCatching { contentFocusRequester.requestFocus() }
          }
        },
        canSwitch = canSwitch,
        child = child,
        childCatalogue = childCatalogue,
        avatar = avatar,
        onAccountLongPress = onAccountLongPress,
      )
    }

    val notice = hint ?: if (exitArmed) stringResource(R.string.tv_back_to_exit) else null
    if (notice != null) {
      Hint(notice, Modifier.align(Alignment.BottomCenter).padding(bottom = 40.dp))
    }
  }
}

@Composable
private fun Rail(
  username: String,
  current: Section,
  downloading: Boolean,
  requesters: Map<Section, FocusRequester>,
  contentRequester: () -> FocusRequester,
  onFocusChanged: (Section, Boolean) -> Unit,
  onKept: (Boolean) -> Unit,
  onSelect: (Section) -> Unit,
  canSwitch: Boolean = false,
  child: Boolean = false,
  childCatalogue: Boolean = false,
  avatar: AvatarDto? = null,
  onAccountLongPress: () -> Unit = {},
) {
  val sections = remember(child, childCatalogue) { sectionsFor(child, childCatalogue) }
  DisposableEffect(Unit) { onDispose { onKept(false) } }

  Column(
    modifier = Modifier
      .fillMaxHeight()
      .width(CollapsedRail)
      .onPreviewKeyEvent { event ->
        if (event.type == KeyEventType.KeyDown) when (event.key) {
          Key.DirectionUp, Key.DirectionDown -> onKept(true)
          // Wanted in the page, which may have nothing to focus yet.
          Key.DirectionRight -> onKept(false)
        }
        false
      }
      .background(Brush.horizontalGradient(listOf(Tokens.Bg, Tokens.Bg, Color.Transparent)))
      .padding(vertical = Tokens.SafeY, horizontal = 11.dp),
    verticalArrangement = Arrangement.spacedBy(11.dp),
  ) {
    BrandMark(dimension = 32.dp, corner = 9.dp, modifier = Modifier.padding(start = 3.dp, bottom = 17.dp))

    sections.forEach { (section, mark) ->
      RailItem(
        label = stringResource(section.labelRes),
        selected = section == current,
        modifier = Modifier
          .fillMaxWidth()
          .testTag(railTag(section))
          .focusRequester(requesters.getValue(section))
          .focusProperties { right = contentRequester() },
        leading = {
          if (section == Section.Downloads) {
            Box(Modifier.size(24.dp)) {
              Icon(
                mark,
                contentDescription = null,
                modifier = Modifier.align(Alignment.Center).size(16.dp),
              )
              if (downloading) {
                Box(
                  Modifier
                    .align(Alignment.TopEnd)
                    .size(8.dp)
                    .clip(CircleShape)
                    .background(Tokens.Accent2)
                    .border(2.dp, Tokens.Bg, CircleShape)
                    .testTag(TagRailDownloadingDot),
                )
              }
            }
          } else {
            Icon(mark, contentDescription = null, modifier = Modifier.size(16.dp))
          }
        },
        onFocusChanged = { onFocusChanged(section, it) },
        onClick = { onSelect(section) },
      )
    }

    Spacer(Modifier.weight(1f))

    val update by (if (child) NoUpdates else LocalUpdates.current).state.collectAsState()
    val pending = update is UpdateState.NeedsConfirmation || (update as? UpdateState.Ready)?.silent == false
    val notice = if (pending) stringResource(R.string.tv_update_offer_title, update.versionOrNull().orEmpty()) else null
    RailItem(
      label = if (notice == null) username else "$username, $notice",
      selected = current == Section.Account,
      modifier = Modifier
        .fillMaxWidth()
        .testTag(railTag(Section.Account))
        .focusRequester(requesters.getValue(Section.Account))
        .focusProperties { right = contentRequester() },
      leading = {
        Box {
          ProfileFace(name = username, avatar = avatar, size = 22.dp)
          if (pending) Box(
            Modifier.align(Alignment.TopEnd).size(9.dp).background(Tokens.Accent2, CircleShape)
              .border(1.dp, Tokens.Bg, CircleShape).testTag("update_pending"),
          )
        }
      },
      onFocusChanged = { onFocusChanged(Section.Account, it) },
      onClick = { onSelect(Section.Account) },
      onLongPress = if (canSwitch || child) onAccountLongPress else null,
    )
  }
}

private fun sectionsFor(child: Boolean, childCatalogue: Boolean): List<Pair<Section, ImageVector>> =
  if (child) {
    buildList {
      add(Section.Search to SearchIcon)
      add(Section.Home to HomeIcon)
      if (childCatalogue) add(Section.Catalog to CatalogIcon)
      add(Section.Library to LibraryIcon)
    }
  } else {
    listOf(
      Section.Search to SearchIcon,
      Section.Home to HomeIcon,
      Section.Catalog to CatalogIcon,
      Section.Library to LibraryIcon,
      Section.Resume to HistoryIcon,
      Section.Favorites to StarIcon,
      Section.Lists to ListIcon,
      Section.Downloads to DownloadIcon,
    )
  }

fun railTag(section: Section): String = TAG_RAIL_PREFIX + section.route

/** Away for this long, the open section reads its rows again. */
internal const val RefreshAfterAwayMs = 60_000L

const val TagRailDownloadingDot = "rail_downloading_dot"

/** RIGHT from the rail goes to the content's remembered element when that element is on screen;
 *  a section that has not attached it yet (still loading, or a screen without one) falls back to
 *  the ordinary geometric move instead of crashing on an unattached requester. */
@Composable
private fun RailItem(
  label: String,
  selected: Boolean,
  leading: @Composable () -> Unit,
  onFocusChanged: (Boolean) -> Unit,
  onClick: () -> Unit,
  modifier: Modifier = Modifier,
  onLongPress: (() -> Unit)? = null,
) {
  val shape = RoundedCornerShape(8.dp)
  var consumeUp by remember { mutableStateOf(false) }
  Surface(
    onClick = onClick,
    modifier = modifier
      .height(36.dp)
      .clip(shape)
      // Icons only: the label lives on as the item's spoken name.
      .semantics { contentDescription = label }
      .onFocusChanged { onFocusChanged(it.isFocused) }
      .then(
        if (onLongPress == null) Modifier
        else Modifier.onPreviewKeyEvent { event ->
          val native = event.nativeKeyEvent
          val isOk = native.keyCode == android.view.KeyEvent.KEYCODE_DPAD_CENTER
            || native.keyCode == android.view.KeyEvent.KEYCODE_ENTER
          if (!isOk) return@onPreviewKeyEvent false
          when (event.type) {
            KeyEventType.KeyDown -> {
              if (native.isLongPress || native.repeatCount > 0) {
                if (!consumeUp) {
                  consumeUp = true
                  onLongPress()
                }
                true
              } else {
                false
              }
            }
            KeyEventType.KeyUp -> {
              if (consumeUp) {
                consumeUp = false
                true
              } else {
                false
              }
            }
            else -> false
          }
        },
      ),
    shape = ClickableSurfaceDefaults.shape(shape = shape),
    colors = ClickableSurfaceDefaults.colors(
      containerColor = Color.Transparent,
      contentColor = if (selected) Tokens.Text else Tokens.Muted,
      focusedContainerColor = Tokens.Panel2,
      focusedContentColor = Tokens.Text,
      pressedContainerColor = Tokens.Panel2,
      pressedContentColor = Tokens.Text,
    ),
    scale = ClickableSurfaceDefaults.scale(focusedScale = 1f),
    border = ClickableSurfaceDefaults.border(
      border = Border.None,
      focusedBorder = Border(BorderStroke(1.5.dp, Tokens.Accent2), shape = shape),
    ),
  ) {
    Row(
      modifier = Modifier.fillMaxSize(),
      horizontalArrangement = Arrangement.Center,
      verticalAlignment = Alignment.CenterVertically,
    ) {
      leading()
    }

    if (selected) {
      Box(
        Modifier
          .align(Alignment.CenterStart)
          .width(2.dp)
          .height(18.dp)
          .background(Tokens.Accent, RoundedCornerShape(2.dp))
      )
    }
  }
}

/** A transient notice at the bottom of the screen: the exit warning or a Home message. */
@Composable
fun Hint(text: String, modifier: Modifier = Modifier) {
  Row(
    modifier = modifier
      .background(Tokens.Panel2, RoundedCornerShape(999.dp))
      .border(1.dp, Tokens.Line, RoundedCornerShape(999.dp))
      .padding(horizontal = 15.dp, vertical = 9.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(7.dp),
  ) {
    Box(Modifier.size(5.dp).clip(CircleShape).background(Tokens.Green))
    // Drawn above the player too, where nothing around it sets a light text.
    Text(text, color = Tokens.Text, fontSize = 11.sp, fontWeight = FontWeight.SemiBold)
  }
}

private val SearchIcon = outlineIcon("Search") {
  moveTo(4f, 11f)
  arcTo(7f, 7f, 0f, isMoreThanHalf = true, isPositiveArc = true, x1 = 18f, y1 = 11f)
  arcTo(7f, 7f, 0f, isMoreThanHalf = true, isPositiveArc = true, x1 = 4f, y1 = 11f)
  close()
  moveTo(20f, 20f)
  lineTo(16.5f, 16.5f)
}

private val HomeIcon = outlineIcon("Home") {
  moveTo(3f, 10.5f)
  lineTo(12f, 3f)
  lineTo(21f, 10.5f)
  moveTo(5f, 9f)
  lineTo(5f, 21f)
  lineTo(10f, 21f)
  lineTo(10f, 15f)
  lineTo(14f, 15f)
  lineTo(14f, 21f)
  lineTo(19f, 21f)
  lineTo(19f, 9f)
}

private val CatalogIcon = outlineIcon("Catalog") {
  moveTo(5f, 4f)
  lineTo(5f, 20f)
  moveTo(10f, 4f)
  lineTo(10f, 20f)
  moveTo(15f, 4.5f)
  lineTo(20f, 19.5f)
}

private val LibraryIcon = outlineIcon("Library") {
  moveTo(5f, 12f)
  lineTo(19f, 12f)
  arcTo(2f, 2f, 0f, isMoreThanHalf = false, isPositiveArc = true, x1 = 21f, y1 = 14f)
  lineTo(21f, 18f)
  arcTo(2f, 2f, 0f, isMoreThanHalf = false, isPositiveArc = true, x1 = 19f, y1 = 20f)
  lineTo(5f, 20f)
  arcTo(2f, 2f, 0f, isMoreThanHalf = false, isPositiveArc = true, x1 = 3f, y1 = 18f)
  lineTo(3f, 14f)
  arcTo(2f, 2f, 0f, isMoreThanHalf = false, isPositiveArc = true, x1 = 5f, y1 = 12f)
  close()
  moveTo(5.5f, 12f)
  lineTo(8f, 5f)
  lineTo(16f, 5f)
  lineTo(18.5f, 12f)
  moveTo(7f, 16f)
  lineTo(7.01f, 16f)
}

private val HistoryIcon = outlineIcon("History") {
  moveTo(12f, 3f)
  arcTo(9f, 9f, 0f, isMoreThanHalf = true, isPositiveArc = true, x1 = 12f, y1 = 21f)
  arcTo(9f, 9f, 0f, isMoreThanHalf = true, isPositiveArc = true, x1 = 12f, y1 = 3f)
  close()
  moveTo(12f, 7f)
  lineTo(12f, 12f)
  lineTo(15.5f, 14f)
}

private val StarIcon = outlineIcon("Star") {
  moveTo(12f, 3.5f)
  lineTo(14.6f, 9f)
  lineTo(20.6f, 9.9f)
  lineTo(16.3f, 14.1f)
  lineTo(17.3f, 20f)
  lineTo(12f, 17.2f)
  lineTo(6.7f, 20f)
  lineTo(7.7f, 14.1f)
  lineTo(3.4f, 9.9f)
  lineTo(9.4f, 9f)
  close()
}

private val ListIcon = outlineIcon("List") {
  moveTo(5f, 7f)
  lineTo(19f, 7f)
  moveTo(5f, 12f)
  lineTo(19f, 12f)
  moveTo(5f, 17f)
  lineTo(19f, 17f)
  moveTo(3f, 7f)
  lineTo(3.01f, 7f)
  moveTo(3f, 12f)
  lineTo(3.01f, 12f)
  moveTo(3f, 17f)
  lineTo(3.01f, 17f)
}

private val DownloadIcon = outlineIcon("Download") {
  moveTo(12f, 4f)
  lineTo(12f, 15f)
  moveTo(7f, 10f)
  lineTo(12f, 15f)
  lineTo(17f, 10f)
  moveTo(5f, 19f)
  lineTo(19f, 19f)
}
