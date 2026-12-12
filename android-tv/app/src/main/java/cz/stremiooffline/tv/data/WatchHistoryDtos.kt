package cz.stremiooffline.tv.data

import kotlinx.serialization.Serializable

@Serializable
data class WatchedTitleDto(
  val enabled: Boolean = false,
  val type: String? = null,
  val id: String? = null,
  val watched: Boolean? = null,
  val plays: Int? = null,
  val floor: WatchedPointDto? = null,
  val pointer: WatchedPointDto? = null,
  val episodes: List<WatchedEpisodeDto> = emptyList(),
)

@Serializable
data class WatchedEpisodeDto(
  val season: Int = 0,
  val episode: Int = 0,
  val watched: Boolean = false,
  val plays: Int = 0,
  val source: String? = null,
)

@Serializable
data class WatchedPointDto(
  val season: Int = 0,
  val episode: Int = 0,
)

@Serializable
data class MarkWatchedDto(
  val type: String,
  val id: String,
  val scope: String,
  val season: Int? = null,
  val episode: Int? = null,
  val watched: Boolean,
  val episodes: List<MarkEpisodeDto>? = null,
)

/** One numbered episode a library series' mark expands over; no defaults, so season 0 travels too. */
@Serializable
data class MarkEpisodeDto(
  val season: Int,
  val episode: Int,
)
