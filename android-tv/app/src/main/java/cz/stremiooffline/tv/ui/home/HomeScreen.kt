package cz.stremiooffline.tv.ui.home

import cz.stremiooffline.tv.ui.LocalChildAccount
import cz.stremiooffline.tv.ui.genreLabeler
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.animation.Crossfade
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.focusable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.wrapContentHeight
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.tv.material3.Border
import androidx.tv.material3.ClickableSurfaceDefaults
import androidx.tv.material3.Glow
import androidx.tv.material3.Surface
import androidx.tv.material3.Text
import coil3.compose.AsyncImage
import cz.stremiooffline.tv.R
import cz.stremiooffline.tv.data.ApiFailure
import cz.stremiooffline.tv.data.HomeCard
import cz.stremiooffline.tv.data.MetaDto
import cz.stremiooffline.tv.data.TvApi
import cz.stremiooffline.tv.data.displayTitle
import cz.stremiooffline.tv.data.episodeCodeText
import cz.stremiooffline.tv.data.drawnWide
import cz.stremiooffline.tv.data.progressFraction
import cz.stremiooffline.tv.data.wideImage
import cz.stremiooffline.tv.data.yearText
import cz.stremiooffline.tv.ui.components.CardRowInset
import cz.stremiooffline.tv.ui.components.PosterCardWidth
import cz.stremiooffline.tv.ui.components.ShowAllCard
import cz.stremiooffline.tv.ui.components.WideCardWidth
import cz.stremiooffline.tv.ui.components.PosterCard
import cz.stremiooffline.tv.ui.components.ShimmerCard
import cz.stremiooffline.tv.ui.components.ShimmerCards
import cz.stremiooffline.tv.ui.components.ShimmerLine
import cz.stremiooffline.tv.ui.components.WideCard
import cz.stremiooffline.tv.ui.settings.feedTypeOf
import cz.stremiooffline.tv.ui.settings.typeTag
import cz.stremiooffline.tv.ui.sessionImageLoader
import cz.stremiooffline.tv.ui.theme.Tokens
import kotlin.math.roundToInt
import kotlinx.coroutines.delay

const val TagBackdropTitle = "home_backdrop_title"
const val TagBackdropHero = "home_backdrop_hero"
const val TagHeroMetaLoading = "home_hero_meta_loading"

/** How long focus has to rest on a card before the hero asks the catalogue about it. */
const val HERO_META_DEBOUNCE_MS = 300L

/** How many rows past the focused one a catalogue row is revealed. */
private const val ROW_PREFETCH = 3

fun homeCardTag(key: String): String = "card:$key"

fun homeRowTag(rowId: String): String = "row:$rowId"

fun homeRetryTag(rowId: String): String = "home_retry:$rowId"

fun homeShowAllTag(rowId: String): String = "home_show_all:$rowId"

private fun homeShowAllKey(rowId: String): String = "home:show-all:$rowId"

private val BackdropHeight = 300.dp
private val RowsTop = 270.dp
private val RowGap = 14.dp
private val HeroColumnFraction = 0.62f
private val HeroMetaLineHeight = 18.dp
private val HeroDescriptionHeight = 52.dp
private const val HeroCopyFadeMs = 200
private const val PlaceholderCards = 5

/**
 * The rail's Home: rows in the server's order, a backdrop that follows focus and lazy addon
 * carousels.
 */
