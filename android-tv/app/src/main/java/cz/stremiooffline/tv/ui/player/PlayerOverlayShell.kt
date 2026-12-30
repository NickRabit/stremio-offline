package cz.stremiooffline.tv.ui.player

import androidx.activity.compose.BackHandler

import androidx.compose.foundation.background
import androidx.compose.foundation.focusable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableDoubleStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.res.stringResource
import androidx.tv.material3.Text
import cz.stremiooffline.tv.R
import cz.stremiooffline.tv.data.IntroSegmentsDto
import cz.stremiooffline.tv.data.PlaybackChapterDto
import cz.stremiooffline.tv.data.PlaybackFactsDto
import cz.stremiooffline.tv.playback.PlaybackController
import cz.stremiooffline.tv.ui.theme.Tokens
import java.util.Locale
import kotlinx.coroutines.Job
import kotlinx.coroutines.android.awaitFrame
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** The controls hide after five seconds of playback with no input. */
const val CONTROLS_HIDE_MS = 5_000L
private const val BUBBLE_MS = 900L

/** How long the seek timeline stays up after the seek is sent, with the controls hidden. */
const val SEEK_STRIP_MS = 2_000L

/** How long the server may prepare a stream before the picture shows that it is waiting. */
private const val MOVING_SHOWN_MS = 500L

/** A seek sent from a phone. */
class SteeredSeek(val seconds: Long)

/** How long the refused-seek message stays up, as the web shows it. */
const val SEEK_KEPT_MS = 3_000L

/** The seek bubble, centred over the video. */
const val TAG_OVERLAY_BUBBLE = "overlay_bubble"
const val TAG_OVERLAY_WAITING = "overlay_waiting"
const val TAG_OVERLAY_ROOT = "overlay_root"
const val TAG_OVERLAY_SEEK_KEPT = "overlay_seek_kept"
const val TAG_OVERLAY_TRACK_KEPT = "overlay_track_kept"
const val TAG_OVERLAY_SOURCE_KEPT = "overlay_source_kept"
const val TAG_OVERLAY_SOURCE_REPLACED = "overlay_source_replaced"
/** Longer than the others: it comes while the picture is still loading. */
const val SOURCE_REPLACED_MS = 8_000L
const val TAG_OVERLAY_SLEPT = "overlay_slept"
const val TAG_OVERLAY_SOUND_UNDERSTOOD = "overlay_sound_understood"
const val TAG_PLAYER_SKIP = "player_skip"
const val TAG_PLAYER_SOUND = "player_sound"
const val TAG_OSD_SOUND = "osd_sound"

private enum class KeptNotice { Seek, Track, Source, Replaced, Slept, Sound }

/**
 * The player overlay without an ExoPlayer: it owns the OSD visibility state, the 5 s auto-hide,
 * the seek bubble and the D-pad rules from [playerKeyIntent]. Whatever renders (the video, the
 * error panel, the loading spinner) is passed as [content]; this only layers the OSD and the
 * bubble above it and turns remote presses into [onSeek], [onTogglePause] and [onExit].
 */
