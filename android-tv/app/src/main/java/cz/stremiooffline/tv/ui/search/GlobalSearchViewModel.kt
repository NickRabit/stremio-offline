package cz.stremiooffline.tv.ui.search

import androidx.annotation.StringRes
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import cz.stremiooffline.tv.R
import cz.stremiooffline.tv.data.ApiError
import cz.stremiooffline.tv.data.ApiFailure
import cz.stremiooffline.tv.data.GlobalSearchAliasDto
import cz.stremiooffline.tv.data.GlobalSearchApi
import cz.stremiooffline.tv.data.GlobalSearchClusterDto
import cz.stremiooffline.tv.data.GlobalSearchMemberPageDto
import cz.stremiooffline.tv.data.GlobalSearchSnapshotDto
import cz.stremiooffline.tv.data.GlobalSearchStartDto
import cz.stremiooffline.tv.data.PersonHitDto
import cz.stremiooffline.tv.data.RecentSearchDto
import cz.stremiooffline.tv.data.SearchScope
import cz.stremiooffline.tv.data.SearchStateDto
import cz.stremiooffline.tv.data.SearchableCatalogDto
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

private const val PollPartialMs = 250L
private const val PollCompleteMs = 1_000L
private const val PollCompleteSlowMs = 10_000L
private const val PollCompleteSlowAfterMs = 30_000L
private const val FailedMs = 1_000L
private const val FailedMaxMs = 15_000L

/** Longer than on the web: a letter picked with the D-pad takes most of a second, and every
 *  search asks every addon. */
internal const val LiveSearchDelayMs = 800L
internal const val LiveSearchMinLength = 3

/** A failure the next attempt may not meet again: a dropped connection or a server that is not up. */
private fun ApiError.passing(): Boolean {
  if (messageKey == "err.searchSessionLimit" || messageKey == "err.searchCapacityLimit") return false
  val code = status ?: return failure == ApiFailure.Unreachable
  return code == 408 || code >= 500
}

enum class SourceClass(val wire: String) {
  Catalog("catalog"),
  Local("local"),
  Remote("remote"),
}

/** The Libraries filter: every local and remote library at once. */
val LibrarySources: Set<SourceClass> = setOf(SourceClass.Local, SourceClass.Remote)

enum class KindFilter(val wire: String) {
  All("all"),
  Movies("movie"),
  Series("series"),
}

data class GlobalSearchState(
  val committed: String = "",
  val sources: Set<SourceClass> = emptySet(),
  val scope: SearchScope = SearchScope(),
  val library: LibraryFilter? = null,
  val searchable: List<SearchableCatalogDto> = emptyList(),
  val kind: KindFilter = KindFilter.All,
  val snapshot: GlobalSearchSnapshotDto? = null,
  val order: List<String> = emptyList(),
  val unidentifiedOrder: List<String> = emptyList(),
  val previousQuery: Boolean = false,
  val people: List<PersonHitDto> = emptyList(),
  /** The account's recent searches, newest first; empty while none are kept or the read failed. */
  val recent: List<RecentSearchDto> = emptyList(),
  /** False once the account has switched history saving off: nothing is recorded then. */
  val saveHistory: Boolean = true,
  @StringRes val error: Int? = null,
  val loading: Boolean = false,
  val focusAnchor: String? = null,
) {
  val submitted: Boolean get() = committed.isNotEmpty()
  val hasMore: Boolean get() = snapshot?.sources?.any { it.hasMore } == true
}

internal fun mergeGlobalSearchOrder(
  previous: List<String>,
  clusters: List<GlobalSearchClusterDto>,
  aliases: List<GlobalSearchAliasDto>,
): List<String> {
  val present = clusters.mapTo(hashSetOf()) { it.key }
  val retired = aliases.associate { it.retired to it.current }
  fun resolve(key: String): String {
    val seen = hashSetOf<String>()
    var current = key
    while (current in retired && seen.add(current)) current = retired.getValue(current)
    return current
  }

  val result = mutableListOf<String>()
  val added = hashSetOf<String>()
  for (key in previous) {
    val current = resolve(key)
    if (current in present && added.add(current)) result += current
  }
  for (cluster in clusters) {
    if (added.add(cluster.key)) result += cluster.key
  }
  return result
}

