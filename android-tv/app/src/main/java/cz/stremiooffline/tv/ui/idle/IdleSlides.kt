package cz.stremiooffline.tv.ui.idle

import cz.stremiooffline.tv.data.HomeCard
import cz.stremiooffline.tv.data.HomeRow
import cz.stremiooffline.tv.data.displayTitle
import cz.stremiooffline.tv.data.yearText

data class IdleSlide(
  val key: String,
  val title: String,
  val year: String?,
  val image: String,
  val card: HomeCard,
)

fun idleSlides(rows: List<HomeRow>, limit: Int = 20): List<IdleSlide> {
  if (limit <= 0) return emptyList()
  val candidates = rows.map { row -> row.items.filter { !it.wide.isNullOrBlank() } }
  val titles = mutableSetOf<String>()
  return buildList {
    var index = 0
    while (size < limit && candidates.any { index < it.size }) {
      for (row in candidates) {
        val card = row.getOrNull(index) ?: continue
        if (!titles.add(card.displayTitle)) continue
        add(
          IdleSlide(
            key = card.key,
            title = card.displayTitle,
            year = card.yearText,
            image = card.wide.orEmpty(),
            card = card,
          ),
        )
        if (size == limit) break
      }
      index++
    }
  }
}
