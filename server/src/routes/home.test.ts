import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import express from "express";
import { messageKeyOf } from "../errors.js";
import type { Follow, NewEpisode } from "../follows.js";
import { artworkRequests, images } from "../images.js";
import { configureSecureMode } from "../secure.js";
import { libraryPath, parseLibraryPath, relativeWithin, type LibraryRecord } from "../libraries.js";
import type { LibraryMetaStore } from "../library-meta-store.js";
import { LibrarySeenStore } from "../library-seen.js";
import type { TitleUnit } from "../library-match.js";
import type { BrowseItem } from "../library.js";
import { ListStore } from "../lists.js";
import { ResourceError } from "../media-resources.js";
import type { Store, UserPrefs } from "../store.js";
import { emptyUserData, type UserData, type UserRecord } from "../users.js";
import type { AddonOrders, AddonRecord, MetaItem } from "../types.js";
import { homeCatalogRowId, homeFeedSelectionKey, homeFilterRowId, type RemoteHomeCard } from "../home.js";
import { registerPersonalRoutes, type PersonalDeps } from "./personal.js";
import { asyncRoute } from "./context.js";
import { registerHomeRoutes, type CompletedJobView, type HomeDeps } from "./home.js";
import type { StoredTitleStatus } from "../title-status.js";

type WatchlistEntry = { type: string; id: string; name: string; poster?: string; addedAt: string };
type StoredProgress = {
  position: number; duration: number; title: string; path?: string; poster?: string; addonKey?: string;
  series?: { id: string; name: string; season: number; episode: number }; stableKey?: string;
  remote?: { libraryId: string; itemId: string; mediaSourceId: string }; updatedAt: string;
};
type WatchedMarker = { name: string; poster?: string; addonKey?: string; season: number; episode: number; updatedAt: string };
type MetaRecord = { type: string; id: string; name?: string; year?: string; season?: number; episode?: number; unmatched?: boolean };
/** `addonKey` stands for the follow the episode came from, which `include` reads. */
type EpisodeRow = NewEpisode & { ownerUserId: string; addonKey?: string };
type SuggestionRow = { key: string; label: string; libraryId: string; library: string; path: string; suggestion: { name: string; year?: number; poster?: string } };

const ALICE = "usr_00000001";
const BOB = "usr_00000002";
const ADMIN = "usr_00000003";
const SOURCE_KEY = "t:0123456789abcdef01234567";

const instancePrefs: UserPrefs = {
  uiLanguage: "en", audioLanguage: "en", subtitleLanguage: "en", downloadTitleLanguage: "ui",
  mergeByName: false, streamSort: "recommended", trackProgress: true, showResumeRow: true,
  upNextAt: "end", skipSegmentsAuto: false, hideSpoilers: false, skipBackSubtitles: true, subtitleMenuPreferredOnly: false, stillWatching: "3",
  secondAudioLanguage: "en",
  secondSubtitleLanguage: "en",
  tileSize: "medium", catalogTileShape: "poster", catalogOpen: "panel", resumeOpen: "detail", libraryTileShape: "poster", favoritesTileShape: "poster", resumeTileShape: "poster", followingTileShape: "poster", listsTileShape: "poster", homeTileShape: "wide", searchTileShape: "poster",
  startView: "catalog",
  libraryShelf: "resume",
};

interface Harness {
  base: string;
  /** The instance-wide addon orders the fake store answers. */
  instanceOrders?: AddonOrders;
  /** The accounts the harness answers as child accounts. */
  children: Set<string>;
  /** The child accounts with catalogue browsing ticked. */
  catalogueChildren: Set<string>;
  /** The addons the two accounts are pitched against. */
  addons: AddonRecord[];
  /** The library bindings a resume row resolves its show id from. */
  records: Record<string, MetaRecord>;
  /** Keys `describeLibraryPath` must answer as gone. */
  missing: Set<string>;
  /** Keys `describeLibraryPath` must answer as folders. */
  folders: Set<string>;
  /** The title units the library walk found; a Favourites fold reads a starred file's unit. */
  units: TitleUnit[];
  /** Keys `describeLibraryPath` must throw on, for the throwing-row case. */
  broken: Set<string>;
  /** The finished jobs `completedJobs()` hands out. */
  completed: CompletedJobView[];
  completedThrows: boolean;
  /** The first-seen index the recent row reads; a test seeds it with `observe` or `add`. */
  seen: LibrarySeenStore;
  /** The episodes `newEpisodes()` hands out, each tagged with its owner. */
  episodes: EpisodeRow[];
  episodesThrows: boolean;
  /** Every owner the episodes row asked about, in order. */
  newEpisodesCalls: string[];
  /** The marker reader the episodes row handed to `newEpisodes()`. */
  watched?: (metaId: string) => { season: number; episode: number } | undefined;
  /** The pending proposals `suggestionRows()` hands out. */
  suggestions: SuggestionRow[];
  suggestionsThrow: boolean;
  /** How many times the confirm row read the proposals. */
  suggestionCalls: number;
  /** Which account may edit which library, as `account:library`. */
  editable: Set<string>;
  /** The clock the tonight seed reads. */
  now: number;
  /** How long the fake metadata lookup waits before answering. */
  metaDelayMs: number;
  metaAnswer: MetaItem | null;
  /** A metadata provider that fails instead of answering. */
  metaThrows: boolean;
  /** Notified whenever a metadata lookup starts. */
  metaCall?: () => void;
  /** Every metadata request, including the artwork flag and the viewer it was scoped to. */
  metaCalls: Array<{ id: string; viewer: string | undefined; artwork: boolean }>;
  /** The cancellation signal each metadata request received. */
  metaSignals: Array<AbortSignal | undefined>;
  /** What `locateFileArtwork` answers; a thumbnail URL exists only when there is one. */
  artwork?: string;
  /** What a bound title folder answers; this is preferred over the file's episode frame. */
  folderArtwork?: string;
  /** Bound-title URLs supplied directly, including a stored gallery fallback. */
  localTitleArtwork?: (key: string) => Promise<{ poster?: string; wide?: string }>;
  artworkKeyCalls: string[];
  /** Whether `attachBrowseMeta` reports that it found metadata beyond the scan. */
  backfill?: boolean;
  /** Every series id the catalogue side was asked about, in order. */
  lookups: string[];
  /** Every manifest feed the Home route requested, including its required extras. */
  catalogCalls: Array<{ addonKey: string; type: string; catalogId: string; extras: Record<string, string | number> }>;
  /** How long the fake addon takes to answer a catalogue. */
  catalogDelayMs: number;
  /** The media-server stars the fake card projection hands out, in its own order. */
  remoteCards: RemoteHomeCard[];
  /** Every card page the favourite routes asked for. */
  remoteCalls: Array<{ filter: string; skip: number; limit: number; onHome: boolean }>;
  /** Every remote projection re-check, in the order it happened relative to other work. */
  remoteAssertions: number;
  remoteInvalid: boolean;
  events: string[];
  remoteThrows: boolean;
  remotePartial: boolean;
  data(user: string): UserData;
  close(): Promise<void>;
}

const library = (over: Partial<LibraryRecord> & { id: string; root: string }): LibraryRecord => ({
  name: over.id, type: "mixed", enabled: true, order: 0, addedAt: "", writeArtwork: false, ...over,
});

const fileItem = (relative: string): BrowseItem => {
  const label = relative.slice(relative.lastIndexOf("/") + 1);
  const numbered = /S(\d+)E(\d+)/i.exec(label);
  return {
    kind: "file", path: relative, label,
    season: numbered ? Number(numbered[1]) : null, episode: numbered ? Number(numbered[2]) : null,
    size: 0, modified: "2024-01-01T00:00:00.000Z",
  };
};

const folderItem = (relative: string): BrowseItem => ({
  kind: "folder", path: relative, name: relative.slice(relative.lastIndexOf("/") + 1),
  fileCount: 0, size: 0, modified: "2024-01-01T00:00:00.000Z",
});

const mount = async (options: {
  libraries?: LibraryRecord[]; deadlineMs?: number; now?: number;
  /** What TMDB would answer for a `type:tmdbId` pair; the harness learns it on the first ask. */
  tmdbPairs?: Record<string, string>; tmdbAsks?: string[];
} = {}): Promise<Harness> => {
  const knownPairs = new Map<string, string | null>();
  const libraries = options.libraries ?? [];
  const addons: AddonRecord[] = [];
  const records: Record<string, MetaRecord> = {};
  const missing = new Set<string>();
  const folders = new Set<string>();
  const broken = new Set<string>();
  const seenDir = await mkdtemp(path.join(tmpdir(), "home-seen-"));
  const seen = new LibrarySeenStore(seenDir);
  await seen.load();
  const state: Harness = {
    base: "", addons, records, missing, folders, units: [], broken, completed: [], completedThrows: false, seen,
    episodes: [], episodesThrows: false, newEpisodesCalls: [], suggestions: [], suggestionsThrow: false, suggestionCalls: 0, editable: new Set(),
    now: options.now ?? Date.parse("2026-01-15T12:00:00.000Z"),
    metaDelayMs: 0, metaAnswer: null, metaThrows: false, metaCalls: [], metaSignals: [], lookups: [], catalogCalls: [], catalogDelayMs: 0,
    artworkKeyCalls: [],
    remoteCards: [], remoteCalls: [], remoteAssertions: 0, remoteInvalid: false, events: [], remoteThrows: false, remotePartial: false,
    children: new Set(), catalogueChildren: new Set(),
    data: () => { throw new Error("not mounted"); }, close: async () => undefined,
  };
  const users = new Map<string, UserData>([[ALICE, emptyUserData()], [BOB, emptyUserData()], [ADMIN, emptyUserData()]]);
  const roleOf = (id: string) => (id === ADMIN ? "admin" : "user");
  const userOf = (req?: express.Request) => {
    const id = req?.header("x-user");
    return id && users.has(id) ? id : undefined;
  };
  const personalDeps: PersonalDeps = {
    store: { libraries: () => libraries, addons: () => addons, addonOrders: () => state.instanceOrders, userData: (id: string) => users.get(id) ?? emptyUserData(), settings: () => ({ ...instancePrefs }) } as unknown as Store,
    nestedHidden: () => false,
    needsSetup: () => false,
    currentSession: () => undefined,
    currentUser: (req) => {
      const id = userOf(req);
      return id ? { id, username: id, role: roleOf(id), child: state.children.has(id), catalogue: state.catalogueChildren.has(id) } as unknown as UserRecord : undefined;
    },
    currentDevice: () => undefined,
    isSecure: () => false,
    stopOwnedPlayback: async () => undefined,
    stopUserSessions: async () => undefined,
    requireAccess: () => undefined,
    stopContentAccess: async () => undefined,
    attachBrowseMeta: async (item) => ({ item, backfill: state.backfill ?? false }),
    cachedMeta: async (_type, id, _language, viewer, opts) => {
      state.lookups.push(id);
      state.metaCalls.push({ id, viewer: viewer?.id, artwork: opts?.artwork === true });
      state.metaCall?.();
      state.events.push(`meta:${id}`);
      state.metaSignals.push(opts?.signal);
      if (state.metaDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, state.metaDelayMs));
      if (state.metaThrows) throw new Error("metadata is unavailable");
      return state.metaAnswer;
    },
    dataOf: (req) => {
      const id = userOf(req);
      if (!id) throw new ResourceError(401, "AUTH_REQUIRED");
      return users.get(id)!;
    },
    describeLibraryPath: async (key) => {
      if (broken.has(key)) throw new Error("the library read blew up");
      if (missing.has(key)) return undefined;
      const relative = parseLibraryPath(key)?.relative ?? key;
      return folders.has(key) ? folderItem(relative) : fileItem(relative);
    },
    // Mirrors production: a wire path is qualified against the single library, a key that
    // already names one is left alone, and an install this stub cannot attribute keeps it as
    // it is rather than guessing.
    libraryKey: (value) => {
      const parsed = parseLibraryPath(value);
      if (parsed) return libraryPath(parsed.libraryId, parsed.relative);
      return libraries.length === 1 ? libraryPath(libraries[0]!.id, value) : value;
    },
    libraryOfKey: (key) => {
      const parsed = parseLibraryPath(key)!;
      return { library: libraries.find((item) => item.id === parsed.libraryId)!, relative: parsed.relative };
    },
    libraryUnits: async () => state.units,
    locateFileArtwork: async () => state.artwork,
    locateFolderArtworkPair: async () => ({ poster: state.folderArtwork, wide: undefined }),
    markersOf: (data) => data.watchedSeries as Record<string, WatchedMarker>,
    metaStore: { qualifiedMeta: () => records } as unknown as LibraryMetaStore,
    posterOf: (value) => (value ? String(value) : undefined),
    prefsOf: (req) => {
      const id = userOf(req);
      return { ...instancePrefs, ...(id ? users.get(id)!.prefs : {}) } as UserPrefs;
    },
    progressOf: (data) => data.progress as Record<string, StoredProgress>,
    scheduleFileArtwork: () => undefined,
    scheduleFolderArtwork: () => undefined,
    setLibraryFavorite: async () => undefined,
    titleArtworkUrls: async (key) => {
      state.artworkKeyCalls.push(key);
      if (state.localTitleArtwork) return state.localTitleArtwork(key);
      if (!state.folderArtwork || (!state.folders.has(key) && !state.records[key])) return {};
      const parsed = parseLibraryPath(key);
      const wire = parsed && libraries.length === 1 ? relativeWithin(libraries[0]!.id, key) : key;
      return { poster: `thumb:${wire}` };
    },
    thumbUrl: async (_param, value, art, shape) => (art ? `thumb:${value}${shape === "wide" ? ":wide" : ""}` : undefined),
    updateData: async (req, mutate) => {
      const id = userOf(req);
      if (!id) throw new ResourceError(401, "AUTH_REQUIRED");
      mutate(users.get(id)!);
    },
    updateDataLater: async (req, mutate) => {
      const id = userOf(req);
      if (!id) throw new ResourceError(401, "AUTH_REQUIRED");
      mutate(users.get(id)!);
    },
    updateDataUnlessUnchanged: async (req, mutate) => {
      const id = userOf(req);
      if (!id) throw new ResourceError(401, "AUTH_REQUIRED");
      mutate(users.get(id)!);
    },
    watchlistOf: (data) => data.watchlist as Record<string, WatchlistEntry>,
    titleStatusOf: (data) => (data.titleStatus ?? {}) as Record<string, StoredTitleStatus>,
    // The remote half is a card projection here; the media-server read itself has its own suite.
    remotePersonal: {
      clearTitleFavorites: () => undefined,
      forgetTitlePositions: async () => undefined,
      cards: async (_authority: unknown, options: { filter: string; skip?: number; limit?: number; onHome?: boolean; excludeTitles?: ReadonlySet<string> }) => {
        state.remoteCalls.push({ filter: options.filter, skip: options.skip ?? 0, limit: options.limit ?? 60, onHome: options.onHome === true });
        if (state.remoteThrows) throw new Error("the media server is unavailable");
        const skip = options.skip ?? 0;
        const limit = options.limit ?? 60;
        // As the media-server read does: a title the local half draws is not drawn again.
        const cards = state.remoteCards.filter((card) => !card.identity || !options.excludeTitles?.has(`${card.identity.type}:${card.identity.id}`));
        return { items: cards.slice(skip, skip + limit), total: cards.length,
          ...(state.remotePartial ? { partial: true } : {}) };
      },
      assertCardsCurrent: () => {
        state.remoteAssertions += 1;
        state.events.push("assert");
        if (state.remoteInvalid) throw new Error("the remote projection changed");
      },
    } as unknown as PersonalDeps["remotePersonal"],
    authorityOf: () => ({ actor: { id: ALICE, secret: "unused" }, assertCurrent: () => undefined }),
    wirePath: (key) => {
      const parsed = parseLibraryPath(key);
      return parsed && libraries.length === 1 ? relativeWithin(libraries[0]!.id, key) : key;
    },
    watchHistoryEnabled: () => true,
    linkedTrackers: () => [],
    trackerQueued: () => undefined,
    titleIdentity: (_type, id) => {
      if (id === "tmdb:603") return { canonical: "tt0133093", aliases: [id] };
      if (id === "tt0133093") return { canonical: id, aliases: ["tmdb:603"] };
      return { canonical: id, aliases: [] };
    },
  };
  const app = express();
  app.use(express.json());
  app.use(artworkRequests);
  const personal = registerPersonalRoutes(app, personalDeps);
  const homeDeps: HomeDeps = {
    ...personalDeps,
    lists: new ListStore(),
    listLocalTitles: () => new Map(Object.entries(records).flatMap(([key, record]) =>
      record.id && (record.type === "movie" || record.type === "series") ? [[`${record.type}:${record.id}`, key]] : [])),
    remoteLibraries: async () => [],
    matchingItems: async () => [],
    personal,
    remotePersonal: personalDeps.remotePersonal,
    authorityOf: () => ({ actor: { id: "usr_00000001", secret: "unused" }, assertCurrent: () => undefined }),
    completedJobs: () => { if (state.completedThrows) throw new Error("the queue is unavailable"); return state.completed; },
    newEpisodes: (ownerUserId, watched, include = () => true) => {
      if (state.episodesThrows) throw new Error("the follows are unavailable");
      state.newEpisodesCalls.push(ownerUserId);
      state.watched = watched;
      return state.episodes
        .filter((item) => item.ownerUserId === ownerUserId && include({ id: item.followId, ...(item.addonKey ? { addonKey: item.addonKey } : {}) } as Follow))
        .map(({ ownerUserId: _owner, addonKey: _addon, ...item }) => item);
    },
    describeLibraryPath: personalDeps.describeLibraryPath,
    locateFileArtwork: personalDeps.locateFileArtwork,
    locateFolderArtworkPair: personalDeps.locateFolderArtworkPair,
    thumbUrl: personalDeps.thumbUrl,
    scheduleFileArtwork: personalDeps.scheduleFileArtwork,
    scheduleFolderArtwork: personalDeps.scheduleFolderArtwork,
    wirePath: personalDeps.wirePath,
    dataOf: personalDeps.dataOf,
    markersOf: personalDeps.markersOf,
    progressOf: personalDeps.progressOf,
    metaStore: personalDeps.metaStore,
    seen,
    rights: { may: (userId, right, libraryId) => right === "editMetadata" && Boolean(userId) && state.editable.has(`${userId}:${libraryId}`) },
    suggestionRows: async () => {
      state.suggestionCalls += 1;
      if (state.suggestionsThrow) throw new Error("the proposals are unavailable");
      return state.suggestions;
    },
    homeCatalog: async (addon, type, catalogId, extras) => {
      state.catalogCalls.push({ addonKey: addon.key, type, catalogId, extras: { ...extras } });
      if (state.catalogDelayMs) await new Promise((resolve) => setTimeout(resolve, state.catalogDelayMs));
      const numbers = type === "movie" ? [1, 3, 5] : [2, 4, 6];
      return [...numbers, numbers[0]!].map((number) => ({
        id: `${catalogId}-tt${number}`, type, name: `${catalogId} ${type === "movie" ? "Film" : "Seriál"} ${number}`,
        ...(type === "movie" ? { poster: "https://img/film.jpg", year: 2025 } : {}),
      }));
    },
    now: () => state.now,
    homeLookupDeadlineMs: options.deadlineMs,
    ...(options.tmdbPairs ? {
      imdbOfTmdb: (type: "movie" | "series", tmdbId: number) => knownPairs.get(`${type}:${tmdbId}`),
      learnImdbOfTmdb: async (type: "movie" | "series", tmdbId: number) => {
        options.tmdbAsks?.push(`${type}:${tmdbId}`);
        knownPairs.set(`${type}:${tmdbId}`, options.tmdbPairs?.[`${type}:${tmdbId}`] ?? null);
      },
    } : {}),
  };
  const home = registerHomeRoutes(app, homeDeps);
  app.get("/api/test/titles/:from", asyncRoute(async (req, res) => {
    res.json(await (req.params.from === "favorites" ? personal.favoriteTitles : home.startedTitles)(req));
  }));
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : 400;
    res.status(status).json({
      error: error instanceof Error ? error.message : String(error),
      code: error instanceof ResourceError ? error.code : undefined,
      messageKey: messageKeyOf(error),
    });
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  state.base = `http://127.0.0.1:${port}`;
  state.data = (user) => users.get(user)!;
  state.close = async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(seenDir, { recursive: true, force: true });
  };
  return state;
};

const api = (base: string, pathname: string, user?: string) =>
  fetch(`${base}${pathname}`, { headers: user ? { "x-user": user } : {} });

interface HomeRowView { status: string; items: Array<Record<string, unknown>>; hasMore: boolean; partial?: boolean; total?: number; error?: unknown }

const allRows = async (harness: Harness, user: string): Promise<Record<string, HomeRowView>> =>
  (await (await api(harness.base, "/api/home", user)).json() as { rows: Record<string, HomeRowView> }).rows;

test("GET /api/home answers with the whole envelope and private caching", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const response = await api(harness.base, "/api/home", ALICE);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  const body = await response.json() as { generatedAt: string; rows: Record<string, unknown> };
  assert.equal(typeof body.generatedAt, "string");
  assert.deepEqual(Object.keys(body.rows).sort(), ["completed", "episodes", "favorites", "recent", "resume", "tonight"],
    "an ordinary account gets no administrator row");
});

