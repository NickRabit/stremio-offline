package cz.stremiooffline.tv.ui.search

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.focusGroup
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.path
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.tv.material3.Icon
import androidx.tv.material3.Text
import cz.stremiooffline.tv.R
import cz.stremiooffline.tv.data.GlobalSearchSourceDto
import cz.stremiooffline.tv.data.SearchScope
import cz.stremiooffline.tv.data.SearchableCatalogDto
import cz.stremiooffline.tv.data.TitlePersonDto
import cz.stremiooffline.tv.data.TvApi
import cz.stremiooffline.tv.ui.catalog.CatalogDetailArgs
import cz.stremiooffline.tv.ui.catalog.MicIcon
import cz.stremiooffline.tv.ui.catalog.ResetIcon
import cz.stremiooffline.tv.ui.catalog.PanelOption
import cz.stremiooffline.tv.ui.catalog.RecentSearches
import cz.stremiooffline.tv.ui.catalog.SearchScopePanel
import cz.stremiooffline.tv.ui.catalog.SidePanel
import cz.stremiooffline.tv.ui.catalog.VoiceLauncher
import cz.stremiooffline.tv.ui.catalog.VoiceStatus
import cz.stremiooffline.tv.ui.catalog.VoiceStatusLine
import cz.stremiooffline.tv.ui.catalog.rememberVoiceSearch
import cz.stremiooffline.tv.ui.catalog.scopeLabel
import cz.stremiooffline.tv.ui.catalog.scopeRows
import cz.stremiooffline.tv.ui.catalog.voiceKey
import cz.stremiooffline.tv.ui.catalog.voiceSearchAvailable
import cz.stremiooffline.tv.ui.components.FocusButton
import cz.stremiooffline.tv.ui.components.FocusButtonKind
import cz.stremiooffline.tv.ui.components.TvTextField
import cz.stremiooffline.tv.ui.detail.DetailData
import cz.stremiooffline.tv.ui.detail.RemoteDetailData
import cz.stremiooffline.tv.ui.theme.Tokens
import kotlinx.coroutines.android.awaitFrame

const val TagGlobalSearchField = "global_search_field"
const val TagGlobalSearchInput = "global_search_input"
const val TagGlobalSearchVoice = "global_search_voice"
const val TagGlobalSearchReset = "global_search_reset"
const val TagGlobalSearchKindChip = "global_search_kind_chip"
const val TagGlobalSearchScopeChip = "global_search_scope_chip"
const val TagGlobalSearchLibraryChip = "global_search_library_chip"
const val TagGlobalSearchSourceStrip = "global_search_source_strip"
const val TagGlobalSearchSourceRows = "global_search_source_rows"
const val TagGlobalSearchUnidentified = "global_search_unidentified"
const val TagGlobalSearchChooser = "global_search_chooser"
const val TagGlobalSearchPanelEntry = "global_search_panel_entry"
const val TagGlobalSearchPeople = "global_search_people"

fun globalSearchCardTag(anchor: String): String = "global_search_card_$anchor"
fun globalSearchPersonTag(id: Long): String = "global_search_person_$id"
fun globalSearchSourceRetryTag(sourceId: String): String = "global_search_retry_$sourceId"
fun globalSearchMemberTag(memberKey: String): String = "global_search_member_$memberKey"
fun globalSearchFilterTag(value: String): String = "global_search_filter_$value"

internal fun globalSearchPersonAnchor(id: Long): String = "person:$id"