@Composable
fun HomeScreen(
  api: TvApi,
  onAction: (HomeAction) -> Unit,
  onHint: (String) -> Unit,
  modifier: Modifier = Modifier,
  refreshToken: Int = 0,
  catalogue: Boolean = true,
  /** Bumped when a detail or the player closes, so focus returns to the opened card. */
  restoreToken: Int = 0,
) {
  val viewModel = viewModel<HomeViewModel>(factory = HomeViewModel.factory(api, catalogue))
  LaunchedEffect(Unit) { viewModel.start() }
  LaunchedEffect(refreshToken) { if (refreshToken > 0) viewModel.refresh() }
  val state = viewModel.state
  val imageUrl = remember(api) { { path: String? -> path?.let(api::url) } }

  // A catalogue row that came back before the addon answered is asked again, three times.
  state.rows.forEach { slot ->
    val content = slot.content
    if (slot.catalog && content is RowContent.Cards && content.partial && slot.attempts < PARTIAL_RETRIES) {
      key(slot.id, slot.answerSeq) {
        LaunchedEffect(slot.answerSeq) {
          delay(PARTIAL_RETRY_MS)
          viewModel.autoRetry(slot.id)
        }
      }
    }
  }

  Box(modifier.fillMaxSize()) {
    when {
      state.failed -> HomeErrorPanel(
        unavailable = state.failure == ApiFailure.Forbidden || state.failure == ApiFailure.NotFound,
        onRetry = viewModel::refresh,
      )
      state.loading && state.rows.isEmpty() -> HomeLoading()
      else -> HomeBody(
        state = state,
        hero = viewModel.hero,
        imageUrl = imageUrl,
        onAction = onAction,
        onReveal = viewModel::reveal,
        onRetry = viewModel::retry,
        onHeroMeta = viewModel::heroMeta,
        restoreToken = restoreToken,
        catalogue = catalogue,
      )
    }
  }
}
@Composable
private fun HomeLoading() {
  Column(
    modifier = Modifier.fillMaxSize().padding(start = Tokens.SafeX, top = RowsTop),
    verticalArrangement = Arrangement.spacedBy(RowGap),
  ) {
    repeat(3) { ShimmerCards() }
  }
}

@Composable
private fun HomeErrorPanel(unavailable: Boolean, onRetry: () -> Unit) {
  val requester = remember { FocusRequester() }
  LaunchedEffect(Unit) { runCatching { requester.requestFocus() } }
  Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
    Column(verticalArrangement = Arrangement.spacedBy(11.dp), horizontalAlignment = Alignment.CenterHorizontally) {
      Text(
        stringResource(if (unavailable) R.string.tv_home_unavailable else R.string.tv_home_load_error),
        color = Tokens.Muted,
        fontSize = 12.sp,
      )
      ErrorRetry(onRetry, requester)
    }
  }
}

@Composable
private fun HomeEmptyPanel() {
  Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
    Column(verticalArrangement = Arrangement.spacedBy(7.dp), horizontalAlignment = Alignment.CenterHorizontally) {
      Text(stringResource(R.string.home_empty_title), color = Tokens.Text, fontSize = 20.sp, fontWeight = FontWeight.ExtraBold)
      val text = if (LocalChildAccount.current) R.string.home_child_empty_text else R.string.home_empty_text
      Text(stringResource(text), color = Tokens.Muted, fontSize = 12.sp)
    }
  }
}

@Composable
private fun ErrorRetry(onRetry: () -> Unit, requester: FocusRequester) {
  Surface(
    onClick = onRetry,
    modifier = Modifier.focusRequester(requester),
    shape = ClickableSurfaceDefaults.shape(shape = RoundedCornerShape(10.dp)),
    colors = ClickableSurfaceDefaults.colors(
      containerColor = Tokens.Panel2,
      contentColor = Tokens.Text,
      focusedContainerColor = Tokens.Accent,
      focusedContentColor = Color.White,
    ),
  ) {
    Text(stringResource(R.string.home_retry), fontSize = 12.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(horizontal = 14.dp, vertical = 8.dp))
  }
}