test("GET /api/home is refused without a session, the way the personal routes refuse", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const response = await api(harness.base, "/api/home");
  assert.equal(response.status, 401);
  assert.equal((await response.json() as { code?: string }).code, "AUTH_REQUIRED");
});

test("each account sees only its own continue-watching and completed rows", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE, BOB] })] });
  t.after(harness.close);
  harness.data(ALICE).progress = { "movie:tt1": { position: 60, duration: 600, title: "Heat", updatedAt: "2024-01-02T00:00:00.000Z" } };
  harness.data(BOB).progress = { "movie:tt2": { position: 30, duration: 600, title: "Ronin", updatedAt: "2024-01-01T00:00:00.000Z" } };
  harness.completed = [
    { id: "a", title: "Alice film", ownerUserId: ALICE, status: "completed", target: "lib_00000001/A.mkv", completedAt: "2024-02-01T00:00:00.000Z" },
    { id: "b", title: "Bob film", ownerUserId: BOB, status: "completed", target: "lib_00000001/B.mkv", completedAt: "2024-02-02T00:00:00.000Z" },
  ];

  const alice = await allRows(harness, ALICE);
  assert.deepEqual(alice.resume!.items.map((item) => item.key), ["movie:tt1"]);
  assert.deepEqual(alice.completed!.items.map((item) => item.title), ["Alice film"]);

  const bob = await allRows(harness, BOB);
  assert.deepEqual(bob.resume!.items.map((item) => item.key), ["movie:tt2"]);
  assert.deepEqual(bob.completed!.items.map((item) => item.title), ["Bob film"]);
});

test("a dropped title leaves Home and Continue watching until a newer play", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media" })] });
  t.after(harness.close);
  harness.data(ALICE).progress = {
    "series:tt1:1:2": {
      position: 30, duration: 100, title: "Show", series: { id: "tt1", name: "Show", season: 1, episode: 2 },
      updatedAt: "2025-01-01T00:00:00.000Z",
    },
  };
  harness.data(ALICE).titleStatus = {
    "series:tt1": { status: "dropped", updatedAt: "2025-01-02T00:00:00.000Z", ids: ["tt1"] },
  };

  assert.deepEqual((await allRows(harness, ALICE)).resume!.items, []);
  assert.deepEqual(await resumePageOf(harness, "", ALICE), { items: [], total: 0, pending: false });

  (harness.data(ALICE).titleStatus!["series:tt1"] as StoredTitleStatus).updatedAt = "2020-01-01T00:00:00.000Z";
  const played = await fetch(`${harness.base}/api/progress`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-user": ALICE },
    body: JSON.stringify({
      key: "series:tt1:1:2", position: 40, duration: 100, title: "Show",
      series: { id: "tt1", name: "Show", season: 1, episode: 2 },
    }),
  });
  assert.equal(played.status, 204);

  assert.deepEqual((await allRows(harness, ALICE)).resume!.items.map((item) => item.key), ["series:tt1:1:2"]);
  assert.deepEqual((await resumePageOf(harness, "", ALICE)).items.map((item) => item.key), ["series:tt1:1:2"]);
});

test("a dropped unbound library show leaves Home until a newer play of its file", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  const folder = "lib_00000001/Shows/Local";
  const file = `${folder}/Season 01/Local - S01E02.mkv`;
  // A film of its own beside it has no series status, even under a folder id someone dropped.
  const filmFolder = "lib_00000001/Shows/Local Film";
  const film = `${filmFolder}/Local Film.mkv`;
  harness.units.push(
    { key: folder, kind: "series", relative: "Shows/Local", sampleFiles: [file] },
    { key: filmFolder, kind: "movie", relative: "Shows/Local Film", sampleFiles: [film] },
  );
  harness.data(ALICE).progress = {
    [`file:${file}`]: { position: 30, duration: 600, title: "Local", path: file, updatedAt: "2025-01-01T00:00:00.000Z" },
    [`file:${film}`]: { position: 30, duration: 600, title: "Film", path: film, updatedAt: "2024-12-01T00:00:00.000Z" },
  };
  harness.data(ALICE).titleStatus = {
    [`series:local:${folder}`]: { status: "dropped", updatedAt: "2025-01-02T00:00:00.000Z", ids: [`local:${folder}`] },
    [`series:local:${filmFolder}`]: { status: "dropped", updatedAt: "2025-01-02T00:00:00.000Z", ids: [`local:${filmFolder}`] },
  };
  const filmKey = "file:Shows/Local Film/Local Film.mkv";

  assert.deepEqual((await allRows(harness, ALICE)).resume!.items.map((item) => item.key), [filmKey]);
  assert.deepEqual((await resumePageOf(harness, "", ALICE)).items.map((item) => item.key), [filmKey],
    "nor in the merged Continue watching");

  (harness.data(ALICE).progress[`file:${file}`] as { updatedAt: string }).updatedAt = "2025-01-03T00:00:00.000Z";
  assert.deepEqual((await allRows(harness, ALICE)).resume!.items.map((item) => item.key),
    ["file:Shows/Local/Season 01/Local - S01E02.mkv", filmKey]);
});

test("a dropped TMDB film hides its IMDb resume card", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.data(ALICE).progress = {
    "movie:tt0133093": {
      position: 30, duration: 100, title: "The Matrix", updatedAt: "2025-01-01T00:00:00.000Z",
    },
  };
  harness.data(ALICE).titleStatus = {
    "movie:tmdb:603": {
      status: "dropped", updatedAt: "2025-01-02T00:00:00.000Z", ids: ["tmdb:603"],
    },
  };

  assert.deepEqual((await allRows(harness, ALICE)).resume!.items, []);
});

test("a dropped title hides a remote resume card by its updatedAt", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.remoteCards = [{
    kind: "remote", key: "remote:show", title: "Show", provider: "jellyfin",
    libraryId: "lib", libraryName: "Shows", itemId: "item", itemType: "series",
    progress: { position: 20, duration: 100 }, identity: { type: "series", id: "tt1" },
    updatedAt: "2025-01-01T00:00:00.000Z",
  }];
  harness.data(ALICE).titleStatus = {
    "series:tt1": { status: "dropped", updatedAt: "2025-01-02T00:00:00.000Z", ids: ["tt1"] },
  };

  assert.deepEqual((await allRows(harness, ALICE)).resume!.items, []);
});

test("an unreadable remote resume time does not escape a drop", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.remoteCards = [{
    kind: "remote", key: "remote:show", title: "Show", provider: "jellyfin",
    libraryId: "lib", libraryName: "Shows", itemId: "item", itemType: "series",
    progress: { position: 20, duration: 100 }, identity: { type: "series", id: "tt1" },
    updatedAt: "",
  }];
  harness.data(ALICE).titleStatus = {
    "series:tt1": { status: "dropped", updatedAt: "2025-01-02T00:00:00.000Z", ids: ["tt1"] },
  };

  assert.deepEqual((await allRows(harness, ALICE)).resume!.items, []);
});

test("an administrator's completed row holds only their own jobs", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media" })] });
  t.after(harness.close);
  harness.completed = [
    { id: "a", title: "Alice film", ownerUserId: ALICE, status: "completed", target: "lib_00000001/A.mkv", completedAt: "2024-02-01T00:00:00.000Z" },
    { id: "b", title: "Admin film", ownerUserId: ADMIN, status: "completed", target: "lib_00000001/B.mkv", completedAt: "2024-02-02T00:00:00.000Z" },
  ];

  const admin = await allRows(harness, ADMIN);
  assert.deepEqual(admin.completed!.items.map((item) => item.title), ["Admin film"]);
});

test("a revoked library drops its resume, completed and favourite cards", async (t) => {
  const harness = await mount({
    libraries: [
      library({ id: "lib_00000001", root: "/media/films" }),
      library({ id: "lib_00000002", root: "/media/shows", visibleTo: [ALICE] }),
    ],
  });
  t.after(harness.close);
  harness.data(ALICE).favorites = ["lib_00000001/Films/Heat.mkv", "lib_00000002/Shows/01.mkv"];
  harness.data(ALICE).progress = {
    "file:lib_00000001/Films/Heat.mkv": { position: 60, duration: 600, title: "Heat", path: "lib_00000001/Films/Heat.mkv", updatedAt: "2024-01-02T00:00:00.000Z" },
    "file:lib_00000002/Shows/01.mkv": { position: 30, duration: 600, title: "Pilot", path: "lib_00000002/Shows/01.mkv", updatedAt: "2024-01-01T00:00:00.000Z" },
  };
  harness.completed = [
    { id: "a", title: "Lost", ownerUserId: ALICE, status: "completed", target: "lib_00000001/Lost.mkv", completedAt: "2024-02-02T00:00:00.000Z" },
    { id: "b", title: "Kept", ownerUserId: ALICE, status: "completed", target: "lib_00000002/Kept.mkv", completedAt: "2024-02-01T00:00:00.000Z" },
  ];

  const rows = await allRows(harness, ALICE);
  assert.deepEqual(rows.resume!.items.map((item) => item.key), ["file:lib_00000002/Shows/01.mkv"]);
  assert.deepEqual(rows.completed!.items.map((item) => item.title), ["Kept"]);
  assert.deepEqual(rows.favorites!.items.map((item) => item.path), ["lib_00000002/Shows/01.mkv"]);
});

test("an ordinary account's Home holds their own rows, no confirm, and nothing from a library they cannot see", async (t) => {
  const harness = await mount({
    libraries: [
      library({ id: "lib_00000001", root: "/media/films" }),
      library({ id: "lib_00000002", root: "/media/shows", visibleTo: [ALICE] }),
    ],
  });
  t.after(harness.close);
  harness.data(ALICE).favorites = ["lib_00000001/Films/Heat.mkv", "lib_00000002/Shows/01.mkv"];
  harness.data(ALICE).progress = {
    "file:lib_00000002/Shows/01.mkv": { position: 30, duration: 600, title: "Pilot", path: "lib_00000002/Shows/01.mkv", updatedAt: "2024-01-01T00:00:00.000Z" },
  };
  harness.completed = [
    { id: "a", title: "Private", ownerUserId: ALICE, status: "completed", target: "lib_00000001/Private.mkv", completedAt: "2024-02-02T00:00:00.000Z" },
    { id: "b", title: "Mine", ownerUserId: ALICE, status: "completed", target: "lib_00000002/Mine.mkv", completedAt: "2024-02-01T00:00:00.000Z" },
  ];

  const response = await api(harness.base, "/api/home", ALICE);
  assert.equal(response.status, 200, "Home answers an ordinary account");
  const body = await response.json() as { rows: Record<string, HomeRowView>; order: Array<{ id: string }> };
  assert.equal("confirm" in body.rows, false, "the administrator row is absent from rows");
  assert.equal(body.order.some((entry) => entry.id === "confirm"), false, "and from the order");
  assert.deepEqual(body.rows.resume!.items.map((item) => item.key), ["file:lib_00000002/Shows/01.mkv"]);
  assert.deepEqual(body.rows.favorites!.items.map((item) => item.path), ["lib_00000002/Shows/01.mkv"]);
  assert.deepEqual(body.rows.completed!.items.map((item) => item.title), ["Mine"]);
  const cards = Object.values(body.rows).flatMap((row) => row.items as Array<{ key?: string; path?: string }>);
  assert.equal(cards.some((card) => `${card.key ?? ""}${card.path ?? ""}`.includes("lib_00000001")), false,
    "nothing from the library the account cannot see reaches a card");
});

test("a completed job whose library is switched off or whose file is gone yields no card", async (t) => {
  const harness = await mount({
    libraries: [
      library({ id: "lib_00000001", root: "/media/on", visibleTo: [ALICE] }),
      library({ id: "lib_00000002", root: "/media/off", enabled: false, visibleTo: [ALICE] }),
    ],
  });
  t.after(harness.close);
  harness.completed = [
    { id: "a", title: "On", ownerUserId: ALICE, status: "completed", target: "lib_00000001/A.mkv", completedAt: "2024-02-03T00:00:00.000Z" },
    { id: "b", title: "Disabled", ownerUserId: ALICE, status: "completed", target: "lib_00000002/B.mkv", completedAt: "2024-02-02T00:00:00.000Z" },
    { id: "c", title: "Gone", ownerUserId: ALICE, status: "completed", target: "lib_00000001/Gone.mkv", completedAt: "2024-02-01T00:00:00.000Z" },
  ];
  harness.missing.add("lib_00000001/Gone.mkv");

  const rows = await allRows(harness, ALICE);
  assert.deepEqual(rows.completed!.items.map((item) => item.title), ["On"]);
});

test("completed and tonight share a bound title's poster and real backdrop", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  const titleKey = "lib_00000001/Films/Heat";
  const wide = "https://images.example/heat-wide.jpg";
  harness.records[titleKey] = { type: "movie", id: "tt9", name: "Heat" };
  harness.folders.add(titleKey);
  harness.folderArtwork = "heat-poster.jpg";
  harness.artwork = "episode-frame.jpg";
  harness.metaAnswer = { id: "tt9", type: "movie", name: "Heat", poster: "https://images.example/heat.jpg", background: wide } as MetaItem;
  harness.completed = [{
    id: "done", title: "Heat", ownerUserId: ALICE, status: "completed",
    target: "lib_00000001/Films/Heat/Heat.mkv", completedAt: "2024-02-01T00:00:00.000Z",
  }];

  const rows = (await (await api(harness.base, "/api/home?rows=completed,tonight", ALICE)).json() as { rows: Record<string, HomeRowView> }).rows;

  assert.equal(rows.completed!.items[0]!.poster, "thumb:Films/Heat");
  assert.equal(rows.completed!.items[0]!.wide, images.proxied(wide));
  assert.equal(rows.tonight!.items[0]!.poster, "thumb:Films/Heat");
  assert.equal(rows.tonight!.items[0]!.wide, images.proxied(wide));
  assert.deepEqual(harness.metaCalls, [{ id: "tt9", viewer: ALICE, artwork: true }]);
});

test("a stored catalogue row of a revoked addon is dropped while its own title artwork is still repaired", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media" })] });
  t.after(harness.close);
  harness.addons.push(
    { key: "mine", manifestUrl: "https://mine/manifest.json", role: "both", enabled: true, globalSearch: true, addedAt: "", allowedUsers: [ALICE], manifest: { id: "mine", name: "Mine", version: "1" } } as AddonRecord,
    { key: "theirs", manifestUrl: "https://theirs/manifest.json", role: "both", enabled: true, globalSearch: true, addedAt: "", manifest: { id: "theirs", name: "Theirs", version: "1" } } as AddonRecord);
  harness.data(ALICE).progress = {
    "series:tt1:1:2": { position: 60, duration: 600, title: "Mine", addonKey: "mine", series: { id: "tt1", name: "Mine", season: 1, episode: 2 }, updatedAt: "2024-01-02T00:00:00.000Z" },
    "series:tt2:1:2": { position: 60, duration: 600, title: "Theirs", addonKey: "theirs", series: { id: "tt2", name: "Theirs", season: 1, episode: 2 }, updatedAt: "2024-01-01T00:00:00.000Z" },
  };
  harness.data(ALICE).watchedSeries = {
    tt1: { name: "Mine", addonKey: "mine", season: 1, episode: 2, updatedAt: "2024-01-02T00:00:00.000Z" },
    tt2: { name: "Theirs", addonKey: "theirs", season: 1, episode: 2, updatedAt: "2024-01-01T00:00:00.000Z" },
  };

  const rows = await allRows(harness, ALICE);
  assert.deepEqual(rows.resume!.items.map((item) => item.key), ["series:tt1:1:2"]);
  assert.deepEqual(harness.lookups, ["tt1"], "only the visible title is looked up for its poster");
});

test("a marker whose addon the caller may not use is never looked up", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media" })] });
  t.after(harness.close);
  harness.addons.push(
    { key: "mine", manifestUrl: "https://mine/manifest.json", role: "both", enabled: true, globalSearch: true, addedAt: "", allowedUsers: [ALICE], manifest: { id: "mine", name: "Mine", version: "1" } } as AddonRecord,
    { key: "theirs", manifestUrl: "https://theirs/manifest.json", role: "both", enabled: true, globalSearch: true, addedAt: "", manifest: { id: "theirs", name: "Theirs", version: "1" } } as AddonRecord);
  harness.metaAnswer = { id: "tt1", type: "series", name: "Mine", videos: [{ season: 1, episode: 2, name: "Second" }] } as MetaItem;
  harness.data(ALICE).watchedSeries = {
    tt1: { name: "Mine", addonKey: "mine", season: 1, episode: 1, updatedAt: "2024-01-02T00:00:00.000Z" },
    tt2: { name: "Theirs", addonKey: "theirs", season: 1, episode: 1, updatedAt: "2024-01-01T00:00:00.000Z" },
  };

  const rows = await allRows(harness, ALICE);
  assert.deepEqual(new Set(harness.lookups), new Set(["tt1"]), "the addon the account may not use was contacted");
  assert.deepEqual(rows.resume!.items.map((item) => item.key), ["series:tt1:1:2"]);
});

test("a lookup that exceeds the deadline omits its card, marks the row partial and keeps the marker", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media" })], deadlineMs: 5 });
  t.after(harness.close);
  harness.metaDelayMs = 60;
  harness.metaAnswer = { id: "tt1", type: "series", name: "Mine", videos: [{ season: 1, episode: 2, name: "Second" }] } as MetaItem;
  harness.data(ALICE).watchedSeries = { tt1: { name: "Mine", season: 1, episode: 1, updatedAt: "2024-01-02T00:00:00.000Z" } };

  const rows = await allRows(harness, ALICE);
  assert.equal(rows.resume!.partial, true);
  assert.deepEqual(rows.resume!.items, []);
  assert.deepEqual(Object.keys(harness.data(ALICE).watchedSeries), ["tt1"], "a timeout never deletes the marker");
});

test("a show that ran out of episodes has no row, and its marker waits for the next one", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media" })] });
  t.after(harness.close);
  harness.metaAnswer = { id: "tt1", type: "series", name: "Mine", videos: [{ season: 1, episode: 1, name: "Only" }] } as MetaItem;
  harness.data(ALICE).watchedSeries = { tt1: { name: "Mine", season: 1, episode: 1, updatedAt: "2024-01-02T00:00:00.000Z" } };

  const rows = await allRows(harness, ALICE);
  assert.deepEqual(rows.resume!.items, []);
  const marker = { name: "Mine", season: 1, episode: 1, updatedAt: "2024-01-02T00:00:00.000Z" };
  assert.deepEqual(harness.data(ALICE).watchedSeries, { tt1: { ...marker, ended: true } });

  harness.metaAnswer = { id: "tt1", type: "series", name: "Mine", videos: [{ season: 1, episode: 1, name: "Only" }, { season: 2, episode: 1, name: "Back" }] } as MetaItem;
  assert.equal((await allRows(harness, ALICE)).resume!.items.length, 1, "the next season brings the row back");
  assert.deepEqual(harness.data(ALICE).watchedSeries, { tt1: marker });
});

test("?rows= names which rows come back and an unknown name is ignored", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const some = await allRows(harness, ALICE);
  assert.deepEqual(Object.keys(some).sort(), ["completed", "episodes", "favorites", "recent", "resume", "tonight"]);

  const filtered = await (await api(harness.base, "/api/home?rows=resume,favorites", ALICE)).json() as { rows: Record<string, unknown> };
  assert.deepEqual(Object.keys(filtered.rows).sort(), ["favorites", "resume"]);

  const unknown = await (await api(harness.base, "/api/home?rows=nope", ALICE)).json() as { rows: Record<string, unknown> };
  assert.deepEqual(unknown.rows, {});
});

test("Home loads each selected addon catalog feed into its own seeded carousel", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.addons.push({ key: "cinemeta", manifestUrl: "https://cinemeta/manifest.json", role: "catalog", enabled: true,
    globalSearch: true, showOnHome: true, addedAt: "", allowedUsers: [ALICE],
    manifest: { id: "com.linvo.cinemeta", name: "Cinemeta", version: "1", catalogs: [
      { type: "movie", id: "top" }, { type: "series", id: "top" },
      { type: "movie", id: "featured", extra: [{ name: "genre", isRequired: true, options: ["Drama", "Comedy"] }] },
    ] } } as AddonRecord);

  const movie = homeCatalogRowId("cinemeta", "movie", "top");
  const series = homeCatalogRowId("cinemeta", "series", "top");
  const featured = homeCatalogRowId("cinemeta", "movie", "featured");
  const query = `rows=${movie},${series},${featured}`;
  const first = await (await api(harness.base, `/api/home?${query}&shuffle=0`, ALICE)).json() as { rows: Record<string, HomeRowView> };
  const repeated = await (await api(harness.base, `/api/home?${query}&shuffle=0`, ALICE)).json() as { rows: Record<string, HomeRowView> };
  const second = await (await api(harness.base, `/api/home?${query}&shuffle=1`, ALICE)).json() as { rows: Record<string, HomeRowView> };
  const movies = first.rows[movie]!.items;
  const shows = first.rows[series]!.items;
  const featuredMovies = first.rows[featured]!.items;
  assert.equal(movies.length, 3);
  assert.equal(shows.length, 3);
  assert.equal(featuredMovies.length, 3);
  assert.deepEqual(movies.map((item) => (item as { type: string }).type), Array(3).fill("movie"));
  assert.deepEqual(shows.map((item) => (item as { type: string }).type), Array(3).fill("series"));
  assert.deepEqual(movies.map((item) => item.kind), Array(3).fill("discovery"));
  assert.deepEqual(movies.map((item) => item.key), repeated.rows[movie]!.items.map((item) => item.key));
  assert.deepEqual(featuredMovies.map((item) => item.key), repeated.rows[featured]!.items.map((item) => item.key));
  assert.notDeepEqual(movies.map((item) => item.key), second.rows[movie]!.items.map((item) => item.key));
  assert.notDeepEqual(featuredMovies.map((item) => item.key), second.rows[featured]!.items.map((item) => item.key));
  assert.deepEqual(new Set(harness.catalogCalls.map(({ type, catalogId }) => `${type}:${catalogId}`)),
    new Set(["movie:top", "series:top", "movie:featured"]));
  assert.equal(harness.catalogCalls.filter((call) => call.catalogId === "featured").every((call) => call.extras.genre === "Drama"), true);
});

