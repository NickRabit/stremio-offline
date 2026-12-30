@file:OptIn(androidx.compose.ui.ExperimentalComposeUiApi::class)

package cz.stremiooffline.tv.ui.settings

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import androidx.activity.compose.BackHandler
import androidx.annotation.StringRes
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.focusGroup
import androidx.compose.foundation.focusable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusProperties
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.path
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEvent
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onKeyEvent
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.tv.material3.Border
import androidx.tv.material3.ClickableSurfaceDefaults
import androidx.tv.material3.SelectableSurfaceDefaults
import androidx.tv.material3.Surface
import androidx.tv.material3.Text
import cz.stremiooffline.tv.R
import cz.stremiooffline.tv.Versions
import cz.stremiooffline.tv.catalog.Streams
import cz.stremiooffline.tv.data.AvatarDto
import cz.stremiooffline.tv.data.ClientCapabilitiesDto
import cz.stremiooffline.tv.data.LanguageDto
import cz.stremiooffline.tv.data.NetworkPlace
import cz.stremiooffline.tv.data.SearchStateDto
import cz.stremiooffline.tv.data.SourceProfileDto
import cz.stremiooffline.tv.data.TvApi
import cz.stremiooffline.tv.data.TvPreferences
import cz.stremiooffline.tv.data.installPermission
import cz.stremiooffline.tv.diagnostics.AppLog
import cz.stremiooffline.tv.playback.STILL_WATCHING_DEFAULT
import cz.stremiooffline.tv.playback.STILL_WATCHING_VALUES
import cz.stremiooffline.tv.playback.decodedLabels
import cz.stremiooffline.tv.playback.passthroughLabels
import cz.stremiooffline.tv.ui.catalog.PanelOption
import cz.stremiooffline.tv.ui.catalog.SidePanel
import cz.stremiooffline.tv.ui.catalog.ruleName
import cz.stremiooffline.tv.ui.components.FocusButton
import cz.stremiooffline.tv.ui.components.FocusButtonKind
import cz.stremiooffline.tv.ui.components.TvTextField
import cz.stremiooffline.tv.ui.profiles.AvatarPickerScreen
import cz.stremiooffline.tv.ui.signin.messageRes
import cz.stremiooffline.tv.ui.theme.Tokens
import cz.stremiooffline.tv.update.LocalUpdates
import cz.stremiooffline.tv.update.NoUpdates
import cz.stremiooffline.tv.update.UpdateCheck
import cz.stremiooffline.tv.update.UpdateFailure
import cz.stremiooffline.tv.update.UpdateState
import cz.stremiooffline.tv.update.versionOrNull
import java.util.Locale
import kotlinx.coroutines.android.awaitFrame
import kotlinx.coroutines.flow.collect

/** The ten interface languages by their own names, mirroring `LOCALE_NAMES` in web/src/i18n. */
val UI_LOCALE_NAMES: List<Pair<String, String>> = listOf(
  "en" to "English", "cs" to "Čeština", "sk" to "Slovenčina", "de" to "Deutsch",
  "es" to "Español", "fr" to "Français", "it" to "Italiano", "pl" to "Polski",
  "pt-BR" to "Português (Brasil)", "ru" to "Русский",
)

const val TagSettingsRowServer = "settings_row_server"
const val TagSettingsRowAccount = "settings_row_account"
const val TagSettingsRowAvatar = "settings_row_avatar"
const val TagSettingsRowTrakt = "settings_row_trakt"
const val TagSettingsRowSwitchProfile = "settings_row_switch_profile"
const val TagSettingsRowUiLanguage = "settings_row_ui_language"
const val TagSettingsRowAudio = "settings_row_audio"
const val TagSettingsRowSecondAudioLanguage = "settings_row_second_audio_language"
const val TagSettingsRowSubtitle = "settings_row_subtitle"
const val TagSettingsRowSubtitleStyle = "settings_row_subtitle_style"
const val TagSettingsRowStreamSort = "settings_row_stream_sort"
const val TagSettingsRowDeviceName = "settings_row_device_name"
const val TagSettingsRowDeviceStreamSort = "settings_row_device_stream_sort"
const val TagSettingsRowStreamSortAway = "settings_row_stream_sort_away"
const val TagSettingsRowDeviceStreamSortAway = "settings_row_device_stream_sort_away"
const val TagSettingsNetworkPlace = "settings_network_place"
const val TagSettingsRowStartView = "settings_row_start_view"
const val TagSettingsRowUpNext = "settings_row_up_next"
const val TagSettingsRowStillWatching = "settings_row_still_watching"
const val TagSettingsRowSkipSegments = "settings_row_skip_segments"
const val TagSettingsRowSubtitleAutoSync = "settings_row_subtitle_auto_sync"
const val TagSettingsRowAskUnderstood = "settings_row_ask_understood"
const val TagSettingsRowHideSpoilers = "settings_row_hide_spoilers"
const val TagSettingsRowSkipBackSubtitles = "settings_row_skip_back_subtitles"
const val TagSettingsRowSecondSubtitleLanguage = "settings_row_second_subtitle_language"
const val TagSettingsRowSubtitleMenuPreferredOnly = "settings_row_subtitle_menu_preferred_only"
const val TagSettingsRowResumeOpen = "settings_row_resume_open"
const val TagSettingsRowHomeLayout = "settings_row_home_layout"
const val TagSettingsRowPreferConversion = "settings_row_prefer_conversion"
const val TagSettingsRowMatchFrameRate = "settings_row_match_frame_rate"
const val TagSettingsRowIdleScreen = "settings_row_idle_screen"
const val TagSettingsRowPlayFromPhone = "settings_row_play_from_phone"
const val TagSettingsRowClearHistory = "settings_row_clear_history"
const val TagSettingsRowDevice = "settings_row_device"
const val TagSettingsRowVersion = "settings_row_version"
const val TagSettingsRowAutoUpdate = "settings_row_auto_update"
const val TagSettingsRowInstallPermission = "settings_row_install_permission"
const val TagSettingsRowUpdateAction = "settings_row_update_action"
const val TagSettingsRowDiagnostics = "settings_row_diagnostics"
const val TagSettingsPanel = "settings_panel"
const val TagSettingsSignOutCancel = "settings_sign_out_cancel"
const val TagSettingsChangeServerCancel = "settings_change_server_cancel"
const val TagSettingsChangeServerConfirm = "settings_change_server_confirm"
const val TagSettingsSignOutConfirm = "settings_sign_out_confirm"
const val TagSettingsClearHistoryCancel = "settings_clear_history_cancel"
const val TagSettingsClearHistoryConfirm = "settings_clear_history_confirm"
const val TagSettingsDeviceNameInput = "settings_device_name_input"
const val TagSettingsDeviceNameText = "settings_device_name_text"
const val TagSettingsDeviceNameSave = "settings_device_name_save"
const val TagSettingsDeviceNameClear = "settings_device_name_clear"
const val TagSettingsError = "settings_error"

fun settingsOptionTag(kind: String, code: String): String = "settings_${kind}_option_$code"

internal fun openInstallPermissionSettings(context: Context): Boolean {
  val packageUri = Uri.parse("package:${context.packageName}")
  val intents = listOf(
    Intent(android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, packageUri),
    Intent(android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES),
  )
  return intents.any { intent ->
    runCatching {
      context.startActivity(intent)
      true
    }.getOrDefault(false)
  }
}

/** The three Start page values the server accepts, with the catalog the fallback for anything
 *  else -- the same value drives the row's label, the panel's tint and the panel's focus. */
private val START_VIEWS = listOf("home", "catalog", "library")

/** The parts the settings are read in. The last one holds what belongs to this television alone. */
enum class SettingsSection(@StringRes val title: Int) {
  Account(R.string.tv_account),
  Browsing(R.string.settings_section_appearance),
  Languages(R.string.tv_settings_section_languages),
  Playback(R.string.tv_settings_section_playback),
  Sources(R.string.tv_settings_section_sources),
  Device(R.string.tv_settings_title),
}

/** How much of a row its label takes against one part for the value, so the values share a column. */
private const val LabelShare = 1.25f

fun settingsSectionTag(section: SettingsSection): String = "settings_section_${section.name}"

private enum class SettingsPanel { SignOut, ChangeServer, UiLanguage, AudioLanguage, SecondAudioLanguage, SubtitleLanguage, SecondSubtitleLanguage, SubtitleStyle, StreamSort, StreamSortAway, DeviceName, DeviceStreamSort, DeviceStreamSortAway, StartView, UpNext, StillWatching, HomeLayout, ClearHistory, Trakt }

private val UP_NEXT_VALUES = listOf("end", "pct97", "pct98", "pct99", "sec30", "sec60", "sec120", "sec180")

/** The Device/Version line: the model, the Android release and what the device plays, all from
 *  the capability DTO the player already builds. */