@Composable
private fun HomeBody(
  state: HomeState,
  hero: HeroMeta?,
  imageUrl: (String?) -> String?,
  onAction: (HomeAction) -> Unit,
  onReveal: (String) -> Unit,
  onRetry: (String) -> Unit,
  onHeroMeta: (String, String) -> Unit,
  restoreToken: Int,
  catalogue: Boolean,
) {
  val slots = state.rows.filter(::drawnContent)
  val allEmpty = state.rows.isNotEmpty() &&
    state.rows.all { slot ->
      if (slot.id == "because") {
        !drawnContent(slot)
      } else {
        (slot.content as? RowContent.Cards)?.let { it.items.isEmpty() && !it.partial } == true
      }
    }

  if (allEmpty) {
    HomeEmptyPanel()
    return
  }

  var focusedRowId by remember { mutableStateOf<String?>(null) }
  var focusedCardIndex by remember { mutableIntStateOf(0) }
  var focusedCardKey by remember { mutableStateOf<String?>(null) }
  var settledCard by remember { mutableStateOf<HomeCard?>(null) }
  val cardMemory = remember { mutableStateMapOf<String, Int>() }
  var openedCard by remember { mutableStateOf<Pair<String, String>?>(null) }
  // Keyed by the card's own key, not the index, so a reindexed row keeps the right targets.
  val requesters = remember { mutableMapOf<Pair<String, String>, FocusRequester>() }
  val rowHeights = remember { mutableStateMapOf<String, Int>() }
  val gapPx = with(LocalDensity.current) { RowGap.toPx() }

  val rowIds = slots.map { it.id }
  val focusedIndex = rowIds.indexOf(focusedRowId).takeIf { it >= 0 } ?: 0
  val focusedSlot = slots.getOrNull(focusedIndex)
  val focusedItems = (focusedSlot?.content as? RowContent.Cards)?.items.orEmpty()
  val child = LocalChildAccount.current
  // A refresh can move the focused card along its row, and a card that keeps its focus reports
  // nothing, so its key says where it stands now.
  val standingIndex = if (focusedCardKey != null && focusedCardKey == focusedRowId?.let(::homeShowAllKey)) {
    focusedItems.size
  } else {
    focusedItems.indexOfFirst { it.key == focusedCardKey }.takeIf { it >= 0 }
      ?: focusedCardIndex.coerceIn(0, maxOf(0, focusedItems.lastIndex))
  }
  val focusedCard = focusedItems.getOrNull(standingIndex.coerceAtMost(focusedItems.lastIndex))

  LaunchedEffect(focusedCard?.key) {
    val card = focusedCard ?: return@LaunchedEffect
    if (settledCard == null) {
      settledCard = card
      return@LaunchedEffect
    }
    delay(HERO_META_DEBOUNCE_MS)
    settledCard = card
  }

  // The hero asks the catalogue about the card focus comes to rest on: the wait restarts on every
  // change, so a card crossed on the way to another one is never asked for.
  val heroRef = focusedCard?.heroMetaRef()
  LaunchedEffect(heroRef, focusedCard?.key) {
    val ref = focusedCard?.heroMetaRef() ?: return@LaunchedEffect
    delay(HERO_META_DEBOUNCE_MS)
    onHeroMeta(ref.first, ref.second)
  }
  val heroKey = heroRef?.let { (type, id) -> "$type:$id" }
  val heroMeta = hero?.takeIf { it.key == heroKey }?.meta
  // A title to describe, whose answer has not settled yet: the debounce has not fired, or the
  // ask is still out there.
  val heroLoading = heroRef != null && (hero?.key != heroKey || hero?.loading == true)

  fun focusCard(index: Int, cardIndex: Int, showAll: Boolean = false): Boolean {
    val rowId = rowIds.getOrNull(index) ?: return false
    val content = slots.getOrNull(index)?.content as? RowContent.Cards
    val items = content?.items
    val count = if (items != null) items.size else 1
    val target = cardIndex.coerceIn(0, maxOf(0, count - 1))
    val wantsShowAll = showAll || (
      content != null && content.items.isNotEmpty() && cardIndex >= content.items.size &&
        showAllTarget(rowId, content.hasMore, child, catalogue) != null
    )
    val key = if (wantsShowAll) homeShowAllKey(rowId) else items?.getOrNull(target)?.key ?: "index:$target"
    val fallback = items?.firstOrNull()?.key ?: "index:0"
    val requester = requesters[rowId to key] ?: requesters[rowId to fallback] ?: return false
    return runCatching { requester.requestFocus() }.isSuccess
  }

  fun revealNear(rowIndex: Int) {
    for (index in 0..rowIndex + ROW_PREFETCH) {
      val slot = slots.getOrNull(index) ?: continue
      if (slot.catalog && slot.content == RowContent.Placeholder) onReveal(slot.id)
    }
  }

  // Captured during composition: a row whose focused card disappears moves focus itself while
  // the change is applied, so the intent has to be read before that happens.
  val restoreRowId = focusedRowId
  val restoreCardKey = focusedCardKey
  val restoreMemory = focusedRowId?.let { cardMemory[it] } ?: focusedCardIndex

  // The first focus, and the restore after a refresh: the remembered card, else the nearest one
  // in the row, else the first row.
  LaunchedEffect(rowIds, state.dataVersion) {
    val index = rowIds.indexOf(restoreRowId).takeIf { it >= 0 } ?: 0
    val rowId = rowIds.getOrNull(index) ?: return@LaunchedEffect
    val content = slots.getOrNull(index)?.content as? RowContent.Cards
    val items = content?.items.orEmpty()
    // The card's key wins; a card that is gone leaves the neighbouring slot in the same row.
    val byKey = restoreCardKey?.let { key ->
      if (key == homeShowAllKey(rowId)) {
        if (items.isNotEmpty() && showAllTarget(rowId, content?.hasMore == true, child, catalogue) != null) {
          items.size
        } else null
      } else items.indexOfFirst { it.key == key }.takeIf { it >= 0 }
    }
    if (byKey != null) cardMemory[rowId] = byKey
    val showAll = byKey != null && byKey == items.size && items.isNotEmpty()
    focusCard(index, byKey ?: restoreMemory.coerceIn(0, maxOf(0, items.lastIndex)), showAll)
    revealNear(index)
  }

  // A closing detail hands focus to the first card still in view, the one peeking left of the
  // opened card, and that card would then be the remembered one.
  LaunchedEffect(restoreToken) {
    val (rowId, key) = openedCard?.takeIf { restoreToken > 0 } ?: return@LaunchedEffect
    openedCard = null
    val index = rowIds.indexOf(rowId).takeIf { it >= 0 } ?: return@LaunchedEffect
    val items = (slots[index].content as? RowContent.Cards)?.items.orEmpty()
    items.indexOfFirst { it.key == key }.takeIf { it >= 0 }?.let { focusCard(index, it) }
  }

  val offset by animateFloatAsState(
    targetValue = rowIds.take(focusedIndex).sumOf { (rowHeights[it] ?: 0).toDouble() }.toFloat() + focusedIndex * gapPx,
    animationSpec = tween(280),
    label = "homeRows",
  )

  Box(Modifier.fillMaxSize()) {
    val backdropCard = settledCard
    if (focusedCard != null && backdropCard != null) {
      Backdrop(
        row = focusedSlot,
        card = focusedCard,
        // The card as the row holds it now: a reload can bring the same key with new art.
        imageCard = focusedItems.firstOrNull { it.key == backdropCard.key } ?: backdropCard,
        meta = heroMeta,
        loading = heroLoading,
        imageUrl = imageUrl,
      )
    }

    Box(
      Modifier
        .fillMaxSize()
        .padding(top = RowsTop)
        .clipToBounds()
        .onPreviewKeyEvent { event ->
          if (event.type != KeyEventType.KeyDown) return@onPreviewKeyEvent false
          when (event.key) {
            Key.DirectionDown -> {
              focusedIndex < rowIds.lastIndex &&
                focusCard(focusedIndex + 1, cardMemory[rowIds[focusedIndex + 1]] ?: 0)
            }
            Key.DirectionUp -> {
              focusedIndex > 0 &&
                focusCard(focusedIndex - 1, cardMemory[rowIds[focusedIndex - 1]] ?: 0)
            }
            else -> false
          }
        },
    ) {
      // `unbounded` so the rows keep their natural height: the clip above them is only a viewport,
      // and a bounded Column would squeeze the later rows to nothing.
      Column(
        Modifier
          .offset { IntOffset(0, -offset.roundToInt()) }
          .wrapContentHeight(Alignment.Top, unbounded = true),
        verticalArrangement = Arrangement.spacedBy(RowGap),
      ) {
        slots.forEachIndexed { index, slot ->
          HomeRowView(
            slot = slot,
            isFocusedRow = index == focusedIndex,
            focusedCardIndex = if (index == focusedIndex) standingIndex else 0,
            dim = index < focusedIndex,
            imageUrl = imageUrl,
            requesters = requesters,
            catalogue = catalogue,
            onCardFocus = { cardIndex, cardKey ->
              focusedRowId = slot.id
              focusedCardIndex = cardIndex
              focusedCardKey = cardKey ?: (slot.content as? RowContent.Cards)?.items?.getOrNull(cardIndex)?.key
              cardMemory[slot.id] = cardIndex
              revealNear(index)
            },
            // Only Continue watching follows the play-at-once choice; a starred remote title elsewhere opens.
            onCardClick = { card ->
              openedCard = slot.id to card.key
              onAction(actionFor(card, slot.id == "resume" && ResumeOpenSetting.lastKnown))
            },
            onShowAll = { target -> onAction(target.toAction()) },
            onRetry = { onRetry(slot.id) },
            onSize = { rowHeights[slot.id] = it },
            onStartOver = { cardMemory.remove(slot.id) },
          )
        }
      }
    }
  }
}

