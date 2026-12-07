package cz.stremiooffline.tv.ui.detail

import cz.stremiooffline.tv.data.SeasonRatingsDto
import cz.stremiooffline.tv.data.SeasonRatingEpisodeDto
import cz.stremiooffline.tv.data.TitleSeasonDto
import java.text.NumberFormat
import java.time.LocalDate
import java.time.temporal.ChronoUnit
import java.util.Locale
import kotlin.math.abs

data class RatingCandidate(
  val key: String,
  val episode: Int,
  val released: String?,
  val tmdbEpisodeId: Long? = null,
)

data class EpisodeRating(val rating: Double, val votes: Int)

fun matchSeasonRatings(
  candidates: List<RatingCandidate>,
  answer: SeasonRatingsDto,
): Map<String, EpisodeRating> {
  val dated = candidates.map { candidate -> candidate to calendarDate(candidate.released) }
  val airDates = answer.seasonAirDates.associate { it.episode to calendarDate(it.airDate) }
  val candidateNumbers = candidates.map { it.episode }.toSet()
  val answerNumbers = answer.episodeNumbers.toSet()
  val wholeShaped = candidateNumbers.size == candidates.size &&
    answerNumbers.size == answer.episodeNumbers.size &&
    candidateNumbers.size == answerNumbers.size &&
    candidateNumbers.all(answerNumbers::contains) &&
    dated.all { (candidate, date) ->
      val tmdbDate = airDates[candidate.episode]
      date == null || !airDates.containsKey(candidate.episode) ||
        (tmdbDate != null && withinTolerance(date, tmdbDate))
    }

  val rated = answer.episodes.associateBy { it.episode }
  val matched = candidates.mapIndexedNotNull { index, candidate ->
    rated[candidate.episode]?.let { row -> MatchedCandidate(candidate, row, index, dated[index].second) }
  }
  val confirmed = linkedMapOf<String, EpisodeRating>()
  var failed = 0

  for ((candidate, row, index, date) in matched) {
    if (candidate.tmdbEpisodeId != null) {
      if (candidate.tmdbEpisodeId == row.tmdbEpisodeId) {
        confirmed[candidate.key] = EpisodeRating(row.rating, row.votes)
      } else {
        failed += 1
      }
      continue
    }
    if (wholeShaped) {
      confirmed[candidate.key] = EpisodeRating(row.rating, row.votes)
      continue
    }

    val rowDate = calendarDate(row.airDate)
    if (date != null && rowDate != null && !withinTolerance(date, rowDate)) {
      failed += 1
      continue
    }
    if (date == null || rowDate == null) {
      failed += 1
      continue
    }
    val anotherCandidate = dated.withIndex().any { (otherIndex, datedCandidate) ->
      val otherDate = datedCandidate.second
      otherIndex != index && otherDate != null && withinTolerance(otherDate, rowDate)
    }
    val anotherAirDate = answer.seasonAirDates.any { other ->
      if (other.episode == candidate.episode) return@any false
      val otherDate = calendarDate(other.airDate)
      otherDate != null && withinTolerance(otherDate, date)
    }
    if (anotherCandidate || anotherAirDate) {
      failed += 1
      continue
    }
    confirmed[candidate.key] = EpisodeRating(row.rating, row.votes)
  }

  return if (failed * 2 > matched.size) emptyMap() else confirmed
}

fun ratingText(rating: Double, locale: Locale): String =
  NumberFormat.getNumberInstance(locale).apply {
    minimumFractionDigits = 1
    maximumFractionDigits = 1
    isGroupingUsed = false
  }.format(rating)

fun List<TitleSeasonDto>.seasonPosterMap(): Map<Int, String> =
  mapNotNull { season -> season.poster?.takeIf(String::isNotBlank)?.let { season.season to it } }.toMap()

private data class MatchedCandidate(
  val candidate: RatingCandidate,
  val row: SeasonRatingEpisodeDto,
  val index: Int,
  val date: LocalDate?,
)

private fun calendarDate(value: String?): LocalDate? {
  val date = value?.take(10) ?: return null
  if (!Regex("^\\d{4}-\\d{2}-\\d{2}$").matches(date)) return null
  return runCatching { LocalDate.parse(date) }.getOrNull()
}

private fun withinTolerance(left: LocalDate, right: LocalDate): Boolean =
  abs(ChronoUnit.DAYS.between(left, right)) <= 2
