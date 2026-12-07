package cz.stremiooffline.tv.data

import org.junit.Assert.assertEquals
import org.junit.Test

class MediaServerKindsTest {
  @Test
  fun `plex is labelled like jellyfin and emby`() {
    assertEquals("Jellyfin", mediaServerLabel("jellyfin", "Media server"))
    assertEquals("Emby", mediaServerLabel("EMBY", "Media server"))
    assertEquals("Plex", mediaServerLabel("plex", "Media server"))
    assertEquals("Plex", mediaServerLabel("Plex", "Media server"))
    assertEquals("Media server", mediaServerLabel("kodi", "Media server"))
    assertEquals("Media server", mediaServerLabel(null, "Media server"))
    assertEquals("Media server", mediaServerLabel("  ", "Media server"))
  }
}
