package cz.stremiooffline.tv.ui.player

import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.focusable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.SemanticsPropertyKey
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.Icon
import androidx.tv.material3.Text
import cz.stremiooffline.tv.R
import cz.stremiooffline.tv.catalog.Languages
import cz.stremiooffline.tv.data.IntroSegmentsDto
import cz.stremiooffline.tv.data.PlaybackChapterDto
import cz.stremiooffline.tv.playback.chapterAt
import cz.stremiooffline.tv.playback.chapterLabelOf
import cz.stremiooffline.tv.ui.components.FocusButton
import cz.stremiooffline.tv.ui.components.FocusButtonKind
import cz.stremiooffline.tv.ui.theme.Tokens
import kotlinx.coroutines.android.awaitFrame

const val TAG_OSD_SEEK_BACK = "osd_seek_back"
const val TAG_OSD_SEEK_FORWARD = "osd_seek_forward"
const val TAG_OSD_PLAY = "osd_play"
const val TAG_OSD_BUBBLE = "osd_bubble"
const val TAG_OSD_TRACKS = "osd_tracks"
const val TAG_OSD_SOURCES = "osd_sources"
const val TAG_OSD_QUALITY = "osd_quality"
const val TAG_OSD_NEXT = "osd_next"
const val TAG_OSD_PARTY = "osd_party"
const val TAG_OSD_DIAG = "osd_diag"
const val TAG_OSD_TIMELINE = "osd_timeline"
const val TAG_OSD_BADGES = "osd_badges"
const val TAG_OSD_CHAPTER_MARK = "osd_chapter_mark"
const val TAG_OSD_SEGMENT_MARK = "osd_segment_mark"
const val TAG_OSD_CHAPTER = "osd_chapter"
const val TAG_OSD_SLEEP = "osd_sleep"
const val TAG_OSD_CHAPTERS = "osd_chapters"
const val TAG_OSD_SKIP = "osd_skip"
const val TAG_ERROR_PANEL = "error_panel"

/** Intro, recap and credits shaded on the timeline, the web player's colour. */
private val SegmentMark = Color(0xD96EC6FF)

/** The seek icons beside the plain `10` labels. */
const val SEEK_BACK_LABEL = "10"
const val SEEK_FORWARD_LABEL = "10"

/** Whether a player control draws its focused look: the D-pad is on it. Focus is observed with a
 *  semantics property the way `TvTextField` does it, because the drawn ring is not readable. */
internal val OsdFocused = SemanticsPropertyKey<Boolean>("OsdFocused")

/** The tracks button shows the current audio language; a title without one falls back to the
 *  plain captions mark the button already carries, never the language list's `?`. */
internal fun tracksButtonText(language: String?): String =
  if (language.isNullOrBlank()) "" else Languages.label(language)

@Composable
fun LoadingOverlay(title: String) {
  Box(
    Modifier.fillMaxSize().background(Color.Black.copy(alpha = 0.6f)),
    contentAlignment = Alignment.Center,
  ) {
    Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(14.dp)) {
      Spinner()
      Text(title, color = Tokens.Muted, fontSize = 12.sp)
    }
  }
}

