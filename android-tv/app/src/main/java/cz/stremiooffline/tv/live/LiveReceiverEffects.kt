package cz.stremiooffline.tv.live

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import cz.stremiooffline.tv.R
import cz.stremiooffline.tv.catalog.ProgressKey
import cz.stremiooffline.tv.catalog.ResumeEpisode
import cz.stremiooffline.tv.data.LiveEvent
import cz.stremiooffline.tv.data.LiveTitle
import cz.stremiooffline.tv.data.MetaDto
import cz.stremiooffline.tv.data.TvApi
import cz.stremiooffline.tv.data.TvPreferences
import cz.stremiooffline.tv.episodeCode
import cz.stremiooffline.tv.party.PartyRoom
import cz.stremiooffline.tv.party.PartyStage
import cz.stremiooffline.tv.playback.Progress
import cz.stremiooffline.tv.ui.catalog.CatalogDetailArgs
import cz.stremiooffline.tv.ui.catalog.CatalogueNextBridge
import cz.stremiooffline.tv.ui.detail.PlayTarget
import cz.stremiooffline.tv.ui.detail.RemoteDetailData
import cz.stremiooffline.tv.ui.home.HomeAction
import cz.stremiooffline.tv.ui.idle.IdleInput
import cz.stremiooffline.tv.ui.player.PartyNoticeHint
import cz.stremiooffline.tv.ui.shell.Hint
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withTimeoutOrNull

/** The receiver a player on screen reports to; none in a preview or a test of one screen. */
val LocalLiveReceiver = staticCompositionLocalOf<LiveReceiver?> { null }

const val TagLiveSender = "live_sender"

/** A detail still looking for a source after this long shows the viewer something to decide. */
private const val STILL_OPENING_MS = 30_000L
private const val SENDER_SHOWN_MS = 5_000L
private const val LOOKUP_MS = 4_000L
/** A sent episode wins over whatever the account watched last, whatever the clocks say. */
private const val ALWAYS_NEWER = "2999-01-01T00:00:00Z"

@Composable
fun rememberLiveReceiver(api: TvApi, mayStartParty: Boolean = false): LiveReceiver {
  val scope = rememberCoroutineScope()
  return remember(api, mayStartParty) { LiveReceiver(api, scope, PartyRoom(api, scope, mayStartParty)) }
}

/**
 * Lets a phone of the same account play here: holds the channel while the app is on screen and the
 * setting allows it, opens what arrives and names the phone it came from.
 */
@Composable
fun LiveReceiverEffects(
  receiver: LiveReceiver,
  api: TvApi,
  bridge: CatalogueNextBridge,
  detailOpen: Boolean,
  playerOpen: Boolean,
  /** Takes every detail and dialog off the screen. */
  onClear: () -> Unit,
  /** Takes a player off the screen that has not come up yet. */
  onDropPlayer: () -> Unit,
  onAction: (HomeAction) -> Unit,
) {
  val context = LocalContext.current
  val lifecycle = LocalLifecycleOwner.current.lifecycle
  val scope = rememberCoroutineScope()
  val clear by rememberUpdatedState(onClear)
  val drop by rememberUpdatedState(onDropPlayer)
  val act by rememberUpdatedState(onAction)
  val screens = remember(receiver) {
    SentTitleScreens(receiver, api, scope, clear = { clear() }, drop = { drop() }, act = { act(it) })
  }

  LaunchedEffect(receiver, lifecycle) {
    val allowed = TvPreferences(context).playFromPhoneChanges()
    lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
      try {
        allowed.collectLatest { on -> if (on) receiver.run() else receiver.away(stopped = false) }
      } finally {
        receiver.away()
      }
    }
  }

  // A party goes on whether or not a phone may play here.
  LaunchedEffect(receiver, lifecycle) {
    lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) { receiver.party?.run() }
  }

  DisposableEffect(receiver, screens, bridge) {
    receiver.screens = screens
    receiver.party?.stage = PartyStage(receiver::openForParty)
    bridge.onUnresolved = { receiver.choosing(possible = it) }
    onDispose {
      if (receiver.screens === screens) {
        receiver.screens = null
        receiver.party?.stage = null
      }
      bridge.onUnresolved = {}
    }
  }

  LaunchedEffect(detailOpen, playerOpen) { screens.onScreen(detailOpen, playerOpen) }

  receiver.party?.notice?.let { PartyNoticeHint(it) }

  val sender = screens.sender ?: return
  LaunchedEffect(sender) {
    delay(SENDER_SHOWN_MS)
    if (screens.sender === sender) screens.sender = null
  }
  Box(Modifier.fillMaxSize().padding(top = 32.dp), contentAlignment = Alignment.TopCenter) {
    Hint(
      if (sender.name == null) stringResource(R.string.tv_playing_from_phone) else stringResource(R.string.tv_playing_from, sender.name),
      Modifier.testTag(TagLiveSender),
    )
  }
}

