package cz.stremiooffline.tv.ui.settings

import cz.stremiooffline.tv.ui.detail.SpoilerSetting
import cz.stremiooffline.tv.ui.home.ResumeOpenSetting
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import cz.stremiooffline.tv.data.ApiError
import cz.stremiooffline.tv.data.ApiFailure
import cz.stremiooffline.tv.data.ClientLogBundleDto
import cz.stremiooffline.tv.data.HomeLayoutDto
import cz.stremiooffline.tv.data.LanguageDto
import cz.stremiooffline.tv.data.SearchStateDto
import cz.stremiooffline.tv.data.SettingsResponse
import cz.stremiooffline.tv.data.SourceProfileDto
import cz.stremiooffline.tv.data.SubtitleStyleDto
import cz.stremiooffline.tv.data.TvApi
import cz.stremiooffline.tv.diagnostics.AppLog
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/** The personal settings the Settings screen shows and edits. */
data class SettingsState(
  val uiLanguage: String? = null,
  val audioLanguage: String? = null,
  val secondAudioLanguage: String? = null,
  val subtitleLanguage: String? = null,
  val secondSubtitleLanguage: String? = null,
  val subtitleMenuPreferredOnly: Boolean = false,
  /** Wire value of the account's default source order: `rule:<id>`, a fixed order, or legacy `recommended`. */
  val streamSort: String? = null,
  val streamSortAway: String? = null,
  val startView: String? = null,
  val upNextAt: String? = null,
  val stillWatching: String? = null,
  val skipSegmentsAuto: Boolean = false,
  val subtitleAutoSync: Boolean = false,
  val hideSpoilers: Boolean = false,
  val skipBackSubtitles: Boolean = true,
  /** A Continue watching card plays at once instead of opening its detail. */
  val resumePlays: Boolean = false,
  /** The account's saved subtitle looks, shown and edited in the Subtitle appearance panel. */
  val subtitleStyles: SubtitleStyles = SubtitleStyles(),
  val serverVersion: String? = null,
  /** The last write that failed; the screen shows it and the row already holds the old value. */
  val error: ApiFailure? = null,
)

/** The base subtitle look and the one for HDR video; null is "not saved" (default, or follow the base). */
data class SubtitleStyles(val sdr: SubtitleStyleDto? = null, val hdr: SubtitleStyleDto? = null)

/** What the Send diagnostics row shows after OK. */
sealed interface DiagnosticsState {
  data object Idle : DiagnosticsState
  data object Sending : DiagnosticsState
  data class Sent(val id: String) : DiagnosticsState
  /** The failure the row explains: the server's own message when it sent one, the kind otherwise. */
  data class Failed(val failure: ApiFailure, val serverMessage: String? = null) : DiagnosticsState
}

/** One row of the personal Home arrangement: what it is, what it is called and whether Home draws it. */
data class HomeLayoutRow(
  val id: String,
  val kind: String,
  val label: String,
  val shown: Boolean,
)

/** The personal Home arrangement the settings panel edits. */
sealed interface HomeLayoutState {
  /** Still asking `GET /api/home/layout`. */
  data object Loading : HomeLayoutState

  /** The server has no `/api/home/layout` (an older one): the Settings row says so and does nothing. */
  data object Unavailable : HomeLayoutState

  data class Ready(
    val rows: List<HomeLayoutRow>,
    val layout: HomeLayoutDto,
    /** Bumped by every edit, so the panel restarts its debounce. */
    val changeSeq: Int = 0,
    /** Set by a rejected write: the panel shows it and the rows are back where the server had them. */
    val failure: ApiFailure? = null,
    val message: String? = null,
  ) : HomeLayoutState
}

/**
 * Reads the account's own preferences and writes one field at a time. The interface language is
 * also handed to [onLocale] so the app switches at once; the PATCH and the locale change are two
 * halves of the same choice.
 */