@Composable
fun ErrorPanel(message: String, onRetry: () -> Unit, onBack: () -> Unit, onBackToSource: (() -> Unit)? = null) {
  val retryFocus = remember { FocusRequester() }
  androidx.activity.compose.BackHandler { onBack() }
  androidx.compose.runtime.LaunchedEffect(Unit) {
    awaitFrame()
    runCatching { retryFocus.requestFocus() }
  }
  Box(
    Modifier
      .fillMaxSize()
      .testTag(TAG_ERROR_PANEL)
      .background(Color.Black.copy(alpha = 0.75f))
      // The panel sits above the OSD, so it takes the remote's Back itself.
      .onPreviewKeyEvent { event ->
        if (event.type == KeyEventType.KeyDown && event.key == Key.Back) { onBack(); true } else false
      },
    contentAlignment = Alignment.Center,
  ) {
    Column(
      modifier = Modifier
        .background(Tokens.Panel, RoundedCornerShape(12.dp))
        .padding(horizontal = 32.dp, vertical = 24.dp),
      horizontalAlignment = Alignment.CenterHorizontally,
      verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
      Box(
        Modifier.size(40.dp).background(Tokens.Red.copy(alpha = 0.14f), RoundedCornerShape(10.dp)),
        contentAlignment = Alignment.Center,
      ) {
        Text("!", color = Tokens.Red, fontSize = 20.sp, fontWeight = FontWeight.ExtraBold)
      }
      Text(message, color = Tokens.Muted, fontSize = 12.sp)
      Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        FocusButton(
          stringResource(R.string.tv_try_again),
          onClick = onRetry,
          modifier = Modifier.focusRequester(retryFocus),
          kind = FocusButtonKind.Primary,
        )
        if (onBackToSource != null) {
          FocusButton(stringResource(R.string.tv_back_to_source), onClick = onBackToSource)
        }
        FocusButton(stringResource(R.string.tv_back), onClick = onBack)
      }
    }
  }
}

