package cz.stremiooffline.tv.playback

import cz.stremiooffline.tv.catalog.Languages
import cz.stremiooffline.tv.data.ONLINE_KIND
import cz.stremiooffline.tv.data.AddonSubtitleDto
import cz.stremiooffline.tv.data.ApiError
import cz.stremiooffline.tv.data.ApiFailure
import cz.stremiooffline.tv.data.ClientCapabilitiesDto
import cz.stremiooffline.tv.data.PlaybackDescriptorDto
import cz.stremiooffline.tv.data.PlaybackChapterDto
import cz.stremiooffline.tv.data.PlaybackFactsDto
import cz.stremiooffline.tv.data.PlaybackStatusDto
import cz.stremiooffline.tv.data.PlayingTracks
import cz.stremiooffline.tv.data.ProgressDto
import cz.stremiooffline.tv.data.RemoteItemContext
import cz.stremiooffline.tv.data.SidecarSeekDto
import cz.stremiooffline.tv.data.RemoteItemStateDto
import cz.stremiooffline.tv.data.RemoteItemStatePatch
import cz.stremiooffline.tv.data.RemoteLibraryApi
import cz.stremiooffline.tv.data.RemotePlaybackReport
import cz.stremiooffline.tv.data.TrackChange
import cz.stremiooffline.tv.diagnostics.AppLog
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlin.math.abs
import kotlin.math.round

private enum class ReportEvent(val wire: String) {
  Start("start"),
  Progress("progress"),
  Stop("stop"),
}

private const val SHORT_END_PROGRESS_S = 60.0
private const val RECOVERED_PROGRESS_S = 30.0
internal const val SOUND_OFFER_MS = 15_000L

/** How long a wake's restart waits for the network before each new try: about 20 seconds in all,
 *  as long as a TV takes to join its Wi-Fi again after standby. */
internal val WAKE_NETWORK_WAITS_MS = longArrayOf(1_000, 2_000, 3_000, 4_000, 5_000, 5_000)

/** How long a play whose media was lost waits for the server before each new try: a NAS redeploy
 *  (stop, image start, database load) can keep it away for most of a minute, 60 s in all. */
internal val MEDIA_LOST_WAITS_MS = longArrayOf(2_000, 3_000, 5_000, 5_000, 10_000, 10_000, 10_000, 15_000)

private data class ReportedPlay(val context: RemoteItemContext, val playId: String)

/** The playback calls of one server, taken straight off [cz.stremiooffline.tv.data.ApiClient]. */
interface PlaybackApi {
  suspend fun startPlayback(
    sourceId: String,
    capabilities: ClientCapabilitiesDto,
    time: Double,
    subtitleIds: List<String> = emptyList(),
    /** The viewer's own track choices; absent leaves them to the account's settings, which is what
     *  a first start does. */
    audioLanguage: String? = null,
    subtitleLanguage: String? = null,
    /** True when the viewer turned subtitles off: the server is told so explicitly, because an
     *  absent field would let the account's own subtitle language put one back. */
    subtitleOff: Boolean = false,
    /** Whether an embedded subtitle on screen is forced; null for addon subtitles, subtitles off,
     *  and a first start. */
    subtitleForced: Boolean? = null,
    quality: Int? = null,
    addonSubtitleLanguages: List<String> = emptyList(),
  ): PlaybackDescriptorDto

  suspend fun seekPlayback(id: String, time: Double): PlaybackDescriptorDto

  suspend fun seekSidecar(id: String, position: Double, seekId: Long): SidecarSeekDto

  suspend fun trackPlayback(id: String, change: TrackChange): PlaybackDescriptorDto

  suspend fun understoodSound(id: String, audioTrack: Int, understood: Boolean)

  suspend fun escalatePlayback(id: String, time: Double, playing: PlayingTracks? = null, copy: Boolean = false): PlaybackDescriptorDto

  suspend fun pingPlayback(id: String, paused: Boolean? = null)

  suspend fun playbackStatus(id: String): PlaybackStatusDto? = null

  suspend fun deletePlayback(id: String)

  suspend fun progress(key: String): ProgressDto?

  suspend fun saveProgress(
    key: String,
    position: Double,
    duration: Double,
    title: String,
    path: String?,
    poster: String? = null,
    addonKey: String? = null,
    /** The media-server version the row was written by, for a title-owned play. */
    remote: RemoteItemContext? = null,
    /** The source the position was played from, so the detail can preselect it next time. */
    stableKey: String? = null,
    /** The playback is ending, so the server writes this position immediately. */
    final: Boolean = false,
    /** Set for a random-run play so the server leaves series markers alone. */
    shuffle: Boolean = false,
  )
}

enum class PlaybackMode {
  Direct, Remux, Transcode,
  /** An encrypted film that plays only while its service is online; the server never converts it. */
  Online;

  /** The player reads the original itself, so tracks are chosen and places found inside it. */
  val inPlayer: Boolean get() = this == Direct || this == Online
}

sealed interface PlaybackError {
  /** A stable name for the logs: a release build minifies class names, so `Expired` reached the
   *  server as `yl3`. */
  val wire: String get() = when (this) {
    Decoder -> "decoder"
    Network -> "network"
    Session -> "session"
    SourceStopped -> "source-stopped"
    Expired -> "expired"
    is Online -> messageKey.removePrefix("err.")
  }

  data object Decoder : PlaybackError
  data object Network : PlaybackError
  data object Session : PlaybackError
  data object SourceStopped : PlaybackError
  /** The server no longer knows the listed source id: the list it came from has to be read again. */
  data object Expired : PlaybackError
  /** The service of an online film, or its protection, refused; the server's own message key says why. */
  data class Online(val messageKey: String) : PlaybackError

  companion object {
    const val ONLINE_KEYS = "err.online"
    private const val NOT_ALLOWED = "err.notAllowed"
    /** The one refusal that is an outage: the same may work in a moment. */
    const val ONLINE_UNAVAILABLE = "err.onlineUnavailable"

    /** Whether the server's own message says why an online film may not play. */
    fun refusesOnline(messageKey: String): Boolean = messageKey.startsWith(ONLINE_KEYS) || messageKey == NOT_ALLOWED
  }
}

/** The subtitle the viewer has chosen. The server never learns of an addon choice; the app
 *  renders it, while an embedded one is either selected in ExoPlayer or read by the server. */
sealed interface SubtitleChoice {
  data object Off : SubtitleChoice
  data class Embedded(val index: Int) : SubtitleChoice
  data class Addon(val subtitleId: String) : SubtitleChoice
}

/**
 * The track choices in effect in a session, as a switch onto another source must carry them: the
 * language the viewer is hearing, the language of the subtitle they are reading, and whether they
 * turned subtitles off -- which the server must be told explicitly, because it would otherwise put
 * the account's own subtitle back.
 */
data class TrackPreferences(
  val audio: String?,
  /** Null both when subtitles are off and when the chosen one names no language. */
  val subtitle: String?,
  val subtitleOff: Boolean,
  val subtitleForced: Boolean? = null,
)

/** What the player screen draws. `revision` changes whenever the media item must be (re)loaded;
 *  `trackRevision` changes when only the ExoPlayer track selection has to be applied again. */
data class PlaybackState(
  val loading: Boolean = false,
  val started: Boolean = false,
  val sessionId: String? = null,
  /** This session took over from one the server had dropped, at the same place. */
  val recovered: Boolean = false,
  val url: String? = null,
  val licenseUrl: String? = null,
  val playlist: Boolean = false,
  /** What the server times subtitles against; the picture itself starts at [streamStart]. */
  val offset: Double = 0.0,
  /** Film time of the player's zero. */
  val streamStart: Double = 0.0,
  val duration: Double = 0.0,
  val mode: PlaybackMode = PlaybackMode.Direct,
  val copyAudio: Boolean = true,
  val copyVideo: Boolean = true,
  /** The picture height that was chosen, or null for the server's own choice. */
  val quality: Int? = null,
  /** The server's away-from-home cap for this session, or null. The server enforces it; the
   *  Quality panel only says so. */
  val limit: Int? = null,
  /** True once the viewer asked for a server conversion with the Quality panel this session. */
  val escalatedByViewer: Boolean = false,
  val audioTracks: List<DescriptorTrack> = emptyList(),
  val audioTrackIndex: Int = 0,
  /** The language an online film starts in, before it names its tracks. */
  val preferredAudio: String? = null,
  val subtitleTracks: List<DescriptorTrack> = emptyList(),
  val subtitle: SubtitleChoice = SubtitleChoice.Off,
  val sidecarUrl: String? = null,
  val sidecarRevision: Int = 0,
  val sidecarPending: Boolean = false,
  val addonSubtitles: List<AddonSubtitleDto> = emptyList(),
  /** The id each addon subtitle must be fetched with, `map[id] ?: id`. */
  val subtitleIds: Map<String, String> = emptyMap(),
  val videoCodec: String? = null,
  val audioCodec: String? = null,
  val chapters: List<PlaybackChapterDto> = emptyList(),
  val playing: PlaybackFactsDto? = null,
  /** The source id the current session plays, so a caller can ask the server for its neighbour. */
  val sourceId: String? = null,
  /** The absolute position the player should start or seek to after `revision` changes. */
  val target: Double = 0.0,
  val revision: Int = 0,
  val trackRevision: Int = 0,
  val startedAt: Long = 0L,
  /** Bumped when the server refused a seek; the screen shows the message for a few seconds. */
  val seekKept: Int = 0,
  /** Bumped when the server refused a track change; the screen shows the message for a few seconds. */
  val trackKept: Int = 0,
  /** A switch onto another source is being started while the running session stays. */
  val switching: Boolean = false,
  /** The token ([PlaybackController.lastSwitch]) of a switch that could not start while the running
   *  session stayed; [switchRefused] says why. 0 while none was refused. */
  val switchKept: Int = 0,
  val switchRefused: PlaybackError? = null,
  /** A switch was accepted and the outgoing session is being closed: what plays next is the new one. */
  val handover: Boolean = false,
  val lastPingAt: Long? = null,
  val error: PlaybackError? = null,
  val lastErrorDetails: Map<String, String> = emptyMap(),
  val soundOfferReady: Boolean = false,
  /** Bumped after the server accepts that the viewer understands the sound. */
  val soundNoticed: Int = 0,
) {
  val audioTrack: DescriptorTrack? get() = audioTracks.getOrNull(audioTrackIndex)
  /** The sound that plays, in the session that plays it. */
  val soundMark: String
    get() = "$sessionId:$audioTrackIndex"
  val offersSound: Boolean
    get() = soundOfferReady && started && error == null && sessionId?.isNotBlank() == true &&
      mode != PlaybackMode.Online && audioTrack?.unnamed == true && audioTrack?.said != true &&
      subtitle != SubtitleChoice.Off
}

/** What tells one version of a title from another in the saved position. */
data class SourceReplacement(val stableKey: String?, val remote: RemoteItemContext?)

