import express from "express";
import { RangeCache } from "./range-cache.js";
import { RemoteReadAhead } from "./remote-read-ahead.js";
import { SharedRemoteReads } from "./shared-remote-read.js";
import { isInternalMediaPath, mediaResources, ResourceError, safeSourceText, type DeviceDownloadTicket, type ResourceOwner } from "./media-resources.js";
import { AirPlayAccess } from "./airplay-access.js";
import path from "node:path";
import { constants } from "node:fs";
import { access, mkdir, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { addonAllowed, allowedAddons, catalog, fetchCatalogPage, loadAddon, metadata, orderFor, orderedForUser, searchAll, searchableCatalogs, storeOrderSource, subtitles, type MetaProvider } from "./addons.js";
import { addonInstallationSid, readAddonInstallation } from "./addon-installation.js";
import { CatalogPageCache } from "./catalog-page-cache.js";
import { StreamListingCache } from "./stream-listing-cache.js";
import { autoRefreshEnabled, refreshDue, refreshManifests, type RefreshOutcome } from "./addon-refresh.js";
import { defaultDownloadLibrary, DownloadQueue, mayDownloadToDevice, mayDownloadToLibrary, ownerMayDownload, volumeSpace, type DownloadJob, type RemoteDownloadBackend } from "./downloads.js";
import { serverTimeZone } from "./download-window.js";
import { applyAddonManifestRefreshes } from "./addon-identity.js";
import { createCachedMeta } from "./cached-meta.js";
import { DeviceTransfers } from "./device-transfers.js";
import { ClientLogStore } from "./client-logs.js";
import { configureClientAddresses, clientAddress, clientAddressKey, clientAddressLabel, installedClientAddressConfig, parseClientAddressConfig } from "./client-address.js";
import { createSourceResolver, type SourceResolverDeps } from "./source-resolver.js";
import { materializeSourceAdmission, parseSourceProfileReference } from "./source-admission.js";
import {
  createProviderPriorityProfileResolver,
  createRulesProfileResolver,
  createTravelProfileResolver,
} from "./source-profile-resolver.js";
import { ImageStats, useImageStats } from "./image-stats.js";
import { MosaicCache } from "./mosaic.js";
import { ProviderStats, useProviderStats } from "./provider-stats.js";
import { StatsLog, type TrafficEvent, type TrafficMeta } from "./stats.js";
import { Throughput } from "./throughput.js";
import { sourcePace } from "./conversion-pace.js";
import { appVersionHeader, build } from "./build.js";
import { hostGivesFiles, PlaybackManager, sourceTitle } from "./playback.js";
import { publicAddon, publicAddonRestricted, restoreAddonHosts } from "./security.js";
import { withProxiedArtwork } from "./addon-view.js";
import { RestrictedError, restrictedMiddleware, restrictedMode } from "./restricted.js";
import { heldTransports, testInstance } from "./test-instance.js";
import { isDeviceAllowed, OPEN_PATHS, passwordChangeMiddleware, roleMiddleware, twoFactorSetupMiddleware } from "./roles.js";
import { addonPauseMs, GuardRejection, guardedFetch } from "./outbound.js";
import { deadArtwork } from "./dead-artwork.js";
import { artworkAsked, artworkRequests, images } from "./images.js";
import { configureSecureMode, pagePolicy, secureMode, securityHeaders, subtitleRendererPolicy } from "./secure.js";
import { SCHEMA_VERSION, Store, type State, type UserPrefs, type WatchlistEntry, type StoredProgress, type WatchedMarker } from "./store.js";
import { readServerId } from "./server-id.js";
import { openAppDatabase, StorageError, type AppDatabase } from "./storage/app-database.js";
import { MIGRATIONS } from "./storage/migrations.js";
import { chooseStorageMode } from "./storage/storage-mode.js";
import { emptyUserData, findUserById, forEachUserData, twoFactorSetupRequired, workingAdmin, type UserData, type UserRecord } from "./users.js";
import { watchedItemKey, watchedItemsOf } from "./watch-history.js";
import { furthestWatched, watchedUpTo, type ProgressSeries } from "./progress-series.js";
import { advanceTorrent } from "./debrid.js";
import { DebridReadyStore } from "./debrid-ready.js";
import { tmdbCollectionName, tmdbExternalIdResult, tmdbFindTvdb, tmdbGallery, tmdbIdOf, tmdbMeta, tmdbMovieCollection, tmdbMovieReleases, tmdbSearchPauseMs, tmdbSeasonAirDates, tmdbSeasonStills, tmdbSeriesFacts, type TmdbConfig } from "./tmdb.js";
import { tmdbIds } from "./tmdb-ids.js";
import type { StoredTitleStatus } from "./title-status.js";
import { FilmSeriesBackfill } from "./film-series-backfill.js";
import { BecauseCache } from "./because.js";
import { FilmSeriesMembers } from "./film-series-members.js";
import { FilmSeriesNames } from "./film-series-names.js";
import { TitleFactsStore } from "./title-facts.js";
import { ListStore, newListId } from "./lists.js";
import { ListSync } from "./list-sync.js";
import { createRemoteOwnership, ownedTitleKeys } from "./person-filmography.js";
import { attachTitleExtrasDisk } from "./title-extras.js";
import { createLibraryCandidates } from "./library-candidates.js";
import { ExternalIdStore } from "./external-ids.js";
import { FollowService, FollowStore } from "./follows.js";
import { createFollowQueueAdapter } from "./follow-queue.js";
import { currentLevel, flushLog, initLogger, log, parseLevel, startLogMaintenance, setLevel } from "./logger.js";
import { bodyTimeLimit, announceRestart, reportProgress, resolveListenTarget, startServer, utilityParentPort } from "./server-start.js";
import { loopbackHostCheck } from "./host-check.js";
import { InFlight } from "./in-flight.js";
import { apiRequestLimiter, authRequestLimiter, isMediaTransferRequest, pageRequestLimiter } from "./request-limits.js";
import { perWalk, WalkCache } from "./walk-cache.js";
import { FreshValueCache } from "./value-cache.js";
import { killRunningMedia } from "./media-tools.js";
import { browseDirectory, describePath, entryDirectory, heldTree, isPathWithin, isVideo, listVideos, listVideosChecked, walkLibrary, pageFiles, summarize, buildLibrary, withinLibraryRoot, type FoundFile, type HeldTree, type LibraryEntry } from "./library.js";
import { createArtworkSweep, type SweepDeps, type SweepLibrary } from "./artwork-sweep.js";
import { DEFAULT_BACKUP_SCHEDULE, InstanceBackups } from "./instance-backup.js";
import { BackupTransfer } from "./backup-transfer.js";
import { InstanceRestores } from "./instance-restore.js";
import { applyPendingRestore } from "./restore-swap.js";
import { createMaintenance } from "./maintenance.js";
import { SignInPolicy } from "./sign-in-policy.js";
import { createShutdown, installSignalHandlers } from "./server-shutdown.js";
import { saveDeviceTickets, takeDeviceTickets } from "./device-tickets.js";
import { saveHandover, takeHandover } from "./playback-handover.js";
import { switchRerootedRoot } from "./library-admin.js";
import { starredPath, titleOfPath } from "./favorite-identity.js";
import { browseMeta, cacheFieldsFromMeta, dropAutomaticInside, episodeKey, episodeNumberOf, episodesFromMeta, dropKeyed, folderMosaicUnits, knownEntryForPath, knownEntryForUnit, knownTitleForUnit, mosaicIdentities, mosaicSkipped, needsBackfill, needsEpisodes, rememberUnmatch, staleScanRecordKeys, staleSuggestionKeys, titleUnits, unitFor, unmatchAt, withSkipFlag, type GalleryEntry, type LibraryMetaRecord, type ListedArt, type TitleKind, type TitleUnit } from "./library-match.js";
import { besideNfo, NfoReader, nfoSignature, resolveNfoIds, withNfoFiles, type NfoLocation } from "./library-nfo.js";
import { NfoWriter } from "./library-nfo-write.js";
import { LibraryScan, prefixedAddonId } from "./library-scan.js";
import { probe } from "./probe.js";
import { createLibraryFileFacts, type LibraryFileStamp } from "./library-file-facts.js";
import { createLibraryProbe, type LibraryHealth } from "./library-probe.js";
import { LibraryAutoScan } from "./library-autoscan.js";
import { LibraryWatches, watchLibrary } from "./library-watch.js";
import { ART_VARIANTS, ArtworkQueue, artNames, artOutput, artVariantKey, artworkBesideMedia, BACKDROP_OUTPUT, episodeArtName, fileMayUseFolderArtwork, findArtwork, type FolderListing, framePosition, galleryVariant, GALLERY_SIZE, pickArtwork, pictureShape, readFolderListing, POSTER_OUTPUT, saveBackdropPicture, saveFrame, savePicture, takePicture, saveGalleryPicture, type ArtShape, type ArtVariant, type Picture, type PictureOutcome, type PosterOutcome } from "./artwork.js";
import {
  DEVICE_COOKIE, envCredentials, INTERNAL_TOKEN, parseCookies, readSession, secretEquals, sessionUserId,
  SESSION_COOKIE, type SessionInfo,
} from "./auth.js";
import {
  hashDeviceSecret, matchCredential, parseDeviceCookie,
} from "./device-accounts.js";
import { MissingPictures } from "./missing-pictures.js";
import { createEpisodeStills } from "./episode-stills.js";
import { sessionRenewal } from "./session-renewal.js";
import { deviceKeyOf, DeviceRegistry, readDeviceNameHeader } from "./devices.js";
import { AddonUseRegistry } from "./addon-use.js";
import { registerLiveRoutes } from "./routes/live.js";
import { adjacentFile } from "./next-file.js";
import { LiveHub } from "./live/hub.js";
import { PartyRegistry } from "./live/party.js";
import { registerSignedInDeviceRoutes } from "./routes/signed-in-devices.js";
import { RepeatFilter } from "./access-log.js";
import { refuseForeignChanges } from "./foreign-request.js";
import { randomUUID } from "node:crypto";
import type { MediaInfo } from "./naming.js";
import { defaultDownloadSettings } from "./naming.js";
import { AppError, classifyError, explainedError, failureText, messageKeyOf } from "./errors.js";
import { applyEnvPasswordReset } from "./env-reset.js";
import { accessLost, contentOf, Revocations, type AccessClaim, type AccessNeed, type ActiveTransfer, type StopContentOptions } from "./revocation.js";
import { automaticMetadataEnabled, carveOuts, queuedArtworkKey, isInside, libraryFor, libraryPath, libraryVisible, oncePerLibrary, withProbedAccess, parseLibraryPath, downloadingUnder, playingUnder, posixBase, posixDir, posixJoin, readsNfo, realAncestor, realTarget, relativeWithin, resolveLibraryPath, toFs, toPosix, visibleLibraries, type LibraryRecord, type LibraryType, type RootGrant, type Viewer, writesNfo, placed } from "./libraries.js";
import { envGrants, grantView, mergeGrants } from "./library-grants.js";
import { migrateStateFile } from "./library-migrate.js";
import { LibraryMetaStore } from "./library-meta-store.js";
import { LibrarySeenStore } from "./library-seen.js";
import { carryMovePairs, LibraryFingerprints } from "./library-fingerprints.js";
import { localCopies, localTitleIds } from "./local-sources.js";
import {
  findAdequateExistingLocalCopy,
  type ExistingLocalCopyDeps,
} from "./local-copy-admission.js";
import { offeredSidecars, sidecarLanguage } from "./library-sidecars.js";
import { createRenameEntry } from "./library-rename-entry.js";
import { changedBy, createLibraryRights, libraryOpAsks, type LibraryChange } from "./library-rights.js";
import { artworks } from "./artwork-cache.js";
import { resolveArtworkFile } from "./artwork-file.js";
import { FileSnapCache, preheatFileSnaps } from "./byte-cache.js";
import { RemoteImageCache } from "./remote-image-cache.js";
import type { AddonRecord, MetaItem, StreamItem } from "./types.js";
import { createLibraryActions } from "./library-actions.js";
import { LibraryRenameRecovery } from "./library-rename-recovery.js";
import { LibraryOps } from "./library-ops.js";
import { registerAddonsRoutes } from "./routes/addons.js";
import { registerAdminSourceProfilesRoutes } from "./routes/admin-source-profiles.js";
import { privateAuthResponses, registerAuthRoutes } from "./routes/auth.js";
import { registerProfilesRoutes } from "./routes/profiles.js";
import { registerAvatarRoutes } from "./routes/avatars.js";
import { AvatarStore } from "./avatars.js";
import { registerCatalogRoutes } from "./routes/catalog.js";
import { registerContentRoutes } from "./routes/content.js";
import { asyncRoute, viewerOf, type DevicePrincipal, type RouteContext } from "./routes/context.js";
import { registerCurateRoutes } from "./routes/curate.js";
import { registerDeviceNextRoutes } from "./routes/device-next.js";
import { registerDeviceRoutes } from "./routes/device.js";
import { registerDiagnosticsRoutes } from "./routes/diagnostics.js";
import { AddonPlaybacks } from "./addon-playback.js";
import { EventLoopDelay } from "./process-io.js";
import { registerDownloadRoutes } from "./routes/downloads.js";
import { registerFilmSeriesRoutes } from "./routes/film-series.js";
import { calendarFeedHandler, registerFollowRoutes } from "./routes/follows.js";
import { registerIntroSegmentRoutes } from "./routes/intro-segments.js";
import { registerLibrariesRoutes } from "./routes/libraries.js";
import { registerListRoutes } from "./routes/lists.js";
import { registerMediaServerRoutes } from "./routes/media-servers.js";
import { registerNotificationRoutes } from "./routes/notifications.js";
import { registerNetworkRoutes } from "./routes/network.js";
import { registerPartyRoutes } from "./routes/parties.js";
import { registerPersonalRoutes } from "./routes/personal.js";
import { registerSecurityRoutes } from "./routes/security.js";
import { registerHomeRoutes } from "./routes/home.js";
import { HomeCatalogCache, homeCatalogTargets } from "./home-catalogs.js";
import { registerPairingRoutes } from "./routes/pairing.js";
import { registerPlaybackRoutes } from "./routes/playback.js";
import { registerOnlineRoutes } from "./routes/online.js";
import { OnlinePlaybacks } from "./online-playback.js";
import { SourcePauses } from "./source-pauses.js";
import { onlineSourceOf } from "./online-source.js";
import { registerBackupRoutes } from "./routes/backups.js";
import { isSettingsImportPath, registerSettingsRoutes } from "./routes/settings.js";
import { registerTrackerRoutes } from "./routes/trackers.js";
import { registerKodiRoutes } from "./routes/kodi.js";
import { AddonMediaTickets, registerTvAddonRoutes } from "./routes/tv-addon.js";
import { registerUsersRoutes } from "./routes/users.js";
import { registerAccountRolesRoutes } from "./routes/account-roles.js";
import { registerSearchEverywhereRoutes, searchEverywhereEnabled } from "./routes/search-everywhere.js";
import { registerShuffleRoutes } from "./routes/shuffle.js";
import { registerSourceProfilesRoutes } from "./routes/source-profiles.js";
import { SubtitleSyncRunner } from "./subtitle-sync-runner.js";
import { SUBTITLE_SYNC_CACHE_MS, SubtitleSyncStore } from "./subtitle-sync-store.js";
import { UnderstoodSoundStore } from "./understood-sound.js";
import { IntroSegmentsCache } from "./intro-segments.js";
import { materializeOwnerSourceAdmission, materializeOwnerSourceProfileAdmission } from "./routes/source-profile-selection.js";
import { orderedEpisodeRefs } from "./next-episode.js";
import { SourceAdmissionRejected } from "./source-admission.js";
import { MediaServerManager, type MediaServerAuthority } from "./media-server-manager.js";
import { plexDevOverrides, plexDevOverridesActive } from "./plex-dev.js";
import { remoteDownloadAccessible } from "./media-server-download.js";
import { deviceDescription, SignInHistory } from "./sign-in-history.js";
import { reconcilePendingSignIns } from "./sign-in-issuance.js";
import { consumeLegacySeed, migrateRememberedAccounts } from "./remembered-accounts-migration.js";
import { MediaServerMatching } from "./media-server-match-title.js";
import { MediaServerDeletions, type ServerTitles } from "./media-server-delete.js";
import { MediaServerMoves } from "./media-server-moves.js";
import { MediaServerMarks } from "./media-server-marks.js";
import { MediaServerPersonal } from "./media-server-personal.js";
import { MediaServerPlaybackReporter, closePlaybackReporting } from "./media-server-playing.js";
import { MediaServerPlaybackGuard, readMediaServerPlaybackConfig } from "./media-server-playback.js";
import { isRemoteMediaStream, openRemoteContent, remoteSecretStamp, type RemoteContentRef } from "./media-server-reference.js";
import { MediaServerSources } from "./media-server-sources.js";
import { MediaServerSecrets } from "./media-server-secrets.js";
import { TrackerSecrets } from "./tracker-secrets.js";
import { traktClientId } from "./trackers/client-id.js";
import { TrackerConnect } from "./trackers/connect.js";
import { LifecycleGate } from "./trackers/lifecycle-gate.js";
import { TrackerLinkStore } from "./trackers/link-store.js";
import { outboxOf, queueWatchlistChange, watchlistRowsToDrop } from "./trackers/outbox.js";
import { TrackerScrobbler } from "./trackers/scrobble.js";
import { TrackerService } from "./trackers/service.js";
import { TrackerSync } from "./trackers/sync.js";
import { TraktClient } from "./trackers/trakt-client.js";
import { TrackerWorker } from "./trackers/worker.js";
import { answerMediaFailure, failureCode, isMediaBytesPath, mediaFailureStatus } from "./media-failure.js";
import { isMediaServerError } from "./media-server-types.js";
import { prepareContainerMediaKey, TRACKER_SECRETS_DIRECTORY } from "./prepare-media-key.js";
import { parseSearchState } from "./search-state.js";
import { LocalSearchIndex } from "./search-local-index.js";
import { discoverSources, type DiscoverDeps } from "./search-sources.js";
import { SearchScheduler } from "./search-scheduler.js";
import { SearchSessionManager, type SearchAuthority } from "./search-session.js";
import { CatalogSearchManager } from "./search-catalog-session.js";
import { SearchError } from "./search-contracts.js";
import { STREAM_SORTS } from "./stream-sort.js";
import { ASSET_CACHE_CONTROL, precompressedAssets } from "./static-assets.js";
import { createMetaCache } from "./meta-cache.js";
import { StaleMetaStore } from "./meta-stale.js";
import { connectivity } from "./connectivity.js";
import { PathReservations, queuedItemPaths, reservationPause } from "./path-reservations.js";
import { createLibraryPathBusy, createLibraryPathsBusy, libraryWriting, type LibraryBusyDeps } from "./library-busy.js";
import { NotificationStore } from "./notifications/store.js";
import { createBackupNotifier } from "./notifications/backup-events.js";
import { createQueueNotifier } from "./notifications/queue-events.js";
import { createFollowNotifier } from "./notifications/follow-events.js";
import { SecurityNotifier } from "./notifications/security-events.js";
import { NotificationSender } from "./notifications/sender.js";
import { createNtfyTransport } from "./notifications/ntfy.js";
import { PushCollector } from "./notifications/push-collect.js";
import { createWebPushTransport, vapidLoader } from "./notifications/web-push.js";

const DATA_DIR = process.env.DATA_DIR ?? "/data";
const DOWNLOAD_DIR = process.env.DOWNLOAD_DIR ?? "/downloads";
// A malformed proxy list must stop the server before it touches any state.
try {
  configureClientAddresses(parseClientAddressConfig(process.env));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
// First of all: a planned restore swaps the files everything below opens.
const unconfirmedRestore = await applyPendingRestore(DATA_DIR);
reportProgress();
// Before anything reads the state: a v1 file gains its library and qualified keys.
const libraryMigration = await migrateStateFile(DATA_DIR, DOWNLOAD_DIR);
reportProgress();
const app = express(); const store = new Store(DATA_DIR, DOWNLOAD_DIR);
/** The match history, kept per library instead of inside `state.json`. */
const metaStore = new LibraryMetaStore(DATA_DIR);
/** The Wikidata ids behind the site links, one answer per title and kept on disk. */
const externalIds = new ExternalIdStore(DATA_DIR);
/** Torrent hashes Real-Debrid answered as downloaded on their first status read. */
const debridReady = new DebridReadyStore(DATA_DIR);
/** The series each account follows, kept outside the personal state so it survives it. */
const followStore = new FollowStore(DATA_DIR);
const avatarStore = new AvatarStore(DATA_DIR);
/** When this app first met each library file, so "Recently added" is not the file's own date. */
const seen = new LibrarySeenStore(DATA_DIR);
const fingerprints = new LibraryFingerprints();
/** Last good detail metadata, read only after a live lookup fails while offline. */
const staleMeta = new StaleMetaStore();
/** The log bundles clients upload, one JSON file each under the data directory. */
const clientLogs = new ClientLogStore(DATA_DIR);
/** The encrypted provider tokens and the administration/browsing service over the stored
 *  remote connections. A blank MEDIA_SERVER_KEY_FILE creates the key in the data directory
 *  on a genuine first run. An override, an existing key, or an install that already holds
 *  credentials is left untouched; the vault then fails closed and the app still boots. */
const mediaServerKeyFile = await prepareContainerMediaKey(DATA_DIR, process.env, (level, line) => log(level, line));
reportProgress();
process.env.MEDIA_SERVER_KEY_FILE = mediaServerKeyFile;
const mediaServerVault = new MediaServerSecrets(path.join(DATA_DIR, "media-server-secrets"), mediaServerKeyFile);
const trackerSecrets = new TrackerSecrets(path.join(DATA_DIR, TRACKER_SECRETS_DIRECTORY), mediaServerKeyFile);
const trackerLinks = new TrackerLinkStore(trackerSecrets);
/** The disk and memory cache in front of remote posters and backdrops, and the memory copy of
 *  the library thumbnails: both are faster copies of bytes that already sit on disk. */
const remoteImages = new RemoteImageCache(path.join(DATA_DIR, "remote-images"));
const fileSnaps = new FileSnapCache();
const mediaServers = new MediaServerManager(store, mediaServerVault, { remoteImages });
const mediaServerSources = new MediaServerSources(store, mediaServers, mediaResources);
/** Both stay absent while the feature flag is off; every hook below goes through the
 *  optional chain so the disabled feature constructs nothing. */
let localSearchIndex: LocalSearchIndex | undefined;
let searchSessions: SearchSessionManager | undefined;
let catalogSearchSessions: CatalogSearchManager | undefined;
const mediaServerPersonal = new MediaServerPersonal(store, mediaServers, async () => {
  const records = metaStore.qualifiedMeta();
  const units = await libraryUnits();
  return (path) => { const title = titleOfPath(path, records, units); return title ? `${title.type}:${title.id}` : undefined; };
}, (type, id) => { const identity = titleIdentity(type, id); return [identity.canonical, ...identity.aliases]; }, {
  enabled: () => store.watchHistoryActive,
  trackers: (userId) => linkedTrackers(userId),
  queued: (userId) => trackerQueued(userId),
});
let markServerReady!: () => void;
const serverReady = new Promise<void>((resolve) => { markServerReady = resolve; });
let database: AppDatabase | undefined;
let serverId: string | undefined;
const signInHistory = new SignInHistory({ now: Date.now });
const devices = new DeviceRegistry({
  now: Date.now,
  homeNetworks: () => store.settings().homeNetworks ?? [],
});
const addonUse = new AddonUseRegistry({
  now: Date.now,
  homeNetworks: () => store.settings().homeNetworks ?? [],
});
const signInPolicy = new SignInPolicy({
  now: Date.now,
  trusted: () => installedClientAddressConfig().trusted,
});
const filmSeriesMembers = new FilmSeriesMembers();
const titleFacts = new TitleFactsStore();
const listStore = new ListStore();
const subtitleSyncStore = new SubtitleSyncStore(Date.now);
const understoodSounds = new UnderstoodSoundStore();
const listSync = new ListSync(listStore, () => store.settings().mdblistApiKey, guardedFetch);
try {
  database = await chooseStorageMode(DATA_DIR, (dataDir) => openAppDatabase({ dataDir }));
  reportProgress();
  if (database) {
    store.attachDatabase(database);
    trackerLinks.attachDatabase(database);
    tmdbIds.attachDatabase(database);
    filmSeriesMembers.attachDatabase(database);
    titleFacts.attachDatabase(database);
    listStore.attachDatabase(database);
    followStore.attachDatabase(database);
    metaStore.attachDatabase(database);
    artworks.attachDatabase(database);
    seen.attachDatabase(database);
    fingerprints.attachDatabase(database);
    externalIds.attachDatabase(database);
    staleMeta.attachDatabase(database);
    signInHistory.attachDatabase(database);
    signInPolicy.attachDatabase(database);
    await devices.attachDatabase(database);
    await addonUse.attachDatabase(database);
    understoodSounds.attachDatabase(database);
    await subtitleSyncStore.attachDatabase(database);
    await subtitleSyncStore.pruneOlderThan(SUBTITLE_SYNC_CACHE_MS);
    serverId = await readServerId(database);
  }
} catch (error) {
  log("ERROR", "The application database could not be opened", {
    code: error instanceof StorageError ? error.code : "sql",
    file: path.join(DATA_DIR, "application.sqlite"),
    reason: error instanceof Error ? error.message : String(error),
  });
  throw error;
}
const notifications = new NotificationStore({
  database,
  users: () => store.users(),
  now: Date.now,
  timeZone: serverTimeZone,
});
await store.load();
await migrateRememberedAccounts(store, devices);
await trackerLinks.load();
const trackerGate = new LifecycleGate();
const trackerClient = new TraktClient({
  clientId: () => traktClientId(store.settings()),
  userAgent: `stremio-offline/${build.version}`,
});
const trackerAccountActive = (userId: string): boolean => {
  const user = findUserById(store.users(), userId);
  return Boolean(user && !user.disabled && !user.child);
};
const trackerWorker = new TrackerWorker({
  store,
  links: trackerLinks,
  client: trackerClient,
  gate: trackerGate,
  accountActive: trackerAccountActive,
  watchlistDelivered: (userId) => {
    if (trackerSync.running(userId)) trackerSync.request(userId);
  },
  watchlistDropped: async (userId, entries) => {
    const listId = trackerLinks.link(userId, "trakt")?.watchlistListId;
    if (listId === undefined) return;
    const list = listStore.get(listId);
    if (!list || list.source?.kind !== "trakt") return;
    const outbox = outboxOf(store.userData(userId));
    const rows = watchlistRowsToDrop(list, listStore.items(listId), entries, outbox);
    if (!rows.length) return;
    const now = new Date().toISOString();
    for (const item of rows) await listStore.removeItem(listId, item.type, item.titleId, now);
  },
});
const trackerScrobbler = new TrackerScrobbler({
  links: trackerLinks,
  client: trackerClient,
  gate: trackerGate,
  accountActive: trackerAccountActive,
});
let trackerSync!: TrackerSync;
let trackerService: TrackerService;
const trackerConnect = new TrackerConnect({
  client: trackerClient,
  complete: async (userId, tokens, signal) => {
    const username = await trackerService.completeLink(userId, tokens, signal);
    trackerSync.request(userId);
    return username;
  },
});
trackerSync = new TrackerSync({
  store,
  links: trackerLinks,
  client: trackerClient,
  gate: trackerGate,
  accountActive: trackerAccountActive,
  follows: followStore,
  lists: listStore,
  newListId,
  episodes: async (userId, seriesId, signal) => {
    const user = findUserById(store.users(), userId);
    if (!user || signal.aborted) return undefined;
    const meta = await cachedMeta("series", seriesId, store.prefs(userId).uiLanguage, viewerOf(user), { signal });
    if (!meta || signal.aborted) return undefined;
    return {
      name: meta.name,
      ...(meta.poster !== undefined ? { poster: meta.poster } : {}),
      list: orderedEpisodeRefs(meta.videos),
    };
  },
});
trackerService = new TrackerService({
  store,
  links: trackerLinks,
  secrets: trackerSecrets,
  client: trackerClient,
  gate: trackerGate,
  worker: trackerWorker,
  sync: trackerSync,
  connect: trackerConnect,
  lists: listStore,
  accountActive: trackerAccountActive,
  forgetScrobble: (userId) => trackerScrobbler.forget(userId),
});
if (trackerLinks.enabled() && !testInstance()) {
  trackerWorker.start();
  trackerSync.start();
  void trackerService.reconcile().catch((error: unknown) => {
    log("WARN", "Tracker startup cleanup failed", { reason: error instanceof Error ? error.message : String(error) });
  });
}
await listStore.load();
const listsRemoved = async (ids: string[]): Promise<void> => {
  const removed = new Set(ids);
  if (!removed.size || !store.users().some((user) =>
    user.child && user.homeList !== undefined && removed.has(user.homeList))) return;
  await store.update((state) => {
    state.users = (state.users ?? []).map((user) => {
      if (!user.child || user.homeList === undefined || !removed.has(user.homeList)) return user;
      const { homeList: _removed, ...rest } = user;
      return rest;
    });
  });
};
if (database) {
  await reconcilePendingSignIns({ store, policy: signInPolicy });
}
await notifications.load();
const vapid = vapidLoader(DATA_DIR);
const liveTransports = {
  ntfy: createNtfyTransport({ channel: () => notifications.ntfyChannel() }),
  push: createWebPushTransport({
    keys: vapid,
    enabled: () => notifications.pushChannel().enabled,
    log,
  }),
};
const notificationTransports = testInstance() ? heldTransports(liveTransports) : liveTransports;
const notificationLanguage = (id: string) => store.prefs(id).uiLanguage;
const security = new SecurityNotifier({
  database,
  notifications,
  users: () => store.users(),
  settings: () => store.settings(),
  transports: notificationTransports,
  language: notificationLanguage,
});
await security.recover();
const notificationSender = new NotificationSender({
  database,
  store: notifications,
  access: {
    users: () => store.users(),
    prefsFor: (id) => notifications.prefsFor(id),
    addons: () => store.addons(),
    libraries: () => store.libraries(),
  },
  language: notificationLanguage,
  transports: notificationTransports,
  now: Date.now,
  timeZone: serverTimeZone,
  restricted: restrictedMode,
});
const pushCollector = new PushCollector({
  database,
  store: notifications,
  access: {
    users: () => store.users(),
    prefsFor: (id) => notifications.prefsFor(id),
    addons: () => store.addons(),
    libraries: () => store.libraries(),
  },
  language: notificationLanguage,
  now: Date.now,
  timeZone: serverTimeZone,
  restricted: restrictedMode,
});
restoreAddonHosts(store.addons().map((addon) => addon.manifestUrl));
reportProgress();
await mediaServers.initialize();
reportProgress();
await externalIds.load();
reportProgress();
await metaStore.load();
reportProgress();
await tmdbIds.load(path.join(DATA_DIR, "tmdb-ids.json"));
reportProgress();
await filmSeriesMembers.load();
reportProgress();
await titleFacts.load();
reportProgress();
await attachTitleExtrasDisk(path.join(DATA_DIR, "title-extras"));
reportProgress();
await debridReady.load();
reportProgress();
await followStore.load(store.sourceProfiles());
reportProgress();
await seen.load();
reportProgress();
await fingerprints.load();
reportProgress();
if (libraryMigration.migrated) log("INFO", "State migrated to libraries", { libraryId: libraryMigration.libraryId, paths: libraryMigration.paths, artwork: libraryMigration.artwork });
if (libraryMigration.metadata) log("INFO", "Library metadata moved out of the state", { rows: libraryMigration.metadata });
if (libraryMigration.artworkSetting) log("INFO", "The global artwork location was retired", { libraries: libraryMigration.artworkSetting });
// Before anything reads the state. A default password would have to go straight away, so
// none is created: the first boot ends on the screen where the user creates the account.
// Installs still running on admin/admin lose it and go through the same setup: the
// migration refuses to carry them over, so what is left is an object nothing reads.
const preAccountsAccount = store.auth();
if (preAccountsAccount) {
  await store.update((state) => { state.auth = undefined; });
  if (preAccountsAccount.isDefault) log("WARN", "The default admin/admin sign-in was removed, create your own account on the next visit");
}
// An install that only ever had ADMIN_USERNAME / ADMIN_PASSWORD has no stored account,
// and after accounts a session has to name one. It is a working install, so it gets a real
// administrator from the credentials it already carries rather than the setup screen.
const adopted = await store.adoptEnvCredentials(envCredentials());
reportProgress();
if (adopted) {
  await security.raise({ change: "adminCreated", accountId: adopted.id });
  log("WARN", "An administrator was created from the environment credentials, they can now be removed", { username: adopted.username });
}
await applyEnvPasswordReset({
  store,
  env: process.env,
  log,
  parentPort: utilityParentPort(),
  security,
  policy: database ? signInPolicy : undefined,
});
// A level chosen in the interface outlives the container it was chosen in.
const savedLevel = parseLevel(store.settings().logLevel);
if (savedLevel) setLevel(savedLevel);
log("INFO", "Server starting", { ...build, logLevel: currentLevel() });
configureSecureMode(() => store.settings().secureMode !== false);
await initLogger(); startLogMaintenance();
if (plexDevOverridesActive(plexDevOverrides)) {
  log("WARN", "Plex development overrides are active; never use them in production");
}
reportProgress();
if (restrictedMode()) log("INFO", "Restricted mode enabled");
if (testInstance()) log("INFO", "Test instance: nothing that starts on its own reaches outside");
if (database) images.attachDatabase(database);
await images.load();
reportProgress();
artworks.protectFromEviction(() => true);
await artworks.load();
reportProgress();
await remoteImages.load();
reportProgress();
// Preheat is a background copy of what is already on disk: it never delays listen or /api/status.
void images.preheat();
void preheatFileSnaps(fileSnaps, () => artworks.hotFiles());
void remoteImages.preheat();
const playbackOwners = new Map<string, { owner: ResourceOwner; resourceId: string; sourceId?: string; soundKey?: string }>();
const airplayAccess = new AirPlayAccess(mediaResources);
const libraryProbe = createLibraryProbe();
const libraryHealth = new Map<string, LibraryHealth>();
/** The libraries with the latest probe laid over the stored flags, for the download side.
 *  Declared before the queue, which may ask for them while it restores its jobs. */
function probedLibraries(): LibraryRecord[] {
  return store.libraries().map((library) => withProbedAccess(library, libraryHealth.get(library.id)));
}
/** Where a download with no library of its own goes: the default for the kind, resolved the
 *  one way the door, a follow's automatic rule and the queue all resolve it. */
const downloadDefaultLibrary = (kind: "movie" | "series") =>
  defaultDownloadLibrary(probedLibraries(), store.settings(), kind);
/** The account a job queued before ownership existed belongs to: the administrator the
 *  single-account state migrated into, which is the oldest one. A disabled account stops
 *  speaking for the queue, so a replacement administrator inherits those jobs rather than
 *  finding them paused; with two administrators the rule still names exactly one. */
const migratedAdminId = (): string | undefined => {
  const oldest = (admins: UserRecord[]) => [...admins]
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id))[0]?.id;
  const admins = store.users().filter((user) => user.role === "admin");
  return oldest(admins.filter((user) => !user.disabled)) ?? oldest(admins);
};
/** Who owns a job: the account that asked for it, or the migrated administrator for one
 *  queued before ownership existed. The queue resolves the same rule when it reads a job. */
