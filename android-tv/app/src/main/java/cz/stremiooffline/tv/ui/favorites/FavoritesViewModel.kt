package cz.stremiooffline.tv.ui.favorites

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import cz.stremiooffline.tv.data.ApiError
import cz.stremiooffline.tv.data.FavoriteFilter
import cz.stremiooffline.tv.data.FavoriteItemDto
import cz.stremiooffline.tv.data.FavoritesApi
import cz.stremiooffline.tv.data.FavoritesPage
import cz.stremiooffline.tv.ui.readAgain
import cz.stremiooffline.tv.ui.retrying
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch

data class FavoritesState(
  val filter: FavoriteFilter = FavoriteFilter.All,
  val items: List<FavoriteItemDto> = emptyList(),
  val total: Int = 0,
  /** Entries read so far, the ones this app does not know included. */
  val loaded: Int = 0,
  val loading: Boolean = true,
  val loadingMore: Boolean = false,
  val error: Boolean = false,
  /** A media server that could not be read: the local stars are still there. */
  val partial: Boolean = false,
)

/** The one Favourites grid: the merged list, its filter and its pages. Held in a view model so
 *  the filter and the rows survive a rail section switch without being persisted anywhere. */
class FavoritesViewModel(private val api: FavoritesApi) : ViewModel() {

  var state by mutableStateOf(FavoritesState())
    private set

  /** The card the grid last focused, kept across a section swap and a detail return. */
  var selectedKey by mutableStateOf("")

  private var job: Job? = null
  private var refreshJob: Job? = null
  private var started = false

  fun start() {
    if (started) return
    started = true
    load(FavoriteFilter.All)
  }

  fun select(filter: FavoriteFilter) {
    if (filter == state.filter) return
    selectedKey = ""
    load(filter)
  }

  /** Re-reads the current filter on return: a star removed in a detail disappears. */
  fun refresh() {
    val filter = state.filter
    if (state.loading) return
    // A page on its way was counted from the list as it was.
    job?.cancel()
    state = state.copy(loadingMore = false)
    refreshJob?.cancel()
    refreshJob = viewModelScope.launch {
      val pages = try {
        retrying { readAgain({ state.loaded }, FavoritesPage::received, FavoritesPage::total) { skip -> api.favorites(filter, limit = PAGE, skip = skip) } }
      } catch (_: ApiError) {
        null
      } ?: return@launch
      state = state.copy(
        items = pages.flatMap { it.items }.distinctBy { it.key },
        total = pages.last().total,
        loaded = pages.sumOf { it.received },
        error = false, partial = pages.any { it.partial },
      )
    }
  }

  fun retry() {
    load(state.filter)
  }

  fun loadMore() {
    if (state.loading || state.loadingMore || state.loaded >= state.total) return
    state = state.copy(loadingMore = true)
    job = viewModelScope.launch {
      try {
        val page = api.favorites(state.filter, limit = PAGE, skip = state.loaded)
        state = state.copy(items = (state.items + page.items).distinctBy { it.key }, loaded = state.loaded + page.received, total = page.total.coerceAtLeast(state.total), loadingMore = false, partial = state.partial || page.partial)
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (_: ApiError) {
        state = state.copy(loadingMore = false)
      }
    }
  }

  private fun load(filter: FavoriteFilter) {
    job?.cancel()
    refreshJob?.cancel()
    state = state.copy(filter = filter, items = emptyList(), total = 0, loaded = 0, loading = true, loadingMore = false, error = false, partial = false)
    job = viewModelScope.launch {
      val page = pageOrNull(filter, 0)
      state = if (page == null) {
        state.copy(loading = false, error = true)
      } else {
        state.copy(items = page.items, total = page.total, loaded = page.received, loading = false, error = false, partial = page.partial)
      }
    }
  }

  private suspend fun pageOrNull(filter: FavoriteFilter, skip: Int): FavoritesPage? = try {
    api.favorites(filter, limit = PAGE, skip = skip)
  } catch (cancelled: CancellationException) {
    throw cancelled
  } catch (_: ApiError) {
    null
  }

  companion object {
    const val PAGE = 60

    fun factory(api: FavoritesApi) = viewModelFactory { initializer { FavoritesViewModel(api) } }
  }
}