@Composable
fun GlobalSearchScreen(
  api: TvApi,
  onOpenCatalog: (CatalogDetailArgs) -> Unit,
  onOpenRemote: (RemoteDetailData) -> Unit,
  onOpenLibrary: (String) -> Unit,
  onOpenPerson: (TitlePersonDto) -> Unit,
  imageUrl: (String?) -> String?,
  overlayOpen: Boolean,
  preset: SearchPreset? = null,
  catalogueAvailable: Boolean = true,
  peopleAvailable: Boolean = true,
  onBack: (() -> Unit)? = null,
  modifier: Modifier = Modifier,
  voiceAvailable: Boolean = voiceSearchAvailable(),
  voiceLauncher: VoiceLauncher? = null,
  onOpenDetail: (DetailData) -> Unit = {},
) {
  val lifecycle = LocalLifecycleOwner.current.lifecycle
  val viewModel = viewModel<GlobalSearchViewModel>(
    factory = GlobalSearchViewModel.factory(api, catalogueAvailable, peopleAvailable),
  )
  val state = viewModel.state
  val fieldFocus = remember { FocusRequester() }
  val gridFocus = remember { FocusRequester() }
  val peopleFocus = remember { FocusRequester() }
  val scopeFocus = remember { FocusRequester() }
  val libraryFocus = remember { FocusRequester() }
  val kindFocus = remember { FocusRequester() }
  val sourceFocuses = remember { List(3) { FocusRequester() } }
  val recentEntryFocus = remember { FocusRequester() }
  val sourceStripFocus = remember { FocusRequester() }
  val scopePanelEntry = remember { FocusRequester() }
  val kindPanelEntry = remember { FocusRequester() }
  var draft by remember { mutableStateOf("") }
  var stripExpanded by remember { mutableStateOf(false) }
  var clearFocusSignal by remember { mutableIntStateOf(0) }
  var resultRestore by remember { mutableIntStateOf(0) }
  var overlayWasOpen by remember { mutableStateOf(overlayOpen) }
  var scopePanel by remember { mutableStateOf(false) }
  var scopePanelOpener by remember { mutableStateOf<FocusRequester?>(null) }
  var kindPanel by remember { mutableStateOf(false) }
  var kindPanelOpener by remember { mutableStateOf<FocusRequester?>(null) }
  var toolbarFocusIndex by remember { mutableIntStateOf(3) }
  var libraryClearToken by remember { mutableIntStateOf(0) }
  var stripFocused by remember { mutableStateOf(false) }
  var lifecycleStarted by remember(lifecycle) {
    mutableStateOf(lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED))
  }

  fun submit() {
    val query = draft.trim()
    if (query.isNotEmpty()) viewModel.submit(query)
  }

  fun onVoice(spoken: String) {
    val query = spoken.trim()
    if (query.isEmpty()) return
    draft = query
    viewModel.submit(query)
  }

  fun clearCardFocus() {
    clearFocusSignal++
  }

  val showRecent = !state.submitted && draft.isBlank() && state.recent.isNotEmpty()
  val sourceSet = if (state.sources.isEmpty()) {
    if (catalogueAvailable) SourceClass.entries.toSet() else LibrarySources
  } else {
    state.sources
  }
  val scopeShown = catalogueAvailable && state.library == null && SourceClass.Catalog in sourceSet
  val libraryShown = state.library != null
  val toolbarSize = if (scopeShown || libraryShown) 5 else 4
  val activeToolbarIndex = toolbarFocusIndex.coerceIn(0, toolbarSize - 1)
  val lastToolbarFocus = when (activeToolbarIndex) {
    in 0..2 -> sourceFocuses[activeToolbarIndex]
    3 -> kindFocus
    else -> if (libraryShown) libraryFocus else scopeFocus
  }
  val firstSourceFocus = if (catalogueAvailable) sourceFocuses.first() else sourceFocuses[2]
  val snapshot = state.snapshot
  val stripShown = state.submitted && sourceStripShown(snapshot?.state, snapshot?.sources.orEmpty())
  val hasCards = snapshot?.clusters?.isNotEmpty() == true || snapshot?.unidentified?.isNotEmpty() == true
  val contentFocus = when {
    !state.submitted -> recentEntryFocus
    state.people.isNotEmpty() -> peopleFocus
    stripShown -> sourceStripFocus
    hasCards -> gridFocus
    else -> null
  }

  val voice = rememberVoiceSearch(voiceAvailable, onVoiceResult = ::onVoice, launcher = voiceLauncher, onPress = viewModel::dropTyped)

  DisposableEffect(viewModel) {
    onDispose {
      viewModel.setActive(false)
      viewModel.leave()
    }
  }
  DisposableEffect(lifecycle) {
    val observer = LifecycleEventObserver { _, _ ->
      lifecycleStarted = lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)
    }
    lifecycle.addObserver(observer)
    onDispose { lifecycle.removeObserver(observer) }
  }
  LaunchedEffect(viewModel, preset) {
    if (preset != null) {
      viewModel.applyPreset(preset)
      preset.query?.trim()?.takeIf { it.isNotEmpty() }?.let { query ->
        draft = query
        viewModel.submit(query)
      }
    }
  }
  LaunchedEffect(libraryClearToken) {
    if (libraryClearToken == 0) return@LaunchedEffect
    awaitFrame()
    runCatching { sourceFocuses[2].requestFocus() }
  }
  LaunchedEffect(viewModel, overlayOpen, lifecycleStarted) {
    viewModel.setActive(!overlayOpen && lifecycleStarted)
    if (overlayOpen) {
      voice.cancel()
      overlayWasOpen = true
    } else if (overlayWasOpen) {
      overlayWasOpen = false
      resultRestore++
    }
  }
  LaunchedEffect(viewModel) {
    awaitFrame()
    runCatching { fieldFocus.requestFocus() }
  }
  LaunchedEffect(viewModel) {
    viewModel.refreshRecent()
  }
  LaunchedEffect(viewModel, state.sources) {
    if (catalogueAvailable && SourceClass.Catalog in sourceSet) viewModel.loadSearchable()
  }
  if (onBack != null) BackHandler { onBack() }
  BackHandler(enabled = stripExpanded) { stripExpanded = false }
  LaunchedEffect(kindPanel) {
    if (!kindPanel) {
      val opener = kindPanelOpener
      kindPanelOpener = null
      runCatching { opener?.requestFocus() }
    }
  }
  LaunchedEffect(scopePanel) {
    if (!scopePanel) {
      val opener = scopePanelOpener
      scopePanelOpener = null
      runCatching { opener?.requestFocus() }
    }
  }

  val stripStillShown by rememberUpdatedState(stripShown)
  LaunchedEffect(stripShown) {
    if (stripShown) return@LaunchedEffect
    stripExpanded = false
    // A focused strip that leaves takes the focus with it; hand it to the results it stood over.
    if (stripFocused) {
      stripFocused = false
      awaitFrame()
      runCatching { if (hasCards) gridFocus.requestFocus() else lastToolbarFocus.requestFocus() }
    }
  }

  Column(
    modifier = modifier
      .fillMaxSize()
      .padding(start = Tokens.SafeX, top = Tokens.SafeY, end = Tokens.SafeX)
      .voiceKey(voice),
    verticalArrangement = Arrangement.spacedBy(8.dp),
  ) {
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.Bottom) {
      TvTextField(
        label = stringResource(R.string.tv_global_search_title),
        value = voice.heard.ifEmpty { draft },
        onValueChange = { voice.cancel(); draft = it; viewModel.typed(it) },
        imeAction = ImeAction.Done,
        surfaceRequester = fieldFocus,
        testTag = TagGlobalSearchField,
        inputTestTag = TagGlobalSearchInput,
        onSubmit = { voice.cancel(); submit() },
        modifier = Modifier
          .weight(1f)
          .focusDirections(down = if (state.people.isNotEmpty()) peopleFocus else firstSourceFocus)
          .onFocusChanged { if (it.isFocused) clearCardFocus() },
      )
      if (voice.available) {
        FocusButton(
          text = "",
          onClick = voice.press,
          kind = FocusButtonKind.Icon,
          leading = { Icon(MicIcon, contentDescription = null, modifier = Modifier.size(18.dp)) },
          contentDescription = stringResource(R.string.tv_voice_search),
          modifier = Modifier
            .size(38.dp)
            .testTag(TagGlobalSearchVoice)
            .focusDirections(down = if (state.people.isNotEmpty()) peopleFocus else firstSourceFocus)
            .onFocusChanged { if (it.isFocused) clearCardFocus() },
        )
      }
      FocusButton(
        text = "",
        onClick = {
          voice.cancel()
          draft = ""
          stripExpanded = false
          scopePanel = false
          kindPanel = false
          toolbarFocusIndex = 3
          viewModel.reset()
        },
        kind = FocusButtonKind.Icon,
        leading = { Icon(ResetIcon, contentDescription = null, modifier = Modifier.size(18.dp)) },
        contentDescription = stringResource(R.string.tv_global_search_reset),
        modifier = Modifier
          .size(38.dp)
          .testTag(TagGlobalSearchReset)
          .focusDirections(down = if (state.people.isNotEmpty()) peopleFocus else firstSourceFocus)
          .onFocusChanged { if (it.isFocused) clearCardFocus() },
      )
    }
    VoiceStatusLine(voice)
    if (!state.submitted && voice.status == VoiceStatus.Idle) {
      Text(
        stringResource(if (state.library != null) R.string.tv_global_search_library_hint else R.string.tv_global_search_hint),
        color = Tokens.Muted,
        fontSize = 12.sp,
      )
    }

    GlobalSearchFilters(
      sources = state.sources,
      kind = state.kind,
      scope = state.scope,
      library = state.library,
      searchable = state.searchable,
      catalogueAvailable = catalogueAvailable,
      fieldFocus = fieldFocus,
      sourceFocuses = sourceFocuses,
      kindFocus = kindFocus,
      scopeFocus = scopeFocus,
      libraryFocus = libraryFocus,
      downFocus = contentFocus?.takeIf { state.submitted || showRecent },
      onFocusChanged = { toolbarFocusIndex = it },
      onSources = {
        viewModel.setSources(it, draft)
        if (catalogueAvailable && (SourceClass.Catalog in it || it.isEmpty())) {
          viewModel.loadSearchable()
        } else {
          scopePanel = false
        }
      },
      onKindPanel = {
        voice.cancel()
        kindPanelOpener = kindFocus
        kindPanel = true
      },
      onScope = {
        voice.cancel()
        viewModel.loadSearchable()
        scopePanelOpener = scopeFocus
        scopePanel = true
      },
      onClearLibrary = {
        if (viewModel.state.library != null) {
          viewModel.clearLibrary()
          toolbarFocusIndex = 2
          libraryClearToken++
        }
      },
      onFocused = ::clearCardFocus,
    )

    if (stripShown) {
      GlobalSourceStrip(
        sources = snapshot?.sources.orEmpty(),
        requested = if (state.library != null) 1 else state.sources.ifEmpty { SourceClass.entries.toSet() }.size,
        snapshotState = snapshot?.state,
        expanded = stripExpanded,
        onToggle = { stripExpanded = !stripExpanded },
        onRetry = viewModel::retry,
        onFocused = ::clearCardFocus,
        // The strip's own removal reports a loss of focus too; that one must not count.
        onStripFocus = { if (it || stripStillShown) stripFocused = it },
        upFocus = lastToolbarFocus,
        downFocus = if (state.people.isNotEmpty()) peopleFocus else gridFocus,
        focus = sourceStripFocus,
      )
    }

    if (showRecent) {
      Box(Modifier.weight(1f).fillMaxWidth()) {
        RecentSearches(
          items = state.recent,
          fieldFocus = fieldFocus,
          onPick = { picked ->
            voice.cancel()
            draft = picked
            viewModel.submit(picked)
          },
          onForget = viewModel::forget,
          firstRowUp = lastToolbarFocus,
          firstRowFocus = recentEntryFocus,
        )
      }
    } else {
      Box(Modifier.weight(1f).fillMaxWidth()) {
        GlobalSearchResults(
          search = viewModel,
          remoteApi = api,
          onOpenCatalog = onOpenCatalog,
          onOpenRemote = onOpenRemote,
          onOpenLibrary = onOpenLibrary,
          onOpenDetail = onOpenDetail,
          onOpenPerson = onOpenPerson,
          imageUrl = imageUrl,
          gridFocus = gridFocus,
          peopleFocus = peopleFocus,
          restoreToken = resultRestore,
          clearFocusSignal = clearFocusSignal,
          firstRowUp = when {
            state.people.isNotEmpty() -> peopleFocus
            stripShown -> sourceStripFocus
            state.submitted -> lastToolbarFocus
            else -> null
          },
        )
      }
    }
  }

  if (scopePanel) {
    val rows = scopeRows(state.searchable, state.scope)
    val entry = rows.indexOfFirst { it.selected }.coerceAtLeast(0)
    SearchScopePanel(
      rows = rows,
      focusIndex = entry,
      onPick = { picked ->
        viewModel.setScope(picked, draft)
        scopePanel = false
      },
      onClose = { scopePanel = false },
      initialFocus = scopePanelEntry,
    )
  }
  if (kindPanel) {
    GlobalSearchKindPanel(
      kind = state.kind,
      onPick = {
        viewModel.setKind(it, draft)
        kindPanel = false
      },
      onClose = { kindPanel = false },
      initialFocus = kindPanelEntry,
    )
  }
}
@Composable
private fun GlobalSearchFilters(
  sources: Set<SourceClass>,
  kind: KindFilter,
  scope: SearchScope,
  library: LibraryFilter?,
  searchable: List<SearchableCatalogDto>,
  catalogueAvailable: Boolean,
  fieldFocus: FocusRequester,
  sourceFocuses: List<FocusRequester>,
  kindFocus: FocusRequester,
  scopeFocus: FocusRequester,
  libraryFocus: FocusRequester,
  downFocus: FocusRequester?,
  onFocusChanged: (Int) -> Unit,
  onSources: (Set<SourceClass>) -> Unit,
  onKindPanel: () -> Unit,
  onScope: () -> Unit,
  onClearLibrary: () -> Unit,
  onFocused: () -> Unit,
) {
  val catalog = catalogueAvailable && (sources.isEmpty() || SourceClass.Catalog in sources)
  val catalogOnly = sources == setOf(SourceClass.Catalog)
  val trailingFocus = if (library != null) libraryFocus else if (catalog) scopeFocus else null
  Row(
    modifier = Modifier.fillMaxWidth().focusGroup(),
    horizontalArrangement = Arrangement.spacedBy(6.dp),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    val values = if (catalogueAvailable) {
      listOf(
        0 to Triple(stringResource(R.string.tv_global_search_source_all), sources.isEmpty(), "source_all"),
        1 to Triple(stringResource(R.string.tv_global_search_source_catalog), catalogOnly, "source_catalog"),
        2 to Triple(stringResource(R.string.tv_global_search_source_libraries), sources == LibrarySources, "source_libraries"),
      )
    } else {
      listOf(
        2 to Triple(
          stringResource(R.string.tv_global_search_source_libraries),
          sources == LibrarySources,
          "source_libraries",
        ),
      )
    }
    values.forEach { (index, value) ->
      val (text, selected, tag) = value
      GlobalSearchFilter(
        text = text,
        selected = selected,
        tag = tag,
        onFocused = { onFocusChanged(index); onFocused() },
        onClick = {
          onSources(
            when (tag) {
              "source_catalog" -> setOf(SourceClass.Catalog)
              "source_libraries" -> LibrarySources
              else -> emptySet()
            },
          )
        },
        modifier = Modifier
          .focusRequester(sourceFocuses[index])
          .focusDirections(
            left = sourceFocuses.getOrNull(index - 1),
            right = sourceFocuses.getOrNull(index + 1) ?: kindFocus,
            up = fieldFocus,
            down = downFocus,
          ),
      )
    }
    Spacer(Modifier.width(8.dp))
    GlobalSearchDropdown(
      text = stringResource(R.string.catalog_type) + " · " + kindLabel(kind),
      contentDescription = stringResource(R.string.catalog_type),
      onClick = onKindPanel,
      onFocused = { onFocusChanged(3); onFocused() },
      modifier = Modifier
        .focusRequester(kindFocus)
        .focusDirections(
          left = sourceFocuses.last(),
          right = trailingFocus ?: kindFocus,
          up = fieldFocus,
          down = downFocus,
        )
        .testTag(TagGlobalSearchKindChip),
    )
    if (library != null) {
      GlobalSearchLibraryChip(
        library = library,
        onClear = onClearLibrary,
        onFocused = { onFocusChanged(4); onFocused() },
        modifier = Modifier
          .focusRequester(libraryFocus)
          .focusDirections(left = kindFocus, right = libraryFocus, up = fieldFocus, down = downFocus),
      )
    } else if (catalog) {
      GlobalSearchDropdown(
        text = if (scope.addonKey.isNullOrEmpty()) stringResource(R.string.tv_global_search_all_addons) else scopeLabel(scope, searchable),
        contentDescription = stringResource(R.string.catalog_search_scope),
        onClick = onScope,
        onFocused = { onFocusChanged(4); onFocused() },
        modifier = Modifier
          .weight(1f)
          .focusRequester(scopeFocus)
          .focusDirections(left = kindFocus, right = scopeFocus, up = fieldFocus, down = downFocus)
          .testTag(TagGlobalSearchScopeChip),
      )
    }
  }
}