@Composable
fun SettingsRoute(
  api: TvApi,
  username: String,
  focusRequester: FocusRequester,
  onSignOut: () -> Unit,
  onChangeServer: () -> Unit = {},
  onLocale: (String) -> Unit,
  onIdleScreenMinutes: (Int) -> Unit = {},
  /** Reports a finished action to the shell's notice; the cleared history is shown this way. */
  onHint: (String) -> Unit = {},
  canSwitch: Boolean = false,
  onSwitchProfile: () -> Unit = {},
  avatar: AvatarDto? = null,
  onAvatarChanged: (AvatarDto?) -> Unit = {},
  child: Boolean = false,
  installPermission: (Context) -> String = { it.installPermission() },
  openPermissionSettings: (Context) -> Boolean = ::openInstallPermissionSettings,
) {
  val viewModel = viewModel<SettingsViewModel>(factory = SettingsViewModel.factory(api, onLocale))
  LaunchedEffect(viewModel) {
    viewModel.readSettings()
    viewModel.readLists()
  }
  val updates = LocalUpdates.current
  val check by updates.check.collectAsState()
  val updateState by updates.state.collectAsState()
  val updateEnabled by updates.enabled.collectAsState()
  val away by NetworkPlace.away.collectAsState()
  var avatarPickerOpen by remember { mutableStateOf(false) }
  if (avatarPickerOpen) {
    AvatarPickerScreen(
      api = api,
      name = username,
      avatar = avatar,
      onChanged = onAvatarChanged,
      onClose = { avatarPickerOpen = false },
    )
    return
  }
  val context = LocalContext.current
  val resources = LocalResources.current
  val lifecycleOwner = LocalLifecycleOwner.current
  var permission by remember(context) { mutableStateOf(installPermission(context)) }
  var resumeCount by remember { mutableStateOf(0) }
  var awaitingPermissionReturn by remember { mutableStateOf(false) }
  val updateFocus = remember { FocusRequester() }
  val readInstallPermission by rememberUpdatedState(installPermission)
  DisposableEffect(lifecycleOwner, context) {
    val observer = LifecycleEventObserver { _, event ->
      if (event == Lifecycle.Event.ON_RESUME) {
        permission = readInstallPermission(context)
        resumeCount++
      }
    }
    lifecycleOwner.lifecycle.addObserver(observer)
    onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
  }
  LaunchedEffect(resumeCount) {
    if (!awaitingPermissionReturn || resumeCount == 0) return@LaunchedEffect
    awaitingPermissionReturn = false
    if (permission != "blocked") {
      awaitFrame()
      runCatching { updateFocus.requestFocus() }
    }
  }
  val installBlocked = permission == "blocked"
  fun openInstallAccess(restoreFocus: Boolean) {
    awaitingPermissionReturn = restoreFocus
    if (!openPermissionSettings(context)) {
      awaitingPermissionReturn = false
      onHint(resources.getString(R.string.tv_update_permission_settings_failed))
    }
  }
  val traktViewModel = viewModel<TraktViewModel>(
    key = "trakt-${if (child) "child" else "adult"}",
    factory = TraktViewModel.factory(api, child),
  )
  val currentHint by rememberUpdatedState(onHint)
  LaunchedEffect(traktViewModel) {
    traktViewModel.events.collect { event ->
      currentHint(
        when (event) {
          is TraktEvent.Linked -> resources.getString(R.string.trakt_linked_notice, event.serviceUserName)
          TraktEvent.Disconnected -> resources.getString(R.string.trakt_disconnected)
        },
      )
    }
  }
  DisposableEffect(traktViewModel) {
    onDispose { traktViewModel.closePanel() }
  }
  val capabilities = remember(context) { runCatching { cz.stremiooffline.tv.playback.detectCapabilities(context) }.getOrElse { ClientCapabilitiesDto() } }
  // The conversion preference belongs to this television, so it lives in the device store, not
  // in the account settings the screen patches.
  val preferences = remember(context) { TvPreferences(context) }
  var preferConversion by remember(preferences) { mutableStateOf(preferences.preferConversion) }
  var matchFrameRate by remember(preferences) { mutableStateOf(preferences.matchFrameRate) }
  var idleScreenMinutes by remember(preferences) { mutableStateOf(preferences.idleScreenMinutes) }
  var playFromPhone by remember(preferences) { mutableStateOf(preferences.playFromPhone) }
  var deviceStreamSort by remember(preferences) { mutableStateOf(preferences.deviceStreamSort) }
  var deviceStreamSortAway by remember(preferences) { mutableStateOf(preferences.deviceStreamSortAway) }
  var deviceName by remember(preferences) { mutableStateOf(preferences.deviceName) }
  val appVersion = remember(context) { appVersionOf(context) }
  val device = remember {
    listOfNotNull(Build.MODEL.takeIf { !it.isNullOrBlank() }, "Android ${Build.VERSION.RELEASE}".takeIf { Build.VERSION.RELEASE?.isNotBlank() == true })
      .joinToString(" · ")
  }
  val crashFile = remember(context) { AppLog.crashFile(context.filesDir) }
  // A crash the previous run recorded travels with the bundle, and is dropped once it is away.
  LaunchedEffect(viewModel.diagnostics) {
    if (viewModel.diagnostics is DiagnosticsState.Sent) AppLog.clearCrash(crashFile)
  }
  val diagnosticsValue = when (val state = viewModel.diagnostics) {
    DiagnosticsState.Idle, DiagnosticsState.Sending -> null
    is DiagnosticsState.Sent -> stringResource(R.string.tv_diagnostics_sent, state.id)
    // The server may say why it refused the bundle; without that, the row names the failure kind.
    is DiagnosticsState.Failed -> state.serverMessage ?: stringResource(state.failure.messageRes())
  }
  SettingsScreen(
    state = viewModel.state,
    languages = viewModel.languages,
    sourceProfiles = viewModel.sourceProfiles,
    address = api.serverAddress,
    username = username,
    appVersion = appVersion,
    autoUpdate = if (child || updates === NoUpdates) null else updateEnabled,
    updateState = updateState,
    onToggleAutoUpdate = { updates.setEnabled(!updateEnabled) },
    check = check,
    onCheck = updates::checkNow,
    installBlocked = installBlocked,
    onInstallUpdate = {
      if (installBlocked) openInstallAccess(restoreFocus = false) else updates.installNow()
    },
    onAllowInstall = { openInstallAccess(restoreFocus = true) },
    updateFocusRequester = updateFocus,
    deviceModel = Build.MODEL.orEmpty(),
    deviceRelease = Build.VERSION.RELEASE.orEmpty(),
    capabilities = capabilities,
    onUiLanguage = viewModel::setUiLanguage,
    onAudioLanguage = viewModel::setAudioLanguage,
    onSecondAudioLanguage = viewModel::setSecondAudioLanguage,
    onSubtitleLanguage = viewModel::setSubtitleLanguage,
    onSecondSubtitleLanguage = viewModel::setSecondSubtitleLanguage,
    onToggleSubtitleMenuPreferredOnly = viewModel::toggleSubtitleMenuPreferredOnly,
    onSubtitleStyles = viewModel::saveSubtitleStyles,
    onStreamSort = viewModel::setStreamSort,
    onStreamSortAway = viewModel::setStreamSortAway,
    deviceName = deviceName,
    onDeviceName = {
      deviceName = it
      preferences.deviceName = it
      viewModel.announceDeviceName()
    },
    deviceStreamSort = deviceStreamSort,
    onDeviceStreamSort = {
      deviceStreamSort = it
      preferences.deviceStreamSort = it
    },
    deviceStreamSortAway = deviceStreamSortAway,
    onDeviceStreamSortAway = {
      deviceStreamSortAway = it
      preferences.deviceStreamSortAway = it
    },
    away = away,
    onStartView = viewModel::setStartView,
    onUpNextAt = viewModel::setUpNextAt,
    onStillWatching = viewModel::setStillWatching,
    onToggleSkipSegmentsAuto = viewModel::toggleSkipSegmentsAuto,
    onToggleSubtitleAutoSync = viewModel::toggleSubtitleAutoSync,
    onToggleAskUnderstood = viewModel::toggleAskUnderstood,
    onToggleHideSpoilers = viewModel::toggleHideSpoilers,
    onToggleSkipBackSubtitles = viewModel::toggleSkipBackSubtitles,
    onToggleResumePlays = viewModel::toggleResumePlays,
    homeLayout = viewModel.homeLayout,
    onToggleHomeRow = viewModel::toggleHomeRow,
    onMoveHomeRow = viewModel::moveHomeRow,
    onMoveTopHomeRow = viewModel::moveHomeRowToTop,
    onResetHomeLayout = viewModel::resetHomeLayout,
    onFlushHomeLayout = viewModel::flushHomeLayout,
    onOpenHomeLayout = viewModel::refreshHomeLayout,
    preferConversion = preferConversion,
    onPreferConversion = {
      preferConversion = !preferConversion
      preferences.preferConversion = preferConversion
    },
    matchFrameRate = matchFrameRate,
    onMatchFrameRate = {
      matchFrameRate = !matchFrameRate
      preferences.matchFrameRate = matchFrameRate
    },
    idleScreenMinutes = idleScreenMinutes,
    onIdleScreenMinutes = {
      idleScreenMinutes = nextIdleScreenMinutes(idleScreenMinutes)
      preferences.idleScreenMinutes = idleScreenMinutes
      onIdleScreenMinutes(idleScreenMinutes)
    },
    playFromPhone = playFromPhone,
    onPlayFromPhone = {
      playFromPhone = !playFromPhone
      preferences.playFromPhone = playFromPhone
    },
    diagnosticsValue = diagnosticsValue,
    onSendDiagnostics = { viewModel.sendDiagnostics(appVersion, device, AppLog.readCrash(crashFile)) },
    searchState = viewModel.searchState,
    cleared = viewModel.historyCleared,
    onClearSearchHistory = viewModel::clearSearchHistory,
    onHint = onHint,
    canSwitch = canSwitch,
    onSwitchProfile = onSwitchProfile,
    onOpenAvatarPicker = { avatarPickerOpen = true },
    traktState = traktViewModel.state,
    onOpenTrakt = traktViewModel::openPanel,
    onCloseTraktPanel = traktViewModel::closePanel,
    onConnectTrakt = traktViewModel::startConnect,
    onCancelTraktConnect = traktViewModel::cancelConnect,
    onSyncTrakt = traktViewModel::syncNow,
    onAskDisconnectTrakt = traktViewModel::requestDisconnect,
    onCancelDisconnectTrakt = traktViewModel::cancelDisconnect,
    onConfirmDisconnectTrakt = traktViewModel::confirmDisconnect,
    onSignOut = onSignOut,
    onChangeServer = onChangeServer,
    focusRequester = focusRequester,
  )
}

@Suppress("DEPRECATION")
private fun appVersionOf(context: Context): String =
  runCatching { context.packageManager.getPackageInfo(context.packageName, 0).versionName }.getOrNull().orEmpty()

