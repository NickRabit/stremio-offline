@file:OptIn(UnstableApi::class)

package cz.stremiooffline.tv.ui.player

import android.app.ActivityManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import android.os.PowerManager
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import androidx.annotation.OptIn
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableDoubleStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.TrackSelectionOverride
import androidx.media3.common.Tracks
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.HttpDataSource
import androidx.media3.datasource.okhttp.OkHttpDataSource
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.hls.HlsMediaSource
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.exoplayer.source.MediaSource
import androidx.media3.exoplayer.upstream.DefaultLoadErrorHandlingPolicy
import androidx.media3.exoplayer.upstream.LoadErrorHandlingPolicy
import androidx.media3.exoplayer.upstream.Loader
import androidx.media3.session.MediaSession
import androidx.media3.ui.AspectRatioFrameLayout
import androidx.media3.ui.PlayerView
import java.util.UUID
import cz.stremiooffline.tv.R
import cz.stremiooffline.tv.catalog.ProgressKey
import cz.stremiooffline.tv.catalog.Streams
import cz.stremiooffline.tv.data.PictureZoomSteps
import cz.stremiooffline.tv.data.RemoteItemContext
import cz.stremiooffline.tv.data.AddonDto
import cz.stremiooffline.tv.data.AddonSubtitleDto
import cz.stremiooffline.tv.data.IntroSegmentsDto
import cz.stremiooffline.tv.data.NetworkPlace
import cz.stremiooffline.tv.data.SettingsResponse
import cz.stremiooffline.tv.data.ApiError
import cz.stremiooffline.tv.data.StreamDto
import cz.stremiooffline.tv.data.TvApi
import cz.stremiooffline.tv.data.UNKNOWN_MEDIA_SERVER_LABEL
import cz.stremiooffline.tv.data.mediaServerJoinedLabel
import cz.stremiooffline.tv.data.TvPreferences
import cz.stremiooffline.tv.playback.NightAudioProcessor
import cz.stremiooffline.tv.playback.TvRenderersFactory
import cz.stremiooffline.tv.diagnostics.AppLog
import cz.stremiooffline.tv.playback.NextEpisode
import cz.stremiooffline.tv.playback.PlaybackController
import cz.stremiooffline.tv.playback.PlaybackDiagnostics
import cz.stremiooffline.tv.playback.PlaybackError
import cz.stremiooffline.tv.playback.SourceReplacement
import cz.stremiooffline.tv.playback.PlaybackMode
import cz.stremiooffline.tv.playback.PlaybackState
import cz.stremiooffline.tv.playback.PlayerTrack
import cz.stremiooffline.tv.playback.PlayerTrackGroup
import cz.stremiooffline.tv.playback.Progress
import cz.stremiooffline.tv.playback.QualityChoice
import cz.stremiooffline.tv.playback.ReplaySource
import cz.stremiooffline.tv.playback.SidecarState
import cz.stremiooffline.tv.playback.SubtitleChoice
import cz.stremiooffline.tv.playback.SubtitleDelay
import cz.stremiooffline.tv.playback.unnamed
import cz.stremiooffline.tv.playback.VersionProgress
import cz.stremiooffline.tv.playback.VttCue
import cz.stremiooffline.tv.playback.SegmentKind
import cz.stremiooffline.tv.playback.StillWatchingContinue
import cz.stremiooffline.tv.live.BindLivePlayer
import cz.stremiooffline.tv.playback.StillWatchingGate
import cz.stremiooffline.tv.playback.stillWatchingContinue
import cz.stremiooffline.tv.playback.fitSegments
import cz.stremiooffline.tv.playback.UpNextTrigger
import cz.stremiooffline.tv.playback.activeSegment
import cz.stremiooffline.tv.playback.absoluteCues
import cz.stremiooffline.tv.playback.activeCue
import cz.stremiooffline.tv.playback.browserCapabilities
import cz.stremiooffline.tv.playback.detectCapabilities
import cz.stremiooffline.tv.playback.speakerOutput
import cz.stremiooffline.tv.playback.diagPath
import cz.stremiooffline.tv.playback.introQueryOf
import cz.stremiooffline.tv.playback.ChosenAudio
import cz.stremiooffline.tv.playback.ChosenAudioTrackSelector
import cz.stremiooffline.tv.playback.chooseOnline
import cz.stremiooffline.tv.playback.nameOnlineTracks
import cz.stremiooffline.tv.playback.onOnlineError
import cz.stremiooffline.tv.playback.onlineMediaSource
import cz.stremiooffline.tv.playback.matchTrack
import cz.stremiooffline.tv.playback.preferAudio
import cz.stremiooffline.tv.playback.nextEpisodeOf
import cz.stremiooffline.tv.playback.CatalogueNext
import cz.stremiooffline.tv.playback.EndAction
import cz.stremiooffline.tv.playback.endAction
import cz.stremiooffline.tv.playback.parseVtt
import cz.stremiooffline.tv.playback.qualityChoice
import cz.stremiooffline.tv.playback.replaySource
import cz.stremiooffline.tv.playback.sidecarAdvanced
import cz.stremiooffline.tv.playback.sidecarPollDelay
import cz.stremiooffline.tv.playback.sidecarRefresh
import cz.stremiooffline.tv.playback.upNextPoint
import cz.stremiooffline.tv.ui.catalog.SourcesPanel
import cz.stremiooffline.tv.ui.catalog.BindSourceProfiles
import cz.stremiooffline.tv.ui.catalog.OfferedSources
import cz.stremiooffline.tv.ui.catalog.SourceFilterState
import cz.stremiooffline.tv.ui.catalog.libraryAddonIdentity
import cz.stremiooffline.tv.ui.catalog.localShufflePlayTarget
import cz.stremiooffline.tv.ui.catalog.remoteShufflePlayTarget
import cz.stremiooffline.tv.ui.catalog.RemoteSourcesFailure
import cz.stremiooffline.tv.ui.catalog.sourceFilterChips
import cz.stremiooffline.tv.ui.detail.PlayTarget
import cz.stremiooffline.tv.ui.detail.ShuffleRun
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.android.awaitFrame
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.isActive
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.selects.select
import kotlinx.coroutines.withTimeoutOrNull

const val TagRemoteSourcesRetry = "player_remote_sources_retry"

