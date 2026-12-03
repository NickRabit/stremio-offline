package cz.stremiooffline.tv.data

import kotlinx.serialization.Serializable

@Serializable
data class FollowByMetaDto(val follow: FollowDto? = null)

@Serializable
data class FollowDto(
  val id: String = "",
  val type: String? = null,
  val metaId: String? = null,
  val name: String? = null,
  val enabled: Boolean = true,
  val nextEpisode: FollowEpisodeViewDto? = null,
  val downloads: FollowDownloadsDto = FollowDownloadsDto(),
  val autoDownload: FollowAutoDownloadDto? = null,
)

@Serializable
data class FollowEpisodeViewDto(
  val season: Int = 0,
  val episode: Int = 0,
  val released: String? = null,
)

@Serializable
data class FollowAutoDownloadDto(
  val startMode: String? = null,
  val startSeason: Int? = null,
  val startEpisode: Int? = null,
  val aheadCount: Int? = null,
  val graceDays: Int? = null,
  val selection: FollowSelectionDto = FollowSelectionDto(),
  val sourceProfile: FollowSourceProfileDto? = null,
)

@Serializable
data class FollowSelectionDto(
  val targetSettings: FollowTargetSettingsDto? = null,
  /** The audio language the rule resolved to when the follow was saved; the wait is for it. */
  val audioLanguage: String? = null,
)

@Serializable
data class FollowTargetSettingsDto(
  val libraryId: String? = null,
  /** The folder inside the library and its layout, pinned when the follow was saved. */
  val subfolder: String? = null,
  val layout: String? = null,
)

@Serializable
data class FollowSourceProfileDto(val profileId: String = "", val revision: Int = 0)

@Serializable
data class FollowDownloadsDto(
  val queued: Int = 0,
  val waiting: Int = 0,
  val completed: Int = 0,
)

@Serializable
data class FollowPreviewDto(val count: Int = 0)
