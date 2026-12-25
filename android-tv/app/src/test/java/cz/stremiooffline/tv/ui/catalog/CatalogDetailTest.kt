@file:OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)

package cz.stremiooffline.tv.ui.catalog

import android.content.pm.ActivityInfo
import android.content.pm.ResolveInfo
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.foundation.layout.Box
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertIsNotFocused
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertContentDescriptionEquals
import androidx.compose.ui.test.getBoundsInRoot
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.isFocused
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.pressKey
import androidx.compose.ui.test.requestFocus
import androidx.compose.ui.Modifier
import androidx.compose.runtime.mutableIntStateOf
import cz.stremiooffline.tv.data.ApiError
import cz.stremiooffline.tv.data.ApiFailure
import cz.stremiooffline.tv.data.MetaDto
import cz.stremiooffline.tv.data.LibraryDto
import cz.stremiooffline.tv.data.DownloadTargetSettingsDto
import cz.stremiooffline.tv.data.FollowDto
import cz.stremiooffline.tv.data.RemoteCapabilitiesDto
import cz.stremiooffline.tv.data.RemoteItemContext
import cz.stremiooffline.tv.catalog.ResumeEpisode
import cz.stremiooffline.tv.data.ProgressDto
import cz.stremiooffline.tv.data.ProgressEntryDto
import cz.stremiooffline.tv.data.RelatedTitleDto
import cz.stremiooffline.tv.data.RemoteLibraryDto
import cz.stremiooffline.tv.data.SettingsResponse
import cz.stremiooffline.tv.data.StreamDto
import cz.stremiooffline.tv.data.StreamSourceDto
import cz.stremiooffline.tv.data.TitleExtrasDto
import cz.stremiooffline.tv.data.TitlePersonDto
import cz.stremiooffline.tv.data.TitleRatingsDto
import cz.stremiooffline.tv.data.TitleVideoDto
import cz.stremiooffline.tv.data.VideoDto
import cz.stremiooffline.tv.data.WatchedEpisodeDto
import cz.stremiooffline.tv.data.WatchedPointDto
import cz.stremiooffline.tv.data.WatchedTitleDto
import cz.stremiooffline.tv.ui.FakeTvApi
import cz.stremiooffline.tv.ui.components.WideCardCompletedKey
import cz.stremiooffline.tv.ui.detail.PlayTarget
import cz.stremiooffline.tv.ui.detail.TagTitleExtrasImdb
import cz.stremiooffline.tv.ui.detail.TagTitleExtrasTmdb
import cz.stremiooffline.tv.ui.detail.relatedTitleTag
import cz.stremiooffline.tv.ui.detail.titlePersonTag
import cz.stremiooffline.tv.ui.detail.videoCardTag
import cz.stremiooffline.tv.ui.detail.videoIntent
import androidx.test.core.app.ApplicationProvider
import kotlinx.coroutines.CompletableDeferred
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class CatalogDetailTest {

  @get:Rule val compose = createAndroidComposeRule<androidx.activity.ComponentActivity>()

  private val played = mutableListOf<PlayTarget>()

  private fun stream(
    sourceId: String,
    playable: Boolean = true,
    kind: String = "remote",
    name: String? = null,
    title: String? = null,
    addonName: String? = null,
  ) = StreamDto(sourceId = sourceId, kind = kind, playable = playable, name = name, title = title, addonName = addonName)

  private fun settings() = SettingsResponse(uiLanguage = "en", audioLanguage = "en", streamSort = "recommended", realDebridConfigured = true)

  private fun movieArgs() = CatalogDetailArgs(MetaDto(id = "tt1", type = "movie", name = "It", description = "A film", releaseInfo = "2017"), "Cinemeta", "movie")

  private fun mount(
    api: FakeTvApi,
    args: CatalogDetailArgs,
    onSearchPerson: (TitlePersonDto) -> Unit = {},
    onOpenRelated: (RelatedTitleDto) -> Unit = {},
  ) {
    compose.setContent {
      CatalogDetailScreen(
        api = api,
        args = args,
        imageUrl = { null },
        onPlay = { played += it },
        onBack = {},
        onSearchPerson = onSearchPerson,
        onOpenRelated = onOpenRelated,
      )
    }
  }

  /** A fake that also keeps what a save wrote, the way the server does, so the re-read the detail
   *  makes after Mark watched can be seen. */
  private class StoringApi : FakeTvApi() {
    override suspend fun saveProgress(
      key: String,
      position: Double,
      duration: Double,
      title: String,
      path: String?,
      poster: String?,
      addonKey: String?,
      remote: cz.stremiooffline.tv.data.RemoteItemContext?,
      stableKey: String?,
      final: Boolean,
      shuffle: Boolean,
    ) {
      super.saveProgress(key, position, duration, title, path, poster, addonKey, remote, stableKey, final, shuffle)
      progressValues[key] = ProgressDto(position, duration)
    }
  }

  // Every interaction goes through the remote: a key at the root reaches whatever holds focus.
  private fun press(key: Key) {
    compose.onRoot().performKeyInput { pressKey(key) }
    compose.waitForIdle()
  }

  private fun resolveTrailer() {
    val context = ApplicationProvider.getApplicationContext<android.content.Context>()
    shadowOf(context.packageManager).addResolveInfoForIntent(
      videoIntent("trailer"),
      ResolveInfo().apply {
        activityInfo = ActivityInfo().apply {
          packageName = context.packageName
          name = "${context.packageName}.Video"
        }
      },
    )
  }

  private fun focused(tag: String): Boolean =
    compose.onAllNodes(isFocused()).fetchSemanticsNodes()
      .any { it.config.getOrElse(SemanticsProperties.TestTag) { "" } == tag }

  /** Walk right until the tag holds focus, the way a viewer pages across the action row. */
  private fun focusFromLeft(tag: String) {
    repeat(10) {
      if (focused(tag)) return
      press(Key.DirectionRight)
    }
    compose.onNodeWithTag(tag).assertIsFocused()
  }

  /** Land on one action directly, whatever the row holds beside it. */
  private fun focusOn(tag: String) {
    compose.onNodeWithTag(tag).performSemanticsAction(SemanticsActions.RequestFocus)
    compose.waitForIdle()
  }

  private fun openSources() {
    focusFromLeft(TagCatalogSources)
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagSourcesPanel).assertExists()
  }

  /** The TV off for [minutes], then back on the same detail. */
  private fun standby(minutes: Long) {
    compose.activityRule.scenario.moveToState(androidx.lifecycle.Lifecycle.State.CREATED)
    org.robolectric.shadows.ShadowSystemClock.advanceBy(java.time.Duration.ofMinutes(minutes))
    compose.activityRule.scenario.moveToState(androidx.lifecycle.Lifecycle.State.RESUMED)
    compose.waitForIdle()
  }

  private fun twoAddons(alpha: String, beta: String, api: FakeTvApi) {
    api.streamSourcesValues["movie:tt1"] = listOf(StreamSourceDto("alpha", "Alpha"), StreamSourceDto("beta", "Beta"))
    api.addonStreams["movie:tt1|alpha"] = listOf(stream(alpha, name = "FullHD").copy(addonKey = "alpha", stableKey = "keyA"))
    api.addonStreams["movie:tt1|beta"] = listOf(stream(beta, name = "4K").copy(addonKey = "beta", stableKey = "keyB"))
  }

  @Test
  fun `a detail back from a long standby plays the same source under its new id at once`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    twoAddons("a1", "b1", api)
    api.progressValues["movie:tt1"] = ProgressDto(1_190.0, 5_217.0, stableKey = "keyA")
    mount(api, movieArgs())
    compose.waitForIdle()

    twoAddons("a2", "b2", api)
    standby(70)
    compose.waitUntil(5_000) { api.streamsCompleted.size == 3 }
    compose.waitForIdle()
    compose.onNodeWithTag(TagCatalogPrimary).assertIsFocused()
    press(Key.DirectionCenter)

    assertEquals("a2", played.single().sourceId)
    assertTrue(played.single().resume)
    assertEquals("Only the addon of the chosen source is asked again", "movie:tt1|alpha", api.streamsRequests.last())
    assertEquals(3, api.streamsRequests.size)
  }

  @Test
  fun `a source chosen by hand stays chosen after the renewal`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    twoAddons("a1", "b1", api)
    mount(api, movieArgs())
    compose.waitForIdle()
    openSources()
    press(Key.DirectionDown)
    press(Key.DirectionCenter)
    focusOn(TagCatalogPrimary)
    press(Key.DirectionCenter)
    val chosen = played.single().stableKey
    played.clear()

    twoAddons("a2", "b2", api)
    standby(70)
    compose.waitUntil(5_000) { api.streamsCompleted.size == 3 }
    compose.waitForIdle()
    focusOn(TagCatalogPrimary)
    press(Key.DirectionCenter)

    assertEquals(chosen, played.single().stableKey)
    assertEquals(if (chosen == "keyA") "a2" else "b2", played.single().sourceId)
  }

  @Test
  fun `a source watched after a switch in the player is the one renewed when it closes`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    twoAddons("a1", "b1", api)
    api.progressValues["movie:tt1"] = ProgressDto(1_190.0, 5_217.0, stableKey = "keyB")
    val covered = androidx.compose.runtime.mutableStateOf(false)
    val watched = androidx.compose.runtime.mutableStateOf<String?>(null)
    compose.setContent {
      androidx.compose.runtime.CompositionLocalProvider(LocalPlayerCovers provides covered.value) {
        CatalogDetailScreen(api = api, args = movieArgs(), imageUrl = { null }, onPlay = { played += it }, onBack = {}, playedSourceId = watched.value)
      }
    }
    compose.waitForIdle()
    covered.value = true
    compose.waitForIdle()
    org.robolectric.shadows.ShadowSystemClock.advanceBy(java.time.Duration.ofMinutes(70))
    twoAddons("a2", "b2", api)
    // Switched to alpha in the player, then closed: both land in one composition.
    compose.runOnUiThread { watched.value = "a1"; covered.value = false }
    compose.waitUntil(5_000) { "movie:tt1|alpha" in api.streamsRequests.drop(2) }
    compose.waitForIdle()
    focusOn(TagCatalogPrimary)
    press(Key.DirectionCenter)

    assertEquals("a2", played.single().sourceId)
  }

  @Test
  fun `a short standby asks the addons nothing again`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    twoAddons("a1", "b1", api)
    mount(api, movieArgs())
    compose.waitForIdle()

    standby(15)

    assertEquals(2, api.streamsRequests.size)
  }

  @Test
  fun `an addon that answers nothing keeps the rows it had`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    twoAddons("a1", "b1", api)
    api.progressValues["movie:tt1"] = ProgressDto(1_190.0, 5_217.0, stableKey = "keyA")
    mount(api, movieArgs())
    compose.waitForIdle()

    api.addonStreams["movie:tt1|alpha"] = emptyList()
    standby(70)
    compose.waitUntil(5_000) { api.streamsCompleted.size == 3 }
    compose.waitForIdle()
    press(Key.DirectionCenter)

    assertEquals("a1", played.single().sourceId)
  }

  @Test
  fun `nothing is listed again under an open player, and at once when it closes`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    twoAddons("a1", "b1", api)
    val covered = androidx.compose.runtime.mutableStateOf(true)
    compose.setContent {
      androidx.compose.runtime.CompositionLocalProvider(LocalPlayerCovers provides covered.value) {
        CatalogDetailScreen(api = api, args = movieArgs(), imageUrl = { null }, onPlay = { played += it }, onBack = {})
      }
    }
    compose.waitForIdle()
    standby(90)
    assertEquals(2, api.streamsRequests.size)

    covered.value = false
    compose.waitUntil(5_000) { api.streamsCompleted.size == 3 }
  }

  @Test
  fun `a movie shows Play focused and no Start over`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.streamsValues["movie:tt1"] = listOf(stream("s1", name = "FullHD"))
    mount(api, movieArgs())
    compose.waitForIdle()

    compose.onNodeWithTag(TagCatalogPrimary).assertIsFocused()
    compose.onNodeWithText("Play").assertIsDisplayed()
    compose.onNodeWithTag(TagCatalogStartOver).assertDoesNotExist()
  }

  @Test
  fun `stored progress shows Resume and Start over`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.streamsValues["movie:tt1"] = listOf(stream("s1", name = "FullHD"))
    api.progressValues["movie:tt1"] = ProgressDto(38.6, 120.0)
    mount(api, movieArgs())
    compose.waitForIdle()

    compose.onNodeWithText("Resume").assertIsDisplayed()
    compose.onNodeWithTag(TagCatalogStartOver).assertExists()
  }

  @Test
  fun `To library is hidden when the only stream cannot be queued`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.streamsValues["movie:tt1"] = listOf(stream("s1", playable = false, name = "External"))
    mount(api, movieArgs())
    compose.waitForIdle()

    compose.onNodeWithTag(TagCatalogToLibrary).assertDoesNotExist()
  }

  @Test
  fun `To library is shown for a playable stream`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.streamsValues["movie:tt1"] = listOf(stream("s1", name = "FullHD"))
    mount(api, movieArgs())
    compose.waitForIdle()

    compose.onNodeWithTag(TagCatalogToLibrary).assertExists()
  }

  @Test
  fun `favourite toggles and calls the server`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.streamsValues["movie:tt1"] = listOf(stream("s1", name = "FullHD"))
    mount(api, movieArgs())
    compose.waitForIdle()

    focusFromLeft(TagCatalogFavourite)
    press(Key.DirectionCenter)

    assertEquals(listOf(Triple("movie", "tt1", true)), api.favoriteCalls)
  }

  @Test
  fun `a catalogue series shows the follow bell after the favourite star`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.streamsValues["series:tt1"] = listOf(stream("s1", name = "FullHD"))
    mount(
      api,
      CatalogDetailArgs(
        MetaDto(
          id = "tt1",
          type = "series",
          name = "Show",
          videos = listOf(VideoDto(id = "tt1:1:1", season = 1, episode = 1, released = "2020-01-01")),
        ),
        "Cinemeta",
        "series",
      ),
    )
    compose.waitUntil(5_000) {
      compose.onAllNodes(hasTestTag(TagCatalogFollow)).fetchSemanticsNodes().isNotEmpty()
    }

    val favourite = compose.onNodeWithTag(TagCatalogFavourite).getUnclippedBoundsInRoot()
    val follow = compose.onNodeWithTag(TagCatalogFollow).getUnclippedBoundsInRoot()
    assertTrue(favourite.right <= follow.left)
    compose.onNodeWithTag(TagCatalogFollow).assertContentDescriptionEquals("Follow")
    compose.onNodeWithText("Follow").assertExists()
  }

  @Test
  fun `a film has no follow bell`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.streamsValues["movie:tt1"] = listOf(stream("s1", name = "FullHD"))
    mount(api, movieArgs())
    compose.waitForIdle()

    compose.onNodeWithTag(TagCatalogFollow).assertDoesNotExist()
    assertTrue(api.followByMetaRequests.isEmpty())
  }

  @Test
  fun `a library detail has no follow bell`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    mount(
      api,
      CatalogDetailArgs(
        MetaDto(id = "local", type = "series", name = "Show"),
        "Library",
        "series",
        backend = LibraryBackend(
          rows = mapOf("local" to listOf(stream("local-file", name = "Episode"))),
          favouritePath = "/shows/show",
          favourite = false,
        ),
      ),
    )
    compose.waitForIdle()

    compose.onNodeWithTag(TagCatalogFollow).assertDoesNotExist()
    assertTrue(api.followByMetaRequests.isEmpty())
  }

  @Test
  fun `the follow bell waits for a successful lookup`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.followByMetaGate = CompletableDeferred()
    api.streamsValues["series:tt1"] = listOf(stream("s1", name = "FullHD"))
    mount(
      api,
      CatalogDetailArgs(MetaDto(id = "tt1", type = "series", name = "Show"), "Cinemeta", "series"),
    )
    compose.waitUntil(5_000) { api.followByMetaRequests.isNotEmpty() }
    compose.onNodeWithTag(TagCatalogFollow).assertDoesNotExist()

    api.followByMetaGate?.complete(Unit)
    compose.waitUntil(5_000) {
      compose.onAllNodes(hasTestTag(TagCatalogFollow)).fetchSemanticsNodes().isNotEmpty()
    }
  }

  @Test
  fun `a child account has no follow bell`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.streamsValues["series:tt1"] = listOf(stream("s1", name = "FullHD"))
    compose.setContent {
      CatalogDetailScreen(
        api = api,
        args = CatalogDetailArgs(
          MetaDto(id = "tt1", type = "series", name = "Show"),
          "Cinemeta",
          "series",
        ),
        child = true,
        childCatalogue = true,
        imageUrl = { null },
        onPlay = { played += it },
        onBack = {},
      )
    }
    compose.waitForIdle()

    compose.onNodeWithTag(TagCatalogFollow).assertDoesNotExist()
    assertTrue(api.followByMetaRequests.isEmpty())
  }

  @Test
  fun `a failed follow lookup hides the bell`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.followByMetaFailure = cz.stremiooffline.tv.data.ApiError(cz.stremiooffline.tv.data.ApiFailure.Generic)
    api.streamsValues["series:tt1"] = listOf(stream("s1", name = "FullHD"))
    mount(
      api,
      CatalogDetailArgs(MetaDto(id = "tt1", type = "series", name = "Show"), "Cinemeta", "series"),
    )
    compose.waitUntil(5_000) { api.followByMetaRequests.isNotEmpty() }
    compose.waitForIdle()

    compose.onNodeWithTag(TagCatalogFollow).assertDoesNotExist()
  }

  @Test
  fun `a followed series labels the bell as following`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.followByMetaValue = FollowDto(id = "f1", type = "series", metaId = "tt1", name = "Show")
    api.streamsValues["series:tt1"] = listOf(stream("s1", name = "FullHD"))
    mount(
      api,
      CatalogDetailArgs(MetaDto(id = "tt1", type = "series", name = "Show"), "Cinemeta", "series"),
    )
    compose.waitUntil(5_000) {
      compose.onAllNodes(hasTestTag(TagCatalogFollow)).fetchSemanticsNodes().isNotEmpty()
    }

    compose.onNodeWithTag(TagCatalogFollow).assertContentDescriptionEquals("Following")
    compose.onNodeWithText("Following").assertExists()
  }

  @Test
  fun `a star names the catalogue's addon`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.streamsValues["movie:tt1"] = listOf(stream("s1", name = "FullHD").copy(addonKey = "pleasure"))
    mount(api, movieArgs().copy(addonKey = "com.linvo.cinemeta"))
    compose.waitForIdle()

    focusFromLeft(TagCatalogFavourite)
    press(Key.DirectionCenter)

    assertEquals(listOf<String?>("com.linvo.cinemeta"), api.favoriteAddonKeys)
  }

  @Test
  fun `a star on a title opened without its catalogue names the source's addon`() {
    // Search and Favourites open a title with no catalogue behind it; a star filed under no addon
    // would pass every addon's Home switch.
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.streamsValues["movie:tt1"] = listOf(stream("s1", name = "FullHD").copy(addonKey = "pleasure"))
    mount(api, movieArgs())
    compose.waitForIdle()

    focusFromLeft(TagCatalogFavourite)
    press(Key.DirectionCenter)

    assertEquals(listOf<String?>("pleasure"), api.favoriteAddonKeys)
  }

  @Test
  fun `sources open in arrangeStreams order, the default is marked and OK chooses it`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.streamsValues["movie:tt1"] = listOf(
      stream("srcA", name = "small", title = "Czech 1 GB", addonName = "alpha"),
      stream("srcB", name = "big", title = "Czech 8 GB", addonName = "beta"),
    )
    mount(api, movieArgs())
    compose.waitForIdle()

    openSources()
    compose.onNodeWithText("✓ Default").assertExists()
    compose.onNodeWithTag(sourceRowTag(0)).assertIsFocused()
    compose.onNodeWithTag(sourceRowTag(1)).assertExists()

    // Recommended puts the largest first, so the ticked row is srcB and OK makes it the choice.
    compose.onNodeWithTag(sourceRowTag(0)).assertIsFocused()
    press(Key.DirectionCenter)

    assertTrue(played.isEmpty())
    compose.onNodeWithTag(TagSourcesPanel).assertDoesNotExist()
    compose.onNodeWithTag(TagCatalogPrimary).assertIsFocused()

    press(Key.DirectionCenter)
    assertEquals(listOf("srcB"), played.map { it.sourceId })
  }

  // Found on the owner's server: the panel opened but no row ever took focus.
  @Test
  fun `the sources panel takes the remote from the button behind it`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.streamsValues["movie:tt1"] = listOf(
      stream("srcA", name = "small", title = "Czech 1 GB"),
      stream("srcB", name = "big", title = "Czech 8 GB"),
    )
    mount(api, movieArgs())
    compose.waitForIdle()

    openSources()

    compose.onNodeWithTag(sourceRowTag(0)).assertIsFocused()
    compose.onNodeWithTag(TagCatalogPrimary).assertIsNotFocused()
    press(Key.DirectionDown)
    compose.onNodeWithTag(sourceRowTag(1)).assertIsFocused()
    press(Key.DirectionCenter)

    // Choosing the row does not play it; the action row does, once the panel is gone.
    assertTrue(played.isEmpty())
    compose.onNodeWithTag(TagSourcesPanel).assertDoesNotExist()
    press(Key.DirectionCenter)
    assertEquals(listOf("srcA"), played.map { it.sourceId })
  }

  @Test
  fun `playing a catalogue title carries the poster and the addon`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.streamsValues["movie:tt1"] = listOf(stream("s1", name = "FullHD"))
    mount(
      api,
      CatalogDetailArgs(
        MetaDto(id = "tt1", type = "movie", name = "It", poster = "poster.jpg"),
        "Cinemeta",
        "movie",
        addonKey = "com.linvo.cinemeta",
      ),
    )
    compose.waitForIdle()

    press(Key.DirectionCenter)

    assertEquals("poster.jpg", played.single().poster)
    assertEquals("com.linvo.cinemeta", played.single().addonKey)
  }

  @Test
  fun `a title opened without its catalogue files the position under the playing stream's addon`() {
    // Search and Favourites open a title with no catalogue behind it. A position stored under no
    // addon would pass every addon's Continue watching switch, so the stream's addon names it.
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.streamsValues["movie:tt1"] = listOf(stream("s1", name = "FullHD").copy(addonKey = "pleasure"))
    mount(api, movieArgs())
    compose.waitForIdle()

    press(Key.DirectionCenter)

    assertEquals("pleasure", played.single().addonKey)
  }

  @Test
  fun `the background stays inert while a panel is open`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.streamsValues["movie:tt1"] = listOf(
      stream("srcA", name = "small", title = "Czech 1 GB"),
      stream("srcB", name = "big", title = "Czech 8 GB"),
    )
    mount(api, movieArgs())
    compose.waitForIdle()

    openSources()
    compose.onNodeWithTag(sourceRowTag(0)).assertIsFocused()
    press(Key.DirectionLeft)

    compose.onNodeWithTag(sourceRowTag(0)).assertIsFocused()
    compose.onNodeWithTag(TagCatalogPrimary).assertIsNotFocused()
  }

  @Test
  fun `no offered streams shows the empty text`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    mount(api, movieArgs())
    compose.waitForIdle()

    openSources()

    compose.onNodeWithText("No active source addon has a stream for this title.").assertExists()
  }

  @Test
  fun `play with no source says so`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    mount(api, movieArgs())
    compose.waitForIdle()

    press(Key.DirectionCenter)

    compose.onNodeWithText("No active source addon has a stream for this title.").assertExists()
  }

  @Test
  fun `a series focuses the next episode and reloads streams for the one chosen`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    val v1 = VideoDto(id = "tt1:1:1", title = "One", season = 1, episode = 1)
    val v2 = VideoDto(id = "tt1:1:2", title = "Two", season = 1, episode = 2)
    val v3 = VideoDto(id = "tt1:1:3", title = "Three", season = 1, episode = 3)
    api.metaValues["series:tt1"] = MetaDto(
      id = "tt1", type = "series", name = "Show", description = "A show", poster = "show.jpg",
      videos = listOf(v1, v2, v3),
    )
    api.progressEntries = listOf(
      ProgressEntryDto(key = "series:tt1:1:1", position = 600.0, duration = 600.0, title = "Show · One", series = ProgressEntryDto.Series("tt1", "Show", 1, 1)),
    )
    api.streamsValues["series:tt1:1:2"] = listOf(stream("s2", name = "Episode 2"))
    api.streamsValues["series:tt1:1:3"] = listOf(
      StreamDto(
        sourceId = "s3",
        kind = "remote",
        playable = true,
        name = "Episode 3",
        stableKey = "stable-3",
        capabilities = RemoteCapabilitiesDto(downloadToLibrary = true),
        downloadTarget = DownloadTargetSettingsDto(libraryId = "lib-target", layout = "structured"),
        remoteItem = RemoteItemContext("rlibA", "ep3", "ms3", "remote:ep3"),
      ),
    )
    mount(api, CatalogDetailArgs(MetaDto(id = "tt1", type = "series", name = "Show"), "Cinemeta", "series"))
    compose.waitForIdle()

    compose.onNodeWithTag(seasonChipTag(1)).assertExists()
    compose.onNodeWithTag(episodeCardTag(v2)).assertExists()
    compose.onNodeWithTag(episodeCardTag(v3)).assertExists()
    compose.onNodeWithTag(TagCatalogChosenSource).assertTextContains("Episode 2", substring = true)

    press(Key.DirectionDown) // the season chips first, then the episodes
    press(Key.DirectionDown)
    compose.onNodeWithTag(episodeCardTag(v2)).assertIsFocused()

    press(Key.DirectionRight)
    compose.onNodeWithTag(episodeCardTag(v3)).assertIsFocused()
    press(Key.DirectionCenter)
    assertTrue(api.streamsRequests.contains("series:tt1:1:3"))
    compose.onNodeWithTag(TagCatalogChosenSource).assertTextContains("Episode 3", substring = true)

    compose.onNodeWithTag(TagCatalogPrimary).requestFocus()
    press(Key.DirectionCenter)
    val target = played.single()
    assertEquals("series:tt1:1:3", target.key)
    // The player names the episode by its place in the show too, not by its title alone.
    assertEquals("Show · S1 · E3 · Three", target.title)
    assertEquals("series", target.subtitleType)
    assertEquals("tt1:1:3", target.subtitleTarget)
    assertEquals("show.jpg", target.poster)
    assertEquals("stable-3", target.stableKey)
    assertEquals("ep3", target.remoteItem?.itemId)
    assertEquals("s3", target.remoteSources.single().sourceId)
    assertEquals("lib-target", target.remoteSources.single().downloadTarget?.libraryId)
  }

  // --- ATV-12: choosing a source, series sources, DOWN in the panel ---------------------------

  @Test
  fun `Down in series source panel reaches the second source`() {
    val api = seriesApi()
    api.metaValues["series:tt1"] = seriesMeta(v1(), v2())
    api.streamsValues["series:tt1:1:1"] = listOf(
      stream("srcA", name = "A", title = "English 8 GB"),
      stream("srcB", name = "B", title = "English 1 GB"),
    )
    mount(api, seriesArgs())
    compose.waitForIdle()

    openSources()
    compose.onNodeWithTag(sourceRowTag(0)).assertIsFocused()
    press(Key.DirectionDown)
    compose.onNodeWithTag(sourceRowTag(1)).assertIsFocused()
  }

  @Test
  fun `DOWN from the action row still lands on the episodes`() {
    val api = seriesApi()
    api.metaValues["series:tt1"] = seriesMeta(v1(), v2())
    api.streamsValues["series:tt1:1:1"] = listOf(stream("s1", name = "One's source"))
    mount(api, seriesArgs())
    compose.waitForIdle()

    compose.onNodeWithTag(TagCatalogPrimary).assertIsFocused()
    press(Key.DirectionDown) // the season chips first, then the episodes
    press(Key.DirectionDown)
    compose.onNodeWithTag(episodeCardTag(v1())).assertIsFocused()
  }

  @Test
  fun `OK on a source row chooses it, closes the panel and focuses Play`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.streamsValues["movie:tt1"] = listOf(
      stream("srcA", name = "small", title = "Czech 1 GB", addonName = "alpha"),
      stream("srcB", name = "big", title = "Czech 8 GB", addonName = "beta"),
    )
    mount(api, movieArgs())
    compose.waitForIdle()

    openSources()
    compose.onNodeWithTag(sourceRowTag(0)).assertIsFocused()
    press(Key.DirectionDown)
    compose.onNodeWithTag(sourceRowTag(1)).assertIsFocused()
    press(Key.DirectionCenter)

    assertTrue(played.isEmpty())
    compose.onNodeWithTag(TagSourcesPanel).assertDoesNotExist()
    compose.onNodeWithTag(TagCatalogPrimary).assertIsFocused()
    compose.onNodeWithTag(TagCatalogChosenSource).assertTextContains("alpha · 1.0 GB")
  }

  @Test
  fun `reopening the panel focuses and ticks the chosen row`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.streamsValues["movie:tt1"] = listOf(
      stream("srcA", name = "small", title = "Czech 1 GB", addonName = "alpha"),
      stream("srcB", name = "big", title = "Czech 8 GB", addonName = "beta"),
    )
    mount(api, movieArgs())
    compose.waitForIdle()

    openSources()
    press(Key.DirectionDown)
    press(Key.DirectionCenter)
    assertTrue(played.isEmpty())

    focusFromLeft(TagCatalogSources)
    press(Key.DirectionCenter)

    compose.onNodeWithTag(sourceRowTag(1)).assertIsFocused()
    compose.onNodeWithTag(sourceRowTag(0)).assertTextContains("Default", substring = true)
    compose.onNodeWithTag(sourceRowTag(1)).assertTextContains("✓", substring = true)
  }

  @Test
  fun `To library queues the chosen source`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.librariesValue = listOf(LibraryDto(id = "movies", name = "Movies", type = "movie", writable = true))
    api.streamsValues["movie:tt1"] = listOf(
      stream("srcA", name = "small", title = "Czech 1 GB", addonName = "alpha"),
      stream("srcB", name = "big", title = "Czech 8 GB", addonName = "beta"),
    )
    mount(api, movieArgs())
    compose.waitForIdle()

    openSources()
    press(Key.DirectionDown)
    press(Key.DirectionCenter)

    focusFromLeft(TagCatalogToLibrary)
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagTitleDownloadSource).assertIsFocused()
    press(Key.DirectionCenter)

    assertEquals(listOf("srcA"), api.queuedSourceIds)
    compose.onNodeWithTag(TagCatalogToLibrary).assert(hasContentDescription("Queued", substring = true))
  }

  @Test
  fun `a row that cannot be played or queued can still be chosen`() {
    val api = FakeTvApi()
    api.settingsValue = SettingsResponse(uiLanguage = "en", audioLanguage = "en", realDebridConfigured = false)
    api.streamsValues["movie:tt1"] = listOf(
      stream("s1", playable = false, kind = "remote", name = "External", title = "Czech 8 GB", addonName = "alpha"),
    )
    mount(api, movieArgs())
    compose.waitForIdle()

    openSources()
    compose.onNodeWithTag(sourceRowTag(0)).assertIsFocused()
    press(Key.DirectionCenter)

    assertTrue(played.isEmpty())
    compose.onNodeWithTag(TagCatalogPrimary).assertIsFocused()
    compose.onNodeWithTag(TagCatalogChosenSource).assertTextContains("alpha · 8.0 GB")
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagCatalogMessage).assertTextContains("A torrent cannot be played directly.", substring = true)
  }

  @Test
  fun `a series asks for the preselected episode's sources on open`() {
    val api = seriesApi()
    api.metaValues["series:tt1"] = seriesMeta(v1(), v2())
    api.streamsValues["series:tt1:1:1"] = listOf(stream("s1", name = "One's source"))
    mount(api, seriesArgs())
    compose.waitForIdle()

    assertTrue(api.streamsRequests.contains("series:tt1:1:1"))
    assertFalse(api.streamsRequests.contains("series:tt1"))
    compose.onNodeWithTag(TagCatalogSources).assertTextContains("Sources · 1")
  }

  @Test
  fun `the episode line names the selected episode`() {
    val api = seriesApi()
    api.metaValues["series:tt1"] = seriesMeta(v1(), v2())
    api.streamsValues["series:tt1:1:1"] = listOf(stream("s1", name = "One's source"))
    api.streamsValues["series:tt1:1:2"] = listOf(stream("s2", name = "Two's source"))
    mount(api, seriesArgs())
    compose.waitForIdle()

    compose.onNodeWithTag(TagCatalogEpisode).assertTextContains("S1 · E1 · One")

    press(Key.DirectionDown) // the season chips first, then the episodes
    press(Key.DirectionDown)
    compose.onNodeWithTag(episodeCardTag(v1())).assertIsFocused()
    press(Key.DirectionRight)
    compose.onNodeWithTag(episodeCardTag(v2())).assertIsFocused()
    press(Key.DirectionCenter)

    compose.onNodeWithTag(TagCatalogEpisode).assertTextContains("S1 · E2 · Two")
  }

  @Test
  fun `OK on an episode selects it and moves focus to Play`() {
    val api = seriesApi()
    api.metaValues["series:tt1"] = seriesMeta(v1(), v2())
    api.streamsValues["series:tt1:1:1"] = listOf(stream("s1", name = "One's source"))
    api.streamsValues["series:tt1:1:2"] = listOf(stream("s2", name = "Two's source"))
    mount(api, seriesArgs())
    compose.waitForIdle()

    press(Key.DirectionDown) // the season chips first, then the episodes
    press(Key.DirectionDown)
    press(Key.DirectionRight)
    compose.onNodeWithTag(episodeCardTag(v2())).assertIsFocused()
    press(Key.DirectionCenter)

    compose.onNodeWithTag(TagCatalogPrimary).assertIsFocused()
    assertTrue(api.streamsRequests.contains("series:tt1:1:2"))
    compose.onNodeWithTag(TagCatalogEpisode).assertTextContains("S1 · E2 · Two")
  }

  @Test
  fun `OK on the already selected episode just moves focus to Play`() {
    val api = seriesApi()
    api.metaValues["series:tt1"] = seriesMeta(v1(), v2())
    api.streamsValues["series:tt1:1:1"] = listOf(stream("s1", name = "One's source"))
    mount(api, seriesArgs())
    compose.waitForIdle()

    press(Key.DirectionDown) // the season chips first, then the episodes
    press(Key.DirectionDown)
    compose.onNodeWithTag(episodeCardTag(v1())).assertIsFocused()
    press(Key.DirectionCenter)

    compose.onNodeWithTag(TagCatalogPrimary).assertIsFocused()
    compose.onNodeWithTag(TagCatalogEpisode).assertTextContains("S1 · E1 · One")
    assertEquals(1, api.streamsRequests.count { it == "series:tt1:1:1" })
  }

  @Test
  fun `pressing Sources in a series lists the selected episode's sources`() {
    val api = seriesApi()
    api.metaValues["series:tt1"] = seriesMeta(v1(), v2())
    api.streamsValues["series:tt1:1:1"] = listOf(stream("s1", name = "One's source"))
    mount(api, seriesArgs())
    compose.waitForIdle()

    openSources()
    compose.onNodeWithTag(sourceRowTag(0)).assertIsFocused()
    press(Key.DirectionCenter)

    assertTrue(played.isEmpty())
    compose.onNodeWithTag(TagSourcesPanel).assertDoesNotExist()
    compose.onNodeWithTag(TagCatalogPrimary).assertIsFocused()
  }

  // --- Review fixes -------------------------------------------------------------------------

  private fun seriesApi(): FakeTvApi {
    val api = FakeTvApi()
    api.settingsValue = settings()
    return api
  }

  private fun seriesArgs() = CatalogDetailArgs(MetaDto(id = "tt1", type = "series", name = "Show"), "Cinemeta", "series")

  private fun seriesMeta(vararg videos: VideoDto) =
    MetaDto(id = "tt1", type = "series", name = "Show", videos = videos.toList())

  private fun v1() = VideoDto(id = "tt1:1:1", title = "One", season = 1, episode = 1)
  private fun v2() = VideoDto(id = "tt1:1:2", title = "Two", season = 1, episode = 2)

  private fun completedAnswer() = WatchedTitleDto(
    enabled = true,
    type = "series",
    id = "tt1",
    floor = WatchedPointDto(season = 1, episode = 1),
    episodes = listOf(
      WatchedEpisodeDto(season = 1, episode = 1, watched = true),
      WatchedEpisodeDto(season = 1, episode = 2, watched = false),
    ),
  )

  private fun completed(video: VideoDto): Boolean =
    compose.onAllNodes(
      hasTestTag(episodeCardTag(video)) and
        SemanticsMatcher.expectValue(WideCardCompletedKey, true),
      useUnmergedTree = true,
    ).fetchSemanticsNodes().isNotEmpty()

  private fun watched(video: VideoDto) = ProgressEntryDto(
    key = "series:tt1:1:1",
    position = 600.0,
    duration = 600.0,
    title = "Show · ${video.title}",
    series = ProgressEntryDto.Series("tt1", "Show", 1, 1),
  )

  @Test
  fun `server marks override the floor on episode cards`() {
    val api = seriesApi()
    api.watchedAnswers["series:tt1"] = completedAnswer()
    api.metaValues["series:tt1"] = seriesMeta(v1(), v2())
    mount(api, seriesArgs())
    compose.waitUntil(5_000) { completed(v1()) }

    assertTrue(completed(v1()))
    assertFalse(completed(v2()))
  }

  @Test
  fun `long OK marks one episode, closes the panel and returns focus to its card`() {
    val api = seriesApi()
    api.watchedAnswers["series:tt1"] = completedAnswer()
    api.metaValues["series:tt1"] = seriesMeta(v1(), v2())
    api.streamsValues["series:tt1:1:2"] = listOf(stream("s2", name = "Two's source"))
    mount(api, seriesArgs())
    compose.waitUntil(5_000) { completed(v1()) }

    compose.onNodeWithTag(episodeCardTag(v2()))
      .performSemanticsAction(SemanticsActions.OnLongClick)
    compose.onNodeWithTag(TagWatchMarksPanel).assertExists()
    compose.onNodeWithTag(watchMarksOptionTag("episode")).assertIsFocused()
    compose.onNodeWithTag(watchMarksOptionTag("episode"))
      .performSemanticsAction(SemanticsActions.OnClick)

    compose.waitUntil(5_000) { api.markWatchedCalls.isNotEmpty() }
    val call = api.markWatchedCalls.single()
    assertEquals("series", call.type)
    assertEquals("tt1", call.id)
    assertEquals("episode", call.scope)
    assertEquals(1, call.season)
    assertEquals(2, call.episode)
    assertTrue(call.watched)
    compose.waitUntil(5_000) {
      compose.onAllNodes(hasTestTag(TagWatchMarksPanel)).fetchSemanticsNodes().isEmpty()
    }
    compose.waitUntil(5_000) { completed(v2()) }
    compose.waitUntil(5_000) { focused(episodeCardTag(v2())) }
  }

  @Test
  fun `season watched sends one season mark`() {
    val api = seriesApi()
    api.watchedAnswers["series:tt1"] = completedAnswer()
    api.metaValues["series:tt1"] = seriesMeta(v1(), v2())
    mount(api, seriesArgs())
    compose.waitUntil(5_000) { completed(v1()) }

    compose.onNodeWithTag(episodeCardTag(v2()))
      .performSemanticsAction(SemanticsActions.OnLongClick)
    compose.onNodeWithTag(watchMarksOptionTag("season_watched"))
      .performSemanticsAction(SemanticsActions.OnClick)
    compose.waitUntil(5_000) { api.markWatchedCalls.isNotEmpty() }

    val call = api.markWatchedCalls.single()
    assertEquals("season", call.scope)
    assertEquals(1, call.season)
    assertNull(call.episode)
    assertTrue(call.watched)
  }

  @Test
  fun `the menu key opens watched marks for the focused episode`() {
    val api = seriesApi()
    api.watchedAnswers["series:tt1"] = completedAnswer()
    api.metaValues["series:tt1"] = seriesMeta(v1(), v2())
    mount(api, seriesArgs())
    compose.waitUntil(5_000) { completed(v1()) }

    compose.onNodeWithTag(episodeCardTag(v2())).requestFocus()
    compose.waitForIdle()
    press(Key.Menu)
    compose.onNodeWithTag(TagWatchMarksPanel).assertExists()
  }

  @Test
  fun `a watched film without a position can be marked unwatched directly`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.streamsValues["movie:tt1"] = listOf(stream("s1", name = "FullHD"))
    api.watchedAnswers["movie:tt1"] = WatchedTitleDto(
      enabled = true,
      type = "movie",
      id = "tt1",
      watched = true,
    )
    mount(api, movieArgs())
    compose.waitUntil(5_000) {
      runCatching { compose.onNodeWithTag(TagCatalogForget).assertExists() }.isSuccess
    }

    compose.onNodeWithTag(TagCatalogForget).performSemanticsAction(SemanticsActions.OnClick)
    compose.waitUntil(5_000) { api.markWatchedCalls.isNotEmpty() }

    val call = api.markWatchedCalls.single()
    assertEquals("movie", call.type)
    assertEquals("tt1", call.id)
    assertEquals("title", call.scope)
    assertFalse(call.watched)
    compose.onNodeWithTag(TagCatalogForgetPanel).assertDoesNotExist()
  }

  @Test
  fun `marking a film unwatched from its button hands focus back to Play`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.streamsValues["movie:tt1"] = listOf(stream("s1", name = "FullHD"))
    api.watchedAnswers["movie:tt1"] = WatchedTitleDto(
      enabled = true,
      type = "movie",
      id = "tt1",
      watched = true,
    )
    mount(api, movieArgs())
    compose.waitUntil(5_000) {
      runCatching { compose.onNodeWithTag(TagCatalogForget).assertExists() }.isSuccess
    }

    compose.onNodeWithTag(TagCatalogForget).requestFocus()
    compose.waitForIdle()
    press(Key.DirectionCenter)
    // The button goes once the film reads as unwatched; the remote must not be left on nothing.
    compose.waitUntil(5_000) {
      runCatching { compose.onNodeWithTag(TagCatalogForget).assertDoesNotExist() }.isSuccess
    }
    compose.waitForIdle()
    compose.onNodeWithTag(TagCatalogPrimary).assertIsFocused()
  }

  @Test
  fun `disabled watched state leaves episode cards as they were`() {
    val api = seriesApi()
    api.metaValues["series:tt1"] = seriesMeta(v1(), v2())
    // The old rule still holds: the episodes before the one to continue read as finished.
    api.progressEntries = listOf(
      ProgressEntryDto(
        key = "series:tt1:1:2",
        position = 100.0,
        duration = 600.0,
        title = "Show · Two",
        series = ProgressEntryDto.Series("tt1", "Show", 1, 2),
      ),
    )
    mount(api, seriesArgs())
    compose.waitUntil(5_000) { api.watchedTitleCalls.contains("series" to "tt1") }

    compose.waitUntil(5_000) { completed(v1()) }
    assertFalse(completed(v2()))
  }

  @Test
  fun `watched marks are read again when the player returns`() {
    val api = seriesApi()
    api.watchedAnswers["series:tt1"] = completedAnswer()
    api.metaValues["series:tt1"] = seriesMeta(v1(), v2())
    val token = mutableIntStateOf(0)
    compose.setContent {
      CatalogDetailScreen(
        api = api,
        args = seriesArgs(),
        imageUrl = { null },
        onPlay = { played += it },
        onBack = {},
        restoreToken = token.intValue,
      )
    }
    compose.waitUntil(5_000) { completed(v1()) }
    assertFalse(completed(v2()))

    // Episode two was played to the end while the player was up.
    api.watchedAnswers["series:tt1"] = completedAnswer().copy(
      episodes = completedAnswer().episodes.map { it.copy(watched = true) },
    )
    compose.runOnIdle { token.intValue = 1 }

    compose.waitUntil(5_000) { completed(v2()) }
  }

  @Test
  fun `a mark still lands when the panel closes before the server answers`() {
    val api = seriesApi()
    api.watchedAnswers["series:tt1"] = completedAnswer()
    api.metaValues["series:tt1"] = seriesMeta(v1(), v2())
    val gate = CompletableDeferred<Unit>()
    api.markWatchedGate = gate
    mount(api, seriesArgs())
    compose.waitUntil(5_000) { completed(v1()) }

    compose.onNodeWithTag(episodeCardTag(v2()))
      .performSemanticsAction(SemanticsActions.OnLongClick)
    compose.onNodeWithTag(watchMarksOptionTag("episode"))
      .performSemanticsAction(SemanticsActions.OnClick)
    compose.waitUntil(5_000) {
      compose.onAllNodes(hasTestTag(TagWatchMarksPanel)).fetchSemanticsNodes().isEmpty()
    }
    gate.complete(Unit)

    compose.waitUntil(5_000) { completed(v2()) }
  }

  @Test
  fun `switching episode cannot play the previous episode's source`() {
    val api = seriesApi()
    val first = v1()
    val second = v2()
    api.metaValues["series:tt1"] = seriesMeta(first, second)
    api.progressEntries = listOf(watched(first))
    api.streamsValues["series:tt1:1:1"] = (1..3).map { stream("s1-$it", name = "One's source $it") }
    api.streamsValues["series:tt1:1:2"] = listOf(stream("s2", name = "Two's source"))
    // Episode two's streams stay in flight, so a stale episode one answer is all there is to play.
    val gate = CompletableDeferred<Unit>()
    api.streamsGates["series:tt1:1:2"] = gate
    mount(api, seriesArgs())
    compose.waitForIdle()

    press(Key.DirectionDown) // the season chips first, then the episodes
    press(Key.DirectionDown)
    compose.onNodeWithTag(episodeCardTag(second)).assertIsFocused()
    press(Key.DirectionCenter)
    compose.waitForIdle()
    // Selecting the episode moves the remote to Play; OK there must not reach episode one's stale
    // source while episode two's streams are still in flight.
    compose.onNodeWithTag(TagCatalogPrimary).assertIsFocused()
    press(Key.DirectionCenter)

    assertTrue(played.isEmpty())
    gate.complete(Unit)
  }

  @Test
  fun `an abandoned stream load does not blank the new episode`() {
    val api = seriesApi()
    val first = v1()
    val second = v2()
    api.metaValues["series:tt1"] = seriesMeta(first, second)
    api.progressEntries = listOf(watched(first))
    // Three sources on episode one against one on episode two, so a stale write is visible.
    api.streamsValues["series:tt1:1:1"] = (1..3).map { stream("s1-$it", name = "One's source $it") }
    api.streamsValues["series:tt1:1:2"] = listOf(stream("s2", name = "Two's source"))
    api.streamsGates["series:tt1:1:1"] = CompletableDeferred()
    mount(api, seriesArgs())
    compose.waitForIdle()

    press(Key.DirectionDown) // the season chips first, then the episodes
    press(Key.DirectionDown)
    compose.onNodeWithTag(episodeCardTag(second)).assertIsFocused()
    press(Key.DirectionCenter)
    compose.waitForIdle()
    compose.onNodeWithTag(TagCatalogSources).assertTextContains("Sources · 1")
  }

  @Test
  fun `play while the sources load arms the wait and keeps a message away`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.streamsValues["movie:tt1"] = listOf(stream("s1", name = "FullHD"))
    api.streamsGates["movie:tt1"] = CompletableDeferred()
    mount(api, movieArgs())
    compose.waitForIdle()

    press(Key.DirectionCenter)

    assertTrue(played.isEmpty())
    compose.onNodeWithTag(TagCatalogMessage).assertDoesNotExist()
    compose.onNodeWithTag(TagCatalogPrimary).assertTextContains("Starting when sources are ready…")
    compose.onNodeWithTag(TagCatalogPrimary).assertIsFocused()
  }

  @Test
  fun `Play after a failed lookup asks again and starts what it finds`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.streamSourcesFailures["movie:tt1"] = cz.stremiooffline.tv.data.ApiFailure.Unreachable
    api.streamsValues["movie:tt1"] = listOf(stream("s1", name = "FullHD"))
    mount(api, movieArgs())
    compose.waitForIdle()

    press(Key.DirectionCenter)
    compose.waitForIdle()
    assertTrue(played.isEmpty())
    compose.onNodeWithTag(TagCatalogMessage).assertTextContains("The sources could not be loaded.")

    api.streamSourcesFailures.remove("movie:tt1")
    press(Key.DirectionCenter)
    compose.waitForIdle()
    assertEquals("s1", played.single().sourceId)
  }

  @Test
  fun `a title opened while the server is away says so and fills in when it returns`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.serverAway = true
    api.metaValues["movie:tt1"] = movieArgs().meta.copy(description = "The whole story")
    api.streamsValues["movie:tt1"] = listOf(stream("s1", name = "FullHD"))
    mount(api, movieArgs())
    compose.waitForIdle()
    compose.onNodeWithTag(TagCatalogMessage).assertTextContains("The sources could not be loaded.")
    compose.onNodeWithTag(TagCatalogSources).assertTextEquals("Sources")

    compose.mainClock.advanceTimeBy(60_000)
    compose.waitForIdle()
    compose.onNodeWithTag(TagCatalogMessage).assertExists()

    api.serverAway = false
    compose.mainClock.advanceTimeBy(60_000)
    compose.waitForIdle()
    compose.onNodeWithTag(TagCatalogMessage).assertDoesNotExist()
    compose.onNodeWithTag(TagCatalogSources).assertTextEquals("Sources · 1")
    compose.onNodeWithText("The whole story").assertExists()
    val asked = api.metaRequests.size
    compose.mainClock.advanceTimeBy(120_000)
    compose.waitForIdle()
    assertEquals(asked, api.metaRequests.size)
  }

  @Test
  fun `a title that keeps timing out on a healthy server is read again once, not for ever`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.titleReadsTimeOut = true
    mount(api, movieArgs())
    compose.waitForIdle()
    repeat(20) {
      compose.mainClock.advanceTimeBy(15_000)
      compose.waitForIdle()
    }
    assertEquals(2, api.metaRequests.size)
    compose.onNodeWithTag(TagCatalogMessage).assertTextContains("The sources could not be loaded.")
  }

  @Test
  fun `an addon answer lost with the server is not a title without sources`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.streamsValues["movie:tt1"] = listOf(stream("s1", name = "FullHD"))
    api.streamsAway = true
    mount(api, movieArgs())
    compose.waitForIdle()
    compose.onNodeWithTag(TagCatalogSources).assertTextEquals("Sources")

    api.streamsAway = false
    compose.mainClock.advanceTimeBy(10_000)
    compose.waitForIdle()
    compose.onNodeWithTag(TagCatalogSources).assertTextEquals("Sources · 1")
  }

  @Test
  fun `reading a title again leaves the open sources panel alone`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.metaAway = true
    api.metaValues["movie:tt1"] = movieArgs().meta.copy(description = "The whole story")
    api.streamsValues["movie:tt1"] = listOf(stream("s1", name = "FullHD"))
    mount(api, movieArgs())
    compose.waitForIdle()
    openSources()
    compose.onNodeWithTag(sourceRowTag(0)).assertExists()

    api.metaAway = false
    compose.mainClock.advanceTimeBy(10_000)
    compose.waitForIdle()
    assertEquals(2, api.metaRequests.size)
    compose.onNodeWithTag(sourceRowTag(0)).assertExists()
  }

  @Test
  fun `a failed addon list shows the error and retries`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.streamSourcesFailures["movie:tt1"] = cz.stremiooffline.tv.data.ApiFailure.Generic
    api.streamsValues["movie:tt1"] = listOf(stream("s1", name = "FullHD"))
    mount(api, movieArgs())
    compose.waitForIdle()

    openSources()
    compose.onNodeWithText("The sources could not be loaded.").assertExists()

    api.streamSourcesFailures.remove("movie:tt1")
    focusFromLeft(TagCatalogRetry)
    press(Key.DirectionCenter)

    compose.onNodeWithTag(sourceRowTag(0)).assertExists()
  }

  @Test
  fun `the no sources message clears after switching to an episode with sources`() {
    val api = seriesApi()
    val first = v1()
    val second = v2()
    api.metaValues["series:tt1"] = seriesMeta(first, second)
    api.streamsValues["series:tt1:1:2"] = listOf(stream("s2", name = "Two's source"))
    mount(api, seriesArgs())
    compose.waitForIdle()

    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagCatalogMessage).assertTextContains("No active source addon has a stream for this title.")

    press(Key.DirectionDown) // the season chips first, then the episodes
    press(Key.DirectionDown)
    compose.onNodeWithTag(episodeCardTag(first)).assertIsFocused()
    press(Key.DirectionRight)
    compose.onNodeWithTag(episodeCardTag(second)).assertIsFocused()
    press(Key.DirectionCenter)

    compose.onNodeWithTag(TagCatalogMessage).assertDoesNotExist()
    compose.onNodeWithTag(TagCatalogSources).assertTextContains("Sources · 1")
  }

  private fun chooseSecondEpisode() {
    press(Key.DirectionDown)
    press(Key.DirectionDown)
    compose.onNodeWithTag(episodeCardTag(v1())).assertIsFocused()
    press(Key.DirectionRight)
    press(Key.DirectionCenter)
  }

  @Test
  fun `a second outage on another episode is recovered from as well`() {
    val api = seriesApi()
    api.metaValues["series:tt1"] = seriesMeta(v1(), v2())
    api.streamsValues["series:tt1:1:2"] = listOf(stream("s2", name = "Two's source"))
    api.serverAway = true
    mount(api, seriesArgs())
    compose.waitForIdle()
    api.serverAway = false
    compose.mainClock.advanceTimeBy(10_000)
    compose.waitForIdle()

    api.streamsAway = true
    chooseSecondEpisode()
    compose.onNodeWithTag(TagCatalogSources).assertTextEquals("Sources")
    api.streamsAway = false
    compose.mainClock.advanceTimeBy(30_000)
    compose.waitForIdle()
    compose.onNodeWithTag(TagCatalogSources).assertTextEquals("Sources · 1")
  }

  @Test
  fun `a film whose only addon failed says so, and Play asks it again`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.streamsValues["movie:tt1"] = listOf(stream("s1"))
    api.streamFailures["movie:tt1"] = ApiFailure.Generic
    mount(api, movieArgs())
    compose.waitForIdle()
    compose.onNodeWithTag(TagCatalogMessage).assertTextEquals("The sources could not be loaded.")

    // The server is there, so nothing asks again on its own.
    val asked = api.streamsRequests.size
    compose.mainClock.advanceTimeBy(30_000)
    compose.waitForIdle()
    assertEquals(asked, api.streamsRequests.size)

    api.streamFailures.clear()
    compose.onNodeWithTag(TagCatalogPrimary).performSemanticsAction(SemanticsActions.RequestFocus) { it() }
    press(Key.DirectionCenter)
    compose.waitForIdle()
    compose.onNodeWithTag(TagCatalogSources).assertTextEquals("Sources · 1")
  }

  @Test
  fun `a message from one addon does not hide that another one failed`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    twoAddons("a1", "b1", api)
    api.addonStreams["movie:tt1|alpha"] = listOf(stream("n1", playable = false, kind = "unsupported", title = "Sign in first"))
    api.streamFailures["movie:tt1|beta"] = ApiFailure.Generic
    mount(api, movieArgs())
    compose.waitForIdle()
    compose.onNodeWithTag(TagCatalogMessage).assertTextEquals("The sources could not be loaded.")
  }

  @Test
  fun `a media server copy is renewed though every addon failed`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.streamFailures["movie:tt1"] = ApiFailure.Generic
    api.remoteLibrariesValue = listOf(RemoteLibraryDto(id = "rlibA", name = "Filmy", provider = "jellyfin"))
    fun copy(id: String) = stream(id).copy(stableKey = "keyR", remoteItem = RemoteItemContext(libraryId = "rlibA", itemId = "i1"))
    api.remoteMatchValues["rlibA|movie|tt1"] = listOf(copy("r1"))
    mount(api, movieArgs())
    compose.waitForIdle()

    api.remoteMatchValues["rlibA|movie|tt1"] = listOf(copy("r2"))
    standby(70)
    compose.waitUntil(5_000) { api.remoteMatchRequests.size == 2 }
    compose.waitForIdle()
    focusOn(TagCatalogPrimary)
    press(Key.DirectionCenter)
    assertEquals("r2", played.single().sourceId)
  }

  @Test
  fun `a second outage on the same film is recovered from as well`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.remoteLibrariesValue = listOf(RemoteLibraryDto(id = "rlibA", name = "Filmy", provider = "jellyfin"))
    api.remoteMatchFailures += "rlibA|movie|tt1"
    api.streamsValues["movie:tt1"] = listOf(stream("s1"))
    api.serverAway = true
    mount(api, movieArgs())
    compose.waitForIdle()
    api.serverAway = false
    compose.mainClock.advanceTimeBy(10_000)
    compose.waitForIdle()
    compose.onNodeWithTag(TagCatalogSources).assertTextEquals("Sources · 1")

    compose.onNodeWithTag(TagCatalogSources).performSemanticsAction(SemanticsActions.RequestFocus) { it() }
    press(Key.DirectionCenter)
    api.streamsAway = true
    compose.onNodeWithTag(TagCatalogRetry).performSemanticsAction(SemanticsActions.RequestFocus) { it() }
    press(Key.DirectionCenter)
    val asked = api.streamsRequests.size
    api.streamsAway = false
    compose.mainClock.advanceTimeBy(30_000)
    compose.waitForIdle()
    assertTrue(api.streamsRequests.size > asked)
    compose.onNodeWithTag(sourceRowTag(0)).assertExists()
  }

  @Test
  fun `confirming the episode already open keeps it when the title is read again`() {
    val api = seriesApi()
    api.metaAway = true
    api.metaValues["series:tt1"] = seriesMeta(v1(), v2())
    api.streamsValues["series:tt1:1:1"] = listOf(stream("s1"))
    api.streamsValues["series:tt1:1:2"] = listOf(stream("s2"), stream("s3"))
    mount(api, CatalogDetailArgs(seriesMeta(v1(), v2()), "Cinemeta", "series"))
    compose.waitForIdle()
    press(Key.DirectionDown)
    press(Key.DirectionDown)
    compose.onNodeWithTag(episodeCardTag(v1())).assertIsFocused()
    press(Key.DirectionCenter)
    api.progressEntries = listOf(
      ProgressEntryDto(key = "series:tt1:1:2", position = 300.0, duration = 600.0, title = "Show · Two", series = ProgressEntryDto.Series("tt1", "Show", 1, 2)),
    )
    api.metaAway = false
    compose.mainClock.advanceTimeBy(10_000)
    compose.waitForIdle()
    assertEquals(2, api.metaRequests.size)
    compose.onNodeWithTag(TagCatalogSources).assertTextEquals("Sources · 1")
  }

  @Test
  fun `a related series drops the sources of the one before at once`() {
    val api = seriesApi()
    api.metaValues["series:tt1"] = seriesMeta(v1(), v2())
    api.streamsValues["series:tt1:1:1"] = listOf(stream("s1"))
    val args = mutableStateOf(seriesArgs())
    compose.setContent {
      CatalogDetailScreen(api = api, args = args.value, imageUrl = { null }, onPlay = {}, onBack = {})
    }
    compose.waitForIdle()
    compose.onNodeWithTag(TagCatalogSources).assertTextEquals("Sources · 1")
    api.metaAway = true
    compose.runOnIdle { args.value = CatalogDetailArgs(MetaDto(id = "tt2", type = "series", name = "Other"), "Cinemeta", "series") }
    compose.waitForIdle()
    compose.onNodeWithTag(TagCatalogSources).assertTextEquals("Sources")
    val unread = "The sources could not be loaded"
    compose.onNodeWithTag(TagCatalogMessage).assertTextContains(unread, substring = true)
    compose.onNodeWithTag(TagCatalogPrimary).performSemanticsAction(SemanticsActions.RequestFocus) { it() }
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagCatalogMessage).assertTextContains(unread, substring = true)
    assertEquals(3, api.metaRequests.size)
  }

  @Test
  fun `reading a series again keeps the episode the viewer moved to`() {
    val api = seriesApi()
    api.metaAway = true
    api.metaValues["series:tt1"] = seriesMeta(v1(), v2())
    api.streamsValues["series:tt1:1:1"] = listOf(stream("s1"), stream("s3"))
    api.streamsValues["series:tt1:1:2"] = listOf(stream("s2", name = "Two's source"))
    mount(api, CatalogDetailArgs(seriesMeta(v1(), v2()), "Cinemeta", "series"))
    compose.waitForIdle()
    chooseSecondEpisode()
    api.metaAway = false
    compose.mainClock.advanceTimeBy(10_000)
    compose.waitForIdle()
    assertEquals(2, api.metaRequests.size)
    compose.onNodeWithTag(TagCatalogSources).assertTextEquals("Sources · 1")
    assertEquals(1, api.streamsRequests.count { it.startsWith("series:tt1:1:2") })
  }

  @Test
  fun `a torrent without a debrid token says it cannot be played`() {
    val api = FakeTvApi()
    api.settingsValue = SettingsResponse(uiLanguage = "en", audioLanguage = "en", realDebridConfigured = false)
    api.streamsValues["movie:tt1"] = listOf(stream("s1", playable = false, kind = "torrent", title = "Czech 8 GB"))
    mount(api, movieArgs())
    compose.waitForIdle()

    press(Key.DirectionCenter)

    compose.onNodeWithTag(TagCatalogMessage).assertTextContains("A torrent cannot be played directly.", substring = true)
  }

  @Test
  fun `favourite applies the server's answer`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.streamsValues["movie:tt1"] = listOf(stream("s1", name = "FullHD"))
    api.watchlistAnswer = { false }
    mount(api, movieArgs())
    compose.waitForIdle()

    focusFromLeft(TagCatalogFavourite)
    press(Key.DirectionCenter)

    compose.onNodeWithTag(TagCatalogFavourite).assertTextContains("☆")
  }

  @Test
  fun `a second favourite press while one is in flight is ignored`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.streamsValues["movie:tt1"] = listOf(stream("s1", name = "FullHD"))
    val gate = CompletableDeferred<Unit>()
    api.watchlistGate = gate
    mount(api, movieArgs())
    compose.waitForIdle()

    focusFromLeft(TagCatalogFavourite)
    press(Key.DirectionCenter)
    press(Key.DirectionCenter)

    assertEquals(1, api.favoriteCalls.size)
    gate.complete(Unit)
    compose.waitForIdle()
    compose.onNodeWithTag(TagCatalogFavourite).assertTextContains("★")
  }

  @Test
  fun `a failing favourite reverts the star`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.streamsValues["movie:tt1"] = listOf(stream("s1", name = "FullHD"))
    api.watchlistFailure = cz.stremiooffline.tv.data.ApiFailure.Generic
    mount(api, movieArgs())
    compose.waitForIdle()

    focusFromLeft(TagCatalogFavourite)
    press(Key.DirectionCenter)
    compose.waitForIdle()

    compose.onNodeWithTag(TagCatalogFavourite).assertTextContains("☆")
  }

  @Test
  fun `progress is re-read when the player returns`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.streamsValues["movie:tt1"] = listOf(stream("s1", name = "FullHD"))
    val token = mutableIntStateOf(0)
    compose.setContent {
      CatalogDetailScreen(
        api = api,
        args = movieArgs(),
        imageUrl = { null },
        onPlay = { played += it },
        onBack = {},
        restoreToken = token.intValue,
      )
    }
    compose.waitForIdle()
    compose.onNodeWithText("Play").assertIsDisplayed()

    api.progressValues["movie:tt1"] = ProgressDto(38.6, 120.0)
    compose.runOnIdle { token.intValue = 1 }

    compose.onNodeWithText("Resume").assertIsDisplayed()
    press(Key.DirectionCenter)
    assertEquals(true, played.last().resume)
  }

  @Test
  fun `a server away when the player returns does not forget the position`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.streamsValues["movie:tt1"] = listOf(stream("s1", name = "FullHD"))
    api.progressValues["movie:tt1"] = ProgressDto(38.6, 120.0)
    val token = mutableIntStateOf(0)
    compose.setContent {
      CatalogDetailScreen(
        api = api,
        args = movieArgs(),
        imageUrl = { null },
        onPlay = { played += it },
        onBack = {},
        restoreToken = token.intValue,
      )
    }
    compose.waitForIdle()
    compose.onNodeWithText("Resume").assertIsDisplayed()

    api.progressFailure = ApiError(ApiFailure.Unreachable)
    compose.runOnIdle { token.intValue = 1 }
    compose.waitForIdle()
    compose.onNodeWithText("Resume").assertIsDisplayed()
  }

  /** Two films one after the other on the same screen, as a related title opens. */
  private fun mountTwo(api: FakeTvApi, token: () -> Int = { 0 }): () -> Unit {
    val second = mutableStateOf(false)
    compose.setContent {
      CatalogDetailScreen(
        api = api,
        args = if (second.value) movieArgs().copy(meta = MetaDto(id = "tt2", type = "movie", name = "Other")) else movieArgs(),
        imageUrl = { null },
        onPlay = { played += it },
        onBack = {},
        restoreToken = token(),
      )
    }
    compose.waitForIdle()
    return {
      compose.runOnIdle { second.value = true }
      compose.waitForIdle()
    }
  }

  private fun twoFilms(): FakeTvApi {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.streamsValues["movie:tt1"] = listOf(stream("s1", name = "FullHD"))
    api.streamsValues["movie:tt2"] = listOf(stream("s2", name = "FullHD"))
    return api
  }

  @Test
  fun `a position read before Forget does not come back after it`() {
    val api = twoFilms()
    api.progressValues["movie:tt1"] = ProgressDto(38.6, 120.0)
    val token = mutableIntStateOf(0)
    mountTwo(api) { token.intValue }
    val slow = CompletableDeferred<Unit>()
    api.progressGate = slow
    compose.runOnIdle { token.intValue = 1 }
    compose.waitForIdle()
    api.progressGate = null

    focusFromLeft(TagCatalogForget)
    press(Key.DirectionCenter)
    press(Key.DirectionDown)
    press(Key.DirectionCenter)
    compose.onNodeWithText("Resume").assertDoesNotExist()
    slow.complete(Unit)
    compose.waitForIdle()
    compose.onNodeWithText("Resume").assertDoesNotExist()
  }

  @Test
  fun `forgetting that ends late leaves the title opened since alone`() {
    val api = twoFilms()
    api.progressValues["movie:tt1"] = ProgressDto(38.6, 120.0)
    api.progressValues["movie:tt2"] = ProgressDto(50.0, 120.0)
    val gate = CompletableDeferred<Unit>()
    api.forgetGate = gate
    val openSecond = mountTwo(api)
    focusFromLeft(TagCatalogForget)
    press(Key.DirectionCenter)
    press(Key.DirectionDown)
    press(Key.DirectionCenter)
    assertEquals(1, api.forgetCalls.size)

    openSecond()
    focusOn(TagCatalogFavourite)
    gate.complete(Unit)
    compose.waitForIdle()
    compose.onNodeWithTag(TagCatalogFavourite).assertIsFocused()
    compose.onNodeWithText("Resume").assertIsDisplayed()
  }

  @Test
  fun `a title still being marked watched does not block the next one`() {
    val api = twoFilms()
    val gate = CompletableDeferred<Unit>()
    api.progressSaveGate = gate
    val openSecond = mountTwo(api)
    focusOn(TagCatalogMarkWatched)
    press(Key.DirectionCenter)

    openSecond()
    focusOn(TagCatalogMarkWatched)
    press(Key.DirectionCenter)
    gate.complete(Unit)
    compose.waitForIdle()
    assertEquals(2, api.progressSaves.size)
  }

  @Test
  fun `entering a series does not request the series id`() {
    val api = seriesApi()
    api.metaValues["series:tt1"] = seriesMeta(v1())
    api.streamsValues["series:tt1:1:1"] = listOf(stream("s1", name = "One's source"))
    mount(api, seriesArgs())
    compose.waitForIdle()

    assertFalse(api.streamsRequests.contains("series:tt1"))
    assertFalse(api.streamSourcesRequests.contains("series:tt1"))
  }

  @Test
  fun `opened from Home a series selects the named episode's sources`() {
    val api = seriesApi()
    api.metaValues["series:tt1"] = seriesMeta(v1(), v2())
    api.streamsValues["series:tt1:1:1"] = listOf(stream("s1", name = "First's source"))
    api.streamsValues["series:tt1:1:2"] = listOf(stream("s2", name = "Second's source"))
    mount(
      api,
      CatalogDetailArgs(
        MetaDto(id = "tt1", type = "series", name = "Show"),
        "Cinemeta",
        "series",
        episode = ResumeEpisode("series:tt1:1:2", 1, 2),
      ),
    )
    compose.waitForIdle()

    assertTrue(api.streamsRequests.contains("series:tt1:1:2"))
    assertFalse(api.streamsRequests.contains("series:tt1:1:1"))
  }

  private fun storedSeriesEpisode(
    updatedAt: String,
    position: Double = 300.0,
    duration: Double = 1200.0,
    pending: Boolean = false,
  ) = ProgressEntryDto(
    key = "series:tt1:1:4",
    position = position,
    duration = duration,
    title = "Show · S01E04",
    updatedAt = updatedAt,
    pending = pending,
    series = ProgressEntryDto.Series(id = "tt1", name = "Show", season = 1, episode = 4),
  )

  @Test
  fun `a newer in-progress catalogue episode wins over the episode the card opened on`() {
    val api = seriesApi()
    api.metaValues["series:tt1"] = seriesMeta(
      VideoDto(id = "tt1:1:1", title = "One", season = 1, episode = 1),
      VideoDto(id = "tt1:1:4", title = "Four", season = 1, episode = 4),
    )
    api.progressEntries = listOf(storedSeriesEpisode("2026-01-02T00:00:00Z"))
    mount(
      api,
      CatalogDetailArgs(
        MetaDto(id = "tt1", type = "series", name = "Show"),
        "Cinemeta",
        "series",
        episode = ResumeEpisode("series:tt1:1:1", 1, 1, updatedAt = "2026-01-01T00:00:00Z"),
      ),
    )
    compose.waitForIdle()

    assertTrue(api.streamsRequests.contains("series:tt1:1:4"))
    assertFalse(api.streamsRequests.contains("series:tt1:1:1"))
  }

  @Test
  fun `a newer card episode wins over an older in-progress catalogue episode`() {
    val api = seriesApi()
    api.metaValues["series:tt1"] = seriesMeta(
      VideoDto(id = "tt1:1:1", title = "One", season = 1, episode = 1),
      VideoDto(id = "tt1:1:4", title = "Four", season = 1, episode = 4),
    )
    api.progressEntries = listOf(storedSeriesEpisode("2026-01-01T00:00:00Z"))
    mount(
      api,
      CatalogDetailArgs(
        MetaDto(id = "tt1", type = "series", name = "Show"),
        "Cinemeta",
        "series",
        episode = ResumeEpisode("series:tt1:1:1", 1, 1, updatedAt = "2026-01-02T00:00:00Z"),
      ),
    )
    compose.waitForIdle()

    assertTrue(api.streamsRequests.contains("series:tt1:1:1"))
    assertFalse(api.streamsRequests.contains("series:tt1:1:4"))
  }

  @Test
  fun `a card without an update time yields to the in-progress catalogue episode`() {
    val api = seriesApi()
    api.metaValues["series:tt1"] = seriesMeta(
      VideoDto(id = "tt1:1:1", title = "One", season = 1, episode = 1),
      VideoDto(id = "tt1:1:4", title = "Four", season = 1, episode = 4),
    )
    api.progressEntries = listOf(storedSeriesEpisode("2026-01-02T00:00:00Z"))
    mount(
      api,
      CatalogDetailArgs(
        MetaDto(id = "tt1", type = "series", name = "Show"),
        "Cinemeta",
        "series",
        episode = ResumeEpisode("series:tt1:1:1", 1, 1),
      ),
    )
    compose.waitForIdle()

    assertTrue(api.streamsRequests.contains("series:tt1:1:4"))
    assertFalse(api.streamsRequests.contains("series:tt1:1:1"))
  }

  @Test
  fun `a catalogue episode at the thirty second boundary does not override the card`() {
    val api = seriesApi()
    api.metaValues["series:tt1"] = seriesMeta(
      VideoDto(id = "tt1:1:1", title = "One", season = 1, episode = 1),
      VideoDto(id = "tt1:1:4", title = "Four", season = 1, episode = 4),
    )
    api.progressEntries = listOf(storedSeriesEpisode("2026-01-02T00:00:00Z", position = 30.0))
    mount(
      api,
      CatalogDetailArgs(
        MetaDto(id = "tt1", type = "series", name = "Show"),
        "Cinemeta",
        "series",
        episode = ResumeEpisode("series:tt1:1:1", 1, 1, updatedAt = "2026-01-01T00:00:00Z"),
      ),
    )
    compose.waitForIdle()

    assertTrue(api.streamsRequests.contains("series:tt1:1:1"))
    assertFalse(api.streamsRequests.contains("series:tt1:1:4"))
  }

  @Test
  fun `a finished catalogue episode does not override the card`() {
    val api = seriesApi()
    api.metaValues["series:tt1"] = seriesMeta(
      VideoDto(id = "tt1:1:1", title = "One", season = 1, episode = 1),
      VideoDto(id = "tt1:1:4", title = "Four", season = 1, episode = 4),
    )
    api.progressEntries = listOf(storedSeriesEpisode("2026-01-02T00:00:00Z", position = 1200.0))
    mount(
      api,
      CatalogDetailArgs(
        MetaDto(id = "tt1", type = "series", name = "Show"),
        "Cinemeta",
        "series",
        episode = ResumeEpisode("series:tt1:1:1", 1, 1, updatedAt = "2026-01-01T00:00:00Z"),
      ),
    )
    compose.waitForIdle()

    assertTrue(api.streamsRequests.contains("series:tt1:1:1"))
    assertFalse(api.streamsRequests.contains("series:tt1:1:4"))
  }

  @Test
  fun `a pending catalogue episode does not override the card`() {
    val api = seriesApi()
    api.metaValues["series:tt1"] = seriesMeta(
      VideoDto(id = "tt1:1:1", title = "One", season = 1, episode = 1),
      VideoDto(id = "tt1:1:4", title = "Four", season = 1, episode = 4),
    )
    api.progressEntries = listOf(storedSeriesEpisode("2026-01-02T00:00:00Z", pending = true))
    mount(
      api,
      CatalogDetailArgs(
        MetaDto(id = "tt1", type = "series", name = "Show"),
        "Cinemeta",
        "series",
        episode = ResumeEpisode("series:tt1:1:1", 1, 1, updatedAt = "2026-01-01T00:00:00Z"),
      ),
    )
    compose.waitForIdle()

    assertTrue(api.streamsRequests.contains("series:tt1:1:1"))
    assertFalse(api.streamsRequests.contains("series:tt1:1:4"))
  }

  @Test
  fun `a series opened from the catalogue lands on the next episode the server names after a finished one`() {
    val api = seriesApi()
    api.metaValues["series:tt1"] = seriesMeta(
      VideoDto(id = "tt1:1:3", title = "Three", season = 1, episode = 3),
      VideoDto(id = "tt1:1:4", title = "Four", season = 1, episode = 4),
      VideoDto(id = "tt1:1:5", title = "Five", season = 1, episode = 5),
    )
    // Episode 3 was finished: the server keeps no row for it and answers episode 4 as pending.
    api.progressEntries = listOf(storedSeriesEpisode("2026-01-02T00:00:00Z", position = 0.0, duration = 0.0, pending = true))
    mount(api, seriesArgs())
    compose.waitForIdle()

    assertTrue(api.streamsRequests.contains("series:tt1:1:4"))
    assertFalse(api.streamsRequests.contains("series:tt1:1:5"))
  }

  @Test
  fun `the next episode after a season finale opens on its own season`() {
    val api = seriesApi()
    api.metaValues["series:tt1"] = seriesMeta(
      VideoDto(id = "tt1:1:4", title = "Four", season = 1, episode = 4),
      VideoDto(id = "tt1:2:1", title = "Premiere", season = 2, episode = 1),
    )
    api.progressEntries = listOf(
      ProgressEntryDto(
        key = "series:tt1:2:1", position = 0.0, duration = 0.0, title = "Show · Premiere",
        updatedAt = "2026-01-02T00:00:00Z", pending = true,
        series = ProgressEntryDto.Series(id = "tt1", name = "Show", season = 2, episode = 1),
      ),
    )
    mount(api, seriesArgs())
    compose.waitForIdle()

    assertTrue(api.streamsRequests.contains("series:tt1:2:1"))
    compose.onNodeWithTag(episodeCardTag(VideoDto(id = "tt1:2:1", title = "Premiere", season = 2, episode = 1))).assertExists()
    compose.onNodeWithTag(episodeCardTag(VideoDto(id = "tt1:1:4", title = "Four", season = 1, episode = 4))).assertDoesNotExist()
  }

  @Test
  fun `a briefly played episode opens on that episode, not the next`() {
    val api = seriesApi()
    api.metaValues["series:tt1"] = seriesMeta(
      VideoDto(id = "tt1:1:4", title = "Four", season = 1, episode = 4),
      VideoDto(id = "tt1:1:5", title = "Five", season = 1, episode = 5),
    )
    api.progressEntries = listOf(storedSeriesEpisode("2026-01-02T00:00:00Z", position = 20.0))
    mount(api, seriesArgs())
    compose.waitForIdle()

    assertTrue(api.streamsRequests.contains("series:tt1:1:4"))
    assertFalse(api.streamsRequests.contains("series:tt1:1:5"))
  }

  @Test
  fun `only parseable update times can make a card newer`() {
    assertEquals(null, updatedAtMillis(null))
    assertEquals(null, updatedAtMillis(""))
    assertEquals(null, updatedAtMillis("not-a-time"))
    assertTrue(updatedAtMillis("2026-01-02T00:00:00Z")!! > updatedAtMillis("2026-01-01T00:00:00.000Z")!!)
  }

  @Test
  fun `the season row scrolls as the D-pad walks to a far season`() {
    val api = seriesApi()
    val videos = (1..30).map { season -> VideoDto(id = "tt1:$season:1", title = "S$season", season = season, episode = 1) }
    api.metaValues["series:tt1"] = seriesMeta(*videos.toTypedArray())
    api.streamsValues["series:tt1:1:1"] = listOf(stream("s1", name = "FullHD"))
    api.streamsValues["series:tt1:30:1"] = listOf(stream("s30", name = "FullHD"))
    mount(api, seriesArgs())
    compose.waitForIdle()

    // DOWN lands on the episode row, UP climbs back to the season chips.
    press(Key.DirectionDown) // the season chips first, then the episodes
    press(Key.DirectionDown)
    press(Key.DirectionUp)
    compose.onNodeWithTag(seasonChipTag(1)).assertIsFocused()

    repeat(29) {
      press(Key.DirectionRight)
    }
    compose.onNodeWithTag(seasonChipTag(30)).assertIsFocused()
    compose.onNodeWithTag(seasonChipTag(30)).assertIsDisplayed()

    press(Key.DirectionCenter)
    compose.waitForIdle()
    compose.onNodeWithTag(episodeCardTag(videos[29])).assertExists()
    compose.onNodeWithTag(episodeCardTag(videos[0])).assertDoesNotExist()
    press(Key.DirectionDown)
    compose.onNodeWithTag(episodeCardTag(videos[29])).assertIsFocused()
  }

  // --- Review round 2 -------------------------------------------------------------------------

  private fun source(key: String) = StreamSourceDto(key, key.replaceFirstChar { it.uppercase() })

  @Test
  fun `DOWN from the action row is not eaten before the episodes arrive`() {
    val api = seriesApi()
    api.metaValues["series:tt1"] = seriesMeta(v1(), v2())
    api.streamsValues["series:tt1:1:1"] = listOf(stream("s1", name = "One's source"))
    val meta = CompletableDeferred<Unit>()
    api.metaGates["series:tt1"] = meta
    var downReachedSearch = false
    compose.setContent {
      Box(
        Modifier.onKeyEvent { event ->
          if (event.type == KeyEventType.KeyDown && event.key == Key.DirectionDown) downReachedSearch = true
          false
        },
      ) {
        CatalogDetailScreen(api = api, args = seriesArgs(), imageUrl = { null }, onPlay = { played += it }, onBack = {})
      }
    }
    compose.waitForIdle()
    compose.onNodeWithTag(TagCatalogPrimary).assertIsFocused()

    // The meta has not answered, so no card carries the episode-row requester: DOWN must reach the
    // focus search instead of being swallowed by the handler.
    downReachedSearch = false
    press(Key.DirectionDown)
    assertTrue(downReachedSearch)

    meta.complete(Unit)
    compose.waitForIdle()
    press(Key.DirectionDown) // the season chips first, then the episodes
    press(Key.DirectionDown)
    compose.onNodeWithTag(episodeCardTag(v1())).assertIsFocused()
  }

  @Test
  fun `Play on a chosen unplayable row never arms the wait for another addon`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.streamSourcesValues["movie:tt1"] = listOf(source("alpha"), source("beta"))
    api.addonStreams["movie:tt1|alpha"] =
      listOf(stream("srcA", playable = false, kind = "remote", name = "External", title = "Czech 1 GB", addonName = "Alpha"))
    api.addonStreams["movie:tt1|beta"] = listOf(stream("srcB", name = "Large", title = "Czech 8 GB", addonName = "Beta"))
    val beta = CompletableDeferred<Unit>()
    api.streamsGates["movie:tt1|beta"] = beta
    mount(api, movieArgs())
    compose.waitUntil(5_000) { api.streamsCompleted.contains("movie:tt1|alpha") }
    compose.waitForIdle()

    openSources()
    compose.onNodeWithTag(sourceRowTag(0)).assertIsFocused()
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagCatalogPrimary).assertIsFocused()

    // The pick is unplayable, so Play says so at once rather than waiting for the other addon.
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagCatalogMessage).assertTextContains("A torrent cannot be played directly.", substring = true)
    assertTrue(played.isEmpty())

    beta.complete(Unit)
    compose.waitUntil(5_000) { api.streamsCompleted.contains("movie:tt1|beta") }
    compose.waitForIdle()
    assertTrue(played.isEmpty())
    compose.onNodeWithTag(TagCatalogMessage).assertTextContains("A torrent cannot be played directly.", substring = true)
  }

  @Test
  fun `a focused To library moves to Play when the chosen stream can no longer be queued`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.streamSourcesValues["movie:tt1"] = listOf(source("alpha"), source("beta"), source("gamma"))
    api.addonStreams["movie:tt1|alpha"] =
      listOf(stream("srcA", playable = false, kind = "torrent", title = "Czech 1 GB", addonName = "Alpha"))
    api.addonStreams["movie:tt1|beta"] =
      listOf(stream("srcB", playable = false, kind = "remote", title = "Czech 8 GB", addonName = "Beta"))
    api.addonStreams["movie:tt1|gamma"] = emptyList()
    val beta = CompletableDeferred<Unit>()
    val gamma = CompletableDeferred<Unit>()
    api.streamsGates["movie:tt1|beta"] = beta
    api.streamsGates["movie:tt1|gamma"] = gamma
    mount(api, movieArgs())
    compose.waitUntil(5_000) { api.streamsCompleted.contains("movie:tt1|alpha") }
    compose.waitForIdle()

    focusFromLeft(TagCatalogToLibrary)
    compose.onNodeWithTag(TagCatalogToLibrary).assertIsFocused()

    // The larger Beta lands while Gamma is still out: it outranks Alpha and cannot be queued, so the
    // button the remote is on disappears.
    beta.complete(Unit)
    compose.waitUntil(5_000) { api.streamsCompleted.contains("movie:tt1|beta") }
    compose.waitForIdle()

    compose.onNodeWithTag(TagCatalogToLibrary).assertDoesNotExist()
    compose.onNodeWithTag(TagCatalogPrimary).assertIsFocused()
    gamma.complete(Unit)
  }

  @Test
  fun `Play names its effective default source before a manual pick`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.streamsValues["movie:tt1"] = listOf(stream("s1", name = "FullHD"))
    mount(api, movieArgs())
    compose.waitForIdle()

    compose.onNodeWithTag(TagCatalogPrimary).assertIsFocused()
    press(Key.DirectionCenter)

    assertEquals(listOf("s1"), played.map { it.sourceId })
    compose.onNodeWithTag(TagCatalogChosenSource).assertTextContains("FullHD", substring = true)
  }

  @Test
  fun `a title with no addon name shows the type alone in the eyebrow`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.streamsValues["movie:tt1"] = listOf(stream("s1", name = "FullHD"))
    mount(api, CatalogDetailArgs(MetaDto(id = "tt1", type = "movie", name = "It"), "", "movie"))
    compose.waitForIdle()

    compose.onNodeWithText("MOVIE").assertExists()
  }

  @Test
  fun `the focused icon action's short name is the one marked under it`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.streamsValues["movie:tt1"] = listOf(stream("s1", name = "FullHD"))
    api.progressValues["movie:tt1"] = ProgressDto(38.6, 120.0)
    mount(api, movieArgs())
    compose.waitForIdle()

    compose.onNodeWithTag(TagActionCaption).assertDoesNotExist()
    focusOn(TagCatalogForget)
    compose.onNodeWithTag(TagActionCaption).assertTextContains("Unwatched")
  }

  // --- The one action row ------------------------------------------------------------------------

  @Test
  fun `the action row draws the shared order`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.streamsValues["movie:tt1"] = listOf(stream("s1", name = "FullHD"))
    api.progressValues["movie:tt1"] = ProgressDto(38.6, 120.0)
    mount(api, movieArgs())
    compose.waitForIdle()

    assertEquals(
      listOf(
        TagCatalogPrimary,
        TagCatalogSources,
        TagCatalogStartOver,
        TagCatalogToLibrary,
        TagCatalogFavourite,
        TagCatalogForget,
        TagCatalogMarkWatched,
      ),
      compose.actionRowOrder(
        TagCatalogPrimary,
        TagCatalogSources,
        TagCatalogStartOver,
        TagCatalogToLibrary,
        TagCatalogFavourite,
        TagCatalogForget,
        TagCatalogMarkWatched,
      ),
    )
  }

  @Test
  fun `a stored position draws the watched bar`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.streamsValues["movie:tt1"] = listOf(stream("s1", name = "FullHD"))
    api.progressValues["movie:tt1"] = ProgressDto(38.6, 120.0)
    mount(api, movieArgs())
    compose.waitForIdle()

    compose.onNodeWithTag(TagCatalogWatched).assertTextContains("32 % watched")
  }

  @Test
  fun `Mark watched stores the movie as finished and Play comes back`() {
    val api = StoringApi()
    api.settingsValue = settings()
    api.streamsValues["movie:tt1"] = listOf(stream("s1", name = "FullHD"))
    api.progressValues["movie:tt1"] = ProgressDto(38.6, 120.0)
    mount(api, movieArgs())
    compose.waitForIdle()
    compose.onNodeWithText("Resume").assertIsDisplayed()
    val watchedReads = api.watchedTitleCalls.size

    focusOn(TagCatalogMarkWatched)
    press(Key.DirectionCenter)
    compose.waitUntil(5_000) { api.watchedTitleCalls.size > watchedReads }
    compose.waitForIdle()

    val saved = api.progressSaves.single()
    assertEquals("movie:tt1", saved.key)
    assertEquals(1.0, saved.position, 0.0)
    assertEquals(1.0, saved.duration, 0.0)
    assertNull(saved.path)
    assertNull(saved.addonKey)
    // The re-read the forget flow makes: the title is finished, so Play, with the full bar.
    compose.onNodeWithText("Play").assertIsDisplayed()
    compose.onNodeWithTag(TagCatalogWatched).assertTextContains("100 % watched")
  }

  @Test
  fun `the catalogue's extras follow the shared actions in order`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.localStreamsResult = listOf(
      StreamDto(
        sourceId = "lib1",
        kind = "library",
        playable = true,
        localPath = "Filmy/Show/S01E01.mkv",
        libraryName = "Filmy",
        behaviorHints = cz.stremiooffline.tv.data.BehaviorHintsDto(filename = "S01E01.mkv"),
      ),
    )
    api.metaValues["series:tt1"] = MetaDto(
      id = "tt1",
      type = "series",
      name = "Show",
      videos = listOf(VideoDto(id = "tt1:1:1", title = "One", season = 1, episode = 1)),
    )
    api.streamsValues["series:tt1:1:1"] = listOf(stream("s1", name = "FullHD"))
    mount(api, CatalogDetailArgs(MetaDto(id = "tt1", type = "series", name = "Show"), "Cinemeta", "series"))
    compose.waitForIdle()

    assertEquals(
      listOf(TagCatalogToLibrary, TagCatalogShowInLibrary),
      compose.actionRowOrder(TagCatalogToLibrary, TagCatalogShowInLibrary),
    )
  }

  @Test
  fun `a series offers its bulk action without requiring an episode choice`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.metaValues["series:tt1"] = MetaDto(
      id = "tt1",
      type = "series",
      name = "Show",
      videos = listOf(
        VideoDto(id = "tt1:1:1", title = "One", season = 1, episode = 1),
        VideoDto(id = "tt1:1:2", title = "Two", season = 1, episode = 2),
      ),
    )
    mount(api, CatalogDetailArgs(MetaDto(id = "tt1", type = "series", name = "Show"), "Cinemeta", "series"))
    compose.waitForIdle()

    // One To library action opens the season and whole-series choices; no separate bulk button.
    compose.onNodeWithTag(TagCatalogToLibrary).performSemanticsAction(SemanticsActions.OnClick)
    compose.onNodeWithTag(TagSeriesDownloadPanel).assertExists()
    compose.onNodeWithText("Whole series").assertDoesNotExist()
  }

  @Test
  fun `a series whose active source is a media-server copy still offers season and series downloads`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.remoteLibrariesValue = listOf(cz.stremiooffline.tv.data.RemoteLibraryDto(id = "rlibA", name = "Serialy", provider = "jellyfin"))
    val remote = StreamDto(
      sourceId = "r1",
      kind = "remote",
      playable = true,
      name = "r1",
      provider = "jellyfin",
      libraryName = "Serialy",
      capabilities = RemoteCapabilitiesDto(downloadToLibrary = true),
      remoteItem = RemoteItemContext(libraryId = "rlibA", itemId = "iA", mediaSourceId = "r1", progressKey = "remote:rlibA:iA"),
    )
    api.remoteMatchValues["rlibA|series|tt1"] = listOf(remote)
    api.remoteMatchValues["rlibA|series|tt1:1:1"] = listOf(remote)
    api.remoteMatchValues["rlibA|series|tt1:1:2"] = listOf(remote)
    api.metaValues["series:tt1"] = MetaDto(
      id = "tt1",
      type = "series",
      name = "Show",
      videos = listOf(
        VideoDto(id = "tt1:1:1", title = "One", season = 1, episode = 1),
        VideoDto(id = "tt1:1:2", title = "Two", season = 1, episode = 2),
      ),
    )
    mount(api, CatalogDetailArgs(MetaDto(id = "tt1", type = "series", name = "Show"), "Cinemeta", "series", preferRemote = true))
    compose.waitUntil(5_000) { api.remoteMatchRequests.any { it.startsWith("rlibA|series|") } }
    compose.waitForIdle()

    compose.onNodeWithTag(TagCatalogToLibrary).performSemanticsAction(SemanticsActions.OnClick)
    compose.onNodeWithTag(TagSeriesDownloadPanel).assertExists()
    compose.onNodeWithTag(TagTitleDownloadPanel).assertDoesNotExist()
  }

  @Test
  fun `a film has no series bulk action`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.streamsValues["movie:tt1"] = listOf(stream("s1", name = "FullHD"))
    mount(api, movieArgs())
    compose.waitForIdle()

    compose.onNodeWithTag(TagCatalogToLibrary).performSemanticsAction(SemanticsActions.OnClick)
    compose.onNodeWithTag(TagSeriesDownloadPanel).assertDoesNotExist()
  }

  @Test
  fun `a movie with stored progress can forget it and falls back to Play`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.streamsValues["movie:tt1"] = listOf(stream("s1", name = "FullHD"))
    api.progressValues["movie:tt1"] = ProgressDto(38.6, 120.0)
    mount(api, movieArgs())
    compose.waitForIdle()

    compose.onNodeWithTag(TagCatalogForget).assertExists()
    val watchedReads = api.watchedTitleCalls.size
    focusFromLeft(TagCatalogForget)
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagCatalogForgetPanel).assertExists()
    press(Key.DirectionDown)
    press(Key.DirectionCenter)
    compose.waitForIdle()

    assertEquals(listOf(listOf("movie:tt1") to true), api.forgetCalls)
    compose.onNodeWithText("Play").assertIsDisplayed()
    compose.onNodeWithTag(TagCatalogStartOver).assertDoesNotExist()
    compose.onNodeWithTag(TagCatalogForget).assertDoesNotExist()
    assertTrue(api.watchedTitleCalls.size > watchedReads)
  }

  @Test
  fun `a Continue card's keys stop offering Forget once they are forgotten`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.streamsValues["movie:tt1"] = listOf(stream("s1", name = "FullHD"))
    api.progressValues["movie:tt1"] = ProgressDto(38.6, 120.0)
    mount(api, movieArgs().copy(forgetKeys = listOf("movie:tt1")))
    compose.waitForIdle()

    focusFromLeft(TagCatalogForget)
    press(Key.DirectionCenter)
    press(Key.DirectionDown)
    press(Key.DirectionCenter)
    compose.waitForIdle()

    compose.onNodeWithTag(TagCatalogForget).assertDoesNotExist()
  }

  @Test
  fun `backing out of Forget returns the remote to its button`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.streamsValues["movie:tt1"] = listOf(stream("s1", name = "FullHD"))
    api.progressValues["movie:tt1"] = ProgressDto(38.6, 120.0)
    mount(api, movieArgs())
    compose.waitForIdle()

    focusFromLeft(TagCatalogForget)
    press(Key.DirectionCenter)
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagCatalogForgetPanel).assertDoesNotExist()
    compose.onNodeWithTag(TagCatalogForget).assertIsFocused()
  }

  @Test
  fun `OK twice on Mark watched stores it once`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.streamsValues["movie:tt1"] = listOf(stream("s1", name = "FullHD"))
    val gate = CompletableDeferred<Unit>()
    api.progressSaveGate = gate
    mount(api, movieArgs())
    compose.waitForIdle()

    focusOn(TagCatalogMarkWatched)
    press(Key.DirectionCenter)
    press(Key.DirectionCenter)
    gate.complete(Unit)
    compose.waitForIdle()
    assertEquals(1, api.progressSaves.size)
  }

  @Test
  fun `a star still on its way neither moves to the next title nor is lost by leaving`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    val gate = CompletableDeferred<Unit>()
    api.watchlistGate = gate
    var answered = 0
    api.watchlistAnswer = { answered++; true }
    val second = mutableStateOf(false)
    val open = mutableStateOf(true)
    compose.setContent {
      if (open.value) CatalogDetailScreen(
        api = api,
        args = if (second.value) movieArgs().copy(meta = MetaDto(id = "tt2", type = "movie", name = "Other")) else movieArgs(),
        imageUrl = { null },
        onPlay = { played += it },
        onBack = {},
      )
    }
    compose.waitForIdle()
    focusOn(TagCatalogFavourite)
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagCatalogFavourite).assertTextContains("★")

    compose.runOnIdle { second.value = true }
    compose.waitForIdle()
    gate.complete(Unit)
    compose.waitForIdle()
    assertEquals(1, answered)
    compose.onNodeWithTag(TagCatalogFavourite).assertTextContains("☆")

    val leaving = CompletableDeferred<Unit>()
    api.watchlistGate = leaving
    focusOn(TagCatalogFavourite)
    press(Key.DirectionCenter)
    compose.runOnIdle { open.value = false }
    compose.waitForIdle()
    leaving.complete(Unit)
    compose.waitUntil(5_000) { answered == 2 }
  }

  @Test
  fun `a series with stored progress forgets the show's episode key`() {
    val api = seriesApi()
    api.metaValues["series:tt1"] = seriesMeta(v1(), v2())
    api.streamsValues["series:tt1:1:1"] = listOf(stream("s1", name = "FullHD"))
    api.progressEntries = listOf(
      ProgressEntryDto(
        key = "series:tt1:1:1",
        position = 300.0,
        duration = 600.0,
        title = "Show · One",
        series = ProgressEntryDto.Series("tt1", "Show", 1, 1),
      ),
    )
    mount(api, seriesArgs())
    compose.waitForIdle()

    compose.onNodeWithTag(TagCatalogForget).assertExists()
    focusFromLeft(TagCatalogForget)
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagCatalogForgetPanel).assertExists()
    press(Key.DirectionDown)
    press(Key.DirectionCenter)
    compose.waitForIdle()

    assertEquals(listOf(listOf("series:tt1:1:1") to true), api.forgetCalls)
    compose.onNodeWithText("Play").assertIsDisplayed()
  }

  @Test
  fun `DOWN from a film's action row focuses the first portrait and UP returns`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.titleExtrasValue = TitleExtrasDto(
      people = listOf(TitlePersonDto(name = "Tom Hanks", role = "cast", character = "Woody")),
      related = listOf(RelatedTitleDto(type = "movie", id = "tt2", name = "Toy Story 2")),
    )
    mount(api, movieArgs())
    compose.waitUntil(5_000) { api.titleExtrasRequests.isNotEmpty() }
    compose.waitForIdle()

    compose.onNodeWithTag(TagCatalogPrimary).assertIsFocused()
    press(Key.DirectionDown)
    compose.onNodeWithTag(titlePersonTag("Tom Hanks")).assertIsFocused()
    compose.onNodeWithTag(titlePersonTag("Tom Hanks")).assertIsDisplayed()

    press(Key.DirectionUp)
    compose.onNodeWithTag(TagCatalogPrimary).assertIsFocused()
  }

  @Test
  fun `OK on a person passes the TMDB identity through`() {
    var opened: TitlePersonDto? = null
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.titleExtrasValue = TitleExtrasDto(
      people = listOf(TitlePersonDto(id = 31, name = "Tom Hanks", role = "cast", character = "Woody")),
    )
    mount(api, movieArgs(), onSearchPerson = { opened = it })
    compose.waitUntil(5_000) { api.titleExtrasRequests.isNotEmpty() }
    compose.waitForIdle()

    compose.onNodeWithTag(titlePersonTag("Tom Hanks"))
      .performSemanticsAction(SemanticsActions.RequestFocus)
    compose.onRoot().performKeyInput { pressKey(Key.DirectionCenter) }
    compose.waitForIdle()

    assertEquals(31L, opened?.id)
    assertEquals("Tom Hanks", opened?.name)
  }

  @Test
  fun `DOWN from a series episode row focuses the cast strip`() {
    val api = seriesApi()
    api.metaValues["series:tt1"] = seriesMeta(v1(), v2())
    api.titleExtrasValue = TitleExtrasDto(
      people = listOf(TitlePersonDto(name = "Jane Doe", role = "cast", character = "Jo")),
    )
    mount(api, seriesArgs())
    compose.waitUntil(5_000) { api.titleExtrasRequests.isNotEmpty() }
    compose.waitForIdle()

    compose.onNodeWithTag(TagCatalogPrimary).assertIsFocused()
    press(Key.DirectionDown) // the season chips first, then the episodes
    press(Key.DirectionDown)
    compose.onNodeWithTag(episodeCardTag(v1())).assertIsFocused()
    press(Key.DirectionDown)
    compose.onNodeWithTag(titlePersonTag("Jane Doe")).assertIsFocused()
    compose.onNodeWithTag(titlePersonTag("Jane Doe")).assertIsDisplayed()
  }

  @Test
  fun `focusRelatedId restores the card after the extras load`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.titleExtrasValue = TitleExtrasDto(
      related = listOf(
        RelatedTitleDto(type = "movie", id = "tt2", name = "One"),
        RelatedTitleDto(type = "movie", id = "tt3", name = "Two"),
      ),
    )
    mount(api, movieArgs().copy(focusRelatedId = "tt3"))
    compose.waitUntil(5_000) { api.titleExtrasRequests.isNotEmpty() }
    compose.waitForIdle()

    compose.onNodeWithTag(relatedTitleTag("tt3")).assertIsFocused()
  }

  @Test
  fun `the extras request carries the interface language`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.settingsValue = api.settingsValue.copy(uiLanguage = "cs")
    mount(api, movieArgs())
    compose.waitUntil(5_000) { api.titleExtrasRequests.isNotEmpty() }

    assertEquals(Triple("movie", "tt1", "cs"), api.titleExtrasRequests.single())
  }

  @Test
  fun `catalogue ratings are visible and IMDb falls back to the meta rating`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.metaValues["movie:tt1"] = MetaDto(
      id = "tt1",
      type = "movie",
      name = "It",
      releaseInfo = "2017",
      imdbRating = JsonPrimitive("8.2"),
    )
    api.titleExtrasValue = TitleExtrasDto(
      ratings = TitleRatingsDto(tmdb = 8.7, tmdbVotes = 31_720),
    )
    mount(api, movieArgs())
    compose.waitUntil(5_000) { api.titleExtrasRequests.isNotEmpty() }
    compose.waitForIdle()

    compose.onNodeWithTag(TagTitleExtrasImdb).assertExists()
    compose.onNodeWithTag(TagTitleExtrasTmdb).assertExists()
    compose.onNodeWithText("8.2").assertExists()
    compose.onNodeWithText("2017").assertExists()
  }

  @Test
  fun `DOWN walks the whole detail and UP returns it to the hero`() {
    resolveTrailer()
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.streamsValues["movie:tt1"] = listOf(stream("s1", name = "FullHD"))
    api.titleExtrasValue = TitleExtrasDto(
      people = listOf(TitlePersonDto(name = "Tom Hanks", role = "cast", character = "Woody")),
      videos = listOf(TitleVideoDto(key = "trailer", name = "Trailer", kind = "trailer")),
      related = listOf(RelatedTitleDto(type = "movie", id = "tt2", name = "Toy Story 2")),
    )
    mount(api, movieArgs())
    compose.waitUntil(5_000) { api.titleExtrasRequests.isNotEmpty() }
    compose.waitForIdle()

    press(Key.DirectionDown)
    compose.onNodeWithTag(titlePersonTag("Tom Hanks")).assertIsFocused()
    press(Key.DirectionDown)
    compose.onNodeWithTag(videoCardTag("trailer")).assertIsFocused()
    press(Key.DirectionDown)
    compose.onNodeWithTag(relatedTitleTag("tt2")).assertIsFocused()

    val root = compose.onRoot().getBoundsInRoot()
    assertTrue(compose.onNodeWithText("It").getUnclippedBoundsInRoot().top < root.top)

    repeat(3) { press(Key.DirectionUp) }
    compose.onNodeWithTag(TagCatalogPrimary).assertIsFocused()
    compose.onNodeWithText("It").assertIsDisplayed()
    val title = compose.onNodeWithText("It").getUnclippedBoundsInRoot()
    assertTrue(title.top >= root.top && title.bottom <= root.bottom)
  }
}