@Composable
private fun Backdrop(
  row: HomeRowSlot?,
  card: HomeCard,
  imageCard: HomeCard,
  meta: MetaDto?,
  loading: Boolean,
  imageUrl: (String?) -> String?,
) {
  Box(Modifier.fillMaxWidth().height(BackdropHeight).clipToBounds()) {
    Crossfade(
      targetState = imageUrl(imageCard.wideImage),
      animationSpec = tween(350),
      label = "homeBackdrop",
    ) { art ->
      Box(Modifier.fillMaxSize().background(Brush.verticalGradient(listOf(Tokens.Panel2, Tokens.Bg)))) {
        if (art != null) {
          AsyncImage(
            model = art,
            contentDescription = null,
            imageLoader = sessionImageLoader(),
            contentScale = ContentScale.Crop,
            modifier = Modifier.fillMaxSize(),
          )
        }
      }
    }
    Box(
      Modifier
        .fillMaxSize()
        .background(
          Brush.horizontalGradient(
            0f to Tokens.Bg,
            0.55f to Tokens.Bg.copy(alpha = 0.85f),
            0.8f to Tokens.Bg.copy(alpha = 0.25f),
            1f to Color.Transparent,
          ),
        ),
    )
    Box(
      Modifier
        .fillMaxSize()
        .background(Brush.verticalGradient(listOf(Color.Transparent, Tokens.Bg.copy(alpha = 0.7f), Tokens.Bg))),
    )

    Column(
      modifier = Modifier
        .fillMaxWidth(HeroColumnFraction)
        .testTag(TagBackdropHero)
        .padding(start = 32.dp, top = 48.dp),
      verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
      if (row != null) {
        Text(
          rowTitle(row).uppercase(),
          color = Tokens.Accent,
          fontSize = 9.sp,
          fontWeight = FontWeight.Bold,
          letterSpacing = 1.6.sp,
        )
      }
      val titleSize = heroTitleSize(card.displayTitle)
      Text(
        card.displayTitle,
        color = Tokens.Text,
        fontSize = titleSize,
        lineHeight = (titleSize.value + 2).sp,
        fontWeight = FontWeight.ExtraBold,
        letterSpacing = (-1).sp,
        maxLines = 2,
        overflow = TextOverflow.Ellipsis,
        modifier = Modifier.testTag(TagBackdropTitle),
      )
      if (loading) HeroMetaPlaceholder() else HeroCopy(line = heroMetaLine(card, meta, genreLabeler(), LocalConfiguration.current.locales[0]), description = heroDescription(card, meta))
      card.progressFraction?.let { fraction ->
        val percent = (fraction * 100).roundToInt()
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(9.dp)) {
          Box(Modifier.width(140.dp).height(3.dp).clip(RoundedCornerShape(999.dp)).background(Tokens.Line)) {
            Box(Modifier.fillMaxWidth(fraction).height(3.dp).background(Tokens.Accent))
          }
          Text(stringResource(R.string.tv_detail_watched, percent.toString()), color = Tokens.Muted, fontSize = 10.sp)
        }
      }
    }
  }
}