@Composable
fun PlayerScreen(
  api: TvApi,
  target: PlayTarget,
  catalogue: Boolean = true,
  /** Leaving reports the source the session ended on, so the caller can keep naming it. */
  onExit: (String?) -> Unit,
  /** The other sources the caller offers for this title; a library file has none. */
  sources: List<StreamDto> = emptyList(),
  /** The caller is still waiting on addons, so the list above may still grow. */
  sourcesLoading: Boolean = false,
  /** A remote source group that failed, named in the panel and retryable. */
  sourcesRemoteFailure: RemoteSourcesFailure? = null,
  /** The rules profile a row's break note follows, as the caller sorted the list. */
  ruleNoteProfileId: String? = null,
  /** Re-runs only the caller's source discovery, leaving the running session alone. */
  onSourcesRetry: (() -> Unit)? = null,
  /** The episode after a catalogue play, as the detail that started it offers it. */
  catalogueNext: CatalogueNext? = null,
  /** A source the viewer chose in this player, for the detail to carry to the next episode. */
  onSourceChosen: (StreamDto) -> Unit = {},
  /** The next episode's play that detail resolved; it replaces the episode that ended. */
  nextTarget: PlayTarget? = null,
  onNextTargetTaken: () -> Unit = {},
  createPlayer: (Context, okhttp3.OkHttpClient, NightAudioProcessor) -> ExoPlayer = ::buildExoPlayer,
  /** The wall clock the age of a listed source is measured on. */
  clock: () -> Long = System::currentTimeMillis,
) {
  val context = LocalContext.current
  val deviceStreamSort = remember(context) { TvPreferences(context).deviceStreamSort }
  val deviceStreamSortAway = remember(context) { TvPreferences(context).deviceStreamSortAway }
  val away by NetworkPlace.away.collectAsState()
  val lifecycle = LocalLifecycleOwner.current.lifecycle
  // The device's own decoders decide the routing and the labels; "Prefer server conversion" only
  // changes the lists the start sends, so the server treats the TV like a browser.
  var capabilities by remember { mutableStateOf(detectCapabilities(context)) }
  var speakers by remember { mutableStateOf(speakerOutput(context)) }
  val startCapabilities = remember(capabilities) {
    if (TvPreferences(context).preferConversion) browserCapabilities(capabilities) else capabilities
  }
  // The teardown save and delete must outlive the composition, so the controller gets its own
  // scope rather than the one Compose cancels on dispose.
  val sessionScope = remember { CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate) }
  val controller = remember(api) { PlaybackController(api, sessionScope, System::currentTimeMillis, capabilities, startCapabilities) }
  SideEffect { controller.updateCapabilities(capabilities, startCapabilities) }
  // Interactive calls (a source switch, Try again) must die with the screen, so a late account read
  // can never start a session after the viewer left.
  val scope = rememberCoroutineScope()
  val state by controller.state.collectAsStateWithLifecycle()
  val subtitleReplay = remember { SubtitleReplayHolder() }
  LaunchedEffect(state.startedAt) {
    subtitleReplay.reset()
  }

  val nightAudio = rememberNightAudio()
  val pictureFill = rememberPictureFill()
  val pictureZoom = rememberPictureZoom()
  val exoPlayer = remember(api, nightAudio.processor) { createPlayer(context, api.http, nightAudio.processor) }
  val screenRate = rememberScreenRate()
  val seat = rememberPartySeat(controller)
  val mediaSession = remember(exoPlayer) {
    MediaSession.Builder(context, partyAware(exoPlayer, seat)).setId("stremio-offline-tv-${UUID.randomUUID()}").build()
  }
  val speed = rememberPlayerSpeed(exoPlayer)

  var attempt by remember { mutableIntStateOf(0) }
  // The episode the start effect starts. A next episode replaces it, so Try again after a failed
  // next start restarts that episode instead of the title the player was opened on.
  var currentTarget by remember(target) { mutableStateOf(target) }
  var loadedUrl by remember(exoPlayer) { mutableStateOf<String?>(null) }
  var loadedSession by remember(exoPlayer) { mutableStateOf<String?>(null) }
  var playerStartAt by remember { mutableStateOf<Double?>(null) }
  var playing by remember { mutableStateOf(false) }
  // The intent to play: true from the start, so the OSD offers Pause while the video is still buffering.
  var wantsPlay by remember { mutableStateOf(true) }
  // The set stays awake for as long as the viewer means to be watching and nothing has failed.
  KeepScreenOn(enabled = (wantsPlay || seat.awake) && state.error == null)
  var position by remember { mutableDoubleStateOf(0.0) }
  // What the timeline draws: the target of a seek the server has not answered yet. Subtitle cues,
  // segment skips and the next-episode point follow the picture, so they keep [position].
  var timelinePosition by remember { mutableDoubleStateOf(0.0) }
  // Set once the session has been released. Coming back starts a fresh one, paused, at the
  // position left behind. A screensaver does not set this: the same session stays.
  var parked by remember { mutableStateOf(false) }
  var startPaused by remember { mutableStateOf(false) }
  // The window lost its target while a screensaver or another activity covered it.
  var reclaimFocus by remember { mutableIntStateOf(0) }
  var steered by remember { mutableStateOf<SteeredSeek?>(null) }
  var settings by remember { mutableStateOf(SettingsResponse()) }
  var rawSegments by remember(target.key) { mutableStateOf<IntroSegmentsDto?>(null) }
  val segments = remember(rawSegments, state.duration) { fitSegments(rawSegments, state.duration) }
  val autoSkipped = remember(target.key) { mutableSetOf<SegmentKind>() }
  var previousPosition by remember(target.key) { mutableDoubleStateOf(0.0) }
  val upNextTrigger = remember(target.key) { UpNextTrigger() }
  var sourceAddons by remember { mutableStateOf<List<AddonDto>>(emptyList()) }
  var addonSubtitles by remember { mutableStateOf<List<AddonSubtitleDto>>(emptyList()) }
  var addonFetched by remember { mutableStateOf(false) }
  /** The next episode whose own addon subtitles are still to be asked beside its session. */
  var nextSubtitlesFor by remember { mutableStateOf<PlayTarget?>(null) }
  // The name the OSD and the loading overlay show; it follows the next episode too.
  var title by remember(target.key) { mutableStateOf(target.title) }
  // Subtitle polling runs only while the player is on screen: leaving the app releases the session.
  var resumed by remember { mutableStateOf(true) }

  var tracksOpen by remember { mutableStateOf(false) }
  var diagnosticsOpen by remember { mutableStateOf(false) }
  var sourcesOpen by remember { mutableStateOf(false) }
  var qualityOpen by remember { mutableStateOf(false) }
  var chaptersOpen by remember { mutableStateOf(false) }
  // A source switch that has not landed yet: the target to retry, the target to go back to, and
  // the position both must resume at.
  var switchTarget by remember { mutableStateOf<PlayTarget?>(null) }
  var previousTarget by remember { mutableStateOf<PlayTarget?>(null) }
  var switchAt by remember { mutableDoubleStateOf(0.0) }
  // The button that opened a panel takes the remote back once the panel and its focus trap are
  // gone; the request waits for the frame that removed them.
  var restoreFocus by remember { mutableStateOf<FocusRequester?>(null) }
  var nextEpisode by remember { mutableStateOf<NextEpisode?>(null) }
  var nextCard by remember { mutableStateOf(false) }
  val stillWatching = remember { StillWatchingGate() }
  var stillAsk by remember { mutableStateOf(false) }
  // The picture reached its end; a seek back or the next session clears it.
  var ended by remember { mutableStateOf(false) }
  // The library is still being asked for a next episode, so an end now waits for its answer.
  var nextPending by remember { mutableStateOf(false) }
  // The detail is picking the next catalogue episode's source.
  var advancing by remember { mutableStateOf(false) }
  // A next episode replaces the file the caller's list was gathered for, so its addon rows name
  // the episode that just ended. The list is dropped with it rather than offered for the new file.
  var fileReplaced by remember { mutableStateOf(false) }
  var replacementSources by remember { mutableStateOf<OfferedSources?>(null) }
  var replacementSourcesLoading by remember { mutableStateOf(false) }
  var replacementSourcesEpoch by remember { mutableIntStateOf(0) }
  // The list read again because it grew old. It stands over the rows the caller handed over until
  // the episode changes, and each source id is timed from when it was first offered here.
  var renewedSources by remember { mutableStateOf<OfferedSources?>(null) }
  var renewalEpoch by remember { mutableIntStateOf(0) }
  var renewal by remember { mutableStateOf<Job?>(null) }
  // A row the new listing no longer names keeps its old time; this keeps it from re-reading the
  // whole title at every later open.
  var renewedAt by remember { mutableStateOf<Long?>(null) }
  val listedAt = remember { mutableMapOf<String, Long>() }
  // The row a switch asked for, so a refusal for an expired id can find it again in a fresh list.
  var switchStream by remember { mutableStateOf<StreamDto?>(null) }
  var expiredRetried by remember { mutableStateOf(false) }
  // A lookup of the playing row under its new id: shown while it runs, and said when it found nothing.
  var renewingPlaying by remember { mutableStateOf(false) }
  var renewFailed by remember { mutableStateOf(false) }
  var renewPlayingJob by remember { mutableStateOf<Job?>(null) }
  var renewOnWake by remember { mutableStateOf(false) }
  // Any start of its own -- a choice, a wake, Try again -- is no longer the lookup that failed.
  LaunchedEffect(state.loading) { if (state.loading && renewPlayingJob?.isActive != true) renewFailed = false }

  /** Gives up a lookup of the playing row: a new choice or a standby supersedes it. */
  fun stopRenewing() {
    renewPlayingJob?.cancel()
    renewPlayingJob = null
    renewingPlaying = false
    renewFailed = false
  }
  // Bumped by every switch, so a choice still reading the account does not start after a later one.
  var switchAttempt by remember { mutableIntStateOf(0) }
  // Bumped when a switch could not start and the running source stayed; the OSD says so.
  var sourceKept by remember { mutableIntStateOf(0) }
  // A similar version stands in for a lost source once per title; the OSD says so when it plays.
  var replacedKey by remember { mutableStateOf<String?>(null) }
  var replacementStarting by remember { mutableStateOf(false) }
  var sourceReplaced by remember { mutableIntStateOf(0) }
  var resumeAfterSwitch by remember { mutableStateOf(false) }
  // The controller's token of the switch this screen is waiting on; -1 while it is still preparing.
  var pendingSwitch by remember { mutableIntStateOf(-1) }
  // The row the session last played. A start that fails names no source, and a renewed list no
  // longer carries the old id, so the row itself is what a fresh list is searched for.
  var playedStream by remember { mutableStateOf<StreamDto?>(null) }
  // The correction lives with this playback, not beyond it.
  var delaySeconds by remember(target.key) { mutableDoubleStateOf(0.0) }
  val autoSyncState = remember(target.key) { SubtitleAutoSyncState() }
  var cues by remember { mutableStateOf<List<VttCue>>(emptyList()) }
  var failedSubtitle by remember { mutableStateOf<String?>(null) }
  val sourceFilters = remember(target.key) { SourceFilterState() }
  BindSourceProfiles(api.takeIf { catalogue }, sourceFilters)
  LaunchedEffect(api, target.key) {
    sourceAddons = if (catalogue) runCatching { api.addons() }.getOrDefault(emptyList()) else emptyList()
  }

  val currentState by rememberUpdatedState(state)
  val currentNext by rememberUpdatedState(nextEpisode)
  val currentCatalogueNext by rememberUpdatedState(catalogueNext)
  val closedShuffle = remember { mutableSetOf<String>() }

  fun dropRenewal() {
    renewalEpoch += 1
    renewal?.cancel()
    renewal = null
    renewedSources = null
    renewedAt = null
  }

  val unknownProviderLabel = stringResource(R.string.media_server_provider_unknown)
  fun loadReplacementSources(target: PlayTarget) {
    dropRenewal()
    val epoch = ++replacementSourcesEpoch
    replacementSources = OfferedSources(Streams.deduped(target.initialSources ?: target.remoteSources))
    replacementSourcesLoading = true
    scope.launch {
      LibraryPlaySources(api, catalogue, unknownProviderLabel, deviceStreamSort, deviceStreamSortAway, away).load(target) {
        if (epoch != replacementSourcesEpoch) return@load
        replacementSources = it
        replacementSourcesLoading = it.loading
      }
      if (epoch == replacementSourcesEpoch) replacementSourcesLoading = false
    }
  }

  fun closeShuffle() {
    val id = currentTarget.shuffle?.id ?: return
    if (!closedShuffle.add(id)) return
    sessionScope.launch { runCatching { api.deleteShuffle(id) } }
  }

  /** Every way out of the player releases the session first, whether or not the caller unmounts us. */
  val leave = {
    seat.closing()
    controller.release()
    closeShuffle()
    onExit(state.sourceId)
  }

  val tracksFocus = remember { FocusRequester() }
  val tracksEntry = remember { FocusRequester() }
  val sourcesFocus = remember { FocusRequester() }
  val sourcesEntry = remember { FocusRequester() }
  val qualityFocus = remember { FocusRequester() }
  val qualityEntry = remember { FocusRequester() }
  val chaptersFocus = remember { FocusRequester() }
  val chaptersEntry = remember { FocusRequester() }
  val diagnosticsFocus = remember { FocusRequester() }
  val playFocus = remember { FocusRequester() }
  val nextFocus = remember { FocusRequester() }

  LaunchedEffect(restoreFocus) {
    val target = restoreFocus ?: return@LaunchedEffect
    // The panel is gone only once the frame that removed it is applied. Asking for the button in
    // the same frame lets the removal take the focus back to the OSD's first control on a device,
    // so the request waits a frame the way `SidePanel` does when it opens.
    awaitFrame()
    // A failed start brings the error panel up in the meantime; that panel owns the remote then.
    // A switch takes its opener away with the session, so Play catches the remote rather than
    // leaving the D-pad with nothing to move from.
    if (state.error == null) {
      runCatching { target.requestFocus() }.onFailure { runCatching { playFocus.requestFocus() } }
    }
    restoreFocus = null
  }

  /** The player's tracks, grouped the way the player groups them, for the matcher. */
  fun offeredTracks(): List<PlayerTrackGroup> = exoPlayer.currentTracks.groups.map { group ->
    PlayerTrackGroup(
      group.type,
      (0 until group.length).map { index ->
        val format = group.getTrackFormat(index)
        PlayerTrack(format.language, format.sampleMimeType, format.channelCount)
      },
    )
  }

  /**
   * The audio choice is selected in ExoPlayer only in direct play; a converted stream carries the
   * chosen track itself. A text track the client draws is selected here, and every other subtitle
   * source (Off, addon, server sidecar) turns ExoPlayer's own text renderer off.
   */
  fun applyTracks() {
    val snapshot = currentState
    if (!snapshot.started || snapshot.url == null) return
    val groups = offeredTracks()
    val builder = exoPlayer.trackSelectionParameters.buildUpon()

    val replayed = subtitleReplay.embeddedIndex()
    if (snapshot.mode == PlaybackMode.Online) {
      (exoPlayer.trackSelector as? ChosenAudioTrackSelector)?.chosen = null
      val wanted = builder.chooseOnline(exoPlayer.currentTracks, snapshot, (snapshot.subtitle as? SubtitleChoice.Embedded)?.index ?: replayed).build()
      if (exoPlayer.trackSelectionParameters != wanted) exoPlayer.trackSelectionParameters = wanted
      return
    }
    val direct = snapshot.mode == PlaybackMode.Direct
    (exoPlayer.trackSelector as? ChosenAudioTrackSelector)?.chosen =
      if (direct) ChosenAudio(snapshot.audioTracks, snapshot.audioTrackIndex) else null
    builder.preferAudio(if (direct) snapshot.audioTrack else null)
    val audioMatch = if (direct) matchTrack(snapshot.audioTracks, snapshot.audioTrackIndex, groups, C.TRACK_TYPE_AUDIO) else null
    val audioGroup = audioMatch?.let { exoPlayer.currentTracks.groups[it.groupIndex] }
    // A track the device cannot play at all is not forced: the first selection already passed over it.
    if (audioMatch != null && audioGroup!!.isTrackSupported(audioMatch.trackIndex, true)) {
      builder.setOverrideForType(TrackSelectionOverride(audioGroup.mediaTrackGroup, audioMatch.trackIndex))
    } else {
      builder.clearOverridesOfType(C.TRACK_TYPE_AUDIO)
    }

    val embedded = snapshot.subtitle as? SubtitleChoice.Embedded
      ?: replayed?.let { SubtitleChoice.Embedded(it) }
    val textDirect = snapshot.mode == PlaybackMode.Direct && embedded != null && snapshot.sidecarUrl == null
    val textMatch = if (textDirect) matchTrack(snapshot.subtitleTracks, embedded!!.index, groups, C.TRACK_TYPE_TEXT) else null
    if (textMatch != null) {
      val mediaGroup = exoPlayer.currentTracks.groups[textMatch.groupIndex].mediaTrackGroup
      builder.setOverrideForType(TrackSelectionOverride(mediaGroup, textMatch.trackIndex))
      builder.setTrackTypeDisabled(C.TRACK_TYPE_TEXT, false)
    } else {
      builder.clearOverridesOfType(C.TRACK_TYPE_TEXT)
      builder.setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true)
    }

    val desired = builder.build()
    if (exoPlayer.trackSelectionParameters != desired) exoPlayer.trackSelectionParameters = desired
  }

  LaunchedEffect(subtitleReplay.embeddedIndex()) {
    applyTracks()
  }

  /** What belonged to the episode that ended: its offer, its end, its skips and its delay. The
   *  card or the OSD button that started the next one goes away, so the remote is handed back. */
  fun forgetEpisode() {
    dropRenewal()
    replacementStarting = false
    // A source chosen for the episode that ended never starts over the next one.
    switchAttempt++
    pendingSwitch = -1
    controller.cancelSwitch()
    switchTarget = null
    previousTarget = null
    switchStream = null
    nextCard = false
    ended = false
    delaySeconds = 0.0
    autoSyncState.clear()
    cues = emptyList()
    autoSkipped.clear()
    previousPosition = 0.0
    upNextTrigger.reset()
    stillAsk = false
    reclaimFocus++
  }

  fun startNext() {
    val catalogue = currentCatalogueNext
    if (catalogue != null && currentTarget.catalogue && currentTarget.shuffle == null) {
      nextCard = false
      reclaimFocus++
      advancing = true
      catalogue.advance()
      return
    }
    val run = currentTarget.shuffle
    if (run != null) {
      forgetEpisode()
      nextEpisode = null
      scope.launch {
        val answer = try {
          api.shuffleNext(run.id)
        } catch (cancelled: CancellationException) {
          throw cancelled
        } catch (_: Exception) {
          leave()
          return@launch
        }
        val item = answer.item ?: run {
          leave()
          return@launch
        }
        fileReplaced = true
        title = item.title
        val shuffle = ShuffleRun(run.id, answer.upcoming?.title)
        val nextTarget = try {
          if (item.remote != null) {
            remoteShufflePlayTarget(api, item, shuffle)
          } else {
            localShufflePlayTarget(api, item, shuffle)
          }
        } catch (cancelled: CancellationException) {
          throw cancelled
        } catch (_: Exception) {
          null
        }
        if (nextTarget == null) {
          leave()
          return@launch
        }
        currentTarget = nextTarget
        nextEpisode = answer.upcoming?.title?.let { NextEpisode("", it) }
        controller.playNext(
          key = nextTarget.key,
          title = nextTarget.title,
          path = nextTarget.path,
          resume = false,
          shuffle = nextTarget.remoteItem == null,
          sourceId = nextTarget.sourceId,
          remoteItem = nextTarget.remoteItem,
          stableKey = nextTarget.stableKey,
        ) {
          nextTarget.path?.let { path -> runCatching { api.librarySource(path) }.getOrNull()?.sourceId }
        }
        loadReplacementSources(nextTarget)
        nextSubtitlesFor = nextTarget
      }
      return
    }
    val next = currentNext ?: return
    forgetEpisode()
    fileReplaced = true
    title = next.title
    val nextTarget = PlayTarget(
      key = Progress.libraryKey(next.path),
      title = next.title,
      resume = false,
      path = next.path,
      initialSources = listOf(
        StreamDto(
          sourceId = Progress.libraryKey(next.path),
          kind = "library",
          playable = true,
          localPath = next.path,
        ),
      ),
    )
    currentTarget = nextTarget
    // The source is minted inside the controller, after the outgoing session is saved and deleted.
    controller.playNext(
      key = nextTarget.key,
      title = next.title,
      path = next.path,
      resume = false,
    ) { runCatching { api.librarySource(next.path) }.getOrNull()?.sourceId }
    loadReplacementSources(nextTarget)
    nextSubtitlesFor = nextTarget
  }

  val offeredNext = seat.nextOf(nextEpisode)

  /** The next title at the viewer's word: for everybody, when others watch too. */
  fun askNext() {
    if (seat.next()) {
      nextCard = false
      reclaimFocus++
    } else {
      startNext()
    }
  }

  val sleep = rememberPlayerSleep(together = seat.party != null, clock = clock) { timer ->
    if (nextCard) {
      nextCard = false
      upNextTrigger.dismiss()
      reclaimFocus++
    }
    when {
      // The TV sleeps already, and comes back paused.
      parked -> Unit
      ended && !advancing && !stillAsk -> leave()
      // A film that asks whether anybody is there stays as it is.
      stillAsk -> Unit
      else -> {
        // Held behind an error too: its source may be on the way again.
        timer.hold(said = wantsPlay || resumeAfterSwitch || advancing)
        wantsPlay = false
        exoPlayer.pause()
      }
    }
  }
  LaunchedEffect(sleep.atEnd) {
    if (sleep.atEnd && ended && !advancing && !stillAsk && state.error == null) leave()
  }

  // The remote's play key answers the question, so the ten-minute wait never closes a title
  // someone is watching: at the end it means "go on" and starts the next title, before the end
  // it resumes this one.
  LaunchedEffect(wantsPlay) {
    if (wantsPlay) sleep.played()
    if (!wantsPlay || !stillAsk) return@LaunchedEffect
    stillAsk = false
    if (ended && offeredNext != null) askNext() else upNextTrigger.dismiss()
  }

  fun offerNext() {
    if (seat.countsDown && stillWatching.shouldAsk(settings.stillWatching)) {
      if (!seat.pause() || ended) exoPlayer.pause()
      stillAsk = true
    } else {
      nextCard = true
    }
  }

  // The detail resolved the next catalogue episode: it replaces the ended one in this session, and
  // the sources the detail offers now belong to it.
  LaunchedEffect(nextTarget) {
    val next = nextTarget ?: return@LaunchedEffect
    onNextTargetTaken()
    advancing = false
    nextEpisode = null
    forgetEpisode()
    fileReplaced = false
    title = next.title
    currentTarget = next
    controller.playNext(
      key = next.key,
      title = next.title,
      path = next.path,
      resume = next.resume && seat.resumes,
      poster = next.poster,
      sourceId = next.sourceId,
      remoteItem = next.remoteItem,
      stableKey = next.stableKey,
    ) { next.path?.let { path -> runCatching { api.librarySource(path) }.getOrNull()?.sourceId } }
    nextSubtitlesFor = next
  }

  // A new title left nothing behind: the cached list, the offer and the delay belong to one playback.
  LaunchedEffect(target.key) {
    ended = false
    advancing = false
    addonFetched = false
    addonSubtitles = emptyList()
    nextEpisode = null
    nextCard = false
    stillAsk = false
    fileReplaced = false
    replacementSources = null
    replacementSourcesLoading = false
    replacementSourcesEpoch += 1
    dropRenewal()
    tracksOpen = false
    diagnosticsOpen = false
    sourcesOpen = false
    qualityOpen = false
    chaptersOpen = false
    switchTarget = null
    previousTarget = null
    switchStream = null
    switchAt = 0.0
    cues = emptyList()
    rawSegments = null
    autoSkipped.clear()
    previousPosition = 0.0
    upNextTrigger.reset()
  }

  /** The catalogue title each library file played here is bound to, null for an unbound file. */
  val fileIdentities = remember { mutableMapOf<String, Pair<String, String>?>() }
  suspend fun fileIdentity(path: String): Pair<String, String>? =
    if (fileIdentities.containsKey(path)) fileIdentities[path]
    else libraryAddonIdentity(runCatching { api.libraryTitle(path) }.getOrNull()).also { fileIdentities[path] = it }

  LaunchedEffect(api, currentTarget.key) {
    rawSegments = null
    val playing = currentTarget
    // A library file's key names the file; IntroDB is asked about the title it is bound to.
    val query = introQueryOf(playing.key)
      ?: (carriedSubtitleIdentity(playing) ?: playing.path?.let { fileIdentity(it) })
        ?.let { (type, id) -> introQueryOf("$type:$id") }
      ?: return@LaunchedEffect
    rawSegments = runCatching { api.introSegments(query.imdb, query.season, query.episode) }.getOrNull()
  }
  suspend fun askSubtitles(identity: Pair<String, String>): List<AddonSubtitleDto> =
    if (!catalogue) {
      emptyList()
    } else {
      runCatching { api.subtitles(identity.first, identity.second) }.getOrDefault(emptyList())
    }

  /** Asks the subtitle addons about [from] beside its session and hands their answer to it. */
  fun offerLater(from: PlayTarget, own: List<AddonSubtitleDto>, identity: suspend () -> Pair<String, String>?) {
    scope.launch {
      if (!catalogue) {
        if (currentTarget.key == from.key) addonSubtitles = own
        return@launch
      }
      val found = identity()?.let { askSubtitles(it) }.orEmpty()
      if (found.isEmpty() || currentTarget.key != from.key) return@launch
      addonSubtitles = own + found
      controller.offerSubtitles(from.key, found)
    }
  }

  /** The account's languages and the addon subtitles, read fresh before every start. */
  suspend fun readAccount(from: PlayTarget = currentTarget) {
    addonFetched = true
    settings = runCatching { api.settings() }.getOrDefault(SettingsResponse())
    controller.secondAudio = settings.secondAudioLanguage ?: "en"
    // A remote version's own external subtitles come first; the subtitle addons are then asked
    // about the title the play, a library file or a media-server copy alike, is bound to.
    val own = remoteSelectedSubtitles(from, sources)
    val carried = carriedSubtitleIdentity(from)
    val path = from.path
    // A catalogue play waits for its subtitles as it always has; a media-server copy and a file
    // take the addon ones beside the session, so Play never waits on them.
    if (carried != null && (from.remoteItem != null || path != null)) {
      addonSubtitles = own
      offerLater(from, own) { carried }
      return
    }
    if (path == null) {
      addonSubtitles = own + carried?.let { askSubtitles(it) }.orEmpty()
      return
    }
    addonSubtitles = own
    // The title a file is bound to is looked up beside the session, so Play never waits for it;
    // a binding read once is not asked again for a restart or a switch back to the file.
    offerLater(from, own) { fileIdentity(path) }
  }

  LaunchedEffect(nextSubtitlesFor) {
    val next = nextSubtitlesFor ?: return@LaunchedEffect
    readAccount(next)
    // An addon episode's subtitles are read in full before they are handed over; the other kinds
    // hand theirs over beside the session.
    if (next.path == null && next.remoteItem == null) controller.offerSubtitles(next.key, addonSubtitles)
  }

  // The sources the caller offers in its own order; an addon's notice is not a source. A play the
  // catalogue never started has none, so both the button and the panel stay away. A next episode
  // replaces the file those sources belong to, and they go with it.
  val callerSources = if (fileReplaced) replacementSources?.streams.orEmpty() else sources
  val offeredSources = remember(callerSources, renewedSources) {
    Streams.offeredStreams(renewedSources?.let { renewedRows(callerSources, it.streams) } ?: callerSources)
  }
  val sourcesAsking = (if (fileReplaced) replacementSourcesLoading else sourcesLoading) || renewedSources?.loading == true
  LaunchedEffect(offeredSources) {
    val now = clock()
    offeredSources.forEach { if (it.sourceId.isNotBlank()) listedAt.putIfAbsent(it.sourceId, now) }
  }

  /** Reads the playing title's sources again. The rows on offer stay until each answer lands, and
   *  one read at a time serves the panel and an expired switch alike. */
  fun renewSources(): Job {
    renewal?.takeIf { it.isActive }?.let { return it }
    val epoch = renewalEpoch
    val from = currentTarget
    val startedAt = clock()
    return scope.launch {
      var renewed = false
      LibraryPlaySources(api, catalogue, unknownProviderLabel, deviceStreamSort, deviceStreamSortAway, away).load(from, renew = true) { found ->
        if (epoch != renewalEpoch) return@load
        found.streams.forEach { if (it.sourceId.isNotBlank()) listedAt[it.sourceId] = startedAt }
        renewedSources = found
        renewed = renewed || found.streams.isNotEmpty()
      }
      if (epoch != renewalEpoch) return@launch
      renewedSources = renewedSources?.copy(loading = false)
      // Only a read that brought rows back holds the next opens off; a timed-out or empty one is
      // asked again, or a row it never renewed would be offered under its expired id for 20 minutes.
      if (renewed) renewedAt = startedAt
    }.also { renewal = it }
  }

  /** The row [match] accepts in a fresh list. The addon [old] came from is asked alone first. Without
   *  an answer there the whole title is read again, and the row is taken as soon as it is listed:
   *  the slowest addon or library can take many seconds more. */
  suspend fun renewedRow(old: StreamDto?, match: (StreamDto) -> Boolean): StreamDto? {
    val addon = old?.addonKey?.takeIf { catalogue && old.remoteItem == null && it.isNotBlank() }
    val type = currentTarget.subtitleType?.takeIf { it.isNotBlank() }
    val id = currentTarget.subtitleTarget?.takeIf { it.isNotBlank() }
    if (addon != null && type != null && id != null) {
      val startedAt = clock()
      val epoch = renewalEpoch
      val listed = try {
        withTimeoutOrNull(ADDON_RENEW_TIMEOUT_MS) { api.streams(type, id, addon) }.orEmpty()
      } catch (_: ApiError) {
        emptyList()
      }
      listed.forEach { if (it.sourceId.isNotBlank()) listedAt[it.sourceId] = startedAt }
      // The panel offers the row under its new id too.
      if (epoch == renewalEpoch && listed.isNotEmpty()) {
        val known = renewedSources ?: OfferedSources()
        renewedSources = known.copy(streams = renewedRows(known.streams, listed))
      }
      listed.firstOrNull(match)?.let { return it }
    }
    val reading = renewSources()
    val found = scope.async { snapshotFlow { renewedSources?.streams?.firstOrNull(match) }.filterNotNull().first() }
    return try {
      select {
        found.onAwait { it }
        reading.onJoin { renewedSources?.streams?.firstOrNull(match) }
      }
    } finally {
      found.cancel()
    }
  }

  fun openSources() {
    sourcesOpen = true
    val now = clock()
    val renewedLately = renewedAt?.let { now - it < SOURCES_FRESH_MS } == true
    if (!renewedLately && sourcesStale(offeredSources, listedAt, now)) renewSources()
  }
  // The row the session plays: an addon one by its source id, a library copy by the path it plays.
  // A blank source id names no source, so it marks no row; a source id match wins over a path one,
  // because an addon source chosen over a library file leaves that file's path on the session.
  val playingSource = offeredSources.firstOrNull { it.sourceId.isNotBlank() && it.sourceId == state.sourceId }
    ?: offeredSources.firstOrNull { Streams.isLocalStream(it) && it.localPath != null && it.localPath == switchOrigin(currentTarget, previousTarget).path }
    // A list read again names the playing row under a new id; it is still the row that plays.
    ?: playedStream?.let { played -> offeredSources.firstOrNull { sameSource(played, it) } }
  SideEffect { if (playingSource != null) playedStream = playingSource }
  val sourceProfileIds = sourceFilters.profiles.map { it.id }.filter { it.isNotBlank() }
  val sortOrders = Streams.effectiveOrders(
    account = settings.streamSort,
    accountAway = settings.streamSortAway,
    device = deviceStreamSort,
    deviceAway = deviceStreamSortAway,
    profileIds = sourceProfileIds,
    away = away,
  )
  val filters = sourceFilters.filters(sortOrders.order)
  val lists = remember(offeredSources, sourceAddons, filters, settings, currentTarget.remoteItem, unknownProviderLabel) {
    playerSourceLists(
      offered = offeredSources,
      target = currentTarget,
      addons = sourceAddons,
      filters = filters,
      preferredLanguage = settings.audioLanguage ?: "en",
      showTorrents = settings.realDebridConfigured,
      unknownProviderLabel = unknownProviderLabel,
    )
  }
  // Filtering and sorting only choose presentation. The complete offered list stays untouched for
  // every later filter change, subtitle lookup and switch.
  val displayRows = if (sourceFilters.isDefault()) Streams.deduped(offeredSources) else lists.rows
  val panelSources = sourcesWithPlayingFirst(
    playerDisplaySources(displayRows, playingSource),
    playingSource,
  )
  val quality = qualityChoice(state.quality, state.escalatedByViewer)

  /** Starts [target]; the running session is saved and deleted only once the new one exists. A
   *  different remote version of an item no title names is a different file and begins at 0; a
   *  same-version restart, and a switch between two versions of one nameable title, keeps [at]. */
  fun startSwitch(target: PlayTarget, at: Double) {
    stopRenewing()
    replacementStarting = false
    val attempt = ++switchAttempt
    pendingSwitch = -1
    // Whatever is still starting gives way to this choice, its refusal included.
    controller.cancelSwitch()
    // The position is decided against what is playing: a retried or renewed switch already made
    // its own target current, and against itself another version would keep the old place.
    val startAt = sourceSwitchPosition(switchOrigin(currentTarget, previousTarget).remoteItem, target.remoteItem, target.key, at)
    // The tracks the viewer has right now travel onto the new source, never the account defaults a
    // fresh session would have taken: a switch keeps what is on screen, position and language alike,
    // and the server is told the same choices.
    val trackChoice = controller.trackPreferences()
    val seeks = controller.seekCount
    title = target.title
    currentTarget = target
    scope.launch {
      // The addon subtitle ids are minted per sign-in session, so the new one gets fresh ones.
      readAccount(target)
      // A later choice made while this one read the account wins; this one never starts.
      if (attempt != switchAttempt) return@launch
      controller.start(
        sourceId = target.sourceId,
        key = target.key,
        title = target.title,
        path = target.path,
        resume = false,
        poster = target.poster,
        addonKey = target.addonKey,
        subtitles = addonSubtitles,
        trackChoice = trackChoice,
        at = startAt,
        // The source is minted inside the controller, after the outgoing session is closed.
        mint = target.path?.let { path -> { runCatching { api.librarySource(path) }.getOrNull()?.sourceId?.takeIf { it.isNotBlank() } } },
        remoteItem = target.remoteItem,
        stableKey = target.stableKey,
        shuffle = target.shuffle != null && target.remoteItem == null,
        keepRunning = true,
        seeksBefore = seeks,
      )
      pendingSwitch = controller.lastSwitch
    }
  }

  /** Gives up a switch that has not landed. With [restore] the screen goes back to the target that
   *  is playing, unless the controller already accepted the new one and is closing the old. */
  fun dropPendingSwitch(restore: Boolean) {
    val back = previousTarget
    val pending = switchTarget != null
    switchAttempt++
    pendingSwitch = -1
    controller.cancelSwitch()
    switchTarget = null
    previousTarget = null
    switchStream = null
    expiredRetried = false
    if (restore && pending && back != null && !controller.state.value.handover) {
      title = back.title
      currentTarget = back
      playedStream?.let(onSourceChosen)
    }
  }

  /** A switch that could not start while the session it was to replace kept running: the player
   *  stays on what is playing and says so, and the next choice is looked up afresh. */
  fun abandonSwitch() {
    val back = previousTarget
    dropPendingSwitch(restore = true)
    if (back != null) scope.launch { readAccount(back) }
    sourceKept++
  }

  /** Choosing a row: the one already playing only closes the panel, any other starts a new session. */
  fun chooseSource(stream: StreamDto) {
    // A phone chooses while the panel may be closed; the focus stays where it is then.
    if (sourcesOpen) restoreFocus = sourcesFocus
    sourcesOpen = false
    // The row that plays: a switch still on its way to another one is given up.
    if (playingSource === stream) {
      if (switchTarget != null) dropPendingSwitch(restore = true)
      return
    }
    onSourceChosen(stream)
    val target = switchedTarget(currentTarget, stream)
    // A choice made while another is still starting goes back to what is playing, not to it.
    if (switchTarget == null) previousTarget = currentTarget
    switchTarget = target
    switchStream = stream
    expiredRetried = false
    switchAt = controller.shownPosition
    startSwitch(target, switchAt)
  }

  fun chooseQuality(quality: Int?) {
    qualityOpen = false
    restoreFocus = qualityFocus
    controller.selectQuality(quality)
  }

  /** A switch the server refused because the row's id outlived its list: the list is read again
   *  and the same version is started under the id it has now. */
  fun renewSwitch() {
    val chosen = switchStream ?: return
    val back = previousTarget ?: return
    val attempt = switchAttempt
    scope.launch {
      // A list read earlier may still name the refused id, so another one is waited for.
      val found = renewedRow(chosen) { sameSource(chosen, it) && it.sourceId != chosen.sourceId }
        ?: renewedSources?.streams?.firstOrNull { sameSource(chosen, it) }
      if (switchStream !== chosen || attempt != switchAttempt) return@launch
      val fresh = found ?: run {
        // Nothing to start: the running session stays and the viewer is told; without one the
        // error stays for Try again or Back to source.
        if (controller.state.value.started) abandonSwitch()
        return@launch
      }
      val target = switchedTarget(back, fresh)
      switchStream = fresh
      switchTarget = target
      onSourceChosen(fresh)
      startSwitch(target, switchAt)
    }
  }

  /** Another version of [from] to play when a fresh list no longer names [gone]. Only a version
   *  watched under the same title keeps the place, so no other is taken. */
  fun replacementFor(from: PlayTarget, gone: StreamDto?, since: Long, last: Boolean): StreamDto? {
    if (gone == null || replacedKey == from.key) return null
    val at = controller.restartPosition
    val listed = renewedSources?.streams.orEmpty().filter { (listedAt[it.sourceId] ?: Long.MIN_VALUE) >= since }
    if (!last && !originAnswered(gone, listed)) return null
    val same = listed.filter { row ->
      val target = switchedTarget(from, row)
      target.key == from.key && sourceSwitchPosition(from.remoteItem, target.remoteItem, target.key, at) == at
    }
    return similarSource(gone, same, controller.heardLanguage ?: settings.audioLanguage)
  }

  /** A restart of the playing row the server refused the same way: coming back from standby, or a
   *  recovery late in a long play, resends an id listed when the play began. The same version is
   *  found in a fresh list and resumed where the player left off. */
  fun renewPlaying() {
    val from = currentTarget
    // A first start that was refused never played its row; it is still the one the target names.
    val played = playedStream ?: offeredSources.firstOrNull { it.sourceId.isNotBlank() && it.sourceId == from.sourceId }
    val stableKey = from.stableKey?.takeIf { it.isNotBlank() }
    renewPlayingJob?.cancel()
    renewFailed = false
    renewingPlaying = true
    val since = clock()
    renewPlayingJob = scope.launch {
      var freshRow: StreamDto? = null
      var sourceId: String? = null
      var replacement: StreamDto? = null
      // A provider can be paused for a while right after a server restart, so an empty answer is
      // asked again for about a minute before the viewer is told; never a silent end.
      for (wait in RENEW_PLAYING_WAITS_MS) {
        if (wait > 0) delay(wait)
        if (currentTarget !== from || switchTarget != null || parked) break
        // A library file is minted from its path; every other row is found in a fresh list.
        sourceId = from.path?.let { path -> runCatching { api.librarySource(path) }.getOrNull()?.sourceId } ?: run {
          if (played == null && stableKey == null) return@run null
          // A list read before the id died would hand the same dead id back: only rows listed since
          // the lookup began count.
          val fresh = renewedRow(played) { row ->
            (listedAt[row.sourceId] ?: Long.MIN_VALUE) >= since &&
              (played?.let { sameSource(it, row) } ?: (row.stableKey == stableKey))
          }
          if (fresh != null) playedStream = fresh
          freshRow = fresh
          fresh?.sourceId
        }
        if (!sourceId.isNullOrBlank()) break
        if (from.path == null && played == null && stableKey == null) break
        // An origin that answers without the version has lost it; a silent one gets every try.
        if (wait > 0 && from.path == null) {
          replacement = replacementFor(from, played, since, last = wait == RENEW_PLAYING_WAITS_MS.last())
          if (replacement != null) break
        }
      }
      renewingPlaying = false
      if (currentTarget !== from || switchTarget != null || parked) return@launch
      val stand = replacement
      if (stand != null) {
        AppLog.info("Playing a similar source instead", mapOf("source" to stand.sourceId))
        val target = switchedTarget(from, stand)
        readAccount(target)
        // Nothing has changed until here, so a wake after this looks the version up again.
        if (currentTarget !== from || switchTarget != null || parked) return@launch
        replacedKey = from.key
        currentTarget = target
        playedStream = stand
        replacementStarting = true
        controller.retry(
          addonSubtitles,
          settings.audioLanguage,
          settings.subtitleLanguage,
          settings.secondSubtitleLanguage ?: "en",
          sourceId = stand.sourceId,
          replacement = SourceReplacement(target.stableKey, target.remoteItem),
        )
        return@launch
      }
      if (sourceId.isNullOrBlank()) {
        AppLog.warn("The playing source could not be found again")
        renewFailed = true
        return@launch
      }
      // A media-server version read again carries the subtitle ids minted with it; the old ones
      // expired with the old id and would refuse the whole start.
      val row = freshRow
      if (from.remoteItem != null && row != null) {
        val renewed = from.copy(sourceId = sourceId, remoteSources = withVersion(from.remoteSources, row))
        currentTarget = renewed
        readAccount(renewed)
      } else {
        readAccount()
      }
      // The TV went back to sleep while the row was looked up: the wake starts it, not this.
      if (parked) return@launch
      controller.retry(
        addonSubtitles,
        settings.audioLanguage,
        settings.subtitleLanguage,
        settings.secondSubtitleLanguage ?: "en",
        sourceId = sourceId,
      )
    }
  }

  LaunchedEffect(state.error) {
    if (state.error == PlaybackError.Expired && !expiredRetried) {
      expiredRetried = true
      if (switchTarget != null) renewSwitch() else renewPlaying()
    }
  }

  // The error panel takes the remote while it is up. A side panel keeps the remote inside itself,
  // so an error closes it -- otherwise neither the error nor anything else could be reached. A
  // retry that clears the error takes the panel and its focus away together, so the remote goes
  // back to the next-episode card or the player -- otherwise the D-pad drives the screen the player
  // was opened from, still composed underneath.
  var errorShown by remember { mutableStateOf(false) }
  LaunchedEffect(state.error) {
    if (state.error != null) {
      errorShown = true
      tracksOpen = false
      diagnosticsOpen = false
      sourcesOpen = false
      qualityOpen = false
      chaptersOpen = false
      return@LaunchedEffect
    }
    if (!errorShown) return@LaunchedEffect
    errorShown = false
    if (nextCard && offeredNext != null) {
      awaitFrame()
      runCatching { nextFocus.requestFocus() }
    } else {
      reclaimFocus++
    }
  }

  // A switch the server refused while the running session stayed: an expired id is looked up in a
  // fresh list once, anything else leaves the viewer on what is playing.
  LaunchedEffect(state.switchKept) {
    // Only the refusal of the switch this screen still waits on counts; an older one that was
    // already superseded by a newer choice is not this one's to undo.
    if (state.switchKept == 0 || state.switchKept != pendingSwitch) return@LaunchedEffect
    if (state.switchRefused == PlaybackError.Expired && !expiredRetried && switchStream != null) {
      expiredRetried = true
      renewSwitch()
    } else {
      abandonSwitch()
    }
  }

  // The running picture holds still while its replacement starts, so the new one begins where the
  // viewer chose and the old one does not run on past that place.
  LaunchedEffect(exoPlayer, state.switching) {
    if (state.switching) {
      resumeAfterSwitch = exoPlayer.playWhenReady
      if (resumeAfterSwitch) exoPlayer.pause()
    } else if (resumeAfterSwitch) {
      resumeAfterSwitch = false
      if (state.started && state.error == null && !seat.holds && !sleep.held) exoPlayer.play()
    }
  }

  // Once a session has landed, the switch it came from is no longer something to go back from. A
  // switch can land without a frame ever seeing it unstarted, so the source it landed on counts too.
  LaunchedEffect(state.started, state.sourceId) {
    if (state.started) {
      if (replacementStarting) {
        replacementStarting = false
        sourceReplaced++
      }
      expiredRetried = false
      switchTarget = null
      previousTarget = null
      switchStream = null
    }
  }

  LaunchedEffect(attempt) {
    val episode = currentTarget
    // A catalogue target already carries the server's source id; a library one is minted from its path.
    val sourceId = episode.sourceId ?: episode.path?.let { runCatching { api.librarySource(it) }.getOrNull()?.sourceId }
    if (sourceId == null) {
      controller.onNetworkError(mapOf("reason" to "no source id"))
      return@LaunchedEffect
    }
    // The account's languages and the addon subtitles are read just before the start: the ids are
    // minted per sign-in session and are short-lived, so they cannot be fetched any earlier.
    if (!addonFetched) readAccount()
    controller.start(
      sourceId = sourceId,
      key = episode.key,
      title = episode.title,
      path = episode.path,
      resume = episode.resume,
      poster = episode.poster,
      addonKey = episode.addonKey,
      subtitles = addonSubtitles,
      audioPreference = settings.audioLanguage,
      subtitlePreference = settings.subtitleLanguage,
      secondSubtitlePreference = settings.secondSubtitleLanguage ?: "en",
      remoteItem = episode.remoteItem,
      stableKey = episode.stableKey,
      shuffle = episode.shuffle != null && episode.remoteItem == null,
      at = episode.startAt,
      trackChoice = episode.trackChoice,
    )
  }

  BindParty(
    seat = seat,
    player = exoPlayer,
    speed = speed,
    target = currentTarget,
    next = nextEpisode,
    startedAt = state.startedAt,
    passesThrough = soundPassesThrough(state.mode, state.copyAudio, state.audioTrack?.codec, capabilities),
    onAdvance = { startNext() },
  )

  BindLivePlayer(
    controller = controller,
    player = exoPlayer,
    target = currentTarget,
    title = title,
    next = offeredNext?.title,
    waiting = advancing,
    ended = ended,
    onInput = {
      stillWatching.noteInput()
      sleep.noteInput()
    },
    onSeek = {
      steered = it
      timelinePosition = controller.shownPosition
      // Someone is watching, and wants to go on from there.
      if (stillAsk) {
        stillAsk = false
        upNextTrigger.dismiss()
        if (!seat.resume()) exoPlayer.play()
      }
    },
    onNext = { askNext() },
    onLeave = leave,
    seat = seat,
    sources = panelSources,
    playingSource = playingSource,
    onSource = { chooseSource(it) },
  )

  val switchSound = { toggle: () -> Unit ->
    // An answer not in the player yet names its own place; the picture still stands at the old one.
    val snapshot = controller.state.value
    val loaded = snapshot.url != null && seat.applied == snapshot.revision
    if (loaded) controller.onPlayerPosition(exoPlayer.currentPosition / 1000.0)
    playerStartAt = if (loaded) absolutePlayerPosition(exoPlayer.currentPosition, snapshot.streamStart) else null
    startPaused = !wantsPlay
    toggle()
  }

  DisposableEffect(context, exoPlayer) {
    val manager = context.getSystemService(AudioManager::class.java)
    val callback = object : AudioDeviceCallback() {
      override fun onAudioDevicesAdded(devices: Array<out AudioDeviceInfo>) = refresh()
      override fun onAudioDevicesRemoved(devices: Array<out AudioDeviceInfo>) = refresh()

      private fun refresh() {
        val next = detectCapabilities(context)
        val pcm = speakerOutput(context)
        if (next == capabilities && pcm == speakers) return
        speakers = pcm
        capabilities = next
        switchSound { nightAudio.rebuild() }
      }
    }
    manager.registerAudioDeviceCallback(callback, null)
    onDispose { manager.unregisterAudioDeviceCallback(callback) }
  }

  LaunchedEffect(exoPlayer, state.revision) {
    val url = state.url?.let(api::url) ?: return@LaunchedEffect
    if (url != loadedUrl) screenRate.match(state.playing?.frameRate)
    // A seek inside what is already loaded leaves the pause alone; anything newly opened plays.
    val moved = loadedUrl != null && (loadedSession == state.sessionId || state.recovered)
    loadedSession = state.sessionId
    if (url != loadedUrl) {
      loadedUrl = url
      val license = state.licenseUrl
      if (license != null) {
        exoPlayer.setMediaSource(onlineMediaSource(api.http, url, api.url(license)))
      } else if (state.playlist) {
        val factory = OkHttpDataSource.Factory(api.http)
        exoPlayer.setMediaSource(
          HlsMediaSource.Factory(factory).setAllowChunklessPreparation(true).createMediaSource(MediaItem.fromUri(url))
        )
      } else {
        val item = MediaItem.Builder().setUri(url)
        if (currentTarget.path != null && state.mode == PlaybackMode.Direct) item.setTag(LibraryReadPolicy)
        exoPlayer.setMediaItem(item.build())
      }
      // The preference has to be in place before the first selection, which `prepare` starts.
      applyTracks()
      exoPlayer.prepare()
    }
    val target = playerStartAt ?: state.target
    exoPlayer.seekTo(playerStartMs(target, state))
    playerStartAt = null
    if (startPaused || !moved || seat.holds || sleep.held) {
      exoPlayer.playWhenReady = !startPaused && !seat.holds && !sleep.held
    }
    startPaused = false
    seat.applied = state.revision
    applyTracks()
  }

  LaunchedEffect(exoPlayer, state.revision, wantsPlay, resumed, state.error) {
    if (!wantsPlay || !resumed || state.error != null || state.url == null || state.mode == PlaybackMode.Online) return@LaunchedEffect
    val revision = state.revision
    var last = exoPlayer.currentPosition
    while (isActive) {
      delay(15_000)
      val current = controller.state.value
      if (current.revision != revision || current.url?.let(api::url) != loadedUrl || current.error != null) break
      val at = exoPlayer.currentPosition
      if (!controller.movingOnServer && stalledPlayer(last, at, exoPlayer.playWhenReady,
          exoPlayer.playbackSuppressionReason, exoPlayer.playbackState)) {
        controller.onDecoderError(mapOf("reason" to "playback without progress", "positionMs" to at.toString()), container = true)
        break
      }
      last = at
    }
  }

  // A subtitle the viewer picks ends a replay, and so does a skip the server refused or failed:
  // the playhead stayed where it was. trackRevision is not the signal, because every seek the
  // server answers for a playlist bumps it too.
  LaunchedEffect(state.subtitle) {
    subtitleReplay.end()
  }
  LaunchedEffect(state.seekKept) {
    subtitleReplay.end()
  }

  LaunchedEffect(state.trackRevision) {
    applyTracks()
  }

  DisposableEffect(exoPlayer) {
    // What the player still says about a stream the controller has already replaced is not news.
    fun outdated() = loadedUrl != controller.state.value.url?.let(api::url)
    var refusedAudio: Int? = null
    fun checkAudio() {
      if (outdated() || exoPlayer.playbackState != Player.STATE_READY || controller.movingOnServer) return
      val snapshot = controller.state.value
      if (snapshot.error != null || snapshot.revision == refusedAudio || !snapshot.started) return
      val missing = unplayedAudio(exoPlayer.currentTracks, snapshot.audioTracks.isNotEmpty()) ?: return
      refusedAudio = snapshot.revision
      val details = mapOf("tracks" to missing)
      if (AppLog.allowWarn("audio:none")) {
        AppLog.warn("No playable audio track", details)
        scope.launch { api.clientLog("WARN", "No playable audio track", details) }
      }
      if (!exoPlayer.playWhenReady) startPaused = true
      controller.onDecoderError(details)
    }

    val listener = object : Player.Listener {
      override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
        wantsPlay = playWhenReady
      }

      override fun onIsPlayingChanged(isPlaying: Boolean) {
        playing = isPlaying
        if (isPlaying) controller.onPlaying() else controller.onPaused()
      }

      override fun onPlaybackStateChanged(playbackState: Int) {
        if (playbackState == Player.STATE_READY) {
          controller.onPlayerReady()
          checkAudio()
          if (exoPlayer.duration != C.TIME_UNSET) controller.onOnlineDuration(exoPlayer.duration / 1000.0)
        }
        if (playbackState == Player.STATE_ENDED) {
          if (outdated()) return
          controller.onEnded { ended = true }
        } else if (playbackState != Player.STATE_IDLE) {
          ended = false
        }
      }

      override fun onTracksChanged(tracks: Tracks) {
        if (!outdated()) controller.nameOnlineTracks(tracks)
        applyTracks()
        checkAudio()
      }

      override fun onRenderedFirstFrame() {
        if (!outdated()) AppLog.info("First video frame", mapOf("positionMs" to exoPlayer.currentPosition.toString()))
      }

      override fun onPlayerError(error: PlaybackException) {
        if (outdated()) return
        val details = playerErrorDetails(error, controller.position.toLong())
        if (controller.onOnlineError(error, details)) return
        when {
          isShortLibraryRead(error, currentTarget.path, controller.state.value.mode) ->
            controller.onDecoderError(details, container = true)
          isDecoderError(error) -> {
            if (!exoPlayer.playWhenReady) startPaused = true
            controller.onDecoderError(details, isContainerError(error))
          }
          isMediaLost(error) -> {
            // A viewer who paused, or a screensaver, keeps the picture still through the restart.
            if (!exoPlayer.playWhenReady) startPaused = true
            controller.onMediaLost(details)
          }
          else -> controller.onNetworkError(details)
        }
      }
    }
    exoPlayer.addListener(listener)
    onDispose {
      exoPlayer.removeListener(listener)
      exoPlayer.release()
    }
  }

  DisposableEffect(mediaSession) {
    onDispose { mediaSession.release() }
  }

  LaunchedEffect(exoPlayer) {
    while (isActive) {
      // Until the film is in the player, its zero would replace the place the film starts at.
      if (seat.applied == controller.state.value.revision) controller.onPlayerPosition(exoPlayer.currentPosition / 1000.0)
      position = controller.position
      subtitleReplay.onTick(position)
      timelinePosition = controller.shownPosition
      delay(250)
    }
  }

  // The next library file is resolved once the session is up, so the offer is ready at the end.
  // A catalogue play follows the detail's episode list, so its rules pick the next source too.
  LaunchedEffect(
    state.started,
    state.startedAt,
    state.sourceId,
    target.path,
    currentTarget.shuffle?.id,
    currentTarget.shuffle?.upcomingTitle,
    catalogueNext?.title,
    catalogueNext?.rating,
  ) {
    if (!state.started) return@LaunchedEffect
    val run = currentTarget.shuffle
    if (run != null) {
      nextEpisode = run.upcomingTitle?.let { NextEpisode("", it) }
      return@LaunchedEffect
    }
    val catalogueTitle = catalogueNext?.title
    if (currentTarget.catalogue && (catalogueTitle != null || target.path == null)) {
      nextEpisode = catalogueTitle?.let { NextEpisode("", it, catalogueNext?.rating) }
      return@LaunchedEffect
    }
    if (target.path == null) return@LaunchedEffect
    val id = state.sourceId ?: return@LaunchedEffect
    nextPending = true
    try {
      nextEpisode = runCatching { api.libraryNext(id) }.getOrNull()?.let(::nextEpisodeOf)
    } finally {
      nextPending = false
    }
  }

  // The end offers the next episode; a film or the last episode hands the screen back to the
  // detail instead of leaving the viewer on its last frame.
  LaunchedEffect(ended, offeredNext, nextPending, advancing, state.error, seat.waitsForHost) {
    // The host has just kept the control for themselves, and the offer went with it.
    if (nextCard && offeredNext == null && seat.party != null) {
      nextCard = false
      reclaimFocus++
    }
    if (!ended || advancing || state.error != null || seat.waitsForHost) return@LaunchedEffect
    if (sleep.atEnd) {
      leave()
      return@LaunchedEffect
    }
    when (endAction(offeredNext != null, nextPending)) {
      EndAction.OfferNext -> offerNext()
      EndAction.Wait -> Unit
      EndAction.Leave -> leave()
    }
  }

  LaunchedEffect(
    position,
    playing,
    segments,
    settings.skipSegmentsAuto,
    settings.upNextAt,
    state.duration,
    offeredNext?.title,
  ) {
    val previous = previousPosition
    val segment = activeSegment(segments, position)
    if (
      settings.skipSegmentsAuto &&
      seat.party == null &&
      playing &&
      segment != null &&
      segment.kind != SegmentKind.Outro &&
      segment.kind !in autoSkipped &&
      previous < segment.range.start + 1
    ) {
      autoSkipped += segment.kind
      controller.seekTo(segment.range.end)
    }
    val nextPoint = upNextPoint(settings.upNextAt, state.duration, segments?.outro)
    if (!stillAsk && upNextTrigger.observe(position, nextPoint, playing && offeredNext != null) && !sleep.atEnd) offerNext()
    previousPosition = position
  }

  val sidecar = state.sidecarUrl
  val embeddedChoice = state.subtitle as? SubtitleChoice.Embedded
  val addonChoice = state.subtitle as? SubtitleChoice.Addon
  val sidecarActive = sidecar != null && embeddedChoice != null
  val resolvedAddonId = addonChoice?.let { state.subtitleIds[it.subtitleId] ?: it.subtitleId }
  // A library view or a Continue card offers no source rows, so the file the target names stands in.
  // A source chosen in the player becomes the played row, and then no path is guessed; the server
  // answers "unsupported" for anything but a library file anyway.
  val localPlayedPath = playedStream?.let { played -> played.localPath?.takeIf { Streams.isLocalStream(played) } }
    ?: currentTarget.path?.takeIf { playedStream == null }
  val autoSyncKey = addonChoice?.subtitleId?.takeIf { localPlayedPath != null }?.let {
    "$it|$localPlayedPath|${state.audioTrackIndex}"
  }
  val autoSync = bindSubtitleAutoSync(
    api = api,
    holder = autoSyncState,
    enabled = settings.subtitleAutoSync,
    key = autoSyncKey,
    sessionId = state.sessionId,
    subtitleId = resolvedAddonId,
    listed = addonChoice?.let { choice -> state.addonSubtitles.firstOrNull { it.subtitleId == choice.subtitleId } },
    audioTrack = state.audioTrackIndex,
  )
  val autoSyncSync = autoSync.sync
  val autoSyncStretch = autoSync.stretch

  // The sidecar is polled the way the web watches it; a 404 only means "come back". It stops while
  // the app is in the background, where the session is gone, and resumes with the new one.
  LaunchedEffect(resumed, sidecarActive, sidecar, state.sidecarRevision, delaySeconds) {
    if (!resumed || sidecar == null || embeddedChoice == null) return@LaunchedEffect
    var watcher = SidecarState()
    val revision = state.sidecarRevision
    cues = emptyList()
    // The flag is read every pass too: while the app is stopped the composition is paused, so the
    // key alone would not cancel a loop that is already suspended in its poll delay.
    while (isActive && resumed) {
      val at = controller.position
      val fetch = runCatching { api.sidecar(sidecar, at, delaySeconds) }.getOrNull()
      if (fetch != null) {
        val current = controller.state.value
        if (current.sidecarRevision != revision || current.sidecarUrl != sidecar) return@LaunchedEffect
        if (fetch.replacementUrl != null) {
          controller.onSidecarRevision(fetch.replacementUrl)
          return@LaunchedEffect
        }
        controller.onSidecarCoverage(fetch.coverage, fetch.complete)
        if (!current.sidecarPending && sidecarRefresh(watcher, fetch.coverage, fetch.complete, at)) {
          // The server rebases its cues to the conversion stream; the picture the overlay is
          // compared with is absolute, so the offset goes back on.
          cues = absoluteCues(parseVtt(fetch.text), state.offset)
          watcher = sidecarAdvanced(watcher, fetch.coverage, fetch.complete)
        }
        if (fetch.complete && !current.sidecarPending) return@LaunchedEffect
      }
      delay(sidecarPollDelay(watcher, controller.position))
    }
  }

  LaunchedEffect(state.sidecarPending) {
    if (state.sidecarPending) cues = emptyList()
  }

  // An addon subtitle is read once, and again whenever its timing or source changes.
  LaunchedEffect(
    resumed,
    addonChoice,
    resolvedAddonId,
    delaySeconds,
    state.offset,
    autoSyncSync,
    autoSyncStretch,
  ) {
    if (!resumed || addonChoice == null || resolvedAddonId == null) return@LaunchedEffect
    failedSubtitle = null
    cues = emptyList()
    // The language it is listed under, else the one asked for: a file that is not Unicode is
    // read by the server in that language's code page.
    val lang = state.addonSubtitles.firstOrNull { it.subtitleId == addonChoice.subtitleId }?.lang ?: settings.subtitleLanguage
    val text = runCatching {
      api.subtitleText(resolvedAddonId, state.offset, delaySeconds, lang, autoSyncSync, autoSyncStretch)
    }.getOrNull()
    if (text == null) {
      ensureActive()
      failedSubtitle = addonChoice.subtitleId
      return@LaunchedEffect
    }
    cues = absoluteCues(parseVtt(text), state.offset)
  }

  // A replay's addon subtitle is read once per session, offset and delay, and kept for the next skip.
  LaunchedEffect(
    resumed,
    subtitleReplay.source,
    state.subtitleIds,
    state.offset,
    delaySeconds,
    autoSyncSync,
    autoSyncStretch,
  ) {
    val subtitle = (subtitleReplay.source as? ReplaySource.Addon)?.subtitle
    if (!resumed || subtitle == null) return@LaunchedEffect
    val resolvedId = state.subtitleIds[subtitle.subtitleId] ?: subtitle.subtitleId
    val key = "$resolvedId|${state.offset}|$delaySeconds|$autoSyncSync|$autoSyncStretch"
    if (subtitleReplay.addonCuesKey() == key) return@LaunchedEffect
    val text = runCatching {
      api.subtitleText(
        resolvedId,
        state.offset,
        delaySeconds,
        subtitle.lang ?: settings.subtitleLanguage,
        autoSyncSync,
        autoSyncStretch,
      )
    }.getOrNull() ?: return@LaunchedEffect
    subtitleReplay.onAddonCues(key, absoluteCues(parseVtt(text), state.offset))
  }

  LaunchedEffect(state.trackRevision) {
    if (!sidecarActive && addonChoice == null) cues = emptyList()
  }

  // Home, Recents and the screen turning off release the session. The screensaver stops the
  // activity too, but the viewer is still on this film: deleting the session there left the remote
  // with nothing to focus until a new one had been opened.
  fun park() {
    if (parked) return
    parked = true
    AppLog.info("Playback parked")
    // The id a lookup was still replacing, or had given up on, is dead: the wake looks the row up
    // again rather than resending it.
    renewOnWake = renewingPlaying || renewFailed || renewPlayingJob?.isActive == true
    stopRenewing()
    // A switch still on its way is given up with the session: nothing starts while the TV sleeps,
    // and the wake resumes what was playing -- or the new source, once it had been accepted.
    dropPendingSwitch(restore = true)
    resumed = false
    exoPlayer.pause()
    loadedUrl = null
    controller.stop()
    PlayerLeave.requested = false
  }

  DisposableEffect(lifecycle, context, exoPlayer) {
    val observer = LifecycleEventObserver { _, event ->
      when (event) {
        Lifecycle.Event.ON_STOP -> {
          val interactive = (context.getSystemService(Context.POWER_SERVICE) as PowerManager).isInteractive
          if (releasePlaybackOnStop(PlayerLeave.requested, interactive, PlayerDream.active)) {
            park()
          } else {
            AppLog.info("Screensaver stop")
            exoPlayer.pause()
            // A source still on its way would start behind the screensaver.
            if (loadedUrl == null) startPaused = true
          }
        }
        Lifecycle.Event.ON_START -> {
          // Visible again, so a dream that ended without its broadcast cannot suppress the next leave.
          PlayerDream.active = false
          reclaimFocus++
          if (!parked) return@LifecycleEventObserver
          AppLog.info("Lifecycle start")
          parked = false
          resumed = true
          startPaused = true
          nextCard = false
          if (renewOnWake) {
            renewOnWake = false
            renewPlaying()
          } else {
            controller.retryAfterWake()
          }
        }
        else -> Unit
      }
    }
    val receiver = object : BroadcastReceiver() {
      override fun onReceive(ctx: Context?, intent: Intent?) {
        when (intent?.action) {
          Intent.ACTION_DREAMING_STARTED -> PlayerDream.active = true
          Intent.ACTION_DREAMING_STOPPED -> PlayerDream.active = false
          // Standby after a screensaver never stops the activity a second time.
          Intent.ACTION_SCREEN_OFF -> park()
        }
      }
    }
    val filter = IntentFilter().apply {
      addAction(Intent.ACTION_DREAMING_STARTED)
      addAction(Intent.ACTION_DREAMING_STOPPED)
      addAction(Intent.ACTION_SCREEN_OFF)
    }
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      context.registerReceiver(receiver, filter, Context.RECEIVER_NOT_EXPORTED)
    } else {
      context.registerReceiver(receiver, filter)
    }
    lifecycle.addObserver(observer)
    onDispose {
      lifecycle.removeObserver(observer)
      context.unregisterReceiver(receiver)
    }
  }

  // A fatal playback error goes to the server once, through the rate-limited single-line route;
  // the full buffer travels with the next diagnostics bundle from Settings.
  LaunchedEffect(state.error) {
    val error = state.error ?: return@LaunchedEffect
    if (AppLog.allowWarn("player:${error.wire}")) api.clientLog("WARN", "Player error: ${error.wire}", state.lastErrorDetails)
  }

  DisposableEffect(Unit) {
    AppLog.info("Player open")
    onDispose {
      AppLog.info("Player close")
      controller.release()
      closeShuffle()
    }
  }

  val delayEnabled = sidecarActive || addonChoice != null
  val videoFormat = exoPlayer.videoFormat
  val audioFormat = exoPlayer.audioFormat
  val passthrough = state.mode.inPlayer && state.audioTrack?.codec?.let { it in capabilities.audioPassthrough } == true
  val audioValue = listOfNotNull(
    audioFormat?.sampleMimeType ?: state.audioCodec,
    stringResource(R.string.tv_audio_passthrough).takeIf { passthrough },
  ).joinToString(" · ").ifBlank { null }
  val sessionValue = state.lastPingAt?.let { at ->
    val seconds = ((System.currentTimeMillis() - at) / 1000).coerceAtLeast(0)
    if (seconds < 1) stringResource(R.string.diag_just_now) else stringResource(R.string.tv_diag_ping, seconds.toString())
  }
  val device = remember { "${Build.MODEL} · Android ${Build.VERSION.RELEASE}" }
  val addonName = addonChoice?.let { picked -> state.addonSubtitles.firstOrNull { it.subtitleId == picked.subtitleId }?.addonName }
  val subtitleSourceLabel = when {
    !addonName.isNullOrBlank() -> addonName
    addonChoice != null -> stringResource(R.string.player_from_addon)
    state.subtitle == SubtitleChoice.Off -> stringResource(R.string.player_subtitles_off)
    else -> stringResource(R.string.tv_subtitle_embedded)
  }
  val subtitleText = (activeCue(cues, position) ?: subtitleReplay.addonCue(position))?.takeIf { it.isNotBlank() }
  val sourcesTitle = stringResource(R.string.sources_heading)
  val currentRemoteFailure = if (fileReplaced) replacementSources?.remoteFailure else sourcesRemoteFailure
  val currentRuleNoteProfileId = if (fileReplaced) replacementSources?.ruleNoteProfileId else ruleNoteProfileId
  val retrySources = if (fileReplaced) ({ loadReplacementSources(currentTarget) }) else onSourcesRetry
  val remoteFailureNote = currentRemoteFailure?.let { failure ->
    if (failure.discovery) stringResource(R.string.media_server_error)
    else stringResource(R.string.media_server_group_failed, failure.labels.joinToString(", "))
  }
  val qualityText = if (state.mode == PlaybackMode.Online) stringResource(R.string.player_quality) else qualityLabel(quality, state.limit)
  val segment = activeSegment(segments, position)
  val skipLabel = when (segment?.kind) {
    SegmentKind.Intro -> stringResource(R.string.player_skip_intro)
    SegmentKind.Recap -> stringResource(R.string.player_skip_recap)
    SegmentKind.Outro -> stringResource(R.string.player_skip_outro)
    null -> if (seat.cutOffered && offeredSources.size > 1) stringResource(R.string.player_choose_other_source) else null
  }
  val skip = segment?.let { active ->
    {
      if (active.kind == SegmentKind.Outro && offeredNext != null) askNext()
      else if (!seat.seekAll(active.range.end)) controller.seekTo(active.range.end)
    }
  } ?: if (skipLabel != null) ({ openSources() }) else null
  val canUnderstandSound = state.mode != PlaybackMode.Online && !state.sessionId.isNullOrBlank() &&
    state.audioTrack?.unnamed == true
  val soundLabel = if (settings.askUnderstood && state.offersSound && skipLabel == null) stringResource(R.string.player_understand_sound) else null
  val sound = if (soundLabel != null) ({ controller.sayUnderstood(true, state.soundMark) }) else null
  // Both panels act on the running session, so their buttons wait for it: a choice made before
  // the first descriptor lands would be dropped.
  val sourcesShown = state.started && (offeredSources.isNotEmpty() || sourcesAsking)
  val qualityShown = state.started

  var controlsUp by remember { mutableStateOf(false) }
  val subtitleLook = effectiveSubtitleLook(settings, hdr = state.playing?.hdr != null)
  PlayerOverlayShell(
    position = seat.shown(timelinePosition),
    duration = state.duration,
    playing = playing,
    facts = state.playing,
    pauseShown = !seat.paused(!wantsPlay),
    title = title,
    // Before the server answers there is no path to name; a failed start must not claim direct play.
    eyebrow = if (state.started) stringResource(pathLabel(diagPath(state.mode, state.copyAudio))) else "",
    playFocus = playFocus,
    reclaimFocus = reclaimFocus,
    steered = steered,
    moving = { controller.movingOnServer },
    seekKept = state.seekKept,
    overtaken = seat.overtaken,
    trackKept = state.trackKept,
    soundNoticed = state.soundNoticed,
    sourceKept = sourceKept,
    sourceReplaced = sourceReplaced,
    modal = tracksOpen || diagnosticsOpen || sourcesOpen || qualityOpen || chaptersOpen || (nextCard && offeredNext != null) || stillAsk || seat.panelOpen || state.error != null,
    // The timeline takes the target at once: a press inside the next poll would otherwise be
    // counted from the old place.
    onSeek = seek@{
      if (seat.seekAll(it)) return@seek
      val from = timelinePosition
      controller.seekTo(it)
      timelinePosition = controller.shownPosition
      subtitleReplay.onSkip(
        settings.skipBackSubtitles,
        replaySource(
          state.subtitle,
          state.mode,
          state.sidecarUrl,
          state.subtitleTracks,
          state.addonSubtitles,
          settings.subtitleLanguage,
          settings.secondSubtitleLanguage ?: "en",
          state.audioTrack?.language,
          capabilities,
        ),
        from,
        it,
      )
    },
    onTogglePause = {
      if (seat.toggle()) Unit
      else if (exoPlayer.playWhenReady) exoPlayer.pause()
      else {
        controller.onPlayRequested()
        exoPlayer.play()
      }
    },
    onExit = leave,
    onTracks = { tracksOpen = true },
    tracksText = tracksButtonText(state.audioTrack?.language),
    tracksLabel = stringResource(R.string.tv_tracks_title),
    tracksFocus = tracksFocus,
    onSources = if (sourcesShown) ({ openSources() }) else null,
    sourcesText = sourcesTitle,
    sourcesLabel = sourcesTitle,
    sourcesFocus = sourcesFocus,
    onQuality = if (qualityShown) ({ qualityOpen = true }) else null,
    qualityText = qualityText,
    qualityLabel = qualityText,
    qualityFocus = qualityFocus,
    chapters = state.chapters,
    segments = segments,
    onChapters = if (state.chapters.size >= 2) ({ chaptersOpen = true }) else null,
    chaptersLabel = stringResource(R.string.tv_chapters_button),
    chaptersFocus = chaptersFocus,
    onNext = if (offeredNext != null) ({ askNext() }) else null,
    nextLabel = stringResource(R.string.player_next_episode),
    skipLabel = skipLabel,
    onSkip = skip,
    soundLabel = soundLabel,
    onSound = sound,
    onDiagnostics = { diagnosticsOpen = true },
    diagnosticsLabel = stringResource(R.string.diag_title),
    diagnosticsFocus = diagnosticsFocus,
    subtitleText = subtitleText,
    onControls = { controlsUp = it },
    subtitleLook = subtitleLook ?: DEFAULT_SUBTITLE_LOOK,
    party = partyButton(seat, position, state.started),
    speed = if (seat.party == null) speed.effective else 1f,
    sleepsAt = sleepText(sleep.timer),
    slept = sleep.slept && state.error == null,
    showControls = sleep.fired,
    modifier = Modifier.onPreviewKeyEvent { event ->
      if (event.type != KeyEventType.KeyDown) return@onPreviewKeyEvent false
      stillWatching.noteInput()
      sleep.noteInput()
      seat.mediaKey(event.key) ?: mediaKey(event.key, exoPlayer, playing, controller::onPlayRequested, onExit) ?: false
    },
    topLayer = {
      if (state.error == null) {
        PartyLayer(seat, { api.url("/?party=$it") }, state.duration) { restoreFocus = seat.focus }
      }

      if (tracksOpen && state.error == null) {
        PlayerTracksPanel(
          audioTracks = state.audioTracks,
          audioTrackIndex = state.audioTrackIndex,
          subtitleTracks = state.subtitleTracks,
          subtitle = state.subtitle,
          addonSubtitles = state.addonSubtitles,
          capabilities = capabilities,
          delay = delaySeconds,
          delayEnabled = delayEnabled,
          autoSyncLine = autoSync.line,
          onUndoAutoSync = autoSync.onUndo,
          subtitleFailed = addonChoice != null && failedSubtitle == addonChoice.subtitleId,
          onAudio = { controller.selectAudio(it) },
          onSubtitle = { controller.selectSubtitle(it) },
          soundUnnamed = canUnderstandSound,
          soundUnderstood = state.audioTrack?.said == true,
          onSoundUnderstood = { controller.sayUnderstood(it, state.soundMark) },
          onDelay = { delaySeconds = SubtitleDelay.nudge(delaySeconds, it) },
          onClose = {
            tracksOpen = false
            restoreFocus = tracksFocus
          },
          initialFocus = tracksEntry,
          dialogueBoost = nightAudio.dialogueBoost,
          loudnessLevel = nightAudio.loudnessLevel,
          soundHeld = soundPassesThrough(state.mode, state.copyAudio, state.audioTrack?.codec, capabilities),
          onDialogueBoost = { switchSound(nightAudio::toggleDialogueBoost) },
          onLoudnessLevel = { switchSound(nightAudio::toggleLoudnessLevel) },
          preferredOnly = settings.subtitleMenuPreferredOnly,
          preferred = settings.subtitleLanguage,
          second = settings.secondSubtitleLanguage ?: "en",
        )
      }

      if (diagnosticsOpen && state.error == null) {
        PlayerDiagnosticsPanel(
          path = diagPath(state.mode, state.copyAudio),
          container = null,
          video = PlaybackDiagnostics.video(
            codec = videoFormat?.sampleMimeType,
            width = videoFormat?.width?.takeIf { it > 0 },
            height = videoFormat?.height?.takeIf { it > 0 },
            frameRate = videoFormat?.frameRate?.takeIf { it > 0 },
            codecs = videoFormat?.codecs,
          ),
          hdr = PlaybackDiagnostics.color(videoFormat?.colorInfo),
          audio = audioValue,
          subtitles = subtitleSourceLabel,
          bitrate = PlaybackDiagnostics.bitrate(videoFormat?.bitrate),
          buffer = PlaybackDiagnostics.buffer(exoPlayer.totalBufferedDuration),
          session = sessionValue,
          device = device,
          converted = !state.mode.inPlayer,
          onClose = {
            diagnosticsOpen = false
            restoreFocus = diagnosticsFocus
          },
        )
      }

      if (sourcesOpen && state.error == null) {
        val chips = sourceFilterChips(filters, lists.options, sourceFilters.profiles)
        SourcesPanel(
          streams = panelSources,
          focusIndex = 0,
          onChoose = { chooseSource(it) },
          onClose = {
            sourcesOpen = false
            restoreFocus = sourcesFocus
          },
          // At home the marked default stays the first playable row, as before; only while the
          // away order is in force does it follow the rule and fall back to the home pick.
          default = if (sortOrders.awayInForce && sourceFilters.isDefaultSort()) {
            Streams.pickDefaultStream(
              panelSources,
              ruleId = Streams.ruleIdOf(filters.sort),
              fallback = Streams.homeFallback(filters, sortOrders.home, sourceProfileIds) { homeFilters ->
                playerSourceLists(
                  offered = offeredSources,
                  target = currentTarget,
                  addons = sourceAddons,
                  filters = homeFilters,
                  preferredLanguage = settings.audioLanguage ?: "en",
                  showTorrents = settings.realDebridConfigured,
                  unknownProviderLabel = unknownProviderLabel,
                ).rows
              },
            )
          } else {
            Streams.pickDefaultStream(panelSources)
          },
          chosen = playingSource,
          playing = playingSource,
          asking = sourcesAsking,
          titleLanguage = lists.titleLanguage,
          emptyText = stringResource(R.string.sources_none),
          failureText = stringResource(R.string.tv_load_error),
          remoteNote = remoteFailureNote,
          ruleNoteProfileId = sourceFilters.noteProfileId(sortOrders.order) ?: currentRuleNoteProfileId,
          awayOrder = if (offeredSources.size > 1 && sortOrders.awayInForce && sourceFilters.isDefaultSort()) {
            stringResource(
              R.string.sources_away_order,
              chips.firstOrNull { it.key == "sort" }?.value.orEmpty(),
            )
          } else {
            null
          },
          filters = if (offeredSources.size > 1) chips else emptyList(),
          onFilterSelect = sourceFilters::select,
          countText = if (offeredSources.size > 1) {
            stringResource(R.string.sources_of_total, panelSources.size, offeredSources.size)
          } else {
            null
          },
          onRetry = if (currentRemoteFailure != null) retrySources else null,
          retryTag = if (currentRemoteFailure != null) TagRemoteSourcesRetry else null,
          initialFocus = sourcesEntry,
        )
      }

      if (qualityOpen && state.error == null) {
        PlayerQualityPanel(
          choice = quality,
          limit = state.limit,
          heights = state.mode != PlaybackMode.Online,
          onOriginal = { chooseQuality(null) },
          onHeight = { chooseQuality(it) },
          onForce = {
            qualityOpen = false
            restoreFocus = qualityFocus
            controller.escalate()
          },
          onClose = {
            qualityOpen = false
            restoreFocus = qualityFocus
          },
          initialFocus = qualityEntry,
          speed = speed.requested,
          speedHeld = speed.held,
          onSpeedStep = if (seat.party == null) speed::step else null,
          fill = pictureFill.on,
          onFill = pictureFill::toggle,
          zoom = pictureZoom.percent,
          onZoomStep = pictureZoom::step,
          onZoomCycle = pictureZoom::cycle,
          sleep = sleep.timer,
          onSleepStep = if (seat.party == null) sleep::step else null,
          onSleepCycle = sleep::cycle,
        )
      }

      if (chaptersOpen && state.error == null) {
        PlayerChaptersPanel(
          chapters = state.chapters,
          position = position,
          onSeek = {
            subtitleReplay.end()
            if (!seat.seekAll(it)) controller.seekTo(it)
          },
          onClose = {
            chaptersOpen = false
            restoreFocus = chaptersFocus
          },
          initialFocus = chaptersEntry,
        )
      }

      if (nextCard && offeredNext != null) {
        Box(Modifier.fillMaxSize().background(Color.Black.copy(alpha = 0.35f)), contentAlignment = Alignment.BottomEnd) {
          Box(Modifier.padding(48.dp)) {
            NextEpisodeOffer(
              title = offeredNext.title,
              rating = offeredNext.rating,
              onPlay = {
                stillWatching.noteInput()
                askNext()
              },
              onTimeout = {
                stillWatching.autoAdvanced()
                askNext()
              },
              countsDown = seat.countsDown,
              onDismiss = {
                nextCard = false
                upNextTrigger.dismiss()
                restoreFocus = playFocus
              },
              focus = nextFocus,
            )
          }
        }
      }

      // Shown for as long as the question stands, even if the next title is asked for again
      // meanwhile (a session renewed after a wake): the paused player is never left without it.
      if (stillAsk) {
        Box(
          Modifier.fillMaxSize().background(Color.Black.copy(alpha = 0.35f)),
          contentAlignment = Alignment.Center,
        ) {
          StillWatchingPrompt(
            nextTitle = offeredNext?.title,
            onContinue = {
              stillWatching.noteInput()
              stillAsk = false
              when (stillWatchingContinue(offeredNext != null, ended)) {
                StillWatchingContinue.NEXT -> askNext()
                StillWatchingContinue.RESUME -> if (!seat.resume()) exoPlayer.play()
                StillWatchingContinue.LEAVE -> leave()
              }
            },
            onStop = {
              stillAsk = false
              leave()
            },
            onDismiss = {
              stillAsk = false
              upNextTrigger.dismiss()
              restoreFocus = playFocus
            },
          )
        }
      }

      state.error?.let { error ->
        val failed = switchTarget
        val previous = previousTarget
        ErrorPanel(
          // The lost session's player can still fail on its old item meanwhile; the lookup decides.
          message = when {
            renewingPlaying -> stringResource(R.string.tv_player_finding_source)
            renewFailed -> stringResource(R.string.tv_player_source_not_found)
            error == PlaybackError.SourceStopped -> stringResource(R.string.player_source_stopped_early)
            else -> stringResource(playbackErrorText(error))
          },
          onRetry = {
            // Try again always re-reads the account: the addon subtitle ids are minted per sign-in
            // session and short-lived, so a started session cannot reuse the ones it began with.
            // Try again is the new source, not the one the player started with.
            if (failed != null) {
              // An expired id would only be refused again: the row is looked up under its new one.
              if (state.error == PlaybackError.Expired) renewSwitch() else startSwitch(failed, switchAt)
            } else if (state.error == PlaybackError.Expired || renewingPlaying || renewFailed) {
              renewPlaying()
            } else {
              scope.launch {
                playerRetry(
                  started = state.started || controller.hasPlayed,
                  readAccount = { readAccount() },
                  restart = {
                    controller.retry(
                      addonSubtitles,
                      settings.audioLanguage,
                      settings.subtitleLanguage,
                      settings.secondSubtitleLanguage ?: "en",
                    )
                  },
                  startOver = { attempt++ },
                )
              }
            }
          },
          onBack = leave,
          onBackToSource = previous?.let { back -> { startSwitch(back, switchAt) } },
        )
      }
    },
  ) {
    PlayerVideoSurface(exoPlayer, subtitleLook, controlsUp, pictureFill.on, pictureZoom.percent)

    if (state.error == null && (!state.started || advancing || state.switching)) LoadingOverlay(title = if (advancing) currentNext?.title ?: title else title)
  }
}

