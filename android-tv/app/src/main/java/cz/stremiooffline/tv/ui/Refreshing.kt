package cz.stremiooffline.tv.ui

import cz.stremiooffline.tv.data.ApiError
import cz.stremiooffline.tv.data.ApiFailure
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext

/** When a refresh that failed over content still on screen is asked again on its own. A television
 *  back from standby has no network for the first seconds. */
val REFRESH_RETRY_MS = listOf(3_000L, 10_000L, 30_000L)

/** The refresh, asked again after a failure; null when every attempt failed. A refusal is an answer
 *  and is thrown. */
internal suspend fun <T : Any> retrying(refresh: suspend () -> T): T? {
  for (wait in listOf(0L) + REFRESH_RETRY_MS) {
    delay(wait)
    try {
      return refresh()
    } catch (error: ApiError) {
      if (error.failure == ApiFailure.Forbidden || error.failure == ApiFailure.NotFound) throw error
    }
  }
  return null
}

/** A change the person asked for: leaving the screen must not take it back half way. */
internal suspend fun <T> sent(change: suspend () -> T): T = withContext(NonCancellable) { change() }

/** Reads again as many entries as are on screen, so that coming back keeps the place in a long list. */
internal suspend fun <P> readAgain(loaded: () -> Int, received: (P) -> Int, total: (P) -> Int, read: suspend (skip: Int) -> P): List<P> {
  val pages = mutableListOf(read(0))
  while (received(pages.last()) > 0 && pages.sumOf(received) < minOf(loaded(), total(pages.last()))) {
    pages += read(pages.sumOf(received))
  }
  return pages
}
