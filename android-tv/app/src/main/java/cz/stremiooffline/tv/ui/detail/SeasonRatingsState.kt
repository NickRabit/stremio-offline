package cz.stremiooffline.tv.ui.detail

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.platform.LocalConfiguration
import cz.stremiooffline.tv.data.SeasonRatingsDto
import cz.stremiooffline.tv.data.TvApi
import cz.stremiooffline.tv.data.VideoDto
import cz.stremiooffline.tv.ui.catalog.CatalogueNextBridge
import cz.stremiooffline.tv.ui.catalog.CatalogueNextOffer
import cz.stremiooffline.tv.ui.catalog.catalogueEpisodeAfter
import kotlinx.coroutines.CancellationException

private const val RatingsCacheTtlMs = 60 * 60 * 1000L
private const val RatingsCacheSize = 64

private data class CachedSeasonRatings(val answer: SeasonRatingsDto, val at: Long)

private val seasonRatingsCache = linkedMapOf<String, CachedSeasonRatings>()

private fun cachedSeasonRatings(key: String, now: Long = System.currentTimeMillis()): SeasonRatingsDto? =
  synchronized(seasonRatingsCache) {
    val entry = seasonRatingsCache[key]
    if (entry == null) return@synchronized null
    if (now - entry.at < RatingsCacheTtlMs) return@synchronized entry.answer
    seasonRatingsCache.remove(key)
    null
  }

private fun rememberSeasonRatings(key: String, answer: SeasonRatingsDto) {
  synchronized(seasonRatingsCache) {
    seasonRatingsCache.remove(key)
    seasonRatingsCache[key] = CachedSeasonRatings(answer, System.currentTimeMillis())
    while (seasonRatingsCache.size > RatingsCacheSize) {
      seasonRatingsCache.remove(seasonRatingsCache.keys.first())
    }
  }
}

@Composable
fun rememberSeasonRatings(
  api: TvApi,
  seriesId: String?,
  season: Int?,
  enabled: Boolean,
): SeasonRatingsDto? {
  val key = if (enabled && seriesId != null && season != null) "$seriesId:$season" else null
  val state = produceState<Pair<String?, SeasonRatingsDto?>>(
    initialValue = key to key?.let(::cachedSeasonRatings),
    seriesId,
    season,
    enabled,
  ) {
    if (key == null) {
      value = null to null
      return@produceState
    }
    val requestSeriesId = seriesId ?: return@produceState
    val requestSeason = season ?: return@produceState
    cachedSeasonRatings(key)?.let {
      value = key to it
      return@produceState
    }
    value = key to null
    val answer = try {
      api.seasonRatings(requestSeriesId, requestSeason).also { rememberSeasonRatings(key, it) }
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (_: Exception) {
      null
    }
    value = key to answer
  }
  return state.value.takeIf { it.first == key }?.second ?: key?.let(::cachedSeasonRatings)
}

@Composable
fun rememberEpisodeRatings(
  api: TvApi,
  seriesId: String?,
  season: Int?,
  videos: List<VideoDto>,
  enabled: Boolean,
): Map<String, EpisodeRating> {
  val answer = rememberSeasonRatings(api, seriesId, season, enabled)
  return remember(answer, season, videos) {
    if (answer == null || season == null) {
      emptyMap()
    } else {
      matchSeasonRatings(
        candidates = videos.mapNotNull { video ->
          val id = video.id ?: return@mapNotNull null
          val episode = video.episode ?: return@mapNotNull null
          if (video.season != season) return@mapNotNull null
          RatingCandidate(id, episode, video.released)
        },
        answer = answer,
      )
    }
  }
}

@Composable
fun CatalogueNextOfferEffect(
  api: TvApi,
  bridge: CatalogueNextBridge?,
  seriesId: String,
  videos: List<VideoDto>,
  currentVideo: VideoDto?,
  enabled: Boolean,
  hideSpoilers: Boolean,
  offerKey: Any?,
  offer: (VideoDto, String?) -> CatalogueNextOffer,
) {
  val next = remember(videos, currentVideo) { catalogueEpisodeAfter(videos, currentVideo) }
  val ratings = rememberEpisodeRatings(api, seriesId, next?.season, videos, enabled)
  val rating = next?.id
    ?.takeUnless { hideSpoilers }
    ?.let(ratings::get)
    ?.let { ratingText(it.rating, LocalConfiguration.current.locales[0]) }
  val currentOffer by rememberUpdatedState(offer)
  LaunchedEffect(bridge, next, rating, offerKey) {
    if (bridge == null) return@LaunchedEffect
    bridge.offer = next?.let { currentOffer(it, rating) }
  }
}
