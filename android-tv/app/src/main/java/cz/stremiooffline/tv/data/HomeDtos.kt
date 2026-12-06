package cz.stremiooffline.tv.data

import cz.stremiooffline.tv.episodeCode
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject

/** One entry of `HomeResponse.order`: the row id and, for a catalogue or list row, its own title. */
@Serializable
data class HomeOrderEntry(val id: String = "", val title: String? = null) {
  val catalog: Boolean get() = id.startsWith("catalog:")
}

/** One row of `GET /api/home`. `items` stays unparsed so an unknown card kind is skipped. */
@Serializable
data class HomeRowDto(
  val status: String = "ok",
  val items: List<JsonObject> = emptyList(),
  val hasMore: Boolean = false,
  val title: String? = null,
  val total: Int? = null,
  val partial: Boolean = false,
)

/** One row `GET /api/home/layout` offers: its id, what it is, what it is called and whether
 *  Home draws it now. A row the account never placed is offered with `added = false`. */
@Serializable
data class HomeLayoutEntryDto(
  val id: String = "",
  val kind: String = "builtin",
  val label: String = "",
  val shown: Boolean = true,
  val position: Int = 0,
  val added: Boolean = true,
)

/** The account's own arrangement: the row order, the rows it hid and the extra feeds it added. */
@Serializable
data class HomeLayoutDto(
  val order: List<String> = emptyList(),
  val hidden: List<String> = emptyList(),
  val feeds: List<String> = emptyList(),
)

/** `GET /api/home/layout`: every row the account may arrange plus its current arrangement. */
@Serializable
data class HomeLayoutResponseDto(
  val rows: List<HomeLayoutEntryDto> = emptyList(),
  val layout: HomeLayoutDto = HomeLayoutDto(),
)

/** The layout JSON, with defaults kept: the server refuses a body that drops any of the three
 *  arrays, so an empty one has to travel too. */
val HomeLayoutJson: Json = Json { ignoreUnknownKeys = true; encodeDefaults = true }

@Serializable
data class HomeResponseDto(
  val generatedAt: String = "",
  val order: List<HomeOrderEntry> = emptyList(),
  val rows: Map<String, HomeRowDto> = emptyMap(),
)

/** The stored watch position the Home cards carry. */
@Serializable
data class HomeProgress(val position: Double = 0.0, val duration: Double = 0.0)

/** The catalogue title a card or a favourite stands for: the type and the id a detail is opened
 *  with. The server names it `identity` on a resume card and `title` on a favourite. */
@Serializable
data class TitleRefDto(val type: String = "movie", val id: String = "")

/**
 * One card of a Home row, the way `server/src/home.ts` shapes it. `confirm` and anything the app
 * does not model decode to nothing and are skipped.
 */
@Serializable
sealed interface HomeCard {
  val key: String
  val poster: String?
  val wide: String?

  @Serializable
  @SerialName("resume-file")
  data class ResumeFile(
    override val key: String,
    val title: String = "",
    val subtitle: String? = null,
    override val poster: String? = null,
    override val wide: String? = null,
    val path: String = "",
    val progress: HomeProgress? = null,
    val season: Int? = null,
    val episode: Int? = null,
    /** The title the file is bound to, when the catalogue can name it. */
    val identity: TitleRefDto? = null,
    val updatedAt: String? = null,
    /** Every stored key this card stands for; the detail forgets them together. */
    val forgetKeys: List<String> = emptyList(),
    /** The show an episode belongs to and the episode's own name, as the server split them. */
    val series: String? = null,
    val episodeName: String? = null,
  ) : HomeCard

  @Serializable
  @SerialName("resume-catalogue")
  data class ResumeCatalogue(
    override val key: String,
    val title: String = "",
    override val poster: String? = null,
    override val wide: String? = null,
    val type: String = "movie",
    val id: String = "",
    val name: String = "",
    val season: Int? = null,
    val episode: Int? = null,
    val progress: HomeProgress? = null,
    val pending: Boolean = false,
    val updatedAt: String? = null,
    /** The library file that wrote the position, when it is a video: the card plays that file. */
    val path: String? = null,
    val forgetKeys: List<String> = emptyList(),
    /** The show an episode belongs to and the episode's own name, as the server split them. */
    val series: String? = null,
    val episodeName: String? = null,
    /** The source that wrote the position, so the detail starts the same one. */
    val stableKey: String? = null,
    /** The media-server version that wrote the position, when one did. */
    val remote: ResumeWriterDto? = null,
  ) : HomeCard

