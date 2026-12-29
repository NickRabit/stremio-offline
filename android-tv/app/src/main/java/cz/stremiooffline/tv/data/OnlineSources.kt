package cz.stremiooffline.tv.data

import android.media.MediaDrm
import java.util.UUID
import kotlinx.serialization.Serializable

/** The handle of a film that plays only while its service is online. It names no address. */
@Serializable
data class OnlineHandleDto(val kind: String = "", val drm: List<String> = listOf(WIDEVINE))

/** What `POST /api/online` answers: addresses on this server only. */
@Serializable
internal data class OnlineStartDto(val id: String, val manifestUrl: String, val licenseUrl: String)

@Serializable
internal data class OnlineStartRequest(val sourceId: String, val drm: String)

const val ONLINE_KIND = "online"
const val WIDEVINE = "widevine"

/** Marks the source and the playback of an online film, which have their own place on the server. */
private const val ONLINE_ID = "online:"

internal fun onlineId(id: String): String = ONLINE_ID + id

/** The server's own id of an online film, or null for everything else. */
internal fun serverOnlineId(id: String): String? = id.takeIf { it.startsWith(ONLINE_ID) }?.removePrefix(ONLINE_ID)

private val WIDEVINE_UUID = UUID.fromString("edef8ba9-79d6-4ace-a3c8-27dcd51d21ed")

/** Whether this television has the protection these films come in; it never changes. */
internal val deviceHasWidevine: Boolean by lazy {
  runCatching { MediaDrm.isCryptoSchemeSupported(WIDEVINE_UUID) }.getOrDefault(false)
}

/**
 * Listed online films turned into sources to pick where this television can play them. The server
 * leaves the handle out while playing them is switched off, and then nothing changes here.
 */
internal fun offerOnline(streams: List<StreamDto>, protectedPlayback: () -> Boolean): List<StreamDto> {
  fun playable(stream: StreamDto) = stream.online?.let { it.kind == "online-drm" && WIDEVINE in it.drm } == true && stream.sourceId.isNotBlank()
  if (streams.none(::playable) || !protectedPlayback()) return streams
  return streams.map { stream ->
    if (playable(stream)) stream.copy(sourceId = onlineId(stream.sourceId), kind = ONLINE_KIND, playable = true, capabilities = RemoteCapabilitiesDto()) else stream
  }
}