@Composable
fun Osd(
  title: String,
  eyebrow: String,
  position: Double,
  duration: Double,
  playing: Boolean,
  facts: cz.stremiooffline.tv.data.PlaybackFactsDto? = null,
  chapters: List<PlaybackChapterDto> = emptyList(),
  segments: IntroSegmentsDto? = null,
  playFocus: FocusRequester,
  onBack10: () -> Unit,
  onForward10: () -> Unit,
  onToggle: () -> Unit,
  /** A LEFT/RIGHT press on the focused progress bar: -1 rewinds, +1 forwards, with the event time. */
  onSeekStep: (Int, Long, Boolean) -> Unit,
  onActivity: () -> Unit,
  onTracks: () -> Unit = {},
  tracksText: String = "",
  tracksLabel: String = "",
  tracksFocus: FocusRequester? = null,
  /** The Sources panel, offered only when the title has more than one source. */
  onSources: (() -> Unit)? = null,
  sourcesText: String = "",
  sourcesLabel: String = "",
  sourcesFocus: FocusRequester? = null,
  /** Watched by the shell, so a button that leaves the row can hand the remote back to Play. */
  onSourcesFocus: ((Boolean) -> Unit)? = null,
  /** The Quality / conversion panel; null hides the button. */
  onQuality: (() -> Unit)? = null,
  qualityText: String = "",
  qualityLabel: String = "",
  qualityFocus: FocusRequester? = null,
  onQualityFocus: ((Boolean) -> Unit)? = null,
  onChapters: (() -> Unit)? = null,
  chaptersLabel: String = "",
  chaptersFocus: FocusRequester? = null,
  onNext: (() -> Unit)? = null,
  nextLabel: String = "",
  onSkip: (() -> Unit)? = null,
  skipLabel: String = "",
  onSound: (() -> Unit)? = null,
  onSoundFocus: ((Boolean) -> Unit)? = null,
  soundLabel: String = "",
  onDiagnostics: () -> Unit = {},
  diagnosticsLabel: String = "",
  diagnosticsFocus: FocusRequester? = null,
  party: PartyButton? = null,
  /** The speed the player really runs at: a badge beside the stream facts and the Ends at time. */
  speed: Float = 1f,
  /** When the sleep timer stops the film, under the finish time. */
  sleepsAt: String? = null,
) {
  val locale = LocalConfiguration.current.locales[0]
  // A forgotten speed stays visible, as on the web.
  val badges = playingBadges(facts) + listOfNotNull(if (speed != 1f) formatSpeed(speed, locale) else null)
  val chapterIndex = if (chapters.size >= 2) chapterAt(chapters, position) else -1
  val chapterLabel = if (chapterIndex >= 0) {
    val numbered = stringResource(R.string.player_chapter_number, chapterIndex + 1)
    chapterLabelOf(chapters, chapterIndex) { numbered }
  } else {
    null
  }
  Box(Modifier.fillMaxSize()) {
    Row(
      Modifier
        .align(Alignment.TopStart)
        .fillMaxWidth()
        .background(Brush.verticalGradient(listOf(Color.Black.copy(alpha = 0.8f), Color.Transparent)))
        .padding(horizontal = Tokens.SafeX, vertical = Tokens.SafeY),
      verticalAlignment = Alignment.Top,
    ) {
      Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(eyebrow, color = Tokens.Accent, fontSize = 10.sp, fontWeight = FontWeight.Bold, letterSpacing = 1.8.sp)
        Text(title, color = Tokens.Text, fontSize = 22.sp, fontWeight = FontWeight.ExtraBold)
        if (badges.isNotEmpty()) {
          Row(
            modifier = Modifier.testTag(TAG_OSD_BADGES),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalAlignment = Alignment.CenterVertically,
          ) {
            badges.forEach { badge ->
              Text(
                badge,
                color = Tokens.Text,
                fontSize = 9.sp,
                fontWeight = FontWeight.Bold,
                modifier = Modifier
                  .background(Color.White.copy(alpha = 0.14f), RoundedCornerShape(999.dp))
                  .padding(horizontal = 8.dp, vertical = 3.dp),
              )
            }
          }
        }
      }
      Column(
        modifier = Modifier.padding(start = 24.dp),
        horizontalAlignment = Alignment.End,
      ) {
        PlayerClock()
        PlayerEndsAt(position, duration, speed = speed)
        if (sleepsAt != null) Text(sleepsAt, color = Tokens.Accent, fontSize = 12.sp, modifier = Modifier.testTag(TAG_OSD_SLEEP))
      }
    }

    Column(
      Modifier
        .align(Alignment.BottomStart)
        .fillMaxWidth()
        .background(Brush.verticalGradient(listOf(Color.Transparent, Color.Black.copy(alpha = 0.82f))))
        .padding(horizontal = Tokens.SafeX, vertical = Tokens.SafeY),
      verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
      if (chapterLabel != null) {
        Text(chapterLabel, color = Tokens.Muted, fontSize = 11.sp, modifier = Modifier.testTag(TAG_OSD_CHAPTER))
      }
      Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        Text(playbackClock(position, duration >= 3600), color = Tokens.Text, fontSize = 11.sp)
        Timeline(
          fraction = if (duration > 0) (position / duration).toFloat() else 0f,
          chapters = chapters,
          segments = segments,
          duration = duration,
          onSeekStep = onSeekStep,
          onActivity = onActivity,
          modifier = Modifier.weight(1f),
        )
        Text(playbackClock(duration), color = Tokens.Text, fontSize = 11.sp)
      }
      Row(horizontalArrangement = Arrangement.spacedBy(14.dp), verticalAlignment = Alignment.CenterVertically) {
        RoundButton(
          label = stringResource(R.string.tv_back10),
          text = SEEK_BACK_LABEL,
          tag = TAG_OSD_SEEK_BACK,
          onClick = onBack10,
          onActivity = onActivity,
        ) { SeekIcon(forward = false) }
        PlayButton(
          playing = playing,
          contentDescription = stringResource(if (playing) R.string.tv_pause else R.string.tv_play),
          onClick = onToggle,
          onActivity = onActivity,
          focusRequester = playFocus,
        )
        RoundButton(
          label = stringResource(R.string.tv_forward10),
          text = SEEK_FORWARD_LABEL,
          tag = TAG_OSD_SEEK_FORWARD,
          onClick = onForward10,
          onActivity = onActivity,
        ) { SeekIcon(forward = true) }
        RoundButton(
          label = tracksLabel,
          text = tracksText.ifBlank { "CC" },
          tag = TAG_OSD_TRACKS,
          onClick = onTracks,
          onActivity = onActivity,
          focusRequester = tracksFocus,
        ) { }
        if (onSources != null) {
          RoundButton(
            label = sourcesLabel,
            text = sourcesText.ifBlank { null },
            tag = TAG_OSD_SOURCES,
            onClick = onSources,
            onActivity = onActivity,
            focusRequester = sourcesFocus,
            onFocusChange = onSourcesFocus,
          ) { SourcesIcon() }
        }
        if (onQuality != null) {
          RoundButton(
            label = qualityLabel,
            text = qualityText.ifBlank { null },
            tag = TAG_OSD_QUALITY,
            onClick = onQuality,
            onActivity = onActivity,
            focusRequester = qualityFocus,
            onFocusChange = onQualityFocus,
          ) { }
        }
        if (chapters.size >= 2 && onChapters != null) {
          RoundButton(
            label = chaptersLabel,
            text = "\u2630",
            tag = TAG_OSD_CHAPTERS,
            onClick = onChapters,
            onActivity = onActivity,
            focusRequester = chaptersFocus,
          ) { }
        }
        if (onNext != null) {
          RoundButton(
            label = nextLabel,
            text = "\u00BB",
            tag = TAG_OSD_NEXT,
            onClick = onNext,
            onActivity = onActivity,
          ) { }
        }
        if (party != null) {
          RoundButton(
            label = party.label,
            text = party.text,
            tag = TAG_OSD_PARTY,
            onClick = party.onClick,
            onActivity = onActivity,
            focusRequester = party.focus,
          ) { Icon(PeopleIcon, contentDescription = null, tint = Color.White, modifier = Modifier.size(18.dp)) }
        }
        if (onSkip != null) {
          RoundButton(
            label = skipLabel,
            text = skipLabel,
            tag = TAG_OSD_SKIP,
            onClick = onSkip,
            onActivity = onActivity,
          ) { }
        }
        if (onSound != null) {
          RoundButton(
            label = soundLabel,
            text = soundLabel,
            tag = TAG_OSD_SOUND,
            onClick = onSound,
            onActivity = onActivity,
            onFocusChange = onSoundFocus,
          ) { }
        }
        RoundButton(
          label = diagnosticsLabel,
          text = "i",
          tag = TAG_OSD_DIAG,
          onClick = onDiagnostics,
          onActivity = onActivity,
          focusRequester = diagnosticsFocus,
        ) { }
      }
    }
  }
}

