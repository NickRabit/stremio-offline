package cz.stremiooffline.tv.ui.player

import cz.stremiooffline.tv.data.StreamDto
import cz.stremiooffline.tv.data.VideoFactsDto
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class SimilarSourceTest {
  private fun row(id: String, title: String, name: String = "1080p", addon: String = "alpha", playable: Boolean = true) =
    StreamDto(sourceId = id, kind = "remote", playable = playable, name = name, title = title, addonKey = addon, addonName = addon, stableKey = "key-$id")

  private val gone = row("gone", "Film Czech English 8 GB")

  private fun pick(vararg rows: StreamDto, heard: String? = "cs") = similarSource(gone, rows.toList(), heard)?.sourceId

  @Test
  fun `the closest size of the same addon wins`() {
    assertEquals("near", pick(row("far", "Film Czech 2 GB"), row("near", "Film Czech 7 GB"), row("exact", "Film Czech 8 GB", addon = "beta")))
  }

  @Test
  fun `another addon stands in when the own one has none`() {
    assertEquals("other", pick(row("other", "Film Czech 5 GB", addon = "beta")))
  }

  @Test
  fun `another language, resolution or range is never taken`() {
    assertNull(pick(row("en", "Film English 8 GB")))
    assertNull(pick(row("sd", "Film Czech 8 GB", name = "720p")))
    assertNull(pick(row("uhd", "Film Czech 8 GB", name = "2160p")))
    assertNull(pick(row("hdr", "Film Czech HDR 8 GB")))
  }

  @Test
  fun `each high range stands in only for itself`() {
    val names = listOf("HDR10", "HDR10+", "HLG", "DV HDR")
    for (lost in names) for (offered in names + "SDR") {
      val found = similarSource(row("gone", "Film Czech $lost 8 GB"), listOf(row("a", "Film Czech $offered 8 GB")), "cs")
      assertEquals("$lost -> $offered", if (lost == offered) "a" else null, found?.sourceId)
    }
    assertEquals("a", similarSource(row("gone", "Film_HDR_x265 Czech 8 GB"), listOf(row("a", "Film.HDR.x265 Czech 8 GB")), "cs")?.sourceId)
    assertEquals("a", similarSource(row("gone", "Film Czech HDR10Plus 8 GB"), listOf(row("a", "Film Czech HDR10+ 8 GB")), "cs")?.sourceId)
  }

  @Test
  fun `the release name tells apart the ranges the server reads as one`() {
    fun read(id: String, range: String) = row(id, "Film Czech $range 8 GB").copy(videoFacts = VideoFactsDto(range = "hdr"))
    assertNull(similarSource(read("gone", "HDR10"), listOf(read("a", "HLG"), read("b", "HDR10+")), "cs"))
    assertEquals("c", similarSource(read("gone", "HDR10"), listOf(read("a", "HLG"), read("c", "HDR")), "cs")?.sourceId)
  }

  @Test
  fun `a row that says too little is never taken`() {
    assertNull(pick(row("noLanguage", "Film 8 GB")))
    assertNull(pick(row("noResolution", "Film Czech 8 GB", name = "")))
    assertNull(similarSource(row("gone", "Film 8 GB"), listOf(row("a", "Film Czech 8 GB")), "cs"))
  }

  @Test
  fun `without a known heard language all of them must be there`() {
    assertNull(pick(row("cs", "Film Czech 8 GB"), heard = "de"))
    assertEquals("both", pick(row("cs", "Film Czech 8 GB"), row("both", "Film Czech English 2 GB"), heard = "de"))
  }

  @Test
  fun `the same version, an unplayable row and a library copy are left out`() {
    assertNull(pick(gone.copy(sourceId = "again"), row("torrent", "Film Czech 8 GB", playable = false), row("file", "Film Czech 8 GB").copy(kind = "library")))
  }
}