internal fun retainedFocusAnchor(
  anchor: String?,
  oldOrder: List<String>,
  oldClusters: List<GlobalSearchClusterDto>,
  newClusters: List<GlobalSearchClusterDto>,
  aliases: List<GlobalSearchAliasDto> = emptyList(),
): String? {
  if (anchor == null) return null
  if (anchor.startsWith("person:")) return anchor
  if (newClusters.any { anchor in it.memberKeys }) return anchor
  val oldIndex = oldClusters.indexOfFirst { anchor in it.memberKeys }
    .takeIf { it >= 0 }
    ?.let { cluster -> oldOrder.indexOf(oldClusters[cluster].key) }
    ?: return null
  val retired = aliases.associate { it.retired to it.current }
  fun resolve(key: String): String {
    val seen = hashSetOf<String>()
    var current = key
    while (current in retired && seen.add(current)) current = retired.getValue(current)
    return current
  }
  fun following(oldKey: String): GlobalSearchClusterDto? {
    val old = oldClusters.firstOrNull { it.key == oldKey } ?: return null
    return newClusters.firstOrNull { it.key == resolve(oldKey) }
      ?: newClusters.firstOrNull { candidate -> candidate.memberKeys.any { it in old.memberKeys } }
  }
  for (index in oldIndex + 1 until oldOrder.size) {
    following(oldOrder[index])?.let { return it.memberKeys.firstOrNull() ?: it.key }
  }
  for (index in oldIndex - 1 downTo 0) {
    following(oldOrder[index])?.let { return it.memberKeys.firstOrNull() ?: it.key }
  }
  return null
}