@Composable
private fun Timeline(
  fraction: Float,
  chapters: List<PlaybackChapterDto>,
  segments: IntroSegmentsDto?,
  duration: Double,
  onSeekStep: (Int, Long, Boolean) -> Unit,
  onActivity: () -> Unit,
  modifier: Modifier = Modifier,
) {
  var focused by remember { mutableStateOf(false) }
  val requester = remember { FocusRequester() }
  Box(
    modifier
      .height(28.dp)
      .testTag(TAG_OSD_TIMELINE)
      .focusRequester(requester)
      // Observes the progress bar's own focus target, so it has to sit before `focusable()`.
      .onFocusChanged { focused = it.isFocused }
      .focusable()
      .semantics { this[OsdFocused] = focused }
      .onPreviewKeyEvent { event ->
        if (event.type != KeyEventType.KeyDown) return@onPreviewKeyEvent false
        when (event.key) {
          Key.DirectionLeft -> { onActivity(); onSeekStep(-1, event.nativeKeyEvent.eventTime, event.nativeKeyEvent.repeatCount > 0); true }
          Key.DirectionRight -> { onActivity(); onSeekStep(1, event.nativeKeyEvent.eventTime, event.nativeKeyEvent.repeatCount > 0); true }
          else -> false
        }
      },
    contentAlignment = Alignment.CenterStart,
  ) {
    Box(
      Modifier
        .fillMaxWidth()
        .height(if (focused) 6.dp else 4.dp)
        .clip(RoundedCornerShape(999.dp))
        .background(Color.White.copy(alpha = 0.18f)),
    ) {
      Box(Modifier.fillMaxHeight().fillMaxWidth(fraction.coerceIn(0f, 1f)).background(Tokens.Accent))
    }
    // A chapter start is a thin gap cut into the bar itself, not a tick standing above it.
    BoxWithConstraints(Modifier.fillMaxSize(), contentAlignment = Alignment.CenterStart) {
      listOfNotNull(segments?.intro, segments?.recap, segments?.outro).forEach { range ->
        if (duration > 0 && range.start < duration) {
          val end = minOf(range.end, duration)
          Box(
            Modifier
              .offset(x = maxWidth * (range.start / duration).toFloat())
              .width(maxWidth * ((end - range.start) / duration).toFloat())
              .height(if (focused) 10.dp else 8.dp)
              .clip(RoundedCornerShape(2.dp))
              .background(SegmentMark)
              .testTag(TAG_OSD_SEGMENT_MARK),
          )
        }
      }
      chapters.forEach { chapter ->
        if (chapter.start > 0 && chapter.start < duration) {
          Box(
            Modifier
              .offset(x = maxWidth * (chapter.start / duration).toFloat())
              .width(2.dp)
              .height(if (focused) 6.dp else 4.dp)
              .background(Color.Black.copy(alpha = 0.55f))
              .testTag(TAG_OSD_CHAPTER_MARK),
          )
        }
      }
    }
    if (focused) {
      Box(
        Modifier.fillMaxWidth(fraction.coerceIn(0f, 1f)).height(28.dp),
        contentAlignment = Alignment.CenterEnd,
      ) {
        Box(Modifier.size(14.dp).clip(CircleShape).background(Color.White))
      }
    }
  }
}

