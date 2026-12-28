package cz.stremiooffline.tv.ui.catalog

import cz.stremiooffline.tv.ui.components.WhenServerReturns
import androidx.compose.ui.focus.onFocusChanged
import cz.stremiooffline.tv.ui.genreLabeler
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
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
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.tv.material3.Text
import cz.stremiooffline.tv.R
import cz.stremiooffline.tv.data.CatalogDto
import cz.stremiooffline.tv.data.MetaDto
import cz.stremiooffline.tv.data.SearchScope
import cz.stremiooffline.tv.data.TvApi
import cz.stremiooffline.tv.ui.components.AppendError
import cz.stremiooffline.tv.ui.components.FocusButton
import cz.stremiooffline.tv.ui.components.FocusButtonKind
import cz.stremiooffline.tv.ui.components.ShimmerCards
import cz.stremiooffline.tv.ui.components.leftToNeighbour
import cz.stremiooffline.tv.ui.theme.Tokens

const val TagCatalogSearchChip = "catalog_chip_search"
const val TagCatalogChip = "catalog_chip_catalog"
const val TagCatalogGenreChip = "catalog_chip_genre"
const val TagCatalogRetry = "catalog_retry"
const val TagCatalogPanel = "catalog_panel"

fun catalogOptionTag(index: Int): String = "catalog_option_$index"
fun catalogHeaderTag(addonKey: String): String = "catalog_header_$addonKey"
fun genreOptionTag(index: Int): String = "genre_option_$index"
const val TagGenreAll = "genre_option_all"

/** Everything the detail needs to open one catalogue title.
 *  [episode] is set when Home opens a remembered episode, so the detail focuses it. */
data class CatalogDetailArgs(
  val meta: MetaDto,
  val addonName: String,
  val type: String,
  val episode: cz.stremiooffline.tv.catalog.ResumeEpisode? = null,
  /** The catalogue the meta came from, so a catalogue resume card can be drawn on Home. */
  val addonKey: String? = null,
  /** Every stored key this title stands for when it was opened from a Continue watching card. */
  val forgetKeys: List<String> = emptyList(),
  /** Opened from Continue watching: Play is pressed as soon as the sources allow. */
  val autoPlay: Boolean = false,
  /** A related card to restore after returning to this detail. */
  val focusRelatedId: String? = null,
  /** A cast card to restore after returning to this detail. */
  val focusPersonKey: String? = null,
  /** An addon-row card to restore after returning to this detail. */
  val focusRowKey: String? = null,
  /** Opened from a Jellyfin/Emby title: that server's copy leads Play. */
  val preferRemote: Boolean = false,
  /** The exact media-server version this catalogue detail was opened from. */
  val preferredRemote: RemoteItemRef? = null,
  /** The viewer's own library copy this catalogue detail was opened from. */
  val preferredLocalPath: String? = null,
  /** The source a Continue watching card says wrote its position, when the card knows it. */
  val preferredStableKey: String? = null,
  val backend: TitleBackend = CatalogueBackend,
)

data class RemoteItemRef(val libraryId: String, val itemId: String, val mediaSourceId: String? = null)

private enum class CatalogPanel { Catalogs, Genres }

/** The section's Search chip: the library toolbar draws the same composable so both pages match. */
@Composable
internal fun CatalogSearchChip(onClick: () -> Unit, modifier: Modifier = Modifier) {
  FocusButton(
    text = stringResource(R.string.tv_nav_search),
    onClick = onClick,
    modifier = modifier,
  )
}

