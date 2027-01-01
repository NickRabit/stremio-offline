package cz.stremiooffline.tv.data

import cz.stremiooffline.tv.playback.SubtitleUrls
import cz.stremiooffline.tv.playback.VersionProgress
import cz.stremiooffline.tv.diagnostics.AppLog
import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.channels.trySendBlocking
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlin.coroutines.EmptyCoroutineContext
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.serialization.EncodeDefault
import kotlinx.serialization.ExperimentalSerializationApi
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response

/** Every way a call can fail, before it is turned into a catalogued message. */
enum class ApiFailure {
  Unreachable, Incompatible, BadCredentials, TooMany, NeedsSetup, MustChangePassword, SessionExpired,
  NotFound, Forbidden, Generic, SecondFactor, TwoFactorSetup, BadCode, ChallengeExpired,
  SourceBanned, SourceBannedPermanent, SignInUnavailable,
}

/** A playback call waits for FFmpeg, not for a plain API answer. */
internal const val PLAYBACK_READ_TIMEOUT_S = 60L
internal const val SUBTITLE_SYNC_READ_TIMEOUT_S = 105L
internal const val STATUS_TIMEOUT_S = 5L
/** The live channel says something at least every twenty seconds. */
internal const val LIVE_READ_TIMEOUT_S = 45L
internal const val CLOCK_TIMEOUT_S = 5L

class ApiError(
  val failure: ApiFailure,
  val seconds: Int? = null,
  /** The server's own English message, when it sent one; the interface prefers it to a
   *  catalogue line for a refusal it can explain precisely. */
  val serverMessage: String? = null,
  /** The HTTP status the refusal carried, when it came from a response; a caller that must tell
   *  one refusal from another (a stale paging cursor, say) reads it rather than the mapped failure. */
  val status: Int? = null,
  val messageKey: String? = null,
  val challenge: String? = null,
) : Exception(serverMessage ?: failure.name)

data class ServerStatus(val version: String, val searchEverywhere: Boolean = false)

data class LoginResult(val username: String, val mustChangePassword: Boolean, val twoFactorSetupRequired: Boolean = false)

internal enum class TvUpdateReportResult { Accepted, StaleChannel, Rejected, Failed }

sealed interface MeResult {
  data object Setup : MeResult
  data class SignedIn(
    val username: String,
    val language: String?,
    val canSwitch: Boolean = false,
    val child: Boolean = false,
    val catalogue: Boolean = false,
    val avatar: AvatarDto? = null,
    val deviceCredential: Boolean = true,
  ) : MeResult
}

/** The decoder typed GETs share, including `GET /api/source-profiles`. Unknown keys stay ignored. */
internal val ApiJson = Json { ignoreUnknownKeys = true }
internal val SubtitleStyleJson = Json { encodeDefaults = true }
internal val SUBTITLE_STYLE_FIELDS = setOf("subtitleStyle", "subtitleStyleHdr")

