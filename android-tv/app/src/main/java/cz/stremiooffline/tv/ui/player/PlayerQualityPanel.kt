package cz.stremiooffline.tv.ui.player

import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.Text
import cz.stremiooffline.tv.R
import cz.stremiooffline.tv.data.PictureZoomSteps
import cz.stremiooffline.tv.playback.QualityChoice
import cz.stremiooffline.tv.playback.Sleep
import cz.stremiooffline.tv.ui.catalog.PanelOption
import cz.stremiooffline.tv.ui.catalog.SidePanel
import cz.stremiooffline.tv.ui.theme.Tokens

const val TagQualityPanel = "quality_panel"
const val TagQualityForceNote = "quality_force_note"
const val TagSpeedRow = "quality_speed"
const val TagFillRow = "quality_fill"
const val TagZoomRow = "quality_zoom"
const val TagSleepRow = "quality_sleep"

fun qualityRowTag(name: String): String = "quality_row_$name"

/** The heights the panel offers, matching the server's `QUALITY_BITRATE` keys. */
val QUALITY_HEIGHTS = listOf(1080, 720, 480)

/** The current choice as the button and the panel row name it. `1080p` is a format, not a word. */
@Composable
internal fun qualityLabel(choice: QualityChoice, limit: Int? = null): String = when (choice) {
  QualityChoice.Original -> originalLabel(limit)
  QualityChoice.P1080 -> "1080p"
  QualityChoice.P720 -> "720p"
  QualityChoice.P480 -> "480p"
  QualityChoice.Force -> stringResource(R.string.tv_force_conversion)
}

/** Original, or the automatic choice the server caps away from home. */
@Composable
private fun originalLabel(limit: Int?): String =
  if (limit == null) stringResource(R.string.player_quality_original)
  else stringResource(R.string.player_quality_auto_limited, limit.toString())

/**
 * The Quality panel: the playback speed, Fill screen, zoom, the sleep timer, the server's own choice, three real
 * transcodes, and the forced conversion for when the picture or the sound plays badly. The ticked
 * row is re-derived from the answered descriptor by the caller.
 */