@Composable
fun SettingsScreen(
  state: SettingsState,
  languages: List<LanguageDto>,
  sourceProfiles: List<SourceProfileDto>,
  address: String,
  username: String,
  appVersion: String,
  autoUpdate: Boolean? = null,
  updateState: UpdateState = UpdateState.Off,
  onToggleAutoUpdate: () -> Unit = {},
  onInstallUpdate: () -> Unit = {},
  check: UpdateCheck? = null,
  onCheck: () -> Unit = {},
  installBlocked: Boolean = false,
  onAllowInstall: () -> Unit = {},
  updateFocusRequester: FocusRequester? = null,
  deviceModel: String,
  deviceRelease: String,
  capabilities: ClientCapabilitiesDto,
  onUiLanguage: (String) -> Unit,
  onAudioLanguage: (String) -> Unit,
  onSecondAudioLanguage: (String) -> Unit = {},
  onSubtitleLanguage: (String) -> Unit,
  onSecondSubtitleLanguage: (String) -> Unit = {},
  onToggleSubtitleMenuPreferredOnly: () -> Unit = {},
  onSubtitleStyles: (SubtitleStyles) -> Unit = {},
  onStreamSort: (String) -> Unit,
  onStreamSortAway: (String) -> Unit = {},
  deviceName: String? = null,
  onDeviceName: (String?) -> Unit = {},
  deviceStreamSort: String? = null,
  onDeviceStreamSort: (String?) -> Unit = {},
  deviceStreamSortAway: String? = null,
  onDeviceStreamSortAway: (String?) -> Unit = {},
  away: Boolean = false,
  onStartView: (String) -> Unit,
  onUpNextAt: (String) -> Unit,
  onStillWatching: (String) -> Unit,
  onToggleSkipSegmentsAuto: () -> Unit,
  onToggleSubtitleAutoSync: () -> Unit = {},
  onToggleAskUnderstood: () -> Unit = {},
  onToggleHideSpoilers: () -> Unit,
  onToggleSkipBackSubtitles: () -> Unit,
  onToggleResumePlays: () -> Unit = {},
  homeLayout: HomeLayoutState,
  onToggleHomeRow: (String) -> Unit,
  onMoveHomeRow: (String, Int) -> Unit,
  onMoveTopHomeRow: (String) -> Unit,
  onResetHomeLayout: () -> Unit,
  onFlushHomeLayout: () -> Unit,
  /** Asked as the panel opens, so the arrangement is read again instead of shown stale. */
  onOpenHomeLayout: () -> Unit = {},
  preferConversion: Boolean,
  onPreferConversion: () -> Unit,
  matchFrameRate: Boolean = false,
  onMatchFrameRate: () -> Unit = {},
  idleScreenMinutes: Int = 10,
  onIdleScreenMinutes: () -> Unit = {},
  playFromPhone: Boolean = true,
  onPlayFromPhone: () -> Unit = {},
  diagnosticsValue: String? = null,
  onSendDiagnostics: () -> Unit = {},
  searchState: SearchStateDto? = null,
  cleared: Int = 0,
  onClearSearchHistory: () -> Unit = {},
  onHint: (String) -> Unit = {},
  canSwitch: Boolean = false,
  onSwitchProfile: () -> Unit = {},
  onOpenAvatarPicker: () -> Unit = {},
  traktState: TraktState = TraktState.Hidden,
  onOpenTrakt: () -> Unit = {},
  onCloseTraktPanel: () -> Unit = {},
  onConnectTrakt: () -> Unit = {},
  onCancelTraktConnect: () -> Unit = {},
  onSyncTrakt: () -> Unit = {},
  onAskDisconnectTrakt: () -> Unit = {},
  onCancelDisconnectTrakt: () -> Unit = {},
  onConfirmDisconnectTrakt: () -> Unit = {},
  onSignOut: () -> Unit,
  onChangeServer: () -> Unit = {},
  focusRequester: FocusRequester,
) {
  var panel by remember { mutableStateOf<SettingsPanel?>(null) }
  var returnFocus by remember { mutableStateOf<FocusRequester?>(null) }

  var section by rememberSaveable { mutableStateOf(SettingsSection.Account) }
  val sectionFocus = remember { SettingsSection.entries.associateWith { FocusRequester() } }
  val rowsFocus = remember { FocusRequester() }
  var rowsFocused by remember { mutableStateOf(false) }

  val serverFocus = remember { FocusRequester() }
  val accountFocus = remember { FocusRequester() }
  val traktFocus = remember { FocusRequester() }
  val uiFocus = remember { FocusRequester() }
  val audioFocus = remember { FocusRequester() }
  val secondAudioFocus = remember { FocusRequester() }
  val subtitleFocus = remember { FocusRequester() }
  val secondSubtitleFocus = remember { FocusRequester() }
  val subtitleMenuPreferredOnlyFocus = remember { FocusRequester() }
  val subtitleStyleFocus = remember { FocusRequester() }
  val streamSortFocus = remember { FocusRequester() }
  val streamSortAwayFocus = remember { FocusRequester() }
  val deviceNameFocus = remember { FocusRequester() }
  val deviceStreamSortFocus = remember { FocusRequester() }
  val deviceStreamSortAwayFocus = remember { FocusRequester() }
  val startFocus = remember { FocusRequester() }
  val upNextFocus = remember { FocusRequester() }
  val stillWatchingFocus = remember { FocusRequester() }
  val skipSegmentsFocus = remember { FocusRequester() }
  val subtitleAutoSyncFocus = remember { FocusRequester() }
  val hideSpoilersFocus = remember { FocusRequester() }
  val skipBackSubtitlesFocus = remember { FocusRequester() }
  val resumeOpenFocus = remember { FocusRequester() }
  val homeFocus = remember { FocusRequester() }
  val clearHistoryFocus = remember { FocusRequester() }
  val panelFocus = remember { FocusRequester() }

  LaunchedEffect(Unit) { runCatching { focusRequester.requestFocus() } }

  // A clear that landed is reported once through the shell's notice, never again on re-entry.
  val clearedText = stringResource(R.string.settings_search_history_cleared)
  var reportedClears by remember { mutableStateOf(cleared) }
  LaunchedEffect(cleared) {
    if (cleared > reportedClears) {
      reportedClears = cleared
      onHint(clearedText)
    }
  }

  // A frame after a panel closes the opener row is back in the tree, so focus can return to it.
  LaunchedEffect(panel) {
    if (panel != null) return@LaunchedEffect
    val target = returnFocus ?: return@LaunchedEffect
    returnFocus = null
    awaitFrame()
    runCatching { target.requestFocus() }
  }

  fun closePanel() {
    val closing = panel
    panel = null
    if (closing == SettingsPanel.Trakt) onCloseTraktPanel()
  }

  fun openPanel(target: SettingsPanel, opener: FocusRequester) {
    returnFocus = opener
    panel = target
  }

  LaunchedEffect(panel, traktState) {
    if (panel == SettingsPanel.Trakt && traktState is TraktState.Hidden) closePanel()
  }

  val uiLanguage = state.uiLanguage
  val interfaceName = UI_LOCALE_NAMES.firstOrNull { it.first == uiLanguage }?.second ?: uiLanguage.orEmpty()
  val audioName = state.audioLanguage?.let { contentLanguageLabel(it, uiLanguage) }.orEmpty()
  val secondAudio = state.secondAudioLanguage ?: "en"
  val secondAudioName = if (secondAudio == "none") {
    stringResource(R.string.settings_audio_fallback_none)
  } else {
    contentLanguageLabel(secondAudio, uiLanguage)
  }
  val subtitleName = state.subtitleLanguage?.let { contentLanguageLabel(it, uiLanguage) }.orEmpty()
  val secondSubtitle = state.secondSubtitleLanguage ?: "en"
  val secondSubtitleName = if (secondSubtitle == "none") {
    stringResource(R.string.settings_subtitle_fallback_none)
  } else {
    contentLanguageLabel(secondSubtitle, uiLanguage)
  }
  val startView = state.startView?.takeIf { it in START_VIEWS } ?: "home"
  val profileIds = sourceProfiles.map { it.id }.filter { it.isNotBlank() }
  val validDeviceStreamSort = Streams.effectiveSort(null, deviceStreamSort, profileIds)
  val validDeviceStreamSortAway = Streams.effectiveOrders(
    account = null,
    accountAway = null,
    device = null,
    deviceAway = deviceStreamSortAway,
    profileIds = profileIds,
    away = true,
  ).order
  val startName = when (startView) {
    "home" -> stringResource(R.string.nav_home)
    "library" -> stringResource(R.string.nav_library)
    else -> stringResource(R.string.nav_catalog)
  }
  val upNextAt = state.upNextAt?.takeIf { it in UP_NEXT_VALUES } ?: "end"
  val upNextName = upNextLabel(upNextAt)
  val stillWatching = state.stillWatching?.takeIf { it in STILL_WATCHING_VALUES } ?: STILL_WATCHING_DEFAULT
  // The row explains an old server, or a read that failed for another reason and can be retried.
  val homeLayoutValue = when (homeLayout) {
    is HomeLayoutState.Unavailable -> stringResource(R.string.tv_home_layout_unavailable)
    is HomeLayoutState.Ready -> homeLayout.message
      ?: homeLayout.failure?.let { stringResource(it.messageRes()) }.orEmpty()
    else -> ""
  }
  val serverVersion = state.serverVersion?.takeIf { it.isNotBlank() }
  val decodeLine = decodedLabels(capabilities).joinToString(" · ")
  val passthroughLine = passthroughLabels(capabilities).let {
    if (it.isEmpty()) "" else stringResource(R.string.tv_passthrough) + " " + it.joinToString(" · ")
  }
  // Back walks out one level at a time: a row, its section, then the rail.
  BackHandler(enabled = panel == null && rowsFocused) {
    runCatching { sectionFocus.getValue(section).requestFocus() }
  }
  Column(Modifier.fillMaxSize().padding(start = Tokens.SafeX, top = Tokens.SafeY)) {
    Row(Modifier.fillMaxWidth().padding(end = Tokens.SafeX), verticalAlignment = Alignment.CenterVertically) {
      Text(
        stringResource(R.string.nav_settings),
        color = Tokens.Text,
        fontSize = 26.sp,
        fontWeight = FontWeight.ExtraBold,
        letterSpacing = (-0.8).sp,
      )
      Spacer(Modifier.width(24.dp).weight(1f))
      state.error?.let { failure ->
        Text(
          stringResource(failure.messageRes()),
          color = Tokens.Red,
          fontSize = 11.sp,
          lineHeight = 15.sp,
          modifier = Modifier.testTag(TagSettingsError),
        )
      }
    }
    Spacer(Modifier.height(14.dp))
    Row(Modifier.fillMaxSize(), horizontalArrangement = Arrangement.spacedBy(20.dp)) {
      Column(
        modifier = Modifier
          .width(216.dp)
          .focusProperties {
            // The rail enters the list at the open section, not at the one its own item lies beside.
            onEnter = { runCatching { sectionFocus.getValue(section).requestFocus() } }
          }
          .onKeyEvent {
            // A Left held in the rows ends here; only a new press goes on to the rail.
            (it.key == Key.DirectionLeft && it.nativeKeyEvent.repeatCount > 0) ||
              it.moves(Key.DirectionRight) { rowsFocus.requestFocus() }
          }
          .focusGroup(),
        verticalArrangement = Arrangement.spacedBy(4.dp),
      ) {
        SettingsSection.entries.forEach { item ->
          SectionItem(
            text = stringResource(item.title),
            selected = item == section,
            onFocused = { section = item },
            onClick = { runCatching { rowsFocus.requestFocus() } },
            modifier = Modifier
              .testTag(settingsSectionTag(item))
              .focusRequester(sectionFocus.getValue(item))
              .then(if (item == section) Modifier.focusRequester(focusRequester) else Modifier),
          )
        }
      }
      Box(
        Modifier
          .weight(1f)
          .fillMaxHeight()
          .padding(end = Tokens.SafeX)
          .onFocusChanged { rowsFocused = it.hasFocus }
          .onKeyEvent { it.moves(Key.DirectionLeft) { sectionFocus.getValue(section).requestFocus() } }
          .focusGroup(),
      ) {
        when (section) {
          SettingsSection.Account -> SectionRows(rowsFocus) {
            SettingsRow(
              label = stringResource(R.string.tv_server_address),
              value = address,
              onClick = { openPanel(SettingsPanel.ChangeServer, serverFocus) },
              modifier = Modifier.testTag(TagSettingsRowServer).focusRequester(serverFocus),
            )
            SettingsRow(
              label = stringResource(R.string.tv_account),
              value = stringResource(R.string.auth_signed_in_as, username),
              onClick = { openPanel(SettingsPanel.SignOut, accountFocus) },
              modifier = Modifier.testTag(TagSettingsRowAccount).focusRequester(accountFocus),
            )
            SettingsRow(
              label = stringResource(R.string.avatar_title),
              value = "",
              onClick = onOpenAvatarPicker,
              modifier = Modifier.testTag(TagSettingsRowAvatar),
            )
            if (traktState !is TraktState.Hidden) {
              SettingsRow(
                label = stringResource(R.string.trakt_title),
                value = traktRowValue(traktState),
                onClick = {
                  onOpenTrakt()
                  openPanel(SettingsPanel.Trakt, traktFocus)
                },
                modifier = Modifier.testTag(TagSettingsRowTrakt).focusRequester(traktFocus),
              )
            }
            if (canSwitch) {
              SettingsRow(
                label = stringResource(R.string.profiles_switch),
                value = "",
                onClick = onSwitchProfile,
                modifier = Modifier.testTag(TagSettingsRowSwitchProfile),
              )
            }
          }
          SettingsSection.Browsing -> SectionRows(rowsFocus) {
            SettingsRow(
              label = stringResource(R.string.settings_ui_language),
              value = interfaceName,
              onClick = { openPanel(SettingsPanel.UiLanguage, uiFocus) },
              modifier = Modifier.testTag(TagSettingsRowUiLanguage).focusRequester(uiFocus),
            )
            SettingsRow(
              label = stringResource(R.string.settings_start_view),
              value = startName,
              onClick = { openPanel(SettingsPanel.StartView, startFocus) },
              modifier = Modifier.testTag(TagSettingsRowStartView).focusRequester(startFocus),
            )
            SettingsRow(
              label = stringResource(R.string.settings_section_home),
              value = homeLayoutValue,
              onClick = {
                if (homeLayout is HomeLayoutState.Ready) {
                  onOpenHomeLayout()
                  openPanel(SettingsPanel.HomeLayout, homeFocus)
                }
              },
              modifier = Modifier.testTag(TagSettingsRowHomeLayout).focusRequester(homeFocus),
            )
            ToggleRow(
              label = stringResource(R.string.settings_resume_open),
              note = "",
              value = stringResource(if (state.resumePlays) R.string.settings_resume_open_play else R.string.settings_resume_open_detail),
              onToggle = onToggleResumePlays,
              modifier = Modifier.testTag(TagSettingsRowResumeOpen).focusRequester(resumeOpenFocus),
            )
            ToggleRow(
              label = stringResource(R.string.tv_hide_spoilers),
              note = "",
              value = stringResource(if (state.hideSpoilers) R.string.tv_on else R.string.tv_off),
              onToggle = onToggleHideSpoilers,
              modifier = Modifier.testTag(TagSettingsRowHideSpoilers).focusRequester(hideSpoilersFocus),
            )
            // Only worth offering while the account actually keeps a history.
            if (searchState?.saveHistory != false && searchState?.recent?.isNotEmpty() == true) {
              SettingsRow(
                label = stringResource(R.string.settings_clear_search_history),
                value = stringResource(R.string.settings_clear_search_history_hint),
                onClick = { openPanel(SettingsPanel.ClearHistory, clearHistoryFocus) },
                modifier = Modifier.testTag(TagSettingsRowClearHistory).focusRequester(clearHistoryFocus),
              )
            }
          }
          SettingsSection.Languages -> SectionRows(rowsFocus) {
            SettingsRow(
              label = stringResource(R.string.settings_audio_language),
              value = audioName,
              onClick = { openPanel(SettingsPanel.AudioLanguage, audioFocus) },
              modifier = Modifier.testTag(TagSettingsRowAudio).focusRequester(audioFocus),
            )
            SettingsRow(
              label = stringResource(R.string.settings_audio_fallback),
              value = secondAudioName,
              onClick = { openPanel(SettingsPanel.SecondAudioLanguage, secondAudioFocus) },
              modifier = Modifier.testTag(TagSettingsRowSecondAudioLanguage).focusRequester(secondAudioFocus),
            )
            SettingsRow(
              label = stringResource(R.string.settings_subtitle_language),
              value = subtitleName,
              onClick = { openPanel(SettingsPanel.SubtitleLanguage, subtitleFocus) },
              modifier = Modifier.testTag(TagSettingsRowSubtitle).focusRequester(subtitleFocus),
            )
            SettingsRow(
              label = stringResource(R.string.settings_subtitle_fallback),
              value = secondSubtitleName,
              onClick = { openPanel(SettingsPanel.SecondSubtitleLanguage, secondSubtitleFocus) },
              modifier = Modifier.testTag(TagSettingsRowSecondSubtitleLanguage).focusRequester(secondSubtitleFocus),
            )
            ToggleRow(
              label = stringResource(R.string.settings_subtitle_menu_preferred),
              note = "",
              value = stringResource(if (state.subtitleMenuPreferredOnly) R.string.tv_on else R.string.tv_off),
              onToggle = onToggleSubtitleMenuPreferredOnly,
              modifier = Modifier.testTag(TagSettingsRowSubtitleMenuPreferredOnly).focusRequester(subtitleMenuPreferredOnlyFocus),
            )
            SettingsRow(
              label = stringResource(R.string.settings_subtitle_style_title),
              value = subtitleStyleSummary(state.subtitleStyles),
              onClick = { openPanel(SettingsPanel.SubtitleStyle, subtitleStyleFocus) },
              modifier = Modifier.testTag(TagSettingsRowSubtitleStyle).focusRequester(subtitleStyleFocus),
            )
            ToggleRow(
              label = stringResource(R.string.settings_subtitle_auto_sync),
              note = stringResource(R.string.settings_subtitle_auto_sync_hint),
              value = stringResource(if (state.subtitleAutoSync) R.string.tv_on else R.string.tv_off),
              onToggle = onToggleSubtitleAutoSync,
              modifier = Modifier.testTag(TagSettingsRowSubtitleAutoSync).focusRequester(subtitleAutoSyncFocus),
            )
            ToggleRow(
              label = stringResource(R.string.settings_ask_understood),
              note = stringResource(R.string.settings_ask_understood_hint),
              value = stringResource(if (state.askUnderstood) R.string.tv_on else R.string.tv_off),
              onToggle = onToggleAskUnderstood,
              modifier = Modifier.testTag(TagSettingsRowAskUnderstood),
            )
            ToggleRow(
              label = stringResource(R.string.tv_skip_back_subtitles),
              note = "",
              value = stringResource(if (state.skipBackSubtitles) R.string.tv_on else R.string.tv_off),
              onToggle = onToggleSkipBackSubtitles,
              modifier = Modifier.testTag(TagSettingsRowSkipBackSubtitles).focusRequester(skipBackSubtitlesFocus),
            )
          }
          SettingsSection.Playback -> SectionRows(rowsFocus) {
            SettingsRow(
              label = stringResource(R.string.settings_up_next_at),
              value = upNextName,
              onClick = { openPanel(SettingsPanel.UpNext, upNextFocus) },
              modifier = Modifier.testTag(TagSettingsRowUpNext).focusRequester(upNextFocus),
            )
            SettingsRow(
              label = stringResource(R.string.settings_still_watching),
              value = stillWatchingLabel(stillWatching),
              onClick = { openPanel(SettingsPanel.StillWatching, stillWatchingFocus) },
              modifier = Modifier.testTag(TagSettingsRowStillWatching).focusRequester(stillWatchingFocus),
            )
            ToggleRow(
              label = stringResource(R.string.tv_skip_segments_auto),
              note = "",
              value = stringResource(if (state.skipSegmentsAuto) R.string.tv_on else R.string.tv_off),
              onToggle = onToggleSkipSegmentsAuto,
              modifier = Modifier.testTag(TagSettingsRowSkipSegments).focusRequester(skipSegmentsFocus),
            )
            ToggleRow(
              label = stringResource(R.string.tv_prefer_conversion),
              note = stringResource(R.string.tv_prefer_conversion_note),
              value = stringResource(if (preferConversion) R.string.tv_on else R.string.tv_off),
              onToggle = onPreferConversion,
              modifier = Modifier.testTag(TagSettingsRowPreferConversion),
            )
            ToggleRow(
              label = stringResource(R.string.tv_match_frame_rate),
              note = stringResource(R.string.tv_match_frame_rate_note),
              value = stringResource(if (matchFrameRate) R.string.tv_on else R.string.tv_off),
              onToggle = onMatchFrameRate,
              modifier = Modifier.testTag(TagSettingsRowMatchFrameRate),
            )
          }
          SettingsSection.Sources -> SectionRows(rowsFocus) {
            SettingsRow(
              label = stringResource(R.string.settings_stream_sort),
              value = streamSortValue(state.streamSort, sourceProfiles),
              note = stringResource(R.string.settings_default_rules_hint),
              onClick = { openPanel(SettingsPanel.StreamSort, streamSortFocus) },
              modifier = Modifier.testTag(TagSettingsRowStreamSort).focusRequester(streamSortFocus),
            )
            SettingsRow(
              label = stringResource(R.string.settings_stream_sort_device),
              value = validDeviceStreamSort?.let { streamSortValue(it, sourceProfiles) }
                ?: stringResource(R.string.settings_stream_sort_device_account),
              note = stringResource(R.string.settings_stream_sort_device_hint),
              onClick = { openPanel(SettingsPanel.DeviceStreamSort, deviceStreamSortFocus) },
              modifier = Modifier.testTag(TagSettingsRowDeviceStreamSort).focusRequester(deviceStreamSortFocus),
            )
            SettingsRow(
              label = stringResource(R.string.settings_stream_sort_away),
              value = state.streamSortAway?.takeIf { it.isNotBlank() }?.let { streamSortValue(it, sourceProfiles) }
                ?: stringResource(R.string.settings_stream_sort_away_same),
              note = stringResource(R.string.settings_stream_sort_away_hint),
              onClick = { openPanel(SettingsPanel.StreamSortAway, streamSortAwayFocus) },
              modifier = Modifier.testTag(TagSettingsRowStreamSortAway).focusRequester(streamSortAwayFocus),
            )
            SettingsRow(
              label = stringResource(R.string.settings_stream_sort_away_device),
              value = validDeviceStreamSortAway?.let { streamSortValue(it, sourceProfiles) }
                ?: stringResource(R.string.settings_stream_sort_device_account),
              note = stringResource(R.string.settings_stream_sort_away_device_hint),
              onClick = { openPanel(SettingsPanel.DeviceStreamSortAway, deviceStreamSortAwayFocus) },
              modifier = Modifier.testTag(TagSettingsRowDeviceStreamSortAway).focusRequester(deviceStreamSortAwayFocus),
            )
            Text(
              stringResource(if (away) R.string.settings_network_away else R.string.settings_network_home),
              color = Tokens.Muted,
              fontSize = 11.sp,
              modifier = Modifier.padding(horizontal = 16.dp).testTag(TagSettingsNetworkPlace),
            )
          }
          SettingsSection.Device -> SectionRows(rowsFocus) {
            SettingsRow(
              label = stringResource(R.string.settings_device_name),
              value = deviceName?.takeIf { it.isNotBlank() } ?: stringResource(R.string.settings_device_name_placeholder),
              onClick = { openPanel(SettingsPanel.DeviceName, deviceNameFocus) },
              modifier = Modifier.testTag(TagSettingsRowDeviceName).focusRequester(deviceNameFocus),
            )
            ToggleRow(
              label = stringResource(R.string.tv_play_from_phone),
              note = stringResource(R.string.tv_play_from_phone_hint),
              value = stringResource(if (playFromPhone) R.string.tv_on else R.string.tv_off),
              onToggle = onPlayFromPhone,
              modifier = Modifier.testTag(TagSettingsRowPlayFromPhone),
            )
            ToggleRow(
              label = stringResource(R.string.tv_idle_screen),
              note = stringResource(R.string.tv_idle_screen_note),
              value = if (idleScreenMinutes == 0) {
                stringResource(R.string.tv_off)
              } else {
                stringResource(R.string.tv_idle_screen_after, idleScreenMinutes.toString())
              },
              onToggle = onIdleScreenMinutes,
              modifier = Modifier.testTag(TagSettingsRowIdleScreen),
            )
            InfoRow(
              label = stringResource(R.string.tv_version),
              value = if (serverVersion == null) appVersion else stringResource(R.string.tv_version_row, appVersion, serverVersion),
              note = if (Versions.differsInMinor(appVersion, serverVersion)) {
                stringResource(R.string.tv_version_mismatch, serverVersion.orEmpty(), appVersion)
              } else {
                ""
              },
              noteColor = Tokens.Gold,
              modifier = Modifier.testTag(TagSettingsRowVersion),
            )
            if (autoUpdate != null) {
              ToggleRow(
                label = stringResource(R.string.tv_auto_update),
                note = stringResource(R.string.tv_auto_update_note),
                value = stringResource(if (autoUpdate) R.string.tv_on else R.string.tv_off),
                onToggle = onToggleAutoUpdate,
                modifier = Modifier.testTag(TagSettingsRowAutoUpdate).then(
                  updateFocusRequester?.let { Modifier.focusRequester(it) } ?: Modifier,
                ),
              )
            }
            if (autoUpdate != null && installBlocked) {
              DiagnosticsRow(
                label = stringResource(R.string.tv_update_permission),
                note = stringResource(R.string.tv_update_permission_hint),
                value = null,
                onClick = onAllowInstall,
                modifier = Modifier.testTag(TagSettingsRowInstallPermission),
              )
            }
            if (autoUpdate == true) {
              UpdateActionRow(updateState, check, installBlocked, onCheck = onCheck, onInstall = onInstallUpdate)
            }
            InfoRow(
              label = stringResource(R.string.tv_device),
              value = listOfNotNull(deviceModel.takeIf { it.isNotBlank() }, stringResource(R.string.android_version, deviceRelease)).joinToString(" · "),
              note = listOf(decodeLine, passthroughLine).filter { it.isNotBlank() }.joinToString(" · "),
              modifier = Modifier.testTag(TagSettingsRowDevice),
            )
            DiagnosticsRow(
              label = stringResource(R.string.tv_send_diagnostics),
              note = stringResource(R.string.tv_send_diagnostics_note),
              value = diagnosticsValue,
              onClick = onSendDiagnostics,
              modifier = Modifier.testTag(TagSettingsRowDiagnostics),
            )
          }
        }
      }
    }
  }

  when (panel) {
    null -> Unit
    SettingsPanel.SignOut -> SidePanel(
      title = stringResource(R.string.auth_sign_out),
      onClose = { closePanel() },
      modifier = Modifier.testTag(TagSettingsPanel),
      initialFocus = panelFocus,
    ) {
      Text(stringResource(R.string.tv_sign_out_confirm), color = Tokens.Muted, fontSize = 12.sp, lineHeight = 17.sp)
      Spacer(Modifier.height(4.dp))
      Row(horizontalArrangement = Arrangement.spacedBy(9.dp)) {
        FocusButton(
          text = stringResource(R.string.common_cancel),
          onClick = { closePanel() },
          modifier = Modifier.focusRequester(panelFocus).testTag(TagSettingsSignOutCancel),
        )
        FocusButton(
          text = stringResource(R.string.auth_sign_out),
          onClick = { closePanel(); onSignOut() },
          kind = FocusButtonKind.Primary,
          modifier = Modifier.testTag(TagSettingsSignOutConfirm),
        )
      }
    }
    SettingsPanel.ChangeServer -> SidePanel(
      title = stringResource(R.string.tv_change_server),
      onClose = { closePanel() },
      modifier = Modifier.testTag(TagSettingsPanel),
      initialFocus = panelFocus,
    ) {
      Text(stringResource(R.string.tv_change_server_text), color = Tokens.Muted, fontSize = 12.sp, lineHeight = 17.sp)
      Spacer(Modifier.height(4.dp))
      Row(horizontalArrangement = Arrangement.spacedBy(9.dp)) {
        FocusButton(
          text = stringResource(R.string.common_cancel),
          onClick = { closePanel() },
          modifier = Modifier.focusRequester(panelFocus).testTag(TagSettingsChangeServerCancel),
        )
        FocusButton(
          text = stringResource(R.string.tv_change_server),
          onClick = { closePanel(); onChangeServer() },
          kind = FocusButtonKind.Primary,
          modifier = Modifier.testTag(TagSettingsChangeServerConfirm),
        )
      }
    }
    SettingsPanel.UiLanguage -> SidePanel(
      title = stringResource(R.string.settings_ui_language),
      onClose = { closePanel() },
      modifier = Modifier.testTag(TagSettingsPanel),
      initialFocus = panelFocus,
    ) {
      val selected = UI_LOCALE_NAMES.indexOfFirst { it.first == uiLanguage }.coerceAtLeast(0)
      UI_LOCALE_NAMES.forEachIndexed { index, (code, name) ->
        PanelOption(
          text = name,
          selected = code == uiLanguage,
          onClick = { closePanel(); onUiLanguage(code) },
          modifier = Modifier
            .testTag(settingsOptionTag("ui", code))
            .then(if (index == selected) Modifier.focusRequester(panelFocus) else Modifier),
        )
      }
    }
    SettingsPanel.AudioLanguage -> ContentLanguagePanel(
      title = stringResource(R.string.settings_audio_language),
      languages = languages,
      current = state.audioLanguage,
      uiLanguage = uiLanguage,
      kind = "audio",
      noneText = stringResource(R.string.settings_audio_fallback_none),
      panelFocus = panelFocus,
      onClose = { closePanel() },
      onPick = { closePanel(); onAudioLanguage(it) },
    )
    SettingsPanel.SecondAudioLanguage -> ContentLanguagePanel(
      title = stringResource(R.string.settings_audio_fallback),
      languages = languages,
      current = secondAudio,
      uiLanguage = uiLanguage,
      kind = "audio2",
      noneText = stringResource(R.string.settings_audio_fallback_none),
      panelFocus = panelFocus,
      onClose = { closePanel() },
      onPick = { closePanel(); onSecondAudioLanguage(it) },
      leadingNone = true,
    )
    SettingsPanel.SubtitleLanguage -> ContentLanguagePanel(
      title = stringResource(R.string.settings_subtitle_language),
      languages = languages,
      current = state.subtitleLanguage,
      uiLanguage = uiLanguage,
      kind = "subtitle",
      noneText = stringResource(R.string.settings_subtitle_fallback_none),
      panelFocus = panelFocus,
      onClose = { closePanel() },
      onPick = { closePanel(); onSubtitleLanguage(it) },
    )
    SettingsPanel.SecondSubtitleLanguage -> ContentLanguagePanel(
      title = stringResource(R.string.settings_subtitle_fallback),
      languages = languages,
      current = secondSubtitle,
      uiLanguage = uiLanguage,
      kind = "subtitle2",
      noneText = stringResource(R.string.settings_subtitle_fallback_none),
      panelFocus = panelFocus,
      onClose = { closePanel() },
      onPick = { closePanel(); onSecondSubtitleLanguage(it) },
      leadingNone = true,
    )
    SettingsPanel.SubtitleStyle -> SubtitleStylePanel(
      styles = state.subtitleStyles,
      onChange = onSubtitleStyles,
      onClose = { closePanel() },
      panelFocus = panelFocus,
    )
    SettingsPanel.StreamSort -> StreamSortPanel(
      profiles = sourceProfiles,
      current = state.streamSort,
      panelFocus = panelFocus,
      onClose = { closePanel() },
      onPick = { closePanel(); onStreamSort(it) },
    )
    SettingsPanel.StreamSortAway -> StreamSortAwayPanel(
      profiles = sourceProfiles,
      current = state.streamSortAway,
      panelFocus = panelFocus,
      onClose = { closePanel() },
      onPick = { closePanel(); onStreamSortAway(it) },
    )
    SettingsPanel.DeviceName -> DeviceNamePanel(
      current = deviceName,
      panelFocus = panelFocus,
      onClose = { closePanel() },
      onSave = onDeviceName,
    )
    SettingsPanel.DeviceStreamSort -> DeviceStreamSortPanel(
      profiles = sourceProfiles,
      current = validDeviceStreamSort,
      panelFocus = panelFocus,
      onClose = { closePanel() },
      onPick = { closePanel(); onDeviceStreamSort(it) },
    )
    SettingsPanel.DeviceStreamSortAway -> DeviceStreamSortAwayPanel(
      profiles = sourceProfiles,
      current = validDeviceStreamSortAway,
      panelFocus = panelFocus,
      onClose = { closePanel() },
      onPick = { closePanel(); onDeviceStreamSortAway(it) },
    )
    SettingsPanel.StartView -> SidePanel(
      title = stringResource(R.string.settings_start_view),
      onClose = { closePanel() },
      modifier = Modifier.testTag(TagSettingsPanel),
      initialFocus = panelFocus,
    ) {
      val selected = START_VIEWS.indexOf(startView)
      START_VIEWS.forEachIndexed { index, view ->
        PanelOption(
          text = when (view) {
            "home" -> stringResource(R.string.nav_home)
            "library" -> stringResource(R.string.nav_library)
            else -> stringResource(R.string.nav_catalog)
          },
          selected = view == startView,
          onClick = { closePanel(); onStartView(view) },
          modifier = Modifier
            .testTag(settingsOptionTag("start", view))
            .then(if (index == selected) Modifier.focusRequester(panelFocus) else Modifier),
        )
      }
    }
    SettingsPanel.UpNext -> SidePanel(
      title = stringResource(R.string.settings_up_next_at),
      onClose = { closePanel() },
      modifier = Modifier.testTag(TagSettingsPanel),
      initialFocus = panelFocus,
    ) {
      val selected = UP_NEXT_VALUES.indexOf(upNextAt)
      UP_NEXT_VALUES.forEachIndexed { index, value ->
        PanelOption(
          text = upNextLabel(value),
          selected = value == upNextAt,
          onClick = { closePanel(); onUpNextAt(value) },
          modifier = Modifier
            .testTag(settingsOptionTag("upNext", value))
            .then(if (index == selected) Modifier.focusRequester(panelFocus) else Modifier),
        )
      }
    }
    SettingsPanel.StillWatching -> SidePanel(
      title = stringResource(R.string.settings_still_watching),
      onClose = { closePanel() },
      modifier = Modifier.testTag(TagSettingsPanel),
      initialFocus = panelFocus,
    ) {
      val selected = STILL_WATCHING_VALUES.indexOf(stillWatching)
      STILL_WATCHING_VALUES.forEachIndexed { index, value ->
        PanelOption(
          text = stillWatchingLabel(value),
          selected = value == stillWatching,
          onClick = { closePanel(); onStillWatching(value) },
          modifier = Modifier
            .testTag(settingsOptionTag("stillWatching", value))
            .then(if (index == selected) Modifier.focusRequester(panelFocus) else Modifier),
        )
      }
    }
    SettingsPanel.HomeLayout -> HomeLayoutPanel(
      state = homeLayout,
      onToggle = onToggleHomeRow,
      onMove = onMoveHomeRow,
      onMoveTop = onMoveTopHomeRow,
      onReset = onResetHomeLayout,
      onFlush = onFlushHomeLayout,
      onClose = { closePanel() },
      modifier = Modifier.testTag(TagSettingsPanel),
    )
    SettingsPanel.ClearHistory -> SidePanel(
      title = stringResource(R.string.settings_search_history),
      onClose = { closePanel() },
      modifier = Modifier.testTag(TagSettingsPanel),
      initialFocus = panelFocus,
    ) {
      Text(stringResource(R.string.settings_search_history_confirm), color = Tokens.Muted, fontSize = 12.sp, lineHeight = 17.sp)
      Spacer(Modifier.height(4.dp))
      Row(horizontalArrangement = Arrangement.spacedBy(9.dp)) {
        FocusButton(
          text = stringResource(R.string.common_cancel),
          onClick = { closePanel() },
          modifier = Modifier.focusRequester(panelFocus).testTag(TagSettingsClearHistoryCancel),
        )
        FocusButton(
          text = stringResource(R.string.settings_clear_search_history),
          onClick = {
            // The row that opened the panel goes with the history.
            returnFocus = hideSpoilersFocus
            closePanel()
            onClearSearchHistory()
          },
          kind = FocusButtonKind.Primary,
          modifier = Modifier.testTag(TagSettingsClearHistoryConfirm),
        )
      }
    }
    SettingsPanel.Trakt -> TraktPanel(
      state = traktState,
      onClose = { closePanel() },
      onConnect = onConnectTrakt,
      onCancelConnect = onCancelTraktConnect,
      onSync = onSyncTrakt,
      onAskDisconnect = onAskDisconnectTrakt,
      onCancelDisconnect = onCancelDisconnectTrakt,
      onConfirmDisconnect = onConfirmDisconnectTrakt,
      modifier = Modifier.testTag(TagSettingsPanel),
    )
  }
}

