package cz.stremiooffline.tv.live

import android.content.res.Resources
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.res.stringResource
import androidx.media3.common.Player
import cz.stremiooffline.tv.R
import cz.stremiooffline.tv.catalog.Languages
import cz.stremiooffline.tv.catalog.Streams
import cz.stremiooffline.tv.data.LiveAction
import cz.stremiooffline.tv.data.LiveSourceDto
import cz.stremiooffline.tv.data.LiveTrackDto
import cz.stremiooffline.tv.data.StreamDto
import cz.stremiooffline.tv.playback.DescriptorTrack
import cz.stremiooffline.tv.playback.PlaybackController
import cz.stremiooffline.tv.playback.SubtitleChoice
import cz.stremiooffline.tv.ui.catalog.sourceGroupName
import cz.stremiooffline.tv.ui.catalog.sourceMeta
import cz.stremiooffline.tv.ui.catalog.streamLabel
import cz.stremiooffline.tv.ui.detail.PlayTarget
import cz.stremiooffline.tv.ui.player.PartySeat
import cz.stremiooffline.tv.ui.player.SteeredSeek
import cz.stremiooffline.tv.ui.player.addonSubtitleLabels
import cz.stremiooffline.tv.ui.player.channelLabel
import kotlin.math.roundToLong

/** Connects the player on screen to the live channel. All of it lives here: `PlayerScreen` is as
 *  large as older devices can still run. */
@Composable
internal fun BindLivePlayer(
  controller: PlaybackController,
  player: Player,
  target: PlayTarget,
  title: String,
  next: String?,
  /** The next title is being looked up. */
  waiting: Boolean,
  ended: Boolean,
  onInput: () -> Unit,
  onSeek: (SteeredSeek) -> Unit,
  onNext: () -> Unit,
  onLeave: () -> Unit,
  /** The rows of the television's own Sources panel, and the one that plays. */
  sources: List<StreamDto> = emptyList(),
  playingSource: StreamDto? = null,
  onSource: (StreamDto) -> Unit = {},
  /** In a party the phone steers it for everybody, like the television's own remote. */
  seat: PartySeat? = null,
) {
  val receiver = LocalLiveReceiver.current ?: return
  val resources = LocalResources.current
  val port = remember(receiver, controller, player, seat) { PlayerPort(controller, player, target, title, seat) }
  val unknownProvider = stringResource(R.string.media_server_provider_unknown)
  val rows = remember(sources, resources) { sources.map { it to liveSource(it, resources, unknownProvider) } }
  SideEffect {
    port.sources = rows
    port.source = playingSource
    port.onSource = onSource
    port.resources = resources
    port.target = target
    port.title = title
    port.next = next
    port.waiting = waiting
    port.ended = ended
    port.onInput = onInput
    port.onSeek = onSeek
    port.onNext = onNext
    port.onLeave = onLeave
  }
  LaunchedEffect(receiver, target.key, title, next, waiting, ended, rows, playingSource) { receiver.touch() }
  LaunchedEffect(receiver, controller) { controller.state.collect { receiver.touch() } }
  DisposableEffect(receiver, port) {
    val listener = object : Player.Listener {
      override fun onEvents(player: Player, events: Player.Events) = receiver.touch()
    }
    player.addListener(listener)
    receiver.attach(port)
    onDispose {
      receiver.detach(port)
      player.removeListener(listener)
    }
  }
}

private fun liveSource(stream: StreamDto, resources: Resources, unknownProvider: String): LiveSourceDto {
  val facts = sourceMeta(
    stream = stream,
    titleLanguage = null,
    resolutionValue = stream.videoFacts?.heightPixels?.takeIf { it > 0 }?.let { resources.getString(R.string.rules_resolution_value, it.toString()) },
    codecLabels = mapOf(
      "h264" to resources.getString(R.string.sources_codec_h264),
      "hevc" to resources.getString(R.string.sources_codec_hevc),
      "av1" to resources.getString(R.string.sources_codec_av1),
    ),
    rangeLabels = mapOf(
      "hdr" to resources.getString(R.string.sources_range_hdr),
      "dolbyVision" to resources.getString(R.string.sources_range_dolby_vision),
    ),
  )
  val group = sourceGroupName(stream, unknownProvider)
  val name = stream.behaviorHints?.filename?.takeIf { Streams.isLocalStream(stream) } ?: streamLabel(stream)
  return LiveSourceDto(
    // Never the source id or a path: they mean nothing on another device.
    id = stream.stableKey?.takeIf(String::isNotBlank) ?: "row-${Streams.rowIdentity(stream).hashCode().toUInt().toString(16)}",
    label = name.ifBlank { group.orEmpty() },
    detail = (listOfNotNull(group.takeIf { name.isNotBlank() }) + facts).joinToString(" · ").ifEmpty { null },
  )
}

