package cz.stremiooffline.tv.ui.player

import cz.stremiooffline.tv.catalog.Streams
import cz.stremiooffline.tv.data.ONLINE_KIND
import cz.stremiooffline.tv.data.StreamDto
import cz.stremiooffline.tv.ui.detail.videoResolution
import kotlin.math.abs
import kotlin.math.ln

/**
 * The server keeps a listed source for 30 minutes and answers an older id with 410. A row is
 * trusted only well inside that window, the same rule the web's next-episode prefetch keeps.
 */
internal const val SOURCES_FRESH_MS = 20 * 60_000L

/** A row the server minted an id for. A local copy is minted again from its path at every start,
 *  so its listed id never goes stale. */
private fun expires(row: StreamDto): Boolean = row.sourceId.isNotBlank() && !Streams.isLocalStream(row)

/** Whether any row of [rows] was listed so long ago that the server may already have dropped it. */
internal fun sourcesStale(rows: List<StreamDto>, listedAt: Map<String, Long>, now: Long): Boolean =
  rows.any { expires(it) && listedAt[it.sourceId]?.let { at -> now - at >= SOURCES_FRESH_MS } == true }

/** One version across two listings: the server's stable handle when both carry one, otherwise the
 *  media-server identity, otherwise the addon row as it is drawn. The source id is the one thing
 *  that changes, so it never decides. */
internal fun sameSource(old: StreamDto, fresh: StreamDto): Boolean {
  if (!old.stableKey.isNullOrBlank() && !fresh.stableKey.isNullOrBlank()) return old.stableKey == fresh.stableKey
  val identity = Streams.rowIdentity(old)
  if (!identity.startsWith("source:") && identity.isNotEmpty()) return identity == Streams.rowIdentity(fresh)
  return old.remoteItem == null && fresh.remoteItem == null &&
    (old.addonKey ?: old.addonName) == (fresh.addonKey ?: fresh.addonName) &&
    old.name == fresh.name && old.title == fresh.title &&
    old.behaviorHints?.filename == fresh.behaviorHints?.filename
}

/** [old] with every row the new listing names again taken from it, in the order [old] had, and the
 *  rows only the new listing has after them. A row the new listing lost stays as it was. */
internal fun renewedRows(old: List<StreamDto>, fresh: List<StreamDto>): List<StreamDto> {
  val taken = HashSet<Int>()
  val kept = old.map { row ->
    if (!expires(row)) return@map row
    val index = fresh.indices.firstOrNull { it !in taken && sameSource(row, fresh[it]) } ?: return@map row
    taken += index
    fresh[index]
  }
  return kept + fresh.filterIndexed { index, row -> index !in taken && old.none { (it.sourceId.isNotBlank() && it.sourceId == row.sourceId) || sameSource(it, row) } }
}

private fun releaseText(row: StreamDto): String =
  listOfNotNull(row.name, row.title, row.description, row.behaviorHints?.filename).joinToString(" ")

private val RANGE_SEPARATORS = Regex("[^\\p{L}\\p{N}+]+")
private val DOLBY_VISION = Regex(" (dv|dovi|dolby ?vision) ")
private val HDR10_PLUS = Regex(" hdr10(\\+|p|plus| plus) ")
private val HLG = Regex(" hlg ")
private val HDR = Regex(" hdr(10)?\\+? ")

/** The picture's range; null is SDR. The server calls every range but Dolby Vision `hdr`, so the
 *  release name says which one it is. */
private fun videoRange(row: StreamDto): String? {
  val read = row.videoFacts?.range
  if (read != null && read != "hdr") return read
  val text = " " + releaseText(row).lowercase().replace(RANGE_SEPARATORS, " ") + " "
  return when {
    read == null && DOLBY_VISION.containsMatchIn(text) -> "dolbyVision"
    HDR10_PLUS.containsMatchIn(text) -> "hdr10+"
    HLG.containsMatchIn(text) -> "hlg"
    read != null || HDR.containsMatchIn(text) -> "hdr"
    else -> null
  }
}

/** True when a list read since the lookup began names anything of the addon or library [gone] came
 *  from. Without it the origin may only be paused, and the version still be there. */
internal fun originAnswered(gone: StreamDto, fresh: List<StreamDto>): Boolean = fresh.any { row ->
  val library = gone.remoteItem?.libraryId
  if (library != null) row.remoteItem?.libraryId == library
  else !gone.addonKey.isNullOrBlank() && row.remoteItem == null && row.addonKey == gone.addonKey
}

/**
 * The version that may stand in for [gone] when no list names it any more: the same resolution and
 * range, speaking the language in [heard] when [gone] did and all of its languages otherwise. A row
 * whose language or resolution is not known is never taken, on either side. The same addon goes
 * first, then the size closest to [gone]'s, then the order of [rows]. An online film neither gets one nor
 * stands in: it is another kind of source, which the viewer picks.
 */
internal fun similarSource(gone: StreamDto, rows: List<StreamDto>, heard: String?): StreamDto? {
  if (gone.kind == ONLINE_KIND) return null
  val spoken = Streams.streamLanguages(gone)
  val wanted = if (heard != null && heard in spoken) listOf(heard) else spoken
  val resolution = videoResolution(gone.videoFacts?.heightPixels, releaseText(gone))
  if (wanted.isEmpty() || resolution == null) return null
  val size = Streams.streamSize(gone)
  return rows.filter { row ->
    row.playable && row.sourceId.isNotBlank() && row.sourceId != gone.sourceId && !sameSource(gone, row) &&
      row.kind != ONLINE_KIND && !Streams.isLocalStream(row) && !Streams.uncachedDebrid(row) &&
      videoResolution(row.videoFacts?.heightPixels, releaseText(row)) == resolution &&
      videoRange(row) == videoRange(gone) &&
      Streams.streamLanguages(row).containsAll(wanted)
  }.minWithOrNull(
    compareBy<StreamDto> { it.addonKey != gone.addonKey || it.remoteItem?.libraryId != gone.remoteItem?.libraryId }
      .thenBy { row -> Streams.streamSize(row)?.let { found -> size?.let { abs(ln(found / it)) } } ?: Double.MAX_VALUE },
  )
}
