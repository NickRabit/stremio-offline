import { membershipEdits, membershipVersion } from "../offline-membership.js";
import type express from "express";
import { isDeepStrictEqual } from "node:util";
import { allowedAddons } from "../addons.js";
import type { ArtShape } from "../artwork.js";
import { AppError } from "../errors.js";
import { favoriteIdentity, titleOfPath } from "../favorite-identity.js";
import {
  filterFavorites, mergeFavorites, parseFavoriteFilter, type FavoriteCatalogItem, type FavoriteEntry,
  type FavoriteEntryCatalog, type FavoriteEntryLibrary, type FavoriteItem, type FavoriteLibraryItem,
  type FavoriteRemoteItem,
} from "../favorites.js";
import type { RemoteHomeCard } from "../home.js";
import type { MediaServerAuthority } from "../media-server-manager.js";
import {
  CARD_LIMIT_MAX as REMOTE_FAVORITE_LIMIT, type MediaServerPersonal, type OfflineRemoteProgress, type RemoteCards,
} from "../media-server-personal.js";
import { HOME_FORGET_LIMIT, HOME_LOOKUP_DEADLINE_MS, HOME_RESUME_FILE_LIMIT, type ResumeIdentity } from "../home.js";
import { images } from "../images.js";
import { remoteArtworkPath } from "../media-server-types.js";
import { stableKeyOfFile, stableKeyOfRemote } from "../media-resources.js";
import { artworkBindingKey, knownEntryForPath, knownEntryForUnit, unitFor, type LibraryMetaRecord, type TitleUnit } from "../library-match.js";
import type { LibraryMetaStore } from "../library-meta-store.js";
import { isVideo, sortFiles, type BrowseItem, type BrowseMeta, type LibraryFile } from "../library.js";
import { compareEpisodes, localSeriesId, markerCovers } from "../local-series.js";
import { libraryFor, libraryPath, libraryPathVisible, parseLibraryPath, posixBase, showsInContinueWatching, showsInFavorites, showsOnHome, type LibraryRecord, type Viewer } from "../libraries.js";
import { log } from "../logger.js";
import { remoteLibraryVisibleTo } from "../media-server-access.js";
import { listsEpisode, markersOwingRow, nextEpisodeOf, orderedEpisodeRefs, type EpisodeRef } from "../next-episode.js";
import { fileProgressKeys, newestProgress, titleProgressKey } from "../progress-identity.js";
import { groupSeriesProgress, markersToAsk, movedBack, seriesOf, type ProgressSeries } from "../progress-series.js";
import { groupResumeRows } from "../resume-group.js";
import { defaultSearchState, parseRecordBody, parseSearchPreferencesPatch, parseSearchState, publicSearchState, withRecorded, withoutQuery, type SearchState } from "../search-state.js";
import type { RemoteProgressWriter, StoredProgress, UserPrefs, WatchedMarker, WatchlistEntry } from "../store.js";
import type { MetaItem } from "../types.js";
import type { UserData } from "../users.js";
import { applyPatch, parseViews } from "../views.js";
import { WATCHED_FILM_ID, watchedFilmIds } from "../watched-films.js";
import { markByHand } from "../watched-marks.js";
import {
  contiguousWatchedEnd, filmWatchState, remoteWatchedTitles, markItem, parseWatchedItemKey, recordFinishedPlay, seriesWatchState, watchedItemKey, watchedItemsOf, type WatchedTarget,
} from "../watch-history.js";
import { asyncRoute, viewerOf, type RouteContext } from "./context.js";
import { outboxOf, queueTrackerSend } from "../trackers/outbox.js";
import type { ScrobbleReport } from "../trackers/scrobble.js";
import type { TrackerProvider } from "../trackers/types.js";
import { isTitleRating, ratingOf, TITLE_RATING_LIMIT, withRating } from "../title-rating.js";
import {
  droppedIndex, effectiveTitleStatus, isTitleStatus, storedStatusOf, titleStatusKey,
  type StoredTitleStatus, type TitleStatusAnswer,
} from "../title-status.js";

/** The share of a title after which it counts as finished. */
export const PROGRESS_DONE = 0.94;
/** A position before this many seconds is not worth keeping. */
export const PROGRESS_MIN_SECONDS = 30;
const WATCHLIST_LIMIT = 5_000;
const TITLE_STATUS_LIMIT = 10_000;
const WATCHLIST_TYPE_MAX = 40;
const WATCHLIST_ID_MAX = 300;
const WATCHLIST_NAME_MAX = 300;
const OFFLINE_PROGRESS_LIMIT = 500;
const OFFLINE_EVENT_ID_MAX = 64;
const PROGRESS_BATCH_LIMIT = 100;
const PROGRESS_KEY_MAX = 2_048;
const OFFLINE_PROGRESS_MAX_AGE_MS = 180 * 24 * 60 * 60 * 1000;
const OFFLINE_FINISH_WINDOW_MS = 5 * 60 * 1000;

const savedTitlesLimit = (limit: number) =>
  new AppError(`An account can hold at most ${limit} saved titles.`, "err.watchlistLimit", 400, { n: limit });

/** The shape of the personal maps, pinned beside the endpoints that read and write them. */

export interface PersonalDeps extends RouteContext {
  attachBrowseMeta<T extends { path: string; kind: string; name?: string; label?: string }>(item: T, language: string): Promise<{ item: T; backfill: boolean }>;
  cachedMeta(type: string, id: string, language?: string, viewer?: Viewer, opts?: { artwork?: boolean; signal?: AbortSignal }): Promise<MetaItem | null>;
  nestedHidden(library: LibraryRecord, relative: string, viewer: Viewer | undefined): boolean;
  dataOf(req: express.Request): UserData;
  describeLibraryPath(key: string, read?: { stale?: boolean }): Promise<BrowseItem | undefined>;
  libraryKey(value: string): string;
  libraryOfKey(key: string): { library: LibraryRecord; relative: string };
  /** The title units the library walk found, the same grouping the library listing resolves
   *  a file's identity through. */
  libraryUnits(): Promise<TitleUnit[]>;
  locateFileArtwork(key: string, shape?: ArtShape): Promise<string | undefined>;
  locateFolderArtworkPair(key: string): Promise<{ poster: string | undefined; wide: string | undefined }>;
  markersOf(data: UserData): Record<string, WatchedMarker>;
  metaStore: LibraryMetaStore;
  posterOf(value: unknown): string | undefined;
  prefsOf(req?: express.Request): UserPrefs;
  progressOf(data: UserData): Record<string, StoredProgress>;
  scheduleFileArtwork(key: string, shape?: ArtShape): void;
  scheduleFolderArtwork(key: string, shape?: ArtShape): void;
  setLibraryFavorite(relative: string, wanted: boolean, userId: string | undefined): Promise<void>;
  /** Normal title art plus the stored gallery's usable wide fallback, as same-origin URLs. */
  titleArtworkUrls(key: string): Promise<TitleArtwork>;
  thumbUrl(param: "path" | "dir" | "key", value: string, art: string | undefined, shape?: ArtShape): Promise<string | undefined>;
  updateData(req: express.Request | undefined, mutate: (data: UserData) => void): Promise<void>;
  updateDataLater(req: express.Request | undefined, mutate: (data: UserData) => void): Promise<void>;
  updateDataUnlessUnchanged(req: express.Request | undefined, mutate: (data: UserData) => void, unchanged: (before: UserData, after: UserData) => boolean): Promise<void>;
  watchlistOf(data: UserData): Record<string, WatchlistEntry>;
  titleStatusOf(data: UserData): Record<string, StoredTitleStatus>;
  wirePath(key: string): string;
  /** The account's own verified media-server cards, read for the one merged Favourites list. */
  remotePersonal: MediaServerPersonal;
  /** The media-server authority for the request, built the way the media-server routes build it. */
  authorityOf(req: express.Request): MediaServerAuthority;
  /** False in JSON-only storage: nothing is recorded and the read route answers { enabled: false }. */
  watchHistoryEnabled(): boolean;
  /** The canonical id (IMDb when known) and its aliases, for a catalogue title. */
  titleIdentity(type: "movie" | "series", id: string): { canonical: string; aliases: string[] };
  /** Providers whose links may wait for a queued row, regardless of their current state. */
  linkedTrackers(userId: string): readonly TrackerProvider[];
  trackerQueued(userId: string): void;
  trackerScrobble?: (userId: string, report: ScrobbleReport) => void;
  /** Whether this device writes for its account; in a party only one of them does. */
  partyRecorder?: (req: express.Request) => { record: boolean; final: boolean };
}

/** The body of `POST /api/progress`, as a client sent it: every field is checked when it is read. */
export type ProgressReport = Record<string, any>;

/** What `GET /api/progress` hands the interface: one row per show, already wire-keyed and
 *  with its poster proxied. `partial` is set for Home when a marker lookup timed out. */
export interface ProgressPageItem {
  key: string;
  position: number;
  duration: number;
  title: string;
  path?: string;
  poster?: string;
  addonKey?: string;
  series?: ProgressSeries;
  /** The source the stored position was played from, as the player named it. */
  stableKey?: string;
  /** The media-server version that wrote the row, while its library is the caller's. */
  remote?: RemoteProgressWriter;
  pending?: true;
  updatedAt: string;
}
export interface ProgressPage { items: ProgressPageItem[]; partial: boolean }

export interface ProgressRowOptions {
  /** Only the newest markers are looked up, so a big history cannot fan out on Home. */
  markerLimit?: number;
  /** Each lookup races this deadline; a miss leaves the marker alone and sets `partial`. */
  deadlineMs?: number;
  /** Drop stored rows whose addon the caller may not use. Home asks for this; the route does not. */
  addonFilter?: boolean;
  /** How many rows survive the cut. `Infinity` keeps every candidate for the caller to merge. */
  limit?: number;
}

export interface ResumeRowOptions {
  /** Drop stored rows whose library was switched off for Home. Home asks for this; the route
   *  keeps showing a library whose Home switch is off, because that switch is not its own. */
  onHome?: boolean;
  /** Home and the merged Continue watching route read candidates, not a page: they pass their
   *  own cut so the query's `skip`/`limit` (the merged list's) never reaches this list. */
  skip?: number;
  limit?: number;
}

/** One row of `GET /api/library/resume` as the handler serialises it, plus the title
 *  identity Home needs -- the handler strips it, exactly as it strips the show key today. */
export type ResumePageItem = LibraryFile & BrowseMeta & {
  kind: "file";
  favorite: boolean;
  progress: { position: number; duration: number };
  poster?: string;
  wide?: string;
  seriesKey?: string;
  seriesPath?: string;
  identity?: ResumeIdentity;
  /** The `local:` series id an unbound file's title status is kept under. Home only. */
  localTitle?: string;
  backfill?: boolean;
};
export interface ResumePage { items: ResumePageItem[]; total: number; pending: boolean }

export interface FavoritesOptions {
  filter?: ReturnType<typeof parseFavoriteFilter>;
  skip?: number;
  limit?: number;
  /** Home drops the library stars of a library switched off there, and the catalogue stars
   *  of an add-on switched off there. */
  onHome?: boolean;
  /** Whether this page reads the media server itself. Home's shelf mixes the local page with
   *  the remote cards on its own, so it asks for the local half alone. */
  remote?: boolean;
  /** Collects the watchlist keys the local half draws, the only stars a media-server card of
   *  the same title may be left out for. */
  drawnStars?: Set<string>;
}
/** A title of the catalogue with what a client needs to name it. */
export interface NamedTitle { type: "movie" | "series"; id: string; name: string; year?: string; poster?: string }
export interface FavoritesPage {
  items: FavoriteItem[];
  total: number;
  pending: boolean;
  /** A remote read that failed or could not confirm every library, with the local stars kept. */
  partial?: boolean;
}

export interface TitleArtwork {
  poster?: string;
  wide?: string;
}

export interface TitleArtworkOptions {
  /** The path that stands for the title. Its own art wins each slot it fills. */
  boundKey?: string;
  /** Time still available to this projection, measured from the caller's request deadline. */
  deadlineMs?: number;
}

/** The pieces `registerHomeRoutes` reads from the personal routes instead of reaching into
 *  the store itself, so exactly one place applies the permission rules. */
export interface PersonalApi {
  /** Writes one position for the request's account, by the rules of `POST /api/progress`. With
   *  `trackers: false` a finished title is not passed on to the account's linked trackers;
   *  with `inheritAddon: false` a row names only the addon the body names. */
  recordProgress(req: express.Request, body: ProgressReport, options?: {
    trackers?: boolean;
    inheritAddon?: boolean;
    at?: Date;
    scrobble?: boolean;
    newestFirst?: boolean;
  }): Promise<void>;
  progressRows(req: express.Request, options?: ProgressRowOptions): Promise<ProgressPage>;
  /** What marking library files as unwatched does to one account's rows, and the titles whose
   *  position a media server may hold as well. */
  unwatchFiles(files: string[]): Promise<{ apply(data: UserData, userId?: string): void; titles: Set<string> }>;
  libraryResumeItems(req: express.Request, options?: ResumeRowOptions): Promise<ResumePage>;
  titleArtwork(req: express.Request, identity: ResumeIdentity, options?: TitleArtworkOptions): Promise<TitleArtwork>;
  favoritesPage(req: express.Request, options?: FavoritesOptions): Promise<FavoritesPage>;
  /** Every starred film and show the catalogue knows. A star of a home video stands for no title and is left out. */
  favoriteTitles(req: express.Request): Promise<{ items: NamedTitle[]; partial: boolean }>;
  pathVisible(key: string, viewer: Viewer, libraries: LibraryRecord[]): boolean;
  /** The catalogue keys the account starred: a media-server record of one of them is that title,
   *  so a caller that draws the title itself leaves the record out. */
  /** The watchlist keys Home's local favourites draw; the media-server cards leave only these out. */
  drawnStarKeys(req: express.Request): Promise<string[]>;
  /** The effective status and its inputs for one catalogue or local-series title. */
  titleStatusOfIds(req: express.Request, type: "movie" | "series", ids: readonly string[], memo?: TitleStatusMemo): TitleStatusAnswer;
  /** Every title alias which currently suppresses its Continue watching card. */
  droppedTitles(req: express.Request): Map<string, string>;
}

export interface TitleStatusMemo {
  data?: UserData;
  activity?: ActivityIndex;
  films?: ReturnType<typeof watchedFilmIds>;
  remote?: Set<string>;
  /** The library's titles. Given, a library file's progress also counts for the unbound
   *  `local:` series it belongs to; without them only titles' own keys count. */
  units?: TitleUnit[];
}

/** Activity times of one account, indexed once: a film's progress by its key, a series'
 *  progress and its episodes' plays by the series id. */
interface ActivityIndex {
  filmProgress: Map<string, string[]>;
  seriesProgress: Map<string, string[]>;
  episodePlays: Map<string, string[]>;
}

function pushTime(map: Map<string, string[]>, key: string, time: string): void {
  const times = map.get(key);
  if (times) times.push(time);
  else map.set(key, [time]);
}

function activityIndexOf(
  data: UserData,
  progress: Record<string, StoredProgress>,
  localSeriesOf?: (file: string) => string,
): ActivityIndex {
  const index: ActivityIndex = { filmProgress: new Map(), seriesProgress: new Map(), episodePlays: new Map() };
  for (const row of groupSeriesProgress(Object.entries(progress).map(([key, value]) => ({ ...value, key })))) {
    if (row.series !== undefined) pushTime(index.seriesProgress, row.series.id, row.updatedAt);
    else pushTime(index.filmProgress, row.key, row.updatedAt);
    // An unbound file keeps its position under its own key, and its status under the `local:`
    // id of the show it sits in: playing it again is activity of that show.
    if (localSeriesOf && row.series === undefined && row.key.startsWith("file:")) {
      pushTime(index.seriesProgress, localSeriesOf(row.key.slice("file:".length)), row.updatedAt);
    }
  }
  // The same rows seriesWatchState reads: an episode with a played state and a play time.
  for (const [key, item] of Object.entries(watchedItemsOf(data))) {
    if ((item.played !== 0 && item.played !== 1) || typeof item.lastPlayed !== "string") continue;
    const target = parseWatchedItemKey(key);
    if (target.kind === "episode") pushTime(index.episodePlays, target.titleId, item.lastPlayed);
  }
  return index;
}