@Composable
fun PlayerOverlayShell(
  position: Double,
  duration: Double,
  playing: Boolean,
  facts: PlaybackFactsDto? = null,
  /** What the play button shows: Pause while the player intends to play, even while it is still
   *  buffering, so the button does not flip from Play to Pause a moment after the start. */
  pauseShown: Boolean = playing,
  onSeek: (Double) -> Unit,
  onTogglePause: () -> Unit,
  onExit: () -> Unit,
  modifier: Modifier = Modifier,
  title: String,
  eyebrow: String,
  playFocus: FocusRequester,
  initiallyShown: Boolean = true,
  /** Bumped when the controls have to come back, as they do after the background. */
  showControls: Int = 0,
  /** Bumped when the window comes back, including from the screensaver, so the remote has a
   *  target again even if the controls never left. */
  reclaimFocus: Int = 0,
  /** A seek made from elsewhere, shown as one of the remote's own. */
  steered: SteeredSeek? = null,
  /** True until the picture can go on from the place, or with the track, that was asked for. */
  moving: () -> Boolean = { false },
  /** Bumped when the server refused a seek or a track change; the message shows for [SEEK_KEPT_MS]. */
  seekKept: Int = 0,
  /** Counts the moves somebody else made for all; a step still being chosen here is dropped. */
  overtaken: Int = 0,
  trackKept: Int = 0,
  soundNoticed: Int = 0,
  sourceKept: Int = 0,
  /** Bumped when a similar version plays in place of a source that is gone. */
  sourceReplaced: Int = 0,
  /** A panel or the next-episode card is up: it owns the D-pad, Back and the auto-hide timer. */
  modal: Boolean = false,
  onTracks: () -> Unit = {},
  tracksText: String = "",
  tracksLabel: String = "",
  tracksFocus: FocusRequester? = null,
  onSources: (() -> Unit)? = null,
  sourcesText: String = "",
  sourcesLabel: String = "",
  sourcesFocus: FocusRequester? = null,
  onQuality: (() -> Unit)? = null,
  qualityText: String = "",
  qualityLabel: String = "",
  qualityFocus: FocusRequester? = null,
  chapters: List<PlaybackChapterDto> = emptyList(),
  segments: IntroSegmentsDto? = null,
  onChapters: (() -> Unit)? = null,
  chaptersLabel: String = "",
  chaptersFocus: FocusRequester? = null,
  onNext: (() -> Unit)? = null,
  nextLabel: String = "",
  skipLabel: String? = null,
  onSkip: (() -> Unit)? = null,
  soundLabel: String? = null,
  onSound: (() -> Unit)? = null,
  onDiagnostics: () -> Unit = {},
  diagnosticsLabel: String = "",
  diagnosticsFocus: FocusRequester? = null,
  party: PartyButton? = null,
  /** The server-delivered cue over the picture, or null when nothing is on screen. */
  subtitleText: String? = null,
  /** Tells the picture underneath whether the controls are up, for the subtitles it draws itself. */
  onControls: (Boolean) -> Unit = {},
  /** The account's subtitle look for [subtitleText]. */
  subtitleLook: SubtitleLook = DEFAULT_SUBTITLE_LOOK,
  /** The speed the player really runs at, for the OSD's badge and Ends at. */
  speed: Float = 1f,
  /** When the sleep timer stops the film, and whether it has: the reason stays with the pause. */
  sleepsAt: String? = null,
  slept: Boolean = false,
  /** Panels and the next-episode card: drawn above the OSD, over the picture they cover. */
  topLayer: @Composable () -> Unit = {},
  content: @Composable () -> Unit,
) {
  var controls by remember { mutableStateOf(initiallyShown) }
  var activity by remember { mutableIntStateOf(0) }
  var bubble by remember { mutableStateOf<String?>(null) }
  var keptNotice by remember { mutableStateOf<KeptNotice?>(null) }
  // Bumped by every seek: the timeline stays while the presses come and a while after the last.
  var stripToken by remember { mutableIntStateOf(0) }
  var stripShown by remember { mutableStateOf(false) }
  var waiting by remember { mutableStateOf(false) }
  val stillMoving by rememberUpdatedState(moving)
  val rootFocus = remember { FocusRequester() }
  val scope = rememberCoroutineScope()

  // The accumulated target of the held seek key. Nothing is sent until the presses stop, so a
  // held key becomes one seek instead of a dozen.
  var preview by remember { mutableDoubleStateOf(Double.NaN) }
  var previewStart by remember { mutableDoubleStateOf(0.0) }
  var previewDirection by remember { mutableIntStateOf(0) }
  var holdStart by remember { mutableLongStateOf(0L) }
  var seekTimer by remember { mutableStateOf<Job?>(null) }
  val previewing = !preview.isNaN()

  fun commitSeek() {
    seekTimer?.cancel()
    seekTimer = null
    if (preview.isNaN()) return
    val target = preview
    preview = Double.NaN
    previewDirection = 0
    onSeek(target)
    bubble = seekBubble((target - previewStart).toLong())
  }

  fun pressSeek(direction: Int, eventTime: Long, repeat: Boolean) {
    val base = if (preview.isNaN()) position else preview
    if (preview.isNaN()) previewStart = position
    if (!repeat || previewDirection != direction) holdStart = eventTime
    previewDirection = direction
    stripToken++
    val limit = if (duration > 0) duration else Double.MAX_VALUE
    preview = (base + direction * seekStep(eventTime - holdStart)).coerceIn(0.0, limit)
    seekTimer?.cancel()
    seekTimer = scope.launch {
      delay(PlaybackController.SEEK_DEBOUNCE_MS)
      commitSeek()
    }
  }

  // Android 13+ hands the remote's Back to the back dispatcher, not to key listeners, so the
  // player claims it here; otherwise the detail underneath would take it and close instead. A
  // panel or the card owns the dispatcher while it is up, so the player steps aside and the
  // innermost layer wins: panel, then the controls, then the player.
  BackHandler(enabled = !modal) {
    activity++
    val intent = playerKeyIntent(PlayerKey.Back, controls) ?: return@BackHandler
    if (intent.exit) onExit()
    if (intent.hideControls) controls = false
  }

  LaunchedEffect(controls, activity, playing, modal) {
    if (controls && playing && !modal) {
      delay(CONTROLS_HIDE_MS)
      controls = false
    }
  }
  LaunchedEffect(bubble) {
    if (bubble != null) {
      delay(BUBBLE_MS)
      bubble = null
    }
  }
  LaunchedEffect(stripToken) {
    if (stripToken == 0) return@LaunchedEffect
    stripShown = true
    delay(PlaybackController.SEEK_DEBOUNCE_MS + SEEK_STRIP_MS)
    while (stillMoving()) delay(200)
    stripShown = false
  }
  LaunchedEffect(Unit) {
    while (true) {
      delay(200)
      if (stillMoving() && !waiting) delay(MOVING_SHOWN_MS)
      waiting = stillMoving()
    }
  }
  LaunchedEffect(steered) {
    if (steered == null) return@LaunchedEffect
    seekTimer?.cancel()
    seekTimer = null
    preview = Double.NaN
    previewDirection = 0
    bubble = seekBubble(steered.seconds)
    stripShown = true
    delay(PlaybackController.SEEK_DEBOUNCE_MS + SEEK_STRIP_MS)
    while (stillMoving()) delay(200)
    stripShown = false
  }
  LaunchedEffect(showControls) {
    if (showControls > 0) controls = true
  }
  LaunchedEffect(overtaken) {
    if (overtaken == 0) return@LaunchedEffect
    seekTimer?.cancel()
    seekTimer = null
    preview = Double.NaN
    previewDirection = 0
  }
  LaunchedEffect(seekKept) {
    if (seekKept > 0) {
      keptNotice = KeptNotice.Seek
      delay(SEEK_KEPT_MS)
      if (keptNotice == KeptNotice.Seek) keptNotice = null
    }
  }
  LaunchedEffect(trackKept) {
    if (trackKept > 0) {
      keptNotice = KeptNotice.Track
      delay(SEEK_KEPT_MS)
      if (keptNotice == KeptNotice.Track) keptNotice = null
    }
  }
  LaunchedEffect(sourceKept) {
    if (sourceKept > 0) {
      keptNotice = KeptNotice.Source
      delay(SEEK_KEPT_MS)
      if (keptNotice == KeptNotice.Source) keptNotice = null
    }
  }

  LaunchedEffect(sourceReplaced) {
    if (sourceReplaced > 0) {
      keptNotice = KeptNotice.Replaced
      delay(SOURCE_REPLACED_MS)
      if (keptNotice == KeptNotice.Replaced) keptNotice = null
    }
  }
  LaunchedEffect(soundNoticed) {
    if (soundNoticed > 0) {
      keptNotice = KeptNotice.Sound
      delay(SOURCE_REPLACED_MS)
    }
    // Another film counts from the beginning, and the notice belonged to the one before.
    if (keptNotice == KeptNotice.Sound) keptNotice = null
  }

  // The hidden state needs a focus target of its own: the video is not focusable, so without this
  // the remote went dead once the OSD was gone.
  LaunchedEffect(controls) {
    onControls(controls)
    awaitFrame()
    if (controls) runCatching { playFocus.requestFocus() } else runCatching { rootFocus.requestFocus() }
  }
  LaunchedEffect(reclaimFocus) {
    if (reclaimFocus == 0) return@LaunchedEffect
    awaitFrame()
    if (controls) runCatching { playFocus.requestFocus() } else runCatching { rootFocus.requestFocus() }
  }

  // A conditionally drawn control can leave the row while it holds the remote -- the Sources
  // button goes once the addons settle on a single row, and the session restart behind a switch
  // takes both of them away. The root is deliberately not a target while the controls are up, so
  // Play has to take the remote or the D-pad would have nothing to move from.
  var sourcesFocused by remember { mutableStateOf(false) }
  var qualityFocused by remember { mutableStateOf(false) }
  var soundFocused by remember { mutableStateOf(false) }
  // Read during composition, before Compose applies the removal and its focus event: a control
  // that leaves the row is still seen as focused here even though it is about to lose the remote.
  val sourcesHadFocus = sourcesFocused
  val qualityHadFocus = qualityFocused
  val soundHadFocus = soundFocused
  val soundShown = onSound != null && soundLabel != null && skipLabel == null && !modal
  LaunchedEffect(onSources != null) {
    if (onSources == null && sourcesHadFocus) {
      awaitFrame()
      runCatching { playFocus.requestFocus() }
    }
  }
  LaunchedEffect(onQuality != null) {
    if (onQuality == null && qualityHadFocus) {
      awaitFrame()
      runCatching { playFocus.requestFocus() }
    }
  }
  LaunchedEffect(soundShown) {
    if (!soundShown && !modal && soundHadFocus) {
      awaitFrame()
      runCatching { playFocus.requestFocus() }
    }
  }

  fun seekBy(offsetSeconds: Double) {
    val from = if (!preview.isNaN()) preview else position
    // A button press inside a held burst takes the burst over, so its pending commit never follows.
    seekTimer?.cancel()
    seekTimer = null
    preview = Double.NaN
    previewDirection = 0
    val target = (from + offsetSeconds).coerceAtLeast(0.0)
    stripToken++
    bubble = seekBubble(offsetSeconds.toLong())
    onSeek(target)
  }

  val shownPosition = if (previewing) preview else position
  val bubbleText = if (previewing) seekBubble((preview - previewStart).toLong()) else bubble

  Box(
    modifier
      .fillMaxSize()
      .testTag(TAG_OVERLAY_ROOT)
      .background(Color.Black)
      .focusRequester(rootFocus)
      // While the controls are up the full-screen root must not be a focus target: nothing sits
      // beside a full-screen box, so a remote that landed on it would never reach a control.
      .focusable(enabled = !controls)
      .onPreviewKeyEvent { event ->
        if (event.type != KeyEventType.KeyDown) return@onPreviewKeyEvent false
        // A panel or the card has the remote: it traps focus itself, so the shell steps aside.
        if (modal) return@onPreviewKeyEvent false
        activity++
        // The media keys seek like the pad, held or not.
        when (event.key) {
          Key.MediaFastForward -> { pressSeek(1, event.nativeKeyEvent.eventTime, event.nativeKeyEvent.repeatCount > 0); return@onPreviewKeyEvent true }
          Key.MediaRewind -> { pressSeek(-1, event.nativeKeyEvent.eventTime, event.nativeKeyEvent.repeatCount > 0); return@onPreviewKeyEvent true }
        }
        val key = playerKeyOf(event.key) ?: return@onPreviewKeyEvent false
        if (key == PlayerKey.Center && !controls) {
          if (onSkip != null) {
            onSkip()
            return@onPreviewKeyEvent true
          }
          if (soundLabel != null && onSound != null) {
            onSound()
            return@onPreviewKeyEvent true
          }
        }
        val intent = playerKeyIntent(key, controls) ?: return@onPreviewKeyEvent false
        intent.seekDirection?.let { pressSeek(it, event.nativeKeyEvent.eventTime, event.nativeKeyEvent.repeatCount > 0) }
        if (intent.exit) onExit()
        if (intent.showControls) controls = true
        if (intent.hideControls) controls = false
        true
      },
  ) {
    content()
    if (controls) {
      Osd(
        title = title,
        eyebrow = eyebrow,
        position = shownPosition,
        duration = duration,
        playing = pauseShown,
        facts = facts,
        chapters = chapters,
        segments = segments,
        playFocus = playFocus,
        onBack10 = { seekBy(-SEEK_STEP_SECONDS) },
        onForward10 = { seekBy(SEEK_STEP_SECONDS) },
        onToggle = { activity++; onTogglePause() },
        onSeekStep = { direction, eventTime, repeat -> pressSeek(direction, eventTime, repeat) },
        onActivity = { activity++ },
        onTracks = onTracks,
        tracksText = tracksText,
        tracksLabel = tracksLabel,
        tracksFocus = tracksFocus,
        onSources = onSources,
        sourcesText = sourcesText,
        sourcesLabel = sourcesLabel,
        sourcesFocus = sourcesFocus,
        onSourcesFocus = { sourcesFocused = it },
        onQuality = onQuality,
        qualityText = qualityText,
        qualityLabel = qualityLabel,
        qualityFocus = qualityFocus,
        onQualityFocus = { qualityFocused = it },
        onChapters = onChapters,
        chaptersLabel = chaptersLabel,
        chaptersFocus = chaptersFocus,
        onNext = onNext,
        nextLabel = nextLabel,
        onSkip = if (skipLabel != null) onSkip else null,
        skipLabel = skipLabel.orEmpty(),
        onSound = if (soundShown) onSound else null,
        onSoundFocus = { soundFocused = it },
        soundLabel = soundLabel.orEmpty(),
        onDiagnostics = onDiagnostics,
        diagnosticsLabel = diagnosticsLabel,
        diagnosticsFocus = diagnosticsFocus,
        party = party,
        speed = speed,
        sleepsAt = sleepsAt,
      )
    }

    // Above the picture and the OSD scrim, lifted clear of the controls, below the panels.
    subtitleText?.let { SubtitleOverlay(it, lifted = controls, look = subtitleLook) }

    val cornerLabel = skipLabel ?: soundLabel
    if (cornerLabel != null && !modal) {
      Text(
        cornerLabel,
        color = Tokens.Text,
        fontSize = 15.sp,
        fontWeight = FontWeight.Bold,
        modifier = Modifier
          .align(Alignment.BottomEnd)
          .padding(end = Tokens.SafeX, bottom = if (controls) 128.dp else Tokens.SafeY)
          .testTag(if (skipLabel != null) TAG_PLAYER_SKIP else TAG_PLAYER_SOUND)
          .background(Tokens.Bg.copy(alpha = 0.78f), RoundedCornerShape(999.dp))
          .padding(horizontal = 20.dp, vertical = 11.dp),
      )
    }

    val text = bubbleText
    if (text != null) {
      Text(
        text,
        color = Tokens.Text,
        fontSize = 18.sp,
        fontWeight = FontWeight.ExtraBold,
        modifier = Modifier
          .align(Alignment.Center)
          .testTag(TAG_OVERLAY_BUBBLE)
          .background(Tokens.Bg.copy(alpha = 0.65f), RoundedCornerShape(999.dp))
          .padding(horizontal = 22.dp, vertical = 12.dp),
      )
    }
    if (waiting && bubbleText == null) Box(Modifier.fillMaxSize().testTag(TAG_OVERLAY_WAITING), contentAlignment = Alignment.Center) { Spinner() }
    if ((stripShown || previewing) && !controls && !modal) SeekStrip(position = shownPosition, duration = duration)

    (keptNotice ?: KeptNotice.Slept.takeIf { slept })?.let { notice ->
      Text(
        stringResource(
          when (notice) {
            KeptNotice.Track -> R.string.player_track_kept
            KeptNotice.Source -> R.string.player_source_kept
            KeptNotice.Replaced -> R.string.player_source_replaced
            KeptNotice.Seek -> R.string.player_seek_restored
            KeptNotice.Slept -> R.string.player_slept
            KeptNotice.Sound -> R.string.player_understand_sound_note
          },
        ),
        color = Tokens.Text,
        fontSize = 16.sp,
        fontWeight = FontWeight.SemiBold,
        modifier = Modifier
          .align(Alignment.TopCenter)
          .testTag(
            when (notice) {
              KeptNotice.Track -> TAG_OVERLAY_TRACK_KEPT
              KeptNotice.Source -> TAG_OVERLAY_SOURCE_KEPT
              KeptNotice.Replaced -> TAG_OVERLAY_SOURCE_REPLACED
              KeptNotice.Seek -> TAG_OVERLAY_SEEK_KEPT
              KeptNotice.Slept -> TAG_OVERLAY_SLEPT
              KeptNotice.Sound -> TAG_OVERLAY_SOUND_UNDERSTOOD
            },
          )
          .background(Tokens.Bg.copy(alpha = 0.7f), RoundedCornerShape(999.dp))
          .padding(horizontal = 22.dp, vertical = 10.dp),
      )
    }

    topLayer()
  }
}

/** The bubble's `+1:30` / `−0:10`, and `+1:05:00` past an hour. */
internal fun seekBubble(deltaSeconds: Long): String {
  val total = kotlin.math.abs(deltaSeconds)
  val sign = if (deltaSeconds < 0) "\u2212" else "+"
  return if (total >= 3600) sign + playbackClock(total.toDouble())
  else String.format(Locale.US, "%s%d:%02d", sign, total / 60, total % 60)
}