test("GET /api/home states the display order, addon carousels between because and episodes", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.addons.push({ key: "cinemeta", manifestUrl: "https://cinemeta/manifest.json", role: "catalog", enabled: true,
    globalSearch: true, showOnHome: true, addedAt: "", allowedUsers: [ALICE],
    manifest: { id: "com.linvo.cinemeta", name: "Cinemeta", version: "1", catalogs: [
      { type: "movie", id: "top" },
      { type: "series", id: "top", name: "Top series" },
    ] } } as AddonRecord);
  const movie = homeCatalogRowId("cinemeta", "movie", "top");
  const series = homeCatalogRowId("cinemeta", "series", "top");

  const admin = await (await api(harness.base, "/api/home", ADMIN)).json() as { order: Array<{ id: string; title?: string }> };
  assert.deepEqual(admin.order, [
    { id: "resume" }, { id: "favorites" }, { id: "tonight" }, { id: "because" },
    { id: movie, title: "Cinemeta · top" },
    { id: series, title: "Cinemeta · Top series" },
    { id: "episodes" }, { id: "completed" }, { id: "recent" }, { id: "confirm" },
  ]);

  const alice = await (await api(harness.base, "/api/home", ALICE)).json() as { order: Array<{ id: string }> };
  assert.deepEqual(alice.order.map((entry) => entry.id),
    ["resume", "favorites", "tonight", "because", movie, series, "episodes", "completed", "recent"]);

  const bob = await (await api(harness.base, "/api/home", BOB)).json() as { order: Array<{ id: string }> };
  assert.deepEqual(bob.order.map((entry) => entry.id), ["resume", "favorites", "tonight", "because", "episodes", "completed", "recent"],
    "an addon the account may not use contributes no entry");
});

test("?rows= still carries the whole order", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const body = await (await api(harness.base, "/api/home?rows=resume", ALICE)).json() as { order: Array<{ id: string }>; rows: Record<string, unknown> };
  assert.deepEqual(Object.keys(body.rows), ["resume"]);
  assert.deepEqual(body.order.map((entry) => entry.id), ["resume", "favorites", "tonight", "because", "episodes", "completed", "recent"]);
});

test("a catalogue that misses the deadline comes back partial and the next request draws it from memory", async (t) => {
  const harness = await mount({ deadlineMs: 5 });
  t.after(harness.close);
  harness.addons.push({ key: "slow", manifestUrl: "https://slow/manifest.json", role: "catalog", enabled: true,
    globalSearch: true, showOnHome: true, addedAt: "", allowedUsers: [ALICE],
    manifest: { id: "slow", name: "Slow", version: "1", catalogs: [{ type: "movie", id: "top" }, { type: "series", id: "top" }] } } as AddonRecord);
  harness.catalogDelayMs = 40;
  const movie = homeCatalogRowId("slow", "movie", "top");
  const series = homeCatalogRowId("slow", "series", "top");

  const first = await (await api(harness.base, `/api/home?rows=${movie}`, ALICE)).json() as { rows: Record<string, HomeRowView> };
  assert.equal(first.rows[movie]!.partial, true);
  assert.deepEqual(first.rows[movie]!.items, []);
  // Opening Home asked for the shelf below as well, though this request did not name it.
  assert.deepEqual(harness.catalogCalls.map((call) => `${call.type}:${call.catalogId}`).sort(), ["movie:top", "series:top"]);

  // The lookup kept running past the deadline.
  await new Promise((resolve) => setTimeout(resolve, 80));
  const second = await (await api(harness.base, `/api/home?rows=${movie},${series}`, ALICE)).json() as { rows: Record<string, HomeRowView> };
  assert.equal(second.rows[movie]!.partial, undefined);
  assert.equal(second.rows[movie]!.items.length, 3);
  assert.equal(second.rows[series]!.items.length, 3);
  assert.deepEqual(harness.catalogCalls.map((call) => `${call.type}:${call.catalogId}`).sort(), ["movie:top", "series:top"]);
});

test("one row that throws leaves the others ok and carries no total", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media" })] });
  t.after(harness.close);
  harness.data(ALICE).progress = { "movie:tt1": { position: 60, duration: 600, title: "Heat", updatedAt: "2024-01-02T00:00:00.000Z" } };
  harness.completedThrows = true;

  const rows = await allRows(harness, ALICE);
  assert.equal(rows.resume!.status, "ok");
  assert.equal(rows.favorites!.status, "ok");
  assert.equal(rows.completed!.status, "error");
  assert.deepEqual(rows.completed!.items, []);
  assert.equal(rows.completed!.hasMore, false);
  for (const row of Object.values(rows)) assert.equal("total" in row, false);
});

test("every row is bounded to the row limit and reports hasMore", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media" })] });
  t.after(harness.close);
  harness.data(ALICE).progress = Object.fromEntries(Array.from({ length: 25 }, (_, index) => [
    `series:tt${index}:1:2`,
    { position: 60, duration: 600, title: `Show ${index}`, series: { id: `tt${index}`, name: `Show ${index}`, season: 1, episode: 2 }, updatedAt: `2024-01-${String((index % 28) + 1).padStart(2, "0")}T00:00:00.000Z` },
  ]));

  const rows = await allRows(harness, ALICE);
  assert.equal(rows.resume!.items.length, 20);
  assert.equal(rows.resume!.hasMore, true);
});

test("a library file and a stored catalogue row for one show merge into a single card", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  harness.records["lib_00000001/Shows"] = { type: "series", id: "tt1", name: "Show" };
  harness.data(ALICE).progress = {
    "file:lib_00000001/Shows/01.mkv": { position: 60, duration: 600, title: "Pilot", path: "lib_00000001/Shows/01.mkv", updatedAt: "2024-01-02T00:00:00.000Z" },
    "series:tt1:1:2": { position: 10, duration: 600, title: "Show · Second", addonKey: undefined, series: { id: "tt1", name: "Show", season: 1, episode: 2 }, updatedAt: "2024-01-01T00:00:00.000Z" },
  };

  const rows = await allRows(harness, ALICE);
  assert.equal(rows.resume!.items.length, 1);
  assert.equal(rows.resume!.items[0]!.kind, "resume-file");
  assert.deepEqual(rows.resume!.items[0]!.forgetKeys, ["file:Shows/01.mkv", "series:tt1:1:2"]);
});

test("a library film and a stored catalogue row for it merge into a single card", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  harness.records["lib_00000001/Films/Film"] = { type: "movie", id: "tt9", name: "Film" };
  harness.data(ALICE).progress = {
    "file:lib_00000001/Films/Film/Film.mkv": { position: 60, duration: 600, title: "Film", path: "lib_00000001/Films/Film/Film.mkv", updatedAt: "2024-01-02T00:00:00.000Z" },
    "movie:tt9": { position: 10, duration: 600, title: "Film", updatedAt: "2024-01-01T00:00:00.000Z" },
  };

  const rows = await allRows(harness, ALICE);
  assert.equal(rows.resume!.items.length, 1);
  assert.equal(rows.resume!.items[0]!.kind, "resume-file");
  assert.deepEqual(rows.resume!.items[0]!.forgetKeys, ["file:Films/Film/Film.mkv", "movie:tt9"]);
});

test("a film file bound through TMDB and its IMDb catalogue row are one card, the pair asked for once", async (t) => {
  const asks: string[] = [];
  const harness = await mount({
    libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })],
    tmdbPairs: { "movie:322240": "tt4383594" },
    tmdbAsks: asks,
  });
  t.after(harness.close);
  harness.records["lib_00000001/Films/Kocour"] = { type: "movie", id: "tmdb:322240", name: "Já, kocour" };
  harness.data(ALICE).progress = {
    "file:lib_00000001/Films/Kocour/Kocour.mkv": { position: 348, duration: 5210, title: "Já, kocour", path: "lib_00000001/Films/Kocour/Kocour.mkv", updatedAt: "2024-01-03T00:00:00.000Z" },
    "movie:tt4383594": { position: 4875, duration: 5210, title: "Já, kocour", updatedAt: "2024-01-02T00:00:00.000Z" },
  };

  const rows = await allRows(harness, ALICE);
  assert.equal(rows.resume!.items.length, 1);
  assert.equal(rows.resume!.items[0]!.kind, "resume-file");
  assert.deepEqual(rows.resume!.items[0]!.forgetKeys, ["file:Films/Kocour/Kocour.mkv", "movie:tt4383594"]);

  await allRows(harness, ALICE);
  assert.deepEqual(asks, ["movie:322240"], "a pair once learned is not asked for again");
});

test("a title row a bound file wrote is the file's own card, and the library lists it", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  harness.records["lib_00000001/Films/Film"] = { type: "movie", id: "tt9", name: "Film" };
  harness.data(ALICE).progress = {
    "movie:tt9": { position: 60, duration: 600, title: "Film", path: "lib_00000001/Films/Film/Film.mkv", updatedAt: "2024-01-02T00:00:00.000Z" },
  };

  const rows = await allRows(harness, ALICE);
  assert.equal(rows.resume!.items.length, 1);
  assert.equal(rows.resume!.items[0]!.kind, "resume-file", "the card plays the file that wrote the position");
  assert.ok((rows.resume!.items[0] as { forgetKeys: string[] }).forgetKeys.includes("movie:tt9"));
  const listed = await (await api(harness.base, "/api/library/resume", ALICE)).json() as { items: Array<{ path: string }> };
  assert.deepEqual(listed.items.map((item) => item.path), ["Films/Film/Film.mkv"]);
});

test("a title row whose file no longer stands for it stays a catalogue card", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  harness.data(ALICE).progress = {
    "movie:tt9": { position: 60, duration: 600, title: "Film", path: "lib_00000001/Films/Film/Film.mkv", updatedAt: "2024-01-02T00:00:00.000Z" },
  };

  const rows = await allRows(harness, ALICE);
  assert.equal(rows.resume!.items.length, 1);
  assert.equal(rows.resume!.items[0]!.kind, "resume-catalogue");
});

test("a bound film file with no catalogue row is still one card", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  harness.records["lib_00000001/Films/Film"] = { type: "movie", id: "tt9", name: "Film" };
  harness.data(ALICE).progress = {
    "file:lib_00000001/Films/Film/Film.mkv": { position: 60, duration: 600, title: "Film", path: "lib_00000001/Films/Film/Film.mkv", updatedAt: "2024-01-02T00:00:00.000Z" },
  };

  const rows = await allRows(harness, ALICE);
  assert.equal(rows.resume!.items.length, 1);
  assert.equal(rows.resume!.items[0]!.kind, "resume-file");
  assert.deepEqual(rows.resume!.items[0]!.forgetKeys, ["file:Films/Film/Film.mkv"]);
});

test("a catalogue row of an addon whose Continue watching switch is off does not reach Home", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.addons.push(
    { key: "quiet", manifestUrl: "https://quiet/manifest.json", role: "both", enabled: true, globalSearch: true, showInContinueWatching: false, addedAt: "", allowedUsers: [ALICE], manifest: { id: "quiet", name: "Quiet", version: "1" } } as AddonRecord,
    { key: "loud", manifestUrl: "https://loud/manifest.json", role: "both", enabled: true, globalSearch: true, showInContinueWatching: true, addedAt: "", allowedUsers: [ALICE], manifest: { id: "loud", name: "Loud", version: "1" } } as AddonRecord,
  );
  harness.data(ALICE).progress = {
    "movie:tt1": { position: 10, duration: 100, title: "Hidden", addonKey: "quiet", updatedAt: "2024-01-02T00:00:00.000Z" },
    "movie:tt2": { position: 10, duration: 100, title: "Shown", addonKey: "loud", updatedAt: "2024-01-01T00:00:00.000Z" },
    "movie:tt3": { position: 10, duration: 100, title: "No addon recorded", updatedAt: "2023-12-01T00:00:00.000Z" },
  };

  const rows = await allRows(harness, ALICE);
  assert.deepEqual(rows.resume!.items.map((item) => item.title).sort(), ["No addon recorded", "Shown"]);
});

test("a library switched off for Home drops its resume, completed and favourite cards, and switching it back on returns them", async (t) => {
  const quiet = library({ id: "lib_00000002", root: "/media/quiet", visibleTo: [ALICE], showOnHome: false });
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media/loud", visibleTo: [ALICE] }), quiet] });
  t.after(harness.close);
  harness.data(ALICE).favorites = ["lib_00000001/Loud/Kept.mkv", "lib_00000002/Quiet/Hidden.mkv"];
  harness.data(ALICE).progress = {
    "file:lib_00000001/Loud/Kept.mkv": { position: 60, duration: 600, title: "Kept", path: "lib_00000001/Loud/Kept.mkv", updatedAt: "2024-01-02T00:00:00.000Z" },
    "file:lib_00000002/Quiet/Hidden.mkv": { position: 30, duration: 600, title: "Hidden", path: "lib_00000002/Quiet/Hidden.mkv", updatedAt: "2024-01-01T00:00:00.000Z" },
  };
  harness.completed = [
    { id: "a", title: "Kept", ownerUserId: ALICE, status: "completed", target: "lib_00000001/Kept.mkv", completedAt: "2024-02-01T00:00:00.000Z" },
    { id: "b", title: "Hidden", ownerUserId: ALICE, status: "completed", target: "lib_00000002/Hidden.mkv", completedAt: "2024-02-02T00:00:00.000Z" },
  ];

  const off = await allRows(harness, ALICE);
  assert.deepEqual(off.resume!.items.map((item) => item.key), ["file:lib_00000001/Loud/Kept.mkv"]);
  assert.deepEqual(off.completed!.items.map((item) => item.title), ["Kept"]);
  assert.deepEqual(off.favorites!.items.map((item) => item.path), ["lib_00000001/Loud/Kept.mkv"]);

  quiet.showOnHome = true;
  const on = await allRows(harness, ALICE);
  assert.deepEqual(on.resume!.items.map((item) => item.key).sort(), ["file:lib_00000001/Loud/Kept.mkv", "file:lib_00000002/Quiet/Hidden.mkv"]);
  assert.deepEqual(on.completed!.items.map((item) => item.title).sort(), ["Hidden", "Kept"]);
  assert.deepEqual(on.favorites!.items.map((item) => item.path).sort(), ["lib_00000001/Loud/Kept.mkv", "lib_00000002/Quiet/Hidden.mkv"]);
});

test("an addon switched off for Home drops its stored and pending catalogue cards, and switching it back on returns them", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const quiet = { key: "quiet", manifestUrl: "https://quiet/manifest.json", role: "both", enabled: true, globalSearch: true, showOnHome: false, addedAt: "", allowedUsers: [ALICE], manifest: { id: "quiet", name: "Quiet", version: "1" } } as AddonRecord;
  harness.addons.push(
    quiet,
    { key: "loud", manifestUrl: "https://loud/manifest.json", role: "both", enabled: true, globalSearch: true, showOnHome: true, addedAt: "", allowedUsers: [ALICE], manifest: { id: "loud", name: "Loud", version: "1" } } as AddonRecord,
  );
  harness.metaAnswer = { id: "ttQ", type: "series", name: "Quiet", videos: [{ season: 1, episode: 3, name: "Third" }] } as MetaItem;
  harness.data(ALICE).progress = {
    "movie:tt1": { position: 10, duration: 100, title: "Hidden row", addonKey: "quiet", updatedAt: "2024-01-05T00:00:00.000Z" },
    "movie:tt2": { position: 10, duration: 100, title: "Shown row", addonKey: "loud", updatedAt: "2024-01-04T00:00:00.000Z" },
    "movie:tt3": { position: 10, duration: 100, title: "No addon recorded", updatedAt: "2024-01-03T00:00:00.000Z" },
  };
  harness.data(ALICE).watchedSeries = {
    ttQ: { name: "Quiet show", addonKey: "quiet", season: 1, episode: 2, updatedAt: "2024-01-02T00:00:00.000Z" },
    ttL: { name: "Loud show", addonKey: "loud", season: 1, episode: 2, updatedAt: "2024-01-01T00:00:00.000Z" },
  };

  const off = await allRows(harness, ALICE);
  assert.deepEqual(off.resume!.items.map((item) => item.title).sort(), ["Loud show · Third", "No addon recorded", "Shown row"]);

  quiet.showOnHome = true;
  const on = await allRows(harness, ALICE);
  assert.deepEqual(on.resume!.items.map((item) => item.title).sort(), ["Hidden row", "Loud show · Third", "No addon recorded", "Quiet show · Third", "Shown row"]);
});

test("a library switched off for Home hides only its half of a merged show", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE], showOnHome: false })] });
  t.after(harness.close);
  harness.records["lib_00000001/Shows"] = { type: "series", id: "tt1", name: "Show" };
  harness.data(ALICE).progress = {
    "file:lib_00000001/Shows/01.mkv": { position: 60, duration: 600, title: "Pilot", path: "lib_00000001/Shows/01.mkv", updatedAt: "2024-01-02T00:00:00.000Z" },
    "series:tt1:1:2": { position: 10, duration: 600, title: "Show · Second", series: { id: "tt1", name: "Show", season: 1, episode: 2 }, updatedAt: "2024-01-01T00:00:00.000Z" },
  };

  const rows = await allRows(harness, ALICE);
  assert.equal(rows.resume!.items.length, 1);
  assert.equal(rows.resume!.items[0]!.kind, "resume-catalogue");
  assert.deepEqual(rows.resume!.items[0]!.forgetKeys, ["series:tt1:1:2"]);
});

interface ResumePageView {
  items: Array<{
    key: string; kind: string; forgetKeys?: string[]; poster?: string; wide?: string; path?: string;
    progress?: { position: number; duration: number }; stableKey?: string; season?: number; episode?: number;
  }>;
  total: number;
  pending: boolean;
}

const resumePageOf = async (harness: Harness, query = "", user = ALICE): Promise<ResumePageView> =>
  (await (await api(harness.base, `/api/resume${query}`, user)).json()) as ResumePageView;

test("GET /api/resume is the first page of Home's resume row", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  harness.records["lib_00000001/Shows"] = { type: "series", id: "tt1", name: "Show" };
  harness.data(ALICE).progress = {
    "file:lib_00000001/Shows/01.mkv": { position: 60, duration: 600, title: "Pilot", path: "lib_00000001/Shows/01.mkv", updatedAt: "2024-01-03T00:00:00.000Z" },
    "series:tt1:1:2": { position: 10, duration: 600, title: "Show · Second", series: { id: "tt1", name: "Show", season: 1, episode: 2 }, updatedAt: "2024-01-02T00:00:00.000Z" },
    "movie:tt9": { position: 10, duration: 100, title: "A film", updatedAt: "2024-01-01T00:00:00.000Z" },
  };

  const rows = await allRows(harness, ALICE);
  const page = await resumePageOf(harness);
  assert.deepEqual(page.items.map((item) => item.key), rows.resume!.items.map((item) => item.key));
  assert.equal(page.total, rows.resume!.items.length);
  assert.equal(rows.resume!.items[0]!.kind, "resume-file");
  assert.deepEqual(rows.resume!.items[0]!.forgetKeys, ["file:Shows/01.mkv", "series:tt1:1:2"]);
});

test("old saved episode art is replaced by the title poster and backdrop on Home and full resume", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  const path = "lib_00000001/Shows/Show/Show.S01E02.mkv";
  harness.records["lib_00000001/Shows/Show"] = { type: "series", id: "tt1", name: "Show" };
  harness.metaAnswer = {
    id: "tt1", type: "series", name: "Show",
    poster: "https://images.example/show.jpg",
    background: "https://images.example/show-wide.jpg",
  } as MetaItem;
  harness.data(ALICE).progress = {
    "series:tt1:1:2": {
      position: 123, duration: 900, title: "Show · Second", path,
      poster: "/api/remote-libraries/rlib_a/items/episode-2/artwork/Primary?tag=old",
      stableKey: SOURCE_KEY,
      series: { id: "tt1", name: "Show", season: 1, episode: 2 },
      updatedAt: "2024-01-02T00:00:00.000Z",
    },
  };

  const home = (await allRows(harness, ALICE)).resume!.items[0]!;
  assert.equal(home.poster, images.proxied("https://images.example/show.jpg"));
  assert.equal(home.wide, images.proxied("https://images.example/show-wide.jpg"));
  assert.equal(home.path, "Shows/Show/Show.S01E02.mkv", "the playable source is unchanged");
  assert.deepEqual(home.progress, { position: 123, duration: 900 });
  assert.equal(home.season, 1);
  assert.equal(home.episode, 2);
  assert.deepEqual(harness.metaCalls, [{ id: "tt1", viewer: ALICE, artwork: true }], "one title lookup serves both merged sources");
  assert.equal((harness.data(ALICE).progress["series:tt1:1:2"] as StoredProgress).poster?.includes("artwork/Primary"), true,
    "the stored progress is not migrated or cleared");

  harness.metaCalls.length = 0;
  const page = await resumePageOf(harness, "?limit=20");
  assert.equal(page.items[0]!.poster, images.proxied("https://images.example/show.jpg"));
  assert.equal(page.items[0]!.wide, images.proxied("https://images.example/show-wide.jpg"));
  assert.equal(page.items[0]!.path, "Shows/Show/Show.S01E02.mkv");
  assert.deepEqual(page.items[0]!.progress, { position: 123, duration: 900 });
  assert.deepEqual(harness.metaCalls, [{ id: "tt1", viewer: ALICE, artwork: true }]);
});