@Composable
fun CatalogScreen(
  api: TvApi,
  onOpenDetail: (CatalogDetailArgs) -> Unit,
  /** Opens Search with the catalogue the chip shows, or every addon for My list. */
  onOpenSearch: (SearchScope) -> Unit,
  imageUrl: (String?) -> String?,
  modifier: Modifier = Modifier,
  restoreToken: Int = 0,
  /** A catalogue chosen from Home's Show all card. */
  openCatalog: CatalogRef? = null,
  onOpenCatalogConsumed: () -> Unit = {},
) {
  val viewModel = viewModel<CatalogViewModel>(factory = CatalogViewModel.factory(api))
  LaunchedEffect(Unit) { viewModel.start() }
  val state = viewModel.state

  val searchFocus = remember { FocusRequester() }
  val catalogFocus = remember { FocusRequester() }
  val genreFocus = remember { FocusRequester() }
  val genreLabel = genreLabeler()
  val gridFocus = remember { FocusRequester() }
  val openedFocus = remember { FocusRequester() }
  var openedKey by rememberSaveable { mutableStateOf<String?>(null) }

  LaunchedEffect(openCatalog) {
    val target = openCatalog ?: return@LaunchedEffect
    openedKey = null
    viewModel.open(target)
    onOpenCatalogConsumed()
  }

  var panel by remember { mutableStateOf<CatalogPanel?>(null) }
  var panelOpener by remember { mutableStateOf<FocusRequester?>(null) }
  var firstFocusDone by remember { mutableStateOf(false) }

  // Back to the chip that opened the panel, on the frame the panel and its focus trap are gone.
  fun closePanel() {
    panel = null
  }
  LaunchedEffect(panel) {
    if (panel == null) runCatching { panelOpener?.requestFocus() }
  }

  // The first control takes focus on entry; a return from detail or the player goes to the opened card.
  LaunchedEffect(state.loading, state.catalogs.size) {
    if (!firstFocusDone && !state.loading) {
      firstFocusDone = true
      runCatching { (if (state.catalogs.isEmpty()) searchFocus else catalogFocus).requestFocus() }
    }
  }
  LaunchedEffect(restoreToken) {
    if (restoreToken == 0) return@LaunchedEffect
    val items = viewModel.state.items
    val key = openedKey
    val present = key != null && items.any { posterKey(it) == key }
    if (!present && items.isNotEmpty()) runCatching { gridFocus.requestFocus() }
  }

  // Try again goes as soon as it is pressed; the remote waits on the chip meanwhile.
  var retryHeld by remember { mutableStateOf(false) }
  fun tryAgain() {
    if (retryHeld) runCatching { (if (state.catalogs.isEmpty()) searchFocus else catalogFocus).requestFocus() }
    viewModel.retry()
  }
  WhenServerReturns(
    api = api,
    key = "${state.catalogIndex}|${state.genre}",
    away = state.error && state.away,
    read = !state.loading && !state.error,
  ) { tryAgain() }

  Box(modifier.fillMaxSize()) {
    Column(
      modifier = Modifier.fillMaxSize().padding(start = Tokens.SafeX, top = Tokens.SafeY, end = Tokens.SafeX),
      verticalArrangement = Arrangement.spacedBy(9.dp),
    ) {
      Text(
        stringResource(R.string.nav_catalog).uppercase(),
        color = Tokens.Accent,
        fontSize = 10.sp,
        fontWeight = FontWeight.Bold,
        letterSpacing = 1.8.sp,
      )
      Text(
        stringResource(R.string.catalog_title),
        color = Tokens.Text,
        fontSize = 26.sp,
        fontWeight = FontWeight.ExtraBold,
        letterSpacing = (-0.8).sp,
      )
      Row(horizontalArrangement = Arrangement.spacedBy(9.dp), verticalAlignment = Alignment.CenterVertically) {
        val current = state.current
        val searchScope = if (current == null) SearchScope() else SearchScope(current.addonKey, current.type, current.id)
        CatalogSearchChip(
          onClick = { onOpenSearch(searchScope) },
          modifier = Modifier.focusRequester(searchFocus).testTag(TagCatalogSearchChip),
        )
        // The chip names the catalogue the grid shows, and opens the picker.
        FocusButton(
          text = if (current != null) catalogText(current) else stringResource(R.string.nav_catalog),
          onClick = { panelOpener = catalogFocus; panel = CatalogPanel.Catalogs },
          // The shell's LEFT exit jumps straight to the rail, which would skip the search chip
          // beside it; walk to the neighbour instead so the whole row stays reachable.
          modifier = Modifier
            .focusRequester(catalogFocus)
            .testTag(TagCatalogChip)
            .leftToNeighbour(searchFocus),
        )
        if (state.genres.isNotEmpty()) {
          FocusButton(
            text = if (state.genre.isEmpty()) stringResource(R.string.catalog_all_genres) else genreLabel(state.genre),
            onClick = { panelOpener = genreFocus; panel = CatalogPanel.Genres },
            modifier = Modifier
              .focusRequester(genreFocus)
              .testTag(TagCatalogGenreChip)
              .leftToNeighbour(catalogFocus),
          )
        }
      }

      Box(Modifier.weight(1f).fillMaxWidth()) {
        when {
          state.loading -> ShimmerCards()
          state.error -> CatalogError(onRetry = { tryAgain() }, onHeld = { retryHeld = it })
          else -> PosterGrid(
            items = state.items,
            imageUrl = imageUrl,
            onOpen = { item ->
              openedKey = posterKey(item)
              onOpenDetail(
                CatalogDetailArgs(
                  item,
                  state.current?.addonName.orEmpty(),
                  item.type ?: state.current?.type ?: "movie",
                  addonKey = state.current?.addonKey,
                ),
              )
            },
            onNearEnd = { viewModel.loadMore() },
            gridFocus = gridFocus,
            restoreKey = openedKey,
            restoreFocus = openedFocus,
            restoreToken = restoreToken,
            modifier = Modifier.fillMaxSize(),
          )
        }
        if (state.appendFailed) AppendError(onRetry = { viewModel.loadMore() }, modifier = Modifier.align(Alignment.BottomCenter))
      }
    }

    when (panel) {
      CatalogPanel.Catalogs -> {
        val entry = remember { FocusRequester() }
        val focusIndex = state.catalogIndex.coerceIn(0, (state.catalogs.size - 1).coerceAtLeast(0))
        SidePanel(
          title = stringResource(R.string.nav_catalog),
          onClose = { closePanel() },
          modifier = Modifier.testTag(TagCatalogPanel),
          initialFocus = entry,
        ) {
          state.catalogs.withIndex().groupBy { it.value.addonKey }.forEach { (addonKey, catalogs) ->
            ScopeGroupHeader(
              name = catalogs.first().value.addonName,
              note = null,
              modifier = Modifier.testTag(catalogHeaderTag(addonKey)),
            )
            catalogs.forEach { (index, catalog) ->
              PanelOption(
                text = catalogOptionText(catalog),
                selected = index == state.catalogIndex,
                onClick = { openedKey = null; viewModel.select(index); closePanel() },
                modifier = Modifier
                  .padding(start = ScopeIndent)
                  .testTag(catalogOptionTag(index))
                  .then(if (index == focusIndex) Modifier.focusRequester(entry) else Modifier),
              )
            }
          }
        }
      }

      CatalogPanel.Genres -> {
        val entry = remember { FocusRequester() }
        val focusIndex = state.genres.indexOf(state.genre)
        SidePanel(
          title = stringResource(R.string.catalog_genre),
          onClose = { closePanel() },
          modifier = Modifier.testTag(TagCatalogPanel),
          initialFocus = entry,
        ) {
          if (state.current?.needsGenre != true) {
            PanelOption(
              text = stringResource(R.string.catalog_all_genres),
              selected = state.genre.isEmpty(),
              onClick = { viewModel.setGenre(""); closePanel() },
              modifier = Modifier
                .testTag(TagGenreAll)
                .then(if (focusIndex < 0) Modifier.focusRequester(entry) else Modifier),
            )
          }
          state.genres.forEachIndexed { index, genre ->
            PanelOption(
              text = genreLabel(genre),
              selected = genre == state.genre,
              onClick = { viewModel.setGenre(genre); closePanel() },
              modifier = Modifier
                .testTag(genreOptionTag(index))
                .then(if (index == focusIndex) Modifier.focusRequester(entry) else Modifier),
            )
          }
        }
      }

      null -> Unit
    }
  }
}

