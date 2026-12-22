package cz.stremiooffline.tv.live

import cz.stremiooffline.tv.data.ApiError
import cz.stremiooffline.tv.data.LiveAction
import cz.stremiooffline.tv.data.LiveApi
import cz.stremiooffline.tv.data.LiveEvent
import cz.stremiooffline.tv.data.LiveResult
import cz.stremiooffline.tv.data.LiveSourceDto
import cz.stremiooffline.tv.data.LiveStateDto
import cz.stremiooffline.tv.data.LiveTitle
import cz.stremiooffline.tv.data.LiveTrackDto
import cz.stremiooffline.tv.diagnostics.AppLog
import cz.stremiooffline.tv.party.PartyRoom
import cz.stremiooffline.tv.playback.TrackPreferences
import cz.stremiooffline.tv.ui.detail.PlayTarget
import java.util.UUID
import kotlin.math.abs
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

enum class LivePhase(val wire: String) {
  Opening("opening"), Choosing("choosing"), Playing("playing"), Paused("paused"),
  Buffering("buffering"), Ended("ended"), Failed("failed"),
}

/** What a player on screen shows at one moment. [key] tells one title or episode from the next. */
data class LivePlayerSnapshot(
  val key: String,
  val title: String,
  val poster: String?,
  val phase: LivePhase,
  val position: Double,
  val duration: Double,
  val speed: Double,
  val next: String?,
  val audio: List<LiveTrackDto>,
  val audioTrack: String?,
  val subtitles: List<LiveTrackDto>,
  val subtitleTrack: String?,
  val moving: Boolean = false,
  val sources: List<LiveSourceDto> = emptyList(),
  val source: String? = null,
)

/** Whether [target] plays [title]; [of] is the title whose detail started it. */
internal fun plays(target: PlayTarget, of: String?, title: LiveTitle): Boolean = when (title) {
  is LiveTitle.File -> target.path == title.path
  is LiveTitle.Remote -> target.remoteItem?.let { it.libraryId == title.libraryId && it.itemId == title.itemId } == true
  is LiveTitle.Title -> target.playedFor.let { video ->
    when {
      video == null -> false
      title.season == null || title.episode == null -> video == title.id
      video.startsWith("${title.id}:") -> video == "${title.id}:${title.season}:${title.episode}"
      // An addon may name its episodes in its own way; the number is all there is to go by.
      else -> of == title.id && video.endsWith(":${title.episode}")
    }
  }
}

/** The player on screen, as the live channel sees it. */
interface LivePlayerPort {
  fun snapshot(): LivePlayerSnapshot

  /** False when the player cannot do it now, such as Next after the last episode. */
  fun run(action: LiveAction): Boolean
}

/** The screens around the player: they open a sent title and take one away again. */
interface LiveScreens {
  suspend fun open(request: LiveEvent.Play, party: Boolean = false)

  /** [unopened]: no player is up, so one already asked for must not come up either. A player that
   *  is up leaves by its own exit. */
  fun cancel(unopened: Boolean)
}

/**
 * The television's end of the live channel. Holds the connection, answers the phone and reports
 * what plays. Everything runs on the one thread of [scope], the player's own.
 */