@Composable
private fun RowScope.GlobalSearchLibraryChip(
  library: LibraryFilter,
  onClear: () -> Unit,
  onFocused: () -> Unit,
  modifier: Modifier = Modifier,
) {
  FocusButton(
    text = stringResource(R.string.tv_search_library_chip, library.title),
    onClick = onClear,
    contentDescription = stringResource(R.string.tv_search_library_clear),
    modifier = modifier
      .weight(1f)
      .testTag(TagGlobalSearchLibraryChip)
      .onFocusChanged { if (it.isFocused) onFocused() },
  )
}

@Composable
private fun GlobalSearchDropdown(
  text: String,
  contentDescription: String,
  onClick: () -> Unit,
  onFocused: () -> Unit,
  modifier: Modifier = Modifier,
) {
  FocusButton(
    text = text,
    onClick = onClick,
    contentDescription = contentDescription,
    trailing = { DropdownChevron() },
    modifier = modifier.onFocusChanged { if (it.isFocused) onFocused() },
  )
}

@Composable
private fun GlobalSearchFilter(
  text: String,
  selected: Boolean,
  tag: String,
  onFocused: () -> Unit,
  onClick: () -> Unit,
  modifier: Modifier = Modifier,
) {
  FocusButton(
    text = text,
    onClick = onClick,
    kind = if (selected) FocusButtonKind.Primary else FocusButtonKind.Normal,
    modifier = modifier
      .testTag(globalSearchFilterTag(tag))
      .onFocusChanged { if (it.isFocused) onFocused() },
  )
}

