package cz.stremiooffline.tv.ui.idle

import cz.stremiooffline.tv.data.HomeCard
import cz.stremiooffline.tv.data.HomeRow
import cz.stremiooffline.tv.data.HomeRowStatus
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertSame
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class IdleSlidesTest {
  @Before
  fun resetInput() {
    IdleInput.lastInput.value = 0
    IdleInput.interceptor = null
    IdleInput.touchInterceptor = null
  }

  @After
  fun clearInput() {
    resetInput()
  }

  private fun card(key: String, title: String, wide: String? = "wide/$key") = HomeCard.Discovery(
    key = key,
    type = "movie",
    id = key,
    name = title,
    title = title,
    wide = wide,
    year = "2001",
  )

  private fun row(vararg cards: HomeCard) = HomeRow(
    status = HomeRowStatus.Ok,
    items = cards.toList(),
    hasMore = false,
    partial = false,
  )

  @Test
  fun `rows interleave while blank art is skipped and titles are deduplicated`() {
    val first = card("first", "First")
    val duplicate = card("duplicate", "First")
    val lastTonight = card("last-tonight", "Last tonight")
    val recent = card("recent", "Recent")
    val recentLast = card("recent-last", "Recent last")
    val slides = idleSlides(
      listOf(
        row(first, card("poster-only", "Poster only", wide = " "), duplicate, lastTonight),
        row(recent, recentLast),
      ),
    )

    assertEquals(listOf("First", "Recent", "Recent last", "Last tonight"), slides.map { it.title })
    assertSame(first, slides.first().card)
    assertEquals("wide/first", slides.first().image)
    assertEquals("2001", slides.first().year)
  }

  @Test
  fun `a limit stops the round robin at the requested count`() {
    val slides = idleSlides(
      listOf(
        row(card("a", "A"), card("b", "B"), card("c", "C")),
        row(card("d", "D"), card("e", "E")),
      ),
      limit = 4,
    )

    assertEquals(listOf("A", "D", "B", "E"), slides.map { it.title })
  }

  @Test
  fun `a non-positive limit yields no slides`() {
    assertEquals(emptyList<IdleSlide>(), idleSlides(listOf(row(card("a", "A"))), limit = 0))
  }
}
