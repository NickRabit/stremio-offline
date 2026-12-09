@file:OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)

package cz.stremiooffline.tv.ui.idle

import android.view.KeyEvent
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import cz.stremiooffline.tv.data.HomeCard
import cz.stremiooffline.tv.data.HomeCardsJson
import cz.stremiooffline.tv.data.HomeOrderEntry
import cz.stremiooffline.tv.data.HomeResponseDto
import cz.stremiooffline.tv.data.HomeRowDto
import cz.stremiooffline.tv.ui.FakeTvApi
import cz.stremiooffline.tv.ui.home.HomeAction
import cz.stremiooffline.tv.ui.home.actionFor
import kotlinx.serialization.json.JsonObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class IdleHostTest {
  @get:Rule val compose = createComposeRule()

  @Before
  fun setUp() {
    IdleInput.lastInput.value = 0
    IdleInput.interceptor = null
    IdleInput.touchInterceptor = null
    compose.mainClock.autoAdvance = false
  }

  @After
  fun tearDown() {
    IdleInput.lastInput.value = 0
    IdleInput.interceptor = null
    IdleInput.touchInterceptor = null
  }

  private fun card(key: String, title: String, year: String? = null) = HomeCard.Discovery(
    key = key,
    id = key,
    name = title,
    title = title,
    wide = "wide/$key",
    year = year,
  )

  private fun row(vararg cards: HomeCard) = HomeRowDto(
    items = cards.map { HomeCardsJson.encodeToJsonElement(HomeCard.serializer(), it) as JsonObject },
  )

  private fun api(vararg cards: HomeCard): FakeTvApi = FakeTvApi().apply {
    homeHandler = {
      HomeResponseDto(
        order = listOf(HomeOrderEntry("tonight"), HomeOrderEntry("recent")),
        rows = mapOf("tonight" to row(*cards)),
      )
    }
  }

  private fun advance(ms: Long) {
    compose.mainClock.advanceTimeBy(ms, ignoreFrameDuration = true)
    compose.waitForIdle()
  }

  private fun settle() {
    compose.mainClock.advanceTimeByFrame()
    compose.waitForIdle()
  }

  private fun mount(api: FakeTvApi, minutes: Int = 10, blocked: Boolean = false, onAction: (HomeAction) -> Unit = {}) {
    compose.setContent {
      IdleHost(
        api = api,
        minutes = minutes,
        blocked = blocked,
        onAction = onAction,
        now = { compose.mainClock.currentTime },
      )
    }
    compose.waitForIdle()
  }

  @Test
  fun `the idle screen appears only after the selected time`() {
    val first = card("first", "First")
    val api = api(first, card("second", "Second"))
    mount(api)

    advance(10 * 60_000L - 1)
    compose.onNodeWithTag(TagIdleScreen).assertDoesNotExist()
    assertTrue(api.homeRequests.isEmpty())

    advance(1)
    settle()
    compose.onNodeWithTag(TagIdleScreen).assertExists()
    compose.onNodeWithTag(TagIdleTitle).assertTextEquals("First")
    assertEquals(listOf(listOf("tonight", "recent")), api.homeRequests)
  }

  @Test
  fun `off never shows and never asks for Home`() {
    val api = api(card("first", "First"))
    mount(api, minutes = 0)

    advance(30 * 60_000L)

    compose.onNodeWithTag(TagIdleScreen).assertDoesNotExist()
    assertTrue(api.homeRequests.isEmpty())
  }

  @Test
  fun `a blocked host never asks for or shows slides`() {
    val api = api(card("first", "First"))
    mount(api, blocked = true)

    advance(30 * 60_000L)

    compose.onNodeWithTag(TagIdleScreen).assertDoesNotExist()
    assertTrue(api.homeRequests.isEmpty())
  }

  @Test
  fun `becoming blocked while shown hides the idle screen`() {
    val api = api(card("first", "First"))
    val blocked = mutableStateOf(false)
    compose.setContent {
      IdleHost(
        api = api,
        minutes = 10,
        blocked = blocked.value,
        onAction = {},
        now = { compose.mainClock.currentTime },
      )
    }
    advance(10 * 60_000L)
    settle()
    compose.onNodeWithTag(TagIdleScreen).assertExists()

    compose.runOnUiThread { blocked.value = true }
    settle()
    settle()

    compose.onNodeWithTag(TagIdleScreen).assertDoesNotExist()
  }

  @Test
  fun `input before the deadline restarts the wait`() {
    val api = api(card("first", "First"))
    mount(api)

    advance(9 * 60_000L)
    IdleInput.key(KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_DPAD_LEFT), now = compose.mainClock.currentTime)
    compose.waitForIdle()
    advance(2 * 60_000L)
    compose.onNodeWithTag(TagIdleScreen).assertDoesNotExist()

    advance(8 * 60_000L)
    settle()
    compose.onNodeWithTag(TagIdleScreen).assertExists()
  }

  @Test
  fun `the next slide follows after twelve seconds`() {
    val api = api(card("first", "First"), card("second", "Second"))
    mount(api)
    advance(10 * 60_000L)
    settle()
    compose.onNodeWithTag(TagIdleTitle).assertTextEquals("First")

    advance(12_000)
    settle()
    advance(1_600)
    settle()

    compose.onNodeWithTag(TagIdleTitle).assertTextEquals("Second")
  }

  @Test
  fun `a non-OK key is consumed and dismisses without an action`() {
    val api = api(card("first", "First"))
    val actions = mutableListOf<HomeAction>()
    mount(api, onAction = { actions += it })
    advance(10 * 60_000L)
    settle()

    assertTrue(IdleInput.key(KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_DPAD_LEFT), now = compose.mainClock.currentTime))
    assertTrue(IdleInput.key(KeyEvent(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_DPAD_LEFT), now = compose.mainClock.currentTime))
    settle()

    compose.onNodeWithTag(TagIdleScreen).assertDoesNotExist()
    assertTrue(actions.isEmpty())
    assertFalse(IdleInput.key(
      KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_DPAD_LEFT),
      now = compose.mainClock.currentTime,
    ))
  }

  @Test
  fun `OK opens the shown card and dismisses`() {
    val first = card("first", "First")
    val api = api(first, card("second", "Second"))
    val actions = mutableListOf<HomeAction>()
    mount(api, onAction = { actions += it })
    advance(10 * 60_000L)
    settle()

    assertTrue(IdleInput.key(KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_DPAD_CENTER), now = compose.mainClock.currentTime))
    assertTrue(IdleInput.key(KeyEvent(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_DPAD_CENTER), now = compose.mainClock.currentTime))
    settle()

    compose.onNodeWithTag(TagIdleScreen).assertDoesNotExist()
    assertEquals(listOf(actionFor(first)), actions)
  }

  @Test
  fun `a key in the frame the screen turns on is consumed`() {
    val api = api(card("first", "First"))
    mount(api)

    compose.mainClock.advanceTimeBy(10 * 60_000L, ignoreFrameDuration = true)

    val down = KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_DPAD_CENTER)
    assertTrue(IdleInput.key(
      down,
      now = compose.mainClock.currentTime,
    ))
    settle()
    compose.onNodeWithTag(TagIdleScreen).assertExists()
    assertTrue(IdleInput.key(
      KeyEvent(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_DPAD_CENTER),
      now = compose.mainClock.currentTime,
    ))
    settle()
    compose.onNodeWithTag(TagIdleScreen).assertDoesNotExist()
  }

  @Test
  fun `a cancelled OK up dismisses without opening the title`() {
    val api = api(card("first", "First"))
    val actions = mutableListOf<HomeAction>()
    mount(api, onAction = { actions += it })
    advance(10 * 60_000L)
    settle()

    assertTrue(IdleInput.key(
      KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_DPAD_CENTER),
      now = compose.mainClock.currentTime,
    ))
    val cancelledUp = KeyEvent.changeFlags(
      KeyEvent(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_DPAD_CENTER),
      KeyEvent.FLAG_CANCELED,
    )
    assertTrue(IdleInput.key(cancelledUp, now = compose.mainClock.currentTime))
    settle()

    compose.onNodeWithTag(TagIdleScreen).assertDoesNotExist()
    assertTrue(actions.isEmpty())
  }

  @Test
  fun `a touch dismisses without an action`() {
    val api = api(card("first", "First"))
    val actions = mutableListOf<HomeAction>()
    mount(api, onAction = { actions += it })
    advance(10 * 60_000L)
    settle()

    assertTrue(IdleInput.touch(now = compose.mainClock.currentTime))
    settle()

    compose.onNodeWithTag(TagIdleScreen).assertDoesNotExist()
    assertTrue(actions.isEmpty())
  }

  @Test
  fun `an empty slide list does not show`() {
    val api = api(card("poster", "Poster").copy(wide = null))
    mount(api)

    advance(10 * 60_000L)

    compose.onNodeWithTag(TagIdleScreen).assertDoesNotExist()
    assertEquals(1, api.homeRequests.size)
  }

  @Test
  fun `a player that opened before the recomposition wins at once and its keys pass through`() {
    val api = api(card("first", "First"))
    val actions = mutableListOf<HomeAction>()
    var playerOpen = false
    compose.setContent {
      IdleHost(
        api = api,
        minutes = 10,
        blocked = false,
        onAction = { actions += it },
        now = { compose.mainClock.currentTime },
        isBlocked = { playerOpen },
      )
    }
    compose.waitForIdle()
    advance(10 * 60_000L)
    settle()
    compose.onNodeWithTag(TagIdleScreen).assertExists()

    // The player has taken over but no frame has passed: its keys must not be eaten.
    playerOpen = true
    assertFalse(IdleInput.key(KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_DPAD_CENTER), now = compose.mainClock.currentTime))
    assertFalse(IdleInput.key(KeyEvent(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_DPAD_CENTER), now = compose.mainClock.currentTime))
    assertTrue(actions.isEmpty())
  }

  @Test
  fun `a player opened while the slides load cancels the show`() {
    var playerOpen = false
    val api = FakeTvApi().apply {
      homeHandler = {
        playerOpen = true
        HomeResponseDto(
          order = listOf(HomeOrderEntry("tonight")),
          rows = mapOf("tonight" to row(card("first", "First"))),
        )
      }
    }
    compose.setContent {
      IdleHost(
        api = api,
        minutes = 10,
        blocked = false,
        onAction = {},
        now = { compose.mainClock.currentTime },
        isBlocked = { playerOpen },
      )
    }
    compose.waitForIdle()
    advance(10 * 60_000L)
    settle()

    assertEquals(1, api.homeRequests.size)
    compose.onNodeWithTag(TagIdleScreen).assertDoesNotExist()
  }

  @Test
  fun `closing the player starts the full wait over`() {
    val api = api(card("first", "First"))
    val blocked = mutableStateOf(true)
    compose.setContent {
      IdleHost(
        api = api,
        minutes = 10,
        blocked = blocked.value,
        onAction = {},
        now = { compose.mainClock.currentTime },
      )
    }
    compose.waitForIdle()
    advance(30 * 60_000L)
    compose.onNodeWithTag(TagIdleScreen).assertDoesNotExist()
    assertTrue(api.homeRequests.isEmpty())

    blocked.value = false
    settle()
    advance(10 * 60_000L - 1_000)
    compose.onNodeWithTag(TagIdleScreen).assertDoesNotExist()
    assertTrue(api.homeRequests.isEmpty())

    // The timer restarts on the frame that brought the change, a frame after the flip.
    advance(1_100)
    settle()
    compose.onNodeWithTag(TagIdleScreen).assertExists()
  }
}
