package cz.stremiooffline.tv.ui.catalog

import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.Text
import cz.stremiooffline.tv.R
import cz.stremiooffline.tv.data.ApiError
import cz.stremiooffline.tv.data.ApiFailure
import cz.stremiooffline.tv.data.FollowAutoDownloadDto
import cz.stremiooffline.tv.data.FollowDto
import cz.stremiooffline.tv.data.FollowTargetSettingsDto
import cz.stremiooffline.tv.data.LibraryDto
import cz.stremiooffline.tv.data.SettingsResponse
import cz.stremiooffline.tv.data.SourceProfileDto
import cz.stremiooffline.tv.data.TvApi
import cz.stremiooffline.tv.data.VideoDto
import cz.stremiooffline.tv.ui.components.FocusButton
import cz.stremiooffline.tv.ui.components.FocusButtonKind
import cz.stremiooffline.tv.ui.settings.inlineContentLanguageLabel
import cz.stremiooffline.tv.ui.theme.Tokens
import java.time.Instant
import java.time.LocalDate
import java.time.OffsetDateTime
import java.time.ZoneOffset
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.util.Locale
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.android.awaitFrame
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

const val TagCatalogFollow = "catalog_follow"
const val TagFollowPanel = "follow_panel"
const val TagFollowNotify = "follow_notify"
const val TagFollowDownload = "follow_download"
const val TagFollowStart = "follow_start"
const val TagFollowStartNew = "follow_start_new"
const val TagFollowStartFrom = "follow_start_from"
const val TagFollowStartAhead = "follow_start_ahead"
const val TagFollowWait = "follow_wait"
const val TagFollowLibrary = "follow_library"
const val TagFollowPreview = "follow_preview"
const val TagFollowSubmit = "follow_submit"
const val TagFollowError = "follow_error"
const val TagFollowSummary = "follow_summary"
const val TagFollowAutoEdit = "follow_auto_edit"
const val TagFollowAutoDisable = "follow_auto_disable"
const val TagFollowAutoEnable = "follow_auto_enable"
const val TagFollowPaused = "follow_paused"
const val TagFollowUnfollow = "follow_unfollow"
const val TagFollowConfirmText = "follow_confirm_text"
const val TagFollowConfirmUnfollow = "follow_confirm_unfollow"
const val TagFollowConfirmCancel = "follow_confirm_cancel"

fun followAheadTag(count: Int): String = "follow_ahead_$count"
fun followGraceTag(days: Int): String = "follow_grace_$days"

private const val MY_LANGUAGE_RULE = "rules.preset.myLanguage"

internal sealed interface FollowStart {
  data object New : FollowStart
  data class From(val season: Int, val episode: Int) : FollowStart
  data class Ahead(val count: Int) : FollowStart
}

internal class CatalogFollowState(
  internal val openerScope: CoroutineScope,
) {
  var follow by mutableStateOf<FollowDto?>(null)
  var lookupFinished by mutableStateOf(false)
  var lookupSucceeded by mutableStateOf(false)
  var panelOpen by mutableStateOf(false)
  val opener = FocusRequester()
}