class SettingsViewModel(
  private val api: TvApi,
  private val onLocale: (String) -> Unit,
) : ViewModel() {

  var state by mutableStateOf(SettingsState())
    private set

  var languages by mutableStateOf(emptyList<LanguageDto>())
    private set

  /** Rules profiles `GET /api/source-profiles` offers, in the order the source-order picker lists them. */
  var sourceProfiles by mutableStateOf(emptyList<SourceProfileDto>())
    private set

  var diagnostics by mutableStateOf<DiagnosticsState>(DiagnosticsState.Idle)
    private set

  var homeLayout by mutableStateOf<HomeLayoutState>(HomeLayoutState.Loading)
    private set

  /** The account's search history, read for the Clear search history row; null until it is known. */
  var searchState by mutableStateOf<SearchStateDto?>(null)
    private set

  /** Counts the clears that landed; the screen shows the shell's notice once per clear. */
  var historyCleared by mutableStateOf(0)
    private set

  /** The last arrangement the server accepted, so a rejected write can go back to it. */
  private var savedHomeRows: List<HomeLayoutRow> = emptyList()
  private var savedHomeLayout: HomeLayoutDto = HomeLayoutDto()
  private var pendingHomeLayout: HomeLayoutDto? = null
  private var hasPendingHomeLayout = false
  /** The arrangement that arrived while a PATCH was in flight; only the newest one is kept. */
  private var queuedHomeLayout: HomeLayoutDto? = null
  private var hasQueuedHomeLayout = false
  private var homeSaveJob: Job? = null

  init {
    viewModelScope.launch {
      val settings = runCatching { api.settings() }.getOrNull()
      // The looks are usable as soon as they are known, not after the slower reads below.
      state = state.copy(subtitleStyles = subtitleStylesAfterRead(settings))
      languages = runCatching { api.languages() }.getOrDefault(emptyList())
      sourceProfiles = runCatching { api.sourceProfiles() }.getOrDefault(emptyList())
      val version = runCatching { api.serverVersion() }.getOrNull()
      state = SettingsState(
        uiLanguage = settings?.uiLanguage,
        audioLanguage = settings?.audioLanguage,
        secondAudioLanguage = settings?.secondAudioLanguage,
        subtitleLanguage = settings?.subtitleLanguage,
        secondSubtitleLanguage = settings?.secondSubtitleLanguage,
        subtitleMenuPreferredOnly = settings?.subtitleMenuPreferredOnly ?: false,
        streamSort = settings?.streamSort,
        streamSortAway = settings?.streamSortAway,
        startView = settings?.startView,
        upNextAt = settings?.upNextAt,
        stillWatching = settings?.stillWatching,
        skipSegmentsAuto = settings?.skipSegmentsAuto ?: false,
        subtitleAutoSync = settings?.subtitleAutoSync ?: false,
        hideSpoilers = (settings?.hideSpoilers ?: false).also { if (settings != null) SpoilerSetting.lastKnown = it },
        skipBackSubtitles = settings?.skipBackSubtitles ?: true,
        resumePlays = resumeAfterRead(settings),
        subtitleStyles = subtitleStylesAfterRead(settings),
        serverVersion = version,
      )
    }
    viewModelScope.launch { loadHomeLayout() }
    viewModelScope.launch {
      searchState = try {
        api.searchState()
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (_: ApiError) {
        null
      }
    }
  }

  /** Empties the account's search history, shared with the web. */
  fun clearSearchHistory() {
    viewModelScope.launch {
      val next = try {
        api.clearSearchHistory()
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (_: ApiError) {
        return@launch
      }
      searchState = next
      historyCleared += 1
    }
  }

  /** Reads the arrangement again; the panel asks for this as it opens, so a layout changed on the
   *  web or on another device is never shown stale for the rest of the session. */
  fun refreshHomeLayout() {
    // A write in flight or waiting lands in a moment; reading past it could show it half-applied.
    if (hasPendingHomeLayout || hasQueuedHomeLayout || homeSaveJob?.isActive == true) return
    viewModelScope.launch { loadHomeLayout() }
  }

  /** Reads everything the account may arrange. Only a server without the route offers nothing;
   *  any other failure keeps what the server last accepted and says why, to be retried. */
  private suspend fun loadHomeLayout(failure: ApiFailure? = null, message: String? = null) {
    homeLayout = try {
      val answer = api.homeLayout()
      val rows = answer.rows.filter { it.added }.map { HomeLayoutRow(it.id, it.kind, it.label, it.shown) }
      savedHomeRows = rows
      savedHomeLayout = answer.layout
      HomeLayoutState.Ready(rows = rows, layout = answer.layout, failure = failure, message = message)
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (error: ApiError) {
      if (error.failure == ApiFailure.NotFound) {
        HomeLayoutState.Unavailable
      } else {
        HomeLayoutState.Ready(
          rows = savedHomeRows,
          layout = savedHomeLayout,
          failure = failure ?: error.failure,
          message = message ?: error.serverMessage,
        )
      }
    }
  }

  /** The show/hide action flips the row's mark; `confirm` is the same switch and nothing more. */
  fun toggleHomeRow(id: String) {
    val ready = homeLayout as? HomeLayoutState.Ready ?: return
    val hidden = ready.layout.hidden.toMutableList()
    if (!hidden.remove(id)) hidden.add(id)
    val rows = ready.rows.map { if (it.id == id) it.copy(shown = !it.shown) else it }
    draftHomeLayout(ready.copy(rows = rows, layout = ready.layout.copy(hidden = hidden), failure = null, message = null), clear = false)
  }

  /** One step up or down: the row changes places and the order travels with it. */
  fun moveHomeRow(id: String, delta: Int) {
    val ready = homeLayout as? HomeLayoutState.Ready ?: return
    val order = ready.layout.order.toMutableList()
    val from = order.indexOf(id)
    if (from < 0) return
    val to = (from + delta).coerceIn(0, order.size - 1)
    if (to == from) return
    order.removeAt(from)
    order.add(to, id)
    applyHomeOrder(ready, order)
  }

  /** "Move to the top": the row goes to the front of the arrangement. */
  fun moveHomeRowToTop(id: String) {
    val ready = homeLayout as? HomeLayoutState.Ready ?: return
    val order = ready.layout.order.toMutableList()
    val from = order.indexOf(id)
    if (from <= 0) return
    order.removeAt(from)
    order.add(0, id)
    applyHomeOrder(ready, order)
  }

  private fun applyHomeOrder(ready: HomeLayoutState.Ready, order: List<String>) {
    val rows = order.mapNotNull { id -> ready.rows.firstOrNull { it.id == id } }
    draftHomeLayout(ready.copy(rows = rows, layout = ready.layout.copy(order = order), failure = null, message = null), clear = false)
  }

  /** Reset to default clears the whole arrangement with a `null`. */
  fun resetHomeLayout() {
    val ready = homeLayout as? HomeLayoutState.Ready ?: return
    val rows = ready.rows.map { it.copy(shown = true) }
    draftHomeLayout(ready.copy(rows = rows, layout = HomeLayoutDto(), failure = null, message = null), clear = true)
  }

  private fun draftHomeLayout(next: HomeLayoutState.Ready, clear: Boolean) {
    homeLayout = next.copy(changeSeq = next.changeSeq + 1)
    pendingHomeLayout = if (clear) null else next.layout
    hasPendingHomeLayout = true
  }

  /** Sends whatever an edit left waiting: the panel calls this once the edits stop and as it
   *  closes. One PATCH is in flight at a time; a newer arrangement replaces whatever is still
   *  waiting, so the last edit always lands last. */
  fun flushHomeLayout() {
    if (!hasPendingHomeLayout) return
    val layout = pendingHomeLayout
    val rows = (homeLayout as? HomeLayoutState.Ready)?.rows ?: savedHomeRows
    hasPendingHomeLayout = false
    pendingHomeLayout = null
    if (homeSaveJob?.isActive == true) {
      queuedHomeLayout = layout
      hasQueuedHomeLayout = true
      return
    }
    homeSaveJob = viewModelScope.launch { saveHomeLayout(layout, rows) }
  }

  private suspend fun saveHomeLayout(first: HomeLayoutDto?, firstRows: List<HomeLayoutRow>) {
    var layout = first
    var rows = firstRows
    while (true) {
      try {
        api.updateHomeLayout(layout)
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (error: ApiError) {
        // The edit that failed -- and any draft resting on it -- is gone; the read puts the
        // arrangement back where the server has it.
        hasQueuedHomeLayout = false
        queuedHomeLayout = null
        hasPendingHomeLayout = false
        pendingHomeLayout = null
        loadHomeLayout(failure = error.failure, message = error.serverMessage)
        return
      }
      // Nothing newer arrived while this PATCH was in flight: it was the last edit.
      if (!hasQueuedHomeLayout) {
        savedHomeRows = rows
        savedHomeLayout = layout ?: HomeLayoutDto()
        val ready = homeLayout as? HomeLayoutState.Ready ?: return
        homeLayout = ready.copy(failure = null, message = null)
        return
      }
      layout = queuedHomeLayout
      rows = (homeLayout as? HomeLayoutState.Ready)?.rows ?: rows
      hasQueuedHomeLayout = false
      queuedHomeLayout = null
    }
  }

  fun setUiLanguage(code: String) {
    val before = state.uiLanguage
    state = state.copy(uiLanguage = code, error = null)
    onLocale(code)
    viewModelScope.launch {
      try {
        val answer = api.updateSettings("uiLanguage", code)
        answer.uiLanguage?.let { state = state.copy(uiLanguage = it) }
      } catch (error: ApiError) {
        state = state.copy(uiLanguage = before, error = error.failure)
      }
    }
  }

  fun setAudioLanguage(code: String) {
    val before = state.audioLanguage
    state = state.copy(audioLanguage = code, error = null)
    viewModelScope.launch {
      try {
        val answer = api.updateSettings("audioLanguage", code)
        answer.audioLanguage?.let { state = state.copy(audioLanguage = it) }
      } catch (error: ApiError) {
        state = state.copy(audioLanguage = before, error = error.failure)
      }
    }
  }

  fun setSecondAudioLanguage(code: String) {
    val before = state.secondAudioLanguage
    state = state.copy(secondAudioLanguage = code, error = null)
    viewModelScope.launch {
      try {
        val answer = api.updateSettings("secondAudioLanguage", code)
        answer.secondAudioLanguage?.let { state = state.copy(secondAudioLanguage = it) }
      } catch (error: ApiError) {
        state = state.copy(secondAudioLanguage = before, error = error.failure)
      }
    }
  }

  fun setSubtitleLanguage(code: String) {
    val before = state.subtitleLanguage
    state = state.copy(subtitleLanguage = code, error = null)
    viewModelScope.launch {
      try {
        val answer = api.updateSettings("subtitleLanguage", code)
        answer.subtitleLanguage?.let { state = state.copy(subtitleLanguage = it) }
      } catch (error: ApiError) {
        state = state.copy(subtitleLanguage = before, error = error.failure)
      }
    }
  }

  fun setSecondSubtitleLanguage(code: String) {
    val before = state.secondSubtitleLanguage
    state = state.copy(secondSubtitleLanguage = code, error = null)
    viewModelScope.launch {
      try {
        val answer = api.updateSettings("secondSubtitleLanguage", code)
        answer.secondSubtitleLanguage?.let { state = state.copy(secondSubtitleLanguage = it) }
      } catch (error: ApiError) {
        state = state.copy(secondSubtitleLanguage = before, error = error.failure)
      }
    }
  }

  fun setStreamSort(value: String) {
    val before = state.streamSort
    state = state.copy(streamSort = value, error = null)
    viewModelScope.launch {
      try {
        val answer = api.updateSettings("streamSort", value)
        answer.streamSort?.let { state = state.copy(streamSort = it) }
      } catch (error: ApiError) {
        state = state.copy(streamSort = before, error = error.failure)
      }
    }
  }

  fun setStreamSortAway(value: String) {
    val before = state.streamSortAway
    state = state.copy(streamSortAway = value, error = null)
    viewModelScope.launch {
      try {
        val answer = api.updateSettings("streamSortAway", value)
        state = state.copy(streamSortAway = answer.streamSortAway)
      } catch (error: ApiError) {
        state = state.copy(streamSortAway = before, error = error.failure)
      }
    }
  }

  fun setStartView(view: String) {
    val before = state.startView
    state = state.copy(startView = view, error = null)
    viewModelScope.launch {
      try {
        val answer = api.updateSettings("startView", view)
        answer.startView?.let { state = state.copy(startView = it) }
      } catch (error: ApiError) {
        state = state.copy(startView = before, error = error.failure)
      }
    }
  }

  fun setUpNextAt(value: String) {
    val before = state.upNextAt
    state = state.copy(upNextAt = value, error = null)
    viewModelScope.launch {
      try {
        val answer = api.updateSettings("upNextAt", value)
        answer.upNextAt?.let { state = state.copy(upNextAt = it) }
      } catch (error: ApiError) {
        state = state.copy(upNextAt = before, error = error.failure)
      }
    }
  }

  fun setStillWatching(value: String) {
    val before = state.stillWatching
    state = state.copy(stillWatching = value, error = null)
    viewModelScope.launch {
      try {
        val answer = api.updateSettings("stillWatching", value)
        answer.stillWatching?.let { state = state.copy(stillWatching = it) }
      } catch (error: ApiError) {
        state = state.copy(stillWatching = before, error = error.failure)
      }
    }
  }

  fun toggleSkipSegmentsAuto() {
    val before = state.skipSegmentsAuto
    val next = !before
    state = state.copy(skipSegmentsAuto = next, error = null)
    viewModelScope.launch {
      try {
        val answer = api.updateSettingFlag("skipSegmentsAuto", next)
        state = state.copy(skipSegmentsAuto = answer.skipSegmentsAuto)
      } catch (error: ApiError) {
        state = state.copy(skipSegmentsAuto = before, error = error.failure)
      }
    }
  }

  fun toggleSubtitleAutoSync() {
    val before = state.subtitleAutoSync
    val next = !before
    state = state.copy(subtitleAutoSync = next, error = null)
    viewModelScope.launch {
      try {
        val answer = api.updateSettingFlag("subtitleAutoSync", next)
        state = state.copy(subtitleAutoSync = answer.subtitleAutoSync)
      } catch (error: ApiError) {
        state = state.copy(subtitleAutoSync = before, error = error.failure)
      }
    }
  }

  fun toggleHideSpoilers() {
    val before = state.hideSpoilers
    val next = !before
    state = state.copy(hideSpoilers = next, error = null)
    viewModelScope.launch {
      try {
        val answer = api.updateSettingFlag("hideSpoilers", next)
        state = state.copy(hideSpoilers = answer.hideSpoilers)
        SpoilerSetting.lastKnown = answer.hideSpoilers
      } catch (error: ApiError) {
        state = state.copy(hideSpoilers = before, error = error.failure)
      }
    }
  }

  fun toggleSkipBackSubtitles() {
    val before = state.skipBackSubtitles
    val next = !before
    state = state.copy(skipBackSubtitles = next, error = null)
    viewModelScope.launch {
      try {
        val answer = api.updateSettingFlag("skipBackSubtitles", next)
        state = state.copy(skipBackSubtitles = answer.skipBackSubtitles)
      } catch (error: ApiError) {
        state = state.copy(skipBackSubtitles = before, error = error.failure)
      }
    }
  }

  fun toggleSubtitleMenuPreferredOnly() {
    val before = state.subtitleMenuPreferredOnly
    val next = !before
    state = state.copy(subtitleMenuPreferredOnly = next, error = null)
    viewModelScope.launch {
      try {
        val answer = api.updateSettingFlag("subtitleMenuPreferredOnly", next)
        state = state.copy(subtitleMenuPreferredOnly = answer.subtitleMenuPreferredOnly)
      } catch (error: ApiError) {
        state = state.copy(subtitleMenuPreferredOnly = before, error = error.failure)
      }
    }
  }

  /** Presses are written in order, so the server ends on the last one. */
  private val resumeWrites = Mutex()
  /** Counts the presses, so only the newest one decides what the row shows. */
  private var resumePresses = 0
  /** What the server last said it keeps, which a failed newest press goes back to. */
  private var confirmedResumePlays = false

  /** The first read answers from before any press made while the rest of the screen loaded, so a
   *  press since then wins over it. */
  private fun resumeAfterRead(settings: SettingsResponse?): Boolean {
    if (resumePresses > 0) return state.resumePlays
    val value = ResumeOpenSetting.of(settings?.resumeOpen)
    if (settings != null) {
      confirmedResumePlays = value
      ResumeOpenSetting.lastKnown = value
    }
    return value
  }

  fun toggleResumePlays() {
    val next = !state.resumePlays
    val press = ++resumePresses
    state = state.copy(resumePlays = next, error = null)
    ResumeOpenSetting.lastKnown = next
    viewModelScope.launch {
      try {
        val answer = resumeWrites.withLock {
          ResumeOpenSetting.of(api.updateSettings("resumeOpen", if (next) "play" else "detail").resumeOpen)
        }
        confirmedResumePlays = answer
        if (press != resumePresses) return@launch
        state = state.copy(resumePlays = answer)
        ResumeOpenSetting.lastKnown = answer
      } catch (error: ApiError) {
        if (press != resumePresses) return@launch
        state = state.copy(resumePlays = confirmedResumePlays, error = error.failure)
        ResumeOpenSetting.lastKnown = confirmedResumePlays
      }
    }
  }

  /** Style changes are written in order, so the server ends on the last one. */
  private val subtitleStyleWrites = Mutex()
  /** Counts the changes, so only the newest one decides what the panel shows. */
  private var subtitleStyleChanges = 0
  /** What the server last said it keeps, which a failed newest change goes back to. */
  private var confirmedSubtitleStyles = SubtitleStyles()
  /**
   * Off until a read has answered. A press before it would step the default look and send all
   * seven fields, replacing the look the account keeps with "default plus one change".
   */
  private var subtitleStylesLoaded = false

  /** A change made while the screen was still loading wins over the read that answers after it. */
  private fun subtitleStylesAfterRead(settings: SettingsResponse?): SubtitleStyles {
    if (subtitleStyleChanges > 0) return state.subtitleStyles
    val value = SubtitleStyles(settings?.subtitleStyle, settings?.subtitleStyleHdr)
    if (settings != null) {
      confirmedSubtitleStyles = value
      subtitleStylesLoaded = true
    }
    return value
  }

  /** Shows [next] at once and writes the looks that differ from what the panel showed before. */
  fun saveSubtitleStyles(next: SubtitleStyles) {
    val before = state.subtitleStyles
    val changed = buildMap {
      if (next.sdr != before.sdr) put("subtitleStyle", next.sdr)
      if (next.hdr != before.hdr) put("subtitleStyleHdr", next.hdr)
    }
    if (changed.isEmpty() || !subtitleStylesLoaded) return
    val change = ++subtitleStyleChanges
    state = state.copy(subtitleStyles = next, error = null)
    viewModelScope.launch {
      try {
        val answer = subtitleStyleWrites.withLock { api.updateSubtitleStyles(changed) }
        confirmedSubtitleStyles = SubtitleStyles(answer.subtitleStyle, answer.subtitleStyleHdr)
        if (change != subtitleStyleChanges) return@launch
        state = state.copy(subtitleStyles = confirmedSubtitleStyles)
      } catch (error: ApiError) {
        // An older press that failed still says so; only the newest decides the look shown.
        if (change != subtitleStyleChanges) {
          state = state.copy(error = error.failure)
          return@launch
        }
        state = state.copy(subtitleStyles = confirmedSubtitleStyles, error = error.failure)
      }
    }
  }

  /** Posts the buffer, with the crash the previous run left, as one bundle. */
  fun sendDiagnostics(app: String, device: String, crash: String?) {
    if (diagnostics == DiagnosticsState.Sending) return
    diagnostics = DiagnosticsState.Sending
    val bundle = ClientLogBundleDto(client = "tv", app = app, device = device, note = null, lines = AppLog.bundleLines(crash))
    viewModelScope.launch {
      diagnostics = try {
        DiagnosticsState.Sent(api.sendClientLogBundle(bundle))
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (error: ApiError) {
        DiagnosticsState.Failed(error.failure, error.serverMessage)
      }
    }
  }

  /** The name is already persisted locally; this tells the server without tying the call to the panel. */
  fun announceDeviceName() {
    viewModelScope.launch {
      try {
        api.announceDeviceName()
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (_: Exception) {
      }
    }
  }

  companion object {
    fun factory(api: TvApi, onLocale: (String) -> Unit) =
      viewModelFactory { initializer { SettingsViewModel(api, onLocale) } }
  }
}
