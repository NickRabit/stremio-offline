package cz.stremiooffline.tv.ui.detail

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyGridState
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.itemsIndexed
import androidx.compose.foundation.lazy.grid.rememberLazyGridState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.Text
import cz.stremiooffline.tv.R
import cz.stremiooffline.tv.data.CatalogApi
import cz.stremiooffline.tv.data.MetaDto
import cz.stremiooffline.tv.data.RelatedTitleDto
import cz.stremiooffline.tv.data.TitleRowDto
import cz.stremiooffline.tv.ui.components.CardRowInset
import cz.stremiooffline.tv.ui.components.FocusButton
import cz.stremiooffline.tv.ui.components.TvSpinner
import cz.stremiooffline.tv.ui.components.gridFocusGroup
import cz.stremiooffline.tv.ui.theme.Tokens
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.android.awaitFrame
import kotlinx.coroutines.launch

data class AddonRowArgs(
  val row: TitleRowDto,
  val type: String,
  val id: String,
  val focusKey: String? = null,
)

const val TagAddonRowScreen = "addon_row_screen"
const val TagAddonRowGrid = "addon_row_grid"
const val TagAddonRowRetry = "addon_row_retry"
const val TagAddonRowPageRetry = "addon_row_page_retry"

private enum class AddonRowScreenLoad { Loading, Ready, Failed }

private fun addonKey(title: RelatedTitleDto) = "${title.type}:${title.id}"

