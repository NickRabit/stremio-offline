package cz.stremiooffline.tv.data

import org.junit.After
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class NetworkPlaceTest {

  @Before
  fun reset() {
    NetworkPlace.resetForTests()
  }

  @After
  fun cleanUp() {
    NetworkPlace.resetForTests()
  }

  @Test
  fun `starts home and accepts away and home headers`() {
    assertFalse(NetworkPlace.away.value)
    NetworkPlace.note("away")
    assertTrue(NetworkPlace.away.value)
    NetworkPlace.note("home")
    assertFalse(NetworkPlace.away.value)
  }

  @Test
  fun `ignores anything other than away or home`() {
    NetworkPlace.note(true)
    NetworkPlace.note("unknown")
    NetworkPlace.note(null)
    assertTrue(NetworkPlace.away.value)
    NetworkPlace.note(false)
    assertFalse(NetworkPlace.away.value)
  }
}
