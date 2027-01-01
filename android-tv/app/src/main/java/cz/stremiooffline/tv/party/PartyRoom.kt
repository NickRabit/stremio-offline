package cz.stremiooffline.tv.party

import android.os.SystemClock
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import cz.stremiooffline.tv.data.ApiError
import cz.stremiooffline.tv.data.LiveTitle
import cz.stremiooffline.tv.data.PartyApi
import cz.stremiooffline.tv.data.PartyCodeDto
import cz.stremiooffline.tv.data.PartyCommand
import cz.stremiooffline.tv.data.PartyDto
import cz.stremiooffline.tv.data.PartyEvent
import cz.stremiooffline.tv.data.PartyStatus
import cz.stremiooffline.tv.data.PartyTimelineDto
import cz.stremiooffline.tv.diagnostics.AppLog
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.yield

/** Something worth a line on the screen for a few seconds. */
sealed interface PartyNotice {
  /** Somebody did something that changed what everybody sees. */
  data class Deed(val by: String, val deed: String, val position: Double, val title: String) : PartyNotice
  data class Failed(val error: ApiError) : PartyNotice
  data object Ended : PartyNotice
  data object NoAccess : PartyNotice
  /** Only the host may do what the viewer has just tried. */
  data object HostControls : PartyNotice
}

/** The rest of the app, for a party that needs a title opened. */
fun interface PartyStage {
  /** Opens a title whatever is on screen now. [at] is asked once the player is about to start, and
   *  [outcome] says whether one has started with it. */
  fun open(title: LiveTitle, source: String?, at: () -> Double, outcome: (Boolean) -> Unit)
}

/** The player that follows the party. */
interface PartyFollower {
  /** Goes on to [title] by itself, as the next episode of what it plays. False when it cannot. */
  fun advance(title: LiveTitle): Boolean
}

/**
 * The television's place in a party: joining and starting one, the connection to it and the title
 * it plays. Everything runs on the one thread of [scope], the player's own.
 */
