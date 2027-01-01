package cz.stremiooffline.tv.party

import cz.stremiooffline.tv.data.ApiError
import cz.stremiooffline.tv.data.PartyStatus
import cz.stremiooffline.tv.data.PartyTimelineDto
import kotlin.math.abs
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** Where the time line stands at a moment of the server's clock. */
fun partyPosition(line: PartyTimelineDto, now: Long): Double =
  line.position + if (line.playing) (now - line.at).coerceAtLeast(0L) / 1000.0 else 0.0

internal const val SETTLE_MS = 5_000L
internal const val SEEK_AGAIN_MS = 30_000L
private const val STALLED_MS = 1_500L
private const val EARLY_S = 0.04
private const val ALIGN_SEEKS = 3
/** Sound sent to an amplifier as it is cannot be slowed down or sped up. */
private const val FIXED_BEHIND_S = 1.5
private const val FIXED_BEHIND_CONVERTED_S = 5.0
/** Up to here it stands still for the difference; a frozen picture for longer looks broken. */
private const val FIXED_AHEAD_S = 10.0

sealed interface Correction {
  data class Rate(val rate: Double) : Correction
  data object Seek : Correction
  /** Stand still until the others come. */
  data object Wait : Correction
}

/** What brings the picture back in step; the web player answers the same table of cases
 *  (`web/src/party-drift-cases.json`). [ahead] is negative when the picture is behind. */
fun correctDrift(
  ahead: Double,
  direct: Boolean,
  sinceMoveMs: Long,
  sinceSeekMs: Long,
  rate: Double,
  fixedRate: Boolean = false,
): Correction {
  if (sinceMoveMs < SETTLE_MS) return Correction.Rate(1.0)
  val off = abs(ahead)
  val far = when {
    fixedRate && ahead > 0 -> FIXED_AHEAD_S
    fixedRate -> if (direct) FIXED_BEHIND_S else FIXED_BEHIND_CONVERTED_S
    direct -> 3.0
    else -> 10.0
  }
  if (off > far && sinceSeekMs >= SEEK_AGAIN_MS) return Correction.Seek
  if (fixedRate) return if (ahead > 0.3) Correction.Wait else Correction.Rate(1.0)
  val wanted = if (ahead > 0) 0.95 else 1.05
  // Once correcting, it goes on until really in step, or the speed would keep switching.
  return Correction.Rate(if (off < (if (rate == wanted) 0.1 else 0.3)) 1.0 else wanted)
}

/** The server's clock. The answer with the shortest round trip is the most exact one. */
class ServerClock(private val ask: suspend () -> Long, private val local: () -> Long) {
  private var offset = 0L

  fun now(): Long = local() + offset

  /** A first estimate from a message whose delay is not known. */
  fun assume(now: Long) {
    offset = now - local()
  }

  suspend fun measure(times: Int) {
    var best = Long.MAX_VALUE
    repeat(times) {
      val asked = local()
      val answer = try {
        ask()
      } catch (_: ApiError) {
        return@repeat
      }
      val trip = local() - asked
      if (trip >= best) return@repeat
      best = trip
      offset = answer + trip / 2 - local()
    }
  }
}

/** What the time line needs to know about the player and ask of it. */
interface PartyPlayer {
  /** Seconds of the film on screen. */
  fun position(): Double
  /** The stream is being opened, or restarted elsewhere. */
  fun busy(): Boolean
  /** Nothing plays until the viewer tries again or picks another source. */
  fun failed(): Boolean
  /** The picture at the position is there to be played. */
  fun ready(): Boolean
  fun paused(): Boolean
  fun ended(): Boolean
  /** The original file, where a seek costs nothing. */
  fun direct(): Boolean
  /** The sound goes to an amplifier as it is, so the speed cannot be changed. */
  fun fixedRate(): Boolean
  fun run()
  fun stop()
  fun seek(position: Double)
  fun setRate(rate: Double)
}

/** Keeps the player on the party's time line. It is given the time line and [tick] four times a
 *  second, and decides nothing for the others. */