@Composable
private fun PlayButton(
  playing: Boolean,
  contentDescription: String,
  onClick: () -> Unit,
  onActivity: () -> Unit,
  focusRequester: FocusRequester,
) {
  var focused by remember { mutableStateOf(false) }
  Box(
    Modifier
      .size(46.dp)
      .testTag(TAG_OSD_PLAY)
      .clip(CircleShape)
      .background(Tokens.AccentGradient)
      .semantics { this.contentDescription = contentDescription }
      .focusRequester(focusRequester)
      // Observes the focus target supplied by clickable().
      .onFocusChanged { focused = it.isFocused }
      .clickable { onActivity(); onClick() }
      .semantics { this[OsdFocused] = focused },
    contentAlignment = Alignment.Center,
  ) {
    if (focused) Box(Modifier.fillMaxSize().clip(CircleShape).background(Color.White.copy(alpha = 0.12f)))
    if (focused) Box(Modifier.fillMaxSize().border(2.dp, Tokens.Accent2, CircleShape))
    if (playing) PauseIcon() else PlayIcon()
  }
}

@Composable
private fun RoundButton(
  label: String,
  text: String?,
  tag: String,
  onClick: () -> Unit,
  onActivity: () -> Unit,
  focusRequester: FocusRequester? = null,
  onFocusChange: ((Boolean) -> Unit)? = null,
  content: @Composable () -> Unit,
) {
  var focused by remember { mutableStateOf(false) }
  Box(
    Modifier
      .testTag(tag)
      .clip(CircleShape)
      .background(if (focused) Tokens.Panel2 else Color.White.copy(alpha = 0.14f))
      .then(if (focused) Modifier.border(1.5.dp, Tokens.Accent2, CircleShape) else Modifier)
      .semantics { this.contentDescription = label }
      .then(if (focusRequester != null) Modifier.focusRequester(focusRequester) else Modifier)
      // Observes the focus target supplied by clickable().
      .onFocusChanged { focused = it.isFocused; onFocusChange?.invoke(it.isFocused) }
      .clickable { onActivity(); onClick() }
      .semantics { this[OsdFocused] = focused }
      .padding(horizontal = 16.dp, vertical = 9.dp),
    contentAlignment = Alignment.Center,
  ) {
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(7.dp)) {
      content()
      if (text != null) {
        Text(text, color = if (focused) Tokens.Text else Color.White, fontSize = 12.sp, fontWeight = FontWeight.Bold)
      }
    }
  }
}

const val TAG_SEEK_STRIP = "seek_strip"
const val TAG_SEEK_STRIP_POSITION = "seek_strip_position"
const val TAG_SEEK_STRIP_DURATION = "seek_strip_duration"

/**
 * The timeline a seek shows while the controls are hidden: the target time, the bar and the
 * length, inside the safe area the way the OSD draws them, but with nothing to focus, so the pad
 * keeps seeking. A hairline at the very edge was lost to the overscan of most TVs.
 */