@Composable
fun AddonRowScreen(
  api: CatalogApi,
  args: AddonRowArgs,
  imageUrl: (String?) -> String?,
  onOpenTitle: (RelatedTitleDto, String) -> Unit,
  onBack: () -> Unit,
) {
  if (args.row.kind !in addonRowKinds && args.row.kind != "related") return
  val more = args.row.more
  var retry by remember(args) { mutableIntStateOf(0) }
  var phase by remember(args) {
    mutableStateOf(if (more == null) AddonRowScreenLoad.Ready else AddonRowScreenLoad.Loading)
  }
  var items by remember(args) {
    mutableStateOf(
      if (more == null) {
        args.row.items.filterNot { it.type == args.type && it.id == args.id }
      } else {
        emptyList()
      },
    )
  }
  var shape by remember(args) { mutableStateOf(args.row.shape) }
  var nextSkip by remember(args) { mutableIntStateOf(0) }
  var hasMore by remember(args) { mutableStateOf(more != null) }
  var loadingMore by remember(args) { mutableStateOf(false) }
  var moreFailed by remember(args) { mutableStateOf(false) }
  var focusRestored by remember(args) { mutableStateOf(false) }
  val seen = remember(args) { mutableSetOf<String>() }
  val requesters = remember(args) { mutableMapOf<String, FocusRequester>() }
  val grid = rememberLazyGridState()
  val retryFocus = remember(args) { FocusRequester() }
  val pageRetryFocus = remember(args) { FocusRequester() }
  val scope = rememberCoroutineScope()
  val heading = addonRowHeading(args.row)

  fun requester(key: String): FocusRequester = requesters.getOrPut(key) { FocusRequester() }

  fun addPage(answer: List<MetaDto>): List<RelatedTitleDto> {
    val added = mutableListOf<RelatedTitleDto>()
    for (meta in answer) {
      val title = meta.toAddonRelatedTitle(more?.type.orEmpty())
      if (title.type == args.type && title.id == args.id) continue
      if (seen.add(addonKey(title))) added += title
    }
    return added
  }

  fun loadMore() {
    if (more == null || phase != AddonRowScreenLoad.Ready || !hasMore || loadingMore) return
    loadingMore = true
    moreFailed = false
    val skip = nextSkip
    scope.launch {
      try {
        val answer = api.catalogPage(more.addon, more.type, more.catalog, more.extra, skip)
        val added = addPage(answer)
        nextSkip = skip + answer.size
        if (added.isNotEmpty()) items = items + added
        if (answer.isEmpty() || added.isEmpty()) hasMore = false
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (_: Exception) {
        moreFailed = true
        hasMore = false
      } finally {
        loadingMore = false
      }
    }
  }

  BackHandler(onBack = onBack)

  LaunchedEffect(args, retry) {
    val more = args.row.more ?: return@LaunchedEffect
    phase = AddonRowScreenLoad.Loading
    items = emptyList()
    shape = args.row.shape
    nextSkip = 0
    hasMore = true
    loadingMore = false
    moreFailed = false
    seen.clear()
    try {
      val answer = api.catalogPage(more.addon, more.type, more.catalog, more.extra, 0)
      val added = addPage(answer)
      items = added
      shape = args.row.shape ?: sharedPosterShape(answer)
      nextSkip = answer.size
      hasMore = answer.isNotEmpty() && added.isNotEmpty()
      phase = AddonRowScreenLoad.Ready
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (_: Exception) {
      phase = AddonRowScreenLoad.Failed
    }
  }

  LaunchedEffect(phase, items, args.focusKey, hasMore) {
    if (phase == AddonRowScreenLoad.Failed) {
      awaitFrame()
      runCatching { retryFocus.requestFocus() }
      return@LaunchedEffect
    }
    if (phase != AddonRowScreenLoad.Ready || items.isEmpty() || focusRestored) return@LaunchedEffect
    var target = items.indexOfFirst { addonKey(it) == args.focusKey }
    if (args.focusKey != null && target < 0) {
      if (hasMore) {
        loadMore()
        return@LaunchedEffect
      }
      target = 0
    } else if (target < 0) {
      target = 0
    }
    grid.scrollToItem(target)
    awaitFrame()
    focusRestored = runCatching { requester(addonKey(items[target])).requestFocus() }.getOrDefault(false)
  }

  Column(
    modifier = Modifier
      .fillMaxSize()
      .background(Tokens.Bg)
      .testTag(TagAddonRowScreen)
      .padding(start = Tokens.SafeX, top = Tokens.SafeY, end = Tokens.SafeX),
    verticalArrangement = Arrangement.spacedBy(8.dp),
  ) {
    Row(
      modifier = Modifier.fillMaxWidth(),
      horizontalArrangement = Arrangement.spacedBy(18.dp),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      FocusButton(
        text = stringResource(R.string.tv_back),
        onClick = onBack,
      )
      Text(
        heading.orEmpty(),
        color = Tokens.Text,
        fontSize = 22.sp,
        fontWeight = FontWeight.Bold,
      )
    }
    when (phase) {
      AddonRowScreenLoad.Loading -> Box(Modifier.fillMaxWidth().weight(1f), contentAlignment = Alignment.Center) {
        TvSpinner(size = 20.dp, color = Tokens.Accent2)
      }
      AddonRowScreenLoad.Failed -> Box(
        Modifier.fillMaxWidth().weight(1f),
        contentAlignment = Alignment.Center,
      ) {
        Column(
          horizontalAlignment = Alignment.CenterHorizontally,
          verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
          Text(stringResource(R.string.detail_row_failed), color = Tokens.Muted, fontSize = 13.sp)
          FocusButton(
            text = stringResource(R.string.common_retry),
            onClick = { retry++ },
            modifier = Modifier.focusRequester(retryFocus).testTag(TagAddonRowRetry),
          )
        }
      }
      AddonRowScreenLoad.Ready -> {
        if (items.isEmpty()) {
          Box(Modifier.fillMaxWidth().weight(1f), contentAlignment = Alignment.Center) {
            Text(stringResource(R.string.detail_row_empty), color = Tokens.Muted, fontSize = 13.sp)
          }
        } else {
          AddonRowGrid(
            items = items,
            grid = grid,
            shape = shape,
            imageUrl = imageUrl,
            loadingMore = loadingMore,
            moreFailed = moreFailed,
            requester = ::requester,
            pageRetryFocus = pageRetryFocus,
            onOpen = onOpenTitle,
            onNearEnd = ::loadMore,
            onRetryPage = {
              hasMore = true
              loadMore()
            },
            modifier = Modifier.fillMaxWidth().weight(1f),
          )
        }
      }
    }
  }
}

@Composable
private fun AddonRowGrid(
  items: List<RelatedTitleDto>,
  grid: LazyGridState,
  shape: String?,
  imageUrl: (String?) -> String?,
  loadingMore: Boolean,
  moreFailed: Boolean,
  requester: (String) -> FocusRequester,
  pageRetryFocus: FocusRequester,
  onOpen: (RelatedTitleDto, String) -> Unit,
  onNearEnd: () -> Unit,
  onRetryPage: () -> Unit,
  modifier: Modifier = Modifier,
) {
  BoxWithConstraints(modifier) {
    val cardWidth = if (shape == "landscape") 168f else 110f
    val available = maxWidth.value - CardRowInset.value * 2
    val columns = (((available + 18f) / (cardWidth + 18f)).toInt()).coerceAtLeast(1)
    LazyVerticalGrid(
      columns = GridCells.Fixed(columns),
      state = grid,
      modifier = Modifier.fillMaxSize().gridFocusGroup().testTag(TagAddonRowGrid),
      contentPadding = PaddingValues(
        start = CardRowInset,
        top = 10.dp,
        end = CardRowInset,
        bottom = 40.dp,
      ),
      horizontalArrangement = Arrangement.spacedBy(18.dp),
      verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
      itemsIndexed(
        items,
        key = { index, title -> "${addonKey(title)}:$index" },
      ) { index, title ->
        val key = addonKey(title)
        Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
          RelatedCard(
            title = title,
            imageUrl = imageUrl(title.poster),
            onClick = { onOpen(title, key) },
            modifier = Modifier
              .focusRequester(requester(key))
              .onFocusChanged {
                if (it.isFocused && index >= items.lastIndex - 3) onNearEnd()
              },
            shape = shape,
          )
        }
      }
      if (loadingMore) {
        item {
          Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
            TvSpinner(size = 16.dp, color = Tokens.Accent2)
          }
        }
      }
      if (moreFailed) {
        item {
          Column(
            modifier = Modifier.fillMaxWidth(),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(8.dp),
          ) {
            Text(stringResource(R.string.detail_row_failed), color = Tokens.Muted, fontSize = 12.sp)
            FocusButton(
              text = stringResource(R.string.common_retry),
              onClick = onRetryPage,
              modifier = Modifier.focusRequester(pageRetryFocus).testTag(TagAddonRowPageRetry),
            )
          }
        }
      }
    }
  }
}

@Composable
internal fun addonRowHeading(row: TitleRowDto): String? = when (row.kind) {
  "studio" -> stringResource(R.string.detail_row_studio, row.name)
  "cast" -> stringResource(R.string.detail_row_cast, row.name)
  "collection" -> stringResource(R.string.detail_row_collection, row.name)
  "related" -> stringResource(R.string.detail_related)
  else -> null
}