private class PlayerPort(
  private val controller: PlaybackController,
  private val player: Player,
  var target: PlayTarget,
  var title: String,
  private val seat: PartySeat?,
) : LivePlayerPort {
  var resources: Resources? = null
  var next: String? = null
  var waiting = false
  var ended = false
  var onInput: () -> Unit = {}
  var onSeek: (SteeredSeek) -> Unit = {}
  var onNext: () -> Unit = {}
  var onLeave: () -> Unit = {}
  var sources: List<Pair<StreamDto, LiveSourceDto>> = emptyList()
  var source: StreamDto? = null
  var onSource: (StreamDto) -> Unit = {}

  override fun snapshot(): LivePlayerSnapshot {
    val state = controller.state.value
    return LivePlayerSnapshot(
      key = target.key,
      title = title,
      poster = target.poster,
      phase = when {
        state.error != null -> LivePhase.Failed
        !state.started -> LivePhase.Opening
        waiting || state.switching || state.handover -> LivePhase.Buffering
        // The countdown or the question before the next episode: the play goes on after it.
        ended -> if (next == null) LivePhase.Ended else LivePhase.Paused
        seat?.paused(!player.playWhenReady) ?: !player.playWhenReady -> LivePhase.Paused
        controller.movingOnServer -> LivePhase.Buffering
        player.playbackState == Player.STATE_READY && player.playWhenReady -> LivePhase.Playing
        else -> LivePhase.Buffering
      },
      moving = controller.seekingOnServer,
      position = seat?.shown(controller.shownPosition) ?: controller.shownPosition,
      duration = state.duration,
      speed = if (seat?.party == null) player.playbackParameters.speed.toDouble() else 1.0,
      next = next,
      audio = state.audioTracks.mapIndexed { index, track -> LiveTrackDto(index.toString(), audioLabel(track)) },
      audioTrack = state.audioTrackIndex.toString().takeIf { state.audioTrack != null },
      subtitles = state.subtitleTracks.mapIndexed { index, track -> LiveTrackDto("$EMBEDDED$index", embeddedLabel(track)) } +
        state.addonSubtitles.zip(addonSubtitleLabels(state.addonSubtitles)) { item, label -> LiveTrackDto(ADDON + item.subtitleId, label) },
      subtitleTrack = when (val shown = state.subtitle) {
        SubtitleChoice.Off -> null
        is SubtitleChoice.Embedded -> "$EMBEDDED${shown.index}"
        is SubtitleChoice.Addon -> ADDON + shown.subtitleId
      },
      sources = sources.map { it.second },
      source = sources.firstOrNull { it.first === source }?.second?.id,
    )
  }

  override fun run(action: LiveAction): Boolean {
    if (action == LiveAction.Stop) {
      onLeave()
      return true
    }
    val state = controller.state.value
    if (!state.started || state.error != null) return false
    onInput()
    when (action) {
      LiveAction.Stop -> Unit
      LiveAction.Pause -> if (seat?.pause() != true) player.pause()
      LiveAction.Resume -> if (ended && next != null && !waiting) {
        onNext()
      } else if (seat?.resume() != true && !player.playWhenReady) {
        controller.onPlayRequested()
        player.play()
      }
      LiveAction.Next -> if (next == null || waiting) return false else onNext()
      is LiveAction.Seek -> seek(action.position, state.duration)
      is LiveAction.Skip -> seek((seat?.shown(controller.shownPosition) ?: controller.shownPosition) + action.seconds, state.duration)
      is LiveAction.Audio -> {
        val index = action.track.toIntOrNull()?.takeIf { it in state.audioTracks.indices } ?: return false
        if (index != state.audioTrackIndex) controller.selectAudio(index)
      }
      is LiveAction.Source -> onSource(sources.firstOrNull { it.second.id == action.source }?.first ?: return false)
      is LiveAction.Subtitle -> controller.selectSubtitle(choice(action.track) ?: return false)
    }
    return true
  }

  private fun seek(position: Double, duration: Double) {
    val from = seat?.shown(controller.shownPosition) ?: controller.shownPosition
    val target = if (duration > 0) position.coerceIn(0.0, duration) else position.coerceAtLeast(0.0)
    val together = seat?.party
    if (seat?.seekAll(target) == true) {
      if (together?.canControl != true) return
    } else {
      controller.seekTo(target)
    }
    onSeek(SteeredSeek((target - from).roundToLong()))
  }

  private fun choice(track: String?): SubtitleChoice? {
    val state = controller.state.value
    return when {
      track == null -> SubtitleChoice.Off
      track.startsWith(EMBEDDED) -> track.removePrefix(EMBEDDED).toIntOrNull()
        ?.takeIf { it in state.subtitleTracks.indices }?.let(SubtitleChoice::Embedded)
      track.startsWith(ADDON) -> track.removePrefix(ADDON)
        .takeIf { id -> state.addonSubtitles.any { it.subtitleId == id } }?.let(SubtitleChoice::Addon)
      else -> null
    }
  }

  private fun audioLabel(track: DescriptorTrack): String = listOfNotNull(
    Languages.label(track.language),
    track.title?.takeIf(String::isNotBlank),
    channelLabel(track.channels),
  ).joinToString(" · ")

  private fun embeddedLabel(track: DescriptorTrack): String = listOfNotNull(
    Languages.label(track.language),
    track.title?.takeIf(String::isNotBlank),
    if (track.forced) resources?.getString(R.string.tv_subtitle_forced) else null,
  ).joinToString(" · ")

  private companion object {
    const val EMBEDDED = "e"
    const val ADDON = "a"
  }
}
