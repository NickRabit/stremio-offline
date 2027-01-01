package cz.stremiooffline.tv.ui.player

import android.os.SystemClock
import androidx.annotation.OptIn
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.input.key.Key
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import androidx.media3.common.ForwardingPlayer
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import cz.stremiooffline.tv.data.LiveTitle
import cz.stremiooffline.tv.data.PartyCommand
import cz.stremiooffline.tv.data.PartyDto
import cz.stremiooffline.tv.data.PartyStatus
import cz.stremiooffline.tv.live.LocalLiveReceiver
import cz.stremiooffline.tv.live.plays
import cz.stremiooffline.tv.party.PartyDriver
import cz.stremiooffline.tv.party.PartyFollower
import cz.stremiooffline.tv.party.PartyNotice
import cz.stremiooffline.tv.party.PartyPlayer
import cz.stremiooffline.tv.party.PartyRoom
import cz.stremiooffline.tv.party.followsOn
import cz.stremiooffline.tv.playback.NextEpisode
import cz.stremiooffline.tv.playback.PlaybackController
import cz.stremiooffline.tv.playback.PlaybackMode
import cz.stremiooffline.tv.ui.detail.PlayTarget
import kotlin.math.abs
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

private const val TICK_MS = 250L
private const val REPORT_AGAIN_MS = 2_000L
/** Quick steps are one move for the others. */
private const val STEPS_MS = 350L
/** After this long a move the server has taken shows up, or it never will. */
private const val MOVED_MS = 1_500L
/** The player says within this time that it will not change its speed. */
private const val RATE_REFUSED_MS = 1_000L
private const val PAUSED_AWAKE_MS = 20 * 60_000L
/** Seconds. Two files of the same cut hardly differ in length. */
private const val CUT_S = 5.0

/** The titles the server can be asked to name for the others, the best one first. */
internal fun partyTitles(target: PlayTarget): List<LiveTitle> = listOfNotNull(
  target.named,
  target.path?.let(LiveTitle::File),
  target.remoteItem?.let { LiveTitle.Remote(it.libraryId, it.itemId) },
)

/**
 * The place of one player in a party: the time line drives the player, and its viewer drives the
 * time line. Without a party every question is answered with "do it yourself".
 */
