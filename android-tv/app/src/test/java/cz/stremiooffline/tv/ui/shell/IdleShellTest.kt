@file:OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)

package cz.stremiooffline.tv.ui.shell

import android.content.Context
import android.content.Intent
import android.view.KeyEvent
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import cz.stremiooffline.tv.data.BrowseItem
import cz.stremiooffline.tv.data.BrowseResult
import cz.stremiooffline.tv.data.HomeCard
import cz.stremiooffline.tv.data.HomeCardsJson
import cz.stremiooffline.tv.data.HomeOrderEntry
import cz.stremiooffline.tv.data.HomeResponseDto
import cz.stremiooffline.tv.data.HomeRowDto
import cz.stremiooffline.tv.data.TvPreferences
import cz.stremiooffline.tv.ui.FakeTvApi
import cz.stremiooffline.tv.ui.idle.IdleInput
import cz.stremiooffline.tv.ui.idle.TagIdleScreen
import cz.stremiooffline.tv.ui.idle.TagIdleTitle
import cz.stremiooffline.tv.ui.library.TagLibraryBreadcrumb
import kotlinx.serialization.json.JsonObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class IdleShellTest {
  @get:Rule val compose = createEmptyComposeRule()

  private lateinit var scenario: ActivityScenario<ComponentActivity>
  private var clock = 0L

  private val card = HomeCard.Tonight(
    key = "idle-films",
    path = "browse/Films",
    itemKind = "folder",
    label = "Idle Films",
    wide = "wide/films",
  )

  private val secondCard = HomeCard.Tonight(
    key = "idle-shows",
    path = "browse/Shows",
    itemKind = "folder",
    label = "Idle Shows",
    wide = "wide/shows",
  )

  private class HomeFake(vararg cards: HomeCard) : FakeTvApi() {
    private val row = HomeRowDto(
      items = cards.map { HomeCardsJson.encodeToJsonElement(HomeCard.serializer(), it) as JsonObject },
    )

    override suspend fun home(rows: List<String>): HomeResponseDto {
      homeRequests += rows
      return HomeResponseDto(
        order = listOf(HomeOrderEntry("tonight")),
        rows = if (rows.isEmpty()) emptyMap() else mapOf("tonight" to row),
      )
    }
  }

  @Before
  fun launchHost() {
    clock = 0
    IdleInput.lastInput.value = 0
    IdleInput.interceptor = null
    IdleInput.touchInterceptor = null
    compose.mainClock.autoAdvance = false
    scenario = ActivityScenario.launch(
      Intent(ApplicationProvider.getApplicationContext(), ComponentActivity::class.java)
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
    )
  }

  @After
  fun closeHost() {
    scenario.close()
    TvPreferences(ApplicationProvider.getApplicationContext<Context>()).idleScreenMinutes = 10
    IdleInput.lastInput.value = 0
    IdleInput.interceptor = null
    IdleInput.touchInterceptor = null
  }

  private fun mount(api: FakeTvApi) {
    scenario.onActivity { activity ->
      activity.setContent {
        Shell(start = Section.Home, api = api, username = "demo", onSignOut = {}, idleNow = { clock })
      }
    }
    frame()
  }

  private fun advance(ms: Long) {
    clock += ms
    compose.mainClock.advanceTimeBy(ms, ignoreFrameDuration = true)
    compose.waitForIdle()
  }

  private fun frame() {
    val before = compose.mainClock.currentTime
    compose.mainClock.advanceTimeByFrame()
    clock += compose.mainClock.currentTime - before
    compose.waitForIdle()
  }

  @Test
  fun `the shell shows idle slides and OK opens the current card`() {
    TvPreferences(ApplicationProvider.getApplicationContext<Context>()).idleScreenMinutes = 1
    val api = HomeFake(card, secondCard).apply {
      pages[null] = BrowseResult("", listOf(BrowseItem.Library(path = "browse", name = "Films", fileCount = 1)), 1, false)
      pages["browse/Films"] = BrowseResult(
        "browse/Films",
        listOf(BrowseItem.Folder(path = "browse/Films/It", name = "It", fileCount = 1)),
        1,
        false,
      )
    }
    mount(api)

    advance(60_000)
    frame()
    compose.onNodeWithTag(TagIdleScreen).assertExists()
    compose.onNodeWithTag(TagIdleTitle).assertTextEquals("Idle Films")

    assertTrue(IdleInput.key(
      KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_DPAD_CENTER),
      now = clock,
    ))
    assertTrue(IdleInput.key(
      KeyEvent(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_DPAD_CENTER),
      now = clock,
    ))
    frame()

    compose.onNodeWithTag(TagIdleScreen).assertDoesNotExist()
    advance(5_000)
    frame()
    compose.waitUntil(5_000) {
      runCatching { compose.onNodeWithTag(TagLibraryBreadcrumb).assertExists() }.isSuccess
    }
    assertTrue(api.browseCalls.any { it.first == "browse/Films" })
  }

  @Test
  fun `off makes no idle Home request`() {
    TvPreferences(ApplicationProvider.getApplicationContext<Context>()).idleScreenMinutes = 0
    val api = HomeFake(card, secondCard)
    mount(api)

    advance(60_000)
    frame()

    compose.onNodeWithTag(TagIdleScreen).assertDoesNotExist()
    assertEquals(0, api.homeRequests.count { it == listOf("tonight", "recent") })
    assertTrue(api.homeRequests.any { it.isNotEmpty() })
  }
}
