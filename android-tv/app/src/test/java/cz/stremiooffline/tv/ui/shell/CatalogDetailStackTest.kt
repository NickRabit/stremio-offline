package cz.stremiooffline.tv.ui.shell

import cz.stremiooffline.tv.data.MetaDto
import cz.stremiooffline.tv.data.RelatedTitleDto
import cz.stremiooffline.tv.ui.catalog.CatalogDetailArgs
import cz.stremiooffline.tv.data.TitleRowDto
import cz.stremiooffline.tv.data.TitlePersonDto
import cz.stremiooffline.tv.ui.detail.AddonRowArgs
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Test

class CatalogDetailStackTest {

  private fun args(id: String) = CatalogDetailArgs(
    meta = MetaDto(id = id, type = "movie", name = id),
    addonName = "Cinemeta",
    type = "movie",
  )

  private fun related(id: String) = RelatedTitleDto(type = "movie", id = id, name = id)

  @Test
  fun `Back returns through two related titles and restores each card`() {
    val stack = CatalogDetailStack()
    val first = args("tt1")
    stack.pushRelated(first, related("tt2"))
    val second = stack.detailFor(related("tt2"), first)
    stack.pushRelated(second, related("tt3"))
    val third = stack.detailFor(related("tt3"), second)

    assertEquals("tt3", third.meta.id)
    val previous = stack.pop() as CatalogStackEntry.Detail
    assertEquals("tt2", previous.args.meta.id)
    assertEquals("tt3", previous.args.focusRelatedId)
    val firstAgain = stack.pop() as CatalogStackEntry.Detail
    assertEquals("tt1", firstAgain.args.meta.id)
    assertEquals("tt2", firstAgain.args.focusRelatedId)
    assertNull(stack.pop())
  }

  @Test
  fun `Back to a title opened to play does not start it again`() {
    val stack = CatalogDetailStack()
    val playing = args("tt1").copy(autoPlay = true)

    stack.pushRelated(playing, related("tt2"))
    stack.pushPerson(playing, TitlePersonDto(name = "Ada"))

    val person = stack.pop() as CatalogStackEntry.Detail
    assertFalse(person.args.autoPlay)
    val related = stack.pop() as CatalogStackEntry.Detail
    assertFalse(related.args.autoPlay)
  }

  @Test
  fun `a person search clears the related history`() {
    val stack = CatalogDetailStack()
    stack.pushRelated(args("tt1"), related("tt2"))

    stack.clear()

    assertNull(stack.pop())
  }

  @Test
  fun `row screens return through the grid to the detail that opened it`() {
    val stack = CatalogDetailStack()
    val current = args("tt1")
    val row = AddonRowArgs(
      row = TitleRowDto(kind = "studio", name = "Studio"),
      type = "movie",
      id = "tt1",
    )

    stack.pushRow(current, "addon-row:0:show-all")
    stack.pushRowScreen(row.copy(focusKey = "movie:tt2"))
    val screen = stack.pop() as CatalogStackEntry.Row
    assertEquals("movie:tt2", screen.args.focusKey)

    val detail = stack.pop() as CatalogStackEntry.Detail
    assertEquals("tt1", detail.args.meta.id)
    assertEquals("addon-row:0:show-all", detail.args.focusRowKey)
    assertNull(stack.pop())
  }

  @Test
  fun `the related history keeps at most ten titles`() {
    val stack = CatalogDetailStack()
    var current = args("tt0")
    for (index in 1..12) {
      stack.pushRelated(current, related("tt$index"))
      current = stack.detailFor(related("tt$index"), current)
    }

    assertEquals(10, stack.entries.size)
    assertEquals("tt2", (stack.entries.first() as CatalogStackEntry.Detail).args.meta.id)
  }

  @Test
  fun `a related title or person opened after a row return drops the row focus key`() {
    val stack = CatalogDetailStack()
    val returned = args("tt1").copy(focusRowKey = "addon-row:0:show-all")

    stack.pushRelated(returned, related("tt2"))
    stack.pushPerson(returned, TitlePersonDto(name = "Ada"))

    val person = stack.pop() as CatalogStackEntry.Detail
    assertNull(person.args.focusRowKey)
    val relatedEntry = stack.pop() as CatalogStackEntry.Detail
    assertNull(relatedEntry.args.focusRowKey)
    assertEquals("tt2", relatedEntry.args.focusRelatedId)
  }
}