internal class Sender(val name: String?)

/** Opens a sent title the way a Continue watching card opens, and follows it until it plays. */
private class SentTitleScreens(
  private val receiver: LiveReceiver,
  private val api: TvApi,
  private val scope: CoroutineScope,
  private val clear: () -> Unit,
  private val drop: () -> Unit,
  private val act: (HomeAction) -> Unit,
) : LiveScreens {
  var sender by mutableStateOf<Sender?>(null)
  private var detailOpen by mutableStateOf(false)
  private var playerOpen by mutableStateOf(false)
  /** The sent title has been asked to open, so a detail on screen from now on is its own. */
  private var asked = false
  private var seen = false

  fun onScreen(detail: Boolean, player: Boolean) {
    detailOpen = detail
    playerOpen = player
    if (detail) {
      seen = asked
    } else if (!player && seen) {
      seen = false
      asked = false
      receiver.left()
    }
  }

  override suspend fun open(request: LiveEvent.Play, party: Boolean) {
    asked = false
    seen = false
    sender = if (party) null else Sender(request.from)
    IdleInput.touch()
    clear()
    // The new title starts from an empty screen: the same title sent twice opens twice, and the
    // player that ran has closed its session.
    withTimeoutOrNull(LOOKUP_MS) { snapshotFlow { detailOpen || playerOpen }.first { !it } }
    repeat(2) { withFrameNanos { } }
    val action = when (val title = request.title) {
      is LiveTitle.Title -> openTitle(title, request.source)
      is LiveTitle.File -> openFile(title.path)
      is LiveTitle.Remote -> openRemote(title)
    }
    asked = true
    act(action)
    delay(STILL_OPENING_MS)
    if (detailOpen || playerOpen) receiver.choosing(settled = false) else receiver.failed()
  }

  override fun cancel(unopened: Boolean) {
    asked = false
    seen = false
    if (unopened) drop()
    clear()
  }

  private suspend fun openTitle(title: LiveTitle.Title, source: String?): HomeAction {
    // Read first, so a title whose sources answer before its description plays under its name.
    val meta = lookup { api.meta(title.type, title.id, null) }
    receiver.describe(meta?.name.orEmpty(), meta?.poster)
    val season = title.season
    val number = title.episode
    return HomeAction.OpenCatalog(
      CatalogDetailArgs(
        meta = MetaDto(id = title.id, type = title.type, name = meta?.name.orEmpty(), poster = meta?.poster),
        addonName = "",
        type = title.type,
        episode = if (season == null || number == null) null else ResumeEpisode(
          ProgressKey.of("series", title.id, "${title.id}:$season:$number"), season, number, ALWAYS_NEWER,
        ),
        autoPlay = true,
        preferredStableKey = source,
      ),
    )
  }

  private suspend fun openFile(path: String): HomeAction {
    val name = lookup { api.libraryTitle(path) }?.let { bound ->
      val (season, episode) = bound.videoId.orEmpty().split(':').takeLast(2).map(String::toIntOrNull)
        .takeIf { bound.type == "series" && it.size == 2 } ?: listOf(null, null)
      listOfNotNull(bound.name?.takeIf(String::isNotBlank), episodeCode(season, episode)).joinToString(" · ")
    }?.takeIf(String::isNotEmpty) ?: path.substringAfterLast('/').substringBeforeLast('.')
    receiver.describe(name)
    return HomeAction.Play(
      receiver.dress(PlayTarget(key = Progress.libraryKey(path), title = name, resume = true, path = path)),
    )
  }

  private suspend fun openRemote(title: LiveTitle.Remote): HomeAction {
    val item = api.remoteItem(title.libraryId, title.itemId).item
    receiver.describe(item.name, item.poster)
    val library = lookup { api.remoteLibraries() }?.firstOrNull { it.id == title.libraryId }
    return HomeAction.OpenRemote(
      RemoteDetailData(
        libraryId = title.libraryId,
        libraryName = library?.name.orEmpty(),
        provider = library?.provider.orEmpty(),
        item = item,
        updatedAt = ALWAYS_NEWER,
        autoPlay = true,
      ),
    )
  }

  private suspend fun <T : Any> lookup(read: suspend () -> T?): T? = withTimeoutOrNull(LOOKUP_MS) {
    try {
      read()
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (_: Exception) {
      null
    }
  }
}