test("failed or late title metadata keeps the saved episode art without failing resume", async (t) => {
  const fallback = "/api/remote-libraries/rlib_a/items/episode-2/artwork/Primary?tag=old";
  for (const mode of ["failure", "deadline"] as const) {
    const harness = await mount({
      libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })],
      ...(mode === "deadline" ? { deadlineMs: 5 } : {}),
    });
    t.after(harness.close);
    harness.metaThrows = mode === "failure";
    harness.metaDelayMs = mode === "deadline" ? 60 : 0;
    harness.data(ALICE).progress = {
      "series:tt1:1:2": {
        position: 123, duration: 900, title: "Show · Second",
        path: "lib_00000001/Shows/Show/Show.S01E02.mkv", poster: fallback,
        series: { id: "tt1", name: "Show", season: 1, episode: 2 }, updatedAt: "2024-01-02T00:00:00.000Z",
      },
    };

    const row = (await allRows(harness, ALICE)).resume!;
    assert.equal(row.status, "ok", `${mode} metadata leaves the shelf available`);
    assert.equal(row.items[0]!.poster, fallback);
    assert.equal((harness.data(ALICE).progress["series:tt1:1:2"] as StoredProgress).position, 123);
  }
});

test("a stored title gallery supplies a wide picture while metadata is unavailable", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  const galleryWide = "/api/library/thumb?path=Shows%2FShow&gallery=0&v=abc-123";
  const fallbackPoster = "/api/remote-libraries/rlib_a/items/episode-2/artwork/Primary?tag=old";
  harness.records["lib_00000001/Shows/Show"] = { type: "series", id: "tt1", name: "Show" };
  harness.localTitleArtwork = async (key) => key === "lib_00000001/Shows/Show" ? { wide: galleryWide } : {};
  harness.metaThrows = true;
  harness.data(ALICE).progress = {
    "series:tt1:1:2": {
      position: 123, duration: 900, title: "Show · Second",
      path: "lib_00000001/Shows/Show/Show.S01E02.mkv", poster: fallbackPoster,
      series: { id: "tt1", name: "Show", season: 1, episode: 2 }, updatedAt: "2024-01-02T00:00:00.000Z",
    },
  };

  const card = (await allRows(harness, ALICE)).resume!.items[0]!;
  assert.equal(card.poster, fallbackPoster);
  assert.equal(card.wide, galleryWide);
  assert.equal(card.path, "Shows/Show/Show.S01E02.mkv");
  assert.deepEqual(card.progress, { position: 123, duration: 900 });
});

test("a standalone movie file uses its own stored wide gallery", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  const fileKey = "lib_00000001/Films/Standalone.mkv";
  const galleryWide = "/api/library/thumb?path=Films%2FStandalone.mkv&gallery=0&v=abc-123";
  harness.records[fileKey] = { type: "movie", id: "tt9", name: "Standalone" };
  harness.localTitleArtwork = async (key) => key === fileKey ? { wide: galleryWide } : {};
  harness.metaThrows = true;
  harness.data(ALICE).progress = {
    [`file:${fileKey}`]: {
      position: 120, duration: 600, title: "Standalone", path: fileKey,
      poster: "/api/remote-libraries/rlib_a/items/old/artwork/Primary", updatedAt: "2024-01-02T00:00:00.000Z",
    },
  };

  const card = (await allRows(harness, ALICE)).resume!.items[0]!;
  assert.equal(card.wide, galleryWide);
  assert.equal(card.path, "Films/Standalone.mkv");
  assert.deepEqual(card.progress, { position: 120, duration: 600 });
  assert.deepEqual(harness.artworkKeyCalls, [fileKey]);
});

test("an episode-specific series file never borrows its file gallery as title art", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  const fileKey = "lib_00000001/Shows/Show/Show.S01E02.mkv";
  harness.records[fileKey] = { type: "series", id: "tt1", name: "Show", season: 1, episode: 2 };
  const galleryWide = "/api/library/thumb?path=Shows%2FShow%2FShow.S01E02.mkv&gallery=0&v=abc-123";
  harness.localTitleArtwork = async () => ({ wide: galleryWide });
  harness.artwork = "episode-frame.jpg";
  harness.metaThrows = true;
  harness.data(ALICE).progress = {
    [`file:${fileKey}`]: {
      position: 30, duration: 600, title: "Second", path: fileKey,
      updatedAt: "2024-01-02T00:00:00.000Z",
    },
  };

  const card = (await allRows(harness, ALICE)).resume!.items[0]!;
  assert.equal(card.wide, "thumb:Shows/Show/Show.S01E02.mkv:wide");
  assert.notEqual(card.wide, galleryWide);
  assert.deepEqual(harness.artworkKeyCalls, []);
});

test("a stalled resume page spends one metadata deadline instead of starting a new wave", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })], deadlineMs: 5 });
  t.after(harness.close);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  harness.metaDelayMs = 60;
  harness.metaAnswer = { id: "tt1", type: "movie", name: "Film", poster: "https://images.example/film.jpg" } as MetaItem;
  harness.records["lib_00000001/Shows/Show"] = { type: "series", id: "tt99", name: "Show" };
  harness.artwork = "episode-frame.jpg";
  harness.folderArtwork = "show-poster.jpg";
  harness.data(ALICE).progress = {
    "file:lib_00000001/Shows/Show/Show.S01E02.mkv": {
      position: 30, duration: 600, title: "Second",
      path: "lib_00000001/Shows/Show/Show.S01E02.mkv",
      updatedAt: "2023-01-01T00:00:00.000Z",
    },
  };
  harness.remoteCards = Array.from({ length: 10 }, (_, index) => ({
    kind: "remote" as const, key: `remote:${index}`, title: `Film ${index}`, provider: "jellyfin" as const,
    libraryId: "rlib_a", libraryName: "Films", itemId: `item-${index}`, itemType: "movie" as const,
    poster: `/api/remote-libraries/rlib_a/items/item-${index}/artwork/Primary`,
    progress: { position: 30, duration: 600 }, identity: { type: "movie" as const, id: `tt${index}` },
    updatedAt: new Date(Date.UTC(2024, 0, 1, 0, 10 - index)).toISOString(),
  }));

  let resolveStarted!: () => void;
  const started = new Promise<void>((resolve) => { resolveStarted = resolve; });
  let rejectSecondWave!: (error: Error) => void;
  const noSecondWave = new Promise<never>((_, reject) => { rejectSecondWave = reject; });
  harness.metaCall = () => {
    if (harness.metaCalls.length === 4) resolveStarted();
    if (harness.metaCalls.length > 4) rejectSecondWave(new Error("metadata lookups started a second wave"));
  };
  const pendingPage = resumePageOf(harness, "?limit=20");
  await started;
  t.mock.timers.tick(5);
  const page = await Promise.race([pendingPage, noSecondWave]);

  assert.equal(page.items.length, 11);
  assert.equal(harness.metaCalls.length, 4, "only the first four workers may start during the shared budget");
  // Home stops waiting at the deadline but leaves the lookups running, so their answers reach the
  // metadata cache and the next Home does not wait for the same titles again.
  assert.equal(harness.metaSignals.every((signal) => signal === undefined), true);
  assert.equal(page.items.filter((item) => item.kind === "remote").every((item) => item.poster?.includes("artwork/Primary")), true);
  assert.equal(page.items.find((item) => item.kind === "resume-file")?.poster, "thumb:Shows/Show",
    "local title artwork remains available after the metadata budget is spent");
});

test("a native remote card prefers catalogue metadata and keeps its landscape art and progress", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const remotePoster = "/api/remote-libraries/rlib_a/items/episode-2/artwork/Primary?tag=old";
  const remoteWide = "/api/remote-libraries/rlib_a/items/episode-2/artwork/Thumb?tag=frame";
  harness.metaAnswer = { id: "tt1", type: "series", name: "Show", poster: "https://images.example/show.jpg" } as MetaItem;
  harness.remoteCards = [{
    kind: "remote", key: "remote:one", title: "Second", provider: "jellyfin",
    libraryId: "rlib_a", libraryName: "Shows", itemId: "episode-2", itemType: "episode", mediaSourceId: "ms-2",
    season: 1, episode: 2, poster: remotePoster, wide: remoteWide,
    progress: { position: 40, duration: 800 }, identity: { type: "series", id: "tt1" },
    updatedAt: "2024-01-02T00:00:00.000Z",
  }];

  const card = (await allRows(harness, ALICE)).resume!.items[0]!;
  assert.equal(card.poster, images.proxied("https://images.example/show.jpg"));
  assert.equal(card.wide, remoteWide);
  assert.deepEqual(card.progress, { position: 40, duration: 800 });
  assert.equal(card.mediaSourceId, "ms-2");
  assert.deepEqual(harness.metaCalls, [{ id: "tt1", viewer: ALICE, artwork: true }]);
});

test("resume rejects a duplicated poster and a logo before using a wide still", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const portrait = "https://images.example/poster.jpg";
  const still = "https://images.example/still-wide.jpg";
  const logo = "https://images.example/logo.png";
  const remoteWide = "/api/remote-libraries/rlib_a/items/episode-2/artwork/Thumb?tag=old";
  harness.metaAnswer = {
    id: "tt1", type: "series", name: "Show", poster: portrait, background: logo, logo,
    images: [
      portrait,
      logo,
      { url: logo, kind: "logo", shape: "wide" },
      { url: "https://images.example/landscape-poster.jpg", type: "poster", shape: "wide" },
      { url: "https://images.example/portrait.jpg", kind: "background", shape: "poster" },
    ],
    screenshots: [{ url: still, kind: "still", shape: "wide" }],
  } as MetaItem;
  harness.remoteCards = [{
    kind: "remote", key: "remote:one", title: "Second", provider: "jellyfin",
    libraryId: "rlib_a", libraryName: "Shows", itemId: "episode-2", itemType: "episode",
    season: 1, episode: 2, poster: portrait, wide: remoteWide,
    progress: { position: 40, duration: 800 }, identity: { type: "series", id: "tt1" },
    updatedAt: "2024-01-02T00:00:00.000Z",
  }];

  const rows = await allRows(harness, ALICE);
  const card = rows.resume!.items[0]!;
  assert.equal(card.poster, images.proxied(portrait));
  assert.equal(card.wide, images.proxied(still));
  assert.notEqual(card.wide, images.proxied(portrait));
  assert.deepEqual(card.progress, { position: 40, duration: 800 });

  harness.metaAnswer = {
    id: "tt1", type: "series", name: "Show", poster: portrait, background: portrait,
    images: [{ url: portrait, kind: "poster", shape: "poster" }, { url: "https://images.example/logo.png", kind: "logo", shape: "wide" }],
  } as MetaItem;
  const fallback = (await allRows(harness, ALICE)).resume!.items[0]!;
  assert.equal(fallback.wide, remoteWide, "a portrait fallback is retained when no real title-wide exists");
  assert.deepEqual(fallback.progress, { position: 40, duration: 800 });
});

test("a resume page bounds title artwork lookups to its API page ceiling", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.metaAnswer = { id: "tt1", type: "movie", name: "Film", poster: "https://images.example/film.jpg" } as MetaItem;
  harness.remoteCards = Array.from({ length: 125 }, (_, index) => ({
    kind: "remote" as const, key: `remote:${index}`, title: `Film ${index}`, provider: "jellyfin" as const,
    libraryId: "rlib_a", libraryName: "Films", itemId: `item-${index}`, itemType: "movie" as const,
    poster: `/api/remote-libraries/rlib_a/items/item-${index}/artwork/Primary`,
    progress: { position: 30, duration: 600 }, identity: { type: "movie" as const, id: `tt${index}` },
    updatedAt: new Date(Date.UTC(2024, 0, 1, 0, 125 - index)).toISOString(),
  }));

  const page = await resumePageOf(harness, "?limit=120");

  assert.equal(page.total, 125);
  assert.equal(page.items.length, 120);
  assert.equal(harness.metaCalls.length, 120);
  assert.equal(page.items.every((item) => item.poster?.startsWith("/api/image/")), true);
});

test("GET /api/resume filters by card kind and pages one stable order", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  harness.data(ALICE).progress = {
    "file:lib_00000001/Films/Kept.mkv": { position: 30, duration: 600, title: "Kept", path: "lib_00000001/Films/Kept.mkv", updatedAt: "2023-01-01T00:00:00.000Z" },
    ...Object.fromEntries(Array.from({ length: 25 }, (_, index) => [
      `movie:tt${index}`,
      { position: 10, duration: 100, title: `Film ${index}`, updatedAt: `2024-01-${String(index + 1).padStart(2, "0")}T00:00:00.000Z` },
    ])),
  };

  const libraryOnly = await resumePageOf(harness, "?filter=library");
  assert.deepEqual(libraryOnly.items.map((item) => item.key), ["file:Films/Kept.mkv"]);
  assert.equal(libraryOnly.total, 1);

  const catalogue = await resumePageOf(harness, "?filter=catalog&limit=40");
  assert.equal(catalogue.total, 25);
  assert.equal(catalogue.items.every((item) => item.kind === "resume-catalogue"), true);

  const first = await resumePageOf(harness, "?limit=20");
  const second = await resumePageOf(harness, "?skip=20&limit=20");
  assert.equal(first.total, 26);
  assert.equal(second.total, 26);
  assert.equal(first.items.length, 20);
  assert.equal(second.items.length, 6);
  const seen = new Set([...first.items, ...second.items].map((item) => item.key));
  assert.equal(seen.size, 26, "no page repeats a card");
});

test("GET /api/resume answers the two title filters beside the card kinds", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  harness.records["lib_00000001/Films/Film"] = { type: "movie", id: "tt9", name: "Film" };
  harness.data(ALICE).progress = {
    "file:lib_00000001/Films/Film/Film.mkv": { position: 60, duration: 600, title: "Film", path: "lib_00000001/Films/Film/Film.mkv", updatedAt: "2024-01-02T00:00:00.000Z" },
    "series:tt5:1:2": { position: 30, duration: 600, title: "Show · Second", series: { id: "tt5", name: "Show", season: 1, episode: 2 }, updatedAt: "2024-01-01T00:00:00.000Z" },
  };
  const keys = async (filter: string) => (await resumePageOf(harness, `?filter=${filter}&limit=40`)).items.map((item) => item.key);

  assert.deepEqual(await keys("movies"), ["file:Films/Film/Film.mkv"], "a bound file answers as the film it plays");
  assert.deepEqual(await keys("series"), ["series:tt5:1:2"]);
  // The names an older client still sends keep meaning what they meant.
  assert.deepEqual(await keys("library"), ["file:Films/Film/Film.mkv"]);
  assert.deepEqual(await keys("catalog"), ["series:tt5:1:2"]);
});

test("a resume card carries what one click needs", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  harness.records["lib_00000001/Films/Film"] = { type: "movie", id: "tt9", name: "Film" };
  harness.data(ALICE).progress = {
    "file:lib_00000001/Films/Film/Film.mkv": { position: 60, duration: 600, title: "Film", path: "lib_00000001/Films/Film/Film.mkv", updatedAt: "2024-01-03T00:00:00.000Z" },
    "movie:tt8": { position: 30, duration: 600, title: "Other film", path: "lib_00000001/Films/Other/Other.mkv", updatedAt: "2024-01-02T00:00:00.000Z" },
    "movie:tt7": { position: 20, duration: 600, title: "No file", path: "lib_00000001/Films/Nothing", updatedAt: "2024-01-01T00:00:00.000Z" },
  };

  const rows = await allRows(harness, ALICE);
  const card = (key: string) => rows.resume!.items.find((item) => item.key === key) as { kind: string; path?: string; identity?: unknown };

  assert.deepEqual(card("file:Films/Film/Film.mkv").identity, { type: "movie", id: "tt9" }, "the file says which title it plays as");
  assert.equal(card("movie:tt8").path, "Films/Other/Other.mkv", "the catalogue row plays the file that wrote it");
  assert.equal(card("movie:tt7").path, undefined, "a path that is no video is never played");
});

test("a bound library favourite card names the title it stands for", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  harness.records["lib_00000001/Films/Film"] = { type: "movie", id: "tt9", name: "Film" };
  harness.data(ALICE).favorites = ["lib_00000001/Films/Film"];

  const card = (await allRows(harness, ALICE)).favorites!.items[0] as { kind: string; title?: unknown };

  assert.equal(card.kind, "favorite");
  assert.deepEqual(card.title, { type: "movie", id: "tt9" }, "one click opens the one title detail");
});

test("GET /api/resume keeps only the rows Home would draw", async (t) => {
  const harness = await mount({ libraries: [
    library({ id: "lib_00000001", root: "/media/loud", visibleTo: [ALICE] }),
    library({ id: "lib_00000002", root: "/media/quiet", visibleTo: [ALICE], showInContinueWatching: false }),
  ] });
  t.after(harness.close);
  harness.addons.push({ key: "quiet", manifestUrl: "https://quiet/manifest.json", role: "both", enabled: true, globalSearch: true, showInContinueWatching: false, addedAt: "", allowedUsers: [ALICE], manifest: { id: "quiet", name: "Quiet", version: "1" } } as AddonRecord);
  harness.data(ALICE).progress = {
    "movie:tt1": { position: 10, duration: 100, title: "Hidden addon", addonKey: "quiet", updatedAt: "2024-01-05T00:00:00.000Z" },
    "movie:tt2": { position: 10, duration: 100, title: "Shown", updatedAt: "2024-01-04T00:00:00.000Z" },
    "file:lib_00000002/Quiet/Hidden.mkv": { position: 30, duration: 600, title: "Hidden library", path: "lib_00000002/Quiet/Hidden.mkv", updatedAt: "2024-01-03T00:00:00.000Z" },
    "file:lib_00000001/Loud/Kept.mkv": { position: 30, duration: 600, title: "Kept", path: "lib_00000001/Loud/Kept.mkv", updatedAt: "2024-01-02T00:00:00.000Z" },
  };

  const page = await resumePageOf(harness, "?limit=40");
  assert.deepEqual(page.items.map((item) => item.key).sort(), ["file:lib_00000001/Loud/Kept.mkv", "movie:tt2"]);
});

test("forgetting a card's keys removes it from GET /api/resume", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  harness.records["lib_00000001/Shows"] = { type: "series", id: "tt1", name: "Show" };
  harness.data(ALICE).progress = {
    "file:lib_00000001/Shows/01.mkv": { position: 60, duration: 600, title: "Pilot", path: "lib_00000001/Shows/01.mkv", updatedAt: "2024-01-02T00:00:00.000Z" },
    "series:tt1:1:2": { position: 10, duration: 600, title: "Show · Second", series: { id: "tt1", name: "Show", season: 1, episode: 2 }, updatedAt: "2024-01-01T00:00:00.000Z" },
  };

  const before = await resumePageOf(harness);
  assert.equal(before.items.length, 1);
  const forgotten = await fetch(`${harness.base}/api/progress/forget`, {
    method: "POST", headers: { "content-type": "application/json", "x-user": ALICE },
    body: JSON.stringify({ keys: before.items[0]!.forgetKeys }),
  });
  assert.equal(forgotten.status, 204);
  assert.deepEqual(Object.keys(harness.data(ALICE).progress), [], "both halves of the show are forgotten in one write");
  assert.equal((await resumePageOf(harness)).items.length, 0);
});

test("GET /api/resume draws one item for a film watched from its file and from the catalogue", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  harness.records["lib_00000001/Films/Film"] = { type: "movie", id: "tt9", name: "Film" };
  harness.data(ALICE).progress = {
    "file:lib_00000001/Films/Film/Film.mkv": { position: 60, duration: 600, title: "Film", path: "lib_00000001/Films/Film/Film.mkv", updatedAt: "2024-01-02T00:00:00.000Z" },
    "movie:tt9": { position: 10, duration: 600, title: "Film", updatedAt: "2024-01-01T00:00:00.000Z" },
  };

  const page = await resumePageOf(harness);
  assert.equal(page.items.length, 1);
  assert.equal(page.total, 1);
  assert.deepEqual(page.items[0]!.forgetKeys, ["file:Films/Film/Film.mkv", "movie:tt9"]);
});

test("forgetting a merged film's card forgets both of its stored keys", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  harness.records["lib_00000001/Films/Film"] = { type: "movie", id: "tt9", name: "Film" };
  harness.data(ALICE).progress = {
    "file:lib_00000001/Films/Film/Film.mkv": { position: 60, duration: 600, title: "Film", path: "lib_00000001/Films/Film/Film.mkv", updatedAt: "2024-01-02T00:00:00.000Z" },
    "movie:tt9": { position: 10, duration: 600, title: "Film", updatedAt: "2024-01-01T00:00:00.000Z" },
  };

  const before = await resumePageOf(harness);
  assert.equal(before.items.length, 1);
  const forgotten = await fetch(`${harness.base}/api/progress/forget`, {
    method: "POST", headers: { "content-type": "application/json", "x-user": ALICE },
    body: JSON.stringify({ keys: before.items[0]!.forgetKeys }),
  });
  assert.equal(forgotten.status, 204);
  assert.deepEqual(Object.keys(harness.data(ALICE).progress), [], "both halves of the film are forgotten in one write");
  assert.equal((await resumePageOf(harness)).items.length, 0);
});

