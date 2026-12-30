package cz.stremiooffline.tv.ui.settings

import cz.stremiooffline.tv.ui.retrying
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
import kotlinx.coroutines.delay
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
  val askUnderstood: Boolean = false,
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
    /** False until the server has answered once: there is nothing to arrange or reset yet. */
    val known: Boolean = true,
  ) : HomeLayoutState
}

/**
 * Reads the account's own preferences and writes one field at a time. The interface language is
 * also handed to [onLocale] once the server has it, so the app switches with it.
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
  private var homeLayoutKnown = false
  /** Counts the edits, so a read that started before one does not undo it. */
  private var homeEdits = 0
  private var pendingHomeLayout: HomeLayoutDto? = null
  private var hasPendingHomeLayout = false
  /** The arrangement that arrived while a PATCH was in flight; only the newest one is kept. */
  private var queuedHomeLayout: HomeLayoutDto? = null
  private var hasQueuedHomeLayout = false
  private var homeSaveJob: Job? = null

  private var settingsRead = false
  private var settingsJob: Job? = null

  /** Reads what the account keeps. Until it answers the rows show defaults, so a failed read says
   *  so and is tried again, a few times by itself and whenever the screen opens. */
  fun readSettings() {
    if (settingsRead || settingsJob?.isActive == true) return
    settingsJob = viewModelScope.launch {
      for (wait in SETTINGS_RETRIES_MS + 0L) {
        try {
          showSettings(api.settings())
          settingsRead = true
          return@launch
        } catch (error: ApiError) {
          state = state.copy(error = error.failure)
        }
        delay(wait)
      }
    }
  }

  private var listsJob: Job? = null
  private var historyChanges = 0

  /** What the pickers offer and what the search history holds. The source profiles and the history
   *  change while the app runs, so they are read whenever the screen opens; the rest until it has
   *  been read once. */
  fun readLists() {
    if (listsJob?.isActive == true) return
    listsJob = viewModelScope.launch {
      if (languages.isEmpty()) launch { readOrNull { api.languages() }?.let { languages = it } }
      launch { readOrNull { api.sourceProfiles() }?.let { sourceProfiles = it } }
      if (state.serverVersion == null) launch { readOrNull { api.serverVersion() }?.let { state = state.copy(serverVersion = it) } }
      launch {
        val changes = historyChanges
        val read = readOrNull { api.searchState() } ?: return@launch
        // An answer from before the history was cleared would bring it back.
        if (changes == historyChanges) searchState = read
      }
    }
  }

  private suspend fun <T : Any> readOrNull(read: suspend () -> T): T? = try {
    retrying(read)
  } catch (_: ApiError) {
    null
  }

  private fun showSettings(settings: SettingsResponse) {
    val shown = state
    val kept = SettingsState(
      uiLanguage = settings.uiLanguage,
      audioLanguage = settings.audioLanguage,
      secondAudioLanguage = settings.secondAudioLanguage,
      subtitleLanguage = settings.subtitleLanguage,
      secondSubtitleLanguage = settings.secondSubtitleLanguage,
      subtitleMenuPreferredOnly = settings.subtitleMenuPreferredOnly,
      streamSort = settings.streamSort,
      streamSortAway = settings.streamSortAway,
      startView = settings.startView,
      upNextAt = settings.upNextAt,
      stillWatching = settings.stillWatching,
      skipSegmentsAuto = settings.skipSegmentsAuto,
      subtitleAutoSync = settings.subtitleAutoSync,
      askUnderstood = settings.askUnderstood,
      hideSpoilers = settings.hideSpoilers,
      skipBackSubtitles = settings.skipBackSubtitles,
      resumePlays = resumeAfterRead(settings),
      subtitleStyles = subtitleStylesAfterRead(settings),
      serverVersion = shown.serverVersion,
    )
    // A choice made while this was on its way wins over it.
    state = rowWrites.values.fold(kept) { next, row ->
      if (!row.landed) row.confirmed = kept
      if (row.landed || row.waiting > 0) row.take(next, shown) else next
    }
    // The server may keep a language whose answer never came, or one chosen on the web.
    if ((rowWrites["uiLanguage"]?.waiting ?: 0) == 0) settings.uiLanguage?.let(onLocale)
    if (state.hideSpoilers == settings.hideSpoilers) SpoilerSetting.lastKnown = settings.hideSpoilers
  }

  /** Empties the account's search history, shared with the web. */
  fun clearSearchHistory() {
    val before = searchState
    historyChanges += 1
    // Its row goes at once, before the remote can step on it and lose its place with the answer.
    searchState = before?.copy(recent = emptyList())
    viewModelScope.launch {
      val next = try {
        api.clearSearchHistory()
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (error: ApiError) {
        historyChanges += 1
        searchState = before
        state = state.copy(error = error.failure)
        return@launch
      }
      historyChanges += 1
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
    val edits = homeEdits
    val read = readHomeLayout(failure, message)
    // An edit made while the answer was on its way is newer than the answer.
    val draft = homeLayout as? HomeLayoutState.Ready
    if (edits != homeEdits && draft != null) {
      homeLayout = draft.copy(failure = failure, message = message)
      return
    }
    if (read is HomeLayoutState.Ready && read.known) {
      savedHomeRows = read.rows
      savedHomeLayout = read.layout
      homeLayoutKnown = true
    }
    homeLayout = read
  }

  private suspend fun readHomeLayout(failure: ApiFailure?, message: String?): HomeLayoutState =
    try {
      val answer = api.homeLayout()
      val rows = answer.rows.filter { it.added }.map { HomeLayoutRow(it.id, it.kind, it.label, it.shown) }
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
          known = homeLayoutKnown,
        )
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
    val ready = (homeLayout as? HomeLayoutState.Ready)?.takeIf { it.known } ?: return
    val rows = ready.rows.map { it.copy(shown = true) }
    draftHomeLayout(ready.copy(rows = rows, layout = HomeLayoutDto(), failure = null, message = null), clear = true)
  }

  private fun draftHomeLayout(next: HomeLayoutState.Ready, clear: Boolean) {
    homeEdits += 1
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

  /** One row's writes: sent in the order they were pressed, and only the newest decides what the row shows. */
  private class RowWrites(var confirmed: SettingsState, val take: SettingsState.(SettingsState) -> SettingsState) {
    val lock = Mutex()
    var presses = 0
    var waiting = 0
    var landed = false
  }

  private val rowWrites = mutableMapOf<String, RowWrites>()

  /**
   * Shows [shown] at once and writes the one field [take] copies. [send] answers with the settings
   * the server keeps now; [settled] hears that state, or the one a refused press goes back to.
   */
  private fun write(
    field: String,
    shown: SettingsState,
    take: SettingsState.(SettingsState) -> SettingsState,
    settled: (SettingsState) -> Unit = {},
    send: suspend () -> SettingsState,
  ) {
    val row = rowWrites.getOrPut(field) { RowWrites(state, take) }
    if (row.waiting == 0) row.confirmed = state
    val press = ++row.presses
    row.waiting += 1
    state = shown.copy(error = null)
    viewModelScope.launch {
      try {
        row.lock.withLock {
          row.confirmed = send()
          row.landed = true
        }
        if (press == row.presses) state = state.take(row.confirmed)
      } catch (error: ApiError) {
        // An older press that failed still says so; only the newest decides the value shown.
        state = (if (press == row.presses) state.take(row.confirmed) else state).copy(error = error.failure)
        // The server may have taken it and only the answer got lost, so the next visit reads again.
        if (error.failure == ApiFailure.Unreachable) {
          row.landed = false
          settingsRead = false
        }
      } finally {
        row.waiting -= 1
      }
      if (press == row.presses) settled(row.confirmed)
    }
  }

  private fun writeValue(field: String, value: String, shown: SettingsState, take: SettingsState.(SettingsState) -> SettingsState, answered: SettingsState.(SettingsResponse) -> SettingsState, settled: (SettingsState) -> Unit = {}) =
    write(field, shown, take, settled) { shown.answered(api.updateSettings(field, value)) }

  private fun writeFlag(field: String, value: Boolean, shown: SettingsState, take: SettingsState.(SettingsState) -> SettingsState, answered: SettingsState.(SettingsResponse) -> SettingsState, settled: (SettingsState) -> Unit = {}) =
    write(field, shown, take, settled) { shown.answered(api.updateSettingFlag(field, value)) }

  /** The app follows only once the server has the choice: a new locale recreates the activity, and
   *  with it this view model, which would drop the write and its refusal. */
  fun setUiLanguage(code: String) {
    writeValue("uiLanguage", code, state.copy(uiLanguage = code), { copy(uiLanguage = it.uiLanguage) },
      { copy(uiLanguage = it.uiLanguage ?: uiLanguage) },
      settled = { kept -> kept.uiLanguage?.let(onLocale) })
  }

  fun setAudioLanguage(code: String) =
    writeValue("audioLanguage", code, state.copy(audioLanguage = code), { copy(audioLanguage = it.audioLanguage) }, { copy(audioLanguage = it.audioLanguage ?: audioLanguage) })

  fun setSecondAudioLanguage(code: String) =
    writeValue("secondAudioLanguage", code, state.copy(secondAudioLanguage = code), { copy(secondAudioLanguage = it.secondAudioLanguage) }, { copy(secondAudioLanguage = it.secondAudioLanguage ?: secondAudioLanguage) })

  fun setSubtitleLanguage(code: String) =
    writeValue("subtitleLanguage", code, state.copy(subtitleLanguage = code), { copy(subtitleLanguage = it.subtitleLanguage) }, { copy(subtitleLanguage = it.subtitleLanguage ?: subtitleLanguage) })

  fun setSecondSubtitleLanguage(code: String) =
    writeValue("secondSubtitleLanguage", code, state.copy(secondSubtitleLanguage = code), { copy(secondSubtitleLanguage = it.secondSubtitleLanguage) }, { copy(secondSubtitleLanguage = it.secondSubtitleLanguage ?: secondSubtitleLanguage) })

  fun setStreamSort(value: String) =
    writeValue("streamSort", value, state.copy(streamSort = value), { copy(streamSort = it.streamSort) }, { copy(streamSort = it.streamSort ?: streamSort) })

  fun setStreamSortAway(value: String) =
    writeValue("streamSortAway", value, state.copy(streamSortAway = value), { copy(streamSortAway = it.streamSortAway) }, { copy(streamSortAway = it.streamSortAway) })

  fun setStartView(view: String) =
    writeValue("startView", view, state.copy(startView = view), { copy(startView = it.startView) }, { copy(startView = it.startView ?: startView) })

  fun setUpNextAt(value: String) =
    writeValue("upNextAt", value, state.copy(upNextAt = value), { copy(upNextAt = it.upNextAt) }, { copy(upNextAt = it.upNextAt ?: upNextAt) })

  fun setStillWatching(value: String) =
    writeValue("stillWatching", value, state.copy(stillWatching = value), { copy(stillWatching = it.stillWatching) }, { copy(stillWatching = it.stillWatching ?: stillWatching) })

  fun toggleSkipSegmentsAuto() {
    val next = !state.skipSegmentsAuto
    writeFlag("skipSegmentsAuto", next, state.copy(skipSegmentsAuto = next), { copy(skipSegmentsAuto = it.skipSegmentsAuto) }, { copy(skipSegmentsAuto = it.skipSegmentsAuto) })
  }

  fun toggleSubtitleAutoSync() {
    val next = !state.subtitleAutoSync
    writeFlag("subtitleAutoSync", next, state.copy(subtitleAutoSync = next), { copy(subtitleAutoSync = it.subtitleAutoSync) }, { copy(subtitleAutoSync = it.subtitleAutoSync) })
  }

  fun toggleAskUnderstood() {
    val next = !state.askUnderstood
    writeFlag("askUnderstood", next, state.copy(askUnderstood = next), { copy(askUnderstood = it.askUnderstood) }, { copy(askUnderstood = it.askUnderstood) })
  }

  fun toggleHideSpoilers() {
    val next = !state.hideSpoilers
    writeFlag("hideSpoilers", next, state.copy(hideSpoilers = next), { copy(hideSpoilers = it.hideSpoilers) }, { copy(hideSpoilers = it.hideSpoilers) },
      settled = { SpoilerSetting.lastKnown = it.hideSpoilers })
  }

  fun toggleSkipBackSubtitles() {
    val next = !state.skipBackSubtitles
    writeFlag("skipBackSubtitles", next, state.copy(skipBackSubtitles = next), { copy(skipBackSubtitles = it.skipBackSubtitles) }, { copy(skipBackSubtitles = it.skipBackSubtitles) })
  }

  fun toggleSubtitleMenuPreferredOnly() {
    val next = !state.subtitleMenuPreferredOnly
    writeFlag("subtitleMenuPreferredOnly", next, state.copy(subtitleMenuPreferredOnly = next), { copy(subtitleMenuPreferredOnly = it.subtitleMenuPreferredOnly) }, { copy(subtitleMenuPreferredOnly = it.subtitleMenuPreferredOnly) })
  }

  /** Presses are written in order, so the server ends on the last one. */
  private val resumeWrites = Mutex()
  /** Counts the presses, so only the newest one decides what the row shows. */
  private var resumePresses = 0
  /** What the server last said it keeps, which a failed newest press goes back to. */
  private var confirmedResumePlays = false

  /** The first read answers from before any press made while the rest of the screen loaded, so a
   *  press since then wins over it. */
  private fun resumeAfterRead(settings: SettingsResponse): Boolean {
    if (resumePresses > 0) return state.resumePlays
    val value = ResumeOpenSetting.of(settings.resumeOpen)
    confirmedResumePlays = value
    ResumeOpenSetting.lastKnown = value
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
  private fun subtitleStylesAfterRead(settings: SettingsResponse): SubtitleStyles {
    if (subtitleStyleChanges > 0) return state.subtitleStyles
    val value = SubtitleStyles(settings.subtitleStyle, settings.subtitleStyleHdr)
    confirmedSubtitleStyles = value
    subtitleStylesLoaded = true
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

  // Last, so that everything the first answers touch is there.
  init {
    readSettings()
    readLists()
    viewModelScope.launch { loadHomeLayout() }
  }

  companion object {
    private val SETTINGS_RETRIES_MS = listOf(3_000L, 10_000L, 30_000L)

    fun factory(api: TvApi, onLocale: (String) -> Unit) =
      viewModelFactory { initializer { SettingsViewModel(api, onLocale) } }
  }
}
