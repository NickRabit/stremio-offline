package cz.stremiooffline.tv.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** The away-from-home cap is a field a server before it never sends. */
class PlaybackDescriptorDtoTest {

  @Test
  fun `a descriptor carries the server's cap away from home`() {
    val descriptor = ApiJson.decodeFromString(
      PlaybackDescriptorDto.serializer(),
      """{"id":"p1","mode":"transcode","url":"/s.m3u8","quality":null,"limit":720}""",
    )
    assertNull(descriptor.quality)
    assertEquals(720, descriptor.limit)
  }

  @Test
  fun `a descriptor from an older server has no cap`() {
    val descriptor = ApiJson.decodeFromString(
      PlaybackDescriptorDto.serializer(),
      """{"id":"p1","mode":"direct","url":"/direct.mp4","quality":1080}""",
    )
    assertEquals(1080, descriptor.quality)
    assertNull(descriptor.limit)
  }
}