const LOOKUP_TIMEOUT = Symbol("home-lookup-timeout");
/** One request repairs at most one full Resume page, however long its history is. */
const TITLE_ARTWORK_LOOKUP_LIMIT = 120;
type WatchedTitle = { finishedAt: string };

const progressRecordsEqual = (left: StoredProgress, right: StoredProgress): boolean => {
  if (Math.abs(left.position - right.position) >= 1) return false;
  const { position: _leftPosition, updatedAt: _leftUpdatedAt, ...leftRest } = left;
  const { position: _rightPosition, updatedAt: _rightUpdatedAt, ...rightRest } = right;
  return isDeepStrictEqual(leftRest, rightRest);
};

const watchedMarkersEqual = (left: WatchedMarker, right: WatchedMarker): boolean => {
  const { updatedAt: _leftUpdatedAt, ...leftRest } = left;
  const { updatedAt: _rightUpdatedAt, ...rightRest } = right;
  return isDeepStrictEqual(leftRest, rightRest);
};

const progressMapsEqual = (
  left: Record<string, StoredProgress>,
  right: Record<string, StoredProgress>,
  leftMarkers: Record<string, WatchedMarker>,
  rightMarkers: Record<string, WatchedMarker>,
): boolean => {
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (!isDeepStrictEqual(leftKeys.sort(), rightKeys.sort())) return false;
  if (!leftKeys.every((key) => progressRecordsEqual(left[key]!, right[key]!))) return false;
  const leftMarkerIds = Object.keys(leftMarkers);
  const rightMarkerIds = Object.keys(rightMarkers);
  if (!isDeepStrictEqual(leftMarkerIds.sort(), rightMarkerIds.sort())) return false;
  return leftMarkerIds.every((id) => watchedMarkersEqual(leftMarkers[id]!, rightMarkers[id]!));
};

const watchedOf = (data: UserData): Record<string, WatchedTitle> =>
  (data.watchedTitles ?? {}) as Record<string, WatchedTitle>;

/** Races one promise against a deadline. `undefined` means there is no deadline. */
async function withDeadline<T>(work: Promise<T>, ms?: number): Promise<T | typeof LOOKUP_TIMEOUT> {
  if (ms === undefined || ms <= 0) return work;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<typeof LOOKUP_TIMEOUT>((resolve) => { timer = setTimeout(() => resolve(LOOKUP_TIMEOUT), ms); })]);
  } finally { if (timer) clearTimeout(timer); }
}

const artworkText = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