const ownerIdOf = (job: { ownerUserId?: string }): string | undefined => job.ownerUserId ?? migratedAdminId();
/** The state a remote download's own local check reads: the accounts, the connections and the
 *  granted remote libraries. Owner-bound, so no session is part of it. */
const remoteDownloadAccess = {
  users: () => store.users(),
  mediaConnections: () => store.mediaConnections(),
  remoteLibraries: () => store.remoteLibraries(),
};
/** The owner-bound check the queue asks at start, at retry and after a lazy resolve. The
 *  account, the addons and the libraries are read again every time: the job outlives the
 *  request that queued it, so nothing about that request may be trusted now. */
const ownerMayUseQueue = (job: DownloadJob): boolean => ownerMayDownload({
  owner: findUserById(store.users(), ownerIdOf(job) ?? ""),
  addons: store.addons(),
  libraries: store.libraries(),
  remoteAccess: remoteDownloadAccess,
}, job);
/** The authority behind an account, with the gate re-reading it on every use. */
const authorityFromUser = (owner: UserRecord): MediaServerAuthority => ({
  actor: { id: owner.id, secret: owner.secret },
  assertCurrent: () => {
    const fresh = findUserById(store.users(), owner.id);
    if (!fresh || fresh.secret !== owner.secret || fresh.disabled || fresh.mustChangePassword) throw new ResourceError(401, "AUTH_REQUIRED");
  },
});

/** The authority a durable remote copy runs on: the account behind the job as it stands now,
 *  never the request that queued it. A password change or deletion fails closed. */
const jobAuthority = (job: DownloadJob): MediaServerAuthority => {
  const owner = findUserById(store.users(), ownerIdOf(job) ?? "");
  if (!owner) throw new ResourceError(401, "AUTH_REQUIRED");
  return authorityFromUser(owner);
};

/** The owner-only authority for a queued download's background subtitle reads. It repeats the
 *  account checks the unauthenticated discovery path uses, without inventing a session. */
const jobDownloadAuthority = (job: DownloadJob): MediaServerAuthority => {
  const owner = findUserById(store.users(), ownerIdOf(job) ?? "");
  if (!owner || owner.disabled || owner.mustChangePassword || !mayDownloadToLibrary(owner)) {
    throw new ResourceError(404, "RESOURCE_NOT_FOUND");
  }
  const actor = { id: owner.id, secret: owner.secret };
  const authority: MediaServerAuthority = {
    actor,
    assertCurrent: () => {
      const current = findUserById(store.users(), actor.id);
      if (!current || current.disabled || current.mustChangePassword
        || current.secret !== actor.secret || !mayDownloadToLibrary(current)) {
        throw new ResourceError(404, "RESOURCE_NOT_FOUND");
      }
    },
  };
  authority.assertCurrent();
  return authority;
};

const playbackAuthority = (actorId: string): MediaServerAuthority | undefined => {
  const owner = findUserById(store.users(), actorId);
  return owner ? authorityFromUser(owner) : undefined;
};

const playbackReports = new MediaServerPlaybackReporter(mediaServers, playbackAuthority);
playbackReports.start();
/** The only way a queued remote original is opened or re-proved. The reference travels with the
 *  job; the authority is read fresh on every call, and the open is an authenticated transport
 *  request, never a fetch to an upstream address. */
const remoteDownloadBackend: RemoteDownloadBackend = {
  current: (job) => {
    const ownerUserId = ownerIdOf(job);
    if (!job.remoteDownload || !ownerUserId) return false;
    if (!remoteDownloadAccessible(remoteDownloadAccess, job.remoteDownload, ownerUserId)) return false;
    return ownerMayDownload({
      owner: findUserById(store.users(), ownerUserId),
      addons: store.addons(),
      libraries: store.libraries(),
      remoteAccess: remoteDownloadAccess,
    }, job);
  },
  versionStamp: (job, signal) => mediaServers.remoteVersionStamp(jobAuthority(job), job.remoteDownload!, signal),
  open: (job, args, signal) => mediaServers.openDownloadOriginal(jobAuthority(job), job.remoteDownload!, args, signal),
  revalidate: (job, signal) => mediaServers.revalidateDownloadOriginal(jobAuthority(job), job.remoteDownload!, signal),
  readSubtitle: async (job, subtitle, signal) => {
    if (!job.remoteDownload?.subtitles?.some((entry) => entry.index === subtitle.index)) {
      throw new ResourceError(404, "RESOURCE_NOT_FOUND");
    }
    const authority = jobDownloadAuthority(job);
    await mediaServers.revalidateDownloadOriginal(authority, job.remoteDownload, signal);
    authority.assertCurrent();
    const owner = findUserById(store.users(), authority.actor.id);
    if (!owner) throw new ResourceError(404, "RESOURCE_NOT_FOUND");
    const reference: RemoteContentRef = {
      provider: job.remoteDownload.provider,
      serverId: job.remoteDownload.serverId,
      accountId: job.remoteDownload.accountId,
      itemId: job.remoteDownload.itemId,
      connectionId: job.remoteDownload.connectionId,
      libraryId: job.remoteDownload.libraryId,
      generation: job.remoteDownload.generation,
      mediaSourceId: job.remoteDownload.mediaSourceId,
      subtitleIndex: subtitle.index,
      owner: {
        userId: owner.id,
        sid: `download:${job.id}`,
        expiresAt: Number.MAX_SAFE_INTEGER,
        secretStamp: remoteSecretStamp(owner.secret),
      },
    };
    const asset = await mediaServers.readSubtitle(authority, reference, signal);
    authority.assertCurrent();
    return asset;
  },
};
const existingLocalCopyDeps = (): ExistingLocalCopyDeps => ({
  users: () => store.users(),
  libraries: () => store.libraries(),
  libraryFiles: () => libraryFiles(),
  libraryUnits: () => libraryUnits(),
  qualifiedMeta: () => metaStore.qualifiedMeta(),
  mayDownloadToLibrary,
  probe,
});
const queue = new DownloadQueue(() => store.settings().concurrentDownloads, () => store.settings().parallelPerProvider ?? 1, undefined, undefined, {
  segments: () => store.settings().downloadSegments ?? 1,
  holdOnLoad: testInstance() || unconfirmedRestore !== undefined,
  downloadWindow: () => store.settings().downloadWindow,
  speedLimit: () => (store.settings().downloadSpeedLimitMbps ?? 0) * 125_000,
  libraries: () => probedLibraries(),
  defaultLibrary: downloadDefaultLibrary,
  legacyOwnerId: migratedAdminId,
  ownerAllowed: ownerMayUseQueue,
  targetAllowed: (library, relative, ownerUserId) => {
    const owner = ownerUserId ? findUserById(store.users(), ownerUserId) : undefined;
    return !owner || !nestedHidden(library, relative, { id: owner.id, role: owner.role });
  },
  existingLocalCopy: ({ ownerUserId, source, sourceAdmission }) =>
    findAdequateExistingLocalCopy(
      { ownerUserId, type: source.type, videoId: source.videoId, sourceAdmission },
      existingLocalCopyDeps(),
    ),
  existingLocalCopyForQueue: ({ ownerUserId, source, sourceAdmission }) =>
    findAdequateExistingLocalCopy(
      { ownerUserId, type: source.type, videoId: source.videoId, sourceAdmission },
      existingLocalCopyDeps(),
    ),
  notifications: createQueueNotifier({
    store: notifications,
    users: () => store.users(),
    followAddonKey: (id) => followStore.get(id)?.addonKey,
  }),
  remoteDownload: remoteDownloadBackend,
  rememberDebridReady: (infoHash) => debridReady.remember(infoHash),
  ownerSeesLibrary: (ownerUserId, libraryId) => {
    const owner = ownerUserId ? findUserById(store.users(), ownerUserId) : undefined;
    const library = store.libraries().find((item) => item.id === libraryId);
    return Boolean(owner && !owner.disabled && library && libraryVisible(library, { id: owner.id, role: owner.role }));
  },
  // A job paused for a library asks whether it is back; the probe is refreshed first so a
  // disk that was plugged in is seen within the queue's own retry, not the cache's.
  libraryState: async (libraryId) => { await refreshLibraryHealth(); return libraryFor(probedLibraries(), libraryId); },
});
if (database) queue.attachDatabase(database);
const playback = new PlaybackManager(DATA_DIR, (id) => {
  const owned = playbackOwners.get(id);
  if (owned) {
    // The tombstone matters: a player that has just been closed still has range requests in
    // the air, and a 404 invites it to try them again. 410 says the resource is gone for good.
    mediaResources.remove(owned.resourceId, true);
    // Destroyed, not ended. The proxy aborts its upstream only for a response that was cut
    // (`!res.writableEnded`) -- see the note at the media route. Ending these politely would
    // leave the connection to the source reading on.
    for (const active of activeMedia) if (active.resourceId === owned.resourceId) active.res.destroy();
  }
  if (owned) { rangeCache.forget(owned.resourceId); remoteReadAhead.release(owned.resourceId); sharedReads.forget(owned.resourceId); }
  playbackOwners.delete(id);
  airplayAccess.remove(id);
  throughput.forget(id);
  sourcePace.forget(id);
}, process.env.PLAYBACK_DIR);
const sourcePauses = new SourcePauses({ ask: hostGivesFiles });
playback.onFileAsked = (stream, came) => sourcePauses.record(stream, came);
const online = new OnlinePlaybacks({
  enabled: () => store.settings().protectedPlayback === true,
  addon: (key) => store.addons().find((addon) => addon.key === key && addon.enabled),
  onStop: (id, resourceId) => {
    mediaResources.remove(resourceId, true);
    for (const active of activeMedia) if (active.resourceId === resourceId) active.res.destroy();
    playbackOwners.delete(id);
    throughput.forget(id);
  },
});
/** Whichever kind of playback the id names. */
const stopPlayback = async (id: string): Promise<void> => {
  if (!online.stop(id)) await playback.stop(id, "revoked");
};
const subtitleSync = new SubtitleSyncRunner({ playback, store: subtitleSyncStore });
const stats = new StatsLog();
const imageStats = new ImageStats(path.join(DATA_DIR, "image-stats.json"));
if (database) imageStats.attachDatabase(database);
if (database) stats.attachDatabase(database);
useImageStats(imageStats);
const mosaics = new MosaicCache();
const providerStats = new ProviderStats(path.join(DATA_DIR, "provider-stats.json"));
if (database) providerStats.attachDatabase(database);
useProviderStats(providerStats);
let libraryOpsWriting = false;
/** Library paths requests are changing on disk right now, outside the queue. */
const pathReservations = new PathReservations();
const libraryWritingNow = () => libraryWriting(libraryOpsWriting, pathReservations.keys());
/** How fast each running playback is transferring right now. */
const throughput = new Throughput();
/** What the TV addon is playing: a TV player has no playback session of its own. */
const addonPlaybacks = new AddonPlaybacks({
  onForget: (key) => throughput.forget(key),
  onStart: ({ meta, userId, username }) => {
    void stats.complete(meta);
    stats.activity.record({ kind: "playback", title: meta.title, userId, username });
  },
});

/** The provider comes from the source address; an addon may use a different one per stream. */
const providerOf = (url?: string) => { try { return url ? new URL(url).hostname : "unknown"; } catch { return "unknown"; } };

const statMeta = (job: { source?: TrafficMeta["source"]; url?: string; addonKey?: string; addonName?: string; title: string; kind?: string }): TrafficMeta => ({
  source: job.source ?? "download",
  provider: providerOf(job.url),
  addonKey: job.addonKey,
  addonName: job.addonName,
  title: job.title,
  kind: job.kind === "movie" || job.kind === "episode" ? job.kind : "other",
});

const statEvent = (job: { at: string; bytes: number; url?: string; addonKey?: string; addonName?: string; title: string; kind?: string }): TrafficEvent =>
  ({ ...statMeta(job), at: job.at, bytes: job.bytes, items: 1 });
const installDefaultAddons = async () => {
  if (store.defaultsInstalled()) return;
  const defaults = [
    { url: "https://v3-cinemeta.strem.io/manifest.json", role: "catalog" as const },
    { url: "https://opensubtitles-v3.strem.io/manifest.json", role: "source" as const },
  ];
  const loaded = await Promise.allSettled(defaults.filter((item) => !store.addons().some((addon) => addon.manifestUrl === item.url)).map((item) => loadAddon(item.url, item.role)));
  await store.update((state) => {
    // Runs after listen now: a restore or a manual install may have landed during the fetch.
    if (state.defaultsInstalled) return;
    for (const result of loaded) {
      if (result.status !== "fulfilled" || state.addons.some((addon) => addon.manifestUrl === result.value.manifestUrl)) continue;
      state.addons.push(result.value);
    }
    state.defaultsInstalled = defaults.every((item) => state.addons.some((addon) => addon.manifestUrl === item.url));
  });
};
// Source pick for lazy queue jobs: successful provider listings are held per
// provider so another job can reuse them without reviving a failed request.
const streamCache = new StreamListingCache();
queue.setRetrySourceHook(({ type, videoId }) => streamCache.invalidate(type, videoId));
const queueResolverDeps: SourceResolverDeps = {
  users: () => store.users(),
  addons: () => store.addons(),
  prefs: (ownerUserId) => store.prefs(ownerUserId),
  hasRealDebrid: () => Boolean(store.settings().realDebridToken),
  debridReady: (infoHash) => debridReady.has(infoHash),
  serverReady,
  listStreams: (addons, type, id) => streamCache.list(addons, type, id),
  listSubtitles: (addons, type, id, signal) => subtitles(addons, type, id, false, signal),
  inspect: (stream, signal) => playback.inspect(stream, signal),
  remoteDownloadCandidates: (input) => mediaServerSources.downloadCandidates(input),
  remoteItemDownloadCandidates: (input) => mediaServerSources.itemDownloadCandidates(input),
};
queue.setResolver(createSourceResolver(queueResolverDeps));
queue.setTravelResolver(createTravelProfileResolver(queueResolverDeps));
queue.setProviderPriorityResolver(createProviderPriorityProfileResolver(queueResolverDeps));
queue.setRulesResolver(createRulesProfileResolver(queueResolverDeps));
const deviceSourceResolver = createRulesProfileResolver({ ...queueResolverDeps, hasRealDebrid: () => false });
await playback.load();
reportProgress();

/** With no account at all and no fallback credentials, nothing can be done. */
const needsSetup = () => !store.users().length && !envCredentials();

const isSecure = (req: express.Request) => req.headers["x-forwarded-proto"] === "https" || req.protocol === "https";
const installationRequests = new WeakMap<express.Request, string>();
/** What each request held when it resolved its account, captured once and compared again
 *  before anything is handed over. Keyed by the request, so it lives no longer than it does. */
const accessClaims = new WeakMap<express.Request, AccessClaim>();
const currentSession = (req: express.Request): SessionInfo | undefined => {
  if (installationRequests.has(req)) {
    const user = readAddonInstallation(store, installationRequests.get(req)!);
    if (!user) return undefined;
    const sid = addonInstallationSid(user);
    if (!sid) return undefined;
    if (!accessClaims.has(req)) {
      accessClaims.set(req, {
        userId: user.id,
        sid,
        token: "",
        installation: true,
        permissionsVersion: user.permissionsVersion,
      });
    }
    return {
      userId: user.id,
      sid,
      expiresAt: Number.MAX_SAFE_INTEGER,
      maxExpiresAt: Number.MAX_SAFE_INTEGER,
      remember: false,
    };
  }
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  // The token names a user, and the secret that checks it belongs to that user: an id that
  // resolves to nobody, or to an account that may not sign in, is not a session.
  const id = sessionUserId(token);
  const user = id ? findUserById(store.users(), id) : undefined;
  if (!user || user.disabled) return undefined;
  const info = readSession(user.secret, token);
  if (!info || info.userId !== user.id) return undefined;
  // A signed-out session is invalid even with a signature that still verifies.
  if (user.revoked?.[info.sid]) return undefined;
  // Read once, at the start of the request: a permission withdrawn, an account disabled or
  // a secret rotated while the request waited must fail its own re-check, whichever of the
  // two -- the sweep or the check -- happens to run first.
  if (token && !accessClaims.has(req)) {
    accessClaims.set(req, { userId: user.id, sid: info.sid, token, permissionsVersion: user.permissionsVersion });
  }
  return info;
};
const actAsInstallation = (req: express.Request, bearer: string): UserRecord | undefined => {
  const user = readAddonInstallation(store, bearer);
  if (user) installationRequests.set(req, bearer);
  return user;
};
const currentUser = (req: express.Request) => {
  const session = currentSession(req);
  return session ? findUserById(store.users(), session.userId) : undefined;
};
const devicePrincipals = new WeakMap<express.Request, DevicePrincipal | null>();
const currentDevice = (req: express.Request): DevicePrincipal | undefined => {
  const cached = devicePrincipals.get(req);
  if (cached !== undefined) return cached ?? undefined;
  const cookie = parseDeviceCookie(parseCookies(req.headers.cookie)[DEVICE_COOKIE]);
  const session = currentSession(req);
  const key = session ? deviceKeyOf(session) : cookie?.key;
  if (!key) {
    devicePrincipals.set(req, null);
    return undefined;
  }
  const accounts = store.deviceAccounts();
  const record = Object.hasOwn(accounts, key) ? accounts[key] : undefined;
  if (!record) {
    const principal: DevicePrincipal | undefined = session ? { key, record: undefined, session } : undefined;
    devicePrincipals.set(req, principal ?? null);
    return principal;
  }
  const credential = cookie?.key === key ? matchCredential(record, cookie.secret, Date.now()) : undefined;
  if (!session && !credential) {
    devicePrincipals.set(req, null);
    return undefined;
  }
  const principal: DevicePrincipal = {
    key,
    record,
    ...(session ? { session } : {}),
    ...(credential ? { credential } : {}),
  };
  devicePrincipals.set(req, principal);
  return principal;
};

/** Which account a call speaks for. A request answers with the account its session names.
 *
 *  Background work -- a scan, an artwork job, a metadata backfill -- has no request and so no
 *  person to speak for. It reads the first account's settings, which is a deliberate choice of
 *  *some* configured language over the built-in English, not a claim that the first account
 *  owns anything. Nothing that writes personal rows may resolve its account this way: those
 *  take the id explicitly, because after the first account is deleted the next one in the list
 *  is an ordinary user who never asked for any of it. */
const accountIdOf = (req?: express.Request): string | undefined =>
  req ? currentUser(req)?.id : store.users()[0]?.id;
/** That person's settings, over the built-in defaults while the instance has no account. */
const prefsOf = (req?: express.Request): UserPrefs => store.prefs(accountIdOf(req));
/** The four personal maps of the state, read. A request with no usable session must not
 *  read somebody else's rows. */
const dataOf = (req: express.Request): UserData => {
  const id = accountIdOf(req);
  if (!id) throw new ResourceError(401, "AUTH_REQUIRED");
  return store.userData(id);
};
/** Applies the mutation inside a state mutator the caller already has open. */
const mutateData = (state: State, id: string, mutate: (data: UserData) => void) => {
  const data = state.userData?.[id] ?? emptyUserData();
  mutate(data);
  state.userData = { ...(state.userData ?? {}), [id]: data };
};
const updateData = async (req: express.Request | undefined, mutate: (data: UserData) => void): Promise<void> => {
  const id = accountIdOf(req);
  if (!id) throw new ResourceError(401, "AUTH_REQUIRED");
  await store.update((state) => mutateData(state, id, mutate));
};
/** Like updateData, but `unchanged` is judged inside the store's chain, against the state after
 *  any write queued earlier: when it holds, nothing is changed and only a deferred change still
 *  owed is written. A failed write rejects either way. */
const updateDataUnlessUnchanged = async (
  req: express.Request | undefined,
  mutate: (data: UserData) => void,
  unchanged: (before: UserData, after: UserData) => boolean,
): Promise<void> => {
  const id = accountIdOf(req);
  if (!id) throw new ResourceError(401, "AUTH_REQUIRED");
  await store.update((state) => {
    const current = state.userData?.[id] ?? emptyUserData();
    const preview = structuredClone(current);
    mutate(preview);
    if (unchanged(current, preview)) return false;
    mutateData(state, id, mutate);
  });
};
const updateDataLater = async (req: express.Request | undefined, mutate: (data: UserData) => void): Promise<void> => {
  const id = accountIdOf(req);
  if (!id) throw new ResourceError(401, "AUTH_REQUIRED");
  await store.updateLater((state) => mutateData(state, id, mutate));
};
/** One named account's rows, for work that outlives the request that asked for it. */
const updateOneData = async (id: string, mutate: (data: UserData) => void): Promise<void> => {
  await store.update((state) => mutateData(state, id, mutate));
};
/** Every account's rows. A file that is renamed, moved or deleted is not one person's: each
 *  account stores its own favourites and progress against the same path, so fixing only the
 *  first one leaves everybody else pointing at something that is no longer there. */
const updateEveryData = async (mutate: (data: UserData) => void): Promise<void> => {
  await store.update((state) => forEachUserData(state, mutate));
};
/** What the four personal maps hold. `UserData` keeps them opaque, so that the user model
 *  stays clear of the library and progress modules; the server is where they are pinned. */
const watchlistOf = (data: UserData) => data.watchlist as Record<string, WatchlistEntry>;
const titleStatusOf = (data: UserData) => (data.titleStatus ?? {}) as Record<string, StoredTitleStatus>;
const progressOf = (data: UserData) => data.progress as Record<string, StoredProgress>;
const markersOf = (data: UserData) => data.watchedSeries as Record<string, WatchedMarker>;

const ownerOf = (req: express.Request): ResourceOwner => {
  const session = currentSession(req);
  if (!session) throw new ResourceError(401, "AUTH_REQUIRED");
  return { userId: session.userId, sid: session.sid, expiresAt: session.expiresAt };
};

/** The acting account as the media-server surface reads it: its current id and secret, with the
 *  route's own access gate re-run on every authority check. */
const authorityOf = (req: express.Request): MediaServerAuthority => {
  const user = currentUser(req);
  if (!user) throw new ResourceError(401, "AUTH_REQUIRED");
  return { actor: { id: user.id, secret: user.secret }, assertCurrent: () => requireAccess(req) };
};
/** The session-bound authority a search session keeps. The claim is the one this request
 *  captured at its start, and the password flag is read live on every check. */
const searchAuthorityOf = (req: express.Request): SearchAuthority => {
  const session = currentSession(req);
  if (!session) throw new ResourceError(401, "AUTH_REQUIRED");
  const claim = accessClaims.get(req);
  return {
    userId: session.userId,
    sid: session.sid,
    isCurrent: () => !accessLost(store, claim) && !findUserById(store.users(), session.userId)?.mustChangePassword,
  };
};
/** Background media-server work speaks for the account as it stands now; the secret this
 *  capture saw is compared on every authority check. */
const searchMediaAuthority = (userId: string): MediaServerAuthority => {
  const user = findUserById(store.users(), userId);
  if (!user) throw new ResourceError(401, "AUTH_REQUIRED");
  const secret = user.secret;
  return {
    actor: { id: user.id, secret },
    assertCurrent: () => {
      const fresh = findUserById(store.users(), user.id);
      if (!fresh || fresh.disabled || fresh.secret !== secret) {
        throw new ResourceError(401, "AUTH_REQUIRED");
      }
    },
  };
};
const sourceOf = (req: express.Request): StreamItem => {
  if (["stream", "url", "headers", "path"].some((key) => key in (req.body ?? {}))) throw new ResourceError(400, "UNSAFE_SOURCE_INPUT");
  return mediaResources.get(String(req.body?.sourceId ?? ""), ownerOf(req).sid, "source").stream;
};
const httpSourceOf = async (req: express.Request): Promise<StreamItem> => {
  const stream = sourceOf(req);
  if (onlineSourceOf(stream)) throw new AppError("This online source cannot be played by this client yet.", "err.onlineNotSupported", 409);
  if (stream.url) return stream;
  throw new AppError("A torrent cannot be played directly. Add it with To library.", "err.torrentNotPlayable", 409);
};
const internalMediaRequest = (req: express.Request) =>
  isInternalMediaPath(req.path) &&
  ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? "") &&
  req.query.token === INTERNAL_TOKEN;
// Memoised: the authentication gate and the restricted-mode gate both ask, and a refusal
// that is written down twice reads like two separate attempts.
const airplayGrants = new WeakMap<express.Request, ReturnType<typeof airplayAccess.authorize>>();
const airplayRequest = (req: express.Request) => {
  if (airplayGrants.has(req)) return airplayGrants.get(req);
  const grant = airplayAccess.authorize(req.method, req.originalUrl.split("?")[0], req.query.airplay);
  if (grant) airplayAccess.read(grant, req.headers["user-agent"], req.path);
  airplayGrants.set(req, grant);
  return grant;
};
const playbackResponse = <T extends { id: string; url: string }>(value: T): T => ({ ...value, url: airplayAccess.url(value.id, value.url) });
const activeMedia = new Set<ActiveTransfer>();
const trackMedia = (owner: ResourceOwner, res: express.Response, resourceId?: string, subject?: Pick<ActiveTransfer, "device" | "addonKey" | "libraryId" | "remote">) => {
  const active: ActiveTransfer = { owner, res, resourceId, ...(subject ?? {}) };
  activeMedia.add(active);
  res.once("close", () => activeMedia.delete(active));
};
const addonTickets = new AddonMediaTickets();
/** The one guard every library file read goes through: it refuses a dot segment, a
 *  traversal and a symlink that leaves the root, whether the client sent a relative
 *  path or a qualified key. It also refuses a path in a library the viewer may not see,
 *  with the answer an unresolvable path already gets, so the two are indistinguishable.
 *  `viewer` is the account the read is for; work the server does for itself -- a probe, a
 *  scan, the artwork queue -- passes none and keeps seeing every library. */
const libraryTarget = async (value: string, viewer: Viewer | undefined) => {
  const resolved = await resolveLibraryPath(store.libraries(), value);
  if (!resolved
    || (viewer !== undefined && !libraryVisible(resolved.library, viewer))
    || nestedHidden(resolved.library, resolved.relative, viewer)) throw new ResourceError(404, "RESOURCE_NOT_FOUND");
  const real = await realpath(resolved.absolute).catch(() => undefined);
  if (!real) {
    // The resource was found; the file behind it was not. "Select the source again" would
    // send the viewer back to a list that hands them the same missing file.
    log("WARN", "A library file is no longer where the library says it is", { path: resolved.key });
    throw new AppError("The file was not found in the library.", "err.libraryFileMissing", 404);
  }
  return real;
};
const safeInspection = (info: Awaited<ReturnType<PlaybackManager["inspect"]>>, stream: StreamItem) => ({
  duration: info?.duration,
  video: info?.video ? { codec: safeSourceText(info.video.codec, stream), width: info.video.width, height: info.video.height } : undefined,
  audioTracks: (info?.audioTracks ?? []).map((track) => ({ ...track, title: safeSourceText(track.title, stream), language: safeSourceText(track.language, stream), codec: safeSourceText(track.codec, stream) })),
  subtitleTracks: (info?.subtitleTracks ?? []).map((track) => ({ ...track, title: safeSourceText(track.title, stream), language: safeSourceText(track.language, stream), codec: safeSourceText(track.codec, stream) })),
});
const DEVICE_TICKET_TTL = 24 * 60 * 60_000;
const deviceDownloadTickets = new Map<string, DeviceDownloadTicket>();
const deviceTransfers = new DeviceTransfers();
const pruneDeviceDownloadTickets = () => {
  const now = Date.now();
  for (const [key, ticket] of deviceDownloadTickets) if (ticket.expiresAt <= now) deviceDownloadTickets.delete(key);
  // Bound memory use on long-running servers; expired links can be recreated with another click.
  while (deviceDownloadTickets.size > 500) deviceDownloadTickets.delete(deviceDownloadTickets.keys().next().value!);
};

/** The teardown half of a revocation. Every cause picks its own scope: a sign-out reaches
 *  one session, a disabled or deleted account reaches everything it held, and a library or
 *  an addon reaches only the resources that touch it. */
const revocations = new Revocations({
  source: {
    users: () => store.users(),
    addons: () => store.addons(),
    libraries: () => store.libraries(),
    mediaConnections: () => store.mediaConnections(),
    remoteLibraries: () => store.remoteLibraries(),
  },
  resources: mediaResources,
  airplay: airplayAccess,
  playbackOwners,
  activeMedia,
  deviceTickets: deviceDownloadTickets,
  stopPlayback,
  queue,
  follows: followStore,
});
/** The live connections between an account's phone and television. In memory only. */
const liveHub = new LiveHub();
const parties = new PartyRegistry({
  tell: (memberId, event, data) => liveHub.tell(memberId, event, data),
  release: (memberId) => liveHub.release(memberId),
});
/** Set once the routes that know the titles are mounted. */
let recheckParties = () => {};
const partyRecorder = (req: express.Request) => {
  const party = req.get("x-party");
  const info = party ? currentSession(req) : undefined;
  return info ? parties.recorder(party, { key: deviceKeyOf(info), userId: info.userId }) : { record: true, final: true };
};
/** One session: what signing out one device drops. */
const stopOwnedPlayback = (sid: string) => {
  searchSessions?.dropSession(sid);
  catalogSearchSessions?.dropSession(sid);
  parties.dropSession(sid);
  liveHub.dropSession(sid);
  return revocations.stopSession(sid);
};
/** Everything one account holds, across all its devices. */
/** A sign-out or a password change reaches only what the account is holding open. Its
 *  queued downloads are owner-bound, not session-bound, and must outlive both. */