/** The typed API of one Stremio Offline server. No call retries on its own. */
class ApiClient(
  private val address: ServerAddress,
  private val cookieStore: CookieStore,
  baseClient: OkHttpClient = OkHttpClient(),
  /** Where a response the caller no longer wants is closed: never the thread that cancelled it. */
  private val discardDispatcher: CoroutineDispatcher = Dispatchers.IO,
  /** What the television calls itself, told to the server on every /api/auth/me so the device
   *  list shows a renamed television without a new sign-in. Without it (a staged sign-in client)
   *  no header goes, and the server keeps the name it has; with it an empty name clears it. */
  private val deviceName: (() -> String?)? = null,
  /** Whether this television has the protection online films come in. */
  private val protectedPlayback: () -> Boolean = { deviceHasWidevine },
  /** What this television can show of an online film, asked for when one starts. */
  private val onlineDevice: () -> OnlineDeviceDto? = { TelevisionPicture.read() },
) : TvApi, ProfileApi {

  private val json = ApiJson
  private val catalogSearchJson = Json { ignoreUnknownKeys = true; explicitNulls = false; encodeDefaults = false }
  /** A track change that also turns the server's own subtitle off sends the explicit null. */
  private val trackJson = Json { ignoreUnknownKeys = true; encodeDefaults = true }
  /** The download body drops null media fields instead of sending them as `null`. */
  private val downloadJson = Json { ignoreUnknownKeys = true; explicitNulls = false; encodeDefaults = false }
  /** Progress carries the artwork and addon only when the player knew them. */
  private val progressJson = Json { ignoreUnknownKeys = true; explicitNulls = false; encodeDefaults = false }
  private val watchJson = Json { ignoreUnknownKeys = true; explicitNulls = false; encodeDefaults = false }
  /** A remote-state PATCH carries only the fields the caller set: a `null` field is dropped and
   *  an explicit `false` still travels. */
  private val patchJson = Json { ignoreUnknownKeys = true; explicitNulls = false; encodeDefaults = false }
  /** A switch body drops a null pin or password instead of sending them as `null`. */
  private val profileJson = Json { ignoreUnknownKeys = true; explicitNulls = false; encodeDefaults = false }
  private val mediaType = "application/json; charset=utf-8".toMediaType()

  // Coil and the player share this client; OkHttp's default of five calls per host made API
  // calls queue behind posters and segments.
  private val client = baseClient.newBuilder()
    .dispatcher(okhttp3.Dispatcher().apply { maxRequests = 64; maxRequestsPerHost = 16 })
    .connectTimeout(5, TimeUnit.SECONDS)
    .readTimeout(10, TimeUnit.SECONDS)
    .followRedirects(true)
    .cookieJar(cookieStore)
    .addNetworkInterceptor { chain ->
      val request = chain.request()
      if (address.isDowngrade(request.url)) throw IOException("Refusing to downgrade https to http")
      chain.proceed(request)
    }
    .build()

  /** Starting or restarting a conversion can take a while: FFmpeg answers long after the ten
   *  seconds every other call may wait. The playback calls get their own read timeout. */
  private val playbackClient = client.newBuilder()
    .readTimeout(PLAYBACK_READ_TIMEOUT_S, TimeUnit.SECONDS)
    .build()
  private val subtitleSyncClient = client.newBuilder()
    .readTimeout(SUBTITLE_SYNC_READ_TIMEOUT_S, TimeUnit.SECONDS)
    .build()
  /** An answer that took longer says nothing about the time any more. */
  private val clockClient by lazy {
    client.newBuilder().callTimeout(CLOCK_TIMEOUT_S, TimeUnit.SECONDS).build()
  }
  @Volatile private var reportingParty: String? = null
  private val partyReports = MutableStateFlow(0)
  private val statusClient = client.newBuilder()
    .readTimeout(STATUS_TIMEOUT_S, TimeUnit.SECONDS)
    .callTimeout(STATUS_TIMEOUT_S, TimeUnit.SECONDS)
    .build()

  /** The live channel stays open for hours, so it does not take one of the shared request slots. */
  private val liveClient by lazy {
    client.newBuilder()
      .dispatcher(okhttp3.Dispatcher())
      .readTimeout(LIVE_READ_TIMEOUT_S, TimeUnit.SECONDS)
      .build()
  }

  /** Told about every answer that says nobody is signed in, so the session can check whether it still lives. */
  @Volatile
  var onUnauthorized: (() -> Unit)? = null

  /** The one HTTP client of the session: images and the player share it so they share the cookie. */
  override val http: OkHttpClient get() = client

  fun currentSession(): String? = cookieStore.currentSession()

  fun currentDevice(): String? = cookieStore.currentDevice()

  override val serverAddress: String get() = address.display

  /** A server-relative address (an image, a stream) resolved against the configured prefix. */
  override fun url(path: String): String =
    if (path.startsWith("http://") || path.startsWith("https://")) path else address.resolve(path).toString()

  suspend fun status(): ServerStatus {
    val started = System.currentTimeMillis()
    call(Request.Builder().url(address.resolve("/api/status")).get().build()).closing { response ->
      val parsed = readBody(response).decodeOrNull<StatusResponse>()
      if (parsed?.status != "ok") {
        AppLog.apiFailure("GET", "/api/status", response.code, System.currentTimeMillis() - started)
        throw ApiError(ApiFailure.Incompatible)
      }
      return ServerStatus(parsed.version.orEmpty(), parsed.searchEverywhere)
    }
  }

  override suspend fun searchEverywhereEnabled(): Boolean = status().searchEverywhere

  override suspend fun startGlobalSearch(body: GlobalSearchStartDto): GlobalSearchStartResultDto {
    val payload = json.encodeToString(GlobalSearchStartDto.serializer(), body)
    return requestCancellable(
      Request.Builder().url(address.resolve("/api/search/everywhere")).post(payload.toRequestBody(mediaType)).build(),
    ).decode() ?: throw ApiError(ApiFailure.Generic)
  }

  override suspend fun pollGlobalSearch(id: String, revision: Int): GlobalSearchPollDto {
    val payload = json.encodeToString(PollRequest.serializer(), PollRequest(revision))
    return requestCancellable(
      Request.Builder().url(address.resolve("/api/search/everywhere/" + encode(id) + "/poll"))
        .post(payload.toRequestBody(mediaType))
        .build(),
    ).decode() ?: throw ApiError(ApiFailure.Generic)
  }

  override suspend fun pageGlobalSearch(id: String) {
    requestCancellable(
      Request.Builder().url(address.resolve("/api/search/everywhere/" + encode(id) + "/page"))
        .post("{}".toRequestBody(mediaType))
        .build(),
    )
  }

  override suspend fun retryGlobalSearchSource(id: String, sourceId: String) {
    requestCancellable(
      Request.Builder()
        .url(address.resolve("/api/search/everywhere/" + encode(id) + "/sources/" + encode(sourceId) + "/retry"))
        .post("{}".toRequestBody(mediaType))
        .build(),
    )
  }

  override suspend fun globalSearchMembers(id: String, memberKey: String, from: Int): GlobalSearchMemberPageDto =
    requestCancellable(
      Request.Builder()
        .url(address.resolve("/api/search/everywhere/" + encode(id) + "/members/" + encode(memberKey) + "?from=$from"))
        .get()
        .build(),
    ).decode() ?: throw ApiError(ApiFailure.Generic)

  override suspend fun deleteGlobalSearch(id: String) {
    try {
      requestCancellable(
        Request.Builder().url(address.resolve("/api/search/everywhere/" + encode(id))).delete().build(),
      )
    } catch (_: ApiError) {
    }
  }

  /** The version `/api/status` reports, read for the Settings screen's mismatch line. */
  override suspend fun serverVersion(): String = status().version

  override suspend fun network(): Boolean {
    val answer = request(Request.Builder().url(address.resolve("/api/network")).get().build())
      .decode<NetworkResponseDto>() ?: throw ApiError(ApiFailure.Generic)
    val away = answer.away ?: throw ApiError(ApiFailure.Generic)
    NetworkPlace.note(away)
    return away
  }

  suspend fun login(username: String, password: String, deviceName: String? = null): LoginResult {
    val started = System.currentTimeMillis()
    val payload = json.encodeToString(LoginRequest.serializer(), LoginRequest(username, password, true, deviceName))
    call(Request.Builder().url(address.resolve("/api/auth/login")).post(payload.toRequestBody(mediaType)).build())
      .closing { response ->
        val body = readBody(response)
        return when {
          response.isSuccessful -> {
            val parsed = body.decodeOrNull<LoginResponse>() ?: throw ApiError(ApiFailure.Generic)
            LoginResult(parsed.username.orEmpty(), parsed.mustChangePassword, parsed.twoFactorSetupRequired)
          }
          response.code == 401 -> {
            val parsed = body.decodeOrNull<ErrorBody>()
            val key = parsed?.messageKey
            throw ApiError(
              when (key) {
                "err.badCredentials" -> ApiFailure.BadCredentials
                "err.secondFactorRequired" -> ApiFailure.SecondFactor
                else -> ApiFailure.Generic
              },
              challenge = if (key == "err.secondFactorRequired") parsed?.challenge else null,
            )
          }
          else -> {
            AppLog.apiFailure("POST", "/api/auth/login", response.code, System.currentTimeMillis() - started)
            val error = body.decodeOrNull<ErrorBody>()
            val seconds = response.header("Retry-After")?.toIntOrNull() ?: error?.vars?.seconds
            throw when {
              response.code == 429 && error?.messageKey == "err.signInBanned" ->
                ApiError(ApiFailure.SourceBanned, seconds)
              response.code == 429 && error?.messageKey == "err.signInBannedPermanent" ->
                ApiError(ApiFailure.SourceBannedPermanent)
              response.code == 429 -> ApiError(ApiFailure.TooMany, error?.vars?.seconds)
              response.code == 503 && error?.messageKey == "err.signInUnavailable" ->
                ApiError(ApiFailure.SignInUnavailable)
              else -> ApiError(ApiFailure.Generic)
            }
          }
        }
      }
  }

  suspend fun loginCode(challenge: String, code: String, deviceName: String? = null): LoginResult {
    val started = System.currentTimeMillis()
    val normalized = code.trim().replace(" ", "")
    val field = if (normalized.length == 6 && normalized.all { it in '0'..'9' }) "code" else "recoveryCode"
    val payload = buildJsonObject {
      put("challenge", challenge)
      put(field, normalized)
      if (deviceName != null) put("deviceName", deviceName)
    }.toString()
    call(Request.Builder().url(address.resolve("/api/auth/login/code")).post(payload.toRequestBody(mediaType)).build())
      .closing { response ->
        val body = readBody(response)
        return when {
          response.isSuccessful -> {
            val parsed = body.decodeOrNull<LoginResponse>() ?: throw ApiError(ApiFailure.Generic)
            LoginResult(parsed.username.orEmpty(), parsed.mustChangePassword, parsed.twoFactorSetupRequired)
          }
          response.code == 401 -> {
            val key = body.decodeOrNull<ErrorBody>()?.messageKey
            throw ApiError(
              when (key) {
                "err.badCode" -> ApiFailure.BadCode
                "err.challengeExpired" -> ApiFailure.ChallengeExpired
                else -> ApiFailure.Generic
              },
            )
          }
          else -> {
            AppLog.apiFailure("POST", "/api/auth/login/code", response.code, System.currentTimeMillis() - started)
            val error = body.decodeOrNull<ErrorBody>()
            val seconds = response.header("Retry-After")?.toIntOrNull() ?: error?.vars?.seconds
            throw when {
              response.code == 429 && error?.messageKey == "err.signInBanned" ->
                ApiError(ApiFailure.SourceBanned, seconds)
              response.code == 429 && error?.messageKey == "err.signInBannedPermanent" ->
                ApiError(ApiFailure.SourceBannedPermanent)
              response.code == 429 -> ApiError(ApiFailure.TooMany, error?.vars?.seconds)
              response.code == 503 && error?.messageKey == "err.signInUnavailable" ->
                ApiError(ApiFailure.SignInUnavailable)
              else -> ApiError(ApiFailure.Generic)
            }
          }
        }
      }
  }

  suspend fun startPairing(deviceLabel: String): PairingStartOutcome {
    val payload = json.encodeToString(PairingStartRequest.serializer(), PairingStartRequest(deviceLabel))
    val request = Request.Builder()
      .url(address.resolve("/api/auth/pair/start"))
      .post(payload.toRequestBody(mediaType))
      .build()
    return try {
      callCancellable(request).closing { response ->
        val body = readBody(response, log = false)
        if (response.isSuccessful) {
          val parsed = body.decodeOrNull<PairingStartResponse>()
          if (parsed == null || parsed.code.length != 8 || parsed.pollToken.isBlank()) {
            PairingStartOutcome.Failed(PairingErrorInfo(PairingFailure.Incompatible))
          } else {
            PairingStartOutcome.Started(parsed.code, parsed.pollToken, parsed.expiresIn, parsed.interval)
          }
        } else {
          PairingStartOutcome.Failed(pairingError(response, body))
        }
      }
    } catch (error: ApiError) {
      PairingStartOutcome.Failed(
        PairingErrorInfo(
          if (error.failure == ApiFailure.Unreachable) PairingFailure.Unreachable else PairingFailure.Generic,
          serverMessage = error.serverMessage,
        ),
      )
    }
  }

  suspend fun pollPairing(pollToken: String): PairingPollOutcome {
    val payload = json.encodeToString(PairingPollRequest.serializer(), PairingPollRequest(pollToken))
    val request = Request.Builder()
      .url(address.resolve("/api/auth/pair/poll"))
      .post(payload.toRequestBody(mediaType))
      .build()
    return try {
      callCancellable(request).closing { response ->
        val body = readBody(response, log = false)
        if (!response.isSuccessful) return@closing PairingPollOutcome.Failed(pairingError(response, body))
        when (val parsed = body.decodeOrNull<PairingPollResponse>()) {
          null -> PairingPollOutcome.Failed(PairingErrorInfo(PairingFailure.Incompatible))
          else -> when (parsed.status) {
            "pending" -> PairingPollOutcome.Pending
            "approved" -> parsed.username?.let { PairingPollOutcome.Approved(it, parsed.language) }
              ?: PairingPollOutcome.Failed(PairingErrorInfo(PairingFailure.Incompatible))
            else -> PairingPollOutcome.Failed(PairingErrorInfo(PairingFailure.Generic))
          }
        }
      }
    } catch (error: ApiError) {
      PairingPollOutcome.Failed(
        PairingErrorInfo(
          if (error.failure == ApiFailure.Unreachable) PairingFailure.Unreachable else PairingFailure.Generic,
          serverMessage = error.serverMessage,
        ),
      )
    }
  }

  private val reportChannel = MutableStateFlow<String?>(null)
  internal val updateChannel = reportChannel.asStateFlow()
  private val pendingUpdateRequest = MutableStateFlow<TvUpdateRequestDto?>(null)
  internal val updateRequest = pendingUpdateRequest.asStateFlow()
  private var acceptedUpdateRequestId: String? = null
  private val reportSequence = java.util.concurrent.atomic.AtomicLong()
  private val identificationMutex = Mutex()
  private val reportingClient by lazy { client.newBuilder().followRedirects(false).build() }

  internal suspend fun reportTvUpdate(channel: String, snapshot: JsonObject): TvUpdateReportResult = identificationMutex.withLock {
    if (channel != reportChannel.value) return@withLock TvUpdateReportResult.StaleChannel
    val body = JsonObject(snapshot + ("sequence" to JsonPrimitive(reportSequence.incrementAndGet())))
    val request = Request.Builder().url(address.resolve("/api/auth/devices/current/tv-update"))
      .header("X-TV-Update", channel)
      .put(body.toString().toRequestBody(mediaType)).build()
    try {
      call(request, reportingClient, logFailure = false).closing { response ->
        when {
          response.isSuccessful -> TvUpdateReportResult.Accepted
          response.code == 409 -> TvUpdateReportResult.StaleChannel
          response.code in 400..499 && response.code != 408 && response.code != 429 -> TvUpdateReportResult.Rejected
          else -> TvUpdateReportResult.Failed
        }
      }
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (_: Exception) {
      TvUpdateReportResult.Failed
    }
  }

  internal fun consumeUpdateRequest(id: String) {
    if (pendingUpdateRequest.value?.id == id) pendingUpdateRequest.value = null
  }

  suspend fun me(): MeResult = identificationMutex.withLock { identify() }

  internal suspend fun refreshUpdateChannel(): MeResult = identificationMutex.withLock {
    identify(claimCommands = false, channelOnly = true)
  }

  override suspend fun announceDeviceName() {
    me()
  }

  private suspend fun identify(claimCommands: Boolean = true, channelOnly: Boolean = false): MeResult {
    val builder = Request.Builder().url(address.resolve("/api/auth/me")).get()
      .header("X-TV-Update", "1")
    if (claimCommands) builder.header("X-TV-Update-Command", "1")
    if (channelOnly) builder.header("X-TV-Update-Channel", "1")
    deviceName?.let { builder.header("X-Device-Name", deviceNameHeader(it()) ?: "") }
    val request = builder.build()
    val started = System.currentTimeMillis()
    call(request).closing { response ->
      if (!response.isSuccessful) {
        AppLog.apiFailure(request.method, request.url.encodedPath, response.code, System.currentTimeMillis() - started)
        val failure = when {
          response.code != 401 -> ApiFailure.Generic
          foreign(readBody(response).decodeOrNull<ErrorBody>()) -> ApiFailure.Incompatible
          else -> ApiFailure.SessionExpired
        }
        throw ApiError(failure, status = response.code)
      }
      val body = readBody(response)
      val parsed = body.decodeOrNull<MeResponse>() ?: throw ApiError(ApiFailure.Incompatible)
      if (parsed.setup) return MeResult.Setup
      if (parsed.twoFactorSetupRequired) throw ApiError(ApiFailure.TwoFactorSetup)
      val child = parsed.child
      reportChannel.value = response.header("X-TV-Update")?.takeIf {
        !child && it.matches(Regex("[A-Za-z0-9_-]{24}"))
      }
      val request = parsed.tvUpdateRequest?.takeIf {
        !child && it.id.matches(Regex("[A-Za-z0-9_-]{24}"))
      }
      if (request != null && request.id != acceptedUpdateRequestId) {
        acceptedUpdateRequestId = request.id
        pendingUpdateRequest.value = request
      }
      return MeResult.SignedIn(
        parsed.username ?: throw ApiError(ApiFailure.SessionExpired),
        parsed.language,
        parsed.canSwitch,
        child,
        child && parsed.catalogue,
        parsed.avatar,
        parsed.deviceCredential,
      )
    }
  }

  override suspend fun profiles(): ProfilesDto {
    val body = request(Request.Builder().url(address.resolve("/api/profiles")).get().build())
    return body.decode<ProfilesDto>() ?: ProfilesDto()
  }

  override suspend fun avatarPresets(): List<String> =
    request(Request.Builder().url(address.resolve("/api/avatar/presets")).get().build())
      .decode<AvatarPresetsResponse>()?.presets ?: emptyList()

  override suspend fun setAvatar(preset: String?): AvatarDto? {
    val payload = json.encodeToString(AvatarPatchRequest.serializer(), AvatarPatchRequest(preset))
    val answer = request(
      Request.Builder()
        .url(address.resolve("/api/auth/avatar"))
        .patch(payload.toRequestBody(mediaType))
        .build(),
    ).decode<AvatarResponse>() ?: throw ApiError(ApiFailure.Generic)
    return answer.avatar
  }

  override suspend fun switchProfile(id: String, pin: String?, password: String?): SwitchOutcome {
    val started = System.currentTimeMillis()
    val payload = profileJson.encodeToString(SwitchProfileRequest.serializer(), SwitchProfileRequest(id, pin, password))
    val request = Request.Builder()
      .url(address.resolve("/api/profiles/switch"))
      .post(payload.toRequestBody(mediaType))
      .build()
    return try {
      call(request).closing { response ->
        // The headers already carry the new profile's cookie, so a lost body does not undo the switch.
        val body = try {
          readBody(response, log = false)
        } catch (error: ApiError) {
          if (response.isSuccessful) "" else throw error
        }
        val error = body.decodeOrNull<ErrorBody>()
        when {
          response.isSuccessful -> {
            val parsed = body.decodeOrNull<SwitchProfileResponse>()
            SwitchOutcome.Switched(parsed?.username.orEmpty(), parsed?.language)
          }
          response.code == 401 && error?.messageKey == "err.badPin" -> SwitchOutcome.WrongPin
          response.code == 401 && error?.messageKey == "err.badCredentials" -> SwitchOutcome.WrongPassword
          response.code == 403 && error?.messageKey == "err.pinLocked" -> SwitchOutcome.PinLocked
          response.code == 403 && error?.messageKey == "err.secondFactorRequired" -> SwitchOutcome.SecondFactor
          response.code == 404 -> SwitchOutcome.Unavailable
          response.code == 429 -> SwitchOutcome.Wait(error?.vars?.seconds ?: 0)
          else -> {
            AppLog.apiFailure("POST", "/api/profiles/switch", response.code, System.currentTimeMillis() - started)
            SwitchOutcome.Failed(
              when (response.code) {
                401 -> ApiFailure.SessionExpired
                403 -> ApiFailure.Forbidden
                else -> ApiFailure.Generic
              },
            )
          }
        }
      }
    } catch (error: ApiError) {
      SwitchOutcome.Failed(error.failure)
    }
  }

  override suspend fun forgetProfile(id: String, pin: String?, password: String?): ForgetOutcome {
    val started = System.currentTimeMillis()
    val payload = profileJson.encodeToString(SwitchProfileRequest.serializer(), SwitchProfileRequest(id, pin, password))
    val request = Request.Builder()
      .url(address.resolve("/api/profiles/forget"))
      .post(payload.toRequestBody(mediaType))
      .build()
    return try {
      call(request).closing { response ->
        val body = readBody(response, log = false)
        val error = body.decodeOrNull<ErrorBody>()
        when {
          response.isSuccessful -> ForgetOutcome.Forgotten
          response.code == 401 && error?.messageKey == "err.badPin" -> ForgetOutcome.WrongPin
          response.code == 401 && error?.messageKey == "err.badCredentials" -> ForgetOutcome.WrongPassword
          response.code == 403 && error?.messageKey == "err.pinLocked" -> ForgetOutcome.PinLocked
          response.code == 404 -> ForgetOutcome.Unavailable
          response.code == 429 -> ForgetOutcome.Wait(error?.vars?.seconds ?: 0)
          else -> {
            AppLog.apiFailure("POST", "/api/profiles/forget", response.code, System.currentTimeMillis() - started)
            ForgetOutcome.Failed(
              when (response.code) {
                401 -> ApiFailure.SessionExpired
                403 -> ApiFailure.Forbidden
                else -> ApiFailure.Generic
              },
            )
          }
        }
      }
    } catch (error: ApiError) {
      ForgetOutcome.Failed(error.failure)
    }
  }

  override suspend fun settings(): SettingsResponse {
    val request = Request.Builder().url(address.resolve("/api/settings")).get().build()
    val started = System.currentTimeMillis()
    call(request).closing { response ->
      if (!response.isSuccessful) {
        AppLog.apiFailure(request.method, request.url.encodedPath, response.code, System.currentTimeMillis() - started)
        throw ApiError(ApiFailure.Generic)
      }
      return readBody(response).decodeOrNull<SettingsResponse>() ?: SettingsResponse()
    }
  }

  override suspend fun languages(): List<LanguageDto> =
    request(Request.Builder().url(address.resolve("/api/languages")).get().build()).decode() ?: emptyList()

  override suspend fun sourceProfiles(): List<SourceProfileDto> =
    request(Request.Builder().url(address.resolve("/api/source-profiles")).get().build())
      .decode<SourceProfilesResponseDto>()?.profiles ?: emptyList()

  /** One personal preference per request, spelled as the body's only key: the server refuses a
   *  body that names an instance field, and a non-administrator must never send one. */
  override suspend fun updateSettings(field: String, value: String): SettingsResponse {
    val payload = buildJsonObject { put(field, value) }.toString()
    return request(Request.Builder().url(address.resolve("/api/settings")).patch(payload.toRequestBody(mediaType)).build())
      .decode() ?: throw ApiError(ApiFailure.Generic)
  }

  override suspend fun updateSettingFlag(field: String, value: Boolean): SettingsResponse {
    val payload = buildJsonObject { put(field, value) }.toString()
    return request(Request.Builder().url(address.resolve("/api/settings")).patch(payload.toRequestBody(mediaType)).build())
      .decode() ?: throw ApiError(ApiFailure.Generic)
  }

  /** The whole personal Home arrangement travels as one `homeLayout` object. */
  override suspend fun updateHomeLayout(layout: HomeLayoutDto?): SettingsResponse {
    val payload = HomeLayoutJson.encodeToString(HomeLayoutPatch.serializer(), HomeLayoutPatch(layout))
    return request(Request.Builder().url(address.resolve("/api/settings")).patch(payload.toRequestBody(mediaType)).build())
      .decode() ?: throw ApiError(ApiFailure.Generic)
  }

  /** Every field travels, defaults included: the server accepts a look only with all seven. */
  override suspend fun updateSubtitleStyles(styles: Map<String, SubtitleStyleDto?>): SettingsResponse {
    require(styles.keys.all { it in SUBTITLE_STYLE_FIELDS }) { "not a subtitle style field" }
    val payload = buildJsonObject {
      for ((field, style) in styles) {
        put(field, style?.let { SubtitleStyleJson.encodeToJsonElement(SubtitleStyleDto.serializer(), it) } ?: JsonNull)
      }
    }.toString()
    return request(Request.Builder().url(address.resolve("/api/settings")).patch(payload.toRequestBody(mediaType)).build())
      .decode() ?: throw ApiError(ApiFailure.Generic)
  }

  suspend fun logout(device: Boolean = false): Int? {
    val payload = if (device) """{"device":true}""" else "{}"
    return try {
      call(
        Request.Builder()
          .url(address.resolve("/api/auth/logout"))
          .post(payload.toRequestBody(mediaType))
          .build(),
      ).closing { response ->
        when (response.code) {
          200 -> readBody(response).decodeOrNull<LogoutResponse>()?.remaining
          204 -> 0
          else -> null
        }
      }
    } catch (_: ApiError) {
      null
    }
  }

  suspend fun deviceCredential() {
    request(
      Request.Builder()
        .url(address.resolve("/api/auth/device"))
        .post("{}".toRequestBody(mediaType))
        .build(),
    )
  }

  /** One page of the library tree. An unknown item kind is dropped rather than failing the page. */
  override suspend fun browse(path: String?, limit: Int, skip: Int, query: String): BrowseResult {
    val suffix = buildString {
      append("?limit=").append(limit).append("&skip=").append(skip)
      if (!path.isNullOrEmpty()) append("&path=").append(encode(path))
      if (query.isNotEmpty()) append("&query=").append(encode(query))
    }
    val page = request(Request.Builder().url(address.resolve("/api/library/browse$suffix")).get().build())
      .decode<BrowsePage>() ?: throw ApiError(ApiFailure.Generic)
    return BrowseResult(page.path, browseItems(page), page.total, page.pending, page.unreachable)
  }

  /** Mints a playable source for one library file. */
  override suspend fun librarySource(path: String): SourceDto {
    val payload = json.encodeToString(SourceRequest.serializer(), SourceRequest(path))
    return request(Request.Builder().url(address.resolve("/api/library/source")).post(payload.toRequestBody(mediaType)).build())
      .decode<SourceDto>() ?: throw ApiError(ApiFailure.Generic)
  }

  /** The title a library file is bound to. Every non-answer -- an unbound file, a path this
   *  account may not see, a route an older server does not have -- is null, which the player
   *  reads as "no addon sources for this file". */
  override suspend fun libraryTitle(path: String): LibraryTitleDto? {
    val body = try {
      request(Request.Builder().url(address.resolve("/api/library/title?path=" + encode(path))).get().build())
    } catch (error: ApiError) {
      return null
    }
    return body.decode<LibraryTitleDto>()?.takeIf { it.id.isNotBlank() }
  }

  /** One page of the one merged Favourites list. */
  override suspend fun favorites(filter: FavoriteFilter, limit: Int, skip: Int): FavoritesPage {
    val query = "?filter=${filter.wire}&limit=$limit&skip=$skip"
    val page = request(Request.Builder().url(address.resolve("/api/favorites$query")).get().build())
      .decode<FavoritesPageDto>() ?: throw ApiError(ApiFailure.Generic)
    return FavoritesPage(favoriteItems(page), page.total, page.pending, page.partial, page.items.size)
  }

  override suspend fun lists(): ListsResponse =
    request(Request.Builder().url(address.resolve("/api/lists")).get().build())
      .decode<ListsResponse>() ?: throw ApiError(ApiFailure.Generic)

  override suspend fun list(id: String, offset: Int, limit: Int): ListResponse =
    request(
      Request.Builder()
        .url(address.resolve("/api/lists/" + encode(id) + "?offset=$offset&limit=$limit"))
        .get()
        .build(),
    ).decode<ListResponse>() ?: throw ApiError(ApiFailure.Generic)

  override suspend fun pinList(id: String, pinned: Boolean): ListSummary {
    val payload = buildJsonObject { put("pinned", pinned) }
    return request(
      Request.Builder()
        .url(address.resolve("/api/lists/" + encode(id) + "/pin"))
        .put(payload.toString().toRequestBody(mediaType))
        .build(),
    ).decode<ListSummary>() ?: throw ApiError(ApiFailure.Generic)
  }

  override suspend fun listsContaining(type: String, id: String): List<String> =
    request(
      Request.Builder()
        .url(address.resolve("/api/lists/containing?type=" + encode(type) + "&id=" + encode(id)))
        .get()
        .build(),
    ).decode<ListsContainingResponse>()?.lists ?: throw ApiError(ApiFailure.Generic)

  override suspend fun titleStatus(type: String, id: String): TitleStatusDto =
    request(
      Request.Builder()
        .url(address.resolve("/api/title-status/" + encode(type) + "/" + encode(id)))
        .get()
        .build(),
    ).decode<TitleStatusDto>() ?: throw ApiError(ApiFailure.Generic)

  override suspend fun setTitleStatus(type: String, id: String, status: String?, name: String?): TitleStatusDto {
    val payload = buildJsonObject {
      put("status", status?.let(::JsonPrimitive) ?: JsonNull)
      name?.takeIf { it.isNotBlank() }?.let { put("name", it) }
    }
    return request(
      Request.Builder()
        .url(address.resolve("/api/title-status/" + encode(type) + "/" + encode(id)))
        .put(payload.toString().toRequestBody(mediaType))
        .build(),
    ).decode<TitleStatusDto>() ?: throw ApiError(ApiFailure.Generic)
  }

  override suspend fun addToList(id: String, item: ListItemView): ListItemView {
    val payload = buildJsonObject {
      put("type", item.type)
      put("id", item.id)
      put("name", item.name)
      item.year?.let { put("year", it) }
      item.poster?.let { put("poster", it) }
      put("origin", buildJsonObject { put("kind", "catalog") })
    }
    return request(
      Request.Builder()
        .url(address.resolve("/api/lists/" + encode(id) + "/items"))
        .post(payload.toString().toRequestBody(mediaType))
        .build(),
    ).decode<ListItemView>() ?: throw ApiError(ApiFailure.Generic)
  }

  override suspend fun removeFromList(id: String, type: String, titleId: String) {
    request(
      Request.Builder()
        .url(
          address.resolve(
            "/api/lists/" + encode(id) + "/items/" + encode(type) + "/" + encode(titleId),
          ),
        )
        .delete()
        .build(),
    )
  }

  override suspend fun trackers(): TrackerOverviewDto =
    request(Request.Builder().url(address.resolve("/api/trackers")).get().build())
      .decode<TrackerOverviewDto>() ?: throw ApiError(ApiFailure.Generic)

  override suspend fun startTraktConnect(): TrackerConnectStatusDto =
    request(
      Request.Builder()
        .url(address.resolve("/api/trackers/trakt/connect"))
        .post("{}".toRequestBody(mediaType))
        .build(),
    ).decode<TrackerConnectStatusDto>() ?: throw ApiError(ApiFailure.Generic)

  override suspend fun traktConnectStatus(): TrackerConnectStatusDto =
    request(Request.Builder().url(address.resolve("/api/trackers/trakt/connect")).get().build())
      .decode<TrackerConnectStatusDto>() ?: throw ApiError(ApiFailure.Generic)

  override suspend fun cancelTraktConnect() {
    request(
      Request.Builder()
        .url(address.resolve("/api/trackers/trakt/connect"))
        .delete()
        .build(),
    )
  }

  override suspend fun disconnectTrakt() {
    request(Request.Builder().url(address.resolve("/api/trackers/trakt")).delete().build())
  }

  override suspend fun syncTrakt() {
    request(
      Request.Builder()
        .url(address.resolve("/api/trackers/trakt/sync"))
        .post("{}".toRequestBody(mediaType))
        .build(),
    )
  }

  /** One page of the one merged Continue watching list, filtered by card kind. */
  override suspend fun resume(filter: ResumeFilter, limit: Int, skip: Int): ResumePage {
    val query = "?filter=${filter.wire}&limit=$limit&skip=$skip"
    val page = request(Request.Builder().url(address.resolve("/api/resume$query")).get().build())
      .decode<ResumePageDto>() ?: throw ApiError(ApiFailure.Generic)
    return ResumePage(resumeCards(page), page.total, page.pending, page.partial, page.items.size)
  }

  /** Forgets every stored key behind one card in a single owner-scoped write. */
  override suspend fun forgetProgress(keys: List<String>, unwatched: Boolean) {
    if (keys.isEmpty()) return
    val payload = json.encodeToString(ForgetRequest.serializer(), ForgetRequest(keys, unwatched))
    request(Request.Builder().url(address.resolve("/api/progress/forget")).post(payload.toRequestBody(mediaType)).build())
  }

  /** Stars or unstars a library file or folder. */
  override suspend fun setFavorite(path: String, favorite: Boolean): FavoriteToggleDto {
    val payload = json.encodeToString(FavoriteRequest.serializer(), FavoriteRequest(path, favorite))
    return request(Request.Builder().url(address.resolve("/api/library/favorite")).post(payload.toRequestBody(mediaType)).build())
      .decode() ?: FavoriteToggleDto(path, favorite)
  }

  override suspend fun watchedTitle(type: String, id: String): WatchedTitleDto =
    request(
      Request.Builder()
        .url(address.resolve("/api/watched/title/" + encode(type) + "/" + encode(id)))
        .get()
        .build(),
    ).decode() ?: throw ApiError(ApiFailure.Generic)

  override suspend fun markWatched(request: MarkWatchedDto): WatchedTitleDto {
    val payload = watchJson.encodeToString(MarkWatchedDto.serializer(), request)
    return request(
      Request.Builder()
        .url(address.resolve("/api/watched"))
        .post(payload.toRequestBody(mediaType))
        .build(),
    ).decode() ?: throw ApiError(ApiFailure.Generic)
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
    serverOnlineId(sourceId)?.let { return startOnline(it) }
    val payload = json.encodeToString(
      PlaybackStartRequest.serializer(),
      PlaybackStartRequest(
        sourceId,
        capabilities,
        time,
        subtitleIds,
        audioLanguage = audioLanguage,
        // An explicit null is a request of its own: "no embedded subtitle", whatever the account
        // settings say. A null that means "the settings decide" is left out of the body entirely.
        subtitleLanguage = if (subtitleOff) JsonNull else subtitleLanguage?.let(::JsonPrimitive),
        subtitleForced = subtitleForced,
        quality = quality,
        addonSubtitleLanguages = addonSubtitleLanguages,
      ),
    )
    return request(Request.Builder().url(address.resolve("/api/playback")).post(payload.toRequestBody(mediaType)).build(), playbackClient)
      .decode<PlaybackDescriptorDto>() ?: throw ApiError(ApiFailure.Generic)
  }

  /** An online film is a playback of its own kind: its tracks are known only once the player reads it. */
  private suspend fun startOnline(sourceId: String): PlaybackDescriptorDto {
    // Looking through the decoders takes a while on an older television.
    val device = withContext(Dispatchers.IO) { onlineDevice() }
    val payload = progressJson.encodeToString(OnlineStartRequest.serializer(), onlineStart(sourceId, device))
    val started = request(Request.Builder().url(address.resolve("/api/online")).post(payload.toRequestBody(mediaType)).build(), playbackClient)
      .decode<OnlineStartDto>() ?: throw ApiError(ApiFailure.Generic)
    return PlaybackDescriptorDto(id = onlineId(started.id), mode = ONLINE_KIND, url = started.manifestUrl, licenseUrl = started.licenseUrl)
  }

  /** Where one playback is kept alive and ended. */
  private fun playbackPath(id: String): String = serverOnlineId(id)?.let { "/api/online/$it" } ?: "/api/playback/$id"

  override suspend fun trackPlayback(id: String, change: TrackChange): PlaybackDescriptorDto {
    val payload = when (change) {
      is TrackChange.Audio -> if (change.subtitleOff) {
        trackJson.encodeToString(TrackAudioOffRequest.serializer(), TrackAudioOffRequest(change.index, null, change.time))
      } else {
        json.encodeToString(TrackAudioRequest.serializer(), TrackAudioRequest(change.index, change.time))
      }
      is TrackChange.Subtitle -> json.encodeToString(TrackSubtitleRequest.serializer(), TrackSubtitleRequest(change.index, change.time))
      is TrackChange.Quality -> change.playing?.let {
        trackJson.encodeToString(TrackQualityPlayingRequest.serializer(), TrackQualityPlayingRequest(change.quality, change.time, it.audio, it.subtitle))
      } ?: trackJson.encodeToString(TrackQualityRequest.serializer(), TrackQualityRequest(change.quality, change.time))
    }
    return request(Request.Builder().url(address.resolve("/api/playback/$id/track")).post(payload.toRequestBody(mediaType)).build(), playbackClient)
      .decode<PlaybackDescriptorDto>() ?: throw ApiError(ApiFailure.Generic)
  }

  override suspend fun understoodSound(id: String, audioTrack: Int, understood: Boolean) {
    val payload = buildJsonObject {
      put("audioTrack", audioTrack)
      put("understood", understood)
    }.toString()
    request(Request.Builder().url(address.resolve("/api/playback/$id/understood")).post(payload.toRequestBody(mediaType)).build(), playbackClient)
  }

  override suspend fun seekPlayback(id: String, time: Double): PlaybackDescriptorDto {
    val payload = json.encodeToString(TimeRequest.serializer(), TimeRequest(time))
    return request(Request.Builder().url(address.resolve("/api/playback/$id/seek")).post(payload.toRequestBody(mediaType)).build(), playbackClient)
      .decode<PlaybackDescriptorDto>() ?: throw ApiError(ApiFailure.Generic)
  }

  override suspend fun seekSidecar(id: String, position: Double, seekId: Long): SidecarSeekDto {
    val payload = json.encodeToString(SidecarSeekRequest.serializer(), SidecarSeekRequest(position, seekId))
    return request(Request.Builder().url(address.resolve("/api/playback/$id/sidecar/seek")).post(payload.toRequestBody(mediaType)).build(), playbackClient)
      .decode<SidecarSeekDto>() ?: throw ApiError(ApiFailure.Generic)
  }

  override suspend fun playbackStatus(id: String): PlaybackStatusDto? =
    request(Request.Builder().url(address.resolve("/api/playback/$id/status")).get().build(), statusClient)
      .decode<PlaybackStatusDto>()

  override suspend fun escalatePlayback(id: String, time: Double, playing: PlayingTracks?, copy: Boolean): PlaybackDescriptorDto {
    val payload = buildJsonObject {
      put("time", time)
      if (copy) put("stalled", true)
      if (playing != null) {
        put("audio", playing.audio)
        put("subtitle", playing.subtitle)
      }
    }.toString()
    return request(Request.Builder().url(address.resolve("/api/playback/$id/escalate")).post(payload.toRequestBody(mediaType)).build(), playbackClient)
      .decode<PlaybackDescriptorDto>() ?: throw ApiError(ApiFailure.Generic)
  }

  override suspend fun pingPlayback(id: String, paused: Boolean?) {
    val payload = if (paused == null) "{}"
      else json.encodeToString(PausedRequest.serializer(), PausedRequest(paused))
    request(Request.Builder().url(address.resolve(playbackPath(id) + "/ping")).post(payload.toRequestBody(mediaType)).build())
  }

  override suspend fun sidecar(url: String, position: Double, delay: Double): SidecarFetch? {
    val poll = SubtitleUrls.sidecar(url, position, delay)
    return call(Request.Builder().url(address.resolve(poll)).get().build()).closing { response ->
      if (response.code == 410) {
        val replacement = runCatching {
          json.decodeFromString(SidecarMoveDto.serializer(), readBody(response, log = false)).sidecarUrl
        }.getOrNull()
        return@closing SidecarFetch("", complete = false, coverage = Double.NEGATIVE_INFINITY, replacementUrl = replacement)
      }
      if (!response.isSuccessful) return@closing null
      val complete = response.header("x-sidecar-complete") == "1"
      val coverage = response.header("x-sidecar-coverage")?.toDoubleOrNull() ?: Double.POSITIVE_INFINITY
      SidecarFetch(readBody(response, log = false), complete, coverage)
    }
  }

  override suspend fun subtitles(type: String, id: String): List<AddonSubtitleDto> =
    request(Request.Builder().url(address.resolve("/api/subtitles/" + encode(type) + "/" + encode(id))).get().build())
      .decode() ?: emptyList()

  override suspend fun subtitleText(
    id: String,
    offset: Double,
    delay: Double,
    lang: String?,
    sync: Double,
    stretch: Double,
  ): String? {
    val path = SubtitleUrls.addon(id, offset, delay, lang, sync, stretch)
    return call(Request.Builder().url(address.resolve(path)).get().build()).closing { response ->
      if (!response.isSuccessful) null else readBody(response, log = false)
    }
  }

  override suspend fun subtitleSync(
    sessionId: String,
    subtitleId: String,
    lang: String?,
    audioTrack: Int,
    label: String?,
  ): SubtitleSyncDto {
    val payload = buildJsonObject {
      put("subtitleId", subtitleId)
      if (!lang.isNullOrBlank()) put("lang", lang)
      put("audioTrack", audioTrack)
      if (label != null) put("label", label)
    }.toString()
    return request(
      Request.Builder()
        .url(address.resolve("/api/playback/$sessionId/subtitle-sync"))
        .post(payload.toRequestBody(mediaType))
        .build(),
      subtitleSyncClient,
    ).decode() ?: throw ApiError(ApiFailure.Generic)
  }

  override suspend fun libraryNext(sourceId: String): NextFileDto? {
    val body = request(Request.Builder().url(address.resolve("/api/library/next/" + encode(sourceId))).get().build())
    if (body.isBlank() || body == "null") return null
    return body.decode()
  }

  override suspend fun startShuffle(path: String): ShuffleStartDto {
    val payload = json.encodeToString(ShuffleBody.serializer(), ShuffleBody(path))
    return request(Request.Builder().url(address.resolve("/api/shuffle")).post(payload.toRequestBody(mediaType)).build())
      .decode<ShuffleStartDto>() ?: throw ApiError(ApiFailure.Generic)
  }

  override suspend fun startRemoteShuffle(libraryId: String, parentId: String?): ShuffleStartDto {
    val payload = json.encodeToString(RemoteShuffleBody.serializer(), RemoteShuffleBody(ShuffleRemoteRequest(libraryId, parentId)))
    return request(Request.Builder().url(address.resolve("/api/shuffle")).post(payload.toRequestBody(mediaType)).build())
      .decode<ShuffleStartDto>() ?: throw ApiError(ApiFailure.Generic)
  }

  override suspend fun shuffleNext(id: String): ShuffleNextDto =
    request(
      Request.Builder()
        .url(address.resolve("/api/shuffle/" + encode(id) + "/next"))
        .post("{}".toRequestBody(mediaType))
        .build(),
    ).decode<ShuffleNextDto>() ?: throw ApiError(ApiFailure.Generic)

  override suspend fun deleteShuffle(id: String) {
    request(Request.Builder().url(address.resolve("/api/shuffle/" + encode(id))).delete().build())
  }

  override suspend fun introSegments(imdb: String, season: Int?, episode: Int?): IntroSegmentsDto {
    val query = buildString {
      append("/api/intro-segments?imdb=").append(encode(imdb))
      if (season != null && episode != null) append("&season=").append(season).append("&episode=").append(episode)
    }
    return request(Request.Builder().url(address.resolve(query)).get().build()).decode() ?: throw ApiError(ApiFailure.Generic)
  }

  override suspend fun deletePlayback(id: String) {
    request(Request.Builder().url(address.resolve(playbackPath(id))).delete().build())
  }

  /** The stored position of one progress key, or null when nothing is stored. */
  override suspend fun progress(key: String): ProgressDto? {
    val body = request(Request.Builder().url(address.resolve("/api/progress/" + encode(key))).get().build())
    if (body.isBlank() || body == "null") return null
    return body.decode<ProgressDto>()
  }

  override suspend fun catalogs(): List<CatalogDto> =
    request(Request.Builder().url(address.resolve("/api/catalogs")).get().build()).decode() ?: emptyList()

  override suspend fun searchable(): List<SearchableCatalogDto> =
    request(Request.Builder().url(address.resolve("/api/searchable")).get().build()).decode() ?: emptyList()

  override suspend fun libraries(): List<LibraryDto> =
    request(Request.Builder().url(address.resolve("/api/libraries")).get().build()).decode() ?: emptyList()

  override suspend fun catalog(addonKey: String, type: String, id: String, skip: Int, genre: String?): List<MetaDto> {
    val query = buildString {
      append("?addon=").append(encode(addonKey))
      append("&type=").append(encode(type))
      append("&id=").append(encode(id))
      if (skip > 0) append("&skip=").append(skip)
      if (!genre.isNullOrEmpty()) append("&genre=").append(encode(genre))
    }
    return request(Request.Builder().url(address.resolve("/api/catalog$query")).get().build()).decode() ?: emptyList()
  }

  override suspend fun catalogPage(
    addonKey: String,
    type: String,
    id: String,
    extra: Map<String, String>,
    skip: Int,
  ): List<MetaDto> {
    val query = buildString {
      append("?addon=").append(encode(addonKey))
      append("&type=").append(encode(type))
      append("&id=").append(encode(id))
      append("&skip=").append(skip)
      extra.forEach { (name, value) ->
        append("&extra.").append(encode(name)).append("=").append(encode(value))
      }
    }
    return request(Request.Builder().url(address.resolve("/api/catalog$query")).get().build()).decode() ?: emptyList()
  }

  override suspend fun search(query: String, cursor: String?, scope: SearchScope): SearchResultDto {
    val suffix = buildString {
      append("?query=").append(encode(query))
      if (!cursor.isNullOrEmpty()) append("&cursor=").append(encode(cursor))
      if (!scope.addonKey.isNullOrEmpty()) {
        append("&addon=").append(encode(scope.addonKey))
        if (!scope.catalogType.isNullOrEmpty()) append("&catalogType=").append(encode(scope.catalogType))
        if (!scope.catalogId.isNullOrEmpty()) append("&catalogId=").append(encode(scope.catalogId))
      }
    }
    return request(Request.Builder().url(address.resolve("/api/search$suffix")).get().build()).decode()
      ?: throw ApiError(ApiFailure.Generic)
  }

  override suspend fun startCatalogSearch(body: CatalogSearchStartDto): CatalogSearchStartResultDto {
    val payload = catalogSearchJson.encodeToString(CatalogSearchStartDto.serializer(), body)
    return requestCancellable(
      Request.Builder().url(address.resolve("/api/search/catalog")).post(payload.toRequestBody(mediaType)).build(),
    ).decode() ?: throw ApiError(ApiFailure.Generic)
  }

  override suspend fun pollCatalogSearch(id: String, revision: Int): CatalogSearchPollDto {
    val payload = json.encodeToString(PollRequest.serializer(), PollRequest(revision))
    return requestCancellable(
      Request.Builder().url(address.resolve("/api/search/catalog/" + encode(id) + "/poll"))
        .post(payload.toRequestBody(mediaType))
        .build(),
    ).decode() ?: throw ApiError(ApiFailure.Generic)
  }

  override suspend fun pageCatalogSearch(id: String): Int {
    val body = requestCancellable(
      Request.Builder().url(address.resolve("/api/search/catalog/" + encode(id) + "/page"))
        .post("{}".toRequestBody(mediaType))
        .build(),
    )
    return body.decode<PageRevision>()?.revision ?: throw ApiError(ApiFailure.Generic)
  }

  override suspend fun deleteCatalogSearch(id: String) {
    try {
      requestCancellable(
        Request.Builder().url(address.resolve("/api/search/catalog/" + encode(id))).delete().build(),
      )
    } catch (_: ApiError) {
    }
  }

  /** The account's search preferences and recent queries, shared with the web. */
  override suspend fun searchState(): SearchStateDto =
    request(Request.Builder().url(address.resolve("/api/search/state")).get().build())
      .decode<SearchStateDto>() ?: throw ApiError(ApiFailure.Generic)

  /** Best effort by contract: the server answers 204 whether or not it kept the query. */
  override suspend fun recordSearch(query: String) {
    val payload = json.encodeToString(SearchQueryRequest.serializer(), SearchQueryRequest(query))
    request(Request.Builder().url(address.resolve("/api/search/history")).post(payload.toRequestBody(mediaType)).build())
  }

  override suspend fun forgetSearch(query: String): SearchStateDto {
    val payload = json.encodeToString(SearchQueryRequest.serializer(), SearchQueryRequest(query))
    return request(Request.Builder().url(address.resolve("/api/search/history/forget")).post(payload.toRequestBody(mediaType)).build())
      .decode<SearchStateDto>() ?: throw ApiError(ApiFailure.Generic)
  }

  override suspend fun clearSearchHistory(): SearchStateDto =
    request(Request.Builder().url(address.resolve("/api/search/history")).delete().build())
      .decode<SearchStateDto>() ?: throw ApiError(ApiFailure.Generic)

  override suspend fun meta(type: String, id: String, language: String?): MetaDto {
    val suffix = if (!language.isNullOrEmpty()) "?language=" + encode(language) else ""
    return request(Request.Builder().url(address.resolve("/api/meta/" + encode(type) + "/" + encode(id) + suffix)).get().build()).decode()
      ?: throw ApiError(ApiFailure.Generic)
  }

  override suspend fun titleExtras(type: String, id: String, language: String?): TitleExtrasDto {
    val suffix = if (!language.isNullOrEmpty()) "?language=" + encode(language) else ""
    return request(
      Request.Builder()
        .url(address.resolve("/api/meta/" + encode(type) + "/" + encode(id) + "/extras" + suffix))
        .get()
        .build(),
    ).decode() ?: throw ApiError(ApiFailure.Generic)
  }

  override suspend fun seasonRatings(id: String, season: Int): SeasonRatingsDto =
    request(
      Request.Builder()
        .url(address.resolve("/api/meta/series/" + encode(id) + "/seasons/$season/ratings"))
        .get()
        .build(),
    ).decode() ?: throw ApiError(ApiFailure.Generic)

  override suspend fun filmSeries(type: String, id: String, language: String?): FilmSeriesResponseDto {
    val suffix = if (!language.isNullOrEmpty()) "?language=" + encode(language) else ""
    return request(
      Request.Builder()
        .url(address.resolve("/api/meta/" + encode(type) + "/" + encode(id) + "/film-series" + suffix))
        .get()
        .build(),
    ).decode() ?: throw ApiError(ApiFailure.Generic)
  }

  override suspend fun searchPeople(query: String, language: String?): PersonSearchDto {
    val suffix = if (!language.isNullOrEmpty()) "&language=" + encode(language) else ""
    return request(
      Request.Builder()
        .url(address.resolve("/api/person/search?query=" + encode(query) + suffix))
        .get()
        .build(),
    ).decode() ?: throw ApiError(ApiFailure.Generic)
  }

  override suspend fun person(tmdbId: Long, language: String?): PersonFilmographyDto {
    val suffix = if (!language.isNullOrEmpty()) "?language=" + encode(language) else ""
    return request(
      Request.Builder()
        .url(address.resolve("/api/person/$tmdbId$suffix"))
        .get()
        .build(),
    ).decode() ?: throw ApiError(ApiFailure.Generic)
  }

  override suspend fun personTitle(type: String, tmdbId: Long): PersonTitleResolutionDto =
    request(
      Request.Builder()
        .url(address.resolve("/api/person/title/" + encode(type) + "/$tmdbId"))
        .get()
        .build(),
    ).decode() ?: throw ApiError(ApiFailure.Generic)

  /** The source addons of one video, in the caller's own order. */
  override suspend fun streamSources(type: String, id: String): List<StreamSourceDto> =
    request(Request.Builder().url(address.resolve("/api/stream-sources/" + encode(type) + "/" + encode(id))).get().build()).decode()
      ?: emptyList()

  /** One addon's streams; asking each addon on its own keeps the slowest from holding the rest. */
  override suspend fun streams(type: String, id: String, addon: String?): List<StreamDto> {
    val suffix = if (!addon.isNullOrEmpty()) "?addon=" + encode(addon) else ""
    val started = System.currentTimeMillis()
    return call(Request.Builder().url(address.resolve("/api/streams/" + encode(type) + "/" + encode(id) + suffix)).get().build()).closing { response ->
      val body = mappedBody(response, started)
      // An empty list with this header is the addon's failure, not its answer.
      if (response.header("x-source-failed") != null) throw ApiError(ApiFailure.Generic)
      offerOnline(body.decode<List<StreamDto>>() ?: emptyList(), protectedPlayback = protectedPlayback)
    }
  }

  override suspend fun inspect(sourceId: String): InspectionDto {
    val payload = json.encodeToString(InspectRequest.serializer(), InspectRequest(sourceId))
    return requestCancellable(
      Request.Builder().url(address.resolve("/api/inspect")).post(payload.toRequestBody(mediaType)).build(),
      logFailure = false,
    ).decode() ?: throw ApiError(ApiFailure.Generic)
  }

  /** The library copies of one title or episode, asked beside the addons. */
  override suspend fun localStreams(type: String, id: String): List<StreamDto> =
    request(Request.Builder().url(address.resolve("/api/local-streams/" + encode(type) + "/" + encode(id))).get().build()).decode()
      ?: emptyList()

  override suspend fun addons(): List<AddonDto> =
    request(Request.Builder().url(address.resolve("/api/addons")).get().build()).decode() ?: emptyList()

  override suspend fun progressList(): List<ProgressEntryDto> =
    request(Request.Builder().url(address.resolve("/api/progress")).get().build()).decode() ?: emptyList()

  override suspend fun watchlist(): List<WatchlistEntryDto> =
    request(Request.Builder().url(address.resolve("/api/watchlist")).get().build()).decode() ?: emptyList()

  override suspend fun setWatchlist(
    type: String,
    id: String,
    name: String,
    poster: String?,
    favorite: Boolean,
    addonKey: String?,
  ): WatchlistToggleDto {
    val payload = json.encodeToString(
      WatchlistRequest.serializer(),
      WatchlistRequest(type, id, name, poster, favorite, addonKey),
    )
    return request(Request.Builder().url(address.resolve("/api/watchlist")).post(payload.toRequestBody(mediaType)).build())
      .decode() ?: WatchlistToggleDto("$type:$id", favorite)
  }

  override suspend fun download(title: String, sourceId: String, media: MediaDto, target: DownloadTargetDto?): DownloadResult {
    val payload = downloadJson.encodeToString(DownloadRequest.serializer(), DownloadRequest(title, sourceId, media, target))
    return request(Request.Builder().url(address.resolve("/api/downloads")).post(payload.toRequestBody(mediaType)).build())
      .decode() ?: DownloadResult()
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
    val body = bulkDownloadBody(title, type, episodes, selection, media, target, origin)
    val payload = downloadJson.encodeToString(BulkDownloadRequest.serializer(), body)
    return request(Request.Builder().url(address.resolve("/api/downloads/bulk")).post(payload.toRequestBody(mediaType)).build())
      .decode() ?: throw ApiError(ApiFailure.Generic)
  }

  /** `{"follow": null}` is the ordinary answer for a series nobody follows; only an unreadable
   *  body is a failure. */
  override suspend fun followByMeta(type: String, id: String): FollowDto? {
    val answer = request(
      Request.Builder()
        .url(address.resolve("/api/follows/by-meta/" + encode(type) + "/" + encode(id)))
        .get()
        .build(),
    ).decode<FollowByMetaDto>() ?: throw ApiError(ApiFailure.Generic)
    return answer.follow
  }

  override suspend fun follow(type: String, id: String, name: String, poster: String?, addonKey: String?): FollowDto {
    val payload = buildJsonObject {
      put("type", type)
      put("id", id)
      put("name", name)
      poster?.takeIf { it.isNotBlank() }?.let { put("poster", it) }
      addonKey?.takeIf { it.isNotBlank() }?.let { put("addonKey", it) }
    }
    return request(
      Request.Builder()
        .url(address.resolve("/api/follows"))
        .post(payload.toString().toRequestBody(mediaType))
        .build(),
    ).decode<FollowDto>() ?: throw ApiError(ApiFailure.Generic)
  }

  override suspend fun updateFollow(id: String, patch: JsonObject): FollowDto =
    request(
      Request.Builder()
        .url(address.resolve("/api/follows/" + encode(id)))
        .patch(patch.toString().toRequestBody(mediaType))
        .build(),
    ).decode<FollowDto>() ?: throw ApiError(ApiFailure.Generic)

  override suspend fun unfollow(id: String) {
    request(
      Request.Builder()
        .url(address.resolve("/api/follows/" + encode(id)))
        .delete()
        .build(),
    )
  }

  override suspend fun followPreview(
    id: String,
    startMode: String,
    startSeason: Int?,
    startEpisode: Int?,
    aheadCount: Int?,
  ): Int {
    val query = buildString {
      append("?startMode=").append(encode(startMode))
      startSeason?.let { append("&startSeason=").append(it) }
      startEpisode?.let { append("&startEpisode=").append(it) }
      aheadCount?.let { append("&aheadCount=").append(it) }
    }
    return request(
      Request.Builder()
        .url(address.resolve("/api/follows/" + encode(id) + "/preview" + query))
        .get()
        .build(),
    ).decode<FollowPreviewDto>()?.count ?: throw ApiError(ApiFailure.Generic)
  }

  override suspend fun prepareBulk(body: BulkPrepareRequest): BulkPrepareResponse {
    val payload = downloadJson.encodeToString(BulkPrepareRequest.serializer(), body)
    return requestCancellable(
      Request.Builder().url(address.resolve("/api/downloads/bulk/prepare")).post(payload.toRequestBody(mediaType)).build(),
    ).decode() ?: throw ApiError(ApiFailure.Generic)
  }

  /** One Home answer for the named rows; an empty list only asks for `order`. */
  override suspend fun home(rows: List<String>): HomeResponseDto {
    val query = "?rows=" + encode(rows.joinToString(","))
    return request(Request.Builder().url(address.resolve("/api/home$query")).get().build())
      .decode<HomeResponseDto>() ?: throw ApiError(ApiFailure.Generic)
  }

  /** Everything the settings panel may arrange, with the account's own arrangement. */
  override suspend fun homeLayout(): HomeLayoutResponseDto =
    request(Request.Builder().url(address.resolve("/api/home/layout")).get().build())
      .decode<HomeLayoutResponseDto>() ?: throw ApiError(ApiFailure.Generic)

  override suspend fun downloads(): DownloadsResponseDto =
    request(Request.Builder().url(address.resolve("/api/downloads")).get().build())
      .decode<DownloadsResponseDto>() ?: throw ApiError(ApiFailure.Generic)

  override suspend fun activeDownloads(): DownloadsResponseDto =
    request(Request.Builder().url(address.resolve("/api/downloads?active=1")).get().build())
      .decode<DownloadsResponseDto>() ?: throw ApiError(ApiFailure.Generic)

  /** Best effort: a line that could not be filed must never break the screen that sent it. */
  override suspend fun clientLog(level: String, message: String, context: Map<String, String>?): Boolean {
    val payload = json.encodeToString(ClientLogRequestDto.serializer(), ClientLogRequestDto("tv", level, message, context))
    return try {
      request(Request.Builder().url(address.resolve("/api/client-log")).post(payload.toRequestBody(mediaType)).build())
      true
    } catch (error: CancellationException) {
      throw error
    } catch (_: Exception) {
      false
    }
  }

  override suspend fun sendClientLogBundle(bundle: ClientLogBundleDto): String {
    val payload = downloadJson.encodeToString(ClientLogBundleDto.serializer(), bundle)
    val body = request(Request.Builder().url(address.resolve("/api/client-log/bundle")).post(payload.toRequestBody(mediaType)).build())
    return body.decode<ClientLogBundleResultDto>()?.id ?: throw ApiError(ApiFailure.Generic)
  }

  /** Every remote library this account may see, in the order the server arranged them. */
  override suspend fun remoteLibraries(): List<RemoteLibraryDto> =
    request(Request.Builder().url(address.resolve("/api/remote-libraries")).get().build())
      .decode<RemoteLibrariesPageDto>()?.libraries ?: throw ApiError(ApiFailure.Generic)

  /** One page of a remote library. The server filters, sorts and pages; the app never re-sorts. */
  override suspend fun remoteItems(
    libraryId: String,
    limit: Int,
    cursor: String?,
    search: String?,
    type: String?,
  ): RemoteItemsPageDto {
    val query = buildString {
      append("?limit=").append(limit)
      if (!cursor.isNullOrEmpty()) append("&cursor=").append(encode(cursor))
      if (!search.isNullOrEmpty()) append("&search=").append(encode(search))
      if (!type.isNullOrEmpty()) append("&type=").append(encode(type))
    }
    return request(Request.Builder().url(address.resolve(remoteItemsPath(libraryId) + query)).get().build())
      .decode<RemoteItemsPageDto>() ?: throw ApiError(ApiFailure.Generic)
  }

  override suspend fun remoteItem(libraryId: String, itemId: String): RemoteItemDetailDto =
    request(Request.Builder().url(address.resolve("${remoteItemsPath(libraryId)}/${encode(itemId)}")).get().build())
      .decode<RemoteItemDetailDto>() ?: throw ApiError(ApiFailure.Generic)

  /** One lazy directory page of a remote library: the attached root or one folder inside it. The
   *  server decides mode, paging, filtering and sorting; the client only names the request. */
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
    val query = buildString {
      append("?limit=").append(limit)
      if (!parentId.isNullOrEmpty()) append("&parentId=").append(encode(parentId))
      if (!mode.isNullOrEmpty()) append("&mode=").append(encode(mode))
      if (!cursor.isNullOrEmpty()) append("&cursor=").append(encode(cursor))
      if (!search.isNullOrEmpty()) append("&search=").append(encode(search))
      if (!type.isNullOrEmpty()) append("&type=").append(encode(type))
      if (!sort.isNullOrEmpty()) append("&sort=").append(encode(sort))
      if (!order.isNullOrEmpty()) append("&order=").append(encode(order))
    }
    val path = "/api/remote-libraries/" + encode(libraryId) + "/browse" + query
    return request(Request.Builder().url(address.resolve(path)).get().build())
      .decode<RemoteItemsPageDto>() ?: throw ApiError(ApiFailure.Generic)
  }

  /** Up to four authorized poster URLs for one library root or folder. An empty answer leaves the
   *  folder's own icon in place. */
  override suspend fun remotePreview(
    libraryId: String,
    parentId: String?,
    childrenArtwork: Boolean,
  ): RemotePreviewDto {
    val query = buildList {
      if (!parentId.isNullOrEmpty()) add("parentId=" + encode(parentId))
      if (childrenArtwork) add("artwork=children")
    }.joinToString("&", prefix = if (parentId.isNullOrEmpty() && !childrenArtwork) "" else "?")
    val path = "/api/remote-libraries/" + encode(libraryId) + "/preview" + query
    return request(Request.Builder().url(address.resolve(path)).get().build())
      .decode<RemotePreviewDto>() ?: RemotePreviewDto()
  }

  /** The episodes of one series or season, paged the same way as the item list. */
  override suspend fun remoteEpisodes(
    libraryId: String,
    itemId: String,
    limit: Int,
    cursor: String?,
  ): RemoteItemsPageDto {
    val query = buildString {
      append("?limit=").append(limit)
      if (!cursor.isNullOrEmpty()) append("&cursor=").append(encode(cursor))
    }
    return request(
      Request.Builder().url(address.resolve("${remoteItemsPath(libraryId)}/${encode(itemId)}/episodes$query")).get().build(),
    ).decode<RemoteItemsPageDto>() ?: throw ApiError(ApiFailure.Generic)
  }

  override suspend fun remoteSources(libraryId: String, itemId: String): List<StreamDto> =
    request(
      Request.Builder().url(address.resolve("${remoteItemsPath(libraryId)}/${encode(itemId)}/sources")).get().build(),
    ).decode<RemoteSourcesDto>()?.streams ?: emptyList()

  override suspend fun remoteItemState(libraryId: String, itemId: String): RemoteItemStateDto =
    request(Request.Builder().url(address.resolve("${remoteStatePath(libraryId, itemId)}")).get().build())
      .decode<RemoteItemStateDto>() ?: throw ApiError(ApiFailure.Generic)

  /** The exact body the PATCH takes: only the fields the caller set, `false` included. */
  override suspend fun patchRemoteItemState(
    libraryId: String,
    itemId: String,
    patch: RemoteItemStatePatch,
  ): RemoteItemStateDto {
    val payload = patchJson.encodeToString(RemoteItemStatePatch.serializer(), patch)
    return requestProgress(
      Request.Builder().url(address.resolve(remoteStatePath(libraryId, itemId))).patch(payload.toRequestBody(mediaType)),
    ).decode<RemoteItemStateDto>() ?: throw ApiError(ApiFailure.Generic)
  }

  override suspend fun reportRemotePlayback(libraryId: String, itemId: String, report: RemotePlaybackReport) {
    val payload = json.encodeToString(RemotePlaybackReport.serializer(), report)
    requestProgress(
      Request.Builder()
        .url(address.resolve(remoteItemsPath(libraryId) + "/" + encode(itemId) + "/playing"))
        .post(payload.toRequestBody(mediaType)),
    )
  }

  private fun remoteItemsPath(libraryId: String): String = "/api/remote-libraries/" + encode(libraryId) + "/items"

  private fun remoteStatePath(libraryId: String, itemId: String): String =
    remoteItemsPath(libraryId) + "/" + encode(itemId) + "/state"

  /** External-id matched versions of one catalogue title or episode; each id is encoded, and a
   *  resolved catalogue name, when there is one, rides as the provider's `name` filter. */
  override suspend fun remoteMatchedStreams(libraryId: String, type: String, catalogId: String, nameHint: String?): List<StreamDto> {
    val base = "/api/remote-libraries/" + encode(libraryId) + "/streams/" + encode(type) + "/" + encode(catalogId)
    val path = if (nameHint.isNullOrEmpty()) base else "$base?name=" + encode(nameHint)
    return request(Request.Builder().url(address.resolve(path)).get().build())
      .decode<RemoteSourcesDto>()?.streams ?: emptyList()
  }

  override suspend fun remotePersonal(filter: String, skip: Int, limit: Int): RemotePersonalPage {
    val query = "?filter=" + encode(filter) + "&skip=" + skip + "&limit=" + limit
    val page = request(Request.Builder().url(address.resolve("/api/remote-libraries/personal$query")).get().build())
      .decode<RemotePersonalPageDto>() ?: throw ApiError(ApiFailure.Generic)
    return RemotePersonalPage(remotePersonalCards(page), page.total, page.partial)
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
    // The body drops what it does not have instead of sending nulls, the way the download body does.
    val payload = progressJson.encodeToString(
      ProgressRequest.serializer(),
      ProgressRequest(key, position, duration, title, path, poster, addonKey, VersionProgress.writer(remote)?.let { ProgressWriter(it.first, it.second, it.third) }, stableKey, final.takeIf { it }, shuffle.takeIf { it }),
    )
    requestProgress(Request.Builder().url(address.resolve("/api/progress")).post(payload.toRequestBody(mediaType)))
  }

  override fun liveEvents(): Flow<LiveEvent> = events("/api/live?receiver=1", LiveEvents::parse)

  private fun <T : Any> events(path: String, parse: (String, String) -> T?): Flow<T> = callbackFlow {
    val call = liveClient.newCall(
      Request.Builder().url(address.resolve(path)).header("Accept", "text/event-stream").get().build(),
    )
    call.enqueue(object : okhttp3.Callback {
      override fun onFailure(call: okhttp3.Call, e: IOException) {
        close(ApiError(ApiFailure.Unreachable))
      }

      override fun onResponse(call: okhttp3.Call, response: Response) {
        val failure = response.use {
          when {
            !it.isSuccessful -> {
              if (it.code == 401) onUnauthorized?.invoke()
              ApiError(if (it.code == 401) ApiFailure.SessionExpired else ApiFailure.Generic, status = it.code)
            }
            // An older server, or a page in front of it, answers something else here.
            it.header("Content-Type")?.startsWith("text/event-stream") != true -> ApiError(ApiFailure.NotFound, status = 404)
            else -> readLive(it)
          }
        }
        close(failure)
      }

      private fun readLive(response: Response): ApiError? = try {
        val parser = EventParser(parse)
        val source = response.body.source()
        while (true) {
          val line = source.readUtf8Line() ?: break
          parser.line(line)?.let { event -> trySendBlocking(event) }
        }
        null
      } catch (_: IOException) {
        ApiError(ApiFailure.Unreachable)
      }
    })
    awaitClose { call.cancel() }
  }

  override suspend fun liveReply(id: String, result: LiveResult, state: LiveStateDto?) {
    val payload = trackJson.encodeToString(LiveReplyBody.serializer(), LiveReplyBody(id, result.wire, state))
    requestCancellable(
      Request.Builder().url(address.resolve("/api/live/receiver/reply")).post(payload.toRequestBody(mediaType)).build(),
    )
  }

  override suspend fun liveReport(state: LiveStateDto?) {
    val payload = trackJson.encodeToString(LiveReportBody.serializer(), LiveReportBody(state))
    requestCancellable(
      Request.Builder().url(address.resolve("/api/live/receiver/state")).put(payload.toRequestBody(mediaType)).build(),
    )
  }

  override fun partyEvents(id: String): Flow<PartyEvent> = events("/api/live?party=" + encode(id), ::partyEvent)

  override suspend fun liveClock(): Long =
    requestCancellable(Request.Builder().url(address.resolve("/api/live/clock")).get().build(), logFailure = false, http = clockClient)
      .decode<PartyClockDto>()?.now ?: throw ApiError(ApiFailure.Generic)

  override suspend fun partiesKnown() {
    requestCancellable(Request.Builder().url(address.resolve("/api/parties")).get().build(), logFailure = false)
  }

  override suspend fun startParty(title: LiveTitle, source: String?, position: Double): PartyStartedDto {
    val payload = progressJson.encodeToString(PartyStartBody.serializer(), PartyStartBody(LiveTitleDto.of(title), source, position))
    return requestCancellable(Request.Builder().url(address.resolve("/api/parties")).post(payload.toRequestBody(mediaType)).build())
      .decode() ?: throw ApiError(ApiFailure.Generic)
  }

  override suspend fun joinParty(nonce: String): String {
    val payload = json.encodeToString(PartyJoinBody.serializer(), PartyJoinBody(nonce))
    return requestCancellable(Request.Builder().url(address.resolve("/api/parties/join")).post(payload.toRequestBody(mediaType)).build())
      .decode<PartyIdDto>()?.id ?: throw ApiError(ApiFailure.Generic)
  }

  override suspend fun partyCode(id: String): PartyCodeDto =
    requestCancellable(Request.Builder().url(address.resolve(partyPath(id) + "/code")).post("{}".toRequestBody(mediaType)).build())
      .decode() ?: throw ApiError(ApiFailure.Generic)

  override suspend fun commandParty(id: String, command: PartyCommand) {
    val body = when (command) {
      PartyCommand.Pause -> PartyCommandBody("pause")
      PartyCommand.Resume -> PartyCommandBody("resume")
      is PartyCommand.Seek -> PartyCommandBody("seek", command.revision, command.position)
      is PartyCommand.Next -> PartyCommandBody("next", command.revision)
    }
    val payload = progressJson.encodeToString(PartyCommandBody.serializer(), body)
    requestCancellable(Request.Builder().url(address.resolve(partyPath(id) + "/command")).post(payload.toRequestBody(mediaType)).build())
  }

  override suspend fun controlParty(id: String, hostOnly: Boolean) {
    val payload = json.encodeToString(PartyControlBody.serializer(), PartyControlBody(if (hostOnly) "host" else "all"))
    requestCancellable(Request.Builder().url(address.resolve(partyPath(id))).patch(payload.toRequestBody(mediaType)).build())
  }

  override suspend fun reportToParty(id: String, revision: Int, status: PartyStatus, duration: Double?, position: Double?) {
    val payload = progressJson.encodeToString(PartyReportBody.serializer(), PartyReportBody(revision, status.wire, duration, position))
    requestCancellable(Request.Builder().url(address.resolve(partyPath(id) + "/member")).put(payload.toRequestBody(mediaType)).build())
  }

  override suspend fun leaveParty(id: String) {
    request(Request.Builder().url(address.resolve(partyPath(id) + "/member")).delete().build())
  }

  override fun reportForParty(id: String?) {
    reportingParty = id
  }

  override suspend fun partyReportsSent() {
    partyReports.first { it == 0 }
  }

  private fun partyPath(id: String): String = "/api/parties/" + encode(id)

  /** Progress of a title: during a party the server takes it from one device of an account. */
  private suspend fun requestProgress(request: Request.Builder): String {
    val party = reportingParty ?: return request(request.build())
    partyReports.update { it + 1 }
    try {
      return request(request.header("x-party", party).build())
    } finally {
      partyReports.update { it - 1 }
    }
  }

  private suspend fun request(request: Request, http: OkHttpClient = client): String {
    val started = System.currentTimeMillis()
    return call(request, http).closing { response ->
      mappedBody(response, started)
    }
  }

  private suspend fun requestCancellable(request: Request, logFailure: Boolean = true, http: OkHttpClient = client): String {
    val started = System.currentTimeMillis()
    return callCancellable(request, logFailure, http).closing { response -> mappedBody(response, started, logFailure) }
  }

  private suspend fun mappedBody(response: Response, started: Long, logFailure: Boolean = true): String {
    if (response.isSuccessful) return readBody(response, logFailure)
    if (logFailure) {
      AppLog.apiFailure(
        response.request.method,
        response.request.url.encodedPath,
        response.code,
        System.currentTimeMillis() - started,
      )
    }
    // A refusal carries the server's own English message plus the catalogue key it renders as;
    // the interface shows the message when it can explain a failure better than a generic line.
    val error = readBody(response, logFailure).decodeOrNull<ErrorBody>()
    return when (response.code) {
      401 -> {
        if (foreign(error)) throw ApiError(ApiFailure.Incompatible, status = response.code)
        onUnauthorized?.invoke()
        throw ApiError(ApiFailure.SessionExpired, serverMessage = error?.error, status = response.code, messageKey = error?.messageKey)
      }
      403 -> throw ApiError(ApiFailure.Forbidden, serverMessage = error?.error, status = response.code, messageKey = error?.messageKey)
      404, 410 -> throw ApiError(ApiFailure.NotFound, serverMessage = error?.error, status = response.code, messageKey = error?.messageKey)
      else -> throw ApiError(ApiFailure.Generic, serverMessage = error?.error, status = response.code, messageKey = error?.messageKey)
    }
  }

  /** The sign-in page of a hotel or a proxy says nothing about our session. */
  private fun foreign(error: ErrorBody?): Boolean = error?.error == null && error?.messageKey == null

  private fun pairingError(response: Response, body: String): PairingErrorInfo {
    val error = body.decodeOrNull<ErrorBody>()
    val seconds = response.header("Retry-After")?.toIntOrNull() ?: error?.vars?.seconds
    val failure = when {
      error?.messageKey == "err.signInBannedPermanent" -> PairingFailure.SourceBannedPermanent
      error?.messageKey == "err.signInBanned" -> PairingFailure.SourceBanned
      response.code == 429 -> PairingFailure.Busy
      response.code == 410 -> PairingFailure.Expired
      response.code == 404 || response.code == 405 -> PairingFailure.Unsupported
      error?.messageKey == "err.restricted" -> PairingFailure.Restricted
      error?.messageKey == "err.noAccount" -> PairingFailure.NeedsSetup
      error?.messageKey == "err.mustChangePassword" -> PairingFailure.MustChangePassword
      else -> PairingFailure.Generic
    }
    return PairingErrorInfo(failure, seconds, error?.error, error?.messageKey)
  }

  private inline fun <reified T> String.decode(): T? = try {
    json.decodeFromString<T>(this)
  } catch (_: Exception) {
    null
  }

  private fun encode(value: String): String = java.net.URLEncoder.encode(value, "UTF-8").replace("+", "%20")

  private suspend fun call(request: Request, http: OkHttpClient = client): Response =
    call(request, http, logFailure = true)

  private suspend fun callCancellable(request: Request, logFailure: Boolean = true, http: OkHttpClient = client): Response =
    call(request, http, logFailure)

  private suspend fun call(request: Request, http: OkHttpClient, logFailure: Boolean): Response = suspendCancellableCoroutine { continuation ->
    val started = System.currentTimeMillis()
    val call = http.newCall(request)
    continuation.invokeOnCancellation { call.cancel() }
    call.enqueue(object : okhttp3.Callback {
      override fun onFailure(call: okhttp3.Call, e: IOException) {
        if (!continuation.isActive) return
        if (logFailure) AppLog.apiFailure(request.method, request.url.encodedPath, null, System.currentTimeMillis() - started)
        continuation.resumeWithException(ApiError(ApiFailure.Unreachable))
      }

      override fun onResponse(call: okhttp3.Call, response: Response) {
        if (response.isSuccessful) NetworkPlace.note(response.header("x-network"))
        continuation.resume(response) { _, response, _ -> closeOffMain(response) }
      }
    })
  }

  private fun closeOffMain(response: Response) {
    discardDispatcher.dispatch(EmptyCoroutineContext) {
      try {
        response.close()
      } catch (error: Throwable) {
        AppLog.warn(
          "Discarded response close failed",
          mapOf(
            "path" to response.request.url.encodedPath,
            "error" to "${error.javaClass.simpleName}: ${error.message.orEmpty()}",
          ),
        )
      }
    }
  }

  /** Like `use`, but the response is closed on the IO dispatcher: closing an unread body drains
   *  what is left of it from the socket, which must not happen on the main thread. */
  private suspend inline fun <T> Response.closing(block: (Response) -> T): T =
    try {
      block(this)
    } finally {
      withContext(NonCancellable + Dispatchers.IO) { close() }
    }

  /**
   * The body streams from the socket, so it is read off the main thread like the call itself. A
   * connection that dies mid-body is a failure the diagnostics buffer should hold, once; the
   * polling routes turn [log] off so a loop cannot fill it.
   */
  private suspend fun readBody(response: Response, log: Boolean = true): String = withContext(Dispatchers.IO) {
    val started = System.currentTimeMillis()
    try {
      response.body.string()
    } catch (error: IOException) {
      if (log) {
        AppLog.apiFailure(response.request.method, response.request.url.encodedPath, null, System.currentTimeMillis() - started)
      }
      throw ApiError(ApiFailure.Unreachable)
    }
  }

  private inline fun <reified T> String.decodeOrNull(): T? = try {
    json.decodeFromString<T>(this)
  } catch (_: Exception) {
    null
  }
}

