package cz.stremiooffline.tv.playback

import androidx.media3.common.C
import androidx.media3.common.Format
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.TrackSelectionOverride
import androidx.media3.common.TrackSelectionParameters
import androidx.media3.common.Tracks
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.HttpDataSource
import androidx.media3.datasource.okhttp.OkHttpDataSource
import androidx.media3.exoplayer.dash.DashMediaSource
import androidx.media3.exoplayer.drm.DefaultDrmSessionManager
import androidx.media3.exoplayer.drm.ExoMediaDrm
import androidx.media3.exoplayer.drm.FrameworkMediaDrm
import androidx.media3.exoplayer.drm.HttpMediaDrmCallback
import androidx.media3.exoplayer.drm.MediaDrmCallback
import androidx.media3.exoplayer.hls.HlsMediaSource
import androidx.media3.exoplayer.source.MediaSource
import androidx.media3.exoplayer.upstream.DefaultLoadErrorHandlingPolicy
import androidx.media3.exoplayer.upstream.LoadErrorHandlingPolicy
import cz.stremiooffline.tv.data.ApiJson
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import java.io.IOException
import java.util.UUID

/**
 * An encrypted film from this server. The picture is decrypted by the television's own Widevine,
 * which gets its licence through the server too; nothing of either is kept.
 */
@UnstableApi
internal fun onlineMediaSource(http: OkHttpClient, manifestUrl: String, licenseUrl: String): MediaSource {
  val network = OkHttpDataSource.Factory(http)
  val drm = DefaultDrmSessionManager.Builder()
    .setUuidAndExoMediaDrmProvider(C.WIDEVINE_UUID, FrameworkMediaDrm.DEFAULT_PROVIDER)
    // Sound and each picture size may have a key of their own.
    .setMultiSession(true)
    .setPlayClearSamplesWithoutKeys(true)
    .setLoadErrorHandlingPolicy(RefusalsAreFinal)
    .build(LicenceDesk(http, licenseUrl))
  val film = MediaItem.fromUri(manifestUrl)
  if (manifestUrl.toHttpUrl().encodedPath.endsWith(".m3u8")) {
    return HlsMediaSource.Factory(network).setAllowChunklessPreparation(true).setDrmSessionManagerProvider { drm }.createMediaSource(film)
  }
  return DashMediaSource.Factory(network).setDrmSessionManagerProvider { drm }.createMediaSource(film)
}

/** Licences come from this server alone, whatever address the film names or an answer points to. */
@UnstableApi
internal class LicenceDesk(http: OkHttpClient, licenseUrl: String) : MediaDrmCallback {
  private val licences = HttpMediaDrmCallback(licenseUrl, true, OkHttpDataSource.Factory(onlyServerOf(http, licenseUrl)))
  // The television's own certificate comes from the maker of the protection.
  private val certificates = HttpMediaDrmCallback(null, OkHttpDataSource.Factory(http))

  override fun executeKeyRequest(uuid: UUID, request: ExoMediaDrm.KeyRequest) = licences.executeKeyRequest(uuid, request)
  override fun executeProvisionRequest(uuid: UUID, request: ExoMediaDrm.ProvisionRequest) = certificates.executeProvisionRequest(uuid, request)
}

internal fun onlyServerOf(http: OkHttpClient, address: String): OkHttpClient {
  val server = address.toHttpUrl()
  return http.newBuilder().followRedirects(false).followSslRedirects(false).addInterceptor { chain ->
    val url = chain.request().url
    if (url.scheme != server.scheme || url.host != server.host || url.port != server.port) throw IOException("A licence is asked for from this server only")
    chain.proceed(chain.request())
  }.build()
}

/** The server has already said no: asking the same again would only be refused again. */
@UnstableApi
internal object RefusalsAreFinal : DefaultLoadErrorHandlingPolicy() {
  override fun getRetryDelayMsFor(info: LoadErrorHandlingPolicy.LoadErrorInfo): Long {
    val status = generateSequence<Throwable>(info.exception) { it.cause }.take(8)
      .filterIsInstance<HttpDataSource.InvalidResponseCodeException>().firstOrNull()?.responseCode
    return if (status != null && status in 400..499) C.TIME_UNSET else super.getRetryDelayMsFor(info)
  }
}

