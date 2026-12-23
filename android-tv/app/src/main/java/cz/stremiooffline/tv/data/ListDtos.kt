package cz.stremiooffline.tv.data

import kotlinx.serialization.Serializable

@Serializable
data class ListOwner(val id: String = "", val name: String = "")

@Serializable
data class ListShare(val id: String = "", val name: String = "")

@Serializable
data class ListSource(
  val kind: String = "",
  val url: String = "",
  val syncedAt: String? = null,
  val error: String? = null,
  val truncated: Boolean? = null,
)

@Serializable
data class ListSummary(
  val id: String = "",
  val name: String = "",
  val description: String? = null,
  val sort: String = "manual",
  val own: Boolean = false,
  val editable: Boolean? = null,
  val owner: ListOwner = ListOwner(),
  val pinned: Boolean = false,
  val count: Int = 0,
  val posters: List<String> = emptyList(),
  val updatedAt: String = "",
  val shares: List<ListShare>? = null,
  val source: ListSource? = null,
)

@Serializable
data class ListItemView(
  val type: String = "movie",
  val id: String = "",
  val name: String = "",
  val year: String? = null,
  val poster: String? = null,
  val addedAt: String = "",
  val available: List<String> = emptyList(),
)

@Serializable
data class ListsResponse(
  val lists: List<ListSummary> = emptyList(),
  val available: Boolean = true,
)

@Serializable
data class ListResponse(
  val list: ListSummary = ListSummary(),
  val items: List<ListItemView> = emptyList(),
  val total: Int = 0,
)

@Serializable
data class ListsContainingResponse(val lists: List<String> = emptyList())

@Serializable
data class TitleStatusDto(
  val enabled: Boolean = false,
  val status: String? = null,
  val explicit: Boolean = false,
)
