package cz.stremiooffline.tv.ui

import org.junit.Assert.assertEquals
import org.junit.Test

class UpdateScopeTest {
  @Test
  fun `only signing out or choosing another account ends the session an update belongs to`() {
    val out = SessionState.SignedOut("https://tv.example", null)
    assertEquals(UpdateScope.None, updateScope(out))
    assertEquals(UpdateScope.None, updateScope(SessionState.Chooser("https://tv.example")))
    assertEquals(UpdateScope.Unchanged, updateScope(SessionState.Loading))
    assertEquals(UpdateScope.Unchanged, updateScope(SessionState.Offline("https://tv.example")))
    assertEquals(UpdateScope.None, updateScope(SessionState.Offline("https://tv.example", signedOut = true)))
    assertEquals(UpdateScope.Unchanged, updateScope(SessionState.AddAccount("https://tv.example", out)))
  }
}
