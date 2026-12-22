package cz.stremiooffline.tv.ui

import cz.stremiooffline.tv.data.TvUpdateRequestDto
import cz.stremiooffline.tv.update.UpdatePolicy
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class ForegroundUpdateRequestsTest {
  @Test
  fun `a queued command waits for the activity to resume`() = runTest {
    val requests = MutableStateFlow<TvUpdateRequestDto?>(null)
    val resumed = MutableStateFlow(false)
    val received = mutableListOf<String>()
    val job = launch {
      foregroundUpdateRequests(requests, resumed).collect { received += it.id }
    }
    runCurrent()

    val id = "a".repeat(24)
    requests.value = TvUpdateRequestDto(id, 1)
    runCurrent()
    assertEquals(emptyList<String>(), received)

    resumed.value = true
    runCurrent()
    assertEquals(listOf(id), received)

    requests.value = null
    resumed.value = false
    runCurrent()
    resumed.value = true
    runCurrent()
    assertEquals("a consumed command is not repeated", listOf(id), received)
    job.cancel()
  }

  @Test
  fun `an open app keeps looking for a due check and a hidden one stops`() = runTest {
    val resumed = MutableStateFlow(false)
    var looks = 0
    val job = launch { refreshWhileResumed(resumed) { looks++ } }
    runCurrent()
    assertEquals(0, looks)

    resumed.value = true
    runCurrent()
    assertEquals(1, looks)
    advanceTimeBy(2 * UpdatePolicy.CHECK_TICK_MS)
    runCurrent()
    assertEquals(3, looks)

    resumed.value = false
    advanceTimeBy(10 * UpdatePolicy.CHECK_TICK_MS)
    runCurrent()
    assertEquals(3, looks)
    job.cancel()
  }
}