/**
 * The one update action: it checks, says how that went, and becomes the install once there is
 * something to install. A single row, so focus stays put while the state moves under the D-pad, and
 * a function of its own, because SettingsScreen is near ART's size limit.
 */
@Composable
private fun UpdateActionRow(
  state: UpdateState,
  check: UpdateCheck?,
  installBlocked: Boolean,
  onCheck: () -> Unit,
  onInstall: () -> Unit,
) {
  val installable = check?.result != UpdateCheck.INVALID && (
    state is UpdateState.Ready || state is UpdateState.NeedsConfirmation || state is UpdateState.Installing ||
      state is UpdateState.Failed && state.failure == UpdateFailure.Install
    )
  val version = state.versionOrNull().orEmpty()
  DiagnosticsRow(
    label = if (installable) stringResource(R.string.tv_update_install, version) else stringResource(R.string.tv_update_check_now),
    note = when {
      check?.result == UpdateCheck.INVALID -> stringResource(R.string.tv_update_invalid_version)
      state is UpdateState.Installing -> stringResource(R.string.tv_update_installing, version)
      installable && installBlocked -> stringResource(R.string.tv_update_permission)
      state is UpdateState.Ready && state.silent ->
        stringResource(R.string.tv_update_install_silent_note) + " " + stringResource(R.string.tv_update_ready_silent)
      state is UpdateState.Ready || state is UpdateState.NeedsConfirmation ->
        stringResource(R.string.tv_update_install_confirm_note)
      check?.result == UpdateCheck.CHECKING -> stringResource(R.string.tv_update_checking)
      state is UpdateState.Downloading -> stringResource(R.string.tv_update_downloading, version)
      // A failure stands until a later check answers; an unreachable server is the newer news.
      check?.result == UpdateCheck.UNAVAILABLE && !installable -> stringResource(R.string.tv_update_unreachable)
      state is UpdateState.Failed -> when (state.failure) {
        UpdateFailure.Install -> stringResource(R.string.tv_update_failed_install, version)
        UpdateFailure.Download -> stringResource(R.string.tv_update_network)
        UpdateFailure.Storage -> stringResource(R.string.tv_update_storage)
        UpdateFailure.Verify -> stringResource(R.string.tv_update_verify)
        UpdateFailure.NotPublished -> stringResource(R.string.tv_update_unpublished)
      }
      check?.result == UpdateCheck.OK -> stringResource(R.string.tv_update_no_update)
      else -> ""
    },
    value = null,
    onClick = if (installable) onInstall else onCheck,
    modifier = Modifier.testTag(TagSettingsRowUpdateAction),
  )
}

