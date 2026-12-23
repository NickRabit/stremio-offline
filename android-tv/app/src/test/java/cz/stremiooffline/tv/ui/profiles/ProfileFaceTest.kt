package cz.stremiooffline.tv.ui.profiles

import androidx.compose.ui.graphics.Color
import cz.stremiooffline.tv.data.AvatarDto
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ProfileFaceTest {

  @Test
  fun `an account has the colour the web gives it`() {
    assertEquals(Color(0xFF9A3F6E), profileColor("audit-admin"))
    assertEquals(Color(0xFF9A3F6E), profileColor(" Audit-Admin "))
    assertEquals(Color(0xFF477A48), profileColor("Žofie"))
    assertEquals(Color(0xFF8A5A2B), profileColor("a very long account name 0123456789"))
    assertEquals(Color(0xFF477A48), profileColor("👧 kid"))
  }

  @Test
  fun `avatar model resolves presets and relative custom pictures`() {
    assertEquals(
      "https://tv.example/stremio/avatars/fox.svg",
      avatarModel(AvatarDto(kind = "preset", id = "fox"), "https://tv.example/stremio/"),
    )
    assertEquals(
      "https://tv.example/stremio/api/avatar/usr_1?v=1",
      avatarModel(AvatarDto(kind = "custom", url = "/api/avatar/usr_1?v=1"), "https://tv.example/stremio"),
    )
  }

  @Test
  fun `avatar model refuses unknown kinds and blank fields`() {
    assertNull(avatarModel(AvatarDto(kind = "remote", id = "fox"), "https://tv.example"))
    assertNull(avatarModel(AvatarDto(kind = "preset", id = " "), "https://tv.example"))
    assertNull(avatarModel(AvatarDto(kind = "custom", url = ""), "https://tv.example"))
    assertNull(avatarModel(null, "https://tv.example"))
  }
}
