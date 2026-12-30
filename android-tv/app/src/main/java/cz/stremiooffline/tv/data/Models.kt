package cz.stremiooffline.tv.data

import kotlinx.serialization.Serializable

@Serializable
data class StatusResponse(val status: String? = null, val version: String? = null, val searchEverywhere: Boolean = false)

@Serializable
data class LoginRequest(
  val username: String,
  val password: String,
  val remember: Boolean,
  val deviceName: String? = null,
)

@Serializable
data class LoginResponse(
  val username: String? = null,
  val role: String? = null,
  val mustChangePassword: Boolean = false,
  val twoFactorSetupRequired: Boolean = false,
)

@Serializable
data class MeResponse(
  val setup: Boolean = false,
  val username: String? = null,
  val role: String? = null,
  val language: String? = null,
  val mustChangePassword: Boolean = false,
  val canSwitch: Boolean = false,
  val child: Boolean = false,
  val catalogue: Boolean = false,
  val avatar: AvatarDto? = null,
  val twoFactorSetupRequired: Boolean = false,
  val deviceCredential: Boolean = true,
  val tvUpdateRequest: TvUpdateRequestDto? = null,
)

@Serializable
data class TvUpdateRequestDto(val id: String = "", val expiresAt: Long = 0)

@Serializable
data class SettingsResponse(
  val startView: String? = null,
  val uiLanguage: String? = null,
  val audioLanguage: String? = null,
  val secondAudioLanguage: String? = null,
  val subtitleLanguage: String? = null,
  val secondSubtitleLanguage: String? = null,
  val subtitleMenuPreferredOnly: Boolean = false,
  val streamSort: String? = null,
  val streamSortAway: String? = null,
  val realDebridConfigured: Boolean = false,
  val downloadSourceProfile: String? = null,
  val followSourceProfile: String? = null,
  val upNextAt: String? = null,
  val stillWatching: String? = null,
  val skipSegmentsAuto: Boolean = false,
  val subtitleAutoSync: Boolean = false,
  /** Ask in the player whether an audio track of an unnamed language is understood. */
  val askUnderstood: Boolean = false,
  val hideSpoilers: Boolean = false,
  val skipBackSubtitles: Boolean = true,
  val resumeOpen: String? = null,
  /** The account's subtitle look; absent is the default look. */
  val subtitleStyle: SubtitleStyleDto? = null,
  /** The look while HDR or Dolby Vision plays; absent follows [subtitleStyle]. */
  val subtitleStyleHdr: SubtitleStyleDto? = null,
)

/** One saved subtitle look as the server sends it (`server/src/subtitle-style.ts`). The player
 *  normalises it field by field, so a value this app does not know takes that field's default. */
@Serializable
data class SubtitleStyleDto(
  val size: Int = 100,
  val color: String = "white",
  val textOpacity: Int = 100,
  val background: String = "none",
  val backgroundOpacity: Int = 75,
  val edge: String = "shadow",
  val position: Int = 0,
)

/** One content language `GET /api/languages` offers. The name is the server's Czech label
 *  and is never shown: the TV picks for the code the way the web does. */
@Serializable
data class LanguageDto(val code: String = "", val name: String? = null)

@Serializable
data class ErrorVars(val seconds: Int? = null)

@Serializable
data class LogoutResponse(val remaining: Int? = null)

@Serializable
data class ErrorBody(
  val error: String? = null,
  val messageKey: String? = null,
  val vars: ErrorVars? = null,
  val challenge: String? = null,
)

/** One `GET /api/libraries` entry. `writable` arrives only from a server that can say whether
 *  this account may queue a download there; an older one leaves it null. */
@Serializable
data class LibraryDto(
  val id: String = "",
  val name: String = "",
  val type: String = "",
  val enabled: Boolean = true,
  val readOnly: Boolean = false,
  val unreachable: Boolean = false,
  val writable: Boolean? = null,
  val defaultMovie: Boolean = false,
  val defaultSeries: Boolean = false,
) {
  /** True when this account may queue a download here. Without the field, the older-server rule
   *  is "visible, enabled and not read-only", which is what the spec allows the TV to assume. */
  val canWrite: Boolean get() = writable ?: (enabled && !readOnly && !unreachable)
}
