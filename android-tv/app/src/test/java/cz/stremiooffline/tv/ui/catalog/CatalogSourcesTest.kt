@file:OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)

package cz.stremiooffline.tv.ui.catalog

import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.requestFocus
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isFocused
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.pressKey
import cz.stremiooffline.tv.data.MetaDto
import cz.stremiooffline.tv.data.NetworkPlace
import cz.stremiooffline.tv.data.SettingsResponse
import cz.stremiooffline.tv.data.SourceRuleVerdictDto
import cz.stremiooffline.tv.data.StreamDto
import cz.stremiooffline.tv.data.StreamSourceDto
import cz.stremiooffline.tv.ui.FakeTvApi
import cz.stremiooffline.tv.ui.detail.PlayTarget
import kotlinx.coroutines.CompletableDeferred
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.After
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** How the sources of one title arrive: addon by addon, in parallel, merged as they land. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class CatalogSourcesTest {

  @get:Rule val compose = createComposeRule()

  private val played = mutableListOf<PlayTarget>()

  @Before
  fun resetNetwork() {
    NetworkPlace.resetForTests()
  }

  @After
  fun cleanUpNetwork() {
    NetworkPlace.resetForTests()
  }

  private fun settings() = SettingsResponse(uiLanguage = "en", audioLanguage = "en", streamSort = "recommended", realDebridConfigured = true)

  private fun source(key: String) = StreamSourceDto(key, key.replaceFirstChar { it.uppercase() })

  private fun stream(sourceId: String, title: String, addonName: String) =
    StreamDto(sourceId = sourceId, kind = "remote", playable = true, title = title, addonName = addonName)

  private fun mount(api: FakeTvApi) {
    compose.setContent {
      CatalogDetailScreen(
        api = api,
        args = CatalogDetailArgs(MetaDto(id = "tt1", type = "movie", name = "It", description = "A film"), "Cinemeta", "movie"),
        imageUrl = { null },
        onPlay = { played += it },
        onBack = {},
      )
    }
  }

  private fun press(key: Key) {
    compose.onRoot().performKeyInput { pressKey(key) }
    compose.waitForIdle()
  }

  private fun focused(tag: String): Boolean =
    compose.onAllNodes(isFocused()).fetchSemanticsNodes()
      .any { it.config.getOrElse(SemanticsProperties.TestTag) { "" } == tag }

  private fun focusSources() {
    repeat(6) {
      if (focused(TagCatalogSources)) return
      press(Key.DirectionRight)
    }
    compose.onNodeWithTag(TagCatalogSources).assertIsFocused()
  }

  private fun twoAddons(api: FakeTvApi): CompletableDeferred<Unit> {
    api.settingsValue = settings()
    api.streamSourcesValues["movie:tt1"] = listOf(source("alpha"), source("beta"))
    api.addonStreams["movie:tt1|alpha"] = listOf(stream("srcA", "Czech 1 GB", "Alpha"))
    api.addonStreams["movie:tt1|beta"] = listOf(stream("srcB", "Czech 8 GB", "Beta"))
    val beta = CompletableDeferred<Unit>()
    api.streamsGates["movie:tt1|beta"] = beta
    return beta
  }

  @Test
  fun `the first addon is shown and playable before the slow one answers`() {
    val api = FakeTvApi()
    val beta = twoAddons(api)
    mount(api)
    compose.waitUntil(5_000) { api.streamsCompleted.contains("movie:tt1|alpha") }
    compose.waitForIdle()

    compose.onNodeWithTag(TagCatalogSources).assertTextContains("Sources · 1")
    // The slow addon has not answered, so it cannot have been merged yet.
    assertTrue(api.streamsCompleted.none { it == "movie:tt1|beta" })
    press(Key.DirectionCenter)
    assertEquals(listOf("srcA"), played.map { it.sourceId })

    beta.complete(Unit)
    compose.waitUntil(5_000) { api.streamsCompleted.contains("movie:tt1|beta") }
    compose.waitForIdle()
    compose.onNodeWithTag(TagCatalogSources).assertTextContains("Sources · 2")
  }

  // The player's own Sources panel is fed by the detail while the addons are still answering.
  @Test
  fun `the detail hands the caller the merged list and the loading flag`() {
    val api = FakeTvApi()
    val beta = twoAddons(api)
    val reported = mutableListOf<OfferedSources>()
    compose.setContent {
      CatalogDetailScreen(
        api = api,
        args = CatalogDetailArgs(MetaDto(id = "tt1", type = "movie", name = "It"), "Cinemeta", "movie"),
        imageUrl = { null },
        onPlay = {},
        onBack = {},
        onSources = { reported += it },
      )
    }
    compose.waitUntil(5_000) { api.streamsCompleted.contains("movie:tt1|alpha") }
    compose.waitForIdle()

    assertEquals(setOf("srcA"), reported.last().streams.map { it.sourceId }.toSet())
    assertTrue(reported.last().loading)

    beta.complete(Unit)
    compose.waitUntil(5_000) { api.streamsCompleted.contains("movie:tt1|beta") }
    compose.waitForIdle()

    assertEquals(setOf("srcA", "srcB"), reported.last().streams.map { it.sourceId }.toSet())
    assertTrue(!reported.last().loading)
  }

  @Test
  fun `a better source that lands while the rest are still coming becomes the default`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.streamSourcesValues["movie:tt1"] = listOf(source("alpha"), source("beta"), source("gamma"))
    api.addonStreams["movie:tt1|alpha"] = listOf(stream("srcA", "Czech 1 GB", "Alpha"))
    api.addonStreams["movie:tt1|beta"] = listOf(stream("srcB", "Czech 8 GB", "Beta"))
    api.addonStreams["movie:tt1|gamma"] = emptyList()
    val beta = CompletableDeferred<Unit>()
    val gamma = CompletableDeferred<Unit>()
    api.streamsGates["movie:tt1|beta"] = beta
    api.streamsGates["movie:tt1|gamma"] = gamma
    mount(api)
    compose.waitUntil(5_000) { api.streamsCompleted.contains("movie:tt1|alpha") }
    compose.waitForIdle()

    focusSources()
    press(Key.DirectionCenter)
    // Only Alpha has answered, so its row is the ticked default.
    compose.onNodeWithTag(sourceRowTag(0)).assertIsFocused()
    compose.onNodeWithTag(sourceRowTag(0)).assertTextContains("Czech 1 GB")

    beta.complete(Unit)
    compose.waitUntil(5_000) { api.streamsCompleted.contains("movie:tt1|beta") }
    compose.waitForIdle()

    // The larger source outranks Alpha while Gamma is still pending, the web's repick rule.
    compose.onNodeWithTag(sourceRowTag(0)).assertTextContains("Czech 8 GB")
    compose.onNodeWithTag(sourceRowTag(0)).assertTextContains("Default", substring = true)

    gamma.complete(Unit)
    compose.waitUntil(5_000) { api.streamsCompleted.contains("movie:tt1|gamma") }
    compose.waitForIdle()
    // Once every addon answered the default no longer moves.
    compose.onNodeWithTag(sourceRowTag(0)).assertTextContains("Czech 8 GB")
  }

  // A switch made inside the player has to carry back: the detail keeps naming the source the
  // viewer actually watched, and Play offers it again.
  @Test
  fun `the detail names the source the player ended on`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.streamSourcesValues["movie:tt1"] = listOf(source("alpha"), source("beta"))
    api.addonStreams["movie:tt1|alpha"] = listOf(stream("srcA", "Czech 1 GB", "Alpha"))
    api.addonStreams["movie:tt1|beta"] = listOf(stream("srcB", "Czech 8 GB", "Beta"))
    val ended = mutableStateOf<String?>(null)
    compose.setContent {
      CatalogDetailScreen(
        api = api,
        args = CatalogDetailArgs(MetaDto(id = "tt1", type = "movie", name = "It"), "Cinemeta", "movie"),
        imageUrl = { null },
        onPlay = { played += it },
        onBack = {},
        playedSourceId = ended.value,
      )
    }
    compose.waitUntil(5_000) { api.streamsCompleted.size >= 2 }
    compose.waitForIdle()
    compose.onNodeWithTag(TagCatalogChosenSource).assertTextContains("Beta", substring = true)

    ended.value = "srcB"
    compose.waitForIdle()

    compose.onNodeWithTag(TagCatalogChosenSource).assertTextContains("Beta", substring = true)
    compose.onNodeWithTag(TagCatalogPrimary).requestFocus()
    press(Key.DirectionCenter)
    assertEquals("srcB", played.last().sourceId)
  }

  // Found on the owner's server: the detail waited for every addon before it showed anything.
  @Test
  fun `the title's requests are all issued at once`() {
    val api = FakeTvApi()
    api.settingsValue = settings()
    api.progressListGate = CompletableDeferred<Unit>()
    mount(api)
    compose.waitUntil(5_000) { api.progressListCalls >= 1 && api.watchlistCalls >= 1 }

    assertTrue(api.settingsCalls >= 1)
    assertTrue(api.addonsCalls >= 1)
    assertTrue(api.watchlistCalls >= 1)
    assertTrue(api.metaRequests.isNotEmpty())

    api.progressListGate!!.complete(Unit)
    compose.waitForIdle()
  }

  @Test
  fun `Play opens the sources panel when every playable row breaks the rule`() {
    val api = FakeTvApi()
    api.settingsValue = settings().copy(streamSort = "rule:p1")
    api.streamSourcesValues["movie:tt1"] = listOf(source("alpha"))
    api.addonStreams["movie:tt1|alpha"] = listOf(
      StreamDto(
        sourceId = "srcA",
        kind = "remote",
        playable = true,
        title = "English 8 GB",
        addonName = "Alpha",
        rules = mapOf(
          "p1" to SourceRuleVerdictDto(
            profileId = "p1",
            status = "breaks",
            reasons = listOf("size"),
            rank = listOf(0.0, 2.0),
          ),
        ),
      ),
      StreamDto(
        sourceId = "srcB",
        kind = "remote",
        playable = true,
        title = "English 4 GB",
        addonName = "Alpha",
        rules = mapOf(
          "p1" to SourceRuleVerdictDto(
            profileId = "p1",
            status = "breaks",
            reasons = listOf("torrent"),
            rank = listOf(0.0, 2.0, 1.0),
          ),
        ),
      ),
    )
    mount(api)
    compose.waitUntil(5_000) { api.streamsCompleted.contains("movie:tt1|alpha") }
    compose.waitForIdle()

    compose.onNodeWithTag(TagCatalogPrimary).assertTextContains("Play")
    compose.onNodeWithTag(TagSourcesPanel).assertDoesNotExist()
    compose.onNodeWithTag(TagCatalogPrimary).requestFocus()
    press(Key.DirectionCenter)

    compose.onNodeWithTag(TagSourcesPanel).assertExists()
    assertTrue(played.isEmpty())
  }

  @Test
  fun `away uses the away rule's row for the catalogue pick`() {
    val api = FakeTvApi()
    api.settingsValue = settings().copy(streamSort = "size-desc", streamSortAway = "rule:away")
    api.streamSourcesValues["movie:tt1"] = listOf(source("alpha"))
    api.addonStreams["movie:tt1|alpha"] = listOf(
      stream("away", "English 1 GB", "Alpha").copy(
        rules = mapOf("away" to SourceRuleVerdictDto("away", "meets", rank = listOf(0.0))),
      ),
      stream("home", "English 8 GB", "Alpha").copy(
        rules = mapOf("away" to SourceRuleVerdictDto("away", "breaks", listOf("size"), listOf(1.0))),
      ),
    )
    NetworkPlace.note(true)
    mount(api)
    compose.waitUntil(5_000) { api.streamsCompleted.contains("movie:tt1|alpha") }
    compose.waitForIdle()

    compose.onNodeWithTag(TagCatalogPrimary).requestFocus()
    press(Key.DirectionCenter)

    assertEquals(listOf("away"), played.map { it.sourceId })
  }

  @Test
  fun `only rows that break the away rule start the home pick instead of asking`() {
    val api = FakeTvApi()
    api.settingsValue = settings().copy(streamSort = "size-desc", streamSortAway = "rule:away")
    api.streamSourcesValues["movie:tt1"] = listOf(source("alpha"))
    api.addonStreams["movie:tt1|alpha"] = listOf(
      stream("away-break", "English 1 GB", "Alpha").copy(
        rules = mapOf("away" to SourceRuleVerdictDto("away", "breaks", listOf("size"), listOf(0.0))),
      ),
      stream("home-largest", "English 8 GB", "Alpha").copy(
        rules = mapOf("away" to SourceRuleVerdictDto("away", "breaks", listOf("size"), listOf(1.0))),
      ),
    )
    NetworkPlace.note(true)
    mount(api)
    compose.waitUntil(5_000) { api.streamsCompleted.contains("movie:tt1|alpha") }
    compose.waitForIdle()

    compose.onNodeWithTag(TagCatalogPrimary).requestFocus()
    press(Key.DirectionCenter)

    assertEquals(listOf("home-largest"), played.map { it.sourceId })
    compose.onNodeWithTag(TagSourcesPanel).assertDoesNotExist()
  }

  @Test
  fun `the source panel shows the away order only while the default sort remains selected`() {
    val api = FakeTvApi()
    api.settingsValue = settings().copy(streamSort = "size-desc", streamSortAway = "size-asc")
    api.streamSourcesValues["movie:tt1"] = listOf(source("alpha"))
    api.addonStreams["movie:tt1|alpha"] = listOf(
      stream("large", "English 8 GB", "Alpha"),
      stream("small", "English 1 GB", "Alpha"),
    )
    NetworkPlace.note(true)
    mount(api)
    compose.waitUntil(5_000) { api.streamsCompleted.contains("movie:tt1|alpha") }
    compose.waitForIdle()
    focusSources()
    press(Key.DirectionCenter)

    compose.onNodeWithTag(TagSourcesAwayOrder)
      .assertTextContains("Away from home: Smallest first", substring = true)
    press(Key.DirectionUp)
    compose.onNodeWithTag(sourceFilterTag("sort")).assertIsFocused()
    press(Key.DirectionCenter)
    press(Key.DirectionUp)
    press(Key.DirectionCenter)
    compose.onNodeWithTag(TagSourcesAwayOrder).assertDoesNotExist()
  }

  @Test
  fun `a source that breaks the rules shows the reason labels under the row`() {
    val api = FakeTvApi()
    api.settingsValue = settings().copy(streamSort = "rule:p1")
    api.streamSourcesValues["movie:tt1"] = listOf(source("alpha"))
    api.addonStreams["movie:tt1|alpha"] = listOf(
      StreamDto(
        sourceId = "srcA",
        kind = "remote",
        playable = true,
        title = "English 8 GB",
        addonName = "Alpha",
        rules = mapOf(
          "p1" to SourceRuleVerdictDto(
            profileId = "p1",
            status = "breaks",
            reasons = listOf("language", "unknown", "cinema"),
            rank = listOf(1.0),
          ),
          "other" to SourceRuleVerdictDto(profileId = "other", status = "meets", rank = listOf(0.0)),
        ),
      ),
    )
    mount(api)
    compose.waitUntil(5_000) { api.streamsCompleted.contains("movie:tt1|alpha") }
    compose.waitForIdle()

    focusSources()
    press(Key.DirectionCenter)
    compose.onNodeWithTag(sourceRowTag(0)).assertIsFocused()
    compose.onNodeWithTag(sourceRowTag(0))
      .assertTextContains("Does not meet the rules: other language, cinema copy (CAM/TS)")
  }

  @Test
  fun `a source that meets the rules has no rule note`() {
    val api = FakeTvApi()
    api.settingsValue = settings().copy(streamSort = "rule:p1")
    api.streamSourcesValues["movie:tt1"] = listOf(source("alpha"))
    api.addonStreams["movie:tt1|alpha"] = listOf(
      StreamDto(
        sourceId = "srcA",
        kind = "remote",
        playable = true,
        title = "Czech 8 GB",
        addonName = "Alpha",
        rules = mapOf(
          "p1" to SourceRuleVerdictDto(profileId = "p1", status = "meets", rank = listOf(0.0)),
          "other" to SourceRuleVerdictDto(
            profileId = "other",
            status = "breaks",
            reasons = listOf("language"),
            rank = listOf(1.0),
          ),
        ),
      ),
    )
    mount(api)
    compose.waitUntil(5_000) { api.streamsCompleted.contains("movie:tt1|alpha") }
    compose.waitForIdle()

    focusSources()
    press(Key.DirectionCenter)
    compose.onNodeWithTag(sourceRowTag(0)).assertTextContains("Czech 8 GB")
    compose.onNodeWithTag(sourceRowTag(0))
      .assert(hasText("Does not meet the rules", substring = true).not())
  }

  @Test
  fun `a size sort keeps the note of an account rule`() {
    val api = FakeTvApi()
    api.settingsValue = settings().copy(streamSort = "rule:p1")
    // The filter bar is offered only once more than one source is on screen.
    api.streamSourcesValues["movie:tt1"] = listOf(source("alpha"), source("beta"))
    api.addonStreams["movie:tt1|alpha"] = listOf(breakingRule())
    api.addonStreams["movie:tt1|beta"] = listOf(
      breakingRule().copy(sourceId = "srcB", title = "Czech 1 GB", addonName = "Beta"),
    )
    mount(api)
    compose.waitUntil(5_000) {
      api.streamsCompleted.contains("movie:tt1|alpha") && api.streamsCompleted.contains("movie:tt1|beta")
    }
    compose.waitForIdle()
    focusSources()
    press(Key.DirectionCenter)
    compose.onNodeWithTag(sourceRowTag(0)).assertTextContains("Does not meet the rules: other language")
    press(Key.DirectionUp)
    press(Key.DirectionCenter)
    compose.onNodeWithTag(sourceFilterOptionTag(0)).assertTextContains("Largest first", substring = true)
    press(Key.DirectionCenter)
    compose.onNodeWithTag(sourceFilterTag("sort")).assertTextContains("Largest first", substring = true)
    compose.onNodeWithTag(sourceRowTag(0)).assertTextContains("English 8 GB")
    compose.onNodeWithTag(sourceRowTag(0)).assertTextContains("Does not meet the rules: other language")
  }

  @Test
  fun `a size sort with a size account default shows no rule note`() {
    val api = FakeTvApi()
    api.settingsValue = settings().copy(streamSort = "size-desc")
    api.streamSourcesValues["movie:tt1"] = listOf(source("alpha"))
    api.addonStreams["movie:tt1|alpha"] = listOf(breakingRule())
    mount(api)
    compose.waitUntil(5_000) { api.streamsCompleted.contains("movie:tt1|alpha") }
    compose.waitForIdle()
    focusSources()
    press(Key.DirectionCenter)
    compose.onNodeWithTag(sourceRowTag(0)).assertTextContains("English 8 GB")
    compose.onNodeWithTag(sourceRowTag(0))
      .assert(hasText("Does not meet the rules", substring = true).not())
  }

  private fun breakingRule() = StreamDto(
    sourceId = "srcA",
    kind = "remote",
    playable = true,
    title = "English 8 GB",
    addonName = "Alpha",
    rules = mapOf(
      "p1" to SourceRuleVerdictDto(
        profileId = "p1",
        status = "breaks",
        reasons = listOf("language"),
        rank = listOf(1.0),
      ),
    ),
  )
}