const stopUserSessions = (userId: string) => {
  searchSessions?.dropUser(userId);
  catalogSearchSessions?.dropUser(userId);
  parties.dropUser(userId);
  liveHub.dropUser(userId);
  return revocations.stopUserSessions(userId);
};
const deleteNotificationAccount = (userId: string) => {
  void notifications.deleteAccount(userId).catch((error) => {
    log("WARN", "Notification data could not be deleted", {
      userId,
      reason: error instanceof Error ? error.message : String(error),
    });
  });
};
const deleteListAccount = async (userId: string) => {
  const owned = listStore.ownedBy(userId).map((list) => list.id);
  try {
    await listStore.removeAccount(userId);
    await listsRemoved(owned);
  } catch (error) {
    log("WARN", "List data could not be deleted", {
      userId,
      reason: error instanceof Error ? error.message : String(error),
    });
  }
};
/** An account that is gone: what it holds open, its unfinished queue work and the partial
 *  files behind it. A finished file is library content and never leaves with the account. */
const deleteUserAccess = async (userId: string, avatar?: UserRecord["avatar"]) => {
  searchSessions?.dropUser(userId);
  catalogSearchSessions?.dropUser(userId);
  parties.dropUser(userId);
  liveHub.dropUser(userId);
  deleteNotificationAccount(userId);
  // Tracker work first: a watchlist list a running Trakt sync is still writing must exist
  // before the list sweep, or it would outlive the account.
  await trackerService.forgetAccount(userId, { listsGoToo: true });
  await deleteListAccount(userId);
  await subtitleSyncStore.deleteUser(userId);
  await understoodSounds.deleteUser(userId);
  // The account's uploaded picture goes with it; a failure here must not keep the account.
  if (avatar && "custom" in avatar) void avatarStore.remove(userId, avatar.custom).catch(() => undefined);
  return revocations.deleteUser(userId);
};
/** What an edit took away from one account: switching it off goes entirely, losing the
 *  right to queue pauses the queue behind it and touches nothing else. */
const permissionsChanged = async (before: UserRecord, after: UserRecord) => {
  searchSessions?.invalidateContent();
  catalogSearchSessions?.invalidateContent();
  // The devices come back at once, under what the account may do now.
  liveHub.dropUser(after.id);
  if (after.disabled) parties.dropUser(after.id);
  recheckParties();
  if (!before.child && after.child) deleteNotificationAccount(after.id);
  if ((after.child && !before.child) || (after.disabled && !before.disabled)) {
    await trackerService.forgetAccount(after.id);
  }
  return revocations.permissionsChanged(before, after);
};
/** One account's hold on one library or addon. Passing no user sweeps everybody,
 *  which is what a global disable needs. */
const stopContentAccess = (opts: StopContentOptions) => {
  searchSessions?.invalidateContent();
  catalogSearchSessions?.invalidateContent();
  recheckParties();
  return revocations.stopContent(opts);
};

// Wired only now that the revocation sweeps exist: a media-server change reaches them through
// the scope this callback carries, never through a manager-internal list of live resources.
mediaServers.setContentInvalidator((scope) => {
  searchSessions?.invalidateContent();
  catalogSearchSessions?.invalidateContent();
  recheckParties();
  return revocations.stopContent(scope);
});

const remoteTitlesInUse = ({ provider, serverId, itemIds }: ServerTitles): boolean => {
  const here = (resourceId: string) => {
    const stream = mediaResources.streamOf(resourceId);
    return stream && isRemoteMediaStream(stream) ? openRemoteContent(stream.url) : undefined;
  };
  const named = (held: { provider: string; serverId: string; itemId: string } | undefined) =>
    held !== undefined && held.provider === provider && held.serverId === serverId && itemIds.has(held.itemId);
  const libraries = store.remoteLibraries();
  const connections = store.mediaConnections();
  return [...activeMedia].some((active) => named(active.remote ?? (active.resourceId ? here(active.resourceId) : undefined)))
    || [...playbackOwners.values()].some((owned) => named(here(owned.resourceId)))
    || queue.hasPending((job) => named(job.remoteDownload))
    || playbackReports.plays((libraryId, itemId) => {
      const connectionId = libraries.find((library) => library.id === libraryId)?.connectionId;
      const connection = connections.find((candidate) => candidate.id === connectionId);
      return named(connection && { provider: connection.provider, serverId: connection.serverId, itemId });
    });
};
const remoteSearchesChanged = () => {
  searchSessions?.invalidateContent();
  catalogSearchSessions?.invalidateContent();
};
const mediaServerMoves = new MediaServerMoves({
  file: path.join(DATA_DIR, "remote-moves.json"),
  mediaServers,
  connections: () => store.mediaConnections(),
  remoteLibraries: () => store.remoteLibraries(),
  libraries: () => store.libraries(),
  rights: { may: (...asked) => libraryRights.may(...asked), require: (...asked) => libraryRights.require(...asked) },
  localFiles: () => libraryFiles(),
  localUnits: () => libraryUnits(),
  libraryKey: (value) => libraryKey(value),
  wirePath: (key) => wirePath(key),
  busy: (items) => libraryPathBusy(items),
  enqueue: (operation) => libraryOps.enqueue(operation),
  exists: async (key) => {
    const place = await resolveLibraryPath(store.libraries(), key);
    return place !== undefined && fileExists(place.absolute);
  },
  queued: (moveId) => libraryOps.holdsRemoteMove(moveId),
  retried: (moveId) => libraryOps.retriesRemoteMove(moveId),
  renamePending: (places) => renameRecovery.conflicts(places),
  inUse: remoteTitlesInUse,
  carry: (titles) => mediaServerPersonal.carryMoved(titles),
  settled: () => { remoteSearchesChanged(); mediaServerMarks.kick(); },
  administrator: () => {
    const admin = workingAdmin(store.users());
    return admin && playbackAuthority(admin.id);
  },
});
const remoteTitleChanges = {
  mediaServers,
  inUse: (titles: ServerTitles) => remoteTitlesInUse(titles) || mediaServerMoves.holds(titles),
  markGone: (titles: ServerTitles) => mediaServerPersonal.forgetGoneTitles(titles),
  forgetSearches: remoteSearchesChanged,
  running: new Set<string>(),
};
const mediaServerDeletions = new MediaServerDeletions(remoteTitleChanges);
const mediaServerMatching = new MediaServerMatching({
  ...remoteTitleChanges,
  moving: (titles) => mediaServerMoves.holds(titles),
  retitle: (change) => mediaServerPersonal.retitle(change),
  poster: (url) => images.proxied(url),
});

/** Re-authorizes live remote resources on a timer, because an upstream server enforces a
 *  policy change unreliably; a failure or a timeout stops the resource through the revocations. */
const mediaServerGuard = new MediaServerPlaybackGuard({
  sources: mediaServerSources,
  resources: mediaResources,
  playbackOwners,
  activeMedia,
  revocations,
}, readMediaServerPlaybackConfig());
mediaServerGuard.start();
const mediaServerMarks = new MediaServerMarks({
  connections: () => store.mediaConnections(),
  mediaServers,
  // The old id of a moved title would read as gone; the mark waits for the new one.
  unsent: (userId, connection) => mediaServerPersonal.unsent(userId, connection)
    .filter(({ itemId }) => !mediaServerMoves.holds({ provider: connection.provider, serverId: connection.serverId, itemIds: new Set([itemId]) })),
  settle: (userId, mark, rows) => mediaServerPersonal.settle(userId, mark, rows),
  authorityOf: playbackAuthority,
});
// A copy of an instance must not write to the servers of the real one.
if (!testInstance()) {
  mediaServerPersonal.onUnsent = () => mediaServerMarks.kick();
  mediaServerMarks.start();
}

/** The re-check half: whether the request may still be answered. `session` means it no
 *  longer signs anybody in, `rights` that what it asked for was taken away while it waited. */
const lostAccess = (req: express.Request, need: AccessNeed = {}): "session" | "rights" | undefined => {
  const claim = accessClaims.get(req);
  if (!accessLost(store, claim, need)) return undefined;
  const user = claim ? findUserById(store.users(), claim.userId) : undefined;
  const signedOut = !user || user.disabled || Boolean(user.revoked?.[claim!.sid]);
  return signedOut ? "session" : "rights";
};
/** Refuses at the moment a resource is issued or a transfer started. Never awaited between
 *  this and the registration: an await in between reopens the window it exists to close. */
const requireAccess = (req: express.Request, need: AccessNeed = {}): void => {
  const loss = lostAccess(req, need);
  if (!loss) return;
  throw loss === "session" ? new ResourceError(401, "AUTH_REQUIRED") : new ResourceError(404, "RESOURCE_NOT_FOUND");
};

const inFlight = new InFlight();
app.use(bodyTimeLimit());
app.use(inFlight.middleware());
app.use(loopbackHostCheck());
app.use(securityHeaders());
app.use(artworkRequests);
// A TV addon's player is a page or an app on another origin, so a read carrying a live TV
// addon grant may be read cross-origin, preflight included. No other media read changes.
app.use("/api/media", (req, res, next) => {
  if (!airplayAccess.isAddonGrant(req.query.airplay)) return next();
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("access-control-allow-methods", "GET, HEAD, OPTIONS");
  res.setHeader("access-control-allow-headers", "Range");
  res.setHeader("access-control-expose-headers", "Content-Length, Content-Range, Accept-Ranges, Content-Type");
  res.setHeader("cross-origin-resource-policy", "cross-origin");
  if (req.method === "OPTIONS") return void res.status(204).end();
  next();
});

// Every request gets a short tag, so an error reported from the browser and its cause
// on the server can be tied together without hunting through the log by timestamp. It is
// assigned before the body is parsed, so a malformed body is tagged too.
declare global { namespace Express { interface Request { id?: string } } }
app.use("/api", (req, res, next) => {
  const id = randomUUID().slice(0, 8);
  req.id = id;
  res.setHeader("x-request-id", id);
  const startedAt = Date.now();
  // Playback segments arrive by the hundred, hence debug level only.
  res.on("finish", () => log("DEBUG", "API request", { req: id, method: req.method, path: req.path, status: res.statusCode, ms: Date.now() - startedAt }));
  next();
});
app.use("/api", appVersionHeader());
// Before any body is read and any session is looked at.
app.use("/api", refuseForeignChanges());
app.use("/api/auth", privateAuthResponses);
// A client log bundle may carry up to 512 KB, more than an ordinary request. Its own parser
// runs first, so the smaller limit below never sees the body. The parser sits a little above
// the route's own ceiling, so a bundle that is over it is refused with the catalogue key
// rather than Express's bare 413.
app.use("/api/client-log/bundle", express.json({ limit: "1mb" }));
// A remote media-server export may exceed the ordinary body while staying bounded. The parser
// is applied by an exact-path predicate, not a prefix mount, so only the import route gets the
// larger ceiling: a path that merely starts with it keeps the ordinary one. The predicated
// parser sits above the route's 8 MiB ceiling so an over-limit body still gets the key.
const mediaImportBody = express.json({ limit: "9mb" });
const listImportBody = express.json({ limit: "3mb" });
// A settings backup carries the media servers too, and encrypting it adds a third. Whatever
// this server exports has to fit back in.
const settingsImportBody = express.json({ limit: "32mb" });
const isMediaServerImportPath = (path: string): boolean => {
  const trimmed = path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
  return trimmed.toLowerCase() === "/api/media-servers/import";
};
app.use((req, res, next) => req.method === "POST" && isMediaServerImportPath(req.path) ? mediaImportBody(req, res, next) : next());
const isListImportPath = (path: string): boolean => {
  const trimmed = path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
  return trimmed.toLowerCase() === "/api/lists/import";
};
app.use((req, res, next) => req.method === "POST" && isListImportPath(req.path) ? listImportBody(req, res, next) : next());
app.use((req, res, next) => req.method === "POST" && isSettingsImportPath(req.path) ? settingsImportBody(req, res, next) : next());
app.use(express.json({ limit: "256kb" }));
/** Measures how much the response actually sends and reports it to the statistics.
 * It counts at write time, so what the client asked for and then abandoned by closing
 * playback never reaches the total. */
const countBytes = (res: express.Response, meta: TrafficMeta, session?: string | (() => string | undefined)) => {
  const measure = (chunk: unknown) => {
    if (typeof chunk !== "string" && !(chunk instanceof Uint8Array)) return;
    const bytes = Buffer.byteLength(chunk);
    stats.add(meta, bytes);
    const key = typeof session === "function" ? session() : session;
    if (key) throughput.add(key, bytes);
  };
  const write = res.write.bind(res) as (...args: unknown[]) => boolean;
  const end = res.end.bind(res) as (...args: unknown[]) => express.Response;
  res.write = ((...args: unknown[]) => { measure(args[0]); return write(...args); }) as typeof res.write;
  res.end = ((...args: unknown[]) => { measure(args[0]); return end(...args); }) as typeof res.end;
};

/** Library playback reads a file from disk; catalogue playback goes out through the proxy.
 *  A verified remote item is counted by its safe label: the sealed address never reaches the
 *  stats, a client log or any response. */
const playbackMeta = (stream: StreamItem): TrafficMeta => {
  if (isRemoteMediaStream(stream)) return { source: "catalog", provider: "media-server", title: sourceTitle(stream) || "Remote item", kind: "other" };
  return stream.url?.startsWith("file://")
    ? { source: "library", provider: "knihovna", title: path.basename(stream.url.slice(7)), kind: "other" }
    : statMeta({ source: "catalog", url: stream.url, title: sourceTitle(stream) || providerOf(stream.url), addonKey: stream.addonKey, addonName: stream.addonName });
};

/** A TV viewing counts once in the history and the completed total, like a playback the app
 *  starts, when its first media bytes leave; the bytes the NAS sends from its own disk are
 *  counted here, a proxied source's where it is proxied. */
const countAddonPlayback = (id: string, user: UserRecord, what: { file: string } | { stream: StreamItem }, res?: express.Response) => {
  // An addon's title may carry its upstream address or a token: only the redacted form is kept.
  const meta: TrafficMeta = "file" in what
    ? { source: "library", provider: "knihovna", title: path.basename(what.file), kind: "other" }
    : { ...playbackMeta(what.stream), title: safeSourceText(sourceTitle(what.stream), what.stream) || playbackMeta(what.stream).title };
  const addonName = "stream" in what ? safeSourceText(what.stream.addonName, what.stream) : undefined;
  addonPlaybacks.prepare(id, { meta, addonName, userId: user.id, username: user.username });
  if (res) {
    addonPlaybacks.attach(id, res);
    countBytes(res, meta, id);
  }
};

const unauthorized = new RepeatFilter();
app.use("/api", (req, res, next) => {
  if (OPEN_PATHS.has(req.path)) return next();
  if (internalMediaRequest(req) || airplayRequest(req)) return next();
  if (!currentUser(req)) {
    if (isDeviceAllowed(req.method, req.path) && currentDevice(req)) return next();
    const client = clientAddress(req);
    // This one never reaches the error handler, so without a line here a run of refused
    // requests -- an expired session, or somebody trying the API from outside -- leaves no
    // trace above DEBUG. Only whether a session cookie came along is recorded, never its value.
    const session = SESSION_COOKIE in parseCookies(req.headers.cookie) ? "expired or invalid" : "none";
    // The session state is part of the key: a browser whose sign-in ran out says something
    // a stream of requests carrying no cookie at all does not, and it must not be swallowed
    // by whichever of the two knocked first.
    const repeat = unauthorized.record(`${clientAddressKey(client)} ${req.path} ${session}`);
    if (repeat) log("WARN", "Request without a valid session", {
      req: req.id, method: req.method, path: req.path, from: clientAddressLabel(client), session,
      ...(repeat.suppressed ? { alsoRefused: repeat.suppressed } : {}),
    });
    return res.status(401).json({ error: "Not signed in.", messageKey: "err.notSignedIn" });
  }
  next();
});
app.use("/api", async (req, _res, next) => {
  const principal = currentDevice(req);
  if (principal?.credential !== "pending") return next();
  const cookie = parseDeviceCookie(parseCookies(req.headers.cookie)[DEVICE_COOKIE]);
  if (!cookie) return next();
  const now = Date.now();
  const hash = hashDeviceSecret(cookie.secret);
  try {
    await store.update((state) => {
      const record = new Map(Object.entries(state.deviceAccounts ?? {})).get(principal.key);
      if (!record) return false;
      if (record.credential && secretEquals(record.credential, hash)) return false;
      if (!record.pending?.some((entry) => entry.until > now && secretEquals(entry.hash, hash))) return false;
      record.credential = hash;
      delete record.pending;
    });
    devicePrincipals.delete(req);
    next();
  } catch (error) {
    next(error);
  }
});
app.use("/api", async (req, _res, next) => {
  if (restrictedMode()) return next();
  const info = currentSession(req);
  const user = info ? currentUser(req) : undefined;
  if (!info || !user) return next();
  const key = deviceKeyOf(info);
  if (store.deviceAccounts()[key] || !store.legacySeeds()[key]) return next();
  try {
    await consumeLegacySeed(store, info, user, deviceDescription(req.get("user-agent")));
    devicePrincipals.delete(req);
    next();
  } catch (error) {
    next(error);
  }
});
const userForLimit = (req: express.Request) => currentUser(req)?.id ?? currentDevice(req)?.key;
const authLimit = authRequestLimiter({ userId: userForLimit });
app.use([
  "/api/auth/setup", "/api/auth/login", "/api/auth/password", "/api/auth/pin", "/api/auth/unlock", "/api/auth/logout",
  "/api/auth/device", "/api/profiles",
], authLimit);
app.use("/api", apiRequestLimiter({
  userId: userForLimit,
  skip: (req) => internalMediaRequest(req) || Boolean(airplayRequest(req)) || isMediaTransferRequest(req),
}));
// Roles and restricted mode are independent gates; both must pass. The role gate only
// decides whether the path is one an ordinary user may reach at all.
app.use("/api", roleMiddleware({
  isOpen: (req) => OPEN_PATHS.has(req.path),
  isInternal: (req) => internalMediaRequest(req) || Boolean(airplayRequest(req)),
  roleOf: (req) => currentUser(req)?.role,
  childOf: (req) => {
    const user = currentUser(req);
    return user ? { child: Boolean(user.child), catalogue: Boolean(user.child && user.catalogue) } : undefined;
  },
}));
// Beside the role gate, because it is the same kind of decision: an account that still owes
// a password change reaches the account endpoints and nothing else, whatever its role is.
app.use("/api", passwordChangeMiddleware({
  isOpen: (req) => OPEN_PATHS.has(req.path),
  isInternal: (req) => internalMediaRequest(req) || Boolean(airplayRequest(req)),
  mustChange: (req) => currentUser(req)?.mustChangePassword,
}));
app.use("/api", twoFactorSetupMiddleware({
  isOpen: (req) => OPEN_PATHS.has(req.path),
  isInternal: (req) => internalMediaRequest(req) || Boolean(airplayRequest(req)),
  required: (req) => {
    const user = currentUser(req);
    return user ? twoFactorSetupRequired(user, store.settings()) : false;
  },
}));
app.use("/api", restrictedMiddleware({
  isOpen: (req) => OPEN_PATHS.has(req.path),
  isInternal: (req) => internalMediaRequest(req) || Boolean(airplayRequest(req)),
}));
const tvUpdateUnavailable = (user: UserRecord) =>
  Boolean(user.child || user.mustChangePassword || twoFactorSetupRequired(user, store.settings()));
app.use("/api", asyncRoute(async (req, res, next) => {
  if (restrictedMode() || req.method !== "GET" || req.path !== "/auth/me"
    || req.get("x-tv-update-command") !== "1") return next();
  const info = currentSession(req);
  const user = info ? findUserById(store.users(), info.userId) : undefined;
  if (!info || !user || tvUpdateUnavailable(user)) return next();
  const request = await devices.claimUpdateRequest(info, user);
  if (request) res.locals.tvUpdateRequest = request;
  next();
}));
app.use("/api", asyncRoute(async (req, res, next) => {
  if (req.method !== "GET" || req.path !== "/auth/me" || req.get("x-tv-update") !== "1"
    || req.get("x-tv-update-channel") !== "1") return next();
  const info = currentSession(req);
  const user = info ? findUserById(store.users(), info.userId) : undefined;
  if (!info || !user || !devices.canReportUpdate(info, user)) return next();
  res.locals.tvUpdateQuiet = true;
  if (restrictedMode() || tvUpdateUnavailable(user)) return next();
  const channel = devices.openReportChannel(info, user);
  if (channel) res.locals.tvUpdateChannel = channel;
  next();
}));
const renewSession = sessionRenewal({
  currentSession,
  currentDevice,
  users: () => store.users(),
  isSecure,
  adopt: (req, token) => {
    req.headers.cookie = (req.headers.cookie ?? "").replace(new RegExp(`(^|;\\s*)${SESSION_COOKIE}=[^;]*`), `$1${SESSION_COOKIE}=${token}`);
    accessClaims.delete(req);
    devicePrincipals.delete(req);
  },
});
const reportRequest = (req: express.Request) =>
  req.method === "PUT" && /^\/auth\/devices\/current\/tv-update\/?$/i.test(req.path);
app.use("/api", (req, res, next) =>
  reportRequest(req) || res.locals.tvUpdateRequest !== undefined || res.locals.tvUpdateQuiet === true
    ? next() : renewSession(req, res, next));
// Reads only memory; a row is written when something about the device changed, or once a day.
app.use("/api", (req, res, next) => {
  if (reportRequest(req)) return next();
  if (installationRequests.has(req)) return next();
  const info = currentSession(req);
  const user = info ? findUserById(store.users(), info.userId) : undefined;
  if (info && user) {
    const identify = req.method === "GET" && req.path === "/auth/me";
    if (res.locals.tvUpdateQuiet !== true && res.locals.tvUpdateRequest === undefined) {
      devices.observe({
        info,
        user,
        identify,
        // No header leaves the name as it is (the desktop shell's own check, a staged TV client);
        // an empty one clears it.
        ...(identify ? {
          userAgent: req.get("user-agent"),
          ...(req.get("x-device-name") !== undefined ? { reportedName: readDeviceNameHeader(req.get("x-device-name")) } : {}),
        } : {}),
        address: () => clientAddress(req),
      });
    } else if (identify) {
      devices.describeCurrent(info, user, {
        userAgent: req.get("user-agent"),
        ...(req.get("x-device-name") !== undefined ? { reportedName: readDeviceNameHeader(req.get("x-device-name")) } : {}),
      });
    }
    if (identify && req.get("x-tv-update") === "1" && !tvUpdateUnavailable(user) && !restrictedMode()) {
      const channel = res.locals.tvUpdateChannel ?? devices.openReportChannel(info, user);
      if (channel) res.set("X-TV-Update", channel);
    }
  }
  next();
});

setInterval(() => {
  for (const active of activeMedia) if (active.owner.expiresAt <= Date.now()) active.res.destroy();
  for (const [id, owned] of playbackOwners) if (owned.owner.expiresAt <= Date.now()) {
    // Playback outliving the sign-in that started it is the one teardown nobody asked for.
    // Its late reads answer 410 like any other closed session, so said here or not at all.
    log("INFO", "Playback stopped, the viewer's session had expired", { id });
    void stopPlayback(id);
  }
  online.sweep();
}, 1000).unref();

const routeContext: RouteContext = {
  store, signInHistory, signInPolicy, needsSetup, currentSession, currentUser, currentDevice, isSecure, stopOwnedPlayback, stopUserSessions,
  ...(serverId === undefined ? {} : { serverId }),
  devices,
  addonUse,
  forgetMediaPlayback: (userId) => mediaServers.forgetPlaybackAdmissions(userId),
  forgetPush: async (userId, target) => {
    if ("all" in target) await notifications.removePushDestinations(userId, target.keep);
    else await notifications.removePushEndpoint(userId, target.endpoint);
  },
  requireAccess, stopContentAccess, security,
};
const { verifyAccount } = registerAuthRoutes(app, routeContext);
registerSignedInDeviceRoutes(app, {
  ...routeContext,
  devices,
  playingSids: () => {
    const sids = new Set<string>();
    for (const [, owned] of playbackOwners) sids.add(owned.owner.sid);
    // A film being downloaded to the device for offline use is not one being watched.
    for (const active of activeMedia) if (!active.device) sids.add(active.owner.sid);
    return sids;
  },
  addonPlaying: (userId) => addonPlaybacks.active().some((entry) => entry.userId === userId),
}, verifyAccount);
registerLiveRoutes(app, {
  ...routeContext,
  devices,
  hub: liveHub,
  parties,
  libraryTarget: (value, viewer) => libraryTarget(value, viewer),
  localCopies: (type, id, viewer) => localCopiesForViewer(type, id, viewer),
});
registerProfilesRoutes(app, routeContext);
registerTrackerRoutes(app, {
  ...routeContext,
  connect: trackerConnect,
  service: trackerService,
  sync: trackerSync,
  links: trackerLinks,
  secrets: trackerSecrets,
  clientId: () => traktClientId(store.settings()),
});
registerNotificationRoutes(app, {
  ...routeContext,
  notifications,
  transports: notificationTransports,
  language: notificationLanguage,
  collector: pushCollector,
  vapidPublicKey: async () => (await vapid()).publicKey,
});
registerSecurityRoutes(app, routeContext);
registerAvatarRoutes(app, { ...routeContext, avatars: avatarStore });
registerPairingRoutes(app, routeContext);
registerUsersRoutes(app, {
  ...routeContext,
  deleteUserAccess,
  permissionsChanged,
  listOwner: (id) => listStore.get(id)?.ownerId,
  listName: (id) => listStore.get(id)?.name,
  trackerSummary: (userId) => trackerService.adminSummary(userId),
  trackerDisconnect: (userId, provider) => trackerService.disconnect(userId, provider),
});
registerAccountRolesRoutes(app, { ...routeContext, permissionsChanged });
registerSourceProfilesRoutes(app, routeContext);
registerAdminSourceProfilesRoutes(app, routeContext);

/** The page only ever holds our own id, so anything it hands back is turned into the
 *  real address again before it is stored or downloaded. */
const posterOf = (value: unknown): string | undefined => {
  const raw = value ? String(value) : "";
  return raw ? images.original(raw) : undefined;
};

const mediaSource = (value: unknown): MediaInfo | undefined => {
  const media = value as MediaInfo | undefined;
  if (!media) return undefined;
  const { year: rawYear, ...rest } = media;
  const year = Number(rawYear);
  const safeYear = Number.isFinite(year) && year >= 1900 && year <= 2100 ? Math.trunc(year) : undefined;
  const gallery = (Array.isArray(media.gallery) ? media.gallery : [])
    .map((picture) => ({ ...picture, url: posterOf(picture?.url) }))
    .filter((picture): picture is { url: string; kind: "poster" | "background" | "logo" | "still" } => Boolean(picture.url))
    .slice(0, GALLERY_SIZE);
  return { ...rest, ...(safeYear ? { year: safeYear } : {}), poster: posterOf(media.poster), background: posterOf(media.background), ...(gallery.length ? { gallery } : {}) };
};

/** The catalogue poster travels with the queued job and with library metadata as well. */
const mediaView = (media: MediaInfo) => ({
  ...media,
  poster: images.proxied(media.poster),
  background: images.proxied(media.background),
  ...(media.gallery ? { gallery: media.gallery.map((picture) => ({ ...picture, url: images.proxied(picture.url) ?? picture.url })) } : {}),
});
/** A job's target is stored qualified, like every other key; the client gets the wire form,
 *  which stays relative while one library is configured. */
const jobView = async <T extends { media?: MediaInfo; target?: string }>(job: T): Promise<T> => {
  const status = "status" in job && typeof job.status === "string" ? job.status : "";
  const completedAt = "completedAt" in job && typeof job.completedAt === "string" ? job.completedAt : "";
  const current = await currentTargetArtwork(job.target, `${status}\u0000${completedAt}`);
  return {
    ...job,
    ...(job.target ? { target: wirePath(job.target) } : {}),
    // A title re-assigned since the download shows the picture the library has for it now; the
    // one captured then is what a job outside a library, or without a picture of its own, keeps.
    ...(job.media ? { media: mediaView(current === undefined ? job.media : { ...job.media, poster: current }) } : {}),
  };
};

/** The library's own picture for one job target, when that file sits in a library and has one.
 *  It is the same address the library tile draws, stamp and all, so the browser asks for the new
 *  picture after a re-assignment instead of keeping the one it cached. */
const currentTargetArtwork = async (target: string | undefined, revision = ""): Promise<string | undefined> => {
  if (!target || !parseLibraryPath(target)) return undefined;
  return targetArtworkCache.get(`${target}\u0000${revision}`, async () => {
    const file = isVideo(posixBase(target)) ? await locateFileArtwork(target) : await locateFolderArtwork(target);
    if (!file) return undefined;
    return thumbUrl(isVideo(posixBase(target)) ? "path" : "dir", wirePath(target), file);
  });
};

const publicAddonView = (addon: AddonRecord) =>
  (restrictedMode()
    ? withProxiedArtwork(publicAddonRestricted(addon), images)
    : withProxiedArtwork(publicAddon(addon), images));

app.get("/api/status", (_req, res) => {
  connectivity.probeIfDue();
  const offlineSince = connectivity.offlineSince;
  res.json({
    status: "ok",
    ...build,
    restricted: restrictedMode(),
    secure: secureMode(),
    searchEverywhere: searchEverywhereEnabled(),
    internet: connectivity.state,
    ...(offlineSince ? { offlineSince } : {}),
  });
});
// A manifest is a snapshot from the moment the addon was added: its catalogues,
// resources and id prefixes decide what the addon is asked for, so a stale copy
// quietly hides catalogues and skips sources. Refreshing rewrites the manifest and
// nothing else -- the key, the order, the role and the save rules are ours.
const storeRefreshed = async (outcomes: RefreshOutcome[]) => {
  const updated = outcomes.filter((outcome) => outcome.changed && outcome.manifest);
  if (!updated.length) return;
  const identityChanged: string[] = [];
  await store.update((state) => {
    identityChanged.push(...applyAddonManifestRefreshes(state.addons, updated));
  });
  for (const addonKey of identityChanged) await stopContentAccess({ addonKey });
  for (const outcome of updated) log("INFO", "Addon manifest updated", { name: outcome.name, from: outcome.previousVersion, to: outcome.version });
};
// The automatic round is a background chore: it never blocks the boot, it asks only
// the addons actually in use, and a provider that is down costs a log line. The
// interval lives in Settings, so the tick only asks whether a round is due -- a
// changed interval takes effect without rescheduling anything.
const AUTO_REFRESH_FIRST_MS = 30_000;
const AUTO_REFRESH_CHECK_MS = 15 * 60_000;
let autoRefreshing = false;
const autoRefresh = async () => {
  if (autoRefreshing) return;
  if (!autoRefreshEnabled() || !refreshDue(store.addonsRefreshedAt(), store.settings().addonRefreshHours)) return;
  autoRefreshing = true;
  try {
    const targets = store.addons().filter((addon) => addon.enabled);
    const outcomes = await refreshManifests(targets, loadAddon);
    await storeRefreshed(outcomes);
    await store.update((state) => { state.addonsRefreshedAt = new Date().toISOString(); });
  } finally { autoRefreshing = false; }
};
if (autoRefreshEnabled() && !testInstance()) {
  setTimeout(() => {
    void autoRefresh();
    setInterval(() => void autoRefresh(), AUTO_REFRESH_CHECK_MS).unref();
  }, AUTO_REFRESH_FIRST_MS).unref();
}
registerAddonsRoutes(app, { ...routeContext, storeRefreshed, publicAddonView });
const tmdbProvider = (language: string, outcome?: { failed: boolean }): MetaProvider | undefined => {
  const apiKey = store.settings().tmdbApiKey;
  return apiKey ? (type, id, signal) => tmdbMeta(type, id, { apiKey, language }, undefined, signal, outcome) : undefined;
};
/** The detail behind a binding: the same lookup, asking for the pictures as well. Only a
 *  title somebody just bound is read this way; the browsing paths leave the artwork to the
 *  catalogue so a tile does not change its face when TMDB happens to know the title. */
