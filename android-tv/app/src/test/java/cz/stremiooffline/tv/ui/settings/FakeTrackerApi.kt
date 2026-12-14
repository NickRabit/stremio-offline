package cz.stremiooffline.tv.ui.settings

import cz.stremiooffline.tv.data.TrackerApi
import cz.stremiooffline.tv.data.TrackerConnectStatusDto
import cz.stremiooffline.tv.data.TrackerLinkDto
import cz.stremiooffline.tv.data.TrackerOverviewDto

internal fun availableTrackers(
  link: TrackerLinkDto? = null,
): TrackerOverviewDto = TrackerOverviewDto(
  enabled = true,
  clientIdConfigured = true,
  keyAvailable = true,
  links = listOfNotNull(link),
)

internal fun linkedTrakt(
  state: String = "ok",
  name: String = "Ada",
  pending: Int = 0,
  couldNotSend: Int = 0,
  lastSyncAt: String? = null,
  syncing: Boolean? = null,
  skipped: Int? = null,
): TrackerLinkDto = TrackerLinkDto(
  provider = "trakt",
  serviceUserName = name,
  state = state,
  linkedAt = "2026-01-01T00:00:00Z",
  pending = pending,
  couldNotSend = couldNotSend,
  lastSyncAt = lastSyncAt,
  syncing = syncing,
  skipped = skipped,
)

internal fun pendingTrakt(
  code: String = "ABCD1234",
  url: String = "https://trakt.tv/activate",
): TrackerConnectStatusDto = TrackerConnectStatusDto(
  status = "pending",
  userCode = code,
  verificationUrl = url,
  expiresAt = "2026-01-01T00:05:00Z",
)

internal class FakeTrackerApi(
  var defaultOverview: TrackerOverviewDto = availableTrackers(),
) : TrackerApi {

  var trackersAnswer: suspend () -> TrackerOverviewDto = { defaultOverview }
  var startAnswer: suspend () -> TrackerConnectStatusDto = { pendingTrakt() }
  var statusAnswer: suspend () -> TrackerConnectStatusDto = { TrackerConnectStatusDto() }
  var cancelAnswer: suspend () -> Unit = {}
  var disconnectAnswer: suspend () -> Unit = {}
  var syncAnswer: suspend () -> Unit = {}

  var trackersCalls = 0
    private set
  var startCalls = 0
    private set
  var statusCalls = 0
    private set
  var cancelCalls = 0
    private set
  var disconnectCalls = 0
    private set
  var syncCalls = 0
    private set

  override suspend fun trackers(): TrackerOverviewDto {
    trackersCalls += 1
    return trackersAnswer()
  }

  override suspend fun startTraktConnect(): TrackerConnectStatusDto {
    startCalls += 1
    return startAnswer()
  }

  override suspend fun traktConnectStatus(): TrackerConnectStatusDto {
    statusCalls += 1
    return statusAnswer()
  }

  override suspend fun cancelTraktConnect() {
    cancelCalls += 1
    cancelAnswer()
  }

  override suspend fun disconnectTrakt() {
    disconnectCalls += 1
    disconnectAnswer()
  }

  override suspend fun syncTrakt() {
    syncCalls += 1
    syncAnswer()
  }
}
