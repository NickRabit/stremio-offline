package cz.stremiooffline.tv.ui.player

import cz.stremiooffline.tv.catalog.Streams
import cz.stremiooffline.tv.data.ApiError
import cz.stremiooffline.tv.data.UNKNOWN_MEDIA_SERVER_LABEL
import cz.stremiooffline.tv.data.mediaServerJoinedLabel
import cz.stremiooffline.tv.data.LibraryTitleDto
import cz.stremiooffline.tv.data.RemoteItemDto
import cz.stremiooffline.tv.data.SettingsResponse
import cz.stremiooffline.tv.data.StreamDto
import cz.stremiooffline.tv.data.TvApi
import cz.stremiooffline.tv.ui.catalog.OfferedSources
import cz.stremiooffline.tv.ui.catalog.nativeAddonIdentity
import cz.stremiooffline.tv.ui.catalog.RemoteSourcesFailure
import cz.stremiooffline.tv.ui.detail.RemoteDetailData
import cz.stremiooffline.tv.ui.detail.PlayTarget
import cz.stremiooffline.tv.ui.detail.resolveRemoteMetadata
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withTimeoutOrNull

/** The independent remote group deadlines of the library-bound loader. */
private const val REMOTE_DISCOVERY_TIMEOUT_MS = 3_000L
private const val REMOTE_MATCH_TIMEOUT_MS = 8_000L
private const val ADDON_GROUP_TIMEOUT_MS = 8_000L
internal const val REMOTE_METADATA_TIMEOUT_MS = 8_000L
/** Two requests of one category at a time, the same budget the catalogue's own panel keeps: enough
 *  to overlap the slow ones, few enough that opening the panel does not flood the server. */
private const val MAX_GROUP_REQUESTS = 2

/**
 * The sources a play that started from the library offers. A file bound to a catalogue title is
 * asked about that title -- the local copies the catalogue detail would show, and every addon
 * stream it would list -- so the player can switch between them the way it does for a play the
 * catalogue started. A file with no binding has nothing to ask the addons about and reports
 * nothing at all, leaving the Sources button away.
 *
 * The list is built the way `CatalogDetailScreen` builds its own and reported as it grows, so the
 * panel shows the local copy and the first addon while the rest still answer. It is merged only
 * when an answer lands, never on a focus move.
 */
