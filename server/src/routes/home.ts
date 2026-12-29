import type express from "express";
import { watchedUpTo } from "../progress-series.js";
import { remoteArtworkPath } from "../media-server-types.js";
import type { ArtShape } from "../artwork.js";
import { BecauseCache, becauseCards, becauseSources } from "../because.js";
import { watchedFilmIds } from "../watched-films.js";
import { parseWatchedItemKey, watchedFloorsOf, watchedItemsOf } from "../watch-history.js";
import { messageKeyOf } from "../errors.js";
import type { FavoriteCatalogItem, FavoriteLibraryItem } from "../favorites.js";
import type { Follow, NewEpisode } from "../follows.js";
import { images } from "../images.js";
import { allowedAddons, homeOrderFor, orderedForUser, storeOrderSource } from "../addons.js";
import { HomeCatalogCache, homeCatalogOfferings, homeCatalogTargets, type HomeCatalogTarget } from "../home-catalogs.js";
import {
  HOME_BECAUSE_DEADLINE_MS, HOME_BUILTIN_LABELS, HOME_BUILTIN_ROWS, HOME_CANDIDATES, HOME_LOOKUP_DEADLINE_MS, HOME_MARKER_LIMIT, HOME_RESUME_FILE_LIMIT, HOME_ROW_LIMIT, HOME_SPOTLIGHT_LIMIT, HOME_TITLE_PAIR_LOOKUPS,
  arrangeHomeRows, boundCards, homeCatalogRowId, homeFeedSelectionKey, homeFilterRowId, homeListRowId, homeRowOrder, mergeResume, parseHomeLayout,
  parseResumeFilter, resumePage, tmdbIdOfIdentity,
  type HomeCard, type HomeFilterRow, type HomeLayout, type HomeLayoutEntry, type HomeLayoutResponse, type HomeOrderEntry as WebHomeOrderEntry, type HomeResponse, type HomeRow, type HomeRowError, type HomeRowId,
  withEpisodeNaming, type BuiltinHomeRowId, type RemoteHomeCard, type ResumeCard, type ResumeCatalogueItem, type ResumeFileItem, type ResumeIdentity, type ResumeSources,
} from "../home.js";
import { libraryFor, libraryPath, libraryPathOpen, libraryVisible, parseLibraryPath, posixBase, showsInContinueWatching, showsInFavorites, showsOnHome, type LibraryRecord, type Viewer } from "../libraries.js";
import { isPathWithin, isVideo, type BrowseItem } from "../library.js";
import type { LibraryRights } from "../library-rights.js";
import type { LibraryMetaStore } from "../library-meta-store.js";
import { artworkBindingKey, knownEntryForPath, type LibraryMetaRecord, type TitleUnit } from "../library-match.js";
import type { LibrarySeenStore } from "../library-seen.js";
import { itemAvailability, itemVisible, listPoster, readableBy, sortItems, type ListStore, type StoredList, type StoredListItem } from "../lists.js";
import type { ListSync } from "../list-sync.js";
import type { MediaServerAuthority } from "../media-server-manager.js";
import type { MediaServerPersonal, RemoteCards } from "../media-server-personal.js";
import { isMediaServerKind, type MediaServerKind, type PublicRemoteLibrary } from "../media-server-types.js";
import type { StoredProgress, UserPrefs, WatchedMarker } from "../store.js";
import type { TmdbConfig } from "../tmdb.js";
import type { TitleFactsStore } from "../title-facts.js";
import type { UserData, UserRecord } from "../users.js";
import type { MetaItem } from "../types.js";
import { asyncRoute, routeDisconnectSignal, viewerOf, type RouteContext } from "./context.js";
import type { NamedTitle, PersonalApi } from "./personal.js";
import { startedTitles } from "../started-titles.js";
import { titleStatusKey } from "../title-status.js";

/** One finished job as `completedJobs()` hands it out; the rest of the queue record is not
 *  read here. */
export interface CompletedJobView {
  id: string;
  title: string;
  ownerUserId?: string;
  status: string;
  target: string;
  completedAt?: string;
}

/** One pending library proposal as the curate route serialises it; Home reads the candidate
 *  it names and nothing else. */
export interface HomeSuggestion {
  key: string;
  label: string;
  libraryId: string;
  library: string;
  path: string;
  suggestion: { name: string; year?: number; poster?: string };
}

/** Tonight picks this many cards, drawn from a slightly larger hash-ordered pool so a file
 *  that vanished since the scan does not shorten the row. */
const TONIGHT_CARDS = 12;
const TONIGHT_SPARES = 6;

/** Favourites keeps both halves present: up to this many remote cards and this many local
 *  cards, with whatever is left over topping the row up to its bound. */
const HOME_FAVORITE_SHARE = 10;
const LIST_REMOTE_TTL_MS = 10 * 60_000;
const LIST_REMOTE_CACHE_LIMIT = 500;
const LIST_REMOTE_CONCURRENCY = 2;

/** A card projection and the authority it was built for, re-checked before its JSON leaves. */
interface RowProof { authority: MediaServerAuthority; cards: RemoteCards }

/** A title at or past this share of its duration counts as finished, so Tonight does not top
 *  up from it. The same threshold `POST /api/progress` uses to forget a position. */
const PROGRESS_DONE = 0.94;

export interface HomeOrderEntry {
  id: HomeRowId;
  kind: "builtin" | "feed" | "list" | "filter";
  /** The name the web draws: the feed / list / filter name. Absent for built-in rows. */
  title?: string;
  /** Feed rows only: the addon catalogue behind the row. */
  feed?: { addonKey: string; type: string; catalogId: string };
}

export interface HomeBuilder {
  /** The request account's visible Home rows in Home order. Builds nothing, fetches nothing. */
  order(req: express.Request): HomeOrderEntry[];
  /** One row of that order built exactly as `/api/home` builds it (episode naming applied,
   *  remote proofs asserted, `requireAccess(req)` at the end). `undefined` for an id not in
   *  the visible order. With `remote: false` no media-server lookup runs at all. */
  row(req: express.Request, res: express.Response, id: HomeRowId, options: { remote: boolean }): Promise<HomeRow | undefined>;
  /** What the account has begun, newest first, as `/api/resume` lists it and only what the catalogue knows. */
  startedTitles(req: express.Request): Promise<{ items: NamedTitle[]; partial: boolean }>;
}

export interface HomeDeps extends RouteContext {
  lists: ListStore;
  listSync?: ListSync;
  listLocalTitles(viewer: Viewer): ReadonlyMap<string, string>;
  remoteLibraries(req: express.Request): Promise<PublicRemoteLibrary[]>;
  matchingItems(
    authority: MediaServerAuthority,
    libraryId: string,
    type: "movie" | "series",
    catalogId: string,
    signal?: AbortSignal,
  ): Promise<Array<{ id: string }>>;
  personal: PersonalApi;
  nestedHidden(library: LibraryRecord, relative: string, viewer: Viewer | undefined): boolean;
  /** The account's own verified media-server cards, and the proof a projection re-checks. */
  remotePersonal: MediaServerPersonal;
  /** The media-server authority for the request, built the way the media-server routes build it. */
  authorityOf(req: express.Request): MediaServerAuthority;
  completedJobs(): CompletedJobView[];
  /** The owner's unseen episodes, read exactly the way `GET /api/follows/new-episodes` reads them. */
  newEpisodes(ownerUserId: string, watched: (metaId: string) => { season: number; episode: number } | undefined, include?: (follow: Follow) => boolean): NewEpisode[];
  describeLibraryPath(key: string, read?: { stale?: boolean }): Promise<BrowseItem | undefined>;
  locateFileArtwork(key: string, shape?: ArtShape): Promise<string | undefined>;
  locateFolderArtworkPair(key: string): Promise<{ poster: string | undefined; wide: string | undefined }>;
  thumbUrl(param: "path" | "dir" | "key", value: string, art: string | undefined, shape?: ArtShape): Promise<string | undefined>;
  scheduleFileArtwork(key: string, shape?: ArtShape): void;
  scheduleFolderArtwork(key: string, shape?: ArtShape): void;
  wirePath(key: string): string;
  prefsOf(req: express.Request): UserPrefs;
  /** Qualifies a wire path: a row's `path` travels relative while one library is configured. */
  libraryKey(value: string): string;
  dataOf(req: express.Request): UserData;
  markersOf(data: UserData): Record<string, WatchedMarker>;
  progressOf(data: UserData): Record<string, StoredProgress>;
  metaStore: LibraryMetaStore;
  libraryUnits(options?: { stale?: boolean }): Promise<TitleUnit[]>;
  facts?: TitleFactsStore;
  tmdbOf?: (kind: "movie" | "series", imdb: string) => number | null | undefined;
  hasTmdbKey?: () => boolean;
  /** The first-seen index: the times this app met each library file, not the file's own dates. */
  seen: LibrarySeenStore;
  rights: Pick<LibraryRights, "may">;
  suggestionRows(libraryId?: string): Promise<HomeSuggestion[]>;
  /** Injectable for route tests; production reads the selected catalog from its addon. */
  homeCatalog?(addon: import("../types.js").AddonRecord, type: string, catalogId: string, extras: Record<string, string | number>): Promise<MetaItem[]>;
  /** The addon shelves' memory; production shares it with the warm-up that fills it. */
  homeCatalogs?: HomeCatalogCache;
  /** Injected so the tonight seed is testable without a real date. */
  now?: () => number;
  /** Tests inject a few milliseconds instead of waiting the real deadline out. */
  homeLookupDeadlineMs?: number;
  /** The IMDb id a TMDB id is already known to stand for, read from the shared id map. */
  imdbOfTmdb?: (type: "movie" | "series", tmdbId: number) => string | null | undefined;
  /** Asks TMDB once for the IMDb id behind a TMDB id the map does not know yet; the answer lands
   *  in the same map. */
  learnImdbOfTmdb?: (type: "movie" | "series", tmdbId: number) => Promise<unknown>;
  because?: { cache: BecauseCache; config(language: string): TmdbConfig | undefined };
  /** Tests inject a few milliseconds instead of waiting the real deadline out. */
  becauseDeadlineMs?: number;
}

