package cz.stremiooffline.tv.ui.lists

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.focusProperties
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.tv.material3.Text
import cz.stremiooffline.tv.R
import cz.stremiooffline.tv.data.ListItemView
import cz.stremiooffline.tv.data.ListSummary
import cz.stremiooffline.tv.data.MetaDto
import cz.stremiooffline.tv.data.TvApi
import cz.stremiooffline.tv.ui.catalog.CatalogDetailArgs
import cz.stremiooffline.tv.ui.catalog.PosterGrid
import cz.stremiooffline.tv.ui.catalog.posterKey
import cz.stremiooffline.tv.ui.components.CardRowInset
import cz.stremiooffline.tv.ui.components.FocusButton
import cz.stremiooffline.tv.ui.components.LoadError
import cz.stremiooffline.tv.ui.components.LocalOpenCatalogue
import cz.stremiooffline.tv.ui.components.OpenCatalogueButton
import cz.stremiooffline.tv.ui.components.FocusButtonKind
import cz.stremiooffline.tv.ui.components.PosterCard
import cz.stremiooffline.tv.ui.components.ShimmerCards
import cz.stremiooffline.tv.ui.signin.messageRes
import cz.stremiooffline.tv.ui.theme.Tokens
import kotlinx.coroutines.android.awaitFrame
import kotlinx.serialization.json.JsonPrimitive

const val TagListsRetry = "lists_retry"
const val TagListsDetailRetry = "lists_detail_retry"
const val TagListsPin = "lists_pin"

fun listTileTag(id: String): String = "lists_tile_$id"

@Composable
fun ListsRoute(
  api: TvApi,
  onOpenCatalog: (CatalogDetailArgs) -> Unit,
  onHint: (String) -> Unit,
  modifier: Modifier = Modifier,
  restoreToken: Int = 0,
  refreshToken: Int = 0,
) {
  val viewModel = viewModel<ListsViewModel>(factory = ListsViewModel.factory(api))
  LaunchedEffect(Unit) { viewModel.start() }
  LaunchedEffect(refreshToken) { if (refreshToken > 0) viewModel.refresh() }

  val state = viewModel.state
  val pinFocus = remember { FocusRequester() }
  val catalogueFocus = remember { FocusRequester() }
  // A linked list is filled where it comes from, and a shared one by its owner.
  val offersCatalogue = LocalOpenCatalogue.current != null && state.items.isEmpty() &&
    state.opened?.let { it.own && it.source == null } == true
  val gridFocus = remember { FocusRequester() }
  val firstPosterFocus = remember { FocusRequester() }
  val openedItemFocus = remember { FocusRequester() }
  val tileFocuses = remember { mutableMapOf<String, FocusRequester>() }
  var lastOpenedId by rememberSaveable { mutableStateOf<String?>(null) }
  var openedItemKey by rememberSaveable { mutableStateOf<String?>(null) }

  val failure = state.notice
  val failureText = failure?.failure?.let { stringResource(it.messageRes()) }
  LaunchedEffect(failure) {
    if (failure != null) {
      onHint(failure.serverMessage ?: failureText.orEmpty())
      viewModel.consumeNotice()
    }
  }

  BackHandler(enabled = state.opened != null) {
    viewModel.closeList()
  }

  LaunchedEffect(state.loading, state.opened, state.lists) {
    if (state.loading || state.opened != null) return@LaunchedEffect
    awaitFrame()
    val wanted = lastOpenedId?.takeIf { id -> state.lists.any { it.id == id } }
      ?: state.lists.firstOrNull()?.id
    runCatching { wanted?.let { tileFocuses[it]?.requestFocus() } }
  }

  LaunchedEffect(state.opened?.id, state.detailLoading) {
    if (state.opened == null || state.detailLoading || state.detailFailed) return@LaunchedEffect
    awaitFrame()
    runCatching { (if (offersCatalogue) catalogueFocus else pinFocus).requestFocus() }
  }

  LaunchedEffect(restoreToken) {
    if (restoreToken == 0 || state.opened == null || state.items.isEmpty()) return@LaunchedEffect
    val key = openedItemKey
    val present = key != null && state.items.any { posterKey(it.toMeta()) == key }
    if (present) return@LaunchedEffect
    awaitFrame()
    runCatching { firstPosterFocus.requestFocus() }
  }

  val opened = state.opened
  if (opened == null) {
    ListsOverview(
      state = state,
      modifier = modifier,
      tileFocuses = tileFocuses,
      onRetry = viewModel::retry,
      onOpen = { list ->
        lastOpenedId = list.id
        openedItemKey = null
        viewModel.openList(list)
      },
      imageUrl = { path -> path?.let(api::url) },
    )
  } else {
    ListDetail(
      state = state,
      modifier = modifier,
      pinFocus = pinFocus,
      catalogueFocus = catalogueFocus.takeIf { offersCatalogue },
      gridFocus = gridFocus,
      firstPosterFocus = firstPosterFocus,
      restoreKey = openedItemKey,
      restoreFocus = openedItemFocus,
      restoreToken = restoreToken,
      imageUrl = { path -> path?.let(api::url) },
      onPin = viewModel::togglePin,
      onRetry = viewModel::retryDetail,
      onNearEnd = viewModel::loadMore,
      onOpen = { item ->
        openedItemKey = posterKey(item.toMeta())
        onOpenCatalog(
          CatalogDetailArgs(
            meta = item.toMeta(),
            addonName = "",
            type = item.type,
          ),
        )
      },
    )
  }
}