@Composable
private fun DeviceNamePanel(
  current: String?,
  panelFocus: FocusRequester,
  onClose: () -> Unit,
  onSave: (String?) -> Unit,
) {
  var draft by remember(current) { mutableStateOf(current.orEmpty()) }
  val fieldFocus = remember { FocusRequester() }
  SidePanel(
    title = stringResource(R.string.settings_device_name),
    onClose = onClose,
    modifier = Modifier.testTag(TagSettingsPanel),
    initialFocus = fieldFocus,
  ) {
    TvTextField(
      label = stringResource(R.string.settings_device_name),
      value = draft,
      onValueChange = { draft = it },
      testTag = TagSettingsDeviceNameInput,
      inputTestTag = TagSettingsDeviceNameText,
      surfaceRequester = fieldFocus,
    )
    Text(
      stringResource(R.string.settings_device_name_hint),
      color = Tokens.Muted,
      fontSize = 11.sp,
      lineHeight = 15.sp,
    )
    Row(horizontalArrangement = Arrangement.spacedBy(9.dp)) {
      FocusButton(
        text = stringResource(R.string.tv_settings_device_name_clear),
        onClick = {
          onSave(null)
          onClose()
        },
        modifier = Modifier.focusRequester(panelFocus).testTag(TagSettingsDeviceNameClear),
      )
      FocusButton(
        text = stringResource(R.string.tv_settings_device_name_save),
        onClick = {
          onSave(draft.trim().ifBlank { null })
          onClose()
        },
        kind = FocusButtonKind.Primary,
        modifier = Modifier.testTag(TagSettingsDeviceNameSave),
      )
    }
  }
}