const ALL_ROWS: BuiltinHomeRowId[] = [...HOME_BUILTIN_ROWS];

/** The row asks the index for more than it draws, so a file that vanished since the walk does
 *  not shorten it, and it never reads the disk for more than this many keys. */
const RECENT_CANDIDATES = 60;

const requestedRows = (
  raw: unknown,
  catalogRows: Map<HomeRowId, HomeCatalogTarget>,
  listRows: ReadonlyMap<HomeRowId, StoredList>,
  filterRows: ReadonlyMap<HomeRowId, HomeFilterRow>,
): HomeRowId[] => {
  if (raw === undefined) return [...ALL_ROWS.filter((id) => id !== "because"), ...catalogRows.keys(), ...listRows.keys(), ...filterRows.keys()];
  const value = Array.isArray(raw) ? raw.join(",") : String(raw);
  const wanted = new Set(value.split(",").map((entry) => entry.trim()).filter(Boolean));
  return [
    ...ALL_ROWS.filter((id) => wanted.has(id)),
    ...[...catalogRows.keys()].filter((id) => wanted.has(id)),
    ...[...listRows.keys()].filter((id) => wanted.has(id)),
    ...[...filterRows.keys()].filter((id) => wanted.has(id)),
  ];
};

const rowError = (error: unknown): HomeRowError => ({
  error: error instanceof Error ? error.message : String(error),
  ...(typeof (error as { code?: unknown })?.code === "string" ? { code: (error as { code: string }).code } : {}),
  ...(messageKeyOf(error) ? { messageKey: messageKeyOf(error)! } : {}),
});

/** FNV-1a, over the seed and the key together. Deterministic, so the same request on the
 *  same day orders a row the same way; the shuffle query only changes the seed. */
const seedHash = (value: string): number => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x7feb352d);
  hash ^= hash >>> 15;
  hash = Math.imul(hash, 0x846ca68b);
  hash ^= hash >>> 16;
  return hash >>> 0;
};

const hashTop = (seed: string, keys: string[], limit: number): string[] => {
  const kept: Array<{ key: string; hash: number }> = [];
  for (const key of keys) {
    const entry = { key, hash: seedHash(`${seed}:${key}`) };
    let at = kept.length;
    while (at > 0) {
      const previous = kept[at - 1]!;
      if (previous.hash < entry.hash || (previous.hash === entry.hash && previous.key.localeCompare(entry.key) <= 0)) break;
      at -= 1;
    }
    if (at < limit) {
      kept.splice(at, 0, entry);
      if (kept.length > limit) kept.pop();
    }
  }
  return kept.map((entry) => entry.key);
};

const shuffleOf = (raw: unknown): number => {
  const value = Math.trunc(Number(Array.isArray(raw) ? raw[0] : raw));
  return Number.isFinite(value) ? Math.min(99, Math.max(0, value)) : 0;
};

