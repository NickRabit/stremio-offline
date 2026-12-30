package cz.stremiooffline.tv.ui.signin

import android.os.Build
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import cz.stremiooffline.tv.R
import cz.stremiooffline.tv.data.ApiClient
import cz.stremiooffline.tv.data.ApiError
import cz.stremiooffline.tv.data.ApiFailure
import cz.stremiooffline.tv.data.AvatarDto
import cz.stremiooffline.tv.data.CookieStore
import cz.stremiooffline.tv.data.LoginResult
import cz.stremiooffline.tv.data.MeResult
import cz.stremiooffline.tv.data.MemorySessionPersistence
import cz.stremiooffline.tv.data.PairingErrorInfo
import cz.stremiooffline.tv.data.PairingFailure
import cz.stremiooffline.tv.data.PairingPollOutcome
import cz.stremiooffline.tv.data.PairingStartOutcome
import cz.stremiooffline.tv.data.ServerAddress
import cz.stremiooffline.tv.data.SessionStore
import cz.stremiooffline.tv.data.SettingsResponse
import cz.stremiooffline.tv.ui.detail.SpoilerSetting
import cz.stremiooffline.tv.ui.home.ResumeOpenSetting
import cz.stremiooffline.tv.ui.shell.Section
import cz.stremiooffline.tv.ui.shell.startSection
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlin.math.min

sealed interface ServerCheck {
  data object Idle : ServerCheck
  data object Checking : ServerCheck
  data class Found(val version: String) : ServerCheck
  /** The server that is being left. */
  data object Same : ServerCheck
  data class Failed(val failure: ApiFailure) : ServerCheck
}

sealed interface PairingState {
  data object Idle : PairingState
  data object Starting : PairingState
  data class Waiting(
    val code: String,
    val expiresIn: Int,
    val interval: Int,
    /** The server's own page with the code filled in, for the phone to open from a QR code. */
    val link: String = "",
    val banSeconds: Int? = null,
  ) : PairingState
  data class Failed(val error: PairingErrorInfo) : PairingState
}

/** [returns]: another account is signed in and stays so until this one is through. */
enum class SignInMode(val returns: Boolean) { SignIn(false), AddAccount(true), ChangeServer(true) }

/** The field a password sign-in was sent without. */
enum class SignInField { Username, Password }

data class SignInState(
  val server: String = "http://",
  val username: String = "",
  val password: String = "",
  val check: ServerCheck = ServerCheck.Idle,
  val busy: Boolean = false,
  val error: ApiFailure? = null,
  val errorSeconds: Int? = null,
  val pairing: PairingState = PairingState.Idle,
  val challenge: String? = null,
  /** The address the challenge came from; the code goes there and nowhere else. */
  val challengeServer: String? = null,
  val code: String = "",
  val mode: SignInMode = SignInMode.SignIn,
  /** Set when Sign in found nothing to send; the screen moves the focus there. */
  val missing: SignInField? = null,
)

fun ApiFailure.messageRes(): Int = when (this) {
  ApiFailure.Unreachable -> R.string.tv_err_unreachable
  ApiFailure.Incompatible -> R.string.tv_err_incompatible
  ApiFailure.BadCredentials -> R.string.tv_err_bad_credentials
  ApiFailure.TooMany -> R.string.tv_err_too_many
  ApiFailure.NeedsSetup -> R.string.tv_err_needs_setup
  ApiFailure.MustChangePassword -> R.string.tv_err_must_change_password
  ApiFailure.SessionExpired -> R.string.tv_err_session_expired
  ApiFailure.NotFound -> R.string.tv_err_generic
  ApiFailure.Forbidden -> R.string.tv_err_generic
  ApiFailure.Generic -> R.string.tv_err_generic
  ApiFailure.SecondFactor -> R.string.tv_err_second_factor
  ApiFailure.TwoFactorSetup -> R.string.tv_err_two_factor_setup
  ApiFailure.BadCode -> R.string.err_bad_code
  ApiFailure.ChallengeExpired -> R.string.err_challenge_expired
  ApiFailure.SourceBanned -> R.string.err_sign_in_banned
  ApiFailure.SourceBannedPermanent -> R.string.err_sign_in_banned_permanent
  ApiFailure.SignInUnavailable -> R.string.err_sign_in_unavailable
}

