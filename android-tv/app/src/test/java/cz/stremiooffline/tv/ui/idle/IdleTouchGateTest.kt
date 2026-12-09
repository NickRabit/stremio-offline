package cz.stremiooffline.tv.ui.idle

import android.view.MotionEvent
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.After
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class IdleTouchGateTest {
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
  fun `a dismissing down swallows the rest of its gesture`() {
    var touches = 0
    val gate = IdleTouchGate {
      touches++
      touches == 1
    }

    assertTrue(gate.consume(MotionEvent.ACTION_DOWN))
    assertTrue(gate.consume(MotionEvent.ACTION_DOWN))
    assertTrue(gate.consume(MotionEvent.ACTION_MOVE))
    assertTrue(gate.consume(MotionEvent.ACTION_UP))
    assertFalse(gate.consume(MotionEvent.ACTION_DOWN))
    assertTrue(touches == 2)
  }

  @Test
  fun `cancel ends the swallow and a passing down starts none`() {
    var dismiss = true
    val gate = IdleTouchGate { dismiss }

    assertTrue(gate.consume(MotionEvent.ACTION_DOWN))
    assertTrue(gate.consume(MotionEvent.ACTION_CANCEL))
    dismiss = false
    assertFalse(gate.consume(MotionEvent.ACTION_DOWN))
    assertFalse(gate.consume(MotionEvent.ACTION_MOVE))
    assertFalse(gate.consume(MotionEvent.ACTION_UP))
  }

  @Test
  fun `pointer down never asks whether to dismiss`() {
    var touches = 0
    val gate = IdleTouchGate {
      touches++
      true
    }

    assertFalse(gate.consume(MotionEvent.ACTION_POINTER_DOWN))
    assertTrue(touches == 0)
  }
}
