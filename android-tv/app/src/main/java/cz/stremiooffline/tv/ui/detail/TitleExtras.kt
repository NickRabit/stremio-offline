package cz.stremiooffline.tv.ui.detail

import androidx.compose.ui.geometry.Size
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.draw.drawBehind
import android.content.Intent
import android.net.Uri
import android.os.Build
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.Border
import androidx.tv.material3.ClickableSurfaceDefaults
import androidx.tv.material3.Glow
import androidx.tv.material3.Icon
import androidx.tv.material3.Surface
import androidx.tv.material3.Text
import coil3.compose.AsyncImage
import cz.stremiooffline.tv.R
import cz.stremiooffline.tv.catalog.Languages
import cz.stremiooffline.tv.catalog.Streams
import cz.stremiooffline.tv.data.LibraryTitleDto
import cz.stremiooffline.tv.data.RelatedTitleDto
import cz.stremiooffline.tv.data.RowMoreDto
import cz.stremiooffline.tv.data.AudioFactsDto
import cz.stremiooffline.tv.data.FilmSeriesDto
import cz.stremiooffline.tv.data.StreamDto
import cz.stremiooffline.tv.data.UNKNOWN_MEDIA_SERVER_LABEL
import cz.stremiooffline.tv.data.TitleExtrasDto
import cz.stremiooffline.tv.data.TitlePersonDto
import cz.stremiooffline.tv.data.TitleRowDto
import cz.stremiooffline.tv.data.TitleVideoDto
import cz.stremiooffline.tv.data.TvApi
import cz.stremiooffline.tv.episodeCode
import cz.stremiooffline.tv.ui.components.CardRowInset
import cz.stremiooffline.tv.ui.catalog.formatSize
import cz.stremiooffline.tv.ui.catalog.sourceGroupName
import cz.stremiooffline.tv.ui.sessionImageLoader
import cz.stremiooffline.tv.ui.theme.Tokens
import java.text.DateFormat
import java.text.NumberFormat
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.android.awaitFrame
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

const val TagTitleExtrasCast = "title_extras_cast"
const val TagTitleExtrasRelated = "title_extras_related"
const val TagTitleExtrasSkeleton = "title_extras_skeleton"
const val TagTitleExtrasAge = "title_extras_age"
const val TagTitleExtrasNextEpisode = "title_extras_next_episode"
const val TagTitleExtrasRatings = "title_extras_ratings"
const val TagTitleExtrasImdb = "title_extras_imdb"
const val TagTitleExtrasTmdb = "title_extras_tmdb"
const val TagTitleExtrasRottenTomatoes = "title_extras_rotten_tomatoes"
const val TagTitleExtrasMetacritic = "title_extras_metacritic"
const val TagTitleExtrasLetterboxd = "title_extras_letterboxd"
const val TagTitleExtrasVideos = "title_extras_videos"
const val TagTitleTech = "title_tech"
internal const val RELATED_SHOW_ALL_KEY = "related:show-all"

fun titlePersonTag(name: String): String = "title_person_$name"
fun relatedTitleTag(id: String): String = "related_title_$id"
fun videoCardTag(key: String): String = "title_video_$key"
fun personKey(person: TitlePersonDto): String = "${person.id ?: ""}:${person.name}:${person.role}"

/** Who made it first, then the cast, then the writers: one strip for everybody. */
private val StripOrder = listOf("creator", "director", "cast", "writer", "novel")

class TitleExtrasState {
  var extras by mutableStateOf<TitleExtrasDto?>(null)
  var filmSeries by mutableStateOf<FilmSeriesDto?>(null)
  var loading by mutableStateOf(false)
  var actionsFocused by mutableStateOf(false)
  val addonRows = AddonRowsState()
  val scroll = ScrollState(0)
  val castFocus = FocusRequester()
  val personFocus = FocusRequester()
  val videoFocus = FocusRequester()
  val seriesFocus = FocusRequester()
  val relatedFocus = FocusRequester()
  var restoreSeriesId by mutableStateOf<String?>(null)
  /** A movie's series request is still out, so a part to restore may yet appear in it. */
  var seriesPending by mutableStateOf(false)
  var restoreRelatedId by mutableStateOf<String?>(null)
  var restorePersonKey: String? = null
  private var videosResolved by mutableStateOf<Boolean?>(null)

  private var key: String? = null
  private var request = 0
  private var libraryPath by mutableStateOf<String?>(null)
  private var libraryReady by mutableStateOf(false)
  private var libraryValue by mutableStateOf<LibraryTitleDto?>(null)

  val cast: List<TitlePersonDto> get() = extras?.people.orEmpty().let { people ->
    StripOrder.flatMap { role -> people.filter { it.role.equals(role, ignoreCase = true) } }
  }

  fun focusFirst(): Boolean {
    val target = when {
      cast.isNotEmpty() -> castFocus
      videosResolved == true -> videoFocus
      filmSeries?.hasFocusablePart() == true -> seriesFocus
      extras?.related.orEmpty().isNotEmpty() -> relatedFocus
      addonRows.focusFirst() -> return true
      else -> return false
    }
    return runCatching { target.requestFocus() }.isSuccess
  }

  fun focusFilmSeries(): Boolean {
    if (filmSeries?.hasFocusablePart() != true) return false
    return runCatching { seriesFocus.requestFocus() }.isSuccess
  }

  fun videosShown(resolver: (String) -> Boolean): Boolean {
    videosResolved?.let { return it }
    val shown = extras?.videos.orEmpty().any { video -> video.key.isNotBlank() && resolver(video.key) }
    videosResolved = shown
    return shown
  }

  fun clear() {
    request++
    key = null
    extras = null
    filmSeries = null
    seriesPending = false
    videosResolved = null
    loading = false
    addonRows.reset()
  }