internal fun playerBufferBytes(memoryClassMb: Int, lowRam: Boolean): Int =
  when {
    lowRam || memoryClassMb <= 192 -> 32 * 1024 * 1024
    memoryClassMb <= 384 -> 64 * 1024 * 1024
    else -> C.LENGTH_UNSET
  }

internal fun buildExoPlayer(context: Context, http: okhttp3.OkHttpClient, nightAudio: NightAudioProcessor? = null): ExoPlayer {
  val activityManager = context.getSystemService(ActivityManager::class.java)
  val targetBufferBytes = playerBufferBytes(activityManager.memoryClass, activityManager.isLowRamDevice)
  val renderers = TvRenderersFactory(context, enabledNightAudio(nightAudio)) { source, sent ->
    AppLog.info(
      "Audio bitstream",
      mapOf(
        "codec" to (source.sampleMimeType?.substringAfter('/') ?: "?"),
        "channels" to source.channelCount.toString(),
        "sentChannels" to sent.channelCount.toString(),
      ),
    )
  }
  val data = OkHttpDataSource.Factory(http)
  val standard = DefaultMediaSourceFactory(data)
  val library = DefaultMediaSourceFactory(data).setLoadErrorHandlingPolicy(LibraryReadPolicy)
  val sources = object : MediaSource.Factory by standard {
    override fun createMediaSource(mediaItem: MediaItem): MediaSource =
      if (mediaItem.localConfiguration?.tag === LibraryReadPolicy) library.createMediaSource(mediaItem)
      else standard.createMediaSource(mediaItem)
  }
  return ExoPlayer.Builder(context)
    .setRenderersFactory(renderers)
    .setTrackSelector(ChosenAudioTrackSelector(context))
    .setMediaSourceFactory(sources)
    .setLoadControl(DefaultLoadControl.Builder().setTargetBufferBytes(targetBufferBytes).build())
    .build()
}

