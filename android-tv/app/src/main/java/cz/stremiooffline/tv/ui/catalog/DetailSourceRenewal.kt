package cz.stremiooffline.tv.ui.catalog

import android.os.SystemClock
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import cz.stremiooffline.tv.catalog.Streams
import cz.stremiooffline.tv.data.StreamDto
import cz.stremiooffline.tv.ui.player.SOURCES_FRESH_MS
import cz.stremiooffline.tv.ui.player.renewedRows
import kotlinx.coroutines.delay

/** True while the player lies over the detail, which then has no Play to keep ready. */
internal val LocalPlayerCovers = compositionLocalOf { false }

private const val RENEW_RETRY_FIRST_MS = 2_000L
private const val RENEW_TRIES = 6

/** When the title's sources were listed, and each addon or library that was asked again since. */
private class ListingAge {
  var all: Long? = null
  val renewed = mutableMapOf<String, Long>()
}

/** The addon or library a row can be listed again from; null for a local copy, which never grows old. */
internal fun renewalOrigin(row: StreamDto?): String? = when {
  row == null || Streams.isLocalStream(row) -> null
  row.remoteItem != null -> "library:${row.remoteItem.libraryId}"
  else -> row.addonKey?.takeIf { it.isNotBlank() }?.let { "addon:$it" }
}

/**
 * Lists the [origin] of the source Play would start again before the server drops it, so Play never
 * has to look it up first. A TV back from standby or a screensaver, and a detail the player has just
 * closed over, renew at once when the listing has grown old meanwhile; nothing is asked while the
 * screen is off or covered. [renew] says whether it got an answer; after a few tries without one
 * the player's own lookup is left to deal with it.
 */
@Composable
internal fun RenewSourcesEffect(key: Any?, origin: String?, listed: Boolean, busy: Boolean, renew: suspend () -> Boolean) {
  val current by rememberUpdatedState(renew)
  val owner = LocalLifecycleOwner.current
  val covered = LocalPlayerCovers.current
  val age = remember(key) { ListingAge() }
  LaunchedEffect(age, origin, listed, busy, covered, owner) {
    if (!listed) {
      age.all = null
      age.renewed.clear()
      return@LaunchedEffect
    }
    val all = age.all ?: SystemClock.elapsedRealtime().also { age.all = it }
    if (origin == null || busy || covered) return@LaunchedEffect
    owner.lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
      var tries = 0
      while (true) {
        val started = SystemClock.elapsedRealtime()
        val left = (age.renewed[origin] ?: all) + SOURCES_FRESH_MS - started
        if (left > 0) {
          delay(left)
        } else if (current() || ++tries == RENEW_TRIES) {
          age.renewed[origin] = started
          tries = 0
        } else {
          // The TV joins its network again only after the screen is back.
          delay(RENEW_RETRY_FIRST_MS shl (tries - 1))
        }
      }
    }
  }
}

/** [old] with one group's rows taken from its [fresh] listing. An empty answer keeps the old rows;
 *  otherwise a row of the group the listing no longer names goes. */
internal fun renewedGroup(old: List<StreamDto>, fresh: List<StreamDto>, inGroup: (StreamDto) -> Boolean): List<StreamDto> {
  if (fresh.isEmpty()) return old
  return renewedRows(old, fresh).filter { row ->
    Streams.isLocalStream(row) || !inGroup(row) || fresh.any { it.sourceId == row.sourceId }
  }
}
