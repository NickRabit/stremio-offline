package cz.stremiooffline.tv.ui.idle

import android.view.KeyEvent
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class IdleInputTest {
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

  @Test
  fun `a key updates the last input and returns the interceptor's answer`() {
    val event = KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_DPAD_LEFT)
    var received: KeyEvent? = null
    IdleInput.interceptor = {
      received = it
      true
    }

    assertTrue(IdleInput.key(event, now = 42))
    assertEquals(42, IdleInput.lastInput.value)
    assertSame(event, received)
  }

  @Test
  fun `a key passes through when no interceptor is installed`() {
    val event = KeyEvent(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_ENTER)

    assertFalse(IdleInput.key(event, now = 73))
    assertEquals(73, IdleInput.lastInput.value)
  }

  @Test
  fun `a touch updates the last input and returns the interceptor's answer`() {
    IdleInput.touchInterceptor = { true }

    assertTrue(IdleInput.touch(now = 91))
    assertEquals(91, IdleInput.lastInput.value)
  }
}