/** The web interface opens the pairing confirmation for `?pair=`; the prefix of a reverse proxy is kept. */
fun pairingLink(address: ServerAddress, code: String): String =
  address.resolve("/").newBuilder().addQueryParameter("pair", code).build().toString()

fun PairingFailure.messageRes(): Int = when (this) {
  PairingFailure.Unsupported -> R.string.pair_unsupported
  PairingFailure.Expired -> R.string.pair_expired
  PairingFailure.Restricted -> R.string.err_restricted
  PairingFailure.NeedsSetup -> R.string.tv_err_needs_setup
  PairingFailure.MustChangePassword -> R.string.tv_err_must_change_password
  PairingFailure.Busy -> R.string.err_pair_busy
  PairingFailure.SourceBanned -> R.string.err_sign_in_banned
  PairingFailure.SourceBannedPermanent -> R.string.err_sign_in_banned_permanent
  PairingFailure.Unreachable -> R.string.tv_err_unreachable
  PairingFailure.Incompatible -> R.string.tv_err_incompatible
  PairingFailure.Generic -> R.string.tv_err_generic
}

/** The TV-facing slice of a staging pairing API, kept small so polling races are testable. */
interface PairingTransport {
  val api: ApiClient
  fun seedDevice(device: String?) {}
  suspend fun start(deviceLabel: String): PairingStartOutcome
  suspend fun poll(pollToken: String): PairingPollOutcome
  suspend fun me(): MeResult = api.me()
  suspend fun settings(): SettingsResponse
  fun stagedSession(): String?
  fun stagedDevice(): String? = null
}

private class StagedPairingTransport(private val address: ServerAddress) : PairingTransport {
  private val memory = MemorySessionPersistence()
  private var cookies: CookieStore? = null
  private var client: ApiClient? = null

  private fun open(): ApiClient = client ?: run {
    val store = CookieStore(address.origin, memory).also { cookies = it }
    ApiClient(address, store).also { client = it }
  }

  override val api: ApiClient get() = open()

  override fun seedDevice(device: String?) {
    memory.saveDevice(address.origin, device)
  }

  override suspend fun start(deviceLabel: String) = open().startPairing(deviceLabel)
  override suspend fun poll(pollToken: String) = open().pollPairing(pollToken)
  override suspend fun settings() = open().settings()
  override fun stagedSession(): String? = cookies?.currentSession()
  override fun stagedDevice(): String? = cookies?.currentDevice()
}

fun interface PairingTransportFactory {
  fun open(address: ServerAddress): PairingTransport
}

private val defaultPairingTransport = PairingTransportFactory { StagedPairingTransport(it) }

/** The sign-in screen's state and actions, so the screen and polling races can be tested. */
interface SignInActions {
  val state: SignInState
  fun onServerChange(value: String)
  fun onUsernameChange(value: String)
  fun onPasswordChange(value: String)
  fun onCodeChange(value: String)
  fun checkServer()
  fun signIn()
  fun submitCode()
  fun cancelCode()
  fun startPairing()
  fun cancelPairing()
  fun onScreenLeave()
}