/** The title's size steps: a longer name gets a smaller face rather than a third line. */
private fun heroTitleSize(title: String): TextUnit = when {
  title.length <= 28 -> 34.sp
  title.length <= 44 -> 30.sp
  else -> 26.sp
}

/** The hero's line and description, drawn inside a fixed frame so the arriving text never
 *  moves what is under it, and faded in rather than popped. */
@Composable
private fun HeroCopy(line: String, description: String?) {
  Crossfade(
    targetState = line to description,
    animationSpec = tween(HeroCopyFadeMs),
    label = "homeHeroCopy",
  ) { (targetLine, targetDescription) ->
    Column {
      Box(Modifier.height(HeroMetaLineHeight)) {
        if (targetLine.isNotEmpty()) {
          Text(
            targetLine,
            color = Tokens.Muted,
            fontSize = 11.5.sp,
            fontWeight = FontWeight.Medium,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
          )
        }
      }
      Box(Modifier.height(HeroDescriptionHeight)) {
        if (targetDescription != null) {
          Text(
            targetDescription,
            color = Tokens.Muted,
            fontSize = 12.sp,
            lineHeight = 16.sp,
            maxLines = 3,
            overflow = TextOverflow.Ellipsis,
          )
        }
      }
    }
  }
}

/** The hero's line and description while the catalogue is still answering: two fixed boxes of
 *  the same height the text will take, so nothing under the hero moves when it arrives. */
