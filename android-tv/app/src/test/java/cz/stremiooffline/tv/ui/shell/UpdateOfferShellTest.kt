@file:OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)

package cz.stremiooffline.tv.ui.shell

import android.content.Context
import android.content.Intent
import android.view.KeyEvent
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.isFocused
import androidx.compose.ui.test.pressKey
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import cz.stremiooffline.tv.data.HomeCard
import cz.stremiooffline.tv.data.HomeCardsJson
import cz.stremiooffline.tv.data.HomeOrderEntry
import cz.stremiooffline.tv.data.HomeResponseDto
import cz.stremiooffline.tv.data.HomeRowDto
import cz.stremiooffline.tv.data.TvPreferences
import cz.stremiooffline.tv.ui.FakeTvApi
import cz.stremiooffline.tv.ui.idle.IdleInput
import cz.stremiooffline.tv.ui.idle.TagIdleScreen
import cz.stremiooffline.tv.update.FakeUpdateController
import cz.stremiooffline.tv.update.LocalUpdates
import cz.stremiooffline.tv.update.TagUpdateOffer
import cz.stremiooffline.tv.update.TagUpdateOfferInstall
import cz.stremiooffline.tv.update.UpdateCheck
import cz.stremiooffline.tv.update.UpdateState
import kotlinx.serialization.json.JsonObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class UpdateOfferShellTest {
  @get:Rule val compose = createEmptyComposeRule()

  private lateinit var scenario: ActivityScenario<ComponentActivity>
  private var clock = 0L
  private val version = "0.7.272"

  private val idleCard = HomeCard.Tonight(
    key = "idle-films",
    path = "browse/Films",
    itemKind = "folder",
    label = "Idle Films",
    wide = "wide/films",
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
    preferences().idleScreenMinutes = 10
    compose.mainClock.autoAdvance = false
    scenario = ActivityScenario.launch(
      Intent(ApplicationProvider.getApplicationContext(), ComponentActivity::class.java)
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
    )
  }

  @After
  fun closeHost() {
    scenario.close()
    preferences().idleScreenMinutes = 10
    IdleInput.lastInput.value = 0
    IdleInput.interceptor = null
    IdleInput.touchInterceptor = null
  }

  @Test
  fun `Home offers an update once and Update installs it`() {
    val updates = FakeUpdateController(state = UpdateState.NeedsConfirmation(version)).apply {
      offerDue = true
    }
    allowInstalls(true)
    mount(updates)

    untilTag(TagUpdateOffer)
    compose.onNodeWithTag(TagUpdateOfferInstall).assertIsFocused()
    assertEquals(1, updates.offerShownCalls)

    press(Key.DirectionCenter)

    compose.onNodeWithTag(TagUpdateOffer).assertDoesNotExist()
    assertEquals(1, updates.installNowCalls)
  }

  @Test
  fun `Update asks for the install permission first when Android blocks it`() {
    val updates = FakeUpdateController(state = UpdateState.NeedsConfirmation(version)).apply {
      offerDue = true
    }
    allowInstalls(false)
    mount(updates)
    untilTag(TagUpdateOffer)

    press(Key.DirectionCenter)

    assertEquals(0, updates.installNowCalls)
    scenario.onActivity { activity ->
      assertEquals(
        android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
        shadowOf(activity).nextStartedActivity.action,
      )
    }
  }

  @Test
  fun `a child account sees neither the offer nor its dot`() {
    val updates = FakeUpdateController(state = UpdateState.NeedsConfirmation(version)).apply {
      offerDue = true
    }
    mount(updates, child = true)

    frames(10)

    compose.onNodeWithTag(TagUpdateOffer).assertDoesNotExist()
    compose.onNodeWithTag("update_pending", useUnmergedTree = true).assertDoesNotExist()
  }

  @Test
  fun `an open offer closes when the update it names is replaced`() {
    val updates = FakeUpdateController(state = UpdateState.NeedsConfirmation(version)).apply {
      offerDue = true
    }
    mount(updates)
    untilTag(TagUpdateOffer)

    updates.offerDue = false
    updates.state.value = UpdateState.Ready("0.7.273", silent = false)
    frames(3)

    compose.onNodeWithTag(TagUpdateOffer).assertDoesNotExist()
    assertEquals(0, updates.installNowCalls)
  }

  @Test
  fun `Back closes the offer without deferring it`() {
    val updates = FakeUpdateController(state = UpdateState.NeedsConfirmation(version)).apply {
      offerDue = true
    }
    mount(updates)
    untilTag(TagUpdateOffer)

    press(Key.Back)

    compose.onNodeWithTag(TagUpdateOffer).assertDoesNotExist()
    frames(3)
    compose.onNode(isFocused()).assertExists()
    assertEquals(0, updates.installNowCalls)
    // The next check of the open app reports, and the closed offer stays closed.
    updates.check.value = UpdateCheck(UpdateCheck.CHECKING, 1, null)
    frames(3)
    updates.check.value = UpdateCheck(UpdateCheck.UNAVAILABLE, 1, null)
    frames(3)
    compose.onNodeWithTag(TagUpdateOffer).assertDoesNotExist()
    selectSection(Section.Catalog)
    selectSection(Section.Home)
    untilTag(TagUpdateOffer)
    assertEquals(2, updates.offerShownCalls)
    press(Key.DirectionRight)
    press(Key.DirectionCenter)
    selectSection(Section.Catalog)
    selectSection(Section.Home)
    frames(6)
    compose.onNodeWithTag(TagUpdateOffer).assertDoesNotExist()
    compose.onNodeWithTag("update_pending", useUnmergedTree = true).assertExists()
  }

  @Test
  fun `the offer starts when Home is picked from another section`() {
    val updates = FakeUpdateController(state = UpdateState.NeedsConfirmation(version)).apply {
      offerDue = true
    }
    mount(updates, start = Section.Catalog)

    frames(6)
    compose.onNodeWithTag(TagUpdateOffer).assertDoesNotExist()
    assertEquals(0, updates.offerShownCalls)

    selectSection(Section.Home)

    untilTag(TagUpdateOffer)
    assertEquals(1, updates.offerShownCalls)
  }

  @Test
  fun `no offer is shown when it is not due`() {
    val updates = FakeUpdateController(state = UpdateState.NeedsConfirmation(version)).apply {
      offerDue = false
    }
    mount(updates)

    frames(10)

    compose.onNodeWithTag(TagUpdateOffer).assertDoesNotExist()
    assertEquals(0, updates.offerShownCalls)
  }

  @Test
  fun `idle blocks the offer until a key dismisses it`() {
    preferences().idleScreenMinutes = 1
    val updates = FakeUpdateController(state = UpdateState.Current).apply {
      offerDue = false
    }
    mount(updates, api = HomeFake(idleCard))

    advance(60_000)
    frame()
    compose.onNodeWithTag(TagIdleScreen).assertExists()

    updates.offerDue = true
    updates.state.value = UpdateState.NeedsConfirmation(version)
    frames(3)
    compose.onNodeWithTag(TagUpdateOffer).assertDoesNotExist()
    assertEquals(0, updates.offerShownCalls)

    assertTrue(IdleInput.key(KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_DPAD_RIGHT), now = clock))
    assertTrue(IdleInput.key(KeyEvent(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_DPAD_RIGHT), now = clock))
    untilTag(TagUpdateOffer)

    compose.onNodeWithTag(TagIdleScreen).assertDoesNotExist()
    assertEquals(1, updates.offerShownCalls)
  }

  @Test
  fun `an open offer prevents the idle screen`() {
    preferences().idleScreenMinutes = 1
    val updates = FakeUpdateController(state = UpdateState.NeedsConfirmation(version)).apply {
      offerDue = true
    }
    mount(updates, api = HomeFake(idleCard))
    untilTag(TagUpdateOffer)

    advance(90_000)
    frame()

    compose.onNodeWithTag(TagUpdateOffer).assertExists()
    compose.onNodeWithTag(TagIdleScreen).assertDoesNotExist()
  }

  private fun allowInstalls(allowed: Boolean) {
    val application: android.app.Application = ApplicationProvider.getApplicationContext()
    shadowOf(application.packageManager).setCanRequestPackageInstalls(allowed)
  }

  private fun preferences(): TvPreferences =
    TvPreferences(ApplicationProvider.getApplicationContext<Context>())

  private fun mount(
    updates: FakeUpdateController,
    api: FakeTvApi = FakeTvApi(),
    start: Section = Section.Home,
    child: Boolean = false,
  ) {
    scenario.onActivity { activity ->
      activity.setContent {
        CompositionLocalProvider(LocalUpdates provides updates) {
          Shell(start = start, api = api, username = "demo", onSignOut = {}, child = child, idleNow = { clock })
        }
      }
    }
    frames(3)
  }

  private fun press(key: Key) {
    compose.onRoot().performKeyInput { pressKey(key) }
    frames(3)
  }

  private fun selectSection(section: Section) {
    compose.onNodeWithTag(railTag(section)).performSemanticsAction(SemanticsActions.RequestFocus)
    frames(2)
    compose.onNodeWithTag(railTag(section)).performKeyInput { pressKey(Key.DirectionCenter) }
    frames(3)
  }

  private fun untilTag(tag: String) {
    repeat(10) {
      if (compose.onAllNodesWithTag(tag).fetchSemanticsNodes().isNotEmpty()) return
      frame()
    }
    compose.onNodeWithTag(tag).assertExists()
  }

  private fun advance(ms: Long) {
    clock += ms
    compose.mainClock.advanceTimeBy(ms, ignoreFrameDuration = true)
    compose.waitForIdle()
  }

  private fun frames(count: Int) {
    repeat(count) { frame() }
  }

  private fun frame() {
    val before = compose.mainClock.currentTime
    compose.mainClock.advanceTimeByFrame()
    clock += compose.mainClock.currentTime - before
    compose.waitForIdle()
  }
}
