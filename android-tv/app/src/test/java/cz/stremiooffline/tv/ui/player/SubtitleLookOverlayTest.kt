package cz.stremiooffline.tv.ui.player

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.unit.DpRect
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** The Compose cue layer in the account's look; 540 dp high, so 1 % of the screen is 5.4 dp. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class SubtitleLookOverlayTest {

  @get:Rule val compose = createComposeRule()

  private var look by mutableStateOf(DEFAULT_SUBTITLE_LOOK)

  private fun mount(initial: SubtitleLook) {
    look = initial
    compose.setContent { SubtitleOverlay("A line of dialogue", lifted = false, look = look) }
    compose.waitForIdle()
  }

  private fun cue(): DpRect = compose.onNodeWithTag(TagSubtitleOverlay).getUnclippedBoundsInRoot()
  private fun gap(): Float = (compose.onRoot().getUnclippedBoundsInRoot().bottom - cue().bottom).value

  @Test
  fun `the default look keeps the bottom margin`() {
    mount(DEFAULT_SUBTITLE_LOOK)
    assertEquals(SUBTITLE_BOTTOM.value, gap(), 1f)
  }

  private fun fontSizeSp(): Float {
    val layouts = mutableListOf<TextLayoutResult>()
    compose.onNodeWithTag(TagSubtitleOverlay).performSemanticsAction(SemanticsActions.GetTextLayoutResult) { it(layouts) }
    return layouts.single().layoutInput.style.fontSize.value
  }

  @Test
  fun `the size scales the font from today's 4,5 percent of the screen height`() {
    mount(DEFAULT_SUBTITLE_LOOK)
    assertEquals(540f * SUBTITLE_HEIGHT_FRACTION, fontSizeSp(), 0.01f)
    look = DEFAULT_SUBTITLE_LOOK.copy(size = 150)
    compose.waitForIdle()
    assertEquals(540f * SUBTITLE_HEIGHT_FRACTION * 1.5f, fontSizeSp(), 0.01f)
  }

  @Test
  fun `the position lifts the cue by that share of the screen`() {
    mount(DEFAULT_SUBTITLE_LOOK.copy(position = 20))
    assertEquals(SUBTITLE_BOTTOM.value + 540f * 0.2f, gap(), 2f)
  }

  @Test
  fun `a box background keeps the text inside its padding above the margin`() {
    mount(DEFAULT_SUBTITLE_LOOK.copy(background = SubtitleBackground.Box))
    val boxed = gap()
    assertTrue("the boxed cue ($boxed) sits above the bare margin", boxed > SUBTITLE_BOTTOM.value)
  }

  @Test
  fun `every look renders`() {
    mount(DEFAULT_SUBTITLE_LOOK)
    for (edge in SubtitleEdge.entries) for (background in SubtitleBackground.entries) {
      look = DEFAULT_SUBTITLE_LOOK.copy(edge = edge, background = background, color = SubtitleColor.Cyan, textOpacity = 50)
      compose.waitForIdle()
      compose.onNodeWithTag(TagSubtitleOverlay).assertExists()
    }
  }
}