class LiveReceiver(
  private val api: LiveApi,
  private val scope: CoroutineScope,
  /** Watching together; null where nothing holds a party. */
  val party: PartyRoom? = null,
  private val newId: () -> String = { UUID.randomUUID().toString() },
  private val now: () -> Long = { System.nanoTime() / 1_000_000 },
) {
  /** A title a phone sent that no player has taken up yet. */
  private class Sent(
    val playId: String,
    val request: LiveEvent.Play,
    /** Where to start, asked when the player is about to: a party plays on meanwhile. */
    val at: () -> Double? = { request.position },
    /** Whether a player started with it; said once. */
    val outcome: ((Boolean) -> Unit)? = null,
  ) {
    var phase = LivePhase.Opening
    /** The play that is on its way to a player is this one. */
    var dressed = false
    var taken = false
    /** Nothing starts by itself any more: the viewer decides, or it cannot play at all. */
    var settled = false
    var title = ""
    var poster: String? = null
  }

  var screens: LiveScreens? = null

  private var sent: Sent? = null
    set(next) {
      val before = field
      field = next
      if (before != null && before !== next) before.outcome?.invoke(before.taken)
    }
  private var opening: Job? = null
  private var player: LivePlayerPort? = null
  private var playId = ""
  private var playKey: String? = null
  private var lastCommand: String? = null

  /** The commands already run, so one delivered twice is answered and not run again. */
  private val answered = object : LinkedHashMap<String, LiveResult>() {
    override fun removeEldestEntry(eldest: Map.Entry<String, LiveResult>) = size > REMEMBERED_COMMANDS
  }

  private var watched = false
  private var reported: LiveStateDto? = null
  /** Null until this connection has said anything; the server lists the television only then. */
  private var reportedAt: Long? = null
  private val changes = Channel<Unit>(Channel.CONFLATED)
  private val sending = Mutex()
  /** The report on its way. An answer the server waits for takes its place. */
  private var reporting: Job? = null
  /** A report given up on its way may still arrive, and after the answer: one more follows it. */
  private var overtaken = false

  /** Keeps the channel open until it is cancelled, or until the server says it is not for this
   *  television: an older server without the channel, a restricted one, an ended session. */
  suspend fun run() {
    var attempt = 0
    while (true) {
      var openedAt: Long? = null
      try {
        coroutineScope {
          var reports: Job? = null
          api.liveEvents().collect { event ->
            if (event is LiveEvent.Hello) {
              openedAt = now()
              reportedAt = null
              watched = false
              reports?.cancel()
              reports = launch { report() }
              AppLog.info("Live channel open")
            } else {
              handle(event)
            }
          }
          reports?.cancel()
        }
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (error: ApiError) {
        if (error.status in REFUSALS) {
          AppLog.info("Live channel refused", mapOf("status" to error.status.toString()))
          return
        }
      }
      if (openedAt?.let { now() - it >= STEADY_MS } == true) attempt = 0
      delay((RECONNECT_MS[attempt.coerceAtMost(RECONNECT_MS.lastIndex)] * (0.8 + Math.random() * 0.4)).toLong())
      attempt++
    }
  }

  fun attach(port: LivePlayerPort) {
    player = port
    playKey = null
    // Anything else that starts meanwhile is the viewer's own.
    val taken = sent?.takeIf(Sent::dressed)
    if (taken != null) {
      taken.taken = true
      sent = null
      playId = taken.playId
      playKey = port.snapshot().key
    } else {
      opening?.cancel()
      sent = null
    }
    touch()
  }

  fun detach(port: LivePlayerPort) {
    if (player !== port) return
    player = null
    playKey = null
    touch()
  }

  /** Something the phone draws may have changed. */
  fun touch() {
    changes.trySend(Unit)
  }

  /** The name of the sent title, as soon as the television knows it. */
  fun describe(title: String, poster: String? = null) {
    val waiting = sent ?: return
    waiting.title = title
    waiting.poster = poster
    touch()
  }

  /** The sent title is open but does not start by itself: the viewer has to choose a source, or
   *  there is none [possible]. Not [settled]: it only takes long, and may start yet. */
  fun choosing(possible: Boolean = true, settled: Boolean = true) {
    val waiting = sent?.takeIf { !it.settled } ?: return
    waiting.settled = settled
    waiting.phase = if (possible) LivePhase.Choosing else LivePhase.Failed
    touch()
  }

  /** Nothing opened. The phone is told so for a while, because no screen here shows it. */
  suspend fun failed() {
    val waiting = sent ?: return
    waiting.settled = true
    waiting.phase = LivePhase.Failed
    touch()
    delay(FAILED_SHOWN_MS)
    if (sent === waiting) left()
  }

  /** The app left the screen ([stopped]) or the phone may not play here any more: a title still
   *  opening must not start later. A party keeps this device and opens its title on the way back. */
  fun away(stopped: Boolean = true) {
    val waiting = sent ?: return
    if (waiting.settled) return
    if (waiting.outcome != null) {
      if (!stopped) return
      party?.interrupted()
    }
    drop()
  }

  private fun drop() {
    opening?.cancel()
    sent = null
    screens?.cancel(unopened = player == null)
  }

  /** The sent title is off the screen without having played. */
  fun left() {
    if (sent == null) return
    sent = null
    touch()
  }

  /** Gives the play of a sent title the place and the tracks the phone was at. [of] is the title
   *  whose detail starts it. */
  fun dress(target: PlayTarget, of: String? = null): PlayTarget {
    val request = sent?.request ?: return target
    if (!plays(target, of, request.title)) {
      // The viewer went on to something else here: neither its place nor its id is the phone's.
      opening?.cancel()
      left()
      return target
    }
    sent?.dressed = true
    val subtitle = request.subtitle
    return target.copy(
      startAt = sent?.at?.invoke(),
      trackChoice = if (request.audio == null && subtitle == null) {
        null
      } else {
        TrackPreferences(request.audio, subtitle?.language, subtitleOff = subtitle != null && subtitle.language == null)
      },
    )
  }

  fun state(): LiveStateDto? {
    sent?.let { return LiveStateDto(it.playId, it.phase.wire, it.title.take(300), poster(it.poster)) }
    val shown = player?.snapshot() ?: return null
    if (shown.key != playKey) {
      playKey = shown.key
      playId = newId()
      lastCommand = null
    }
    return LiveStateDto(
      playId = playId,
      phase = shown.phase.wire,
      title = shown.title.take(300),
      poster = poster(shown.poster),
      position = seconds(shown.position),
      duration = seconds(shown.duration),
      moving = shown.moving,
      speed = shown.speed.coerceIn(0.1, 8.0),
      next = shown.next?.take(300)?.takeIf(String::isNotEmpty),
      audio = tracks(shown.audio),
      audioTrack = shown.audioTrack,
      subtitles = tracks(shown.subtitles),
      subtitleTrack = shown.subtitleTrack,
      sources = shown.sources.take(100)
        .filter { it.id.length in 1..200 && it.label.isNotEmpty() }
        .map { it.copy(label = it.label.take(200), detail = it.detail?.take(300)?.takeIf(String::isNotEmpty)) },
      source = shown.source,
      lastCommand = lastCommand,
    )
  }

  private fun handle(event: LiveEvent) {
    when (event) {
      LiveEvent.Hello -> Unit
      is LiveEvent.Watched -> {
        watched = event.on
        touch()
      }
      is LiveEvent.Probe -> reply(event.id, LiveResult.Here)
      is LiveEvent.Play -> once(event.id) { play(event) }
      is LiveEvent.Command -> once(event.id) { command(event) }
      is LiveEvent.Join -> once(event.id) { join(event) }
    }
  }

  private fun once(id: String, action: () -> LiveResult) {
    reply(id, answered[id] ?: action().also { answered[id] = it })
  }

  private fun play(request: LiveEvent.Play): LiveResult {
    val open = screens ?: return LiveResult.Refused
    if (player != null && !request.replace) return LiveResult.Busy
    AppLog.info("Play from a phone", mapOf("kind" to kindOf(request.title)))
    take(Sent(newId(), request), open)
    return LiveResult.Accepted
  }

  private fun join(request: LiveEvent.Join): LiveResult {
    val room = party ?: return LiveResult.Refused
    if (player != null && !request.replace) return LiveResult.Busy
    room.join(request.nonce)
    return LiveResult.Accepted
  }

  /** Opens the title of a party the way a sent one opens. */
  fun openForParty(title: LiveTitle, source: String?, at: () -> Double, outcome: (Boolean) -> Unit) {
    val open = screens ?: return outcome(false)
    AppLog.info("Play in a party", mapOf("kind" to kindOf(title)))
    take(Sent(newId(), LiveEvent.Play(id = "", title = title, source = source, replace = true), at, outcome), open)
  }

  private fun take(waiting: Sent, open: LiveScreens) {
    val request = waiting.request
    sent = waiting
    lastCommand = null
    // Its own exit saves the position and closes the session before anything new opens.
    player?.run(LiveAction.Stop)
    opening?.cancel()
    opening = scope.launch {
      try {
        open.open(request, party = waiting.outcome != null)
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (error: Exception) {
        AppLog.warn("Sent title failed to open", mapOf("type" to error.javaClass.name))
        if (sent === waiting) failed()
      }
    }
  }

  private fun kindOf(title: LiveTitle) = when (title) {
    is LiveTitle.Title -> title.type
    is LiveTitle.File -> "file"
    is LiveTitle.Remote -> "remote"
  }

  private fun command(command: LiveEvent.Command): LiveResult {
    if (state()?.playId != command.playId) return LiveResult.Refused
    if (sent != null) {
      if (command.action != LiveAction.Stop) return LiveResult.Refused
      drop()
      return LiveResult.Accepted
    }
    if (player?.run(command.action) != true) return LiveResult.Refused
    lastCommand = command.id
    return LiveResult.Accepted
  }

  private fun reply(id: String, result: LiveResult) {
    reporting?.cancel()
    scope.launch {
      send { api.liveReply(id, result, it) }
    }
  }

  /** One message at a time, each with the state of the moment it leaves, so an older report can
   *  never arrive after a newer answer. */
  private suspend fun send(call: suspend (LiveStateDto?) -> Unit): Boolean = sending.withLock {
    val state = state()
    try {
      call(state)
      reported = state
      reportedAt = now()
      true
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (_: ApiError) {
      false
    }
  }

  private suspend fun report() = coroutineScope {
    launch {
      while (true) {
        delay(TICK_MS)
        touch()
      }
    }
    touch()
    for (change in changes) {
      if (!due()) continue
      var arrived = false
      val call = launch { arrived = send { api.liveReport(it) } }
      reporting = call
      call.join()
      if (call.isCancelled) {
        overtaken = true
        continue
      }
      overtaken = false
      if (!arrived) {
        reportedAt = null
        delay(REPORT_RETRY_MS)
      } else {
        delay(REPORT_GAP_MS)
      }
    }
  }

  private fun due(): Boolean {
    val at = reportedAt ?: return true
    if (overtaken) return true
    val last = reported
    val state = state()
    if (state == null || last == null) return state != last
    if (state.copy(position = 0.0) != last.copy(position = 0.0)) return true
    val elapsed = now() - at
    if (watched && elapsed >= REPORT_EVERY_MS) return true
    val running = last.phase == LivePhase.Playing.wire
    val expected = last.position + if (running) elapsed / 1000.0 * last.speed else 0.0
    return abs(state.position - expected) > POSITION_SLACK_SECONDS
  }

  // Only what the server accepts: one field it refused would lose the whole report.
  private fun poster(value: String?): String? = value?.takeIf { it.length <= 2048 && POSTER.containsMatchIn(it) }

  private fun seconds(value: Double): Double = if (value.isFinite()) value.coerceIn(0.0, MAX_SECONDS) else 0.0

  private fun tracks(tracks: List<LiveTrackDto>): List<LiveTrackDto> = tracks.take(100)
    .filter { it.id.length in 1..200 && it.label.isNotEmpty() }
    .map { it.copy(label = it.label.take(200)) }

  internal companion object {
    const val REMEMBERED_COMMANDS = 32
    const val TICK_MS = 1_000L
    const val REPORT_GAP_MS = 250L
    const val REPORT_RETRY_MS = 5_000L
    const val REPORT_EVERY_MS = 10_000L
    const val FAILED_SHOWN_MS = 20_000L
    const val STEADY_MS = 5_000L
    const val POSITION_SLACK_SECONDS = 1.5
    const val MAX_SECONDS = 48 * 3600.0
    val RECONNECT_MS = longArrayOf(1_000, 2_000, 5_000, 10_000, 30_000)
    val REFUSALS = setOf(401, 403, 404)
    val POSTER = Regex("^(/(?!/)|https?://)", RegexOption.IGNORE_CASE)
  }
}
