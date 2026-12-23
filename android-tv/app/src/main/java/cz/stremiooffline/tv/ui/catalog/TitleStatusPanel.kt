package cz.stremiooffline.tv.ui.catalog

import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.Text
import cz.stremiooffline.tv.R
import cz.stremiooffline.tv.data.ApiError
import cz.stremiooffline.tv.data.TitleStatusApi
import cz.stremiooffline.tv.data.TitleStatusDto
import cz.stremiooffline.tv.ui.components.outlineIcon
import cz.stremiooffline.tv.ui.theme.Tokens
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.android.awaitFrame
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

const val TagCatalogTitleStatus = "catalog_title_status"
const val TagTitleStatusPanel = "title_status_panel"
const val TagTitleStatusHint = "title_status_hint"

fun titleStatusOptionTag(value: String): String = "title_status_option_$value"

private val TitleStatusIcon = outlineIcon("TitleStatus") {
  moveTo(6f, 3f)
  lineTo(18f, 3f)
  lineTo(18f, 21f)
  lineTo(12f, 17f)
  lineTo(6f, 21f)
  close()
}

internal class CatalogTitleStatusState(
  private val api: TitleStatusApi,
  internal val type: String,
  internal val id: String,
  internal val enabled: Boolean,
  internal val openerScope: CoroutineScope,
) {
  var answer by mutableStateOf<TitleStatusDto?>(null)
  var panelOpen by mutableStateOf(false)
  val opener = FocusRequester()

  internal var active = true
  private var confirmed: TitleStatusDto? = null
  private var ticket = 0
  private var pendingSaves = 0
  private var reloadWanted = false
  private val saveGate = Mutex()

  fun reload() {
    if (!enabled || !active) return
    if (pendingSaves > 0) {
      reloadWanted = true
      return
    }
    val loadTicket = ++ticket
    openerScope.launch {
      try {
        val next = api.titleStatus(type, id)
        if (!active || loadTicket != ticket) return@launch
        confirmed = next
        answer = next
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (_: ApiError) {
      }
    }
  }

  fun choose(
    status: String?,
    title: String,
    failureText: String,
    onNotice: (String, CatalogNotice) -> Unit,
  ) {
    val current = answer ?: return
    panelOpen = false
    if (current.enabled && current.explicit && current.status == status) return
    val choiceTicket = ++ticket
    answer = TitleStatusDto(enabled = current.enabled, status = status, explicit = status != null)
    pendingSaves++
    openerScope.launch {
      var failed = false
      try {
        val next = saveGate.withLock { api.setTitleStatus(type, id, status, title) }
        if (!active) return@launch
        confirmed = next
        if (choiceTicket == ticket) answer = next
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (_: ApiError) {
        failed = true
        if (active && choiceTicket == ticket) answer = confirmed
        // A load this choice superseded may have held a newer answer than [confirmed]: read again.
        reloadWanted = true
      } finally {
        pendingSaves--
        if (failed && active && choiceTicket == ticket) onNotice(failureText, CatalogNotice.Failure)
        if (pendingSaves == 0 && reloadWanted) {
          reloadWanted = false
          reload()
        }
      }
    }
  }
}

@Composable
internal fun rememberCatalogTitleStatus(
  api: TitleStatusApi,
  type: String,
  id: String,
  enabled: Boolean,
  /** Changes when a watched mark lands in the same detail: a derived status follows it. */
  marked: Int = 0,
): CatalogTitleStatusState {
  val scope = rememberCoroutineScope()
  val state = remember(api, type, id, enabled) {
    CatalogTitleStatusState(api, type, id, enabled, scope)
  }
  DisposableEffect(state) {
    state.active = true
    onDispose { state.active = false }
  }
  LaunchedEffect(state, marked) { state.reload() }
  return state
}

internal fun titleStatusAction(
  state: CatalogTitleStatusState,
  action: String,
  watching: String,
  planned: String,
  finished: String,
  dropped: String,
  fromWatching: String,
): DetailAction? {
  val answer = state.answer ?: return null
  if (!state.enabled || !answer.enabled) return null
  val base = when (answer.status) {
    "watching" -> watching
    "planned" -> planned
    "finished" -> finished
    "dropped" -> dropped
    else -> action
  }
  val label = if (answer.status != null && !answer.explicit) "$base · $fromWatching" else base
  return DetailAction(
    label = label,
    icon = TitleStatusIcon,
    onClick = { state.panelOpen = true },
    tag = TagCatalogTitleStatus,
    modifier = Modifier.focusRequester(state.opener),
    // A television has no pointer to hover the button with, so the name under the icon says the
    // status itself; "Status" stays only while there is none.
    short = if (answer.status != null) base else "",
  )
}

@Composable
internal fun titleStatusAction(state: CatalogTitleStatusState): DetailAction? {
  if (!state.enabled || state.answer?.enabled != true) return null
  return titleStatusAction(
    state = state,
    action = stringResource(R.string.title_status_action),
    watching = stringResource(R.string.title_status_watching),
    planned = stringResource(R.string.title_status_planned),
    finished = stringResource(R.string.title_status_finished),
    dropped = stringResource(R.string.title_status_dropped),
    fromWatching = stringResource(R.string.title_status_from_watching),
  )
}

@Composable
internal fun TitleStatusPanelHost(
  state: CatalogTitleStatusState,
  title: String,
  onNotice: (String, CatalogNotice) -> Unit,
) {
  if (!state.panelOpen) return

  val firstFocus = remember { FocusRequester() }
  val failureText = stringResource(R.string.title_status_failed)
  val options = listOf(
    "watching" to stringResource(R.string.title_status_watching),
    "planned" to stringResource(R.string.title_status_planned),
    "finished" to stringResource(R.string.title_status_finished),
    "dropped" to stringResource(R.string.title_status_dropped),
    null to stringResource(R.string.title_status_none),
  )

  DisposableEffect(state.opener) {
    onDispose {
      state.openerScope.launch {
        awaitFrame()
        runCatching { state.opener.requestFocus() }
      }
    }
  }

  SidePanel(
    title = stringResource(R.string.title_status_menu),
    onClose = { state.panelOpen = false },
    modifier = Modifier.testTag(TagTitleStatusPanel),
    initialFocus = firstFocus,
  ) {
    val shown = state.answer
    val explicit = shown?.takeIf { it.explicit }?.status
    options.forEachIndexed { index, (value, label) ->
      PanelOption(
        text = label,
        selected = explicit == value,
        checked = explicit == value,
        onClick = { state.choose(value, title, failureText, onNotice) },
        modifier = Modifier
          .testTag(titleStatusOptionTag(value ?: "none"))
          .then(if (index == 0) Modifier.focusRequester(firstFocus) else Modifier),
      )
    }
    if (shown?.status == "dropped") {
      Text(
        stringResource(R.string.title_status_dropped_hint),
        color = Tokens.Muted,
        fontSize = 11.sp,
        lineHeight = 15.sp,
        modifier = Modifier.padding(horizontal = 4.dp, vertical = 4.dp).testTag(TagTitleStatusHint),
      )
    }
  }
}
