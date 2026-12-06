package cz.stremiooffline.tv.ui.catalog

import cz.stremiooffline.tv.data.MetaDto
import cz.stremiooffline.tv.data.StreamDto
import org.junit.Assert.assertEquals
import org.junit.Test

/** A Continue watching card names the source that wrote its position; the detail starts that one. */
class OriginRowTest {

  private val rows = listOf(
    StreamDto(sourceId = "a", kind = "remote", playable = true, stableKey = "addon:cut-1"),
    StreamDto(sourceId = "b", kind = "remote", playable = true, stableKey = "addon:cut-2"),
  )

  @Test
  fun `the source a card names leads even without a stored position`() {
    val args = CatalogDetailArgs(MetaDto(id = "tt1", type = "movie", name = "It"), "", "movie", preferredStableKey = "addon:cut-2")

    assertEquals("b", originRow(args, rows)?.sourceId)
  }
}
