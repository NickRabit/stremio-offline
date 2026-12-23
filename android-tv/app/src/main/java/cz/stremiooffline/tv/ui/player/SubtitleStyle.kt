@file:OptIn(UnstableApi::class)

package cz.stremiooffline.tv.ui.player

import android.graphics.Color as AndroidColor
import androidx.annotation.OptIn
import androidx.media3.common.util.UnstableApi
import androidx.media3.ui.CaptionStyleCompat
import androidx.media3.ui.SubtitleView
import cz.stremiooffline.tv.data.SettingsResponse
import cz.stremiooffline.tv.data.SubtitleStyleDto

/** The web's subtitle colours (`web/src/subtitle-style.ts`, `COLOR_RGB`), as 0xRRGGBB. */
enum class SubtitleColor(val key: String, val rgb: Int) {
  White("white", 0xFFFFFF),
  Yellow("yellow", 0xFFE94D),
  Cyan("cyan", 0x5CE1F0),
  Green("green", 0x7CF0A8),
  Grey("grey", 0xC8C8C8),
}

enum class SubtitleBackground(val key: String) { None("none"), Box("box"), Line("line") }

enum class SubtitleEdge(val key: String) { Shadow("shadow"), Outline("outline"), None("none") }

val SUBTITLE_SIZES = listOf(75, 100, 125, 150, 200)
val SUBTITLE_TEXT_OPACITIES = listOf(100, 75, 50)
val SUBTITLE_BACKGROUND_OPACITIES = listOf(25, 50, 75, 100)
val SUBTITLE_POSITIONS = listOf(0, 5, 10, 15, 20)

/** One account subtitle look with every field a supported preset. [position] is a percentage of
 *  the screen height added above the usual cue clearance. */
data class SubtitleLook(
  val size: Int,
  val color: SubtitleColor,
  val textOpacity: Int,
  val background: SubtitleBackground,
  val backgroundOpacity: Int,
  val edge: SubtitleEdge,
  val position: Int,
) {
  val isDefault: Boolean get() = this == DEFAULT_SUBTITLE_LOOK
}

val DEFAULT_SUBTITLE_LOOK = SubtitleLook(
  size = 100,
  color = SubtitleColor.White,
  textOpacity = 100,
  background = SubtitleBackground.None,
  backgroundOpacity = 75,
  edge = SubtitleEdge.Shadow,
  position = 0,
)

/** Field by field like the server's `normalizeSubtitleStyle`: an unsupported value takes that
 *  field's default, and no saved style is the default look. */
fun SubtitleStyleDto?.toLook(): SubtitleLook {
  if (this == null) return DEFAULT_SUBTITLE_LOOK
  val d = DEFAULT_SUBTITLE_LOOK
  return SubtitleLook(
    size = size.takeIf { it in SUBTITLE_SIZES } ?: d.size,
    color = SubtitleColor.entries.firstOrNull { it.key == color } ?: d.color,
    textOpacity = textOpacity.takeIf { it in SUBTITLE_TEXT_OPACITIES } ?: d.textOpacity,
    background = SubtitleBackground.entries.firstOrNull { it.key == background } ?: d.background,
    backgroundOpacity = backgroundOpacity.takeIf { it in SUBTITLE_BACKGROUND_OPACITIES } ?: d.backgroundOpacity,
    edge = SubtitleEdge.entries.firstOrNull { it.key == edge } ?: d.edge,
    position = position.takeIf { it in SUBTITLE_POSITIONS } ?: d.position,
  )
}

/** The web's `effectiveSubtitleStyle`: the HDR look while HDR plays and one is saved, otherwise
 *  the base look, otherwise the default. */
/**
 * The account's look for this title, or null when it never saved one. Null, not the default look,
 * is what leaves Media3's system caption style in place: a look saved with every field at its
 * default is still the viewer's choice and is drawn as such.
 */
fun effectiveSubtitleLook(settings: SettingsResponse, hdr: Boolean): SubtitleLook? = when {
  hdr && settings.subtitleStyleHdr != null -> settings.subtitleStyleHdr.toLook()
  settings.subtitleStyle != null -> settings.subtitleStyle.toLook()
  else -> null
}

private fun argb(alphaPercent: Int, rgb: Int): Int =
  ((alphaPercent * 255 + 50) / 100 shl 24) or (rgb and 0xFFFFFF)

