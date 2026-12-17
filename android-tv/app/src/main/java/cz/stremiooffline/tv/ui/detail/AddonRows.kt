package cz.stremiooffline.tv.ui.detail

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.foundation.layout.size
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.path
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.Text
import cz.stremiooffline.tv.R
import cz.stremiooffline.tv.data.MetaDto
import cz.stremiooffline.tv.data.RelatedTitleDto
import cz.stremiooffline.tv.data.TitleExtrasDto
import cz.stremiooffline.tv.data.TitleRowDto
import cz.stremiooffline.tv.data.TvApi
import cz.stremiooffline.tv.ui.components.CardRowInset
import cz.stremiooffline.tv.ui.components.TvSpinner
import cz.stremiooffline.tv.ui.theme.Tokens
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.android.awaitFrame

internal val LocalAddonRowOpener =
  compositionLocalOf<((TitleRowDto, String) -> Unit)?> { null }
internal val LocalAddonRowRestoreKey = compositionLocalOf<String?> { null }
/** Opens a title from an addon row so that Back focuses that card again; null falls back to
 *  the related row's opener, which restores nothing in these rows. */
internal val LocalAddonRowTitleOpener =
  compositionLocalOf<((RelatedTitleDto, String) -> Unit)?> { null }

internal const val TagAddonRows = "addon_rows"

internal fun addonRowTag(index: Int) = "addon_row_$index"
/** Short enough that the show-all card at the end of the row is a few presses away on a remote. */
internal const val AddonRowPreview = 10

internal fun addonRowShowAllTag(index: Int) = "addon_row_show_all_$index"
internal fun addonRowShowAllIconTag(index: Int) = "addon_row_show_all_icon_$index"
private fun addonRowKey(index: Int) = "addon-row:$index"
private fun addonRowShowAllKey(index: Int) = "${addonRowKey(index)}:show-all"
private fun addonRowCardKey(index: Int, title: RelatedTitleDto) =
  "${addonRowKey(index)}:title:${title.type}:${title.id}"

internal enum class AddonRowLoad { Idle, Loading, Ready, Failed }

internal class AddonRowEntry(
  val index: Int,
  val row: TitleRowDto,
) {
  val focus = FocusRequester()
  val scroll = LazyListState()
  private val requesters = mutableMapOf<String, FocusRequester>()
  // Inline items keep the same short preview whenever a grid sits behind the end card.
  var items by mutableStateOf(if (row.more != null) row.items.take(AddonRowPreview) else row.items)
  var shape by mutableStateOf(row.shape)
  var load by mutableStateOf(
    when {
      row.items.isNotEmpty() -> AddonRowLoad.Ready
      row.more != null -> AddonRowLoad.Idle
      else -> AddonRowLoad.Ready
    },
  )

  val eligible: Boolean
    get() = when (load) {
      AddonRowLoad.Idle, AddonRowLoad.Loading -> items.isNotEmpty() || row.more != null
      AddonRowLoad.Ready -> items.isNotEmpty()
      AddonRowLoad.Failed -> false
    }

  fun requester(key: String): FocusRequester {
    if (key == addonRowCardKey(index, items.first())) return focus
    return requesters.getOrPut(key) { FocusRequester() }
  }
}

class AddonRowsState {
  internal var rows by mutableStateOf<List<AddonRowEntry>>(emptyList())
    private set

  internal var api: TvApi? = null
  private var sourceType: String? = null
  private var sourceId: String? = null
  private var rawRows: List<TitleRowDto> = emptyList()
  private var generation = 0
  /** The row the D-pad asked for while its first page was still loading: it takes focus once ready. */
  internal var pendingFocus by mutableStateOf<Int?>(null)

  fun reset() {
    generation++
    pendingFocus = null
    sourceType = null
    sourceId = null
    rawRows = emptyList()
    rows = emptyList()
  }

  internal fun bind(type: String, id: String, rows: List<TitleRowDto>) {
    if (sourceType == type && sourceId == id && rawRows == rows) return
    generation++
    sourceType = type
    sourceId = id
    rawRows = rows
    this.rows = rows
      .filter { it.kind in addonRowKinds }
      .take(3)
      .mapIndexed { index, row -> AddonRowEntry(index, row) }
  }

  internal fun sync(rowDtos: List<TitleRowDto>) {
    if (rawRows == rowDtos) return
    bind(sourceType.orEmpty(), sourceId.orEmpty(), rowDtos)
  }

  /**
   * [follow] lets a row still loading take focus once it arrives. Only callers inside the extras
   * rows pass it: a key press there cancels the wish, which the detail's own rows above cannot do,
   * so a Down from them on a loading row only starts it, and the next Down enters it.
   */
  fun focusFirst(follow: Boolean = false): Boolean = focusAt(firstIndex(), follow)

  internal fun onAboveFocused() {
    request(firstIndex())
  }

  internal fun onRowFocused(index: Int) {
    request(nextIndex(index))
  }

  internal fun nextIndex(index: Int): Int? =
    (index + 1 until rows.size).firstOrNull { rows[it].eligible }

