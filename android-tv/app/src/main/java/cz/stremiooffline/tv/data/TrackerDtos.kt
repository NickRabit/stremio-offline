package cz.stremiooffline.tv.data

import kotlinx.serialization.Serializable

@Serializable
data class TrackerOverviewDto(
  val enabled: Boolean = false,
  val clientIdConfigured: Boolean = false,
  val keyAvailable: Boolean = false,
  val links: List<TrackerLinkDto> = emptyList(),
)

@Serializable
data class TrackerLinkDto(
  val provider: String = "",
  val serviceUserName: String = "",
  val state: String = "ok",
  val linkedAt: String = "",
  val pending: Int = 0,
  val couldNotSend: Int = 0,
  val lastSyncAt: String? = null,
  val syncing: Boolean? = null,
  val imported: Int? = null,
  val skipped: Int? = null,
)

@Serializable
data class TrackerConnectStatusDto(
  val status: String = "none",
  val userCode: String? = null,
  val verificationUrl: String? = null,
  val expiresAt: String? = null,
  val serviceUserName: String? = null,
  val code: String? = null,
)