  @Serializable
  @SerialName("completed")
  data class Completed(
    override val key: String,
    val title: String = "",
    override val poster: String? = null,
    override val wide: String? = null,
    val path: String = "",
    val season: Int? = null,
    val episode: Int? = null,
    /** The show an episode belongs to and the episode's own name, as the server split them. */
    val series: String? = null,
    val episodeName: String? = null,
  ) : HomeCard

  @Serializable
  @SerialName("favorite")
  data class Favorite(
    override val key: String,
    val path: String = "",
    val itemKind: String = "file",
    val label: String = "",
    override val poster: String? = null,
    override val wide: String? = null,
    /** The title the copy is bound to, when it is: OK opens that title's detail. */
    val title: TitleRefDto? = null,
  ) : HomeCard

  @Serializable
  @SerialName("favorite-catalogue")
  data class FavoriteCatalogue(
    override val key: String,
    val type: String = "movie",
    val id: String = "",
    val name: String = "",
    override val poster: String? = null,
    override val wide: String? = null,
    val year: String? = null,
  ) : HomeCard

  @Serializable
  @SerialName("recent")
  data class Recent(
    override val key: String,
    val path: String = "",
    val label: String = "",
    override val poster: String? = null,
    override val wide: String? = null,
    val season: Int? = null,
    val episode: Int? = null,
    /** The show an episode belongs to and the episode's own name, as the server split them. */
    val series: String? = null,
    val episodeName: String? = null,
  ) : HomeCard

  @Serializable
  @SerialName("episode")
  data class Episode(
    override val key: String,
    val type: String = "series",
    val metaId: String = "",
    val name: String = "",
    override val poster: String? = null,
    override val wide: String? = null,
    val season: Int? = null,
    val episode: Int? = null,
    val title: String? = null,
  ) : HomeCard

  @Serializable
  @SerialName("discovery")
  data class Discovery(
    override val key: String,
    val type: String = "movie",
    val id: String = "",
    val name: String = "",
    val title: String = "",
    override val poster: String? = null,
    override val wide: String? = null,
    val year: String? = null,
  ) : HomeCard

  @Serializable
  @SerialName("list-title")
  data class ListTitle(
    override val key: String,
    val type: String = "movie",
    val id: String = "",
    val name: String = "",
    val title: String = "",
    override val poster: String? = null,
    override val wide: String? = null,
    val year: String? = null,
    val available: List<String> = emptyList(),
    val local: ListTitleLocal? = null,
    val remote: ListTitleRemote? = null,
  ) : HomeCard

  @Serializable
  @SerialName("tonight")
  data class Tonight(
    override val key: String,
    val path: String = "",
    val itemKind: String = "file",
    val label: String = "",
    val year: String? = null,
    override val poster: String? = null,
    override val wide: String? = null,
    /** The catalogue title the library record names, when it names one: OK opens that title. */
    val title: TitleRefDto? = null,
  ) : HomeCard

  /** One card backed by a remote media-server item: no local path and no catalogue id. */
  @Serializable
  @SerialName("remote")
  data class Remote(
    override val key: String,
    val title: String = "",
    val provider: String = "",
    val libraryId: String = "",
    val libraryName: String = "",
    val itemId: String = "",
    val itemType: String = "movie",
    val mediaSourceId: String? = null,
    val season: Int? = null,
    val episode: Int? = null,
    override val poster: String? = null,
    override val wide: String? = null,
    val progress: HomeProgress? = null,
    /** The title the item stands for, when the provider named one. */
    val identity: TitleRefDto? = null,
    /** The local keys a merged card stands for, when it won one. */
    val forgetKeys: List<String> = emptyList(),
    val updatedAt: String? = null,
    /** The show an episode belongs to and the episode's own name, as the server split them. */
    val series: String? = null,
    val episodeName: String? = null,
  ) : HomeCard
}

@Serializable
data class ListTitleLocal(
  val path: String = "",
  val itemKind: String = "file",
  val libraryId: String = "",
)

@Serializable
data class ListTitleRemote(
  val provider: String = "",
  val libraryId: String = "",
  val itemId: String = "",
  val itemType: String = "movie",
)

/** True for the cards the server draws wide; the rest are posters. */
val HomeCard.isWideKind: Boolean
  get() = this is HomeCard.ResumeFile || this is HomeCard.ResumeCatalogue || this is HomeCard.Episode ||
    (this is HomeCard.Remote && itemType == "episode")

/** Whether the row draws this card wide: every card of Continue watching is, whatever its kind. */
fun HomeCard.drawnWide(rowId: String): Boolean = rowId == "resume" || isWideKind