/**
 * The playback session of one title, free of Android types so the whole lifecycle can be
 * unit-tested. It owns the start, the seek debounce, the 30 s ping, the 10 s progress save, the
 * one escalate a decoder error is allowed and the `/track` round trip a conversion needs.
 */
class PlaybackController(
  private val api: PlaybackApi,
  private val scope: CoroutineScope,
  private val clock: () -> Long,
  private var capabilities: ClientCapabilitiesDto,
  /** What the start declares. "Prefer server conversion" empties the native lists here only;
   *  [capabilities] keeps the device's real decoders for the routing and the labels. */
  private var startCapabilities: ClientCapabilitiesDto = capabilities,
) {
  fun updateCapabilities(device: ClientCapabilitiesDto, start: ClientCapabilitiesDto) {
    capabilities = device
    startCapabilities = start
  }

  private val _state = MutableStateFlow(PlaybackState())
  val state: StateFlow<PlaybackState> = _state.asStateFlow()

  private var sessionId: String? = null
  private var sourceId: String? = null
  private var playlist = false
  private var streamStart = 0.0
  private var duration = 0.0
  private var mode = PlaybackMode.Direct
  private var copyAudio = true
  private var copyVideo = true
  private var quality: Int? = null
  private var limit: Int? = null
  private var audioTracks: List<DescriptorTrack> = emptyList()
  private var subtitleTracks: List<DescriptorTrack> = emptyList()
  private var subtitle: SubtitleChoice = SubtitleChoice.Off
  private var autoSubtitle = true
  /** An online film has named its tracks; what the viewer picked by hand is kept for its next playback. */
  private var tracksKnown = false
  /** The language an online film is heard in when it has none of the first one. */
  var secondAudio: String = "en"
  private var pickedAudio: DescriptorTrack? = null
  private var pickedSubtitle: DescriptorTrack? = null
  private var sidecarStart = Double.NEGATIVE_INFINITY
  private var sidecarCoverage = Double.NEGATIVE_INFINITY
  private var sidecarSeekSequence = 0L
  private var sidecarResponseSequence = 0L
  private var sidecarRequested = false

  private var key = ""
  private var title = ""
  private var path: String? = null
  private var poster: String? = null
  private var addonKey: String? = null
  /** The stable handle of the row this session plays, written with every progress save. */
  private var stableKey: String? = null
  /** Set only for a native remote play: the identity whose position the title's own key holds, or
   *  whose own remote-state endpoint holds it when nothing can name the title. */
  private var remote: RemoteItemContext? = null
  private var shuffle = false
  /** The identity a `start` was sent for in this session; null while no start report exists. */
  private var reported: ReportedPlay? = null
  private var ticksSinceRemoteReport = 0
  /** Reports leave one at a time, in order: a progress that overtook a stop would reopen the
   *  media server's session until its idle timeout. */
  private val reportLock = Mutex()

  private data class StartPlan(
    /** The source the start uses; null when [mint] has to produce one. */
    val sourceId: String?,
    val key: String,
    val title: String,
    val path: String?,
    val explicitTime: Double?,
    val resume: Boolean,
    val poster: String?,
    val addonKey: String?,
    val subtitles: List<AddonSubtitleDto>,
    val audioPreference: String?,
    val subtitlePreference: String?,
    val secondSubtitlePreference: String?,
    val library: Boolean,
    /** The viewer's own track choices, named on the wire; null leaves them to the account's
     *  settings, which is what every start but a switch does. */
    val trackChoice: TrackPreferences? = null,
    /** The stable handle of the row this session plays, saved with every progress write. */
    val stableKey: String? = null,
    /** A fresh source is minted after the outgoing session is closed, never before it. */
    val mint: (suspend () -> String?)? = null,
    /** The client's own subtitle choice, carried across a restart of the same session. */
    val carrySubtitle: SubtitleChoice? = null,
    /** The native remote identity this session plays, or null for a filesystem or addon play. */
    val remote: RemoteItemContext? = null,
    val shuffle: Boolean = false,
    val quality: Int? = null,
  )

  private var plan: StartPlan? = null

  /** Whether a session of what is being played has ever started. A restart that failed leaves the
   *  state looking like a play that never began, yet Try again must pick it up where it stood. */
  var hasPlayed = false
    private set

  /** Tries left for a wake's restart that finds no network yet; see [retryAfterWake]. */
  private var wakeWaits = 0
  /** The waits the current restart walks through: a wake's, or a lost media's longer ones. */
  private var networkWaits = WAKE_NETWORK_WAITS_MS
  private var wakeRetry: Job? = null
  /** From a wake's restart until its start lands or fails for good, the last try's included. */
  private var wakeStarting = false

  private var playing = false
  private var ready = false
  private var hasPosition = false
  private var lastPosition = 0.0
  private var escalated = false
  /** The file is already copied into another container for this session. */
  private var repacked = false
  /** The viewer's own escalate from the Quality panel; a decoder error never sets it. */
  private var escalatedByViewer = false
  private var recovered = false
  private var recoveredFrom: Double? = null
  private var deadWhilePaused = false
  private var shortEnds = 0
  private var shortRestartFrom: Double? = null
  private var stopped = true
  /** The screen is gone for good; a late answer must not start a session, however long it took. */
  private var released = false

  private var pingJob: Job? = null
  private var saveJob: Job? = null
  private var reportJob: Job? = null
  private var seekJob: Job? = null
  private var trackJob: Job? = null
  private var soundOfferJob: Job? = null
  private var soundOfferKey: String? = null
  private val soundOffersSeen = mutableSetOf<String>()
  /** Sounds whose answer is on its way to the server. */
  private val soundsAsked = mutableSetOf<String?>()
  /** The one `/seek` on its way. The server prepares one place after another, so a later target
   *  waits here and the ones between are never sent. */
  private var seekSending: Job? = null
  /** What the player said when the old stream ran out or was taken away during a move. */
  private var stranded: (() -> Unit)? = null
  private var pendingSeek: Double? = null
  private var shownSeekTarget: Double? = null
  private var shownSeekToken = 0L
  private var sequence = 0
  /** Bumped by every start and stop, so a late answer from a superseded request is dropped. */
  private var generation = 0
  /** Bumped by every switch and every start, so only the latest switch replaces the session. */
  private var switchToken = 0

  /** The token of the latest switch or start; a refusal names the one it belongs to. */
  val lastSwitch: Int get() = switchToken
  /** The absolute position a restart began at, kept until a descriptor lands so a failed restart
   *  is recovered there rather than at the new session's zero. */
  private var restartAt: Double? = null

  /** The absolute position, converted through the HLS offset the way the spec defines it. */
  val position: Double get() = absolute(lastPosition)

  /** How many times a place was asked for; tells whether one was between two moments. */
  val seekCount: Long get() = shownSeekToken

  /** Where the timeline stands for the viewer: the target of a seek the server has not answered
   *  yet, otherwise [position]. Only the screen's timeline reads it. */
  val shownPosition: Double get() = shownSeekTarget ?: position

  /** The server is preparing the place of a seek. */
  val seekingOnServer: Boolean get() = playlist && shownSeekTarget != null

  /** The server is preparing another stream for a seek or a track. The old one plays meanwhile and
   *  may run out: the server drops it as soon as the next one is ready. */
  val movingOnServer: Boolean get() = seekingOnServer || trackJob?.isActive == true

  /** Where a restart goes: the place it began at, a seek still unanswered, or the player's position. */
  val restartPosition: Double get() = restartAt ?: shownPosition

  /** The language being heard, which a start that never got its session still knows. */
  val heardLanguage: String?
    get() = audioTracks.getOrNull(_state.value.audioTrackIndex)?.language ?: plan?.trackChoice?.audio ?: plan?.audioPreference

  /**
   * The track choices in effect right now, as a switch onto another source must carry them: the
   * spoken language the viewer is hearing, and the language of the embedded or addon subtitle they
   * are reading -- or none at all, which the server has to be told explicitly. Nothing is read from
   * the account's own preferences: those decided the session's start, not what the viewer chose
   * inside it.
   */
  fun trackPreferences(): TrackPreferences {
    val snapshot = _state.value
    val audio = audioTracks.getOrNull(snapshot.audioTrackIndex)?.language ?: plan?.trackChoice?.audio ?: plan?.audioPreference
    val (subtitle, subtitleForced) = when (val choice = snapshot.subtitle) {
      is SubtitleChoice.Embedded -> subtitleTracks.getOrNull(choice.index).let { it?.language to it?.forced }
      is SubtitleChoice.Addon -> snapshot.addonSubtitles.firstOrNull { it.subtitleId == choice.subtitleId }?.lang to null
      SubtitleChoice.Off -> null to null
    }
    return TrackPreferences(audio, subtitle, subtitleOff = snapshot.subtitle is SubtitleChoice.Off, subtitleForced = subtitleForced)
  }

  private fun absolute(playerPosition: Double) = if (playlist) streamStart + playerPosition else playerPosition

  private fun startPlan(
    sourceId: String?,
    key: String,
    title: String,
    path: String?,
    explicitTime: Double?,
    resume: Boolean,
    poster: String?,
    addonKey: String?,
    subtitles: List<AddonSubtitleDto>,
    audioPreference: String?,
    subtitlePreference: String?,
    secondSubtitlePreference: String?,
    trackChoice: TrackPreferences? = null,
    stableKey: String? = null,
    mint: (suspend () -> String?)? = null,
    carrySubtitle: SubtitleChoice? = null,
    remote: RemoteItemContext? = null,
    shuffle: Boolean = false,
  ) = StartPlan(sourceId, key, title, path, explicitTime, resume, poster, addonKey, subtitles, audioPreference, subtitlePreference, secondSubtitlePreference, library = path != null, trackChoice = trackChoice, stableKey = stableKey, mint = mint, carrySubtitle = carrySubtitle, remote = remote, shuffle = shuffle)

  /**
   * Starts a session for [key]. [sourceId] is a source the server already handed out; when it is
   * absent [mint] produces one after the outgoing session is closed. [at] is an explicit position,
   * which a resume reads from the stored progress instead.
   */
  fun start(
    sourceId: String?,
    key: String,
    title: String,
    path: String?,
    resume: Boolean,
    poster: String? = null,
    addonKey: String? = null,
    subtitles: List<AddonSubtitleDto> = emptyList(),
    audioPreference: String? = null,
    subtitlePreference: String? = null,
    secondSubtitlePreference: String? = null,
    at: Double? = null,
    remoteItem: RemoteItemContext? = null,
    mint: (suspend () -> String?)? = null,
    /** The stable handle of the row being played, saved with the position. */
    stableKey: String? = null,
    /** The viewer's own track choices; only a switch inside a session names them. */
    trackChoice: TrackPreferences? = null,
    shuffle: Boolean = false,
    /** A switch: the running session stays until the new one has started. */
    keepRunning: Boolean = false,
    /** [seekCount] when the switch was chosen: a seek made since belongs to the new source too. */
    seeksBefore: Long = seekCount,
  ) {
    if (released) return
    if (!keepRunning) hasPlayed = false
    endWakeWait()
    if (!keepRunning) {
      autoSubtitle = trackChoice?.let { it.subtitle == null && !it.subtitleOff } ?: true
      forgetPicked()
    }
    val next = startPlan(sourceId, key, title, path, at, resume, poster, addonKey, subtitles, audioPreference, subtitlePreference, secondSubtitlePreference, trackChoice = trackChoice, stableKey = stableKey, mint = mint, remote = remoteItem, shuffle = shuffle)
    if (keepRunning) beginKeeping(next, seeksBefore) else begin(next)
  }

  /**
   * Addon subtitles that answered after the start of [key] was asked for: a library file's title is
   * looked up beside the session, never before it. They join the offer, and a session showing no
   * subtitle takes one in the account's language, the way a start that had them would have.
   */
  fun offerSubtitles(key: String, subtitles: List<AddonSubtitleDto>) {
    val current = plan ?: return
    if (released || subtitles.isEmpty() || current.key != key) return
    val known = current.subtitles.mapTo(HashSet()) { it.subtitleId }
    plan = current.copy(subtitles = current.subtitles + subtitles.filter { it.subtitleId !in known })
    upgradeSubtitle()
  }

  private fun upgradeSubtitle() {
    val current = plan ?: return
    val merged = current.subtitles
    val snapshot = _state.value
    if (!snapshot.started) return
    // An online film decides about them once it has named its own.
    if (mode == PlaybackMode.Online && !tracksKnown) {
      _state.update { it.copy(addonSubtitles = merged) }
      return
    }
    val currentLanguage = when (val shown = subtitle) {
      is SubtitleChoice.Embedded -> subtitleTracks.getOrNull(shown.index)?.language
      is SubtitleChoice.Addon -> snapshot.addonSubtitles.firstOrNull { it.subtitleId == shown.subtitleId }?.lang
      SubtitleChoice.Off -> null
    }
    val heard = audioTracks.getOrNull(snapshot.audioTrackIndex)
    val carried = current.trackChoice?.takeIf { it.subtitle != null }
    val canUpgrade = autoSubtitle &&
      (heard?.said != true || carried != null && carried.subtitleForced != true) &&
      current.trackChoice?.subtitleOff != true &&
      !(subtitle == SubtitleChoice.Off && snapshot.sidecarUrl != null)
    val upgrade = if (canUpgrade) {
      val spoken = heard?.language
      if (carried != null) addonFor(current, spoken, merged)?.takeIf { SubtitleChoice.Addon(it.subtitleId) != subtitle }
      else upgradedAddon(
        subtitle,
        currentLanguage,
        (subtitle as? SubtitleChoice.Embedded)?.let { subtitleTracks.getOrNull(it.index)?.forced } == true,
        merged,
        current.subtitlePreference,
        current.secondSubtitlePreference,
        spoken,
        current.audioPreference,
      )
    } else null
    _state.update { it.copy(addonSubtitles = merged) }
    if (upgrade != null) {
      selectSubtitleInternal(SubtitleChoice.Addon(upgrade.subtitleId))
    }
  }

  /**
   * Starts the next library file: the old session is saved and deleted before the new start. The
   * addon subtitles belong to the file they were found for and their ids expire with time, so none
   * travel onto the next one; its own arrive through [offerSubtitles].
   */
  fun playNext(
    key: String,
    title: String,
    path: String?,
    resume: Boolean,
    poster: String? = null,
    shuffle: Boolean = false,
    sourceId: String? = null,
    remoteItem: RemoteItemContext? = null,
    stableKey: String? = null,
    mint: suspend () -> String? = { null },
  ) {
    if (released) return
    val current = plan ?: return
    // Another title: nothing of this one has played, so Try again starts it from scratch.
    hasPlayed = false
    endWakeWait()
    autoSubtitle = true
    forgetPicked()
    begin(startPlan(
      sourceId,
      key,
      title,
      path,
      null,
      resume,
      poster,
      current.addonKey,
      emptyList(),
      current.audioPreference,
      current.subtitlePreference,
      current.secondSubtitlePreference,
      stableKey = stableKey,
      mint = mint,
      remote = remoteItem,
      shuffle = shuffle,
    ))
  }

  /**
   * Retries a failed start at the position the player last reported. The addon subtitles and the
   * account languages are taken fresh: the ids are minted per sign-in session and short-lived.
   */
  fun retry(
    subtitles: List<AddonSubtitleDto> = plan?.subtitles ?: emptyList(),
    audioPreference: String? = plan?.audioPreference,
    subtitlePreference: String? = plan?.subtitlePreference,
    secondSubtitlePreference: String? = plan?.secondSubtitlePreference,
    /** The id the same row has now, when the server no longer knows the one the plan was made with. */
    sourceId: String? = null,
    /** Another version of the title that plays instead, under the same key. */
    replacement: SourceReplacement? = null,
  ) {
    if (released) return
    val current = plan?.let { if (replacement == null) it else it.copy(stableKey = replacement.stableKey, remote = replacement.remote) } ?: return
    // A start that never got its session has reset what the player showed, so the choices the
    // last start carried still stand.
    val running = _state.value.started
    // The start failed before the stored position was read, so the next one still has to read it.
    val resumeUnread = current.resume && !running && restartAt == null
    begin(
      current.copy(
        sourceId = sourceId ?: current.sourceId,
        explicitTime = if (resumeUnread) null else restartPosition,
        resume = resumeUnread,
        subtitles = subtitles,
        audioPreference = audioPreference,
        subtitlePreference = subtitlePreference,
        secondSubtitlePreference = secondSubtitlePreference,
        carrySubtitle = if (running) _state.value.subtitle else current.carrySubtitle,
        trackChoice = if (running) trackPreferences() else current.trackChoice ?: trackPreferences(),
        quality = if (running) quality else current.quality,
      ),
    )
  }

  /**
   * The restart a wake asks for. A TV joins its Wi-Fi again only after the screen is back, so a
   * start that finds no network yet is tried again a few times while the network comes up, still
   * loading, before the viewer is shown the error and Try again.
   */
  fun retryAfterWake() {
    endWakeWait()
    // Nothing had started yet: the screen's own start effect owns that first start.
    if (plan == null) return
    networkWaits = WAKE_NETWORK_WAITS_MS
    wakeWaits = networkWaits.size
    wakeStarting = true
    retry()
  }

  private fun endWakeWait() {
    wakeWaits = 0
    wakeStarting = false
    wakeRetry?.cancel()
    wakeRetry = null
  }

  /**
   * A start of [next] that found no network, waited out while a wake's tries last: true when the
   * next try is on its way and nothing is to be shown.
   */
  private fun waitForNetwork(mine: Int, next: StartPlan): Boolean {
    if (wakeWaits <= 0) return false
    val wait = networkWaits[networkWaits.size - wakeWaits]
    wakeWaits--
    AppLog.info("Wake restart waits for the network", mapOf("ms" to "$wait"))
    // The same start again, with any subtitles offered meanwhile: a plan rebuilt from the loading
    // state would have lost the subtitle and the quality the viewer had.
    // The restart a lost media asked for stays its one recovery however many tries it takes.
    val wasRecovered = recovered
    val recoveredAt = recoveredFrom
    wakeRetry = scope.launch {
      delay(wait)
      if (mine == generation && !released && !stopped) {
        begin(plan?.takeIf { it.key == next.key } ?: next)
        recovered = wasRecovered
        recoveredFrom = recoveredAt
      }
    }
    return true
  }

  /**
   * A switch onto another source. The new session is started first and the running one is closed
   * only once it exists: a refused start -- an id that outlived its listing, a source that is gone
   * -- leaves the viewer watching what they were watching, with a session whose tracks still
   * answer. Without a running session this is an ordinary start.
   */
  private fun canKeep(): Boolean = sessionId != null && !stopped && _state.value.started

  /** Drops a switch that is still starting: its session, if one lands, is deleted unseen. */
  fun cancelSwitch() {
    switchToken++
    if (_state.value.switching) _state.update { it.copy(switching = false) }
  }

  private fun beginKeeping(next: StartPlan, seeks: Long = seekCount) {
    if (!canKeep()) {
      autoSubtitle = autoSubtitle && next.trackChoice?.subtitle == null
      begin(next)
      return
    }
    val token = ++switchToken
    val outgoing = generation
    AppLog.info("Session switch", mapOf("source" to (next.sourceId ?: "mint")))
    _state.update { it.copy(switching = true) }
    scope.launch {
      val resolved = next.sourceId ?: next.mint?.invoke()?.takeIf { it.isNotBlank() }
      val choice = next.trackChoice
      val answer = resolved?.let { id ->
        runCatching {
          api.startPlayback(
            id,
            startCapabilities,
            next.explicitTime ?: 0.0,
            next.subtitles.map { it.subtitleId }.take(MAX_SUBTITLE_IDS),
            audioLanguage = choice?.audio,
            subtitleLanguage = choice?.subtitle,
            subtitleOff = choice?.subtitleOff == true,
            subtitleForced = choice?.subtitleForced,
            quality = next.quality,
            // Only when this start fills an addon subtitle itself: otherwise the server would leave a gap
            // for one nobody puts in (a source switch carries no subtitle preference).
            addonSubtitleLanguages = if (fillsAddonSubtitle(next)) addonSubtitleLanguages(next.subtitles) else emptyList(),
          )
        }
      }
      val descriptor = answer?.getOrNull()
      if (token != switchToken || outgoing != generation || released) {
        if (descriptor != null) deleteSession(descriptor.id)
        return@launch
      }
      if (descriptor == null) {
        val refused = answer?.exceptionOrNull()?.let(::startErrorOf) ?: PlaybackError.Network
        _state.update { it.copy(switching = false, switchKept = token, switchRefused = refused) }
        return@launch
      }
      autoSubtitle = autoSubtitle && next.trackChoice?.subtitle == null
      // A seek made meanwhile still belongs to the title, whichever source plays it.
      begin(next.copy(sourceId = resolved, mint = null), prepared = descriptor, seek = shownPosition.takeIf { shownSeekToken != seeks })
    }
  }

  private fun begin(next: StartPlan, prepared: PlaybackDescriptorDto? = null, seek: Double? = null) {
    val mine = ++generation
    switchToken++
    AppLog.info("Session start", mapOf("source" to (next.sourceId ?: "mint")))
    // A start that is still in flight is left to finish: the session it may have already created
    // on the server is deleted when its answer arrives, rather than leaked to the reaper.
    cancelLoops()
    soundOfferJob?.cancel()
    soundOfferJob = null
    soundOfferKey = null
    val previousId = sessionId
    // The outgoing identity is captured before the new plan replaces it, so a switch between two
    // versions of one remote item still saves under the same stable key.
    val previous = if (previousId != null && hasPosition) SavePayload(key, position, duration, title, path, poster, addonKey, remote, stableKey, shuffle) else null
    val outgoingReported = reported
    val outgoingPosition = position
    val outgoingPaused = !playing
    reported = null
    sessionId = null
    plan = next
    // Until this start has its session the place it aims at is where a restart goes: the player's
    // clock still runs on the old session's, against an offset that is already gone.
    restartAt = next.explicitTime
    sourceId = next.sourceId
    key = next.key
    title = next.title
    path = next.path
    poster = next.poster
    addonKey = next.addonKey
    stableKey = next.stableKey
    remote = next.remote
    shuffle = next.shuffle
    playing = false
    ready = false
    hasPosition = false
    lastPosition = 0.0
    escalated = false
    escalatedByViewer = false
    repacked = false
    recovered = false
    recoveredFrom = null
    deadWhilePaused = false
    shortEnds = 0
    shortRestartFrom = null
    stopped = false
    playlist = false
    streamStart = 0.0
    duration = 0.0
    copyAudio = true
    copyVideo = true
    quality = null
    limit = null
    mode = PlaybackMode.Direct
    audioTracks = emptyList()
    subtitleTracks = emptyList()
    subtitle = SubtitleChoice.Off
    tracksKnown = false
    // An accepted switch stands where it was asked for, so a sleep before it lands resumes it there.
    if (prepared != null) lastPosition = next.explicitTime ?: 0.0
    _state.value = PlaybackState(
      loading = true,
      sessionId = null,
      startedAt = clock(),
      switchKept = _state.value.switchKept,
      handover = prepared != null,
      // Only ever grows: a screen that never drew the loading in between still sees a new stream.
      revision = _state.value.revision,
    )
    scope.launch {
      // The outgoing stop reaches the server before the new start is asked for.
      if (outgoingReported != null) sendReport(ReportEvent.Stop, outgoingReported, outgoingPosition, outgoingPaused)
      // The outgoing session is closed first, in one coroutine, so the save and the delete are
      // seen before the new start rather than raced with it.
      // The outgoing playback has ended here, so its position is written at once, not deferred.
      if (previous != null) runCatching { save(previous, final = true) }
      if (previousId != null) runCatching { api.deletePlayback(previousId) }
      if (mine != generation) {
        if (prepared != null) deleteSession(prepared.id)
        return@launch
      }
      // The outgoing session is closed before the new source is minted: a failure to close it must
      // not leave a source behind that nobody ever starts.
      val resolved = next.sourceId ?: next.mint?.invoke()?.takeIf { it.isNotBlank() }
      if (resolved == null) {
        if (prepared != null) deleteSession(prepared.id)
        if (mine == generation && !waitForNetwork(mine, next)) failStart(PlaybackError.Network)
        return@launch
      }
      sourceId = resolved
      val resumeTime = next.explicitTime ?: if (next.resume) storedResumeTime(next) else 0.0
      if (mine != generation) {
        if (prepared != null) deleteSession(prepared.id)
        return@launch
      }
      if (resumeTime > 0) lastPosition = resumeTime
      // The empty player reports 0 until it has a stream; a refused start must not restart from there.
      restartAt = resumeTime
      val offered = next.subtitles.map { it.subtitleId }.take(MAX_SUBTITLE_IDS)
      // The viewer's own choice of track is named on the wire, so a switch lands on the languages
      // that were in effect rather than on the account's. A start without one names nothing.
      val choice = next.trackChoice
      val descriptor = prepared ?: runCatching {
        api.startPlayback(
          resolved,
          startCapabilities,
          resumeTime,
          offered,
          audioLanguage = choice?.audio,
          subtitleLanguage = choice?.subtitle,
          subtitleOff = choice?.subtitleOff == true,
          subtitleForced = choice?.subtitleForced,
          quality = next.quality,
          // Only when this start fills an addon subtitle itself: otherwise the server would leave a gap
          // for one nobody puts in (a source switch carries no subtitle preference).
          addonSubtitleLanguages = if (fillsAddonSubtitle(next)) addonSubtitleLanguages(next.subtitles) else emptyList(),
        )
      }.getOrElse { error ->
        val failure = startErrorOf(error)
        val outage = failure == PlaybackError.Network || failure == PlaybackError.Online(PlaybackError.ONLINE_UNAVAILABLE)
        if (mine == generation && !(outage && !answered(error) && waitForNetwork(mine, next))) failStart(failure)
        return@launch
      }
      if (mine != generation) {
        deleteSession(descriptor.id)
        return@launch
      }
      // The place comes from a longer version. At the very end this one would only count as seen.
      val within = descriptor.duration.let { it == null || it <= 0 || resumeTime < it }
      if (!within) lastPosition = 0.0
      apply(descriptor, target = if (within) resumeTime else 0.0, plan = next)
      // Some came while the server was still preparing the film.
      if (plan?.subtitles?.size != next.subtitles.size) upgradeSubtitle()
      startLoops()
      val context = next.remote
      if (context != null && VersionProgress.writer(context) != null) {
        val play = ReportedPlay(context, UUID.randomUUID().toString().replace("-", ""))
        reported = play
        report(ReportEvent.Start, play, position, paused = true)
      }
      if (seek != null) seekTo(seek)
    }
  }

  /** A start that failed for good; its place stays in `restartAt` for Try again. */
  private fun failStart(failure: PlaybackError) {
    endWakeWait()
    _state.update { it.copy(loading = false, error = failure) }
  }

  /**
   * Where a resume begins. A native remote play reads the title's own row when its key names one,
   * and otherwise the local remote-state store; everything else reads the generic progress route it
   * always did. A stored position from the item's own store is used only for the same version: no
   * proof of cross-version compatibility exists, so another version starts at 0.
   */
  private suspend fun storedResumeTime(next: StartPlan): Double {
    val context = next.remote
    if (context == null) {
      val stored = readProgress(next.key) ?: return 0.0
      return Progress.resumePosition(stored.position, stored.duration) ?: 0.0
    }
    val state = VersionProgress.savedState(
      next.key.takeIf { VersionProgress.titleOwned(it, context) },
      context,
      ::readProgress,
      { libraryId, itemId -> remoteApi().remoteItemState(libraryId, itemId) },
    ) ?: return 0.0
    // An item marked watched has no position to resume: like the web, it starts from the beginning.
    if (state.watched) return 0.0
    if (state.mediaSourceId == null || state.mediaSourceId != context.mediaSourceId) return 0.0
    return Progress.resumePosition(state.position, state.duration) ?: 0.0
  }

  private suspend fun readProgress(key: String): ProgressDto? = try {
    api.progress(key)
  } catch (cancelled: CancellationException) {
    throw cancelled
  } catch (_: ApiError) {
    null
  }

  fun onPlayerPosition(seconds: Double) {
    lastPosition = seconds
    val current = position
    val restartFrom = shortRestartFrom
    if (restartFrom != null && current >= restartFrom + SHORT_END_PROGRESS_S) {
      shortEnds = 0
      shortRestartFrom = null
    }
    val recoveredAt = recoveredFrom
    if (recovered && recoveredAt != null && current >= recoveredAt + RECOVERED_PROGRESS_S) {
      recovered = false
      recoveredFrom = null
    }
    // Before the player has prepared the item the position is meaningless, so it is kept for the
    // display but never saved; a seek answer confirms one of its own below.
    if (ready) hasPosition = true
  }

  /** The player has reached `STATE_READY` for the item, so its position is worth keeping. */
  fun onPlayerReady() {
    ready = true
  }

  fun onPlaying() {
    if (deadWhilePaused) {
      deadWhilePaused = false
      playing = true
      retry()
      return
    }
    val changed = !playing
    playing = true
    val recoveredAt = recoveredFrom
    if (recovered && recoveredAt != null && position >= recoveredAt + RECOVERED_PROGRESS_S) {
      recovered = false
      recoveredFrom = null
    }
    if (changed && !stopped) report(ReportEvent.Progress, reported, position, paused = false)
  }

  fun onPlayRequested() {
    if (!deadWhilePaused) return
    deadWhilePaused = false
    retry()
  }

  fun onPaused() {
    val changed = playing
    playing = false
    saveNow()
    if (changed && !stopped) report(ReportEvent.Progress, reported, position, paused = true)
  }

  fun onEnded(onRealEnd: () -> Unit) {
    val id = sessionId
    if (id != null && movingOnServer) {
      stranded = { onEnded(onRealEnd) }
      return
    }
    if (!playlist || id == null) {
      saveNow(final = true)
      onRealEnd()
      return
    }
    val mine = generation
    val url = _state.value.url
    scope.launch {
      val status = try {
        api.playbackStatus(id)
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (_: Throwable) {
        null
      }
      // Another stream took over while the server was asked about the one that ended.
      if (stopped || mine != generation || _state.value.url != url) return@launch
      if (movingOnServer) {
        stranded = { onEnded(onRealEnd) }
        return@launch
      }
      if (status?.conversion == "short" || status?.conversion == "failed") {
        shortEnds += 1
        if (shortEnds > 3) {
          AppLog.error("Conversion ended short repeatedly")
          _state.update { it.copy(error = PlaybackError.SourceStopped) }
          return@launch
        }
        AppLog.warn("Conversion ended short, restarting", mapOf(
          "source" to (sourceId ?: ""),
          "reached" to (status.reached?.let(::round)?.toLong()?.toString() ?: ""),
        ))
        val target = restartPosition
        shortRestartFrom = target
        restartAt(target)
        return@launch
      }
      saveNow(final = true)
      onRealEnd()
    }
  }

  private suspend fun restartAt(target: Double) {
    val mine = generation
    val stamp = ++sequence
    val id = sessionId ?: return
    val descriptor = runCatching { api.seekPlayback(id, target) }.getOrElse { error ->
      if (error is CancellationException) throw error
      if (stopped || mine != generation) return
      if (isDead(error)) onDeadSession(target)
      else _state.update { it.copy(error = PlaybackError.SourceStopped) }
      return
    }
    if (stopped || mine != generation || stamp != sequence) return
    if (descriptor.seekRestored) {
      _state.update { it.copy(error = PlaybackError.SourceStopped) }
      return
    }
    apply(descriptor, target = target)
    lastPosition = target - streamStart
    hasPosition = true
  }

  /** Direct play hands the seek to the player; HLS debounces it into one `/seek`. */
  fun seekTo(absolute: Double) {
    if (stopped || sessionId == null) return
    if (!playlist && trackJob?.isActive != true) {
      lastPosition = absolute
      hasPosition = true
      shownSeekTarget = absolute
      _state.update { it.copy(target = absolute, revision = it.revision + 1) }
      saveNow()
      report(ReportEvent.Progress, reported, position, paused = !playing)
      val token = ++shownSeekToken
      pendingSeek = absolute
      seekJob?.cancel()
      val mine = generation
      seekJob = scope.launch {
        var applied = false
        try {
          delay(SEEK_DEBOUNCE_MS)
          if (stopped || mine != generation || token != shownSeekToken) return@launch
          val target = pendingSeek ?: return@launch
          pendingSeek = null
          shownSeekTarget = null
          if (!sidecarRequested && !sidecarNeedsMove(target)) return@launch
          val id = sessionId ?: return@launch
          val stamp = ++sidecarResponseSequence
          val seekId = ++sidecarSeekSequence
          markSidecarPending()
          val answer = sidecarAnswer(id, target, seekId, mine, stamp, token) ?: return@launch
          if (stopped || mine != generation || stamp != sidecarResponseSequence || token != shownSeekToken) return@launch
          if (answer.seekId < seekId) return@launch
          applySidecar(id, target, answer.sidecarUrl)
          applied = true
        } finally {
          // A move that ends without an answer (refused, cancelled) cleared the cues while it was
          // pending; a new revision restarts the screen's poll so the same track is read again,
          // also when that poll had already finished reading it.
          if (!applied && _state.value.sidecarPending) {
            _state.update { it.copy(sidecarPending = false, sidecarRevision = it.sidecarRevision + 1) }
          }
        }
      }
      return
    }
    val token = ++shownSeekToken
    shownSeekTarget = absolute
    pendingSeek = absolute
    seekJob?.cancel()
    val mine = generation
    seekJob = scope.launch {
      delay(SEEK_DEBOUNCE_MS)
      trackJob?.join()
      seekSending?.join()
      if (stopped || mine != generation || token != shownSeekToken) return@launch
      val target = pendingSeek ?: return@launch
      pendingSeek = null
      if (playlist) seekSending = scope.launch { sendSeek(target, mine, token) }
      else seekTo(target)
    }
  }

  private suspend fun sendSeek(target: Double, mine: Int, token: Long) {
    val stamp = ++sequence
    val id = sessionId ?: return
    val descriptor = runCatching { api.seekPlayback(id, target) }.getOrElse { error ->
      if (error is CancellationException) throw error
      if (mine == generation && token == shownSeekToken) {
        shownSeekTarget = null
        if (isDead(error)) onDeadSession(target)
        else {
          AppLog.warn("Seek failed", mapOf(
            "source" to (sourceId ?: ""),
            "error" to (error.message ?: error.javaClass.simpleName),
          ))
          keptSeek(target, error)
        }
      }
      return
    }
    if (stopped || mine != generation || token != shownSeekToken) return
    // A track change overtook the answer: the seek is dropped, and so is its target.
    if (stamp != sequence) {
      shownSeekTarget = null
      return
    }
    // The server kept the stream it had: the player must not move, and the position stays put.
    if (descriptor.seekRestored && descriptor.id == id && descriptor.url == _state.value.url) {
      shownSeekTarget = null
      keptSeek(target)
      return
    }
    // Kept, but another stream than the one on screen: an earlier seek whose answer was given up.
    if (descriptor.seekRestored) _state.update { it.copy(seekKept = it.seekKept + 1) }
    val at = if (descriptor.seekRestored) descriptor.offset else target
    apply(descriptor, target = at)
    lastPosition = at - streamStart
    hasPosition = true
    saveNow()
    report(ReportEvent.Progress, reported, position, paused = !playing)
  }

  /** The film goes on where it was, unless there is nothing left of the old stream to go on with. */
  private suspend fun keptSeek(target: Double, error: Throwable? = null) {
    if (stranded == null) _state.update { it.copy(seekKept = it.seekKept + 1) }
    else goOnAt(target, error)
  }

  /** The move failed and its old stream is over too, so [target] has to come from the server. One
   *  that cannot be reached is waited for, as when the player loses its media while playing. */
  private suspend fun goOnAt(target: Double, error: Throwable?) {
    stranded = null
    if ((error as? ApiError)?.failure != ApiFailure.Unreachable) return restartAt(target)
    trackJob = null
    restartAt = target
    onMediaLost()
  }

  /** A chosen audio track: selected in ExoPlayer for direct play, or converted by the server. */
  fun selectAudio(index: Int) {
    if (stopped || sessionId == null) return
    val track = audioTracks.getOrNull(index) ?: return
    pickedAudio = track
    when (audioRoute(mode, track, capabilities)) {
      AudioRoute.Direct -> setAudioLocal(index)
      // A conversion restart must not take an app-drawn addon subtitle with it: the server is told
      // to drop its own subtitle, and the app keeps drawing the addon it already has.
      AudioRoute.Server -> track(TrackChange.Audio(index, position, subtitleOff = _state.value.subtitle is SubtitleChoice.Addon), addon = currentAddon())
    }
  }

  /**
   * Records whether the viewer understands an unnamed sound. The session changes only after the
   * server accepts the answer; a refusal leaves the sound and its subtitles as they were.
   */
  fun sayUnderstood(understood: Boolean, about: String? = _state.value.soundMark) {
    val id = sessionId
    val trackIndex = _state.value.audioTrackIndex
    val track = audioTracks.getOrNull(trackIndex)
    if (stopped || released || id.isNullOrBlank() || mode == PlaybackMode.Online ||
      track?.unnamed != true || about != _state.value.soundMark || !soundsAsked.add(about)
    ) return
    val mine = generation
    val offerKey = soundKey(trackIndex)
    scope.launch {
      try {
        api.understoodSound(id, trackIndex, understood)
      } catch (error: CancellationException) {
        throw error
      } catch (error: Throwable) {
        if (mine == generation && !stopped && !released) {
          AppLog.warn("Understood sound failed", mapOf(
            "audioTrack" to trackIndex.toString(),
            "understood" to understood.toString(),
            "error" to (error.message ?: error.javaClass.simpleName),
          ))
          _state.update { it.copy(trackKept = it.trackKept + 1) }
        }
        return@launch
      } finally {
        soundsAsked.remove(about)
      }
      if (mine != generation || stopped || released || sessionId != id) return@launch
      if (!audioTracks.indices.contains(trackIndex)) return@launch
      offerKey?.let(soundOffersSeen::add)
      if (soundOfferKey == offerKey) {
        soundOfferJob?.cancel()
        soundOfferJob = null
        soundOfferKey = null
      }
      audioTracks = audioTracks.mapIndexed { index, one ->
        if (index != trackIndex) one else one.copy(said = understood)
      }
      _state.update {
        it.copy(
          audioTracks = audioTracks,
          soundOfferReady = false,
          soundNoticed = it.soundNoticed + if (understood) 1 else 0,
        )
      }
      if (_state.value.audioTrackIndex == trackIndex && subtitleUndecided) {
        automaticSubtitleChoice(trackIndex)?.let { choice ->
          if (choice != subtitle) selectSubtitleInternal(choice)
        }
      }
      refreshSoundOffer()
    }
  }

  /**
   * Another source of the same title. A source switch is a new session: the outgoing one is saved
   * and deleted before the new one starts, at the absolute position the viewer is watching.
   */
  fun switchSource(
    sourceId: String,
    subtitles: List<AddonSubtitleDto> = plan?.subtitles ?: emptyList(),
    /** The tracks in effect travel by default: a switch keeps what the viewer is watching. */
    trackChoice: TrackPreferences = trackPreferences(),
  ) {
    if (released) return
    val current = plan ?: return
    val at = restartPosition
    // A switch that keeps the running session leaves its restart place alone: a refusal goes on
    // playing from where the viewer is, not from where they chose.
    if (!canKeep()) restartAt = at
    AppLog.info("Source switch", mapOf("source" to sourceId))
    // Another source names its tracks its own way: they are found again by their language.
    forgetPicked()
    beginKeeping(
      current.copy(
        sourceId = sourceId,
        explicitTime = at,
        resume = false,
        subtitles = subtitles,
        trackChoice = trackChoice,
        mint = null,
      ),
    )
  }

  /**
   * A chosen picture height, or Original. Original after a forced conversion cannot be undone
   * inside the session -- the server never copies that source again -- so it starts a new one.
   */
  fun selectQuality(quality: Int?) {
    if (stopped || sessionId == null || mode == PlaybackMode.Online) return
    val row = when (quality) {
      null -> QualityChoice.Original
      1080 -> QualityChoice.P1080
      720 -> QualityChoice.P720
      480 -> QualityChoice.P480
      else -> return
    }
    // The row that is already ticked only closes the panel; re-running the same conversion would
    // restart the picture for nothing.
    if (qualityChoice(this.quality, escalatedByViewer) == row) return
    if (quality == null && escalated) {
      val current = plan ?: return
      val at = restartPosition
      restartAt = at
      begin(current.copy(explicitTime = at, resume = false, carrySubtitle = _state.value.subtitle, trackChoice = trackPreferences()))
      return
    }
    track(TrackChange.Quality(quality, position, playingTracks()), addon = null)
  }

  /** What was picked inside the player, for a conversion that takes over from direct play. */
  private fun playingTracks(): PlayingTracks? {
    if (mode != PlaybackMode.Direct || (audioTracks.isEmpty() && subtitleTracks.isEmpty())) return null
    val snapshot = _state.value
    return PlayingTracks(snapshot.audioTrackIndex, (snapshot.subtitle as? SubtitleChoice.Embedded)?.index)
  }

  /** A chosen subtitle row. The four cases live in [subtitleRoute] and [subtitleNeedsServer]. */
  fun selectSubtitle(choice: SubtitleChoice) {
    if (stopped || sessionId == null) return
    autoSubtitle = false
    pickedSubtitle = (choice as? SubtitleChoice.Embedded)?.let { subtitleTracks.getOrNull(it.index) }
    refreshSoundOffer()
    selectSubtitleInternal(choice)
  }

  private fun selectSubtitleInternal(choice: SubtitleChoice) {
    if (stopped || sessionId == null) return
    val embedded = (choice as? SubtitleChoice.Embedded)?.let { subtitleTracks.getOrNull(it.index) }
    val route = subtitleRoute(mode, embedded, addon = choice is SubtitleChoice.Addon, capabilities = capabilities)
    val server = subtitleNeedsServer(_state.value.sidecarUrl != null, route)
    val addon = (choice as? SubtitleChoice.Addon)?.let { picked -> _state.value.addonSubtitles.firstOrNull { it.subtitleId == picked.subtitleId } }
    if (!server) {
      setSubtitleLocal(choice)
      return
    }
    val index = (choice as? SubtitleChoice.Embedded)?.index
    track(TrackChange.Subtitle(index, position), addon = addon)
  }

  private fun setAudioLocal(index: Int) {
    if (index == _state.value.audioTrackIndex) return
    _state.update { it.copy(audioTrackIndex = index, trackRevision = it.trackRevision + 1) }
    refreshSoundOffer()
  }

  private fun setSubtitleLocal(choice: SubtitleChoice) {
    subtitle = choice
    _state.update { it.copy(subtitle = choice, trackRevision = it.trackRevision + 1) }
    refreshSoundOffer()
  }

  /** One `/track` round trip; the answer is kept only when it is still the current generation. */
  private fun track(request: TrackChange, addon: AddonSubtitleDto?) {
    val id = sessionId ?: return
    AppLog.info("Track switch", mapOf("change" to request.wire))
    val mine = generation
    val stamp = ++sequence
    // A seek that has been asked for but not answered yet is the position the viewer wants; a track
    // change in that window must carry it, or the server restarts at the stale position.
    val change = request.withTime(shownPosition)
    val seeking = seekingOnServer
    seekJob?.cancel()
    seekSending?.cancel()
    sidecarResponseSequence += 1
    pendingSeek = null
    val before = change.time
    trackJob?.cancel()
    trackJob = scope.launch {
      val descriptor = runCatching { api.trackPlayback(id, change) }.getOrElse { error ->
        if (error is CancellationException) throw error
        if (mine == generation) {
          shownSeekTarget = pendingSeek
          if (isDead(error)) onDeadSession(pendingSeek ?: before)
          else {
            AppLog.warn("Track switch failed", mapOf(
              "change" to request.wire,
              "error" to (error.message ?: error.javaClass.simpleName),
            ))
            sidecarRequested = false
            _state.update {
              val resume = it.sidecarPending
              it.copy(
                trackKept = it.trackKept + 1,
                sidecarPending = false,
                sidecarRevision = it.sidecarRevision + if (resume) 1 else 0,
              )
            }
            val said = stranded
            if (said != null && !playlist) {
              stranded = null
              trackJob = null
              said()
            } else if (said != null && pendingSeek == null) goOnAt(before, error)
            else if (seeking && pendingSeek == null) seekTo(before)
          }
        }
        return@launch
      }
      if (stopped || mine != generation || stamp != sequence) return@launch
      val sameItem = descriptor.url == _state.value.url && modeOf(descriptor.mode) == mode
      // A subtitle-only answer to the same item left the picture where it was: in direct play the
      // audio was chosen inside ExoPlayer, so the server's descriptor still names its own default
      // and must not re-tick the panel. Every restart answer re-derives the choice.
      val keepAudio = change is TrackChange.Subtitle && sameItem
      val said = stranded.takeIf { sameItem }
      // The stream did not move for this change, or it stands where an earlier seek had left it.
      val missed = seeking && (sameItem || abs(descriptor.offset - before) > 1)
      val at = if (missed && !sameItem) descriptor.offset else before
      apply(descriptor, target = at, bumpRevision = !sameItem, addon = addon, keepAudio = keepAudio, subtitleChange = change is TrackChange.Subtitle)
      if (missed) {
        stranded = said
        if (pendingSeek == null) seekTo(before)
        return@launch
      }
      lastPosition = before - streamStart
      if (said != null) {
        // This job still counts as a move while it runs, and what the player said would wait on it.
        trackJob = null
        said()
      }
    }
  }

  /** The addon subtitle the viewer is watching, so a conversion restart can keep it. */
  private fun currentAddon(): AddonSubtitleDto? {
    val chosen = _state.value.subtitle as? SubtitleChoice.Addon ?: return null
    return _state.value.addonSubtitles.firstOrNull { it.subtitleId == chosen.subtitleId }
  }

  /** [container]: the file could not be read rather than decoded, so its streams are copied into
   *  another container first and transcoded only when that fails too. */
  fun onDecoderError(details: Map<String, String> = emptyMap(), container: Boolean = false) {
    if (stopped || sessionId == null) return
    val context = details + mapOf("source" to (sourceId ?: ""))
    if (mode == PlaybackMode.Online) {
      AppLog.error("Online film could not be played", context)
      _state.update { it.copy(error = PlaybackError.Decoder, lastErrorDetails = context) }
      return
    }
    if (container && mode == PlaybackMode.Direct && !repacked) {
      AppLog.warn("Player could not read the file, repacking", context)
      repacked = true
      convert(context, copy = true)
      return
    }
    if (escalated) {
      AppLog.error("Player decoder error", context + mapOf("fatal" to "true"))
      _state.update { it.copy(error = PlaybackError.Decoder, lastErrorDetails = context) }
      return
    }
    AppLog.warn("Player decoder error, escalating", context)
    convert(context)
  }

  /**
   * The viewer asked for a real conversion. The server stops copying this session for good, so the
   * only way back to a copy is a new session; a failure here is a decoder error like any other.
   */
  fun escalate() {
    if (stopped || sessionId == null || mode == PlaybackMode.Online) return
    AppLog.info("Escalated by viewer", mapOf("source" to (sourceId ?: "")))
    escalatedByViewer = true
    convert()
  }

  /** The server refused the licence or the online film itself, so another try would end the same. */
  fun onOnlineRefused(messageKey: String, details: Map<String, String> = emptyMap()) {
    if (stopped || sessionId == null) return
    val context = details + mapOf("source" to (sourceId ?: ""), "refused" to messageKey)
    AppLog.error("Online film refused", context)
    _state.update { it.copy(error = PlaybackError.Online(messageKey), lastErrorDetails = context) }
  }

  private fun forgetPicked() {
    pickedAudio = null
    pickedSubtitle = null
  }

  /**
   * An online film named its tracks, which the server cannot do before it is loaded. What the viewer
   * has not picked by hand their languages decide, as the server does for a file it has read.
   */
  fun onOnlineTracks(audio: List<DescriptorTrack>, active: Int, subtitles: List<DescriptorTrack>) {
    val plan = plan ?: return
    if (stopped || sessionId == null || mode != PlaybackMode.Online) return
    if (tracksKnown && audio == audioTracks && subtitles == subtitleTracks) return
    val known = tracksKnown
    // A film that lists a track more goes on with what is playing.
    val heard = pickedAudio ?: audioTracks.getOrNull(_state.value.audioTrackIndex).takeIf { known }
    val lastRead = pickedSubtitle ?: (subtitle as? SubtitleChoice.Embedded)?.let { subtitleTracks.getOrNull(it.index) }.takeIf { known }
    tracksKnown = true
    audioTracks = audio
    subtitleTracks = subtitles
    val choice = plan.trackChoice
    val addons = this.plan?.subtitles.orEmpty()
    val own = pickOnlineTracks(
      audio, active, subtitles,
      preferredAudio = choice?.audio ?: plan.audioPreference,
      understood = if (choice?.subtitle == null) plan.audioPreference else understoodBy(choice, plan),
      subtitleOff = choice?.subtitleOff == true,
      preferredSubtitle = choice?.subtitle ?: plan.subtitlePreference,
      secondAudio = secondAudio,
      secondSubtitle = plan.secondSubtitlePreference,
      addonLanguages = addons.mapNotNull { it.lang },
    )
    val spoken = heard?.let { sameOnlineTrack(audio, it) } ?: own.audio
    // Forced lines belong to the sound they were read with.
    val followed = lastRead?.forced != true || known || normalizeLanguage(audio.getOrNull(spoken)?.language) == normalizeLanguage(choice?.audio)
    val read = lastRead?.takeIf { followed }
    val embedded = if (read != null) sameOnlineTrack(subtitles, read) else own.subtitle.takeIf { !known && (autoSubtitle || choice?.subtitle != null) }
    subtitle = when {
      subtitle is SubtitleChoice.Addon -> subtitle
      embedded != null -> SubtitleChoice.Embedded(embedded)
      !known && (autoSubtitle || choice?.subtitle != null) -> addonFor(plan, audio.getOrNull(spoken)?.language, addons)?.let { SubtitleChoice.Addon(it.subtitleId) } ?: SubtitleChoice.Off
      else -> SubtitleChoice.Off
    }
    _state.update {
      it.copy(audioTracks = audio, audioTrackIndex = spoken, subtitleTracks = subtitles, subtitle = subtitle, trackRevision = it.trackRevision + 1)
    }
  }

  /** The length of an online film, which only the player knows. */
  fun onOnlineDuration(seconds: Double) {
    if (stopped || mode != PlaybackMode.Online || seconds <= 0 || seconds == duration) return
    duration = seconds
    _state.update { it.copy(duration = seconds) }
  }

  /** Starts at a seek still unanswered, which it replaces. */
  private fun convert(context: Map<String, String> = emptyMap(), copy: Boolean = false) {
    val id = sessionId ?: return
    val at = shownPosition
    val mine = generation
    val stamp = ++sequence
    if (!copy) escalated = true
    seekJob?.cancel()
    seekSending?.cancel()
    pendingSeek = null
    trackJob?.cancel()
    // A move like a track change: a seek made meanwhile waits for it.
    trackJob = scope.launch {
      val descriptor = runCatching { api.escalatePlayback(id, at, playingTracks(), copy) }.getOrElse { error ->
        if (error is CancellationException) throw error
        if (stopped || mine != generation) return@launch
        when {
          isDead(error) -> onDeadSession(pendingSeek ?: at)
          copy && !escalated && answered(error) -> convert(context)
          else -> _state.update { it.copy(error = PlaybackError.Decoder, lastErrorDetails = context) }
        }
        return@launch
      }
      if (stopped || mine != generation || stamp != sequence) return@launch
      apply(descriptor, target = at)
    }
  }

  fun onNetworkError(details: Map<String, String> = emptyMap()) {
    val context = details + mapOf("source" to (sourceId ?: ""))
    AppLog.error("Player network error", context)
    // While a wake's restart waits for the network, the player can only be failing on the session
    // that is already gone; the waiting decides what the viewer sees.
    if (wakeStarting) return
    if (movingOnServer) {
      stranded = { onNetworkError(details) }
      return
    }
    _state.update { it.copy(error = PlaybackError.Network, lastErrorDetails = context) }
  }

  /**
   * The player lost its media while the session played: the server forgot it, as a restart does
   * (404/410), or could not be reached for a moment while it came back. The same source is started
   * once more at the place reached, riding out a short outage the way a wake does, before anything
   * is shown. A source the server no longer knows is refused at that start and looked up again.
   */
  fun onMediaLost(details: Map<String, String> = emptyMap()) {
    if (wakeStarting) return
    if (movingOnServer) {
      stranded = { onMediaLost(details) }
      return
    }
    if (stopped || sessionId == null || recovered || plan == null) {
      onNetworkError(details)
      return
    }
    AppLog.warn("Player lost its media, starting it again", details + mapOf("source" to (sourceId ?: "")))
    val from = restartPosition
    networkWaits = MEDIA_LOST_WAITS_MS
    wakeWaits = networkWaits.size
    wakeStarting = true
    retry()
    recovered = true
    recoveredFrom = from
  }

  /** A session the server has forgotten: restart once at [target], else give up. */
  private fun onDeadSession(target: Double = restartPosition) {
    restartAt = target
    if (recovered) {
      AppLog.error("Playback session lost")
      _state.update { it.copy(error = PlaybackError.Session) }
      return
    }
    retry()
    recovered = true
    recoveredFrom = target
  }

  /** Leaving the player: a final save, then the delete. Both are best-effort and never throw. */
  fun stop() {
    if (stopped) return
    stopped = true
    endWakeWait()
    AppLog.info("Session stop", mapOf("source" to (sourceId ?: "")))
    // A restart that never got its session keeps the place it aimed at: the player's clock still
    // runs on the old session's, so it no longer says where the play stood.
    // A seek still unanswered keeps its target the same way, so a wake goes on there.
    if (_state.value.started) restartAt = restartAt ?: shownSeekTarget
    // Superseding an in-flight start makes it delete its own session once it lands.
    generation++
    cancelLoops()
    soundOfferJob?.cancel()
    soundOfferJob = null
    soundOfferKey = null
    val id = sessionId
    val outgoingReported = reported
    val outgoingPosition = position
    reported = null
    val payload = if (hasPosition) SavePayload(key, position, duration, title, path, poster, addonKey, remote, stableKey, shuffle) else null
    sessionId = null
    _state.update { it.copy(sessionId = null) }
    if (outgoingReported != null) report(ReportEvent.Stop, outgoingReported, outgoingPosition, paused = !playing)
    if (payload != null || id != null) {
      scope.launch {
        if (payload != null) runCatching { save(payload, final = true) }
        if (id != null) runCatching { api.deletePlayback(id) }
      }
    }
  }

  /** The screen is gone: release the session and refuse any start or retry that answers late. */
  fun release() {
    released = true
    stop()
  }

  /** [final] marks the last report of a playback, which the server writes at once instead of
   *  deferring it with the periodic ones. */
  private fun saveNow(final: Boolean = false) {
    if (stopped || !hasPosition || sessionId == null) return
    val payload = SavePayload(key, position, duration, title, path, poster, addonKey, remote, stableKey, shuffle)
    scope.launch { runCatching { save(payload, final) } }
  }

  /** The remote identity of the current session, or the one an outgoing save carries. */
  private fun remoteApi(): RemoteLibraryApi =
    api as? RemoteLibraryApi
      ?: throw ApiError(ApiFailure.Generic)

  /**
   * A native remote play of a title the catalogue can name stores its position on the title's own
   * key, naming the version that wrote it. A version nothing can name keeps the local remote-state
   * endpoint, and everything else keeps the generic progress route it always had.
   */
  private suspend fun save(payload: SavePayload, final: Boolean = false) {
    val context = payload.remote
    if (!payload.shuffle && context != null && !VersionProgress.titleOwned(payload.key, context)) {
      remoteApi().patchRemoteItemState(
        context.libraryId,
        context.itemId,
        RemoteItemStatePatch(
          position = payload.position,
          duration = payload.duration,
          mediaSourceId = context.mediaSourceId,
          final = final.takeIf { it },
        ),
      )
      return
    }
    api.saveProgress(payload.key, payload.position, payload.duration, payload.title, payload.path, payload.poster, payload.addonKey, remote = context, stableKey = payload.stableKey, final = final, shuffle = payload.shuffle)
  }

  private fun startLoops() {
    val id = sessionId ?: return
    ticksSinceRemoteReport = 0
    pingJob = scope.launch {
      while (isActive) {
        delay(PING_INTERVAL_MS)
        try {
          api.pingPlayback(id, paused = !playing)
          _state.update { it.copy(lastPingAt = clock()) }
        } catch (error: Throwable) {
          if (isDead(error)) {
            if (generation == currentGenerationFor(id)) {
              if (!playing) {
                deadWhilePaused = true
                AppLog.info("Session released while paused")
              } else {
                onDeadSession()
              }
            }
            return@launch
          }
        }
      }
    }
    saveJob = scope.launch {
      while (isActive) {
        delay(SAVE_INTERVAL_MS)
        if (playing && hasPosition) runCatching { save(SavePayload(key, position, duration, title, path, poster, addonKey, remote, stableKey, shuffle)) }
      }
    }
    reportJob = scope.launch {
      while (isActive) {
        delay(REPORT_INTERVAL_MS)
        ticksSinceRemoteReport += 1
        if (!playing && ticksSinceRemoteReport < PAUSED_REPORT_TICKS) continue
        report(ReportEvent.Progress, reported, position, paused = !playing)
      }
    }
  }

  /** The ping loop's session id is only still ours when the generation has not moved on. */
  private fun currentGenerationFor(id: String): Int = if (sessionId == id) generation else -1

  private fun cancelLoops() {
    ticksSinceRemoteReport = 0
    pingJob?.cancel(); pingJob = null
    saveJob?.cancel(); saveJob = null
    reportJob?.cancel(); reportJob = null
    seekJob?.cancel(); seekJob = null
    seekSending?.cancel(); seekSending = null
    stranded = null
    trackJob?.cancel(); trackJob = null
    pendingSeek = null
    shownSeekTarget = null
  }

  private fun deleteSession(id: String) {
    scope.launch { runCatching { api.deletePlayback(id) } }
  }

  /** A report is best-effort: playback never waits for it and never learns that it failed. */
  private fun report(event: ReportEvent, play: ReportedPlay?, position: Double, paused: Boolean) {
    val current = play ?: return
    if (VersionProgress.writer(current.context) == null) return
    ticksSinceRemoteReport = 0
    scope.launch { sendReport(event, current, position, paused) }
  }

  private suspend fun sendReport(event: ReportEvent, play: ReportedPlay, position: Double, paused: Boolean) {
    val writer = VersionProgress.writer(play.context) ?: return
    reportLock.withLock {
      try {
        (api as? RemoteLibraryApi)?.reportRemotePlayback(
          writer.first,
          writer.second,
          RemotePlaybackReport(
            mediaSourceId = writer.third,
            position = round(position).toLong().coerceAtLeast(0L),
            paused = paused,
            event = event.wire,
            playId = play.playId,
          ),
        )
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (_: Throwable) {
      }
    }
  }

  private fun apply(
    descriptor: PlaybackDescriptorDto,
    target: Double,
    plan: StartPlan? = null,
    bumpRevision: Boolean = true,
    addon: AddonSubtitleDto? = null,
    keepAudio: Boolean = false,
    /** True only for a `/track` answer to a subtitle the viewer picked. */
    subtitleChange: Boolean = false,
  ) {
    // A seek made while a track was changed is still to be sent.
    shownSeekTarget = pendingSeek
    stranded = null
    sessionId = descriptor.id
    restartAt = null
    playlist = descriptor.playlist
    streamStart = descriptor.streamStart ?: descriptor.offset
    duration = descriptor.duration ?: duration
    mode = modeOf(descriptor.mode)
    val priorMode = _state.value.mode
    if (!_state.value.started || mode != priorMode) AppLog.info("Playback path", mapOf("mode" to mode.name))
    copyAudio = descriptor.copy?.audio ?: true
    copyVideo = descriptor.copy?.video ?: true
    quality = descriptor.quality
    limit = descriptor.limit
    audioTracks = descriptorTracks(descriptor.audioTracks)
    subtitleTracks = descriptorTracks(descriptor.subtitleTracks)
    // The server's descriptor never names an app-drawn addon, so a seek, a quality or audio change,
    // an escalate or a dead-session restart keeps the client's choice; only a subtitle answer or a
    // fresh session re-derives it.
    val carried = plan?.carrySubtitle
    val chosen = when {
      addon != null -> SubtitleChoice.Addon(addon.subtitleId)
      subtitleChange -> descriptor.subtitleTrack?.let { SubtitleChoice.Embedded(it) } ?: SubtitleChoice.Off
      // Only the app-drawn addon is the client's to keep: an embedded track is the server's, and
      // a restarted session's answer says which one the picture now carries.
      carried is SubtitleChoice.Addon -> carried
      plan != null -> descriptor.subtitleTrack?.let { SubtitleChoice.Embedded(it) } ?: SubtitleChoice.Off
      else -> _state.value.subtitle
    }
    lastPosition = target - streamStart
    // Subtitles offered while the start was under way are on the current plan, not on the copy
    // the start began with.
    val addons = plan?.let { started -> this.plan?.takeIf { it == started.copy(subtitles = it.subtitles) } ?: started }?.subtitles
      ?: _state.value.addonSubtitles
    val defaultAddon = if (mode != PlaybackMode.Online && !subtitleChange && addon == null && carried !is SubtitleChoice.Addon && carried != SubtitleChoice.Off && descriptor.subtitleTrack == null && descriptor.sidecarUrl == null) {
      plan?.let { defaultAddon(it, descriptor, addons) }
    } else null
    val shown = defaultAddon?.let { SubtitleChoice.Addon(it.subtitleId) } ?: chosen
    subtitle = shown
    // The file has not what the viewer was reading, so an addon that comes later may still bring it.
    if (plan?.trackChoice?.subtitle != null && shown == SubtitleChoice.Off) autoSubtitle = true
    val audioChoice = if (keepAudio) _state.value.audioTrackIndex else descriptor.audioTrack.coerceIn(0, maxOf(0, audioTracks.size - 1))
    val currentSourceId = sourceId
    val previousSidecar = _state.value.sidecarUrl
    if (descriptor.sidecarUrl != previousSidecar) {
      sidecarStart = target
      sidecarCoverage = Double.NEGATIVE_INFINITY
    }
    sidecarRequested = false
    hasPlayed = true
    endWakeWait()
    _state.update {
      it.copy(
        loading = false,
        started = true,
        handover = false,
        sessionId = descriptor.id,
        recovered = recovered,
        url = descriptor.url,
        licenseUrl = descriptor.licenseUrl,
        preferredAudio = plan?.let { started -> started.trackChoice?.audio ?: started.audioPreference } ?: it.preferredAudio,
        playlist = playlist,
        offset = descriptor.offset,
        streamStart = streamStart,
        duration = duration,
        mode = mode,
        copyAudio = copyAudio,
        copyVideo = copyVideo,
        quality = quality,
        limit = limit,
        escalatedByViewer = escalatedByViewer,
        audioTracks = audioTracks,
        audioTrackIndex = audioChoice,
        subtitleTracks = subtitleTracks,
        subtitle = shown,
        sidecarUrl = descriptor.sidecarUrl,
        sidecarRevision = it.sidecarRevision + if (descriptor.sidecarUrl != previousSidecar) 1 else 0,
        sidecarPending = false,
        addonSubtitles = addons,
        subtitleIds = descriptor.subtitleIds.ifEmpty { it.subtitleIds },
        videoCodec = descriptor.video,
        audioCodec = descriptor.audio,
        chapters = descriptor.chapters,
        playing = descriptor.playing,
        sourceId = currentSourceId,
        target = target,
        revision = if (bumpRevision) it.revision + 1 else it.revision,
        trackRevision = it.trackRevision + 1,
        error = null,
        lastErrorDetails = emptyMap(),
      )
    }
    refreshSoundOffer()
  }

  fun onSidecarCoverage(coverage: Double, complete: Boolean) {
    sidecarCoverage = if (complete) Double.POSITIVE_INFINITY else coverage
  }

  fun onSidecarRevision(url: String) {
    if (stopped || sessionId == null || url == _state.value.sidecarUrl) return
    val id = sessionId ?: return
    if (_state.value.sidecarPending) {
      seekJob?.cancel()
      sidecarResponseSequence += 1
    }
    applySidecar(id, position, url)
  }

  private fun markSidecarPending() {
    sidecarRequested = true
    if (!_state.value.sidecarPending) _state.update { it.copy(sidecarPending = true) }
  }

  private suspend fun sidecarAnswer(
    id: String,
    target: Double,
    seekId: Long,
    mine: Int,
    stamp: Long,
    token: Long?,
  ): SidecarSeekDto? {
    var attempt = 0
    while (true) {
      if (stopped || mine != generation || stamp != sidecarResponseSequence || (token != null && token != shownSeekToken)) return null
      try {
        return api.seekSidecar(id, target, seekId)
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (error: Throwable) {
        // A refusal (the session is gone, a server without this route) does not get better by
        // asking again: the caller lets go of the pending state and the old track plays on.
        // Too many requests and a timeout are temporary.
        val status = (error as? ApiError)?.status
        if (status != null && status in 400..499 && status != 408 && status != 429) {
          sidecarRequested = false
          return null
        }
        val wait = SIDECAR_SEEK_RETRY_MS[minOf(attempt, SIDECAR_SEEK_RETRY_MS.lastIndex)]
        attempt += 1
        delay(wait)
      }
    }
  }

  private fun sidecarNeedsMove(target: Double): Boolean {
    val snapshot = _state.value
    if (snapshot.sidecarUrl == null || snapshot.subtitle !is SubtitleChoice.Embedded) return false
    return target < sidecarStart || target > sidecarCoverage
  }

  private fun applySidecar(id: String, target: Double, url: String?) {
    if (stopped || id != sessionId) return
    val previous = _state.value.sidecarUrl
    val changed = url != previous
    sidecarRequested = false
    if (changed) {
      sidecarStart = if (url == null) Double.NEGATIVE_INFINITY else target
      sidecarCoverage = Double.NEGATIVE_INFINITY
    }
    _state.update {
      it.copy(
        sidecarUrl = url,
        sidecarPending = false,
        sidecarRevision = it.sidecarRevision + if (changed) 1 else 0,
      )
    }
  }

  /** Whether a start of [plan] puts an addon subtitle into a gap the file leaves (see [defaultAddon]). */
  private fun fillsAddonSubtitle(plan: StartPlan): Boolean =
    plan.trackChoice?.subtitleOff != true && (plan.trackChoice?.subtitle ?: plan.subtitlePreference) != null

  /** The addon fills only a gap the file left, by the viewer's own choice when the session carries
   *  one and by the account's language otherwise, the way the web does. */
  private fun defaultAddon(plan: StartPlan, descriptor: PlaybackDescriptorDto, addons: List<AddonSubtitleDto>): AddonSubtitleDto? {
    val heard = audioTracks.getOrNull(descriptor.audioTrack.coerceIn(0, maxOf(0, audioTracks.size - 1)))
    if (heard?.said == true && (plan.trackChoice?.subtitle == null || plan.trackChoice.subtitleForced == true)) return null
    return addonFor(plan, heard?.language, addons)
  }

  private fun soundKey(index: Int): String? =
    (stableKey?.takeIf { it.isNotBlank() } ?: sourceId?.takeIf { it.isNotBlank() } ?: key.takeIf { it.isNotBlank() })
      ?.let { "$it:$index" }

  /** Neither chosen here nor brought from the start before. */
  private val subtitleUndecided: Boolean get() = autoSubtitle && plan?.trackChoice?.subtitle == null

  private fun refreshSoundOffer() {
    val snapshot = _state.value
    val current = soundKey(snapshot.audioTrackIndex)
    val eligible = !stopped && !released && snapshot.started && snapshot.error == null &&
      sessionId?.isNotBlank() == true && mode != PlaybackMode.Online && snapshot.audioTrack?.unnamed == true &&
      snapshot.audioTrack?.said != true && subtitleUndecided && snapshot.subtitle != SubtitleChoice.Off && current != null
    if (!eligible) {
      if (snapshot.soundOfferReady) _state.update { it.copy(soundOfferReady = false) }
      return
    }
    if (soundOfferKey == current) {
      if (!snapshot.soundOfferReady) _state.update { it.copy(soundOfferReady = true) }
      return
    }
    if (current in soundOffersSeen) {
      if (snapshot.soundOfferReady) _state.update { it.copy(soundOfferReady = false) }
      return
    }
    soundOfferKey?.let(soundOffersSeen::add)
    soundOfferJob?.cancel()
    soundOfferKey = current
    _state.update { it.copy(soundOfferReady = true) }
    soundOfferJob = scope.launch {
      delay(SOUND_OFFER_MS)
      current?.let(soundOffersSeen::add)
      if (soundOfferKey == current) {
        soundOfferKey = null
        if (!stopped && !released) _state.update { it.copy(soundOfferReady = false) }
      }
    }
  }

  private fun automaticSubtitleChoice(audioTrackIndex: Int): SubtitleChoice? {
    val start = plan ?: return null
    val preferred = start.subtitlePreference ?: return null
    val embedded = pickOnlineTracks(
      audio = audioTracks,
      active = audioTrackIndex,
      subtitles = subtitleTracks,
      preferredAudio = null,
      understood = null,
      subtitleOff = false,
      preferredSubtitle = preferred,
      secondSubtitle = start.secondSubtitlePreference,
      addonLanguages = _state.value.addonSubtitles.mapNotNull { it.lang },
    ).subtitle
    if (embedded != null) return SubtitleChoice.Embedded(embedded)
    if (audioTracks.getOrNull(audioTrackIndex)?.said == true) return SubtitleChoice.Off
    return Languages.pickAddonSubtitle(
      _state.value.addonSubtitles,
      preferred,
      null,
      null,
      start.secondSubtitlePreference,
    )?.let { SubtitleChoice.Addon(it.subtitleId) } ?: SubtitleChoice.Off
  }

  private fun addonFor(plan: StartPlan, spoken: String?, addons: List<AddonSubtitleDto>): AddonSubtitleDto? {
    val choice = plan.trackChoice
    // The viewer turned subtitles off, so nothing may turn one back on behind their back.
    if (choice?.subtitleOff == true) return null
    val preferred = choice?.subtitle ?: plan.subtitlePreference ?: return null
    // A viewer who was reading this subtitle keeps it whatever the sound is; "the audio is already
    // in a language they know" is the account's own rule, and it governs only an automatic pick.
    // Neither does it hold for one who had only the forced lines: that sound is one they follow.
    val understood = if (choice == null) plan.audioPreference else understoodBy(choice, plan)
    return Languages.pickAddonSubtitle(addons, preferred, spoken, understood, plan.secondSubtitlePreference)
  }

  private fun understoodBy(choice: TrackPreferences, plan: StartPlan): String? =
    if (choice.subtitleForced == true) choice.audio ?: plan.audioPreference else null

  private fun modeOf(value: String): PlaybackMode = when (value) {
    "remux" -> PlaybackMode.Remux
    "transcode" -> PlaybackMode.Transcode
    ONLINE_KIND -> PlaybackMode.Online
    else -> PlaybackMode.Direct
  }

  private fun isDead(error: Throwable): Boolean = (error as? ApiError)?.failure == ApiFailure.NotFound

  /** A start names nothing but its source, so a 404 is the id the server forgot altogether, as it
   *  does when it restarts: the row has to be looked up again exactly like an expired one. */
  private fun startErrorOf(error: Throwable): PlaybackError =
    (error as? ApiError)?.messageKey?.takeIf { it.startsWith(PlaybackError.ONLINE_KEYS) }?.let(PlaybackError::Online)
      ?: if ((error as? ApiError)?.status == 404) PlaybackError.Expired else errorOf(error)

  /** The server itself refused: waiting for it to come back would only ask the same again. */
  private fun answered(error: Throwable): Boolean =
    (error as? ApiError)?.status?.let { it != 429 && it !in 502..504 } ?: false

  private fun errorOf(error: Throwable): PlaybackError {
    val failure = (error as? ApiError)?.failure
    if ((error as? ApiError)?.status == 410) return PlaybackError.Expired
    return when (failure) {
      ApiFailure.SessionExpired, ApiFailure.Forbidden -> PlaybackError.Session
      else -> PlaybackError.Network
    }
  }

  private data class SavePayload(
    val key: String,
    val position: Double,
    val duration: Double,
    val title: String,
    val path: String?,
    val poster: String?,
    val addonKey: String?,
    /** Null for the generic progress route; set to store on the local remote-state endpoint. */
    val remote: RemoteItemContext?,
    /** The stable handle of the row the position was played from. */
    val stableKey: String?,
    val shuffle: Boolean,
  )

  companion object {
    const val PING_INTERVAL_MS = 30_000L
    const val SAVE_INTERVAL_MS = 10_000L
    const val REPORT_INTERVAL_MS = 10_000L
    /** Two 10 s ticks leave room for one lost paused report before the 60 s idle expiry. */
    const val PAUSED_REPORT_TICKS = 2
    const val SEEK_DEBOUNCE_MS = 600L
    private val SIDECAR_SEEK_RETRY_MS = longArrayOf(1_000L, 2_000L, 4_000L, 8_000L, 15_000L)
    /** The server refuses a start with more than a hundred subtitle ids. */
    const val MAX_SUBTITLE_IDS = 100
  }
}

/** Whether a subtitle change needs the server: whenever the old or the new source is one the
 *  server reads itself. A direct-to-direct switch never leaves the player. */
fun subtitleNeedsServer(currentServer: Boolean, next: SubtitleRoute): Boolean =
  currentServer || next == SubtitleRoute.EmbeddedServer

/** The same change, carrying the position the viewer actually asked for. */
private fun TrackChange.withTime(time: Double): TrackChange = when (this) {
  is TrackChange.Audio -> copy(time = time)
  is TrackChange.Subtitle -> copy(time = time)
  is TrackChange.Quality -> copy(time = time)
}

/** The Quality panel's rows, re-derived from the answered descriptor. */
enum class QualityChoice { Original, P1080, P720, P480, Force }

/**
 * Which row the Quality panel ticks. A chosen height wins; otherwise only the viewer's own
 * escalate is the forced conversion. A transcode the server chose for another reason -- a burned
 * in subtitle, an audio track it cannot copy -- is still the server's own choice (Original).
 */
fun qualityChoice(quality: Int?, escalatedByViewer: Boolean): QualityChoice = when {
  quality == 1080 -> QualityChoice.P1080
  quality == 720 -> QualityChoice.P720
  quality == 480 -> QualityChoice.P480
  escalatedByViewer -> QualityChoice.Force
  else -> QualityChoice.Original
}