@Composable
private fun GlobalSearchKindPanel(
  kind: KindFilter,
  onPick: (KindFilter) -> Unit,
  onClose: () -> Unit,
  initialFocus: FocusRequester,
) {
  val selected = KindFilter.entries.indexOf(kind).coerceAtLeast(0)
  SidePanel(
    title = stringResource(R.string.catalog_type),
    onClose = onClose,
    initialFocus = initialFocus,
  ) {
    KindFilter.entries.forEachIndexed { index, option ->
      val tag = when (option) {
        KindFilter.All -> "kind_all"
        KindFilter.Movies -> "kind_movie"
        KindFilter.Series -> "kind_series"
      }
      PanelOption(
        text = kindLabel(option),
        selected = option == kind,
        onClick = { onPick(option) },
        modifier = Modifier
          .testTag(globalSearchFilterTag(tag))
          .then(if (index == selected) Modifier.focusRequester(initialFocus) else Modifier),
      )
    }
  }
}

@Composable
private fun kindLabel(kind: KindFilter): String = stringResource(
  when (kind) {
    KindFilter.All -> R.string.tv_global_search_kind_all
    KindFilter.Movies -> R.string.tv_global_search_kind_movies
    KindFilter.Series -> R.string.tv_global_search_kind_series
  },
)