@Composable
private fun HeroMetaPlaceholder() {
  Column(Modifier.testTag(TagHeroMetaLoading)) {
    Box(Modifier.height(HeroMetaLineHeight)) {
      ShimmerLine(width = 260.dp, height = 11.dp)
    }
    Box(Modifier.height(HeroDescriptionHeight)) {
      Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        ShimmerLine(width = 520.dp, height = 11.dp)
        ShimmerLine(width = 380.dp, height = 11.dp)
      }
    }
  }
}

@Composable
private fun rowTitle(slot: HomeRowSlot): String {
  if (slot.id == "because") {
    val source = (slot.content as? RowContent.Cards)?.rowTitle?.takeIf { it.isNotBlank() }
    return if (source == null) {
      stringResource(R.string.home_because_row)
    } else {
      stringResource(R.string.home_because, source)
    }
  }
  val builtin = builtinRowTitle(slot.id)
  if (builtin != null) return stringResource(builtin)
  val title = slot.title.orEmpty()
  // A feed's twin catalogues ("Cinemeta · Popular" as a film and as a series) share a name, so
  // the row carries its catalogue type the way the picker does.
  val type = feedTypeOf(slot.id) ?: return title
  return "$title (${typeTag(type)})"
}

/** Whether the card at [index] is wholly in view while the row stands at its start. */
private fun fitsFromStart(rowId: String, items: List<HomeCard>, index: Int, room: Dp): Boolean {
  var end = CardRowInset + RowGap * index
  for (card in items.take(index + 1)) end += if (card.drawnWide(rowId)) WideCardWidth else PosterCardWidth
  return end <= room
}