class GlobalSearchViewModel(
  private val api: GlobalSearchApi,
  private val slotId: String = UUID.randomUUID().toString().replace("-", ""),
  private val catalogue: Boolean = true,
  /** People come from TMDB, which a child account never reaches. */
  private val people: Boolean = true,
  private val now: () -> Long = { System.nanoTime() / 1_000_000 },
) : ViewModel() {

  var state by mutableStateOf(GlobalSearchState(sources = if (catalogue) emptySet() else LibrarySources))
    private set

  private var generation = 0
  private var sessionId: String? = null
  private var revision = 0
  private var restartDepth = 0
  private var active = false
  private var interacted = false
  private var searchableLoaded = false
  private var startJob: Job? = null
  private var pollJob: Job? = null
  private var actionJob: Job? = null
  private var peopleJob: Job? = null
  private var peopleRequest: String? = null
  private var completeSince: Long? = null
  /** The account's "search while typing"; off until the account's own choice has been read. */
  private var liveSearch = false
  private var liveJob: Job? = null
  private var draft = ""
  /** A query searched while it was typed: it joins the history once it is confirmed or used. */
  private var unrecorded: String? = null
  private var recordOnAnswer = false
  private var failures = 0
  /** False from a start until its answer: the id still names the session of the results on screen,
   *  which can be opened but must not be asked for more under the new query. */
  private var sessionCurrent = false
  /** A lost session whose replacement failed while the page was covered; it goes on at the return. */
  private var restartWaiting = false

  fun submit(query: String) {
    val trimmed = query.trim()
    if (trimmed.isEmpty()) return
    liveJob?.cancel()
    draft = trimmed
    // Typing has searched it already; confirming it must not throw the answer away.
    if (unrecorded == trimmed && state.committed == trimmed && state.error == null) {
      unrecorded = null
      if (state.loading) recordOnAnswer = true else noteQuery(trimmed)
      return
    }
    restartDepth = 0
    startSearch(trimmed, freshLayout = true, record = true)
  }

  /** The field's text after every change. With the account's search while typing on, it is
   *  searched once the typing rests. */
  fun typed(text: String) {
    draft = text.trim()
    scheduleLive()
  }

  /** Speaking takes over from typing: what was typed is not searched behind it. */
  fun dropTyped() {
    liveJob?.cancel()
  }

  private fun scheduleLive() {
    liveJob?.cancel()
    val query = draft
    if (!liveSearch || query == state.committed) return
    if (query.codePointCount(0, query.length) < LiveSearchMinLength) return
    liveJob = viewModelScope.launch {
      delay(LiveSearchDelayMs)
      restartDepth = 0
      startSearch(query, freshLayout = true, live = true)
    }
  }

  /** A result of the search was opened, so it was the one meant. */
  fun opened() {
    liveJob?.cancel()
    val query = unrecorded ?: return
    if (state.previousQuery) return
    unrecorded = null
    noteQuery(query)
  }

  fun applyPreset(preset: SearchPreset) {
    val sources = if (catalogue) preset.sources else preset.sources - SourceClass.Catalog
    state = state.copy(
      sources = sources.ifEmpty { if (catalogue) sources else LibrarySources },
      scope = preset.scope.takeIf { catalogue } ?: SearchScope(),
      library = preset.library,
    )
    if (catalogue && !preset.scope.addonKey.isNullOrEmpty()) loadSearchable()
  }

  fun refreshRecent() {
    viewModelScope.launch { loadRecent() }
  }

  fun forget(query: String) {
    val trimmed = query.trim()
    if (trimmed.isEmpty()) return
    state = state.copy(recent = state.recent.filterNot { it.query == trimmed })
    viewModelScope.launch {
      val next = try {
        api.forgetSearch(trimmed)
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (_: ApiError) {
        loadRecent()
        return@launch
      }
      applySearchState(next)
    }
  }

  /** The filters below take the field's text as [query]: text typed but never sent is searched
   *  together with the change, in one search. */
  private fun searchFiltered(query: String) {
    val wanted = query.trim().ifEmpty { state.committed }
    if (wanted.isNotEmpty()) startSearch(wanted, freshLayout = true, record = wanted != state.committed)
  }

  private fun unsent(query: String) = query.isNotBlank() && query.trim() != state.committed

  fun setSources(sources: Set<SourceClass>, query: String = "") {
    val nextSources = if (catalogue) sources else (sources - SourceClass.Catalog).ifEmpty { LibrarySources }
    if (nextSources == state.sources && !unsent(query)) return
    val includesCatalog = catalogue && (nextSources.isEmpty() || SourceClass.Catalog in nextSources)
    state = state.copy(
      sources = nextSources,
      scope = state.scope.takeIf { includesCatalog } ?: SearchScope(),
      library = state.library?.takeIf { nextSources == LibrarySources },
    )
    if (includesCatalog) loadSearchable()
    searchFiltered(query)
  }

  fun loadSearchable() {
    if (!catalogue || searchableLoaded) return
    searchableLoaded = true
    viewModelScope.launch {
      val list = try {
        api.searchable()
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (_: ApiError) {
        return@launch
      }
      state = state.copy(searchable = list)
    }
  }

  fun setScope(scope: SearchScope, query: String = "") {
    if (!catalogue) return
    if (state.sources.isNotEmpty() && SourceClass.Catalog !in state.sources) return
    if (state.scope == scope && state.library == null && !unsent(query)) return
    state = state.copy(scope = scope, library = null)
    loadSearchable()
    searchFiltered(query)
  }

  fun clearLibrary() {
    if (state.library == null) return
    state = state.copy(library = null)
    if (state.committed.isNotEmpty()) startSearch(state.committed, freshLayout = true)
  }

  fun setKind(kind: KindFilter, query: String = "") {
    if (kind == state.kind && !unsent(query)) return
    state = state.copy(kind = kind)
    searchFiltered(query)
  }

  fun setActive(value: Boolean) {
    active = value
    if (!value) {
      liveJob?.cancel()
      pollJob?.cancel()
    } else if (restartWaiting) {
      startSearch(state.committed, freshLayout = false)
    } else {
      launchPoll(generation, 0)
    }
  }

  fun setFocusAnchor(anchor: String?) {
    if (anchor != null) interacted = true
    if (anchor != state.focusAnchor) state = state.copy(focusAnchor = anchor)
  }

  fun loadMore() {
    if (actionJob?.isActive == true) return
    interacted = true
    sessionAction { api.pageGlobalSearch(it) }
  }

  fun retry(sourceId: String) = sessionAction { api.retryGlobalSearchSource(it, sourceId) }

  /** Asks the session for more. A failure leaves the results and their polling alone. */
  private fun sessionAction(action: suspend (String) -> Unit) {
    val id = sessionId?.takeIf { sessionCurrent } ?: return
    val currentGeneration = generation
    actionJob = viewModelScope.launch {
      var attempt = 0
      // Two sources can be retried at once, and only the later job is there to be cancelled.
      while (active && currentGeneration == generation) {
        try {
          action(id)
        } catch (cancelled: CancellationException) {
          throw cancelled
        } catch (error: ApiError) {
          if (error.lost()) break
          if (!error.passing()) return@launch
          delay((FailedMs shl attempt.coerceAtMost(4)).coerceAtMost(FailedMaxMs))
          attempt += 1
          continue
        }
        break
      }
      // A lost session is met by the poll as well, which starts it again.
      launchPoll(currentGeneration, 0)
    }
  }

  // 410 is a search the server retired; 404 is one it has forgotten altogether, as it does a few
  // minutes after an idle search expires -- a film watched over the results is that long.
  private fun ApiError.lost(): Boolean = status == 410 || (status == 404 && sessionId != null)

  suspend fun members(memberKey: String, from: Int): GlobalSearchMemberPageDto {
    val id = sessionId ?: throw ApiError(ApiFailure.Generic)
    val currentGeneration = generation
    try {
      val page = api.globalSearchMembers(id, memberKey, from)
      if (currentGeneration != generation) throw ApiError(ApiFailure.Generic)
      return page
    } catch (error: ApiError) {
      if (error.status == 410 || error.status == 404) restartExpired(currentGeneration)
      throw error
    }
  }

  fun leave() {
    val id = sessionId
    generation += 1
    active = false
    liveJob?.cancel()
    draft = ""
    unrecorded = null
    recordOnAnswer = false
    failures = 0
    sessionCurrent = false
    restartWaiting = false
    startJob?.cancel()
    pollJob?.cancel()
    actionJob?.cancel()
    peopleJob?.cancel()
    peopleJob = null
    peopleRequest = null
    sessionId = null
    revision = 0
    restartDepth = 0
    completeSince = null
    state = GlobalSearchState()
    searchableLoaded = false
    if (id != null) viewModelScope.launch { api.deleteGlobalSearch(id) }
  }

  /** Back to how the page opens from the rail: no query, every source, every kind, no scope or
   *  library. The recent searches and the loaded catalogue list stay, so nothing reloads. */
  fun reset() {
    val kept = state
    val wasActive = active
    leave()
    state = GlobalSearchState(
      sources = if (catalogue) emptySet() else LibrarySources,
      recent = kept.recent,
      saveHistory = kept.saveHistory,
      searchable = kept.searchable,
    )
    searchableLoaded = kept.searchable.isNotEmpty()
    active = wasActive
  }

  override fun onCleared() {
    val id = sessionId
    generation += 1
    liveJob?.cancel()
    startJob?.cancel()
    pollJob?.cancel()
    actionJob?.cancel()
    peopleJob?.cancel()
    sessionId = null
    if (id != null) {
      CoroutineScope(SupervisorJob() + Dispatchers.IO).launch { api.deleteGlobalSearch(id) }
    }
    super.onCleared()
  }

  private fun startSearch(query: String, freshLayout: Boolean, record: Boolean = false, live: Boolean = false) {
    if (freshLayout) {
      interacted = false
      failures = 0
      // A filter changed over a query searched while typing leaves it as unconfirmed as it was.
      if (live) unrecorded = query else if (record || unrecorded != query) unrecorded = null
      recordOnAnswer = record || (recordOnAnswer && query == state.committed)
    }
    liveJob?.cancel()
    sessionCurrent = false
    restartWaiting = false
    val queryChanged = state.committed != query
    val currentGeneration = ++generation
    startJob?.cancel()
    pollJob?.cancel()
    actionJob?.cancel()
    completeSince = null
    val requestSources = state.library?.let { setOf(it.source) }
      ?: state.sources.ifEmpty { if (catalogue) SourceClass.entries.toSet() else LibrarySources }
    val requestLibrary = state.library?.library
    state = state.copy(
      committed = query,
      previousQuery = state.snapshot != null,
      people = state.people.takeUnless { queryChanged }.orEmpty(),
      focusAnchor = state.focusAnchor.takeUnless { queryChanged },
      error = null,
      loading = true,
    )
    loadPeople(query)
    startJob = viewModelScope.launch {
      try {
        val answer = api.startGlobalSearch(
          GlobalSearchStartDto(
            query = query,
            kind = state.kind.wire,
            sources = requestSources.sortedBy { it.ordinal }.map { it.wire },
            slotId = slotId,
            generation = currentGeneration,
            scope = state.scope.takeIf {
              catalogue &&
              (requestSources.isEmpty() || SourceClass.Catalog in requestSources) && !it.addonKey.isNullOrEmpty()
            },
            library = requestLibrary,
          ),
        )
        if (currentGeneration != generation) return@launch
        sessionId = answer.id
        sessionCurrent = true
        applySnapshot(answer.snapshot, freshLayout)
        if (recordOnAnswer) {
          recordOnAnswer = false
          noteQuery(query)
        }
        launchPoll(currentGeneration, 0)
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (error: ApiError) {
        if (currentGeneration != generation) return@launch
        // The server went away again while a lost session was being replaced.
        if (!freshLayout && error.passing()) retryRestart(query) else handleError(error)
      }
    }
  }

  private suspend fun retryRestart(query: String) {
    restartDepth = 0
    showFailure()
    delay(failureDelay())
    // Outside the job the new start cancels.
    if (active) viewModelScope.launch { startSearch(query, freshLayout = false) } else restartWaiting = true
  }

  private fun failureDelay(): Long = (FailedMs shl failures.coerceAtMost(4)).coerceAtMost(FailedMaxMs).also { failures += 1 }

  /** Results on screen stay there, with the focus in them; only an empty page says what happened. */
  private fun showFailure() {
    val empty = state.order.isEmpty() && state.unidentifiedOrder.isEmpty()
    state = state.copy(loading = false, error = if (empty) R.string.detail_row_failed else null)
  }

  private fun loadPeople(query: String) {
    val eligible = people && query.length >= 2 && state.sources != LibrarySources
    if (!eligible) {
      peopleJob?.cancel()
      peopleJob = null
      peopleRequest = null
      if (state.people.isNotEmpty()) state = state.copy(people = emptyList())
      return
    }
    if (peopleRequest == query) return
    peopleJob?.cancel()
    peopleRequest = query
    if (state.people.isNotEmpty()) state = state.copy(people = emptyList())
    peopleJob = viewModelScope.launch {
      val people = try {
        api.searchPeople(query, null).people
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (_: Exception) {
        emptyList()
      }
      if (peopleRequest == query && state.committed == query && state.sources != LibrarySources) {
        state = state.copy(people = people)
      }
    }
  }

  private fun noteQuery(query: String) {
    viewModelScope.launch {
      if (state.saveHistory) {
        try {
          api.recordSearch(query)
        } catch (cancelled: CancellationException) {
          throw cancelled
        } catch (_: ApiError) {
        }
      }
      loadRecent()
    }
  }

  private suspend fun loadRecent() {
    val next = try {
      api.searchState()
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (_: ApiError) {
      return
    }
    applySearchState(next)
  }

  private fun applySearchState(next: SearchStateDto) {
    state = state.copy(recent = next.recent, saveHistory = next.saveHistory)
    if (liveSearch == next.liveSearch) return
    liveSearch = next.liveSearch
    if (liveSearch) scheduleLive() else liveJob?.cancel()
  }

  private fun launchPoll(currentGeneration: Int, wait: Long) {
    pollJob?.cancel()
    if (!active || sessionId == null || !sessionCurrent || currentGeneration != generation) return
    pollJob = viewModelScope.launch {
      if (wait > 0) delay(wait)
      while (active && currentGeneration == generation) {
        val id = sessionId ?: break
        val answer = try {
          api.pollGlobalSearch(id, revision)
        } catch (cancelled: CancellationException) {
          throw cancelled
        } catch (error: ApiError) {
          if (currentGeneration != generation) break
          if (!error.passing()) {
            handleError(error)
            break
          }
          showFailure()
          delay(failureDelay())
          continue
        }
        if (currentGeneration != generation) break
        failures = 0
        if (state.error != null) state = state.copy(error = null)
        // The session answers again, so a later expiry may restart it once more.
        restartDepth = 0
        if (answer.changed && answer.snapshot != null) {
          applySnapshot(answer.snapshot, freshLayout = false)
          continue
        }
        delay(pollDelay())
      }
    }
  }

  private fun pollDelay(): Long {
    val snapshot = state.snapshot ?: return PollCompleteMs
    if (snapshot.state == "partial") return PollPartialMs
    val since = completeSince ?: return PollCompleteMs
    return if (now() - since > PollCompleteSlowAfterMs) {
      PollCompleteSlowMs
    } else {
      PollCompleteMs
    }
  }

  private fun applySnapshot(next: GlobalSearchSnapshotDto, freshLayout: Boolean) {
    val previousState = state.snapshot?.state
    if (next.state == "complete" && previousState != "complete") {
      completeSince = now()
    } else if (next.state != "complete") {
      completeSince = null
    }
    val oldOrder = state.order
    val oldClusters = state.snapshot?.clusters.orEmpty()
    val adoptServerOrder = freshLayout || !interacted
    val order = if (adoptServerOrder) next.clusters.map { it.key }
    else mergeGlobalSearchOrder(oldOrder, next.clusters, next.aliases)
    val unidentified = if (adoptServerOrder) next.unidentified.map { it.key }
    else mergeGlobalSearchOrder(state.unidentifiedOrder, next.unidentified, next.aliases)
    val anchor = retainedFocusAnchor(state.focusAnchor, oldOrder, oldClusters, next.clusters, next.aliases)
    revision = next.revision
    state = state.copy(
      snapshot = next,
      order = order,
      unidentifiedOrder = unidentified,
      previousQuery = false,
      error = null,
      loading = false,
      focusAnchor = anchor,
    )
  }

  private fun handleError(error: ApiError) {
    if (error.lost()) {
      restartExpired(generation)
      return
    }
    pollJob?.cancel()
    state = state.copy(loading = false, error = R.string.detail_row_failed)
  }

  private fun restartExpired(currentGeneration: Int) {
    if (currentGeneration != generation) return
    if (restartDepth == 0) {
      restartDepth = 1
      sessionId = null
      startSearch(state.committed, freshLayout = false)
    } else {
      pollJob?.cancel()
      sessionId = null
      state = state.copy(loading = false, error = R.string.tv_global_search_restart_failed)
    }
  }

  companion object {
    fun factory(api: GlobalSearchApi, catalogue: Boolean = true, people: Boolean = true) = viewModelFactory {
      initializer { GlobalSearchViewModel(api, catalogue = catalogue, people = people) }
    }
  }
}
