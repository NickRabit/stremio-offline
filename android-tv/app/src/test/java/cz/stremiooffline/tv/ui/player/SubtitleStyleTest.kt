package cz.stremiooffline.tv.ui.player

import android.graphics.Color
import androidx.media3.ui.CaptionStyleCompat
import androidx.media3.ui.SubtitleView
import androidx.test.core.app.ApplicationProvider
import cz.stremiooffline.tv.data.ApiJson
import cz.stremiooffline.tv.data.SettingsResponse
import cz.stremiooffline.tv.data.SubtitleStyleDto
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** The account's subtitle look as the server stores it (web 0.7.170), read and mapped on the TV. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class SubtitleStyleTest {

  private val custom = SubtitleStyleDto(
    size = 150, color = "yellow", textOpacity = 75, background = "box",
    backgroundOpacity = 50, edge = "outline", position = 10,
  )
  private val hdrStyle = SubtitleStyleDto(color = "grey", textOpacity = 50)

  @Test
  fun `no saved style is the default look`() {
    assertEquals(DEFAULT_SUBTITLE_LOOK, (null as SubtitleStyleDto?).toLook())
    assertTrue(SubtitleStyleDto().toLook().isDefault)
  }

  @Test
  fun `a full valid style maps every field`() {
    assertEquals(
      SubtitleLook(150, SubtitleColor.Yellow, 75, SubtitleBackground.Box, 50, SubtitleEdge.Outline, 10),
      custom.toLook(),
    )
  }

  @Test
  fun `an unsupported value takes only that field's default`() {
    val look = custom.copy(size = 90, color = "pink", edge = "glow").toLook()
    assertEquals(100, look.size)
    assertEquals(SubtitleColor.White, look.color)
    assertEquals(SubtitleEdge.Shadow, look.edge)
    assertEquals(75, look.textOpacity)
    assertEquals(SubtitleBackground.Box, look.background)
    assertEquals(50, look.backgroundOpacity)
    assertEquals(10, look.position)
  }

  @Test
  fun `out of range numbers fall back field by field`() {
    val look = SubtitleStyleDto(textOpacity = 0, backgroundOpacity = 101, position = -5).toLook()
    assertEquals(DEFAULT_SUBTITLE_LOOK, look)
  }

  @Test
  fun `settings decode both styles beside unknown keys`() {
    val body = """
      {"subtitleLanguage":"cs","somethingNew":{"a":1},
       "subtitleStyle":{"size":125,"color":"cyan","textOpacity":100,"background":"line","backgroundOpacity":25,"edge":"none","position":5},
       "subtitleStyleHdr":{"size":100,"color":"grey","textOpacity":50,"background":"none","backgroundOpacity":75,"edge":"shadow","position":0}}
    """.trimIndent()
    val settings = ApiJson.decodeFromString(SettingsResponse.serializer(), body)
    assertEquals(SubtitleStyleDto(125, "cyan", 100, "line", 25, "none", 5), settings.subtitleStyle)
    assertEquals("grey", settings.subtitleStyleHdr?.color)
  }

  @Test
  fun `settings without styles decode to nulls`() {
    val settings = ApiJson.decodeFromString(SettingsResponse.serializer(), """{"hideSpoilers":true}""")
    assertNull(settings.subtitleStyle)
    assertNull(settings.subtitleStyleHdr)
  }

  @Test
  fun `the hdr look applies only while hdr plays and one is saved`() {
    val both = SettingsResponse(subtitleStyle = custom, subtitleStyleHdr = hdrStyle)
    val baseOnly = SettingsResponse(subtitleStyle = custom)
    assertEquals(hdrStyle.toLook(), effectiveSubtitleLook(both, hdr = true))
    assertEquals(custom.toLook(), effectiveSubtitleLook(both, hdr = false))
    assertEquals(custom.toLook(), effectiveSubtitleLook(baseOnly, hdr = true))
    assertEquals(custom.toLook(), effectiveSubtitleLook(baseOnly, hdr = false))
    assertNull("no saved look leaves the system caption style", effectiveSubtitleLook(SettingsResponse(), hdr = true))
    // A look saved with every field at its default is still a choice, unlike no look at all.
    assertEquals(DEFAULT_SUBTITLE_LOOK, effectiveSubtitleLook(SettingsResponse(subtitleStyle = SubtitleStyleDto()), hdr = false))
    assertEquals(hdrStyle.toLook(), effectiveSubtitleLook(SettingsResponse(subtitleStyleHdr = hdrStyle), hdr = true))
  }

  private fun look(background: SubtitleBackground = SubtitleBackground.None, edge: SubtitleEdge = SubtitleEdge.Shadow) =
    DEFAULT_SUBTITLE_LOOK.copy(background = background, backgroundOpacity = 50, edge = edge)

  @Test
  fun `a line background fills behind each line, a box fills the window`() {
    val half = Color.argb(128, 0, 0, 0)
    captionStyleFor(look(SubtitleBackground.Line)).let {
      assertEquals(half, it.backgroundColor)
      assertEquals(Color.TRANSPARENT, it.windowColor)
    }
    captionStyleFor(look(SubtitleBackground.Box)).let {
      assertEquals(Color.TRANSPARENT, it.backgroundColor)
      assertEquals(half, it.windowColor)
    }
    captionStyleFor(look(SubtitleBackground.None)).let {
      assertEquals(Color.TRANSPARENT, it.backgroundColor)
      assertEquals(Color.TRANSPARENT, it.windowColor)
    }
  }

  @Test
  fun `edges map to media3 edge types`() {
    assertEquals(CaptionStyleCompat.EDGE_TYPE_DROP_SHADOW, captionStyleFor(look(edge = SubtitleEdge.Shadow)).edgeType)
    assertEquals(CaptionStyleCompat.EDGE_TYPE_OUTLINE, captionStyleFor(look(edge = SubtitleEdge.Outline)).edgeType)
    assertEquals(CaptionStyleCompat.EDGE_TYPE_NONE, captionStyleFor(look(edge = SubtitleEdge.None)).edgeType)
    assertEquals(Color.BLACK, captionStyleFor(look()).edgeColor)
  }

  @Test
  fun `the text colour carries its opacity`() {
    val foreground = captionStyleFor(DEFAULT_SUBTITLE_LOOK.copy(color = SubtitleColor.Yellow, textOpacity = 50)).foregroundColor
    assertEquals(128.0, Color.alpha(foreground).toDouble(), 1.0)
    assertEquals(0xFFE94D, foreground and 0xFFFFFF)
  }

  private class RecordingTarget : SubtitleViewTarget {
    val calls = mutableListOf<String>()
    var lastSize = 0f
    var lastPadding = 0f
    override fun useSystemDefaults() { calls += "defaults" }
    override fun useLook(style: CaptionStyleCompat, textSizeFraction: Float, bottomPaddingFraction: Float) {
      calls += "look"
      lastSize = textSizeFraction
      lastPadding = bottomPaddingFraction
    }
  }

  @Test
  fun `media3 gets the look's size and lift, and no saved look restores its own settings`() {
    val target = RecordingTarget()
    applySubtitleLook(target, DEFAULT_SUBTITLE_LOOK.copy(size = 200, position = 20))
    assertEquals(SubtitleView.DEFAULT_TEXT_SIZE_FRACTION * 2f, target.lastSize, 0.0001f)
    assertEquals(SubtitleView.DEFAULT_BOTTOM_PADDING_FRACTION + 0.2f, target.lastPadding, 0.0001f)
    applySubtitleLook(target, DEFAULT_SUBTITLE_LOOK)
    applySubtitleLook(target, null)
    assertEquals(listOf("look", "look", "defaults"), target.calls)
  }

  @Test
  fun `a real subtitle view goes from a custom look back to the default`() {
    val view = SubtitleView(ApplicationProvider.getApplicationContext())
    applySubtitleLook(view, custom.toLook())
    applySubtitleLook(view, null)
    assertNull(view.tag)
    applySubtitleLook(view, hdrStyle.toLook())
    assertEquals(hdrStyle.toLook(), view.tag)
  }

  @Test
  fun `the lines of the file itself stay clear of the controls`() {
    val rest = SubtitleView.DEFAULT_BOTTOM_PADDING_FRACTION
    assertEquals(rest, subtitlePadding(null, lifted = false, screen = 1080, own = 1080, density = 2f), 0.0001f)
    assertEquals(264f / 1080, subtitlePadding(null, lifted = true, screen = 1080, own = 1080, density = 2f), 0.0001f)
    // A wide picture has a bar of 140 px under it.
    assertEquals(124f / 800, subtitlePadding(null, lifted = true, screen = 1080, own = 800, density = 2f), 0.0001f)
    assertEquals(rest, subtitlePadding(null, lifted = true, screen = 0, own = 0, density = 2f), 0.0001f)
  }
}
