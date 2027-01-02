@file:OptIn(ExperimentalCoroutinesApi::class)

package cz.stremiooffline.tv.party

import cz.stremiooffline.tv.data.ApiError
import cz.stremiooffline.tv.data.ApiFailure
import cz.stremiooffline.tv.data.PartyStatus
import cz.stremiooffline.tv.data.PartyTimelineDto
import java.io.File
import kotlin.math.abs
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.delay
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.currentTime
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.double
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PartySyncTest {
  @Test
  fun `answers the same cases as the web player`() {
    val file = generateSequence(File("").absoluteFile) { it.parentFile }
      .map { File(it, "web/src/party-drift-cases.json") }.first(File::exists)
    val cases = Json.parseToJsonElement(file.readText()).jsonArray.map { it.jsonObject }
    assertTrue(cases.size > 10)
    for (case in cases) {
      val number = { key: String -> case.getValue(key).jsonPrimitive }
      val expected = number("expect").let { if (it.isString) Correction.Seek else Correction.Rate(it.double) }
      assertEquals(
        case.getValue("name").toString(),
        expected,
        correctDrift(
          number("ahead").double, number("direct").boolean, number("sinceMoveMs").long, number("sinceSeekMs").long, number("rate").double,
        ),
      )
    }
  }

  @Test
  fun `sound that cannot change its speed waits when ahead and seeks when clearly behind`() {
    fun fixed(ahead: Double, direct: Boolean = true, sinceSeek: Long = 60_000) =
      correctDrift(ahead, direct, 60_000, sinceSeek, 1.0, fixedRate = true)
    assertEquals(Correction.Rate(1.0), fixed(0.25))
    assertEquals(Correction.Wait, fixed(0.4))
    // Standing still brings it back for certain; a seek of a stream may not.
    assertEquals(Correction.Wait, fixed(3.1))
    assertEquals(Correction.Wait, fixed(9.9, direct = false))
    assertEquals(Correction.Seek, fixed(10.1))
    assertEquals(Correction.Rate(1.0), fixed(-1.4))
    assertEquals(Correction.Seek, fixed(-1.6))
    assertEquals(Correction.Rate(1.0), fixed(-1.6, sinceSeek = 10_000))
    assertEquals(Correction.Rate(1.0), fixed(-4.9, direct = false))
    assertEquals(Correction.Seek, fixed(-5.1, direct = false))
  }

  @Test
  fun `the clock trusts the answer with the shortest round trip`() = runTest {
    val trips = ArrayDeque(listOf(400L to 0L, 40L to 20L, 600L to 0L))
    val clock = ServerClock(
      ask = {
        val (total, there) = trips.removeFirst()
        delay(there)
        val answer = currentTime + 5_000
        delay(total - there)
        answer
      },
      local = { currentTime },
    )
    clock.measure(3)
    assertEquals(currentTime + 5_000, clock.now())
  }

  @Test
  fun `the clock keeps what it knew when nothing answers`() = runTest {
    val clock = ServerClock({ throw ApiError(ApiFailure.Unreachable) }, { currentTime })
    clock.assume(currentTime + 700)
    clock.measure(3)
    assertEquals(currentTime + 700, clock.now())
  }

  /** A film on the test's own time, with a load after each seek. */
  private class Film : PartyPlayer {
    var at = 0.0
    var playing = false
    var speed = 1.0
    var loadMs = 0
    var loading = 0
    var opened = true
    var broken = false
    var fixed = false
    var over = false
    var short = 0.0
    val seeks = mutableListOf<Double>()
    val rates = mutableListOf<Double>()
    var lag = 0

    fun pass(ms: Int) {
      if (loading > 0) loading -= ms else if (playing && lag > 0) lag -= ms else if (playing) at += ms / 1000.0 * speed
    }

    override fun position() = at
    override fun busy() = !opened
    override fun failed() = broken
    override fun ready() = loading <= 0
    override fun paused() = !playing
    override fun ended() = over
    override fun direct() = true
    override fun fixedRate() = fixed
    override fun run() { playing = true }
    override fun stop() { playing = false }
    override fun seek(position: Double) { seeks += position; at = position - short; loading = loadMs }
    override fun setRate(rate: Double) { speed = rate; rates += rate }
  }

  private class Rig(val test: TestScope) {
    val film = Film()
    val reports = mutableListOf<PartyStatus>()
    var said = 0
    val anchors = mutableListOf<Double>()
    val driver = PartyDriver(film, test.backgroundScope, { test.currentTime + START }, anchor = { _, place -> anchors += place }, report = { said++; if (reports.lastOrNull() != it) reports += it })
    var line = PartyTimelineDto(1, "paused", 100.0, START)
    val now get() = test.currentTime + START
    val ahead get() = film.at - partyPosition(line, now)

    fun go(state: String, inMs: Long = 0) {
      line = PartyTimelineDto(1, state, 100.0, now + inMs)
      driver.follow(line)
    }

    fun pass(ms: Int) {
      var left = ms
      while (left > 0) {
        film.pass(10)
        test.advanceTimeBy(10)
        test.runCurrent()
        if (left % 250 == 0) driver.tick()
        left -= 10
      }
    }
  }

  private fun rig(block: Rig.() -> Unit) = runTest { Rig(this).block() }

  @Test
  fun `the time line of somebody alone stays with a picture that stands or was paused`() = rig {
    film.at = 100.0
    driver.alone = true
    go("playing")
    pass(6_000)
    val stood = film.at
    film.loading = 7_000
    pass(6_000)
    assertEquals(2, anchors.size)
    anchors.forEach { assertEquals(stood, it, 0.3) }
    assertFalse(PartyStatus.Stalled in reports)
    film.loading = 0
    line = PartyTimelineDto(1, "paused", stood + 9, now)
    driver.follow(line)
    pass(2_000)
    assertEquals(3, anchors.size)
    assertEquals(film.at, anchors.last(), 0.3)
    assertEquals(emptyList<Double>(), film.seeks)
  }

  @Test
  fun `somebody alone keeps the speed and the place, and is corrected once there are two`() = rig {
    film.at = 100.0
    film.lag = 2_000
    driver.alone = true
    go("playing")
    pass(4_500)
    assertEquals(emptyList<Double>(), anchors)
    pass(1_000)
    assertEquals(1, anchors.size)
    pass(10_000)
    assertEquals(emptyList<Double>(), film.rates + film.seeks)
    assertTrue(film.playing)
    line = PartyTimelineDto(1, "paused", 117.0, now)
    driver.follow(line)
    pass(500)
    assertEquals(emptyList<Double>(), film.seeks)
    assertEquals(false, film.playing)
    line = PartyTimelineDto(1, "playing", film.at + 2, now)
    driver.follow(line)
    pass(6_000)
    assertEquals(emptyList<Double>(), film.rates + film.seeks)
    driver.alone = false
    pass(500)
    assertEquals(listOf(1.05), film.rates)
  }

  @Test
  fun `goes to the place, says it is ready and starts at the agreed instant`() = rig {
    film.loadMs = 600
    go("waiting")
    assertEquals(listOf(100.0), film.seeks)
    assertEquals(listOf(PartyStatus.Loading), reports)
    pass(1_000)
    assertEquals(listOf(PartyStatus.Loading, PartyStatus.Ready), reports)
    assertFalse(film.playing)
    go("playing", inMs = 500)
    pass(490)
    assertFalse(film.playing)
    pass(60)
    assertTrue(film.playing)
    assertEquals(0.0, ahead, 0.06)
  }

  @Test
  fun `the picture stays where it is when only somebody else is being waited for`() = rig {
    film.at = 100.4
    go("waiting")
    assertEquals(emptyList<Double>(), film.seeks)
    go("paused")
    assertEquals(listOf(100.0), film.seeks)
  }

  @Test
  fun `a small difference is caught up with speed, and then the normal one goes on`() = rig {
    film.at = 100.0
    go("playing")
    pass(250)
    film.at -= 1
    pass(6_000)
    assertEquals(1.05, film.speed, 0.0)
    pass(25_000)
    assertEquals(1.0, film.speed, 0.0)
    assertEquals(0.0, ahead, 0.12)
    assertEquals(emptyList<Double>(), film.seeks)
  }

  @Test
  fun `seeks when far behind and waits for the others when it lands ahead of them`() = rig {
    film.at = 100.0
    go("playing")
    pass(6_000)
    film.at -= 8
    film.loadMs = 100
    pass(250)
    assertEquals(1, film.seeks.size)
    pass(1_500)
    assertEquals(1.0, film.speed, 0.0)
    assertEquals(0.0, ahead, 0.1)
  }

  @Test
  fun `a stream that lands short every time is not sought for ever`() = rig {
    film.short = 6.0
    film.loadMs = 300
    go("playing")
    film.at = 40.0
    pass(20_000)
    assertTrue(film.playing)
    assertTrue("${film.seeks}", film.seeks.size <= 4)
    pass(60_000)
    assertTrue("${film.seeks}", film.seeks.size <= 7)
  }

  @Test
  fun `joins late, opens ahead of the others and starts when they get there`() = rig {
    film.opened = false
    go("playing")
    pass(1_000)
    assertEquals(listOf(PartyStatus.Loading), reports)
    film.at = 103.0
    film.opened = true
    driver.opened()
    pass(1_500)
    assertFalse(film.playing)
    pass(750)
    assertTrue(film.playing)
    assertEquals(0.0, ahead, 0.1)
  }

  @Test
  fun `a stall is reported only after a second and a half without data`() = rig {
    film.at = 100.0
    go("playing")
    pass(1_000)
    film.loading = 1_200
    pass(1_500)
    assertFalse(PartyStatus.Stalled in reports)
    film.loading = 3_000
    pass(2_000)
    assertEquals(PartyStatus.Stalled, reports.last())
    pass(1_500)
    assertEquals(PartyStatus.Ready, reports.last())
  }

  @Test
  fun `a source that cannot be played does not hold the others up`() = rig {
    film.opened = false
    film.broken = true
    go("waiting")
    assertEquals(listOf(PartyStatus.Apart), reports)
    film.broken = false
    driver.opened()
    driver.tick()
    assertEquals(listOf(PartyStatus.Apart, PartyStatus.Loading), reports)
  }

  @Test
  fun `a viewer who paused alone is left alone and brought back afterwards`() = rig {
    film.at = 100.0
    go("playing")
    pass(500)
    driver.apart(true)
    film.playing = false
    val before = said
    pass(10_000)
    assertFalse(film.playing)
    assertEquals(PartyStatus.Apart, reports.last())
    assertTrue("said again, in case the first one got lost", said > before + 5)
    driver.apart(false)
    pass(2_000)
    assertTrue(film.playing)
    assertEquals(0.0, ahead, 0.1)
  }

  @Test
  fun `the original is sought once more when the first seek took longer than allowed for`() = rig {
    film.at = 100.0
    go("playing")
    pass(6_000)
    driver.apart(true)
    film.playing = false
    pass(5_000)
    film.loadMs = 1_400
    driver.apart(false)
    pass(5_000)
    assertEquals(2, film.seeks.size)
    assertTrue(film.playing)
    assertEquals(0.0, ahead, 0.1)
  }

  @Test
  fun `a fixed speed is never touched, the picture ahead stands still instead`() = rig {
    film.fixed = true
    film.at = 100.0
    go("playing")
    pass(6_000)
    film.at += 1.2
    pass(3_000)
    assertEquals(1.0, film.speed, 0.0)
    assertTrue(film.playing)
    assertEquals(0.0, ahead, 0.1)
    assertEquals(emptyList<Double>(), film.seeks)
  }

  @Test
  fun `a member whose version is over does not hold the others up`() = rig {
    film.at = 100.0
    go("playing")
    pass(3_000)
    film.over = true
    film.playing = false
    pass(4_000)
    assertFalse(film.playing)
    assertEquals(PartyStatus.Ready, reports.last())
  }

  private companion object { const val START = 1_000_000L }
}