@Composable
private fun ListsOverview(
  state: ListsState,
  tileFocuses: MutableMap<String, FocusRequester>,
  onRetry: () -> Unit,
  onOpen: (ListSummary) -> Unit,
  imageUrl: (String?) -> String?,
  modifier: Modifier = Modifier,
) {
  val own = state.lists.filter { it.own }
  val shared = state.lists.filterNot { it.own }

  Column(
    modifier = modifier.fillMaxSize().padding(start = Tokens.SafeX, top = Tokens.SafeY, end = Tokens.SafeX),
    verticalArrangement = Arrangement.spacedBy(9.dp),
  ) {
    Text(
      stringResource(R.string.nav_lists).uppercase(),
      color = Tokens.Accent,
      fontSize = 10.sp,
      fontWeight = FontWeight.Bold,
      letterSpacing = 1.8.sp,
    )
    Text(
      stringResource(R.string.nav_lists),
      color = Tokens.Text,
      fontSize = 26.sp,
      fontWeight = FontWeight.ExtraBold,
      letterSpacing = (-0.8).sp,
    )

    Box(Modifier.weight(1f).fillMaxWidth()) {
      when {
        state.loading -> ShimmerCards()
        !state.available -> Note(R.string.lists_unavailable)
        state.failed -> LoadError(onRetry, TagListsRetry)
        state.lists.isEmpty() -> Note(R.string.lists_empty)
        else -> LazyColumn(
          contentPadding = PaddingValues(top = 8.dp, bottom = 40.dp),
          verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
          if (own.isNotEmpty()) {
            item(key = "own-title") {
              SectionTitle(R.string.lists_own)
            }
            item(key = "own-lists") {
              ListRow(own, tileFocuses, onOpen, imageUrl, shared = false)
            }
          }
          if (shared.isNotEmpty()) {
            item(key = "shared-title") {
              SectionTitle(R.string.lists_shared)
            }
            item(key = "shared-lists") {
              ListRow(shared, tileFocuses, onOpen, imageUrl, shared = true)
            }
          }
        }
      }
    }
  }
}

@Composable
private fun ListRow(
  lists: List<ListSummary>,
  tileFocuses: MutableMap<String, FocusRequester>,
  onOpen: (ListSummary) -> Unit,
  imageUrl: (String?) -> String?,
  shared: Boolean,
) {
  LazyRow(
    contentPadding = PaddingValues(horizontal = CardRowInset),
    horizontalArrangement = Arrangement.spacedBy(18.dp),
  ) {
    items(lists, key = { it.id }) { list ->
      val requester = remember(list.id) { FocusRequester() }
      tileFocuses[list.id] = requester
      PosterCard(
        name = list.name,
        imageUrl = imageUrl(list.posters.firstOrNull()),
        progress = null,
        onClick = { onOpen(list) },
        caption = listCaption(list, shared),
        cardTag = listTileTag(list.id),
        modifier = Modifier.focusRequester(requester),
      )
    }
  }
}