@Serializable
private data class SourceRequest(val path: String)

@Serializable
private data class InspectRequest(val sourceId: String)

@Serializable
private data class PollRequest(val revision: Int)

@Serializable
private data class PageRevision(val revision: Int = 0)

@Serializable
private data class NetworkResponseDto(val away: Boolean? = null)

/** The PATCH body's own shape: `null` clears the arrangement. */
@Serializable
private data class HomeLayoutPatch(val homeLayout: HomeLayoutDto? = null)

@Serializable
private data class FavoriteRequest(val path: String, val favorite: Boolean)

/** The one field the search history writes carry. */
@Serializable
private data class SearchQueryRequest(val query: String)

@Serializable
private data class ForgetRequest(val keys: List<String>, val unwatched: Boolean = false)

@Serializable
private data class WatchlistRequest(
  val type: String,
  val id: String,
  val name: String,
  val poster: String? = null,
  val favorite: Boolean,
  val addonKey: String? = null,
)

@Serializable
private data class AvatarPresetsResponse(val presets: List<String> = emptyList())

@Serializable
private data class AvatarPatchRequest(val preset: String?)

@Serializable
private data class AvatarResponse(val avatar: AvatarDto? = null)

@Serializable
private data class DownloadRequest(
  val title: String,
  val sourceId: String,
  val media: MediaDto,
  val target: DownloadTargetDto? = null,
)

