package cz.stremiooffline.tv.ui.library

import androidx.compose.ui.test.junit4.createComposeRule
import cz.stremiooffline.tv.data.ApiError
import cz.stremiooffline.tv.data.ApiFailure
import cz.stremiooffline.tv.data.LibraryDto
import cz.stremiooffline.tv.ui.FakeTvApi
import cz.stremiooffline.tv.ui.catalog.BulkOrigin
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class RemoteSeriesBulkHostTest {

  @get:Rule val compose = createComposeRule()

  @Test
  fun `the panel asks again by itself when the server was away`() {
    var asked = 0
    compose.setContent {
      RemoteSeriesBulkHost(
        api = FakeTvApi(),
        origin = BulkOrigin.Remote("rlibA", "Shows", "jellyfin", "s1"),
        title = "Show",
        loadDestinations = {
          asked += 1
          if (asked == 1) throw ApiError(ApiFailure.Unreachable)
          listOf(LibraryDto(id = "shows", name = "Shows", type = "series", writable = true))
        },
        onQueued = { _, _ -> },
        onClose = {},
      )
    }
    compose.mainClock.advanceTimeBy(5_000)
    compose.waitForIdle()
    assertEquals(2, asked)
  }
}
