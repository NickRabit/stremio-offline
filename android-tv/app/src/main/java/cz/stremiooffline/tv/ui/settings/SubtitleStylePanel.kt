package cz.stremiooffline.tv.ui.settings

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import cz.stremiooffline.tv.R
import cz.stremiooffline.tv.ui.catalog.PanelOption
import cz.stremiooffline.tv.ui.catalog.SidePanel
import cz.stremiooffline.tv.ui.catalog.SidePanelWidth
import cz.stremiooffline.tv.ui.player.DEFAULT_SUBTITLE_LOOK
import cz.stremiooffline.tv.ui.player.SUBTITLE_BACKGROUND_OPACITIES
import cz.stremiooffline.tv.ui.player.SUBTITLE_POSITIONS
import cz.stremiooffline.tv.ui.player.SUBTITLE_SIZES
import cz.stremiooffline.tv.ui.player.SUBTITLE_TEXT_OPACITIES
import cz.stremiooffline.tv.ui.player.SubtitleBackground
import cz.stremiooffline.tv.ui.player.SubtitleColor
import cz.stremiooffline.tv.ui.player.SubtitleEdge
import cz.stremiooffline.tv.ui.player.SubtitleLook
import cz.stremiooffline.tv.ui.player.SubtitleOverlay
import cz.stremiooffline.tv.ui.player.toDto
import cz.stremiooffline.tv.ui.player.toLook
import java.text.NumberFormat
import java.util.Locale

const val TagSubtitleStylePreview = "subtitle_style_preview"
const val TagSubtitleStyleEditing = "subtitle_style_editing"
const val TagSubtitleStyleHdr = "subtitle_style_hdr"
const val TagSubtitleStyleReset = "subtitle_style_reset"

/** One editable field of a look; the row's tag is `subtitle_style_<id>`. */
enum class SubtitleField(val id: String) {
  Size("size"), Color("color"), TextOpacity("text_opacity"), Background("background"),
  BackgroundOpacity("background_opacity"), Edge("edge"), Position("position"),
}

fun subtitleFieldTag(field: SubtitleField): String = "subtitle_style_${field.id}"

/** The next preset of [current] in [values], [step] places on and wrapping round. */
internal fun <T> List<T>.cycled(current: T, step: Int): T {
  val index = indexOf(current).coerceAtLeast(0)
  return this[Math.floorMod(index + step, size)]
}

/** [look] with [field] moved [step] presets on, the way OK and Left/Right move it. */
internal fun SubtitleLook.stepped(field: SubtitleField, step: Int): SubtitleLook = when (field) {
  SubtitleField.Size -> copy(size = SUBTITLE_SIZES.cycled(size, step))
  SubtitleField.Color -> copy(color = SubtitleColor.entries.cycled(color, step))
  SubtitleField.TextOpacity -> copy(textOpacity = SUBTITLE_TEXT_OPACITIES.cycled(textOpacity, step))
  SubtitleField.Background -> copy(background = SubtitleBackground.entries.cycled(background, step))
  SubtitleField.BackgroundOpacity -> copy(backgroundOpacity = SUBTITLE_BACKGROUND_OPACITIES.cycled(backgroundOpacity, step))
  SubtitleField.Edge -> copy(edge = SubtitleEdge.entries.cycled(edge, step))
  SubtitleField.Position -> copy(position = SUBTITLE_POSITIONS.cycled(position, step))
}

/**
 * The looks after [field] of the look being edited moved [step] presets. Editing the HDR look
 * needs one to be saved; otherwise the base look is edited, as on the web.
 */
internal fun SubtitleStyles.stepped(editingHdr: Boolean, field: SubtitleField, step: Int): SubtitleStyles =
  if (editingHdr && hdr != null) copy(hdr = hdr.toLook().stepped(field, step).toDto())
  else copy(sdr = sdr.toLook().stepped(field, step).toDto())

/** The web's "Own style" for HDR: the base look, with the text dimmed to 75 %. */
internal fun SubtitleStyles.withOwnHdr(): SubtitleStyles = copy(hdr = sdr.toLook().copy(textOpacity = 75).toDto())

private fun percent(value: Int, locale: Locale): String = NumberFormat.getPercentInstance(locale).format(value / 100.0)

@Composable
private fun fieldValue(field: SubtitleField, look: SubtitleLook, locale: Locale): String = when (field) {
  SubtitleField.Size -> percent(look.size, locale)
  SubtitleField.Color -> stringResource(
    when (look.color) {
      SubtitleColor.White -> R.string.settings_subtitle_color_white
      SubtitleColor.Yellow -> R.string.settings_subtitle_color_yellow
      SubtitleColor.Cyan -> R.string.settings_subtitle_color_cyan
      SubtitleColor.Green -> R.string.settings_subtitle_color_green
      SubtitleColor.Grey -> R.string.settings_subtitle_color_grey
    },
  )
  SubtitleField.TextOpacity -> percent(look.textOpacity, locale)
  SubtitleField.Background -> stringResource(
    when (look.background) {
      SubtitleBackground.None -> R.string.settings_subtitle_background_none
      SubtitleBackground.Box -> R.string.settings_subtitle_background_box
      SubtitleBackground.Line -> R.string.settings_subtitle_background_line
    },
  )
  SubtitleField.BackgroundOpacity -> percent(look.backgroundOpacity, locale)
  SubtitleField.Edge -> stringResource(
    when (look.edge) {
      SubtitleEdge.Shadow -> R.string.settings_subtitle_edge_shadow
      SubtitleEdge.Outline -> R.string.settings_subtitle_edge_outline
      SubtitleEdge.None -> R.string.settings_subtitle_edge_none
    },
  )
  SubtitleField.Position ->
    if (look.position == 0) stringResource(R.string.settings_subtitle_position_default)
    else "+" + percent(look.position, locale)
}

