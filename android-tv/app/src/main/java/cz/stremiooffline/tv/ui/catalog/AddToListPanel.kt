package cz.stremiooffline.tv.ui.catalog

import androidx.compose.foundation.focusable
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
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.Text
import cz.stremiooffline.tv.R
import cz.stremiooffline.tv.data.ApiError
import cz.stremiooffline.tv.data.ListItemView
import cz.stremiooffline.tv.data.ListSummary
import cz.stremiooffline.tv.data.TvApi
import cz.stremiooffline.tv.ui.components.outlineIcon
import cz.stremiooffline.tv.ui.theme.Tokens
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.android.awaitFrame
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch

const val TagCatalogAddToList = "catalog_add_to_list"
const val TagAddToListPanel = "add_to_list_panel"
const val TagAddToListCreateOnWeb = "add_to_list_create_on_web"
const val TagAddToListError = "add_to_list_error"

fun addToListOptionTag(id: String): String = "add_to_list_option_$id"

private val AddToListIcon = outlineIcon("AddToList") {
  moveTo(5f, 7f)
  lineTo(17f, 7f)
  moveTo(5f, 12f)
  lineTo(14f, 12f)
  moveTo(5f, 17f)
  lineTo(11f, 17f)
  moveTo(18f, 12f)
  lineTo(18f, 20f)
  moveTo(14f, 16f)
  lineTo(22f, 16f)
}

internal class CatalogAddToListState(
  internal val openerScope: CoroutineScope,
  internal val enabled: Boolean,
) {
  var panelOpen by mutableStateOf(false)
  var lists by mutableStateOf<List<ListSummary>>(emptyList())
  var checked by mutableStateOf<Set<String>>(emptySet())
  var loading by mutableStateOf(false)
  var busy by mutableStateOf<Set<String>>(emptySet())
  var error by mutableStateOf<ApiError?>(null)
  val opener = FocusRequester()
}

@Composable
internal fun rememberCatalogAddToList(
  api: TvApi,
  type: String,
  id: String,
  enabled: Boolean,
): CatalogAddToListState {
  val scope = rememberCoroutineScope()
  val state = remember(api, type, id, enabled) { CatalogAddToListState(scope, enabled) }
  LaunchedEffect(state, enabled) {
    state.panelOpen = false
    state.lists = emptyList()
    state.checked = emptySet()
    state.busy = emptySet()
    state.error = null
  }
  return state
}

internal fun addToListAction(state: CatalogAddToListState, label: String): DetailAction? =
  if (!state.enabled) null else DetailAction(
    label = label,
    icon = AddToListIcon,
    onClick = { state.panelOpen = true },
    tag = TagCatalogAddToList,
    modifier = Modifier.focusRequester(state.opener),
  )

@Composable
internal fun AddToListPanelHost(
  state: CatalogAddToListState,
  api: TvApi,
  type: String,
  titleId: String,
  title: String,
  year: String?,
  poster: String?,
  onNotice: (String, CatalogNotice) -> Unit,
) {
  if (!state.panelOpen) return

  val scope = rememberCoroutineScope()
  val firstFocus = remember { FocusRequester() }
  val genericText = stringResource(R.string.tv_err_generic)
  val noticeText = { error: ApiError -> error.serverMessage ?: genericText }

  DisposableEffect(state.opener) {
    onDispose {
      state.openerScope.launch {
        awaitFrame()
        runCatching { state.opener.requestFocus() }
      }
    }
  }

  LaunchedEffect(Unit) {
    state.loading = true
    state.lists = emptyList()
    state.checked = emptySet()
    state.busy = emptySet()
    state.error = null
    try {
      coroutineScope {
        val listsJob = async { api.lists() }
        val containingJob = async { api.listsContaining(type, titleId) }
        val own = listsJob.await().lists.filter { it.own && (it.editable ?: (it.source == null)) }
        state.lists = own
        state.checked = containingJob.await().toSet().intersect(own.map { it.id }.toSet())
      }
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (error: ApiError) {
      state.error = error
    } finally {
      state.loading = false
    }
  }

  LaunchedEffect(state.loading, state.lists) {
    if (state.loading || state.lists.isEmpty()) return@LaunchedEffect
    awaitFrame()
    runCatching { firstFocus.requestFocus() }
  }

  fun toggle(list: ListSummary) {
    if (list.id in state.busy) return
    val add = list.id !in state.checked
    state.checked = if (add) state.checked + list.id else state.checked - list.id
    state.busy = state.busy + list.id
    state.error = null
    scope.launch {
      try {
        if (add) {
          api.addToList(
            list.id,
            ListItemView(type = type, id = titleId, name = title, year = year, poster = poster),
          )
        } else {
          api.removeFromList(list.id, type, titleId)
        }
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (error: ApiError) {
        state.checked = if (add) state.checked - list.id else state.checked + list.id
        state.error = error
        onNotice(noticeText(error), CatalogNotice.Failure)
      } finally {
        state.busy = state.busy - list.id
      }
    }
  }

  SidePanel(
    title = stringResource(R.string.lists_add_to_title, title),
    onClose = { state.panelOpen = false },
    modifier = Modifier.testTag(TagAddToListPanel),
    initialFocus = firstFocus.takeIf { state.lists.isNotEmpty() },
  ) {
    when {
      state.loading -> Box(Modifier.fillMaxSize().focusRequester(firstFocus).focusable())
      state.lists.isEmpty() -> Text(
        stringResource(R.string.tv_lists_create_on_web),
        color = Tokens.Muted,
        fontSize = 12.sp,
        lineHeight = 17.sp,
        modifier = Modifier.padding(horizontal = 4.dp).testTag(TagAddToListCreateOnWeb),
      )
      else -> state.lists.forEachIndexed { index, list ->
        PanelOption(
          text = list.name,
          selected = list.id in state.checked,
          checked = list.id in state.checked,
          onClick = { toggle(list) },
          modifier = Modifier
            .testTag(addToListOptionTag(list.id))
            .then(if (index == 0) Modifier.focusRequester(firstFocus) else Modifier),
        )
      }
    }
    state.error?.let { error ->
      Text(
        noticeText(error),
        color = Tokens.Red,
        fontSize = 11.sp,
        lineHeight = 15.sp,
        fontWeight = FontWeight.Medium,
        modifier = Modifier.padding(horizontal = 4.dp, vertical = 4.dp).testTag(TagAddToListError),
      )
    }
  }
}