/** The key of the message the server refused an online film with, read out of the answer the player kept. */
@UnstableApi
internal fun onlineRefusal(error: Throwable): String? {
  val answer = generateSequence(error) { it.cause }.take(8).filterIsInstance<HttpDataSource.InvalidResponseCodeException>().firstOrNull() ?: return null
  return runCatching {
    (ApiJson.parseToJsonElement(answer.responseBody.decodeToString()).jsonObject["messageKey"] as? JsonPrimitive)?.contentOrNull
  }.getOrNull()?.takeIf { it.startsWith(PlaybackError.ONLINE_KEYS) }
}

/**
 * What an online film does about a player error; false leaves it to the rules of every other film.
 * A refusal is shown as it is. A licence that did not arrive is asked for once more with a new
 * playback, and a protection that failed by itself cannot be helped by one.
 */
@UnstableApi
internal fun PlaybackController.onOnlineError(error: PlaybackException, details: Map<String, String>): Boolean {
  if (state.value.mode != PlaybackMode.Online) return false
  val refused = onlineRefusal(error)
  when {
    refused != null && refused != PlaybackError.ONLINE_UNAVAILABLE -> onOnlineRefused(refused, details)
    error.errorCode == PlaybackException.ERROR_CODE_DRM_LICENSE_ACQUISITION_FAILED || error.errorCode == PlaybackException.ERROR_CODE_DRM_LICENSE_EXPIRED -> onMediaLost(details)
    error.errorCode in PlaybackException.ERROR_CODE_DRM_UNSPECIFIED until PlaybackException.ERROR_CODE_VIDEO_FRAME_PROCESSOR_INIT_FAILED -> onDecoderError(details)
    else -> return false
  }
  return true
}

@UnstableApi
internal fun PlaybackController.nameOnlineTracks(tracks: Tracks) {
  if (state.value.mode != PlaybackMode.Online || tracks.isEmpty) return
  val online = onlineTracksOf(tracks)
  onOnlineTracks(online.audio.map { it.track }, online.audio.indexOfFirst { it.selected }.coerceAtLeast(0), online.subtitles.map { it.track })
}

@UnstableApi
internal fun onlineTracksOf(tracks: Tracks): OnlineTracks {
  fun rows(type: Int) = onlineRows(tracks.groups.withIndex().filter { (_, group) -> group.type == type && group.isSupported }.map { (position, group) ->
    val format = group.getTrackFormat((0 until group.length).firstOrNull { group.isTrackSelected(it) } ?: playableIn(group).first())
    OnlineTrackGroup(position, trackOf(format), format.roleFlags, group.isSelected)
  })
  return OnlineTracks(rows(C.TRACK_TYPE_AUDIO), rows(C.TRACK_TYPE_TEXT))
}

/** The bitrates of a track this television can play; one group may hold others too. */
@UnstableApi
private fun playableIn(group: Tracks.Group): List<Int> = (0 until group.length).filter { group.isTrackSupported(it) }

@UnstableApi
private fun trackOf(format: Format) = DescriptorTrack(
  language = format.language?.takeIf { it != C.LANGUAGE_UNDETERMINED },
  codec = codecOf(format.sampleMimeType),
  channels = format.channelCount.coerceAtLeast(0),
  title = format.label,
  forced = format.selectionFlags and C.SELECTION_FLAG_FORCED != 0,
  default = format.selectionFlags and C.SELECTION_FLAG_DEFAULT != 0,
  roles = format.roleFlags,
)

/** Plays the chosen sound and subtitles in whatever bitrate the connection carries. */
@UnstableApi
internal fun TrackSelectionParameters.Builder.chooseOnline(tracks: Tracks, state: PlaybackState, subtitleIndex: Int?): TrackSelectionParameters.Builder {
  val online = onlineTracksOf(tracks)
  fun choose(type: Int, position: Int?) {
    if (position == null) clearOverridesOfType(type)
    else tracks.groups[position].let { group -> setOverrideForType(TrackSelectionOverride(group.mediaTrackGroup, playableIn(group))) }
  }
  choose(C.TRACK_TYPE_AUDIO, online.group(online.audio, state.audioTrackIndex).takeIf { state.audioTracks.isNotEmpty() })
  val subtitle = subtitleIndex?.let { online.group(online.subtitles, it) }
  choose(C.TRACK_TYPE_TEXT, subtitle)
  // Before the film names its tracks the first pick is already the viewer's language.
  setPreferredAudioLanguage(normalizeLanguage(state.preferredAudio))
  return setTrackTypeDisabled(C.TRACK_TYPE_TEXT, subtitle == null)
}