@Stable
class PartyRoom(
  private val api: PartyApi,
  private val scope: CoroutineScope,
  /** This account may start a party; a child only joins one. */
  private val mayStart: Boolean,
  private val local: () -> Long = SystemClock::elapsedRealtime,
) {
  var stage: PartyStage? = null

  var view by mutableStateOf<PartyDto?>(null)
    private set
  var connected by mutableStateOf(false)
    private set
  var notice by mutableStateOf<PartyNotice?>(null)
    private set
  var code by mutableStateOf<PartyCode?>(null)
    private set
  /** The player on screen is the one that follows. */
  var seated by mutableStateOf(false)
    private set
  /** The follower is on its way to the party's new title, so what it plays is not the party's. */
  var advancing by mutableStateOf(false)
    private set
  private var known by mutableStateOf(false)

  val available: Boolean get() = mayStart && known

  class PartyCode(val value: String, val until: Long)

  private val current = MutableStateFlow<String?>(null)
  private val clock = ServerClock(api::liveClock, local)
  private var follower: PartyFollower? = null
  /** The title the player was opened for, or is about to be. */
  private var opened: LiveTitle? = null
  private var opening = false
  private val joining = Mutex()
  private var attempts = 0
  private var first: CompletableDeferred<Unit>? = null
  private var actedAt = Long.MIN_VALUE / 2
  private var noticing: Job? = null
  private var overdue: Job? = null

  fun now(): Long = clock.now()

  /** Holds the connection while the app is on screen. */
  suspend fun run(): Unit = coroutineScope {
    if (!known) launch {
      known = try {
        api.partiesKnown()
        true
      } catch (_: ApiError) {
        false
      }
    }
    try {
      current.collectLatest { id -> if (id != null) follow(id) }
    } finally {
      connected = false
    }
  }

  private suspend fun follow(id: String): Unit = coroutineScope {
    launch {
      clock.measure(FIRST_MEASURES)
      while (true) {
        delay(CLOCK_MS)
        clock.measure(LATER_MEASURES)
      }
    }
    var attempt = 0
    while (true) {
      var openedAt: Long? = null
      try {
        api.partyEvents(id).collect { event ->
          if (openedAt == null) openedAt = local()
          when (event) {
            is PartyEvent.View -> arrived(event.party)
            is PartyEvent.End -> ended(event.reason)
          }
        }
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (error: ApiError) {
        if (error.status in REFUSALS) {
          ended("ended")
          return@coroutineScope
        }
      }
      connected = false
      if (openedAt?.let { local() - it >= STEADY_MS } == true) attempt = 0
      delay((RECONNECT_MS[attempt.coerceAtMost(RECONNECT_MS.lastIndex)] * (0.8 + Math.random() * 0.4)).toLong())
      attempt++
    }
  }

  private fun arrived(next: PartyDto) {
    if (next.id != current.value) return
    val before = view
    if (before == null) clock.assume(next.now)
    val last = next.last
    val mine = last?.by == next.members.find { it.you }?.name && local() - actedAt < OWN_MS
    if (before != null && last != null && last.seq != before.last?.seq && !mine) {
      say(PartyNotice.Deed(last.by, last.deed, next.timeline.position, next.own.label))
    }
    connected = true
    view = next
    val title = next.own.title.title() ?: return
    first?.let {
      first = null
      opened = title
      it.complete(Unit)
      return
    }
    if (title != opened) turnTo(title, next.source)
  }

  /** The party plays something else than this device does. */
  private fun turnTo(title: LiveTitle, source: String?) {
    val from = opened
    opened = title
    if (from != null && seated && !advancing && follower?.advance(title) == true) {
      advancing = true
      overdue = scope.launch {
        delay(ADVANCE_MS)
        open(title, source)
      }
      return
    }
    open(title, source)
  }

  private fun open(title: LiveTitle, source: String?) {
    overdue?.cancel()
    overdue = null
    advancing = false
    opening = true
    val attempt = ++attempts
    val stage = stage ?: return leave()
    stage.open(title, source, ::startAt) { started ->
      if (attempt != attempts || !opening) return@open
      opening = false
      if (started) {
        overdue?.cancel()
        seated = true
        api.reportForParty(current.value)
      } else {
        leave()
      }
    }
  }

  /** Where a player that is about to open the title should start. */
  private fun startAt(): Double {
    val now = view ?: return 0.0
    return partyPosition(now.timeline, now()) + if (now.timeline.playing && !now.alone) LATE_S else 0.0
  }

  /** The follower plays [title] now; the one it advanced to is not always the right one. */
  fun turned(title: (LiveTitle) -> Boolean) {
    if (!advancing) return
    val wanted = opened ?: return
    if (title(wanted)) {
      overdue?.cancel()
      overdue = null
      advancing = false
    } else {
      open(wanted, view?.source)
    }
  }

  fun attach(player: PartyFollower) {
    follower = player
  }

  /** The player is off the screen. Unless the party itself took it away, this device leaves. */
  fun detach(player: PartyFollower) {
    if (follower !== player) return
    follower = null
    val wanted = opened
    if (seated && advancing && wanted != null) {
      seated = false
      open(wanted, view?.source)
      return
    }
    val was = seated
    seated = false
    if (was && !opening && current.value != null) leave()
  }

  /** The app left the screen while a title was opening. It opens again with the next view. */
  fun interrupted() {
    if (!opening) return
    attempts++
    opening = false
    seated = false
    opened = null
  }

  /** Takes the place a phone was given. */
  fun join(nonce: String) {
    scope.launch {
      try {
        // One after another, so that the last one asked for is the last one the server hears of.
        joining.withLock {
          val id = api.joinParty(nonce)
          AppLog.info("Joined a party")
          val here = view?.takeIf { it.id == id && connected }
          if (here == null) {
            enter(id)
          } else if (!seated && !opening) {
            here.own.title.title()?.let { title ->
              opened = title
              open(title, here.source)
            }
          }
        }
      } catch (error: ApiError) {
        say(PartyNotice.Failed(error))
      }
    }
  }

  /** Starts a party with what the player shows, paused at [position]. The first of [titles] that
   *  the server can name for others is taken. True once the time line is here. */
  suspend fun start(titles: List<LiveTitle>, source: String?, position: Double): Boolean {
    var failure: ApiError? = null
    for (title in titles) {
      val made = try {
        api.startParty(title, source, position)
      } catch (error: ApiError) {
        failure = error
        if (error.messageKey == "err.partyTitle") continue
        break
      }
      val here = CompletableDeferred<Unit>()
      actedAt = local()
      // Set first, so the first view finds the player that shows it already there.
      opened = title
      seated = true
      first = here
      enter(made.id, keep = true)
      api.reportForParty(made.id)
      code = PartyCode(made.code, local() + made.expiresIn * 1000L)
      return withTimeoutOrNull(FIRST_MS) { here.await() } != null
    }
    failure?.let { say(PartyNotice.Failed(it)) }
    return false
  }

  private fun enter(id: String, keep: Boolean = false) {
    if (!keep) forget()
    view = null
    code = null
    current.value = id
  }

  suspend fun renewCode() {
    val id = current.value ?: return
    try {
      val made = api.partyCode(id)
      if (current.value == id) code = PartyCode(made.code, local() + made.expiresIn * 1000L)
    } catch (error: ApiError) {
      say(PartyNotice.Failed(error))
    }
  }

  /** How long the invitation is still valid, in seconds. */
  fun codeLeft(): Int = code?.let { ((it.until - local()) / 1000).toInt().coerceAtLeast(0) } ?: 0

  /** False when the server refused; the time line then stays what it was. */
  suspend fun send(command: PartyCommand): Boolean {
    val id = current.value ?: return false
    actedAt = local()
    return try {
      api.commandParty(id, command)
      true
    } catch (error: ApiError) {
      // Somebody was faster; the time line that came with their change is what counts.
      if (error.status != 409) say(PartyNotice.Failed(error))
      false
    }
  }

  fun hostOnly(on: Boolean) {
    val id = current.value ?: return
    actedAt = local()
    scope.launch {
      try {
        api.controlParty(id, on)
      } catch (error: ApiError) {
        say(PartyNotice.Failed(error))
      }
    }
  }

  /** True when the server has it. */
  suspend fun report(status: PartyStatus, revision: Int, duration: Double?, position: Double? = null): Boolean {
    val id = current.value ?: return false
    return try {
      api.reportToParty(id, revision, status, duration, position)
      true
    } catch (_: ApiError) {
      false
    }
  }

  fun leave() {
    val id = current.value ?: return
    forget()
    scope.launch {
      // The last report still counts for the party: the server has to have it before this device goes.
      yield()
      withTimeoutOrNull(REPORTS_MS) { api.partyReportsSent() }
      if (current.value == null) api.reportForParty(null)
      joining.withLock {
        // Taken back into the same party meanwhile, the server would now throw this device out again.
        if (current.value == id) return@launch
        try {
          api.leaveParty(id)
        } catch (_: ApiError) {
          // The server lets go of a device that is away by itself.
        }
      }
    }
  }

  private fun ended(reason: String) {
    if (current.value == null) return
    if (reason == "access") say(PartyNotice.NoAccess) else if (reason != "left") say(PartyNotice.Ended)
    forget()
    api.reportForParty(null)
  }

  private fun forget() {
    overdue?.cancel()
    overdue = null
    opened = null
    first = null
    opening = false
    advancing = false
    seated = false
    connected = false
    view = null
    code = null
    current.value = null
  }

  fun say(what: PartyNotice) {
    notice = what
    noticing?.cancel()
    noticing = scope.launch {
      delay(NOTICE_MS)
      notice = null
    }
  }

  internal companion object {
    const val FIRST_MEASURES = 5
    const val LATER_MEASURES = 3
    const val CLOCK_MS = 60_000L
    const val STEADY_MS = 5_000L
    const val FIRST_MS = 8_000L
    const val ADVANCE_MS = 20_000L
    const val REPORTS_MS = 5_000L
    const val NOTICE_MS = 5_000L
    /** What this device has just done itself needs no words. */
    const val OWN_MS = 1_500L
    /** A late joiner opens the film this far ahead and waits there for the others. */
    const val LATE_S = 4.0
    val RECONNECT_MS = longArrayOf(1_000, 2_000, 5_000, 10_000, 30_000)
    val REFUSALS = setOf(400, 401, 403, 404)
  }
}

/** Whether [next] is the episode a player of [now] would go on to by itself. It is only a guess
 *  worth trying: what the player really opened is checked afterwards. */
internal fun followsOn(now: LiveTitle, next: LiveTitle): Boolean =
  now is LiveTitle.Title && next is LiveTitle.Title && now.type == next.type && now.id == next.id &&
    now.season != null && next.season != null && now.episode != null && next.episode != null &&
    ((next.season == now.season && next.episode == now.episode + 1) || (next.season == now.season + 1 && next.episode == 1))