@Serializable
private data class TimeRequest(val time: Double)

@Serializable
private data class SidecarSeekRequest(val position: Double, val seekId: Long)

@Serializable
private data class SidecarMoveDto(val sidecarUrl: String? = null)

@Serializable
private data class PausedRequest(val paused: Boolean)

@Serializable
private data class ShuffleBody(val path: String)

@Serializable
private data class ShuffleRemoteRequest(val libraryId: String, val parentId: String? = null)

@Serializable
private data class RemoteShuffleBody(val remote: ShuffleRemoteRequest)

@OptIn(ExperimentalSerializationApi::class)
@Serializable
private data class PlaybackStartRequest(
  val sourceId: String,
  val capabilities: ClientCapabilitiesDto,
  val time: Double,
  val subtitleIds: List<String> = emptyList(),
  /** Named only when the viewer chose a track inside the session; dropped otherwise. */
  val audioLanguage: String? = null,
  /** A JSON null asks for no embedded subtitle; an absent field leaves it to the settings. */
  val subtitleLanguage: JsonElement? = null,
  @EncodeDefault(EncodeDefault.Mode.NEVER)
  val subtitleForced: Boolean? = null,
  @EncodeDefault(EncodeDefault.Mode.NEVER)
  val quality: Int? = null,
  @EncodeDefault(EncodeDefault.Mode.NEVER)
  val addonSubtitleLanguages: List<String> = emptyList(),
)