  suspend fun load(api: TvApi, type: String, id: String, language: String?) {
    addonRows.api = api
    val nextKey = "$type:$id"
    if (key == nextKey && extras != null) return
    seriesPending = type == "movie"
    try {
      load(type, id) { api.titleExtras(type, id, language) }
      if (key != nextKey || type != "movie") return
      val current = request
      val loaded = try {
        api.filmSeries(type, id, language).series
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (_: Exception) {
        null
      }
      if (current != request || key != nextKey) return
      filmSeries = loaded
    } finally {
      // A newer title owns the flag once the key has moved on.
      if (key == nextKey) seriesPending = false
    }
  }

  suspend fun load(type: String, id: String, fetch: suspend () -> TitleExtrasDto?) {
    val nextKey = "$type:$id"
    // Only a finished answer is reused: a load that was cancelled midway (the remote detail
    // relaunches once its metadata resolves) leaves `loading` set and must not block the next one.
    if (key == nextKey && extras != null) return
    val current = begin(nextKey)
    val loaded = try {
      fetch()
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (_: Exception) {
      null
    }
    if (current != request || key != nextKey) return
    extras = loaded
    addonRows.bind(type, id, loaded?.rows.orEmpty())
    loading = false
  }

  suspend fun loadLibrary(api: TvApi, path: String?, language: String?) {
    addonRows.api = api
    val nextKey = "library:${path.orEmpty()}"
    val current = begin(nextKey)
    if (path.isNullOrBlank()) {
      if (current == request && key == nextKey) loading = false
      return
    }
    val binding = try {
      api.libraryTitle(path)
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (_: Exception) {
      null
    }
    if (current != request || key != nextKey) return
    libraryPath = path
    libraryValue = binding
    libraryReady = true
    if (binding == null || binding.type.isBlank() || binding.id.isBlank()) {
      extras = null
      loading = false
      return
    }
    load(binding.type, binding.id) { api.titleExtras(binding.type, binding.id, language) }
  }

  internal fun hasLibraryTitle(path: String): Boolean = libraryReady && libraryPath == path

  internal fun cachedLibraryTitle(path: String): LibraryTitleDto? =
    libraryValue.takeIf { hasLibraryTitle(path) }

  internal suspend fun loadRemote(
    metadata: RemoteMetadata,
    loadExtras: (suspend (type: String, id: String) -> TitleExtrasDto)?,
  ) {
    val identity = remoteExtrasIdentity(metadata)
    if (loadExtras == null || identity == null) {
      clear()
      return
    }
    load(identity.first, identity.second) { loadExtras(identity.first, identity.second) }
  }

  private fun begin(nextKey: String): Int {
    if (key != nextKey) {
      key = nextKey
      extras = null
      filmSeries = null
      videosResolved = null
      addonRows.reset()
    }
    loading = true
    return ++request
  }
}

internal fun remoteExtrasIdentity(metadata: RemoteMetadata): Pair<String, String>? {
  val type = when (metadata.item.type) {
    "movie" -> "movie"
    "series", "episode", "season" -> "series"
    else -> return null
  }
  val ids = if (metadata.item.type == "episode" || metadata.item.type == "season") {
    metadata.seriesIds
  } else {
    metadata.item.providerIds
  }
  val imdb = ids?.imdb?.trim()?.takeIf { it.startsWith("tt", ignoreCase = true) && it.length > 2 }
  val tmdb = ids?.tmdb?.trim()?.takeIf { it.isNotEmpty() }
  return when {
    imdb != null -> type to imdb
    tmdb != null -> type to "tmdb:$tmdb"
    else -> null
  }
}

@Composable
fun TitleExtraFacts(
  state: TitleExtrasState,
  name: String,
  metaLine: String,
  uiLanguage: String?,
  modifier: Modifier = Modifier,
  clock: () -> Long = System::currentTimeMillis,
  imdbFallback: String? = null,
) {
  val uiLocale = LocalConfiguration.current.locales[0]
  val extras = state.extras
  if (extras == null) {
    if (metaLine.isNotBlank()) {
      Text(metaLine, color = Tokens.Muted, fontSize = 11.5.sp, fontWeight = FontWeight.Medium, modifier = modifier)
    }
    return
  }
  val age = extras.ageRating?.trim()?.takeIf { it.isNotEmpty() }
  val originalTitle = extras.originalTitle?.trim()?.takeIf { it.isNotEmpty() }
  val titleDiffers = originalTitle != null && !originalTitle.equals(name.trim(), ignoreCase = true)
  val imdb = extras.ratings.imdb?.trim()?.takeIf { it.isNotEmpty() }
    ?: imdbFallback?.trim()?.takeIf { it.isNotEmpty() }
  val tmdb = extras.ratings.tmdb
  val rottenTomatoes = extras.ratings.rottenTomatoes
  val metacritic = extras.ratings.metacritic
  val letterboxd = extras.ratings.letterboxd
  val factsLine = if (imdb != null) {
    metaLine.split(" · ").filterNot { it.startsWith("★") }.joinToString(" · ")
  } else {
    metaLine
  }
  val originalLanguage = extras.originalLanguage?.trim()?.takeIf { it.isNotEmpty() }
  val languageDiffers = originalLanguage != null && languageCode(originalLanguage) != languageCode(uiLanguage ?: uiLocale.language)
  val languageName = originalLanguage?.takeIf { languageDiffers }?.let { Locale(it).getDisplayLanguage(uiLocale) }
  val originalLine = when {
    titleDiffers -> stringResource(R.string.detail_original_title, originalTitle.orEmpty()) +
      languageName?.let { " · $it" }.orEmpty()
    languageDiffers -> stringResource(R.string.detail_original_language, languageName.orEmpty())
    else -> null
  }
  val release = parseReleaseTime(extras.nextEpisode?.released)
  var nowMillis by remember { mutableLongStateOf(clock()) }
  val nextEpisodeShown = release != null && release > nowMillis

  LaunchedEffect(extras.nextEpisode?.released, nextEpisodeShown) {
    while (nextEpisodeShown) {
      delay(60_000)
      nowMillis = clock()
    }
  }

  Column(modifier, verticalArrangement = Arrangement.spacedBy(5.dp)) {
    if (originalLine != null) {
      Text(
        originalLine,
        color = Tokens.Muted,
        fontSize = 10.5.sp,
      )
    }
    if (factsLine.isNotBlank()) {
      Text(factsLine, color = Tokens.Muted, fontSize = 11.5.sp, fontWeight = FontWeight.Medium)
    }
    if (age != null || imdb != null || tmdb != null || rottenTomatoes != null || metacritic != null || letterboxd != null) {
      RatingsRow(
        age = age,
        imdb = imdb,
        tmdb = tmdb,
        tmdbVotes = extras.ratings.tmdbVotes,
        rottenTomatoes = rottenTomatoes,
        metacritic = metacritic,
        letterboxd = letterboxd,
        locale = uiLocale,
      )
    }
    if (nextEpisodeShown) {
      val next = extras.nextEpisode ?: return@Column
      val episode = listOfNotNull(
        episodeCode(next.season, next.episode),
        next.name?.trim()?.takeIf { it.isNotEmpty() },
      ).joinToString(" · ")
      val released = DateFormat.getDateInstance(DateFormat.MEDIUM, uiLocale).format(Date(release))
      Text(
        stringResource(R.string.detail_next_episode, episode, released),
        color = Tokens.Text,
        fontSize = 10.5.sp,
        fontWeight = FontWeight.SemiBold,
        modifier = Modifier
          .testTag(TagTitleExtrasNextEpisode)
          .clip(RoundedCornerShape(999.dp))
          .background(Tokens.Panel2)
          .border(1.dp, Tokens.Line, RoundedCornerShape(999.dp))
          .padding(horizontal = 10.dp, vertical = 4.dp),
      )
    }
  }
}

@Composable
private fun RatingsRow(
  age: String?,
  imdb: String?,
  tmdb: Double?,
  tmdbVotes: Long?,
  rottenTomatoes: Int?,
  metacritic: Int?,
  letterboxd: Double?,
  locale: Locale,
) {
  Row(
    modifier = Modifier.testTag(TagTitleExtrasRatings),
    horizontalArrangement = Arrangement.spacedBy(6.dp),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    age?.let { rating ->
      val label = stringResource(R.string.detail_age_rating, rating)
      Text(
        rating,
        color = Tokens.Text,
        fontSize = 10.sp,
        fontWeight = FontWeight.Bold,
        modifier = Modifier
          .testTag(TagTitleExtrasAge)
          .semantics { contentDescription = label }
          .border(1.dp, Tokens.Muted.copy(alpha = 0.75f), RoundedCornerShape(5.dp))
          .padding(horizontal = 7.dp, vertical = 3.dp),
      )
    }
    imdb?.let { value ->
      RatingPill(
        label = "IMDb",
        value = ratingText(value, locale),
        labelColor = Color(0xFF111111),
        labelBackground = SolidColor(Tokens.Gold),
        modifier = Modifier.testTag(TagTitleExtrasImdb),
      )
    }
    tmdb?.let { value ->
      RatingPill(
        label = "TMDB",
        value = listOfNotNull(
          ratingText(value, locale),
          tmdbVotes?.takeIf { it > 0 }?.let { compactVotes(it, locale) },
        ).joinToString(" · "),
        labelColor = Color(0xFF0D253F),
        labelBackground = Brush.horizontalGradient(listOf(Color(0xFF90CEA1), Color(0xFF01B4E4))),
        modifier = Modifier.testTag(TagTitleExtrasTmdb),
      )
    }
    // Every score is drawn out of ten, like IMDb and TMDB: Rotten Tomatoes and Metacritic count
    // to a hundred, Letterboxd to five.
    rottenTomatoes?.let { value ->
      val text = ratingText((value / 10.0).toString(), locale)
      val description = stringResource(R.string.detail_rating_rotten_tomatoes, text)
      // Rotten Tomatoes calls a score under 60 % rotten and draws it as a green splat.
      val rotten = value < 60
      RatingPill(
        label = "RT",
        value = text,
        labelColor = if (rotten) Color(0xFF08240F) else Color.White,
        labelBackground = SolidColor(if (rotten) Color(0xFF0AC855) else Color(0xFFFA320A)),
        modifier = Modifier
          .testTag(TagTitleExtrasRottenTomatoes)
          .semantics { contentDescription = description },
      )
    }
    metacritic?.let { value ->
      val text = ratingText((value / 10.0).toString(), locale)
      RatingPill(
        label = "MC",
        value = text,
        // The Metascore's band colours the MC mark, the way Rotten Tomatoes colours its own.
        labelColor = Color(0xFF111111),
        labelBackground = SolidColor(metascoreColor(value)),
        modifier = Modifier
          .testTag(TagTitleExtrasMetacritic)
          .semantics { contentDescription = "Metacritic $text" },
      )
    }
    letterboxd?.let { value ->
      val text = ratingText((value * 2).toString(), locale)
      RatingPill(
        label = "Letterboxd",
        value = text,
        labelColor = Color.Transparent,
        labelBackground = SolidColor(Color.Transparent),
        labelSlot = { LetterboxdDots() },
        modifier = Modifier
          .testTag(TagTitleExtrasLetterboxd)
          .semantics { contentDescription = "Letterboxd $text" },
      )
    }
  }
}

/** Metacritic's own bands: 61 and up favourable, 40–60 mixed, below 40 unfavourable. */
internal fun metascoreColor(value: Int): Color = when {
  value >= 61 -> Color(0xFF00CE7A)
  value >= 40 -> Color(0xFFFFBD3F)
  else -> Color(0xFFFF6874)
}

/** Letterboxd's three dots, which say the name in less room than the word. */
@Composable
private fun LetterboxdDots() {
  Row(horizontalArrangement = Arrangement.spacedBy(2.dp), verticalAlignment = Alignment.CenterVertically) {
    listOf(Color(0xFFFF8000), Color(0xFF00E054), Color(0xFF40BCF4)).forEach { color ->
      Box(Modifier.size(6.dp).background(color, CircleShape))
    }
  }
}

@Composable
private fun RatingPill(
  label: String,
  value: String,
  labelColor: Color,
  labelBackground: Brush,
  modifier: Modifier = Modifier,
  labelSlot: (@Composable () -> Unit)? = null,
) {
  val shape = RoundedCornerShape(5.dp)
  Row(
    modifier = modifier
      .border(1.dp, Color.White.copy(alpha = 0.12f), shape)
      .background(Color.White.copy(alpha = 0.06f), shape)
      .padding(4.dp),
    horizontalArrangement = Arrangement.spacedBy(6.dp),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    if (labelSlot != null) {
      labelSlot()
    } else {
      Text(
        label,
        color = labelColor,
        fontSize = 8.5.sp,
        fontWeight = FontWeight.Black,
        modifier = Modifier.background(labelBackground, shape).padding(horizontal = 5.dp, vertical = 2.dp),
      )
    }
    Text(value, color = Tokens.Text, fontSize = 10.5.sp, fontWeight = FontWeight.ExtraBold)
  }
}

internal fun ratingText(value: String, locale: Locale): String {
  val number = value.trim().replace(',', '.').toDoubleOrNull() ?: return value
  return NumberFormat.getNumberInstance(locale).apply {
    minimumFractionDigits = 1
    maximumFractionDigits = 1
    isGroupingUsed = false
  }.format(number)
}

private fun compactVotes(votes: Long, locale: Locale): String {
  if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
    runCatching {
      val style = Class.forName("java.text.NumberFormat\$Style")
      val short = style.enumConstants.orEmpty().first { (it as Enum<*>).name == "SHORT" }
      val method = NumberFormat::class.java.getMethod("getCompactNumberInstance", Locale::class.java, style)
      (method.invoke(null, locale, short) as NumberFormat).apply {
        maximumFractionDigits = 1
      }.format(votes)
    }.getOrNull()?.let { return it }
  }
  return NumberFormat.getIntegerInstance(locale).format(votes)
}

@Composable
fun TitleExtrasRows(
  state: TitleExtrasState,
  imageUrl: (String?) -> String?,
  onPerson: (TitlePersonDto) -> Unit,
  onRelated: (RelatedTitleDto) -> Unit,
  onUpFromRows: () -> Unit,
  videoResolver: ((String) -> Boolean)? = null,
  onVideo: ((TitleVideoDto) -> Unit)? = null,
) {
  val filmSeries = state.filmSeries?.takeIf { it.parts.size >= 2 }
  val extras = state.extras ?: if (filmSeries == null) {
    if (state.loading) TitleExtrasSkeleton()
    return
  } else {
    TitleExtrasDto()
  }
  val context = LocalContext.current
  val resolver = videoResolver ?: { key ->
    context.packageManager.queryIntentActivities(videoIntent(key), 0).isNotEmpty()
  }
  val videosShown = state.videosShown(resolver)
  if (
    extras.people.isEmpty() &&
    !videosShown &&
    filmSeries == null &&
    extras.related.isEmpty() &&
    extras.addonRows().isEmpty()
  ) return

  val crewLabels = mapOf(
    "creator" to stringResource(R.string.detail_role_creator),
    "director" to stringResource(R.string.detail_role_director),
    "writer" to stringResource(R.string.detail_role_writer),
    "novel" to stringResource(R.string.detail_role_novel),
  )
  // A crew member carries the role where a cast member carries the character.
  val cast = state.cast.map { person ->
    crewLabels[person.role.lowercase()]?.let { person.copy(character = it) } ?: person
  }
  val relatedState = rememberLazyListState()
  val castState = rememberLazyListState()
  val relatedMore = extras.relatedMore
  val rowOpener = LocalAddonRowOpener.current
  val showsRelatedAll = relatedMore != null && rowOpener != null
  val relatedPreview = if (showsRelatedAll) extras.related.take(AddonRowPreview) else extras.related
  val relatedShowAllFocus = remember { FocusRequester() }
  val relatedRestoreKey = LocalAddonRowRestoreKey.current
  var restoredRelatedKey by remember { mutableStateOf<String?>(null) }
  fun upFromRelated(): Boolean = when {
    state.focusFilmSeries() -> true
    videosShown -> runCatching { state.videoFocus.requestFocus() }.isSuccess
    cast.isNotEmpty() -> runCatching { state.castFocus.requestFocus() }.isSuccess
    else -> {
      onUpFromRows()
      true
    }
  }

  LaunchedEffect(extras.related, state.restoreRelatedId, state.seriesPending, filmSeries) {
    val wanted = state.restoreRelatedId ?: return@LaunchedEffect
    // A part opened from the series row may also be a related title, and the related answer
    // usually lands first: wait for the series so focus returns to the row it was opened from.
    if (state.restoreSeriesId == wanted &&
      (state.seriesPending || filmSeries?.parts.orEmpty().any { it.id == wanted && it.isFocusable() })
    ) {
      return@LaunchedEffect
    }
    val index = extras.related.indexOfFirst { it.id == wanted }
    if (index >= 0) {
      relatedState.scrollToItem(index)
      awaitFrame()
      runCatching { state.relatedFocus.requestFocus() }
    }
    state.restoreRelatedId = null
  }
  LaunchedEffect(relatedRestoreKey, showsRelatedAll, relatedPreview.size) {
    if (relatedRestoreKey == null) {
      restoredRelatedKey = null
      return@LaunchedEffect
    }
    if (!showsRelatedAll || relatedRestoreKey != RELATED_SHOW_ALL_KEY || restoredRelatedKey == relatedRestoreKey) {
      return@LaunchedEffect
    }
    relatedState.scrollToItem(relatedPreview.size)
    awaitFrame()
    restoredRelatedKey = relatedRestoreKey
    runCatching { relatedShowAllFocus.requestFocus() }
  }
  LaunchedEffect(cast, state.restorePersonKey) {
    val wanted = state.restorePersonKey ?: return@LaunchedEffect
    val index = cast.indexOfFirst { personKey(it) == wanted }
    if (index >= 0) {
      castState.scrollToItem(index)
      awaitFrame()
      runCatching { state.personFocus.requestFocus() }
    }
    state.restorePersonKey = null
  }

  // The rows sit on a dark band that fades in above them and runs past the safe margins, so names
  // and the grey roles stay legible over a bright backdrop photo.
  Column(
    verticalArrangement = Arrangement.spacedBy(8.dp),
    // Focus entering any row asks for the first addon row that has only a catalogue, so it is
    // usually there by the time the D-pad reaches it; opening the detail asks for nothing.
    modifier = Modifier
      // A short cast would otherwise end the band, with a visible edge, in the middle of the screen.
      .fillMaxWidth()
      .onFocusChanged { if (it.hasFocus) state.addonRows.onAboveFocused() }
      // A key press moves on: a row still loading no longer takes focus when it arrives. The
      // parent sees the key before the rows, so a Down into a loading row sets it again.
      .onPreviewKeyEvent { event ->
        if (event.type == KeyEventType.KeyDown) state.addonRows.pendingFocus = null
        false
      }
      .drawBehind {
      // The fade stays inside the band: drawn above it, it dimmed the source facts that end
      // just over the cast row.
      val fade = 24.dp.toPx()
      val bleed = 120.dp.toPx()
      drawRect(
        brush = Brush.verticalGradient(
          0f to Tokens.Bg.copy(alpha = 0f),
          fade / (size.height + bleed) to Tokens.Bg.copy(alpha = 0.92f),
          1f to Tokens.Bg.copy(alpha = 0.92f),
          startY = 0f,
          endY = size.height + bleed,
        ),
        topLeft = Offset(-bleed, 0f),
        size = Size(size.width + 2 * bleed, size.height + bleed),
      )
    },
  ) {
    if (cast.isNotEmpty()) {
      Text(
        stringResource(R.string.detail_people),
        color = Tokens.Text,
        fontSize = 14.sp,
        fontWeight = FontWeight.Bold,
      )
      if (cast.isNotEmpty()) {
        Text(
          stringResource(if (cast.any { it.id != null }) R.string.person_hint_tv else R.string.detail_people_hint_tv),
          color = Tokens.Muted,
          fontSize = 9.5.sp,
        )
      }
      if (cast.isNotEmpty()) {
        LazyRow(
          state = castState,
          contentPadding = PaddingValues(horizontal = CardRowInset, vertical = 8.dp),
          horizontalArrangement = Arrangement.spacedBy(16.dp),
          modifier = Modifier
            .testTag(TagTitleExtrasCast)
            .onPreviewKeyEvent { event ->
              if (event.type == KeyEventType.KeyDown) {
                when {
                  event.key == Key.DirectionUp -> {
                    onUpFromRows()
                    true
                  }
                  event.key == Key.DirectionDown && videosShown -> {
                    runCatching { state.videoFocus.requestFocus() }.isSuccess
                  }
                  event.key == Key.DirectionDown && state.focusFilmSeries() -> true
                  event.key == Key.DirectionDown && extras.related.isNotEmpty() ->
                    runCatching { state.relatedFocus.requestFocus() }.isSuccess
                  event.key == Key.DirectionDown -> state.addonRows.focusFirst(follow = true)
                  else -> false
                }
              } else {
                false
              }
            },
        ) {
          itemsIndexed(cast, key = { index, person -> "${person.name}:$index" }) { index, person ->
            PersonCard(
              person = person,
              imageUrl = imageUrl(person.photo),
              onClick = { onPerson(person) },
              modifier = when {
                state.restorePersonKey != null && personKey(person) == state.restorePersonKey ->
                  Modifier.focusRequester(state.personFocus)
                state.restorePersonKey == null && index == 0 ->
                  Modifier.focusRequester(state.castFocus)
                else -> Modifier
              },
            )
          }
        }
      }
    }

    if (videosShown) {
      Text(
        stringResource(R.string.detail_videos),
        color = Tokens.Text,
        fontSize = 14.sp,
        fontWeight = FontWeight.Bold,
      )
      LazyRow(
        contentPadding = PaddingValues(horizontal = CardRowInset, vertical = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(16.dp),
        modifier = Modifier
          .testTag(TagTitleExtrasVideos)
          .onPreviewKeyEvent { event ->
            if (event.type != KeyEventType.KeyDown) return@onPreviewKeyEvent false
            when (event.key) {
              Key.DirectionUp -> {
                if (cast.isNotEmpty()) {
                  runCatching { state.castFocus.requestFocus() }.isSuccess
                } else {
                  onUpFromRows()
                  true
                }
              }
              Key.DirectionDown -> when {
                state.focusFilmSeries() -> true
                extras.related.isNotEmpty() -> runCatching { state.relatedFocus.requestFocus() }.isSuccess
                else -> state.addonRows.focusFirst(follow = true)
              }
              else -> false
            }
          },
      ) {
        itemsIndexed(extras.videos, key = { index, video -> "${video.key}:$index" }) { index, video ->
          VideoCard(
            video = video,
            imageUrl = imageUrl(video.thumbnail),
            onClick = {
              val open = onVideo
              if (open != null) {
                open(video)
              } else {
                runCatching { context.startActivity(videoIntent(video.key)) }
              }
            },
            modifier = if (index == 0) Modifier.focusRequester(state.videoFocus) else Modifier,
          )
        }
      }
    }

    if (filmSeries != null) {
      FilmSeriesRow(
        state = state,
        series = filmSeries,
        imageUrl = imageUrl,
        videosShown = videosShown,
        relatedShown = extras.related.isNotEmpty(),
        onUpFromRows = onUpFromRows,
        onRelated = onRelated,
      )
    }

    if (extras.related.isNotEmpty()) {
      Text(
        stringResource(R.string.detail_related),
        color = Tokens.Text,
        fontSize = 14.sp,
        fontWeight = FontWeight.Bold,
      )
      LazyRow(
        state = relatedState,
        contentPadding = PaddingValues(horizontal = CardRowInset, vertical = 18.dp),
        horizontalArrangement = Arrangement.spacedBy(20.dp),
        modifier = Modifier
          .testTag(TagTitleExtrasRelated)
          .onFocusChanged { if (it.hasFocus) state.addonRows.onAboveFocused() }
          .onPreviewKeyEvent { event ->
            if (event.type == KeyEventType.KeyDown && event.key == Key.DirectionUp) {
              upFromRelated()
            } else if (event.type == KeyEventType.KeyDown && event.key == Key.DirectionDown) {
              extras.addonRows().isNotEmpty() && state.addonRows.focusFirst(follow = true)
            } else {
              false
            }
          },
      ) {
        itemsIndexed(relatedPreview, key = { index, title -> "${title.type}:${title.id}:$index" }) { index, title ->
          val restore = state.restoreRelatedId == title.id
          RelatedCard(
            title = title,
            imageUrl = imageUrl(title.poster),
            onClick = {
              state.restoreSeriesId = null
              onRelated(title)
            },
            modifier = if (restore || (state.restoreRelatedId == null && index == 0)) {
              Modifier.focusRequester(state.relatedFocus)
            } else {
              Modifier
            },
            shape = extras.relatedShape,
          )
        }
        if (showsRelatedAll && relatedMore != null && rowOpener != null) {
          item(key = RELATED_SHOW_ALL_KEY) {
            RelatedShowAllCard(
              more = relatedMore,
              shape = extras.relatedShape,
              onClick = rowOpener,
              modifier = Modifier.focusRequester(relatedShowAllFocus),
            )
          }
        }
      }
    }

    if (extras.addonRows().isNotEmpty()) {
      AddonRows(
        state = state,
        imageUrl = imageUrl,
        onRelated = onRelated,
        onUpFromFirst = { upFromRelated() },
        relatedShown = extras.related.isNotEmpty(),
      )
    }
  }
}

@Composable
private fun RelatedShowAllCard(
  more: RowMoreDto,
  shape: String?,
  onClick: (TitleRowDto, String) -> Unit,
  modifier: Modifier = Modifier,
) {
  val showAll = stringResource(R.string.detail_row_show_all)
  RelatedCard(
    title = RelatedTitleDto(name = showAll),
    imageUrl = null,
    onClick = {
      onClick(
        TitleRowDto(
          kind = "related",
          name = "",
          items = emptyList(),
          more = more,
          shape = shape,
        ),
        RELATED_SHOW_ALL_KEY,
      )
    },
    modifier = modifier,
    shape = shape,
    label = showAll,
    tag = RELATED_SHOW_ALL_KEY,
    face = {
      Icon(
        ShowAllIcon,
        contentDescription = null,
        tint = Tokens.Text,
        modifier = Modifier.align(Alignment.Center).size(40.dp),
      )
    },
  )
}

fun Modifier.downIntoExtras(state: TitleExtrasState): Modifier = onPreviewKeyEvent { event ->
  event.type == KeyEventType.KeyDown && event.key == Key.DirectionDown && state.focusFirst()
}

fun Modifier.scrollToTopOnFocus(state: TitleExtrasState, scope: CoroutineScope): Modifier = onFocusChanged {
  if (it.hasFocus) scope.launch { state.scroll.animateScrollTo(0) }
}

/** The source's name on the "Will play" row: its group, else a local file's name, else its own name. */
internal fun willPlayName(stream: StreamDto, unknownProviderLabel: String = UNKNOWN_MEDIA_SERVER_LABEL): String? =
  sourceGroupName(stream, unknownProviderLabel)
    ?: stream.behaviorHints?.filename?.takeIf { Streams.isLocalStream(stream) && it.isNotBlank() }
    ?: stream.name?.takeIf { it.isNotBlank() }

/** The "Will play" text without the version count: the same words wherever a chosen source is named. */
internal fun willPlayText(stream: StreamDto, unknownProviderLabel: String = UNKNOWN_MEDIA_SERVER_LABEL): String =
  listOfNotNull(willPlayName(stream, unknownProviderLabel), formatSize(Streams.streamSize(stream))).joinToString(" · ")

@Composable
fun TitleTechBlock(
  stream: StreamDto,
  modifier: Modifier = Modifier,
  uiLanguage: String? = null,
  titleLanguage: String? = null,
  versionCount: Int = 0,
  inspection: SourceInspection? = null,
  preferredLanguage: String? = null,
) {
  val locale = uiLanguage?.takeIf { it.isNotBlank() }?.let(::Locale) ?: LocalConfiguration.current.locales[0]
  val unknownProviderLabel = stringResource(R.string.media_server_provider_unknown)
  val source = listOfNotNull(
    willPlayName(stream, unknownProviderLabel),
    formatSize(Streams.streamSize(stream)),
    versionCount.takeIf { it > 0 }?.let {
      pluralStringResource(R.plurals.media_server_versions_available, it, it.toString())
    },
  ).joinToString(" · ")
  val facts = stream.videoFacts
  val releaseText = stream.behaviorHints?.filename ?: stream.title ?: stream.name
  val tracks = (inspection as? SourceInspection.Done)?.tracks
  val resolution = videoResolution(facts?.heightPixels, releaseText) ?: tracks?.videoHeight?.let { "${it}p" }
  val videoTags = listOfNotNull(
    when (facts?.range) {
      "hdr" -> "HDR10"
      "dolbyVision" -> "Dolby Vision"
      else -> null
    },
    when (facts?.codec) {
      "h264" -> "H.264"
      "hevc" -> "HEVC"
      "av1" -> "AV1"
      else -> null
    },
  )
  val listedAudio = if (stream.audioLanguages.isNotEmpty()) {
    stream.audioLanguages
  } else {
    Streams.streamLanguages(stream, titleLanguage)
  }
  val audioLanguages = listedAudio.map { languageName(it, locale) }.distinct()
  // What the server read out of a library file beats what its name advertises.
  val channelsPattern = stringResource(R.string.sources_audio_channels)
  val audioTag = audioFactsText(stream.audioFacts, channelsPattern)
    ?: audioFormat(Streams.streamText(stream)).takeIf { it.isNotEmpty() }
    ?: audioFactsText(tracks?.audioFacts, channelsPattern)
  val fileName = stream.behaviorHints?.filename?.takeIf { it.isNotBlank() && it != willPlayName(stream, unknownProviderLabel) }
  val subtitles = stream.subtitleLanguages.map { languageName(it, locale) }.distinct()
  val checkedAudio = tracks?.takeIf { it.audioKnown }
  val checkedSubtitles = tracks?.takeIf { it.subtitlesKnown && it.subtitles.isNotEmpty() }
  val checking = inspection == SourceInspection.Checking
  val noSubtitleTracks = tracks?.noSubtitleTracks == true
  val preferred = preferredLanguage?.takeIf { it.isNotBlank() }
  val missingPreferred = if (checkedAudio != null && preferred != null &&
    listedAudio.contains(preferred) && !checkedAudio.audio.contains(preferred)
  ) preferred else null
  // The file was read but names no language: the release name's guess stays, marked as one.
  val audioUntagged = tracks?.audioUntagged == true
  val hasAudio = audioLanguages.isNotEmpty() || audioTag != null || checkedAudio != null || audioUntagged
  val hasSubtitles = subtitles.isNotEmpty() || checkedSubtitles != null || noSubtitleTracks
  val rows = listOf(
    source.takeIf { it.isNotBlank() },
    resolution,
    audioLanguages.takeIf { hasAudio }.then(audioTag),
    subtitles.takeIf { hasSubtitles },
    fileName,
  )
  if (rows.all { it == null } && !checking) return

  Column(
    modifier
      .semantics(mergeDescendants = true) {}
      .testTag(TagTitleTech),
    verticalArrangement = Arrangement.spacedBy(4.dp),
  ) {
    source.takeIf { it.isNotBlank() }?.let {
      TechRow(stringResource(R.string.detail_will_play), it)
    }
    if (resolution != null || videoTags.isNotEmpty()) {
      TechRow(stringResource(R.string.detail_tech_video), resolution.orEmpty(), videoTags.map { TechTag(it) })
    }
    if (hasAudio || checking) {
      val tags = if (checkedAudio != null) {
        listOfNotNull(
          audioTag?.let { TechTag(it) },
          TechTag("✓ " + stringResource(R.string.detail_tech_from_file), TechTagTone.Verified),
          missingPreferred?.let {
            TechTag(
              stringResource(R.string.detail_tech_missing_language, languageName(it, locale)),
              TechTagTone.Missing,
            )
          },
        )
      } else {
        listOfNotNull(audioTag?.let { TechTag(it) })
      }
      TechRow(
        stringResource(R.string.detail_tech_audio),
        checkedAudio?.audio?.map { languageName(it, locale) }?.joinToString(", ") ?: audioLanguages.joinToString(", "),
        tags,
        note = when {
          checking -> stringResource(R.string.sources_probing)
          audioUntagged -> stringResource(R.string.detail_tech_language_unknown)
          else -> null
        },
      )
    }
    if (checkedSubtitles != null) {
      TechRow(
        stringResource(R.string.detail_tech_subtitles),
        checkedSubtitles.subtitles.map { languageName(it, locale) }.joinToString(", "),
        listOf(TechTag("✓ " + stringResource(R.string.detail_tech_from_file), TechTagTone.Verified)),
      )
    } else if (noSubtitleTracks) {
      TechRow(stringResource(R.string.detail_tech_subtitles), stringResource(R.string.detail_tech_none_in_file))
    } else if (subtitles.isNotEmpty()) {
      TechRow(stringResource(R.string.detail_tech_subtitles), subtitles.joinToString(", "))
    }
    fileName?.let { TechRow(stringResource(R.string.detail_tech_file), it) }
  }
}

internal enum class TechTagTone { Neutral, Verified, Missing }

internal data class TechTag(val text: String, val tone: TechTagTone = TechTagTone.Neutral)

@Composable
private fun TechRow(
  label: String,
  value: String,
  tags: List<TechTag> = emptyList(),
  note: String? = null,
) {
  Row(horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
    Text(
      label,
      color = Tokens.Muted,
      fontSize = 10.sp,
      fontWeight = FontWeight.Bold,
      // A longer language pushes its value aside rather than breaking a word over three lines.
      maxLines = 1,
      modifier = Modifier.widthIn(min = 82.dp),
    )
    Row(horizontalArrangement = Arrangement.spacedBy(7.dp), verticalAlignment = Alignment.CenterVertically) {
      if (value.isNotEmpty()) Text(value, color = Tokens.Text.copy(alpha = 0.88f), fontSize = 10.5.sp)
      tags.forEach { tag ->
        Text(
          tag.text,
          color = when (tag.tone) {
            TechTagTone.Neutral -> Tokens.Text
            TechTagTone.Verified -> Tokens.Green
            TechTagTone.Missing -> Tokens.Gold
          },
          fontSize = 8.5.sp,
          fontWeight = FontWeight.Black,
          modifier = Modifier
            .clip(RoundedCornerShape(4.dp))
            .background(
              when (tag.tone) {
                TechTagTone.Neutral -> Tokens.Panel2
                TechTagTone.Verified -> Tokens.Green.copy(alpha = 0.14f)
                TechTagTone.Missing -> Tokens.Gold.copy(alpha = 0.14f)
              },
            )
            .padding(horizontal = 5.dp, vertical = 2.dp),
        )
      }
      note?.let {
        Text(it, color = Tokens.Muted, fontSize = 10.sp, fontStyle = FontStyle.Italic)
      }
    }
  }
}

private fun List<String>?.then(tag: String?): List<String>? =
  if (this.isNullOrEmpty() && tag == null) null else this.orEmpty() + listOfNotNull(tag)

private fun languageName(code: String, locale: Locale): String {
  val trimmed = code.trim()
  if (trimmed.isBlank()) return ""
  if (trimmed.length !in 2..3) return trimmed
  return runCatching { Locale(trimmed).getDisplayLanguage(locale) }
    .getOrNull()
    ?.takeIf { it.isNotBlank() && it != trimmed }
    ?.replaceFirstChar { if (it.isLowerCase()) it.titlecase(locale) else it.toString() }
    ?: trimmed.uppercase(locale)
}

/** The picture's height: the usual names from 720 lines up, the exact count below them, and the
 *  name a release advertises when nothing was read from the file. */
internal fun videoResolution(heightPixels: Int?, releaseText: String?): String? {
  val height = heightPixels ?: 0
  return when {
    height >= 2_000 -> "2160p"
    height >= 1_000 -> "1080p"
    height >= 700 -> "720p"
    height > 0 -> "${height}p"
    else -> releaseText?.let { text ->
      // The scan letter stays: 1080i is an interlaced broadcast, not 1080p.
      Regex("\\b(2160|1440|1080|720|576|480)([pi])\\b", RegexOption.IGNORE_CASE).find(text)
        ?.let { "${it.groupValues[1]}${it.groupValues[2].lowercase()}" }
        ?: "2160p".takeIf { Regex("\\b(4k|uhd)\\b", RegexOption.IGNORE_CASE).containsMatchIn(text) }
    }
  }
}

private val READ_AUDIO_CODECS = mapOf(
  "aac" to "AAC", "ac3" to "DD", "eac3" to "DD+", "dts" to "DTS",
  "truehd" to "TrueHD", "opus" to "Opus", "flac" to "FLAC", "mp3" to "MP3",
)
private val CHANNEL_LAYOUTS = mapOf(1 to "1.0", 2 to "2.0", 6 to "5.1", 8 to "7.1")

/** The web's `audioFactsText`: the read codec and channel layout; [channelsPattern] (`%1$s ch`) names an odd count. */
internal fun audioFactsText(facts: AudioFactsDto?, channelsPattern: String): String? {
  if (facts == null) return null
  val channels = facts.channels?.takeIf { it > 0 }?.let { CHANNEL_LAYOUTS[it] ?: channelsPattern.format(it) }
  return listOfNotNull(facts.codec?.let { READ_AUDIO_CODECS[it] }, channels).joinToString(" ").ifEmpty { null }
}

internal fun audioFormat(text: String): String {
  val channels = Regex("(?<!\\d)(7[.,]1|5[.,]1|2[.,]0)(?!\\d)")
    .find(text)
    ?.groupValues
    ?.get(1)
    ?.replace(',', '.')
  val normalized = text.lowercase(Locale.US)
    .replace(Regex("[._-]+"), " ")
    .replace(Regex("\\s+"), " ")
  val compact = normalized.replace(" ", "")
  val format = when {
    "atmos" in compact -> "Atmos"
    "truehd" in compact -> "TrueHD"
    "dtshdma" in compact -> "DTS-HD MA"
    "dtshd" in compact -> "DTS-HD"
    Regex("\\bdts\\b").containsMatchIn(normalized) -> "DTS"
    "dd+" in compact || "ddp" in compact || "eac3" in compact -> "DD+"
    Regex("\\bdd\\b").containsMatchIn(normalized) || "dd5" in compact || "dd2" in compact -> "DD"
    "ac3" in compact -> "DD"
    "aac" in compact -> "AAC"
    "flac" in compact -> "FLAC"
    "opus" in compact -> "Opus"
    else -> null
  }
  return listOfNotNull(format, channels).joinToString(" ")
}

internal fun videoIntent(key: String): Intent =
  Intent(Intent.ACTION_VIEW, Uri.parse("https://www.youtube.com/watch?v=$key"))

@Composable
private fun VideoCard(
  video: TitleVideoDto,
  imageUrl: String?,
  onClick: () -> Unit,
  modifier: Modifier = Modifier,
) {
  var focused by remember { mutableStateOf(false) }
  var failed by remember(imageUrl) { mutableStateOf(false) }
  val scale by animateFloatAsState(if (focused) 1.06f else 1f, label = "video-card-scale")
  val shape = RoundedCornerShape(10.dp)
  Column(Modifier.width(168.dp)) {
    Surface(
      onClick = onClick,
      modifier = modifier
        .width(168.dp)
        .aspectRatio(16f / 9f)
        .graphicsLayer {
          scaleX = scale
          scaleY = scale
          transformOrigin = TransformOrigin(0.5f, 0f)
        }
        .testTag(videoCardTag(video.key))
        .onFocusChanged { focused = it.isFocused },
      shape = ClickableSurfaceDefaults.shape(shape),
      scale = ClickableSurfaceDefaults.scale(focusedScale = 1f),
      glow = ClickableSurfaceDefaults.glow(focusedGlow = Glow(Tokens.Accent2.copy(alpha = 0.35f), 18.dp)),
      border = ClickableSurfaceDefaults.border(
        border = Border.None,
        focusedBorder = Border(BorderStroke(2.dp, Tokens.Accent2), shape = shape),
      ),
      colors = ClickableSurfaceDefaults.colors(
        containerColor = Tokens.Panel2,
        focusedContainerColor = Tokens.Panel2,
      ),
    ) {
      Box(Modifier.fillMaxSize().background(Tokens.Panel2)) {
        if (imageUrl != null && !failed) {
          AsyncImage(
            model = imageUrl,
            contentDescription = null,
            imageLoader = sessionImageLoader(),
            contentScale = ContentScale.Crop,
            onError = { failed = true },
            modifier = Modifier.fillMaxSize(),
          )
        }
        if (imageUrl == null || failed) {
          Text(
            video.name,
            color = Tokens.Text,
            fontSize = 10.5.sp,
            fontWeight = FontWeight.Bold,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.align(Alignment.Center).padding(8.dp),
          )
        }
      }
    }
    Spacer(Modifier.height(7.dp))
    Text(
      video.name,
      color = if (focused) Tokens.Text else Tokens.Text.copy(alpha = 0.82f),
      fontSize = 10.5.sp,
      fontWeight = FontWeight.SemiBold,
      maxLines = 1,
      overflow = TextOverflow.Ellipsis,
      modifier = Modifier.fillMaxWidth(),
    )
    Text(
      videoKindLabel(video.kind),
      color = Tokens.Muted,
      fontSize = 9.5.sp,
      maxLines = 1,
      overflow = TextOverflow.Ellipsis,
      modifier = Modifier.fillMaxWidth(),
    )
  }
}

@Composable
private fun videoKindLabel(kind: String): String = when (kind) {
  "trailer" -> stringResource(R.string.detail_video_trailer)
  "teaser" -> stringResource(R.string.detail_video_teaser)
  "clip" -> stringResource(R.string.detail_video_clip)
  "featurette" -> stringResource(R.string.detail_video_featurette)
  "behindTheScenes" -> stringResource(R.string.detail_video_behind_the_scenes)
  else -> kind
}

@Composable
private fun PersonCard(
  person: TitlePersonDto,
  imageUrl: String?,
  onClick: () -> Unit,
  modifier: Modifier = Modifier,
) {
  var focused by remember { mutableStateOf(false) }
  var failed by remember(imageUrl) { mutableStateOf(false) }
  val scale by animateFloatAsState(if (focused) 1.08f else 1f, label = "person-card-scale")
  Column(
    modifier = Modifier.width(82.dp),
    horizontalAlignment = Alignment.CenterHorizontally,
  ) {
    Surface(
      onClick = onClick,
      modifier = modifier
        .size(58.dp)
        .graphicsLayer {
          scaleX = scale
          scaleY = scale
          transformOrigin = TransformOrigin(0.5f, 0f)
        }
        .testTag(titlePersonTag(person.name))
        .onFocusChanged { focused = it.isFocused },
      shape = ClickableSurfaceDefaults.shape(CircleShape),
      // The card scales itself from its top edge; the Surface's own centred focus scale on top of
      // that grew it down over its caption.
      scale = ClickableSurfaceDefaults.scale(focusedScale = 1f),
      glow = ClickableSurfaceDefaults.glow(focusedGlow = Glow(Tokens.Accent2.copy(alpha = 0.35f), 18.dp)),
      border = ClickableSurfaceDefaults.border(
        border = Border.None,
        focusedBorder = Border(BorderStroke(2.dp, Tokens.Accent2), shape = CircleShape),
      ),
      colors = ClickableSurfaceDefaults.colors(
        containerColor = Tokens.Panel2,
        focusedContainerColor = Tokens.Panel2,
      ),
    ) {
      Box(Modifier.fillMaxSize().background(Tokens.Panel2), contentAlignment = Alignment.Center) {
        if (imageUrl != null && !failed) {
          AsyncImage(
            model = imageUrl,
            contentDescription = null,
            imageLoader = sessionImageLoader(),
            contentScale = ContentScale.Crop,
            onError = { failed = true },
            modifier = Modifier.fillMaxSize(),
          )
        } else {
          Text(
            initials(person.name),
            color = Tokens.Text,
            fontSize = 15.sp,
            fontWeight = FontWeight.ExtraBold,
          )
        }
      }
    }
    Spacer(Modifier.height(6.dp))
    Text(
      person.name,
      color = if (focused) Tokens.Text else Tokens.Text.copy(alpha = 0.82f),
      fontSize = 10.5.sp,
      lineHeight = 13.sp,
      fontWeight = FontWeight.SemiBold,
      textAlign = TextAlign.Center,
      maxLines = 2,
      overflow = TextOverflow.Ellipsis,
      modifier = Modifier.fillMaxWidth(),
    )
    person.character?.trim()?.takeIf { it.isNotEmpty() }?.let { character ->
      Text(
        character,
        color = Tokens.Muted,
        fontSize = 9.5.sp,
        textAlign = TextAlign.Center,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
        modifier = Modifier.fillMaxWidth(),
      )
    }
  }
}

@Composable
internal fun RelatedCard(
  title: RelatedTitleDto,
  imageUrl: String?,
  onClick: () -> Unit,
  modifier: Modifier = Modifier,
  shape: String? = null,
  label: String = title.name,
  tag: String = relatedTitleTag(title.id),
  /** Drawn on a card without a picture in place of the name repeated inside it. */
  face: (@Composable androidx.compose.foundation.layout.BoxScope.() -> Unit)? = null,
) {
  var focused by remember { mutableStateOf(false) }
  val scale by animateFloatAsState(if (focused) 1.06f else 1f, label = "related-card-scale")
  val cardShape = RoundedCornerShape(10.dp)
  val libraryLabel = stringResource(R.string.detail_in_library)
  val cardWidth = if (shape == "landscape") 168.dp else 110.dp
  val cardSize = when (shape) {
    "landscape" -> Modifier.aspectRatio(16f / 9f)
    "square" -> Modifier.height(110.dp)
    else -> Modifier.height(165.dp)
  }
  Column(Modifier.width(cardWidth)) {
    Surface(
      onClick = onClick,
      modifier = modifier
        .width(cardWidth)
        .then(cardSize)
        .graphicsLayer {
          scaleX = scale
          scaleY = scale
          transformOrigin = TransformOrigin(0.5f, 0f)
        }
        .testTag(tag)
        .onFocusChanged { focused = it.isFocused },
      shape = ClickableSurfaceDefaults.shape(cardShape),
      // The card scales itself from its top edge; the Surface's own centred focus scale on top of
      // that grew it down over its caption.
      scale = ClickableSurfaceDefaults.scale(focusedScale = 1f),
      glow = ClickableSurfaceDefaults.glow(focusedGlow = Glow(Tokens.Accent2.copy(alpha = 0.35f), 18.dp)),
      border = ClickableSurfaceDefaults.border(
        border = Border.None,
        focusedBorder = Border(BorderStroke(2.dp, Tokens.Accent2), shape = cardShape),
      ),
      colors = ClickableSurfaceDefaults.colors(
        containerColor = Tokens.Panel2,
        focusedContainerColor = Tokens.Panel2,
      ),
    ) {
      Box(Modifier.fillMaxSize()) {
        if (imageUrl != null) {
          AsyncImage(
            model = imageUrl,
            contentDescription = null,
            imageLoader = sessionImageLoader(),
            contentScale = ContentScale.Crop,
            modifier = Modifier.fillMaxSize(),
          )
        } else if (face != null) {
          face()
        } else {
          Text(
            label,
            color = Tokens.Text,
            fontSize = 11.sp,
            fontWeight = FontWeight.Bold,
            modifier = Modifier.align(Alignment.BottomStart).padding(8.dp),
          )
        }
      }
    }
    Spacer(Modifier.height(14.dp))
    Text(
      label,
      color = if (focused) Tokens.Text else Tokens.Text.copy(alpha = 0.82f),
      fontSize = 10.5.sp,
      fontWeight = FontWeight.SemiBold,
      maxLines = 1,
      overflow = TextOverflow.Ellipsis,
      modifier = Modifier.fillMaxWidth(),
    )
    listOfNotNull(
      title.year?.trim()?.takeIf { it.isNotEmpty() }?.let { it to Tokens.Muted },
      if (title.inLibrary) libraryLabel to Tokens.Green else null,
    ).forEach { (line, colour) ->
      Text(
        line,
        color = colour,
        fontSize = 9.5.sp,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
        modifier = Modifier.fillMaxWidth(),
      )
    }
  }
}

@Composable
private fun TitleExtrasSkeleton() {
  Column(
    modifier = Modifier.testTag(TagTitleExtrasSkeleton),
    verticalArrangement = Arrangement.spacedBy(10.dp),
  ) {
    Box(Modifier.width(132.dp).height(14.dp).clip(RoundedCornerShape(4.dp)).background(Tokens.Panel2))
    Row(horizontalArrangement = Arrangement.spacedBy(16.dp)) {
      repeat(5) {
        Box(Modifier.size(58.dp).clip(CircleShape).background(Tokens.Panel2))
      }
    }
    Box(Modifier.width(116.dp).height(14.dp).clip(RoundedCornerShape(4.dp)).background(Tokens.Panel2))
    Row(horizontalArrangement = Arrangement.spacedBy(20.dp)) {
      repeat(3) {
        Box(Modifier.width(110.dp).height(165.dp).clip(RoundedCornerShape(10.dp)).background(Tokens.Panel2))
      }
    }
  }
}

internal fun initials(name: String): String = name.trim().split(Regex("\\s+"))
  .filter { it.isNotEmpty() }
  .take(2)
  .mapNotNull { it.firstOrNull()?.uppercaseChar() }
  .joinToString("")

internal fun languageCode(value: String?): String =
  value.orEmpty().trim().substringBefore('-').substringBefore('_').lowercase(Locale.US)

internal fun parseReleaseTime(value: String?): Long? {
  val text = value?.trim()?.takeIf { it.isNotEmpty() } ?: return null
  return listOf("yyyy-MM-dd'T'HH:mm:ss.SSSX", "yyyy-MM-dd'T'HH:mm:ssX").firstNotNullOfOrNull { pattern ->
    runCatching { SimpleDateFormat(pattern, Locale.US).parse(text)?.time }.getOrNull()
  }
}
