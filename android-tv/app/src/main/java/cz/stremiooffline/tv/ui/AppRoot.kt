package cz.stremiooffline.tv.ui

import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.key
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.path
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelStore
import androidx.lifecycle.ViewModelStoreOwner
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.lifecycle.viewmodel.compose.LocalViewModelStoreOwner
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import androidx.tv.material3.Icon
import androidx.tv.material3.Text
import coil3.ImageLoader
import coil3.annotation.ExperimentalCoilApi
import coil3.network.cachecontrol.CacheControlCacheStrategy
import coil3.network.okhttp.OkHttpNetworkFetcherFactory
import coil3.svg.SvgDecoder
import cz.stremiooffline.tv.R
import cz.stremiooffline.tv.data.ApiClient
import cz.stremiooffline.tv.data.ApiError
import cz.stremiooffline.tv.data.ApiFailure
import cz.stremiooffline.tv.data.AvatarDto
import cz.stremiooffline.tv.data.CookieStore
import cz.stremiooffline.tv.data.MeResult
import cz.stremiooffline.tv.data.ProfileApi
import cz.stremiooffline.tv.data.ServerAddress
import cz.stremiooffline.tv.data.SessionStore
import cz.stremiooffline.tv.data.TvApi
import cz.stremiooffline.tv.data.TvPreferences
import cz.stremiooffline.tv.data.TvUpdateReportResult
import cz.stremiooffline.tv.data.TvUpdateRequestDto
import cz.stremiooffline.tv.ui.components.FocusButton
import cz.stremiooffline.tv.ui.components.FocusButtonKind
import cz.stremiooffline.tv.ui.detail.SpoilerSetting
import cz.stremiooffline.tv.ui.home.ResumeOpenSetting
import cz.stremiooffline.tv.ui.profiles.LocalProfileServer
import cz.stremiooffline.tv.ui.profiles.ProfileSwitcherScreen
import cz.stremiooffline.tv.ui.profiles.ProfileSwitcherViewModel
import cz.stremiooffline.tv.ui.profiles.SwitcherMode
import cz.stremiooffline.tv.ui.shell.Section
import cz.stremiooffline.tv.ui.shell.Shell
import cz.stremiooffline.tv.ui.shell.startSection
import cz.stremiooffline.tv.ui.signin.SignInScreen
import cz.stremiooffline.tv.ui.signin.SignInMode
import cz.stremiooffline.tv.ui.signin.SignInViewModel
import cz.stremiooffline.tv.ui.theme.Tokens
import cz.stremiooffline.tv.ui.theme.appBackground
import cz.stremiooffline.tv.data.installPermission
import cz.stremiooffline.tv.data.tvUpdateReport
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.map
import cz.stremiooffline.tv.update.AppUpdater
import cz.stremiooffline.tv.update.LocalUpdates
import cz.stremiooffline.tv.update.UpdateCheck
import cz.stremiooffline.tv.update.UpdatePolicy
import cz.stremiooffline.tv.watchnext.WatchNextPublisher
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

sealed interface SessionState {
  data object Loading : SessionState
  data class SignedOut(val address: String, val error: ApiFailure?) : SessionState
  data class Chooser(val address: String) : SessionState
  /** [elsewhere]: on another server than the one at [address]. */
  data class AddAccount(val address: String, val previous: SessionState, val elsewhere: Boolean = false) : SessionState
  data class SignedIn(
    val username: String,
    val language: String?,
    val start: Section,
    val api: ApiClient,
    val canSwitch: Boolean = false,
    val child: Boolean = false,
    val catalogue: Boolean = false,
    val avatar: AvatarDto? = null,
  ) : SessionState
  /** [signedOut]: the session is gone, and only who may sign in next could not be asked. */
  data class Offline(val server: String, val signedOut: Boolean = false) : SessionState
}

/** The account an update belongs to. */
internal sealed interface UpdateScope {
  /** Neither an unreachable server nor adding an account ends the session an update belongs to. */
  data object Unchanged : UpdateScope
  data object None : UpdateScope
  data class Account(val server: String, val username: String) : UpdateScope
}