const tmdbArtworkProvider = (language: string, outcome?: { failed: boolean }, runtime = false): MetaProvider | undefined => {
  const apiKey = store.settings().tmdbApiKey;
  return apiKey ? (type, id, signal) => tmdbMeta(
    type, id, { apiKey, language, artwork: true, ...(runtime ? { runtime: true } : {}) }, undefined, signal, outcome,
  ) : undefined;
};
const tmdbConfigOf = (language: string): TmdbConfig | undefined => {
  const apiKey = store.settings().tmdbApiKey;
  return apiKey ? { apiKey, language } : undefined;
};
/** The viewer's own correction for subtitles that run ahead of the picture or behind it. */
const SUBTITLE_DELAY_LIMIT_S = 30;
const subtitleDelay = (value: unknown) => {
  const delay = Number(value);
  return Number.isFinite(delay) ? Math.max(-SUBTITLE_DELAY_LIMIT_S, Math.min(SUBTITLE_DELAY_LIMIT_S, delay)) : 0;
};

/** How many times a dropped source request is repeated, and how long between the tries. */
const SOURCE_ATTEMPTS = 3;
const SOURCE_RETRY_MS = 400;
/** A source that has just gone quiet gets one short chance instead of three long ones. Somebody
 *  is waiting on a seek, and a minute of retries against a host that is not answering reads as a
 *  player that has stopped taking clicks. */
/** How many times a broken transfer is picked up again before the viewer is told. */
const SOURCE_RESUMES = 5;
const SOURCE_QUIET_MS = 20_000;
const SOURCE_QUIET_HEADER_MS = 6_000;
const SOURCE_HEADER_MS = 30_000;
const SOURCE_SILENT_MS = 15_000;
/** What a cached answer has to repeat to be the same answer. */
const answerHeaders = (upstream: Response) => Object.fromEntries(
  ["content-type", "content-length", "content-range", "accept-ranges"]
    .map((name) => [name, upstream.headers.get(name)])
    .filter((pair): pair is [string, string] => pair[1] !== null));