private fun nextIdleScreenMinutes(current: Int): Int {
  val choices = TvPreferences.IDLE_SCREEN_CHOICES
  return choices[(choices.indexOf(current) + 1) % choices.size]
}

@Composable
private fun upNextLabel(value: String): String = when (value) {
  "end" -> stringResource(R.string.settings_up_next_end)
  "pct97" -> stringResource(R.string.settings_up_next_percent, 97)
  "pct98" -> stringResource(R.string.settings_up_next_percent, 98)
  "pct99" -> stringResource(R.string.settings_up_next_percent, 99)
  "sec30" -> stringResource(R.string.settings_up_next_seconds, 30)
  "sec60" -> stringResource(R.string.settings_up_next_minutes, 1)
  "sec120" -> stringResource(R.string.settings_up_next_minutes, 2)
  else -> stringResource(R.string.settings_up_next_minutes, 3)
}

@Composable
private fun stillWatchingLabel(value: String): String =
  if (value == "off") stringResource(R.string.settings_still_watching_off)
  else stringResource(R.string.settings_still_watching_after, value)

@Composable
private fun ContentLanguagePanel(
  title: String,
  languages: List<LanguageDto>,
  current: String?,
  uiLanguage: String?,
  kind: String,
  panelFocus: FocusRequester,
  onClose: () -> Unit,
  onPick: (String) -> Unit,
  noneText: String,
  leadingNone: Boolean = false,
) {
  SidePanel(title = title, onClose = onClose, modifier = Modifier.testTag(TagSettingsPanel), initialFocus = panelFocus) {
    val selectedLanguage = languages.indexOfFirst { it.code == current }
    val selected = if (leadingNone && current == "none") 0 else selectedLanguage + if (leadingNone) 1 else 0
    if (leadingNone) {
      PanelOption(
        text = noneText,
        selected = current == "none",
        onClick = { onPick("none") },
        modifier = Modifier
          .testTag(settingsOptionTag(kind, "none"))
          .then(if (selected == 0) Modifier.focusRequester(panelFocus) else Modifier),
      )
    }
    languages.forEachIndexed { index, language ->
      val optionIndex = index + if (leadingNone) 1 else 0
      PanelOption(
        text = contentLanguageLabel(language.code, uiLanguage),
        selected = language.code == current,
        onClick = { onPick(language.code) },
        modifier = Modifier
          .testTag(settingsOptionTag(kind, language.code))
          .then(if (optionIndex == selected) Modifier.focusRequester(panelFocus) else Modifier),
      )
    }
  }
}