/** The card's display title, exactly as the web's `titleOf` picks it. */
/** The show and episode name the server gave an episode card, when it could tell them apart. */
private val HomeCard.naming: Pair<String, String?>? get() = when (this) {
  is HomeCard.ResumeFile -> series?.let { it to episodeName }
  is HomeCard.ResumeCatalogue -> series?.let { it to episodeName }
  is HomeCard.Completed -> series?.let { it to episodeName }
  is HomeCard.Recent -> series?.let { it to episodeName }
  is HomeCard.Remote -> series?.let { it to episodeName }
  else -> null
}

/** The episode's own name, beside its numbering under a card titled by its show. */
val HomeCard.episodeNameText: String? get() = naming?.second

val HomeCard.displayTitle: String
  get() = naming?.first ?: when (this) {
    is HomeCard.Favorite -> label
    is HomeCard.FavoriteCatalogue -> name
    is HomeCard.Recent -> label
    is HomeCard.Tonight -> label
    is HomeCard.Episode -> name
    is HomeCard.Discovery -> name
    is HomeCard.ListTitle -> name
    is HomeCard.ResumeFile -> title
    is HomeCard.ResumeCatalogue -> title
    is HomeCard.Completed -> title
    is HomeCard.Remote -> title
  }

/** The season/episode pair a card carries, when it carries one. */
val HomeCard.seasonEpisode: Pair<Int?, Int?>
  get() = when (this) {
    is HomeCard.ResumeFile -> season to episode
    is HomeCard.ResumeCatalogue -> season to episode
    is HomeCard.Completed -> season to episode
    is HomeCard.Recent -> season to episode
    is HomeCard.Episode -> season to episode
    is HomeCard.Remote -> season to episode
    else -> null to null
  }

/** The card's episode label, or nothing when it has no pair of numbers. */
val HomeCard.episodeCodeText: String?
  get() = seasonEpisode.let { (season, episode) -> episodeCode(season, episode) }

/** The year a card carries, for the discovery and tonight kinds. */
val HomeCard.yearText: String?
  get() = when (this) {
    is HomeCard.Discovery -> year
    is HomeCard.ListTitle -> year
    is HomeCard.Tonight -> year
    is HomeCard.FavoriteCatalogue -> year
    else -> null
  }

/** The image a poster-shaped tile draws: its poster, else its wide art. */
val HomeCard.posterImage: String? get() = poster ?: wide

/** The image a wide tile or the backdrop draws: its wide art, else its poster. */
val HomeCard.wideImage: String? get() = wide ?: poster

/** The library path a card points at, when it has one. */
val HomeCard.libraryPath: String?
  get() = when (this) {
    is HomeCard.ResumeFile -> path
    is HomeCard.Completed -> path
    is HomeCard.Favorite -> path
    is HomeCard.Recent -> path
    is HomeCard.Tonight -> path
    else -> null
  }

/** The card's stored progress, or nothing for a pending next episode. */
val HomeCard.progressFraction: Float?
  get() {
    val progress = when (this) {
      is HomeCard.ResumeFile -> progress
      is HomeCard.ResumeCatalogue -> if (pending) null else progress
      is HomeCard.Remote -> progress
      else -> null
    } ?: return null
    if (progress.duration <= 0) return 0f
    return (progress.position / progress.duration).toFloat().coerceIn(0f, 1f)
  }

/** The Home JSON with `kind` as the discriminator; a card of an unknown kind decodes to null. */
/** The media-server version a Continue watching catalogue card was written from. */
@Serializable
data class ResumeWriterDto(val libraryId: String, val itemId: String, val mediaSourceId: String? = null)

val HomeCardsJson: Json = Json { classDiscriminator = "kind"; ignoreUnknownKeys = true }

/** Decodes one row's cards, dropping the unknown kinds rather than failing the row. */
fun homeCards(row: HomeRowDto, json: Json = HomeCardsJson): List<HomeCard> =
  row.items.mapNotNull { runCatching { json.decodeFromJsonElement(HomeCard.serializer(), it) }.getOrNull() }

enum class HomeRowStatus { Ok, Error }

/** One decoded Home row: its status, the cards that survived decoding and its flags. */
data class HomeRow(
  val status: HomeRowStatus,
  val items: List<HomeCard>,
  val hasMore: Boolean,
  val partial: Boolean,
)

fun decodeHomeRow(row: HomeRowDto, json: Json = HomeCardsJson): HomeRow = HomeRow(
  status = if (row.status == "error") HomeRowStatus.Error else HomeRowStatus.Ok,
  items = homeCards(row, json),
  hasMore = row.hasMore,
  partial = row.partial,
)