/**
 * The audio tracks, when the source has some and the device can play none of them, so the
 * picture runs silent with no error. Null while any audio track plays or could play.
 */
internal fun unplayedAudio(tracks: Tracks, expected: Boolean = false): String? {
  val audio = tracks.groups.filter { it.type == C.TRACK_TYPE_AUDIO }
  if (audio.isEmpty()) return "missing".takeIf { expected && tracks.isTypeSelected(C.TRACK_TYPE_VIDEO) }
  if (audio.any { it.isSelected || it.isSupported }) return null
  return audio.flatMap { group ->
    (0 until group.length).map { i ->
      val format = group.getTrackFormat(i)
      val codec = format.sampleMimeType?.substringAfter('/') ?: "?"
      val support = if (group.isTrackSupported(i)) "supported" else "unsupported"
      "$codec ${format.channelCount}ch ${format.language ?: "?"} $support"
    }
  }.joinToString("; ")
}

internal fun stalledPlayer(previous: Long, now: Long, wants: Boolean, suppression: Int, state: Int): Boolean =
  previous == now && wants && suppression == Player.PLAYBACK_SUPPRESSION_REASON_NONE &&
    (state == Player.STATE_BUFFERING || state == Player.STATE_READY)

internal fun enabledNightAudio(processor: NightAudioProcessor?): NightAudioProcessor? =
  processor?.takeIf { it.enabled }

