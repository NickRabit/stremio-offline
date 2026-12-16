package cz.stremiooffline.tv.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ListDtosTest {
  @Test
  fun `list summary parses a linked source`() {
    val list = ApiJson.decodeFromString<ListSummary>(
      """{"id":"lst_1","name":"Weekend","source":{"kind":"mdblist","url":"https://mdblist.com/lists/ada/weekend","syncedAt":"2026-01-01T00:00:00.000Z","error":"quota","truncated":true}}""",
    )

    assertEquals("mdblist", list.source?.kind)
    assertEquals("https://mdblist.com/lists/ada/weekend", list.source?.url)
    assertEquals("quota", list.source?.error)
    assertEquals(true, list.source?.truncated)
    assertNull(list.editable)
  }
}
