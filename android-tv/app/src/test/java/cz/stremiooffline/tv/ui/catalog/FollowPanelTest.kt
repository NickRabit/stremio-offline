@file:OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)

package cz.stremiooffline.tv.ui.catalog

import androidx.activity.ComponentActivity
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.assertContentDescriptionEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.isFocused
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.pressKey
import cz.stremiooffline.tv.data.ApiError
import cz.stremiooffline.tv.data.ApiFailure
import cz.stremiooffline.tv.data.FollowAutoDownloadDto
import cz.stremiooffline.tv.data.FollowDownloadsDto
import cz.stremiooffline.tv.data.FollowDto
import cz.stremiooffline.tv.data.FollowEpisodeViewDto
import cz.stremiooffline.tv.data.FollowSelectionDto
import cz.stremiooffline.tv.data.FollowSourceProfileDto
import cz.stremiooffline.tv.data.FollowTargetSettingsDto
import cz.stremiooffline.tv.data.LibraryDto
import cz.stremiooffline.tv.data.MetaDto
import cz.stremiooffline.tv.data.SettingsResponse
import cz.stremiooffline.tv.data.SourceProfileAudioDto
import cz.stremiooffline.tv.data.SourceProfileConstraintsDto
import cz.stremiooffline.tv.data.SourceProfileCriterionDto
import cz.stremiooffline.tv.data.SourceProfileDto
import cz.stremiooffline.tv.data.SourceProfileLanguageRefDto
import cz.stremiooffline.tv.data.SourceProfilePolicyDto
import cz.stremiooffline.tv.data.StreamDto
import cz.stremiooffline.tv.data.VideoDto
import cz.stremiooffline.tv.ui.FakeTvApi
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class FollowPanelTest {

  @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

  private fun profile(
    id: String,
    nameKey: String? = null,
    revision: Int = 1,
    template: String? = "rules",
    waits: Boolean = false,
  ) = SourceProfileDto(
    id = id,
    nameKey = nameKey,
    revision = revision,
    template = template,
    operations = listOf("downloadToLibrary"),
    policy = SourceProfilePolicyDto(
      constraints = SourceProfileConstraintsDto(
        audio = SourceProfileAudioDto(
          mode = if (waits) "preferred" else "any",
          preferred = SourceProfileLanguageRefDto(code = "en"),
        ),
      ),
      criteria = if (waits) listOf(SourceProfileCriterionDto("audioTier")) else emptyList(),
    ),
  )

  private fun api(follow: FollowDto? = null): FakeTvApi {
    val api = FakeTvApi()
    api.settingsValue = SettingsResponse(
      uiLanguage = "en",
      audioLanguage = "en",
      streamSort = "recommended",
      realDebridConfigured = true,
    )
    api.librariesValue = listOf(
      LibraryDto(id = "movies", name = "Movies", type = "movie", writable = true),
      LibraryDto(id = "shows", name = "TV shows", type = "series", writable = true, defaultSeries = true),
      LibraryDto(id = "mixed", name = "Everything", type = "mixed", writable = true),
    )
    api.sourceProfilesValue = listOf(
      profile("balanced", "rules.preset.balanced"),
      profile("my-language", "rules.preset.myLanguage", revision = 4, waits = true),
    )
    api.followByMetaValue = follow
    api.followAnswer = { request ->
      FollowDto(id = "f1", type = request.type, metaId = request.id, name = request.name, enabled = true)
    }
    api.updateFollowAnswer = { id, _ ->
      api.followByMetaValue?.copy(id = id) ?: FollowDto(id = id, type = "series", metaId = "tt1", name = "Show")
    }
    api.streamsValues["series:tt1:1:2"] = listOf(
      StreamDto(sourceId = "src", kind = "remote", playable = true, name = "FullHD"),
    )
    return api
  }

  private val videos = listOf(
    VideoDto(id = "tt1:1:1", season = 1, episode = 1, title = "One", released = "2020-01-01"),
    VideoDto(id = "tt1:1:2", season = 1, episode = 2, title = "Two", released = "2020-01-08"),
  )

  private fun mount(api: FakeTvApi, child: Boolean = false) {
    compose.setContent {
      CatalogDetailScreen(
        api = api,
        args = CatalogDetailArgs(
          MetaDto(id = "tt1", type = "series", name = "Show", poster = "poster.jpg", videos = videos),
          "Cinemeta",
          "series",
        ),
        child = child,
        imageUrl = { null },
        onPlay = {},
        onBack = {},
      )
    }
    compose.waitUntil(5_000) { api.followByMetaRequests.isNotEmpty() }
    compose.waitForIdle()
  }

  private fun press(key: Key) {
    compose.onRoot().performKeyInput { pressKey(key) }
    compose.waitForIdle()
  }

  private fun back() {
    compose.runOnUiThread { compose.activity.onBackPressedDispatcher.onBackPressed() }
    compose.waitForIdle()
  }

  private fun focused(tag: String): Boolean =
    compose.onAllNodes(isFocused()).fetchSemanticsNodes()
      .any { it.config.getOrElse(SemanticsProperties.TestTag) { "" } == tag }

  private fun focusRight(tag: String) {
    repeat(10) {
      if (focused(tag)) return
      press(Key.DirectionRight)
    }
    compose.onNodeWithTag(tag).assertIsFocused()
  }

  private fun focusDown(tag: String, limit: Int = 20) {
    repeat(limit) {
      if (focused(tag)) return
      press(Key.DirectionDown)
    }
    compose.onNodeWithTag(tag).assertIsFocused()
  }

  private fun focusUp(tag: String, limit: Int = 20) {
    repeat(limit) {
      if (focused(tag)) return
      press(Key.DirectionUp)
    }
    compose.onNodeWithTag(tag).assertIsFocused()
  }

  private fun openPanel(initialFollow: FollowDto? = null) {
    focusRight(TagCatalogFollow)
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagFollowPanel).assertExists()
    if (initialFollow == null) {
      compose.onNodeWithTag(TagFollowNotify).assertIsFocused()
    } else {
      compose.waitUntil(5_000) {
        compose.onAllNodes(androidx.compose.ui.test.hasTestTag(TagFollowAutoEdit))
          .fetchSemanticsNodes()
          .isNotEmpty() ||
          compose.onAllNodes(androidx.compose.ui.test.hasTestTag(TagFollowAutoEnable))
            .fetchSemanticsNodes()
            .isNotEmpty()
      }
    }
  }

  private fun openSetup() {
    focusDown(TagFollowDownload)
    press(Key.DirectionCenter)
    compose.waitUntil(5_000) {
      compose.onAllNodes(androidx.compose.ui.test.hasTestTag(seriesRuleTag("my-language")))
        .fetchSemanticsNodes()
        .isNotEmpty()
    }
    compose.onNodeWithTag(TagFollowStart).assertIsFocused()
  }

  private fun submit() {
    focusDown(TagFollowSubmit)
    press(Key.DirectionCenter)
    compose.waitForIdle()
  }

  @Test
  fun `not followed notify posts once closes the panel and returns focus to the bell`() {
    val api = api()
    mount(api)
    openPanel()

    compose.onNodeWithTag(TagFollowNotify).assertTextContains("Only tell me about new episodes", substring = true)
    press(Key.DirectionCenter)
    compose.waitUntil(5_000) { api.followRequests.size == 1 }
    compose.waitForIdle()

    val request = api.followRequests.single()
    assertEquals("series", request.type)
    assertEquals("tt1", request.id)
    assertEquals("Show", request.name)
    assertEquals("poster.jpg", request.poster)
    assertTrue(api.updateFollowRequests.isEmpty())
    compose.onNodeWithTag(TagFollowPanel).assertDoesNotExist()
    compose.onNodeWithTag(TagCatalogFollow).assertIsFocused()
    compose.onNodeWithTag(TagCatalogFollow).assertContentDescriptionEquals("Following")
    compose.onNodeWithTag(TagCatalogMessage).assertTextContains("You are following this series", substring = true)
  }

  @Test
  fun `download setup defaults to my language and the default series library`() {
    val api = api()
    mount(api)
    openPanel()
    openSetup()

    compose.onNodeWithTag(seriesRuleTag("my-language")).assertIsSelected()
    compose.onNodeWithTag(TagFollowLibrary).assertTextContains("TV shows", substring = true)
    submit()

    assertEquals(1, api.followRequests.size)
    val expectedAuto = buildJsonObject {
      put("startMode", "new")
      put(
        "selection",
        buildJsonObject {
          put("profile", buildJsonObject { put("profileId", "my-language"); put("revision", 4) })
        },
      )
      put("target", buildJsonObject { put("libraryId", "shows") })
      put("graceDays", 2)
    }
    assertEquals(buildJsonObject { put("autoDownload", expectedAuto) }, api.updateFollowRequests.single().second)
  }

  @Test
  fun `a rule without audio tier has no wait row and sends zero grace days`() {
    val api = api()
    api.sourceProfilesValue = listOf(
      profile("balanced", "rules.preset.balanced"),
      profile("my-language", "rules.preset.myLanguage", revision = 4, waits = false),
    )
    mount(api)
    openPanel()
    openSetup()

    compose.onNodeWithTag(TagFollowWait).assertDoesNotExist()
    submit()

    val patch = api.updateFollowRequests.single().second
    assertEquals(JsonPrimitive(0), patch["autoDownload"]!!.let { auto ->
      (auto as JsonObject)["graceDays"]
    })
  }

  @Test
  fun `start from the selected episode sends its season and episode`() {
    val api = api()
    api.progressEntries = listOf(
      cz.stremiooffline.tv.data.ProgressEntryDto(
        key = "series:tt1",
        position = 60.0,
        duration = 100.0,
        title = "Show",
        series = cz.stremiooffline.tv.data.ProgressEntryDto.Series(
          id = "tt1",
          name = "Show",
          season = 1,
          episode = 2,
        ),
      ),
    )
    mount(api)
    openPanel()
    openSetup()

    press(Key.DirectionCenter)
    focusDown(TagFollowStartFrom)
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagFollowStart).assertTextContains("From S01E02", substring = true)
    submit()

    val expected = buildJsonObject {
      put(
        "autoDownload",
        buildJsonObject {
          put("startMode", "from")
          put("startSeason", 1)
          put("startEpisode", 2)
          put("graceDays", 2)
          put(
            "selection",
            buildJsonObject {
              put("profile", buildJsonObject { put("profileId", "my-language"); put("revision", 4) })
            },
          )
          put("target", buildJsonObject { put("libraryId", "shows") })
        },
      )
    }
    assertEquals(expected, api.updateFollowRequests.single().second)
  }

  @Test
  fun `start ahead five sends the count and updates the start row`() {
    val api = api()
    mount(api)
    openPanel()
    openSetup()

    press(Key.DirectionCenter)
    focusDown(TagFollowStartAhead)
    press(Key.DirectionCenter)
    focusDown(followAheadTag(5))
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagFollowStartAhead).assertIsFocused()
    back()
    compose.onNodeWithTag(TagFollowStart).assertTextContains("5 episodes ahead", substring = true)
    submit()

    val expected = buildJsonObject {
      put(
        "autoDownload",
        buildJsonObject {
          put("startMode", "ahead")
          put("aheadCount", 5)
          put("graceDays", 2)
          put(
            "selection",
            buildJsonObject {
              put("profile", buildJsonObject { put("profileId", "my-language"); put("revision", 4) })
            },
          )
          put("target", buildJsonObject { put("libraryId", "shows") })
        },
      )
    }
    assertEquals(expected, api.updateFollowRequests.single().second)
  }

  @Test
  fun `a followed auto download shows status edits disables pauses and unfollows`() {
    val follow = FollowDto(
      id = "f1",
      type = "series",
      metaId = "tt1",
      name = "Show",
      enabled = true,
      nextEpisode = FollowEpisodeViewDto(1, 3, "2020-02-01T00:00:00Z"),
      downloads = FollowDownloadsDto(queued = 1, waiting = 2, completed = 3),
      autoDownload = FollowAutoDownloadDto(
        startMode = "ahead",
        aheadCount = 4,
        graceDays = 2,
        selection = FollowSelectionDto(FollowTargetSettingsDto("shows")),
        sourceProfile = FollowSourceProfileDto("my-language", 4),
      ),
    )
    val api = api(follow)
    api.updateFollowAnswer = { id, patchValue ->
      val current = api.followByMetaValue!!
      val auto = patchValue["autoDownload"]
      val enabled = (patchValue["enabled"] as? JsonPrimitive)?.boolean
      current.copy(
        id = id,
        autoDownload = if (auto == JsonNull) null else current.autoDownload,
        enabled = enabled ?: current.enabled,
      ).also { api.followByMetaValue = it }
    }
    mount(api)
    openPanel(follow)

    compose.onNodeWithTag(TagFollowSummary)
      .assertTextContains("4 episodes ahead of viewing", substring = true)
    compose.onNodeWithTag(TagFollowSummary).assertTextContains("TV shows", substring = true)
    compose.onNodeWithTag(TagFollowSummary).assertTextContains("waits 2 days", substring = true)
    compose.onNodeWithTag(TagFollowAutoEdit).assertIsFocused()

    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagFollowStart).assertTextContains("4 episodes ahead", substring = true)
    compose.onNodeWithTag(seriesRuleTag("my-language")).assertIsSelected()
    compose.onNodeWithTag(TagFollowLibrary).assertTextContains("TV shows", substring = true)
    back()
    compose.onNodeWithTag(TagFollowAutoEdit).assertIsFocused()

    focusDown(TagFollowAutoDisable)
    press(Key.DirectionCenter)
    compose.waitUntil(5_000) { api.updateFollowRequests.isNotEmpty() }
    assertEquals(JsonNull, api.updateFollowRequests[0].second["autoDownload"])
    compose.onNodeWithTag(TagFollowSummary).assertDoesNotExist()
    compose.onNodeWithTag(TagFollowAutoEnable).assertExists()
    compose.onNodeWithTag(TagFollowAutoEnable).assertIsFocused()
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagFollowStart).assertIsFocused()
    back()
    compose.onNodeWithTag(TagFollowAutoEnable).assertIsFocused()

    focusDown(TagFollowPaused)
    press(Key.DirectionCenter)
    compose.waitUntil(5_000) { api.updateFollowRequests.size == 2 }
    assertEquals(
      buildJsonObject { put("enabled", false) },
      api.updateFollowRequests[1].second,
    )

    focusDown(TagFollowUnfollow)
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagFollowConfirmText).assertIsDisplayed()
    back()
    compose.onNodeWithTag(TagFollowUnfollow).assertIsFocused()
    press(Key.DirectionCenter)
    focusDown(TagFollowConfirmUnfollow)
    press(Key.DirectionCenter)
    compose.waitUntil(5_000) { api.unfollowRequests.size == 1 }
    compose.onNodeWithTag(TagFollowPanel).assertDoesNotExist()
    compose.onNodeWithTag(TagCatalogFollow).assertIsFocused()
    compose.onNodeWithTag(TagCatalogFollow).assertContentDescriptionEquals("Follow")
  }

  @Test
  fun `status reads the follow again names the wait language and shows pause off while following`() {
    val follow = FollowDto(
      id = "f1",
      type = "series",
      metaId = "tt1",
      name = "Show",
      enabled = true,
      autoDownload = FollowAutoDownloadDto(
        startMode = "new",
        graceDays = 2,
        selection = FollowSelectionDto(FollowTargetSettingsDto("shows"), audioLanguage = "cs"),
        sourceProfile = FollowSourceProfileDto("balanced", 1),
      ),
    )
    val api = api(follow)
    mount(api)
    // The episodes the server queued after the detail read the follow.
    api.followByMetaValue = follow.copy(downloads = FollowDownloadsDto(queued = 5))
    openPanel(follow)

    compose.waitUntil(5_000) { compose.onAllNodesWithText("5 queued").fetchSemanticsNodes().isNotEmpty() }
    compose.onNodeWithTag(TagFollowSummary).assertTextContains("waits 2 days for Czech", substring = true)
    compose.onNodeWithTag(TagFollowPaused).assertTextContains("Off", substring = true)
  }

  @Test
  fun `an edit keeps the pinned folder and layout and a zero audio wait`() {
    val follow = FollowDto(
      id = "f1",
      type = "series",
      metaId = "tt1",
      name = "Show",
      enabled = true,
      autoDownload = FollowAutoDownloadDto(
        startMode = "new",
        selection = FollowSelectionDto(FollowTargetSettingsDto("shows", subfolder = "Kids", layout = "flat")),
        sourceProfile = FollowSourceProfileDto("my-language", 4),
      ),
    )
    val api = api(follow)
    mount(api)
    openPanel(follow)
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagFollowWait).assertTextContains("Don't wait", substring = true)
    submit()
    compose.waitUntil(5_000) { api.updateFollowRequests.isNotEmpty() }
    val auto = api.updateFollowRequests.single().second["autoDownload"] as JsonObject
    assertEquals(JsonPrimitive(0), auto["graceDays"])
    assertEquals(
      buildJsonObject {
        put("libraryId", "shows")
        put("subfolder", "Kids")
        put("layout", "flat")
      },
      auto["target"],
    )
  }

  @Test
  fun `a saved follow asks the server for the preview`() {
    val follow = FollowDto(
      id = "f1",
      type = "series",
      metaId = "tt1",
      name = "Show",
      enabled = true,
    )
    val api = api(follow)
    api.followPreviewAnswer = { _, mode, _, _, _ -> if (mode == "new") 0 else 7 }
    mount(api)
    openPanel(follow)
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagFollowStart).assertIsFocused()
    press(Key.DirectionCenter)
    focusDown(TagFollowStartAhead)
    press(Key.DirectionCenter)
    focusDown(followAheadTag(2))
    press(Key.DirectionCenter)
    back()
    compose.waitUntil(5_000) { api.followPreviewRequests.any { it[1] == "ahead" } }
    assertEquals(listOf<Any?>("f1", "ahead", null, null, 2), api.followPreviewRequests.last { it[1] == "ahead" })
    compose.waitUntil(5_000) {
      compose.onAllNodesWithText("7", substring = true).fetchSemanticsNodes().isNotEmpty()
    }
    compose.onNodeWithTag(TagFollowPreview).assertTextContains("7", substring = true)
  }

  @Test
  fun `a change to a follow already removed elsewhere opens the follow choices`() {
    val follow = FollowDto(id = "f1", type = "series", metaId = "tt1", name = "Show", enabled = true)
    val api = api(follow)
    api.updateFollowFailure = ApiError(ApiFailure.NotFound, serverMessage = "Follow not found", status = 404)
    mount(api)
    openPanel(follow)
    focusDown(TagFollowPaused)
    press(Key.DirectionCenter)
    compose.waitUntil(5_000) {
      compose.onAllNodes(androidx.compose.ui.test.hasTestTag(TagFollowNotify)).fetchSemanticsNodes().isNotEmpty()
    }
    compose.onNodeWithTag(TagFollowError).assertDoesNotExist()
    compose.onNodeWithTag(TagCatalogFollow).assertContentDescriptionEquals("Follow")
  }

  @Test
  fun `a follow removed on another device opens the follow choices`() {
    val follow = FollowDto(id = "f1", type = "series", metaId = "tt1", name = "Show", enabled = true)
    val api = api(follow)
    mount(api)
    compose.waitUntil(5_000) { api.followByMetaRequests.isNotEmpty() }
    compose.waitForIdle()
    api.followByMetaValue = null
    focusRight(TagCatalogFollow)
    press(Key.DirectionCenter)
    compose.waitUntil(5_000) {
      compose.onAllNodes(androidx.compose.ui.test.hasTestTag(TagFollowNotify)).fetchSemanticsNodes().isNotEmpty()
    }
    compose.onNodeWithTag(TagFollowUnfollow).assertDoesNotExist()
    assertEquals(2, api.followByMetaRequests.size)
  }

  @Test
  fun `back returns from each sub screen and closes the root to the bell`() {
    val api = api()
    mount(api)
    openPanel()
    openSetup()

    press(Key.DirectionCenter)
    back()
    compose.onNodeWithTag(TagFollowStart).assertIsFocused()

    press(Key.DirectionCenter)
    focusDown(TagFollowStartAhead)
    press(Key.DirectionCenter)
    back()
    compose.onNodeWithTag(TagFollowStartAhead).assertIsFocused()
    back()
    compose.onNodeWithTag(TagFollowStart).assertIsFocused()

    focusDown(TagFollowLibrary)
    press(Key.DirectionCenter)
    back()
    compose.onNodeWithTag(TagFollowLibrary).assertIsFocused()

    focusUp(TagFollowWait)
    press(Key.DirectionCenter)
    back()
    compose.onNodeWithTag(TagFollowWait).assertIsFocused()

    back()
    compose.onNodeWithTag(TagFollowDownload).assertIsFocused()
    back()
    compose.onNodeWithTag(TagFollowPanel).assertDoesNotExist()
    compose.onNodeWithTag(TagCatalogFollow).assertIsFocused()
  }

  @Test
  fun `post success and patch failure keeps the follow and shows status with the error`() {
    val api = api()
    api.updateFollowFailure = ApiError(ApiFailure.Generic, serverMessage = "Patch rejected")
    mount(api)
    openPanel()
    openSetup()
    submit()

    compose.waitUntil(5_000) { api.updateFollowRequests.size == 1 }
    compose.waitForIdle()
    compose.onNodeWithText("Patch rejected").assertIsDisplayed()
    compose.onNodeWithTag(TagFollowError).assertTextContains("Patch rejected")
    compose.onNodeWithTag(TagFollowSummary).assertDoesNotExist()
    compose.onNodeWithTag(TagFollowAutoEnable).assertExists()
    compose.onNodeWithTag(TagCatalogFollow).assertContentDescriptionEquals("Following")
  }

  @Test
  fun `preview count follows new ahead and from`() {
    val now = 1_600_000_000_000L
    val episodes = listOf(
      VideoDto(id = "a", season = 2, episode = 1, released = "2020-09-01T00:00:00Z"),
      VideoDto(id = "b", season = 1, episode = 2, released = "2020-09-10T00:00:00Z"),
      VideoDto(id = "c", season = 1, episode = 1, released = "not a date"),
      VideoDto(id = "d", season = 1, episode = 3, released = "2020-09-30T00:00:00Z"),
    )

    assertEquals(0, followPreviewCount(episodes, FollowStart.New, now))
    assertEquals(2, followPreviewCount(episodes, FollowStart.Ahead(4), now))
    assertEquals(2, followPreviewCount(episodes, FollowStart.From(1, 2), now))
  }

  @Test
  fun `an ahead preview starts where the viewer is`() {
    val now = java.time.Instant.parse("2021-01-01T00:00:00Z").toEpochMilli()
    val episodes = listOf(
      VideoDto(id = "a", season = 1, episode = 1, released = "2020-01-01"),
      VideoDto(id = "b", season = 1, episode = 2, released = "2020-01-08"),
      VideoDto(id = "c", season = 1, episode = 3, released = "2022-01-15"),
    )
    assertEquals(2, followPreviewCount(episodes, FollowStart.Ahead(2), now))
    assertEquals(1, followPreviewCount(episodes, FollowStart.Ahead(2), now, FollowStart.From(1, 2)))
    assertEquals(0, followPreviewCount(episodes, FollowStart.Ahead(2), now, FollowStart.From(1, 3)))
  }

  @Test
  fun `audio wait follows template mode and criterion`() {
    assertFalse(ruleWaitsForAudio(profile("strict", waits = false).copy(
      policy = SourceProfilePolicyDto(
        constraints = SourceProfileConstraintsDto(SourceProfileAudioDto("strict")),
        criteria = listOf(SourceProfileCriterionDto("audioTier")),
      ),
    )))
    assertTrue(ruleWaitsForAudio(profile("prefer", waits = true)))
    assertFalse(ruleWaitsForAudio(profile("other", template = "other", waits = true)))
  }

  @Test
  fun `auto download patch is exact for every start mode`() {
    val rule = profile("rule", revision = 9, waits = true)

    assertEquals(
      buildJsonObject {
        put(
          "autoDownload",
          buildJsonObject {
            put("startMode", "new")
            put("graceDays", 2)
            put(
              "selection",
              buildJsonObject {
                put("profile", buildJsonObject { put("profileId", "rule"); put("revision", 9) })
              },
            )
          },
        )
      },
      autoDownloadPatch(FollowStart.New, rule, 2, null),
    )
    assertEquals(
      buildJsonObject {
        put(
          "autoDownload",
          buildJsonObject {
            put("startMode", "from")
            put("startSeason", 2)
            put("startEpisode", 3)
            put("graceDays", 7)
            put(
              "selection",
              buildJsonObject {
                put("profile", buildJsonObject { put("profileId", "rule"); put("revision", 9) })
              },
            )
            put("target", buildJsonObject { put("libraryId", "shows") })
          },
        )
      },
      autoDownloadPatch(FollowStart.From(2, 3), rule, 7, "shows"),
    )
    assertEquals(
      buildJsonObject {
        put(
          "autoDownload",
          buildJsonObject {
            put("startMode", "ahead")
            put("aheadCount", 5)
            put("graceDays", 0)
            put(
              "selection",
              buildJsonObject {
                put("profile", buildJsonObject { put("profileId", "rule"); put("revision", 9) })
              },
            )
            put("target", buildJsonObject { put("libraryId", "shows") })
          },
        )
      },
      autoDownloadPatch(FollowStart.Ahead(5), rule.copy(template = "other"), 5, "shows"),
    )
  }
}
