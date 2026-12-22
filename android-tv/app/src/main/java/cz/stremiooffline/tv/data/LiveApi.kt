package cz.stremiooffline.tv.data

import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject

/** The live channel: what a phone on the same account asks of this television. */
interface LiveApi {
  /** The events of one connection. The flow ends with the connection and throws an [ApiError]
   *  that carries the status when the server refuses it. */
  fun liveEvents(): Flow<LiveEvent> = flow { throw ApiError(ApiFailure.NotFound, status = 404) }

  suspend fun liveReply(id: String, result: LiveResult, state: LiveStateDto?): Unit = throw ApiError(ApiFailure.Generic)

  suspend fun liveReport(state: LiveStateDto?): Unit = throw ApiError(ApiFailure.Generic)
}

enum class LiveResult(val wire: String) { Here("here"), Accepted("accepted"), Busy("busy"), Refused("refused") }

sealed interface LiveTitle {
  data class Title(val type: String, val id: String, val season: Int? = null, val episode: Int? = null) : LiveTitle
  data class File(val path: String) : LiveTitle
  data class Remote(val libraryId: String, val itemId: String) : LiveTitle
}

/** A track choice the phone made: a language, off, or nothing chosen (null in [LiveEvent.Play]). */
data class LiveSubtitle(val language: String?)

sealed interface LiveAction {
  data object Pause : LiveAction
  data object Resume : LiveAction
  data object Next : LiveAction
  data object Stop : LiveAction
  data class Seek(val position: Double) : LiveAction
  data class Skip(val seconds: Double) : LiveAction
  data class Audio(val track: String) : LiveAction
  data class Subtitle(val track: String?) : LiveAction
  data class Source(val source: String) : LiveAction
}

sealed interface LiveEvent {
  data object Hello : LiveEvent
  data class Watched(val on: Boolean) : LiveEvent
  data class Probe(val id: String) : LiveEvent
  data class Play(
    val id: String,
    val title: LiveTitle,
    val source: String? = null,
    val position: Double? = null,
    val audio: String? = null,
    val subtitle: LiveSubtitle? = null,
    val replace: Boolean = false,
    val from: String? = null,
  ) : LiveEvent
  data class Command(val id: String, val playId: String, val action: LiveAction) : LiveEvent
  /** A place in a party, which the television takes with [nonce] by itself. */
  data class Join(val id: String, val nonce: String, val replace: Boolean = false, val from: String? = null) : LiveEvent
}

@Serializable
data class LiveTrackDto(val id: String, val label: String)

@Serializable
data class LiveSourceDto(val id: String, val label: String, val detail: String? = null)

@Serializable
data class LiveStateDto(
  val playId: String,
  val phase: String,
  val title: String = "",
  val poster: String? = null,
  val position: Double = 0.0,
  val duration: Double = 0.0,
  /** A seek is on its way and [position] is its target. */
  val moving: Boolean = false,
  val speed: Double = 1.0,
  val next: String? = null,
  val audio: List<LiveTrackDto> = emptyList(),
  val audioTrack: String? = null,
  val subtitles: List<LiveTrackDto> = emptyList(),
  val subtitleTrack: String? = null,
  val sources: List<LiveSourceDto> = emptyList(),
  val source: String? = null,
  val lastCommand: String? = null,
)

@Serializable
internal data class LiveReportBody(val state: LiveStateDto?)

@Serializable
internal data class LiveReplyBody(val id: String, val result: String, val state: LiveStateDto?)

/** Puts the lines of an event stream together. A comment (the heartbeat) and an event this app
 *  does not know give nothing, so a newer server can say more. */
internal class EventParser<T : Any>(private val parse: (event: String, data: String) -> T?) {
  private var event = ""
  private val data = StringBuilder()

  fun line(line: String): T? {
    when {
      line.isEmpty() -> {
        val parsed = if (event.isEmpty()) null else runCatching { parse(event, data.toString()) }.getOrNull()
        event = ""
        data.setLength(0)
        return parsed
      }
      line.startsWith("event:") -> event = line.substring(6).trim()
      line.startsWith("data:") -> data.append(line.substring(5).trim())
    }
    return null
  }
}

internal object LiveEvents {
  fun parse(event: String, data: String): LiveEvent? {
    val body = ApiJson.parseToJsonElement(data).jsonObject
    return when (event) {
      "hello" -> LiveEvent.Hello
      "watched" -> LiveEvent.Watched(body.text("on") == "true")
      "probe" -> LiveEvent.Probe(body.text("id") ?: return null)
      "play" -> LiveEvent.Play(
        id = body.text("id") ?: return null,
        title = title(body["title"]?.jsonObject ?: return null) ?: return null,
        source = body.text("source"),
        position = body.number("position"),
        audio = body.text("audio"),
        subtitle = if ("subtitle" in body) LiveSubtitle(body.text("subtitle")) else null,
        replace = body.text("replace") == "true",
        from = body.text("from"),
      )
      "command" -> LiveEvent.Command(
        id = body.text("id") ?: return null,
        playId = body.text("playId") ?: return null,
        action = action(body) ?: return null,
      )
      "join" -> LiveEvent.Join(
        id = body.text("id") ?: return null,
        nonce = body.text("nonce") ?: return null,
        replace = body.text("replace") == "true",
        from = body.text("from"),
      )
      else -> null
    }
  }

  private fun title(body: JsonObject): LiveTitle? = when (body.text("kind")) {
    "title" -> LiveTitle.Title(
      type = body.text("type") ?: return null,
      id = body.text("id") ?: return null,
      season = body.whole("season"),
      episode = body.whole("episode"),
    )
    "file" -> body.text("path")?.let(LiveTitle::File)
    "remote" -> LiveTitle.Remote(body.text("libraryId") ?: return null, body.text("itemId") ?: return null)
    else -> null
  }

  private fun action(body: JsonObject): LiveAction? = when (body.text("action")) {
    "pause" -> LiveAction.Pause
    "resume" -> LiveAction.Resume
    "next" -> LiveAction.Next
    "stop" -> LiveAction.Stop
    "seek" -> body.number("position")?.let(LiveAction::Seek)
    "skip" -> body.number("seconds")?.let(LiveAction::Skip)
    "audio" -> body.text("track")?.let(LiveAction::Audio)
    "subtitle" -> LiveAction.Subtitle(body.text("track"))
    "source" -> body.text("source")?.let(LiveAction::Source)
    else -> null
  }

  private fun JsonObject.value(name: String): JsonPrimitive? =
    (this[name] as JsonElement?)?.takeIf { it !is JsonNull } as? JsonPrimitive
  private fun JsonObject.text(name: String): String? = value(name)?.contentOrNull
  private fun JsonObject.number(name: String): Double? = value(name)?.doubleOrNull
  private fun JsonObject.whole(name: String): Int? = value(name)?.intOrNull
}
