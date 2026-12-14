package cz.stremiooffline.tv.ui.settings

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import cz.stremiooffline.tv.data.ApiError
import cz.stremiooffline.tv.data.ApiFailure
import cz.stremiooffline.tv.data.TrackerApi
import cz.stremiooffline.tv.data.TrackerConnectStatusDto
import cz.stremiooffline.tv.data.TrackerLinkDto
import cz.stremiooffline.tv.data.TrackerOverviewDto
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

internal const val POLL_MS = 3_000L

sealed interface TraktState {
  data object Hidden : TraktState
  data object Loading : TraktState
  data class Failed(val failure: ApiFailure) : TraktState
  data class Ready(
    val overview: TrackerOverviewDto,
    val connect: TrackerConnectStatusDto = TrackerConnectStatusDto(),
    val busy: Boolean = false,
    val confirmDisconnect: Boolean = false,
  ) : TraktState
}

sealed interface TraktEvent {
  data class Linked(val serviceUserName: String) : TraktEvent
  data object Disconnected : TraktEvent
}

class TraktViewModel(
  private val api: TrackerApi,
  private val child: Boolean = false,
) : ViewModel() {

  var state by mutableStateOf<TraktState>(if (child) TraktState.Hidden else TraktState.Loading)
    private set

  private val eventChannel = Channel<TraktEvent>(Channel.BUFFERED)
  val events: Flow<TraktEvent> = eventChannel.receiveAsFlow()

  private var panelOpen = false
  private var panelGeneration = 0L
  private var panelJob: Job? = null
  private var reloadJob: Job? = null
  private var connectPollJob: Job? = null
  private var syncPollJob: Job? = null
  private var linkedNoticeSent = false

  init {
    if (!child) load()
  }

  fun load() {
    if (child) return
    panelOpen = false
    val generation = ++panelGeneration
    cancelPanelWork()
    state = TraktState.Loading
    viewModelScope.launch {
      try {
        val overview = api.trackers()
        if (generation != panelGeneration) return@launch
        linkedNoticeSent = traktLink(overview) != null
        state = TraktState.Ready(overview = overview)
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (error: ApiError) {
        if (generation == panelGeneration) state = overviewFailure(error.failure)
      }
    }
  }

  fun openPanel() {
    if (child || state is TraktState.Hidden) return
    panelOpen = true
    val generation = beginPanelOperation()
    if (state !is TraktState.Ready) state = TraktState.Loading
    panelJob = viewModelScope.launch {
      val overview = try {
        api.trackers()
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (error: ApiError) {
        failOverview(generation, error)
        return@launch
      }
      if (!currentPanel(generation)) return@launch
      val connect = try {
        api.traktConnectStatus().normalized()
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (error: ApiError) {
        failPanel(generation, error)
        return@launch
      }
      if (!currentPanel(generation)) return@launch
      state = TraktState.Ready(overview = overview, connect = connect)
      when (connect.status) {
        "pending" -> startConnectPoll(generation)
        "linked" -> {
          acceptLinked(connect, generation)
          return@launch
        }
      }
      if (traktLink(overview)?.syncing == true) startSyncPoll(generation)
    }
  }

  fun closePanel() {
    panelOpen = false
    panelGeneration += 1
    cancelPanelWork()
  }

  fun startConnect() {
    val ready = state as? TraktState.Ready ?: return
    if (child || !panelOpen || ready.busy || !canConnect(ready.overview)) return
    linkedNoticeSent = false
    val generation = beginPanelOperation()
    state = ready.copy(busy = true, confirmDisconnect = false)
    panelJob = viewModelScope.launch {
      val next = try {
        api.startTraktConnect().normalized()
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (error: ApiError) {
        failPanel(generation, error)
        return@launch
      }
      if (!currentPanel(generation)) return@launch
      acceptConnectStatus(next, generation)
    }
  }

  fun cancelConnect() {
    val ready = state as? TraktState.Ready ?: return
    if (child || !panelOpen || ready.busy) return
    val generation = beginPanelOperation()
    state = ready.copy(busy = true, confirmDisconnect = false)
    panelJob = viewModelScope.launch {
      try {
        api.cancelTraktConnect()
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (error: ApiError) {
        failPanel(generation, error)
        return@launch
      }
      if (!currentPanel(generation)) return@launch
      val current = state as? TraktState.Ready ?: return@launch
      state = current.copy(connect = TrackerConnectStatusDto(), busy = false, confirmDisconnect = false)
    }
  }

  fun syncNow() {
    val ready = state as? TraktState.Ready ?: return
    val link = traktLink(ready.overview) ?: return
    if (child || !panelOpen || ready.busy || link.state == "needs-sign-in" || link.syncing == true) return
    val generation = beginPanelOperation()
    state = ready.copy(busy = true, confirmDisconnect = false)
    panelJob = viewModelScope.launch {
      try {
        api.syncTrakt()
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (error: ApiError) {
        failPanel(generation, error)
        return@launch
      }
      if (!currentPanel(generation)) return@launch
      val overview = try {
        api.trackers()
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (error: ApiError) {
        failPanel(generation, error)
        return@launch
      }
      if (!currentPanel(generation)) return@launch
      val current = state as? TraktState.Ready ?: return@launch
      state = current.copy(overview = overview, busy = false, confirmDisconnect = false)
      if (traktLink(overview)?.syncing == true) startSyncPoll(generation)
    }
  }

  fun requestDisconnect() {
    val ready = state as? TraktState.Ready ?: return
    if (child || !panelOpen || ready.busy || ready.confirmDisconnect) return
    state = ready.copy(confirmDisconnect = true)
  }

  fun cancelDisconnect() {
    val ready = state as? TraktState.Ready ?: return
    if (!panelOpen || !ready.confirmDisconnect || ready.busy) return
    state = ready.copy(confirmDisconnect = false)
  }

  fun confirmDisconnect() {
    val ready = state as? TraktState.Ready ?: return
    if (child || !panelOpen || ready.busy || !ready.confirmDisconnect) return
    val generation = beginPanelOperation()
    state = ready.copy(busy = true)
    panelJob = viewModelScope.launch {
      try {
        api.disconnectTrakt()
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (error: ApiError) {
        failPanel(generation, error)
        return@launch
      }
      if (!currentPanel(generation)) return@launch
      linkedNoticeSent = false
      eventChannel.trySend(TraktEvent.Disconnected)
      val overview = try {
        api.trackers()
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (error: ApiError) {
        failPanel(generation, error)
        return@launch
      }
      if (!currentPanel(generation)) return@launch
      state = TraktState.Ready(overview = overview)
    }
  }

  private fun beginPanelOperation(): Long {
    cancelPanelWork()
    return ++panelGeneration
  }

  private fun currentPanel(generation: Long): Boolean =
    panelOpen && generation == panelGeneration

  private fun cancelPanelWork() {
    panelJob?.cancel()
    panelJob = null
    reloadJob?.cancel()
    reloadJob = null
    stopConnectPoll()
    stopSyncPoll()
  }

  private fun acceptConnectStatus(status: TrackerConnectStatusDto, generation: Long) {
    if (!currentPanel(generation)) return
    val ready = state as? TraktState.Ready ?: return
    val normalized = status.normalized()
    state = ready.copy(connect = normalized, busy = false, confirmDisconnect = false)
    when (normalized.status) {
      "pending" -> startConnectPoll(generation)
      "linked" -> acceptLinked(normalized, generation)
      else -> stopConnectPoll()
    }
  }

  private fun acceptLinked(status: TrackerConnectStatusDto, generation: Long) {
    if (!currentPanel(generation)) return
    stopConnectPoll()
    if (!linkedNoticeSent) {
      linkedNoticeSent = true
      eventChannel.trySend(TraktEvent.Linked(status.serviceUserName.orEmpty()))
    }
    reloadJob?.cancel()
    reloadJob = viewModelScope.launch { reloadLinkedOverview(generation) }
  }

  private suspend fun reloadLinkedOverview(generation: Long) {
    val overview = try {
      api.trackers()
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (error: ApiError) {
      failPanel(generation, error)
      return
    }
    if (!currentPanel(generation)) return
    val current = state as? TraktState.Ready ?: return
    state = current.copy(overview = overview, connect = TrackerConnectStatusDto())
    if (traktLink(overview)?.syncing == true) startSyncPoll(generation) else stopSyncPoll()
  }

  private fun startConnectPoll(generation: Long) {
    if (child || !currentPanel(generation)) return
    stopConnectPoll()
    connectPollJob = viewModelScope.launch {
      while (isActive && currentPanel(generation)) {
        delay(POLL_MS)
        val next = try {
          api.traktConnectStatus().normalized()
        } catch (cancelled: CancellationException) {
          throw cancelled
        } catch (error: ApiError) {
          failPanel(generation, error)
          return@launch
        }
        if (!currentPanel(generation)) return@launch
        val ready = state as? TraktState.Ready ?: return@launch
        state = ready.copy(connect = next, busy = false, confirmDisconnect = false)
        if (next.status == "pending") continue
        connectPollJob = null
        if (next.status == "linked") acceptLinked(next, generation)
        return@launch
      }
    }
  }

  private fun stopConnectPoll() {
    connectPollJob?.cancel()
    connectPollJob = null
  }

  private fun startSyncPoll(generation: Long) {
    if (child || !currentPanel(generation)) return
    stopSyncPoll()
    syncPollJob = viewModelScope.launch {
      while (isActive && currentPanel(generation)) {
        delay(POLL_MS)
        val overview = try {
          api.trackers()
        } catch (cancelled: CancellationException) {
          throw cancelled
        } catch (_: ApiError) {
          continue
        }
        if (!currentPanel(generation)) return@launch
        val ready = state as? TraktState.Ready ?: return@launch
        state = ready.copy(overview = overview)
        if (traktLink(overview)?.syncing != true) {
          syncPollJob = null
          return@launch
        }
      }
    }
  }

  private fun stopSyncPoll() {
    syncPollJob?.cancel()
    syncPollJob = null
  }

  private fun failOverview(generation: Long, error: ApiError) {
    if (!currentPanel(generation)) return
    if (error.failure == ApiFailure.NotFound || error.failure == ApiFailure.Forbidden) {
      panelOpen = false
      panelGeneration += 1
      state = TraktState.Hidden
    } else {
      state = TraktState.Failed(error.failure)
    }
  }

  private fun failPanel(generation: Long, error: ApiError) {
    if (!currentPanel(generation)) return
    state = TraktState.Failed(error.failure)
    stopSyncPoll()
  }

  private fun overviewFailure(failure: ApiFailure): TraktState =
    if (failure == ApiFailure.NotFound || failure == ApiFailure.Forbidden) {
      TraktState.Hidden
    } else {
      TraktState.Failed(failure)
    }

  private fun canConnect(overview: TrackerOverviewDto): Boolean =
    overview.enabled && overview.clientIdConfigured && overview.keyAvailable

  private fun TrackerConnectStatusDto.normalized(): TrackerConnectStatusDto =
    if (status in CONNECT_STATUSES) this else TrackerConnectStatusDto()

  companion object {
    private val CONNECT_STATUSES = setOf("none", "pending", "linked", "denied", "expired", "failed")

    fun factory(api: TrackerApi, child: Boolean = false) =
      viewModelFactory { initializer { TraktViewModel(api, child) } }
  }
}

internal fun traktLink(overview: TrackerOverviewDto): TrackerLinkDto? =
  overview.links.firstOrNull { it.provider == "trakt" }
