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
  private var overviewGeneration = 0
  private var connectPollGeneration = 0
  private var syncPollGeneration = 0
  private var connectPollJob: Job? = null
  private var syncPollJob: Job? = null
  private var linkedNoticeSent = false

  init {
    if (!child) load()
  }

  fun load() {
    if (child) return
    val generation = ++overviewGeneration
    state = TraktState.Loading
    viewModelScope.launch {
      try {
        val overview = api.trackers()
        if (generation == overviewGeneration) {
          linkedNoticeSent = traktLink(overview) != null
          state = TraktState.Ready(overview = overview)
        }
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (error: ApiError) {
        if (generation == overviewGeneration) state = failureState(error.failure)
      }
    }
  }

  fun openPanel() {
    if (child || state is TraktState.Hidden) return
    panelOpen = true
    stopConnectPoll()
    stopSyncPoll()
    val generation = ++overviewGeneration
    if (state !is TraktState.Ready) state = TraktState.Loading
    viewModelScope.launch {
      try {
        val overview = api.trackers()
        if (!panelOpen || generation != overviewGeneration) return@launch
        val connect = api.traktConnectStatus().normalized()
        if (!panelOpen || generation != overviewGeneration) return@launch
        state = TraktState.Ready(overview = overview, connect = connect)
        when (connect.status) {
          "pending" -> startConnectPoll()
          "linked" -> acceptLinked(connect)
          else -> Unit
        }
        if (traktLink(overview)?.syncing == true) startSyncPoll()
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (error: ApiError) {
        if (panelOpen && generation == overviewGeneration) state = failureState(error.failure)
      }
    }
  }

  fun closePanel() {
    panelOpen = false
    overviewGeneration += 1
    stopConnectPoll()
    stopSyncPoll()
  }

  fun startConnect() {
    val ready = state as? TraktState.Ready ?: return
    if (child || ready.busy || !canConnect(ready.overview)) return
    linkedNoticeSent = false
    overviewGeneration += 1
    stopConnectPoll()
    state = ready.copy(busy = true, confirmDisconnect = false)
    viewModelScope.launch {
      val next = try {
        api.startTraktConnect().normalized()
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (error: ApiError) {
        state = failureState(error.failure)
        return@launch
      }
      acceptConnectStatus(next)
    }
  }

  fun cancelConnect() {
    val ready = state as? TraktState.Ready ?: return
    if (child || ready.busy) return
    overviewGeneration += 1
    stopConnectPoll()
    state = ready.copy(busy = true, confirmDisconnect = false)
    viewModelScope.launch {
      try {
        api.cancelTraktConnect()
        val current = state as? TraktState.Ready ?: return@launch
        state = current.copy(connect = TrackerConnectStatusDto(), busy = false, confirmDisconnect = false)
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (error: ApiError) {
        state = failureState(error.failure)
      }
    }
  }

  fun syncNow() {
    val ready = state as? TraktState.Ready ?: return
    val link = traktLink(ready.overview) ?: return
    if (child || ready.busy || link.state == "needs-sign-in" || link.syncing == true) return
    overviewGeneration += 1
    stopSyncPoll()
    state = ready.copy(busy = true, confirmDisconnect = false)
    viewModelScope.launch {
      try {
        api.syncTrakt()
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (error: ApiError) {
        state = failureState(error.failure)
        return@launch
      }
      val overview = try {
        api.trackers()
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (error: ApiError) {
        state = failureState(error.failure)
        return@launch
      }
      val current = state as? TraktState.Ready ?: return@launch
      state = current.copy(overview = overview, busy = false, confirmDisconnect = false)
      if (panelOpen && traktLink(overview)?.syncing == true) startSyncPoll()
    }
  }

  fun requestDisconnect() {
    val ready = state as? TraktState.Ready ?: return
    if (child || ready.busy || ready.confirmDisconnect) return
    state = ready.copy(confirmDisconnect = true)
  }

  fun cancelDisconnect() {
    val ready = state as? TraktState.Ready ?: return
    if (!ready.confirmDisconnect || ready.busy) return
    state = ready.copy(confirmDisconnect = false)
  }

  fun confirmDisconnect() {
    val ready = state as? TraktState.Ready ?: return
    if (child || ready.busy || !ready.confirmDisconnect) return
    overviewGeneration += 1
    stopConnectPoll()
    stopSyncPoll()
    state = ready.copy(busy = true)
    viewModelScope.launch {
      try {
        api.disconnectTrakt()
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (error: ApiError) {
        state = failureState(error.failure)
        return@launch
      }
      linkedNoticeSent = false
      eventChannel.trySend(TraktEvent.Disconnected)
      val overview = try {
        api.trackers()
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (error: ApiError) {
        state = failureState(error.failure)
        return@launch
      }
      state = TraktState.Ready(overview = overview)
    }
  }

  private fun acceptConnectStatus(status: TrackerConnectStatusDto) {
    val ready = state as? TraktState.Ready ?: return
    val normalized = status.normalized()
    state = ready.copy(connect = normalized, busy = false, confirmDisconnect = false)
    when (normalized.status) {
      "pending" -> if (panelOpen) startConnectPoll()
      "linked" -> acceptLinked(normalized)
      else -> stopConnectPoll()
    }
  }

  private fun acceptLinked(status: TrackerConnectStatusDto) {
    stopConnectPoll()
    if (!linkedNoticeSent) {
      linkedNoticeSent = true
      eventChannel.trySend(TraktEvent.Linked(status.serviceUserName.orEmpty()))
    }
    viewModelScope.launch { reloadLinkedOverview() }
  }

  private suspend fun reloadLinkedOverview() {
    val overview = try {
      api.trackers()
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (error: ApiError) {
      state = failureState(error.failure)
      return
    }
    if (!panelOpen) {
      state = (state as? TraktState.Ready)?.copy(
        overview = overview,
        connect = TrackerConnectStatusDto(),
      ) ?: TraktState.Ready(overview = overview)
      return
    }
    state = (state as? TraktState.Ready)?.copy(
      overview = overview,
      connect = TrackerConnectStatusDto(),
    ) ?: TraktState.Ready(overview = overview)
    if (traktLink(overview)?.syncing == true) startSyncPoll() else stopSyncPoll()
  }

  private fun startConnectPoll() {
    if (child || !panelOpen) return
    stopConnectPoll()
    val generation = ++connectPollGeneration
    connectPollJob = viewModelScope.launch {
      while (isActive && panelOpen && generation == connectPollGeneration) {
        delay(POLL_MS)
        val next = try {
          api.traktConnectStatus().normalized()
        } catch (cancelled: CancellationException) {
          throw cancelled
        } catch (error: ApiError) {
          if (panelOpen && generation == connectPollGeneration) {
            stopSyncPoll()
            state = failureState(error.failure)
          }
          return@launch
        }
        if (!panelOpen || generation != connectPollGeneration) return@launch
        val ready = state as? TraktState.Ready ?: return@launch
        state = ready.copy(connect = next, busy = false, confirmDisconnect = false)
        if (next.status == "pending") continue
        when (next.status) {
          "linked" -> acceptLinked(next)
          else -> stopConnectPoll()
        }
        return@launch
      }
    }
  }

  private fun stopConnectPoll() {
    connectPollGeneration += 1
    connectPollJob?.cancel()
    connectPollJob = null
  }

  private fun startSyncPoll() {
    if (child || !panelOpen) return
    stopSyncPoll()
    val generation = ++syncPollGeneration
    syncPollJob = viewModelScope.launch {
      while (isActive && panelOpen && generation == syncPollGeneration) {
        delay(POLL_MS)
        val overview = try {
          api.trackers()
        } catch (cancelled: CancellationException) {
          throw cancelled
        } catch (_: ApiError) {
          continue
        }
        if (!panelOpen || generation != syncPollGeneration) return@launch
        val ready = state as? TraktState.Ready ?: return@launch
        state = ready.copy(overview = overview)
        if (traktLink(overview)?.syncing != true) {
          stopSyncPoll()
          return@launch
        }
      }
    }
  }

  private fun stopSyncPoll() {
    syncPollGeneration += 1
    syncPollJob?.cancel()
    syncPollJob = null
  }

  private fun failureState(failure: ApiFailure): TraktState =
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