internal fun absolutePlayerPosition(currentMs: Long, offset: Double): Double =
  offset + currentMs.coerceAtLeast(0L) / 1000.0

/**
 * The player's own position for the film time [target]. A conversion's playlist is still growing,
 * and there Media3 takes exactly 0 for "no position asked" and starts near the live end instead.
 */
internal fun playerStartMs(target: Double, state: PlaybackState): Long {
  val ms = ((target - state.streamStart).coerceAtLeast(0.0) * 1000).toLong()
  return if (state.playlist && state.mode != PlaybackMode.Direct) ms.coerceAtLeast(1L) else ms
}

/**
 * The media keys work whether or not the OSD is up; a null answer means the key is not ours. Back
 * is deliberately absent: the overlay's own rule owns it and hides the controls first.
 */
internal fun mediaKey(key: Key, player: ExoPlayer, playing: Boolean, onPlay: () -> Unit = {}, onExit: (String?) -> Unit): Boolean? = when (key) {
  Key.MediaPlayPause -> { if (playing || player.playWhenReady) player.pause() else { onPlay(); player.play() }; true }
  Key.MediaPlay -> { onPlay(); player.play(); true }
  Key.MediaPause -> { player.pause(); true }
  else -> null
}

/** The words of an error with none of its own state in the player. */
internal fun playbackErrorText(error: PlaybackError): Int = when ((error as? PlaybackError.Online)?.messageKey) {
  "err.notAllowed" -> R.string.err_not_allowed
  "err.onlineDisabled" -> R.string.err_online_disabled
  "err.onlineSignIn" -> R.string.err_online_sign_in
  "err.onlineNotEntitled" -> R.string.err_online_not_entitled
  "err.onlineNotAvailable" -> R.string.err_online_not_available
  "err.onlineUnavailable" -> R.string.err_online_unavailable
  "err.onlineLicenseRefused" -> R.string.err_online_license_refused
  "err.onlineNotSupported" -> R.string.err_online_not_supported
  else -> R.string.tv_player_error
}