@Composable
private fun listCaption(list: ListSummary, shared: Boolean): String = listOfNotNull(
  pluralStringResource(R.plurals.lists_count, list.count, list.count),
  list.owner.name.takeIf { shared && it.isNotBlank() }?.let {
    stringResource(R.string.lists_shared_by, it)
  },
  list.source?.let { stringResource(R.string.lists_linked) },
  if (list.pinned) stringResource(R.string.lists_pinned) else null,
).joinToString(" · ")

private fun ListItemView.toMeta() = MetaDto(
  id = id,
  type = type,
  name = name,
  poster = poster,
  year = year?.let(::JsonPrimitive),
)

@Composable
private fun ListDetail(
  state: ListsState,
  pinFocus: FocusRequester,
  catalogueFocus: FocusRequester?,
  gridFocus: FocusRequester,
  firstPosterFocus: FocusRequester,
  restoreKey: String?,
  restoreFocus: FocusRequester,
  restoreToken: Int,
  imageUrl: (String?) -> String?,
  onPin: () -> Unit,
  onRetry: () -> Unit,
  onNearEnd: () -> Unit,
  onOpen: (ListItemView) -> Unit,
  modifier: Modifier = Modifier,
) {
  val list = state.opened ?: return
  Column(
    modifier = modifier.fillMaxSize().padding(start = Tokens.SafeX, top = Tokens.SafeY, end = Tokens.SafeX),
    verticalArrangement = Arrangement.spacedBy(9.dp),
  ) {
    // The title gets the whole width and the button sits below it: beside a long name on a
    // narrow phone screen the button squeezed the title to one letter per line.
    Text(
      list.name,
      color = Tokens.Text,
      fontSize = 26.sp,
      fontWeight = FontWeight.ExtraBold,
      letterSpacing = (-0.8).sp,
      maxLines = 2,
      overflow = TextOverflow.Ellipsis,
    )
    Text(
      pluralStringResource(R.plurals.lists_count, list.count, list.count),
      color = Tokens.Muted,
      fontSize = 11.sp,
    )
    list.source?.let {
      Text(
        stringResource(R.string.lists_linked),
        color = Tokens.Accent,
        fontSize = 11.sp,
        fontWeight = FontWeight.Bold,
      )
    }
    FocusButton(
      text = stringResource(if (list.pinned) R.string.lists_unpin else R.string.lists_pin),
      onClick = onPin,
      modifier = Modifier
        .focusRequester(pinFocus)
        .focusProperties {
          // Without the grid nothing holds that requester, and Down would lead nowhere.
          if (state.items.isNotEmpty()) down = firstPosterFocus
        }
        .testTag(TagListsPin),
    )

    Box(Modifier.weight(1f).fillMaxWidth()) {
      when {
        state.detailLoading -> ShimmerCards()
        state.detailFailed -> LoadError(onRetry, TagListsDetailRetry)
        state.items.isEmpty() -> Note(R.string.lists_empty_list) { catalogueFocus?.let { OpenCatalogueButton(it) } }
        else -> PosterGrid(
          items = state.items.map { it.toMeta() },
          imageUrl = imageUrl,
          onOpen = { item ->
            state.items.firstOrNull { it.type == item.type && it.id == item.id }?.let(onOpen)
          },
          onNearEnd = onNearEnd,
          gridFocus = gridFocus,
          firstItemFocus = firstPosterFocus,
          restoreKey = restoreKey,
          restoreFocus = restoreFocus,
          restoreToken = restoreToken,
          modifier = Modifier.fillMaxSize(),
        )
      }
    }
  }
}

@Composable
private fun SectionTitle(text: Int) {
  Text(
    stringResource(text),
    color = Tokens.Text,
    fontSize = 15.sp,
    fontWeight = FontWeight.Bold,
    modifier = Modifier.padding(start = CardRowInset),
  )
}

@Composable
private fun Note(text: Int, action: @Composable () -> Unit = {}) {
  Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
    Column(verticalArrangement = Arrangement.spacedBy(9.dp), horizontalAlignment = Alignment.CenterHorizontally) {
      Text(stringResource(text), color = Tokens.Muted, fontSize = 12.sp)
      action()
    }
  }
}
