package cz.stremiooffline.tv.data

import android.content.Context
import androidx.compose.runtime.Composable
import androidx.compose.ui.res.stringResource
import cz.stremiooffline.tv.R

/** English stand-in where a caller is not in composition. Only the unknown label differs by language. */
const val UNKNOWN_MEDIA_SERVER_LABEL = "Media server"

/** Known kinds match case-insensitively, as the TV library caption already did. The server sends lowercase. */
fun mediaServerLabel(provider: String?, unknownLabel: String): String = when (provider?.lowercase()) {
  "jellyfin" -> "Jellyfin"
  "emby" -> "Emby"
  "plex" -> "Plex"
  else -> unknownLabel
}

@Composable
fun mediaServerLabel(provider: String?): String =
  mediaServerLabel(provider, stringResource(R.string.media_server_provider_unknown))

fun mediaServerLabel(context: Context, provider: String?): String =
  mediaServerLabel(provider, context.getString(R.string.media_server_provider_unknown))

/** A blank provider is omitted. A non-blank unknown kind reads as [unknownLabel]. */
fun mediaServerJoinedLabel(provider: String?, name: String?, unknownLabel: String): String {
  val kind = provider?.takeIf { it.isNotBlank() }?.let { mediaServerLabel(it, unknownLabel) }
  return listOfNotNull(kind, name?.takeIf { it.isNotBlank() }).joinToString(" · ")
}