// A container the player cannot parse is handed to the server like a codec it cannot decode:
// ffmpeg rewrites a damaged or unusual file that ExoPlayer's extractors refuse.
internal fun isDecoderError(error: PlaybackException): Boolean = isContainerError(error) || error.errorCode in setOf(
  PlaybackException.ERROR_CODE_AUDIO_TRACK_INIT_FAILED,
  PlaybackException.ERROR_CODE_AUDIO_TRACK_WRITE_FAILED,
  PlaybackException.ERROR_CODE_DECODER_INIT_FAILED,
  PlaybackException.ERROR_CODE_DECODER_QUERY_FAILED,
  PlaybackException.ERROR_CODE_DECODING_FAILED,
  PlaybackException.ERROR_CODE_DECODING_FORMAT_EXCEEDS_CAPABILITIES,
  PlaybackException.ERROR_CODE_DECODING_FORMAT_UNSUPPORTED,
)

/** The waits before each lookup of the playing row under its new id: a provider the server has
 *  paused (30 s after a burst of refusals) is asked again once it is back, about 65 s in all. */
private const val ADDON_RENEW_TIMEOUT_MS = 8_000L
internal val RENEW_PLAYING_WAITS_MS = longArrayOf(0, 5_000, 10_000, 20_000, 30_000)

