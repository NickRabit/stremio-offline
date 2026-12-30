package cz.stremiooffline.tv.data

import android.content.Context
import android.hardware.display.DisplayManager
import android.media.MediaCodecInfo.CodecCapabilities
import android.media.MediaCodecInfo.CodecProfileLevel
import android.media.MediaCodecList
import android.media.MediaDrm
import android.os.Build
import android.view.Display
import java.util.UUID
import kotlinx.serialization.Serializable

/** The handle of a film that plays only while its service is online. It names no address. */
@Serializable
data class OnlineHandleDto(val kind: String = "", val drm: List<String> = listOf(WIDEVINE), val variants: List<OnlineVariantDto> = emptyList())

/** One way the film comes: a protection and the format of its description. */
@Serializable
data class OnlineVariantDto(val drm: String = "", val protocol: String = "")

/** What this television can show, for the addon to pick the form of the film by; what is not said is not had. */
@Serializable
data class OnlineDeviceDto(val secure: Boolean? = null, val hevc: Boolean? = null, val hdr: List<String>? = null)

/** What `POST /api/online` answers: addresses on this server only. */
@Serializable
internal data class OnlineStartDto(val id: String, val manifestUrl: String, val licenseUrl: String)

@Serializable
internal data class OnlineStartRequest(val sourceId: String, val drm: String, val protocol: String? = null, val device: OnlineDeviceDto? = null)

const val ONLINE_KIND = "online"
const val WIDEVINE = "widevine"
private const val DASH = "dash"
private const val HLS = "hls"

/** Marks the source and the playback of an online film, which have their own place on the server. */
private const val ONLINE_ID = "online:"

internal fun onlineId(id: String): String = ONLINE_ID + id

/** The server's own id of an online film, or null for everything else. */
internal fun serverOnlineId(id: String): String? = id.takeIf { it.startsWith(ONLINE_ID) }?.removePrefix(ONLINE_ID)

/** A film described in HLS says so in its id, because playback starts from the id alone. */
private const val IN_HLS = "$HLS:"

internal fun onlineStart(id: String, device: OnlineDeviceDto?): OnlineStartRequest =
  if (id.startsWith(IN_HLS)) OnlineStartRequest(id.removePrefix(IN_HLS), WIDEVINE, HLS, device) else OnlineStartRequest(id, WIDEVINE, device = device)

private val WIDEVINE_UUID = UUID.fromString("edef8ba9-79d6-4ace-a3c8-27dcd51d21ed")

/** Whether this television has the protection these films come in; it never changes. */
internal val deviceHasWidevine: Boolean by lazy {
  runCatching { MediaDrm.isCryptoSchemeSupported(WIDEVINE_UUID) }.getOrDefault(false)
}

/** The keys and the picture stay in the television's hardware, which services want for more than 720p. */
private val secureWidevine: Boolean by lazy {
  runCatching {
    val drm = MediaDrm(WIDEVINE_UUID)
    try { drm.getPropertyString("securityLevel") == "L1" } finally { @Suppress("DEPRECATION") drm.release() }
  }.getOrDefault(false)
}

/** What this television shows; the app says how to find out as it starts, because the screen needs its context. */
internal object TelevisionPicture {
  @Volatile var read: () -> OnlineDeviceDto? = { null }
}

/** Asked anew for every film: the screen behind a box can change. */
internal fun onlineDevice(context: Context): OnlineDeviceDto? =
  if (deviceHasWidevine && secureWidevine) protectedPicture(context) else null

/** The screen and the decoders for protected films, on a television whose protection is in hardware. */
internal fun protectedPicture(context: Context): OnlineDeviceDto {
  // The regular list leaves out decoders that do nothing but protected films, which many televisions have.
  val decoders = runCatching { MediaCodecList(MediaCodecList.ALL_CODECS).codecInfos.filter { !it.isEncoder } }.getOrDefault(emptyList())
  fun decodes(type: String, profile: Int? = null) = decoders.any { codec ->
    codec.supportedTypes.any { it.equals(type, ignoreCase = true) } && runCatching {
      val able = codec.getCapabilitiesForType(type)
      // One that works only with the sound tied to the picture is never used by the player here.
      able.isFeatureSupported(CodecCapabilities.FEATURE_SecurePlayback) && !able.isFeatureRequired(CodecCapabilities.FEATURE_TunneledPlayback) && (profile == null || able.profileLevels.any { it.profile == profile })
    }.getOrDefault(false)
  }
  @Suppress("DEPRECATION")
  val screen = runCatching {
    context.getSystemService(DisplayManager::class.java)?.getDisplay(Display.DEFAULT_DISPLAY)?.hdrCapabilities?.supportedHdrTypes?.toSet()
  }.getOrNull().orEmpty()
  return onlineDeviceOf(
    hevc = decodes("video/hevc"),
    hdr10 = Display.HdrCapabilities.HDR_TYPE_HDR10 in screen && decodes("video/hevc", CodecProfileLevel.HEVCProfileMain10),
    // The profile online services send, which nothing but a Dolby Vision decoder can show.
    dolbyVision = Display.HdrCapabilities.HDR_TYPE_DOLBY_VISION in screen && decodes("video/dolby-vision", CodecProfileLevel.DolbyVisionProfileDvheStn),
  )
}

/** For a television that keeps the keys in hardware. HDR comes in HEVC only. */
internal fun onlineDeviceOf(hevc: Boolean, hdr10: Boolean, dolbyVision: Boolean) = OnlineDeviceDto(
  secure = true,
  hevc = true.takeIf { hevc },
  hdr = listOfNotNull("hdr10".takeIf { hdr10 }, "dolby-vision".takeIf { dolbyVision }).takeIf { hevc && it.isNotEmpty() },
)

/** HLS says only in its lists which encryption it has, and Android 7.0 lacks the one most films in it use. */
private val hlsUnderWidevine get() = Build.VERSION.SDK_INT >= Build.VERSION_CODES.N_MR1

/**
 * Listed online films turned into sources to pick where this television can play them. The server
 * leaves the handle out while playing them is switched off, and then nothing changes here.
 */
internal fun offerOnline(streams: List<StreamDto>, hls: Boolean = hlsUnderWidevine, protectedPlayback: () -> Boolean): List<StreamDto> {
  /** How the film comes for this television, or null when it does not. Older handles name a protection only. */
  fun protocol(stream: StreamDto): String? = stream.online?.takeIf { it.kind == "online-drm" && stream.sourceId.isNotBlank() }?.let { film ->
    if (film.variants.isEmpty()) DASH.takeIf { WIDEVINE in film.drm }
    else listOfNotNull(DASH, HLS.takeIf { hls }).firstOrNull { OnlineVariantDto(WIDEVINE, it) in film.variants }
  }
  if (streams.none { protocol(it) != null } || !protectedPlayback()) return streams
  return streams.map { stream ->
    val protocol = protocol(stream) ?: return@map stream
    val id = if (protocol == HLS) IN_HLS + stream.sourceId else stream.sourceId
    stream.copy(sourceId = onlineId(id), kind = ONLINE_KIND, playable = true, capabilities = RemoteCapabilitiesDto())
  }
}