class LibraryPlaySources(
  private val api: TvApi,
  private val catalogue: Boolean = true,
  private val unknownProviderLabel: String = UNKNOWN_MEDIA_SERVER_LABEL,
  private val deviceStreamSort: String? = null,
  private val deviceStreamSortAway: String? = null,
  private val away: Boolean = false,
) {

  private val addonPermits = Semaphore(MAX_GROUP_REQUESTS)
  private val remotePermits = Semaphore(MAX_GROUP_REQUESTS)

  /** Loads the offered rows of [target] and reports them until the last addon answered. The initial
   *  snapshot is published first and every identified group grows behind it. A catalogue play is
   *  owned by its detail and is never rediscovered here; an unidentified target keeps only the
   *  rows it carried.
   *
   *  A [renew] reads the title again for a list that has grown old, whoever owns it: the rows a
   *  play carried are as old as the list, so they are left out, and the play's own media-server
   *  library is asked too, because its versions are among the rows that expire. */
  suspend fun load(target: PlayTarget, renew: Boolean = false, report: (OfferedSources) -> Unit) {
    val snapshot = if (renew) emptyList() else (target.initialSources ?: target.remoteSources).orEmpty()
    if (target.catalogue && !renew) return
    fun reportSnapshot(loading: Boolean) {
      val rows = Streams.deduped(snapshot)
      if (rows.isNotEmpty()) report(OfferedSources(rows, loading))
    }
    val identityType = target.subtitleType?.takeIf { it.isNotBlank() }
    val identityId = target.subtitleTarget?.takeIf { it.isNotBlank() }
    val carriedIdentity = identityType != null && identityId != null
    reportSnapshot(loading = true)
    val title = if (carriedIdentity) {
      LibraryTitleDto(type = identityType, id = identityId, name = target.subtitleName ?: target.title)
    } else if (target.remoteItem != null) {
      deadline(REMOTE_METADATA_TIMEOUT_MS) { resolveRemoteTitle(target) } ?: run {
        // An item no title names has no addon to ask, but its own versions expire like any row:
        // a renewal reads them again from the item itself.
        val remote = target.remoteItem
        val versions = if (renew) {
          deadline(REMOTE_MATCH_TIMEOUT_MS) { api.remoteSources(remote.libraryId, remote.itemId) }.orEmpty()
        } else {
          emptyList()
        }
        if (versions.isNotEmpty()) report(OfferedSources(Streams.deduped(versions), false)) else reportSnapshot(loading = false)
        return
      }
    } else {
      // An addon row switched to from a library file is listed again for the file's binding.
      val path = target.path ?: target.originPath ?: run {
        reportSnapshot(loading = false)
        return
      }
      read { api.libraryTitle(path) } ?: run {
        reportSnapshot(loading = false)
        return
      }
    }
    if (title.id.isBlank()) {
      reportSnapshot(loading = false)
      return
    }
    val type = title.type
    // An episode is asked for the id the addon stream endpoint takes, which is the video's own.
    val id = title.videoId?.takeIf { it.isNotBlank() } ?: title.id
    val settings = if (catalogue) {
      deadline(ADDON_GROUP_TIMEOUT_MS) { api.settings() } ?: SettingsResponse()
    } else {
      SettingsResponse()
    }
    val addons = if (catalogue) deadline(ADDON_GROUP_TIMEOUT_MS) { api.addons() }.orEmpty() else emptyList()
    val profileIds = if (catalogue) {
      deadline(ADDON_GROUP_TIMEOUT_MS) { api.sourceProfiles() }.orEmpty()
        .map { it.id }
        .filter { it.isNotBlank() }
    } else {
      emptyList()
    }
    val orders = Streams.effectiveOrders(
      account = settings.streamSort,
      accountAway = settings.streamSortAway,
      device = deviceStreamSort,
      deviceAway = deviceStreamSortAway,
      profileIds = profileIds,
      away = away,
    )
    val sort = Streams.resolveRuleSort(Streams.StreamSort.of(orders.order), profileIds)
    val filters = Streams.StreamFilters(sort = sort)
    val noteProfile = Streams.noteProfileId(sort, orders.order, profileIds)
    val streams = mutableListOf<StreamDto>()
    val local = mutableListOf<StreamDto>()
    // Both halves are asked in parallel, and the panel says it is asking until the last of them
    // answered: an empty state before then would deny a source that is still on its way.
    var addonsAsking = true
    var localAsking = true
    var remoteAsking = true
    var remoteDiscoveryFailed = false
    // Remote groups keep the configured library order whatever order their answers arrive in.
    val remoteById = mutableMapOf<String, Streams.RemoteGroup>()
    val remoteGroups = mutableListOf<Streams.RemoteGroup>()
    val remoteFailedLabels = mutableListOf<String>()
    val lock = Mutex()
    fun publish() {
      val asking = addonsAsking || localAsking || remoteAsking
      val listed = Streams.sourceLists(
        streams = streams.toList(),
        addons = addons,
        filters = filters,
        preferredLanguage = settings.audioLanguage ?: "en",
        showTorrents = settings.realDebridConfigured,
        // A library play knows no catalogue metadata, so no title language stands in for an
        // addon that admitted it found none.
        metaLanguage = null,
        local = local.toList(),
        remote = remoteGroups.toList(),
        unknownProviderLabel = unknownProviderLabel,
      ).rows
      // The snapshot row the play carried leads the list; the merge dedupes it against the groups
      // that answer with the same version.
      val seen = HashSet<String>()
      val rows = Streams.deduped(snapshot, seen) + Streams.deduped(listed, seen)
      val failure = when {
        remoteDiscoveryFailed -> RemoteSourcesFailure(discovery = true)
        remoteFailedLabels.isNotEmpty() -> RemoteSourcesFailure(remoteFailedLabels.toList())
        else -> null
      }
      // Nothing has arrived yet: the panel is not offered a still-empty list, so the button does
      // not appear and disappear again around a title whose first source is slow.
      if (rows.isEmpty() && asking && failure == null) return
      report(OfferedSources(rows, asking, failure, noteProfile))
    }
    coroutineScope {
      // The local lookup is its own child, started before the addons are asked, so a failed
      // addon discovery neither cancels it nor skips it.
      launch {
        val found = deadline(ADDON_GROUP_TIMEOUT_MS) { api.localStreams(type, id) }.orEmpty()
        lock.withLock {
          local += found
          localAsking = false
          publish()
        }
      }
      // The remote groups are their own child, so a slow or offline media server never holds the
      // local copy or the addons back, and they publish the moment a group answers.
      launch {
        val discovered = try {
          withTimeoutOrNull(REMOTE_DISCOVERY_TIMEOUT_MS) { api.remoteLibraries() }
        } catch (cancelled: CancellationException) {
          throw cancelled
        } catch (_: ApiError) {
          null
        }
        if (discovered == null) {
          lock.withLock { remoteDiscoveryFailed = true; remoteAsking = false; publish() }
          return@launch
        }
        // A library the account switched off takes no part in matching: it is not asked, and it is
        // not named as a failure either.
        val libraries = discovered.filter { it.enabled && (renew || it.id != target.remoteItem?.libraryId) }
        if (libraries.isEmpty()) {
          lock.withLock { remoteAsking = false; publish() }
          return@launch
        }
        var remaining = libraries.size
        coroutineScope {
          libraries.forEach { library ->
            launch {
              val part = try {
                // The bound catalogue title's own name is the provider's filter hint; for an
                // episode that is the series name, because the binding names the series.
                remotePermits.withPermit {
                  withTimeoutOrNull(REMOTE_MATCH_TIMEOUT_MS) { api.remoteMatchedStreams(library.id, type, id, nameHint = title.name) }
                }
              } catch (cancelled: CancellationException) {
                throw cancelled
              } catch (_: ApiError) {
                null
              }
              lock.withLock {
                if (part != null && part.isNotEmpty()) {
                  remoteById[library.id] = Streams.RemoteGroup(library.id, library.provider, library.name, part)
                } else if (part == null) {
                  remoteFailedLabels += mediaServerJoinedLabel(library.provider, library.name, unknownProviderLabel)
                }
                remoteGroups.clear()
                remoteGroups += libraries.mapNotNull { remoteById[it.id] }
                remaining -= 1
                if (remaining == 0) remoteAsking = false
                publish()
              }
            }
          }
        }
      }
      if (catalogue) {
        // A provider that came back without a key names nothing to ask on its own, and an
        // unfiltered call would fan out into every addon at once: it is left out of the providers.
        val sources = deadline(ADDON_GROUP_TIMEOUT_MS) { api.streamSources(type, id) }.orEmpty()
          .filter { it.key.isNotBlank() }
        var pending = sources.size
        lock.withLock {
          if (pending == 0) addonsAsking = false
          publish()
        }
        coroutineScope {
          sources.forEach { source ->
            launch {
              val part = addonPermits.withPermit {
                deadline(ADDON_GROUP_TIMEOUT_MS) { api.streams(type, id, source.key) }.orEmpty()
              }
              // Addon answers can resume on different threads, so their updates take a lock: a lost
              // decrement would leave the panel asking forever.
              lock.withLock {
                if (part.isNotEmpty()) streams += part
                pending -= 1
                if (pending == 0) addonsAsking = false
                publish()
              }
            }
          }
        }
      } else {
        lock.withLock {
          addonsAsking = false
          publish()
        }
      }
    }
  }

  /** A call this list can live without: a failure is the empty answer, a cancellation is not. */
  private suspend fun <T> read(call: suspend () -> T): T? = try {
    call()
  } catch (cancelled: CancellationException) {
    throw cancelled
  } catch (error: ApiError) {
    null
  }

  private suspend fun <T> deadline(ms: Long, call: suspend () -> T): T? =
    read { withTimeoutOrNull(ms) { call() } }

  private suspend fun resolveRemoteTitle(target: PlayTarget): LibraryTitleDto? {
    val remote = target.remoteItem ?: return null
    val metadata = resolveRemoteMetadata(
      api,
      RemoteDetailData(
        libraryId = remote.libraryId,
        libraryName = "",
        provider = "",
        item = RemoteItemDto(
          id = remote.itemId,
          name = target.title,
          type = "",
        ),
      ),
    )
    val identity = nativeAddonIdentity(metadata.item, metadata.seriesIds) ?: return null
    val name = if (metadata.item.type == "episode") {
      metadata.seriesName ?: metadata.item.seriesName
    } else {
      metadata.item.name
    }
    return LibraryTitleDto(type = identity.first, id = identity.second, name = name)
  }
}