/** Media3's caption style for a look that is not the default. */
fun captionStyleFor(look: SubtitleLook): CaptionStyleCompat {
  val backdrop = argb(look.backgroundOpacity, 0x000000)
  return CaptionStyleCompat(
    /* foregroundColor = */ argb(look.textOpacity, look.color.rgb),
    /* backgroundColor = */ if (look.background == SubtitleBackground.Line) backdrop else AndroidColor.TRANSPARENT,
    /* windowColor = */ if (look.background == SubtitleBackground.Box) backdrop else AndroidColor.TRANSPARENT,
    /* edgeType = */ when (look.edge) {
      SubtitleEdge.Shadow -> CaptionStyleCompat.EDGE_TYPE_DROP_SHADOW
      SubtitleEdge.Outline -> CaptionStyleCompat.EDGE_TYPE_OUTLINE
      SubtitleEdge.None -> CaptionStyleCompat.EDGE_TYPE_NONE
    },
    /* edgeColor = */ AndroidColor.BLACK,
    /* typeface = */ null,
  )
}

/** The calls [applySubtitleLook] makes, so a test can see them without Media3's private state. */
interface SubtitleViewTarget {
  fun useSystemDefaults()
  fun useLook(style: CaptionStyleCompat, textSizeFraction: Float, bottomPaddingFraction: Float)
}

/** Media3's own SubtitleView, set the way PlayerView sets it up or to a custom look. */
class Media3SubtitleTarget(private val view: SubtitleView) : SubtitleViewTarget {
  override fun useSystemDefaults() {
    view.setApplyEmbeddedStyles(true)
    view.setApplyEmbeddedFontSizes(true)
    view.setUserDefaultStyle()
    view.setUserDefaultTextSize()
    view.setBottomPaddingFraction(SubtitleView.DEFAULT_BOTTOM_PADDING_FRACTION)
  }

  override fun useLook(style: CaptionStyleCompat, textSizeFraction: Float, bottomPaddingFraction: Float) {
    // The account's look wins over a file's own (ASS or embedded) colours and sizes.
    view.setApplyEmbeddedStyles(false)
    view.setApplyEmbeddedFontSizes(false)
    view.setStyle(style)
    view.setFractionalTextSize(textSizeFraction)
    view.setBottomPaddingFraction(bottomPaddingFraction)
  }
}

/**
 * Sets Media3's renderer, which draws embedded text tracks in direct play, to [look]. The default
 * look restores what PlayerView sets up, so the same view can go back and forth.
 */
fun applySubtitleLook(target: SubtitleViewTarget, look: SubtitleLook?) {
  if (look == null) {
    target.useSystemDefaults()
  } else {
    target.useLook(
      captionStyleFor(look),
      SubtitleView.DEFAULT_TEXT_SIZE_FRACTION * look.size / 100f,
      SubtitleView.DEFAULT_BOTTOM_PADDING_FRACTION + look.position / 100f,
    )
  }
}

/**
 * The space Media3 keeps under the lines it draws itself, as a fraction of its own height. [lifted]
 * holds them clear of the controls the way [SubtitleOverlay] does; the bar under a wide picture
 * already holds part of that distance. A line whose file places it elsewhere stays there.
 */
internal fun subtitlePadding(look: SubtitleLook?, lifted: Boolean, screen: Int, own: Int, density: Float): Float {
  val position = (look?.position ?: 0) / 100f
  val rest = SubtitleView.DEFAULT_BOTTOM_PADDING_FRACTION + position
  if (!lifted || screen <= 0 || own <= 0) return rest
  val bar = ((screen - own) / 2).coerceAtLeast(0)
  return maxOf(rest, (SUBTITLE_LIFTED_BOTTOM.value * density - bar) / own + position)
}

/** Sets [view] only when the look changed: the player recomposes often, and the default look
 *  reads the system caption settings each time it is applied. */
fun applySubtitleLook(view: SubtitleView, look: SubtitleLook?) {
  if (view.tag == look) return
  applySubtitleLook(Media3SubtitleTarget(view), look)
  view.tag = look
}

/** The wire shape of [this] look, every field present as the server requires. */
fun SubtitleLook.toDto(): SubtitleStyleDto = SubtitleStyleDto(
  size = size,
  color = color.key,
  textOpacity = textOpacity,
  background = background.key,
  backgroundOpacity = backgroundOpacity,
  edge = edge.key,
  position = position,
)