test("GET /api/resume is refused without a session, the way the personal routes refuse", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const response = await api(harness.base, "/api/resume");
  assert.equal(response.status, 401);
  assert.equal((await response.json() as { code?: string }).code, "AUTH_REQUIRED");
});

test("the Continue watching section keeps a library the Home row drops, and Home's row keeps its own switch", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE], showOnHome: false, showInContinueWatching: true })] });
  t.after(harness.close);
  harness.data(ALICE).progress = {
    "file:lib_00000001/Shows/01.mkv": { position: 30, duration: 600, title: "Pilot", path: "lib_00000001/Shows/01.mkv", updatedAt: "2024-01-02T00:00:00.000Z" },
  };

  const rows = await allRows(harness, ALICE);
  assert.deepEqual(rows.resume!.items, [], "Home's row still drops a library whose Home switch is off");
  const page = await resumePageOf(harness);
  assert.deepEqual(page.items.map((item) => item.key), ["file:Shows/01.mkv"], "the section applies only the library's own switch");
});

test("the Continue watching section keeps an addon the Home row drops, and Home's row keeps its own switch", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.addons.push(
    { key: "quiet", manifestUrl: "https://quiet/manifest.json", role: "both", enabled: true, globalSearch: true, showOnHome: false, showInContinueWatching: true, addedAt: "", allowedUsers: [ALICE], manifest: { id: "quiet", name: "Quiet", version: "1" } } as AddonRecord,
  );
  harness.data(ALICE).progress = {
    "movie:tt1": { position: 10, duration: 100, title: "Kept", addonKey: "quiet", updatedAt: "2024-01-02T00:00:00.000Z" },
  };

  const rows = await allRows(harness, ALICE);
  assert.deepEqual(rows.resume!.items, [], "Home's row still drops an addon whose Home switch is off");
  const page = await resumePageOf(harness);
  assert.deepEqual(page.items.map((item) => item.key), ["movie:tt1"], "the section applies only the addon's own switch");
});

test("GET /api/resume reaches past the old 120-file clamp and reports an honest total", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  const started = Date.parse("2024-01-01T00:00:00.000Z");
  harness.data(ALICE).progress = Object.fromEntries(Array.from({ length: 130 }, (_, index) => {
    const relative = `lib_00000001/Films/Film ${String(index).padStart(3, "0")}.mkv`;
    return [`file:${relative}`, { position: 10, duration: 600, title: `Film ${index}`, path: relative, updatedAt: new Date(started + index * 60_000).toISOString() }];
  }));

  const all = await resumePageOf(harness, "?filter=library&limit=40");
  assert.equal(all.total, 130, "every part-watched file counts, not the first 120");
  const rest = await resumePageOf(harness, "?filter=library&skip=120&limit=40");
  assert.equal(rest.items.length, 10, "the older files are reachable past the old ceiling");
});

test("GET /api/resume keeps the page-level pending of its sources, as the sibling list does", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  harness.artwork = "art.jpg";
  harness.backfill = true;
  harness.data(ALICE).progress = {
    "file:lib_00000001/Films/Heat.mkv": { position: 30, duration: 600, title: "Heat", path: "lib_00000001/Films/Heat.mkv", updatedAt: "2024-01-01T00:00:00.000Z" },
  };

  const page = await resumePageOf(harness);
  assert.equal(page.pending, true, "a library file whose metadata is still backfilling keeps the list pending");
});

test("Home Favourites keeps a star unless its library opted out, is off Home or is disabled", async (t) => {
  const harness = await mount({ libraries: [
    library({ id: "lib_00000001", root: "/media/one", visibleTo: [ALICE] }),
    library({ id: "lib_00000002", root: "/media/two", visibleTo: [ALICE], showInFavorites: false }),
    library({ id: "lib_00000003", root: "/media/three", visibleTo: [ALICE], showOnHome: false }),
    library({ id: "lib_00000004", root: "/media/four", visibleTo: [ALICE], enabled: false }),
  ] });
  t.after(harness.close);
  harness.data(ALICE).favorites = [
    "lib_00000001/One/Kept.mkv",
    "lib_00000002/Two/OptedOut.mkv",
    "lib_00000003/Three/OffHome.mkv",
    "lib_00000004/Four/Disabled.mkv",
  ];

  const rows = await allRows(harness, ALICE);
  assert.deepEqual(rows.favorites!.items.map((item) => item.path), ["lib_00000001/One/Kept.mkv"],
    "a missing field stays in, an opt-out, an off-Home library and a disabled one drop out");
});

test("favourites are read newest first and only as many as the row can use", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media/films", visibleTo: [ALICE] })] });
  t.after(harness.close);
  const keys = Array.from({ length: 45 }, (_, index) => `lib_00000001/Films/${String(index).padStart(2, "0")}.mkv`);
  harness.data(ALICE).favorites = keys;

  const rows = await allRows(harness, ALICE);
  assert.equal(rows.favorites!.status, "ok", JSON.stringify(rows.favorites));
  assert.equal(rows.favorites!.items.length, 20);
  assert.equal(rows.favorites!.hasMore, true);
  assert.equal(rows.favorites!.items[0]!.path, "Films/44.mkv");
});

test("a thumbnail is addressed by the wire path, which is the qualified one when libraries are several", async (t) => {
  const harness = await mount({
    libraries: [
      library({ id: "lib_00000001", root: "/media/films", visibleTo: [ALICE] }),
      library({ id: "lib_00000002", root: "/media/shows", visibleTo: [ALICE] }),
    ],
  });
  t.after(harness.close);
  harness.artwork = "art.jpg";
  harness.data(ALICE).favorites = ["lib_00000002/Shows/01.mkv"];
  harness.completed = [{ id: "a", title: "Kept", ownerUserId: ALICE, status: "completed", target: "lib_00000002/Kept.mkv", completedAt: "2024-02-01T00:00:00.000Z" }];

  const rows = await allRows(harness, ALICE);
  assert.equal(rows.completed!.items[0]!.poster, "thumb:lib_00000002/Kept.mkv");
  assert.equal(rows.completed!.items[0]!.wide, "thumb:lib_00000002/Kept.mkv:wide");
  assert.equal(rows.favorites!.items[0]!.poster, "thumb:lib_00000002/Shows/01.mkv");
});

test("new episodes are newest first, only the caller's, and carry the title's poster and backdrop", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const poster = "https://images.example/poster.jpg";
  const wide = "https://images.example/show-wide.jpg";
  harness.metaAnswer = { id: "tt1", type: "series", name: "Show", poster, background: wide } as MetaItem;
  harness.episodes = [
    { ownerUserId: ALICE, followId: "f1", type: "series", metaId: "tt1", name: "Show", poster, videoId: "e1", season: 1, episode: 1, title: "One", released: "2024-03-02T00:00:00.000Z" },
    { ownerUserId: ALICE, followId: "f1", type: "series", metaId: "tt1", name: "Show", poster, videoId: "e2", season: 1, episode: 2, title: "Two", released: "2024-03-01T00:00:00.000Z" },
    { ownerUserId: BOB, followId: "f2", type: "movie", metaId: "tt2", name: "Bob film", videoId: "v1", season: 1, episode: 1, released: "2024-03-05T00:00:00.000Z" },
  ];
  harness.data(ALICE).watchedSeries = { tt1: { name: "Show", season: 1, episode: 1, updatedAt: "2024-03-02T00:00:00.000Z" } };

  const rows = (await (await api(harness.base, "/api/home?rows=episodes", ALICE)).json() as { rows: Record<string, HomeRowView> }).rows;
  assert.deepEqual(rows.episodes!.items.map((item) => item.key), ["episode:f1:e1", "episode:f1:e2"]);
  assert.equal(rows.episodes!.items[0]!.poster, images.proxied(poster));
  assert.equal(rows.episodes!.items[0]!.wide, images.proxied(wide));
  assert.equal(rows.episodes!.items[1]!.wide, images.proxied(wide));
  assert.equal(harness.metaCalls.filter((call) => call.id === "tt1").length, 1, "one title lookup serves both episodes");
  assert.deepEqual(harness.newEpisodesCalls, [ALICE]);
  assert.deepEqual({ ...harness.watched?.("tt1"), updatedAt: "" }, { season: 1, episode: 1, updatedAt: "" }, "the row reads the caller's markers");

  // Starting an episode drops the marker of the show; what came before it stays watched.
  harness.data(ALICE).watchedSeries = {};
  harness.data(ALICE).progress = { "series:tt1:1:3": { position: 600, duration: 3_000, title: "Show", updatedAt: "2024-03-03T00:00:00.000Z" } };
  await (await api(harness.base, "/api/home?rows=episodes", ALICE)).json();
  assert.deepEqual(harness.watched?.("tt1"), { season: 1, episode: 2 });
});

const homeAddon = (key: string, showOnHome: boolean): AddonRecord => ({
  key, manifestUrl: `https://${key}/manifest.json`, role: "both", enabled: true, globalSearch: true, showOnHome,
  addedAt: "", allowedUsers: [ALICE], manifest: { id: key, name: key, version: "1" },
} as AddonRecord);

test("Home Favourites leaves out a title starred from an add-on switched off for Home, and the Favourites section keeps it", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const quiet = homeAddon("quiet", false);
  harness.addons.push(quiet, homeAddon("loud", true));
  harness.data(ALICE).watchlist = {
    "movie:tt1": { type: "movie", id: "tt1", name: "Hidden star", addonKey: "quiet", addedAt: "2024-01-03T00:00:00.000Z" },
    "movie:tt2": { type: "movie", id: "tt2", name: "Shown star", addonKey: "loud", addedAt: "2024-01-02T00:00:00.000Z" },
    "movie:tt3": { type: "movie", id: "tt3", name: "No addon recorded", addedAt: "2024-01-01T00:00:00.000Z" },
  };

  const off = await allRows(harness, ALICE);
  assert.deepEqual(off.favorites!.items.map((item) => item.name), ["Shown star", "No addon recorded"]);
  const section = await (await api(harness.base, "/api/favorites", ALICE)).json() as { items: Array<{ name?: string }> };
  assert.deepEqual(section.items.map((item) => item.name), ["Hidden star", "Shown star", "No addon recorded"],
    "no add-on switch covers the Favourites section");

  quiet.showOnHome = true;
  const on = await allRows(harness, ALICE);
  assert.deepEqual(on.favorites!.items.map((item) => item.name), ["Hidden star", "Shown star", "No addon recorded"]);
});

test("starring a catalogue title records the add-on it was starred from", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const star = (body: Record<string, unknown>) => fetch(`${harness.base}/api/watchlist`, {
    method: "POST", headers: { "content-type": "application/json", "x-user": ALICE }, body: JSON.stringify({ favorite: true, ...body }),
  });
  await star({ type: "movie", id: "tt1", name: "With addon", addonKey: "quiet" });
  await star({ type: "movie", id: "tt2", name: "Without addon" });
  const watchlist = harness.data(ALICE).watchlist as Record<string, { addonKey?: string }>;
  assert.equal(watchlist["movie:tt1"]!.addonKey, "quiet");
  assert.equal("addonKey" in watchlist["movie:tt2"]!, false);
});

test("new episodes of a show followed from an add-on switched off for Home are left out", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const quiet = homeAddon("quiet", false);
  harness.addons.push(quiet, homeAddon("loud", true));
  harness.episodes = [
    { ownerUserId: ALICE, followId: "fq", addonKey: "quiet", type: "series", metaId: "tt1", name: "Quiet", videoId: "q1", season: 1, episode: 1, released: "2024-03-03T00:00:00.000Z" },
    { ownerUserId: ALICE, followId: "fl", addonKey: "loud", type: "series", metaId: "tt2", name: "Loud", videoId: "l1", season: 1, episode: 1, released: "2024-03-02T00:00:00.000Z" },
    { ownerUserId: ALICE, followId: "fn", type: "series", metaId: "tt3", name: "Old follow", videoId: "n1", season: 1, episode: 1, released: "2024-03-01T00:00:00.000Z" },
  ];

  const off = await allRows(harness, ALICE);
  assert.deepEqual(off.episodes!.items.map((item) => item.key), ["episode:fl:l1", "episode:fn:n1"]);

  quiet.showOnHome = true;
  const on = await allRows(harness, ALICE);
  assert.deepEqual(on.episodes!.items.map((item) => item.key), ["episode:fq:q1", "episode:fl:l1", "episode:fn:n1"]);
});

test("tonight draws the same cards for the same seed and other cards for a different shuffle", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  for (let index = 0; index < 20; index += 1) {
    Object.assign(harness.records, { [`lib_00000001/Films/${String(index).padStart(2, "0")}`]: { type: "movie", id: `tt${index}`, name: `Film ${index}` } });
  }

  const first = await allRows(harness, ALICE);
  const again = await allRows(harness, ALICE);
  assert.equal(first.tonight!.items.length, 12);
  assert.deepEqual(first.tonight!.items.map((item) => item.key), again.tonight!.items.map((item) => item.key));
  const ordered = first.tonight!.items.map((item) => item.key);
  const shuffled = await (await api(harness.base, "/api/home?rows=tonight&shuffle=7", ALICE)).json() as { rows: Record<string, HomeRowView> };
  assert.notDeepEqual(shuffled.rows.tonight!.items.map((item) => item.key), ordered);
});

test("tonight's bounded hash selection matches the full sort", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  const keys: string[] = [];
  for (let index = 0; index < 100; index += 1) {
    const key = `lib_00000001/Films/${String(index).padStart(3, "0")}`;
    keys.push(key);
    harness.records[key] = { type: "movie", id: `tt${index}`, name: `Film ${index}` };
  }
  const hash = (value: string): number => {
    let result = 0x811c9dc5;
    for (let index = 0; index < value.length; index += 1) {
      result ^= value.charCodeAt(index);
      result = Math.imul(result, 0x01000193);
    }
    result ^= result >>> 16;
    result = Math.imul(result, 0x7feb352d);
    result ^= result >>> 15;
    result = Math.imul(result, 0x846ca68b);
    result ^= result >>> 16;
    return result >>> 0;
  };
  const seed = `${ALICE}:2026-01-15:0`;
  const oracle = keys
    .map((key) => ({ key, hash: hash(`${seed}:${key}`) }))
    .sort((left, right) => left.hash - right.hash || left.key.localeCompare(right.key))
    .slice(0, 12)
    .map((entry) => entry.key);

  const body = await (await api(harness.base, "/api/home?rows=tonight", ALICE)).json() as { rows: Record<string, HomeRowView> };
  assert.deepEqual(body.rows.tonight!.items.map((item) => item.key), oracle);
});

test("tonight skips a started title, a single episode and an unmatched row", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  Object.assign(harness.records, {
    "lib_00000001/Films/Started": { type: "movie", id: "ttA", name: "Started" },
    "lib_00000001/Films/SeriesStarted": { type: "series", id: "ttB", name: "SeriesStarted" },
    "lib_00000001/Films/FolderStarted": { type: "movie", id: "ttC", name: "FolderStarted" },
    "lib_00000001/Films/Episode": { type: "series", id: "ttD", name: "Episode", season: 1, episode: 2 },
    "lib_00000001/Films/Unmatched": { type: "movie", id: "", unmatched: true },
    "lib_00000001/Films/Free": { type: "movie", id: "ttE", name: "Free" },
  });
  harness.data(ALICE).progress = {
    "movie:ttA": { position: 10, duration: 100, title: "Started", updatedAt: "2024-01-01T00:00:00.000Z" },
    "series:ttB:1:1": { position: 1, duration: 100, title: "SeriesStarted", series: { id: "ttB", name: "SeriesStarted", season: 1, episode: 1 }, updatedAt: "2024-01-01T00:00:00.000Z" },
    "file:lib_00000001/Films/FolderStarted/Copy.mkv": { position: 1, duration: 100, title: "FolderStarted", path: "lib_00000001/Films/FolderStarted/Copy.mkv", updatedAt: "2024-01-01T00:00:00.000Z" },
  };

  const rows = await allRows(harness, ALICE);
  assert.deepEqual(rows.tonight!.items.map((item) => item.label), ["Free"]);
  assert.equal(rows.tonight!.items[0]!.itemKind, "file");
  assert.equal(rows.tonight!.items[0]!.libraryId, "lib_00000001");
});

test("tonight draws nothing from a library switched off, disabled, away or not granted", async (t) => {
  const harness = await mount({
    libraries: [
      library({ id: "lib_00000001", root: "/a", visibleTo: [ALICE] }),
      library({ id: "lib_00000002", root: "/b", visibleTo: [ALICE], showOnHome: false }),
      library({ id: "lib_00000003", root: "/c", visibleTo: [ALICE], enabled: false }),
      library({ id: "lib_00000004", root: "/d", visibleTo: [ALICE], unreachable: true }),
      library({ id: "lib_00000005", root: "/e", visibleTo: [BOB] }),
    ],
  });
  t.after(harness.close);
  for (const [index, libraryId] of ["lib_00000001", "lib_00000002", "lib_00000003", "lib_00000004", "lib_00000005"].entries()) {
    Object.assign(harness.records, { [`${libraryId}/Films/Only`]: { type: "movie", id: `tt${index}`, name: `Only ${index}` } });
  }

  const rows = await allRows(harness, ALICE);
  assert.deepEqual(rows.tonight!.items.map((item) => item.libraryId), ["lib_00000001"]);
});

test("tonight ignores favourites while a full row of unstarted titles is eligible", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  for (let index = 0; index < 12; index += 1) {
    Object.assign(harness.records, { [`lib_00000001/Films/${String(index).padStart(2, "0")}`]: { type: "movie", id: `tt${index}`, name: `Film ${index}` } });
  }
  harness.data(ALICE).favorites = ["lib_00000001/Films/Extra"];

  const rows = await allRows(harness, ALICE);
  assert.equal(rows.tonight!.items.length, 12);
  assert.equal(rows.tonight!.items.some((item) => item.key === "lib_00000001/Films/Extra"), false, "a favourite stands in only below a full row");
});

test("tonight tops up from unfinished favourites, never a finished one, in the same per-day order", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  Object.assign(harness.records, {
    "lib_00000001/Films/A": { type: "movie", id: "ttA", name: "A" },
    "lib_00000001/Films/B": { type: "movie", id: "ttB", name: "B" },
    "lib_00000001/Films/C": { type: "movie", id: "ttC", name: "C" },
    "lib_00000001/Films/Unfinished": { type: "movie", id: "ttU", name: "Unfinished" },
    "lib_00000001/Films/Finish": { type: "movie", id: "ttD", name: "Finish" },
  });
  harness.data(ALICE).favorites = ["lib_00000001/Films/Unfinished", "lib_00000001/Films/Finish"];
  harness.data(ALICE).progress = {
    "movie:ttU": { position: 20, duration: 100, title: "Unfinished", updatedAt: "2024-01-02T00:00:00.000Z" },
    "movie:ttD": { position: 95, duration: 100, title: "Finish", updatedAt: "2024-01-01T00:00:00.000Z" },
  };

  const rows = await allRows(harness, ALICE);
  const keys = rows.tonight!.items.map((item) => item.key);
  assert.equal(rows.tonight!.items.length, 4);
  assert.deepEqual([...keys].slice(0, 3).sort(), ["lib_00000001/Films/A", "lib_00000001/Films/B", "lib_00000001/Films/C"], "the unstarted titles come first");
  assert.equal(keys[3], "lib_00000001/Films/Unfinished", "the unfinished favourite is appended after them");
  assert.equal(keys.includes("lib_00000001/Films/Finish"), false, "a finished favourite is not offered again");

  const again = await allRows(harness, ALICE);
  assert.deepEqual(again.tonight!.items.map((item) => item.key), keys, "the same seed keeps the same order");
});

