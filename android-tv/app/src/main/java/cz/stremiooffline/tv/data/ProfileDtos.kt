package cz.stremiooffline.tv.data

import kotlinx.serialization.Serializable

@Serializable
data class AvatarDto(
  val kind: String = "",
  val id: String? = null,
  val url: String? = null,
)

@Serializable
data class ProfileDto(
  val id: String,
  val username: String,
  val unlock: String,
  val current: Boolean = false,
  val pinLocked: Boolean = false,
  val avatar: AvatarDto? = null,
  val expired: Boolean = false,
)

@Serializable
data class ProfilesDto(
  val profiles: List<ProfileDto> = emptyList(),
  val canAdd: Boolean = false,
  val canSignOut: Boolean = false,
  val canRemove: Boolean = false,
)

@Serializable
data class SwitchProfileRequest(
  val id: String,
  val pin: String? = null,
  val password: String? = null,
)

@Serializable
data class SwitchProfileResponse(
  val username: String = "",
  val language: String? = null,
)