/** The file cannot be read as it is. 416: it is cut short, and its index lies past its end. Such a
 *  file can also make an extractor throw, which ExoPlayer reports as a failed load. */
internal fun isContainerError(error: PlaybackException): Boolean =
  httpResponseCode(error) == 416 || extractorThrew(error) || error.errorCode in setOf(
    PlaybackException.ERROR_CODE_PARSING_CONTAINER_MALFORMED,
    PlaybackException.ERROR_CODE_PARSING_CONTAINER_UNSUPPORTED,
  )

// Retrying a short MKV read can spend tens of seconds skipping the same missing bytes.
internal object LibraryReadPolicy : DefaultLoadErrorHandlingPolicy() {
  override fun getRetryDelayMsFor(info: LoadErrorHandlingPolicy.LoadErrorInfo): Long =
    if (info.exception is java.io.EOFException) C.TIME_UNSET else super.getRetryDelayMsFor(info)
}

internal fun isShortLibraryRead(error: PlaybackException, path: String?, mode: PlaybackMode): Boolean =
  path != null && mode == PlaybackMode.Direct &&
    error.errorCode == PlaybackException.ERROR_CODE_IO_UNSPECIFIED && rootCause(error) is java.io.EOFException

private fun extractorThrew(error: PlaybackException): Boolean =
  generateSequence<Throwable>(error) { it.cause }.take(8)
    .any { it is Loader.UnexpectedLoaderException && it.cause is RuntimeException }

/** The server forgot the media (a restart answers 404 or 410) or was not there for a moment; a
 *  proxy in front of it then answers 502 to 504, and so does the server for a source that is away. */
internal fun isMediaLost(error: PlaybackException): Boolean =
  httpResponseCode(error) in setOf(404, 410, 502, 503, 504) || error.errorCode in setOf(
    PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED,
    PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT,
  )

internal fun playerErrorDetails(error: PlaybackException, positionSeconds: Long): Map<String, String> {
  val root = rootCause(error)
  val rootName = root.javaClass.simpleName.ifBlank { root.javaClass.name }
  return buildMap {
    put("code", error.errorCodeName)
    httpResponseCode(error)?.let { put("http", it.toString()) }
    put("cause", "$rootName: ${root.message.orEmpty()}".take(200))
    put("position", positionSeconds.coerceAtLeast(0L).toString())
  }
}

private fun httpResponseCode(error: Throwable): Int? {
  val seen = mutableSetOf<Throwable>()
  var current: Throwable? = error
  while (current != null && seen.add(current)) {
    if (current is HttpDataSource.InvalidResponseCodeException) return current.responseCode
    current = current.cause
  }
  return null
}