@Composable
fun SeekStrip(position: Double, duration: Double) {
  val fraction = if (duration > 0) (position / duration).toFloat().coerceIn(0f, 1f) else 0f
  Box(Modifier.fillMaxSize(), contentAlignment = Alignment.BottomStart) {
    Row(
      Modifier
        .fillMaxWidth()
        .testTag(TAG_SEEK_STRIP)
        .background(Brush.verticalGradient(listOf(Color.Transparent, Color.Black.copy(alpha = 0.7f))))
        .padding(horizontal = Tokens.SafeX, vertical = Tokens.SafeY),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
      Text(playbackClock(position, duration >= 3600), color = Tokens.Text, fontSize = 13.sp, fontWeight = FontWeight.Bold, modifier = Modifier.testTag(TAG_SEEK_STRIP_POSITION))
      Box(
        Modifier
          .weight(1f)
          .height(4.dp)
          .background(Color.White.copy(alpha = 0.25f), RoundedCornerShape(999.dp)),
      ) {
        Box(Modifier.fillMaxHeight().fillMaxWidth(fraction).background(Tokens.Accent, RoundedCornerShape(999.dp)))
      }
      Text(playbackClock(duration), color = Tokens.Text, fontSize = 13.sp, modifier = Modifier.testTag(TAG_SEEK_STRIP_DURATION))
    }
  }
}

@Composable
internal fun Spinner() {
  val transition = rememberInfiniteTransition(label = "spin")
  val angle by transition.animateFloat(
    initialValue = 0f,
    targetValue = 360f,
    animationSpec = infiniteRepeatable(tween(900, easing = LinearEasing)),
    label = "angle",
  )
  Canvas(Modifier.size(46.dp).rotate(angle)) {
    drawArc(
      color = Tokens.Accent,
      startAngle = 0f,
      sweepAngle = 280f,
      useCenter = false,
      style = Stroke(width = 4.dp.toPx(), cap = StrokeCap.Round),
    )
  }
}

/** The seek icon: a ring with a gap that opens on the side the seek goes to. */
@Composable
private fun SeekIcon(forward: Boolean) {
  Canvas(Modifier.size(20.dp)) {
    drawArc(
      color = Color.White,
      startAngle = if (forward) 120f else 60f,
      sweepAngle = 240f,
      useCenter = false,
      style = Stroke(width = 2.dp.toPx(), cap = StrokeCap.Round),
    )
  }
}

/** The Sources mark: a list whose top row is the one playing. */
@Composable
private fun SourcesIcon() {
  Canvas(Modifier.size(18.dp)) {
    val bar = 3.dp.toPx()
    val gap = 2.5.dp.toPx()
    val radius = CornerRadius(bar / 2f, bar / 2f)
    drawRoundRect(Color.White, topLeft = Offset(0f, 0f), size = Size(size.width * 0.62f, bar), cornerRadius = radius)
    drawRoundRect(Color.White.copy(alpha = 0.55f), topLeft = Offset(0f, bar + gap), size = Size(size.width * 0.85f, bar), cornerRadius = radius)
    drawRoundRect(Color.White.copy(alpha = 0.55f), topLeft = Offset(0f, (bar + gap) * 2f), size = Size(size.width, bar), cornerRadius = radius)
  }
}

@Composable
private fun PlayIcon() {
  Canvas(Modifier.size(16.dp)) {
    val path = Path().apply {
      moveTo(size.width * 0.18f, 0f)
      lineTo(size.width, size.height / 2f)
      lineTo(size.width * 0.18f, size.height)
      close()
    }
    drawPath(path, Color.White)
  }
}

@Composable
private fun PauseIcon() {
  Canvas(Modifier.size(16.dp)) {
    drawRect(Color.White, topLeft = Offset(0f, 0f), size = Size(size.width * 0.28f, size.height))
    drawRect(Color.White, topLeft = Offset(size.width * 0.62f, 0f), size = Size(size.width * 0.28f, size.height))
  }
}