async function mapBounded<T, R>(items: T[], limit: number, work: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await work(items[index] as T, index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** A wide gallery entry, excluding the pictures a provider commonly labels as posters or logos. */
const galleryWide = (value: unknown, screenshots: boolean): string | undefined => {
  if (typeof value === "string") return artworkText(value);
  if (!value || typeof value !== "object") return undefined;
  const item = value as Record<string, unknown>;
  const kind = artworkText(item.kind)?.toLocaleLowerCase();
  const type = artworkText(item.type)?.toLocaleLowerCase();
  const shape = artworkText(item.shape)?.toLocaleLowerCase();
  if (kind === "logo" || type === "logo" || kind === "poster" || type === "poster" || shape === "poster") return undefined;
  if (shape !== undefined && shape !== "wide") return undefined;
  const url = artworkText(item.url) ?? artworkText(item.src) ?? artworkText(item.thumbnail);
  if (!url) return undefined;
  if (shape === "wide" || kind === "background" || kind === "still" || screenshots) return url;
  return kind === undefined && type === undefined ? url : undefined;
};

/** The actual title-wide picture metadata offers: a distinct background first, then a usable
 * gallery still. A duplicated poster is a portrait fallback, not a backdrop. */
const metadataArtwork = (meta: MetaItem | null): TitleArtwork => {
  const poster = artworkText(meta?.poster);
  const logo = artworkText(meta?.logo);
  const sameAsPoster = (value: string | undefined) => value !== undefined && poster !== undefined && value === poster;
  const knownPortraitOrLogo = (value: string | undefined) =>
    sameAsPoster(value) || (value !== undefined && logo !== undefined && value === logo);
  let wide = artworkText(meta?.background);
  if (knownPortraitOrLogo(wide)) wide = undefined;
  if (!wide) {
    for (const [key, screenshots] of [["images", false], ["screenshots", true]] as const) {
      const gallery = meta?.[key];
      if (!Array.isArray(gallery)) continue;
      wide = gallery
        .map((entry) => galleryWide(entry, screenshots))
        .find((url) => url !== undefined && !knownPortraitOrLogo(url));
      if (wide) break;
    }
  }
  return {
    ...(poster ? { poster: images.proxied(poster) } : {}),
    ...(wide ? { wide: images.proxied(wide) } : {}),
  };
};

export function registerPersonalRoutes(app: express.Application, deps: PersonalDeps): PersonalApi {
  const { store, currentUser, attachBrowseMeta, cachedMeta, nestedHidden, dataOf, describeLibraryPath, libraryKey, libraryOfKey, libraryUnits, locateFileArtwork, locateFolderArtworkPair, markersOf, metaStore, posterOf, prefsOf, progressOf, scheduleFileArtwork, scheduleFolderArtwork, setLibraryFavorite, titleArtworkUrls, thumbUrl, updateData, updateDataLater, updateDataUnlessUnchanged, watchlistOf, titleStatusOf, wirePath, remotePersonal, authorityOf, watchHistoryEnabled, titleIdentity, linkedTrackers, trackerQueued, trackerScrobble, partyRecorder } = deps;
  /** The ids a catalogue title's watched rows live under: the canonical id first, then its aliases. */
  const catalogueTitleIds = (type: "movie" | "series", requested: string): string[] => {
    const identity = titleIdentity(type, requested);
    return [identity.canonical, ...identity.aliases];
  };
  /** The rows a requested title's marks read and write, and the id a new series pointer is kept
   *  under. A library detail names its title by path (`local:<wire path>`): a path bound to a
   *  catalogue title of the requested type stands for that title, and its pointer stays under the
   *  binding's own id, which is where a play of the file keeps it; an unbound series stands for the
   *  series unit a play records under. An unbound film, or a path bound to a title of the other
   *  type, has no history here. */
  const watchedTitleIds = async (
    type: "movie" | "series",
    requested: string,
    req: express.Request,
  ): Promise<{ ids: string[]; pointer: string } | undefined> => {
    if (requested.startsWith("local:")) {
      const key = libraryKey(requested.slice("local:".length));
      if (!pathVisible(key, viewerOf(currentUser(req)), store.libraries())) {
        throw new AppError("Invalid path.", "err.invalidPath", 400);
      }
      const units = await libraryUnits();
      const unit = unitFor(key, units);
      // The same fallback a play takes: a file no unit covers still answers by its own binding.
      const known = knownEntryForUnit(unit ?? key, metaStore.qualifiedMeta(), key)?.record;
      if (known?.id) {
        if (known.type !== type) return undefined;
        return { ids: catalogueTitleIds(type, known.id), pointer: known.id };
      }
      if (type === "movie") return undefined;
      const local = isVideo(posixBase(key))
        ? localSeriesId(key, units)
        : unit?.kind === "series" ? localSeriesId(unit.key, units) : `local:${key}`;
      return { ids: [local], pointer: local };
    }
    return { ids: catalogueTitleIds(type, requested), pointer: requested };
  };
  const watchedTitleAnswer = (data: UserData, type: "movie" | "series", requested: string, ids: readonly string[]) => {
    if (type === "movie") {
      return { enabled: true, type, id: requested, ...filmWatchState(data, ids) };
    }
    const watched = seriesWatchState(data, ids);
    const markers = markersOf(data);
    const pointerId = ids.find((id) => Object.prototype.hasOwnProperty.call(markers, id));
    const marker = pointerId ? markers[pointerId] : undefined;
    return {
      enabled: true,
      type,
      id: requested,
      ...(watched.floor ? { floor: watched.floor } : {}),
      ...(marker ? { pointer: { season: marker.season, episode: marker.episode } } : {}),
      episodes: watched.episodes,
    };
  };
  const statusOfData = (
    data: UserData,
    type: "movie" | "series",
    ids: readonly string[],
    memo?: TitleStatusMemo,
  ) => {
    const requested = ids[0];
    const allIds = requested
      ? [...new Set([...ids, ...catalogueTitleIds(type, requested)])]
      : [...new Set(ids)];
    if (memo && memo.data !== data) {
      memo.data = data;
      delete memo.activity;
      delete memo.films;
      delete memo.remote;
    }
    const units = memo?.units;
    const activity = memo?.activity ?? activityIndexOf(data, progressOf(data),
      units ? (file) => localSeriesId(libraryKey(file), units) : undefined);
    const films = memo?.films ?? watchedFilmIds(data);
    const remote = memo?.remote ?? (memo ? remoteWatchedTitles(data) : undefined);
    if (memo) {
      memo.activity = activity;
      memo.films = films;
      memo.remote = remote;
    }
    const progressTimes = allIds.flatMap((id) => type === "series"
      ? activity.seriesProgress.get(id) ?? []
      : activity.filmProgress.get(titleStatusKey("movie", id)) ?? []);
    const markerTimes = type === "series"
      ? allIds.flatMap((id) => {
        const marker = markersOf(data)[id];
        return marker ? [marker.updatedAt] : [];
      })
      : [];
    const watchState = type === "movie" ? filmWatchState(data, allIds, remote) : undefined;
    const historyOn = watchHistoryEnabled();
    const watchedTimes = type === "movie"
      ? allIds.flatMap((id) => {
        const finishedAt = watchedOf(data)[titleStatusKey("movie", id)]?.finishedAt;
        return [
          ...(typeof finishedAt === "string" ? [finishedAt] : []),
          ...(historyOn && watchState?.lastPlayed ? [watchState.lastPlayed] : []),
        ];
      })
      : allIds.flatMap((id) => activity.episodePlays.get(id) ?? []);
    const lastActivity = [...progressTimes, ...markerTimes, ...watchedTimes].reduce<string | undefined>((newest, value) =>
      newest === undefined || Date.parse(value) > Date.parse(newest) ? value : newest, undefined);
    const filmWatched = type === "movie"
      && (Boolean(watchState?.watched)
        || (watchState?.source === undefined && allIds.some((id) => films.has(id))));
    const watchlist = watchlistOf(data);
    const starred = allIds.some((id) => Object.prototype.hasOwnProperty.call(watchlist, titleStatusKey(type, id)));
    return effectiveTitleStatus({
      stored: storedStatusOf(titleStatusOf(data), type, allIds),
      ...(lastActivity === undefined ? {} : { lastActivity }),
      filmWatched,
      started: progressTimes.length > 0 || markerTimes.length > 0 || watchedTimes.length > 0,
      starred,
    });
  };
  /** An unbound library title's status follows the plays of its files, which needs the
   *  library's titles; a catalogue title's does not. */
  const localStatusMemo = async (ids: readonly string[]): Promise<TitleStatusMemo | undefined> =>
    ids[0]?.startsWith("local:") ? { units: await libraryUnits() } : undefined;
  const titleStatusOfIds = (
    req: express.Request,
    type: "movie" | "series",
    ids: readonly string[],
    memo?: TitleStatusMemo,
  ): TitleStatusAnswer => ({ enabled: true, ...statusOfData(dataOf(req), type, ids, memo) });
  const titleArtworks = new WeakMap<express.Request, {
    titles: Set<string>;
    metadata: Map<string, Promise<TitleArtwork>>;
    paths: Map<string, Promise<TitleArtwork>>;
  }>();

  /** One title's pictures per request. A bound folder supplies each slot it can; metadata and
   * its stored gallery fill the rest without one slot withholding the other. */
  const titleArtwork = async (req: express.Request, identity: ResumeIdentity, options: TitleArtworkOptions = {}): Promise<TitleArtwork> => {
    const startedAt = Date.now();
    let state = titleArtworks.get(req);
    if (!state) {
      state = { titles: new Set(), metadata: new Map(), paths: new Map() };
      titleArtworks.set(req, state);
    }
    const identityKey = `${identity.type}:${identity.id}`;
    if (!state.titles.has(identityKey)) {
      if (state.titles.size >= TITLE_ARTWORK_LOOKUP_LIMIT) return {};
      state.titles.add(identityKey);
    }
    const boundKey = options.boundKey;
    const local: Promise<TitleArtwork | undefined> = (() => {
      if (!boundKey) return Promise.resolve<TitleArtwork | undefined>(undefined);
      const known = state.paths.get(boundKey);
      if (known) return known;
      const work = titleArtworkUrls(boundKey).catch((): TitleArtwork => ({}));
      state.paths.set(boundKey, work);
      return work;
    })();
    const own = await local;
    if (own?.poster && own.wide) return own;
    const remainingMs = options.deadlineMs === undefined
      ? Math.max(0, HOME_LOOKUP_DEADLINE_MS - (Date.now() - startedAt))
      : Math.max(0, options.deadlineMs - (Date.now() - startedAt));
    let metadata: Promise<TitleArtwork> | undefined;
    if (remainingMs > 0) {
      metadata = state.metadata.get(identityKey);
      if (!metadata) {
        const viewer = viewerOf(currentUser(req));
        // Not aborted at the deadline: Home stops waiting, the lookup finishes and lands in the
        // metadata cache, and the next Home has the pictures at once instead of waiting again.
        metadata = withDeadline(
          cachedMeta(identity.type, identity.id, prefsOf(req).uiLanguage, viewer, { artwork: true }).catch(() => null),
          remainingMs,
        ).then((answer) => answer === LOOKUP_TIMEOUT ? {} : metadataArtwork(answer)).catch((): TitleArtwork => ({}));
        state.metadata.set(identityKey, metadata);
      }
    }
    const fromMetadata: TitleArtwork = metadata ? await metadata : {};
    return {
      ...((own?.poster ?? fromMetadata.poster) ? { poster: own?.poster ?? fromMetadata.poster } : {}),
      ...((own?.wide ?? fromMetadata.wide) ? { wide: own?.wide ?? fromMetadata.wide } : {}),
    };
  };

  /** Whether the caller may see the library a stored path names. A path that names no
   *  library -- an unqualified row from before, or one whose library is gone -- is kept:
   *  the row is the caller's, and what they can no longer open drops out further down. */
  /** A key with no library id at all is the single-library pass-through and is left alone.
   *  A key that names a library which is no longer configured is a miss: treating it as
   *  visible sends it on to be described, and the describing falls back to whichever library
   *  is left -- so the row comes back showing a file from a library this account may never
   *  have been granted. */
  const pathVisible = (key: string, viewer: Viewer, libraries: LibraryRecord[]) => {
    if (!libraryPathVisible(key, viewer, libraries)) return false;
    const parsed = parseLibraryPath(key);
    if (!parsed) return libraries.length !== 1 || !nestedHidden(libraries[0]!, key, viewer);
    const library = libraryFor(libraries, parsed.libraryId);
    return Boolean(library && !nestedHidden(library, parsed.relative, viewer));
  };

  // Starred catalogue titles. The key is type and id, because no file has to exist for them.
  app.get("/api/watchlist", (req, res) => {
    const all = watchlistOf(dataOf(req));
    res.json(Object.entries(all)
      .map(([key, value]) => ({ key, ...value, poster: images.proxied(value.poster) }))
      .sort((a, b) => b.addedAt.localeCompare(a.addedAt)));
  });
  const starRevision = (req: express.Request, data: UserData) =>
    membershipVersion(currentUser(req)?.id ?? "", "catalog", Object.entries(watchlistOf(data)).sort(([a], [b]) => a.localeCompare(b)));

  app.post("/api/watchlist/offline", asyncRoute(async (req, res) => {
    const { revision, edits } = membershipEdits(req.body);
    let applied = false;
    await updateData(req, (data) => {
      if (starRevision(req, data) !== revision) return;
      const all = { ...watchlistOf(data) };
      for (const { type, id, name, wanted } of edits) {
        if (id.length > WATCHLIST_ID_MAX) return;
        const key = type + ":" + id;
        if (!wanted) delete all[key];
        else if (!Object.hasOwn(all, key)) all[key] = { type, id, name: name.slice(0, WATCHLIST_NAME_MAX), addedAt: new Date().toISOString() };
      }
      if (Object.keys(all).length > WATCHLIST_LIMIT) return;
      data.watchlist = all;
      applied = true;
    });
    res.json({ applied });
  }));

  app.post("/api/watchlist", asyncRoute(async (req, res) => {
    const type = String(req.body.type ?? "movie");
    const id = String(req.body.id ?? "").trim();
    if (!id) throw new AppError("Missing title id.", "err.missingTitleId");
    if (type.length > WATCHLIST_TYPE_MAX || id.length > WATCHLIST_ID_MAX) {
      throw new AppError("The request was invalid.", "err.invalidRequest", 400);
    }
    const key = `${type}:${id}`;
    const wanted = Boolean(req.body.favorite);
    const name = String(req.body.name ?? id).slice(0, WATCHLIST_NAME_MAX);
    const addonKey = typeof req.body.addonKey === "string" ? req.body.addonKey.trim() : "";
    // One title wears one star: clearing the catalogue's own clears the library paths that stand
    // for it too, or the star would come straight back from the other side.
    const records = wanted ? {} : metaStore.qualifiedMeta();
    const units = wanted ? [] : await libraryUnits();
    const starredPaths: ReadonlySet<string> = new Set(wanted ? [] : (dataOf(req).favorites ?? [])
      .filter((path) => { const title = titleOfPath(path, records, units); return Boolean(title && `${title.type}:${title.id}` === key); }));
    await updateData(req, (data) => {
      const all = { ...watchlistOf(data) };
      const existing = Object.prototype.hasOwnProperty.call(all, key);
      if (wanted && !existing && Object.keys(all).length >= WATCHLIST_LIMIT) throw savedTitlesLimit(WATCHLIST_LIMIT);
      if (wanted) all[key] = { type, id, name, poster: posterOf(req.body.poster), addedAt: new Date().toISOString(), ...(addonKey ? { addonKey } : {}) };
      else delete all[key];
      data.watchlist = all;
      if (starredPaths.size) data.favorites = data.favorites.filter((path) => !starredPaths.has(path));
      // The title's star is one: clearing it clears the media-server records that stand for it.
      if (!wanted) remotePersonal.clearTitleFavorites(data, key, currentUser(req)?.id);
    });
    res.json({ key, favorite: wanted });
  }));

  // Browsing chrome: the sort, the filter and the layout each account left the library and the
  // download queue in. Personal, like the watchlist, and never part of the settings backup.
  app.get("/api/views", (req, res) => {
    res.json(parseViews(dataOf(req).views));
  });
  app.patch("/api/views", asyncRoute(async (req, res) => {
    // Patched inside the mutator, against the views as they are when this write's turn comes:
    // two quick changes (a sort, then a filter) both land instead of the second undoing the first.
    let next = parseViews(undefined);
    const unchanged = (before: UserData, after: UserData) =>
      JSON.stringify(parseViews(before.views)) === JSON.stringify(parseViews(after.views));
    await updateDataUnlessUnchanged(req, (data) => {
      next = applyPatch(parseViews(data.views), req.body);
      data.views = next;
    }, unchanged);
    res.json(next);
  }));

  // Catalog search history and preferences, one account's own. Outside UserPrefs on purpose,
  // so the settings backup never carries them. Reads and writes happen inside the single
  // `updateData` mutator, so two requests cannot lose each other's append.
  app.get("/api/search/state", (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json(publicSearchState(parseSearchState(dataOf(req).search)));
  });
  app.patch("/api/search/preferences", asyncRoute(async (req, res) => {
    const patch = parseSearchPreferencesPatch(req.body);
    const now = Date.now();
    let written = defaultSearchState();
    await updateData(req, (data) => {
      const merged: SearchState = { ...parseSearchState(data.search, now), ...patch };
      if (!merged.saveHistory) merged.recent = [];
      data.search = merged;
      written = merged;
    });
    res.set("Cache-Control", "no-store").json(publicSearchState(written));
  }));
  app.post("/api/search/history", asyncRoute(async (req, res) => {
    const query = parseRecordBody(req.body);
    const now = Date.now();
    await updateData(req, (data) => {
      const current = parseSearchState(data.search, now);
      if (!current.saveHistory) return;
      data.search = withRecorded(current, query, now);
    });
    res.set("Cache-Control", "no-store").status(204).end();
  }));
  app.post("/api/search/history/forget", asyncRoute(async (req, res) => {
    const query = parseRecordBody(req.body);
    const now = Date.now();
    let written = defaultSearchState();
    await updateData(req, (data) => {
      const current = parseSearchState(data.search, now);
      const next = withoutQuery(current, query);
      data.search = next;
      written = next;
    });
    res.set("Cache-Control", "no-store").json(publicSearchState(written));
  }));
  app.delete("/api/search/history", asyncRoute(async (req, res) => {
    const now = Date.now();
    let written = defaultSearchState();
    await updateData(req, (data) => {
      const next: SearchState = { ...parseSearchState(data.search, now), recent: [] };
      data.search = next;
      written = next;
    });
    res.set("Cache-Control", "no-store").json(publicSearchState(written));
  }));

  // Resume list: the position is reported as it goes, and a finished title forgets itself.
  /** The client speaks relative paths; a stored progress entry is keyed by the qualified
   *  one. A catalogue title key is not a path and travels untouched. */
  const storedProgressKey = (key: string) => key.startsWith("file:") ? `file:${libraryKey(key.slice(5))}` : key;
  const wireProgressKey = (key: string) => key.startsWith("file:") ? `file:${wirePath(key.slice(5))}` : key;
  // The reserved prefix of the per-account remote map. The generic progress map never holds
  // one, so a forged key is refused at the door and a read of one never returns a row.
  const isRemoteProgressKey = (key: string) => key.startsWith("remote:");
  /** The handle a source is stored by: the one shape `stableSourceKey` mints, and nothing else. */
  const STABLE_SOURCE_KEY = /^[mtfauo]:[0-9a-f]{24}$/;
  /** The stored key a client key stands for: a bound file's `file:` key becomes its title key. */
  type ResolvedProgressKey = {
    key: string;
    file?: string;
    title?: ReturnType<typeof titleProgressKey>;
    listed?: { season?: number | null; episode?: number | null };
  };
  const resolveProgressKey = async (
    stored: string,
    req: express.Request,
    described?: BrowseItem,
  ): Promise<ResolvedProgressKey> => {
    if (!stored.startsWith("file:")) return { key: stored };
    const file = stored.slice(5);
    if (!pathVisible(file, viewerOf(currentUser(req)), store.libraries())) return { key: stored, file };
    return resolveFileKey(file, described);
  };
  const resolveFileKey = async (file: string, described?: BrowseItem): Promise<ResolvedProgressKey> => {
    const stored = `file:${file}`;
    // A key naming a library that is gone cannot be described; it stays its own file key, so the
    // row stored under it is still read, and removed, as it was before this change.
    const item = described ?? await describeLibraryPath(file, { stale: true }).catch(() => undefined);
    const listed = item?.kind === "file" ? { season: item.season, episode: item.episode } : undefined;
    const title = titleProgressKey(file, metaStore.qualifiedMeta(), await libraryUnits(), listed);
    return title ? { key: title.key, file, title, listed } : { key: stored, file, listed };
  };
  const unboundEpisode = (resolved: ResolvedProgressKey): resolved is ResolvedProgressKey & {
    file: string;
    listed: { season: number; episode: number };
  } =>
    Boolean(resolved.file && !resolved.title && typeof resolved.listed?.season === "number" && typeof resolved.listed.episode === "number");
  /** Whether the caller may still see the remote library the version that wrote a row belongs to. */
  const remoteWriterVisible = (writer: RemoteProgressWriter, req: express.Request): boolean => {
    const user = currentUser(req);
    if (!user) return false;
    const library = store.remoteLibraries().find((candidate) => candidate.id === writer.libraryId);
    return Boolean(library) && remoteLibraryVisibleTo(store.mediaConnections(), library!, user);
  };
  /** The title keys among the stored keys a write touches: forgetting one also forgets the
   *  media-server version's own position of that title. A `file:` key already resolved to its
   *  title key by then. */
  const forgottenTitles = (keys: Iterable<string>): Set<string> =>
    new Set([...keys].filter((key) => key.startsWith("movie:") || key.startsWith("series:")));
  /** Every legacy `file:` key in `all` whose file resolves to `titleKey`. The stored progress
   *  map is bounded at 60 rows, so the scan behind it is bounded too. */
  const legacyKeysFor = (all: Record<string, StoredProgress>, titleKey: string, records: Record<string, LibraryMetaRecord>, units: TitleUnit[]): string[] =>
    Object.keys(all).filter((key) => key.startsWith("file:") && titleProgressKey(key.slice(5), records, units)?.key === titleKey);
  /** Every stored key that stands for one resolved key: the key itself, the file the caller
   *  read it through, and the legacy `file:` rows whose file resolves to it. The rows naming the
   *  file are what a move that renumbers it needs: its title row keeps the key it was written
   *  with, and only its `path` follows the file. */
  const standingKeys = (
    resolved: { key: string; file?: string },
    all: Record<string, StoredProgress>,
    records: Record<string, LibraryMetaRecord>,
    units: TitleUnit[],
  ): string[] => [
    ...new Set([
      resolved.key,
      ...(resolved.file ? fileProgressKeys(all, resolved.file) : []),
      ...(resolved.key.startsWith("file:") ? [] : legacyKeysFor(all, resolved.key, records, units)),
    ]),
  ];
  /** The `series` field of a report: the body names the series, and whatever it leaves
   *  out the episode key fills in. An id that is not a non-empty string means no series. */
  const reportedSeries = (key: string, title: string, body: unknown): ProgressSeries | undefined => {
    const field = body && typeof body === "object" ? body as { id?: unknown; name?: unknown; season?: unknown; episode?: unknown } : {};
    const id = typeof field.id === "string" ? field.id.trim() : "";
    if (!id) return undefined;
    const derived = seriesOf(key, { title });
    const name = typeof field.name === "string" ? field.name.trim() : "";
    const season = Number(field.season), episode = Number(field.episode);
    return {
      id,
      name: name || derived?.name || title,
      season: Number.isFinite(season) ? season : derived?.season ?? 0,
      episode: Number.isFinite(episode) ? episode : derived?.episode ?? 0,
    };
  };
  /** The media-server version a report was played from, when it names a usable one: three
   *  non-empty ids, each short enough to be a stored value rather than a payload. */
  const reportedRemote = (body: unknown): RemoteProgressWriter | undefined => {
    const field = body && typeof body === "object" ? body as { libraryId?: unknown; itemId?: unknown; mediaSourceId?: unknown } : {};
    const id = (raw: unknown) => {
      const value = typeof raw === "string" ? raw.trim() : "";
      return value && value.length <= 256 ? value : undefined;
    };
    const libraryId = id(field.libraryId), itemId = id(field.itemId), mediaSourceId = id(field.mediaSourceId);
    return libraryId && itemId && mediaSourceId ? { libraryId, itemId, mediaSourceId } : undefined;
  };
  /** One row of Continue watching, either a stored position or the next episode a finished
   *  one left behind. */
  type ProgressRow = StoredProgress & { key: string; pending?: true };
  /** The body of `GET /api/progress`, shared with Home so both read the same markers and
   *  apply the same permission rules. The options are Home's work bounds. */
  /** A child without catalogue browsing reaches no addon, so the rows an addon would have to
   *  answer for -- kept from before the account became a child -- are left out of its lists.
   *  A row a library file wrote carries that file's path and stays. */
  const addonsClosed = (req: express.Request): boolean => {
    const account = currentUser(req);
    return Boolean(account?.child && !account.catalogue);
  };

  /** Whether a stored row still plays its own file. A later play from another source keeps the
   *  path but names that source, and the row is then answered as a catalogue row. */
  const playsOwnFile = (value: { path?: string; stableKey?: string }): boolean =>
    Boolean(value.path) && !(value.stableKey && value.stableKey !== stableKeyOfFile(value.path!));

  const progressRows = async (req: express.Request, options: ProgressRowOptions = {}): Promise<ProgressPage> => {
    const data = dataOf(req);
    const all = progressOf(data);
    const viewer = viewerOf(currentUser(req));
    const libraries = store.libraries();
    // One row per series, whichever episode was watched last. The cut to 40 titles happens
    // after the markers have had their say, so a show does not spend the row on every episode.
    // A row whose file is in a library the caller has lost drops out here, the way it does
    // from the resume list: it is the same row, read through a different door.
    const grouped = groupSeriesProgress(Object.entries(all)
      .filter(([, value]) => !value.path || pathVisible(value.path, viewer, libraries))
      .filter(([key]) => !isRemoteProgressKey(key))
      .map(([key, value]) => ({ ...value, key })));
    const allowed = new Set(allowedAddons(store.addons(), viewer).map((addon) => addon.key));
    const shown = grouped.flatMap((row) => (row.series ? [row.series.id] : []));
    // A stored catalogue row from an addon the caller may not use is dropped; the marker of
    // the same show stays suppressed, so a dropped row does not reappear as its next episode.
    const closed = addonsClosed(req);
    const rows = (options.addonFilter ? grouped.filter((row) => !row.addonKey || allowed.has(row.addonKey)) : grouped)
      .filter((row) => !closed || playsOwnFile(row));
    const ends = new Map<string, boolean>();
    const language = prefsOf(req).uiLanguage;
    // A marker remembers which addon the show came from. One the caller may no longer use
    // has no row here: showing it would offer a next episode from a source this account is
    // not allowed to ask, and finding that out by asking is itself the leak.
    const owing = markersOwingRow(markersOf(data), shown)
      .filter(([id]) => !id.startsWith("local:"))
      .filter(([, marker]) => !marker.addonKey || allowed.has(marker.addonKey))
      // The next episode of a show is read from an addon.
      .filter(() => !closed);
    const owed = options.markerLimit === undefined
      ? owing
      : markersToAsk(owing, options.markerLimit, Date.now());
    let partial = false;
    const pending = await Promise.all(owed.map(async ([id, marker]): Promise<ProgressRow | undefined> => {
      // The six-hour cache answers most of these. An addon that stays quiet answers null,
      // which leaves the marker alone: one unreachable show must fail by itself.
      //
      // The viewer goes with it: without one the lookup merges every addon on the instance,
      // so a request for the next episode reaches addons this account was never given.
      const meta = await withDeadline(cachedMeta("series", id, language, viewer), options.deadlineMs);
      if (meta === LOOKUP_TIMEOUT) { partial = true; return undefined; }
      if (!meta) return undefined;
      const next = nextEpisodeOf(meta.videos, marker);
      if (Boolean(marker.ended) === Boolean(next) && (next || listsEpisode(meta.videos, marker))) ends.set(id, !next);
      if (!next) return undefined;
      return {
        key: `series:${id}:${next.season}:${next.episode}`,
        position: 0, duration: 0,
        title: next.name ? `${marker.name} · ${next.name}` : marker.name,
        poster: marker.poster, addonKey: marker.addonKey,
        series: { id, name: marker.name, season: next.season, episode: next.episode },
        pending: true,
        updatedAt: marker.updatedAt,
      };
    }));
    // A show that ran out of episodes has no row, but its marker stays: it says how far the show was
    // watched to whoever keeps episodes ahead, and brings the row back with the next season.
    if (ends.size) await updateData(req, (fresh) => {
      const markers = { ...markersOf(fresh) };
      for (const [id, ended] of ends) {
        const marker = markers[id];
        if (marker) markers[id] = { ...movedBack(marker, marker.season, marker.episode), ...(ended ? { ended: true as const } : {}) };
      }
      fresh.watchedSeries = markers;
    });
    const items = [...rows, ...pending.filter((row) => row !== undefined)]
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, options.limit ?? 40)
      .map((value) => {
        // The media-server version that wrote a row is named only while its library is the caller's.
        const remote = value.remote && remoteWriterVisible(value.remote, req) ? value.remote : undefined;
        // A row a media-server version wrote without a poster takes that item's own picture.
        const poster = images.proxied(value.poster) ?? (remote ? remoteArtworkPath(remote.libraryId, remote.itemId, "Primary") : undefined);
        // A row stored before every write named its source can claim a file it was not last
        // played from: the source key wins, and the stale file is not offered as the way back.
        const path = playsOwnFile(value) ? wirePath(value.path!) : undefined;
        return { ...value, key: wireProgressKey(value.key), path, poster, remote };
      });
    return { items, partial };
  };
  app.get("/api/progress", asyncRoute(async (req, res) => {
    res.json((await progressRows(req)).items);
  }));
  const progressByKey = async (req: express.Request, raw: string) => {
    if (isRemoteProgressKey(raw)) return null;
    const all = progressOf(dataOf(req));
    const resolved = await resolveProgressKey(storedProgressKey(raw), req);
    const units = await libraryUnits();
    // Every row that stands for the same title is a candidate: the title's own, the legacy
    // `file:` rows resolving to it, and the file this key names. The newest of them answers.
    const rows = standingKeys(resolved, all, metaStore.qualifiedMeta(), units)
      .filter((key) => all[key] !== undefined)
      .map((key): [string, StoredProgress] => [key, all[key]!]);
    const found = newestProgress(rows, resolved.key)?.[1];
    const visible = !found?.path || pathVisible(found.path, viewerOf(currentUser(req)), store.libraries());
    const stalePath = Boolean(found?.path && found.stableKey && found.stableKey !== stableKeyOfFile(found.path));
    const localFile = unboundEpisode(resolved) ? resolved.file : undefined;
    const localMarker = localFile
      ? markersOf(dataOf(req))[localSeriesId(localFile, units)]
      : undefined;
    const covered = localFile !== undefined && localMarker &&
      pathVisible(localFile, viewerOf(currentUser(req)), store.libraries()) &&
      markerCovers(localMarker, resolved.listed!)
      ? {
        position: 1,
        duration: 1,
        title: localMarker.name,
        path: wirePath(localFile),
        updatedAt: localMarker.updatedAt,
      }
      : undefined;
    if (found && visible) {
      const answer = { ...found, poster: images.proxied(found.poster), ...(stalePath ? { path: undefined } : {}) };
      return answer.remote && !remoteWriterVisible(answer.remote, req) ? { ...answer, remote: undefined } : answer;
    }
    return covered ?? null;
  };
  app.get("/api/progress/:key", asyncRoute(async (req, res) => {
    res.json(await progressByKey(req, String(req.params.key)));
  }));
  app.post("/api/progress/batch", asyncRoute(async (req, res) => {
    const keys = (req.body as { keys?: unknown } | undefined)?.keys;
    if (!Array.isArray(keys) || keys.length > PROGRESS_BATCH_LIMIT
      || keys.some((key) => typeof key !== "string" || !key || key.length > PROGRESS_KEY_MAX)) {
      throw new AppError("The request is invalid.", "err.invalidRequest", 400);
    }
    const unique = [...new Set(keys)];
    const remote: unknown = req.body?.remote;
    if (remote !== undefined && (!Array.isArray(remote) || remote.length > PROGRESS_BATCH_LIMIT)) {
      throw new AppError("The request is invalid.", "err.invalidRequest", 400);
    }
    res.json({
      ...(Array.isArray(remote) ? { remote: remotePersonal.offlinePlaces(authorityOf(req), remote) } : {}),
      items: await mapBounded(unique, 4, async (key) => ({ key, progress: await progressByKey(req, key) })),
    });
  }));
  const readWatched = async (req: express.Request, type: "movie" | "series", id: string) => {
    if (!watchHistoryEnabled()) return { enabled: false };
    const resolved = await watchedTitleIds(type, id, req);
    return resolved ? watchedTitleAnswer(dataOf(req), type, id, resolved.ids) : { enabled: false };
  };
  app.get("/api/watched/title/:type/:id", asyncRoute(async (req, res) => {
    res.set("Cache-Control", "no-store");
    if (!watchHistoryEnabled()) return void res.json({ enabled: false });
    const type = String(req.params.type);
    if (type !== "movie" && type !== "series") {
      throw new AppError("The request is invalid.", "err.invalidRequest", 400);
    }
    res.json(await readWatched(req, type, String(req.params.id)));
  }));
  app.post("/api/watched/batch", asyncRoute(async (req, res) => {
    res.set("Cache-Control", "no-store");
    const titles: unknown = req.body?.titles;
    if (!Array.isArray(titles) || !titles.length || titles.length > PROGRESS_BATCH_LIMIT) {
      throw new AppError("The request is invalid.", "err.invalidRequest", 400);
    }
    const unique = new Map<string, { type: "movie" | "series"; id: string }>();
    for (const title of titles) {
      const { type, id } = title ?? {};
      if ((type !== "movie" && type !== "series") || typeof id !== "string" || !id.trim() || id.length > PROGRESS_KEY_MAX) {
        throw new AppError("The request is invalid.", "err.invalidRequest", 400);
      }
      unique.set(type + ":" + id, { type, id });
    }
    const items = await mapBounded([...unique.values()], 4, async ({ type, id }) => {
      try {
        return { type, id, state: await readWatched(req, type, id) };
      } catch (error) {
        if (error instanceof AppError && error.messageKey === "err.invalidPath") return { type, id, state: null };
        throw error;
      }
    });
    res.json({ items });
  }));
  app.get("/api/title-status/:type/:id", asyncRoute(async (req, res) => {
    res.set("Cache-Control", "no-store");
    const type = String(req.params.type);
    if (type !== "movie" && type !== "series") {
      throw new AppError("The request is invalid.", "err.invalidRequest", 400);
    }
    const resolved = await watchedTitleIds(type, String(req.params.id), req);
    if (!resolved) return void res.json({ enabled: false, status: null, explicit: false });
    res.json(titleStatusOfIds(req, type, resolved.ids, await localStatusMemo(resolved.ids)));
  }));
  app.put("/api/title-status/:type/:id", asyncRoute(async (req, res) => {
    res.set("Cache-Control", "no-store");
    const invalid = (): never => {
      throw new AppError("The request is invalid.", "err.invalidRequest", 400);
    };
    const type = String(req.params.type);
    if (type !== "movie" && type !== "series") return invalid();
    const body: unknown = req.body;
    if (!body || typeof body !== "object" || Array.isArray(body)) return invalid();
    const value = body as Record<string, unknown>;
    const status = value.status;
    if (status !== null && !isTitleStatus(status)) return invalid();
    if (value.name !== undefined && typeof value.name !== "string") return invalid();
    const resolved = await watchedTitleIds(type as "movie" | "series", String(req.params.id), req);
    if (!resolved) return invalid();
    const titleType = type as "movie" | "series";
    const name = typeof value.name === "string" ? value.name.trim().slice(0, 200) : "";
    const units = (await localStatusMemo(resolved.ids))?.units;
    // The same mark again is no write while it still holds. Once a play has made it older than
    // the title's activity it no longer does, and marking it again has to restamp it.
    await updateDataUnlessUnchanged(req, (data) => {
      const all = { ...titleStatusOf(data) };
      const current = statusOfData(data, titleType, resolved.ids, units ? { units } : undefined);
      if (status !== null && current.explicit && current.status === status) return;
      const related = Object.entries(all)
        .filter(([key, entry]) => key.startsWith(`${titleType}:`)
          && (resolved.ids.some((id) => key === titleStatusKey(titleType, id))
            || entry.ids.some((id) => resolved.ids.includes(id))))
        .map(([key]) => key);
      if (status !== null && related.length === 0 && Object.keys(all).length >= TITLE_STATUS_LIMIT) throw savedTitlesLimit(TITLE_STATUS_LIMIT);
      for (const key of related) delete all[key];
      if (status !== null) {
        all[titleStatusKey(titleType, resolved.ids[0]!)] = {
          status,
          updatedAt: new Date().toISOString(),
          ids: resolved.ids,
          ...(name ? { name } : {}),
        };
      }
      data.titleStatus = all;
    }, (before, after) => isDeepStrictEqual(before.titleStatus ?? {}, after.titleStatus ?? {}));
    res.json({ enabled: true, ...statusOfData(dataOf(req), titleType, resolved.ids, units ? { units } : undefined) });
  }));
  app.get("/api/title-rating/:type/:id", asyncRoute(async (req, res) => {
    res.set("Cache-Control", "no-store");
    const type = String(req.params.type);
    if (type !== "movie" && type !== "series") throw new AppError("The request is invalid.", "err.invalidRequest", 400);
    const resolved = await watchedTitleIds(type, String(req.params.id), req);
    const data = dataOf(req);
    res.json(resolved ? { enabled: true, rating: ratingOf(data.ratings, type, remotePersonal.ratedIds(data, type, resolved.ids)) ?? null } : { enabled: false, rating: null });
  }));
  app.put("/api/title-rating/:type/:id", asyncRoute(async (req, res) => {
    res.set("Cache-Control", "no-store");
    const type = String(req.params.type);
    const rating = (req.body as { rating?: unknown } | undefined)?.rating;
    const resolved = (type === "movie" || type === "series") && (rating === null || isTitleRating(rating))
      ? await watchedTitleIds(type, String(req.params.id), req) : undefined;
    if (!resolved) throw new AppError("The request is invalid.", "err.invalidRequest", 400);
    const kind = type as "movie" | "series";
    const wanted = rating as number | null;
    const userId = currentUser(req)?.id;
    await updateDataUnlessUnchanged(req, (data) => {
      const ids = remotePersonal.ratedIds(data, kind, resolved.ids);
      if ((ratingOf(data.ratings, kind, ids) ?? null) === wanted) return;
      const next = withRating(data.ratings, kind, ids, wanted);
      if (!next) throw savedTitlesLimit(TITLE_RATING_LIMIT);
      data.ratings = next;
      remotePersonal.noteRating(data, kind, resolved.ids, userId);
    }, (before, after) => before.ratings === after.ratings || isDeepStrictEqual(before.ratings, after.ratings));
    res.json({ enabled: true, rating: wanted });
  }));
  type PreparedWatched = {
    kind: "movie" | "series";
    titleId: string;
    targetScope: "title" | "episode" | "season" | "upTo";
    markWatched: boolean;
    ids: string[];
    pointer: string;
    local: boolean;
    list: EpisodeRef[];
    targets: EpisodeRef[];
    meta: MetaItem | null;
    userId: string;
    queueMark: boolean;
  };
  const prepareWatched = async (req: express.Request, body: unknown): Promise<PreparedWatched> => {
    const invalid = (): never => {
      throw new AppError("The request is invalid.", "err.invalidRequest", 400);
    };
    if (!watchHistoryEnabled()) invalid();
    if (!body || typeof body !== "object" || Array.isArray(body)) invalid();
    const value = body as Record<string, unknown>;
    const { type, id, scope, watched } = value;
    if ((type !== "movie" && type !== "series") || typeof id !== "string" || id.length === 0
      || (scope !== "title" && scope !== "episode" && scope !== "season" && scope !== "upTo")
      || typeof watched !== "boolean" || (type === "movie" && scope !== "title")) invalid();
    if (scope !== "title" && (typeof value.season !== "number" || !Number.isInteger(value.season) || value.season < 0)) invalid();
    if ((scope === "episode" || scope === "upTo")
      && (typeof value.episode !== "number" || !Number.isInteger(value.episode) || value.episode < 0)) invalid();

    const kind = type as "movie" | "series";
    const titleId = id as string;
    const targetScope = scope as "title" | "episode" | "season" | "upTo";
    const markWatched = watched as boolean;
    const requestedLocal = kind === "series" && titleId.startsWith("local:");
    const hasEpisodes = Object.prototype.hasOwnProperty.call(value, "episodes");
    if (hasEpisodes && !requestedLocal) invalid();
    const resolvedTitle = await watchedTitleIds(kind, titleId, req);
    if (!resolvedTitle) return invalid();
    const { ids, pointer } = resolvedTitle;
    const local = kind === "series" && ids[0]!.startsWith("local:");
    let requestedEpisodes: EpisodeRef[] = [];
    if (hasEpisodes && local) {
      const supplied = value.episodes;
      if (!Array.isArray(supplied) || supplied.length > 5_000) invalid();
      requestedEpisodes = (supplied as unknown[]).map((episode: unknown) => {
        if (!episode || typeof episode !== "object" || Array.isArray(episode)) invalid();
        const entry = episode as Record<string, unknown>;
        if (typeof entry.season !== "number" || !Number.isInteger(entry.season) || entry.season < 0
          || typeof entry.episode !== "number" || !Number.isInteger(entry.episode) || entry.episode < 0) invalid();
        return { season: entry.season as number, episode: entry.episode as number };
      });
    }
    let meta: MetaItem | null = null;
    let list: EpisodeRef[];
    if (kind === "movie") list = [];
    else if (local) {
      const seen = new Set<string>();
      list = requestedEpisodes
        .sort(compareEpisodes)
        .filter((episode) => {
          const key = `${episode.season}:${episode.episode}`;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
    } else {
      meta = await cachedMeta("series", ids[0]!, prefsOf(req).uiLanguage, viewerOf(currentUser(req)));
      list = orderedEpisodeRefs(meta?.videos);
      if (!meta || list.length === 0) invalid();
    }
    const same = (left: EpisodeRef, right: EpisodeRef) => left.season === right.season && left.episode === right.episode;
    const season = typeof value.season === "number" ? value.season : 0;
    const episode = typeof value.episode === "number" ? value.episode : 0;
    const target = { season, episode };
    if (kind === "series" && (targetScope === "episode" || targetScope === "upTo")
      && !list.some((entry) => same(entry, target))) invalid();
    const targets = kind === "movie"
      ? []
      : targetScope === "title"
        ? list
        : targetScope === "season"
          ? list.filter((entry) => entry.season === season)
          : targetScope === "episode"
            ? list.filter((entry) => same(entry, target))
            : list.filter((entry) => season === 0
              ? entry.season === 0 && compareEpisodes(entry, target) <= 0
              : entry.season > 0 && compareEpisodes(entry, target) <= 0);
    if (kind === "series" && targets.length === 0) invalid();
    return {
      kind, titleId, targetScope, markWatched, ids, pointer, local, list, targets, meta,
      userId: viewerOf(currentUser(req)).id,
      queueMark: prefsOf(req).trackProgress !== false,
    };
  };
  const applyWatched = (data: UserData, prepared: PreparedWatched, now: Date): number => {
    const { kind, targetScope, markWatched, ids, pointer, local, list, targets, meta, userId, queueMark } = prepared;
    if (kind === "movie") {
      const queued = markByHand(data, ids, { kind: "movie" }, markWatched, now, queueMark ? linkedTrackers(userId) : []);
      remotePersonal.noteWatched(data, "movie", ids, [], markWatched, userId);
      return queued;
    }
    let queued = 0;
    // Read inside the write: a disconnect that lands during the metadata fetch must win.
    const providers = queueMark ? linkedTrackers(userId) : [];
    for (const item of targets) {
      queued += markByHand(data, ids, { kind: "episode", season: item.season, episode: item.episode }, markWatched, now, providers);
    }
    remotePersonal.noteWatched(data, "series", ids, targets, markWatched, userId);
    const markers = { ...markersOf(data) };
    const pointerId = ids.find((itemId) => Object.prototype.hasOwnProperty.call(markers, itemId));
    const pointerKey = pointerId ?? pointer;
    const marker = markers[pointerKey];
    const same = (left: EpisodeRef, right: EpisodeRef) => left.season === right.season && left.episode === right.episode;
    if (markWatched && targetScope !== "episode") {
      const regular = list.filter((entry) => entry.season > 0);
      const pointerAt = marker && marker.season > 0
        ? regular.findIndex((entry) => same(entry, marker))
        : -1;
      let last = contiguousWatchedEnd(data, ids, regular, marker);
      // A library list names only the files the detail holds, so it must reach back to where the
      // show stands -- the pointer's own episode, or the very first one -- before it may move the
      // pointer; and the pointer never passes an episode marked unwatched before it.
      if (last && local && (marker && marker.season > 0
        ? pointerAt < 0
        : !(regular[0]?.season === 1 && regular[0]?.episode === 1))) last = undefined;
      if (last && local) {
        const stop = last;
        const blocked = seriesWatchState(data, ids).episodes.some((row) => !row.watched && row.season > 0
          && compareEpisodes(row, stop) <= 0 && !(marker && marker.season > 0 && compareEpisodes(row, marker) <= 0));
        if (blocked) last = undefined;
      }
      if (last) {
        const poster = marker?.poster ?? meta?.poster;
        markers[pointerKey] = {
          name: marker?.name ?? (local ? pointerKey.slice(pointerKey.lastIndexOf("/") + 1) : meta!.name),
          ...(poster !== undefined ? { poster } : {}),
          ...(marker?.addonKey !== undefined ? { addonKey: marker.addonKey } : {}),
          season: last.season,
          episode: last.episode,
          updatedAt: now.toISOString(),
        };
      }
      const markerIds = Object.keys(markers).sort((left, right) => markers[right]!.updatedAt.localeCompare(markers[left]!.updatedAt));
      data.watchedSeries = Object.fromEntries(markerIds.slice(0, 60).map((itemId) => [itemId, markers[itemId]!]));
    } else if (!markWatched && marker) {
      const earliest = list.find((entry) =>
        targets.some((item) => same(entry, item)) && markerCovers(marker, entry));
      if (earliest) {
        const ordered = earliest.season === 0
          ? list.filter((entry) => entry.season === 0)
          : list.filter((entry) => entry.season > 0);
        const at = ordered.findIndex((entry) => same(entry, earliest));
        const previous = at > 0 ? ordered[at - 1] : undefined;
        if (previous) markers[pointerKey] = movedBack(marker, previous.season, previous.episode);
        else delete markers[pointerKey];
        data.watchedSeries = markers;
      }
    }
    return queued;
  };
  app.post("/api/watched", asyncRoute(async (req, res) => {
    const prepared = await prepareWatched(req, req.body);
    let queued = 0;
    await updateData(req, (data) => { queued = applyWatched(data, prepared, new Date()); });
    if (queued) trackerQueued(prepared.userId);
    res.set("Cache-Control", "no-store");
    res.json(watchedTitleAnswer(dataOf(req), prepared.kind, prepared.titleId, prepared.ids));
  }));
  type PreparedProgress = {
    sent: string;
    resolved: ResolvedProgressKey;
    key: string;
    records: Record<string, LibraryMetaRecord>;
    units: TitleUnit[];
    userId: string;
  };
  const prepareProgress = async (req: express.Request, body: ProgressReport): Promise<PreparedProgress> => {
    const sent = storedProgressKey(String(body.key ?? "").trim());
    if (!sent) throw new AppError("Missing title key.", "err.missingTitleKey");
    if (isRemoteProgressKey(sent)) throw new AppError("The item was not found.", "err.itemNotFound", 404);
    const resolved = await resolveProgressKey(sent, req);
    return {
      sent,
      resolved,
      key: resolved.key,
      records: metaStore.qualifiedMeta(),
      units: await libraryUnits(),
      userId: viewerOf(currentUser(req)).id,
    };
  };
  type ProgressRecordOptions = NonNullable<Parameters<PersonalApi["recordProgress"]>[2]> & {
    data?: UserData;
    prepared?: PreparedProgress;
    onResult?: (result: { queued: number; outcome: "applied" | "older" }) => void;
  };
  const recordProgress = async (req: express.Request, body: ProgressReport, {
    trackers = true, inheritAddon = true, at, scrobble = true, newestFirst = false,
    data: target, prepared: supplied, onResult,
  }: ProgressRecordOptions = {}): Promise<void> => {
    // With tracking switched off the position is written nowhere.
    if (!prefsOf(req).trackProgress && !target) return;
    const prepared = supplied ?? await prepareProgress(req, body);
    const { sent } = prepared;
    const position = Number(body.position) || 0;
    const duration = Number(body.duration) || 0;
    const shuffle = body.shuffle === true;
    // The source the position was played from, when the player named one it was handed.
    const stableKey = typeof body.stableKey === "string" && STABLE_SOURCE_KEY.test(body.stableKey) ? body.stableKey : undefined;
    // A bound file is stored as its title, so one title keeps one position. The rows the write
    // replaces are read before the mutator, which stays synchronous.
    const { resolved, key, records, units, userId } = prepared;
    const current = target ?? (key.startsWith("file:") ? undefined : dataOf(req));
    const legacy = current ? legacyKeysFor(progressOf(current), key, records, units) : [];
    const now = at ?? new Date();
    const writer = reportedRemote(body.remote);
    const finished = duration > 0 && position / duration > PROGRESS_DONE;
    const historyTarget = (series: ProgressSeries | undefined): {
      target: WatchedTarget;
      trackerAliases: readonly string[];
    } | undefined => {
      if (unboundEpisode(resolved)) {
        return {
          target: {
            kind: "episode",
            titleId: localSeriesId(resolved.file!, units),
            season: resolved.listed!.season,
            episode: resolved.listed!.episode,
          },
          trackerAliases: [],
        };
      }
      if (series) {
        const identity = titleIdentity("series", series.id);
        return {
          target: {
            kind: "episode",
            titleId: identity.canonical,
            season: series.season,
            episode: series.episode,
          },
          trackerAliases: identity.aliases,
        };
      }
      const movieId = resolved.title
        ? resolved.title.type === "movie" ? resolved.title.id : undefined
        : /^movie:(.+)$/.exec(key)?.[1];
      if (!movieId) return undefined;
      const identity = titleIdentity("movie", movieId);
      return {
        target: { kind: "movie", titleId: identity.canonical, season: 0, episode: 0 },
        trackerAliases: identity.aliases,
      };
    };
    const previousAtRequest = current ? progressOf(current)[key] : undefined;
    const titleAtRequest = String(body.title ?? previousAtRequest?.title ?? "Video");
    const boundSeriesAtRequest = resolved.title?.type === "series"
      ? {
        id: resolved.title.id,
        name: resolved.title.name || seriesOf(key, { title: titleAtRequest })?.name || titleAtRequest,
        season: resolved.title.season!, episode: resolved.title.episode!,
      }
      : previousAtRequest?.series;
    const seriesAtRequest = seriesOf(key, {
      title: titleAtRequest,
      series: reportedSeries(key, titleAtRequest, body.series) ?? boundSeriesAtRequest,
    });
    if (scrobble
      && watchHistoryEnabled()
      && trackers
      && !shuffle
      && writer === undefined
      && linkedTrackers(userId).length > 0) {
      const reportTarget = historyTarget(seriesAtRequest);
      if (reportTarget) {
        trackerScrobble?.(userId, {
          key,
          kind: reportTarget.target.kind,
          titleId: reportTarget.target.titleId,
          aliases: reportTarget.trackerAliases,
          season: reportTarget.target.season,
          episode: reportTarget.target.episode,
          title: titleAtRequest,
          position,
          duration,
          final: body.final === true,
          finished,
        });
      }
    }
    // The very beginning says nothing: the row and the marker stay as they are, so a title opened for
    // a moment, or started over and left again, does not lose its place.
    const tooEarly = !finished && duration > 0 && position < PROGRESS_MIN_SECONDS;
    let outcome: "applied" | "older" = "applied";
    const applyReport = (data: UserData): number => {
      let queued = 0;
      outcome = "applied";
      if (tooEarly) return queued;
      const all = { ...progressOf(data) };
      const currentTitle = String(body.title ?? all[key]?.title ?? "Video");
      const currentBoundSeries = resolved.title?.type === "series"
        ? {
          id: resolved.title.id,
          name: resolved.title.name || seriesOf(key, { title: currentTitle })?.name || currentTitle,
          season: resolved.title.season!, episode: resolved.title.episode!,
        }
        : all[key]?.series;
      const currentSeries = seriesOf(key, {
        title: currentTitle,
        series: reportedSeries(key, currentTitle, body.series) ?? currentBoundSeries,
      });
      const currentTarget = historyTarget(currentSeries);
      const targetKey = currentTarget
        ? watchedItemKey(currentTarget.target.kind, currentTarget.target.titleId, currentTarget.target.season, currentTarget.target.episode)
        : undefined;
      const targetRow = targetKey ? watchedItemsOf(data)[targetKey] : undefined;
      const timeOf = (value: unknown) => typeof value === "string" ? Date.parse(value) : Number.NaN;
      const markerId = currentSeries?.id
        ?? (unboundEpisode(resolved) ? localSeriesId(resolved.file!, units) : undefined);
      const markerTime = markerId && !shuffle ? timeOf(markersOf(data)[markerId]?.updatedAt) : Number.NaN;
      const playTime = targetRow?.played === 1 ? timeOf(targetRow.lastPlayed ?? targetRow.updatedAt) : Number.NaN;
      const forgotten = timeOf(data.watchHistoryClearedAt) >= now.getTime()
        || (targetRow?.played === 0 && timeOf(targetRow.updatedAt) >= now.getTime());
      const newer = newestFirst && (
        forgotten
        || standingKeys(resolved, all, records, units).some((item) => timeOf(all[item]?.updatedAt) >= now.getTime())
        || markerTime >= now.getTime()
        || playTime >= now.getTime()
      );
      if (newer) {
        if (finished && !shuffle && !forgotten) {
          let recorded = false;
          if (currentTarget && watchHistoryEnabled()) {
            recorded = recordFinishedPlay(data, currentTarget.target, now, OFFLINE_FINISH_WINDOW_MS);
            if (recorded && writer === undefined && trackers) {
              queued += queueTrackerSend(data, linkedTrackers(userId), {
                ...currentTarget.target,
                aliases: currentTarget.trackerAliases,
              }, now.toISOString(), now);
            }
          }
          const movieId = resolved.title
            ? resolved.title.type === "movie" && WATCHED_FILM_ID.test(resolved.title.id) ? resolved.title.id : undefined
            : /^movie:(.+)$/.exec(key)?.[1];
          if (movieId && WATCHED_FILM_ID.test(movieId)
            && (!watchHistoryEnabled() || !currentTarget || recorded)) {
            const finishedAt = now.toISOString();
            const titleKey = `movie:${movieId}`;
            const existing = watchedOf(data)[titleKey]?.finishedAt;
            if (!existing || Date.parse(existing) <= now.getTime()) {
              const newest = Object.entries({
                ...watchedOf(data),
                [titleKey]: { finishedAt },
              }).sort(([leftKey, left], [rightKey, right]) =>
                right.finishedAt.localeCompare(left.finishedAt) || leftKey.localeCompare(rightKey));
              data.watchedTitles = Object.fromEntries(newest.slice(0, 2_000));
            }
          }
        }
        outcome = "older";
        return queued;
      }
      for (const legacyKey of legacy) delete all[legacyKey];
      if (resolved.file && resolved.title) delete all[`file:${resolved.file}`];
      const previous = all[key];
      const title = String(body.title ?? previous?.title ?? "Video");
      // A file the title was read from carries the title's own series row, never the player's
      // idea of one: the binding states the show, and the file names the episode of it.
      const boundSeries = resolved.title?.type === "series"
        ? {
          id: resolved.title.id,
          name: resolved.title.name || seriesOf(key, { title })?.name || title,
          season: resolved.title.season!, episode: resolved.title.episode!,
        }
        : previous?.series;
      // The writer is read from this body alone: a write that names no version stores none, so a
      // row a catalogue play overwrote never keeps claiming a media-server version.
      const filePath = body.path ? libraryKey(String(body.path)) : resolved.title ? resolved.file : undefined;
      // The source this position was played from: the one the player named, else the file or the
      // media-server version the write names. A write that names its source never inherits the
      // previous one, so a switch is always the row's new source, whichever client wrote it.
      const source = stableKey ?? (filePath ? stableKeyOfFile(filePath) : writer ? stableKeyOfRemote(writer) : undefined);
      const record: StoredProgress = {
        position, duration,
        title,
        // A write that names its source takes the path from this body alone, so a row that moved
        // to an addon answer stops claiming the library file it used to be played from.
        path: source ? filePath : previous?.path,
        poster: posterOf(body.poster) ?? previous?.poster,
        addonKey: typeof body.addonKey === "string" ? body.addonKey : inheritAddon ? previous?.addonKey : undefined,
        series: reportedSeries(key, title, body.series) ?? boundSeries,
        ...(writer ? { remote: writer } : {}),
        ...(source ? { stableKey: source } : previous?.stableKey ? { stableKey: previous.stableKey } : {}),
        updatedAt: now.toISOString(),
      };
      const series = seriesOf(key, record);
      const markers = { ...markersOf(data) };
      // Any report beats the marker of the show it belongs to, so the next episode of a
      // finished one never stands beside the episode being watched now.
      if (series && !shuffle) delete markers[series.id];
      // An almost-finished title is not worth keeping. A finished episode leaves the show's
      // next one behind instead of nothing at all.
      if (finished) {
        delete all[key];
        if (series && !shuffle) markers[series.id] = {
          name: series.name, poster: record.poster, addonKey: record.addonKey,
          season: series.season, episode: series.episode, updatedAt: record.updatedAt,
        };
      } else all[key] = record;
      if (finished && !shuffle && unboundEpisode(resolved)) {
        const id = localSeriesId(resolved.file!, units);
        const marker = markers[id];
        const season = resolved.listed!.season!;
        const episode = resolved.listed!.episode!;
        if (!marker || compareEpisodes({ season, episode }, marker) > 0) {
          const poster = posterOf(body.poster);
          markers[id] = {
            name: id.slice(id.lastIndexOf("/") + 1),
            ...(poster ? { poster } : {}),
            season,
            episode,
            updatedAt: record.updatedAt,
          };
        }
      }
      let duplicateFinished = false;
      if (finished && !shuffle && watchHistoryEnabled()) {
        const tracked = historyTarget(series);
        if (tracked) {
          const recorded = recordFinishedPlay(data, tracked.target, now, newestFirst ? OFFLINE_FINISH_WINDOW_MS : undefined);
          duplicateFinished = newestFirst && !recorded;
          if (recorded && writer === undefined && trackers) {
            queued += queueTrackerSend(data, linkedTrackers(userId), {
              ...tracked.target,
              aliases: tracked.trackerAliases,
            }, now.toISOString(), now);
          }
        }
      }
      // A film known by IMDb id or, matched straight to TMDB, by `tmdb:N`.
      const movieId = resolved.title
        ? resolved.title.type === "movie" && WATCHED_FILM_ID.test(resolved.title.id) ? resolved.title.id : undefined
        : /^movie:(.+)$/.exec(key)?.[1];
      if (finished && !shuffle && movieId && WATCHED_FILM_ID.test(movieId) && !duplicateFinished) {
        const newest = Object.entries({
          ...watchedOf(data),
          [`movie:${movieId}`]: { finishedAt: record.updatedAt },
        }).sort(([leftKey, left], [rightKey, right]) =>
          right.finishedAt.localeCompare(left.finishedAt) || leftKey.localeCompare(rightKey));
        data.watchedTitles = Object.fromEntries(newest.slice(0, 2_000));
      }
      // The list must not grow without bound.
      const keys = Object.keys(all).sort((a, b) => all[b]!.updatedAt.localeCompare(all[a]!.updatedAt));
      data.progress = Object.fromEntries(keys.slice(0, 60).map((item) => [item, all[item]!]));
      const markerIds = Object.keys(markers).sort((a, b) => markers[b]!.updatedAt.localeCompare(markers[a]!.updatedAt));
      data.watchedSeries = Object.fromEntries(markerIds.slice(0, 60).map((id) => [id, markers[id]!]));
      return queued;
    };
    if (target) {
      const queued = applyReport(target);
      onResult?.({ queued, outcome });
      return;
    }
    const unchanged = (before: UserData, after: UserData) =>
      progressMapsEqual(progressOf(before), progressOf(after), markersOf(before), markersOf(after))
      && isDeepStrictEqual(watchedOf(before), watchedOf(after))
      && isDeepStrictEqual(watchedItemsOf(before), watchedItemsOf(after))
      && isDeepStrictEqual(outboxOf(before), outboxOf(after));
    // The last report of a playback is judged and written in the store's chain, so a concurrent
    // final whose write failed and rolled back cannot make this one skip its own change.
    if (body.final === true) {
      let queued = 0;
      await updateDataUnlessUnchanged(req, (data) => { queued += applyReport(data); }, unchanged);
      if (queued) trackerQueued(userId);
      return;
    }
    const previewCurrent = current ?? dataOf(req);
    const preview = structuredClone(previewCurrent);
    applyReport(preview);
    if (unchanged(previewCurrent, preview)) return;
    if (!isDeepStrictEqual(watchedItemsOf(previewCurrent), watchedItemsOf(preview))) {
      let queued = 0;
      await updateDataUnlessUnchanged(req, (data) => { queued += applyReport(data); }, unchanged);
      if (queued) trackerQueued(userId);
    } else {
      let queued = 0;
      await updateDataLater(req, (data) => { queued += applyReport(data); });
      if (queued) trackerQueued(userId);
    }
  };
  app.post("/api/progress", asyncRoute(async (req, res) => {
    if (!prefsOf(req).trackProgress) return res.status(204).end();
    const recorder = partyRecorder?.(req);
    if (recorder?.record === false) return res.status(204).end();
    if (recorder?.final === false) delete req.body.final;
    await recordProgress(req, req.body);
    res.status(204).end();
  }));
  app.post("/api/progress/offline", asyncRoute(async (req, res) => {
    const invalid = (): never => {
      throw new AppError("The request is invalid.", "err.invalidRequest", 400);
    };
    const viewer = viewerOf(currentUser(req));
    const raw = req.body as { events?: unknown; now?: unknown } | undefined;
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || !Array.isArray(raw.events)
      || raw.events.length > OFFLINE_PROGRESS_LIMIT) invalid();
    const events = (raw as { events: unknown[] }).events;
    if (events.some((event) => !event || typeof event !== "object" || Array.isArray(event)
      || typeof (event as { id?: unknown }).id !== "string"
      || (event as { id: string }).id.length > OFFLINE_EVENT_ID_MAX)) invalid();
    if (events.length === 0) return void res.json({ results: [] });

    const now = Date.now();
    // The device says what its clock shows, so one that is ahead or behind does not reorder what was watched.
    const theirs = typeof raw!.now === "string" ? Date.parse(raw!.now) : Number.NaN;
    // Less than a minute may be the way here, and an event sent twice has to keep its time.
    const ahead = Math.abs(theirs - now) >= 60_000 ? theirs - now : 0;
    const results: Array<{ id: string; outcome: "applied" | "older" | "invalid" | "retry" }> = [];
    const candidates: Array<{
      index: number;
      event: Record<string, unknown>;
      at: Date;
      atMs: number;
    }> = [];
    events.forEach((value, index) => {
      const event = value as Record<string, unknown>;
      const id = event.id as string;
      results.push({ id, outcome: "invalid" });
      const parsed = (typeof event.at === "string" ? Date.parse(event.at) : Number.NaN) - ahead;
      if (!Number.isFinite(parsed) || parsed < now - OFFLINE_PROGRESS_MAX_AGE_MS) return;
      if (event.kind !== "progress" && event.kind !== "remote-progress" && event.kind !== "forget" && event.kind !== "watched") return;
      if ((event.kind === "progress" || event.kind === "remote-progress") && prefsOf(req).trackProgress === false) {
        results[index] = { id, outcome: "applied" };
        return;
      }
      const atMs = Math.min(parsed, now);
      candidates.push({ index, event, at: new Date(atMs), atMs });
    });
    candidates.sort((left, right) => left.atMs - right.atMs || left.index - right.index);

    type OfflineOperation =
      | { index: number; event: Record<string, unknown>; at: Date; kind: "progress"; prepared: PreparedProgress; body: ProgressReport }
      | { index: number; event: Record<string, unknown>; at: Date; kind: "forget"; prepared: PreparedProgressForget }
      | { index: number; event: Record<string, unknown>; at: Date; kind: "watched"; prepared: PreparedWatched };
    const operations: OfflineOperation[] = [];
    const remoteProgress: Array<OfflineRemoteProgress & { index: number }> = [];
    for (const candidate of candidates) {
      const { index, event, at } = candidate;
      try {
        if (event.kind === "remote-progress") {
          const body = event.body;
          if (!body || typeof body !== "object" || Array.isArray(body)
            || typeof event.key !== "string" || typeof (body as { key?: unknown }).key !== "string"
            || event.key !== (body as { key: string }).key
            || !/^remote:[0-9a-f]{64}$/.test(event.key)
            || typeof (body as { libraryId?: unknown }).libraryId !== "string"
            || typeof (body as { itemId?: unknown }).itemId !== "string"
            || typeof (body as { position?: unknown }).position !== "number"
            || !Number.isFinite((body as { position: number }).position)
            || (body as { position: number }).position < 0
            || typeof (body as { duration?: unknown }).duration !== "number"
            || !Number.isFinite((body as { duration: number }).duration)
            || (body as { duration: number }).duration < 0) invalid();
          const report = body as { libraryId: string; itemId: string; position: number; duration: number };
          remoteProgress.push({
            index, id: event.id as string,
            libraryId: report.libraryId, itemId: report.itemId,
            progressKey: event.key as string, position: report.position, duration: report.duration, at,
          });
        } else if (event.kind === "progress") {
          const body = event.body;
          const key = event.key;
          if (!body || typeof body !== "object" || Array.isArray(body)
            || typeof key !== "string" || typeof (body as { key?: unknown }).key !== "string") invalid();
          const report = body as ProgressReport;
          if (storedProgressKey((key as string).trim()) !== storedProgressKey(String(report.key).trim())) invalid();
          operations.push({
            index, event, at, kind: "progress", body: report,
            prepared: await prepareProgress(req, report),
          });
        } else if (event.kind === "forget") {
          const body = event.body;
          const key = event.key;
          if (!body || typeof body !== "object" || Array.isArray(body)
            || typeof key !== "string" || !key.trim()) invalid();
          const value = body as { unwatched?: unknown; seen?: unknown };
          if ((value.unwatched !== undefined && typeof value.unwatched !== "boolean")
            || (value.seen !== undefined && typeof value.seen !== "boolean")) invalid();
          const sent = storedProgressKey((key as string).trim());
          if (isRemoteProgressKey(sent)) invalid();
          const markUnwatched = value.unwatched === true && watchHistoryEnabled();
          operations.push({
            index, event, at, kind: "forget",
            prepared: {
              resolved: await resolveProgressKey(sent, req),
              units: await libraryUnits(),
              records: metaStore.qualifiedMeta(),
              userId: viewer.id,
              markUnwatched,
              keepSeries: value.seen === true && !markUnwatched,
            },
          });
        } else {
          const body = event.body;
          if (!body || typeof body !== "object" || Array.isArray(body)
            || typeof event.key !== "string" || typeof (body as { type?: unknown }).type !== "string"
            || typeof (body as { id?: unknown }).id !== "string"
            || event.key !== `${(body as { type: string }).type}:${(body as { id: string }).id}`) invalid();
          operations.push({
            index, event, at, kind: "watched",
            prepared: await prepareWatched(req, body),
          });
        }
      } catch {
        results[index] = { id: event.id as string, outcome: "invalid" };
      }
    }

    if (operations.length === 0 && remoteProgress.length === 0) return void res.json({ results });
    let queued = 0;
    let saved = false;
    const titles = new Set<string>();
    await updateDataUnlessUnchanged(req, (data) => {
      queued = 0;
      titles.clear();
      for (const operation of operations) {
        const id = operation.event.id as string;
        try {
          if (operation.kind === "progress") {
            let result: { queued: number; outcome: "applied" | "older" } | undefined;
            void recordProgress(req, operation.body, {
              data,
              prepared: operation.prepared,
              at: operation.at,
              scrobble: false,
              newestFirst: true,
              onResult: (answer) => { result = answer; },
            }).catch(() => undefined);
            if (!result) invalid();
            const answer = result as { queued: number; outcome: "applied" | "older" };
            queued += answer.queued;
            results[operation.index] = { id, outcome: answer.outcome };
          } else if (operation.kind === "forget") {
            const answer = applyProgressForget(data, operation.prepared, operation.at, true);
            for (const key of forgottenTitles(answer.keys)) titles.add(key);
            results[operation.index] = { id, outcome: answer.outcome };
          } else {
            const keys = operation.prepared.kind === "movie"
              ? [watchedItemKey("movie", operation.prepared.ids[0]!, 0, 0)]
              : operation.prepared.targets.map((target) => watchedItemKey(
                "episode", operation.prepared.ids[0]!, target.season, target.episode,
              ));
            const newer = keys.some((key) => {
              const updatedAt = watchedItemsOf(data)[key]?.updatedAt;
              return typeof updatedAt === "string" && Date.parse(updatedAt) >= operation.at.getTime();
            });
            if (newer || Date.parse(data.watchHistoryClearedAt ?? "") >= operation.at.getTime()) {
              results[operation.index] = { id, outcome: "older" };
              continue;
            }
            const before = {
              watched: structuredClone(watchedItemsOf(data)),
              markers: structuredClone(markersOf(data)),
              titles: structuredClone(watchedOf(data)),
              status: structuredClone(titleStatusOf(data)),
              outbox: structuredClone(outboxOf(data)),
              remote: structuredClone(data.remoteMedia ?? {}),
            };
            queued += applyWatched(data, operation.prepared, operation.at);
            const changed = !isDeepStrictEqual(before.watched, watchedItemsOf(data))
              || !isDeepStrictEqual(before.markers, markersOf(data))
              || !isDeepStrictEqual(before.titles, watchedOf(data))
              || !isDeepStrictEqual(before.status, titleStatusOf(data))
              || !isDeepStrictEqual(before.outbox, outboxOf(data))
              || !isDeepStrictEqual(before.remote, data.remoteMedia ?? {});
            results[operation.index] = { id, outcome: changed ? "applied" : "older" };
          }
        } catch {
          results[operation.index] = { id, outcome: "invalid" };
        }
      }
    }, (before, after) => {
      saved = !isDeepStrictEqual(before, after);
      return !saved;
    });
    if (saved) {
      if (queued) trackerQueued(viewer.id);
      if (titles.size) await remotePersonal.forgetTitlePositions(viewer.id, titles);
    }
    if (remoteProgress.length) {
      const answers = await remotePersonal.applyOfflineProgress(
        authorityOf(req),
        remoteProgress.map(({ index: _index, ...event }) => event),
      );
      answers.forEach((answer, index) => {
        results[remoteProgress[index]!.index] = { id: answer.id, outcome: answer.outcome };
      });
    }
    res.json({ results });
  }));
  app.delete("/api/progress", asyncRoute(async (req, res) => {
    const clearedAt = new Date().toISOString();
    await updateData(req, (data) => {
      data.progress = {};
      data.watchedSeries = {};
      data.watchedTitles = {};
      data.watched = {};
      data.watchedFloors = {};
      data.watchHistoryClearedAt = clearedAt;
    });
    log("INFO", "Watch history cleared");
    res.status(204).end();
  }));
  /** Marks the title a forgotten key names unwatched: the film, the catalogue episode or the
   *  unbound library episode. Part of the caller's write. */
  const markResolvedUnwatched = (
    data: UserData,
    resolved: Awaited<ReturnType<typeof resolveProgressKey>>,
    removedTitle: ReturnType<typeof progressOf>[string] | undefined,
    units: Awaited<ReturnType<typeof libraryUnits>>,
    now: Date,
    userId: string | undefined,
    owned = false,
  ) => {
      const movieId = resolved.title?.type === "movie"
        ? resolved.title.id
        : resolved.key.startsWith("movie:") ? resolved.key.slice("movie:".length) : "";
      if (movieId) {
        const ids = catalogueTitleIds("movie", movieId);
        markItem(data, "movie", ids, 0, 0, false, now, owned);
        remotePersonal.noteWatched(data, "movie", ids, [], false, userId);
        const titles = { ...watchedOf(data) };
        for (const id of ids) delete titles[`movie:${id}`];
        data.watchedTitles = titles;
      } else {
        const titledSeries = resolved.title?.type === "series"
          && typeof resolved.title.season === "number"
          && typeof resolved.title.episode === "number"
          ? resolved.title
          : undefined;
        const derivedSeries = titledSeries ?? seriesOf(resolved.key, {
          title: removedTitle?.title ?? "",
          series: removedTitle?.series,
        });
        if (derivedSeries && typeof derivedSeries.season === "number" && typeof derivedSeries.episode === "number") {
          const ids = catalogueTitleIds("series", derivedSeries.id);
          const { season, episode } = derivedSeries;
          markItem(data, "episode", ids, season, episode, false, now, owned);
          remotePersonal.noteWatched(data, "series", ids, [{ season, episode }], false, userId);
        } else if (unboundEpisode(resolved)) {
          markItem(data, "episode", [localSeriesId(resolved.file!, units)], resolved.listed.season, resolved.listed.episode, false, now, owned);
        }
      }
  };
  /** Forgets every stored row the resolved keys stand for, with the pointers they moved. */
  const forgetResolved = (data: UserData, resolved: ResolvedProgressKey[], keys: Iterable<string>, units: TitleUnit[]) => {
    const stored = { ...progressOf(data) };
    const markers = { ...markersOf(data) };
    for (const key of keys) {
      const removed = stored[key];
      delete stored[key];
      const series = seriesOf(key, { title: removed?.title ?? "", series: removed?.series });
      if (series) delete markers[series.id];
    }
    for (const entry of resolved) {
      if (!unboundEpisode(entry)) continue;
      const id = localSeriesId(entry.file!, units);
      const marker = markers[id];
      const season = entry.listed!.season!;
      const episode = entry.listed!.episode!;
      if (!marker || !markerCovers(marker, { season, episode })) continue;
      if (marker.season === season && episode > 1) markers[id] = movedBack(marker, marker.season, episode - 1);
      else delete markers[id];
    }
    data.progress = stored;
    data.watchedSeries = markers;
  };
  const unwatchFiles: PersonalApi["unwatchFiles"] = async (files) => {
    const records = metaStore.qualifiedMeta();
    const units = await libraryUnits();
    const resolved: ResolvedProgressKey[] = [];
    for (const file of files) resolved.push(await resolveFileKey(file));
    const now = new Date();
    return {
      titles: forgottenTitles(resolved.map((entry) => entry.key)),
      apply: (data, userId) => {
        const before = progressOf(data);
        if (watchHistoryEnabled()) {
          data.watched = { ...watchedItemsOf(data) };
          for (const entry of resolved) markResolvedUnwatched(data, entry, before[entry.key], units, now, userId, true);
        }
        // `standingKeys` for all of them at once: the legacy rows are resolved once, not once a file.
        const own = new Set(resolved.map((entry) => entry.key));
        const paths = new Set(resolved.map((entry) => entry.file));
        const keys = Object.entries(before).filter(([key, row]) => own.has(key) || paths.has(row.path ?? "")
          || key.startsWith("file:") && (paths.has(key.slice(5)) || own.has(titleProgressKey(key.slice(5), records, units)?.key ?? "")))
          .map(([key]) => key);
        forgetResolved(data, resolved, new Set([...own, ...keys]), units);
      },
    };
  };
  type PreparedProgressForget = {
    resolved: ResolvedProgressKey;
    units: TitleUnit[];
    records: Record<string, LibraryMetaRecord>;
    userId: string | undefined;
    markUnwatched: boolean;
    keepSeries: boolean;
  };
  const applyProgressForget = (
    data: UserData,
    prepared: PreparedProgressForget,
    at: Date,
    newestFirst: boolean,
  ): { keys: Set<string>; outcome: "applied" | "older" } => {
    const all = { ...progressOf(data) };
    const markers = { ...markersOf(data) };
    const keys = new Set(standingKeys(prepared.resolved, all, prepared.records, prepared.units));
    const removedTitle = all[prepared.resolved.key];
    if (newestFirst) {
      const atMs = at.getTime();
      const timeOf = (value: unknown) => typeof value === "string" ? Date.parse(value) : Number.NaN;
      const markerId = unboundEpisode(prepared.resolved)
        ? localSeriesId(prepared.resolved.file!, prepared.units)
        : undefined;
      const markerIds = new Set<string>();
      if (markerId) markerIds.add(markerId);
      for (const key of keys) {
        const removed = all[key];
        const series = seriesOf(key, { title: removed?.title ?? "", series: removed?.series });
        if (series) markerIds.add(series.id);
      }
      const watchedKeys: string[] = [];
      const movieId = prepared.resolved.title?.type === "movie"
        ? prepared.resolved.title.id
        : prepared.resolved.key.startsWith("movie:") ? prepared.resolved.key.slice("movie:".length) : "";
      if (movieId) {
        for (const id of catalogueTitleIds("movie", movieId)) {
          watchedKeys.push(watchedItemKey("movie", id, 0, 0));
        }
      } else {
        const titledSeries = prepared.resolved.title?.type === "series"
          && typeof prepared.resolved.title.season === "number"
          && typeof prepared.resolved.title.episode === "number"
          ? prepared.resolved.title
          : undefined;
        const series = titledSeries ?? seriesOf(prepared.resolved.key, {
          title: removedTitle?.title ?? "",
          series: removedTitle?.series,
        });
        if (series && typeof series.season === "number" && typeof series.episode === "number") {
          for (const id of catalogueTitleIds("series", series.id)) {
            watchedKeys.push(watchedItemKey("episode", id, series.season, series.episode));
          }
        } else if (unboundEpisode(prepared.resolved)) {
          watchedKeys.push(watchedItemKey(
            "episode", localSeriesId(prepared.resolved.file!, prepared.units),
            prepared.resolved.listed.season!, prepared.resolved.listed.episode!,
          ));
        }
      }
      const newer = timeOf(data.watchHistoryClearedAt) >= atMs
        || [...keys].some((key) => timeOf(all[key]?.updatedAt) >= atMs)
        || [...markerIds].some((id) => timeOf(markers[id]?.updatedAt) >= atMs)
        || watchedKeys.some((key) => {
          const row = watchedItemsOf(data)[key];
          return row?.played === 0 ? timeOf(row.updatedAt) >= atMs : prepared.markUnwatched && timeOf(row?.updatedAt) > atMs;
        });
      if (newer) return { keys: new Set(), outcome: "older" };
    }
    // Forgetting either key forgets the title: every row standing for it goes, and every
    // key deleted takes the marker of the show it names with it.
    for (const key of keys) {
      const removed = all[key];
      delete all[key];
      const series = seriesOf(key, { title: removed?.title ?? "", series: removed?.series });
      if (series && !prepared.keepSeries) delete markers[series.id];
    }
    if (unboundEpisode(prepared.resolved) && !prepared.keepSeries) {
      const id = localSeriesId(prepared.resolved.file!, prepared.units);
      const marker = markers[id];
      const season = prepared.resolved.listed!.season!;
      const episode = prepared.resolved.listed!.episode!;
      if (marker && markerCovers(marker, { season, episode })) {
        if (marker.season === season && episode > 1) markers[id] = movedBack(marker, marker.season, episode - 1);
        else delete markers[id];
      }
    }
    if (prepared.markUnwatched) {
      markResolvedUnwatched(data, prepared.resolved, removedTitle, prepared.units, at, prepared.userId);
    }
    data.progress = all;
    data.watchedSeries = markers;
    return { keys, outcome: "applied" };
  };
  app.delete("/api/progress/:key", asyncRoute(async (req, res) => {
    if (isRemoteProgressKey(String(req.params.key))) return void res.status(404).end();
    const resolved = await resolveProgressKey(storedProgressKey(String(req.params.key)), req);
    const units = await libraryUnits();
    const markUnwatched = req.query.unwatched === "1" && watchHistoryEnabled();
    // A position dropped because the viewer has just marked the title seen leaves the show's
    // pointer where the mark put it; without the flag a forget takes the pointer along.
    const keepSeries = req.query.seen === "1" && !markUnwatched;
    const prepared: PreparedProgressForget = {
      resolved, units, records: metaStore.qualifiedMeta(),
      userId: currentUser(req)?.id, markUnwatched, keepSeries,
    };
    let keys = new Set<string>();
    await updateData(req, (data) => {
      keys = applyProgressForget(data, prepared, new Date(), false).keys;
    });
    const titles = forgottenTitles(keys);
    if (titles.size) await remotePersonal.forgetTitlePositions(currentUser(req)?.id, titles);
    res.status(204).end();
  }));
  /** Forgetting a merged Home card forgets every key it stands for, and the marker of any
   *  show it implies, in one owner-scoped write. */
  app.post("/api/progress/forget", asyncRoute(async (req, res) => {
    const raw = (req.body ?? {}) as { keys?: unknown; unwatched?: unknown };
    if (!Array.isArray(raw.keys)) throw new AppError("The forget request names no keys.", "err.invalidRequest");
    if (raw.keys.length > HOME_FORGET_LIMIT) throw new AppError("Too many keys to forget at once.", "err.invalidRequest");
    const sent = raw.keys.map((key) => storedProgressKey(String(key))).filter((key) => !isRemoteProgressKey(key));
    if (!sent.length) return res.status(204).end();
    const records = metaStore.qualifiedMeta();
    const units = await libraryUnits();
    const all = progressOf(dataOf(req));
    const resolved = await Promise.all(sent.map((key) => resolveProgressKey(key, req)));
    const keys = [...new Set(resolved.flatMap((entry) => standingKeys(entry, all, records, units)))];
    // The title detail's Mark as unwatched sends `unwatched`; a Home card's removal does not,
    // and keeps every mark.
    const markUnwatched = raw.unwatched === true && watchHistoryEnabled();
    const now = new Date();
    await updateData(req, (data) => {
      const before = progressOf(data);
      if (markUnwatched) for (const entry of resolved) markResolvedUnwatched(data, entry, before[entry.key], units, now, currentUser(req)?.id);
      forgetResolved(data, resolved, keys, units);
    });
    const titles = forgottenTitles(keys);
    if (titles.size) await remotePersonal.forgetTitlePositions(currentUser(req)?.id, titles);
    res.status(204).end();
  }));

  app.post("/api/library/favorite", asyncRoute(async (req, res) => {
    const relative = String(req.body.path ?? "").trim();
    const wanted = Boolean(req.body.favorite);
    await setLibraryFavorite(relative, wanted, currentUser(req)?.id);
    res.json({ path: relative, favorite: wanted });
  }));

  /** A library star drawn on Home belongs to a library that is switched on and reachable,
   *  the same two switches Home reads everywhere else. */
  const onHomePath = (key: string, libraries: LibraryRecord[]): boolean => {
    const parsed = parseLibraryPath(key);
    if (!parsed) return true;
    const library = libraryFor(libraries, parsed.libraryId);
    if (!library) return true;
    return library.enabled && !library.unreachable;
  };

  /** The merged Favourites list, ordered and permission-filtered but not yet described.
   *  Order: the account's own library stars first, newest star first by the stored order
   *  (a library star carries no time of its own and the storage stays as it is), then the
   *  catalogue stars with no local copy, newest `addedAt` first. */
  const favoritesEntries = async (req: express.Request, options: FavoritesOptions): Promise<FavoriteEntry[]> => {
    const data = dataOf(req);
    const viewer = viewerOf(currentUser(req));
    const libraries = store.libraries();
    const records = metaStore.qualifiedMeta();
    const units = await libraryUnits();
    const onHome = (key: string) => !options.onHome || (showsOnHome(key, libraries) && onHomePath(key, libraries));
    const visible = (key: string) =>
      pathVisible(key, viewer, libraries) && showsInFavorites(key, libraries) && onHome(key);

    // Every identified copy the account may see, so a catalogue star can fold onto the local
    // one. Two copies of a title answer with the shortest path, then the first by name, so
    // the same copy wins on every request.
    const boundByImdb = new Map<string, string>();
    for (const [key, record] of Object.entries(records)) {
      if (!record.id || record.unmatched || !visible(key)) continue;
      const identity = `${record.type}:${record.id}`;
      const previous = boundByImdb.get(identity);
      if (previous === undefined || key.length < previous.length || (key.length === previous.length && key < previous)) {
        boundByImdb.set(identity, key);
      }
    }

    // The stored array is oldest first, so reversing it is the library's newest first.
    const starred = data.favorites.filter(visible).reverse();

    const library: FavoriteEntryLibrary[] = [];
    /** The card already drawn for a path, and the card that stands for one identity. */
    const drawn = new Map<string, FavoriteEntryLibrary>();
    const owner = new Map<string, FavoriteEntryLibrary>();
    for (const key of starred) {
      const known = favoriteIdentity(key, records, units);
      const target = known?.key ?? key;
      // A newer star of the same title already drew this card.
      if (drawn.has(target)) continue;
      const title = titleOfPath(key, records, units);
      const entry: FavoriteEntryLibrary = { kind: "library", key: target, ...(title ? { title: { type: title.type, id: title.id } } : {}) };
      drawn.set(target, entry);
      if (known?.record.id) owner.set(`${known.record.type}:${known.record.id}`, entry);
      library.push(entry);
    }

    const catalog: FavoriteEntryCatalog[] = [];
    const addons = store.addons();
    const watchlist = Object.entries(watchlistOf(data))
      .map(([key, value]) => ({ key, ...value }))
      .filter((entry) => Boolean(entry.id))
      .sort((a, b) => b.addedAt.localeCompare(a.addedAt) || a.key.localeCompare(b.key));
    for (const entry of watchlist) {
      const identity = `${entry.type}:${entry.id}`;
      // Starred in the library too: the library card becomes this catalogue star too.
      const starredCopy = owner.get(identity);
      if (starredCopy) { starredCopy.catalogId = entry.id; options.drawnStars?.add(entry.key); continue; }
      // Home leaves out a title starred from an add-on switched off there; an entry that never
      // recorded its add-on stays.
      if (options.onHome && entry.addonKey && addons.find((addon) => addon.key === entry.addonKey)?.showOnHome === false) continue;
      // Downloaded and identified: the account opens the local copy rather than the add-on.
      // The binding is looked up by the entry's own kind, never across kinds.
      const bound = boundByImdb.get(identity);
      if (bound !== undefined && !drawn.has(bound)) {
        const title = titleOfPath(bound, records, units);
        const card: FavoriteEntryLibrary = { kind: "library", key: bound, catalogId: entry.id, ...(title ? { title: { type: title.type, id: title.id } } : {}) };
        drawn.set(bound, card);
        owner.set(identity, card);
        library.push(card);
        options.drawnStars?.add(entry.key);
        continue;
      }
      if (addonsClosed(req)) continue;
      options.drawnStars?.add(entry.key);
      catalog.push({
        kind: "catalog", type: entry.type, id: entry.id, name: entry.name,
        ...(entry.poster ? { poster: entry.poster } : {}),
      });
    }

    return filterFavorites(mergeFavorites(library, catalog), options.filter ?? "all");
  };

  const describeFavorite = async (req: express.Request, entry: FavoriteEntry): Promise<FavoriteItem | undefined> => {
    if (entry.kind === "catalog") {
      const poster = entry.poster ? images.proxied(entry.poster) : undefined;
      return { kind: "catalog", type: entry.type, id: entry.id, name: entry.name, ...(poster ? { poster } : {}) } satisfies FavoriteCatalogItem;
    }
    const item = await describeLibraryPath(entry.key, { stale: true });
    if (!item || item.kind === "series") return undefined;
    const key = libraryKey(entry.key);
    const { poster: art, wide } = item.kind === "folder"
      ? await locateFolderArtworkPair(key)
      : { poster: await locateFileArtwork(key), wide: await locateFileArtwork(key, "wide") };
    if (!art) (item.kind === "folder" ? scheduleFolderArtwork : scheduleFileArtwork)(key);
    if (!wide) (item.kind === "folder" ? scheduleFolderArtwork : scheduleFileArtwork)(key, "wide");
    const wire = wirePath(key);
    const poster = await thumbUrl(item.kind === "folder" ? "dir" : "path", wire, art);
    const wideUrl = await thumbUrl(item.kind === "folder" ? "dir" : "path", wire, wide, "wide");
    const records = metaStore.qualifiedMeta();
    const record = records[key];
    // A starred file draws the position of the title it is bound to, wherever that row sits.
    const all = progressOf(dataOf(req));
    const resolved = await resolveProgressKey(`file:${key}`, req, item);
    const units = await libraryUnits();
    const rows = standingKeys(resolved, all, records, units)
      .filter((stored) => all[stored] !== undefined)
      .map((stored): [string, StoredProgress] => [stored, all[stored]!]);
    const stored = newestProgress(rows, resolved.key)?.[1];
    const progress = stored && stored.duration > 0 ? { position: stored.position, duration: stored.duration } : undefined;
    // A copy that stands for a title is named as the title, never by its folder or file name.
    const titleName = entry.title ? favoriteIdentity(key, records, units)?.record.name : undefined;
    return {
      kind: "library", path: wire,
      label: titleName || (item.kind === "folder" ? item.name : item.label),
      ...(poster ? { poster } : {}),
      ...(wideUrl ? { wide: wideUrl } : {}),
      ...(record?.year ? { year: record.year } : {}),
      itemKind: item.kind,
      ...(progress ? { progress } : {}),
      ...(entry.catalogId ? { catalogId: entry.catalogId } : {}),
      // The copy stands for a title: the card opens that title's detail, not the file.
      ...(entry.title ? { title: entry.title } : {}),
    } satisfies FavoriteLibraryItem;
  };

  type FavoriteRemoteProjection = FavoriteRemoteItem & { identity?: ResumeIdentity };

  /** One remote card as the Favourites grid shows it: the library it belongs to and the item its
   *  own detail opens, never a token, a stream address or a user id. */
  const favoriteRemoteItem = (card: RemoteHomeCard): FavoriteRemoteProjection => ({
    kind: "remote",
    libraryId: card.libraryId,
    itemId: card.itemId,
    title: card.title,
    provider: card.provider,
    libraryName: card.libraryName,
    itemType: card.itemType,
    ...(card.poster ? { poster: card.poster } : {}),
    ...(card.wide ? { wide: card.wide } : {}),
    ...(card.season === undefined ? {} : { season: card.season }),
    ...(card.episode === undefined ? {} : { episode: card.episode }),
    ...(card.identity ? { identity: card.identity } : {}),
  });

  const publicFavoriteItem = (item: FavoriteItem | FavoriteRemoteProjection): FavoriteItem => {
    if (item.kind !== "remote" || !("identity" in item) || item.identity === undefined) return item;
    const { identity: _identity, ...card } = item;
    return card;
  };

  /** The stars a media server holds. A library that cannot be confirmed, or a projection that
   *  no longer stands, leaves the answer partial instead of failing it or blocking the local
   *  stars, so the one list is never emptied by a server that is slow or down. */
  const remoteFavorites = async (req: express.Request, skip: number, limit: number, onHome: boolean, excludeTitles?: ReadonlySet<string>):
    Promise<{ items: FavoriteRemoteProjection[]; total: number; partial: boolean; proof: { authority: MediaServerAuthority; cards: RemoteCards } } | undefined> => {
    try {
      const authority = authorityOf(req);
      const cards = await remotePersonal.cards(authority, {
        filter: "favorites", skip, limit,
        ...(onHome ? { onHome: true } : {}),
        ...(excludeTitles?.size ? { excludeTitles } : {}),
      });
      return { items: cards.items.map(favoriteRemoteItem), total: cards.total, partial: cards.partial === true, proof: { authority, cards } };
    } catch { return undefined; }
  };

  const favoriteIdentityOf = (item: FavoriteItem | FavoriteRemoteProjection): ResumeIdentity | undefined => {
    if (item.kind === "remote") return "identity" in item ? item.identity : undefined;
    if (item.kind === "catalog") return item.type === "movie" || item.type === "series" ? { type: item.type, id: item.id } : undefined;
    return item.title;
  };

  const favoriteBoundKey = (item: FavoriteItem, identity: ResumeIdentity, units: TitleUnit[]): string | undefined => {
    if (item.kind !== "library") return undefined;
    const known = favoriteIdentity(libraryKey(item.path), metaStore.qualifiedMeta(), units);
    return known ? artworkBindingKey(known, identity) : undefined;
  };

  const enrichFavoriteArtwork = async (req: express.Request, items: Array<FavoriteItem | FavoriteRemoteProjection>): Promise<Array<FavoriteItem | FavoriteRemoteProjection>> => {
    const deadline = Date.now() + HOME_LOOKUP_DEADLINE_MS;
    const units = items.some((item) => item.kind === "library") ? await libraryUnits() : [];
    return mapBounded(items, 4, async (item) => {
      const identity = favoriteIdentityOf(item);
      if (!identity) return item;
      const boundKey = item.kind === "library" ? favoriteBoundKey(item, identity, units) : undefined;
      const art = await titleArtwork(req, identity, {
        ...(boundKey ? { boundKey } : {}),
        deadlineMs: Math.max(0, deadline - Date.now()),
      });
      return {
        ...item,
        ...(art.poster ? { poster: art.poster } : {}),
        ...(art.wide ? { wide: art.wide } : {}),
      };
    });
  };

  const remoteStillCurrent = (remote: Awaited<ReturnType<typeof remoteFavorites>>): boolean => {
    if (!remote) return true;
    try {
      remotePersonal.assertCardsCurrent(remote.proof.authority, remote.proof.cards);
      return true;
    } catch { return false; }
  };

  const pendingIn = (items: FavoriteItem[]) => items.some((item) => item.kind === "library" && (!item.poster || !item.wide));

  const favoritesPage = async (req: express.Request, options: FavoritesOptions = {}): Promise<FavoritesPage> => {
    const filter = options.filter ?? "all";
    const skip = Math.max(0, options.skip ?? 0);
    const limit = Math.max(1, Math.min(120, options.limit ?? 60));
    // The titles the local half draws, so a media-server record of one of them is not drawn a
    // second time. Only those: a star the local half leaves out, such as a catalogue star a
    // child without catalogue browsing cannot open, must not hide the media server's own.
    const starredTitles = options.drawnStars ?? new Set<string>();
    const entries = await favoritesEntries(req, { ...options, drawnStars: starredTitles });
    if (filter === "remote") {
      const remote = await remoteFavorites(req, skip, limit, options.onHome === true, starredTitles);
      if (!remote) return { items: [], total: 0, pending: false, partial: true };
      const enriched = await enrichFavoriteArtwork(req, remote.items);
      if (!remoteStillCurrent(remote)) return { items: [], total: 0, pending: false, partial: true };
      return {
        items: enriched.map((item) => publicFavoriteItem(item)),
        total: remote.total,
        pending: false,
        ...(remote.partial ? { partial: true } : {}),
      };
    }
    // The two title filters read the media server's own stars too: one call for every card, kept
    // by the kind of item, and merged with the local half the way `all` merges them.
    if (filter === "movies" || filter === "series") {
      const wanted = filter === "movies" ? "movie" : "series";
      const local = await Promise.all(entries.map((entry) => describeFavorite(req, entry)));
      const described = local.filter((item): item is FavoriteItem => item !== undefined);
      const remote = await remoteFavorites(req, 0, REMOTE_FAVORITE_LIMIT, options.onHome === true, starredTitles);
      const remoteItems = (remote?.items ?? []).filter((item) =>
        wanted === "movie" ? item.itemType === "movie" : item.itemType === "series" || item.itemType === "episode");
      const merged = [...described, ...remoteItems];
      const page = merged.slice(skip, skip + limit);
      const enriched = await enrichFavoriteArtwork(req, page);
      const current = remoteStillCurrent(remote);
      const items = current ? enriched : enriched.filter((item) => item.kind !== "remote");
      const remoteCount = current ? remoteItems.length : 0;
      return {
        items: items.map((item) => publicFavoriteItem(item)),
        total: described.length + remoteCount,
        pending: pendingIn(items),
        ...(remote === undefined || !current ? { partial: true } : {}),
      };
    }
    // Every entry is described before the slice, so `total` counts only what can be returned:
    // a key the disk no longer answers cannot make a page repeat or stall the "load more".
    const local = (await Promise.all(entries.map((entry) => describeFavorite(req, entry))))
      .filter((item): item is FavoriteItem => item !== undefined);
    if (filter !== "all" || options.remote === false) {
      const items = await enrichFavoriteArtwork(req, local.slice(skip, skip + limit));
      return { items: items.map((item) => publicFavoriteItem(item)), total: local.length, pending: pendingIn(items) };
    }
    // The local stars lead the page and the media server's fill what is left of it. The remote
    // slice starts past the local entries the request already asked for, so a page boundary
    // never repeats a card or drops the local tail; a page the local half already fills asks
    // the server for one row alone, which is enough for `total`.
    const page = local.slice(skip, skip + limit);
    const remote = await remoteFavorites(req, Math.max(0, skip - local.length), page.length < limit ? limit : 1, options.onHome === true, starredTitles);
    if (!remote) {
      const items = await enrichFavoriteArtwork(req, page);
      return { items: items.map((item) => publicFavoriteItem(item)), total: local.length, pending: pendingIn(items), partial: true };
    }
    const merged = [...page, ...remote.items.slice(0, Math.max(0, limit - page.length))];
    const enriched = await enrichFavoriteArtwork(req, merged);
    const current = remoteStillCurrent(remote);
    const items = current ? enriched : enriched.filter((item) => item.kind !== "remote");
    return {
      items: items.map((item) => publicFavoriteItem(item)),
      total: local.length + (current ? remote.total : 0),
      pending: pendingIn(items),
      ...(remote.partial || !current ? { partial: true } : {}),
    };
  };
  /** One Favourites list for every signed-in account: its own library stars first (newest
   *  star first by the stored order, because a library star carries no time) and then the
   *  catalogue stars with no local copy (newest `addedAt` first). A catalogue star whose
   *  identified local copy exists folds into that copy, which then answers both filters. */
  app.get("/api/favorites", asyncRoute(async (req, res) => {
    const revision = req.query.offline === "1" && !currentUser(req)?.child ? starRevision(req, dataOf(req)) : undefined;
    const page = await favoritesPage(req, {
      filter: parseFavoriteFilter(req.query.filter),
      skip: Math.max(0, Number(req.query.skip) || 0),
      limit: Math.max(1, Math.min(120, Number(req.query.limit) || 60)),
    });
    res.json(revision ? { ...page, membershipRevision: revision } : page);
  }));

  const libraryResumeItems = async (req: express.Request, options: ResumeRowOptions = {}): Promise<ResumePage> => {
    const data = dataOf(req);
    const favorites = new Set(data.favorites);
    const query = String(req.query.query ?? "").trim().toLocaleLowerCase();
    const viewer = viewerOf(currentUser(req));
    const libraries = store.libraries();
    const records = metaStore.qualifiedMeta();
    const units = await libraryUnits();
    // A bound file's position is stored under its title, with the file as the row's `path`: that
    // row is still the file's own, so the library lists it as long as the file stands for it.
    const entries = Object.entries(progressOf(data)).filter(([key, entry]) =>
      (key.startsWith("file:") || (Boolean(entry.path) && isVideo(posixBase(entry.path!))))
      && Boolean(entry.path) && showsInContinueWatching(entry.path!, libraries)
      && (!options.onHome || showsOnHome(entry.path!, libraries)) && pathVisible(entry.path!, viewer, libraries));
    const described = await Promise.all(entries.map(async ([stored, entry]) => {
      const item = await describeLibraryPath(entry.path!);
      if (!item || item.kind !== "file") return [];
      if (!stored.startsWith("file:")
        && titleProgressKey(entry.path!, records, units, { season: item.season, episode: item.episode })?.key !== stored) return [];
      // `describePath` answers library-relative, and the row already knows which library it
      // came from. Qualifying it through the single-library shim instead asks an install with
      // two of them a question it cannot answer, and the whole resume row returns 400.
      const libraryId = libraryOfKey(entry.path!).library.id;
      const key = libraryPath(libraryId, item.path);
      // The binding sits on the show's folder, so two season folders of one show answer with the
      // same key and the grouping below turns them into a single tile.
      const bound = await knownEntryForPath(libraryKey(key), records, () => units);
      const series = bound?.record.type === "series"
        ? { key: bound.key === key ? `series:${bound.record.id}` : bound.key, id: bound.record.id, name: bound.record.name }
        : undefined;
      const seriesPath = series && bound?.key !== key && parseLibraryPath(bound!.key)?.relative
        ? wirePath(bound!.key)
        : undefined;
      // A film gets no series key: that grouping would fold two films sharing a folder into one.
      const identity: ResumeIdentity | undefined = series
        ? { type: "series", id: series.id }
        : bound?.record.type === "movie" ? { type: "movie", id: bound.record.id } : undefined;
      return [{ ...item, path: wirePath(key), label: entry.title || item.label, modified: entry.updatedAt,
        progress: { position: entry.position, duration: entry.duration }, favorite: favorites.has(key),
        seriesKey: series?.key,
        ...(seriesPath ? { seriesPath } : {}),
        // A film's file has no series status: only a file outside every film unit gets the show's id.
        ...(identity ? { identity }
          : unitFor(libraryKey(key), units)?.kind === "movie" ? {} : { localTitle: localSeriesId(libraryKey(key), units) }),
        ...(series?.name ? { series: { name: series.name } } : {}) }];
    }));
    // One tile per show before the filters, the sort and the slice, so `total` and the paging
    // both count what the interface can open.
    const items = groupResumeRows(described.flat())
      .filter((item) => (!query || item.label.toLocaleLowerCase().includes(query)) && (req.query.favorites !== "1" || item.favorite));
    const sorts = new Set(["name", "added", "size", "random"]);
    const sort = sorts.has(String(req.query.sort)) ? String(req.query.sort) as "name" : "added";
    const ordered = sortFiles(items, sort, req.query.order !== "asc", String(req.query.seed ?? ""));
    const skip = Math.max(0, options.skip ?? (Number(req.query.skip) || 0));
    // The public `/api/library/resume` ceiling is 120; an internal caller may hand the merge
    // every file candidate it asked for, so the merged list can page past that bound.
    const limit = options.limit !== undefined
      ? Math.max(1, Math.min(HOME_RESUME_FILE_LIMIT, options.limit))
      : Math.max(1, Math.min(120, Number(req.query.limit) || 60));
    const page = await Promise.all(ordered.slice(skip, skip + limit).map(async (item) => {
      const key = libraryKey(item.path);
      const art = await locateFileArtwork(key);
      if (!art) scheduleFileArtwork(key);
      const wide = await locateFileArtwork(key, "wide");
      if (!wide) scheduleFileArtwork(key, "wide");
      const { item: withMeta, backfill } = await attachBrowseMeta(item, prefsOf(req).uiLanguage);
      return { ...withMeta, poster: await thumbUrl("path", item.path, art), wide: await thumbUrl("path", item.path, wide, "wide"), backfill };
    }));
    return { items: page, total: ordered.length, pending: page.some((item) => !item.poster || !item.wide || item.backfill) };
  };
  app.get("/api/library/resume", asyncRoute(async (req, res) => {
    const result = await libraryResumeItems(req);
    res.json({ path: ":resume", items: result.items.map(({ backfill: _backfill, seriesKey: _seriesKey, seriesPath: _seriesPath, identity: _identity, localTitle: _localTitle, ...item }) => item), total: result.total, pending: result.pending });
  }));

  app.get("/api/library/favorites", asyncRoute(async (req, res) => {
    const sorts = new Set(["name", "added", "size", "random"]);
    const sort = sorts.has(String(req.query.sort)) ? String(req.query.sort) as "name" : "name";
    const viewer = viewerOf(currentUser(req));
    const libraries = store.libraries();
    const described = await Promise.all(dataOf(req).favorites.filter((stored) => pathVisible(stored, viewer, libraries) && showsInFavorites(stored, libraries)).map(async (stored) => {
      const item = await describeLibraryPath(stored, { stale: true });
      return item && { ...item, path: wirePath(libraryKey(stored)) };
    }));
    // Paths that disappeared meanwhile are skipped but not dropped from the list:
    // the disk may be temporarily unavailable, and losing favourites over that is worse.
    const present = described.filter(Boolean) as NonNullable<typeof described[number]>[];
    const mixed = present.map((item) => ({
      ...item, label: item.kind === "folder" ? item.name : item.label,
    }));
    const ordered = sortFiles(mixed, sort, req.query.order === "desc", String(req.query.seed ?? ""));
    const skip = Math.max(0, Number(req.query.skip) || 0);
    const limit = Math.max(1, Math.min(120, Number(req.query.limit) || 60));
    const page = await Promise.all(ordered.slice(skip, skip + limit).map(async (item) => {
      const key = libraryKey(item.path);
      const { poster: art, wide } = item.kind === "folder"
        ? await locateFolderArtworkPair(key)
        : { poster: await locateFileArtwork(key), wide: await locateFileArtwork(key, "wide") };
      if (!art) (item.kind === "folder" ? scheduleFolderArtwork : scheduleFileArtwork)(key);
      if (!wide) (item.kind === "folder" ? scheduleFolderArtwork : scheduleFileArtwork)(key, "wide");
      const poster = await thumbUrl(item.kind === "folder" ? "dir" : "path", item.path, art);
      const wideUrl = await thumbUrl(item.kind === "folder" ? "dir" : "path", item.path, wide, "wide");
      const { item: withMeta, backfill } = await attachBrowseMeta(item, prefsOf(req).uiLanguage);
      return { ...withMeta, favorite: true, poster, wide: wideUrl, backfill };
    }));
    res.json({ path: ":favorites", items: page.map(({ backfill: _backfill, ...item }) => item), total: ordered.length, pending: page.some((item) => !item.poster || !item.wide || item.backfill) });
  }));

  const droppedTitles = (req: express.Request): Map<string, string> => {
    const all = titleStatusOf(dataOf(req));
    const index = droppedIndex(all);
    for (const [key, entry] of Object.entries(all)) {
      if (entry.status !== "dropped") continue;
      const type = key.startsWith("movie:") ? "movie" : key.startsWith("series:") ? "series" : undefined;
      if (!type) continue;
      for (const id of entry.ids) {
        const identity = titleIdentity(type, id);
        for (const alias of [identity.canonical, ...identity.aliases]) {
          const aliasKey = titleStatusKey(type, alias);
          const current = index.get(aliasKey);
          if (!current || Date.parse(entry.updatedAt) > Date.parse(current)) index.set(aliasKey, entry.updatedAt);
        }
      }
    }
    return index;
  };

  const favoriteTitles = async (req: express.Request): Promise<{ items: NamedTitle[]; partial: boolean }> => {
    const drawnStars = new Set<string>();
    const entries = await favoritesEntries(req, { drawnStars });
    const remote = await remoteFavorites(req, 0, REMOTE_FAVORITE_LIMIT, false, drawnStars);
    const records = metaStore.qualifiedMeta(), units = await libraryUnits();
    const own = entries.flatMap((entry): NamedTitle[] => {
      if (entry.kind === "catalog") {
        const poster = entry.poster ? images.proxied(entry.poster) : undefined;
        return entry.type === "movie" || entry.type === "series"
          ? [{ type: entry.type, id: entry.id, name: entry.name, ...(poster ? { poster } : {}) }] : [];
      }
      const record = entry.title ? favoriteIdentity(entry.key, records, units)?.record : undefined;
      return entry.title ? [{ ...entry.title, name: record?.name || posixBase(entry.key), ...(record?.year ? { year: record.year } : {}) }] : [];
    });
    const current = remote && remoteStillCurrent(remote);
    const theirs = (current ? remote.items : []).flatMap((item): NamedTitle[] =>
      item.identity && item.itemType !== "episode" ? [{ ...item.identity, name: item.title, ...(item.poster ? { poster: item.poster } : {}) }] : []);
    return { items: [...own, ...theirs], partial: !current || remote.partial || remote.total > remote.items.length };
  };

  return { favoriteTitles, recordProgress, progressRows, unwatchFiles, libraryResumeItems, titleArtwork, favoritesPage, pathVisible, titleStatusOfIds, droppedTitles, drawnStarKeys: async (req) => {
    const drawn = new Set<string>();
    await favoritesEntries(req, { onHome: true, drawnStars: drawn });
    return [...drawn];
  } };
}