class SignInViewModel(
  private val store: SessionStore,
  private val onSignedIn: (String, String?, Section, ApiClient, Boolean, Boolean, AvatarDto?) -> Unit,
  private val pairingFactory: PairingTransportFactory = defaultPairingTransport,
  private val now: () -> Long = System::currentTimeMillis,
  private val wait: suspend (Long) -> Unit = { delay(it) },
  private val deviceLabel: String = "${Build.MANUFACTURER} ${Build.MODEL}".trim()
    .ifBlank { "Android TV" }
    .take(80),
  private val deviceName: () -> String? = { null },
) : ViewModel(), SignInActions {

  override var state by mutableStateOf(SignInState())
    private set

  private var pairingJob: Job? = null
  private var generation = 0L
  private var leaving: ServerAddress? = null

  /** Called each time the sign-in screen is entered, with the address and error to show. */
  fun reset(address: String, error: ApiFailure?, mode: SignInMode = SignInMode.SignIn) {
    stopPairing()
    leaving = if (mode == SignInMode.ChangeServer) ServerAddress.parse(address) else null
    state = SignInState(server = address, error = error.takeIf { mode == SignInMode.SignIn }, mode = mode)
  }

  /** A new address voids every attempt still out against the old one (the generation moves on),
   *  so none of their answers may keep the screen busy or sign the TV in there. */
  override fun onServerChange(value: String) {
    stopPairing()
    state = state.copy(
      busy = false,
      server = value,
      check = ServerCheck.Idle,
      error = null,
      errorSeconds = null,
      pairing = PairingState.Idle,
      challenge = null,
      challengeServer = null,
      code = "",
    )
  }

  override fun onUsernameChange(value: String) {
    state = state.copy(username = value, error = null, errorSeconds = null)
  }

  override fun onPasswordChange(value: String) {
    state = state.copy(password = value, error = null, errorSeconds = null)
  }

  override fun onCodeChange(value: String) {
    state = state.copy(code = value, error = null, errorSeconds = null)
  }

  /** Signing in again where the TV already is would end the session it means to keep. */
  private fun refusesSame(address: ServerAddress): Boolean {
    if (leaving?.display != address.display) return false
    state = state.copy(check = ServerCheck.Same)
    return true
  }

  /** The reachability line under the address field, checked when the field is left. */
  override fun checkServer() {
    val address = ServerAddress.parse(state.server)
    if (address == null) {
      state = state.copy(check = ServerCheck.Failed(ApiFailure.Unreachable))
      return
    }
    if (state.check is ServerCheck.Found || refusesSame(address)) return
    val mine = generation
    viewModelScope.launch {
      state = state.copy(check = ServerCheck.Checking)
      try {
        val version = stagedClient(address, includeSession = !state.mode.returns).status().version
        if (isCurrent(mine)) state = state.copy(check = ServerCheck.Found(version))
      } catch (error: ApiError) {
        if (isCurrent(mine)) state = state.copy(check = ServerCheck.Failed(error.failure))
      }
    }
  }

  override fun signIn() {
    if (state.busy) return
    stopPairing()
    state = state.copy(pairing = PairingState.Idle)
    val address = ServerAddress.parse(state.server)
    if (address == null) {
      state = state.copy(check = ServerCheck.Failed(ApiFailure.Unreachable), error = ApiFailure.Unreachable)
      return
    }
    if (refusesSame(address)) return
    val username = state.username
    val password = state.password
    val server = state.server
    val addAccount = state.mode.returns
    val mine = generation
    viewModelScope.launch {
      state = state.copy(busy = true, error = null, errorSeconds = null, missing = null, check = ServerCheck.Checking)
      val api = stagedClient(address, includeSession = !addAccount)
      try {
        val version = api.status().version
        if (!isCurrent(mine)) return@launch
        state = state.copy(check = ServerCheck.Found(version))
        if (!addAccount) {
          val existing = runCatching { api.me() }.getOrNull()
          if (!isCurrent(mine)) return@launch
          when (val me = existing) {
            MeResult.Setup -> return@launch fail(ApiFailure.NeedsSetup)
            is MeResult.SignedIn -> {
              succeed(
                address,
                me.username,
                me.language,
                api,
                mine,
                child = me.child,
                catalogue = me.catalogue,
                avatar = me.avatar,
              )
              return@launch
            }
            null -> Unit
          }
        }
        // A kept session needs neither; without one an empty form would only count as a failed attempt.
        val missing = when {
          username.isBlank() -> SignInField.Username
          password.isEmpty() -> SignInField.Password
          else -> null
        }
        if (missing != null) {
          state = state.copy(busy = false, missing = missing)
          return@launch
        }
        afterLogin(api, api.login(username, password, deviceName()), address, mine)
      } catch (error: ApiError) {
        if (!isCurrent(mine)) return@launch
        if (error.failure == ApiFailure.SecondFactor && !error.challenge.isNullOrBlank()) {
          state = state.copy(
            busy = false,
            password = "",
            code = "",
            error = null,
            errorSeconds = null,
            challenge = error.challenge,
            challengeServer = server,
          )
        } else {
          fail(error.failure, error.seconds)
        }
      }
    }
  }

  override fun submitCode() {
    val challenge = state.challenge ?: return
    if (state.busy) return
    val code = state.code
    val address = ServerAddress.parse(state.challengeServer ?: return)
    if (address == null) {
      state = state.copy(check = ServerCheck.Failed(ApiFailure.Unreachable), error = ApiFailure.Unreachable)
      return
    }
    val mine = generation
    val addAccount = state.mode.returns
    viewModelScope.launch {
      state = state.copy(busy = true, error = null, errorSeconds = null)
      val api = stagedClient(address, includeSession = !addAccount)
      try {
        afterLogin(api, api.loginCode(challenge, code, deviceName()), address, mine)
      } catch (error: ApiError) {
        if (!isCurrent(mine)) return@launch
        when (error.failure) {
          ApiFailure.BadCode -> state = state.copy(busy = false, code = "", error = ApiFailure.BadCode, errorSeconds = null)
          ApiFailure.ChallengeExpired -> state = state.copy(
            busy = false,
            challenge = null,
            challengeServer = null,
            code = "",
            error = ApiFailure.ChallengeExpired,
            errorSeconds = null,
          )
          else -> fail(error.failure, error.seconds)
        }
      }
    }
  }

  /** Not while a code is out: its answer could still sign the TV in behind the password form. */
  override fun cancelCode() {
    if (state.busy) return
    state = state.copy(challenge = null, challengeServer = null, code = "", error = null)
  }

  /** The part of a password sign-in that also follows a correct code. */
  private suspend fun afterLogin(api: ApiClient, login: LoginResult, address: ServerAddress, mine: Long) {
    if (!isCurrent(mine)) return
    if (login.mustChangePassword) {
      api.logout()
      if (!isCurrent(mine)) return
      if (!state.mode.returns) store.clearSession()
      fail(ApiFailure.MustChangePassword)
      return
    }
    if (login.twoFactorSetupRequired) {
      api.logout()
      if (!isCurrent(mine)) return
      if (!state.mode.returns) store.clearSession()
      fail(ApiFailure.TwoFactorSetup)
      return
    }
    val me = api.me() as? MeResult.SignedIn
    if (!isCurrent(mine)) return
    if (me == null) return fail(ApiFailure.SessionExpired)
    succeed(
      address,
      me.username,
      me.language,
      api,
      mine,
      child = me.child,
      catalogue = me.catalogue,
      avatar = me.avatar,
    )
  }

  override fun startPairing() {
    if (state.busy) return
    val address = ServerAddress.parse(state.server)
    if (address == null) {
      state = state.copy(
        check = ServerCheck.Failed(ApiFailure.Unreachable),
        pairing = PairingState.Failed(PairingErrorInfo(PairingFailure.Unreachable)),
      )
      return
    }
    if (refusesSame(address)) return
    stopPairing()
    val currentGeneration = generation
    state = state.copy(busy = true, pairing = PairingState.Starting, error = null, errorSeconds = null)
    pairingJob = viewModelScope.launch {
      val transport = pairingFactory.open(address)
      transport.seedDevice(store.loadDevice(address.origin))
      val started = transport.start(deviceName()?.takeIf { it.isNotBlank() } ?: deviceLabel)
      if (!isCurrent(currentGeneration)) return@launch
      when (started) {
        is PairingStartOutcome.Failed -> pairingFailed(started.error, currentGeneration)
        is PairingStartOutcome.Started -> {
          val interval = started.interval.coerceAtLeast(1) * 1_000L
          val expiresAt = now() + started.expiresIn.coerceAtLeast(1) * 1_000L
          state = state.copy(
            busy = false,
            pairing = PairingState.Waiting(
              started.code,
              started.expiresIn.coerceAtLeast(1),
              started.interval.coerceAtLeast(1),
              pairingLink(address, started.code),
            ),
          )
          pollPairing(address, transport, started.pollToken, interval, expiresAt, currentGeneration)
        }
      }
    }
  }

  override fun cancelPairing() {
    stopPairing()
    state = state.copy(pairing = PairingState.Idle, busy = false)
  }

  override fun onScreenLeave() {
    stopPairing()
  }

  private suspend fun pollPairing(
    address: ServerAddress,
    transport: PairingTransport,
    pollToken: String,
    baseInterval: Long,
    expiresAt: Long,
    currentGeneration: Long,
  ) {
    var waitMs = baseInterval
    var transportFailures = 0
    while (isCurrent(currentGeneration)) {
      val remaining = expiresAt - now()
      if (remaining <= 0) return pairingFailed(PairingErrorInfo(PairingFailure.Expired), currentGeneration)
      wait(min(waitMs, remaining))
      if (!isCurrent(currentGeneration)) return
      if (now() >= expiresAt) return pairingFailed(PairingErrorInfo(PairingFailure.Expired), currentGeneration)

      when (val answer = transport.poll(pollToken)) {
        PairingPollOutcome.Pending -> {
          waitMs = baseInterval
          transportFailures = 0
          refreshPairingExpiry(expiresAt, currentGeneration)
          clearPairingBan(currentGeneration)
        }
        is PairingPollOutcome.Approved -> {
          val me = try {
            transport.me() as? MeResult.SignedIn
          } catch (_: Exception) {
            null
          }
          if (me == null) {
            pairingFailed(PairingErrorInfo(PairingFailure.Generic), currentGeneration)
            return
          }
          succeed(
            address,
            me.username,
            me.language,
            transport.api,
            currentGeneration,
            child = me.child,
            catalogue = me.catalogue,
            avatar = me.avatar,
            loadSettings = { transport.settings() },
            sessionToken = transport::stagedSession,
            deviceToken = transport::stagedDevice,
          )
          return
        }
        is PairingPollOutcome.Failed -> when (answer.error.failure) {
          PairingFailure.SourceBannedPermanent ->
            return pairingFailed(answer.error, currentGeneration)
          PairingFailure.SourceBanned -> {
            val seconds = answer.error.seconds
            if (seconds == null) {
              return pairingFailed(
                answer.error.copy(failure = PairingFailure.SourceBannedPermanent),
                currentGeneration,
              )
            }
            if (now() + seconds * 1_000L >= expiresAt) {
              return pairingFailed(answer.error, currentGeneration)
            }
            waitMs = maxOf(baseInterval, seconds * 1_000L)
            refreshPairingExpiry(expiresAt, currentGeneration)
            showPairingBan(seconds, currentGeneration)
          }
          PairingFailure.Busy -> {
            waitMs = maxOf(baseInterval, (answer.error.seconds ?: 5).coerceAtLeast(1) * 1_000L)
            refreshPairingExpiry(expiresAt, currentGeneration)
            clearPairingBan(currentGeneration)
          }
          PairingFailure.Unreachable -> {
            transportFailures += 1
            waitMs = min(30_000L, baseInterval * (1L shl min(transportFailures, 3)))
            refreshPairingExpiry(expiresAt, currentGeneration)
            clearPairingBan(currentGeneration)
          }
          else -> return pairingFailed(answer.error, currentGeneration)
        }
      }
    }
  }

  private fun pairingFailed(error: PairingErrorInfo, currentGeneration: Long) {
    if (!isCurrent(currentGeneration)) return
    state = state.copy(busy = false, pairing = PairingState.Failed(error))
  }

  private fun refreshPairingExpiry(expiresAt: Long, currentGeneration: Long) {
    if (!isCurrent(currentGeneration)) return
    val current = state.pairing as? PairingState.Waiting ?: return
    val seconds = ((expiresAt - now()).coerceAtLeast(0) + 999) / 1_000
    state = state.copy(pairing = current.copy(expiresIn = seconds.toInt()))
  }

  private fun showPairingBan(seconds: Int, currentGeneration: Long) {
    if (!isCurrent(currentGeneration)) return
    val current = state.pairing as? PairingState.Waiting ?: return
    state = state.copy(pairing = current.copy(banSeconds = seconds))
  }

  private fun clearPairingBan(currentGeneration: Long) {
    if (!isCurrent(currentGeneration)) return
    val current = state.pairing as? PairingState.Waiting ?: return
    if (current.banSeconds != null) state = state.copy(pairing = current.copy(banSeconds = null))
  }

  private fun fail(failure: ApiFailure, seconds: Int? = null) {
    val check = if (state.check is ServerCheck.Checking) ServerCheck.Failed(failure) else state.check
    state = state.copy(busy = false, error = failure, errorSeconds = seconds, check = check)
  }

  private suspend fun succeed(
    address: ServerAddress,
    username: String,
    language: String?,
    api: ApiClient,
    expectedGeneration: Long,
    child: Boolean = false,
    catalogue: Boolean = false,
    avatar: AvatarDto? = null,
    loadSettings: (suspend () -> SettingsResponse)? = null,
    sessionToken: () -> String? = api::currentSession,
    deviceToken: () -> String? = api::currentDevice,
  ): Boolean {
    if (!isCurrent(expectedGeneration)) return false
    // The settings call proves the staged cookie works with the same client before adoption.
    val settings = runCatching { loadSettings?.invoke() ?: api.settings() }.getOrNull()
    if (!isCurrent(expectedGeneration)) return false
    val token = sessionToken()
    if (token == null) {
      if (state.pairing is PairingState.Idle) fail(ApiFailure.SessionExpired)
      else pairingFailed(PairingErrorInfo(PairingFailure.Generic), expectedGeneration)
      return false
    }
    store.saveSession(address.origin, token)
    store.saveDevice(address.origin, deviceToken())
    store.serverUrl = address.display
    val active = ApiClient(address, CookieStore(address.origin, store), deviceName = deviceName)
    SpoilerSetting.lastKnown = settings?.hideSpoilers ?: false
    ResumeOpenSetting.lastKnown = ResumeOpenSetting.of(settings?.resumeOpen)
    val start = if (child) Section.Home else startSection(settings?.startView)
    val uiLanguage = language ?: settings?.uiLanguage
    state = state.copy(busy = false, pairing = PairingState.Idle)
    onSignedIn(username, uiLanguage, start, active, child, child && catalogue, avatar)
    return true
  }

  private fun stopPairing() {
    generation += 1
    pairingJob?.cancel()
    pairingJob = null
  }

  private fun isCurrent(expected: Long): Boolean = generation == expected

  private fun stagedClient(address: ServerAddress, includeSession: Boolean = true): ApiClient {
    val memory = MemorySessionPersistence()
    memory.saveSession(address.origin, store.loadSession(address.origin).takeIf { includeSession })
    memory.saveDevice(address.origin, store.loadDevice(address.origin))
    return ApiClient(address, CookieStore(address.origin, memory))
  }

  override fun onCleared() {
    stopPairing()
    super.onCleared()
  }

  companion object {
    fun factory(
      store: SessionStore,
      onSignedIn: (String, String?, Section, ApiClient, Boolean, Boolean, AvatarDto?) -> Unit,
      deviceName: () -> String? = { null },
    ) =
      viewModelFactory { initializer { SignInViewModel(store, onSignedIn, deviceName = deviceName) } }
  }
}