test("tonight keeps a favourite show that still has an unfinished episode", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  Object.assign(harness.records, {
    "lib_00000001/Films/A": { type: "movie", id: "ttA", name: "A" },
    "lib_00000001/Shows/StillOn": { type: "series", id: "ttS", name: "StillOn" },
    "lib_00000001/Shows/AllDone": { type: "series", id: "ttDone", name: "AllDone" },
    "lib_00000001/Films/Blank": { type: "movie", id: "", name: "Blank" },
  });
  harness.data(ALICE).favorites = [
    "lib_00000001/Shows/StillOn",
    "lib_00000001/Shows/AllDone",
    "lib_00000001/Films/Blank",
  ];
  harness.data(ALICE).progress = {
    "series:ttS:1:1": { position: 95, duration: 100, title: "StillOn · One", series: { id: "ttS", name: "StillOn", season: 1, episode: 1 }, updatedAt: "2024-01-02T00:00:00.000Z" },
    "series:ttS:1:2": { position: 20, duration: 100, title: "StillOn · Two", series: { id: "ttS", name: "StillOn", season: 1, episode: 2 }, updatedAt: "2024-01-03T00:00:00.000Z" },
    "series:ttDone:1:1": { position: 95, duration: 100, title: "AllDone · One", series: { id: "ttDone", name: "AllDone", season: 1, episode: 1 }, updatedAt: "2024-01-01T00:00:00.000Z" },
    "series:ttDone:1:2": { position: 96, duration: 100, title: "AllDone · Two", series: { id: "ttDone", name: "AllDone", season: 1, episode: 2 }, updatedAt: "2024-01-01T00:00:00.000Z" },
    "series::1:1": { position: 99, duration: 100, title: "No id", series: { id: "", name: "No id", season: 1, episode: 1 }, updatedAt: "2024-01-01T00:00:00.000Z" },
  };

  const rows = await allRows(harness, ALICE);
  const keys = rows.tonight!.items.map((item) => item.key);
  assert.equal(keys.includes("lib_00000001/Films/A"), true, "the unstarted title stays in the primary pool");
  assert.equal(keys.includes("lib_00000001/Shows/StillOn"), true, "one finished episode does not hide a show still in progress");
  assert.equal(keys.includes("lib_00000001/Shows/AllDone"), false, "a show whose every episode is finished is not offered again");
  assert.equal(keys.includes("lib_00000001/Films/Blank"), true, "an empty meta id does not match a progress row that also has none");

  // The card carries the catalogue title its record names, so OK can open that title.
  const tonightCard = (key: string) => rows.tonight!.items.find((item) => item.key === key)!;
  assert.deepEqual(tonightCard("lib_00000001/Films/A").title, { type: "movie", id: "ttA" });
  assert.deepEqual(tonightCard("lib_00000001/Shows/StillOn").title, { type: "series", id: "ttS" });
  assert.equal("title" in tonightCard("lib_00000001/Films/Blank"), false, "a record with no id carries no title");
});

test("tonight replaces a file that vanished with a spare", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  for (let index = 0; index < 20; index += 1) {
    Object.assign(harness.records, { [`lib_00000001/Films/${String(index).padStart(2, "0")}`]: { type: "movie", id: `tt${index}`, name: `Film ${index}` } });
  }

  const before = await allRows(harness, ALICE);
  const firstKey = String(before.tonight!.items[0]!.key);
  harness.missing.add(firstKey);
  const rows = await allRows(harness, ALICE);
  assert.equal(rows.tonight!.items.length, 12);
  assert.equal(rows.tonight!.items.some((item) => item.key === firstKey), false);
  const known = new Set(before.tonight!.items.map((item) => item.key));
  assert.equal(rows.tonight!.items.some((item) => !known.has(item.key)), true, "a spare stood in");
});

test("two accounts get their own tonight picks on the same day", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE, BOB] })] });
  t.after(harness.close);
  for (let index = 0; index < 20; index += 1) {
    Object.assign(harness.records, { [`lib_00000001/Films/${String(index).padStart(2, "0")}`]: { type: "movie", id: `tt${index}`, name: `Film ${index}` } });
  }

  const alice = await allRows(harness, ALICE);
  const bob = await allRows(harness, BOB);
  assert.equal(alice.tonight!.items.length, 12);
  assert.notDeepEqual(alice.tonight!.items.map((item) => item.key), bob.tonight!.items.map((item) => item.key));
});

test("an administrator's confirm row lists the proposals sorted by label with an exact total", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media" })] });
  t.after(harness.close);
  harness.suggestions = [
    { key: "B", label: "Beta", libraryId: "lib_00000001", library: "Media", path: "B", suggestion: { name: "Beta film", year: 2001, poster: "img_b" } },
    { key: "A", label: "Alpha", libraryId: "lib_00000001", library: "Media", path: "A", suggestion: { name: "Alpha film", year: 1999 } },
  ];

  const rows = await allRows(harness, ADMIN);
  assert.equal(rows.confirm!.total, 2);
  const items = rows.confirm!.items as Array<{ kind: string; label: string; candidate: { name: string; year?: string; poster?: string } }>;
  assert.deepEqual(items.map((item) => item.label), ["Alpha", "Beta"]);
  assert.deepEqual(items.map((item) => item.kind), ["confirm", "confirm"]);
  assert.deepEqual(items.map((item) => item.candidate.name), ["Alpha film", "Beta film"]);
  assert.deepEqual(items.map((item) => item.candidate.year), ["1999", "2001"]);
  assert.deepEqual(items.map((item) => item.candidate.poster), [undefined, "img_b"]);
  assert.equal(harness.suggestionCalls, 1);
  for (const id of ["episodes", "favorites", "recent", "resume", "tonight"]) assert.equal("total" in rows[id]!, false, `${id} carries no total`);
});

test("an ordinary account's Home carries no confirm row and the proposals are never read", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  harness.suggestions = [{ key: "A", label: "Alpha", libraryId: "lib_00000001", library: "Media", path: "A", suggestion: { name: "Alpha" } }];

  const body = await (await api(harness.base, "/api/home", ALICE)).json() as { rows: Record<string, unknown>; order: Array<{ id: string }> };
  assert.equal("confirm" in body.rows, false, "the administrator row is absent, as it is from the order");
  assert.equal(body.order.some((entry) => entry.id === "confirm"), false);
  assert.equal(harness.suggestionCalls, 0);
});

test("an account that may edit one library confirms only the titles of that one", async (t) => {
  const harness = await mount({ libraries: [
    library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] }),
    library({ id: "lib_00000002", root: "/other", visibleTo: [ALICE] }),
  ] });
  t.after(harness.close);
  harness.editable.add(`${ALICE}:lib_00000002`);
  harness.suggestions = [
    { key: "A", label: "Alpha", libraryId: "lib_00000001", library: "Media", path: "A", suggestion: { name: "Alpha" } },
    { key: "B", label: "Beta", libraryId: "lib_00000002", library: "Other", path: "B", suggestion: { name: "Beta" } },
  ];
  const body = await (await api(harness.base, "/api/home", ALICE)).json() as { rows: Record<string, { items: Array<{ label: string }>; total: number }>; order: Array<{ id: string }> };
  assert.equal(body.order.some((entry) => entry.id === "confirm"), true);
  assert.deepEqual(body.rows.confirm!.items.map((item) => item.label), ["Beta"]);
  assert.equal(body.rows.confirm!.total, 1);
});

test("the confirm row drops a proposal whose library is switched off for Home", async (t) => {
  const harness = await mount({
    libraries: [
      library({ id: "lib_00000001", root: "/a" }),
      library({ id: "lib_00000002", root: "/b", showOnHome: false }),
    ],
  });
  t.after(harness.close);
  harness.suggestions = [
    { key: "A", label: "Alpha", libraryId: "lib_00000001", library: "A", path: "A", suggestion: { name: "Alpha" } },
    { key: "B", label: "Beta", libraryId: "lib_00000002", library: "B", path: "B", suggestion: { name: "Beta" } },
  ];

  const rows = await allRows(harness, ADMIN);
  assert.deepEqual(rows.confirm!.items.map((item) => item.label), ["Alpha"]);
  assert.equal(rows.confirm!.total, 1);
});

test("a throwing episodes source leaves the other rows ok", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  harness.episodesThrows = true;

  const rows = await allRows(harness, ALICE);
  assert.equal(rows.episodes!.status, "error");
  assert.deepEqual(rows.episodes!.items, []);
  assert.equal(rows.tonight!.status, "ok");
  assert.equal(rows.resume!.status, "ok");
  assert.equal(rows.favorites!.status, "ok");
  assert.equal(rows.completed!.status, "ok");
});

test("a throwing proposals source leaves the other rows ok", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media" })] });
  t.after(harness.close);
  harness.suggestionsThrow = true;

  const rows = await allRows(harness, ADMIN);
  assert.equal(rows.confirm!.status, "error");
  assert.deepEqual(rows.confirm!.items, []);
  assert.equal(rows.episodes!.status, "ok");
  assert.equal(rows.tonight!.status, "ok");
});

const walk = (relative: string, size: number, modified: string) => ({ relative, size, modified });

test("a file-bound movie uses its own gallery in recent, completed and tonight", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  const fileKey = "lib_00000001/Films/Standalone.mkv";
  const galleryWide = "/api/library/thumb?path=Films%2FStandalone.mkv&gallery=0&v=abc-123";
  harness.records[fileKey] = { type: "movie", id: "tt9", name: "Standalone" };
  harness.localTitleArtwork = async (key) => key === fileKey ? { wide: galleryWide } : {};
  harness.metaThrows = true;
  harness.completed = [{
    id: "done", title: "Standalone", ownerUserId: ALICE, status: "completed",
    target: fileKey, completedAt: "2024-02-02T00:00:00.000Z",
  }];
  harness.seen.observe("lib_00000001", [], new Date("2024-01-01T00:00:00.000Z"));
  harness.seen.observe("lib_00000001", [walk("Films/Standalone.mkv", 11, "2024-02-01T00:00:00.000Z")], new Date("2024-02-02T00:00:00.000Z"));

  const rows = (await (await api(harness.base, "/api/home?rows=recent,completed,tonight", ALICE)).json() as { rows: Record<string, HomeRowView> }).rows;

  assert.equal(rows.recent!.items[0]!.wide, galleryWide);
  assert.equal(rows.completed!.items[0]!.wide, galleryWide);
  assert.equal(rows.tonight!.items[0]!.wide, galleryWide);
  assert.deepEqual(harness.artworkKeyCalls, [fileKey], "one request reuses the file's title artwork");
});

test("the recent row shows a file the app met after the baseline, and never a baseline file", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  harness.seen.observe("lib_00000001", [walk("Films/Old.mkv", 10, "2024-01-01T00:00:00.000Z")], new Date("2024-01-01T00:00:00.000Z"));
  harness.seen.observe("lib_00000001", [
    walk("Films/Old.mkv", 10, "2024-01-01T00:00:00.000Z"),
    walk("Films/New.mkv", 20, "2024-02-01T00:00:00.000Z"),
  ], new Date("2024-02-01T00:00:00.000Z"));

  const rows = await allRows(harness, ALICE);
  assert.equal(rows.recent!.status, "ok");
  assert.deepEqual(rows.recent!.items.map((item) => item.key), ["lib_00000001/Films/New.mkv"], "the baseline file is left out");
  const card = rows.recent!.items[0]!;
  assert.equal(card.label, "New.mkv");
  assert.equal(card.addedAt, "2024-02-01T00:00:00.000Z");
  assert.equal(card.libraryId, "lib_00000001");
});

test("episodes of one bound show collapse into the show's card, kept on the newest file", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  harness.records["lib_00000001/Shows/Show"] = { type: "series", id: "tt1", name: "Show" };
  harness.seen.observe("lib_00000001", [], new Date("2024-01-01T00:00:00.000Z"));
  harness.seen.observe("lib_00000001", [walk("Shows/Show/Show.S01E01.mkv", 10, "2024-01-02T00:00:00.000Z")], new Date("2024-02-01T00:00:00.000Z"));
  harness.seen.observe("lib_00000001", [
    walk("Shows/Show/Show.S01E01.mkv", 10, "2024-01-02T00:00:00.000Z"),
    walk("Shows/Show/Show.S01E02.mkv", 11, "2024-01-03T00:00:00.000Z"),
  ], new Date("2024-02-02T00:00:00.000Z"));

  const rows = await allRows(harness, ALICE);
  assert.equal(rows.recent!.items.length, 1, "the show is one card");
  const card = rows.recent!.items[0]!;
  assert.equal(card.key, "lib_00000001/Shows/Show/Show.S01E02.mkv", "the newest episode is the card");
  assert.equal(card.label, "Show");
  assert.equal(card.season, 1);
  assert.equal(card.episode, 2);
  assert.equal(card.addedAt, "2024-02-02T00:00:00.000Z");
});

test("file cards name the series folder and use the listing's episode numbers", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  const episode = "lib_00000001/Show/04 serie/Show - S04E08 - Cut.mp4";
  harness.records["lib_00000001/Show"] = { type: "series", id: "tt1", name: "Show" };
  harness.data(ALICE).progress = {
    [`file:${episode}`]: { position: 60, duration: 600, title: "Show", path: episode, updatedAt: "2024-02-01T00:00:00.000Z" },
  };
  harness.completed = [{ id: "done", title: "Show", ownerUserId: ALICE, status: "completed", target: episode, completedAt: "2024-02-02T00:00:00.000Z" }];
  harness.seen.observe("lib_00000001", [], new Date("2024-01-01T00:00:00.000Z"));
  harness.seen.observe("lib_00000001", [walk("Show/04 serie/Show - S04E08 - Cut.mp4", 10, "2024-01-02T00:00:00.000Z")], new Date("2024-02-03T00:00:00.000Z"));

  const rows = await allRows(harness, ALICE);
  const cards = [rows.resume!.items[0]!, rows.completed!.items[0]!, rows.recent!.items[0]!];
  for (const card of cards) {
    assert.equal(card.seriesPath, "Show");
    assert.equal(card.season, 4);
    assert.equal(card.episode, 8);
  }
});

test("film and unbound file cards carry no series folder", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  const film = "lib_00000001/Films/Film/Film.mkv";
  const loose = "lib_00000001/Loose/other.mkv";
  harness.records["lib_00000001/Films/Film"] = { type: "movie", id: "tt2", name: "Film" };
  harness.data(ALICE).progress = {
    [`file:${film}`]: { position: 60, duration: 600, title: "Film", path: film, updatedAt: "2024-02-01T00:00:00.000Z" },
    [`file:${loose}`]: { position: 30, duration: 600, title: "Other", path: loose, updatedAt: "2024-02-01T00:00:00.000Z" },
  };
  harness.completed = [
    { id: "film", title: "Film", ownerUserId: ALICE, status: "completed", target: film, completedAt: "2024-02-02T00:00:00.000Z" },
    { id: "loose", title: "Other", ownerUserId: ALICE, status: "completed", target: loose, completedAt: "2024-02-01T00:00:00.000Z" },
  ];
  harness.seen.observe("lib_00000001", [], new Date("2024-01-01T00:00:00.000Z"));
  harness.seen.observe("lib_00000001", [
    walk("Films/Film/Film.mkv", 10, "2024-01-02T00:00:00.000Z"),
    walk("Loose/other.mkv", 11, "2024-01-03T00:00:00.000Z"),
  ], new Date("2024-02-03T00:00:00.000Z"));

  const rows = await allRows(harness, ALICE);
  const cards = [
    ...rows.resume!.items,
    ...rows.completed!.items,
    ...rows.recent!.items,
  ];
  for (const card of cards) assert.equal(card.seriesPath, undefined);
});

test("a recent series card keeps the bound poster and uses the title's real backdrop", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  harness.records["lib_00000001/Shows/Show"] = { type: "series", id: "tt1", name: "Show" };
  harness.artwork = "episode-frame.jpg";
  harness.folderArtwork = "show-poster.jpg";
  const wide = "https://images.example/show-wide.jpg";
  harness.metaAnswer = { id: "tt1", type: "series", name: "Show", poster: "https://images.example/show.jpg", background: wide } as MetaItem;
  harness.seen.observe("lib_00000001", [], new Date("2024-01-01T00:00:00.000Z"));
  harness.seen.observe("lib_00000001", [walk("Shows/Show/Show.S01E02.mkv", 11, "2024-01-03T00:00:00.000Z")], new Date("2024-02-02T00:00:00.000Z"));

  const card = (await allRows(harness, ALICE)).recent!.items[0]!;

  assert.equal(card.poster, "thumb:Shows/Show");
  assert.equal(card.wide, images.proxied(wide));
  assert.deepEqual(harness.metaCalls, [{ id: "tt1", viewer: ALICE, artwork: true }],
    "the folder poster does not suppress the missing title backdrop");
});

test("the recent row draws nothing from a library off Home, disabled, away or not granted", async (t) => {
  const ids = ["lib_00000001", "lib_00000002", "lib_00000003", "lib_00000004", "lib_00000005"];
  const harness = await mount({
    libraries: [
      library({ id: ids[0]!, root: "/a", visibleTo: [ALICE] }),
      library({ id: ids[1]!, root: "/b", visibleTo: [ALICE], showOnHome: false }),
      library({ id: ids[2]!, root: "/c", visibleTo: [ALICE], enabled: false }),
      library({ id: ids[3]!, root: "/d", visibleTo: [ALICE], unreachable: true }),
      library({ id: ids[4]!, root: "/e", visibleTo: [BOB] }),
    ],
  });
  t.after(harness.close);
  for (const [index, id] of ids.entries()) {
    harness.seen.observe(id, [], new Date("2024-01-01T00:00:00.000Z"));
    harness.seen.observe(id, [walk("Only.mkv", index + 1, "2024-02-01T00:00:00.000Z")], new Date("2024-02-01T00:00:00.000Z"));
  }

  const rows = await allRows(harness, ALICE);
  assert.deepEqual(rows.recent!.items.map((item) => item.libraryId), [ids[0]!]);
});

test("the recent row drops a file that vanished after the walk", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  harness.seen.observe("lib_00000001", [], new Date("2024-01-01T00:00:00.000Z"));
  harness.seen.observe("lib_00000001", [
    walk("Films/Kept.mkv", 10, "2024-02-01T00:00:00.000Z"),
    walk("Films/Gone.mkv", 11, "2024-02-02T00:00:00.000Z"),
  ], new Date("2024-02-02T00:00:00.000Z"));
  harness.missing.add("lib_00000001/Films/Gone.mkv");

  const rows = await allRows(harness, ALICE);
  assert.deepEqual(rows.recent!.items.map((item) => item.key), ["lib_00000001/Films/Kept.mkv"]);
});

test("the recent row is bounded to twenty and reports hasMore", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  harness.seen.observe("lib_00000001", [], new Date("2024-01-01T00:00:00.000Z"));
  const files = Array.from({ length: 25 }, (_, index) => walk(`Films/${String(index).padStart(2, "0")}.mkv`, index + 1, `2024-02-${String((index % 28) + 1).padStart(2, "0")}T00:00:00.000Z`));
  harness.seen.observe("lib_00000001", files, new Date("2024-03-01T00:00:00.000Z"));

  const rows = await allRows(harness, ALICE);
  assert.equal(rows.recent!.items.length, 20);
  assert.equal(rows.recent!.hasMore, true);
  assert.equal(rows.recent!.items[0]!.addedAt, "2024-03-01T00:00:00.000Z");
});

const cinemeta = (over: Partial<AddonRecord> = {}): AddonRecord => ({
  key: "cinemeta", manifestUrl: "https://cinemeta/manifest.json", role: "catalog", enabled: true,
  globalSearch: true, showOnHome: true, addedAt: "", allowedUsers: [ALICE],
  manifest: { id: "com.linvo.cinemeta", name: "Cinemeta", version: "1", catalogs: [
    { type: "movie", id: "top", name: "Popular" },
    { type: "series", id: "top", name: "Top series" },
  ] },
  ...over,
} as AddonRecord);

const layoutOf = (harness: Harness, user: string) =>
  (harness.data(user).prefs.homeLayout ?? { order: [], hidden: [], feeds: [] }) as { order: string[]; hidden: string[]; feeds: string[] };

test("a Home with no layout keeps today's order and builds the default rows", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.addons.push(cinemeta());
  const movie = homeCatalogRowId("cinemeta", "movie", "top");
  const series = homeCatalogRowId("cinemeta", "series", "top");

  const body = await (await api(harness.base, "/api/home", ALICE)).json() as { order: Array<{ id: string }>; rows: Record<string, unknown> };
  assert.deepEqual(body.order.map((entry) => entry.id),
    ["resume", "favorites", "tonight", "because", movie, series, "episodes", "completed", "recent"]);
  assert.deepEqual(Object.keys(body.rows).sort(),
    ["completed", "episodes", "favorites", movie, "recent", "resume", series, "tonight"].sort());
});

test("Home draws the account's saved row order", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.addons.push(cinemeta());
  const movie = homeCatalogRowId("cinemeta", "movie", "top");
  const series = homeCatalogRowId("cinemeta", "series", "top");
  const defaultOrder = ["resume", "favorites", "tonight", "because", movie, series, "episodes", "completed", "recent"];
  harness.data(ALICE).prefs.homeLayout = { order: [...defaultOrder].reverse(), hidden: [], feeds: [] };

  const body = await (await api(harness.base, "/api/home", ALICE)).json() as { order: Array<{ id: string }> };
  assert.deepEqual(body.order.map((entry) => entry.id), [...defaultOrder].reverse());
});

test("Home's default addon rows follow the catalogs order, not a personal sources order", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const extra = cinemeta({ key: "extra", manifestUrl: "https://extra/manifest.json",
    manifest: { id: "org.extra", name: "Extra", version: "1", catalogs: [{ type: "movie", id: "new", name: "New" }] } });
  harness.addons.push(cinemeta({ allowedUsers: [ALICE, BOB] }), { ...extra, allowedUsers: [ALICE, BOB] });
  const movie = homeCatalogRowId("cinemeta", "movie", "top");
  const series = homeCatalogRowId("cinemeta", "series", "top");
  const added = homeCatalogRowId("extra", "movie", "new");
  const addonRows = async (user: string) => ((await (await api(harness.base, "/api/home", user)).json()) as { order: Array<{ id: string }> })
    .order.map((entry) => entry.id).filter((id) => id.startsWith("catalog:"));

  // A personal sources order alone leaves Home as it always was.
  harness.data(ALICE).addonOrder = ["extra", "cinemeta"];
  assert.deepEqual(await addonRows(ALICE), [movie, series, added]);

  // The administrator's catalogs order becomes everybody's default.
  harness.instanceOrders = { catalogs: ["extra", "cinemeta"] };
  assert.deepEqual(await addonRows(ADMIN), [added, movie, series]);
  assert.deepEqual(await addonRows(BOB), [added, movie, series]);

  // An account's own catalogs order wins over the administrator's.
  harness.data(BOB).addonOrders = { catalogs: ["cinemeta"] };
  assert.deepEqual(await addonRows(BOB), [movie, series, added]);

  // A saved personal layout still decides where its rows go.
  harness.data(ALICE).prefs.homeLayout = { order: [movie, series, added], hidden: [], feeds: [] };
  assert.deepEqual(await addonRows(ALICE), [movie, series, added]);
});

