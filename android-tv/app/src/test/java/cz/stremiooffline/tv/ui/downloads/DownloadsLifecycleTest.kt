@file:OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)

package cz.stremiooffline.tv.ui.downloads

import androidx.activity.ComponentActivity
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.lifecycle.Lifecycle
import cz.stremiooffline.tv.data.ApiError
import cz.stremiooffline.tv.data.ApiFailure
import cz.stremiooffline.tv.data.DownloadsResponseDto
import cz.stremiooffline.tv.ui.FakeTvApi
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class DownloadsLifecycleTest {

  @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

  @Test
  fun `rows that can no longer be read again say so until an answer comes`() {
    var fail = false
    val api = object : FakeTvApi() {
      override suspend fun downloads(): DownloadsResponseDto {
        if (fail) throw ApiError(ApiFailure.Unreachable)
        return super.downloads()
      }
    }
    compose.setContent { DownloadsScreen(api) }
    compose.waitForIdle()
    compose.onNodeWithTag(TagDownloadsStale).assertDoesNotExist()

    fail = true
    compose.mainClock.advanceTimeBy(7_000)
    compose.waitForIdle()
    compose.onNodeWithTag(TagDownloadsStale).assertExists()

    fail = false
    compose.mainClock.advanceTimeBy(4_000)
    compose.waitForIdle()
    compose.onNodeWithTag(TagDownloadsStale).assertDoesNotExist()
  }

  @Test
  fun `background polling pauses and resumes immediately`() {
    val api = FakeTvApi()
    compose.setContent { DownloadsScreen(api) }
    compose.waitForIdle()
    val foregroundRequests = api.downloadsRequests

    compose.activityRule.scenario.moveToState(Lifecycle.State.CREATED)
    compose.waitForIdle()
    compose.mainClock.advanceTimeBy(60_000)
    compose.waitForIdle()
    assertEquals(foregroundRequests, api.downloadsRequests)

    compose.activityRule.scenario.moveToState(Lifecycle.State.STARTED)
    compose.waitForIdle()
    assertEquals(foregroundRequests + 1, api.downloadsRequests)
  }
}