private data class StreamSortOption(val wire: String, val label: String)

/** Rules profiles by name, then the three fixed orders. A legacy `recommended` resolves to the first rule. */
@Composable
private fun streamSortOptions(profiles: List<SourceProfileDto>): List<StreamSortOption> = buildList {
  for (profile in profiles) {
    if (profile.id.isBlank()) continue
    add(StreamSortOption(Streams.StreamSort.Rule(profile.id).wire, ruleName(profile).ifBlank { profile.id }))
  }
  add(StreamSortOption(Streams.StreamSort.SizeDesc.wire, stringResource(R.string.sources_sort_largest)))
  add(StreamSortOption(Streams.StreamSort.SizeAsc.wire, stringResource(R.string.sources_sort_smallest)))
  add(StreamSortOption(Streams.StreamSort.Addon.wire, stringResource(R.string.sources_sort_addon)))
}

@Composable
private fun streamSortValue(sort: String?, profiles: List<SourceProfileDto>): String {
  val ids = profiles.map { it.id }.filter { it.isNotBlank() }
  return when (val resolved = Streams.resolveRuleSort(Streams.StreamSort.of(sort), ids)) {
    is Streams.StreamSort.Rule -> {
      val profile = profiles.firstOrNull { it.id == resolved.profileId }
      if (profile == null) resolved.profileId else ruleName(profile).ifBlank { profile.id }
    }
    Streams.StreamSort.SizeDesc -> stringResource(R.string.sources_sort_largest)
    Streams.StreamSort.SizeAsc -> stringResource(R.string.sources_sort_smallest)
    Streams.StreamSort.Addon -> stringResource(R.string.sources_sort_addon)
    Streams.StreamSort.FirstRule -> stringResource(R.string.sources_sort_recommended)
  }
}

@Composable
private fun StreamSortPanel(
  profiles: List<SourceProfileDto>,
  current: String?,
  panelFocus: FocusRequester,
  onClose: () -> Unit,
  onPick: (String) -> Unit,
) {
  val options = streamSortOptions(profiles)
  val ids = profiles.map { it.id }.filter { it.isNotBlank() }
  val resolved = Streams.resolveRuleSort(Streams.StreamSort.of(current), ids).wire
  val selected = options.indexOfFirst { it.wire == resolved }.let { if (it >= 0) it else 0 }
  SidePanel(
    title = stringResource(R.string.settings_stream_sort),
    onClose = onClose,
    modifier = Modifier.testTag(TagSettingsPanel),
    initialFocus = panelFocus,
  ) {
    options.forEachIndexed { index, option ->
      PanelOption(
        text = option.label,
        selected = option.wire == resolved,
        onClick = { onPick(option.wire) },
        modifier = Modifier
          .testTag(settingsOptionTag("sort", option.wire))
          .then(if (index == selected) Modifier.focusRequester(panelFocus) else Modifier),
      )
    }
  }
}

@Composable
private fun StreamSortAwayPanel(
  profiles: List<SourceProfileDto>,
  current: String?,
  panelFocus: FocusRequester,
  onClose: () -> Unit,
  onPick: (String) -> Unit,
) {
  val options = streamSortOptions(profiles)
  val normalized = current?.takeIf { it.isNotBlank() }
  val currentIndex = options.indexOfFirst { it.wire == normalized }
  val selectedIndex = when {
    normalized == null -> 0
    currentIndex >= 0 -> currentIndex + 1
    options.isNotEmpty() -> 1
    else -> 0
  }
  SidePanel(
    title = stringResource(R.string.settings_stream_sort_away),
    onClose = onClose,
    modifier = Modifier.testTag(TagSettingsPanel),
    initialFocus = panelFocus,
  ) {
    PanelOption(
      text = stringResource(R.string.settings_stream_sort_away_same),
      selected = normalized == null,
      onClick = { onPick("") },
      modifier = Modifier
        .testTag(settingsOptionTag("away-sort", "same"))
        .then(if (selectedIndex == 0) Modifier.focusRequester(panelFocus) else Modifier),
    )
    options.forEachIndexed { index, option ->
      PanelOption(
        text = option.label,
        selected = option.wire == normalized,
        onClick = { onPick(option.wire) },
        modifier = Modifier
          .testTag(settingsOptionTag("away-sort", option.wire))
          .then(if (index + 1 == selectedIndex) Modifier.focusRequester(panelFocus) else Modifier),
      )
    }
  }
}

@Composable
private fun DeviceStreamSortPanel(
  profiles: List<SourceProfileDto>,
  current: String?,
  panelFocus: FocusRequester,
  onClose: () -> Unit,
  onPick: (String?) -> Unit,
) {
  val options = streamSortOptions(profiles)
  val currentIndex = options.indexOfFirst { it.wire == current }
  val selectedIndex = when {
    current == null -> 0
    currentIndex >= 0 -> currentIndex + 1
    options.isNotEmpty() -> 1
    else -> 0
  }
  SidePanel(
    title = stringResource(R.string.settings_stream_sort_device),
    onClose = onClose,
    modifier = Modifier.testTag(TagSettingsPanel),
    initialFocus = panelFocus,
  ) {
    PanelOption(
      text = stringResource(R.string.settings_stream_sort_device_account),
      selected = current == null,
      onClick = { onPick(null) },
      modifier = Modifier
        .testTag(settingsOptionTag("device-sort", "account"))
        .then(if (selectedIndex == 0) Modifier.focusRequester(panelFocus) else Modifier),
    )
    options.forEachIndexed { index, option ->
      PanelOption(
        text = option.label,
        selected = option.wire == current,
        onClick = { onPick(option.wire) },
        modifier = Modifier
          .testTag(settingsOptionTag("device-sort", option.wire))
          .then(if (index + 1 == selectedIndex) Modifier.focusRequester(panelFocus) else Modifier),
      )
    }
  }
}

@Composable
private fun DeviceStreamSortAwayPanel(
  profiles: List<SourceProfileDto>,
  current: String?,
  panelFocus: FocusRequester,
  onClose: () -> Unit,
  onPick: (String?) -> Unit,
) {
  val options = streamSortOptions(profiles)
  val currentIndex = options.indexOfFirst { it.wire == current }
  val selectedIndex = when {
    current == null -> 0
    currentIndex >= 0 -> currentIndex + 1
    options.isNotEmpty() -> 1
    else -> 0
  }
  SidePanel(
    title = stringResource(R.string.settings_stream_sort_away_device),
    onClose = onClose,
    modifier = Modifier.testTag(TagSettingsPanel),
    initialFocus = panelFocus,
  ) {
    PanelOption(
      text = stringResource(R.string.settings_stream_sort_device_account),
      selected = current == null,
      onClick = { onPick(null) },
      modifier = Modifier
        .testTag(settingsOptionTag("device-away-sort", "account"))
        .then(if (selectedIndex == 0) Modifier.focusRequester(panelFocus) else Modifier),
    )
    options.forEachIndexed { index, option ->
      PanelOption(
        text = option.label,
        selected = option.wire == current,
        onClick = { onPick(option.wire) },
        modifier = Modifier
          .testTag(settingsOptionTag("device-away-sort", option.wire))
          .then(if (index + 1 == selectedIndex) Modifier.focusRequester(panelFocus) else Modifier),
      )
    }
  }
}

/** Localizes a content language from its code, the way the web's `languageName` does. */
fun contentLanguageLabel(code: String, uiLanguage: String?): String {
  val display = Locale.forLanguageTag(uiLanguage ?: "en")
  val label = Locale.forLanguageTag(code).getDisplayLanguage(display)
  if (label.isBlank()) return code.uppercase(Locale.ROOT)
  return label.replaceFirstChar { if (it.isLowerCase()) it.titlecase(display) else it.toString() }
}