test("a random filter row is marked for shuffling and the other sorts are not", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const random = { id: "aaaaaaaaaaaa", name: "Random films", type: "movie" as const, libraries: [], genres: [], watched: "any" as const, sort: "random" as const };
  const added = { id: "bbbbbbbbbbbb", name: "New films", type: "movie" as const, libraries: [], genres: [], watched: "any" as const, sort: "added" as const };
  harness.data(ALICE).prefs.homeLayout = {
    order: [], hidden: [], feeds: [], filters: [random, added],
  };

  const body = await (await api(harness.base, "/api/home", ALICE)).json() as {
    order: Array<{ id: string; title?: string; shuffle?: true }>;
  };
  const randomEntry = body.order.find((entry) => entry.id === homeFilterRowId(random.id));
  const addedEntry = body.order.find((entry) => entry.id === homeFilterRowId(added.id));
  assert.equal(randomEntry?.title, "Random films");
  assert.equal(randomEntry?.shuffle, true);
  assert.equal(addedEntry?.title, "New films");
  assert.equal("shuffle" in addedEntry!, false);
});

test("a built-in row the account never placed keeps its default place", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  // A layout saved before `recent` existed names neither `recent` nor `confirm`.
  harness.data(ALICE).prefs.homeLayout = { order: ["tonight", "resume", "favorites", "episodes", "completed"], hidden: [], feeds: [] };

  const body = await (await api(harness.base, "/api/home", ALICE)).json() as { order: Array<{ id: string }> };
  assert.deepEqual(body.order.map((entry) => entry.id),
    ["tonight", "because", "resume", "favorites", "episodes", "completed", "recent"],
    "the rows the layout never named slot in beside their default neighbours");
});

test("a hidden row is neither built nor asked of its addon", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.addons.push(cinemeta());
  const movie = homeCatalogRowId("cinemeta", "movie", "top");
  const series = homeCatalogRowId("cinemeta", "series", "top");
  harness.data(ALICE).prefs.homeLayout = { order: [], hidden: [movie], feeds: [] };

  const body = await (await api(harness.base, "/api/home", ALICE)).json() as { order: Array<{ id: string }>; rows: Record<string, unknown> };
  assert.equal(body.order.some((entry) => entry.id === movie), false);
  assert.equal(movie in body.rows, false, "the hidden row is not built");
  assert.equal(series in body.rows, true, "the other feed still draws");
  assert.equal(harness.catalogCalls.some((call) => call.type === "movie" && call.catalogId === "top"), false,
    "the hidden feed's addon is never called");
});

test("a feed the account adds from a usable addon appears on Home", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.addons.push(cinemeta({ showOnHome: false }));
  const movie = homeCatalogRowId("cinemeta", "movie", "top");
  harness.data(ALICE).prefs.homeLayout = { order: [], hidden: [], feeds: [homeFeedSelectionKey("cinemeta", "movie", "top")] };

  const body = await (await api(harness.base, "/api/home", ALICE)).json() as { order: Array<{ id: string }>; rows: Record<string, HomeRowView> };
  assert.equal(body.order.some((entry) => entry.id === movie), true);
  assert.equal(body.rows[movie]!.items.length, 3);
  assert.equal(harness.catalogCalls.some((call) => call.type === "movie" && call.catalogId === "top"), true);
});

test("a feed from a forbidden or disabled addon is dropped on read", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const movie = homeCatalogRowId("cinemeta", "movie", "top");
  harness.addons.push(cinemeta({ showOnHome: false, allowedUsers: [BOB] }));
  harness.data(ALICE).prefs.homeLayout = { order: [], hidden: [], feeds: [homeFeedSelectionKey("cinemeta", "movie", "top")] };
  const forbidden = await (await api(harness.base, "/api/home", ALICE)).json() as { order: Array<{ id: string }>; rows: Record<string, unknown> };
  assert.equal(forbidden.order.some((entry) => entry.id === movie), false);
  assert.equal(movie in forbidden.rows, false);

  harness.addons[0]!.allowedUsers = [ALICE];
  harness.addons[0]!.enabled = false;
  const disabled = await (await api(harness.base, "/api/home", ALICE)).json() as { order: Array<{ id: string }> };
  assert.equal(disabled.order.some((entry) => entry.id === movie), false, "a disabled addon's feed is dropped too");
});

test("confirm stays administrator-only whatever the layout says", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.data(ALICE).prefs.homeLayout = { order: ["confirm", "resume", "favorites"], hidden: [], feeds: [] };

  const user = await (await api(harness.base, "/api/home", ALICE)).json() as { order: Array<{ id: string }>; rows: Record<string, unknown> };
  assert.equal(user.order.some((entry) => entry.id === "confirm"), false);
  assert.equal("confirm" in user.rows, false);
  const userLayout = await (await api(harness.base, "/api/home/layout", ALICE)).json() as { rows: Array<{ id: string }> };
  assert.equal(userLayout.rows.some((row) => row.id === "confirm"), false);

  const admin = await (await api(harness.base, "/api/home/layout", ADMIN)).json() as { rows: Array<{ id: string; kind: string; label: string }> };
  const confirm = admin.rows.find((row) => row.id === "confirm");
  assert.equal(confirm?.kind, "builtin");
  assert.equal(confirm?.label, "home.toConfirm");
});

test("Home flags only shown spotlight rows and the layout returns its stored choices", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.data(ALICE).prefs.homeLayout = {
    order: ["resume", "favorites", "completed", "recent"],
    hidden: ["completed"],
    feeds: [],
    spotlight: ["resume", "completed", "recent"],
  };

  const home = await (await api(harness.base, "/api/home", ALICE)).json() as {
    order: Array<{ id: string; spotlight?: true }>;
  };
  const byId = new Map(home.order.map((entry) => [entry.id, entry]));
  assert.equal(byId.get("resume")?.spotlight, true);
  assert.equal(byId.get("recent")?.spotlight, true);
  assert.equal(byId.get("completed"), undefined, "a hidden row is not in the Home order");
  assert.equal(byId.get("confirm"), undefined);
  assert.equal(home.order.filter((entry) => entry.spotlight).length, 2);

  const layout = await (await api(harness.base, "/api/home/layout", ALICE)).json() as {
    layout: { spotlight: string[] };
  };
  assert.deepEqual(layout.layout.spotlight, ["resume", "completed", "recent"],
    "the layout keeps hidden choices but never confirm or more than three");

  harness.data(ALICE).prefs.homeLayout = {
    order: ["resume", "favorites", "completed", "recent"], hidden: ["completed"], feeds: [], spotlight: ["confirm", "resume"],
  };
  const noConfirm = await (await api(harness.base, "/api/home", ALICE)).json() as {
    order: Array<{ id: string; spotlight?: true }>;
  };
  assert.equal(noConfirm.order.some((entry) => entry.id === "confirm" && entry.spotlight), false);
});

test("a child never receives a Home spotlight or a stored spotlight in its layout", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.children.add(ALICE);
  harness.data(ALICE).prefs.homeLayout = {
    order: ["recent", "resume"], hidden: [], feeds: [], spotlight: ["recent", "resume"],
  };

  const home = await (await api(harness.base, "/api/home", ALICE)).json() as {
    order: Array<{ id: string; spotlight?: true }>;
  };
  assert.equal(home.order.some((entry) => entry.spotlight), false);

  const layout = await (await api(harness.base, "/api/home/layout", ALICE)).json() as {
    layout: { spotlight: string[] };
  };
  assert.deepEqual(layout.layout.spotlight, []);
});

test("one account's layout leaves the other's Home alone", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.data(ALICE).prefs.homeLayout = { order: ["recent", "resume"], hidden: ["favorites"], feeds: [] };

  const alice = await (await api(harness.base, "/api/home", ALICE)).json() as { order: Array<{ id: string }> };
  const bob = await (await api(harness.base, "/api/home", BOB)).json() as { order: Array<{ id: string }> };
  assert.deepEqual(alice.order.map((entry) => entry.id)[0], "recent");
  assert.equal(alice.order.some((entry) => entry.id === "favorites"), false);
  assert.deepEqual(bob.order.map((entry) => entry.id),
    ["resume", "favorites", "tonight", "because", "episodes", "completed", "recent"]);
  assert.deepEqual(layoutOf(harness, BOB), { order: [], hidden: [], feeds: [] });
});

test("GET /api/home/layout lists every arrangeable row with its state and the current layout", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.addons.push(
    cinemeta(),
    cinemeta({ key: "extra", manifestUrl: "https://extra/manifest.json", showOnHome: false,
      manifest: { id: "extra", name: "Extra", version: "1", catalogs: [{ type: "movie", id: "trending", name: "Trending" }] } }),
  );
  const movie = homeCatalogRowId("cinemeta", "movie", "top");
  const trending = homeCatalogRowId("extra", "movie", "trending");
  harness.data(ALICE).prefs.homeLayout = { order: ["favorites", "resume"], hidden: ["completed"], feeds: [] };

  const body = await (await api(harness.base, "/api/home/layout", ALICE)).json() as {
    rows: Array<{ id: string; kind: string; label: string; shown: boolean; position: number; added: boolean }>;
    layout: { order: string[]; hidden: string[]; feeds: string[] };
  };
  const byId = new Map(body.rows.map((row) => [row.id, row]));
  assert.deepEqual(body.rows.map((row) => row.position), body.rows.map((_, index) => index));
  assert.equal(byId.get("resume")!.kind, "builtin");
  assert.equal(byId.get("resume")!.label, "home.continue");
  assert.equal(byId.get("resume")!.shown, true);
  assert.equal(byId.get("resume")!.added, true);
  assert.deepEqual([byId.get(movie)!.kind, byId.get(movie)!.label, byId.get(movie)!.shown, byId.get(movie)!.added], ["feed", "Cinemeta · Popular", true, true]);
  assert.deepEqual([byId.get("completed")!.shown, byId.get("completed")!.added], [false, true], "a hidden row is still part of the arrangement");
  assert.deepEqual([byId.get(trending)!.shown, byId.get(trending)!.added, byId.get(trending)!.label], [false, false, "Extra · Trending"],
    "a catalogue the account could add is listed apart from the arrangement");
  assert.deepEqual(body.layout.hidden, ["completed"]);
  assert.equal(body.layout.order[0], "favorites", "the placed order leads");
  assert.ok(body.layout.order.indexOf("favorites") < body.layout.order.indexOf("resume"));
});

const favorites = async (harness: Harness, query: string, user = ALICE): Promise<{ items: Array<{ kind: string; type?: string; path?: string; id?: string; name?: string; catalogId?: string; year?: string; itemKind?: string; label?: string; progress?: { position: number; duration: number }; poster?: string; wide?: string; title?: string; provider?: string; libraryId?: string; itemId?: string; libraryName?: string; itemType?: string; season?: number; episode?: number }>; total: number; partial?: boolean }> =>
  (await api(harness.base, `/api/favorites${query}`, user)).json() as never;

const remoteCard = (id: string, over: Partial<RemoteHomeCard> = {}): RemoteHomeCard => ({
  kind: "remote", key: `remote:${id}`, title: `Remote ${id}`, provider: "jellyfin",
  libraryId: "rlib_00000000000000000000000000000001", libraryName: "Server", itemId: id,
  itemType: "movie", poster: `/api/remote-libraries/rlib_00000000000000000000000000000001/items/${id}/artwork/Primary`,
  wide: `/api/remote-libraries/rlib_00000000000000000000000000000001/items/${id}/artwork/Thumb`,
  updatedAt: "2024-01-01T00:00:00.000Z", ...over,
});

test("GET /api/favorites merges both sources, library stars first, each newest first", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  harness.data(ALICE).favorites = ["lib_00000001/Old.mkv", "lib_00000001/New.mkv"];
  harness.data(ALICE).watchlist = {
    "movie:tt1": { type: "movie", id: "tt1", name: "Older star", addedAt: "2024-01-01T00:00:00.000Z" },
    "movie:tt2": { type: "movie", id: "tt2", name: "Newer star", poster: "https://img/p.jpg", addedAt: "2024-02-01T00:00:00.000Z" },
  };

  const body = await favorites(harness, "");
  assert.deepEqual(body.items.map((item) => item.kind), ["library", "library", "catalog", "catalog"]);
  assert.deepEqual(body.items.map((item) => item.path ?? item.id), ["New.mkv", "Old.mkv", "tt2", "tt1"]);
  assert.equal(body.total, 4);
});

test("the starred titles are named by the catalogue, and a home video or a starred episode is none", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  harness.records["lib_00000001/Films/heat.1080p.mkv"] = { type: "movie", id: "tt1", name: "Heat", year: "1995" };
  harness.data(ALICE).favorites = ["lib_00000001/Holiday.mkv", "lib_00000001/Films/heat.1080p.mkv"];
  harness.data(ALICE).watchlist = { "series:tt2": { type: "series", id: "tt2", name: "Show", addedAt: "2024-01-01T00:00:00.000Z" } };
  harness.remoteCards = [remoteCard("a", { title: "Film there", identity: { type: "movie", id: "tt3" } }), remoteCard("b"),
    remoteCard("c", { itemType: "episode", identity: { type: "series", id: "tt4" } })];

  const answer = await (await api(harness.base, "/api/test/titles/favorites", ALICE)).json() as { items: Array<{ type: string; id: string; name: string; year?: string }>; partial: boolean };
  assert.deepEqual(answer.items.map(({ type, id, name, year }) => [type, id, name, year]), [
    ["movie", "tt1", "Heat", "1995"], ["series", "tt2", "Show", undefined], ["movie", "tt3", "Film there", undefined],
  ]);
  assert.equal(answer.partial, false);
});

test("the started titles come in the order of Continue watching, shows by their own name", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  harness.data(ALICE).progress = {
    "file:lib_00000001/Holiday.mkv": { position: 60, duration: 600, title: "Holiday", path: "lib_00000001/Holiday.mkv", updatedAt: "2024-01-03T00:00:00.000Z" },
    "series:tt1:1:2": { position: 10, duration: 600, title: "Show · S01E02 · Second", series: { id: "tt1", name: "Show", season: 1, episode: 2 }, updatedAt: "2024-01-02T00:00:00.000Z" },
    "movie:tt9": { position: 10, duration: 100, title: "A film", updatedAt: "2024-01-01T00:00:00.000Z" },
  };
  const answer = await (await api(harness.base, "/api/test/titles/resume", ALICE)).json() as { items: Array<{ type: string; id: string; name: string }> };
  assert.deepEqual(answer.items.map(({ type, id, name }) => [type, id, name]), [["series", "tt1", "Show"], ["movie", "tt9", "A film"]]);
});

test("GET /api/favorites filters by source and treats an unknown filter as all", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  harness.folders.add("lib_00000001/Shows");
  harness.data(ALICE).favorites = ["lib_00000001/Shows"];
  harness.data(ALICE).watchlist = { "movie:tt1": { type: "movie", id: "tt1", name: "Star", addedAt: "2024-01-01T00:00:00.000Z" } };

  const libraryOnly = await favorites(harness, "?filter=library");
  assert.deepEqual(libraryOnly.items.map((item) => item.kind), ["library"]);
  assert.equal(libraryOnly.items[0]!.itemKind, "folder");
  assert.equal(libraryOnly.items[0]!.label, "Shows");
  const catalog = await favorites(harness, "?filter=catalog");
  assert.deepEqual(catalog.items.map((item) => item.kind), ["catalog"]);
  const all = await favorites(harness, "?filter=bogus");
  assert.deepEqual(all.items.map((item) => item.kind), ["library", "catalog"]);
});

test("a catalogue star folds into the library star it matches, one entry with the catalogue id", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  harness.records["lib_00000001/Films/Heat.mkv"] = { type: "movie", id: "tt1", name: "Heat (1995)", year: "1995" };
  harness.data(ALICE).favorites = ["lib_00000001/Films/Heat.mkv"];
  harness.data(ALICE).watchlist = { "movie:tt1": { type: "movie", id: "tt1", name: "Heat", addedAt: "2024-01-01T00:00:00.000Z" } };

  const body = await favorites(harness, "");
  assert.equal(body.items.length, 1);
  assert.equal(body.items[0]!.kind, "library");
  assert.equal(body.items[0]!.path, "Films/Heat.mkv");
  assert.equal(body.items[0]!.catalogId, "tt1");
  assert.equal(body.items[0]!.year, "1995");
  assert.equal(body.items[0]!.label, "Heat (1995)", "a copy that stands for a title is named as the title, not as the file");
});

test("a catalogue star for a downloaded title is served as the local copy", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  harness.records["lib_00000001/Films/Heat.mkv"] = { type: "movie", id: "tt1", name: "Heat" };
  harness.data(ALICE).watchlist = { "movie:tt1": { type: "movie", id: "tt1", name: "Heat", addedAt: "2024-01-01T00:00:00.000Z" } };

  const body = await favorites(harness, "");
  assert.deepEqual(body.items.map((item) => item.kind), ["library"]);
  assert.equal(body.items[0]!.path, "Films/Heat.mkv");
  assert.equal(body.items[0]!.catalogId, "tt1");
});

test("GET /api/favorites keeps only what the account may see", async (t) => {
  const harness = await mount({ libraries: [
    library({ id: "lib_00000001", root: "/media/one", visibleTo: [BOB] }),
    library({ id: "lib_00000002", root: "/media/two", visibleTo: [ALICE], showInFavorites: false }),
  ] });
  t.after(harness.close);
  harness.data(ALICE).favorites = ["lib_00000001/Private.mkv", "lib_00000002/OptedOut.mkv"];
  harness.data(ALICE).watchlist = { "movie:tt1": { type: "movie", id: "tt1", name: "Star", addedAt: "2024-01-01T00:00:00.000Z" } };

  const body = await favorites(harness, "");
  assert.deepEqual(body.items.map((item) => item.kind), ["catalog"]);
});

test("favourites paging is stable across both sources", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  harness.data(ALICE).favorites = ["lib_00000001/A.mkv", "lib_00000001/B.mkv", "lib_00000001/C.mkv"];
  harness.data(ALICE).watchlist = {
    "movie:tt1": { type: "movie", id: "tt1", name: "One", addedAt: "2024-01-01T00:00:00.000Z" },
    "movie:tt2": { type: "movie", id: "tt2", name: "Two", addedAt: "2024-02-01T00:00:00.000Z" },
    "movie:tt3": { type: "movie", id: "tt3", name: "Three", addedAt: "2024-03-01T00:00:00.000Z" },
  };

  const first = await favorites(harness, "?limit=2&skip=0");
  const second = await favorites(harness, "?limit=2&skip=2");
  const third = await favorites(harness, "?limit=2&skip=4");
  assert.equal(first.total, 6);
  const seen = [...first.items, ...second.items, ...third.items].map((item) => item.path ?? item.id);
  assert.deepEqual(seen, ["C.mkv", "B.mkv", "A.mkv", "tt3", "tt2", "tt1"]);
  assert.equal(new Set(seen).size, 6, "paging never repeats an entry");
});

test("a library star carries its stored position", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  harness.data(ALICE).favorites = ["lib_00000001/Films/Watched.mkv"];
  harness.data(ALICE).progress = {
    "file:lib_00000001/Films/Watched.mkv": { position: 60, duration: 600, title: "Watched", path: "lib_00000001/Films/Watched.mkv", updatedAt: "2024-01-01T00:00:00.000Z" },
  };

  const body = await favorites(harness, "");
  assert.deepEqual(body.items[0]!.progress, { position: 60, duration: 600 });
});

test("Home Favourites shows a catalogue star and opens the catalogue", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  harness.data(ALICE).watchlist = { "movie:tt9": { type: "movie", id: "tt9", name: "Starred", addedAt: "2024-01-01T00:00:00.000Z" } };

  const rows = await allRows(harness, ALICE);
  assert.equal(rows.favorites!.items.length, 1);
  const card = rows.favorites!.items[0]!;
  assert.equal(card.kind, "favorite-catalogue");
  assert.deepEqual([card.type, card.id, card.name], ["movie", "tt9", "Starred"]);
});

test("a catalogue favourite takes its poster and wide artwork on both Favourites screens", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const poster = "https://images.example/starred.jpg";
  const wide = "https://images.example/starred-wide.jpg";
  harness.metaAnswer = { id: "tt9", type: "movie", name: "Starred", poster, background: wide } as MetaItem;
  harness.data(ALICE).watchlist = {
    "movie:tt9": { type: "movie", id: "tt9", name: "Starred", poster: "https://images.example/old.jpg", addedAt: "2024-01-01T00:00:00.000Z" },
  };

  const full = await favorites(harness, "?filter=catalog");
  assert.equal(full.items[0]!.poster, images.proxied(poster));
  assert.equal(full.items[0]!.wide, images.proxied(wide));
  assert.deepEqual(harness.metaCalls, [{ id: "tt9", viewer: ALICE, artwork: true }]);

  harness.metaCalls.length = 0;
  const home = (await allRows(harness, ALICE)).favorites!.items[0]!;
  assert.equal(home.poster, images.proxied(poster));
  assert.equal(home.wide, images.proxied(wide));
  assert.deepEqual(harness.metaCalls, [{ id: "tt9", viewer: ALICE, artwork: true }]);
});