/** The header and the index of a film, kept so the next FFmpeg does not fetch them again. */
const rangeCache = new RangeCache();
/** A media-server original read in bounded blocks, so FFmpeg jumping around its index costs a few requests. */
const remoteReadAhead = new RemoteReadAhead();
/** A player's reads of one remote film, served from one read of the source. */
const sharedReads = new SharedRemoteReads();
const quietSources = new Map<string, number>();
const sourceIsQuiet = (key: string) => (quietSources.get(key) ?? 0) > Date.now() - SOURCE_QUIET_MS;
const noteSourceQuiet = (key: string) => {
  quietSources.set(key, Date.now());
  while (quietSources.size > 200) quietSources.delete(quietSources.keys().next().value!);
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Every path inside the server is a qualified key; the client speaks relative paths
 *  while one library is configured, and `wirePath` is the single place that turns one
 *  back into the other. */
const singleLibrary = () => {
  const libraries = store.libraries();
  // An unqualified path cannot say which library it belongs to, so with more than one
  // configured the pass-through has no answer. Throwing beats a call site that forgot to
  // qualify a key and silently wrote into the first library instead.
  // A client that still holds a bare path from a single-library install -- a bookmark, a
  // remembered browse path -- must get the same refusal as any other invalid path, not a
  // developer's sentence. The message still names the count, for the log.
  if (libraries.length !== 1) {
    throw new AppError(`Invalid path: it names no library, and ${libraries.length} are configured.`, "err.invalidPath");
  }
  return libraries[0]!;
};
/** The folder a library really sits on: the root the probe resolved, which is the folder a
 *  root reached through a symlink points at. Without an answer the spelling is all there is. */
const realRootOf = (library: LibraryRecord) => libraryHealth.get(library.id)?.realRoot ?? path.resolve(library.root);
/** Folders inside this library that another library owns. The walk, the pickers and
 *  the prune all stop at them, or a delete would take the other library with it. Compared
 *  as folders, not as the spellings the libraries were configured with: an alias into this
 *  tree is a child of it whether or not its path reads that way. */
const carveOutsOf = (library: LibraryRecord) => {
  const libraries = store.libraries();
  const spelled = (entry: LibraryRecord) => ({ id: entry.id, root: path.resolve(entry.root) });
  const resolved = (entry: LibraryRecord) => ({ id: entry.id, root: realRootOf(entry) });
  // Both readings, unioned. Before the first probe -- and for a root that was away when its
  // probe ran -- `realRootOf` has only the spelling, and comparing spellings is what let an
  // aliased child slip through. Taking both means a missing answer can only widen the set,
  // never narrow it, so the gap before a probe fails closed rather than open.
  return new Set([
    ...carveOuts(libraries.map(spelled), spelled(library)),
    ...carveOuts(libraries.map(resolved), resolved(library)),
  ]);
};
/** True when `relative` lies in a library nested inside `library` that this viewer may not
 *  see. No viewer is the server's own work, which sees every library. */
/** Whether a path inside `library` falls in another library the viewer may not see. The
 *  carve-outs are worked out once, so a listing can test every title against them. */
const nestedHiddenTest = (library: LibraryRecord, viewer: Viewer | undefined): ((relative: string) => boolean) => {
  if (!viewer) return () => false;
  const spelled = (entry: LibraryRecord) => ({ id: entry.id, root: path.resolve(entry.root) });
  const resolved = (entry: LibraryRecord) => ({ id: entry.id, root: realRootOf(entry) });
  const parentSpelled = spelled(library);
  const parentResolved = resolved(library);
  const hidden: Array<Set<string>> = [];
  for (const other of store.libraries()) {
    if (other.id === library.id || libraryVisible(other, viewer)) continue;
    hidden.push(new Set([
      ...carveOuts([spelled(other)], parentSpelled),
      ...carveOuts([resolved(other)], parentResolved),
    ]));
  }
  if (!hidden.length) return () => false;
  const caseInsensitive = healthOf(library).caseInsensitive;
  return (relative) => Boolean(relative) && hidden.some((paths) => withinLibraryRoot(paths, relative, caseInsensitive));
};
const libraryRights = createLibraryRights({
  libraries: () => store.libraries(),
  users: () => store.users(),
  roles: () => store.roles(),
  realRootOf,
  caseInsensitive: (library) => healthOf(library).caseInsensitive,
});
const nestedHidden = (library: LibraryRecord, relative: string, viewer: Viewer | undefined): boolean =>
  nestedHiddenTest(library, viewer)(relative);
/** `nestedHidden` for one synchronous pass over a listing. Made after the last await: it keeps
 *  what the viewer may see from the first title it is asked about. */
const nestedHiddenPass = (viewer: Viewer | undefined) => oncePerLibrary((library) => nestedHiddenTest(library, viewer));
/** The library a key names, with the key's part below it. A key without a library id is
 *  the single-library pass-through; `singleLibrary` throws if there is no such library.
 *
 *  A key that names a library which is gone is a miss, not a reason to reach for another
 *  one. Substituting `singleLibrary()` there described the row from whatever library
 *  happened to be left -- handing back its file name, size and date, from a library the
 *  caller may never have been granted. */
const libraryOfKey = (key: string) => {
  const parsed = parseLibraryPath(key);
  if (!parsed) return { library: singleLibrary(), relative: key };
  const library = libraryFor(store.libraries(), parsed.libraryId);
  if (!library) throw new AppError("Invalid path.", "err.invalidPath");
  return { library, relative: parsed.relative };
};
/** Qualifies a wire path; a path that already names a library is left alone. */
const libraryKey = (value: string) => {
  const parsed = parseLibraryPath(value);
  return parsed ? libraryPath(parsed.libraryId, parsed.relative) : libraryPath(singleLibrary().id, value);
};
/** The wire form of a key: relative while one library is configured, qualified as soon as
 *  the interface has to tell several apart. Dropping a prefix it cannot attribute would
 *  hand the client a path that names the wrong library, so it never guesses. */
const wirePath = (key: string) => {
  const libraries = store.libraries();
  return libraries.length === 1 ? relativeWithin(libraries[0]!.id, key) : key;
};
const mediaPath = (key: string, ...rest: string[]) => {
  const { library, relative } = libraryOfKey(key);
  // Every route resolves its input first; this is the last line of defence, so a key that
  // slips through cannot climb out of its library through the file system call.
  const inside = posixJoin(relative, ...rest);
  if (/^[\\/]/.test(inside) || /^[A-Za-z]:/.test(inside) || inside.split(/[\\/]/).some((segment) => segment === "." || segment === "..")) {
    throw new AppError("Invalid path.", "err.invalidPath");
  }
  return path.join(library.root, toFs(inside));
};
/** Inspecting a library file reads it back over the loopback, so the url carries the
 *  qualified key -- the form `libraryTarget` resolves -- and never the filesystem path
 *  `mediaPath` returns. An absolute path names no library, and once a second library is
 *  configured it resolves to nothing at all: the probe 404s and the duration is silently
 *  lost. The key rather than `wirePath` deliberately: it resolves whichever wire format
 *  the client speaks, so the server's own probe does not depend on how many libraries
 *  happen to be configured. */
const inspectLibraryFile = (key: string) => playback.inspect({ url: `file://${key}` }).catch(() => undefined);

/** How long one file runs, read from the file itself. Only the scan's runtime check asks for
 *  it, and one sick file must never stall a run: the probe is bounded and a failure is an
 *  unknown length rather than an error. */
const SCAN_PROBE_TIMEOUT_MS = 20_000;
const durationOfKey = async (key: string): Promise<number | undefined> => {
  let timer: number | NodeJS.Timeout | undefined;
  try {
    const info = await Promise.race([
      probe(mediaPath(key)).catch(() => undefined),
      new Promise<undefined>((resolve) => { timer = setTimeout(resolve, SCAN_PROBE_TIMEOUT_MS); }),
    ]);
    return info?.duration;
  } finally {
    if (timer) clearTimeout(timer);
  }
};

/** What each library file holds, read once and remembered until the file changes. */
const libraryFileFacts = createLibraryFileFacts({
  file: path.join(DATA_DIR, "library", "file-facts.json"),
  database,
  probe: (key, signal) => probe(mediaPath(key), signal),
});
const localCopyFacts = async (copies: readonly LibraryFileStamp[], waitMs?: number) => {
  const read = await libraryFileFacts.read(copies, waitMs === undefined ? undefined : { waitMs });
  return new Map(await Promise.all([...read].map(async ([key, info]) => {
    const sidecars = await Promise.resolve().then(() => offeredSidecars(mediaPath(key)))
      .catch(() => ({ names: [] as string[] }));
    return [key, { info, subtitleSidecars: sidecars.names.map(sidecarLanguage) }] as const;
  })));
};

/** Probes are cached for half a minute, and a library whose answer changed drops the walks. */
const refreshLibraryHealth = async (read?: { stale?: boolean }) => {
  let changed = false;
  // Each probe may wait out its timeout on a sick mount; one slow disk must not hold up the rest.
  const libraries = store.libraries();
  const probes = await Promise.all(libraries.map((library) => libraryProbe.cached(library.root, read)));
  // A stale read hands back what was held, so it cannot see a change; the probes it started
  // are joined here and compared once they land, rather than waiting for the next current read.
  if (read?.stale) void refreshLibraryHealth().catch(() => undefined);
  libraries.forEach((library, index) => {
    const before = libraryHealth.get(library.id);
    const health = probes[index]!;
    if (before && (before.unreachable !== health.unreachable || before.readOnly !== health.readOnly)) changed = true;
    libraryHealth.set(library.id, health);
  });
  if (changed) invalidateLibrary();
  libraryWatches.refresh();
  return libraryHealth;
};
/** Skipped by the walk, the scan and the sweep; never removed, its metadata stays. */
const walkableLibraries = () =>
  store.libraries().filter((library) => library.enabled && !libraryHealth.get(library.id)?.unreachable);
let libraryChanged = () => {};
const libraryWatches = new LibraryWatches(walkableLibraries, (library) => watchLibrary(library.root, () => {
  invalidateLibrary();
  // The check walks every library it may, so one it would leave out has no reason to start it.
  const current = libraryFor(store.libraries(), library.id);
  if (current && automaticMetadataEnabled(current)) libraryChanged();
},
  { nfo: () => readsNfo(libraryFor(store.libraries(), library.id)) }));
/** The key as a library file stores it. Keys of another library are not ours to write. */
const relativeKeyIn = (libraryId: string, key: string) => {
  const parsed = parseLibraryPath(key);
  return parsed?.libraryId === libraryId ? parsed.relative : undefined;
};

const metaCache = createMetaCache<MetaItem>({
  ttlMs: 6 * 60 * 60_000,
  failureTtlMs: 30 * 60_000,
  limit: 500,
});
connectivity.onOnline(() => metaCache.dropPartial());
const cachedMeta = createCachedMeta({
  cache: metaCache,
  addons: () => store.addons(),
  defaultLanguage: () => prefsOf().uiLanguage,
  provider: (language, outcome, artwork) => (artwork ? tmdbArtworkProvider(language, outcome) : tmdbProvider(language, outcome)),
  prune: (meta, signal) => deadArtwork.prune(meta, signal),
  stale: staleMeta,
  offline: () => connectivity.state === "offline",
});
images.substitute = createEpisodeStills({
  season: (id, season) => {
    const config = tmdbConfigOf(prefsOf().uiLanguage);
    return config && tmdbSeasonStills(id, season, config);
  },
  videos: async (id) => (await cachedMeta("series", id))?.videos,
});
// Walking the tree is expensive, so it is held in memory for a while. The queue invalidates it once a download finishes.
// Units and entries are derived from the one walk, so a cold listing reads the disk once.
type WalkRead = { stale?: boolean };
const SLOW_WALK_MS = 5_000;
/** Per walk, the folders its depth cap left unread (as library paths), for `heldTreeOf`. */
const walkCuts = new WeakMap<FoundFile[], string[]>();
/** The libraries the same walk read without hitting an unreadable folder. */
const walkComplete = new WeakMap<FoundFile[], Set<string>>();
/** The NFO files of the same walk by library, for the libraries that read them. */
const walkNfo = new WeakMap<FoundFile[], Map<string, string[]>>();
const videoCache = new WalkCache<FoundFile[]>(async () => {
  const files: FoundFile[] = [];
  const cuts: string[] = [];
  const complete = new Set<string>();
  const nfo = new Map<string, string[]>();
  const started = performance.now();
  const perLibrary: Record<string, number> = {};
  for (const library of walkableLibraries()) {
    const libraryStarted = performance.now();
    const walk = await walkLibrary(library.root, carveOutsOf(library));
    if (walk.complete) complete.add(library.id);
    for (const file of walk.files) {
      files.push({ ...file, relative: libraryPath(library.id, file.relative) });
    }
    for (const folder of walk.cut) cuts.push(libraryPath(library.id, folder));
    if (readsNfo(library)) nfo.set(library.id, walk.nfo.map((file) => libraryPath(library.id, file)));
    perLibrary[library.id] = Math.round(performance.now() - libraryStarted);
  }
  const ms = Math.round(performance.now() - started);
  // Pages wait for this walk whenever it has expired, so a slow disk shows here first.
  if (ms >= SLOW_WALK_MS) log("WARN", "The library walk was slow", { ms, files: files.length, libraries: perLibrary });
  walkCuts.set(files, cuts);
  walkComplete.set(files, complete);
  walkNfo.set(files, nfo);
  return files;
}, 30_000);
const filesOf = (files: FoundFile[], library: LibraryRecord) =>
  files.filter((file) => relativeKeyIn(library.id, file.relative) !== undefined);
/** Title units of every library, the type of each one applied. Cached with the walk
 *  it derives from, because a catalogue-sized tree is expensive to index. */
const libraryUnits = perWalk(videoCache, (files): TitleUnit[] => {
  const nfo = walkNfo.get(files);
  return walkableLibraries().flatMap((library) =>
    withNfoFiles(titleUnits(filesOf(files, library), library.type), nfo?.get(library.id) ?? []));
});
const libraryCache = new WalkCache<LibraryEntry[]>(async () => {
  const [files, units] = await Promise.all([videoCache.get(), libraryUnits()]);
  const known = metaStore.qualifiedMeta();
  const entries: LibraryEntry[] = [];
  for (const library of walkableLibraries()) {
    const own = filesOf(files, library).map((file) => ({ ...file, relative: relativeKeyIn(library.id, file.relative)! }));
    for (const entry of buildLibrary(own)) {
      const key = libraryPath(library.id, entry.key);
      const qualified: LibraryEntry = {
        ...entry, key,
        files: entry.files.map((file) => ({ ...file, path: libraryPath(library.id, file.path) })),
      };
      const unit = unitFor(key, units);
      // A single-file title answers with its own binding before the unit's, like a browse row.
      const record = entry.kind === "collection" ? undefined : knownTitleForUnit(unit, known, isVideo(posixBase(key)) ? key : undefined);
      if (record) {
        qualified.meta = {
          type: record.type, id: record.id, name: record.name,
          description: record.description, year: record.year,
        };
      }
      entries.push(qualified);
    }
  }
  entries.sort((a, b) => b.modified.localeCompare(a.modified));
  return entries;
}, 30_000);
/** Download polling asks for the same target every few seconds. Hold the resulting address or
 *  absence independently, while the short freshness window still notices external changes on
 *  mounts whose watchers are unreliable. */
const targetArtworkCache = new FreshValueCache<string | undefined>(30_000, {
  lookupTimeoutMs: 2_000,
  timeoutResult: () => undefined,
});
/** Every library mutation -- a move, a rename, a delete, a finished download, a watcher
 *  event, a reroot -- bumps this, so a thumbnail sweep that raced one knows its `valid` set
 *  may predate the change and stops. */
let libraryEpoch = 0;
const invalidateLibrary = () => {
  libraryEpoch += 1;
  videoCache.invalidate();
  libraryCache.invalidate();
  targetArtworkCache.clear();
  localSearchIndex?.markDirty();
};

/** A binding, a suggestion or a flag changed, not a file: only the entries that carry
 *  metadata are rebuilt, and the walk of the NAS is kept. */
const invalidateLibraryMeta = () => {
  libraryEpoch += 1;
  libraryCache.invalidate();
  targetArtworkCache.clear();
  localSearchIndex?.markDirty();
};

const rootReadable = async (root: string) => { try { await access(root, constants.R_OK); return true; } catch { return false; } };

/** The sweep's collaborators. Several are wrapped in an arrow on purpose: `storeArt` and
 *  `removeArtwork` are declared further down, and a read before their declaration would pass
 *  tsc and fail the bundle at start-up. */
let fingerprintWalks: Array<{ libraryId: string; root: string; files: FoundFile[] }> | undefined;
const sweepDeps: SweepDeps = {
  libraries: async () => {
    await refreshLibraryHealth();
    const sweepable: SweepLibrary[] = [];
    for (const library of walkableLibraries()) {
      // A mount that is down must never cost the user the thumbnails stored on it, so a root
      // that cannot be read is left alone with a word in the log. A read-only root is
      // readable, so it is swept: the thumbnails live under `data/artwork/<libraryId>/`.
      if (!await rootReadable(library.root)) {
        log("WARN", "The library root could not be read, its thumbnails are left alone", { library: library.name, root: library.root });
        continue;
      }
      sweepable.push({ id: library.id, name: library.name, root: library.root, exclude: carveOutsOf(library) });
    }
    return sweepable;
  },
  scan: async (library) => {
    const walk = await listVideosChecked(library.root, library.exclude);
    // Only a complete walk speaks for the tree: a folder that could not be read must not read
    // as files that just arrived, nor let the walk's absence drop ones that are still there.
    if (walk.complete) fingerprintWalks?.push({ libraryId: library.id, root: library.root, files: walk.files });
    return walk;
  },
  // The poster is saved when the job is queued, while the source does not exist yet.
  // Without this the sweep would delete it before the download finishes.
  queuedKeys: () => queue.list().flatMap((job) => {
    const key = queuedArtworkKey(job);
    return key ? [key] : [];
  }),
  trackedKeys: (libraryId) => fingerprints.trackedKeys(libraryId),
  keep: (key) => {
    const parsed = parseLibraryPath(key);
    return Boolean(parsed && fingerprints.has(parsed.libraryId, parsed.relative));
  },
  artNames: (key) => ART_VARIANTS.flatMap((variant) => {
    const file = storeArt(key, variant);
    return file ? [path.basename(file)] : [];
  }),
  directoryOf: (libraryId) => artworks.dirOf(libraryId),
  protected: libraryId => libraryOps.holdsArtwork(libraryId),
  remove: (file) => removeArtwork(file),
  busy: () => libraryWritingNow() || renameRecovery.hasUnresolved() || libraryOps.activeItems().length > 0,
  epoch: () => libraryEpoch,
  now: () => Date.now(),
  signal: new AbortController().signal,
};
const artworkSweep = createArtworkSweep(sweepDeps);
const backupNotifier = createBackupNotifier({ database, store: notifications, users: () => store.users() });
const instanceBackups = new InstanceBackups({
  dataDir: DATA_DIR,
  folder: path.resolve(process.env.BACKUP_DIR?.trim() || path.join(DATA_DIR, "backups")),
  version: build.version,
  database,
  schedule: () => store.settings().instanceBackup ?? DEFAULT_BACKUP_SCHEDULE,
  flush: async () => {
    // All of it has to be on disk, or the copy would pass off old data as new.
    await Promise.all([...databaseFlushes(), libraryOps.flush(), store.flush()]);
    await metaStore.flushAll();
  },
  betweenStateWrites: (work) => store.betweenWrites(work),
  restoring: () => instanceRestores.restoring,
  onScheduledFailure: backupNotifier.failed,
  onHealthy: backupNotifier.healthy,
});
let restartServer!: () => void;
const instanceRestores = new InstanceRestores({
  dataDir: DATA_DIR,
  backups: instanceBackups,
  version: build.version,
  databaseSchema: Math.max(...MIGRATIONS.map(({ version }) => version)),
  stateSchema: SCHEMA_VERSION,
  keyFile: mediaServerKeyFile,
  users: () => store.users(),
  libraryBusy: () => libraryWritingNow() || renameRecovery.hasUnresolved() || libraryOps.activeItems().length > 0 || libraryOps.unfinished().length > 0,
  destinations: async () => (await database?.all<{ id: string }>("SELECT id FROM notification_destinations") ?? []).map(({ id }) => id),
  restart: () => restartServer(),
});
const maintenance = createMaintenance({
  tasks: [
    { name: "images", run: () => images.maintain() },
    { name: "artworks", run: () => artworks.maintain() },
    { name: "remote-images", run: () => remoteImages.maintain() },
    { name: "notifications", run: () => notifications.prune() },
    { name: "sign-in-history", run: () => signInHistory.prune() },
    { name: "devices", run: () => devices.prune(store.users()) },
    { name: "addon-use", run: () => addonUse.prune(store.users()) },
    { name: "sign-in-policy", run: () => signInPolicy.prune(() => store.pendingSignIns().map(({ id }) => id)) },
    { name: "instance-backup", run: async (signal) => { if (!testInstance()) await instanceBackups.runIfDue(signal); } },
    // The pass signal is swapped in here: the sweep is built once so its empty-library
    // memory survives between passes, and the signal only exists while a pass is running.
    {
      name: "artwork-sweep",
      run: async (signal) => {
        sweepDeps.signal = signal;
        const walks: NonNullable<typeof fingerprintWalks> = [];
        fingerprintWalks = walks;
        try {
          await artworkSweep();
          if (signal.aborted) return;
          // The walks took minutes; a library forgotten meanwhile must not come back as rows.
          const configured = new Set(store.libraries().map((library) => library.id));
          for (let index = walks.length - 1; index >= 0; index -= 1) {
            if (!configured.has(walks[index]!.libraryId)) walks.splice(index, 1);
          }
          const walkedIds = new Set(walks.map((walk) => walk.libraryId));
          const complete = store.libraries().filter((library) => library.enabled).every((library) => walkedIds.has(library.id));
          const hashBusy = () => sweepDeps.busy()
            || playbackBusy()
            || queue.list().some((job) => job.status === "checking" || job.status === "downloading");
          const pairs = await fingerprints.reconcile(walks, { busy: hashBusy, complete });
          const fingerprintedWalks = walks.filter((walk) => !fingerprints.lastSkippedWalks.has(walk.libraryId));
          const result = await carryMovePairs(
            pairs,
            async (pair) => {
              const targetFiles = pair.folder
                ? walks.flatMap((walk) => walk.libraryId === pair.toLibraryId
                  ? walk.files
                    .filter((file) => isPathWithin(file.relative, pair.to))
                    .map((file) => libraryPath(walk.libraryId, file.relative))
                  : [])
                : undefined;
              await carryHandMove(
                libraryPath(pair.libraryId, pair.from),
                libraryPath(pair.toLibraryId, pair.to),
                pair.folder,
                targetFiles,
              );
              await metaStore.flush();
              await seen.flush();
            },
            (pair) => fingerprints.commitPair(pair),
            async () => {
              if (fingerprints.lastDeferred) return;
              const observedAt = new Date();
              for (const walk of fingerprintedWalks) seen.observe(walk.libraryId, walk.files, observedAt);
            },
          );
          const carried = result.carried;
          if (result.failed) log("WARN", "A library item moved outside the app could not have its records carried");
          if (carried) {
            invalidateLibrary();
            await metaStore.flush();
          }
          const roots = new Map(fingerprintedWalks.map((walk) => [walk.libraryId, walk.root]));
          const hashed = await fingerprints.hashPending(roots, hashBusy);
          await fingerprints.flush();
          log("INFO", "Library file fingerprints checked", {
            carried,
            folders: pairs.filter((pair) => pair.folder).length,
            ambiguous: fingerprints.lastAmbiguous,
            hashed,
          });
        } finally {
          fingerprintWalks = undefined;
        }
      },
    },
  ],
});
const localCopiesForViewer = async (type: string, id: string, viewer: Viewer) => {
  const visible = visibleLibraries(store.libraries(), viewer);
  const [files, units] = await Promise.all([libraryFiles({ stale: true }), libraryUnits({ stale: true })]);
  const hidden = nestedHiddenPass(viewer);
  const records = Object.fromEntries(Object.entries(metaStore.qualifiedMeta())
    .filter(([key]) => {
      const parsed = parseLibraryPath(key);
      const library = parsed ? libraryFor(visible, parsed.libraryId) : undefined;
      return Boolean(parsed && library && !hidden(library, parsed.relative));
    }));
  const apiKey = store.settings().tmdbApiKey;
  const titleIds = await localTitleIds(type, id, records, apiKey ? { apiKey, language: "en" } : undefined);
  const copies = localCopies({ type, id, titleIds, files, units, records, libraries: visible });
  const names = new Map(visible.map((library) => [library.id, library.name]));
  return copies.map((copy) => ({
    key: copy.key, libraryId: copy.libraryId, libraryName: names.get(copy.libraryId) ?? "",
    path: wirePath(copy.key), size: copy.size, modified: copy.modified,
  }));
};
const localCopyForDevice = async (type: string, id: string, viewer: Viewer) => {
  const enabled = new Set(visibleLibraries(store.libraries(), viewer).filter((library) => library.enabled).map((library) => library.id));
  const copy = (await localCopiesForViewer(type, id, viewer)).find((candidate) => enabled.has(candidate.libraryId));
  return copy ? { path: copy.path, libraryId: copy.libraryId } : undefined;
};
const tvAddonLibraryTitles = async (viewer: Viewer) => {
  const visible = visibleLibraries(store.libraries(), viewer).filter((library) => library.enabled);
  const byId = new Map(visible.map((library) => [library.id, library]));
  const [files, units] = await Promise.all([libraryFiles({ stale: true }), libraryUnits({ stale: true })]);
  const records = metaStore.qualifiedMeta();
  const hidden = nestedHiddenPass(viewer);
  const newest = new Map<string, string>();
  for (const file of files) {
    const parsed = parseLibraryPath(file.relative);
    const library = parsed ? byId.get(parsed.libraryId) : undefined;
    if (!parsed || !library || hidden(library, parsed.relative)) continue;
    const unit = unitFor(file.relative, units);
    if (!unit || !isPathWithin(file.relative, unit.key)) continue;
    const current = newest.get(unit.key);
    if (!current || file.modified > current) newest.set(unit.key, file.modified);
  }
  return units.flatMap((unit) => {
    const parsed = parseLibraryPath(unit.key);
    const library = parsed ? byId.get(parsed.libraryId) : undefined;
    if (!parsed || !library || hidden(library, parsed.relative)) return [];
    const record = knownTitleForUnit(unit, records);
    const filename = posixBase(unit.relative);
    const label = isVideo(filename) ? filename.replace(/\.[^.]+$/, "") : filename;
    return [{
      key: unit.key,
      libraryId: library.id,
      kind: unit.kind,
      name: record?.name || label,
      label,
      ...(record?.year ? { year: record.year } : {}),
      ...(record?.description ? { description: record.description } : {}),
      ...(record?.id && /^(?:tt\d+|tmdb:\d+)$/.test(record.id) ? { catalogId: record.id } : {}),
      added: newest.get(unit.key) ?? "",
    }];
  });
};
const tvAddonTitleFiles = async (key: string, viewer: Viewer) => {
  const parsed = parseLibraryPath(key);
  const library = parsed ? libraryFor(visibleLibraries(store.libraries(), viewer), parsed.libraryId) : undefined;
  if (!parsed || !library || !library.enabled || nestedHidden(library, parsed.relative, viewer)) return [];
  const [files, units] = await Promise.all([libraryFiles({ stale: true }), libraryUnits({ stale: true })]);
  const records = metaStore.qualifiedMeta();
  const unit = unitFor(key, units);
  const known = knownTitleForUnit(unit, records);
  const series = known?.type === "series" || unit?.kind === "series";
  const hidden = nestedHiddenPass(viewer);
  return files.flatMap((file) => {
    const own = parseLibraryPath(file.relative);
    if (!own || own.libraryId !== library.id || !isVideo(posixBase(file.relative))
      || !isPathWithin(file.relative, key) || hidden(library, own.relative)) return [];
    const record = records[file.relative]?.id ? records[file.relative] : undefined;
    const numbers = series ? episodeNumberOf(file.relative, record, { loose: true }) : undefined;
    return [{
      key: file.relative,
      libraryId: library.id,
      size: file.size,
      modified: file.modified,
      ...(numbers ? { season: numbers.season, episode: numbers.episode } : {}),
    }];
  });
};
const tvAddonTitleArtwork = async (key: string, role: "poster" | "background") => {
  const located = isVideo(posixBase(key))
    ? await locateFileArtwork(key, role === "poster" ? "poster" : "wide")
    : await locateFolderArtwork(key, role === "poster" ? "poster" : "wide");
  const parsed = parseLibraryPath(key);
  const library = parsed ? libraryFor(store.libraries(), parsed.libraryId) : undefined;
  if (!located || !parsed || !library) return undefined;
  return (await resolveArtworkFile(located, store.libraries(), artworks.directory))?.path;
};
const catalogPages = new CatalogPageCache();
const remoteOwnership = createRemoteOwnership({
  tmdbOf: (kind, imdb) => tmdbIds.tmdbOf(kind, imdb),
  imdbOf: (kind, tmdbId) => tmdbIds.imdbOf(kind, tmdbId),
});
registerCatalogRoutes(app, {
  ...routeContext, tmdbProvider, cachedMeta, prefsOf, libraryTarget, ownerOf, trackMedia, libraryKey, nestedHidden, connectivity,
  catalogPages, offeredSources: (streams) => sourcePauses.offered(streams),
  // The walk caches are declared below this call, so they are read inside the body rather
  // than captured here: a direct reference would throw in the temporal dead zone at start-up.
  localCopies: localCopiesForViewer,
  ownedTitles: (viewer) => {
    const visible = visibleLibraries(store.libraries(), viewer);
    const records = Object.entries(metaStore.qualifiedMeta())
      .filter(([key]) => {
        const parsed = parseLibraryPath(key);
        const library = parsed ? libraryFor(visible, parsed.libraryId) : undefined;
        return Boolean(parsed && library && !nestedHidden(library, parsed.relative, viewer));
      })
      .map(([, record]) => record);
    return ownedTitleKeys(records, (kind, imdb) => tmdbIds.tmdbOf(kind, imdb));
  },
  remoteOwnedTitles: (req, credits, signal) => {
    const authority = authorityOf(req);
    return remoteOwnership({
      id: authority.actor.id,
      libraries: (abort) => mediaServers.visibleLibraries(authority, abort),
      titlesWithPerson: (libraryId, person, abort) => mediaServers.titlesWithPerson(authority, libraryId, person, abort),
      heldTitles: (libraryId, titles, abort) => mediaServers.heldTitles(authority, libraryId, titles, abort),
    }, credits, signal);
  },
  localCopyFacts,
  // The same two reads, and for the same reason: only the last walk of a library is needed to
  // name the episode a bound file holds.
  libraryUnits: () => libraryUnits({ stale: true }),
  ownRecord: (relative, records) => ownRecord(relative, records),
  metaStore, externalIds, debridReady: (infoHash) => debridReady.has(infoHash),
  subtitleDelay, mediaSources: mediaServerSources,
});
registerFilmSeriesRoutes(app, {
  ...routeContext,
  queue,
  posterOf,
  nestedHidden,
  cachedMeta,
  defaultDownloadLibrary: downloadDefaultLibrary,
  prefsOf,
  dataOf,
  ownedTitles: (viewer) => {
    const visible = visibleLibraries(store.libraries(), viewer);
    const records = Object.entries(metaStore.qualifiedMeta())
      .filter(([key]) => {
        const parsed = parseLibraryPath(key);
        const library = parsed ? libraryFor(visible, parsed.libraryId) : undefined;
        return Boolean(parsed && library && !nestedHidden(library, parsed.relative, viewer));
      })
      .map(([, record]) => record);
    return ownedTitleKeys(records, (kind, imdb) => tmdbIds.tmdbOf(kind, imdb));
  },
  authorityOf,
  remote: {
    visibleLibraries: (authority, signal) => mediaServers.visibleLibraries(authority, signal),
    matchingItems: (authority, libraryId, type, catalogId, signal, nameHint) =>
      mediaServers.matchingItems(authority, libraryId, type, catalogId, signal, nameHint),
    movieIds: (authority, libraryId, signal) => mediaServers.movieIds(authority, libraryId, signal),
    hasUnaskableFilms: (authority) => mediaServers.hasUnaskableFilms(authority),
  },
  imageProxy: images,
  members: filmSeriesMembers,
});
const listLocalTitles = (viewer: Viewer): ReadonlyMap<string, string> => {
  // One pass over the records: the binding in the first library by order wins, then the lowest key.
  const visible = new Map(visibleLibraries(store.libraries(), viewer).map((library) => [library.id, library]));
  const best = new Map<string, { key: string; order: number }>();
  for (const [key, record] of Object.entries(metaStore.qualifiedMeta())) {
    if (!record.id || (record.type !== "movie" && record.type !== "series")) continue;
    const parsed = parseLibraryPath(key);
    const library = parsed ? visible.get(parsed.libraryId) : undefined;
    if (!parsed || !library || nestedHidden(library, parsed.relative, viewer)) continue;
    const titleKey = `${record.type}:${record.id}`;
    const current = best.get(titleKey);
    if (!current || library.order < current.order || (library.order === current.order && key < current.key)) {
      best.set(titleKey, { key, order: library.order });
    }
  }
  return new Map([...best].map(([titleKey, { key }]) => [titleKey, key]));
};
const listRoutes = registerListRoutes(app, {
  ...routeContext,
  lists: listStore,
  localTitles: listLocalTitles,
  listsRemoved,
  remoteLibraries: (req) => mediaServers.visibleLibraries(authorityOf(req)),
  posterOf,
  proxied: (value) => images.proxied(value),
  mdblistKey: () => store.settings().mdblistApiKey,
  tmdb: () => tmdbConfigOf(prefsOf().uiLanguage),
  listSync,
  trackerSync,
  traktWatchlist: {
    listId: (userId) => (trackerAccountActive(userId) ? trackerLinks.link(userId, "trakt")?.watchlistListId : undefined),
    queue: async (userId, item, action) => {
      let queued = false;
      await store.update((state) => {
        const data = state.userData?.[userId];
        if (!data) return false;
        const identity = titleIdentity(item.type, item.titleId);
        const added = queueWatchlistChange(data, trackerLinks.providers(userId), {
          type: item.type,
          titleId: identity.canonical,
          aliases: identity.aliases,
        }, action, new Date());
        if (!added) return false;
        queued = true;
      });
      if (!queued) return false;
      if (!testInstance()) trackerWorker.kick(userId);
      return true;
    },
  },
  newId: newListId,
});
/** `stale` is for a caller that only renders what it gets: it may be answered with the last
 *  walk while the next one runs. Anything that acts on the tree asks for a current one. */
const libraryFiles = (read?: WalkRead) => videoCache.get(read);
const libraryFilesIn = async (library: LibraryRecord) => filesOf(await libraryFiles(), library);
const libraryNfoIn = async (library: LibraryRecord) => walkNfo.get(await libraryFiles())?.get(library.id) ?? [];
const libraryEntries = (read?: WalkRead) => libraryCache.get(read);
/** The held walk of one library as a browse index, rebuilt only when the walk is. */
const heldTrees = new WeakMap<FoundFile[], Map<string, HeldTree>>();
const heldTreeOf = async (library: LibraryRecord): Promise<HeldTree | undefined> => {
  if (!walkableLibraries().some((candidate) => candidate.id === library.id)) return undefined;
  const files = await libraryFiles({ stale: true });
  let byLibrary = heldTrees.get(files);
  if (!byLibrary) {
    byLibrary = new Map();
    heldTrees.set(files, byLibrary);
  }
  let tree = byLibrary.get(library.id);
  if (!tree) {
    tree = heldTree(filesOf(files, library).map((file) => ({
      ...file,
      relative: relativeKeyIn(library.id, file.relative)!,
    })), (walkCuts.get(files) ?? []).flatMap((folder) => relativeKeyIn(library.id, folder) ?? []));
    byLibrary.set(library.id, tree);
  }
  return tree;
};

if (searchEverywhereEnabled()) {
  const index = new LocalSearchIndex({ entries: () => libraryEntries({ stale: true }) });
  localSearchIndex = index;
  const scheduler = new SearchScheduler();
  const discoverDeps: DiscoverDeps = {
    user: (id) => findUserById(store.users(), id),
    addons: () => store.addons(),
    addonOrder: (user) => orderFor(user, "search", storeOrderSource(store)),
    libraries: () => store.libraries(),
    localIndex: index,
    localPoster: (entry) => currentTargetArtwork(entry.key),
    remote: {
      visibleLibraries: (authority) => mediaServers.visibleLibraries(authority),
      searchLibrary: (authority, libraryId, query, signal) =>
        mediaServers.searchLibrary(authority, libraryId, query, signal),
      matchingItems: (authority, libraryId, type, catalogId, signal) =>
        mediaServers.matchingItems(authority, libraryId, type, catalogId, signal),
      canSearchLibrary: (userId, libraryId, generation) =>
        mediaServers.canSearchLibrary(userId, libraryId, generation),
      libraryGeneration: (libraryId) => mediaServers.searchLibraryGeneration(libraryId),
    },
    mediaAuthority: searchMediaAuthority,
    // The fetch outlives the request that started it, so this stays on secure mode alone.
    rewriteMeta: (meta) => artworkAsked.run(false, () => images.rewriteMeta(meta)),
  };
  searchSessions = new SearchSessionManager({
    scheduler,
    discover: (authority, request, sessionId) => discoverSources(discoverDeps, authority, request, sessionId),
    knownIds: (ids, kind) => {
      const cached = ids.imdb === undefined ? undefined : externalIds.cachedIds(ids.imdb);
      const tmdb = kind === "movie" ? cached?.tmdbMovie : cached?.tmdbTv;
      return tmdb === undefined ? {} : { tmdb };
    },
  });
  catalogSearchSessions = new CatalogSearchManager({
    scheduler,
    targets: (authority, request) => {
      const user = findUserById(store.users(), authority.userId);
      if (!user || user.disabled) return [];
      const addons = orderedForUser(
        allowedAddons(store.addons(), user),
        orderFor(user, "search", storeOrderSource(store)),
      );
      return searchableCatalogs(
        addons,
        request.type,
        request.scope
          ? { ...request.scope, respectGlobalSearch: false }
          : { respectGlobalSearch: true },
      );
    },
    stillAllowed: (authority, target) => {
      const user = findUserById(store.users(), authority.userId);
      if (!user || user.disabled) return false;
      const addon = store.addons().find((candidate) => candidate.key === target.addon.key);
      if (!addon || !addonAllowed(addon, user)) return false;
      return searchableCatalogs([addon], undefined, {
        addonKey: addon.key,
        catalogType: target.definition.type,
        catalogId: target.definition.id,
      }).length > 0;
    },
    fetchPage: (target, query, skip, signal, key) =>
      fetchCatalogPage(target, query, skip, { signal, key, interactive: true }),
    // The snapshot is built when a waiter wakes, which may be another request. See the route.
    rewriteMeta: (meta) => artworkAsked.run(false, () => images.rewriteMeta(meta)),
  });
}

/** The address of a thumbnail never changes, so without a stamp the browser keeps
 *  showing the frame it loaded before the title was matched. */
const artStamp = async (file: string) => {
  const info = await stat(file).catch(() => undefined);
  return info ? Math.round(info.mtimeMs).toString(36) : "0";
};
/** The libraries the viewer may see, as browse rows, for an empty path while more than one
 *  is configured. Counts come from the walks the library listing already holds, so opening
 *  the root does not walk the tree again. */
const libraryRootBrowse = async (viewer: Viewer, options: { prewarm?: boolean } = {}) => {
  // The rows only render, so the last probe will do; a change it finds lands on the next visit.
  await refreshLibraryHealth({ stale: true });
  const [stats, entries] = await Promise.all([libraryStats({ stale: true }), libraryEntries({ stale: true })]);
  let pending = false;
  const items = await Promise.all([...visibleLibraries(store.libraries(), viewer)].sort((a, b) => a.order - b.order).map(async (library) => {
    const counts = stats.get(library.id) ?? { titles: 0, files: 0, bytes: 0 };
    const key = libraryPath(library.id, "");
    const path = wirePath(key);
    const posters = new Set<string>();
    let mosaic: string | undefined;
    const previewEntries = entries.filter((entry) => parseLibraryPath(entry.key)?.libraryId === library.id);
    if (library.mosaic !== false) {
      const records = metaStore.meta(library.id);
      const visible = previewEntries.filter((entry) => {
        const relative = relativeKeyIn(library.id, entry.key);
        return relative !== undefined && !mosaicSkipped(relative, records);
      });
      // One picture per distinct film: two encodes or two folders that resolved to the same
      // catalogue title contribute one poster. Deduplicating before the artwork lookups keeps
      // a large collection from paying for the same picture twice.
      const distinct = mosaicIdentities(visible.map((entry) => ({ key: entry.key, meta: entry.meta })), 5);
      const previews = await Promise.all(distinct.map(async (source) => {
        const entry = visible.find((candidate) => candidate.key === source.key)!;
        const art = await locateArtwork(entry);
        // Only a bound title has catalogue artwork to wait for. An unbound folder is shown as
        // it is rather than paying for a video frame the mosaic never asked to generate.
        if (!art && entry.meta?.id && !options.prewarm) { scheduleArtwork(entry); pending = true; }
        return { art, poster: await thumbUrl("key", wirePath(entry.key), art) };
      }));
      for (const preview of previews) if (preview.poster) posters.add(preview.poster);
      const fan = previews.filter((preview) => preview.art !== undefined);
      if (fan.length > 1) {
        const versions = await Promise.all(fan.map((preview) => artStamp(preview.art as string)));
        mosaic = `/api/library/mosaic?key=${encodeURIComponent(key)}&v=${encodeURIComponent(MosaicCache.stamp(versions))}`;
      }
    }
    return {
      kind: "library" as const, libraryId: library.id, name: library.name, label: library.name,
      type: library.type, enabled: library.enabled,
      fileCount: counts.files, titles: counts.titles, size: counts.bytes,
      unreachable: healthOf(library).unreachable, readOnly: healthOf(library).readOnly,
      path, posters: [...posters], ...(mosaic === undefined ? {} : { mosaic }), poster: await thumbUrl("dir", path, await locateFolderArtwork(key)),
    };
  }));
  return { path: "", items, total: items.length, pending };
};

/** The address of one shape's variant. The poster address is the one the interface already
 *  holds, so the shape is named only for a backdrop. */
const thumbUrl = async (param: "path" | "dir" | "key", value: string, art: string | undefined, shape: ArtShape = "poster") =>
  (art
    ? `/api/library/thumb?${param}=${encodeURIComponent(value)}${shape === "wide" ? "&shape=wide" : ""}&v=${await artStamp(art)}`
    : undefined);

/** A job for a library that has been removed meanwhile is dropped without a word. */
const libraryGone = (key: string) => {
  const id = /(?:^|:)(lib_[A-Za-z0-9]+)(?:\/|$)/.exec(key)?.[1];
  return id !== undefined && !libraryFor(store.libraries(), id);
};
const artworkQueue = new ArtworkQueue(libraryGone);
const fileExists = async (file: string) => { try { await access(file); return true; } catch { return false; } };
const dataArtworkFile = (key: string) => artworks.file(key);

/** Every removal of a generated thumbnail goes through here: the cache counts bytes it wrote,
 *  and an entry left behind after its file is gone makes the next eviction drop a live picture. */
const removeArtwork = async (file: string) => {
  await rm(file, { force: true });
  await artworks.removed(file);
  targetArtworkCache.clear();
};

/** A generated thumbnail is counted against the cache ceiling; the same picture written
 *  next to the media is the folder's own and is neither counted nor evicted. */
const saveGenerated = async (target: string, write: () => Promise<boolean>) => {
  const saved = await write();
  if (saved) {
    await artworks.written(target);
    targetArtworkCache.clear();
  }
  return saved;
};

/** A write next to the media that failed is a better signal than the next scheduled probe:
 *  the mount may have turned read-only, filled up or gone. The probe is forgotten, so the
 *  next `GET /api/libraries` asks the disk again, and the failure is said out loud once. */
const saveArtwork = async (key: string, target: string, write: () => Promise<boolean>) => {
  const saved = await saveGenerated(target, write);
  if (!saved && artworkBesideMediaFor(key)) {
    const { library } = libraryOfKey(key);
    libraryProbe.invalidate(library.root);
    log("WARN", "Artwork could not be written next to the media", { key, library: library.id, root: library.root });
  }
  return saved;
};

/** `saveArtwork` with the reason kept, for the pictures the catalogue hands us: one of them not
 *  arriving used to be silent end to end, and a blank title nobody can explain is worse than a
 *  warning in the log. */
const saveArtworkReport = async (
  key: string, target: string, taken: PictureOutcome, what: string,
  save: (target: string, picture: Picture) => Promise<PosterOutcome>,
) => {
  let refusal: Extract<PosterOutcome, { ok: false }> | undefined = taken.ok ? undefined : taken;
  const saved = taken.ok && await saveArtwork(key, target, async () => {
    const outcome = await save(target, taken.picture);
    if (!outcome.ok) refusal = outcome;
    return outcome.ok;
  });
  if (!saved) log("WARN", `${what} could not be saved`, { key, host: hostOf(taken.ok ? taken.picture.url : taken.url), target, reason: refusal?.reason ?? "no-file", detail: refusal?.detail });
  return saved;
};
const savePosterReport = (key: string, target: string, taken: PictureOutcome, what: string) =>
  saveArtworkReport(key, target, taken, what, savePicture);
/** The wide variant is narrowed on the way in, which is why it has a writer of its own. */
const saveBackdropReport = (key: string, target: string, taken: PictureOutcome) =>
  saveArtworkReport(key, target, taken, "The catalogue backdrop", saveBackdropPicture);

/** The picture to store under one variant.
 *
 *  The poster is whatever the catalogue calls the poster, even when it turns out to be
 *  landscape: it is the picture the viewer was looking at when they pressed download, and the
 *  library has to show them that one back. A tile letterboxes it if it has to.
 *
 *  The wide variant is decorative, so there the proportions decide. A `background` that is
 *  really a portrait picture -- addons do hand those out -- would be letterboxed in every
 *  landscape frame it was ever drawn in, so the poster takes the slot instead when the poster
 *  is the landscape one of the two. Fetched only after the named address contradicts itself,
 *  so an ordinary title costs no more than it did. */
const catalogArt = async (wanted: ArtShape, posterUrl?: string, backdropUrl?: string) => {
  const ownUrl = wanted === "wide" ? backdropUrl : posterUrl;
  if (!ownUrl) return undefined;
  const own = await takePicture(ownUrl);
  if (wanted !== "wide" || !own.ok || !posterUrl) return own;
  // An addon that names its own poster as the backdrop is handing over a portrait picture, not
  // a backdrop. It fills the wide slot only when it really is a landscape one; otherwise the slot
  // is left empty so the frame grab -- a real wide picture -- takes it.
  if (posterUrl === ownUrl) return pictureShape(own.picture.data) === "wide" ? own : undefined;
  if (pictureShape(own.picture.data) !== "poster") return own;
  const poster = await takePicture(posterUrl);
  if (!poster.ok || pictureShape(poster.picture.data) !== "wide") return own;
  log("INFO", "The catalogue's background is a portrait picture, its poster took the wide variant", { host: hostOf(posterUrl) });
  return poster;
};

/** Someone else's picture in the folder always wins: nothing is overwritten or regenerated. */
async function locateArtwork(entry: LibraryEntry, shape: ArtShape = "poster") {
  const directory = entryDirectory(entry);
  if (directory) {
    const folder = mediaPath(directory);
    const existing = await findArtwork(folder, artNames(shape));
    if (existing) return path.join(folder, existing);
  }
  const own = storeArt(libraryKey(entry.key), shape);
  return own && await fileExists(own) ? own : undefined;
}

/** Fills a missing thumbnail: the poster from metadata first, otherwise a representative frame from the video. */
function scheduleArtwork(entry: LibraryEntry) {
  // Repeated polling asks for the same missing thumbnail before the first attempt
  // finishes; without this it would queue the same expensive job over and over.
  if (artworkQueue.has(entry.key)) return;
  artworkQueue.run(entry.key, async () => {
    if (await locateArtwork(entry)) return;
    const directory = entryDirectory(entry);
    const target = directory && await placesArtworkBesideMedia(entry.key) ? path.join(mediaPath(directory), POSTER_OUTPUT) : dataArtworkFile(libraryKey(entry.key));
    await mkdir(path.dirname(target), { recursive: true });
    if (await catalogPosterIfBound(libraryKey(entry.key), target)) return;
    if (await locateArtwork(entry)) return;
    if (await catalogPosterIfBound(libraryKey(entry.key), target)) return;
    const source = entry.files[0];
    if (!source) return;
    const info = await inspectLibraryFile(source.path);
    if (await saveArtwork(entry.key, target, () => saveFrame(mediaPath(source.path), target, framePosition(info?.duration)))) {
      log("INFO", "Thumbnail generated from the video", { key: entry.key });
    }
  });
}

/** The roots this process honours: the operator's, rebuilt from the environment on every
 *  boot, plus the ones granted from the interface. */
const libraryGrants = () => mergeGrants(envGrants(process.env.LIBRARY_ROOTS, DOWNLOAD_DIR), store.grants());

/** A granted root as the picker renders it: where it came from and whether this process
 *  may write into it. */
const grantRows = async () => Promise.all(libraryGrants().map(async (grant) => ({
  ...grantView(grant),
  writable: await access(grant.path, constants.W_OK).then(() => true, () => false),
})));

/** Titles, files and bytes per library, taken from the walks the listing already caches. */
const libraryStats = async (read?: WalkRead) => {
  const [entries, files, units] = await Promise.all([libraryEntries(read), libraryFiles(read), libraryUnits(read)]);
  const stats = new Map<string, { titles: number; files: number; bytes: number }>();
  for (const library of store.libraries()) stats.set(library.id, { titles: 0, files: 0, bytes: 0 });
  for (const entry of entries) {
    const stat = stats.get(parseLibraryPath(entry.key)?.libraryId ?? "");
    if (stat) stat.bytes += entry.size;
  }
  // Counted by title, not by top-level entry: a "Films" folder is one entry and holds hundreds.
  for (const unit of units) {
    const stat = stats.get(parseLibraryPath(unit.key)?.libraryId ?? "");
    if (stat) stat.titles += 1;
  }
  for (const file of files) {
    const stat = stats.get(parseLibraryPath(file.relative)?.libraryId ?? "");
    if (stat) stat.files += 1;
  }
  return stats;
};

/** Fills the walks the first library visit would otherwise pay for on the spot. Best-effort
 *  and read-only: it takes the caches the listing already keeps, so a visit arriving at the
 *  same moment shares the work instead of walking the tree twice. Nothing waits on it and a
 *  failure is the visit's own problem, so it is logged and dropped rather than left to reject
 *  into an unhandled promise. */
const warmLibraryCaches = async () => {
  try {
    await refreshLibraryHealth();
    const [stats] = await Promise.all([libraryStats({ stale: true }), libraryEntries({ stale: true })]);
    // The overview's mosaics are the first pictures anybody waits for, so the ones still
    // missing are queued now rather than on the first visit.
    await libraryRootBrowse({ id: "", role: "admin" });
    log("DEBUG", "Library caches warmed", { libraries: stats.size });
  } catch (error) {
    log("WARN", "The library warm-up failed", { reason: error instanceof Error ? error.message : String(error) });
  }
};

/** A library the probes have not answered for yet. The guard reads the fold from here, and an
 *  unknown fold folds: refusing a delete the user has to do another way costs less than a
 *  library that was inside the folder. */
const healthOf = (library: LibraryRecord): LibraryHealth =>
  libraryHealth.get(library.id) ?? { unreachable: false, readOnly: false, realRoot: path.resolve(library.root), caseInsensitive: true };

/** Whether a poster for this key may be written next to the media. The library of the key
 *  decides, alone: an added archive, a read-only mount and one that is away all keep their
 *  folder, and a curated library says no for its own tree. */
const artworkBesideMediaFor = (key: string) => {
  const { library } = libraryOfKey(key);
  return artworkBesideMedia(library, healthOf(library));
};
/** The same for a picture about to be made. A title identified by an NFO file belongs to a
 *  folder another program looks after, and reading that file promises to leave it as it was. */
const placesArtworkBesideMedia = async (key: string) => {
  if (!artworkBesideMediaFor(key)) return false;
  if (!readsNfo(libraryOfKey(key).library)) return true;
  return !besideNfo(key, await libraryUnits());
};

/** The wire view of a library. `root` reaches only a caller who can act on it. Restricted
 *  mode withholds it because the picker discloses host layout to somebody at the keyboard and
 *  a shared instance renders names and counts only; an ordinary account is withheld it for
 *  the same reason, and loses nothing by it -- every view it has names a library by id. */
const libraryView = (library: LibraryRecord, health: LibraryHealth, stats: { titles: number; files: number; bytes: number }, admin: boolean, canDownload: boolean, rights: { editMetadata: boolean; manageFiles: boolean }) => ({
  id: library.id, name: library.name, type: library.type,
  ...(restrictedMode() || !admin ? {} : { root: toPosix(library.root) }),
  enabled: library.enabled, order: library.order, addedAt: library.addedAt,
  writeArtwork: library.writeArtwork,
  mosaic: library.mosaic !== false,
  showInContinueWatching: library.showInContinueWatching !== false,
  showOnHome: library.showOnHome !== false,
  showInFavorites: library.showInFavorites !== false,
  showInSearch: library.showInSearch !== false,
  autoScanMetadata: automaticMetadataEnabled(library),
  readNfo: readsNfo(library),
  writeNfo: writesNfo(library),
  ...(admin ? { visibleTo: library.visibleTo ?? [] } : {}),
  rights,
  unreachable: health.unreachable, readOnly: health.readOnly,
  // Whether a download may be saved here by the account that is asking: switched on, reachable,
  // not read-only, and the account may download to a library at all. `visible` is implied -- only
  // the libraries the caller can see are listed.
  writable: library.enabled && !health.unreachable && !health.readOnly && canDownload,
  defaultMovie: store.settings().defaultMovieLibrary === library.id,
  defaultSeries: store.settings().defaultSeriesLibrary === library.id,
  titles: stats.titles, files: stats.files, bytes: stats.bytes,
  ...(restrictedMode() || !admin ? {} : strandedReroot(library.id)),
});
/** A re-root whose content went over but whose switch was refused: the folder the content is in. */
const strandedReroot = (libraryId: string) => {
  const stranded = libraryOps.unfinished().find(({ operation }) => operation.op === "reroot" && operation.libraryId === libraryId);
  return stranded?.operation.op === "reroot" ? { rerootStranded: toPosix(stranded.operation.to) } : {};
};

/** The folder picker. It exists for deployments without a native dialog -- a desktop build
 *  uses the OS dialog instead and never calls it. Which is also why both of its reads are
 *  denied in restricted mode: they are the one place that names directories on the host. */

app.get("/api/library", asyncRoute(async (req, res) => {
  const visible = new Set(visibleLibraries(store.libraries(), viewerOf(currentUser(req))).map((library) => library.id));
  const entries = (await libraryEntries({ stale: true })).filter((entry) => visible.has(parseLibraryPath(entry.key)?.libraryId ?? ""));
  const summaries = await Promise.all(entries.map(async (entry) => {
    const art = await locateArtwork(entry);
    if (!art) scheduleArtwork(entry);
    const summary = summarize(entry);
    return { ...summary, key: wirePath(entry.key), meta: summary.meta && { ...summary.meta, poster: images.proxied(summary.meta.poster), background: images.proxied(summary.meta.background) },
      poster: await thumbUrl("key", entry.key, art) };
  }));
  res.json(summaries);
}));

/** One item named by a stored key, from the library that owns it. Favourites and the
 *  resume list span libraries, so neither can go through the first library's root. */
const describeLibraryPath = async (key: string, read?: WalkRead) => {
  const { library, relative } = libraryOfKey(key);
  // A library outside the walk -- switched off or away -- is described from the disk as before.
  const walked = read?.stale && relative !== "" && walkableLibraries().some((candidate) => candidate.id === library.id);
  const videosInside = walked
    ? async () => {
      const files = await libraryFiles(read);
      // A folder the walk's depth cap cut into (or never reached) is counted on disk.
      const cut = (walkCuts.get(files) ?? []).some((folder) => {
        const inside = relativeKeyIn(library.id, folder);
        return inside !== undefined && (isPathWithin(inside, relative) || isPathWithin(relative, inside));
      });
      if (cut) return listVideos(library.root, relative, 0, carveOutsOf(library));
      return files.flatMap((file) => {
        const inside = relativeKeyIn(library.id, file.relative);
        return inside !== undefined && inside !== relative && isPathWithin(inside, relative) ? [{ ...file, relative: inside }] : [];
      });
    }
    : undefined;
  const aggregate = walked ? async () => (await heldTreeOf(library))?.folder(relative) : undefined;
  const item = await describePath(library.root, relative, carveOutsOf(library), videosInside, aggregate);
  if (item?.kind !== "file") return item;
  const records = metaStore.qualifiedMeta();
  const known = await knownEntryForPath(key, records, () => libraryUnits({ stale: true }));
  const numbers = episodeNumberOf(key, ownRecord(key, records), { loose: known?.record.type === "series" });
  return { ...item, season: numbers?.season ?? null, episode: numbers?.episode ?? null };
};

/** Thumbnail of one video. Next to the video it is looked up by Jellyfin's naming convention.
 *  An episode still is a landscape frame, so it serves the wide shape as it is; the portrait
 *  one keeps its own slot. */
async function locateFileArtwork(key: string, shape: ArtShape = "poster", read: WalkRead = { stale: true }) {
  const media = path.join(path.dirname(mediaPath(key)), episodeArtName(posixBase(key)));
  // Every tile asks this, so a render takes the held walk: waiting for a new walk of every
  // library whenever the last has aged out is what made a library slow to open after a pause.
  // The scheduler decides whether to write, and asks for a current one.
  const unit = unitFor(key, await libraryUnits(read));
  // The key that supplied the file's binding, not the folder's: a file the user bound on its
  // own path keeps that key, so the folder's picture is not mistaken for its own.
  const cover = knownEntryForUnit(unit, metaStore.qualifiedMeta(), key);
  // A still and a frame grab are landscape, so they serve the wide shape as they are. A film's
  // is the catalogue poster instead: handing that out as the backdrop drew a portrait picture
  // in a landscape frame and told the scheduler a backdrop was already there, so none was
  // ever fetched.
  if ((shape === "poster" || cover?.record.type !== "movie") && await fileExists(media)) return media;
  const own = storeArt(key, shape);
  if (own && await fileExists(own)) return own;
  // The folder's picture belongs to a film only when the folder is the film's folder: a title
  // bound through that folder, not one bound on the file itself, which is what a film moved
  // into a shared folder becomes.
  if (fileMayUseFolderArtwork(key, cover?.record.type, cover?.key)) return locateFolderArtwork(posixDir(key), shape);
  return undefined;
}

/** How long a session nobody came back for still counts as watching. `PLAYBACK_IDLE_SECONDS`
 *  shortens it for a stack whose players die rather than leave: the e2e image runs amd64 under
 *  emulation, where a renderer can take the page down with it and leave a session behind. */
const playbackIdleSeconds = Number(process.env.PLAYBACK_IDLE_SECONDS);
const PLAYBACK_IDLE_SECONDS = Number.isFinite(playbackIdleSeconds) && playbackIdleSeconds > 0 ? playbackIdleSeconds : 300;
const playbackBusy = () => playback.diagnostics().sessions.some((session) => session.idleSeconds < PLAYBACK_IDLE_SECONDS);
const filmSeriesBackfill = new FilmSeriesBackfill({
  members: filmSeriesMembers,
  facts: titleFacts,
  // Jellyfin and Emby films are out of scope until their provider-id inventory is enumerated.
  candidates: () => [...ownedTitleKeys(
    Object.values(metaStore.qualifiedMeta()),
    (kind, imdb) => tmdbIds.tmdbOf(kind, imdb),
  )].flatMap((key) => {
    const match = /^movie:(\d+)$/.exec(key);
    return match ? [Number(match[1])] : [];
  }),
  seriesCandidates: () => [...ownedTitleKeys(
    Object.values(metaStore.qualifiedMeta()),
    (kind, imdb) => tmdbIds.tmdbOf(kind, imdb),
  )].flatMap((key) => {
    const match = /^series:(\d+)$/.exec(key);
    return match ? [Number(match[1])] : [];
  }),
  apiKey: () => store.settings().tmdbApiKey,
  // Playback wins, and a library scan already asks TMDB: the two must not compete for its limit.
  busy: () => playbackBusy() || ["running", "paused"].includes(libraryScan.snapshot().status),
  lookup: (tmdbId, apiKey, signal) => tmdbMovieCollection(tmdbId, { apiKey, language: "en" }, undefined, signal),
  seriesLookup: (tmdbId, apiKey, signal) => tmdbSeriesFacts(tmdbId, { apiKey, language: "en" }, undefined, signal),
  now: Date.now,
  sleep: (ms, signal) => delay(ms, undefined, { signal }).then(() => undefined),
});
const filmSeriesNames = new FilmSeriesNames({
  lookup: async (seriesId, language, signal) => {
    const config = tmdbConfigOf(language);
    return config ? tmdbCollectionName(seriesId, config, undefined, signal) : undefined;
  },
  now: Date.now,
});
const metaBackfill = new ArtworkQueue();
// A title the catalogue answers without a description would otherwise be asked
// about on every single browse, so a finished attempt holds for a while.
const BACKFILL_RETRY_MS = 6 * 60 * 60_000;
const metaBackfillTried = new Map<string, number>();
/** The language travels with the work: the row that asked for it knows whose settings
 *  saw it, and the fetch that runs later has no request to read them from. */
const scheduleMetaBackfill = (type: string, id: string, language: string) => {
  const key = `${type}:${id}`;
  const tried = metaBackfillTried.get(key);
  if (!id || playbackBusy()) return false;
  if (tried != null && Date.now() - tried < BACKFILL_RETRY_MS) return false;
  // Still queued: the row keeps saying a backfill is coming, so the page keeps asking.
  if (metaBackfill.has(key)) return true;
  metaBackfill.run(key, async () => {
    if (playbackBusy()) return;
    const meta = await cachedMeta(type, id, language);
    metaBackfillTried.set(key, Date.now());
    for (const [seen, at] of metaBackfillTried) if (Date.now() - at > BACKFILL_RETRY_MS) metaBackfillTried.delete(seen);
    if (!meta) return;
    const fields = cacheFieldsFromMeta(meta);
    const episodeRows = episodesFromMeta(meta);
    const at = new Date().toISOString();
    // The binding is found by catalogue identity, so every library is walked; only the
    // ones holding a row for this title are written.
    let bound = false;
    await metaStore.updateAll((file, _libraryId, episodes) => {
      let fileBound = false;
      for (const [key, record] of Object.entries(file.meta)) {
        if (record.type !== type || record.id !== id) continue;
        file.meta[key] = { ...record, ...fields, backfilledAt: at };
        fileBound = true;
      }
      if (fileBound) Object.assign(episodes, episodeRows);
      bound ||= fileBound;
      return fileBound;
    }, { reportsChange: true });
    if (bound) invalidateLibraryMeta();
  });
  return true;
};

const isFileKey = (key: string) => isVideo(posixBase(key));
/** Where one variant of a key sits in the generated store, or nothing where the store cannot
 *  place it: a `#wide` suffix on a library's own key would land on the library id, which the
 *  store refuses. Such a key keeps the poster it has always had and gets no wide variant. */
const storeArt = (key: string, shape: ArtVariant = "poster") => {
  const variant = artVariantKey(key, shape);
  const parsed = parseLibraryPath(variant.startsWith("dir:") ? variant.slice(4) : variant);
  return parsed ? dataArtworkFile(variant) : undefined;
};
/** Both files of one shape, because a key can name a file or a folder and the caller does not
 *  always know which. */
const generatedArtFiles = (key: string, shape: ArtVariant) =>
  [storeArt(key, shape), storeArt(`dir:${key}`, shape)].filter((file): file is string => file !== undefined);
/** Where a folder's variant sits: the `dir:` prefix keeps a file and a folder of the same name
 *  apart. */
const hashedArt = (key: string, shape: ArtShape = "poster") =>
  isFileKey(key) ? storeArt(key, shape) : storeArt(`dir:${key}`, shape);
const removeGeneratedArt = async (key: string) => {
  for (const variant of ART_VARIANTS) for (const file of generatedArtFiles(key, variant)) await removeArtwork(file);
  // Artwork deleted on purpose may be asked for again: the retry window is for titles that have
  // none, not for a picture somebody just removed.
  backdropTried.delete(artworkQueueKey(key, "wide"));
};
/** Where a shape's variant goes when the library allows writing next to the media. The poster
 *  keeps the name it has always had; the wide one is the backdrop Jellyfin and Emby read. */
const besideMediaTarget = (key: string, shape: ArtShape) =>
  isFileKey(key)
    ? path.join(path.dirname(mediaPath(key)), shape === "wide" ? BACKDROP_OUTPUT : episodeArtName(posixBase(key)))
    : path.join(mediaPath(key), artOutput(shape));
/** Whether a file's backdrop may be dropped next to the media. The backdrop of a folder is a
 *  title's picture only where the folder is the film's own -- the same gate the poster goes
 *  through -- so an episode keeps its wide variant in the store, where it is looked up again. */
const wideBesideMedia = async (key: string) => {
  if (!await placesArtworkBesideMedia(key)) return false;
  if (!isFileKey(key)) return true;
  // The backdrop of a file is the folder's, and the folder may hold another title's NFO file.
  const units = await libraryUnits();
  if (readsNfo(libraryOfKey(key).library) && besideNfo(posixDir(key), units)) return false;
  const unit = unitFor(key, units);
  const cover = knownEntryForUnit(unit, metaStore.qualifiedMeta(), key);
  return fileMayUseFolderArtwork(key, cover?.record.type, cover?.key);
};
/** Where one variant of an item's artwork is written: next to the media where the library allows
 *  it, in the generated store otherwise, and nowhere where the store cannot place it. */
const artworkTarget = async (key: string, shape: ArtShape) =>
  (shape === "wide" ? await wideBesideMedia(key) : await placesArtworkBesideMedia(key)) ? besideMediaTarget(key, shape) : hashedArt(key, shape);
/** The queue key of one shape's job for an item. The two shapes never share a key, so a
 *  backdrop is queued while the poster job for the same item is still running. */
const artworkQueueKey = (key: string, shape: ArtShape) =>
  artVariantKey(isFileKey(key) ? `file:${key}` : `dir:${key}`, shape);
/** Whether a picture this key draws is being written right now, queued or running. A listing
 *  that answers while such a job waits mints its address from the file the job is about to
 *  replace, and the browser keeps an address of the thumbnail route for a year: the row has to
 *  say that it is still moving, so the interface asks for the page again once it lands. */
const artworkBusy = (key: string) => {
  const item = isFileKey(key) ? `file:${key}` : `dir:${key}`;
  // `ART_VARIANTS` carries the bare item key as its poster; the root listing queues under the
  // plain key instead, and both are a picture this row draws.
  return artworkQueue.has(key) || ART_VARIANTS.some((variant) => artworkQueue.has(artVariantKey(item, variant)));
};
const mediaArtExists = async (key: string, shape: ArtShape) => {
  // A file's poster is written as its own `<episode>.jpg`; one already there is the user's
  // still and wins exactly like the folder's picture does.
  if (isFileKey(key) && shape !== "wide" && await fileExists(besideMediaTarget(key, shape))) return true;
  const folder = isFileKey(key) ? posixDir(key) : key;
  if (!folder) return false;
  return Boolean(await findArtwork(mediaPath(folder), artNames(shape)));
};

/** One shape of the catalogue artwork. A picture of the folder's own always wins for that
 *  shape, and the stale copy in the generated store goes either way. */
const writeCatalogArt = async (key: string, taken: PictureOutcome | undefined, shape: ArtShape) => {
  if (!taken) return false;
  if (await mediaArtExists(key, shape)) {
    // Not a failure: a picture of the folder's own always wins, and it is worth being able to
    // see that this is why nothing was written.
    log("DEBUG", "The folder has its own picture, the catalogue artwork was not written", { key, shape });
    return false;
  }
  for (const file of generatedArtFiles(key, shape)) await removeArtwork(file);
  const target = await artworkTarget(key, shape);
  if (!target) return false;
  await mkdir(path.dirname(target), { recursive: true });
  return shape === "wide"
    ? saveBackdropReport(key, target, taken)
    : savePosterReport(key, target, taken, "The catalogue poster");
};

/** The wide picture of a title the list drew: its own background, or the listed poster where that
 *  is a landscape one. A portrait poster answers nothing, so the metadata's backdrop takes over. */
const listedBackdrop = async (art: ListedArt | undefined) => {
  if (art?.background) return takePicture(art.background);
  if (!art?.poster) return undefined;
  const poster = await takePicture(art.poster);
  return poster.ok && pictureShape(poster.picture.data) === "wide" ? poster : undefined;
};

/** Both variants in one pass, from the two addresses the caller has settled on. Every match
 *  writes through here, so a newly matched title has both pictures at once. `drewPoster` says the
 *  list had the poster alone: a landscape one was its wide picture too, so it goes before `backdrop`. */
const writeCatalogPoster = async (key: string, url?: string, backdrop?: string, drewPoster = false) => {
  if (!key || key === ".") return { fetched: false, saved: false };
  const taken = url ? await takePicture(url) : undefined;
  const saved = await writeCatalogArt(key, taken, "poster");
  // The same address for both is not a mistake: a catalogue row without a background drew its
  // poster in the landscape tiles, and the wide variant has to hold that same picture or the
  // scheduler fills the empty slot with one the grid never showed.
  const wide = drewPoster && taken?.ok && pictureShape(taken.picture.data) === "wide" ? taken
    : backdrop ? await takePicture(backdrop) : undefined;
  await writeCatalogArt(key, wide, "wide");
  return { fetched: Boolean(taken?.ok), saved };
};

/** The binding on this exact path, ignoring one inherited from a parent folder. */
const ownRecord = (relative: string, records: Record<string, LibraryMetaRecord>) =>
  (records[relative]?.id ? records[relative] : undefined);

const attachBrowseMeta = async <T extends { path: string; kind: string; name?: string; label?: string }>(item: T, language: string, options: { prewarm?: boolean; units?: TitleUnit[] } = {}) => {
  const records = metaStore.qualifiedMeta();
  const episodes = metaStore.episodes();
  const key = libraryKey(item.path);
  const label = item.kind === "folder" ? String(item.name ?? "") : String(item.label ?? "");
  const units = options.units ?? await libraryUnits({ stale: true });
  const unit = unitFor(key, units);
  const suggestions = metaStore.qualifiedSuggestions();
  const mosaicFolder = item.kind === "folder" && !unit && folderMosaicUnits(units, key, records, suggestions).length > 1;
  const extra = browseMeta(key, label, records, suggestions, episodes, unit, mosaicFolder);
  const suggestion = extra.suggestion;
  const safeExtra = suggestion?.poster
    ? { ...extra, suggestion: { ...suggestion, poster: images.proxied(suggestion.poster) } }
    : extra;
  const known = item.kind === "folder" && !unit ? undefined : knownTitleForUnit(unit, records, item.kind === "file" ? key : undefined);
  // A file of a bound series may carry the numbering its whole show writes, and no season word.
  const numbers = item.kind === "file"
    ? episodeNumberOf(key, ownRecord(key, records), { loose: known?.type === "series" })
    : undefined;
  // Only a key can answer with a better language; without one every record stays wanted as it is.
  const wantedLanguage = store.settings().tmdbApiKey ? language : undefined;
  const wanted = needsBackfill(known, undefined, wantedLanguage) || needsEpisodes(known, numbers, episodes);
  const backfill = wanted && !options.prewarm && scheduleMetaBackfill(known!.type, known!.id, language);
  // The move dialog offers only the libraries that take what it is about to hand them,
  // and a row without a binding has no kind to compare -- the server stays the backstop.
  const titled = known && (known.type === "movie" || known.type === "series") ? { titleType: known.type, titleId: known.id } : {};
  return { item: { ...item, ...safeExtra, ...titled }, backfill };
};

const missingPictures = new MissingPictures(BACKFILL_RETRY_MS);
const notePicture = (taken: PictureOutcome | undefined): void => {
  if (taken && !taken.ok && taken.reason === "status") missingPictures.note(taken.url, Number(taken.detail));
};

/** An episode gets its own still. Falling back to the series poster would paint
 *  the same picture on every row, so it is left to the frame grabber instead. */
async function catalogPosterIfBound(key: string, target: string) {
  const records = metaStore.qualifiedMeta();
  const known = (await knownEntryForPath(key, records, () => libraryUnits({ stale: true })))?.record;
  if (!known) return false;
  if (known.type === "series" && isVideo(posixBase(key))) {
    const numbers = episodeNumberOf(key, ownRecord(key, records), { loose: true });
    const row = numbers ? metaStore.episodes()[episodeKey(known.type, known.id, numbers.season, numbers.episode)] : undefined;
    if (!row?.thumbnail || missingPictures.has(row.thumbnail)) return false;
    const still = await takePicture(row.thumbnail);
    notePicture(still);
    if (await savePosterReport(key, target, still, "The episode still")) {
      log("INFO", "Episode still filled in from metadata", { path: key });
      return true;
    }
    return false;
  }
  const listed = known.listedArt?.poster;
  if (listed && !missingPictures.has(listed)) {
    const taken = await takePicture(listed);
    notePicture(taken);
    if (await savePosterReport(key, target, taken, "The listed poster")) {
      log("INFO", "Poster filled in from the list the title was downloaded from", { path: key });
      return true;
    }
  }
  const meta = await cachedMeta(known.type, known.id);
  if (!meta?.poster || missingPictures.has(meta.poster)) return false;
  const poster = await catalogArt("poster", meta.poster, meta.background);
  notePicture(poster);
  if (poster && await savePosterReport(key, target, poster, "The metadata poster")) {
    log("INFO", "Poster filled in from metadata", { path: key });
    return true;
  }
  return false;
}

// A title the catalogue has no backdrop for would be asked again on every single browse, so a
// finished attempt holds it back for the same six hours the metadata backfill waits.
const backdropTried = new Map<string, number>();
const backdropDue = (key: string) => {
  const tried = backdropTried.get(key);
  return tried == null || Date.now() - tried >= BACKFILL_RETRY_MS;
};
const rememberBackdropAttempt = (key: string) => {
  backdropTried.set(key, Date.now());
  for (const [seen, at] of backdropTried) if (Date.now() - at > BACKFILL_RETRY_MS) backdropTried.delete(seen);
};
/** Nobody is waiting for a frame grab while a video plays, and one that was tried lately is
 *  left alone: this is the most expensive picture the server makes. */
const backdropWanted = (queueKey: string) => backdropDue(queueKey) && !playbackBusy();

/** The wide variant of a bound title: the catalogue's own backdrop, then TMDb when the catalogue
 *  has nothing the wide slot can use. An episode still is not a backdrop: the still next to the
 *  file is landscape already and was found before this runs. */
async function catalogBackdropIfBound(key: string, target: string) {
  const known = (await knownEntryForPath(key, metaStore.qualifiedMeta(), () => libraryUnits({ stale: true })))?.record;
  if (!known) return false;
  const listed = await listedBackdrop(known.listedArt);
  if (listed && await saveBackdropReport(key, target, listed)) {
    log("INFO", "Backdrop filled in from the list the title was downloaded from", { path: key });
    return true;
  }
  const meta = await cachedMeta(known.type, known.id);
  const fromCatalog = meta?.background === undefined ? undefined : await catalogArt("wide", meta.poster, meta.background);
  const wide = fromCatalog ?? await tmdbBackdropIfBound(known);
  if (wide && await saveBackdropReport(key, target, wide)) {
    log("INFO", "Backdrop filled in from metadata", { path: key });
    return true;
  }
  return false;
}

/** A mapped title's own backdrop from TMDb, taken only when a key is configured and the picture
 *  really is a wide one. Without a key, or when TMDb has nothing or only a portrait picture, this
 *  answers nothing and the caller keeps its old order: the frame grab takes the slot. */
async function tmdbBackdropIfBound(known: { type: string; id: string }) {
  if (!store.settings().tmdbApiKey) return undefined;
  const meta = await cachedMeta(known.type, known.id, undefined, undefined, { artwork: true }).catch(() => undefined);
  if (!meta?.background) return undefined;
  const picture = await takePicture(meta.background);
  if (!picture.ok || pictureShape(picture.picture.data) !== "wide") return undefined;
  return picture;
}

function scheduleFileArtwork(key: string, shape: ArtShape = "poster") {
  const queueKey = artworkQueueKey(key, shape);
  // Same guard as scheduleArtwork: a page reload while the frame grab is still
  // running must not pile up another one behind it.
  if (artworkQueue.has(queueKey)) return;
  if (shape === "wide" && !backdropWanted(queueKey)) return;
  artworkQueue.run(queueKey, async () => {
    if (shape === "wide" && playbackBusy()) return;
    if (await locateFileArtwork(key, shape, {})) return;
    // The attempt starts here: one that finds nothing is not repeated on the next browse.
    if (shape === "wide") rememberBackdropAttempt(queueKey);
    const source = await realpath(mediaPath(key)).catch(() => undefined);
    if (!source) return;
    const target = await artworkTarget(key, shape);
    if (!target) return;
    await mkdir(path.dirname(target), { recursive: true });
    if (shape === "wide") {
      if (await catalogBackdropIfBound(key, target)) return;
      if (await locateFileArtwork(key, "wide", {})) return;
    }
    else {
      if (await catalogPosterIfBound(key, target)) return;
      if (await locateFileArtwork(key, "poster", {})) return;
      if (await catalogPosterIfBound(key, target)) return;
    }
    const info = await inspectLibraryFile(key);
    await saveArtwork(key, target, () => saveFrame(source, target, framePosition(info?.duration)));
  });
}

const folderArtworkIn = (key: string, listing: FolderListing | undefined) => async (shape: ArtShape) => {
  const existing = pickArtwork(listing, artNames(shape));
  if (existing) return path.join(mediaPath(key), existing);
  const own = storeArt(`dir:${key}`, shape);
  return own && await fileExists(own) ? own : undefined;
};

/** Folder thumbnail: its own picture, then the one from metadata, otherwise a frame from the first video inside. */
async function locateFolderArtwork(key: string, shape: ArtShape = "poster") {
  return folderArtworkIn(key, await readFolderListing(mediaPath(key)))(shape);
}

/** Both shapes out of one listing, for the rows that draw a poster and a backdrop side by side. */
async function locateFolderArtworkPair(key: string) {
  const shaped = folderArtworkIn(key, await readFolderListing(mediaPath(key)));
  return { poster: await shaped("poster"), wide: await shaped("wide") };
}

function scheduleFolderArtwork(key: string, shape: ArtShape = "poster") {
  const queueKey = artworkQueueKey(key, shape);
  if (artworkQueue.has(queueKey)) return;
  if (shape === "wide" && !backdropWanted(queueKey)) return;
  artworkQueue.run(queueKey, async () => {
    if (shape === "wide" && playbackBusy()) return;
    if (await locateFolderArtwork(key, shape)) return;
    // The attempt starts here: one that finds nothing is not repeated on the next browse.
    if (shape === "wide") rememberBackdropAttempt(queueKey);
    const target = await artworkTarget(key, shape);
    if (!target) return;
    await mkdir(path.dirname(target), { recursive: true });
    if (shape === "wide") {
      if (await catalogBackdropIfBound(key, target)) return;
      if (await locateFolderArtwork(key, "wide")) return;
    }
    else {
      if (await catalogPosterIfBound(key, target)) return;
      if (await locateFolderArtwork(key)) return;
      if (await catalogPosterIfBound(key, target)) return;
    }
    const { library, relative } = libraryOfKey(key);
    const inside = await browseDirectory(library.root, relative, "", 0, 20,
      "name", false, "", undefined, carveOutsOf(library));
    let first = inside.items.find((item) => item.kind === "file");
    if (!first) {
      const sub = inside.items.find((item) => item.kind === "folder");
      if (sub) first = (await browseDirectory(library.root, sub.path, "", 0, 20, "name", false, "", undefined, carveOutsOf(library))).items.find((item) => item.kind === "file");
    }
    if (!first) return;
    const sourceKey = libraryPath(library.id, first.path);
    const info = await inspectLibraryFile(sourceKey);
    await saveArtwork(key, target, () => saveFrame(mediaPath(sourceKey), target, framePosition(info?.duration)));
  });
}

/** Browsing a library can start the same non-overlapping maintenance pass the interval uses,
 *  when no pass has started within the last hour. */
const BROWSE_SWEEP_MIN_MS = 60 * 60_000;
async function sweepArtwork() {
  await maintenance.runIfIdleFor(BROWSE_SWEEP_MIN_MS);
}

/** A favourite is a flag on a path, and one title wears one star: a copy of a starred title is
 *  drawn starred too. Nothing is moved anywhere. */
const withFavorites = <T extends { path: string }>(
  items: T[],
  data: UserData,
  records: Record<string, LibraryMetaRecord>,
  units: TitleUnit[],
) => {
  const favorites = new Set(data.favorites);
  const watchlist = watchlistOf(data);
  return items.map((item) => ({ ...item, favorite: starredPath(libraryKey(item.path), favorites, watchlist, records, units) }));
};

/** A star is one person's, so whoever asked for it owns it. Called from the route and from a
 *  library job, which runs with no request in hand -- so the account is passed rather than
 *  looked up, and a job that has lost its owner writes nowhere. */
const setLibraryFavorite = async (relative: string, wanted: boolean, userId: string | undefined) => {
  const owner = userId ? findUserById(store.users(), userId) : undefined;
  if (!owner) throw new ResourceError(401, "AUTH_REQUIRED");
  // Resolve against the libraries this account may see, so a library it was not granted
  // answers exactly like one that does not exist -- the way the read side already filters.
  const resolved = relative ? await resolveLibraryPath(visibleLibraries(store.libraries(), { id: owner.id, role: owner.role }), relative) : undefined;
  if (!resolved || nestedHidden(resolved.library, resolved.relative, { id: owner.id, role: owner.role })) throw new AppError("Invalid path.", "err.invalidPath");
  // A path bound to a title stars that title too, and unstarring either side clears both: the
  // catalogue star and the paths that stand for it are one favourite.
  const records = metaStore.qualifiedMeta();
  const units = await libraryUnits({ stale: true });
  const title = titleOfPath(resolved.key, records, units);
  const identity = title ? `${title.type}:${title.id}` : undefined;
  await updateOneData(owner.id, (data) => {
    const current = new Set(data.favorites);
    if (wanted) current.add(resolved.key); else current.delete(resolved.key);
    data.favorites = identity && !wanted
      ? [...current].filter((path) => {
        const other = titleOfPath(path, records, units);
        return !other || `${other.type}:${other.id}` !== identity;
      })
      : [...current];
    if (!title || !identity) return;
    const watchlist = { ...watchlistOf(data) };
    if (wanted) {
      if (!watchlist[identity]) {
        watchlist[identity] = { type: title.type, id: title.id, name: title.name ?? posixBase(resolved.key), addedAt: new Date().toISOString() };
      }
    } else {
      delete watchlist[identity];
      // The title's star is one: clearing it clears the media-server records that stand for it.
      mediaServerPersonal.clearTitleFavorites(data, identity, owner.id);
    }
    data.watchlist = watchlist;
  });
};

const titleIdentity = (type: "movie" | "series", id: string): { canonical: string; aliases: string[] } => {
  const tmdb = /^tmdb:([1-9]\d*)$/.exec(id);
  if (tmdb) {
    const imdb = tmdbIds.imdbOf(type, Number(tmdb[1]));
    if (typeof imdb === "string") return { canonical: imdb, aliases: [id] };
  } else if (/^tt\d+$/.test(id)) {
    const known = tmdbIds.tmdbOf(type, id);
    if (typeof known === "number") return { canonical: id, aliases: [`tmdb:${known}`] };
  }
  return { canonical: id, aliases: [] };
};
/** Asks TMDB for the IMDb id behind a TMDB one, once; `titleIdentity` answers from it afterwards. */
const learnTitleIdentity = async (type: "movie" | "series", id: string): Promise<void> => {
  const tmdb = Number(/^tmdb:([1-9]\d*)$/.exec(id)?.[1]);
  const config = tmdb && tmdbIds.imdbOf(type, tmdb) === undefined ? tmdbConfigOf(prefsOf().uiLanguage) : undefined;
  if (config) await tmdbExternalIdResult(type, tmdb, config);
};
const seriesIds = (metaId: string): string[] => {
  const identity = titleIdentity("series", metaId);
  return [identity.canonical, ...identity.aliases];
};
const filmIds = (metaId: string): string[] => {
  const identity = titleIdentity("movie", metaId);
  return [identity.canonical, ...identity.aliases];
};
const linkedTrackers = (userId: string) => (trackerAccountActive(userId) ? trackerLinks.providers(userId) : []);
const trackerQueued = (userId: string): void => { if (!testInstance()) trackerWorker.kick(userId); };
const personal = registerPersonalRoutes(app, { ...routeContext, attachBrowseMeta, cachedMeta, nestedHidden, dataOf, describeLibraryPath, libraryKey, libraryOfKey, libraryUnits: () => libraryUnits({ stale: true }), locateFileArtwork, locateFolderArtworkPair, markersOf, metaStore, posterOf, prefsOf, progressOf, scheduleFileArtwork, scheduleFolderArtwork, setLibraryFavorite, titleArtworkUrls: (key) => titleArtworkUrls(key), thumbUrl, updateData, updateDataLater, updateDataUnlessUnchanged, watchlistOf, titleStatusOf, wirePath, remotePersonal: mediaServerPersonal, authorityOf, watchHistoryEnabled: () => store.watchHistoryActive, titleIdentity, linkedTrackers, trackerQueued, trackerScrobble: (userId, report) => { if (!testInstance()) trackerScrobbler.report(userId, report); }, partyRecorder });

/** The followed series: the daily check reads the owner's addons in the owner's language,
 *  past the cache, so a new episode is seen the day it appears. */
const followService = new FollowService({
  store: followStore,
  notifications: createFollowNotifier({ store: notifications, users: () => store.users() }),
  now: () => Date.now(),
  owner: (userId) => {
    const user = findUserById(store.users(), userId);
    return user ? { id: user.id, role: user.role, disabled: user.disabled, child: user.child } : undefined;
  },
  meta: (owner, type, metaId) => cachedMeta(type, metaId, store.prefs(owner.id).uiLanguage, owner, { fresh: true, interactive: false }),
  // TMDB keeps per-episode air dates, so a check trusts them over a catalogue that stamps the
  // premiere on a whole season. Only series, and only while a key is configured.
  airDates: async (type, metaId, seasons, owner) => {
    if (type !== "series") return undefined;
    const config = tmdbConfigOf(store.prefs(owner.id).uiLanguage);
    if (!config) return undefined;
    const dates = await tmdbSeasonAirDates(metaId, seasons, config);
    return dates.size ? dates : undefined;
  },
  movieReleases: async (metaId, owner) => {
    const config = tmdbConfigOf(store.prefs(owner.id).uiLanguage);
    return config ? tmdbMovieReleases(metaId, config) : null;
  },
  // The marker is kept under a series id the title goes by, the same ones `newEpisodes` reads.
  watched: (ownerUserId, metaId) => furthestWatched(seriesIds(metaId), (id) => watchedUpTo(store.userData(ownerUserId), id)),
  explicitlyUnwatched: (ownerUserId, metaId, season, episode) => {
    const rows = watchedItemsOf(store.userData(ownerUserId));
    return seriesIds(metaId)
      .some((id) => rows[watchedItemKey("episode", id, season, episode)]?.played === 0);
  },
  queue: createFollowQueueAdapter(queue),
  // The owner may queue into the pinned library right now: the account, its rights, the
  // addons and the library are read again on every ask, never from when the rule was saved.
  mayDownload: (ownerUserId, selection) => {
    const owner = findUserById(store.users(), ownerUserId);
    const libraries = store.libraries();
    const target = selection.targetSettings;
    const library = target.libraryId ? libraryFor(libraries, target.libraryId) : undefined;
    return ownerMayDownload({ owner, addons: store.addons(), libraries }, { targetSettings: target })
      && (!owner || !library || !nestedHidden(library, target.subfolder, { id: owner.id, role: owner.role }));
  },
  admitSourceProfile: (ownerUserId, reference, mediaKind) => {
    const owner = findUserById(store.users(), ownerUserId);
    if (!owner) throw new SourceAdmissionRejected("operationForbidden");
    return reference.template === undefined
      ? materializeOwnerSourceAdmission({ store }, owner, reference, mediaKind)
      : materializeOwnerSourceProfileAdmission({ store }, owner, reference, mediaKind);
  },
  // Retention deletes a single library file through the same operations queue that waits for
  // playback, an unreachable disk and active downloads. Only a key that names a real library
  // file is accepted; a folder, a sibling or an unqualified path is refused.
  removeFile: async (target) => {
    const parsed = parseLibraryPath(target);
    if (!parsed || !parsed.relative) return false;
    const resolved = await resolveLibraryPath(store.libraries(), target);
    if (!resolved || !resolved.relative) return false;
    const info = await stat(resolved.absolute).catch(() => undefined);
    if (!info?.isFile()) return false;
    await libraryOps.enqueue({ op: "delete", items: [target] });
    return true;
  },
});

// The queue is built before the follow service, so its guards are wired afterwards.
queue.setRemovalGuard((job, reason) => followService.jobRemoving(job, reason));
queue.setClearCompletedGuard((jobs) => followService.jobsClearing(jobs));

registerFollowRoutes(app, { ...routeContext, follows: followService, followStore, nestedHidden, prefsOf, dataOf, updateData, posterOf, cachedMeta, defaultDownloadLibrary: downloadDefaultLibrary, titleIdentity, learnTitleIdentity });

// The file operations on library items live in `library-actions.ts`; these bindings keep the
// call sites and the route dependency objects unchanged.
/** Where an NFO file named by a library path is, for the reader and for our own files. */
const locateNfo = (key: string): NfoLocation | undefined => {
  const target = parseLibraryPath(key);
  const library = target && libraryFor(store.libraries(), target.libraryId);
  if (!library) return undefined;
  const root = path.resolve(library.root);
  return {
    root, absolute: path.join(root, toFs(target.relative)),
    excluded: [...carveOutsOf(library)].map((relative) => path.join(root, toFs(relative))),
  };
};
const nfoWriter = new NfoWriter({
  // A test instance runs on a copy of another one's matches, over folders that may be the same:
  // for it no library writes, and no file is found to be removed.
  library: (id) => testInstance() ? undefined : libraryFor(store.libraries(), id),
  units: () => libraryUnits(),
  records: () => metaStore.qualifiedMeta(),
  locate: (key) => testInstance() ? undefined : locateNfo(key),
  quiet: (library) => walkableLibraries().some((item) => item.id === library.id) && !healthOf(library).readOnly
    && !libraryWritingNow() && !libraryOps.activeItems().length && !renameRecovery.hasUnresolved()
    && !["running", "paused"].includes(libraryScan.snapshot().status)
    && !queue.list().some((job) => (job.status === "checking" || job.status === "downloading")
      && (parseLibraryPath(job.target ?? "")?.libraryId ?? job.libraryId) === library.id),
  reserve: async (keys) => {
    const resolved = await Promise.all(keys.map((key) => resolveLibraryPath(store.libraries(), key)));
    return pathReservations.reserve(await Promise.all(resolved.filter((item) => item !== undefined).map(placed)));
  },
  written: () => invalidateLibrary(),
});
/** After an application start or a change of roots: any library may differ from its matches. */
const markNfoLibraries = () => { for (const library of store.libraries()) nfoWriter.mark(library.id); };
const libraryActions = createLibraryActions({
  store,
  metaStore,
  artworks,
  libraryFiles,
  libraryUnits,
  carveOutsOf,
  healthOf,
  libraryOfKey,
  wirePath,
  fileExists,
  isFileKey,
  removeGeneratedArt,
  ownRecord,
  progressOf,
  watchlistOf,
  updateEveryData,
  invalidateLibrary,
  seen,
  nfo: nfoWriter,
  setLibraryOpsWriting: (writing) => { libraryOpsWriting = writing; },
  relocated: (from, to) => mediaServerMoves.relocated(from, to),
});
const { clearGeneratedArt, deleteLibraryItem, carryHandMove, transferLibraryItem, rerootItem } = libraryActions;

const renameRecovery = new LibraryRenameRecovery({
  dataDir: DATA_DIR,
  libraries: () => store.libraries(),
  users: () => store.users(),
  carveOutsOf,
  healthOf,
  refreshHealth: refreshLibraryHealth,
  actions: libraryActions,
  metaStore,
  artworks,
  store,
  invalidateLibrary,
  renamed: async (from, to) => {
    await nfoWriter.videoGone(from);
    nfoWriter.mark(parseLibraryPath(to)?.libraryId);
  },
});
// Recovery runs before scans and watchers can interpret the interrupted tree as an ordinary
// external move. An unresolved record deliberately remains on disk and keeps mutations away.
// It tells the moves of media-server titles what it finished, so they are read first.
await mediaServerMoves.load();
await renameRecovery.load();

// Manual binding of a title to a folder, for a file that did not arrive through the queue.
/** Binds the folder the file will land in to a catalogue title, so metadata need not be guessed. */
/** A title is represented by its folder. A flat layout has none, so the file stands for itself.
 *  The prefix folder from the save rules is not a title, hence the first path segment will not do. */
const titleKey = (target: string, media: MediaInfo | undefined, flat: boolean) => {
  if (flat) return target;
  const directory = path.dirname(target);
  if (directory === ".") return target;
  return media?.kind === "episode" && media.season != null ? path.dirname(directory) : directory;
};

/** The catalogue artwork is saved as the job is queued, so it is in the library before the file
 *  is. `fallback` is the catalogue's own answer, tried only when the first address fails: the
 *  poster the client handed over is the one the viewer expects, but it may be a dead link.
 *  `backdrop` rides along, so both variants of a newly matched title arrive together. */
const saveCatalogPoster = (key: string, url?: string, fallback?: string, backdrop?: string, drewPoster = false) => {
  if (!key || key === "." || (!url && !fallback && !backdrop)) return;
  const queueKey = isFileKey(key) ? `file:${key}` : `dir:${key}`;
  artworkQueue.run(queueKey, async () => {
    if (url) {
      const { fetched, saved } = await writeCatalogPoster(key, url, backdrop, drewPoster);
      if (saved) log("INFO", "Poster from the catalog saved", { key });
      // A folder's own poster keeps this one out, and the wide picture was written all the same.
      if (fetched) return;
    }
    if (fallback && fallback !== url && (await writeCatalogPoster(key, fallback, backdrop)).saved) {
      log("INFO", "Poster from the catalog saved", { key, source: "metadata" });
      return;
    }
    // A title the catalogue has only a background for still gets that.
    if (!url && !fallback) await writeCatalogPoster(key, undefined, backdrop);
  });
};

/** The rest of a title's pictures, saved beside the two the tiles draw. They always go to the
 *  generated store: Jellyfin has no convention to read them by, so writing them next to
 *  somebody's media would only litter the folder. The manifest goes on the binding, because a
 *  slot on disk says nothing about what is in it.
 *
 *  Queued behind its own key, so a title's gallery never delays the poster the listing is
 *  waiting for. What cannot be fetched is left out rather than leaving a hole: the slots are
 *  renumbered as they are written. */
const saveCatalogGallery = (key: string, pictures: NonNullable<MediaInfo["gallery"]>) => {
  const target = parseLibraryPath(key);
  if (!target || !pictures.length) return;
  artworkQueue.run(`gallery:${key}`, async () => {
    const entries: GalleryEntry[] = [];
    for (const picture of pictures.slice(0, GALLERY_SIZE)) {
      const file = storeArt(isFileKey(key) ? key : `dir:${key}`, galleryVariant(entries.length));
      if (!file) break;
      const taken = await takePicture(picture.url);
      if (!taken.ok) {
        log("DEBUG", "A gallery picture was not saved", { key, kind: picture.kind, host: hostOf(picture.url), reason: taken.reason });
        continue;
      }
      await mkdir(path.dirname(file), { recursive: true });
      if (!await saveGenerated(file, async () => (await saveGalleryPicture(file, taken.picture)).ok)) continue;
      entries.push({ kind: picture.kind, shape: pictureShape(taken.picture.data) === "poster" ? "poster" : "wide" });
    }
    if (!entries.length) return;
    await metaStore.update(target.libraryId, (file) => {
      const record = file.meta[target.relative];
      if (record) record.gallery = entries;
    });
    log("INFO", "The title's gallery was saved", { key, pictures: entries.length });
  });
};

const hostOf = (url: string) => { try { return new URL(url).host; } catch { return ""; } };
const scanGapMs = Number(process.env.LIBRARY_SCAN_GAP_MS);
/** Age at which the scan re-reads a bound series. `0` switches the pass off. */
const metaTtlMs = () => {
  const days = Number(process.env.LIBRARY_META_TTL_DAYS);
  return Number.isFinite(days) && days >= 0 ? days * 24 * 60 * 60_000 : 14 * 24 * 60 * 60_000;
};
const browsedLibraries = new Set<string>();
/** A library the interface opened is worth keeping current: the walk of a library nobody
 *  looked at is what the freshness pass is allowed to skip. */
const markBrowsed = (library: LibraryRecord) => { browsedLibraries.add(library.id); };
/** What the binding says a title's gallery holds. An item nobody has saved one for answers
 *  with nothing, which is how the interface knows not to offer the button. */
const galleryOf = (key: string): GalleryEntry[] => {
  const target = parseLibraryPath(key);
  const record = target ? metaStore.qualifiedMeta()[key] : undefined;
  return record?.gallery ?? [];
};
/** Where one gallery slot sits. Always the generated store: the gallery is never written
 *  next to somebody's media. */
const galleryArtwork = (key: string, index: number) =>
  storeArt(isFileKey(key) ? key : `dir:${key}`, galleryVariant(index));

/** Normal title art plus the first stored background or still that can fill a wide slot. */
async function titleArtworkUrls(key: string): Promise<{ poster?: string; wide?: string }> {
  const normal = isVideo(posixBase(key))
    ? { poster: await locateFileArtwork(key), wide: await locateFileArtwork(key, "wide") }
    : await locateFolderArtworkPair(key);
  const wire = wirePath(key);
  const param = isVideo(posixBase(key)) ? "path" as const : "dir" as const;
  let wide = await thumbUrl(param, wire, normal.wide, "wide");
  if (!wide) {
    const preferred = galleryOf(key)
      .map((entry, index) => ({ entry, index }))
      .filter(({ entry }) => (entry.kind === "background" || entry.kind === "still") && entry.shape === "wide")
      .sort((left, right) => Number(right.entry.kind === "background") - Number(left.entry.kind === "background"));
    for (const { index } of preferred) {
      const file = galleryArtwork(key, index);
      const info = file ? await stat(file).catch(() => undefined) : undefined;
      if (!file || !info?.isFile()) continue;
      const version = encodeURIComponent(`${info.size.toString(36)}-${await artStamp(file)}`);
      wide = `/api/library/thumb?path=${encodeURIComponent(wire)}&gallery=${index}&v=${version}`;
      break;
    }
  }
  if (!normal.poster) (isVideo(posixBase(key)) ? scheduleFileArtwork : scheduleFolderArtwork)(key);
  if (!wide) (isVideo(posixBase(key)) ? scheduleFileArtwork : scheduleFolderArtwork)(key, "wide");
  const poster = await thumbUrl(param, wire, normal.poster);
  return { ...(poster ? { poster } : {}), ...(wide ? { wide } : {}) };
}

const libraryBusyDeps: LibraryBusyDeps = {
  libraries: () => store.libraries(),
  caseInsensitive: (library) => healthOf(library).caseInsensitive,
  queuedItems: () => libraryOps.activeItems(),
  rerootRoots: () => libraryOps.activeRoots(),
  heldKeys: () => pathReservations.keys(),
  renames: {
    hasUnreadableRecord: () => renameRecovery.hasUnreadableRecord(),
    busyKeys: () => renameRecovery.busyKeys(),
    conflicts: (keys) => renameRecovery.conflicts(keys),
  },
};
const libraryPathBusy = createLibraryPathBusy(libraryBusyDeps);
const libraryPathsBusy = createLibraryPathsBusy(libraryBusyDeps);
const renameEntry = createRenameEntry({
  store,
  rights: libraryRights,
  carveOutsOf,
  healthOf,
  fileExists,
  libraryPathBusy,
  pathReservations,
  renameLibraryItem: (request) => renameRecovery.rename(request),
  invalidateLibrary,
});

registerContentRoutes(app, { ...routeContext, rights: libraryRights, artStamp, artworkBusy, mosaics, attachBrowseMeta, carveOutsOf, nestedHidden, dataOf, deleteLibraryItem, fileExists, filmSeriesMembers, filmSeriesNames, fileSnaps, galleryArtwork, galleryOf, healthOf, heldTreeOf, invalidateLibrary, libraryAway: async (library, now) => (await (now ? libraryProbe.probe(library.root) : libraryProbe.cached(library.root, { stale: true }))).unreachable, libraryEntries, libraryKey, libraryPathBusy, libraryPathsBusy, libraryRootBrowse, libraryUnits, locateArtwork, locateFileArtwork, locateFolderArtwork, locateFolderArtworkPair, markBrowsed, markersOf, metaStore, pathReservations, prefsOf, progressOf, relativeKeyIn, renameLibraryItem: (request) => renameRecovery.rename(request), scheduleFileArtwork, scheduleFolderArtwork, sweepArtwork, titleStatusOfIds: personal.titleStatusOfIds, thumbUrl, tmdbIds, transferLibraryItem, wirePath, withFavorites });
/** The one search and resolution service behind both the scan and the manual identity
 *  search, so the row somebody picks by hand is the row the scanner would have picked. */
const libraryCandidates = createLibraryCandidates({
  tmdb: () => tmdbConfigOf(prefsOf().uiLanguage),
  addons: () => store.addons(),
});
const librariesReadWhole = async (): Promise<Set<string>> => {
  const complete = walkComplete.get(await videoCache.get()) ?? new Set<string>();
  return new Set(store.libraries()
    .filter((library) => library.enabled && !libraryHealth.get(library.id)?.unreachable && complete.has(library.id))
    .map((library) => library.id));
};
/** A finished scan of a library that is here now is the moment its proposals can be
 *  reconciled: a suggestion whose title unit is gone describes nothing, and leaving it
 *  would keep a count alive for a file nobody has. A library that is away keeps its rows
 *  untouched -- an unplugged disk must never read as a library that lost everything. */
const pruneStaleSuggestions = async () => {
  await refreshLibraryHealth();
  const units = await libraryUnits();
  const here = await librariesReadWhole();
  await metaStore.updateQualified((meta, suggestions) => {
    for (const key of staleSuggestionKeys(suggestions, units, here)) delete suggestions[key];
    for (const key of staleScanRecordKeys(meta, units, here)) delete meta[key];
  });
};
const nfoReader = new NfoReader({ locate: locateNfo });
/** An addon that answers 404 does not know the title. As a failure it would have the scan ask it
 *  about the same title for ever. */
const answering = (outcome: { failed: boolean } = { failed: false }) => Object.assign(outcome, { notFoundIsAbsent: true });
/** A title with what an NFO file is checked against: the year and the original name. */
const nfoMetadata = (kind: TitleKind, id: string, outcome: { failed: boolean }) => {
  const language = prefsOf().uiLanguage;
  const config = tmdbConfigOf(language);
  const provider: MetaProvider | undefined = config && ((type, wanted, signal) =>
    tmdbMeta(type, wanted, { ...config, artwork: true, identity: true }, undefined, signal, outcome));
  return metadata(store.addons(), kind, id, language, provider, false, false, undefined, answering(outcome));
};
const libraryScan = new LibraryScan({
  dataDir: DATA_DIR,
  // The scan works on keys, so the walk it injects is the qualified one.
  pathExists: async (key: string) => { try { await access(mediaPath(key)); return true; } catch { return false; } },
  durationOf: durationOfKey,
  units: async () => { await refreshLibraryHealth(); return libraryUnits(); },
  readWhole: librariesReadWhole,
  // The freshness pass is a courtesy to what the user actually looks at: only the
  // libraries the interface touched since the last run pay for it.
  browsed: () => new Set(browsedLibraries),
  metaTtlMs: metaTtlMs(),
  searchPauseMs: tmdbSearchPauseMs,
  // The run has just rewritten the bindings, so the walks behind the next listing are primed
  // again. It runs in the background: the completion state is already saved and nobody is
  // waiting on the warm-up.
  // Titles the run matched get their genres, length and film series now, so a filtered Home
  // row shows a new download the same day instead of after the backfill's six-hour wait.
  onCompleted: () => { void warmLibraryCaches(); filmSeriesBackfill.wake(); return pruneStaleSuggestions(); },
  // A library with its automatic lookup switched off stays out of the walk the scanner
  // takes: no catalogue search, no refresh, and no fingerprint that could look like news.
  automaticLibraryEnabled: (libraryId) => {
    const library = libraryFor(store.libraries(), libraryId);
    return library ? automaticMetadataEnabled(library) : false;
  },
  candidates: libraryCandidates,
  // The scan's own lookups ask for the artwork as well: it is the pass that binds a title,
  // and the pictures it saves are the ones a tile shows from then on.
  metadata: (addons, type, id, outcome) => metadata(addons, type, id, prefsOf().uiLanguage, tmdbArtworkProvider(prefsOf().uiLanguage, outcome, true), false, false, undefined, answering(outcome)),
  nfo: {
    enabled: (libraryId) => readsNfo(libraryFor(store.libraries(), libraryId)),
    read: (unit) => nfoReader.read(unit),
    resolve: (kind, ids) => {
      const config = tmdbConfigOf(prefsOf().uiLanguage);
      return resolveNfoIds(kind, ids, {
        metadata: nfoMetadata,
        ...(config ? { tmdb: {
          imdbOf: (type, tmdbId) => tmdbExternalIdResult(type, tmdbId, config),
          tmdbOf: (type, imdb) => tmdbIdOf(type, imdb, config),
          fromTvdb: (type, tvdbId) => tmdbFindTvdb(type, tvdbId, config),
        } } : {}),
        prefixed: (provider, id) => prefixedAddonId(store.addons(), provider, id),
      });
    },
    metadata: nfoMetadata,
  },
  onUnanswered: (libraryId) => libraryAutoScan.retry(libraryId),
  language: () => prefsOf().uiLanguage,
  addons: () => store.addons(),
  libraryMeta: () => metaStore.qualifiedMeta(),
  librarySuggestions: () => metaStore.qualifiedSuggestions(),
  // The scan thinks in qualified keys; the store turns them into per-library writes.
  updateMeta: async (mutator) => {
    await metaStore.updateQualified(mutator);
    invalidateLibraryMeta();
  },
  savePoster: (key, url, backdrop) => saveCatalogPoster(key, url, undefined, backdrop),
  saveGallery: (key, pictures) => saveCatalogGallery(key, pictures),
  // The scan walks every entry anyway, so a missing wide variant is filled from here as well:
  // "scan again" backfills the library instead of leaving it to the first landscape browse.
  fillWideArtwork: (key) => {
    if (isFileKey(key)) scheduleFileArtwork(key, "wide");
    else scheduleFolderArtwork(key, "wide");
  },
  deleteGeneratedArt: (key) => clearGeneratedArt(key),
  busy: () => {
    if (libraryWritingNow() || renameRecovery.hasUnresolved()) return "operation";
    if (playback.diagnostics().sessions.some((session) => session.idleSeconds < PLAYBACK_IDLE_SECONDS)) return "playback";
    if (store.settings().libraryScanPauseOnDownload && queue.list().some((job) => job.status === "downloading")) return "download";
    if (searchableCatalogs(store.addons()).some(({ addon }) => addonPauseMs(addon) > 0)) return "breaker";
    return undefined;
  },
  // Off unless the deployment asked for pacing; TMDB's own Retry-After is the backoff.
  gapMs: Number.isFinite(scanGapMs) ? scanGapMs : 0,
});

const autoScanIntervalMs = Number(process.env.LIBRARY_AUTO_SCAN_INTERVAL_MS);
// The switch in Settings is the user's; this one keeps a whole install (or a test
// run) from ever reaching out on its own.
const autoScanAllowed = process.env.LIBRARY_AUTO_SCAN !== "0" && !testInstance();
const libraryAutoScan = new LibraryAutoScan({
  enabled: () => autoScanAllowed && store.settings().libraryAutoScan,
  // One fingerprint per library, and an unreachable root is not in the list at all:
  // an unplugged disk must not read as a tree that lost every file.
  libraries: async () => {
    await refreshLibraryHealth();
    return walkableLibraries()
      .filter(automaticMetadataEnabled)
      .map((library) => ({
        id: library.id, files: () => libraryFilesIn(library),
        ...(readsNfo(library) ? { nfo: () => libraryNfoIn(library) } : {}),
      }));
  },
  status: () => libraryScan.snapshot(),
  // Scoped to what changed: an automatic run never widens to a library nobody touched.
  start: (libraryIds: string[]) => libraryScan.start({ automatic: true, libraryIds }),
  busy: () => playbackBusy() || libraryWritingNow() || renameRecovery.hasUnresolved()
    || (store.settings().libraryScanPauseOnDownload && queue.list().some((job) => job.status === "checking" || job.status === "downloading")),
  watch: (onChange) => {
    libraryChanged = onChange;
    return libraryWatches.start();
  },
  ...(Number.isFinite(autoScanIntervalMs) ? { intervalMs: autoScanIntervalMs } : {}),
});

/** The pictures a download brought along, as far as an addon named them. The interface may also hold
 *  the address of a library tile, which is a copy of a picture and not where one comes from. */
const listedArtOf = (media: MediaInfo): ListedArt | undefined => {
  const remote = (value?: string) => value && /^https?:\/\//i.test(value) ? value : undefined;
  const poster = remote(media.poster);
  const background = remote(media.background);
  return poster || background ? { ...(poster ? { poster } : {}), ...(background ? { background } : {}) } : undefined;
};

const rememberTitle = async (target: string, media: MediaInfo | undefined, flat: boolean) => {
  if (!media?.id) return;
  const relative = titleKey(target, media, flat);
  if (!relative || relative === ".") return;
  const key = libraryKey(relative);
  const type = media.metaType ?? (media.kind === "episode" ? "series" : "movie");
  const meta = await cachedMeta(type, media.id);
  const fields = cacheFieldsFromMeta(meta);
  const episodeRows = episodesFromMeta(meta);
  const at = new Date().toISOString();
  const destination = parseLibraryPath(key);
  const sent = listedArtOf(media);
  // A version saved from the library carries no picture an addon named. The ones the title was
  // first downloaded with still stand.
  const before = metaStore.qualifiedMeta()[key];
  const art = sent ?? (before?.type === type && before.id === media.id ? before.listedArt : undefined);
  if (destination) await metaStore.update(destination.libraryId, (file, episodes) => {
    file.meta[destination.relative] = {
      type, id: media.id!, source: "download", locked: true, matchedAt: at, backfilledAt: at, ...fields,
      ...(art ? { listedArt: art } : {}),
    };
    delete file.suggestions[destination.relative];
    Object.assign(episodes, episodeRows);
  });
  // The two pictures the client was looking at when it pressed download are the ones to save:
  // they need no round trip, and for an addon that answers `metadata()` with nothing they are
  // the only ones there will ever be. More than that, they are what the grid drew, and asking
  // the metadata again answers with a different picture often enough that the library tile
  // stopped matching the catalogue tile beside it. Metadata is the second chance, not the
  // first, for both variants.
  saveCatalogPoster(key, art?.poster, meta?.poster, art?.background ?? meta?.background, Boolean(art?.poster && !art.background));
  if (media.gallery?.length) saveCatalogGallery(key, media.gallery);
};

// Completion invalidates the scan at once. For a lazy job the target path is known
// here for the first time, so only now can the catalogue binding and poster be saved.
// Bytes are written to the statistics as they flow; completion only adds that a whole
// item came of it. An interrupted download therefore stays in the statistics -- the data
// went through the line even though no file was kept.
queue.onProgress = (job, bytes) => stats.add(statMeta({ url: job.stream?.url, addonKey: job.stream?.addonKey, addonName: job.stream?.addonName, title: job.title, kind: job.media?.kind }), bytes);
const noteQueueCompletion = async (job: Readonly<DownloadJob>) => {
  invalidateLibrary();
  const user = store.users().find((user) => user.id === job.ownerUserId);
  stats.activity.record({ kind: "library", title: job.title, filename: path.basename(job.target), userId: job.ownerUserId, username: user?.username, bytes: job.received });
  await stats.complete(statMeta({ url: job.stream?.url, addonKey: job.stream?.addonKey, addonName: job.stream?.addonName, title: job.title, kind: job.media?.kind }));
  // The file is only in the library now, and the next complete walk can be hours away: stamp
  // the moment it landed from the size and date the disk reports for it.
  const landed = job.target ? parseLibraryPath(job.target) ?? (job.libraryId ? { libraryId: job.libraryId, relative: job.target } : undefined) : undefined;
  if (landed?.relative) {
    try {
      const info = await stat(mediaPath(libraryPath(landed.libraryId, landed.relative)));
      if (info.isFile()) seen.add(landed.libraryId, landed.relative, info.size, info.mtimeMs, new Date());
    } catch { /* the file or its library is gone since it was written; nothing to stamp */ }
  }
  if (!job.source || !job.target || !job.media) return;
  const addon = store.addons().find((item) => item.key === job.stream?.addonKey);
  const settings = addon?.downloadSettings ?? defaultDownloadSettings();
  const targetSettings = job.source.selection?.targetSettings ?? (job.media.kind === "episode" ? settings.series : settings.movie);
  await rememberTitle(job.target, job.media, targetSettings.layout === "flat");
};
// A finished job records itself on the follow that queued it. The follow writes after the
// library work above, and a failure there is logged rather than past the queue.
queue.onCompleted = async (job) => {
  if (!job.reusedLocalCopy) await noteQueueCompletion(job);
  try { await followService.jobCompleted(job); }
  catch (error) { log("WARN", "The follow could not record a finished download", { id: job.id, reason: error instanceof Error ? error.message : String(error) }); }
};
queue.setDebrid({
  configured: () => Boolean(store.settings().realDebridToken),
  advance: (input) => advanceTorrent(
    store.settings().realDebridToken,
    input.infoHash,
    input.fileIdx,
    input.torrentId,
    undefined,
    { exactFile: input.exactFile, onFirstStatus: input.onFirstStatus },
  ),
});
await stats.load();
reportProgress();
await imageStats.load();
reportProgress();
await providerStats.load();
reportProgress();
await queue.load();
reportProgress();
await libraryScan.load();
reportProgress();
// Reconciling retries failed episodes and queues missing ones; a copy must not repeat that.
if (!testInstance()) await followService.reconcile();
reportProgress();
if (autoScanAllowed) {
  libraryAutoScan.start();
}
if (!testInstance()) followService.start();
// History comes from the queue so the statistics do not start empty; finished jobs can
// be deleted, though, so from now on a record of our own is kept. Only what predates that
// record is filled in -- anything newer is already in it.
await stats.seed(queue.history().map(statEvent));
reportProgress();

type LibraryMatchRequest = { path?: unknown; key?: unknown; id?: unknown; type?: unknown; scope?: unknown; season?: unknown; episode?: unknown; skipLookup?: unknown; skipMosaic?: unknown; replacesId?: unknown };

/** A library job matches with no request in hand, so the language of the one account is
 *  the one to bind the metadata in; the dialog passes the caller's own. */
const matchLibraryItem = async (body: LibraryMatchRequest, language = prefsOf().uiLanguage, change: LibraryChange = {}) => {
  const requested = String(body.path ?? body.key ?? "").trim();
  const resolved = requested ? await resolveLibraryPath(store.libraries(), requested) : undefined;
  if (!resolved) throw new AppError("Invalid path.", "err.invalidPath");
  const requestKey = resolved.key;
  const files = await libraryFiles();
  // The units of the scan and of the dialog, each library read by its own type.
  const titleUnit = unitFor(requestKey, await libraryUnits());
  const unitKey = titleUnit?.key ?? requestKey;
  const flag = typeof body.skipLookup === "boolean" ? { name: "skipLookup" as const, value: body.skipLookup }
    : typeof body.skipMosaic === "boolean" ? { name: "skipMosaic" as const, value: body.skipMosaic }
    : undefined;
  if (flag && body.id === undefined) {
    const target = parseLibraryPath(requestKey);
    if (target) await metaStore.update(target.libraryId, (file) => {
      change.stillMay?.();
      file.meta = withSkipFlag(file.meta, target.relative, flag.name, flag.value);
    });
    invalidateLibraryMeta();
    const what = flag.name === "skipLookup" ? "matching" : "the mosaic";
    log("INFO", flag.value ? `Library path excluded from ${what}` : `Library path included in ${what}`, { ...change.by, library: resolved.library.id, path: requested });
    return flag.name === "skipLookup"
      ? { key: wirePath(requestKey), skipLookup: flag.value }
      : { key: wirePath(requestKey), skipMosaic: flag.value };
  }
  const id = String(body.id ?? "");
  const type = String(body.type ?? "movie");
  const kind: TitleKind = type === "series" ? "series" : "movie";
  const number = (value: unknown) => {
    const parsed = Number(value);
    return value === undefined || value === null || value === "" || !Number.isFinite(parsed) ? undefined : parsed;
  };
  const episode = number(body.episode);
  const season = number(body.season);
  // "file" binds the one video the user clicked, "unit" the whole title it belongs to.
  const bindKey = body.scope === "file" ? requestKey : unitKey;
  // The identity that gets written down is the resolved one: a TMDB row becomes the IMDb id
  // the rest of the app speaks whenever TMDB has one, and keeps its TMDB id when it does not.
  const chosen = id.startsWith("tmdb:") ? await libraryCandidates.resolveSelected({ item: { id, type, name: "" }, provider: "tmdb" }, kind, language) : undefined;
  const boundId = chosen?.id ?? id;
  // A confirmation that names an item the tree no longer holds is a stale dialog, not a match.
  if (id && !files.some((file) => file.relative === requestKey || isPathWithin(file.relative, requestKey))) {
    throw new AppError("That title is no longer in the library.", "err.titleGone", 409);
  }
  const meta = boundId ? await cachedMeta(type, boundId, language) : null;
  const fields = cacheFieldsFromMeta(meta);
  const episodeRows = episodesFromMeta(meta);
  const at = new Date().toISOString();
  const episodeRow = type === "series" && episode != null
    ? episodeRows[episodeKey(type, boundId, season ?? 1, episode)] : undefined;
  const target = parseLibraryPath(bindKey);
  // A copy: the store changes the object it hands out in place.
  const before = boundId ? undefined : { ...metaStore.qualifiedMeta() };
  if (target) await metaStore.update(target.libraryId, (file, episodes) => {
    change.stillMay?.();
    const request = relativeKeyIn(target.libraryId, requestKey);
    const unit = relativeKeyIn(target.libraryId, unitKey);
    const bound = file.meta;
    if (!boundId) file.meta = unmatchAt(file.meta, request ?? target.relative);
    else {
      // A title bound on a folder owns everything inside it: the records and proposals the
      // folders below it carried described the units this binding has just replaced. A record
      // a person wrote inside it stays.
      if (body.scope !== "file") {
        file.meta = dropAutomaticInside(file.meta, target.relative);
        file.suggestions = dropKeyed(file.suggestions, target.relative);
      }
      file.meta[target.relative] = {
        type, id: boundId, source: "user", locked: true, skipLookup: false,
        matchedAt: at, backfilledAt: at,
        ...fields,
        ...(type === "series" && episode != null ? { season: season ?? 1, episode } : {}),
      };
      if (request && request !== target.relative) delete file.meta[request];
    }
    for (const key of [target.relative, request, unit]) if (key) delete file.suggestions[key];
    if (!boundId && titleUnit && unit) {
      file.suggestions = rememberUnmatch(bound, file.meta, file.suggestions, { ...titleUnit, key: unit }, nfoSignature(titleUnit));
    }
    Object.assign(episodes, episodeRows);
  });
  invalidateLibraryMeta();
  if (before) await nfoWriter.unmatched(requestKey, before); else nfoWriter.mark(target?.libraryId);
  await clearGeneratedArt(bindKey);
  if (requestKey !== bindKey) await clearGeneratedArt(requestKey);
  if (id) {
    const artworkId = id.startsWith("tmdb:") ? id : boundId;
    // TMDB's own portrait and landscape win where it has them; the catalogue fills in when
    // it does not. The gallery is a separate, bounded request about this one title.
    const artwork = await tmdbArtworkProvider(language)?.(type, artworkId).catch(() => null);
    saveCatalogPoster(bindKey, episodeRow?.thumbnail ?? artwork?.poster ?? meta?.poster, undefined, artwork?.background ?? meta?.background);
    const config = tmdbConfigOf(language);
    const gallery = config ? await tmdbGallery(kind, artworkId, config).catch(() => []) : [];
    if (gallery.length) saveCatalogGallery(bindKey, gallery);
  }
  log("INFO", "Library title matched", { ...change.by, library: resolved.library.id, key: bindKey, type, id: boundId || null, source: "user", ...(episode != null ? { season: season ?? 1, episode } : {}) });
  return { key: wirePath(bindKey), type, id: boundId || null };
};

/** Whether a session is reading a file under this folder. A playing stream's url carries
 *  the qualified key, not a filesystem path: handing it to `fileURLToPath` throws on the
 *  library id it reads as a host, and the guard that swallowed the throw answered "nothing
 *  is playing" every time -- so a bulk delete, move or reroot never waited for a viewer. */
const playbackUnder = (root: string) =>
  playingUnder(store.libraries(), playback.active().map((session) => session.stream.url), root);

// The root follows the content, and only once all of it is across: a run that failed or
// was cancelled left items behind, and those items are still under the old root. This
// hangs off the job reaching its terminal state, so a job restored from disk after a
// restart switches the root the same way.
const switchRoot = switchRerootedRoot({
  libraries: () => store.libraries(),
  update: (mutate) => store.update(mutate),
  switched: async () => { invalidateLibrary(); await refreshLibraryHealth(); markNfoLibraries(); },
});
const libraryOps = new LibraryOps({
  file: path.join(DATA_DIR, "library-ops.json"),
  pause: async (operation, item) => {
    const renameKeys = operation.op === "reroot" ? [operation.libraryId] : [libraryKey(item)];
    if (operation.op === "move" || operation.op === "copy") renameKeys.push(libraryKey(operation.target));
    if (operation.op === "rename") renameKeys.push(libraryKey(posixJoin(posixDir(item), operation.names[item]!)));
    if (renameRecovery.conflicts(renameKeys)) return "library";
    // The same names by where they are on disk: a rename journaled through a nested library or a
    // root typed through a link holds this item under another key. Resolved only while something
    // is held, or every item of a large job would walk the disk for nothing.
    const touched = !renameRecovery.busyKeys().length && !pathReservations.keys().length ? []
      : operation.op === "reroot"
      ? await Promise.all([operation.from, operation.to].map(async (root) => ({ absolute: root, place: await realTarget(root) })))
      : await queuedItemPaths(store.libraries(), operation, item);
    if (await renameRecovery.holdsPlaces(touched)) return "library";
    // A `reroot` item is a bare name, so it resolves to no library path at all and every
    // guard below would be skipped. The two blockers that still apply are the same ones:
    // a disk that is away, and a file a session or a download is using right now.
    if (operation.op === "reroot") {
      // A rename in flight inside this library holds its names; the whole tree is about to move.
      const held = reservationPause(pathReservations, operation, touched);
      if (held) return held;
      await refreshLibraryHealth();
      if (libraryHealth.get(operation.libraryId)?.unreachable) return "library";
      const source = path.join(operation.from, item);
      if (await playbackUnder(source)) return "playback";
      const writing = queue.list().filter((job) => job.target && (job.status === "checking" || job.status === "downloading"));
      if (writing.length) {
        const targets = await Promise.all(writing.map((job) => resolveLibraryPath(store.libraries(), job.target)));
        if (targets.some((target) => target && (isInside(target.absolute, operation.to) || isInside(target.absolute, operation.from)))) return "download";
      }
      return undefined;
    }
    const parsed = parseLibraryPath(item);
    const resolved = await resolveLibraryPath(store.libraries(), item);
    // A job queued while a request held the same item -- or the name a move gives it in its
    // destination -- waits until that request is done: its check could not see a reservation
    // taken after it. Nothing held, nothing to resolve.
    if (pathReservations.keys().length) {
      const held = reservationPause(pathReservations, operation, touched);
      if (held) return held;
    }
    const library = parsed ? libraryFor(store.libraries(), parsed.libraryId) : resolved?.library;
    if (library) {
      await refreshLibraryHealth();
      if (libraryHealth.get(library.id)?.unreachable) return "library";
    }
    if (resolved && await playbackUnder(resolved.absolute)) return "playback";
    if ("remoteMove" in operation && operation.remoteMove && mediaServerMoves.waits(operation.remoteMove)) return "playback";
    if (operation.op === "move" || operation.op === "copy") {
      const target = await resolveLibraryPath(store.libraries(), operation.target);
      if (target && await downloadingUnder(store.libraries(), queue.list(), target.absolute)) return "download";
    }
    // A download writing inside the item would lose its file under its hands.
    if (resolved && (operation.op === "move" || operation.op === "delete" || operation.op === "rename")) {
      if (await downloadingUnder(store.libraries(), queue.list(), resolved.absolute)) return "download";
    }
    return undefined;
  },
  execute: async (operation, item, progress, journal) => {
    // A `reroot` item is a bare name of the old root, not a library path: it is joined onto
    // both roots here, and resolving it as a key would throw before it ever moved.
    if (operation.op === "reroot") return rerootItem(operation, item, progress, journal);
    const resolved = await resolveLibraryPath(store.libraries(), item);
    if (!resolved || !resolved.relative) throw new AppError("Invalid path.", "err.invalidPath");
    // The right of whoever asked is read again right before the first change of each item. One
    // that a restart interrupted is finished without it, so the files and the state agree. The
    // server's own jobs name nobody.
    const asks = operation.ownerUserId ? libraryOpAsks(operation, item) : undefined;
    const remoteMove = "remoteMove" in operation ? operation.remoteMove : undefined;
    const mayHere = asks && await libraryRights.prepare({ id: operation.ownerUserId! }, asks);
    const change: LibraryChange = mayHere ? {
      stillMay: () => {
        mayHere();
        if (remoteMove) mediaServerMoves.assertMayRun(remoteMove);
      },
      by: changedBy(findUserById(store.users(), operation.ownerUserId!)),
    } : {};
    if (!journal.recorded) change.stillMay?.();
    libraryOpsWriting = operation.op === "move" || operation.op === "copy" || operation.op === "delete" || operation.op === "rename";
    try {
      if (operation.op === "move" || operation.op === "copy") {
        return {
          to: await transferLibraryItem(item, operation.target, operation.op === "copy", progress, operation.confirmTypeMismatch === true, journal, operation.units?.[item], change),
        };
      }
      if (operation.op === "rename") {
        const name = operation.names[item]!;
        const destinationKey = libraryPath(resolved.library.id, posixJoin(posixDir(resolved.relative), name));
        const destination = await resolveLibraryPath(store.libraries(), destinationKey);
        if (!destination) throw new AppError("Invalid path.", "err.invalidPath");
        const recorded = journal.recorded as { from?: unknown; to?: unknown } | null;
        if (recorded?.from === item && recorded.to === destination.key
          && !await fileExists(resolved.absolute) && await fileExists(destination.absolute)) {
          return { to: destination.key };
        }
        await journal.record({ from: item, to: destination.key });
        await renameEntry(resolved.key, name, operation.ownerUserId ? { id: operation.ownerUserId } : undefined, { queued: true, stillMay: change.stillMay });
        return { to: destination.key };
      }
      if (operation.op === "delete") await deleteLibraryItem(item, change);
      else if (operation.op === "favorite") await setLibraryFavorite(item, operation.favorite, operation.ownerUserId);
      else if (operation.op === "match") await matchLibraryItem({ path: item, type: operation.type, id: operation.id }, undefined, change);
      else if (operation.op === "unmatch") await matchLibraryItem({ path: item, type: "movie", id: "" }, undefined, change);
      else if (operation.op === "skipLookup") await matchLibraryItem({ path: item, skipLookup: operation.skipLookup }, undefined, change);
      else if (operation.op === "mosaic") await matchLibraryItem({ path: item, skipMosaic: !operation.mosaic }, undefined, change);
      else if (operation.op === "forget") {
        // Whoever asked: forgetting is a personal act, and the job outlives the request.
        if (!operation.ownerUserId) throw new ResourceError(401, "AUTH_REQUIRED");
        // A row outlives its file, and its title is marked unwatched as well.
        const stored = Object.entries(progressOf(store.userData(operation.ownerUserId)))
          .map(([key, record]) => key.startsWith("file:") ? key.slice(5) : record.path);
        const files = [...(await libraryFiles({ stale: true })).map((file) => file.relative), ...stored]
          .filter((file): file is string => Boolean(file && isPathWithin(file, resolved.key)));
        const unwatch = await personal.unwatchFiles([...new Set(files)]);
        await updateOneData(operation.ownerUserId, (data) => {
          unwatch.apply(data, operation.ownerUserId);
          data.progress = Object.fromEntries(Object.entries(progressOf(data)).filter(([key, record]) => {
            const stored = key.startsWith("file:") ? key.slice(5) : record.path;
            return !stored || !isPathWithin(stored, resolved.key);
          }));
        });
        if (unwatch.titles.size) await mediaServerPersonal.forgetTitlePositions(operation.ownerUserId, unwatch.titles);
      } else {
        await clearGeneratedArt(resolved.key, change.stillMay);
        const info = await stat(resolved.absolute);
        (info.isDirectory() ? scheduleFolderArtwork : scheduleFileArtwork)(resolved.key);
      }
      invalidateLibrary();
      return {};
    } finally { libraryOpsWriting = false; }
  },
  finished: async (job, operation) => {
    await mediaServerMoves.finished(job, operation);
    return switchRoot(job, operation);
  },
});
await libraryOps.load();
// Like the marks: a copy of an instance must not turn to the servers of the real one.
if (!testInstance()) await mediaServerMoves.start();
markNfoLibraries();
artworks.protectFromEviction(file => {
  const id = path.basename(path.dirname(file));
  return renameRecovery.conflicts([id]) || libraryOps.holdsArtwork(id);
});
await artworks.maintain();
reportProgress();

registerLibrariesRoutes(app, {
  ...routeContext,
  rights: libraryRights,
  grantRows,
  healthOf,
  invalidateAutoScan: (libraryId) => libraryAutoScan.invalidate(libraryId),
  markNfo: (libraryId) => nfoWriter.mark(libraryId),
  invalidateLibrary,
  libraryGrants,
  libraryStats,
  libraryView,
  pauseIncompatibleLibraryJobs: (libraryId) => queue.pauseIncompatibleLibraryJobs(libraryId),
  progressOf,
  refreshLibraryHealth,
  libraryProbe,
  metaStore,
  seen,
  fingerprints,
  libraryOps,
  libraryUnits: () => libraryUnits(),
  activeDownloadTargets: async () => {
    const active = queue.list().filter((job) => job.target
      && (job.status === "checking" || job.status === "downloading" || job.status === "paused"));
    return (await Promise.all(active.map((job) => resolveLibraryPath(store.libraries(), job.target))))
      .flatMap((target) => target ? [libraryPath(target.library.id, target.relative)] : []);
  },
  libraryItemsBusy: (keys) => libraryPathsBusy(keys),
});

({ recheck: recheckParties } = registerPartyRoutes(app, {
  ...routeContext,
  devices,
  hub: liveHub,
  parties,
  titles: {
    meta: async (type, id, viewer) => {
      const meta = await cachedMeta(type, id, viewer.language, viewer);
      return meta && images.rewriteMeta(meta);
    },
    file: (value, viewer) => libraryTarget(value, viewer),
    fileName: (value) => metaStore.qualifiedMeta()[libraryKey(value)]?.name,
    nextFile: async (value, viewer) => {
      const next = await adjacentFile(libraryKey(value), (candidate) => libraryTarget(candidate, viewer));
      return next && wirePath(next.path);
    },
    copies: (type, id, viewer) => localCopiesForViewer(type, id, viewer),
    remote: async (libraryId, itemId, viewer) => {
      const user = findUserById(store.users(), viewer.id);
      if (!user) throw new ResourceError(401, "AUTH_REQUIRED");
      const { item } = await mediaServers.itemDetail(authorityFromUser(user), libraryId, itemId);
      return {
        name: item.name,
        ...(item.season !== undefined && item.episode !== undefined ? { episode: `S${item.season} · E${item.episode}` } : {}),
        ...(item.poster ? { poster: item.poster } : {}),
      };
    },
  },
}));
const curate = registerCurateRoutes(app, { ...routeContext, rights: libraryRights, candidates: libraryCandidates, nestedHidden, invalidateLibrary, invalidateLibraryMeta, libraryAutoScan, libraryOps, libraryPathBusy, libraryScan, libraryTarget, libraryUnits: (read) => libraryUnits(read), matchLibraryItem, metaStore, ownRecord, ownerOf, prefsOf, proxyImage: (url) => images.proxied(url), refreshLibraryHealth, scheduleMetaBackfill, wirePath });

registerShuffleRoutes(app, {
  ...routeContext,
  metaStore,
  localFiles: async (libraryId, relativePrefix) => {
    const library = libraryFor(store.libraries(), libraryId);
    if (!library) return [];
    // A held walk answers at once and is refreshed behind the answer: every pick is checked on
    // the disk before it plays, so a file that went away since is skipped, never played.
    return filesOf(await libraryFiles({ stale: true }), library)
      .map((file) => relativeKeyIn(library.id, file.relative))
      .filter((relative): relative is string => relative !== undefined
        && (relativePrefix === "" || isPathWithin(relative, relativePrefix)));
  },
  libraryKey,
  wirePath,
  mediaServers,
  authorityOf,
  fileAvailable: async (key, viewer) => {
    const target = await libraryTarget(key, viewer).catch(() => undefined);
    return Boolean(target && (await stat(target).catch(() => undefined))?.isFile());
  },
  folderAvailable: async (key, viewer) => {
    const target = await libraryTarget(key, viewer).catch(() => undefined);
    return Boolean(target && (await stat(target).catch(() => undefined))?.isDirectory());
  },
  isCarvedOut: (key) => {
    const parsed = parseLibraryPath(key);
    if (!parsed) return false;
    const library = libraryFor(store.libraries(), parsed.libraryId);
    if (!library) return false;
    return withinLibraryRoot(carveOutsOf(library), parsed.relative, healthOf(library).caseInsensitive);
  },
});

// Home's confirm row shows what the curate route proposes, so it is registered once that
// route exists.
const homeCatalogs = new HomeCatalogCache();
const becauseCache = new BecauseCache();
const warmHomeCatalogs = () => { if (!homeCatalogs.idle) homeCatalogs.warm(homeCatalogTargets(store.addons())); };
const homeBuilder = registerHomeRoutes(app, { ...routeContext, rights: libraryRights, homeCatalogs, lists: listStore, listSync, listLocalTitles, remoteLibraries: (req) => mediaServers.visibleLibraries(authorityOf(req)), matchingItems: (authority, libraryId, type, catalogId, signal) => mediaServers.matchingItems(authority, libraryId, type, catalogId, signal), personal, remotePersonal: mediaServerPersonal, authorityOf, nestedHidden, completedJobs: () => queue.list(), newEpisodes: (ownerUserId, watched, include) => followService.newEpisodes(ownerUserId, (metaId) => furthestWatched(seriesIds(metaId), watched), include), describeLibraryPath, libraryKey, libraryUnits, locateFileArtwork, locateFolderArtworkPair, thumbUrl, scheduleFileArtwork, scheduleFolderArtwork, wirePath, prefsOf, dataOf, markersOf, progressOf, metaStore, facts: titleFacts, tmdbOf: (type, imdb) => tmdbIds.tmdbOf(type, imdb), hasTmdbKey: () => Boolean(store.settings().tmdbApiKey.trim()), seen, suggestionRows: curate.suggestionRows,
  because: { cache: becauseCache, config: tmdbConfigOf },
  imdbOfTmdb: (type, tmdbId) => tmdbIds.imdbOf(type, tmdbId),
  learnImdbOfTmdb: (type, tmdbId) => {
    const config = tmdbConfigOf(prefsOf().uiLanguage);
    return config ? tmdbExternalIdResult(type, tmdbId, config) : Promise.resolve();
  },
});

registerDeviceNextRoutes(app, { ...routeContext, cachedMeta, dataOf, favoriteTitles: personal.favoriteTitles, filmIds, learnTitleIdentity, listTitles: listRoutes.titlesOf, listsOf: listRoutes.listsOf, localCopyForDevice, localTitles: listLocalTitles, sizeOf: async (path) => (await describeLibraryPath(libraryKey(path), { stale: true }))?.size, startedTitles: homeBuilder.startedTitles, prefsOf, proxied: (url) => images.proxied(url), seriesIds });
registerDeviceRoutes(app, {
  ...routeContext,
  stats,
  countBytes,
  deviceDownloadTickets,
  deviceTransfers,
  understoodSounds,
  DEVICE_TICKET_TTL,
  httpSourceOf,
  libraryTarget,
  localCopyForDevice,
  mediaSource,
  mediaSources: mediaServerSources,
  playback,
  probeMedia: (input, signal) => probe(input, signal),
  materializeDeviceSource: (owner, reference, mediaKind) => {
    const preferences = store.prefs(owner.id);
    return materializeSourceAdmission(parseSourceProfileReference(reference), {
      viewer: {
        id: owner.id,
        role: owner.role,
        permissions: { ...owner.permissions },
        ...(owner.disabled === undefined ? {} : { disabled: owner.disabled }),
      },
      profiles: store.sourceProfiles(),
      addons: store.addons(),
      libraries: store.libraries(),
      remoteLibraries: store.remoteLibraries(),
      mediaConnections: store.mediaConnections(),
      addonOrder: store.userData(owner.id).addonOrder,
      preferences: {
        audioLanguage: preferences.audioLanguage,
        subtitleLanguage: preferences.subtitleLanguage,
      },
      operation: "downloadToDevice",
      mediaKind,
    });
  },
  resolveDeviceSource: deviceSourceResolver,
  deviceSourceDeadlineMs: 90_000,
  ownerOf,
  pruneDeviceDownloadTickets,
  statMeta,
  trackMedia,
});
registerDownloadRoutes(app, { ...routeContext, queue, mediaSources: mediaServerSources, deviceTransfers, jobView, sourceOf, ownerOf, mediaSource, posterOf, rememberTitle, titleKey, saveCatalogPoster, libraryKey, nestedHidden, cachedMeta, prefsOf, defaultDownloadLibrary: downloadDefaultLibrary });
const freeSpace = async (target: string) => ({ path: target, ...await volumeSpace(target) });
registerDiagnosticsRoutes(app, { ...routeContext, stats, imageStats, providerStats, playback, addonPlaybacks, playbackUserId: (id) => playbackOwners.get(id)?.owner.userId, throughput, queue, libraryScan, playbackMeta, freeSpace, clientLogs, sourcePauses, dataDir: DATA_DIR, eventLoop: new EventLoopDelay({ logStallsOverMs: 500 }) });
registerBackupRoutes(app, { ...routeContext, backups: instanceBackups, restores: instanceRestores, transfer: new BackupTransfer(instanceBackups), verifyAccount });
registerSettingsRoutes(app, { ...routeContext, STREAM_SORTS, accountIdOf, invalidateLibrary, invalidateLibraryMeta, mediaServers, metaCache, metaStore, mutateData, playback, prefsOf, queue, streamCache, publicAddonView });
registerNetworkRoutes(app, routeContext);
const introSegments = new IntroSegmentsCache();
registerIntroSegmentRoutes(app, { ...routeContext, introSegments });
registerMediaServerRoutes(app, {
  ...routeContext,
  mediaServers,
  mosaics,
  mediaSources: mediaServerSources,
  remotePersonal: mediaServerPersonal,
  deletions: mediaServerDeletions,
  moves: mediaServerMoves,
  matching: mediaServerMatching,
  playbackReports,
  partyRecorder,
  ownerOf,
  libraryCandidates,
  language: () => prefsOf().uiLanguage,
});
registerPlaybackRoutes(app, { ...routeContext, understoodSounds, mediaSources: mediaServerSources, mediaServerGuard, airplayAccess, airplayRequest, answerHeaders, countBytes, httpSourceOf, internalMediaRequest, libraryTarget, noteSourceQuiet, ownerOf, playback, playbackMeta, playbackOwners, playbackResponse, prefsOf, quietSources, rangeCache, remoteReadAhead, sharedReads, safeInspection, sleep, sourceIsQuiet, stats, subtitleDelay, subtitleSync, trackMedia, addonPlaybacks, SOURCE_ATTEMPTS, SOURCE_RETRY_MS, SOURCE_RESUMES, SOURCE_HEADER_MS, SOURCE_SILENT_MS, SOURCE_QUIET_HEADER_MS });
registerOnlineRoutes(app, { ...routeContext, online, ownerOf, sourceOf, playbackOwners, trackMedia, countBytes, playbackMeta, stats });
registerTvAddonRoutes(app, {
  ...routeContext,
  verifyAccount,
  libraryTarget,
  nestedHidden,
  nestedHiddenTest,
  localCopies: localCopiesForViewer,
  // A TV takes the facts already in hand and never waits for ffprobe: an unread file is
  // read behind the answer (bounded by the facts' own concurrency) and described next time.
  localCopyFacts: (copies) => localCopyFacts(copies, 0),
  libraryTitles: tvAddonLibraryTitles,
  titleFiles: tvAddonTitleFiles,
  titleArtwork: tvAddonTitleArtwork,
  imdbOfTmdb: (kind, tmdb) => tmdbIds.imdbOf(kind, tmdb) ?? undefined,
  trackMedia,
  countPlayback: countAddonPlayback,
  tickets: addonTickets,
  mediaResources,
  airplayAccess,
  addonCatalog: async (addon, type, id, extra, signal) => {
    // Pinned catalogues never reach the TV mirror, so this caller passes no named extras.
    const key = extra.search ? undefined : catalogPages.key(addon, {
      type,
      id,
      skip: extra.skip,
      genre: extra.genre,
    });
    const held = key ? catalogPages.get(key) : undefined;
    const items = held ?? await catalog(addon, type, id, extra.search, extra.skip, extra.genre, true, signal);
    if (key && !held && items.length) catalogPages.set(key, items);
    return items;
  },
  titleMeta: (type, id, language, viewer, signal) =>
    cachedMeta(type, id, language, viewer, { artwork: true, signal }),
  languageOf: (id) => store.prefs(id).uiLanguage,
  images,
  home: homeBuilder,
  recordProgress: personal.recordProgress,
  actAsInstallation,
  libraryKey,
  authorityOf,
  mediaServerTv: {
    manager: mediaServers,
    sources: mediaServerSources,
  },
});
if (searchSessions !== undefined && catalogSearchSessions !== undefined) {
  registerSearchEverywhereRoutes(app, {
    manager: searchSessions,
    catalogManager: catalogSearchSessions,
    authorityOf: searchAuthorityOf,
    liveSearchOf: (req) => parseSearchState(dataOf(req).search).liveSearch,
  });
} else {
  const absent = (_req: express.Request, res: express.Response) => {
    res.status(404).setHeader("Cache-Control", "private, no-store").end();
  };
  app.use("/api/search/everywhere", absent);
  app.use("/api/search/catalog", absent);
  app.get("/api/search/preferences", absent);
}

app.all(["/api/proxy", "/api/subtitle", "/api/library/file"], (_req, res) => {
  res.status(410).setHeader("cache-control", "private, no-store").json({ error: "This media API has been retired.", code: "UNSAFE_SOURCE_INPUT" });
});

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../web");
// The calendar feed is reached with a token, not a session, so it sits outside `/api` and
// ahead of the static files and the SPA fallback below.
app.get("/calendar/:token.ics", calendarFeedHandler({
  users: () => store.users(),
  userData: (id) => store.userData(id),
  followsOf: (id) => followStore.listForOwner(id),
  languageOf: (id) => store.prefs(id).uiLanguage,
}));
const pageLimit = pageRequestLimiter();
const sendPage = (req: express.Request, res: express.Response) => {
  res.setHeader("Cache-Control", "no-store");
  // It also answers for a missing script, whose own policy the page must not get.
  res.setHeader("content-security-policy", pagePolicy(req));
  res.sendFile("index.html", { root: webRoot });
};
registerKodiRoutes(app, path.resolve(webRoot, "../kodi/dist"), pageLimit);
app.get("/", pageLimit, sendPage);
app.get("/index.html", pageLimit, sendPage);
app.use(subtitleRendererPolicy());
app.use(precompressedAssets(webRoot));
app.use(express.static(webRoot, {
  setHeaders: (res, file) => {
    const relative = path.relative(path.join(webRoot, "assets"), file);
    if (relative && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
      res.setHeader("Cache-Control", ASSET_CACHE_CONTROL);
      res.setHeader("Vary", "Accept-Encoding");
    }
    if (path.dirname(path.resolve(file)) === webRoot && path.basename(file) === "sw.js") {
      res.setHeader("Cache-Control", "no-cache");
    }
    if (file.endsWith("index.html")) res.setHeader("Cache-Control", "no-store");
  },
}));
app.get("/{*path}", pageLimit, sendPage);
app.use((error: unknown, req: express.Request, res: express.Response, _next: express.NextFunction) => {
  const firstSegment = req.path.split("/")[1] ?? "";
  let firstName = firstSegment;
  try { firstName = decodeURIComponent(firstSegment); } catch { /* the raw spelling is compared */ }
  const addonPath = firstName.toLowerCase() === "tv-addon";
  const logPath = addonPath ? "/tv-addon/[redacted]" : req.path;
  // The 400 default is deliberate: the interface treats anything but a 401 the same way,
  // and changing that now would be a behaviour change, not a diagnostic one.
  const mediaRead = isMediaBytesPath(req.path);
  const status = mediaRead ? mediaFailureStatus(error)
    : typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : 400;
  const message = addonPath ? "Media resource expired or unavailable." : error instanceof Error ? error.message : String(error);
  const { category, retry } = classifyError(error);
  // An unknown exception is not a sentence the interface can render, so it carries a tag the
  // person can quote. RestrictedError and GuardRejection extend AppError, so this covers them.
  const reference = explainedError(error) ? undefined : req.id;
  if (error instanceof RestrictedError || messageKeyOf(error) === "err.restricted") {
    log("INFO", "Rejected a restricted-mode mutation", {
      req: req.id, method: req.method, path: req.path, status: 403, category, user: currentUser(req)?.username,
    });
  } else if (error instanceof ResourceError && error.status === 410 && /^(?:\/api)?\/media\//.test(req.path)) {
    // A player that has just been closed is still reading the ranges it had open. The
    // session is gone, the answer is correct, and it is not a fault worth an ERROR.
    log("DEBUG", "A closed session was still being read", { req: req.id, path: req.path, user: currentUser(req)?.username });
  } else if (error instanceof SearchError && (error.status ?? 400) < 500) {
    // An expired or replaced search session is routine for a client that polls it.
    log("DEBUG", "A search request was refused", { req: req.id, path: req.path, status, key: error.messageKey });
  } else if ((error as { code?: unknown }).code === "ECONNABORTED" && res.destroyed) {
    // The browser moved on before the file was sent, so nobody is waiting for an answer.
    log("DEBUG", "The client left before the answer was sent", { req: req.id, method: req.method, path: logPath });
    return;
  } else {
    const cause = (error as { cause?: unknown }).cause;
    const fields = {
      req: req.id, method: req.method, path: logPath, status,
      user: currentUser(req)?.username, category, reason: message,
      stack: addonPath ? undefined : error instanceof Error ? error.stack : undefined,
      ...(isMediaServerError(cause) ? { upstream: cause.code } : failureCode(error) ? { cause: failureCode(error) } : {}),
    };
    if (mediaRead && category === "network") log("WARN", "A media source dropped during a read", fields);
    else log("ERROR", "Request failed", fields);
  }
  if (mediaRead && answerMediaFailure(error, req, res)) return;
  // Half an answer is already out: only cutting the connection tells the client it is not whole.
  if (res.headersSent) { res.destroy(); return; }
  const mediaRoute = addonPath || /^(?:\/api)?\/(?:media|playback|inspect|streams|subtitle|subtitles|device-download|library\/source)(?:\/|$)/.test(req.path);
  // A breaker refusal is the server's own sentence about its own state, not a source's
  // answer, so the media routes have nothing to hide behind a generic 502 here.
  const hideDetails = mediaRoute && !(error instanceof ResourceError) && !(error instanceof GuardRejection) && status >= 500;
  const vars = error instanceof AppError ? error.vars : undefined;
  // The same wait the body carries as a variable, in seconds, for a client that only reads headers.
  const retryAfter = (error as { retryAfterMs?: unknown }).retryAfterMs;
  if (typeof retryAfter === "number" && retryAfter > 0) res.setHeader("retry-after", String(Math.max(1, Math.round(retryAfter / 1000))));
  res.status(hideDetails ? 502 : status).json({
    ...failureText(error, message, hideDetails),
    code: error instanceof ResourceError ? error.code : undefined,
    ...(vars ? { vars } : {}),
    category,
    retry,
    ...(reference ? { reference } : {}),
  });
});
process.on("unhandledRejection", (reason) => {
  log("ERROR", "Unhandled promise rejection", { reason: reason instanceof Error ? reason.stack ?? reason.message : String(reason) });
});
// A source that closes its connection in an unusual way can trip an assertion deep inside
// Node's own HTTP client (undici), asynchronously, after our download loop's try/catch has
// already returned control -- so nothing in this codebase can catch it directly. Without this
// handler that one bad response takes the whole server down: every active download, every open
// playback session, the web UI itself, until Docker restarts the container. A single flaky
// source shouldn't cost everyone else their evening.
process.on("uncaughtException", (error) => {
  log("ERROR", "Unhandled exception, the server keeps running", { reason: error instanceof Error ? error.stack ?? error.message : String(error) });
});
// `HOST` is what the desktop shell narrows to loopback; a plain install keeps the whole
// interface. The port that comes back is the one the socket took, not the one requested.
const listenTarget = resolveListenTarget();
/** The handlers above keep a running server alive. One that has not started yet has to end, or
 *  nothing would start it again and a restored backup it cannot use would never be taken back. */
const orEnd = async (step: Promise<unknown> | undefined) => {
  try { await step; } catch (error) {
    unconfirmedRestore?.failed(error);
    log("ERROR", "Stremio Offline could not start", { reason: error instanceof Error ? error.stack ?? error.message : String(error) });
    await flushLog();
    process.exit(1);
  }
};
await orEnd(notificationSender.recover());
// A player that was running when the last process stopped asks again with the source id it
// had; a deploy must not have taken it away. Only live, enabled accounts get theirs back, and a
// request still needs that session's cookie.
try {
  const handedOver = await takeHandover(DATA_DIR, Date.now());
  if (handedOver.length) {
    const restored = mediaResources.restore(handedOver, (owner) => {
      const user = store.users().find((candidate) => candidate.id === owner.userId);
      return Boolean(user && !user.disabled);
    });
    log("INFO", "Sources of running playback kept across the restart", { restored, offered: handedOver.length });
  }
} catch (error) {
  log("WARN", "Sources of running playback could not be read back", { reason: error instanceof Error ? error.message : String(error) });
}
// A phone in the middle of a film asks for the rest under the link it was given.
try {
  const kept = await takeDeviceTickets(DATA_DIR, deviceDownloadTickets, Date.now(), (owner) => {
    const user = store.users().find((candidate) => candidate.id === owner.userId);
    return Boolean(user && !user.disabled && mayDownloadToDevice(user));
  });
  if (kept) log("INFO", "Links of downloads to devices kept across the restart", { kept });
} catch (error) {
  log("WARN", "Links of downloads to devices could not be read back", { reason: error instanceof Error ? error.message : String(error) });
}
// Every store has loaded, so what follows can no longer be the backup's fault.
await orEnd(unconfirmedRestore?.confirm());
try {
  const bound = await startServer({ app, ...listenTarget });
  markServerReady();
  filmSeriesBackfill.start();
  localSearchIndex?.start();
  // Scheduled without a wait: the first pass fills the caches after the server is already up.
  maintenance.start();
  notificationSender.start();
  log("INFO", "Stremio Offline is listening", { port: bound.port, address: bound.address });
  void playback.probeCapabilities();
  void installDefaultAddons().then(() => warmHomeCatalogs(), (error) => {
    log("ERROR", "Default addons could not be installed", { reason: error instanceof Error ? error.message : String(error) });
  });
  // Readiness is announced first: the warm-up only fills the walks, and nothing waits on it.
  void warmLibraryCaches();
  warmHomeCatalogs();
  // A copy keeps the addons' Home catalogues warm only while someone browses it.
  if (!testInstance()) setInterval(warmHomeCatalogs, homeCatalogs.interval).unref();
  // The desktop shell holds the Mac awake while something streams or downloads; Docker has no
  // parent port.
  const activityPort = utilityParentPort();
  if (activityPort) {
    // Sent on every tick, not only on a change: the shell starts listening after the ready
    // message, and a download resumed at start would otherwise never be reported.
    const reportActivity = () => {
      const streaming = playback.active().length > 0 || activeMedia.size > 0;
      activityPort.postMessage({ type: "activity", streaming, downloading: queue.transferring() });
    };
    reportActivity();
    setInterval(reportActivity, 10_000).unref();
  }
} catch (error) {
  log("ERROR", "Stremio Offline could not start", {
    ...listenTarget,
    reason: error instanceof Error ? error.message : String(error),
  });
  // A short grace period, so the failure message reaches the desktop before this process goes.
  setTimeout(() => process.exit(1), 50);
}
const databaseFlushes = () => [
  queue.flush(),
  ...(database ? [followStore.flush()] : []),
  metaStore.flush(),
  stats.flush(),
  stats.activity.flush(),
  images.flush(),
  imageStats.flush(),
  providerStats.flush(),
  libraryFileFacts.flush(),
  tmdbIds.flush(),
  artworks.flush(),
  seen.flush(),
  fingerprints.flush(),
  externalIds.flush(),
  trackerLinks.flush(),
  devices.flush(),
  addonUse.flush(),
];
const flushDatabaseStores = async () => { await Promise.allSettled(databaseFlushes()); };
const trackerShutdown = async () => {
  trackerScrobbler.stop();
  trackerConnect.stop();
  await Promise.all([trackerWorker.stop(), trackerSync.stop(), mediaServerMarks.stop(), mediaServerMoves.stop()]);
};
const shutdown = createShutdown({
  inFlight,
  maintenance,
  followService,
  killRunningMedia,
  handOverPlayback: async () => {
    // On its own: neither may take the other down with it.
    const links = saveDeviceTickets(DATA_DIR, deviceDownloadTickets, Date.now()).then((kept) => {
      if (kept) log("INFO", "Links of downloads to devices kept for the restart", { kept });
    }, (error) => log("WARN", "Links of downloads to devices could not be kept for the restart", { reason: error instanceof Error ? error.message : String(error) }));
    const sids = new Set([...playbackOwners.values()].map((owned) => owned.owner.sid));
    if (await saveHandover(DATA_DIR, mediaResources.snapshot(sids), Date.now())) {
      log("INFO", "Sources of running playback kept for the restart", { sessions: sids.size });
    }
    await links;
  },
  flushes: [() => nfoWriter.stop(), () => instanceBackups.stop(), () => filmSeriesBackfill.stop(), () => notificationSender.stop(), () => trackerShutdown(), flushDatabaseStores, () => libraryOps.flush(), () => libraryScan.flush(), () => mediaServerGuard.close(), () => closePlaybackReporting(playbackReports, mediaServers)],
  lateFlushes: [flushDatabaseStores],
  store,
  closeStorage: async () => {
    queue.freezePersistence();
    await database?.close();
  },
  flushLog,
  log,
  now: () => Date.now(),
  setTimer: (callback, ms) => setTimeout(callback, ms),
});
const { restart } = installSignalHandlers(async (signal) => {
  void nfoWriter.stop();
  parties.close();
  liveHub.close();
  searchSessions?.close();
  catalogSearchSessions?.close();
  localSearchIndex?.close();
  await shutdown(signal);
});
restartServer = () => {
  announceRestart();
  // Outside Docker and the desktop app nothing starts the server again.
  console.log("The server ends now to restore a backup. If nothing starts it again by itself, start it by hand; the restore then finishes.");
  restart();
};