@Composable
fun PlayerQualityPanel(
  choice: QualityChoice,
  onOriginal: () -> Unit,
  onHeight: (Int) -> Unit,
  onForce: () -> Unit,
  onClose: () -> Unit,
  modifier: Modifier = Modifier,
  initialFocus: FocusRequester? = null,
  /** The speed the player runs at; the row sits above the heights, as on the web. */
  speed: Float = 1f,
  /** The asked-for speed could not be applied, so the row says why. */
  speedHeld: Boolean = false,
  /** Null while the speed is not this viewer's to choose. */
  onSpeedStep: ((Int) -> Unit)? = {},
  fill: Boolean = false,
  onFill: () -> Unit = {},
  /** The picture's zoom in percent, 100 for none; LEFT and RIGHT step it, OK goes round. */
  zoom: Int = PictureZoomSteps.OFF,
  onZoomStep: (Int) -> Unit = {},
  onZoomCycle: () -> Unit = {},
  sleep: Sleep? = null,
  /** Null while the timer is not this viewer's to set. */
  onSleepStep: ((Int) -> Unit)? = {},
  onSleepCycle: () -> Unit = {},
  /** The server's away-from-home cap. Rows above it stay selectable, so focus never skips a row,
   *  but say that the server plays them at the cap. */
  limit: Int? = null,
  /** False for an online film: the player picks its quality by the connection and nothing is converted. */
  heights: Boolean = true,
) {
  val chosenHeight = when (choice) {
    QualityChoice.P1080 -> 1080
    QualityChoice.P720 -> 720
    QualityChoice.P480 -> 480
    else -> null
  }
  val choiceIndex = when (choice) {
    QualityChoice.Original -> 0
    QualityChoice.P1080 -> 1
    QualityChoice.P720 -> 2
    QualityChoice.P480 -> 3
    QualityChoice.Force -> 4
  }
  fun row(index: Int) = Modifier.then(if (initialFocus != null && index == choiceIndex) Modifier.focusRequester(initialFocus) else Modifier)

  SidePanel(
    title = stringResource(R.string.player_quality),
    onClose = onClose,
    modifier = modifier.testTag(TagQualityPanel),
    initialFocus = initialFocus,
  ) {
    val locale = LocalConfiguration.current.locales[0]
    val speedText = if (speed == 1f) stringResource(R.string.player_speed_normal) else formatSpeed(speed, locale)
    if (onSpeedStep != null) PanelOption(
      text = stringResource(R.string.player_speed),
      supportingText = if (speedHeld) speedText + "\n" + stringResource(R.string.tv_speed_held) else speedText,
      // OK goes round the steps; LEFT and RIGHT stop at the ends, so a held RIGHT never drops to 0.5×.
      onClick = { onSpeedStep(if (speed >= PLAYBACK_SPEEDS.last()) -(PLAYBACK_SPEEDS.size - 1) else 1) },
      modifier = (if (!heights && initialFocus != null) Modifier.focusRequester(initialFocus) else Modifier)
        .testTag(TagSpeedRow)
        .onPreviewKeyEvent { event ->
          val step = when (event.key) {
            Key.DirectionLeft -> -1
            Key.DirectionRight -> 1
            else -> return@onPreviewKeyEvent false
          }
          if (event.type == KeyEventType.KeyDown) onSpeedStep(step)
          true
        },
    )
    val fillValue = stringResource(if (fill) R.string.tv_on else R.string.tv_off)
    val fillNote = stringResource(R.string.tv_fill_screen_note)
    PanelOption(
      text = stringResource(R.string.player_fill_screen),
      supportingText = "$fillValue · $fillNote",
      selected = fill,
      onClick = onFill,
      modifier = (if (!heights && onSpeedStep == null && initialFocus != null) Modifier.focusRequester(initialFocus) else Modifier).testTag(TagFillRow),
    )
    val zoomValue = if (zoom <= PictureZoomSteps.OFF) stringResource(R.string.player_zoom_off) else formatZoom(zoom, locale)
    val zoomNote = stringResource(R.string.player_zoom_note)
    PanelOption(
      text = stringResource(R.string.player_zoom),
      supportingText = "$zoomValue · $zoomNote",
      selected = zoom > PictureZoomSteps.OFF,
      onClick = onZoomCycle,
      modifier = Modifier
        .testTag(TagZoomRow)
        .onPreviewKeyEvent { event ->
          val step = when (event.key) {
            Key.DirectionLeft -> -1
            Key.DirectionRight -> 1
            else -> return@onPreviewKeyEvent false
          }
          if (event.type == KeyEventType.KeyDown) onZoomStep(step)
          true
        },
    )
    if (onSleepStep != null) PanelOption(
      text = stringResource(R.string.player_sleep),
      supportingText = "${sleepText(sleep) ?: stringResource(R.string.player_sleep_off)} · ${stringResource(R.string.player_sleep_note)}",
      selected = sleep != null,
      onClick = onSleepCycle,
      modifier = Modifier
        .testTag(TagSleepRow)
        .onPreviewKeyEvent { event ->
          val step = when (event.key) {
            Key.DirectionLeft -> -1
            Key.DirectionRight -> 1
            else -> return@onPreviewKeyEvent false
          }
          if (event.type == KeyEventType.KeyDown) onSleepStep(step)
          true
        },
    )
    if (!heights) return@SidePanel
    PanelOption(
      text = originalLabel(limit),
      onClick = onOriginal,
      selected = choice == QualityChoice.Original,
      modifier = row(0).testTag(qualityRowTag("original")),
    )
    QUALITY_HEIGHTS.forEachIndexed { offset, height ->
      PanelOption(
        text = "${height}p",
        supportingText = if (limit != null && height > limit) stringResource(R.string.player_quality_above_limit) else null,
        onClick = { onHeight(height) },
        selected = chosenHeight == height,
        modifier = row(offset + 1).testTag(qualityRowTag(height.toString())),
      )
    }
    PanelOption(
      text = stringResource(R.string.tv_force_conversion),
      onClick = onForce,
      selected = choice == QualityChoice.Force,
      modifier = row(4).testTag(qualityRowTag("force")),
    )
    Text(
      stringResource(R.string.tv_force_conversion_note),
      color = Tokens.Muted,
      fontSize = 10.5.sp,
      lineHeight = 15.sp,
      modifier = Modifier.padding(horizontal = 12.dp).testTag(TagQualityForceNote),
    )
  }
}

/** A zoom step as the viewer's language writes a percentage, "120 %" or "120%". */
internal fun formatZoom(percent: Int, locale: java.util.Locale): String =
  java.text.NumberFormat.getPercentInstance(locale).format(percent / 100.0)