@Composable
private fun HomeRowView(
  slot: HomeRowSlot,
  isFocusedRow: Boolean,
  focusedCardIndex: Int,
  dim: Boolean,
  imageUrl: (String?) -> String?,
  requesters: MutableMap<Pair<String, String>, FocusRequester>,
  catalogue: Boolean,
  onCardFocus: (Int, String?) -> Unit,
  onCardClick: (HomeCard) -> Unit,
  onShowAll: (HomeShowAllTarget) -> Unit,
  onRetry: () -> Unit,
  onSize: (Int) -> Unit,
  onStartOver: () -> Unit,
) {
  val child = LocalChildAccount.current
  val showAll = (slot.content as? RowContent.Cards)
    ?.takeIf { it.items.isNotEmpty() }
    ?.let { showAllTarget(slot.id, it.hasMore, child, catalogue) }

  Column(
    modifier = Modifier
      .fillMaxWidth()
      .padding(start = Tokens.SafeX, end = Tokens.SafeX)
      .alpha(if (dim) 0.55f else 1f)
      .onSizeChanged { onSize(it.height) },
  ) {
    Text(
      rowTitle(slot),
      color = Tokens.Text,
      fontSize = 15.sp,
      fontWeight = FontWeight.Bold,
      letterSpacing = (-0.2).sp,
      modifier = Modifier.padding(start = CardRowInset),
    )
    Spacer(Modifier.height(9.dp))
    when (val content = slot.content) {
      RowContent.Placeholder, RowContent.Loading -> PlaceholderRow(slot.id, requesters, onCardFocus)
      RowContent.Error -> {
        // The retry button is the row's only focusable, so DOWN/UP can land on it.
        val requester = remember(slot.id) { FocusRequester() }
        requesters[slot.id to "index:0"] = requester
        RowNote(stringResource(R.string.home_row_failed), homeRetryTag(slot.id), requester, onRetry) { onCardFocus(0, null) }
      }
      is RowContent.Cards -> {
        if (content.partial) {
          val requester = remember(slot.id) { FocusRequester() }
          requesters[slot.id to "index:0"] = requester
          RowNote(stringResource(R.string.home_partial), homeRetryTag(slot.id), requester, onRetry) { onCardFocus(0, null) }
          Spacer(Modifier.height(6.dp))
        }
        val listState = remember(slot.id) { LazyListState() }
        // The list holds on to the card it stood at, which hides one put in front of it. Another
        // first card means the row was arranged anew, and its start is what there is to see.
        val firstKey = content.items.firstOrNull()?.key
        val drawnFirst = remember(slot.id) { arrayOf(firstKey) }
        val density = LocalDensity.current
        val startOver = drawnFirst[0] != firstKey && (
          !isFocusedRow || fitsFromStart(
            slot.id, content.items, focusedCardIndex,
            Snapshot.withoutReadObservation { with(density) { listState.layoutInfo.viewportSize.width.toDp() } },
          )
        )
        SideEffect {
          if (startOver) {
            listState.requestScrollToItem(0)
            if (!isFocusedRow) onStartOver()
          }
          drawnFirst[0] = firstKey
        }
        LaunchedEffect(isFocusedRow, focusedCardIndex) {
          if (isFocusedRow && !startOver) listState.animateScrollToItem(focusedCardIndex.coerceAtLeast(0))
        }
        LazyRow(
          state = listState,
          contentPadding = PaddingValues(horizontal = CardRowInset),
          horizontalArrangement = Arrangement.spacedBy(RowGap),
          modifier = Modifier.testTag(homeRowTag(slot.id)),
        ) {
          itemsIndexed(content.items, key = { _, card -> card.key }) { index, card ->
            val requester = remember(slot.id, index) { FocusRequester() }
            requesters[slot.id to card.key] = requester
            HomeCardView(
              card = card,
              rowId = slot.id,
              imageUrl = imageUrl,
              modifier = Modifier
                .focusRequester(requester)
                .onFocusChanged { if (it.isFocused) onCardFocus(index, card.key) },
              cardTag = homeCardTag(card.key),
              onClick = { onCardClick(card) },
            )
          }
          if (showAll != null) {
            val key = homeShowAllKey(slot.id)
            item(key = key) {
              val requester = remember(slot.id) { FocusRequester() }
              requesters[slot.id to key] = requester
              ShowAllCard(
                wide = content.items.first().drawnWide(slot.id),
                onClick = { onShowAll(showAll) },
                modifier = Modifier
                  .focusRequester(requester)
                  .onFocusChanged { if (it.isFocused) onCardFocus(content.items.size, key) },
                tag = homeShowAllTag(slot.id),
              )
            }
          }
        }
      }
    }
  }
}