@Composable
private fun DropdownChevron() {
  Icon(DropdownChevronIcon, contentDescription = null, tint = Tokens.Muted, modifier = Modifier.size(14.dp))
}

private val DropdownChevronIcon: ImageVector = ImageVector.Builder(
  name = "DropdownChevron",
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
    moveTo(6f, 9f)
    lineTo(12f, 15f)
    lineTo(18f, 9f)
  }
}.build()

@Composable
private fun GlobalSourceStrip(
  sources: List<GlobalSearchSourceDto>,
  requested: Int,
  snapshotState: String?,
  expanded: Boolean,
  onToggle: () -> Unit,
  onRetry: (String) -> Unit,
  onFocused: () -> Unit,
  onStripFocus: (Boolean) -> Unit,
  upFocus: FocusRequester,
  downFocus: FocusRequester,
  focus: FocusRequester,
) {
  val pending = sources.count { it.state == "queued" || it.state == "loading" || it.state == "indexing" }
  val unanswered = sources.count { it.state == "failed" || it.state == "timedOut" || it.state == "unavailable" }
  val loading = snapshotState == null || snapshotState == "partial"
  val text = if (loading) {
    pluralStringResource(R.plurals.tv_global_search_status_loading, pending.coerceAtLeast(1), pending.coerceAtLeast(1))
  } else if (unanswered > 0) {
    pluralStringResource(R.plurals.search_all_status_failed, unanswered, unanswered)
  } else {
    stringResource(R.string.tv_global_search_status_done)
  }
  Column(verticalArrangement = Arrangement.spacedBy(5.dp), modifier = Modifier.onFocusChanged { onStripFocus(it.hasFocus) }) {
    FocusButton(
      text = text,
      onClick = onToggle,
      modifier = Modifier
        .focusRequester(focus)
        .focusDirections(up = upFocus, down = if (expanded) null else downFocus)
        .testTag(TagGlobalSearchSourceStrip)
        .onFocusChanged { if (it.isFocused) onFocused() },
    )
    if (expanded) {
      Column(
        Modifier
          .fillMaxWidth()
          .focusGroup()
          .testTag(TagGlobalSearchSourceRows),
        verticalArrangement = Arrangement.spacedBy(4.dp),
      ) {
        sources.forEach { source ->
          Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            FocusButton(
              text = source.label,
              onClick = {},
              labelMaxWidth = 280.dp,
              modifier = Modifier.onFocusChanged { if (it.isFocused) onFocused() },
            )
            Text(sourceStateText(source.state), color = Tokens.Muted, fontSize = 11.sp)
            if (source.retryable) {
              FocusButton(
                text = stringResource(R.string.tv_global_search_retry),
                onClick = { onRetry(source.id) },
                modifier = Modifier
                  .testTag(globalSearchSourceRetryTag(source.id))
                  .onFocusChanged { if (it.isFocused) onFocused() },
              )
            }
          }
        }
        if (sources.isEmpty()) {
          Text(
            pluralStringResource(R.plurals.tv_global_search_status_loading, requested, requested),
            color = Tokens.Muted,
            fontSize = 11.sp,
          )
        }
      }
    }
  }
}

