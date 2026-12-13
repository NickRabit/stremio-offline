package cz.stremiooffline.tv.playback

import android.content.Context
import android.util.Pair
import androidx.media3.common.C
import androidx.media3.common.TrackGroup
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.RendererCapabilities
import androidx.media3.exoplayer.trackselection.DefaultTrackSelector
import androidx.media3.exoplayer.trackselection.ExoTrackSelection
import androidx.media3.exoplayer.trackselection.MappingTrackSelector.MappedTrackInfo

/** The server's audio choice for a file the TV plays itself: its track list and the chosen row. */
data class ChosenAudio(val tracks: List<DescriptorTrack>, val index: Int)

/**
 * Selects the server's audio track in the player's very first selection. An override can only be
 * set once the tracks are known, by which time the player has started its own pick (the file's
 * default, or the locale's language) and has to set the sound output up again for the right one.
 * Some TVs (Philips on Android 9) answer that second setup with their volume overlay. A track the
 * renderer cannot play at all is left to the default choice.
 */
@UnstableApi
class ChosenAudioTrackSelector(context: Context) : DefaultTrackSelector(context) {
  @Volatile var chosen: ChosenAudio? = null

  override fun selectAudioTrack(
    mappedTrackInfo: MappedTrackInfo,
    rendererFormatSupports: Array<Array<IntArray>>,
    rendererMixedMimeTypeAdaptationSupports: IntArray,
    params: Parameters,
  ): Pair<ExoTrackSelection.Definition, Int>? {
    val default = super.selectAudioTrack(mappedTrackInfo, rendererFormatSupports, rendererMixedMimeTypeAdaptationSupports, params)
    val wanted = chosen ?: return default
    val places = mutableListOf<IntArray>()
    val groups = mutableListOf<PlayerTrackGroup>()
    for (renderer in 0 until mappedTrackInfo.rendererCount) {
      if (mappedTrackInfo.getRendererType(renderer) != C.TRACK_TYPE_AUDIO) continue
      val array = mappedTrackInfo.getTrackGroups(renderer)
      for (group in 0 until array.length) {
        places += intArrayOf(renderer, group)
        groups += PlayerTrackGroup(C.TRACK_TYPE_AUDIO, playerTracks(array[group]))
      }
    }
    val match = matchTrack(wanted.tracks, wanted.index, groups, C.TRACK_TYPE_AUDIO) ?: return default
    val (renderer, group) = places[match.groupIndex]
    val support = rendererFormatSupports[renderer][group][match.trackIndex]
    if (!playable(RendererCapabilities.getFormatSupport(support))) return default
    return Pair(ExoTrackSelection.Definition(mappedTrackInfo.getTrackGroups(renderer)[group], match.trackIndex), renderer)
  }
}

@UnstableApi
private fun playerTracks(group: TrackGroup): List<PlayerTrack> = (0 until group.length).map { index ->
  val format = group.getFormat(index)
  PlayerTrack(format.language, format.sampleMimeType, format.channelCount)
}

/** A track the renderer plays, if only beyond its stated limits; the override in the player keeps the
 *  same rule, so it never forces a track the first selection passed over. */
@UnstableApi
internal fun playable(formatSupport: Int): Boolean =
  formatSupport == C.FORMAT_HANDLED || formatSupport == C.FORMAT_EXCEEDS_CAPABILITIES