/** The language's name as it reads inside a sentence: "angličtina" in Czech, "English" in English. */
fun inlineContentLanguageLabel(code: String, uiLanguage: String?): String {
  val label = Locale.forLanguageTag(code).getDisplayLanguage(Locale.forLanguageTag(uiLanguage ?: "en"))
  return label.ifBlank { code.uppercase(Locale.ROOT) }
}

/** Moves the focus on [key] and keeps the press. A focus change cancelled in `onExit` leaves the press
 *  unanswered, and the frame around the settings would take the same Left on to the rail. */
private fun KeyEvent.moves(key: Key, focus: () -> Unit): Boolean {
  if (this.key != key || type != KeyEventType.KeyDown) return false
  runCatching(focus)
  return true
}

/** The rows of the open section. Each section starts at its top, so the scroll is its own. */
@Composable
private fun SectionRows(focusRequester: FocusRequester, content: @Composable ColumnScope.() -> Unit) {
  Column(
    modifier = Modifier
      .fillMaxSize()
      .verticalScroll(rememberScrollState())
      .focusRequester(focusRequester)
      .focusGroup()
      .padding(bottom = Tokens.SafeY),
    verticalArrangement = Arrangement.spacedBy(6.dp),
    content = content,
  )
}

/** One section in the list. Focus alone opens it beside the list; OK and Right step into its rows. */
@Composable
private fun SectionItem(text: String, selected: Boolean, onFocused: () -> Unit, onClick: () -> Unit, modifier: Modifier = Modifier) {
  val shape = RoundedCornerShape(8.dp)
  Surface(
    selected = selected,
    onClick = onClick,
    modifier = modifier.fillMaxWidth().onFocusChanged { if (it.isFocused) onFocused() },
    shape = SelectableSurfaceDefaults.shape(shape = shape),
    colors = SelectableSurfaceDefaults.colors(
      containerColor = Color.Transparent,
      contentColor = Tokens.Muted,
      focusedContainerColor = Tokens.Panel2,
      focusedContentColor = Tokens.Text,
      pressedContainerColor = Tokens.Panel2,
      pressedContentColor = Tokens.Text,
      selectedContainerColor = Tokens.Panel,
      selectedContentColor = Tokens.Text,
      focusedSelectedContainerColor = Tokens.Panel2,
      focusedSelectedContentColor = Tokens.Text,
      pressedSelectedContainerColor = Tokens.Panel2,
      pressedSelectedContentColor = Tokens.Text,
    ),
    scale = SelectableSurfaceDefaults.scale(focusedScale = 1f, pressedScale = 1f, focusedSelectedScale = 1f, pressedSelectedScale = 1f),
    border = SelectableSurfaceDefaults.border(
      border = Border.None,
      focusedBorder = Border(BorderStroke(1.5.dp, Tokens.Accent2), shape = shape),
      focusedSelectedBorder = Border(BorderStroke(1.5.dp, Tokens.Accent2), shape = shape),
    ),
  ) {
    Box(Modifier.fillMaxWidth().heightIn(min = 44.dp).padding(horizontal = 14.dp, vertical = 4.dp), contentAlignment = Alignment.CenterStart) {
      Text(text, fontSize = 14.sp, lineHeight = 17.sp, fontWeight = FontWeight.SemiBold, maxLines = 2, overflow = TextOverflow.Ellipsis)
    }
  }
}

@Composable
private fun SettingsRow(
  label: String,
  value: String,
  onClick: () -> Unit,
  modifier: Modifier = Modifier,
  note: String? = null,
) {
  val shape = RoundedCornerShape(8.dp)
  Surface(
    onClick = onClick,
    modifier = modifier.fillMaxWidth().then(if (note == null) Modifier.height(44.dp) else Modifier),
    shape = ClickableSurfaceDefaults.shape(shape = shape),
    colors = ClickableSurfaceDefaults.colors(
      containerColor = Color.Transparent,
      contentColor = Tokens.Text,
      focusedContainerColor = Tokens.Panel2,
      focusedContentColor = Tokens.Text,
      pressedContainerColor = Tokens.Panel2,
      pressedContentColor = Tokens.Text,
    ),
    scale = ClickableSurfaceDefaults.scale(focusedScale = 1f, pressedScale = 1f),
    border = ClickableSurfaceDefaults.border(
      border = Border.None,
      focusedBorder = Border(BorderStroke(1.5.dp, Tokens.Accent2), shape = shape),
    ),
  ) {
    if (note == null) {
      Row(
        modifier = Modifier.fillMaxSize().padding(horizontal = 16.dp),
        verticalAlignment = Alignment.CenterVertically,
      ) {
        Text(label, modifier = Modifier.weight(LabelShare), color = Tokens.Text, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, lineHeight = 17.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
        Text(value, modifier = Modifier.weight(1f, fill = false), color = Tokens.Muted, fontSize = 13.sp, lineHeight = 16.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
        Spacer(Modifier.width(10.dp))
        Chevron()
      }
    } else {
      Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
          Text(label, modifier = Modifier.weight(LabelShare), color = Tokens.Text, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, lineHeight = 17.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
          Text(value, modifier = Modifier.weight(1f, fill = false), color = Tokens.Muted, fontSize = 13.sp, lineHeight = 16.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
          Spacer(Modifier.width(10.dp))
          Chevron()
        }
        Text(note, color = Tokens.Muted, fontSize = 11.sp, lineHeight = 15.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
      }
    }
  }
}

/** A device-local switch: OK flips it in place, with no panel and nothing sent to the server. */
@Composable
private fun ToggleRow(
  label: String,
  note: String,
  value: String,
  onToggle: () -> Unit,
  modifier: Modifier = Modifier,
) {
  var focused by remember { mutableStateOf(false) }
  val shape = RoundedCornerShape(8.dp)
  Column(
    modifier = modifier
      .fillMaxWidth()
      .heightIn(min = 56.dp)
      // Observes the row's own focus target, so it has to sit before `focusable()`.
      .onFocusChanged { focused = it.isFocused }
      .focusable()
      .semantics(mergeDescendants = true) {}
      .onPreviewKeyEvent { event ->
        event.onOk(onToggle)
      }
      .then(if (focused) Modifier.background(Tokens.Panel2, shape).border(1.5.dp, Tokens.Accent2, shape) else Modifier)
      .padding(horizontal = 16.dp, vertical = 8.dp),
    verticalArrangement = Arrangement.spacedBy(2.dp, Alignment.CenterVertically),
  ) {
    Row(verticalAlignment = Alignment.CenterVertically) {
      Text(label, modifier = Modifier.weight(LabelShare), color = Tokens.Text, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, lineHeight = 17.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
      Text(value, modifier = Modifier.weight(1f, fill = false), color = Tokens.Muted, fontSize = 13.sp, lineHeight = 16.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
      ChevronSpace()
    }
    if (note.isNotBlank()) {
      Text(note, color = Tokens.Muted, fontSize = 11.sp, lineHeight = 15.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
    }
  }
}

/** An action with a note under its label: OK posts the app's diagnostics buffer to the server. */
@Composable
private fun DiagnosticsRow(
  label: String,
  note: String,
  value: String?,
  onClick: () -> Unit,
  modifier: Modifier = Modifier,
) {
  val shape = RoundedCornerShape(8.dp)
  Surface(
    onClick = onClick,
    modifier = modifier.fillMaxWidth(),
    shape = ClickableSurfaceDefaults.shape(shape = shape),
    colors = ClickableSurfaceDefaults.colors(
      containerColor = Color.Transparent,
      contentColor = Tokens.Text,
      focusedContainerColor = Tokens.Panel2,
      focusedContentColor = Tokens.Text,
      pressedContainerColor = Tokens.Panel2,
      pressedContentColor = Tokens.Text,
    ),
    scale = ClickableSurfaceDefaults.scale(focusedScale = 1f, pressedScale = 1f),
    border = ClickableSurfaceDefaults.border(
      border = Border.None,
      focusedBorder = Border(BorderStroke(1.5.dp, Tokens.Accent2), shape = shape),
    ),
  ) {
    Row(
      modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(horizontal = 16.dp, vertical = 4.dp),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Text(label, color = Tokens.Text, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, lineHeight = 17.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
        Text(note, color = Tokens.Muted, fontSize = 11.sp, lineHeight = 15.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
      }
      if (value != null) {
        Text(value, color = Tokens.Muted, fontSize = 13.sp, textAlign = TextAlign.End, maxLines = 1, overflow = TextOverflow.Ellipsis)
      }
    }
  }
}

/** A row the viewer cannot focus: a fact about the device, not a choice. */
@Composable
private fun InfoRow(
  label: String,
  value: String,
  note: String,
  modifier: Modifier = Modifier,
  noteColor: Color = Tokens.Muted,
) {
  Column(modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
    Row(verticalAlignment = Alignment.CenterVertically) {
      Text(label, modifier = Modifier.weight(LabelShare), color = Tokens.Muted, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, maxLines = 1)
      Text(value, modifier = Modifier.weight(1f, fill = false), color = Tokens.Muted, fontSize = 13.sp, lineHeight = 16.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
      ChevronSpace()
    }
    if (note.isNotBlank()) {
      Text(note, color = noteColor, fontSize = 11.sp, lineHeight = 15.sp, modifier = Modifier.testTag("settings_note_$label"))
    }
  }
}

/** The room a chevron and its gap take, so a row without one keeps its value in the same column. */
@Composable
private fun ChevronSpace() {
  Spacer(Modifier.width(24.dp))
}

@Composable
private fun Chevron() {
  androidx.tv.material3.Icon(
    ChevronIcon,
    contentDescription = null,
    tint = Tokens.Muted,
    modifier = Modifier.size(14.dp),
  )
}

private val ChevronIcon: ImageVector = ImageVector.Builder(
  name = "Chevron",
  defaultWidth = 24.dp,
  defaultHeight = 24.dp,
  viewportWidth = 24f,
  viewportHeight = 24f,
).apply {
  path(
    stroke = SolidColor(Color.White),
    strokeLineWidth = 2f,
    strokeLineCap = StrokeCap.Round,
    strokeLineJoin = StrokeJoin.Round,
  ) {
    moveTo(9f, 5f)
    lineTo(16f, 12f)
    lineTo(9f, 19f)
  }
}.build()