class PartyDriver(
  private val player: PartyPlayer,
  private val scope: CoroutineScope,
  private val now: () -> Long,
  private val report: (PartyStatus) -> Unit,
  /** Tells the server where the picture of somebody watching alone really is. */
  private val anchor: (PartyStatus, Double) -> Unit = { _, _ -> },
) {
  /** Nobody else is there to be in step with, so neither the speed nor the place is corrected. */
  var alone = false
  private var anchoredAt = 0L
  /** The move after which the picture has played alone. Its own pause leaves it where it stands. */
  private var ownRevision: Int? = null
  /** Where that picture was last seen. */
  private var ownPlace: Double? = null
  private var timeline: PartyTimelineDto? = null
  private var apart = false
  private var played = false
  /** Just opened or moved: a picture that came too early waits for the others instead of slowing down. */
  private var aligning = true
  /** Seeks made while aligning. A quick one is worth repeating once its delay is known. */
  private var attempts = 0
  private var rate = 1.0
  private var placedFor: Pair<Int, Double>? = null
  private var movedAt = 0L
  private var soughtAt = 0L
  private var starvedSince: Long? = null
  /** How far ahead a seek of a playing film has to aim, learned from the last one. */
  private var lead = 0.5
  private var seekingSince: Long? = null
  private var startTimer: Job? = null

  fun follow(line: PartyTimelineDto) {
    timeline = line
    stopTimer()
    tick()
  }

  /** On its own the player does what its viewer says; coming back it returns to the time line. */
  fun apart(on: Boolean) {
    if (apart == on) return
    apart = on
    rate(1.0)
    stopTimer()
    if (on) {
      report(PartyStatus.Apart)
    } else {
      placedFor = null
      tick()
    }
  }

  /** A new stream: whatever was known about the last one is not true of this one. */
  fun opened() {
    played = false
    placedFor = null
    starvedSince = null
    seekingSince = null
    rate = 1.0
    aligning = true
    attempts = 0
    movedAt = now()
  }

  fun stop() {
    stopTimer()
    rate(1.0)
    timeline = null
  }

  fun tick() {
    val line = timeline ?: return
    if (apart) return report(PartyStatus.Apart)
    val now = now()
    if (player.ended() && partyPosition(line, now) > player.position() - 2) return report(PartyStatus.Ready)
    // The others would wait in vain at every start and seek.
    if (player.failed()) {
      starvedSince = null
      report(PartyStatus.Apart)
      return keep(PartyStatus.Apart, line, now)
    }
    if (player.busy()) {
      starvedSince = null
      report(PartyStatus.Loading)
      return keep(PartyStatus.Loading, line, now)
    }
    seekingSince?.takeIf { player.ready() }?.let {
      lead = ((now - it) / 1000.0).coerceIn(0.2, 8.0)
      seekingSince = null
      movedAt = now
    }
    if (!line.playing || now < line.at) hold(line, now) else run(line, now)
  }

  private fun hold(line: PartyTimelineDto, now: Long) {
    starvedSince = null
    attempts = 0
    rate(1.0)
    if (!player.paused()) player.stop()
    val place = line.revision to line.position
    // A paused picture is set exactly; one that only waits for somebody is not moved for a trifle.
    val stays = alone && ownRevision == line.revision
    if (stays && line.paused && player.ready() && abs(player.position() - line.position) > 0.2 && placedFor != place) {
      placedFor = place
      anchor(PartyStatus.Ready, player.position())
    }
    if (!stays && abs(player.position() - line.position) > (if (line.paused) 0.2 else 0.5) && placedFor != place) {
      placedFor = place
      player.seek(line.position)
      return report(PartyStatus.Loading)
    }
    report(if (player.ready()) PartyStatus.Ready else PartyStatus.Loading)
    if (line.playing) startIn(line.at - now)
  }

  private fun run(line: PartyTimelineDto, now: Long) {
    val ahead = player.position() - partyPosition(line, now)
    if (alone) return runAlone(line, now)
    if (!player.ready()) {
      val since = starvedSince ?: now.also { starvedSince = it }
      if (seekingSince != null || !played) report(PartyStatus.Loading)
      else if (now - since >= STALLED_MS) report(PartyStatus.Stalled)
      return
    }
    starvedSince = null
    if (player.paused()) {
      if (ahead > EARLY_S && ahead < 60) {
        startIn((ahead * 1000).toLong())
        return report(PartyStatus.Ready)
      }
      // A stream that never lands close enough plays from where it is, and the correction below takes over.
      if (attempts < ALIGN_SEEKS && (ahead < (if (attempts < 2 && player.direct()) -0.4 else -1.0) || ahead >= 60)) return seekAhead(line, now)
      start()
      return report(PartyStatus.Ready)
    }
    report(PartyStatus.Ready)
    if (aligning && ahead > 0.15 && ahead < 60) return stand()
    aligning = false
    if (abs(ahead) < 1) attempts = 0
    val answer = correctDrift(ahead, player.direct(), now - movedAt, now - soughtAt, rate, player.fixedRate())
    when (answer) {
      is Correction.Rate -> rate(answer.rate)
      Correction.Wait -> stand()
      Correction.Seek -> {
        soughtAt = now
        rate(1.0)
        seekAhead(line, now)
      }
    }
  }

  private fun runAlone(line: PartyTimelineDto, now: Long) {
    rate(1.0)
    starvedSince = null
    aligning = false
    attempts = 0
    if (player.paused()) start()
    if (ownRevision != line.revision) {
      ownRevision = line.revision
      ownPlace = null
    }
    if (player.ready()) ownPlace = player.position()
    val status = if (player.ready()) PartyStatus.Ready else PartyStatus.Loading
    report(status)
    keep(status, line, now)
  }

  /** The time line of somebody alone stays with the picture, also while that stands. */
  private fun keep(status: PartyStatus, line: PartyTimelineDto, now: Long) {
    val place = ownPlace?.takeIf { alone && ownRevision == line.revision && line.playing } ?: return
    // The same rest after a start as the correction takes.
    if (abs(place - partyPosition(line, now)) <= 0.3 || now - movedAt < SETTLE_MS || now - anchoredAt < SETTLE_MS) return
    anchoredAt = now
    anchor(status, place)
  }

  private fun stand() {
    rate(1.0)
    player.stop()
    tick()
  }

  private fun seekAhead(line: PartyTimelineDto, now: Long) {
    seekingSince = now
    movedAt = now
    aligning = true
    attempts += 1
    report(PartyStatus.Loading)
    player.seek(partyPosition(line, now) + lead)
  }

  private fun start() {
    movedAt = now()
    if (timeline?.playing == true) played = true
    player.run()
  }

  private fun startIn(ms: Long) {
    if (startTimer != null) return
    startTimer = scope.launch {
      delay(ms.coerceAtLeast(0L))
      startTimer = null
      tick()
    }
  }

  private fun stopTimer() {
    startTimer?.cancel()
    startTimer = null
  }

  private fun rate(next: Double) {
    if (rate == next) return
    rate = next
    player.setRate(next)
  }
}