private fun Modifier.focusDirections(
  left: FocusRequester? = null,
  right: FocusRequester? = null,
  up: FocusRequester? = null,
  down: FocusRequester? = null,
): Modifier = onPreviewKeyEvent { event ->
  if (event.type != KeyEventType.KeyDown) return@onPreviewKeyEvent false
  val target = when (event.key) {
    Key.DirectionLeft -> left
    Key.DirectionRight -> right
    Key.DirectionUp -> up
    Key.DirectionDown -> down
    else -> null
  }
  target?.let { runCatching { it.requestFocus() }.isSuccess } ?: false
}

/** The strip earns its row only while sources are still answering or one of them did not:
 *  once every source has answered, it would just say so and push the results down. */
internal fun sourceStripShown(snapshotState: String?, sources: List<GlobalSearchSourceDto>): Boolean =
  snapshotState == null || snapshotState == "partial" ||
    sources.any { it.retryable || it.state != "ready" && it.state != "exhausted" }

@Composable
private fun sourceStateText(state: String): String = stringResource(
  when (state) {
    "queued" -> R.string.tv_global_search_state_queued
    "loading" -> R.string.tv_global_search_state_loading
    "ready" -> R.string.tv_global_search_state_ready
    "exhausted" -> R.string.tv_global_search_state_exhausted
    "stalled" -> R.string.tv_global_search_state_stalled
    "failed" -> R.string.tv_global_search_state_failed
    "timedOut" -> R.string.tv_global_search_state_timed_out
    "indexing" -> R.string.tv_global_search_state_indexing
    else -> R.string.tv_global_search_state_unavailable
  },
)