@Stable
class PartySeat internal constructor(
  internal val room: PartyRoom?,
  private val controller: PlaybackController,
  private val scope: CoroutineScope,
) : PartyPlayer, PartyFollower {
  internal val focus = FocusRequester()
  internal lateinit var player: Player
  internal lateinit var target: PlayTarget
  internal var ownNext: NextEpisode? = null
  internal var onAdvance: () -> Unit = {}
  internal var passesThrough = false
  /** The `revision` of the playback state the player was last told about. */
  internal var applied = 0

  /** Null when this player does not follow a party. */
  val party: PartyDto? get() = room?.view?.takeIf { room.seated && !room.advancing }
  val connected: Boolean get() = room?.connected == true
  /** Another notice is on the screen now. */
  val noticed: Boolean get() = room?.notice != null
  /** Paused here on purpose, while the others go on. */
  var apart by mutableStateOf(false)
    private set
  var panelOpen by mutableStateOf(false)
  var starting by mutableStateOf(false)
    private set
  /** Where the viewer is moving to; the server has not said so yet. */
  private var moving by mutableStateOf<Double?>(null)
  private var steps: Job? = null
  /** Counts the moves of the others. A step made here just before one is not taken any more. */
  var overtaken by mutableIntStateOf(0)
    private set
  private var seen: PartyDto? = null
  /** Whether the film was meant to run here, as long as the party was. */
  private var running = false
  internal var awake by mutableStateOf(false)

  private val driver = PartyDriver(this, scope, { room?.now() ?: 0L }, ::report, ::anchor)
  private var reported: Triple<Int, PartyStatus, Long>? = null
  private var reporting: Triple<Int, PartyStatus, Long>? = null
  private var reportedAt = 0L
  private var askedRate = 1.0
  private var askedRateAt = 0L
  private var rateRefused = false

  /** The time line says when the picture runs, or the viewer who paused only here. */
  val holds: Boolean get() = party != null
  /** Whether a play begins where the viewer stopped last time. */
  val resumes: Boolean get() = room?.advancing != true
  val offered: Boolean get() = party != null || (room?.available == true && room.view == null && partyTitles(target).isNotEmpty())
  /** Everybody plays on after a member who only waits for the one in control. */
  val waitsForHost: Boolean get() = party?.let { it.next != null && !it.canControl } == true
  /** The next episode starts by itself for one of them, not for each at another moment. */
  val countsDown: Boolean get() = party?.host != false

  fun paused(own: Boolean): Boolean = party?.takeIf { !apart }?.timeline?.paused ?: own

  /** The two lengths when this version is not as long as the host's, so the pictures cannot match. */
  fun otherCut(duration: Double): Pair<Long, Long>? = party?.takeIf { !it.host }?.duration
    ?.takeIf { it > 0 && duration > 0 && abs(it - duration) > CUT_S }
    ?.let { it.toLong() to duration.toLong() }

  /** Another source is being offered because of it. */
  var cutOffered by mutableStateOf(false)
    internal set

  fun nextOf(own: NextEpisode?): NextEpisode? {
    val now = party ?: return own
    val title = now.next?.takeIf { now.canControl } ?: return null
    return own?.copy(title = title) ?: NextEpisode("", title)
  }

  fun shown(position: Double): Double = moving ?: position

  /** False when there is no party, and the player does it by itself. So for all of these. */
  fun toggle(): Boolean {
    val now = party ?: return false
    when {
      apart -> goApart(false)
      !now.canControl -> goApart(true)
      else -> scope.launch { room?.send(if (now.timeline.paused) PartyCommand.Resume else PartyCommand.Pause) }
    }
    return true
  }

  fun pause(): Boolean {
    val now = party ?: return false
    return if (apart || now.timeline.paused) true else toggle()
  }

  fun resume(): Boolean {
    val now = party ?: return false
    return if (apart || now.timeline.paused) toggle() else true
  }

  fun mediaKey(key: Key): Boolean? = if (party == null) null else when (key) {
    Key.MediaPlayPause -> toggle()
    Key.MediaPlay -> resume()
    Key.MediaPause -> pause()
    else -> null
  }

  fun seekAll(position: Double): Boolean {
    val now = party ?: return false
    val room = room ?: return false
    if (!now.canControl) {
      room.say(PartyNotice.HostControls)
      return true
    }
    moving = position
    steps?.cancel()
    steps = scope.launch {
      delay(STEPS_MS)
      val line = party?.timeline
      if (line != null && room.send(PartyCommand.Seek(line.revision, position))) delay(MOVED_MS)
      moving = null
    }
    return true
  }

  internal fun seekHere(byMs: Long): Boolean = seekAll((controller.shownPosition + byMs / 1000.0).coerceAtLeast(0.0))

  fun next(): Boolean {
    val now = party ?: return false
    if (now.canControl && now.next != null) scope.launch { room?.send(PartyCommand.Next(now.timeline.revision)) }
    return true
  }

  fun start(position: Double) {
    val room = room ?: return
    if (starting) return
    starting = true
    scope.launch {
      if (room.start(partyTitles(target), target.stableKey, position)) panelOpen = true
      starting = false
    }
  }

  /** The others go on without this device, which plays on alone. */
  fun leave() {
    panelOpen = false
    room?.leave()
  }

  internal fun turned() {
    room?.turned { title -> target.named == title || plays(target, target.named?.let { (it as? LiveTitle.Title)?.id }, title) }
  }

  internal fun followed() {
    val now = party ?: return
    val line = now.timeline
    val before = seen
    seen = now
    if (before != null && before.id == now.id && moved(before, now)) {
      steps?.cancel()
      overtaken++
    }
    running = !line.paused && !apart
    // The line of somebody alone also moves by itself, which is no answer to a step made here.
    val same = before?.timeline?.let { it.revision == line.revision && it.state == line.state } == true && before?.own?.title == now.own.title
    if (!same) moving = null
    driver.alone = now.alone
    driver.follow(line)
  }

  private fun moved(before: PartyDto, now: PartyDto): Boolean {
    if (before.own.title != now.own.title) return true
    val last = now.last ?: return false
    return before.timeline.revision != now.timeline.revision && last.seq != before.last?.seq &&
      last.deed in setOf("seek", "title") && last.by != now.members.find { it.you }?.name
  }

  internal fun opened() {
    rateRefused = false
    driver.opened()
  }

  internal suspend fun drive() {
    reported = null
    try {
      followed()
      while (true) {
        delay(TICK_MS)
        // Somebody coming or going leaves the time line as it is.
        driver.alone = party?.alone == true
        driver.tick()
      }
    } finally {
      driver.stop()
    }
  }

  internal fun over() {
    driver.stop()
    // The party is over for this device while the picture only waited to be in step.
    if (running && room?.view == null && !player.playWhenReady && !ended() && !failed()) run()
    running = false
    apart = false
    driver.apart(false)
    panelOpen = false
    steps?.cancel()
    moving = null
  }

  private fun goApart(on: Boolean) {
    apart = on
    running = !on && party?.timeline?.paused == false
    if (on) player.pause()
    driver.apart(on)
  }

  /** The viewer closes the player. On the way to the next title it would look like making room. */
  internal fun closing() {
    if (room?.advancing == true) room.leave()
  }

  override fun advance(title: LiveTitle): Boolean {
    val next = ownNext ?: return false
    val named = target.named
    val follows = when {
      named != null && followsOn(named, title) -> true
      title is LiveTitle.File -> next.path.isNotEmpty() && next.path == title.path
      else -> false
    }
    if (follows) onAdvance()
    return follows
  }

  private fun report(status: PartyStatus) {
    val room = room ?: return
    val line = party?.timeline ?: return
    val duration = controller.state.value.duration
    val what = Triple(line.revision, status, duration.toLong())
    val now = SystemClock.elapsedRealtime()
    // Reports may overtake each other on the way, so what the server shows is what counts.
    val known = party?.members?.find { it.you }?.status == status.wire
    if (reported == what && (known || now - reportedAt < REPORT_AGAIN_MS)) return
    // The same thing again only after a while, when the last attempt got lost.
    if (reporting == what && now - reportedAt < REPORT_AGAIN_MS) return
    reporting = what
    if (reported != what) reported = null
    reportedAt = now
    scope.launch {
      if (room.report(status, line.revision, duration.takeIf { it > 0 }) && reporting == what) reported = what
    }
  }

  private fun anchor(status: PartyStatus, position: Double) {
    val room = room ?: return
    val line = party?.timeline ?: return
    scope.launch { room.report(status, line.revision, null, position) }
  }

  override fun position(): Double {
    val state = controller.state.value
    return absolutePlayerPosition(player.currentPosition, if (state.playlist) state.streamStart else 0.0)
  }

  override fun busy(): Boolean {
    val state = controller.state.value
    return !state.started || state.switching || state.handover || controller.movingOnServer || applied != state.revision
  }

  override fun failed(): Boolean = controller.state.value.error != null
  override fun ready(): Boolean = player.playbackState == Player.STATE_READY
  override fun paused(): Boolean = !player.playWhenReady
  override fun ended(): Boolean = player.playbackState == Player.STATE_ENDED
  override fun direct(): Boolean = controller.state.value.mode.inPlayer

  override fun fixedRate(): Boolean {
    if (askedRate != 1.0 && !rateRefused && SystemClock.elapsedRealtime() - askedRateAt > RATE_REFUSED_MS) {
      rateRefused = player.playbackParameters.speed == 1f
    }
    return passesThrough || rateRefused
  }

  override fun run() {
    controller.onPlayRequested()
    player.play()
  }

  override fun stop() = player.pause()
  override fun seek(position: Double) = controller.seekTo(position)

  override fun setRate(rate: Double) {
    askedRate = rate
    askedRateAt = SystemClock.elapsedRealtime()
    player.setPlaybackSpeed(rate.toFloat())
  }
}