internal fun updateScope(state: SessionState): UpdateScope = when (state) {
  SessionState.Loading, is SessionState.AddAccount -> UpdateScope.Unchanged
  is SessionState.Offline -> if (state.signedOut) UpdateScope.None else UpdateScope.Unchanged
  is SessionState.SignedIn -> UpdateScope.Account(state.api.serverAddress, state.username)
  is SessionState.SignedOut, is SessionState.Chooser -> UpdateScope.None
}

class SessionViewModel(
  private val store: SessionStore,
  private val appContext: Context? = null,
) : ViewModel() {

  var state by mutableStateOf<SessionState>(SessionState.Loading)
    private set

  private val deviceName: () -> String? = { appContext?.let { TvPreferences(it.applicationContext).deviceName } }

  init {
    restore()
  }

  /** Reads the stored session and asks the server who it belongs to. */
  fun restore() {
    val address = store.serverUrl?.let(ServerAddress::parse)
    if (address == null) {
      state = SessionState.SignedOut(store.serverUrl ?: DEFAULT_ADDRESS, null)
      return
    }
    if (store.loadSession(address.origin) == null && store.loadDevice(address.origin) == null) {
      state = SessionState.SignedOut(address.display, null)
      return
    }
    viewModelScope.launch {
      state = SessionState.Loading
      val api = ApiClient(address, CookieStore(address.origin, store), deviceName = deviceName)
      state = sessionState(api, address)
    }
  }

  /** Asks a server that was out of reach once more, leaving the screen alone until it answers. */
  suspend fun recover() {
    val lost = state as? SessionState.Offline ?: return
    val address = store.serverUrl?.let(ServerAddress::parse) ?: return
    val next = sessionState(ApiClient(address, CookieStore(address.origin, store), deviceName = deviceName), address)
    if (state === lost && next !is SessionState.Offline) state = next
  }

  fun signedIn(
    username: String,
    language: String?,
    start: Section,
    api: ApiClient,
    child: Boolean = false,
    catalogue: Boolean = false,
    avatar: AvatarDto? = null,
  ) {
    state = SessionState.SignedIn(
      username = username,
      language = language,
      start = if (child) Section.Home else start,
      api = watched(api),
      child = child,
      catalogue = child && catalogue,
      avatar = avatar,
    )
    refreshCanSwitch()
  }

  /** A foreground read the server refused ends the session on screen too: a TV signed out from
   *  the device list while it slept must not stay on Home with every request failing. Any
   *  other failure, a server out of reach included, leaves the session as it is. */
  private suspend fun signOutRefused(error: Exception, api: ApiClient, address: String) {
    val failure = (error as? ApiError)?.failure
    if (failure != ApiFailure.TwoFactorSetup && failure != ApiFailure.SessionExpired) return
    if ((state as? SessionState.SignedIn)?.api !== api) return
    if (failure == ApiFailure.TwoFactorSetup) {
      api.logout()
      endSession()
      state = SessionState.SignedOut(address, failure)
    } else {
      state = expiredState(ServerAddress.parse(address) ?: return)
    }
  }

  private var confirming = false

  /** A television in use is signed out as well, not only one that wakes: any refused request asks
   *  who is signed in, because a wrong PIN is refused the same way and must not end the session. */
  private fun watched(api: ApiClient): ApiClient = api.apply {
    onUnauthorized = {
      viewModelScope.launch {
        if (confirming || (state as? SessionState.SignedIn)?.api !== api) return@launch
        confirming = true
        try {
          api.me()
        } catch (error: Exception) {
          signOutRefused(error, api, api.serverAddress)
        } finally {
          confirming = false
        }
      }
    }
  }

  /** Whether this account may switch is the administrator's choice and can change while the
   *  session lives; the entries in Settings and on the rail follow what the server says now. */
  fun refreshCanSwitch() {
    val api = (state as? SessionState.SignedIn)?.api ?: return
    viewModelScope.launch {
      val me = try {
        api.me() as? MeResult.SignedIn ?: return@launch
      } catch (error: Exception) {
        signOutRefused(error, api, api.serverAddress)
        return@launch
      }
      ensureDeviceCredential(api, me)
      val current = state as? SessionState.SignedIn ?: return@launch
      if (current.api !== api) return@launch
      state = current.copy(
        canSwitch = me.canSwitch,
        child = me.child,
        catalogue = me.child && me.catalogue,
        start = if (me.child) Section.Home else current.start,
        avatar = me.avatar,
      )
    }
  }

  /** Re-reads the live account policy when the app returns to the foreground. A failed read leaves
   *  the current session untouched; a changed policy gets a fresh session and clears Watch Next. */
  fun refreshPolicy() {
    val current = state as? SessionState.SignedIn ?: return
    val address = store.serverUrl?.let(ServerAddress::parse) ?: return
    viewModelScope.launch {
      val me = try {
        current.api.me() as? MeResult.SignedIn ?: return@launch
      } catch (error: Exception) {
        signOutRefused(error, current.api, address.display)
        return@launch
      }
      ensureDeviceCredential(current.api, me)
      val latest = state as? SessionState.SignedIn ?: return@launch
      if (latest.api !== current.api) return@launch
      val catalogue = me.child && me.catalogue
      if (latest.child == me.child && latest.catalogue == catalogue) {
        if (latest.avatar == current.avatar && latest.avatar != me.avatar) state = latest.copy(avatar = me.avatar)
        return@launch
      }
      val api = ApiClient(address, CookieStore(address.origin, store), deviceName = deviceName)
      // Read for a child too: its own spoiler and Continue watching choices replace the last profile's.
      val startView = settingsOf(api)
      val start = if (me.child) Section.Home else startSection(startView)
      appContext?.let { WatchNextPublisher.clear(it) }
      state = SessionState.SignedIn(
        username = me.username,
        language = me.language,
        start = start,
        api = watched(api),
        canSwitch = me.canSwitch,
        child = me.child,
        catalogue = catalogue,
        avatar = me.avatar,
      )
    }
  }

  fun switchedProfile() {
    val address = store.serverUrl?.let(ServerAddress::parse) ?: return
    // The cookie is the new profile's from now on; the old one's Home must not wait on screen for it.
    state = SessionState.Loading
    viewModelScope.launch {
      val api = ApiClient(address, CookieStore(address.origin, store), deviceName = deviceName)
      appContext?.let { WatchNextPublisher.clear(it) }
      // Whoever was signed in before is not any more, even when the server drops out right after.
      state = sessionState(api, address).let { if (it is SessionState.Offline) it.copy(signedOut = true) else it }
    }
  }

  fun changeServer() {
    state = SessionState.SignedOut(store.serverUrl ?: DEFAULT_ADDRESS, null)
  }

  fun addAccount() {
    val current = state
    val address = when (current) {
      is SessionState.SignedIn -> current.api.serverAddress
      is SessionState.Chooser -> current.address
      else -> return
    }
    state = SessionState.AddAccount(address, current)
  }

  /** The account here stays signed in until another server lets somebody in. A child stays where it was put. */
  fun leaveForServer() {
    val current = state as? SessionState.SignedIn ?: return
    if (!current.child) state = SessionState.AddAccount(current.api.serverAddress, current, elsewhere = true)
  }

  fun cancelAddAccount() {
    val current = state as? SessionState.AddAccount ?: return
    state = current.previous
    // Its rights may have changed, or its session ended, while the form was open.
    if (current.elsewhere) refreshCanSwitch()
  }

  fun noRememberedAccounts() {
    store.clearSession()
    store.clearDevice()
    SpoilerSetting.lastKnown = false
    ResumeOpenSetting.lastKnown = false
    state = SessionState.SignedOut(store.serverUrl ?: DEFAULT_ADDRESS, null)
  }

  /** The interface language of this session: /api/auth/me answers it at first, a Settings pick
   *  replaces it. It is the one place the app's language lives, so a locale change cannot
   *  re-apply an older one when the activity is recreated. */
  fun setLanguage(code: String, from: ApiClient) {
    val signedIn = state as? SessionState.SignedIn ?: return
    // A late answer to the account that was here before is not this one's choice.
    if (signedIn.api !== from || signedIn.language == code) return
    state = signedIn.copy(language = code)
  }

  fun setAvatar(avatar: AvatarDto?) {
    val signedIn = state as? SessionState.SignedIn ?: return
    state = signedIn.copy(avatar = avatar)
  }

  fun signOut() {
    val address = store.serverUrl?.let(ServerAddress::parse)
    viewModelScope.launch {
      val api = (state as? SessionState.SignedIn)?.api
        ?: address?.let { ApiClient(it, CookieStore(it.origin, store)) }
      val remaining = api?.logout()
      store.clearSession()
      SpoilerSetting.lastKnown = false
      ResumeOpenSetting.lastKnown = false
      when {
        address == null -> state = SessionState.SignedOut(DEFAULT_ADDRESS, null)
        remaining == null -> state = expiredState(address)
        remaining > 0 -> state = SessionState.Chooser(address.display)
        else -> {
          store.clearDevice()
          state = SessionState.SignedOut(address.display, null)
        }
      }
    }
  }

  fun signOutDevice() {
    val address = store.serverUrl?.let(ServerAddress::parse)
    viewModelScope.launch {
      val api = address?.let { ApiClient(it, CookieStore(it.origin, store)) }
      api?.logout(device = true)
      store.clearSession()
      store.clearDevice()
      SpoilerSetting.lastKnown = false
      ResumeOpenSetting.lastKnown = false
      state = SessionState.SignedOut(address?.display ?: DEFAULT_ADDRESS, null)
    }
  }

  private suspend fun settingsOf(api: ApiClient): String? =
    try {
      // The account's spoiler choice is known before the first detail opens, so its stills do
      // not show sharp until that screen's own settings call answers.
      api.settings().also {
        SpoilerSetting.lastKnown = it.hideSpoilers
        ResumeOpenSetting.lastKnown = ResumeOpenSetting.of(it.resumeOpen)
      }.startView
    } catch (_: ApiError) {
      SpoilerSetting.lastKnown = false
      ResumeOpenSetting.lastKnown = false
      null
    }

  private suspend fun signedInState(me: MeResult.SignedIn, api: ApiClient): SessionState.SignedIn {
    ensureDeviceCredential(api, me)
    val startView = settingsOf(api)
    val start = if (me.child) Section.Home else startSection(startView)
    return SessionState.SignedIn(
      username = me.username,
      language = me.language,
      start = start,
      api = watched(api),
      canSwitch = me.canSwitch,
      child = me.child,
      catalogue = me.child && me.catalogue,
      avatar = me.avatar,
    )
  }

  private suspend fun ensureDeviceCredential(api: ApiClient, me: MeResult.SignedIn) {
    if (me.deviceCredential) return
    try {
      api.deviceCredential()
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (_: Exception) {
    }
  }

  private suspend fun sessionState(api: ApiClient, address: ServerAddress): SessionState = try {
    when (val me = api.me()) {
      is MeResult.SignedIn -> signedInState(me, api)
      MeResult.Setup -> {
        store.clearSession()
        SessionState.SignedOut(address.display, ApiFailure.NeedsSetup)
      }
    }
  } catch (error: ApiError) {
    when {
      // A proxy answers for a server that is restarting: that says nothing about the sign-in.
      error.failure == ApiFailure.Unreachable || error.status.let { it == 408 || it == 429 || (it ?: 0) >= 500 } ->
        SessionState.Offline(address.display)
      error.failure == ApiFailure.SessionExpired -> expiredState(address)
      // Not this server's answer at all, so the stored sign-in is kept for when it is back.
      error.failure == ApiFailure.Incompatible -> SessionState.SignedOut(address.display, error.failure)
      else -> {
        if (error.failure == ApiFailure.TwoFactorSetup) api.logout()
        endSession()
        SessionState.SignedOut(address.display, error.failure)
      }
    }
  }

  /** A sign-in that ended without anybody pressing Sign out: what the account was watching must
   *  not stay on the television's own home screen either. */
  private suspend fun endSession() {
    store.clearSession()
    appContext?.let { WatchNextPublisher.clear(it) }
  }

  private suspend fun expiredState(address: ServerAddress): SessionState {
    endSession()
    val deviceApi = ApiClient(address, CookieStore(address.origin, store), deviceName = deviceName)
    val profiles = try {
      deviceApi.profiles()
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (error: ApiError) {
      if (error.failure == ApiFailure.Unreachable) return SessionState.Offline(address.display, signedOut = true)
      null
    } catch (_: Exception) {
      null
    }
    return if (!profiles?.profiles.isNullOrEmpty()) {
      SessionState.Chooser(address.display)
    } else {
      SessionState.SignedOut(address.display, ApiFailure.SessionExpired)
    }
  }

  companion object {
    const val DEFAULT_ADDRESS = "http://"

    fun factory(store: SessionStore, appContext: Context? = null) =
      viewModelFactory { initializer { SessionViewModel(store, appContext) } }
  }
}

@Composable
@Suppress("DEPRECATION")
fun AppRoot() {
  LocalNetworkAccessGate {
    AppContent()
  }
}

internal fun foregroundUpdateRequests(
  requests: Flow<TvUpdateRequestDto?>,
  resumed: Flow<Boolean>,
): Flow<TvUpdateRequestDto> =
  // Null goes through too: it says the request was consumed, so the next resume must not repeat it.
  combine(requests, resumed) { request, visible -> request.takeIf { visible } }.filterNotNull()

/** An open app keeps looking for a due check, so one that failed before the network came up is made
 *  up for without leaving the app. [refresh] decides whether anything is due. */
internal suspend fun refreshWhileResumed(resumed: Flow<Boolean>, refresh: () -> Unit) =
  resumed.collectLatest { visible ->
    while (visible) {
      refresh()
      delay(UpdatePolicy.CHECK_TICK_MS)
    }
  }

@Composable
@Suppress("DEPRECATION")
@OptIn(ExperimentalCoilApi::class)
private fun AppContent() {
  val context = LocalContext.current
  val watchNextClearScope = remember { CoroutineScope(SupervisorJob() + Dispatchers.IO) }
  DisposableEffect(watchNextClearScope) {
    onDispose { watchNextClearScope.cancel() }
  }
  val store = remember { SessionStore(context.applicationContext) }
  val session = viewModel<SessionViewModel>(factory = SessionViewModel.factory(store, context.applicationContext))
  val updater = LocalUpdates.current as? AppUpdater
  val scope = updateScope(session.state)
  DisposableEffect(updater, scope) {
    when (scope) {
      UpdateScope.Unchanged -> Unit
      UpdateScope.None -> updater?.bindServer(null)
      is UpdateScope.Account -> updater?.bindServer(scope.server, scope.username)
    }
    onDispose { }
  }
  when (val state = session.state) {
    SessionState.Loading -> LoadingPanel()

    is SessionState.SignedOut -> {
      val signInPreferences = remember { TvPreferences(context.applicationContext) }
      val signIn = viewModel<SignInViewModel>(factory = SignInViewModel.factory(store, session::signedIn) { signInPreferences.deviceName })
      LaunchedEffect(state.address, state.error) { signIn.reset(state.address, state.error) }
      SignInScreen(signIn, prefillAddress = state.address)
    }

    is SessionState.AddAccount -> {
      val signInPreferences = remember { TvPreferences(context.applicationContext) }
      val signIn = viewModel<SignInViewModel>(
        key = "sign-in-add",
        factory = SignInViewModel.factory(
          store,
          onSignedIn = { username, language, start, api, child, catalogue, avatar ->
            watchNextClearScope.launch {
              WatchNextPublisher.clear(context.applicationContext)
              withContext(Dispatchers.Main) {
                session.signedIn(username, language, start, api, child, catalogue, avatar)
              }
            }
          },
          deviceName = { signInPreferences.deviceName },
        ),
      )
      LaunchedEffect(state.address, state.previous, state.elsewhere) {
        signIn.reset(state.address, null, if (state.elsewhere) SignInMode.ChangeServer else SignInMode.AddAccount)
      }
      SignInScreen(signIn, prefillAddress = state.address, onBack = session::cancelAddAccount)
    }

    is SessionState.Chooser -> {
      val address = ServerAddress.parse(state.address) ?: return
      val chooserApi = remember(address, store) {
        ApiClient(address, CookieStore(address.origin, store))
      }
      SessionContent(chooserApi) {
        val chooser = viewModel<ProfileSwitcherViewModel>(
          factory = ProfileSwitcherViewModel.factory(
            chooserApi,
            mode = SwitcherMode.Chooser,
            onEmpty = session::noRememberedAccounts,
            onSwitched = session::switchedProfile,
          ),
        )
        CompositionLocalProvider(LocalProfileServer provides state.address) {
          ProfileSwitcherScreen(
            viewModel = chooser,
            onClose = {},
            onAddAccount = session::addAccount,
            onSignOutDevice = {
              watchNextClearScope.launch {
                WatchNextPublisher.clear(context.applicationContext)
                withContext(Dispatchers.Main) { session.signOutDevice() }
              }
            },
          )
        }
      }
    }

    is SessionState.SignedIn -> {
      val lifecycleOwner = LocalLifecycleOwner.current
      val api = state.api
      val reportVisible = remember(lifecycleOwner.lifecycle) {
        lifecycleOwner.lifecycle.currentStateFlow
          .map { it == Lifecycle.State.RESUMED }
          .distinctUntilChanged()
      }
      LaunchedEffect(api, updater) {
        if (updater != null) refreshWhileResumed(reportVisible) { updater.refresh { api.serverVersion() } }
      }
      LaunchedEffect(api, updater, state.child) {
        if (updater != null && !state.child) {
          foregroundUpdateRequests(api.updateRequest, reportVisible).collect { request ->
            updater.requestUpdate(request.id) { api.serverVersion() }
            api.consumeUpdateRequest(request.id)
          }
        }
      }
      LaunchedEffect(api, updater, state.child) {
        if (updater != null && !state.child) {
          combine(api.updateChannel, updater.state, updater.check, updater.updateRequestId, reportVisible) {
              channel, update, check, requestId, visible ->
            // The result follows at once, and each accepted report is a write on the server's disk.
            if (visible && check.result != UpdateCheck.CHECKING) channel?.let { it to tvUpdateReport(update, check, context.installPermission(), requestId) } else null
          }.conflate().collect { report ->
            if (report == null) return@collect
            var retryMs = 2_000L
            while (lifecycleOwner.lifecycle.currentState == Lifecycle.State.RESUMED
              && api.updateChannel.value == report.first) {
              when (api.reportTvUpdate(report.first, report.second)) {
                TvUpdateReportResult.Accepted, TvUpdateReportResult.Rejected -> break
                TvUpdateReportResult.StaleChannel -> {
                  if (lifecycleOwner.lifecycle.currentState != Lifecycle.State.RESUMED
                    || api.updateChannel.value != report.first) break
                  try {
                    api.refreshUpdateChannel()
                    break
                  } catch (cancelled: CancellationException) {
                    throw cancelled
                  } catch (error: ApiError) {
                    if (error.failure != ApiFailure.Unreachable && error.failure != ApiFailure.Generic) break
                  } catch (_: Exception) {
                  }
                }
                TvUpdateReportResult.Failed -> Unit
              }
              delay(retryMs)
              retryMs = minOf(retryMs * 2, 60_000L)
            }
          }
        }
      }
      DisposableEffect(lifecycleOwner, api) {
        val observer = LifecycleEventObserver { _, event ->
          if (event == Lifecycle.Event.ON_RESUME) {
            session.refreshPolicy()
          }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
      }
      // The account's interface language from /api/auth/me is the app's locale from the first
      // frame, and every later pick goes through the session too.
      SessionLocale(session)
      val imageDiskCache = remember(state.api.serverAddress, state.username) {
        sessionImageDiskCache(context.applicationContext, state.api.serverAddress, state.username)
      }
      DisposableEffect(imageDiskCache) { onDispose { imageDiskCache.shutdown() } }
      val imageLoader = remember(state.api, imageDiskCache) {
        ImageLoader.Builder(context.applicationContext)
          .diskCache(imageDiskCache)
          .components {
            add(SvgDecoder.Factory())
            add(
              OkHttpNetworkFetcherFactory(
                callFactory = { state.api.http },
                cacheStrategy = { CacheControlCacheStrategy() },
              ),
            )
          }
          .build()
      }
      DisposableEffect(imageLoader) { onDispose { imageLoader.shutdown() } }
      val hostActivity = context.hostActivity()
      CompositionLocalProvider(
        LocalSessionImageLoader provides imageLoader,
        LocalProfileServer provides state.api.serverAddress,
      ) {
        SessionShell(
          api = state.api,
          start = state.start,
          username = state.username,
          address = state.api.serverAddress,
          canSwitch = state.canSwitch,
          child = state.child,
          childCatalogue = state.catalogue,
          avatar = state.avatar,
          profileApi = state.api,
          onSwitched = session::switchedProfile,
          onProfilesGone = session::refreshCanSwitch,
          onAddAccount = session::addAccount,
          onChangeServer = session::leaveForServer,
          onSignOut = {
            watchNextClearScope.launch {
              WatchNextPublisher.clear(context.applicationContext)
              withContext(Dispatchers.Main) { session.signOut() }
            }
          },
          onExitApp = { hostActivity?.finish() },
          onLocale = { session.setLanguage(it, state.api) },
          onAvatarChanged = session::setAvatar,
        )
      }
    }

    is SessionState.Offline -> OfflinePanel(
      server = state.server,
      onRetry = session::restore,
      onChangeServer = session::changeServer,
      onRecover = session::recover,
    )
  }
}

/**
 * Applies the signed-in session's language whenever it changes; [apply] is the platform call, so a
 * test can watch which language the session ends up on.
 */
@Composable
fun SessionLocale(session: SessionViewModel, apply: (String?) -> Unit = ::applyAppLocale) {
  val language = (session.state as? SessionState.SignedIn)?.language
  LaunchedEffect(language) { apply(language) }
}

/**
 * The shell of one signed-in session. The view-model store is keyed to the `ApiClient` and cleared
 * on sign-out, so a new sign-in never reuses the previous account's view models or its client.
 */
@Composable
fun SessionShell(
  api: TvApi,
  start: Section,
  username: String,
  onSignOut: () -> Unit,
  onExitApp: () -> Unit = {},
  address: String = "http://",
  onLocale: (String) -> Unit = {},
  canSwitch: Boolean = false,
  child: Boolean = false,
  childCatalogue: Boolean = false,
  avatar: AvatarDto? = null,
  profileApi: ProfileApi? = null,
  onSwitched: () -> Unit = {},
  onProfilesGone: () -> Unit = {},
  onAddAccount: (() -> Unit)? = null,
  onChangeServer: () -> Unit = {},
  onAvatarChanged: (AvatarDto?) -> Unit = {},
) {
  SessionContent(api) {
    Shell(
      start = start,
      api = api,
      username = username,
      onSignOut = onSignOut,
      onExitApp = onExitApp,
      address = address,
      onLocale = onLocale,
      canSwitch = canSwitch,
      child = child,
      childCatalogue = childCatalogue,
      avatar = avatar,
      profileApi = profileApi,
      onSwitched = onSwitched,
      onProfilesGone = onProfilesGone,
      onAddAccount = onAddAccount,
      onChangeServer = onChangeServer,
      onAvatarChanged = onAvatarChanged,
    )
  }
}

/** The activity the composition sits in, so the confirmed Back-to-exit can close it. */
private tailrec fun Context.hostActivity(): Activity? = when (this) {
  is Activity -> this
  is ContextWrapper -> baseContext.hostActivity()
  else -> null
}

/** The session-scoped store around [content]; the shell of one signed-in session. */
@Composable
fun SessionContent(api: TvApi, content: @Composable () -> Unit) {
  val owner = remember(api) { SessionViewModelStoreOwner() }
  DisposableEffect(api) { onDispose { owner.viewModelStore.clear() } }
  // Keyed too, not only the store: a profile switch keeps this call site, and every
  // remember and LaunchedEffect(Unit) below would otherwise carry over to the new account.
  key(api) { CompositionLocalProvider(LocalViewModelStoreOwner provides owner) { content() } }
}

/** The view-model store of one signed-in session; a new sign-in gets a fresh instance. */
private class SessionViewModelStoreOwner : ViewModelStoreOwner {
  override val viewModelStore = ViewModelStore()
}

/** Blank while the server answers at once; only a wait long enough to look broken says so. */
@Composable
internal fun LoadingPanel() {
  var slow by remember { mutableStateOf(false) }
  LaunchedEffect(Unit) {
    delay(LOADING_SAYS_SO_MS)
    slow = true
  }
  Box(Modifier.fillMaxSize().appBackground(), contentAlignment = Alignment.Center) {
    if (slow) Text(stringResource(R.string.common_loading), color = Tokens.Muted, fontSize = 14.sp)
  }
}

private const val LOADING_SAYS_SO_MS = 1_000L

/** How often a lost server is asked again: a television is on before a home server after a power cut. */
private const val RECOVER_EVERY_MS = 5_000L

@Composable
internal fun OfflinePanel(
  server: String,
  onRetry: () -> Unit,
  onChangeServer: () -> Unit,
  onRecover: suspend () -> Unit = {},
) {
  val lifecycle = LocalLifecycleOwner.current.lifecycle
  LaunchedEffect(lifecycle) {
    lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
      while (true) {
        delay(RECOVER_EVERY_MS)
        onRecover()
      }
    }
  }
  val shape = RoundedCornerShape(12.dp)
  // Nothing else on screen holds focus, so without this the first press of the remote only wakes it.
  val retryFocus = remember { FocusRequester() }
  LaunchedEffect(Unit) { runCatching { retryFocus.requestFocus() } }
  Box(Modifier.fillMaxSize().appBackground(), contentAlignment = Alignment.Center) {
    Column(
      modifier = Modifier
        .width(410.dp)
        .background(Brush.verticalGradient(listOf(Tokens.Panel, Color(0xFF11161E))), shape)
        .border(1.dp, Tokens.Line, shape)
        .padding(horizontal = 32.dp, vertical = 28.dp),
      verticalArrangement = Arrangement.spacedBy(11.dp),
    ) {
      Box(
        modifier = Modifier.size(48.dp).background(Tokens.Red.copy(alpha = 0.12f), RoundedCornerShape(12.dp)),
        contentAlignment = Alignment.Center,
      ) {
        Icon(OfflineIcon, contentDescription = null, tint = Tokens.Red, modifier = Modifier.size(24.dp))
      }
      Text(
        stringResource(R.string.tv_offline_title),
        color = Tokens.Text,
        fontSize = 23.sp,
        fontWeight = FontWeight.ExtraBold,
        letterSpacing = (-0.6).sp,
      )
      Text(
        stringResource(R.string.tv_offline_text, server),
        color = Tokens.Muted,
        fontSize = 11.5.sp,
        lineHeight = 17.sp,
      )
      Row(horizontalArrangement = Arrangement.spacedBy(9.dp)) {
        FocusButton(stringResource(R.string.tv_try_again), onClick = onRetry, modifier = Modifier.focusRequester(retryFocus), kind = FocusButtonKind.Primary)
        FocusButton(stringResource(R.string.tv_change_server), onClick = onChangeServer)
      }
    }
  }
}

private val OfflineIcon: ImageVector = ImageVector.Builder(
  name = "Offline",
  defaultWidth = 24.dp,
  defaultHeight = 24.dp,
  viewportWidth = 24f,
  viewportHeight = 24f,
).apply {
  path(
    stroke = SolidColor(Color.White),
    strokeLineWidth = 2f,
    strokeLineCap = StrokeCap.Round,
    strokeLineJoin = StrokeJoin.Round,
  ) {
    moveTo(2f, 8.8f)
    arcTo(15f, 15f, 0f, isMoreThanHalf = false, isPositiveArc = true, x1 = 6.2f, y1 = 6.2f)
    moveTo(10.7f, 5.1f)
    arcTo(15f, 15f, 0f, isMoreThanHalf = false, isPositiveArc = true, x1 = 22f, y1 = 8.8f)
    moveTo(5f, 12.5f)
    arcTo(10f, 10f, 0f, isMoreThanHalf = false, isPositiveArc = true, x1 = 8.4f, y1 = 10.5f)
    moveTo(15.5f, 10.6f)
    arcTo(10f, 10f, 0f, isMoreThanHalf = false, isPositiveArc = true, x1 = 19f, y1 = 12.5f)
    moveTo(8.5f, 16f)
    arcTo(5f, 5f, 0f, isMoreThanHalf = false, isPositiveArc = true, x1 = 15.5f, y1 = 16f)
    moveTo(12f, 20f)
    lineTo(12.01f, 20f)
    moveTo(3f, 3f)
    lineTo(21f, 21f)
  }
}.build()