test("a file-bound movie favourite uses its own gallery on both Favourites screens", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  const fileKey = "lib_00000001/Films/Standalone.mkv";
  const galleryWide = "/api/library/thumb?path=Films%2FStandalone.mkv&gallery=0&v=abc-123";
  harness.records[fileKey] = { type: "movie", id: "tt9", name: "Standalone" };
  harness.localTitleArtwork = async (key) => key === fileKey ? { wide: galleryWide } : {};
  harness.metaThrows = true;
  harness.data(ALICE).favorites = [fileKey];

  const full = await favorites(harness, "?filter=library");
  assert.equal(full.items[0]!.wide, galleryWide);
  assert.deepEqual(harness.artworkKeyCalls, [fileKey]);

  harness.artworkKeyCalls.length = 0;
  const home = (await allRows(harness, ALICE)).favorites!.items[0]!;
  assert.equal(home.wide, galleryWide);
  assert.deepEqual(harness.artworkKeyCalls, [fileKey]);
});

test("Home Favourites gives a native remote star its title-wide artwork", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const wide = "https://images.example/remote-wide.jpg";
  harness.remoteCards = [remoteCard("m1", { identity: { type: "movie", id: "tt9" } })];
  harness.metaAnswer = {
    id: "tt9", type: "movie", name: "Remote m1",
    poster: "https://images.example/remote.jpg", background: wide,
  } as MetaItem;

  const rows = (await (await api(harness.base, "/api/home?rows=favorites", ALICE)).json() as { rows: Record<string, HomeRowView> }).rows;

  assert.equal(rows.favorites!.items[0]!.kind, "remote");
  assert.equal(rows.favorites!.items[0]!.poster, images.proxied("https://images.example/remote.jpg"));
  assert.equal(rows.favorites!.items[0]!.wide, images.proxied(wide));
  assert.deepEqual(harness.metaCalls, [{ id: "tt9", viewer: ALICE, artwork: true }]);
});

test("a starred episode folds with its show's catalogue star, on the show's folder", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  harness.records["lib_00000001/Shows"] = { type: "series", id: "tt1", name: "Shows" };
  harness.folders.add("lib_00000001/Shows");
  harness.units = [{ key: "lib_00000001/Shows", kind: "series", relative: "Shows", sampleFiles: ["lib_00000001/Shows/S01/E01.mkv"] }];
  harness.data(ALICE).favorites = ["lib_00000001/Shows/S01/E01.mkv"];
  harness.data(ALICE).watchlist = { "series:tt1": { type: "series", id: "tt1", name: "Shows", addedAt: "2024-01-01T00:00:00.000Z" } };

  const body = await favorites(harness, "");
  assert.equal(body.items.length, 1, "one title, one card");
  assert.equal(body.items[0]!.kind, "library");
  assert.equal(body.items[0]!.path, "Shows", "the card is the identified ancestor the episode belongs to");
  assert.equal(body.items[0]!.itemKind, "folder");
  assert.equal(body.items[0]!.catalogId, "tt1");
});

test("total counts only entries that can be returned, so paging neither repeats nor stalls", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  harness.data(ALICE).favorites = ["lib_00000001/Gone.mkv", "lib_00000001/Kept.mkv"];
  harness.missing.add("lib_00000001/Gone.mkv");

  const first = await favorites(harness, "?limit=1&skip=0");
  assert.deepEqual(first.items.map((item) => item.path), ["Kept.mkv"]);
  assert.equal(first.total, 1, "a key the disk no longer answers is not counted");
  const both = await favorites(harness, "?limit=2&skip=0");
  assert.deepEqual(both.items.map((item) => item.path), ["Kept.mkv"], "the vanished key is never served");
  const second = await favorites(harness, "?limit=1&skip=1");
  assert.deepEqual(second.items, [], "the page after the last one is empty, not the first page again");
  assert.equal(second.total, 1);
});

test("the remote filter returns the media-server stars and only reads it there and for all", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  harness.remoteCards = [remoteCard("m1"), remoteCard("m2", { itemType: "episode", season: 2, episode: 4, wide: undefined })];
  harness.data(ALICE).favorites = ["lib_00000001/Star.mkv"];
  harness.data(ALICE).watchlist = { "movie:tt1": { type: "movie", id: "tt1", name: "Star", addedAt: "2024-01-01T00:00:00.000Z" } };

  const remote = await favorites(harness, "?filter=remote");
  assert.deepEqual(remote.items.map((item) => item.kind), ["remote", "remote"]);
  assert.deepEqual(remote.items.map((item) => item.itemId), ["m1", "m2"]);
  assert.deepEqual(remote.items[0], {
    kind: "remote", libraryId: "rlib_00000000000000000000000000000001", itemId: "m1", title: "Remote m1",
    provider: "jellyfin", libraryName: "Server", itemType: "movie",
    poster: "/api/remote-libraries/rlib_00000000000000000000000000000001/items/m1/artwork/Primary",
    wide: "/api/remote-libraries/rlib_00000000000000000000000000000001/items/m1/artwork/Thumb",
  }, "the card is mapped to the fields the grid needs, and nothing else");
  assert.equal("wide" in remote.items[1]!, false);
  assert.deepEqual([remote.items[1]!.season, remote.items[1]!.episode], [2, 4]);

  harness.remoteCalls.length = 0;
  const libraryOnly = await favorites(harness, "?filter=library");
  assert.deepEqual(libraryOnly.items.map((item) => item.kind), ["library"]);
  assert.equal(harness.remoteCalls.length, 0, "the library filter never asks the media server");
  const catalog = await favorites(harness, "?filter=catalog");
  assert.deepEqual(catalog.items.map((item) => item.kind), ["catalog"]);
  assert.equal(harness.remoteCalls.length, 0, "the catalogue filter never asks the media server");

  const all = await favorites(harness, "");
  assert.deepEqual(all.items.map((item) => item.kind), ["library", "catalog", "remote", "remote"]);
  assert.equal(all.total, 4);
  assert.deepEqual(harness.remoteCalls.map((call) => [call.filter, call.skip, call.onHome]), [["favorites", 0, false]]);
});

test("a remote favourite uses title-wide art without exposing its title handle and is re-authorised last", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.remoteCards = [remoteCard("m1", { identity: { type: "movie", id: "tt9" } })];
  harness.metaAnswer = {
    id: "tt9", type: "movie", name: "Film",
    poster: "https://images.example/film.jpg", background: "https://images.example/film-wide.jpg",
  } as MetaItem;

  const page = await favorites(harness, "?filter=remote");
  assert.equal(page.items[0]!.wide, images.proxied("https://images.example/film-wide.jpg"));
  assert.equal("identity" in page.items[0]!, false);
  assert.deepEqual(harness.events, ["meta:tt9", "assert"]);

  harness.events.length = 0;
  harness.remoteInvalid = true;
  const stale = await favorites(harness, "?filter=remote");
  assert.deepEqual(stale.items, []);
  assert.equal(stale.total, 0);
  assert.equal(stale.partial, true);
  assert.equal(harness.remoteAssertions, 2);
  assert.deepEqual(harness.events, ["meta:tt9", "assert"]);
});

test("a media server that fails leaves the local stars and marks the page partial", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  harness.remoteCards = [remoteCard("m1")];
  harness.remoteThrows = true;
  harness.data(ALICE).favorites = ["lib_00000001/Star.mkv"];
  harness.data(ALICE).watchlist = { "movie:tt1": { type: "movie", id: "tt1", name: "Star", addedAt: "2024-01-01T00:00:00.000Z" } };

  const all = await favorites(harness, "");
  assert.deepEqual(all.items.map((item) => item.kind), ["library", "catalog"]);
  assert.equal(all.total, 2);
  assert.equal(all.partial, true);
  const libraryOnly = await favorites(harness, "?filter=library");
  assert.deepEqual(libraryOnly.items.map((item) => item.kind), ["library"], "a filter that needs no server still answers");
});

test("a partial remote answer keeps whatever cards did land and marks the page partial", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  harness.remoteCards = [remoteCard("m1")];
  harness.remotePartial = true;
  harness.data(ALICE).favorites = ["lib_00000001/Star.mkv"];

  const all = await favorites(harness, "");
  assert.deepEqual(all.items.map((item) => item.kind), ["library", "remote"]);
  assert.equal(all.total, 2);
  assert.equal(all.partial, true);
  assert.equal((await allRows(harness, ALICE)).favorites!.partial, true, "and so does the shelf on Home");
});

test("favourites paging crosses the local tail and the remote pages without repeating a card", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  harness.data(ALICE).favorites = ["lib_00000001/A.mkv", "lib_00000001/B.mkv", "lib_00000001/C.mkv", "lib_00000001/D.mkv", "lib_00000001/E.mkv"];
  harness.remoteCards = ["m1", "m2", "m3", "m4", "m5"].map((id) => remoteCard(id));

  const pages = [
    await favorites(harness, "?limit=3&skip=0"),
    await favorites(harness, "?limit=3&skip=3"),
    await favorites(harness, "?limit=3&skip=6"),
    await favorites(harness, "?limit=3&skip=9"),
  ];
  assert.deepEqual(pages.map((page) => page.total), [10, 10, 10, 10]);
  const seen = pages.flatMap((page) => page.items.map((item) => item.path ?? item.itemId));
  assert.deepEqual(seen, ["E.mkv", "D.mkv", "C.mkv", "B.mkv", "A.mkv", "m1", "m2", "m3", "m4", "m5"]);
  assert.equal(new Set(seen).size, 10, "paging never repeats a card");
  assert.deepEqual(harness.remoteCalls.map((call) => [call.skip, call.limit]),
    [[0, 1], [0, 3], [1, 3], [4, 3]], "the remote slice starts past the local entries already served");
});

test("a folded catalogue star answers the catalogue filter as well as the library's", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  harness.records["lib_00000001/Films/Heat.mkv"] = { type: "movie", id: "tt1", name: "Heat" };
  harness.records["lib_00000001/Films/Solo.mkv"] = { type: "movie", id: "tt2", name: "Solo" };
  harness.data(ALICE).favorites = ["lib_00000001/Films/Heat.mkv", "lib_00000001/Films/Solo.mkv"];
  harness.data(ALICE).watchlist = { "movie:tt1": { type: "movie", id: "tt1", name: "Heat", addedAt: "2024-01-01T00:00:00.000Z" } };

  const catalog = await favorites(harness, "?filter=catalog");
  assert.deepEqual(catalog.items.map((item) => item.path), ["Films/Heat.mkv"], "the starred local copy is the catalogue's own star");
  assert.equal(catalog.total, 1);
  const libraryOnly = await favorites(harness, "?filter=library");
  assert.deepEqual(libraryOnly.items.map((item) => item.path).sort(), ["Films/Heat.mkv", "Films/Solo.mkv"],
    "an identified library star that no catalogue star names is not a catalogue entry");
});

test("a catalogue star folded into an unstarred copy is listed in the library too", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  harness.records["lib_00000001/Films/Heat.mkv"] = { type: "movie", id: "tt1", name: "Heat" };
  harness.data(ALICE).watchlist = { "movie:tt1": { type: "movie", id: "tt1", name: "Heat", addedAt: "2024-01-01T00:00:00.000Z" } };

  const libraryOnly = await favorites(harness, "?filter=library");
  assert.deepEqual(libraryOnly.items.map((item) => item.path), ["Films/Heat.mkv"]);
  assert.equal(libraryOnly.items[0]!.catalogId, "tt1");
  const catalog = await favorites(harness, "?filter=catalog");
  assert.deepEqual(catalog.items.map((item) => item.path), ["Films/Heat.mkv"]);
});

test("two copies of one title fold onto the shortest path, the same copy every time", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  harness.records["lib_00000001/Films/Copies/Heat (2).mkv"] = { type: "movie", id: "tt1", name: "Heat" };
  harness.records["lib_00000001/Heat.mkv"] = { type: "movie", id: "tt1", name: "Heat" };
  harness.data(ALICE).watchlist = { "movie:tt1": { type: "movie", id: "tt1", name: "Heat", addedAt: "2024-01-01T00:00:00.000Z" } };

  const first = await favorites(harness, "");
  assert.deepEqual(first.items.map((item) => item.path), ["Heat.mkv"]);
  const second = await favorites(harness, "");
  assert.deepEqual(second.items.map((item) => item.path), ["Heat.mkv"], "the same copy answers again");
});

test("a catalogue star does not fold onto a library copy of another kind", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  harness.records["lib_00000001/Films/Heat.mkv"] = { type: "movie", id: "tt1", name: "Heat" };
  harness.data(ALICE).watchlist = { "series:tt1": { type: "series", id: "tt1", name: "Heat", addedAt: "2024-01-01T00:00:00.000Z" } };

  const body = await favorites(harness, "");
  assert.deepEqual(body.items.map((item) => item.kind), ["catalog"]);
  assert.equal(body.items[0]!.type, "series");
});

test("a title row written from a library file follows that library's two switches", async (t) => {
  const films = library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] });
  const harness = await mount({ libraries: [films] });
  t.after(harness.close);
  // The row is a catalogue one -- it carries no `file:` key -- but the file it was played from
  // decided which library it belongs to, and the path travels relative over the wire.
  harness.data(ALICE).progress = {
    "movie:tt9": { position: 120, duration: 2400, title: "Zkušební film", path: "lib_00000001/Films/Heat.mkv", updatedAt: "2024-01-02T00:00:00.000Z" },
  };

  assert.deepEqual((await resumePageOf(harness)).items.map((item) => item.key), ["movie:tt9"], "the section keeps a row whose library is shown");

  films.showInContinueWatching = false;
  assert.deepEqual((await resumePageOf(harness)).items, [], "the section honours the library's own switch");

  films.showInContinueWatching = true;
  films.showOnHome = false;
  assert.deepEqual((await resumePageOf(harness)).items.map((item) => item.key), ["movie:tt9"], "the section reads only `showInContinueWatching`");
  const rows = await allRows(harness, ALICE);
  assert.deepEqual(rows.resume!.items, [], "Home drops the row with the library");
});

test("a child's Home is its own three rows, whatever addons and layout the account has", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.addons.push(cinemeta());
  harness.children.add(ALICE);
  const movie = homeCatalogRowId("cinemeta", "movie", "top");
  harness.data(ALICE).prefs.homeLayout = { order: ["episodes", "tonight"], hidden: ["resume"], feeds: [homeFeedSelectionKey("cinemeta", "movie", "top")] };

  const body = await (await api(harness.base, "/api/home", ALICE)).json() as { order: Array<{ id: string }>; rows: Record<string, unknown> };
  assert.deepEqual(body.order.map((entry) => entry.id), ["resume", "favorites", "recent"]);
  assert.deepEqual(Object.keys(body.rows).sort(), ["favorites", "recent", "resume"]);
  assert.equal(movie in body.rows, false);
  assert.equal(harness.catalogCalls.length, 0, "no addon is asked for a child's Home");

  const named = await (await api(harness.base, `/api/home?rows=${encodeURIComponent(movie)}`, ALICE)).json() as { rows: Record<string, unknown> };
  assert.deepEqual(named.rows, {}, "a feed row named directly is not built either");

  const layout = await (await api(harness.base, "/api/home/layout", ALICE)).json() as { rows: Array<{ id: string; added: boolean }> };
  assert.deepEqual(layout.rows.map((row) => row.id), ["resume", "favorites", "recent"], "nothing is offered to add");

  harness.children.delete(ALICE);
  const grown = await (await api(harness.base, "/api/home", ALICE)).json() as { order: Array<{ id: string }> };
  assert.equal(grown.order.some((entry) => entry.id === movie), true, "the same account gets its feeds back once it is no child");
});

test("a child without catalogue browsing does not list the catalogue rows it kept from before", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  harness.data(ALICE).progress = { "movie:tt1": { position: 60, duration: 600, title: "Heat", updatedAt: "2024-01-02T00:00:00.000Z" } };
  harness.data(ALICE).watchlist = { "movie:tt9": { type: "movie", id: "tt9", name: "Starred", addedAt: "2024-01-01T00:00:00.000Z" } };
  harness.children.add(ALICE);

  const closed = await allRows(harness, ALICE);
  assert.deepEqual(closed.resume!.items, [], "the catalogue position is left out");
  assert.deepEqual(closed.favorites!.items, [], "and so is the catalogue star");
  const section = await (await api(harness.base, "/api/favorites", ALICE)).json() as { items: unknown[] };
  assert.deepEqual(section.items, []);
  const resume = await (await api(harness.base, "/api/resume", ALICE)).json() as { items: unknown[] };
  assert.deepEqual(resume.items, []);

  harness.catalogueChildren.add(ALICE);
  const open = await allRows(harness, ALICE);
  assert.equal(open.resume!.items.length, 1, "with catalogue browsing both come back");
  assert.equal(open.favorites!.items.length, 1);
  assert.deepEqual(Object.keys(harness.data(ALICE).watchlist ?? {}), ["movie:tt9"], "nothing was deleted");
});

test("a child's media-server star is not hidden behind a catalogue star the child cannot see", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.data(ALICE).watchlist = { "movie:tt9": { type: "movie", id: "tt9", name: "Starred", addedAt: "2024-01-01T00:00:00.000Z" } };
  harness.remoteCards = [remoteCard("m1", { identity: { type: "movie", id: "tt9" } })];

  const adult = await (await api(harness.base, "/api/favorites", ALICE)).json() as { items: Array<{ kind: string }> };
  assert.deepEqual(adult.items.map((item) => item.kind), ["catalog"], "an adult sees the title once, as its catalogue star");

  harness.children.add(ALICE);
  const child = await (await api(harness.base, "/api/favorites", ALICE)).json() as { items: Array<{ kind: string }> };
  assert.deepEqual(child.items.map((item) => item.kind), ["remote"], "the child sees the media server's star of it");
  const remoteOnly = await (await api(harness.base, "/api/favorites?filter=remote", ALICE)).json() as { items: Array<{ kind: string }> };
  assert.deepEqual(remoteOnly.items.map((item) => item.kind), ["remote"]);
  const rows = await allRows(harness, ALICE);
  assert.equal(rows.favorites!.items.length, 1, "Home's favourites row shows it too");
});

test("a catalogue position whose stored path belongs to another source stays hidden from a child", async (t) => {
  const harness = await mount({ libraries: [library({ id: "lib_00000001", root: "/media", visibleTo: [ALICE] })] });
  t.after(harness.close);
  harness.data(ALICE).progress = {
    "movie:tt1": {
      position: 60, duration: 600, title: "Heat", path: "lib_00000001/Films/Heat.mkv",
      // Played from another source after the file: the path no longer names what plays.
      stableKey: SOURCE_KEY,
      updatedAt: "2024-01-02T00:00:00.000Z",
    },
  };
  harness.children.add(ALICE);
  const page = await resumePageOf(harness);
  assert.deepEqual(page.items, [], "the row is a catalogue row and the child reaches no addon");
  const rows = await allRows(harness, ALICE);
  assert.deepEqual(rows.resume!.items, []);
});

test("X-Artwork: proxied rewrites a home catalogue poster while secure mode is off", async (t) => {
  const harness = await mount();
  configureSecureMode(() => false);
  t.after(async () => {
    configureSecureMode(() => true);
    await harness.close();
  });
  harness.addons.push({ key: "cinemeta", manifestUrl: "https://cinemeta/manifest.json", role: "catalog", enabled: true,
    globalSearch: true, showOnHome: true, addedAt: "", allowedUsers: [ALICE],
    manifest: { id: "com.linvo.cinemeta", name: "Cinemeta", version: "1", catalogs: [{ type: "movie", id: "top" }] } } as AddonRecord);
  const movie = homeCatalogRowId("cinemeta", "movie", "top");
  const pathname = `/api/home?rows=${movie}&shuffle=0`;
  const ask = (artwork?: string) => fetch(`${harness.base}${pathname}`, {
    headers: { "x-user": ALICE, ...(artwork ? { "x-artwork": artwork } : {}) },
  });
  // Home stamps generatedAt, so two answers a moment apart are not the same bytes.
  const stableOf = (text: string) => {
    const body = JSON.parse(text) as { generatedAt?: string };
    delete body.generatedAt;
    return JSON.stringify(body);
  };
  const first = await (await ask()).text();
  const firstStable = stableOf(first);
  assert.equal(first.includes("https://img/film.jpg"), true);
  assert.equal(first.includes("/api/image/"), false);
  assert.equal(stableOf(await (await ask()).text()), firstStable);
  const body = await (await ask("proxied")).json() as { rows: Record<string, { items: Array<{ poster?: string }> }> };
  const poster = body.rows[movie]!.items[0]?.poster ?? "";
  assert.match(poster, /^\/api\/image\//);
  assert.equal(images.source(poster.slice("/api/image/".length)), "https://img/film.jpg");
  const ignored = await (await ask("Proxied")).text();
  assert.equal(stableOf(ignored), firstStable);
  assert.equal(ignored.includes("/api/image/"), false);
  const again = await (await ask()).text();
  assert.equal(stableOf(again), firstStable);
  assert.equal(again.includes("https://img/film.jpg"), true);
  assert.equal(again.includes("/api/image/"), false);
});