@Composable
private fun fieldLabel(field: SubtitleField): String = stringResource(
  when (field) {
    SubtitleField.Size -> R.string.settings_subtitle_size
    SubtitleField.Color -> R.string.settings_subtitle_color
    SubtitleField.TextOpacity -> R.string.settings_subtitle_text_opacity
    SubtitleField.Background -> R.string.settings_subtitle_background
    SubtitleField.BackgroundOpacity -> R.string.settings_subtitle_background_opacity
    SubtitleField.Edge -> R.string.settings_subtitle_edge
    SubtitleField.Position -> R.string.settings_subtitle_position
  },
)

/** What the Settings row says: the default, or the size and colour of the base look. */
@Composable
fun subtitleStyleSummary(styles: SubtitleStyles): String {
  val locale = LocalConfiguration.current.locales[0]
  val look = styles.sdr.toLook()
  if (look == DEFAULT_SUBTITLE_LOOK && styles.hdr == null) return stringResource(R.string.settings_subtitle_position_default)
  return fieldValue(SubtitleField.Size, look, locale) + " · " + fieldValue(SubtitleField.Color, look, locale)
}

/**
 * Edits the account's subtitle looks. Each row moves its field to the next preset on OK or Right
 * and back on Left; every change is saved at once. The cue is previewed at its real size on the
 * part of the screen the panel leaves free.
 */
@Composable
fun SubtitleStylePanel(
  styles: SubtitleStyles,
  onChange: (SubtitleStyles) -> Unit,
  onClose: () -> Unit,
  panelFocus: FocusRequester,
) {
  val locale = LocalConfiguration.current.locales[0]
  var editingHdr by rememberSaveable { mutableStateOf(false) }
  val hdrSaved = styles.hdr != null
  val showingHdr = editingHdr && hdrSaved
  val look = (if (showingHdr) styles.hdr else styles.sdr).toLook()

  SidePanel(
    title = stringResource(R.string.settings_subtitle_style_title),
    onClose = onClose,
    modifier = Modifier.testTag(TagSettingsPanel),
    initialFocus = panelFocus,
  ) {
    if (hdrSaved) {
      PanelOption(
        text = stringResource(if (showingHdr) R.string.settings_subtitle_editing_hdr else R.string.settings_subtitle_editing_sdr),
        onClick = { editingHdr = !showingHdr },
        modifier = Modifier.testTag(TagSubtitleStyleEditing),
      )
    }
    SubtitleField.entries.forEach { field ->
      // The opacity of no background changes nothing, so the row waits for a background.
      if (field == SubtitleField.BackgroundOpacity && look.background == SubtitleBackground.None) return@forEach
      PanelOption(
        text = fieldLabel(field),
        supportingText = fieldValue(field, look, locale),
        onClick = { onChange(styles.stepped(showingHdr, field, 1)) },
        modifier = Modifier
          .testTag(subtitleFieldTag(field))
          .then(if (field == SubtitleField.Size) Modifier.focusRequester(panelFocus) else Modifier)
          .onPreviewKeyEvent { event ->
            val step = when (event.key) {
              Key.DirectionLeft -> -1
              Key.DirectionRight -> 1
              else -> return@onPreviewKeyEvent false
            }
            if (event.type == KeyEventType.KeyDown) onChange(styles.stepped(showingHdr, field, step))
            true
          },
      )
    }
    PanelOption(
      text = stringResource(R.string.settings_subtitle_hdr),
      supportingText = stringResource(if (hdrSaved) R.string.settings_subtitle_hdr_own else R.string.settings_subtitle_hdr_same) +
        "\n" + stringResource(R.string.settings_subtitle_hdr_hint),
      onClick = {
        if (hdrSaved) {
          editingHdr = false
          onChange(styles.copy(hdr = null))
        } else {
          editingHdr = true
          onChange(styles.withOwnHdr())
        }
      },
      modifier = Modifier.testTag(TagSubtitleStyleHdr),
    )
    // Always present: a row that vanished under focus would leave the remote with nothing to move.
    PanelOption(
      text = stringResource(R.string.settings_subtitle_style_reset),
      onClick = {
        editingHdr = false
        onChange(SubtitleStyles())
      },
      modifier = Modifier.testTag(TagSubtitleStyleReset),
    )
  }

  // The cue at its real size, over a stand-in for the picture, beside the panel.
  Box(
    Modifier
      .fillMaxSize()
      .padding(end = SidePanelWidth)
      .background(Brush.verticalGradient(listOf(Color(0xFF18202B), Color(0xFF030507))))
      .testTag(TagSubtitleStylePreview),
  ) {
    SubtitleOverlay(
      text = stringResource(R.string.settings_subtitle_preview_line1) + "\n" + stringResource(R.string.settings_subtitle_preview_line2),
      lifted = false,
      look = look,
    )
  }
}