  internal fun previousIndex(index: Int): Int? =
    (index - 1 downTo 0).firstOrNull { rows[it].eligible }

  internal fun focusAt(index: Int?, follow: Boolean = true): Boolean {
    val entry = index?.let(rows::getOrNull) ?: return false
    return when (entry.load) {
      AddonRowLoad.Idle -> {
        entry.load = AddonRowLoad.Loading
        if (follow) pendingFocus = entry.index
        true
      }
      AddonRowLoad.Loading -> {
        if (follow) pendingFocus = entry.index
        true
      }
      AddonRowLoad.Failed -> false
      AddonRowLoad.Ready -> runCatching {
        entry.requester(addonRowCardKey(entry.index, entry.items.first())).requestFocus()
      }.isSuccess
    }
  }

  internal fun request(index: Int?) {
    val entry = index?.let(rows::getOrNull) ?: return
    if (entry.load == AddonRowLoad.Idle) entry.load = AddonRowLoad.Loading
  }

  internal suspend fun load(index: Int) {
    val entry = rows.getOrNull(index) ?: return
    if (entry.load != AddonRowLoad.Loading) return
    val more = entry.row.more
    val client = api
    if (more == null || client == null) {
      entry.load = AddonRowLoad.Failed
      return
    }
    val currentGeneration = generation
    try {
      val answer = client.catalogPage(more.addon, more.type, more.catalog, more.extra, 0)
      if (currentGeneration != generation || rows.getOrNull(index) !== entry) return
      entry.items = answer
        .map { it.toAddonRelatedTitle(more.type) }
        .filterNot { it.type == sourceType && it.id == sourceId }
        .take(AddonRowPreview)
      entry.shape = entry.row.shape ?: sharedPosterShape(answer)
      entry.load = AddonRowLoad.Ready
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (_: Exception) {
      if (currentGeneration == generation && rows.getOrNull(index) === entry) {
        entry.load = AddonRowLoad.Failed
      }
    }
  }

  internal fun restoreTarget(key: String): Pair<Int, Int?>? {
    if (!key.startsWith("addon-row:")) return null
    val index = key.removePrefix("addon-row:").substringBefore(":").toIntOrNull() ?: return null
    val entry = rows.getOrNull(index) ?: return null
    // A row that loads on demand has no cards yet after Back: name the row alone, so the caller
    // asks for its page and looks for the card again once it is there.
    if (entry.load == AddonRowLoad.Idle || entry.load == AddonRowLoad.Loading) return index to null
    if (key == addonRowShowAllKey(index)) return index to entry.items.size
    val marker = ":title:"
    val value = key.substringAfter(marker, missingDelimiterValue = "")
    val parts = value.split(':', limit = 2)
    if (parts.size != 2) return null
    val itemIndex = entry.items.indexOfFirst { it.type == parts[0] && it.id == parts[1] }
    return if (itemIndex >= 0) index to itemIndex else null
  }

  private fun firstIndex(): Int? = rows.indices.firstOrNull { rows[it].eligible }
}

internal val addonRowKinds = setOf("studio", "cast", "collection")

@Composable
internal fun AddonRows(
  state: TitleExtrasState,
  imageUrl: (String?) -> String?,
  onRelated: (RelatedTitleDto) -> Unit,
  onUpFromFirst: () -> Unit,
  relatedShown: Boolean,
) {
  val rows = state.addonRows
  SideEffect { rows.sync(state.extras?.rows.orEmpty()) }
  val restoreKey = LocalAddonRowRestoreKey.current
  var restoredKey by remember { mutableStateOf<String?>(null) }
  val restoreVersion = rows.rows.joinToString("|") { "${it.load}:${it.items.size}" }

  LaunchedEffect(restoreKey, restoreVersion) {
    if (restoreKey == null) {
      restoredKey = null
      return@LaunchedEffect
    }
    if (restoredKey == restoreKey) return@LaunchedEffect
    val (index, itemIndex) = rows.restoreTarget(restoreKey) ?: return@LaunchedEffect
    val entry = rows.rows[index]
    if (entry.load == AddonRowLoad.Idle) {
      rows.request(index)
      return@LaunchedEffect
    }
    if (entry.load != AddonRowLoad.Ready || itemIndex == null) return@LaunchedEffect
    entry.scroll.scrollToItem(itemIndex)
    awaitFrame()
    restoredKey = restoreKey
    runCatching { entry.requester(restoreKey).requestFocus() }
  }

  Column(
    modifier = Modifier.testTag(TagAddonRows),
    verticalArrangement = Arrangement.spacedBy(8.dp),
  ) {
    rows.rows.forEach { entry ->
      key(entry.index) {
        if (entry.load == AddonRowLoad.Loading) {
          LaunchedEffect(entry) { rows.load(entry.index) }
        }
        AddonRow(
          state = state,
          entry = entry,
          imageUrl = imageUrl,
          onRelated = onRelated,
          relatedShown = relatedShown,
          onUpFromFirst = onUpFromFirst,
        )
      }
    }
  }
}

@Composable
private fun AddonRow(
  state: TitleExtrasState,
  entry: AddonRowEntry,
  imageUrl: (String?) -> String?,
  onRelated: (RelatedTitleDto) -> Unit,
  relatedShown: Boolean,
  onUpFromFirst: () -> Unit,
) {
  if (entry.load == AddonRowLoad.Failed || (entry.load == AddonRowLoad.Ready && entry.items.isEmpty())) return
  val heading = addonRowHeading(entry.row) ?: return
  val showAll = stringResource(R.string.detail_row_show_all)
  val opener = LocalAddonRowOpener.current
  val rows = state.addonRows

  Text(
    heading,
    color = Tokens.Text,
    fontSize = 14.sp,
    fontWeight = FontWeight.Bold,
  )
  if (entry.load != AddonRowLoad.Ready) {
    Box(
      modifier = Modifier.fillMaxWidth().height(if (entry.shape == "landscape") 96.dp else 110.dp),
      contentAlignment = Alignment.Center,
    ) {
      if (entry.load == AddonRowLoad.Loading) TvSpinner()
    }
    return
  }

  LaunchedEffect(entry, rows.pendingFocus) {
    if (rows.pendingFocus != entry.index || entry.items.isEmpty()) return@LaunchedEffect
    awaitFrame()
    rows.pendingFocus = null
    runCatching { entry.requester(addonRowCardKey(entry.index, entry.items.first())).requestFocus() }
  }
  val titleOpener = LocalAddonRowTitleOpener.current

  LazyRow(
    state = entry.scroll,
    contentPadding = PaddingValues(horizontal = CardRowInset, vertical = 18.dp),
    horizontalArrangement = Arrangement.spacedBy(20.dp),
    modifier = Modifier
      .fillMaxWidth()
      .testTag(addonRowTag(entry.index))
      .onFocusChanged { if (it.hasFocus) rows.onRowFocused(entry.index) }
      .onPreviewKeyEvent { event ->
        if (event.type != KeyEventType.KeyDown) return@onPreviewKeyEvent false
        when (event.key) {
          Key.DirectionDown -> rows.nextIndex(entry.index)?.let { next ->
            rows.focusAt(next)
            true
          } ?: false
          Key.DirectionUp -> {
            val previous = rows.previousIndex(entry.index)
            if (previous == null) {
              if (relatedShown) {
                runCatching { state.relatedFocus.requestFocus() }.isSuccess
              } else {
                onUpFromFirst()
                true
              }
            } else {
              rows.focusAt(previous)
              true
            }
          }
          else -> false
        }
      },
  ) {
    itemsIndexed(
      entry.items,
      key = { index, title -> "${title.type}:${title.id}:$index" },
    ) { index, title ->
      val focusKey = addonRowCardKey(entry.index, title)
      RelatedCard(
        title = title,
        imageUrl = imageUrl(title.poster),
        onClick = { titleOpener?.invoke(title, focusKey) ?: onRelated(title) },
        modifier = Modifier.focusRequester(entry.requester(focusKey)),
        shape = entry.shape,
      )
    }
    if (entry.row.more != null && opener != null) {
      val focusKey = addonRowShowAllKey(entry.index)
      item(key = "show-all") {
        RelatedCard(
          title = RelatedTitleDto(name = showAll),
          imageUrl = null,
          onClick = { opener(entry.row, focusKey) },
          modifier = Modifier.focusRequester(entry.requester(focusKey)),
          shape = entry.shape,
          label = showAll,
          tag = addonRowShowAllTag(entry.index),
          face = {
            androidx.tv.material3.Icon(
              ShowAllIcon,
              contentDescription = null,
              tint = Tokens.Text,
              modifier = Modifier.align(Alignment.Center).size(40.dp).testTag(addonRowShowAllIconTag(entry.index)),
            )
          },
        )
      }
    }
  }
}

internal fun MetaDto.toAddonRelatedTitle(fallbackType: String) = RelatedTitleDto(
  type = type ?: fallbackType,
  id = id,
  name = name,
  year = releaseInfo ?: yearText,
  poster = poster,
)

internal fun sharedPosterShape(metas: List<MetaDto>): String? {
  val first = metas.firstOrNull()?.posterShape
  if (first != "landscape" && first != "square") return null
  return first.takeIf { shape -> metas.all { it.posterShape == shape } }
}

internal fun TitleExtrasDto.addonRows(): List<TitleRowDto> =
  rows.filter { it.kind in addonRowKinds }.take(3)

internal val ShowAllIcon: ImageVector = ImageVector.Builder(
  name = "ShowAll",
  defaultWidth = 24.dp,
  defaultHeight = 24.dp,
  viewportWidth = 24f,
  viewportHeight = 24f,
).apply {
  path(
    stroke = SolidColor(Color.White),
    strokeLineWidth = 2f,
    strokeLineCap = StrokeCap.Round,
    strokeLineJoin = StrokeJoin.Round,
  ) {
    moveTo(5f, 12f)
    lineTo(19f, 12f)
    moveTo(13f, 6f)
    lineTo(19f, 12f)
    lineTo(13f, 18f)
  }
}.build()
