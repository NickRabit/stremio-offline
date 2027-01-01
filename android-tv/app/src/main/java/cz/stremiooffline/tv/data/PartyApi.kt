package cz.stremiooffline.tv.data

import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.serialization.Serializable

/** Watching one title together with others. The server keeps the time line, this device follows it. */
interface PartyApi {
  /** What the server tells this member. The flow ends with the connection and throws an [ApiError]
   *  that carries the status when the server refuses it. */
  fun partyEvents(id: String): Flow<PartyEvent> = flow { throw ApiError(ApiFailure.NotFound, status = 404) }

  /** The server's clock, in milliseconds. */
  suspend fun liveClock(): Long = throw ApiError(ApiFailure.Generic)

  /** Fails on a server that does not know parties. */
  suspend fun partiesKnown(): Unit = throw ApiError(ApiFailure.NotFound, status = 404)

  suspend fun startParty(title: LiveTitle, source: String?, position: Double): PartyStartedDto = throw ApiError(ApiFailure.Generic)

  suspend fun joinParty(nonce: String): String = throw ApiError(ApiFailure.Generic)

  suspend fun partyCode(id: String): PartyCodeDto = throw ApiError(ApiFailure.Generic)

  suspend fun commandParty(id: String, command: PartyCommand): Unit = throw ApiError(ApiFailure.Generic)

  suspend fun controlParty(id: String, hostOnly: Boolean): Unit = throw ApiError(ApiFailure.Generic)

  suspend fun reportToParty(id: String, revision: Int, status: PartyStatus, duration: Double?, position: Double? = null): Unit = throw ApiError(ApiFailure.Generic)

  suspend fun leaveParty(id: String): Unit = throw ApiError(ApiFailure.Generic)

  /** The party the progress sent from now on belongs to: one device of an account records it. */
  fun reportForParty(id: String?) = Unit

  /** Waits until the progress already on its way for a party has arrived. */
  suspend fun partyReportsSent() = Unit
}

enum class PartyStatus(val wire: String) { Loading("loading"), Ready("ready"), Stalled("stalled"), Apart("apart") }

sealed interface PartyCommand {
  data object Pause : PartyCommand
  data object Resume : PartyCommand
  /** [revision] is the place the command was made against; an older one is refused. */
  data class Seek(val revision: Int, val position: Double) : PartyCommand
  data class Next(val revision: Int) : PartyCommand
}

sealed interface PartyEvent {
  data class View(val party: PartyDto) : PartyEvent
  data class End(val reason: String) : PartyEvent
}

@Serializable
data class PartyTimelineDto(val revision: Int, val state: String, val position: Double, val at: Long) {
  val playing: Boolean get() = state == "playing"
  val waiting: Boolean get() = state == "waiting"
  val paused: Boolean get() = state == "paused"
}

@Serializable
data class LiveTitleDto(
  val kind: String,
  val type: String? = null,
  val id: String? = null,
  val season: Int? = null,
  val episode: Int? = null,
  val path: String? = null,
  val libraryId: String? = null,
  val itemId: String? = null,
) {
  fun title(): LiveTitle? = when (kind) {
    "title" -> if (type != null && id != null) LiveTitle.Title(type, id, season, episode) else null
    "file" -> path?.let(LiveTitle::File)
    "remote" -> if (libraryId != null && itemId != null) LiveTitle.Remote(libraryId, itemId) else null
    else -> null
  }

  companion object {
    fun of(title: LiveTitle): LiveTitleDto = when (title) {
      is LiveTitle.Title -> LiveTitleDto("title", type = title.type, id = title.id, season = title.season, episode = title.episode)
      is LiveTitle.File -> LiveTitleDto("file", path = title.path)
      is LiveTitle.Remote -> LiveTitleDto("remote", libraryId = title.libraryId, itemId = title.itemId)
    }
  }
}

@Serializable
data class PartyTitleDto(val title: LiveTitleDto, val name: String = "", val episode: String? = null, val poster: String? = null) {
  val label: String get() = listOfNotNull(name.takeIf(String::isNotBlank), episode?.takeIf(String::isNotBlank)).joinToString(" · ")
}

@Serializable
data class PartyMemberDto(
  val id: String,
  val name: String,
  /** Told only to its own account, when that one is here on more than one. */
  val device: String? = null,
  val you: Boolean = false,
  val host: Boolean = false,
  val child: Boolean = false,
  val status: String = "loading",
)

@Serializable
data class PartyDeedDto(val seq: Int, val by: String, val deed: String)

/** What the server tells one member about its party. */
@Serializable
data class PartyDto(
  val id: String,
  val host: Boolean = false,
  val canControl: Boolean = false,
  val canInvite: Boolean = false,
  /** `all` or `host`. */
  val control: String = "all",
  /** The title the way this account opens it. */
  val own: PartyTitleDto,
  val source: String? = null,
  val next: String? = null,
  val timeline: PartyTimelineDto,
  /** The length of the host's version, to tell a different cut. */
  val duration: Double? = null,
  val waitingFor: List<String> = emptyList(),
  val members: List<PartyMemberDto> = emptyList(),
  val last: PartyDeedDto? = null,
  val now: Long = 0,
) {
  /** Somebody who only lost the connection is nobody to be in step with. */
  val alone: Boolean get() = members.all { it.you || it.status == "lost" }
}

@Serializable
data class PartyStartedDto(val id: String, val code: String, val expiresIn: Int)

@Serializable
data class PartyCodeDto(val code: String, val expiresIn: Int)

@Serializable
internal data class PartyIdDto(val id: String)

@Serializable
internal data class PartyClockDto(val now: Long)

@Serializable
internal data class PartyEndDto(val reason: String = "ended")

@Serializable
internal data class PartyStartBody(val title: LiveTitleDto, val source: String? = null, val position: Double)

@Serializable
internal data class PartyJoinBody(val nonce: String)

@Serializable
internal data class PartyCommandBody(val action: String, val revision: Int? = null, val position: Double? = null)

@Serializable
internal data class PartyControlBody(val control: String)

@Serializable
internal data class PartyReportBody(val revision: Int, val status: String, val duration: Double? = null, val position: Double? = null)

internal fun partyEvent(event: String, data: String): PartyEvent? = when (event) {
  "party" -> PartyEvent.View(ApiJson.decodeFromString(PartyDto.serializer(), data))
  "party-end" -> PartyEvent.End(ApiJson.decodeFromString(PartyEndDto.serializer(), data).reason)
  else -> null
}