@Composable
private fun PlaceholderRow(
  rowId: String,
  requesters: MutableMap<Pair<String, String>, FocusRequester>,
  onCardFocus: (Int, String?) -> Unit,
) {
  Row(
    modifier = Modifier.padding(start = CardRowInset),
    horizontalArrangement = Arrangement.spacedBy(RowGap),
  ) {
    repeat(PlaceholderCards) { index ->
      val requester = remember(rowId, index) { FocusRequester() }
      requesters[rowId to "index:$index"] = requester
      ShimmerCard(
        modifier = Modifier
          .testTag("$rowId:$index")
          .focusRequester(requester)
          // Observes the card's own focus target, so it has to sit before `focusable()`.
          .onFocusChanged { if (it.isFocused) onCardFocus(index, null) }
          .focusable(),
      )
    }
  }
}

@Composable
private fun RowNote(text: String, retryTag: String, requester: FocusRequester, onRetry: () -> Unit, onFocus: () -> Unit) {
  Row(
    modifier = Modifier.padding(start = CardRowInset),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(11.dp),
  ) {
    Text(text, color = Tokens.Muted, fontSize = 11.sp)
    Surface(
      onClick = onRetry,
      modifier = Modifier
        .testTag(retryTag)
        .focusRequester(requester)
        .onFocusChanged { if (it.isFocused) onFocus() },
      shape = ClickableSurfaceDefaults.shape(shape = RoundedCornerShape(8.dp)),
      colors = ClickableSurfaceDefaults.colors(
        containerColor = Tokens.Panel2,
        contentColor = Tokens.Text,
        focusedContainerColor = Tokens.Accent,
        focusedContentColor = Color.White,
      ),
    ) {
      Text(stringResource(R.string.home_retry), fontSize = 11.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp))
    }
  }
}

@Composable
private fun HomeCardView(
  card: HomeCard,
  rowId: String,
  imageUrl: (String?) -> String?,
  modifier: Modifier,
  cardTag: String,
  onClick: () -> Unit,
) {
  val label = cardLabel(card)?.let { stringResource(it) }
  val caption = captionOf(card, label)
  val title = card.displayTitle
  if (card.drawnWide(rowId)) {
    WideCard(
      label = title,
      imageUrl = imageUrl(card.wide),
      fallbackImageUrl = imageUrl(card.poster),
      progress = card.progressFraction,
      completed = false,
      onClick = onClick,
      modifier = modifier,
      cardTag = cardTag,
      caption = caption,
    )
  } else {
    PosterCard(
      name = title,
      imageUrl = imageUrl(card.poster),
      fallbackImageUrl = imageUrl(card.wide),
      progress = card.progressFraction,
      onClick = onClick,
      modifier = modifier,
      caption = caption,
      cardTag = cardTag,
    )
  }
}