export function registerHomeRoutes(app: express.Application, deps: HomeDeps): HomeBuilder {
  const { store, currentUser, requireAccess, lists, listSync, listLocalTitles, remoteLibraries, matchingItems, personal, nestedHidden, remotePersonal, authorityOf, completedJobs, newEpisodes, describeLibraryPath, libraryKey, libraryUnits, locateFileArtwork, locateFolderArtworkPair, thumbUrl, scheduleFileArtwork, scheduleFolderArtwork, wirePath, prefsOf, dataOf, markersOf, progressOf, metaStore, facts, tmdbOf, hasTmdbKey, seen, rights, suggestionRows, now = Date.now, homeLookupDeadlineMs = HOME_LOOKUP_DEADLINE_MS, becauseDeadlineMs = HOME_BECAUSE_DEADLINE_MS, imdbOfTmdb, learnImdbOfTmdb } = deps;
  /** The other id a film is known by, for the watched-film set's unwatched rows. */
  const filmAliases = (id: string): string[] => {
    const tmdb = /^tmdb:([1-9]\d*)$/.exec(id);
    if (tmdb) {
      const imdb = imdbOfTmdb?.("movie", Number(tmdb[1]));
      return typeof imdb === "string" ? [imdb] : [];
    }
    const known = /^tt\d+$/.test(id) ? tmdbOf?.("movie", id) : undefined;
    return typeof known === "number" ? [`tmdb:${known}`] : [];
  };
  const orderSource = storeOrderSource(store);
  const remoteDisabled = new WeakMap<express.Request, true>();
  const remoteIsDisabled = (req: express.Request): boolean => remoteDisabled.get(req) === true;

  /** A key the caller may open now: its library is still configured, switched on and granted.
   *  `pathVisible` covers the removed and the lost-grant case; the enabled switch is Home's.
   *  A key with no library id is the single-library pass-through and stays visible. */
  const pathOpen = (key: string, viewer: Viewer, libraries: LibraryRecord[]): boolean => {
    if (!libraryPathOpen(key, viewer, libraries)) return false;
    const parsed = parseLibraryPath(key);
    if (!parsed) return libraries.length !== 1 || !nestedHidden(libraries[0]!, key, viewer);
    const library = libraryFor(libraries, parsed.libraryId);
    return Boolean(library && !nestedHidden(library, parsed.relative, viewer));
  };

  /** A key whose owning library can still be shown on Home: switched on and reachable. A key
   *  no library claims -- an unqualified one, or one whose library is gone -- is left to the
   *  caller's own rules, which keep it. */
  const libraryOnHome = (key: string, libraries: LibraryRecord[]): boolean => {
    const parsed = parseLibraryPath(key);
    if (!parsed) return true;
    const library = libraryFor(libraries, parsed.libraryId);
    // A path whose library record is already gone keeps the showsOnHome answer.
    // Enabled and reachable are checked only for a library that is still here.
    if (!library) return true;
    return library.enabled && !library.unreachable;
  };

  const fileArtwork = async (key: string, relative: string) => {
    const art = await locateFileArtwork(key);
    if (!art) scheduleFileArtwork(key);
    const wide = await locateFileArtwork(key, "wide");
    if (!wide) scheduleFileArtwork(key, "wide");
    return { poster: await thumbUrl("path", relative, art), wide: await thumbUrl("path", relative, wide, "wide") };
  };

  const folderArtwork = async (key: string, relative: string) => {
    const { poster: art, wide } = await locateFolderArtworkPair(key);
    if (!art) scheduleFolderArtwork(key);
    if (!wide) scheduleFolderArtwork(key, "wide");
    return { poster: await thumbUrl("dir", relative, art), wide: await thumbUrl("dir", relative, wide, "wide") };
  };

  const titleCards = async (
    req: express.Request,
    // An entry may list several copies of one title: the first that exists makes the card.
    ordered: ReadonlyArray<string | readonly string[]>,
    records: ReturnType<LibraryMetaStore["qualifiedMeta"]>,
    limit: number,
  ): Promise<HomeCard[]> => {
    const described = await Promise.all(ordered.map(async (entry) => {
      for (const key of typeof entry === "string" ? [entry] : entry) {
        const item = await describeLibraryPath(key);
        if (item && item.kind !== "series") return { key, item };
      }
      return undefined;
    }));
    const present = described
      .filter((entry): entry is NonNullable<typeof entry> => entry !== undefined)
      .slice(0, limit);
    const titleArtworkDeadline = Date.now() + homeLookupDeadlineMs;
    return mapBounded(present, 4, async ({ key, item }) => {
      const record = records[key];
      const relative = wirePath(key);
      const { poster, wide } = item.kind === "folder" ? await folderArtwork(key, relative) : await fileArtwork(key, relative);
      const identity: ResumeIdentity | undefined = record && record.id !== "" && (record.type === "movie" || record.type === "series")
        ? { type: record.type, id: record.id }
        : undefined;
      const titleArt = identity
        ? await personal.titleArtwork(req, identity, {
          ...(artworkBindingKey({ key, record }, identity) ? { boundKey: key } : {}),
          deadlineMs: Math.max(0, titleArtworkDeadline - Date.now()),
        })
        : {};
      return {
        kind: "tonight", key, path: relative, itemKind: item.kind,
        label: record?.name || (item.kind === "folder" ? item.name : item.label),
        ...(record?.year ? { year: record.year } : {}),
        ...(titleArt.poster ?? poster ? { poster: titleArt.poster ?? poster } : {}),
        ...(titleArt.wide ?? wide ? { wide: titleArt.wide ?? wide } : {}),
        ...(record && record.id !== "" && (record.type === "movie" || record.type === "series")
          ? { title: { type: record.type, id: record.id } } : {}),
        libraryId: parseLibraryPath(key)?.libraryId ?? "",
      } satisfies HomeCard;
    });
  };

  const mapBounded = async <T, R>(items: T[], limit: number, work: (item: T, index: number) => Promise<R>): Promise<R[]> => {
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
  };

  interface ListRemoteState {
    libraries: PublicRemoteLibrary[];
    enabled: ReadonlySet<string>;
    providers: ReadonlyMap<string, MediaServerKind>;
  }

  const listRemoteStates = new WeakMap<express.Request, Promise<ListRemoteState>>();
  const listRemoteState = (req: express.Request): Promise<ListRemoteState> => {
    if (remoteIsDisabled(req)) {
      return Promise.resolve({ libraries: [], enabled: new Set(), providers: new Map() });
    }
    const remembered = listRemoteStates.get(req);
    if (remembered) return remembered;
    const loading = remoteLibraries(req).then((all) => {
      const libraries = all
        .filter((library) => library.enabled)
        .sort((left, right) => left.order - right.order || left.id.localeCompare(right.id));
      const providers = new Map<string, MediaServerKind>();
      for (const library of libraries) {
        if (isMediaServerKind(library.provider)) {
          providers.set(library.id, library.provider);
        }
      }
      return { libraries, enabled: new Set(libraries.map((library) => library.id)), providers };
    });
    listRemoteStates.set(req, loading);
    return loading;
  };

  interface ListRemoteCacheEntry {
    at: number;
    itemId?: string;
  }

  const listRemoteCache = new Map<string, ListRemoteCacheEntry>();
  const cachedListRemote = (key: string): ListRemoteCacheEntry | undefined => {
    const entry = listRemoteCache.get(key);
    if (!entry) return undefined;
    if (now() - entry.at < LIST_REMOTE_TTL_MS) {
      listRemoteCache.delete(key);
      listRemoteCache.set(key, entry);
      return entry;
    }
    listRemoteCache.delete(key);
    return undefined;
  };
  const rememberListRemote = (key: string, itemId: string | undefined): void => {
    listRemoteCache.delete(key);
    listRemoteCache.set(key, { at: now(), ...(itemId ? { itemId } : {}) });
    if (listRemoteCache.size <= LIST_REMOTE_CACHE_LIMIT) return;
    const oldest = listRemoteCache.keys().next().value;
    if (oldest !== undefined) listRemoteCache.delete(oldest);
  };

  const listCardKey = (list: StoredList, item: StoredListItem) =>
    `list:${list.id}:${item.type}:${item.titleId}`;

  const listCardBase = (
    list: StoredList,
    item: StoredListItem,
    available: Array<"local" | MediaServerKind>,
  ) => ({
    kind: "list-title" as const,
    key: listCardKey(list, item),
    type: item.type,
    id: item.titleId,
    name: item.name,
    title: item.name,
    ...(item.poster ? { poster: images.proxied(item.poster) } : {}),
    ...(item.year ? { year: item.year } : {}),
    available,
  });

  const childLocalCard = (
    list: StoredList,
    item: StoredListItem,
    bindingKey: string,
    remote: ListRemoteState,
  ): HomeCard | undefined => {
    const parsed = parseLibraryPath(bindingKey);
    if (!parsed) return undefined;
    const available = itemAvailability(item, new Map([[`${item.type}:${item.titleId}`, bindingKey]]), remote.providers);
    return {
      ...listCardBase(list, item, available),
      local: {
        path: wirePath(bindingKey),
        itemKind: isVideo(posixBase(bindingKey)) ? "file" : "folder",
        libraryId: parsed.libraryId,
      },
    };
  };

  const remoteCard = (
    req: express.Request,
    viewer: Viewer,
    list: StoredList,
    item: StoredListItem,
    remote: ListRemoteState,
    localTitles: ReadonlyMap<string, string>,
    signal: AbortSignal,
  ): Promise<HomeCard | undefined> => {
    const authority = authorityOf(req);
    const libraries = remote.libraries.filter((library): library is PublicRemoteLibrary & { provider: MediaServerKind } =>
      isMediaServerKind(library.provider) && item.origins.remote.includes(library.id));
    const lookup = async (): Promise<HomeCard | undefined> => {
      for (const library of libraries) {
        const cacheKey = `${viewer.id}\0${library.id}\0${item.type}:${item.titleId}`;
        const cached = cachedListRemote(cacheKey);
        if (cached) {
          if (cached.itemId) {
            return {
              ...listCardBase(list, item, itemAvailability(item, localTitles, remote.providers)),
              remote: {
                provider: library.provider,
                libraryId: library.id,
                itemId: cached.itemId,
                itemType: item.type,
              },
            };
          }
          continue;
        }
        try {
          const matched = await matchingItems(authority, library.id, item.type, item.titleId, signal);
          if (signal.aborted) return undefined;
          const itemId = matched[0]?.id;
          rememberListRemote(cacheKey, itemId);
          if (!itemId) continue;
          return {
            ...listCardBase(list, item, itemAvailability(item, localTitles, remote.providers)),
            remote: {
              provider: library.provider,
              libraryId: library.id,
              itemId,
              itemType: item.type,
            },
          };
        } catch {
          if (signal.aborted) return undefined;
          return undefined;
        }
      }
      return undefined;
    };
    return lookup();
  };

  const localOnlyCards = (
    list: StoredList,
    items: StoredListItem[],
    localTitles: ReadonlyMap<string, string>,
  ): HomeCard[] => items.flatMap((item) => {
    const bindingKey = localTitles.get(`${item.type}:${item.titleId}`);
    if (!bindingKey) return [];
    const parsed = parseLibraryPath(bindingKey);
    if (!parsed) return [];
    const available = itemAvailability(item, localTitles, new Map());
    return [{
      ...listCardBase(list, item, available),
      local: {
        path: wirePath(bindingKey),
        itemKind: isVideo(posixBase(bindingKey)) ? "file" : "folder",
        libraryId: parsed.libraryId,
      },
    }];
  });

  const listTitleRow = async (
    req: express.Request,
    res: express.Response,
    viewer: Viewer,
    list: StoredList,
    child: boolean,
  ): Promise<HomeRow> => {
    if (!child) listSync?.scheduleIfDue(list);
    const localTitles = listLocalTitles(viewer);
    const own = currentUser(req)?.id === list.ownerId;
    const items = sortItems(lists.items(list.id), list.sort).map((item) => ({ ...item, poster: listPoster(item, own) }));
    if (!child) {
      const remote = await listRemoteState(req);
      const visible = items.filter((item) => itemVisible(item, { child: false }, localTitles, remote.enabled));
      return {
        status: "ok",
        items: visible.slice(0, HOME_ROW_LIMIT).map((item): HomeCard => {
          const card = listCardBase(list, item, itemAvailability(item, localTitles, remote.providers));
          // A title only a media server holds stays tied to those libraries, so a reader that
          // checks access again later (the TV) can tell when it is gone.
          if (item.origins.catalog || localTitles.has(`${item.type}:${item.titleId}`)) return card;
          return { ...card, remoteOrigins: item.origins.remote.filter((id) => remote.enabled.has(id)) };
        }),
        hasMore: visible.length > HOME_ROW_LIMIT,
      };
    }

    const fallback = localOnlyCards(list, items, localTitles);
    const disconnect = routeDisconnectSignal(req, res);
    const deadlineController = new AbortController();
    const signal = AbortSignal.any([disconnect.signal, deadlineController.signal]);
    const started = Date.now();
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => {
        deadlineController.abort();
        resolve(undefined);
      }, Math.max(0, homeLookupDeadlineMs - (Date.now() - started)));
    });
    const work = (async () => {
      const remote = await listRemoteState(req);
      const visible = items.filter((item) => itemVisible(item, { child: true }, localTitles, remote.enabled));
      const cards = new Map<number, HomeCard>();
      const misses: Array<{ index: number; item: StoredListItem }> = [];
      visible.forEach((item, index) => {
        const bindingKey = localTitles.get(`${item.type}:${item.titleId}`);
        const local = bindingKey ? childLocalCard(list, item, bindingKey, remote) : undefined;
        if (local) cards.set(index, local);
        else misses.push({ index, item });
      });
      if (remoteIsDisabled(req)) {
        const cardsInOrder = [...cards.entries()].sort((left, right) => left[0] - right[0]).map(([, card]) => card);
        return {
          status: "ok" as const,
          items: cardsInOrder.slice(0, HOME_ROW_LIMIT),
          hasMore: cardsInOrder.length > HOME_ROW_LIMIT,
        };
      }
      let next = 0;
      // Full only once the cards that come before the next unanswered title fill the row; the
      // library's own titles further down the list must not push out one above them.
      const full = (index: number) => [...cards.keys()].filter((at) => at < index).length >= HOME_ROW_LIMIT;
      const worker = async () => {
        for (;;) {
          const miss = misses[next];
          if (signal.aborted || !miss || full(miss.index)) return;
          next += 1;
          const card = await remoteCard(req, viewer, list, miss.item, remote, localTitles, signal);
          if (signal.aborted) return;
          if (card) cards.set(miss.index, card);
        }
      };
      await Promise.all(Array.from({ length: Math.min(LIST_REMOTE_CONCURRENCY, misses.length) }, worker));
      const cardsInOrder = [...cards.entries()].sort((left, right) => left[0] - right[0]).map(([, card]) => card);
      const bounded = cardsInOrder.slice(0, HOME_ROW_LIMIT);
      return {
        status: "ok" as const,
        items: bounded,
        hasMore: cardsInOrder.length > HOME_ROW_LIMIT || next < misses.length,
      };
    })().catch(() => ({
      status: "ok" as const,
      items: fallback.slice(0, HOME_ROW_LIMIT),
      hasMore: fallback.length > HOME_ROW_LIMIT,
      partial: true,
    }));
    try {
      const answer = await Promise.race([work, deadline]);
      if (answer) return answer;
      void work.catch(() => undefined);
      return {
        status: "ok",
        items: fallback.slice(0, HOME_ROW_LIMIT),
        hasMore: fallback.length > HOME_ROW_LIMIT || items.length > fallback.length,
        partial: true,
      };
    } finally {
      if (timer) clearTimeout(timer);
      disconnect.dispose();
    }
  };

  /** The two Continue watching sources, permission-filtered: the catalogue's stored progress
   *  and next-episode markers, and the library files the account left part-watched. Home's
   *  `resume` row and `GET /api/resume` read this one builder. On Home a library or add-on
   *  switched off the Home page drops out; the Continue watching section applies only the
   *  destination's own `showInContinueWatching` switch. */
  // How long each part of a Home answer took, per request, for the `Server-Timing` header: the
  // stages run in parallel, so the header shows which one the answer waited for.
  const stageTimes = new WeakMap<express.Request, Array<[string, number]>>();
  const timed = <T>(req: express.Request, name: string, work: Promise<T>): Promise<T> => {
    const started = performance.now();
    const note = () => {
      const list = stageTimes.get(req) ?? [];
      list.push([name, performance.now() - started]);
      stageTimes.set(req, list);
    };
    return work.then((value) => { note(); return value; }, (error: unknown) => { note(); throw error; });
  };
  const serverTiming = (req: express.Request): string | undefined => {
    const list = stageTimes.get(req);
    return list?.length ? list.map(([name, ms]) => `${name};dur=${ms.toFixed(1)}`).join(", ") : undefined;
  };

  const resumeSources = async (req: express.Request, home: boolean): Promise<{ sources: ResumeSources; partial: boolean; pending: boolean; proof?: RowProof }> => {
    const authority = authorityOf(req);
    const remoteEnabled = !remoteIsDisabled(req);
    const [progress, resume, remote] = await Promise.all([
      timed(req, "resume-progress", personal.progressRows(req, {
        markerLimit: HOME_MARKER_LIMIT, deadlineMs: homeLookupDeadlineMs, addonFilter: true,
        // Every candidate of a shown show has to reach the merge, or forgetting the card
        // would leave the other half behind; the merge does the real cut to 20.
        limit: Number.POSITIVE_INFINITY,
      })),
      // Every file candidate, whatever page of the merged list the caller asked for: the
      // stored positions are bounded already, and the merge is what pages. Home only ever
      // draws 20, so it keeps the smaller bound; the section may reach every file.
      timed(req, "resume-files", personal.libraryResumeItems(req, { onHome: home, skip: 0, limit: home ? 120 : HOME_RESUME_FILE_LIMIT })),
      // The account's own verified remote resume cards. A failure here only drops this half;
      // the local and add-on halves are built above and never depend on it.
      remoteEnabled
        ? timed(req, "resume-remote", remotePersonal.cards(authority, { filter: "resume", onHome: home, limit: 1000 })).then((cards) => cards, () => undefined)
        : Promise.resolve(undefined),
    ]);
    // The addon's own switches for the row, as the catalogue row reads them: a row whose addon
    // is gone, or that never recorded one, stays. Home also drops an add-on switched off there.
    const addons = store.addons();
    const libraries = store.libraries();
    // A title row a bound file wrote carries that file's path, so the library's own switches
    // hide it exactly as they hide the file half. The path travels wire-shaped; the two
    // predicates read the stored (qualified) form the file half feeds them.
    const pathShown = (path: string) => showsInContinueWatching(path, libraries) && (!home || showsOnHome(path, libraries));
    const catalogue: ResumeCatalogueItem[] = progress.items
      .filter((row) => !row.key.startsWith("file:"))
      .filter((row) => !row.path || pathShown(libraryKey(row.path)))
      .filter((row) => {
        const addon = addons.find((entry) => entry.key === row.addonKey);
        return addon?.showInContinueWatching !== false && (!home || addon?.showOnHome !== false);
      })
      .map((row) => {
        const series = row.series;
        const colon = row.key.indexOf(":");
        const type = series ? "series" : colon > 0 ? row.key.slice(0, colon) : "movie";
        const id = series ? series.id : colon > 0 ? row.key.slice(colon + 1) : row.key;
        const identity: ResumeIdentity | undefined = series
          ? { type: "series", id: series.id }
          : type === "movie" && id ? { type: "movie", id } : undefined;
        return {
          key: row.key, updatedAt: row.updatedAt, title: row.title,
          ...(row.poster ? { poster: row.poster } : {}),
          // The media-server version that wrote the row lends its landscape picture too.
          ...(row.remote ? { wide: remoteArtworkPath(row.remote.libraryId, row.remote.itemId, "Backdrop") } : {}),
          type, id, name: series ? series.name : row.title,
          ...(series?.season !== undefined ? { season: series.season } : {}),
          ...(series?.episode !== undefined ? { episode: series.episode } : {}),
          // The file that wrote this row, when it is a video the viewer may see: the card plays it
          // the way a library file plays.
          ...(row.path && isVideo(posixBase(row.path)) ? { path: row.path } : {}),
          ...(row.pending ? { pending: true as const } : { progress: { position: row.position, duration: row.duration } }),
          ...(row.addonKey ? { addonKey: row.addonKey } : {}),
          ...(row.stableKey ? { stableKey: row.stableKey } : {}),
          ...(row.remote ? { remote: row.remote } : {}),
          ...(identity ? { identity } : {}),
        };
      });
    const dropped = personal.droppedTitles(req);
    const notDropped = (item: { identity?: ResumeIdentity; localTitle?: string; updatedAt: string }): boolean => {
      // An unbound library file has no identity, and its status is kept under the `local:` id
      // of the show it sits in.
      const key = item.identity ? titleStatusKey(item.identity.type, item.identity.id)
        : item.localTitle ? titleStatusKey("series", item.localTitle) : undefined;
      if (key === undefined) return true;
      const markedAt = dropped.get(key);
      return markedAt === undefined || Date.parse(item.updatedAt) > Date.parse(markedAt);
    };
    const files: ResumeFileItem[] = resume.items
      .filter((item) => notDropped({ ...item, updatedAt: item.modified }))
      .map((item) => ({
      key: `file:${item.path}`,
      updatedAt: item.modified,
      title: item.label,
      ...(item.poster ? { poster: item.poster } : {}),
      ...(item.wide ? { wide: item.wide } : {}),
      path: item.path, progress: item.progress,
      ...(typeof item.season === "number" ? { season: item.season } : {}),
      ...(typeof item.episode === "number" ? { episode: item.episode } : {}),
      ...(item.seriesPath ? { seriesPath: item.seriesPath } : {}),
      ...(item.identity ? { identity: item.identity } : {}),
    }));
    await timed(req, "resume-pairs", learnTitlePairs([...files, ...catalogue, ...(remote?.items ?? [])].map((item) => item.identity)));
    const imdbOf = imdbOfTmdb
      ? (type: "movie" | "series", tmdbId: number) => imdbOfTmdb(type, tmdbId) ?? undefined
      : undefined;
    return {
      sources: {
        catalogue: catalogue.filter(notDropped),
        files,
        ...(remote ? { remote: remote.items.filter(notDropped) } : {}),
        ...(imdbOf ? { imdbOf } : {}),
      },
      partial: progress.partial || (remoteEnabled && (remote === undefined || remote.partial === true)),
      pending: resume.pending,
      ...(remote ? { proof: { authority, cards: remote } } : {}),
    };
  };

  /** A title the viewer reached once through TMDB and once through IMDb is one card only when
   *  the pair is known. The few pairs the shared map has not met yet are asked for here, bounded
   *  and within the Home deadline; a pair that does not arrive in time leaves two cards this once. */
  const learnTitlePairs = async (identities: Array<ResumeIdentity | undefined>): Promise<void> => {
    if (!imdbOfTmdb || !learnImdbOfTmdb) return;
    const unknown = new Map<string, { type: "movie" | "series"; tmdbId: number }>();
    for (const identity of identities) {
      if (!identity) continue;
      const tmdbId = tmdbIdOfIdentity(identity);
      if (tmdbId === undefined || imdbOfTmdb(identity.type, tmdbId) !== undefined) continue;
      unknown.set(`${identity.type}:${tmdbId}`, { type: identity.type, tmdbId });
    }
    if (!unknown.size) return;
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<void>((resolve) => { timer = setTimeout(resolve, homeLookupDeadlineMs); });
    const asked = mapBounded([...unknown.values()].slice(0, HOME_TITLE_PAIR_LOOKUPS), 4, ({ type, tmdbId }) =>
      learnImdbOfTmdb(type, tmdbId).catch(() => undefined));
    await Promise.race([asked, deadline]);
    if (timer) clearTimeout(timer);
  };

  const enrichResumeArtwork = async (req: express.Request, items: ResumeCard[]): Promise<ResumeCard[]> => {
    const deadline = Date.now() + homeLookupDeadlineMs;
    const records = metaStore.qualifiedMeta();
    const units = () => libraryUnits({ stale: true });
    return mapBounded(items, 4, async (item) => {
      const identity: ResumeIdentity | undefined = item.kind === "resume-file" || item.kind === "remote"
        ? item.identity
        : item.kind === "resume-catalogue" && (item.type === "movie" || item.type === "series")
          ? { type: item.type, id: item.id }
          : undefined;
      if (!identity) return item;
      const bound = item.kind !== "remote" && item.path ? await knownEntryForPath(libraryKey(item.path), records, units) : undefined;
      const boundKey = bound ? artworkBindingKey(bound, identity) : undefined;
      const art = await personal.titleArtwork(req, identity, {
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

  const resumeRow = async (req: express.Request, proofs: RowProof[]): Promise<HomeRow> => {
    const { sources, partial, proof } = await resumeSources(req, true);
    if (proof) proofs.push(proof);
    const merged = mergeResume(sources);
    return { status: "ok", items: await timed(req, "resume-artwork", enrichResumeArtwork(req, merged.items)), hasMore: merged.hasMore, ...(partial ? { partial: true } : {}) };
  };

  const completedRow = async (req: express.Request, viewer: Viewer): Promise<HomeRow> => {
    const libraries = store.libraries();
    const units = () => libraryUnits({ stale: true });
    const jobs = completedJobs()
      .filter((job) => job.ownerUserId === viewer.id && job.status === "completed")
      .sort((a, b) => (b.completedAt ?? "").localeCompare(a.completedAt ?? "") || a.id.localeCompare(b.id))
      .slice(0, HOME_CANDIDATES);
    const resolved = await Promise.all(jobs.map(async (job) => {
      const parsed = parseLibraryPath(job.target);
      if (!parsed && libraries.length !== 1) return undefined;
      const key = parsed ? job.target : libraryPath(libraries[0]!.id, job.target);
      if (!job.target || !pathOpen(key, viewer, libraries) || !showsOnHome(key, libraries)) return undefined;
      const item = await describeLibraryPath(key);
      if (!item || item.kind !== "file") return undefined;
      const { poster, wide } = await fileArtwork(key, wirePath(key));
      const bound = await knownEntryForPath(key, metaStore.qualifiedMeta(), units);
      const seriesPath = bound?.record.type === "series" && bound.key !== key && parseLibraryPath(bound.key)?.relative
        ? wirePath(bound.key)
        : undefined;
      return { job, item, key, poster, wide, seriesPath, bound };
    }));
    const prepared = resolved
      .filter((entry): entry is NonNullable<typeof entry> => entry !== undefined)
      .map(({ job, item, key, poster, wide, seriesPath, bound }) => {
        const card: HomeCard = {
          kind: "completed", key, title: job.title || item.label, path: wirePath(key),
          completedAt: job.completedAt ?? item.modified,
          ...(poster ? { poster } : {}),
          ...(wide ? { wide } : {}),
          ...(typeof item.season === "number" ? { season: item.season } : {}),
          ...(typeof item.episode === "number" ? { episode: item.episode } : {}),
          ...(seriesPath ? { seriesPath } : {}),
        };
        const identity: ResumeIdentity | undefined = bound?.record.type === "movie" || bound?.record.type === "series"
          ? { type: bound.record.type, id: bound.record.id }
          : undefined;
        return { card, identity, boundKey: bound && identity ? artworkBindingKey(bound, identity) : undefined };
      });
    const bounded = boundCards(prepared);
    const deadline = Date.now() + homeLookupDeadlineMs;
    const items = await mapBounded(bounded.items, 4, async ({ card, identity, boundKey }) => {
      if (!identity) return card;
      const art = await personal.titleArtwork(req, identity, {
        ...(boundKey ? { boundKey } : {}),
        deadlineMs: Math.max(0, deadline - Date.now()),
      });
      return {
        ...card,
        ...(art.poster ? { poster: art.poster } : {}),
        ...(art.wide ? { wide: art.wide } : {}),
      } as HomeCard;
    });
    return { status: "ok", items, hasMore: bounded.hasMore };
  };

  /** Both halves are kept present: up to the share each, then whatever is left over. The local
   *  half is built first and survives a remote failure on its own. */
  const fairFavorites = (local: HomeCard[], remote: RemoteHomeCard[]): HomeCard[] => {
    const cards: HomeCard[] = [...remote.slice(0, HOME_FAVORITE_SHARE), ...local.slice(0, HOME_FAVORITE_SHARE)];
    const remainder = [...remote.slice(HOME_FAVORITE_SHARE), ...local.slice(HOME_FAVORITE_SHARE)];
    cards.push(...remainder.slice(0, Math.max(0, HOME_ROW_LIMIT - cards.length)));
    return cards.slice(0, HOME_ROW_LIMIT);
  };

  const favoritesRow = async (req: express.Request, viewer: Viewer, proofs: RowProof[]): Promise<HomeRow> => {
    // The one merged Favourites list is the one place the remote stars are read; this shelf mixes
    // the local first page with the remote cards itself, so it asks for the local half alone.
    const starredTitles = new Set<string>();
    const page = await personal.favoritesPage(req, {
      filter: "all", limit: HOME_ROW_LIMIT, onHome: true, remote: false, drawnStars: starredTitles,
    });
    // `remote: false` keeps the media-server stars out of this page, so every entry is one of
    // the two local kinds the shelf draws.
    const localItems = page.items.filter((item): item is FavoriteLibraryItem | FavoriteCatalogItem => item.kind !== "remote");
    const local: HomeCard[] = localItems.map((item) => item.kind === "library" ? {
      kind: "favorite", key: item.path, path: item.path, itemKind: item.itemKind, label: item.label,
      ...(item.poster ? { poster: item.poster } : {}),
      ...(item.wide ? { wide: item.wide } : {}),
      ...(item.title ? { title: item.title } : {}),
    } : {
      kind: "favorite-catalogue", key: `${item.type}:${item.id}`, type: item.type, id: item.id, name: item.name,
      ...(item.poster ? { poster: item.poster } : {}),
      ...(item.wide ? { wide: item.wide } : {}),
      ...(item.year ? { year: item.year } : {}),
    });
    const authority = authorityOf(req);
    const remoteEnabled = !remoteIsDisabled(req);
    // The local half draws a starred title once; a media-server record of the same title is left
    // out, so the shelf never shows it twice.
    const remote = remoteEnabled
      ? await remotePersonal.cards(authority, {
        filter: "favorites", onHome: true, limit: HOME_ROW_LIMIT,
        ...(starredTitles.size ? { excludeTitles: starredTitles } : {}),
      }).catch(() => undefined)
      : undefined;
    if (remote) proofs.push({ authority, cards: remote });
    const remoteDeadline = Date.now() + homeLookupDeadlineMs;
    const remoteCards = await mapBounded(remote?.items ?? [], 4, async (card) => {
      if (!card.identity) return card;
      const art = await personal.titleArtwork(req, card.identity, {
        deadlineMs: Math.max(0, remoteDeadline - Date.now()),
      });
      return {
        ...card,
        ...(art.poster ? { poster: art.poster } : {}),
        ...(art.wide ? { wide: art.wide } : {}),
      };
    });
    const cards = fairFavorites(local, remoteCards);
    const total = page.total + (remote?.total ?? 0);
    return { status: "ok", items: cards, hasMore: total > cards.length, ...(remoteEnabled && (remote === undefined || remote.partial) ? { partial: true } : {}) };
  };

  /** Files the app first met after its baseline, newest first. A file the library knows as an
   *  episode of a bound show collapses into the show's one card, kept on the newest file. */
  const recentRow = async (req: express.Request, viewer: Viewer): Promise<HomeRow> => {
    const libraries = store.libraries();
    const units = () => libraryUnits({ stale: true });
    const ids = libraries
      .filter((library) => library.enabled && !library.unreachable && libraryVisible(library, viewer) && showsOnHome(library.id, libraries))
      .map((library) => library.id);
    const described = (await Promise.all(seen.recent(ids, RECENT_CANDIDATES).map(async (entry) => {
      const key = libraryPath(entry.libraryId, entry.relative);
      const library = libraryFor(libraries, entry.libraryId);
      if (!library || nestedHidden(library, entry.relative, viewer)) return undefined;
      const item = await describeLibraryPath(key);
      return item ? { entry, key, item } : undefined;
    }))).filter((row): row is NonNullable<typeof row> => row !== undefined);
    const records = metaStore.qualifiedMeta();
    // The index is newest first, so the first file of a group is its newest and the card.
    const kept = new Map<string, (typeof described)[number]>();
    for (const row of described) {
      const bound = await knownEntryForPath(row.key, records, units);
      const group = bound?.record.type === "series" ? bound.key : row.key;
      if (kept.has(group)) continue;
      kept.set(group, row);
    }
    const bounded = boundCards([...kept.values()]);
    const titleArtworkDeadline = Date.now() + homeLookupDeadlineMs;
    const cards = await mapBounded(bounded.items, 4, async ({ entry, key, item }) => {
      const bound = await knownEntryForPath(key, records, units);
      const series = bound?.record.type === "series" ? bound.record : undefined;
      const seriesPath = bound?.record.type === "series" && bound.key !== key && parseLibraryPath(bound.key)?.relative
        ? wirePath(bound.key)
        : undefined;
      const relative = wirePath(key);
      const { poster, wide } = await fileArtwork(key, relative);
      const identity: ResumeIdentity | undefined = bound && (bound.record.type === "movie" || bound.record.type === "series")
        ? { type: bound.record.type, id: bound.record.id }
        : undefined;
      const boundKey = bound && identity ? artworkBindingKey(bound, identity) : undefined;
      const titleArt = identity
        ? await personal.titleArtwork(req, identity, {
          ...(boundKey ? { boundKey } : {}),
          deadlineMs: Math.max(0, titleArtworkDeadline - Date.now()),
        })
        : {};
      const season = item.kind === "file" ? item.season : null;
      const episode = item.kind === "file" ? item.episode : null;
      return {
        kind: "recent", key, path: relative, label: series?.name || (item.kind === "folder" ? item.name : item.label),
        addedAt: entry.at, libraryId: entry.libraryId,
        ...(season != null ? { season } : {}),
        ...(episode != null ? { episode } : {}),
        ...(seriesPath ? { seriesPath } : {}),
        ...(titleArt.poster ?? poster ? { poster: titleArt.poster ?? poster } : {}),
        ...(titleArt.wide ?? wide ? { wide: titleArt.wide ?? wide } : {}),
      } satisfies HomeCard;
    });
    return { status: "ok", items: cards, hasMore: bounded.hasMore };
  };

  /** A show followed from an add-on switched off for Home stays off this row; a follow that
   *  never recorded its add-on stays. */
  const episodesRow = async (req: express.Request, viewer: Viewer): Promise<HomeRow> => {
    const data = dataOf(req);
    const addons = store.addons();
    const items = newEpisodes(viewer.id, (metaId) => watchedUpTo(data, metaId), (follow) => !follow.addonKey || addons.find((addon) => addon.key === follow.addonKey)?.showOnHome !== false)
      .sort((a, b) => b.released.localeCompare(a.released) || a.followId.localeCompare(b.followId) || a.videoId.localeCompare(b.videoId))
      .map((item): Extract<HomeCard, { kind: "episode" }> => ({
        kind: "episode", key: `episode:${item.followId}:${item.videoId}`,
        followId: item.followId, type: item.type, metaId: item.metaId, name: item.name,
        // Stored as the provider's address; the page only ever loads our own proxy.
        ...(item.poster ? { poster: images.proxied(item.poster) } : {}),
        season: item.season, episode: item.episode,
        ...(item.title ? { title: item.title } : {}),
        released: item.released,
      }));
    const bounded = boundCards(items);
    const deadline = Date.now() + homeLookupDeadlineMs;
    const enriched = await mapBounded(bounded.items, 4, async (item) => {
      const identity: ResumeIdentity | undefined = item.type === "movie" || item.type === "series"
        ? { type: item.type, id: item.metaId }
        : undefined;
      if (!identity || !item.metaId) return item;
      const art = await personal.titleArtwork(req, identity, { deadlineMs: Math.max(0, deadline - Date.now()) });
      return {
        ...item,
        ...(art.poster ? { poster: art.poster } : {}),
        ...(art.wide ? { wide: art.wide } : {}),
      };
    });
    return { status: "ok", items: enriched, hasMore: bounded.hasMore };
  };

  /** A whole title the caller has not started, drawn from the libraries Home shows, in a
   *  per-day order that is the same for the same request and changes with `?shuffle=`. */
  const tonightRow = async (req: express.Request, viewer: Viewer): Promise<HomeRow> => {
    const libraries = store.libraries();
    const records = metaStore.qualifiedMeta();
    const progress = Object.entries(progressOf(dataOf(req)));

    const started = startedTitles(progress);

    // Finished only when every position that covers the favourite is at the end. One
    // finished episode of a show that is still in progress must not hide the show.
    const finished = (key: string): boolean => {
      const id = records[key]?.id ?? "";
      const covering = progress.filter(([progressKey, value]) =>
        (id !== "" && (value.series?.id === id || progressKey === `movie:${id}`))
        || Boolean(value.path && isPathWithin(value.path, key)));
      return covering.length > 0 && covering.every(([, value]) => value.duration > 0 && value.position / value.duration >= PROGRESS_DONE);
    };

    const eligible = Object.entries(records).flatMap(([key, record]) => {
      if (record.type !== "movie" && record.type !== "series") return [];
      if (!record.id || record.unmatched || record.season !== undefined || record.episode !== undefined) return [];
      const target = parseLibraryPath(key);
      if (!target) return [];
      const library = libraryFor(libraries, target.libraryId);
      if (!library || !library.enabled || library.unreachable || !libraryVisible(library, viewer)) return [];
      if (nestedHidden(library, target.relative, viewer)) return [];
      if (!showsOnHome(key, libraries)) return [];
      if (started(key, record.id)) return [];
      return [key];
    });

    const utcDate = new Date(now()).toISOString().slice(0, 10);
    const seed = `${viewer.id}:${utcDate}:${shuffleOf(req.query.shuffle)}`;

    // Only when the unstarted pool is short of a full row: unfinished favourites top it up,
    // in the same per-day order and after the unstarted titles.
    const known = new Set(eligible);
    const topUp = eligible.length >= TONIGHT_CARDS ? [] : dataOf(req).favorites.filter((key) =>
      !known.has(key) && personal.pathVisible(key, viewer, libraries) && showsOnHome(key, libraries)
      && showsInFavorites(key, libraries) && libraryOnHome(key, libraries) && !finished(key));
    const ordered = [
      ...hashTop(seed, eligible, TONIGHT_CARDS + TONIGHT_SPARES),
      ...hashTop(seed, topUp, TONIGHT_CARDS + TONIGHT_SPARES),
    ].slice(0, TONIGHT_CARDS + TONIGHT_SPARES);

    const cards = await titleCards(req, ordered, records, TONIGHT_CARDS);
    return { status: "ok", items: cards, hasMore: false };
  };

  const filterRow = async (req: express.Request, viewer: Viewer, filter: HomeFilterRow): Promise<HomeRow> => {
    const libraries = store.libraries();
    const records = metaStore.qualifiedMeta();
    const data = dataOf(req);
    const progress = Object.entries(progressOf(data));
    const seenFilms = watchedFilmIds(data, filmAliases);
    const markers = markersOf(data);

    const started = startedTitles(progress);

    // `key` is the first copy in path order and names the title for sorting; `keys` keeps every
    // copy, so one that is missing on disk does not hide the next.
    type RecordWithIdentity = { key: string; keys: string[]; record: LibraryMetaRecord & { type: "movie" | "series" } };
    const byIdentity = new Map<string, RecordWithIdentity>();
    for (const [key, record] of Object.entries(records).sort(([left], [right]) => left.localeCompare(right))) {
      if (record.type !== "movie" && record.type !== "series") continue;
      if (record.type !== filter.type) continue;
      if (!record.id || record.unmatched || record.season !== undefined || record.episode !== undefined) continue;
      const target = parseLibraryPath(key);
      if (!target) continue;
      const library = libraryFor(libraries, target.libraryId);
      if (!library || !library.enabled || library.unreachable || !libraryVisible(library, viewer)) continue;
      if (nestedHidden(library, target.relative, viewer)) continue;
      if (!showsOnHome(key, libraries)) continue;
      if (filter.libraries.length && !filter.libraries.includes(library.id)) continue;
      const identity = `${record.type}:${record.id}`;
      const known = byIdentity.get(identity);
      if (known) known.keys.push(key);
      else byIdentity.set(identity, { key, keys: [key], record: { ...record, type: record.type } });
    }

    const needsFacts = filter.genres.length > 0 || (filter.type === "movie" && filter.maxMinutes !== undefined);
    const chosenGenres = new Set(filter.genres);
    const candidates: Array<RecordWithIdentity & { year?: number }> = [];
    for (const { key, keys, record } of byIdentity.values()) {
      const year = record.year !== undefined && record.year !== "" && Number.isFinite(Number(record.year))
        ? Number(record.year)
        : undefined;
      if ((filter.yearFrom !== undefined || filter.yearTo !== undefined) && year === undefined) continue;
      if (year !== undefined && filter.yearFrom !== undefined && year < filter.yearFrom) continue;
      if (year !== undefined && filter.yearTo !== undefined && year > filter.yearTo) continue;

      if (needsFacts) {
        // A title matched straight to TMDB carries its id, as the background pass reads it.
        const direct = /^tmdb:([1-9]\d*)$/.exec(record.id);
        const tmdbId = direct ? Number(direct[1]) : /^tt\d+$/.test(record.id) ? tmdbOf?.(record.type, record.id) : undefined;
        const titleFacts = tmdbId && Number.isInteger(tmdbId) && tmdbId > 0 ? facts?.get(record.type, tmdbId) : undefined;
        if (!titleFacts) continue;
        if (filter.genres.length && !titleFacts.genres.some((genre) => chosenGenres.has(genre))) continue;
        if (filter.type === "movie" && filter.maxMinutes !== undefined
          && (titleFacts.runtime === undefined || titleFacts.runtime > filter.maxMinutes)) continue;
      }

      const seen = filter.type === "movie"
        ? seenFilms.has(record.id) || keys.some((copy) => started(copy, record.id))
        : keys.some((copy) => started(copy, record.id)) || Boolean(markers[record.id]);
      if (filter.watched === "unseen" && seen) continue;
      if (filter.watched === "seen" && !seen) continue;
      candidates.push({ key, keys, record, ...(year !== undefined ? { year } : {}) });
    }

    let ordered: string[];
    if (filter.sort === "added") {
      const time = (record: (typeof candidates)[number]["record"]): number | undefined => {
        const parsed = record.matchedAt ? Date.parse(record.matchedAt) : Number.NaN;
        return Number.isFinite(parsed) ? parsed : undefined;
      };
      const times = new Map(candidates.map((entry) => [entry.key, time(entry.record)]));
      ordered = candidates.sort((left, right) => {
        const leftTime = times.get(left.key);
        const rightTime = times.get(right.key);
        if (leftTime !== undefined && rightTime !== undefined && leftTime !== rightTime) return rightTime - leftTime;
        if (leftTime !== undefined && rightTime === undefined) return -1;
        if (leftTime === undefined && rightTime !== undefined) return 1;
        return left.key.localeCompare(right.key);
      }).map((entry) => entry.key);
    } else if (filter.sort === "year") {
      ordered = candidates.sort((left, right) => {
        if (left.year !== undefined && right.year !== undefined && left.year !== right.year) return right.year - left.year;
        if (left.year !== undefined && right.year === undefined) return -1;
        if (left.year === undefined && right.year !== undefined) return 1;
        return (left.record.name ?? left.key).localeCompare(right.record.name ?? right.key) || left.key.localeCompare(right.key);
      }).map((entry) => entry.key);
    } else {
      const seed = `${viewer.id}:${new Date(now()).toISOString().slice(0, 10)}:${filter.id}:${shuffleOf(req.query.shuffle)}`;
      ordered = hashTop(seed, candidates.map((entry) => entry.key), HOME_ROW_LIMIT + TONIGHT_SPARES);
    }

    const copies = new Map(candidates.map((entry) => [entry.key, entry.keys]));
    const cards = await titleCards(
      req,
      ordered.slice(0, HOME_ROW_LIMIT + TONIGHT_SPARES).map((key) => copies.get(key) ?? key),
      records,
      HOME_ROW_LIMIT,
    );
    return { status: "ok", items: cards, hasMore: candidates.length > HOME_ROW_LIMIT };
  };

  /** Library titles the scan proposed and nobody has confirmed. The list is built in memory,
   *  so its count is exact; an ordinary account sees
   *  those of the libraries it may edit, and without one it has no such row at all. */
  const confirmRow = async (viewer: Viewer): Promise<HomeRow> => {
    const editable = viewer.role === "admin" ? undefined : new Set(store.libraries().filter((library) => rights.may(viewer.id, "editMetadata", library.id)).map((library) => library.id));
    const libraries = store.libraries();
    const rows = (await suggestionRows())
      .filter((row) => !editable || editable.has(row.libraryId))
      .filter((row) => libraryFor(libraries, row.libraryId)?.showOnHome !== false)
      .sort((a, b) => a.label.localeCompare(b.label) || a.key.localeCompare(b.key));
    const cards: HomeCard[] = rows.slice(0, HOME_ROW_LIMIT).map((row) => ({
      kind: "confirm", key: row.key, libraryId: row.libraryId, library: row.library,
      label: row.label, path: row.path,
      candidate: {
        name: row.suggestion.name,
        ...(row.suggestion.year !== undefined ? { year: String(row.suggestion.year) } : {}),
        ...(row.suggestion.poster ? { poster: row.suggestion.poster } : {}),
      },
    }));
    return { status: "ok", items: cards, hasMore: rows.length > HOME_ROW_LIMIT, total: rows.length };
  };

  const becauseRotation = new Map<string, number>();
  const becauseRow = async (req: express.Request, viewer: Viewer): Promise<HomeRow> => {
    if (!deps.because) return { status: "ok", items: [], hasMore: false };
    const data = dataOf(req);
    // An account kept in JSON storage from before watchedTitles existed has no such map.
    const watchedTitles = data.watchedTitles ?? {};
    const sources = becauseSources(watchedTitles, markersOf(data), now(), watchedItemsOf(data));
    if (!sources.length) return { status: "ok", items: [], hasMore: false };
    const counter = becauseRotation.get(viewer.id) ?? 0;
    const source = sources[counter % sources.length]!;
    becauseRotation.set(viewer.id, counter + 1);
    const config = deps.because.config(prefsOf(req).uiLanguage);
    if (!config) return { status: "ok", items: [], hasMore: false };

    const timeout = Symbol("because-timeout");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const build = deps.because.cache.get(source, config).catch(() => null);
    const result = await Promise.race([
      build,
      new Promise<typeof timeout>((resolve) => {
        timer = setTimeout(() => resolve(timeout), Math.max(0, becauseDeadlineMs));
      }),
    ]).finally(() => { if (timer) clearTimeout(timer); });
    if (result === timeout) return { status: "ok", items: [], hasMore: false, partial: true };
    if (!result) return { status: "ok", items: [], hasMore: false };
    const startedSeries = new Set([...Object.keys(markersOf(data)), ...Object.keys(watchedFloorsOf(data))]);
    for (const [key, item] of Object.entries(watchedItemsOf(data))) {
      const target = parseWatchedItemKey(key);
      if (target.kind === "episode" && item.played === 1) startedSeries.add(target.titleId);
    }
    const cards = becauseCards(result, source, {
      watched: new Set([...Object.keys(watchedTitles), ...[...watchedFilmIds(data, filmAliases)].map((id) => `movie:${id}`)]),
      series: startedSeries,
      progress: new Set(Object.keys(progressOf(data))),
    }, listLocalTitles(viewer), HOME_ROW_LIMIT).map((card) => ({
      ...card,
      ...(card.poster ? { poster: images.proxied(card.poster) } : {}),
    }));
    return { status: "ok", title: result.sourceName, items: cards, hasMore: false };
  };

  const catalogs = deps.homeCatalogs ?? new HomeCatalogCache(deps.homeCatalog);

  const feedRowId = (target: HomeCatalogTarget): HomeRowId => homeCatalogRowId(target.addon.key, target.definition.type, target.definition.id);
  const feedKey = (target: HomeCatalogTarget) => homeFeedSelectionKey(target.addon.key, target.definition.type, target.definition.id);
  const feedTitle = (target: HomeCatalogTarget) => `${target.addon.manifest.name} · ${target.definition.name || target.definition.id}`;

  /** Everything one account's Home is made of: the instance feeds it has by default, the feeds
   *  it added for itself, every catalogue it could still add, and the arrangement that comes
   *  out of its own layout. One builder, so `order` and the rows built never disagree. */
  interface Arrangement {
    /** Every feed row the account currently has on Home, keyed by row id. */
    targets: Map<HomeRowId, HomeCatalogTarget>;
    /** Every list row the account currently has on Home, keyed by row id. */
    lists: Map<HomeRowId, StoredList>;
    /** Every filtered row the account currently has on Home, keyed by row id. */
    filters: Map<HomeRowId, HomeFilterRow>;
    /** Every catalogue the account's usable addons offer, keyed by row id. */
    offerings: Map<HomeRowId, HomeCatalogTarget>;
    /** The feed keys the account may name, in the order it stored them. */
    feedKeys: string[];
    /** The full arrangement, hidden rows included. */
    arranged: HomeRowId[];
    hidden: Set<HomeRowId>;
  }

  /** A child's Home is fixed: its own three rows, no addon feed and no stored layout, whatever
   *  the account arranged before it became a child. */
  const CHILD_ROWS: HomeRowId[] = ["resume", "favorites", "recent"];

  const arrangementOf = (viewer: Viewer, account: UserRecord | undefined, layout: HomeLayout | undefined): Arrangement => {
    const child = Boolean(account?.child);
    if (child) {
      const homeList = account?.homeList ? lists.get(account.homeList) : undefined;
      const listRows = new Map<HomeRowId, StoredList>();
      if (homeList) listRows.set(homeListRowId(homeList.id), homeList);
      return {
        targets: new Map(),
        lists: listRows,
        filters: new Map(),
        offerings: new Map(),
        feedKeys: [],
        arranged: homeList ? [...CHILD_ROWS, homeListRowId(homeList.id)] : [...CHILD_ROWS],
        hidden: new Set(),
      };
    }
    // The default rows follow the catalogs order once one is set; a personal layout still wins.
    const usable = orderedForUser(allowedAddons(store.addons(), viewer), homeOrderFor(viewer, orderSource));
    const instance = new Map<HomeRowId, HomeCatalogTarget>();
    for (const target of homeCatalogTargets(usable)) {
      const id = feedRowId(target);
      if (!instance.has(id)) instance.set(id, target);
    }
    const offerings = new Map<HomeRowId, HomeCatalogTarget>();
    const byKey = new Map<string, HomeCatalogTarget>();
    for (const target of homeCatalogOfferings(usable)) {
      const id = feedRowId(target);
      if (!offerings.has(id)) offerings.set(id, target);
      const key = feedKey(target);
      if (!byKey.has(key)) byKey.set(key, target);
    }
    const addedFeeds = new Map<HomeRowId, HomeCatalogTarget>();
    const feedKeys: string[] = [];
    for (const key of layout?.feeds ?? []) {
      const target = byKey.get(key);
      if (!target) continue;
      if (!feedKeys.includes(key)) feedKeys.push(key);
      const id = feedRowId(target);
      if (!instance.has(id) && !addedFeeds.has(id)) addedFeeds.set(id, target);
    }
    const targets = new Map(instance);
    for (const [id, target] of addedFeeds) targets.set(id, target);
    const pinned = new Map<string, StoredList>();
    if (account) {
      for (const list of [...lists.ownedBy(account.id), ...lists.sharedWith(account.id).map((share) => share.list)]) {
        if (!readableBy(list, account, lists)?.pinned) continue;
        pinned.set(list.id, list);
      }
    }
    const listRows = new Map<HomeRowId, StoredList>();
    for (const list of [...pinned.values()].sort((left, right) =>
      left.name.localeCompare(right.name, undefined, { sensitivity: "base" }) || left.id.localeCompare(right.id))) {
      listRows.set(homeListRowId(list.id), list);
    }
    const filterRows = new Map<HomeRowId, HomeFilterRow>();
    for (const filter of layout?.filters ?? []) filterRows.set(homeFilterRowId(filter.id), filter);
    const entries = [
      ...[...targets.entries()].map(([id, target]) => ({ id, title: feedTitle(target) })),
      ...[...listRows].map(([id, list]) => ({ id, title: list.name })),
      ...[...filterRows].map(([id, filter]) => ({ id, title: filter.name })),
    ];
    const defaultOrder = homeRowOrder(viewer.role === "admin" || store.libraries().some((library) => rights.may(viewer.id, "editMetadata", library.id)), entries).map((entry) => entry.id);
    const { order, hidden } = arrangeHomeRows(defaultOrder, layout);
    return { targets, lists: listRows, filters: filterRows, offerings, feedKeys, arranged: order, hidden };
  };

  /** A remembered answer is drawn at once and refreshed behind it when stale. Only a shelf
   *  never fetched waits on the addon, and only up to the deadline: the lookup keeps running
   *  and the next request finds it. */
  const catalogItems = async (target: HomeCatalogTarget): Promise<MetaItem[] | undefined> => {
    const remembered = catalogs.peek(target);
    if (remembered) {
      if (!remembered.fresh) catalogs.refresh(target);
      return remembered.items;
    }
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const lookup = catalogs.load(target);
    try {
      return await Promise.race([
        lookup,
        new Promise<undefined>((resolve) => { deadline = setTimeout(() => resolve(undefined), homeLookupDeadlineMs); }),
      ]);
    } finally {
      if (deadline) clearTimeout(deadline);
      // A lookup that lost the race may still fail, and nobody is listening for it any more.
      lookup.catch(() => undefined);
    }
  };

  const addonCatalogRow = async (req: express.Request, viewer: Viewer, rowId: HomeRowId, target: HomeCatalogTarget): Promise<HomeRow> => {
    const { definition } = target;
    const response = await catalogItems(target);
    if (!response) return { status: "ok", items: [], hasMore: false, partial: true };
    const seed = `${viewer.id}:${new Date(now()).toISOString().slice(0, 10)}:${rowId}:${shuffleOf(req.query.shuffle)}`;
    const cards: HomeCard[] = [];
    const seen = new Set<string>();
    for (const meta of response) {
      if (!meta.id || !meta.name) continue;
      const key = `${definition.type}:${meta.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const rewritten = images.rewriteMeta(meta);
      cards.push({ kind: "discovery", key, type: definition.type,
        id: meta.id, name: meta.name, title: meta.name,
        ...(rewritten.poster ? { poster: rewritten.poster } : {}),
        ...(rewritten.background ? { wide: rewritten.background } : {}),
        ...(meta.year ? { year: String(meta.year) } : meta.releaseInfo ? { year: meta.releaseInfo } : {}) });
    }
    cards.sort((a, b) => seedHash(`${seed}:${a.key}`) - seedHash(`${seed}:${b.key}`) || a.key.localeCompare(b.key));
    const bounded = boundCards(cards);
    return { status: "ok", items: bounded.items, hasMore: bounded.hasMore };
  };

  const builders: Record<BuiltinHomeRowId, (req: express.Request, viewer: Viewer, proofs: RowProof[]) => Promise<HomeRow>> = {
    resume: (req, _viewer, proofs) => resumeRow(req, proofs),
    completed: (req, viewer) => completedRow(req, viewer),
    favorites: (req, viewer, proofs) => favoritesRow(req, viewer, proofs),
    recent: (req, viewer) => recentRow(req, viewer),
    episodes: (req, viewer) => episodesRow(req, viewer),
    tonight: (req, viewer) => tonightRow(req, viewer),
    because: (req, viewer) => becauseRow(req, viewer),
    confirm: (_req, viewer) => Promise.resolve(confirmRow(viewer)),
  };

  const arrangementForRequest = (req: express.Request): {
    account: UserRecord | undefined;
    viewer: Viewer;
    arrangement: Arrangement;
    visible: HomeRowId[];
    layout: HomeLayout | undefined;
  } => {
    const account = currentUser(req);
    const viewer = viewerOf(account);
    const layout = parseHomeLayout(dataOf(req).prefs.homeLayout);
    const arrangement = arrangementOf(viewer, account, layout);
    return { account, viewer, arrangement, visible: arrangement.arranged.filter((id) => !arrangement.hidden.has(id)), layout };
  };

  const buildRow = async (
    req: express.Request,
    res: express.Response,
    viewer: Viewer,
    arrangement: Arrangement,
    id: HomeRowId,
    childList = false,
    proofs: RowProof[] = [],
  ): Promise<HomeRow> => {
    const target = arrangement.targets.get(id);
    const list = arrangement.lists.get(id);
    const filter = arrangement.filters.get(id);
    if (target) return addonCatalogRow(req, viewer, id, target);
    if (list) return listTitleRow(req, res, viewer, list, childList);
    if (filter) return filterRow(req, viewer, filter);
    return builders[id as BuiltinHomeRowId](req, viewer, proofs);
  };

  const orderedHome = (arrangement: Arrangement, visible: readonly HomeRowId[]): HomeOrderEntry[] => visible.map((id) => {
    const target = arrangement.targets.get(id);
    const list = arrangement.lists.get(id);
    const filter = arrangement.filters.get(id);
    if (target) return {
      id,
      kind: "feed",
      title: feedTitle(target),
      feed: { addonKey: target.addon.key, type: target.definition.type, catalogId: target.definition.id },
    };
    if (list) return { id, kind: "list", title: list.name };
    if (filter) return { id, kind: "filter", title: filter.name };
    return { id, kind: "builtin" };
  });

  const homeBuilder: HomeBuilder = {
    startedTitles: async (req) => {
      const { sources, partial, proof } = await resumeSources(req, false);
      if (proof) remotePersonal.assertCardsCurrent(proof.authority, proof.cards);
      const items = resumePage(sources, { limit: Number.POSITIVE_INFINITY }).items.flatMap((card): NamedTitle[] => {
        const type = "type" in card ? card.type : undefined;
        const identity = "identity" in card && card.identity ? card.identity
          : card.kind === "resume-catalogue" && (type === "movie" || type === "series") ? { type, id: card.id } as const : undefined;
        if (!identity) return [];
        const named = withEpisodeNaming(card);
        return [{ ...identity, name: (identity.type === "series" && named.series) || ("name" in card && card.name) || card.title, ...(card.poster ? { poster: card.poster } : {}) }];
      });
      return { items, partial };
    },
    order: (req) => {
      const { arrangement, visible } = arrangementForRequest(req);
      return orderedHome(arrangement, visible);
    },
    row: async (req, res, id, options) => {
      if (!options.remote) remoteDisabled.set(req, true);
      const { account, viewer, arrangement, visible } = arrangementForRequest(req);
      if (!visible.includes(id)) return undefined;
      const proofs: RowProof[] = [];
      const target = arrangement.targets.get(id);
      if (target) catalogs.visited([target]);
      const row = await buildRow(req, res, viewer, arrangement, id, Boolean(account?.child), proofs);
      for (const proof of proofs) remotePersonal.assertCardsCurrent(proof.authority, proof.cards);
      requireAccess(req);
      row.items = row.items.map(withEpisodeNaming);
      return row;
    },
  };

  app.get("/api/home", asyncRoute(async (req, res) => {
    // Sign-in first, even when every named row is unknown: the answer is the same 401 the
    // personal routes give, never a filtered envelope for a request that names nobody.
    const { account, viewer, arrangement, layout } = arrangementForRequest(req);
    res.set("Cache-Control", "private, no-store");
    let visible = arrangement.arranged.filter((id) => !arrangement.hidden.has(id));
    const requested = requestedRows(req.query.rows, arrangement.targets, arrangement.lists, arrangement.filters);
    const childRows = new Map<HomeRowId, HomeRow>();
    if (account?.child) {
      const homeRow = visible.find((id) => arrangement.lists.has(id));
      const homeList = homeRow ? arrangement.lists.get(homeRow) : undefined;
      // Built only by the request that asks for it: its media-server lookups must not hold up
      // Continue watching. A request that does not ask keeps it in `order`; the clients draw
      // no empty row, and the request that asks leaves it out when it has nothing.
      if (homeRow && homeList && requested.includes(homeRow)) {
        const row = await listTitleRow(req, res, viewer, homeList, true);
        if (row.items.length) childRows.set(homeRow, row);
        else visible = visible.filter((id) => id !== homeRow);
      }
    }
    // A hidden shelf is not built and not warmed: a row the account hid never reaches its addon.
    catalogs.visited(visible.flatMap((id) => { const target = arrangement.targets.get(id); return target ? [target] : []; }));
    const visibleSet = new Set(visible);
    const spotlight = new Set<HomeRowId>(account?.child
      ? []
      : [...new Set(layout?.spotlight ?? [])]
          .filter((id) => id !== "confirm" && visibleSet.has(id as HomeRowId))
          .slice(0, HOME_SPOTLIGHT_LIMIT) as HomeRowId[]);
    const order: WebHomeOrderEntry[] = visible.map((id) => {
      const target = arrangement.targets.get(id);
      const list = arrangement.lists.get(id);
      const filter = arrangement.filters.get(id);
      const entry: WebHomeOrderEntry = target
        ? { id, title: feedTitle(target) }
        : list
          ? { id, title: list.name }
          : filter
            ? { id, title: filter.name, ...(filter.sort === "random" ? { shuffle: true as const } : {}) }
            : { id };
      return spotlight.has(id) ? { ...entry, spotlight: true as const } : entry;
    });
    // Only the rows the order carries are built: a row an account never sees in `order` --
    // `confirm` for one that may confirm nothing, or any row it hid -- must not appear in
    // `rows` either.
    const ordered = new Set(visible);
    const rows: Partial<Record<HomeRowId, HomeRow>> = {};
    // Every remote projection a row carries, re-proved once all the rows have settled and
    // before any card leaves as JSON.
    const proofs: RowProof[] = [];
    await Promise.all(requested.filter((id) => ordered.has(id)).map(async (id) => {
      try {
        const prepared = childRows.get(id);
        rows[id] = prepared ?? await buildRow(req, res, viewer, arrangement, id, false, proofs);
      } catch (error) {
        rows[id] = { status: "error", error: rowError(error), items: [], hasMore: false };
      }
    }));
    for (const proof of proofs) remotePersonal.assertCardsCurrent(proof.authority, proof.cards);
    requireAccess(req);
    for (const row of Object.values(rows)) if (row) row.items = row.items.map(withEpisodeNaming);
    const response: HomeResponse = { generatedAt: new Date().toISOString(), order, rows };
    const timing = serverTiming(req);
    if (timing) res.setHeader("Server-Timing", timing);
    res.json(response);
  }));

  /** The one Continue watching list for the signed-in account: it carries Home's merged list
   *  past the row's bound, filtered by card kind. The only difference from Home's row is that
   *  this destination honours just `showInContinueWatching`, not the Home switches. Every card
   *  keeps the shape Home draws, so the interface renders both with one component. */
  app.get("/api/resume", asyncRoute(async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    const { sources, partial, pending, proof } = await resumeSources(req, false);
    const page = resumePage(sources, {
      filter: parseResumeFilter(req.query.filter),
      skip: Math.max(0, Number(req.query.skip) || 0),
      limit: Math.max(1, Math.min(120, Number(req.query.limit) || HOME_ROW_LIMIT)),
    });
    const items = await enrichResumeArtwork(req, page.items);
    if (proof) remotePersonal.assertCardsCurrent(proof.authority, proof.cards);
    requireAccess(req);
    res.json({
      items: items.map(withEpisodeNaming), total: page.total,
      // A page is pending when a card on it still lacks a poster, and the library source
      // reports a file still waiting for artwork or metadata.
      pending: pending || items.some((item) => !item.poster),
      ...(partial ? { partial: true } : {}),
    });
  }));

  app.get("/api/home/layout", asyncRoute(async (req, res) => {
    const account = currentUser(req);
    const viewer = viewerOf(account);
    res.set("Cache-Control", "private, no-store");
    const layout = parseHomeLayout(dataOf(req).prefs.homeLayout);
    const arrangement = arrangementOf(viewer, account, layout);
    const entry = (id: HomeRowId, position: number, added: boolean): HomeLayoutEntry => {
      const target = arrangement.targets.get(id) ?? arrangement.offerings.get(id);
      const list = arrangement.lists.get(id);
      const filter = arrangement.filters.get(id);
      return {
        id,
        kind: list ? "list" : filter ? "filter" : id.startsWith("catalog:") ? "feed" : "builtin",
        label: list ? list.name : filter ? filter.name : id.startsWith("catalog:") ? feedTitle(target!) : HOME_BUILTIN_LABELS[id as BuiltinHomeRowId],
        shown: added && !arrangement.hidden.has(id),
        position,
        added,
      };
    };
    const rows: HomeLayoutEntry[] = arrangement.arranged.map((id, position) => entry(id, position, true));
    // Every catalogue the account could add but has not: the same list the "Add a catalogue"
    // picker reads, kept after the arrangement so positions stay a single sequence.
    for (const id of arrangement.offerings.keys()) {
      if (arrangement.targets.has(id)) continue;
      rows.push(entry(id, rows.length, false));
    }
    const response: HomeLayoutResponse = {
      rows,
      layout: {
        order: arrangement.arranged,
        hidden: [...arrangement.hidden],
        feeds: arrangement.feedKeys,
        filters: [...arrangement.filters.values()],
        spotlight: account?.child
          ? []
          : [...new Set(layout?.spotlight ?? [])]
              .filter((id) => id !== "confirm" && arrangement.arranged.includes(id as HomeRowId))
              .slice(0, HOME_SPOTLIGHT_LIMIT),
      },
      filterOptions: {
        tmdb: hasTmdbKey?.() ?? false,
        libraries: store.libraries()
          .filter((library) => library.enabled && !library.unreachable && libraryVisible(library, viewer) && showsOnHome(library.id, store.libraries()))
          .map((library) => ({ id: library.id, name: library.name, type: library.type })),
      },
    };
    res.json(response);
  }));

  return homeBuilder;
}
