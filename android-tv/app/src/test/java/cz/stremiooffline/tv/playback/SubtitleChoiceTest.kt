package cz.stremiooffline.tv.playback

import cz.stremiooffline.tv.data.AddonSubtitleDto
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class SubtitleChoiceTest {
  private val czech = AddonSubtitleDto(subtitleId = "cs", lang = "cs")
  private val german = AddonSubtitleDto(subtitleId = "de", lang = "de")
  private val english = AddonSubtitleDto(subtitleId = "en", lang = "en")

  private fun upgrade(
    current: SubtitleChoice,
    currentLanguage: String? = null,
    currentForced: Boolean = false,
    offered: List<AddonSubtitleDto>,
    second: String? = "de",
    spoken: String? = "en",
    understood: String? = "cs",
  ) = upgradedAddon(
    current = current,
    currentLanguage = currentLanguage,
    currentForced = currentForced,
    offered = offered,
    preferred = "cs",
    second = second,
    spoken = spoken,
    understood = understood,
  )

  @Test
  fun `forced first-language lines give way to a full first-language addon`() {
    assertEquals(czech, upgrade(SubtitleChoice.Embedded(0), "cs", currentForced = true, offered = listOf(czech)))
    assertNull(upgrade(SubtitleChoice.Embedded(0), "cs", currentForced = false, offered = listOf(czech)))
  }

  @Test
  fun `forced lines give way to a full second-language addon too`() {
    assertEquals(german, upgrade(SubtitleChoice.Embedded(0), "cs", currentForced = true, offered = listOf(german)))
  }

  @Test
  fun `nothing shown takes a first-language addon`() {
    assertEquals(czech, upgrade(SubtitleChoice.Off, offered = listOf(german, czech)))
  }

  @Test
  fun `nothing shown takes a second-language addon when the first is absent`() {
    assertEquals(german, upgrade(SubtitleChoice.Off, offered = listOf(english, german)))
  }

  @Test
  fun `a second-language embedded track yields to a first-language addon`() {
    assertEquals(
      czech,
      upgrade(SubtitleChoice.Embedded(0), currentLanguage = "de", offered = listOf(czech)),
    )
  }

  @Test
  fun `a first-language embedded track stays`() {
    assertNull(
      upgrade(SubtitleChoice.Embedded(0), currentLanguage = "cs", offered = listOf(czech)),
    )
  }

  @Test
  fun `a second-language addon yields to a first-language addon`() {
    assertEquals(
      czech,
      upgrade(SubtitleChoice.Addon("de"), currentLanguage = "de", offered = listOf(german, czech)),
    )
  }

  @Test
  fun `understood dialogue is not upgraded`() {
    assertNull(upgrade(SubtitleChoice.Off, offered = listOf(czech), spoken = "cs", understood = "cs"))
  }

  @Test
  fun `a forced first-language track chosen by the understood rule stays`() {
    assertNull(
      upgrade(
        SubtitleChoice.Embedded(0),
        currentLanguage = "cs",
        offered = listOf(czech),
        spoken = "cs",
        understood = "cs",
      ),
    )
  }

  @Test
  fun `no second language never reaches for English`() {
    assertNull(upgrade(SubtitleChoice.Off, offered = listOf(english), second = "none"))
  }
}