private fun rootCause(error: Throwable): Throwable {
  val seen = mutableSetOf<Throwable>()
  var current = error
  while (current.cause != null && seen.add(current)) current = current.cause!!
  return current
}

/**
 * The error panel's Try again. The account is always read again first: the addon subtitle ids are
 * minted per sign-in session and short-lived, so even a session that had started cannot reuse the
 * ones it began with. A session that never answered is started from scratch; one that had started
 * is restarted where the player left off.
 */
internal suspend fun playerRetry(
  started: Boolean,
  readAccount: suspend () -> Unit,
  restart: suspend () -> Unit,
  startOver: () -> Unit,
) {
  readAccount()
  if (started) restart() else startOver()
}

/**
 * The rows the Sources panel draws: the one that is playing leads, everything else keeps the order
 * it arrived in. Nothing playing leaves the list exactly as it was.
 */
internal fun sourcesWithPlayingFirst(streams: List<StreamDto>, playing: StreamDto?): List<StreamDto> {
  val index = playing?.let(streams::indexOf) ?: -1
  if (index <= 0) return streams
  return listOf(streams[index]) + streams.filterIndexed { position, _ -> position != index }
}

/** Keep the playing row visible while filters narrow the rest of the presentation. */
internal fun playerDisplaySources(streams: List<StreamDto>, playing: StreamDto?): List<StreamDto> {
  if (playing == null || streams.any { it === playing }) return streams
  return listOf(playing) + streams
}

/** Build the player's display list from the complete offered snapshot, keeping each source kind
 *  separate so the shared filters can attribute local, remote and addon rows correctly. */
internal fun playerSourceLists(
  offered: List<StreamDto>,
  target: PlayTarget,
  addons: List<AddonDto>,
  filters: Streams.StreamFilters,
  preferredLanguage: String,
  showTorrents: Boolean,
  unknownProviderLabel: String = UNKNOWN_MEDIA_SERVER_LABEL,
): Streams.SourceLists {
  val unique = Streams.deduped(offered)
  val origin = target.remoteItem
  val origins = if (origin == null) {
    emptyList()
  } else {
    unique.filter {
      it.remoteItem?.libraryId == origin.libraryId && it.remoteItem?.itemId == origin.itemId
    }
  }
  val originIds = origins.mapTo(HashSet()) { Streams.rowIdentity(it) }
  val rest = unique.filterNot { Streams.rowIdentity(it) in originIds }
  val local = rest.filter(Streams::isLocalStream)
  val remoteRows = rest.filter(Streams::isRemoteStream)
  val remoteGroups = remoteRows.groupBy { row ->
    listOf(
      row.remoteItem?.libraryId.orEmpty(),
      row.provider.orEmpty(),
      row.libraryName.orEmpty(),
    )
  }.map { (identity, rows) ->
    Streams.RemoteGroup(
      libraryId = identity[0],
      provider = identity[1],
      libraryName = identity[2],
      streams = rows,
    )
  }
  val addonRows = rest.filter { !Streams.isLocalStream(it) && !Streams.isRemoteStream(it) }
  val originLabel = origins.firstOrNull()?.let { row ->
    mediaServerJoinedLabel(row.provider, row.libraryName, unknownProviderLabel)
  }.orEmpty()
  return Streams.sourceLists(
    streams = addonRows,
    addons = addons,
    filters = filters,
    preferredLanguage = preferredLanguage,
    showTorrents = showTorrents,
    metaLanguage = null,
    local = local,
    remote = remoteGroups,
    origins = Streams.Origins(origins, origin?.libraryId, originLabel),
    unknownProviderLabel = unknownProviderLabel,
  )
}

/**
 * Where a switch lands. Two versions of one nameable title share one position, so a switch between
 * them carries it; an item no title names keeps its own store, so another version of it is another
 * file and starts at 0.
 */
/** The target a switch is measured against: the one playing, which a pending switch keeps aside. */
internal fun switchOrigin(current: PlayTarget, previous: PlayTarget?): PlayTarget = previous ?: current

/** [versions] with [row] standing in for its own version, or added when none matches it. */
internal fun withVersion(versions: List<StreamDto>, row: StreamDto): List<StreamDto> {
  val replaced = versions.map { if (sameSource(it, row)) row else it }
  return if (replaced.any { it === row }) replaced else replaced + row
}

internal fun sourceSwitchPosition(from: RemoteItemContext?, to: RemoteItemContext?, toKey: String, position: Double): Double =
  if (VersionProgress.titleOwned(toKey, to)) position
  else if (to != null && (from == null || from.libraryId != to.libraryId || from.itemId != to.itemId || from.mediaSourceId != to.mediaSourceId)) 0.0
  else position

/**
 * The target a chosen source switches to, built from the running target and the incoming row.
 *
 * The incoming row's own `remoteItem` is authoritative: a media-server version becomes a play of
 * exactly that item, under the running play's own title key when it has one -- the title owns the
 * position of a version the catalogue can name -- and under the item's own stable key otherwise,
 * with only the versions of that same library item either way.
 * A library copy becomes the file's own session, under the file's own key. An addon row keeps the
 * running title's own generic key and subtitles -- the catalogue key a catalogue play already
 * carries, or the identity a native detail loaded its addon rows under -- never the key of the
 * file or the remote version it was reached from, and never the row's opaque source id.
 *
 * The snapshot the caller handed over travels with every switch, so the player's list never
 * shrinks to the row it landed on and no kind of switch makes it discover anything itself.
 */
internal fun switchedTarget(current: PlayTarget, stream: StreamDto): PlayTarget {
  val incomingRemote = stream.remoteItem
  if (incomingRemote != null) {
    return PlayTarget(
      // A version of the title the running play already names is watched under that title's key;
      // an item nothing can name keeps its own item state.
      key = genericKeyOf(current) ?: incomingRemote.progressKey.ifEmpty { current.key },
      title = current.title,
      resume = false,
      sourceId = stream.sourceId.takeIf { it.isNotBlank() },
      stableKey = stream.stableKey,
      poster = current.poster,
      addonKey = current.addonKey,
      subtitleType = current.subtitleType,
      subtitleTarget = current.subtitleTarget,
      subtitleName = current.subtitleName,
      catalogue = current.catalogue,
      playedFor = current.playedFor,
      named = current.named,
      remoteItem = incomingRemote,
      // Only the same item's versions: another library or item never lends its list.
      // The chosen row stands in for its own version: a row read again under a new id carries
      // the subtitle ids minted with it, which the start looks up by that id.
      remoteSources = Streams.remoteVersionsOf(incomingRemote, current.remoteSources + current.initialSources.orEmpty())
        .let { versions -> withVersion(versions, stream) },
      initialSources = current.initialSources,
      shuffle = current.shuffle,
      originPath = current.path ?: current.originPath,
    )
  }
  val path = stream.localPath
  if (Streams.isLocalStream(stream) && path != null) {
    return PlayTarget(
      key = Progress.libraryKey(path),
      title = stream.behaviorHints?.filename?.takeIf { it.isNotBlank() } ?: current.title,
      resume = false,
      path = path,
      stableKey = stream.stableKey,
      poster = current.poster,
      addonKey = current.addonKey,
      subtitleType = current.subtitleType,
      subtitleTarget = current.subtitleTarget,
      subtitleName = current.subtitleName,
      catalogue = current.catalogue,
      playedFor = current.playedFor,
      named = current.named,
      initialSources = current.initialSources,
      shuffle = current.shuffle,
    )
  }
  // An ordinary addon row. A catalogue play and a native detail's play both carry the title's own
  // generic identity, which is the key this row keeps; a library file carries none, so the file's
  // own key stays what the addon row is watched under, as it always was.
  return PlayTarget(
    key = genericKeyOf(current) ?: current.key,
    title = current.title,
    resume = false,
    sourceId = stream.sourceId,
    stableKey = stream.stableKey,
    poster = current.poster,
    // The title's owner, never the row's own addon provider.
    addonKey = current.addonKey,
    subtitleType = current.subtitleType,
    subtitleTarget = current.subtitleTarget,
    subtitleName = current.subtitleName,
    catalogue = current.catalogue,
    playedFor = current.playedFor,
    named = current.named,
    initialSources = current.initialSources,
    shuffle = current.shuffle,
    originPath = current.path ?: current.originPath,
  )
}

/** The generic catalogue key the running target's own identity makes, if it carries one. */
private fun genericKeyOf(target: PlayTarget): String? {
  val type = target.subtitleType?.takeIf { it.isNotBlank() } ?: return null
  val id = target.subtitleTarget?.takeIf { it.isNotBlank() } ?: return null
  return ProgressKey.of(type, id)
}

/**
 * The external subtitles of the selected remote version: exactly the chosen stream's own list,
 * found by its id in the target's own versions or in the caller's offered ones. A remote stream
 * never borrows the catalogue's addon subtitles, matched or not.
 */
/** The catalogue title whose addon subtitles [target] takes when the target names it itself; a
 *  library file that names none is asked about the title the server bound it to. */
internal fun carriedSubtitleIdentity(target: PlayTarget): Pair<String, String>? {
  val type = target.subtitleType?.takeIf { it.isNotBlank() } ?: return null
  val id = target.subtitleTarget?.takeIf { it.isNotBlank() } ?: return null
  return type to id
}

internal fun remoteSelectedSubtitles(target: PlayTarget, offered: List<StreamDto>): List<AddonSubtitleDto> {
  if (target.remoteItem == null) return emptyList()
  val selected = (target.remoteSources + offered).firstOrNull { it.sourceId.isNotBlank() && it.sourceId == target.sourceId }
  return selected?.subtitles.orEmpty()
}

/** The picture: Media3's view, which also draws embedded text tracks in direct play in [subtitleLook]. */
@Composable
private fun PlayerVideoSurface(exoPlayer: ExoPlayer, subtitleLook: SubtitleLook?, lifted: Boolean, fill: Boolean, zoom: Int) {
  val subtitlePlace = rememberUpdatedState(subtitleLook to lifted)
  AndroidView(
    factory = { ctx ->
      PlayerView(ctx).apply {
        useController = false
        player = exoPlayer
        isFocusable = false
        isFocusableInTouchMode = false
        descendantFocusability = ViewGroup.FOCUS_BLOCK_DESCENDANTS
        // The zoomed frame is sized from the view's own size, which is known only once it is laid out.
        addOnLayoutChangeListener { changed, left, top, right, bottom, oldLeft, oldTop, oldRight, oldBottom ->
          if (right - left != oldRight - oldLeft || bottom - top != oldBottom - oldTop) {
            changed.post { zoomPicture(changed as PlayerView, (changed.tag as? Int) ?: PictureZoomSteps.OFF) }
          }
        }
        keepSubtitlesPadded(this) { subtitlePlace.value }
      }
    },
    update = { view ->
      view.player = exoPlayer
      view.resizeMode = if (fill) {
        AspectRatioFrameLayout.RESIZE_MODE_ZOOM
      } else {
        AspectRatioFrameLayout.RESIZE_MODE_FIT
      }
      view.tag = zoom
      zoomPicture(view, zoom)
      placeSubtitles(view, fill || zoom > PictureZoomSteps.OFF)
      view.subtitleView?.let { applySubtitleLook(it, subtitleLook) }
      padSubtitles(view, subtitleLook, lifted)
    },
    modifier = Modifier.fillMaxSize(),
  )
}

/**
 * Media3 draws embedded subtitles inside its content frame, which ZOOM stretches past the screen:
 * a 4:3 picture on a 16:9 set would carry bottom lines below the edge. While the picture fills
 * the screen they move to the overlay, which keeps the view's own bounds, and they go back into
 * the frame, under the buffering spinner, when it does not.
 */
/**
 * Enlarges the picture by [percent] around its centre: the content frame is sized past the view and
 * Media3 fits or fills the picture into that larger box, so the edges fall outside the screen. The
 * frame is sized rather than scaled because a SurfaceView does not follow a view's scale on older
 * televisions; this is the same overflow Media3's own ZOOM mode lays out for Fill screen.
 */
internal fun zoomPicture(view: PlayerView, percent: Int) {
  val frame = view.findViewById<View>(androidx.media3.ui.R.id.exo_content_frame) ?: return
  val params = frame.layoutParams as? FrameLayout.LayoutParams ?: return
  val zoomed = percent > PictureZoomSteps.OFF && view.width > 0 && view.height > 0
  val width = if (zoomed) view.width * percent / 100 else ViewGroup.LayoutParams.MATCH_PARENT
  val height = if (zoomed) view.height * percent / 100 else ViewGroup.LayoutParams.MATCH_PARENT
  if (params.width == width && params.height == height && params.gravity == Gravity.CENTER) return
  params.width = width
  params.height = height
  params.gravity = Gravity.CENTER
  frame.layoutParams = params
}

/** The padding is a fraction of the lines' own height, which changes when they move between the
 *  picture and the whole screen and is known only once they are laid out there. */
internal fun keepSubtitlesPadded(view: PlayerView, place: () -> Pair<SubtitleLook?, Boolean>) {
  view.subtitleView?.addOnLayoutChangeListener { _, _, top, _, bottom, _, oldTop, _, oldBottom ->
    if (bottom - top != oldBottom - oldTop) place().let { (look, lifted) -> padSubtitles(view, look, lifted) }
  }
}

internal fun padSubtitles(view: PlayerView, look: SubtitleLook?, lifted: Boolean) {
  val subtitles = view.subtitleView ?: return
  subtitles.setBottomPaddingFraction(
    subtitlePadding(look, lifted, view.height, subtitles.height, view.resources.displayMetrics.density),
  )
}

internal fun placeSubtitles(view: PlayerView, fill: Boolean) {
  val subtitles = view.subtitleView ?: return
  val frame = view.findViewById<ViewGroup>(androidx.media3.ui.R.id.exo_content_frame) ?: return
  val overlay = view.overlayFrameLayout ?: return
  val target: ViewGroup = if (fill) overlay else frame
  if (subtitles.parent === target) return
  (subtitles.parent as? ViewGroup)?.removeView(subtitles)
  val layout = ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
  if (fill) {
    overlay.addView(subtitles, 0, layout)
  } else {
    val spinner = frame.indexOfChild(frame.findViewById(androidx.media3.ui.R.id.exo_buffering))
    frame.addView(subtitles, if (spinner >= 0) spinner else frame.childCount, layout)
  }
}
