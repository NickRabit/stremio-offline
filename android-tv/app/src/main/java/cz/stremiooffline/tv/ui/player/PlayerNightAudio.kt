package cz.stremiooffline.tv.ui.player

import androidx.compose.runtime.Composable
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import cz.stremiooffline.tv.data.ClientCapabilitiesDto
import cz.stremiooffline.tv.data.TvPreferences
import cz.stremiooffline.tv.playback.PlaybackMode
import cz.stremiooffline.tv.playback.NightAudioProcessor

/**
 * The Night audio switch: the processor the player was built with, and the choice, kept per
 * device like the speed -- a quiet evening is about this room, not the account.
 */
@Stable
class NightAudio internal constructor(on: Boolean, private val store: (Boolean) -> Unit) {
  var on by mutableStateOf(on)
    private set

  var processor by mutableStateOf(NightAudioProcessor().apply { enabled = on })
    private set

  fun toggle() {
    on = !on
    // A player keeps the processor it was built with. The screen rebuilds the player when this
    // changes, so no old and new pipeline ever share one processor.
    processor = NightAudioProcessor().apply { enabled = on }
    store(on)
  }
}

@Composable
fun rememberNightAudio(): NightAudio {
  val context = LocalContext.current
  return remember(context) {
    val preferences = TvPreferences(context)
    NightAudio(preferences.nightAudio) { preferences.nightAudio = it }
  }
}

/**
 * The sound reaches the amplifier as the file carries it, so no processor ever sees it: the TV
 * plays the file itself or the server copies the audio, and the track's codec is one this TV
 * passes through.
 */
fun soundPassesThrough(mode: PlaybackMode?, copyAudio: Boolean, codec: String?, capabilities: ClientCapabilitiesDto): Boolean =
  (mode == PlaybackMode.Direct || copyAudio) && codec != null && codec in capabilities.audioPassthrough