@Composable
private fun CatalogError(onRetry: () -> Unit, onHeld: (Boolean) -> Unit) {
  Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
    Column(verticalArrangement = Arrangement.spacedBy(11.dp), horizontalAlignment = Alignment.CenterHorizontally) {
      Text(stringResource(R.string.detail_row_failed), color = Tokens.Muted, fontSize = 12.sp)
      FocusButton(
        text = stringResource(R.string.tv_try_again),
        onClick = onRetry,
        kind = FocusButtonKind.Primary,
        modifier = Modifier.testTag(TagCatalogRetry).onFocusChanged { onHeld(it.isFocused) },
      )
    }
  }
}

/** The web's catalogue label with its type, so Cinemeta's twin "Popular" lists tell films from series. */
@Composable
internal fun catalogText(catalog: CatalogDto): String = when (catalog.type) {
  "movie" -> "${catalog.label} (${stringResource(R.string.catalog_type_movie)})"
  "series" -> "${catalog.label} (${stringResource(R.string.catalog_type_series)})"
  else -> catalog.label
}

/** The catalogue's own name and type, without the addon heading above it. */
@Composable
internal fun catalogOptionText(catalog: CatalogDto): String {
  val name = catalog.name ?: catalog.id
  return when (catalog.type) {
    "movie" -> "$name (${stringResource(R.string.catalog_type_movie)})"
    "series" -> "$name (${stringResource(R.string.catalog_type_series)})"
    else -> name
  }
}