@Composable
fun rememberPartySeat(controller: PlaybackController): PartySeat {
  val room = LocalLiveReceiver.current?.party
  val scope = rememberCoroutineScope()
  return remember(room, controller) { PartySeat(room, controller, scope) }
}

/** Connects the player on screen to the party. All of it lives here: `PlayerScreen` is as large as
 *  older devices can still run. */
@Composable
internal fun BindParty(
  seat: PartySeat,
  room: PartyRoom? = LocalLiveReceiver.current?.party,
  player: Player,
  speed: PlayerSpeed,
  target: PlayTarget,
  next: NextEpisode?,
  startedAt: Long,
  passesThrough: Boolean,
  onAdvance: () -> Unit,
) {
  seat.player = player
  seat.target = target
  SideEffect {
    seat.ownNext = next
    seat.passesThrough = passesThrough
    seat.onAdvance = onAdvance
  }
  if (room == null) return
  val lifecycle = LocalLifecycleOwner.current.lifecycle
  val party = seat.party
  val together = party != null
  DisposableEffect(seat) {
    room.attach(seat)
    onDispose { room.detach(seat) }
  }
  LaunchedEffect(seat, target.key, target.named) { seat.turned() }
  LaunchedEffect(seat, startedAt) { seat.opened() }
  LaunchedEffect(seat, together) {
    if (together) {
      speed.locked = true
      lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) { seat.drive() }
    } else {
      seat.over()
      speed.locked = false
    }
  }
  LaunchedEffect(seat, party?.timeline) { seat.followed() }
  // A long pause of the others must not put this television to sleep, and it must not light the
  // room for the whole night either.
  val still = seat.paused(false)
  LaunchedEffect(seat, together, still) {
    seat.awake = together
    if (!still) return@LaunchedEffect
    delay(PAUSED_AWAKE_MS)
    seat.awake = false
  }
}

/** What an assistant or a remote of another make tells the player belongs to the party too. */
@OptIn(UnstableApi::class)
internal fun partyAware(player: Player, seat: PartySeat): Player = object : ForwardingPlayer(player) {
  override fun play() { if (!seat.resume()) super.play() }
  override fun pause() { if (!seat.pause()) super.pause() }
  override fun setPlayWhenReady(playWhenReady: Boolean) = if (playWhenReady) play() else pause()
  override fun seekTo(positionMs: Long) { if (!seat.seekHere(positionMs - currentPosition)) super.seekTo(positionMs) }
  override fun seekForward() { if (!seat.seekHere(seekForwardIncrement)) super.seekForward() }
  override fun seekBack() { if (!seat.seekHere(-seekBackIncrement)) super.seekBack() }
}
