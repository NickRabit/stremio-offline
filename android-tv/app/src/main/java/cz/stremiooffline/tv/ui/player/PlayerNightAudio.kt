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
 * The Boost dialogue and Even out loudness switches: the processor the player was built with, and
 * the choices, kept per device like the speed -- a quiet evening is about this room, not the
 * account.
 */
@Stable
class NightAudio internal constructor(private val preferences: TvPreferences) {
  var dialogueBoost by mutableStateOf(preferences.dialogueBoost)
    private set

  var loudnessLevel by mutableStateOf(preferences.loudnessLevel)
    private set

  var processor by mutableStateOf(newProcessor())
    private set

  fun rebuild() {
    processor = newProcessor()
  }

  fun toggleDialogueBoost() {
    dialogueBoost = !dialogueBoost
    preferences.dialogueBoost = dialogueBoost
    processor = newProcessor()
  }

  fun toggleLoudnessLevel() {
    loudnessLevel = !loudnessLevel
    preferences.loudnessLevel = loudnessLevel
    processor = newProcessor()
  }

  // A player keeps the processor it was built with. The screen rebuilds the player when this
  // changes, so no old and new pipeline ever share one processor.
  private fun newProcessor() = NightAudioProcessor().also {
    it.dialogueBoost = dialogueBoost
    it.loudnessLevel = loudnessLevel
  }
}

@Composable
fun rememberNightAudio(): NightAudio {
  val context = LocalContext.current
  return remember(context) { NightAudio(TvPreferences(context)) }
}

/**
 * The sound reaches the amplifier as the file carries it, so no processor ever sees it: the TV
 * plays the file itself or the server copies the audio, and the track's codec is one this TV
 * passes through.
 */
fun soundPassesThrough(mode: PlaybackMode?, copyAudio: Boolean, codec: String?, capabilities: ClientCapabilitiesDto): Boolean =
  (mode?.inPlayer == true || copyAudio) && codec != null && codec in capabilities.audioPassthrough