@Composable
internal fun rememberCatalogFollow(api: TvApi, metaId: String, enabled: Boolean): CatalogFollowState {
  val scope = rememberCoroutineScope()
  val state = remember(api, metaId, enabled) { CatalogFollowState(scope) }
  LaunchedEffect(state, enabled) {
    state.follow = null
    state.lookupFinished = false
    state.lookupSucceeded = false
    if (!enabled) {
      state.lookupFinished = true
      return@LaunchedEffect
    }
    try {
      state.follow = api.followByMeta("series", metaId)
      state.lookupSucceeded = true
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (_: ApiError) {
      state.lookupSucceeded = false
    } finally {
      state.lookupFinished = true
    }
  }
  return state
}

internal fun followAction(state: CatalogFollowState, followLabel: String, followingLabel: String): DetailAction? {
  if (!state.lookupSucceeded) return null
  val following = state.follow != null
  return DetailAction(
    label = if (following) followingLabel else followLabel,
    icon = if (following) BellRingIcon else BellIcon,
    onClick = { state.panelOpen = true },
    tag = TagCatalogFollow,
    modifier = Modifier.focusRequester(state.opener),
  )
}

internal fun autoDownloadPatch(
  start: FollowStart,
  rule: SourceProfileDto,
  graceDays: Int,
  libraryId: String?,
  /** The follow's pinned target, kept whole when the library is still the same one, so an edit
   *  does not drop the folder and layout the follow was saved with. */
  pinned: FollowTargetSettingsDto? = null,
): JsonObject = buildJsonObject {
  put(
    "autoDownload",
    buildJsonObject {
      put(
        "startMode",
        when (start) {
          FollowStart.New -> "new"
          is FollowStart.From -> "from"
          is FollowStart.Ahead -> "ahead"
        },
      )
      when (start) {
        FollowStart.New -> Unit
        is FollowStart.From -> {
          put("startSeason", start.season)
          put("startEpisode", start.episode)
        }
        is FollowStart.Ahead -> put("aheadCount", start.count)
      }
      put("graceDays", if (ruleWaitsForAudio(rule)) graceDays else 0)
      put(
        "selection",
        buildJsonObject {
          put(
            "profile",
            buildJsonObject {
              put("profileId", rule.id)
              put("revision", rule.revision)
            },
          )
        },
      )
      libraryId?.let {
        put(
          "target",
          buildJsonObject {
            put("libraryId", it)
            if (pinned?.libraryId == it) {
              pinned.subfolder?.takeIf { folder -> folder.isNotBlank() }?.let { folder -> put("subfolder", folder) }
              pinned.layout?.takeIf { layout -> layout.isNotBlank() }?.let { layout -> put("layout", layout) }
            }
          },
        )
      }
    },
  )
}

internal fun ruleWaitsForAudio(rule: SourceProfileDto): Boolean {
  if (rule.template != null && rule.template != "rules") return false
  val policy = rule.policy ?: return false
  if (policy.constraints?.audio?.mode == "strict") return false
  return policy.criteria.any { it.kind == "audioTier" }
}

/**
 * The episodes a new follow would queue at once. [watchingFrom] is the episode the viewer is at --
 * the series' Continue watching row, the next one after the last finished -- and an "ahead"
 * window starts there, as the server's own window starts after the watched marker. Without it
 * the window starts at the first episode, as it does for somebody who never watched.
 */
internal fun followPreviewCount(
  videos: List<VideoDto>,
  start: FollowStart,
  nowMs: Long,
  watchingFrom: FollowStart.From? = null,
): Int = when (start) {
  FollowStart.New -> 0
  is FollowStart.Ahead -> videos
    .asSequence()
    .filter { (it.season ?: 0) >= 1 && it.episode != null }
    .filter { video ->
      watchingFrom == null ||
        video.season!! > watchingFrom.season ||
        (video.season == watchingFrom.season && video.episode!! >= watchingFrom.episode)
    }
    .sortedWith(compareBy<VideoDto>({ it.season }, { it.episode }))
    .take(start.count.coerceAtLeast(0))
    .count { video -> video.released.toReleaseMillis()?.let { it <= nowMs } == true }
  is FollowStart.From -> videos.count { video ->
    val season = video.season
    val episode = video.episode
    season != null &&
      episode != null &&
      video.released.toReleaseMillis()?.let { it <= nowMs } == true &&
      (season > start.season || (season == start.season && episode >= start.episode))
  }
}

private enum class FollowScreen { Main, Setup, Start, Ahead, Grace, Library, Status, Confirm }

private class FollowPanelState {
  var screen by mutableStateOf(FollowScreen.Main)
  var profiles by mutableStateOf<List<SourceProfileDto>>(emptyList())
  var profilesLoaded by mutableStateOf(false)
  var profilesFailed by mutableStateOf(false)
  var chosenRuleId by mutableStateOf<String?>(null)
  var ruleTouched by mutableStateOf(false)
  var start by mutableStateOf<FollowStart>(FollowStart.New)
  var graceDays by mutableStateOf(2)
  var pickedLibrary by mutableStateOf<String?>(null)
  var busy by mutableStateOf(false)
  var error by mutableStateOf<String?>(null)
  var restoreTo by mutableStateOf<String?>(null)
  var setupOpener by mutableStateOf(TagFollowDownload)
  var watchingFrom by mutableStateOf<FollowStart.From?>(null)
  var serverPreview by mutableStateOf<Triple<FollowStart, String, Int>?>(null)

  fun openSetup(follow: FollowDto?, opener: String) {
    val auto = follow?.autoDownload
    start = auto.toFollowStart()
    // The server leaves `graceDays` out when it is zero, so an existing rule without it waits
    // for nothing; only a rule set up for the first time starts at two days, as on the web.
    graceDays = if (auto != null) auto.graceDays ?: 0 else 2
    pickedLibrary = auto?.selection?.targetSettings?.libraryId
    chosenRuleId = null
    ruleTouched = false
    error = null
    setupOpener = opener
    screen = FollowScreen.Setup
  }
}

@Composable
internal fun CatalogFollowPanelHost(
  state: CatalogFollowState,
  api: TvApi,
  metaId: String,
  title: String,
  poster: String?,
  addonKey: String?,
  selected: VideoDto?,
  videos: List<VideoDto>,
  settings: SettingsResponse,
  libraries: List<LibraryDto>,
  onNotice: (String, CatalogNotice) -> Unit,
) {
  if (!state.panelOpen) return

  val scope = rememberCoroutineScope()
  val ui = remember { FollowPanelState().apply { screen = if (state.follow == null) FollowScreen.Main else FollowScreen.Status } }
  val rowFocuses = remember { mutableMapOf<String, FocusRequester>() }
  val openingFocus = remember { FocusRequester() }
  val submitFocus = remember { FocusRequester() }
  val genericText = stringResource(R.string.tv_err_generic)
  val notAllowedText = stringResource(R.string.err_download_library_not_allowed)
  val downloadNotice = stringResource(R.string.follow_auto_on_hint)
  val followedNotice = stringResource(R.string.follow_followed)

  DisposableEffect(state.opener) {
    onDispose {
      state.openerScope.launch {
        awaitFrame()
        runCatching { state.opener.requestFocus() }
      }
    }
  }

  // The answer the detail holds may predate the episodes the server queued after it; read the
  // follow again so the Status screen counts them. A failure keeps the answer already shown.
  LaunchedEffect(Unit) {
    if (state.follow == null) return@LaunchedEffect
    try {
      val fresh = api.followByMeta("series", metaId)
      state.follow = fresh
      // Unfollowed from another device meanwhile: offer to follow again instead of acting on
      // a follow that is gone.
      if (fresh == null && ui.screen != FollowScreen.Main) {
        ui.restoreTo = null
        ui.screen = FollowScreen.Main
      }
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (_: ApiError) {
    }
  }

  // Where the viewer is in this series, for the "ahead" count of a follow not saved yet.
  LaunchedEffect(Unit) {
    try {
      ui.watchingFrom = api.progressList()
        .firstOrNull { it.series?.id == metaId && (it.series?.season ?: 0) >= 1 && (it.series?.episode ?: 0) >= 1 }
        ?.series?.let { FollowStart.From(it.season, it.episode) }
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (_: ApiError) {
    }
  }

  // A saved follow asks the server, which reads the owner's own watched marker.
  LaunchedEffect(ui.screen, ui.start, state.follow?.id) {
    val id = state.follow?.id?.takeIf { it.isNotBlank() } ?: return@LaunchedEffect
    if (ui.screen != FollowScreen.Setup) return@LaunchedEffect
    val start = ui.start
    try {
      val count = when (start) {
        FollowStart.New -> api.followPreview(id, "new", null, null, null)
        is FollowStart.From -> api.followPreview(id, "from", start.season, start.episode, null)
        is FollowStart.Ahead -> api.followPreview(id, "ahead", null, null, start.count)
      }
      ui.serverPreview = Triple(start, id, count)
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (_: ApiError) {
    }
  }

  LaunchedEffect(Unit) {
    try {
      ui.profiles = api.sourceProfiles()
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (_: ApiError) {
      ui.profilesFailed = true
    } finally {
      ui.profilesLoaded = true
    }
  }

  LaunchedEffect(ui.screen, state.follow?.autoDownload != null) {
    if (ui.screen != FollowScreen.Status) return@LaunchedEffect
    awaitFrame()
    awaitFrame()
    val target = if (state.follow?.autoDownload == null) TagFollowAutoEnable else TagFollowAutoEdit
    runCatching { rowFocuses[target]?.requestFocus() }
  }

  val offered = ui.profiles.filter(::followOfferedRule)
  val selectedRuleId = when {
    ui.ruleTouched -> ui.chosenRuleId
    else -> defaultFollowRuleId(
      offered,
      settings.followSourceProfile,
      state.follow?.autoDownload?.sourceProfile?.profileId,
    )
  }
  val selectedRule = offered.firstOrNull { it.id == selectedRuleId }
  val unavailable = ui.profilesFailed || (ui.profilesLoaded && offered.isEmpty())
  val writableLibraries = libraries.filter { it.canWrite && (it.type == "series" || it.type == "mixed") }
  val defaultLibrary = state.follow?.autoDownload?.selection?.targetSettings?.libraryId
    ?.takeIf { id -> writableLibraries.any { it.id == id } }
    ?: writableLibraries.firstOrNull { it.defaultSeries }?.id
    ?: writableLibraries.firstOrNull()?.id
  val targetLibrary = ui.pickedLibrary?.takeIf { id -> writableLibraries.any { it.id == id } } ?: defaultLibrary
  val targetLibraryName = writableLibraries.firstOrNull { it.id == targetLibrary }?.name
    ?: stringResource(R.string.save_target_default_library)
  val localPreview = followPreviewCount(videos, ui.start, System.currentTimeMillis(), ui.watchingFrom)
  val previewCount = ui.serverPreview?.takeIf { it.first == ui.start && it.second == state.follow?.id }?.third ?: localPreview

  fun failureText(error: ApiError): String =
    error.serverMessage?.takeIf { it.isNotBlank() }
      ?: if (error.failure == ApiFailure.Forbidden) notAllowedText else genericText

  fun closePanel() {
    state.panelOpen = false
  }

  /** A 404 on a follow this panel still shows means it was removed on another device: drop it
   *  and offer to follow again rather than showing a failure for a follow that is gone. */
  fun forgetIfGone(failure: ApiError): Boolean {
    if (failure.failure != ApiFailure.NotFound || state.follow == null) return false
    state.follow = null
    ui.error = null
    ui.restoreTo = null
    ui.screen = FollowScreen.Main
    return true
  }

  fun requestFocus(tag: String?, fallback: FocusRequester = openingFocus) {
    scope.launch {
      awaitFrame()
      awaitFrame()
      runCatching { (tag?.let(rowFocuses::get) ?: fallback).requestFocus() }
    }
  }

  fun back() {
    ui.error = null
    when (ui.screen) {
      FollowScreen.Start -> {
        ui.restoreTo = TagFollowStart
        ui.screen = FollowScreen.Setup
      }
      FollowScreen.Ahead -> {
        ui.restoreTo = TagFollowStartAhead
        ui.screen = FollowScreen.Start
      }
      FollowScreen.Grace -> {
        ui.restoreTo = TagFollowWait
        ui.screen = FollowScreen.Setup
      }
      FollowScreen.Library -> {
        ui.restoreTo = TagFollowLibrary
        ui.screen = FollowScreen.Setup
      }
      FollowScreen.Confirm -> {
        ui.restoreTo = TagFollowUnfollow
        ui.screen = FollowScreen.Status
      }
      FollowScreen.Setup -> {
        if (state.follow == null) {
          ui.restoreTo = TagFollowDownload
          ui.screen = FollowScreen.Main
        } else {
          ui.restoreTo = ui.setupOpener
          ui.screen = FollowScreen.Status
        }
      }
      FollowScreen.Main, FollowScreen.Status -> closePanel()
    }
  }

  fun createOnly() {
    if (ui.busy) return
    ui.busy = true
    ui.error = null
    scope.launch {
      try {
        val created = api.follow("series", metaId, title, poster, addonKey)
        state.follow = created
        closePanel()
        onNotice(followedNotice, CatalogNotice.Success)
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (failure: ApiError) {
        ui.error = failureText(failure)
      } finally {
        ui.busy = false
      }
    }
  }

  fun submitSetup() {
    val rule = selectedRule ?: return
    if (ui.busy) return
    val patch = autoDownloadPatch(
      ui.start,
      rule,
      if (ruleWaitsForAudio(rule)) ui.graceDays else 0,
      targetLibrary,
      state.follow?.autoDownload?.selection?.targetSettings,
    )
    val wasFollowing = state.follow != null
    ui.busy = true
    ui.error = null
    scope.launch {
      var createdHere = false
      try {
        val id = if (wasFollowing) {
          state.follow?.id.orEmpty()
        } else {
          val created = api.follow("series", metaId, title, poster, addonKey)
          state.follow = created
          createdHere = true
          created.id
        }
        state.follow = api.updateFollow(id, patch)
        closePanel()
        onNotice(downloadNotice, CatalogNotice.Success)
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (failure: ApiError) {
        if (!createdHere && forgetIfGone(failure)) return@launch
        ui.error = failureText(failure)
        if (createdHere) ui.screen = FollowScreen.Status
      } finally {
        ui.busy = false
      }
    }
  }

  fun patch(body: JsonObject, focusAfter: String? = null) {
    val id = state.follow?.id?.takeIf { it.isNotBlank() } ?: return
    if (ui.busy) return
    ui.busy = true
    ui.error = null
    scope.launch {
      try {
        state.follow = api.updateFollow(id, body)
        if (focusAfter != null) {
          awaitFrame()
          awaitFrame()
          runCatching { rowFocuses[focusAfter]?.requestFocus() }
        }
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (failure: ApiError) {
        if (!forgetIfGone(failure)) ui.error = failureText(failure)
      } finally {
        ui.busy = false
      }
    }
  }

  fun unfollow() {
    val id = state.follow?.id?.takeIf { it.isNotBlank() } ?: return
    if (ui.busy) return
    ui.busy = true
    ui.error = null
    scope.launch {
      try {
        api.unfollow(id)
        state.follow = null
        closePanel()
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (failure: ApiError) {
        if (!forgetIfGone(failure)) ui.error = failureText(failure)
      } finally {
        ui.busy = false
      }
    }
  }

  fun openStart() {
    ui.error = null
    ui.screen = FollowScreen.Start
  }

  LaunchedEffect(ui.screen) {
    awaitFrame()
    awaitFrame()
    val restore = ui.restoreTo
    ui.restoreTo = null
    runCatching { (restore?.let(rowFocuses::get) ?: openingFocus).requestFocus() }
  }

  SidePanel(
    title = stringResource(
      when (ui.screen) {
        FollowScreen.Main -> R.string.follow_create_title
        FollowScreen.Setup -> R.string.follow_setup_title
        FollowScreen.Start -> R.string.follow_start_heading
        FollowScreen.Ahead -> R.string.follow_start_ahead
        FollowScreen.Grace -> R.string.rules_wait_for_audio
        FollowScreen.Library -> R.string.nav_library
        FollowScreen.Status -> R.string.follow_dialog_title
        FollowScreen.Confirm -> R.string.follow_unfollow
      },
    ),
    onClose = ::back,
    modifier = Modifier.testTag(TagFollowPanel),
    initialFocus = openingFocus,
  ) {
    when (ui.screen) {
      FollowScreen.Main -> {
        PanelOption(
          text = stringResource(R.string.follow_mode_notify),
          supportingText = stringResource(R.string.follow_mode_notify_hint),
          onClick = ::createOnly,
          modifier = Modifier.panelRow(rowFocuses, TagFollowNotify, first = true, opening = openingFocus),
        )
        PanelOption(
          text = stringResource(R.string.follow_mode_download),
          supportingText = stringResource(R.string.follow_mode_download_hint),
          onClick = { ui.openSetup(state.follow, TagFollowDownload) },
          modifier = Modifier.panelRow(rowFocuses, TagFollowDownload, first = false, opening = null),
        )
        ui.error?.let { FollowError(it) }
      }
      FollowScreen.Setup -> {
        SettingRow(
          stringResource(R.string.follow_start_heading),
          followStartText(ui.start),
          ::openStart,
          Modifier.panelRow(rowFocuses, TagFollowStart, first = true, opening = openingFocus),
        )
        if (offered.isNotEmpty()) {
          RuleRows(
            chosenId = selectedRuleId,
            profiles = offered,
            uiLanguage = settings.uiLanguage,
            openingFocus = openingFocus,
            rowFocuses = rowFocuses,
            onPick = { id ->
              ui.ruleTouched = true
              ui.chosenRuleId = id
            },
            openingId = selectedRuleId,
            claimOpening = false,
          )
        } else if (unavailable) {
          Text(
            stringResource(R.string.rules_unavailable),
            color = Tokens.Text,
            fontSize = 12.5.sp,
            lineHeight = 16.sp,
            modifier = Modifier.padding(horizontal = 4.dp, vertical = 2.dp),
          )
        }
        if (selectedRule != null && ruleWaitsForAudio(selectedRule)) {
          SettingRow(
            waitLabel(selectedRule, settings.uiLanguage),
            waitValue(ui.graceDays),
            {
              ui.error = null
              ui.screen = FollowScreen.Grace
            },
            Modifier.panelRow(rowFocuses, TagFollowWait, first = false, opening = null),
          )
        }
        SettingRow(
          stringResource(R.string.nav_library),
          targetLibraryName,
          {
            ui.error = null
            ui.screen = FollowScreen.Library
          },
          Modifier.panelRow(rowFocuses, TagFollowLibrary, first = false, opening = null),
        )
        Text(
          if (previewCount == 0) {
            stringResource(R.string.follow_preview_none)
          } else {
            stringResource(R.string.follow_preview_count, previewCount)
          },
          color = Tokens.Muted,
          fontSize = 11.sp,
          lineHeight = 16.sp,
          modifier = Modifier.padding(horizontal = 4.dp, vertical = 2.dp).testTag(TagFollowPreview),
        )
        FocusButton(
          text = stringResource(if (state.follow == null) R.string.follow_follow_and_download else R.string.common_save),
          onClick = ::submitSetup,
          kind = FocusButtonKind.Primary,
          enabled = selectedRule != null && !ui.busy,
          modifier = Modifier.fillMaxWidth().focusRequester(submitFocus).testTag(TagFollowSubmit),
        )
        ui.error?.let { FollowError(it) }
      }
      FollowScreen.Start -> {
        PanelOption(
          text = stringResource(R.string.follow_start_new),
          selected = ui.start == FollowStart.New,
          onClick = {
            ui.start = FollowStart.New
            ui.restoreTo = TagFollowStart
            ui.screen = FollowScreen.Setup
          },
          modifier = Modifier.panelRow(rowFocuses, TagFollowStartNew, first = true, opening = openingFocus),
        )
        selectedStartEpisode(selected)?.let { episode ->
          PanelOption(
            text = stringResource(R.string.follow_start_from, followEpisodeCode(episode.season, episode.episode)),
            selected = ui.start is FollowStart.From,
            onClick = {
              ui.start = FollowStart.From(episode.season, episode.episode)
              ui.restoreTo = TagFollowStart
              ui.screen = FollowScreen.Setup
            },
            modifier = Modifier.panelRow(rowFocuses, TagFollowStartFrom, first = false, opening = null),
          )
        }
        PanelOption(
          text = stringResource(R.string.follow_start_ahead),
          selected = ui.start is FollowStart.Ahead,
          onClick = { ui.screen = FollowScreen.Ahead },
          modifier = Modifier.panelRow(rowFocuses, TagFollowStartAhead, first = false, opening = null),
        )
      }
      FollowScreen.Ahead -> {
        val chosen = (ui.start as? FollowStart.Ahead)?.count ?: 3
        (1..10).forEachIndexed { index, count ->
          PanelOption(
            text = pluralStringResource(R.plurals.follow_ahead_count, count, count),
            selected = count == chosen,
            onClick = {
              ui.start = FollowStart.Ahead(count)
              ui.restoreTo = TagFollowStartAhead
              ui.screen = FollowScreen.Start
            },
            modifier = Modifier.panelRow(
              rowFocuses,
              followAheadTag(count),
              first = index == 0,
              opening = openingFocus,
            ),
          )
        }
      }
      FollowScreen.Grace -> {
        listOf(0, 1, 2, 3, 7, 14).forEachIndexed { index, days ->
          PanelOption(
            text = waitValue(days),
            selected = ui.graceDays == days,
            onClick = {
              ui.graceDays = days
              ui.restoreTo = TagFollowWait
              ui.screen = FollowScreen.Setup
            },
            modifier = Modifier.panelRow(
              rowFocuses,
              followGraceTag(days),
              first = index == 0,
              opening = openingFocus,
            ),
          )
        }
      }
      FollowScreen.Library -> LibraryRows(
        writableLibraries = writableLibraries,
        targetLibrary = targetLibrary,
        openingFocus = openingFocus,
        rowFocuses = rowFocuses,
        onPick = {
          ui.pickedLibrary = it
          ui.restoreTo = TagFollowLibrary
          ui.screen = FollowScreen.Setup
        },
      )
      FollowScreen.Status -> {
        val follow = state.follow
        if (follow != null) {
          StatusRows(
            follow = follow,
            libraries = libraries,
            profiles = ui.profiles,
            settings = settings,
            openingFocus = openingFocus,
            rowFocuses = rowFocuses,
            busy = ui.busy,
            onEdit = {
              ui.openSetup(follow, TagFollowAutoEdit)
            },
            onEnable = {
              ui.openSetup(follow, TagFollowAutoEnable)
            },
            onDisable = {
              patch(buildJsonObject { put("autoDownload", JsonNull) }, TagFollowAutoEnable)
            },
            onPause = {
              patch(buildJsonObject { put("enabled", !follow.enabled) }, TagFollowPaused)
            },
            onUnfollow = {
              ui.error = null
              ui.screen = FollowScreen.Confirm
            },
          )
          ui.error?.let { FollowError(it) }
        }
      }
      FollowScreen.Confirm -> {
        Text(
          stringResource(R.string.follow_unfollow_confirm),
          color = Tokens.Text,
          fontSize = 12.5.sp,
          lineHeight = 18.sp,
          modifier = Modifier.padding(horizontal = 4.dp, vertical = 2.dp).testTag(TagFollowConfirmText),
        )
        PanelOption(
          text = stringResource(R.string.follow_unfollow),
          onClick = ::unfollow,
          modifier = Modifier.panelRow(rowFocuses, TagFollowConfirmUnfollow, first = true, opening = openingFocus),
        )
        PanelOption(
          text = stringResource(R.string.common_cancel),
          onClick = ::back,
          modifier = Modifier.panelRow(rowFocuses, TagFollowConfirmCancel, first = false, opening = null),
        )
        ui.error?.let { FollowError(it) }
      }
    }
  }
}

@Composable
private fun StatusRows(
  follow: FollowDto,
  libraries: List<LibraryDto>,
  profiles: List<SourceProfileDto>,
  settings: SettingsResponse,
  openingFocus: FocusRequester,
  rowFocuses: MutableMap<String, FocusRequester>,
  busy: Boolean,
  onEdit: () -> Unit,
  onEnable: () -> Unit,
  onDisable: () -> Unit,
  onPause: () -> Unit,
  onUnfollow: () -> Unit,
) {
  val next = follow.nextEpisode
  val locale = LocalConfiguration.current.locales[0]
  Text(
    if (next == null) {
      stringResource(R.string.follow_no_next_episode)
    } else {
      stringResource(
        R.string.follow_next_episode,
        followEpisodeCode(next.season, next.episode),
        followDate(next.released, locale),
      )
    },
    color = Tokens.Text,
    fontSize = 12.5.sp,
    lineHeight = 18.sp,
    modifier = Modifier.padding(horizontal = 4.dp),
  )
  if (!follow.enabled) {
    Text(
      stringResource(R.string.follow_paused_badge),
      color = Tokens.Muted,
      fontSize = 11.sp,
      modifier = Modifier.padding(horizontal = 4.dp),
    )
  }
  val auto = follow.autoDownload
  if (auto != null) {
    // The language the saved rule resolved to, as the web's summary names it; a preset that
    // follows the account's own language carries no code of its own.
    val rule = auto.sourceProfile?.profileId?.let { id -> profiles.firstOrNull { it.id == id } }
    val languageCode = auto.selection.audioLanguage?.takeIf { it.isNotBlank() }
      ?: rule?.policy?.constraints?.audio?.preferred?.code?.takeIf { it.isNotBlank() }
      ?: settings.audioLanguage?.takeIf { it.isNotBlank() }
      ?: ""
    val language = if (languageCode.isEmpty()) "" else inlineContentLanguageLabel(languageCode, settings.uiLanguage)
    val library = auto.selection.targetSettings?.libraryId?.let { id -> libraries.firstOrNull { it.id == id }?.name }
      ?: stringResource(R.string.save_target_default_library)
    val summary = buildString {
      append(stringResource(R.string.follow_auto_summary, followStartText(auto.toFollowStart()), library))
      val days = auto.graceDays ?: 0
      if (days > 0) {
        append(" · ")
        append(pluralStringResource(R.plurals.follow_grace_summary, days, days, language))
      }
    }
    Text(
      summary,
      color = Tokens.Muted,
      fontSize = 11.sp,
      lineHeight = 16.sp,
      modifier = Modifier.padding(horizontal = 4.dp).testTag(TagFollowSummary),
    )
  }
  val counts = buildList {
    if (follow.downloads.queued > 0) add(stringResource(R.string.follow_count_queued, follow.downloads.queued))
    if (follow.downloads.waiting > 0) add(stringResource(R.string.follow_count_waiting, follow.downloads.waiting))
    if (follow.downloads.completed > 0) add(stringResource(R.string.follow_count_completed, follow.downloads.completed))
  }
  if (counts.isNotEmpty()) {
    Text(
      counts.joinToString(" · "),
      color = Tokens.Muted,
      fontSize = 11.sp,
      lineHeight = 16.sp,
      modifier = Modifier.padding(horizontal = 4.dp),
    )
  }
  if (auto != null) {
    PanelOption(
      text = stringResource(R.string.follow_auto_edit),
      onClick = onEdit,
      modifier = Modifier.panelRow(rowFocuses, TagFollowAutoEdit, first = true, opening = openingFocus),
    )
    PanelOption(
      text = stringResource(R.string.follow_auto_disable),
      onClick = { if (!busy) onDisable() },
      modifier = Modifier.panelRow(rowFocuses, TagFollowAutoDisable, first = false, opening = null),
    )
  } else {
    PanelOption(
      text = stringResource(R.string.follow_auto_enable),
      onClick = onEnable,
      modifier = Modifier.panelRow(rowFocuses, TagFollowAutoEnable, first = true, opening = openingFocus),
    )
  }
  SettingRow(
    stringResource(R.string.follow_paused),
    // The row reads "Pause following", so it is on while the follow is paused.
    stringResource(if (follow.enabled) R.string.tv_off else R.string.tv_on),
    { if (!busy) onPause() },
    Modifier.panelRow(rowFocuses, TagFollowPaused, first = false, opening = null),
  )
  PanelOption(
    text = stringResource(R.string.follow_unfollow),
    onClick = onUnfollow,
    modifier = Modifier.panelRow(rowFocuses, TagFollowUnfollow, first = false, opening = null),
  )
}

@Composable
private fun FollowError(text: String) {
  Text(
    text,
    color = Tokens.Red,
    fontSize = 11.sp,
    lineHeight = 16.sp,
    modifier = Modifier.padding(horizontal = 4.dp, vertical = 2.dp).testTag(TagFollowError),
  )
}

@Composable
private fun followStartText(start: FollowStart): String = when (start) {
  FollowStart.New -> stringResource(R.string.follow_start_new)
  is FollowStart.From -> stringResource(R.string.follow_start_from, followEpisodeCode(start.season, start.episode))
  is FollowStart.Ahead -> pluralStringResource(R.plurals.follow_start_ahead_summary, start.count, start.count)
}

@Composable
private fun waitLabel(rule: SourceProfileDto, uiLanguage: String?): String {
  val language = rule.policy?.constraints?.audio?.preferred?.code?.takeIf { it.isNotBlank() }
  return if (language == null) {
    stringResource(R.string.rules_wait_for_audio)
  } else {
    stringResource(R.string.rules_wait_for_audio_language, inlineContentLanguageLabel(language, uiLanguage))
  }
}

@Composable
private fun waitValue(days: Int): String =
  if (days == 0) stringResource(R.string.rules_wait_none) else pluralStringResource(R.plurals.rules_wait_days, days, days)

private fun followOfferedRule(profile: SourceProfileDto): Boolean =
  isOfferedRule(profile) && (profile.template == null || profile.template == "rules")

private fun defaultFollowRuleId(
  offered: List<SourceProfileDto>,
  accountRuleId: String?,
  editingRuleId: String?,
): String? = editingRuleId?.takeIf { id -> offered.any { it.id == id } }
  ?: accountRuleId?.takeIf { id -> offered.any { it.id == id } }
  ?: offered.firstOrNull { it.nameKey == MY_LANGUAGE_RULE }?.id
  ?: defaultOfferedRuleId(offered, null)

private fun FollowAutoDownloadDto?.toFollowStart(): FollowStart = when (this?.startMode) {
  "from" -> {
    val season = startSeason
    val episode = startEpisode
    if (season != null && season >= 1 && episode != null && episode >= 1) {
      FollowStart.From(season, episode)
    } else {
      FollowStart.New
    }
  }
  "ahead" -> FollowStart.Ahead(aheadCount ?: 3)
  else -> FollowStart.New
}

private data class SelectedStartEpisode(val season: Int, val episode: Int)

private fun selectedStartEpisode(video: VideoDto?): SelectedStartEpisode? {
  val season = video?.season?.takeIf { it >= 1 } ?: return null
  val episode = video.episode?.takeIf { it >= 1 } ?: return null
  return SelectedStartEpisode(season, episode)
}

private fun followEpisodeCode(season: Int, episode: Int): String =
  "S${season.toString().padStart(2, '0')}E${episode.toString().padStart(2, '0')}"

private fun String?.toReleaseMillis(): Long? {
  val text = this?.trim()?.takeIf { it.isNotEmpty() } ?: return null
  return runCatching { Instant.parse(text).toEpochMilli() }.getOrNull()
    ?: runCatching { OffsetDateTime.parse(text).toInstant().toEpochMilli() }.getOrNull()
    ?: runCatching { ZonedDateTime.parse(text).toInstant().toEpochMilli() }.getOrNull()
    ?: text.takeIf { Regex("^\\d{4}-\\d{2}-\\d{2}$").matches(it) }
      ?.let { runCatching { LocalDate.parse(it).atStartOfDay().toInstant(ZoneOffset.UTC).toEpochMilli() }.getOrNull() }
}

private fun followDate(value: String?, locale: Locale): String {
  val millis = value.toReleaseMillis() ?: return ""
  return DateTimeFormatter.ofLocalizedDate(FormatStyle.SHORT)
    .withLocale(locale)
    .withZone(ZoneOffset.UTC)
    .format(Instant.ofEpochMilli(millis))
}