@Serializable
private data class TrackAudioRequest(val audio: Int, val time: Double)

@Serializable
private data class TrackAudioOffRequest(val audio: Int, val subtitle: Int?, val time: Double)

@Serializable
private data class TrackSubtitleRequest(val subtitle: Int?, val time: Double)

@Serializable
private data class TrackQualityRequest(val quality: Int?, val time: Double)

@Serializable
private data class TrackQualityPlayingRequest(val quality: Int?, val time: Double, val audio: Int, val subtitle: Int?)

@Serializable
private data class ProgressRequest(
  val key: String,
  val position: Double,
  val duration: Double,
  val title: String,
  val path: String? = null,
  val poster: String? = null,
  val addonKey: String? = null,
  /** The version that wrote a title-owned row; omitted unless the caller named all three ids. */
  val remote: ProgressWriter? = null,
  /** The source the position was played from; dropped when the caller named none. */
  val stableKey: String? = null,
  /** Named only for the last report of a playback. */
  val final: Boolean? = null,
  val shuffle: Boolean? = null,
)

@Serializable
private data class ProgressWriter(val libraryId: String, val itemId: String, val mediaSourceId: String)

/** A header carries no Czech letters, so the name travels percent-encoded, spaces as %20 the way
 *  the server's decodeURIComponent reads them. */
internal fun deviceNameHeader(name: String?): String? =
  name?.trim()?.takeIf { it.isNotEmpty() }?.let { java.net.URLEncoder.encode(it, "UTF-8").replace("+", "%20") }
