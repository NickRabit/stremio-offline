package cz.stremiooffline.tv.ui

import cz.stremiooffline.tv.data.TvUpdateRequestDto
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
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
    job.cancel()
  }
}
