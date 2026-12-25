package cz.stremiooffline.tv.ui.lists

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import cz.stremiooffline.tv.data.ApiError
import cz.stremiooffline.tv.data.ListItemView
import cz.stremiooffline.tv.data.ListResponse
import cz.stremiooffline.tv.data.ListSummary
import cz.stremiooffline.tv.data.ListsApi
import cz.stremiooffline.tv.ui.readAgain
import cz.stremiooffline.tv.ui.retrying
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch

data class ListsState(
  val lists: List<ListSummary> = emptyList(),
  val available: Boolean = true,
  val loading: Boolean = true,
  val failed: Boolean = false,
  val failure: ApiError? = null,
  val opened: ListSummary? = null,
  val items: List<ListItemView> = emptyList(),
  val total: Int = 0,
  val detailLoading: Boolean = false,
  val detailFailed: Boolean = false,
  val loadingMore: Boolean = false,
  val pinBusy: Boolean = false,
  val notice: ApiError? = null,
)

class ListsViewModel(private val api: ListsApi) : ViewModel() {
  var state by mutableStateOf(ListsState())
    private set

  private var started = false
  private var overviewJob: Job? = null
  private var detailJob: Job? = null
  private var refreshJob: Job? = null
  private var pinJob: Job? = null

  fun start() {
    if (started) return
    started = true
    loadOverview()
  }

  fun refresh() {
    if (!started) {
      start()
      return
    }
    val opened = state.opened
    refreshJob?.cancel()
    refreshJob = when {
      opened == null && state.lists.isEmpty() -> null.also { loadOverview() }
      opened == null -> viewModelScope.launch { refreshOverview() }
      state.items.isEmpty() -> null.also { loadDetail(opened.id) }
      else -> viewModelScope.launch { refreshDetail(opened.id) }
    }
  }

  /** What is on screen stays until the answer lands; only a refusal takes it away. */
  private suspend fun refreshOverview() {
    if (state.loading) return
    try {
      val answer = retrying { api.lists() } ?: return
      state = state.copy(lists = answer.lists, available = answer.available, failed = false)
    } catch (error: ApiError) {
      state = state.copy(failed = true, failure = error)
    }
  }

  private suspend fun refreshDetail(id: String) {
    // A page on its way was counted from the list as it was.
    detailJob?.cancel()
    state = state.copy(loadingMore = false)
    try {
      val pages = retrying {
        readAgain({ state.items.size }, { it.items.size }, ListResponse::total) { skip -> api.list(id, offset = skip, limit = PAGE) }
      } ?: return
      val list = pages.last().list
      state = state.copy(
        opened = list,
        lists = state.lists.map { if (it.id == list.id) list else it },
        items = pages.flatMap { it.items }.distinctBy { it.type to it.id },
        total = pages.last().total,
        detailFailed = false,
      )
    } catch (_: ApiError) {
      state = state.copy(items = emptyList(), total = 0, detailFailed = true)
    }
  }

  fun retry() {
    state.opened?.let { loadDetail(it.id) } ?: loadOverview()
  }

  fun openList(list: ListSummary) {
    state = state.copy(opened = list)
    loadDetail(list.id)
  }

  fun closeList() {
    detailJob?.cancel()
    refreshJob?.cancel()
    state = state.copy(
      opened = null,
      items = emptyList(),
      total = 0,
      detailLoading = false,
      detailFailed = false,
      loadingMore = false,
      pinBusy = false,
    )
  }

  fun retryDetail() {
    state.opened?.let { loadDetail(it.id) }
  }

  fun loadMore() {
    val list = state.opened ?: return
    if (state.detailLoading || state.loadingMore || state.items.size >= state.total) return
    state = state.copy(loadingMore = true)
    detailJob = viewModelScope.launch {
      try {
        val page = api.list(list.id, offset = state.items.size, limit = PAGE)
        state = state.copy(
          items = state.items + page.items,
          total = page.total.coerceAtLeast(state.total),
          loadingMore = false,
        )
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (_: ApiError) {
        state = state.copy(loadingMore = false)
      }
    }
  }

  fun togglePin() {
    val opened = state.opened ?: return
    if (state.pinBusy) return
    val before = state.lists
    val wanted = !opened.pinned
    val optimistic = opened.copy(pinned = wanted)
    state = state.copy(
      opened = optimistic,
      lists = state.lists.map { if (it.id == opened.id) optimistic else it },
      pinBusy = true,
    )
    pinJob = viewModelScope.launch {
      try {
        val answer = api.pinList(opened.id, wanted)
        state = state.copy(
          opened = state.opened?.let { if (it.id == answer.id) answer else it },
          lists = state.lists.map { if (it.id == answer.id) answer else it },
          pinBusy = false,
        )
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (error: ApiError) {
        state = state.copy(
          opened = state.opened?.let { if (it.id == opened.id) opened else it },
          lists = before,
          pinBusy = false,
          notice = error,
        )
      }
    }
  }

  fun consumeNotice() {
    if (state.notice != null) state = state.copy(notice = null)
  }

  private fun loadOverview() {
    overviewJob?.cancel()
    refreshJob?.cancel()
    state = state.copy(loading = true, failed = false, failure = null)
    overviewJob = viewModelScope.launch {
      try {
        val answer = api.lists()
        state = state.copy(
          lists = answer.lists,
          available = answer.available,
          loading = false,
          failed = false,
        )
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (error: ApiError) {
        state = state.copy(loading = false, failed = true, failure = error)
      }
    }
  }

  private fun loadDetail(id: String) {
    detailJob?.cancel()
    refreshJob?.cancel()
    state = state.copy(
      items = emptyList(),
      total = 0,
      detailLoading = true,
      detailFailed = false,
      loadingMore = false,
    )
    detailJob = viewModelScope.launch {
      try {
        val answer = api.list(id, offset = 0, limit = PAGE)
        state = state.copy(
          opened = answer.list,
          lists = state.lists.map { if (it.id == answer.list.id) answer.list else it },
          items = answer.items,
          total = answer.total,
          detailLoading = false,
          detailFailed = false,
        )
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (_: ApiError) {
        state = state.copy(detailLoading = false, detailFailed = true)
      }
    }
  }

  companion object {
    const val PAGE = 60

    fun factory(api: ListsApi) = viewModelFactory { initializer { ListsViewModel(api) } }
  }
}
