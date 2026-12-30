import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import express from "express";
import { AppError, messageKeyOf } from "../errors.js";
import type { RemoteHomeCard } from "../home.js";
import { parseLibraryPath, type LibraryRecord } from "../libraries.js";
import type { LibraryMetaRecord, TitleUnit } from "../library-match.js";
import type { LibraryMetaStore } from "../library-meta-store.js";
import { ResourceError } from "../media-resources.js";
import { Store, type State, type UserPrefs } from "../store.js";
import { emptyUserData, type UserData, type UserRecord } from "../users.js";
import type { MetaItem, AddonRecord } from "../types.js";
import { watchedItemKey, watchedItemsOf, type EpisodeWatchState } from "../watch-history.js";
import type { ScrobbleReport } from "../trackers/scrobble.js";
import type { OutboxEntry, TrackerProvider } from "../trackers/types.js";
import type { StoredTitleStatus } from "../title-status.js";
import { registerPersonalRoutes, type PersonalDeps } from "./personal.js";

type WatchlistEntry = { type: string; id: string; name: string; poster?: string; addedAt: string };
type StoredProgress = { position: number; duration: number; title: string; path?: string; poster?: string; addonKey?: string; series?: { id: string; name: string; season: number; episode: number }; remote?: { libraryId: string; itemId: string; mediaSourceId: string }; stableKey?: string; updatedAt: string };
type WatchedMarker = { name: string; poster?: string; addonKey?: string; season: number; episode: number; updatedAt: string; ended?: true };

const ALICE = "usr_00000001";
const BOB = "usr_00000002";

/** The instance says tracking is on in every test; only a person's own flag may switch it off. */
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
  /** Whose preferences each `prefsOf` call asked for. */
  prefsAsked: string[];
  favoriteCalls: Array<{ relative: string; wanted: boolean; userId: string | undefined }>;
  /** The library bindings the progress routes resolve a file's title through. */
  records: Record<string, LibraryMetaRecord>;
  /** The title units the library walk found. */
  units: TitleUnit[];
  /** The media-server connections and libraries a written position may name. */
  mediaConnections: Array<Record<string, unknown>>;
  remoteLibraries: Array<Record<string, unknown>>;
  /** Keys `describeLibraryPath` must throw on, the way a library that is gone does. */
  broken: Set<string>;
  describeCalls: Map<string, number>;
  /** The media-server stars the card projection hands out, and every page it was asked for. */
  remoteCards: RemoteHomeCard[];
  remoteCalls: Array<{ filter: string; skip: number; limit: number }>;
  /** Every media-server star the account cleared, and every title whose position was forgotten. */
  clearedTitles: string[];
  forgottenTitles: string[][];
  notedMarks: unknown[];
  /** Offline media-server positions handed to the account-state writer. */
  offlineRemote: Array<Record<string, unknown>>;
  /** How many writes reached `updateData`, so a single-operation forget can be counted. */
  updates: number;
  /** How many update helpers actually changed the account. */
  mutations: number;
  beforeUpdateUnlessUnchanged?: (data: UserData) => void;
  /** How many playback reports reached the deferred helper. */
  deferredUpdates: number;
  watchHistoryEnabled: boolean;
  linkedProviders: TrackerProvider[];
  trackerKicks: string[];
  scrobbles: Array<{ userId: string; report: ScrobbleReport }>;
  data(user: string): UserData;
  close(): Promise<void>;
}

/** The header stands in for the session: the two users are the two callers the routes
 *  have to keep apart, and `dataOf`/`updateData` refuse a request that names neither. */
const addons: AddonRecord[] = [];
let metaLookups: Array<{ type: string; id: string; viewer: string | undefined }> = [];
let metaAnswer: MetaItem | null = null;
let duringMetaLookup: (() => void) | undefined;

const mount = async (libraries: LibraryRecord[] = [], backing?: Store): Promise<Harness> => {
  const users = new Map<string, UserData>([[ALICE, emptyUserData()], [BOB, emptyUserData()]]);
  const prefsAsked: string[] = [];
  const favoriteCalls: Harness["favoriteCalls"] = [];
  const records: Record<string, LibraryMetaRecord> = {};
  const units: TitleUnit[] = [];
  const broken = new Set<string>();
  const describeCalls = new Map<string, number>();
  const mediaConnections: Array<Record<string, unknown>> = [];
  const remoteLibraries: Array<Record<string, unknown>> = [];
  const remoteCards: RemoteHomeCard[] = [];
  const remoteCalls: Harness["remoteCalls"] = [];
  const clearedTitles: string[] = [];
  const forgottenTitles: string[][] = [];
  const notedMarks: unknown[] = [];
  const offlineRemote: Harness["offlineRemote"] = [];
  let updates = 0;
  let mutations = 0;
  let beforeUpdateUnlessUnchanged: Harness["beforeUpdateUnlessUnchanged"];
  let deferredUpdates = 0;
  let watchHistoryEnabled = true;
  const linkedProviders: TrackerProvider[] = [];
  const trackerKicks: string[] = [];
  const scrobbles: Harness["scrobbles"] = [];
  const userOf = (req?: express.Request) => {
    const id = req?.header("x-user");
    return id && users.has(id) ? id : undefined;
  };
  const dataOfUser = (id: string) => backing ? backing.userData(id) : users.get(id)!;
  const mutateBacking = (id: string, mutate: (data: UserData) => void) => (state: State) => {
    const data = state.userData?.[id] ?? emptyUserData();
    mutate(data);
    state.userData = { ...(state.userData ?? {}), [id]: data };
  };
  const deps: PersonalDeps = {
    store: backing ?? ({
      libraries: () => libraries, addons: () => addons, settings: () => ({ ...instancePrefs }),
      mediaConnections: () => mediaConnections, remoteLibraries: () => remoteLibraries,
    } as unknown as Store),
    nestedHidden: () => false,
    needsSetup: () => false,
    currentSession: () => undefined,
    currentUser: (req) => {
      const id = userOf(req);
      return id ? { id, username: id, role: "user" } as unknown as UserRecord : undefined;
    },
    currentDevice: () => undefined,
    isSecure: () => false,
    stopOwnedPlayback: async () => undefined,
    stopUserSessions: async () => undefined,
    requireAccess: () => undefined,
    stopContentAccess: async () => undefined,
    attachBrowseMeta: async (item) => ({ item, backfill: false }),
    cachedMeta: async (type, id, language, viewer) => { metaLookups.push({ type, id, viewer: viewer?.id }); duringMetaLookup?.(); return metaAnswer; },
    dataOf: (req) => {
      const id = userOf(req);
      if (!id) throw new ResourceError(401, "AUTH_REQUIRED");
      return dataOfUser(id);
    },
    describeLibraryPath: async (key) => {
      describeCalls.set(key, (describeCalls.get(key) ?? 0) + 1);
      if (broken.has(key)) throw new Error("the library is gone");
      const relative = parseLibraryPath(key)?.relative ?? key;
      const label = relative.slice(relative.lastIndexOf("/") + 1);
      const numbered = /S(\d+)E(\d+)/i.exec(label);
      return {
        kind: "file", path: relative, label,
        season: numbered ? Number(numbered[1]) : null, episode: numbered ? Number(numbered[2]) : null,
        size: 0, modified: "2024-01-01T00:00:00.000Z",
      };
    },
    libraryKey: (value) => value,
    libraryOfKey: (key) => {
      const parsed = parseLibraryPath(key)!;
      return { library: libraries.find((item) => item.id === parsed.libraryId)!, relative: parsed.relative };
    },
    libraryUnits: async () => units,
    locateFileArtwork: async () => undefined,
    locateFolderArtworkPair: async () => ({ poster: undefined, wide: undefined }),
    markersOf: (data) => data.watchedSeries as Record<string, WatchedMarker>,
    metaStore: { qualifiedMeta: () => records } as unknown as LibraryMetaStore,
    posterOf: (value) => (value ? String(value) : undefined),
    prefsOf: (req) => {
      const id = userOf(req);
      prefsAsked.push(id ?? "anonymous");
      return { ...instancePrefs, ...(id ? dataOfUser(id).prefs : {}) } as UserPrefs;
    },
    progressOf: (data) => data.progress as Record<string, StoredProgress>,
    scheduleFileArtwork: () => undefined,
    scheduleFolderArtwork: () => undefined,
    setLibraryFavorite: async (relative, wanted, userId) => { favoriteCalls.push({ relative, wanted, userId }); },
    titleArtworkUrls: async () => ({}),
    thumbUrl: async () => undefined,
    updateData: async (req, mutate) => {
      const id = userOf(req);
      if (!id) throw new ResourceError(401, "AUTH_REQUIRED");
      updates += 1;
      mutations += 1;
      if (backing) await backing.update(mutateBacking(id, mutate));
      else mutate(users.get(id)!);
    },
    updateDataUnlessUnchanged: async (req, mutate, unchanged) => {
      const id = userOf(req);
      if (!id) throw new ResourceError(401, "AUTH_REQUIRED");
      updates += 1;
      if (backing) {
        await backing.update((state) => {
          beforeUpdateUnlessUnchanged?.(state.userData?.[id] ?? emptyUserData());
          const preview = structuredClone(state.userData?.[id] ?? emptyUserData());
          mutate(preview);
          if (unchanged(state.userData?.[id] ?? emptyUserData(), preview)) return false;
          mutations += 1;
          mutateBacking(id, mutate)(state);
        });
        return;
      }
      beforeUpdateUnlessUnchanged?.(users.get(id)!);
      const preview = structuredClone(users.get(id)!);
      mutate(preview);
      if (!unchanged(users.get(id)!, preview)) {
        mutations += 1;
        mutate(users.get(id)!);
      }
    },
    updateDataLater: async (req, mutate) => {
      const id = userOf(req);
      if (!id) throw new ResourceError(401, "AUTH_REQUIRED");
      deferredUpdates += 1;
      if (backing) await backing.updateLater(mutateBacking(id, mutate));
      else mutate(users.get(id)!);
    },
    watchlistOf: (data) => data.watchlist as Record<string, WatchlistEntry>,
    titleStatusOf: (data) => (data.titleStatus ?? {}) as Record<string, StoredTitleStatus>,
    remotePersonal: {
      clearTitleFavorites: (_data: unknown, typeId: string) => { clearedTitles.push(typeId); },
      noteRating: () => undefined,
      noteWatched: (_data: unknown, type: string, ids: string[], episodes: Array<{ season: number; episode: number }>, watched: boolean, userId?: string) => {
        notedMarks.push({ type, ids, episodes: episodes.map((one) => `${one.season}:${one.episode}`), watched, userId });
      },
      ratedIds: (_data: unknown, _type: unknown, ids: string[]) => ids,
      forgetTitlePositions: async (_userId: string | undefined, keys: ReadonlySet<string>) => { forgottenTitles.push([...keys]); },
      applyOfflineProgress: async (_authority: unknown, events: Array<Record<string, unknown>>) => {
        offlineRemote.push(...events);
        return events.map((event) => ({ id: event.id, outcome: "applied" }));
      },
      cards: async (_authority: unknown, options: { filter: string; skip?: number; limit?: number }) => {
        remoteCalls.push({ filter: options.filter, skip: options.skip ?? 0, limit: options.limit ?? 60 });
        const skip = options.skip ?? 0;
        const limit = options.limit ?? 60;
        return { items: remoteCards.slice(skip, skip + limit), total: remoteCards.length };
      },
      assertCardsCurrent: () => undefined,
    } as unknown as PersonalDeps["remotePersonal"],
    authorityOf: () => ({ actor: { id: ALICE, secret: "unused" }, assertCurrent: () => undefined }),
    wirePath: (key) => key,
    watchHistoryEnabled: () => watchHistoryEnabled,
    linkedTrackers: (userId) => userId === ALICE ? [...linkedProviders] : [],
    trackerQueued: (userId) => { trackerKicks.push(userId); },
    trackerScrobble: (userId, report) => { scrobbles.push({ userId, report }); },
    titleIdentity: (_type, id) => {
      if (id === "tmdb:603") return { canonical: "tt0133093", aliases: [id] };
      if (id === "tt0133093") return { canonical: id, aliases: ["tmdb:603"] };
      return { canonical: id, aliases: [] };
    },
  };
  const app = express();
  app.use(express.json());
  registerPersonalRoutes(app, deps);
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : 400;
    res.status(status).json({
      error: error instanceof Error ? error.message : String(error),
      code: error instanceof ResourceError ? error.code : undefined,
      messageKey: messageKeyOf(error),
      vars: error instanceof AppError ? error.vars : undefined,
    });
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    prefsAsked,
    favoriteCalls,
    records,
    units,
    broken,
    describeCalls,
    mediaConnections,
    remoteLibraries,
    remoteCards,
    remoteCalls,
    clearedTitles,
    forgottenTitles,
    notedMarks,
    offlineRemote,
    get updates() { return updates; },
    get mutations() { return mutations; },
    get beforeUpdateUnlessUnchanged() { return beforeUpdateUnlessUnchanged; },
    set beforeUpdateUnlessUnchanged(value) { beforeUpdateUnlessUnchanged = value; },
    get deferredUpdates() { return deferredUpdates; },
    get watchHistoryEnabled() { return watchHistoryEnabled; },
    set watchHistoryEnabled(value: boolean) { watchHistoryEnabled = value; },
    linkedProviders,
    trackerKicks,
    scrobbles,
    data: (user) => dataOfUser(user),
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
};

const api = (base: string, pathname: string, init: { method?: string; body?: unknown; user?: string } = {}) =>
  fetch(`${base}${pathname}`, {
    method: init.method ?? "GET",
    headers: {
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      ...(init.user ? { "x-user": init.user } : {}),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });

const useWatchMeta = (): (() => void) => {
  const previous = metaAnswer;
  metaAnswer = {
    id: "tt1",
    type: "series",
    name: "Show",
    poster: "show.jpg",
    videos: [
      { season: 1, episode: 1 },
      { season: 1, episode: 2 },
      { season: 1, episode: 3 },
      { season: 2, episode: 1 },
      { season: 2, episode: 2 },
      { season: 2, episode: 3 },
      { season: 0, episode: 1 },
    ],
  } as MetaItem;
  return () => { metaAnswer = previous; };
};

test("GET /api/watchlist answers each caller with their own rows", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.data(ALICE).watchlist = { "movie:tt1": { type: "movie", id: "tt1", name: "Alice's film", addedAt: "2024-01-01T00:00:00.000Z" } };
  harness.data(BOB).watchlist = { "series:tt2": { type: "series", id: "tt2", name: "Bob's show", addedAt: "2024-02-02T00:00:00.000Z" } };

  const alice = await api(harness.base, "/api/watchlist", { user: ALICE });
  assert.equal(alice.status, 200);
  const aliceRows = await alice.json() as Array<{ key: string; name: string }>;
  const bobRows = await (await api(harness.base, "/api/watchlist", { user: BOB })).json() as Array<{ key: string; name: string }>;

  assert.deepEqual(aliceRows.map((row) => [row.key, row.name]), [["movie:tt1", "Alice's film"]]);
  assert.deepEqual(bobRows.map((row) => [row.key, row.name]), [["series:tt2", "Bob's show"]]);
});

test("watchlist entries bound their type, id and name while preserving poster handling", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  for (const body of [
    { type: "m".repeat(41), id: "tt1", favorite: true },
    { type: "movie", id: `tt${"1".repeat(299)}`, favorite: true },
  ]) {
    const refused = await api(harness.base, "/api/watchlist", { method: "POST", user: ALICE, body });
    assert.equal(refused.status, 400);
    assert.equal((await refused.json() as { messageKey?: string }).messageKey, "err.invalidRequest");
  }

  const accepted = await api(harness.base, "/api/watchlist", {
    method: "POST",
    user: ALICE,
    body: { type: "m".repeat(40), id: "x".repeat(300), name: "N".repeat(301), favorite: true, poster: "poster.jpg" },
  });
  assert.equal(accepted.status, 200);
  const stored = Object.values(harness.data(ALICE).watchlist)[0] as WatchlistEntry;
  assert.equal(stored.type.length, 40);
  assert.equal(stored.id.length, 300);
  assert.equal(stored.name, "N".repeat(300));
  assert.equal(stored.poster, "poster.jpg");
});

test("watchlists refuse a new entry at the cap but still replace and remove saved entries", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const at = "2026-01-01T00:00:00.000Z";
  harness.data(ALICE).watchlist = Object.fromEntries(Array.from({ length: 5_000 }, (_, index) => {
    const id = `tt${index}`;
    return [`movie:${id}`, { type: "movie", id, name: `Film ${index}`, addedAt: at }];
  }));

  const refused = await api(harness.base, "/api/watchlist", {
    method: "POST", user: ALICE, body: { type: "movie", id: "new", favorite: true },
  });
  assert.equal(refused.status, 400);
  assert.deepEqual(
    await refused.json() as { messageKey?: string; vars?: unknown },
    { error: "An account can hold at most 5000 saved titles.", messageKey: "err.watchlistLimit", vars: { n: 5_000 } },
  );
  assert.equal(Object.keys(harness.data(ALICE).watchlist).length, 5_000);

  (harness.data(ALICE).watchlist as Record<string, WatchlistEntry>)["movie:extra"] =
    { type: "movie", id: "extra", name: "Extra", addedAt: at };
  const replaced = await api(harness.base, "/api/watchlist", {
    method: "POST", user: ALICE, body: { type: "movie", id: "tt0", name: "Replacement", favorite: true },
  });
  assert.equal(replaced.status, 200);
  assert.equal((harness.data(ALICE).watchlist as Record<string, WatchlistEntry>)["movie:tt0"]!.name, "Replacement");
  const removed = await api(harness.base, "/api/watchlist", {
    method: "POST", user: ALICE, body: { type: "movie", id: "extra", favorite: false },
  });
  assert.equal(removed.status, 200);
  assert.equal("movie:extra" in harness.data(ALICE).watchlist, false);
});

test("POST /api/progress writes the position through the deferred helper", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const response = await api(harness.base, "/api/progress", {
    method: "POST", user: ALICE,
    body: { key: "movie:tt1", position: 120, duration: 3600, title: "Heat", path: "Films/Heat.mkv", poster: "heat.jpg" },
  });

  assert.equal(response.status, 204);
  assert.deepEqual(Object.keys(harness.data(ALICE).progress), ["movie:tt1"]);
  const stored = harness.data(ALICE).progress["movie:tt1"] as StoredProgress;
  assert.equal(stored.position, 120);
  assert.equal(stored.duration, 3600);
  assert.equal(stored.title, "Heat");
  assert.equal(stored.path, "Films/Heat.mkv");
  assert.equal(stored.poster, "heat.jpg");
  assert.equal(typeof stored.updatedAt, "string");
  assert.deepEqual(harness.data(BOB).progress, {}, "the position is the caller's own");
});

test("finishing a catalogue movie writes a durable watched title", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const response = await api(harness.base, "/api/progress", {
    method: "POST", user: ALICE,
    body: { key: "movie:tt9", position: 95, duration: 100, title: "Heat" },
  });

  assert.equal(response.status, 204);
  assert.deepEqual(harness.data(ALICE).progress, {});
  const watched = harness.data(ALICE).watchedTitles["movie:tt9"] as { finishedAt: string };
  assert.equal(typeof watched.finishedAt, "string");
  const row = watchedItemsOf(harness.data(ALICE))[watchedItemKey("movie", "tt9", 0, 0)];
  assert.equal(row?.played, 1);
  assert.equal(row?.plays, 1);
  assert.equal(row?.origin, "play");
  assert.equal(typeof row?.lastPlayed, "string");
});

test("fifty finished reports of one playback count one play", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.linkedProviders.push("trakt");
  const report = { key: "movie:tt9", position: 95, duration: 100, title: "Heat" };

  for (let index = 0; index < 50; index += 1) {
    assert.equal((await api(harness.base, "/api/progress", { method: "POST", user: ALICE, body: report })).status, 204);
  }

  const watched = watchedItemsOf(harness.data(ALICE))[watchedItemKey("movie", "tt9", 0, 0)];
  assert.equal(watched?.plays, 1);
  assert.equal(Object.keys(harness.data(ALICE).trackerOutbox ?? {}).length, 1);
  assert.deepEqual(harness.trackerKicks, [ALICE]);
});

test("a linked finished play queues its play time while an unlinked play queues nothing", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.linkedProviders.push("trakt");
  const before = Date.now();
  await api(harness.base, "/api/progress", {
    method: "POST",
    user: ALICE,
    body: { key: "movie:tt9", position: 95, duration: 100, title: "Heat" },
  });
  const entry = Object.values(harness.data(ALICE).trackerOutbox ?? {})[0] as OutboxEntry;
  assert.equal(entry.provider, "trakt");
  assert.deepEqual(entry.ids, { imdb: "tt9" });
  assert.equal(entry.kind, "movie");
  assert.notEqual(entry.watchedAt, "released");
  assert.ok(Date.parse(entry.watchedAt) >= before);
  assert.deepEqual(harness.trackerKicks, [ALICE]);

  await api(harness.base, "/api/progress", {
    method: "POST",
    user: BOB,
    body: { key: "movie:tt10", position: 95, duration: 100, title: "Collateral" },
  });
  assert.deepEqual(harness.data(BOB).trackerOutbox ?? {}, {});
});

test("a media-server writer still records the watched row but does not queue it", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.linkedProviders.push("trakt");
  await api(harness.base, "/api/progress", {
    method: "POST",
    user: ALICE,
    body: {
      key: "movie:tt9",
      position: 95,
      duration: 100,
      title: "Heat",
      remote: { libraryId: "rlib_a", itemId: "1", mediaSourceId: "ms1" },
    },
  });
  assert.ok(watchedItemsOf(harness.data(ALICE))[watchedItemKey("movie", "tt9", 0, 0)]);
  assert.deepEqual(harness.data(ALICE).trackerOutbox ?? {}, {});
});

test("POST /api/progress reports the same tracker target that a finished play queues", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.linkedProviders.push("trakt");

  assert.equal((await api(harness.base, "/api/progress", {
    method: "POST", user: ALICE,
    body: {
      key: "movie:tmdb:603",
      position: 95,
      duration: 100,
      title: "The Matrix",
      final: true,
    },
  })).status, 204);

  assert.equal(harness.scrobbles.length, 1);
  const { userId, report } = harness.scrobbles[0]!;
  assert.equal(userId, ALICE);
  assert.deepEqual(report, {
    key: "movie:tmdb:603",
    kind: "movie",
    titleId: "tt0133093",
    aliases: ["tmdb:603"],
    season: 0,
    episode: 0,
    title: "The Matrix",
    position: 95,
    duration: 100,
    final: true,
    finished: true,
  });

  const queued = Object.values(harness.data(ALICE).trackerOutbox ?? {}) as OutboxEntry[];
  assert.equal(queued.length, 1);
  assert.equal(queued[0]!.kind, report.kind);
  assert.equal(queued[0]!.ids.imdb, report.titleId);
  assert.equal(queued[0]!.ids.tmdb, 603);
  assert.equal(queued[0]!.season, report.season);
  assert.equal(queued[0]!.episode, report.episode);
});

test("POST /api/progress reports a scrobble before answering 204 for an unchanged position", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.linkedProviders.push("trakt");
  const body = { key: "movie:tt1", position: 120, duration: 3_600, title: "Heat" };

  assert.equal((await api(harness.base, "/api/progress", { method: "POST", user: ALICE, body })).status, 204);
  assert.equal((await api(harness.base, "/api/progress", { method: "POST", user: ALICE, body })).status, 204);

  assert.equal(harness.deferredUpdates, 1);
  assert.equal(harness.scrobbles.length, 2);
  assert.deepEqual(harness.scrobbles.map(({ report }) => [report.key, report.position]), [
    ["movie:tt1", 120],
    ["movie:tt1", 120],
  ]);
});

test("POST /api/progress skips scrobbling for shuffle, remote writers, disabled history and trackers", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.linkedProviders.push("trakt");
  const body = { key: "movie:tt1", position: 120, duration: 3_600, title: "Heat" };

  await api(harness.base, "/api/progress", {
    method: "POST", user: ALICE, body: { ...body, shuffle: true },
  });
  await api(harness.base, "/api/progress", {
    method: "POST", user: ALICE,
    body: {
      ...body,
      remote: { libraryId: "rlib_a", itemId: "1", mediaSourceId: "ms1" },
    },
  });
  harness.watchHistoryEnabled = false;
  await api(harness.base, "/api/progress", { method: "POST", user: ALICE, body });
  harness.watchHistoryEnabled = true;
  await api(harness.base, "/api/progress", { method: "POST", user: BOB, body });
  harness.data(ALICE).prefs = { trackProgress: false };
  await api(harness.base, "/api/progress", { method: "POST", user: ALICE, body });

  assert.deepEqual(harness.scrobbles, []);
});

test("a finished non-final report writes the watched transition immediately", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const response = await api(harness.base, "/api/progress", {
    method: "POST",
    user: ALICE,
    body: { key: "movie:tt9", position: 95, duration: 100, title: "Heat" },
  });

  assert.equal(response.status, 204);
  assert.equal(harness.updates, 1);
  assert.equal(harness.deferredUpdates, 0);
});

test("finished catalogue identities are stored under their canonical ids", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.linkedProviders.push("trakt");

  await api(harness.base, "/api/progress", {
    method: "POST",
    user: ALICE,
    body: { key: "movie:tmdb:603", position: 95, duration: 100, title: "The Matrix" },
  });
  await api(harness.base, "/api/progress", {
    method: "POST",
    user: ALICE,
    body: {
      key: "series:tt1:2:3",
      position: 95,
      duration: 100,
      title: "Show · Three",
      series: { id: "tt1", name: "Show", season: 2, episode: 3 },
    },
  });

  assert.ok(watchedItemsOf(harness.data(ALICE))[watchedItemKey("movie", "tt0133093", 0, 0)]);
  assert.ok(watchedItemsOf(harness.data(ALICE))[watchedItemKey("episode", "tt1", 2, 3)]);
  const queued = Object.values(harness.data(ALICE).trackerOutbox ?? {}) as OutboxEntry[];
  assert.deepEqual(queued.find((entry) => entry.kind === "movie")?.ids, { imdb: "tt0133093", tmdb: 603 });
});

test("a finished unbound library episode is stored under its local series id", async (t) => {
  const harness = await mount([filmLibrary]);
  t.after(harness.close);
  const folder = "lib_00000001/Shows/Local";
  const file = `${folder}/Season 01/Local - S01E03.mp4`;
  harness.units.push({ key: folder, kind: "series", relative: "Shows/Local", sampleFiles: [file] });

  await api(harness.base, "/api/progress", {
    method: "POST",
    user: ALICE,
    body: { key: `file:${file}`, path: file, title: "Local", position: 95, duration: 100 },
  });

  assert.ok(watchedItemsOf(harness.data(ALICE))[watchedItemKey("episode", `local:${folder}`, 1, 3)]);
});

test("shuffle and tracking off record no watched state", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  await api(harness.base, "/api/progress", {
    method: "POST",
    user: ALICE,
    body: { key: "movie:tt9", position: 95, duration: 100, title: "Heat", shuffle: true },
  });
  harness.data(BOB).prefs = { trackProgress: false };
  await api(harness.base, "/api/progress", {
    method: "POST",
    user: BOB,
    body: { key: "movie:tt9", position: 95, duration: 100, title: "Heat" },
  });

  assert.deepEqual(watchedItemsOf(harness.data(ALICE)), {});
  assert.deepEqual(watchedItemsOf(harness.data(BOB)), {});
});

test("JSON-only watch history records nothing and the read route says it is disabled", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.watchHistoryEnabled = false;

  await api(harness.base, "/api/progress", {
    method: "POST",
    user: ALICE,
    body: { key: "movie:tt9", position: 95, duration: 100, title: "Heat" },
  });
  const read = await api(harness.base, "/api/watched/title/movie/tt9", { user: ALICE });

  assert.deepEqual(watchedItemsOf(harness.data(ALICE)), {});
  assert.equal(read.status, 200);
  assert.equal(read.headers.get("cache-control"), "no-store");
  assert.deepEqual(await read.json(), { enabled: false });
});

test("DELETE /api/progress clears watched rows and floors", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.data(ALICE).watched = {
    [watchedItemKey("movie", "tt9", 0, 0)]: {
      played: 1,
      plays: 1,
      origin: "manual",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  };
  harness.data(ALICE).watchedFloors = {
    tt1: { season: 2, episode: 4, at: "2026-01-01T00:00:00.000Z" },
  };

  assert.equal((await api(harness.base, "/api/progress", { method: "DELETE", user: ALICE })).status, 204);
  assert.deepEqual(harness.data(ALICE).watched, {});
  assert.deepEqual(harness.data(ALICE).watchedFloors, {});
  assert.ok(Number.isFinite(Date.parse(harness.data(ALICE).watchHistoryClearedAt!)));
});

test("POST /api/progress/offline enforces the batch limits and reports bad events without stopping good ones", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  for (const body of [
    { events: Array.from({ length: 501 }, (_, index) => ({ id: String(index) })) },
    { events: [{ id: "x".repeat(65) }] },
  ]) {
    const refused = await api(harness.base, "/api/progress/offline", { method: "POST", user: ALICE, body });
    assert.equal(refused.status, 400);
    assert.equal((await refused.json() as { messageKey?: string }).messageKey, "err.invalidRequest");
  }

  const recent = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const expired = new Date(Date.now() - 181 * 24 * 60 * 60 * 1000).toISOString();
  const response = await api(harness.base, "/api/progress/offline", {
    method: "POST",
    user: ALICE,
    body: {
      events: [
        { id: "readable", kind: "progress", key: "movie:tt1", at: recent, body: { key: "movie:tt1", position: 120, duration: 600, title: "One" } },
        { id: "missing-at", kind: "progress", key: "movie:tt0", body: { key: "movie:tt0", position: 120, duration: 600 } },
        { id: "unreadable", kind: "progress", key: "movie:tt2", at: "not-a-date", body: { key: "movie:tt2", position: 120, duration: 600 } },
        { id: "expired", kind: "progress", key: "movie:tt3", at: expired, body: { key: "movie:tt3", position: 120, duration: 600 } },
        { id: "unknown", kind: "finished", key: "movie:tt4", at: recent, body: {} },
        { id: "after", kind: "progress", key: "movie:tt5", at: recent, body: { key: "movie:tt5", position: 120, duration: 600, title: "Five" } },
      ],
    },
  });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    results: [
      { id: "readable", outcome: "applied" },
      { id: "missing-at", outcome: "invalid" },
      { id: "unreadable", outcome: "invalid" },
      { id: "expired", outcome: "invalid" },
      { id: "unknown", outcome: "invalid" },
      { id: "after", outcome: "applied" },
    ],
  });
  assert.equal((harness.data(ALICE).progress["movie:tt1"] as StoredProgress).updatedAt, recent);
  assert.equal((harness.data(ALICE).progress["movie:tt5"] as StoredProgress).updatedAt, recent);
});

test("POST /api/progress/offline keeps generic progress and gives a remote position its own event time", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const at = new Date(Date.now() - 60_000).toISOString();
  const remote = `remote:${"a".repeat(64)}`;
  const response = await api(harness.base, "/api/progress/offline", {
    method: "POST",
    user: ALICE,
    body: {
      events: [
        { id: "account", kind: "progress", key: "movie:tt1", at, body: { key: "movie:tt1", position: 90, duration: 600, title: "Heat" } },
        { id: "remote", kind: "remote-progress", key: remote, at,
          body: { key: remote, libraryId: "rlib_a", itemId: "plex-item", position: 75, duration: 600 } },
      ],
    },
  });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { results: [
    { id: "account", outcome: "applied" },
    { id: "remote", outcome: "applied" },
  ] });
  assert.equal((harness.data(ALICE).progress["movie:tt1"] as StoredProgress).position, 90);
  assert.deepEqual(harness.offlineRemote, [{
    id: "remote", libraryId: "rlib_a", itemId: "plex-item", progressKey: remote,
    position: 75, duration: 600, at: new Date(at),
  }]);
});

test("POST /api/progress/offline applies events by time and answers in request order with one write", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const earlier = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const later = new Date(Date.now() - 30 * 60 * 1000).toISOString();

  const response = await api(harness.base, "/api/progress/offline", {
    method: "POST",
    user: ALICE,
    body: {
      events: [
        { id: "later", kind: "progress", key: "movie:tt1", at: later, body: { key: "movie:tt1", position: 240, duration: 600, title: "Heat" } },
        { id: "earlier", kind: "progress", key: "movie:tt1", at: earlier, body: { key: "movie:tt1", position: 120, duration: 600, title: "Heat" } },
      ],
    },
  });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { results: [
    { id: "later", outcome: "applied" },
    { id: "earlier", outcome: "applied" },
  ] });
  const stored = harness.data(ALICE).progress["movie:tt1"] as StoredProgress;
  assert.equal(stored.position, 240);
  assert.equal(stored.updatedAt, later);
  assert.equal(harness.mutations, 1);
});

test("POST /api/progress/offline timestamps finished history and tracker work, without a live scrobble", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.linkedProviders.push("trakt");
  const at = new Date(Date.now() - 90 * 60 * 1000).toISOString();
  const request = {
    method: "POST",
    user: ALICE,
    body: { events: [{
      id: "play",
      kind: "progress",
      key: "movie:tt9",
      at,
      body: { key: "movie:tt9", position: 95, duration: 100, title: "Heat" },
    }] },
  };

  const first = await api(harness.base, "/api/progress/offline", request);
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { results: [{ id: "play", outcome: "applied" }] });
  const watched = watchedItemsOf(harness.data(ALICE))[watchedItemKey("movie", "tt9", 0, 0)];
  assert.equal(watched?.plays, 1);
  assert.equal(watched?.lastPlayed, at);
  assert.equal(watched?.updatedAt, at);
  assert.deepEqual(harness.data(ALICE).watchedTitles["movie:tt9"], { finishedAt: at });
  const queued = Object.values(harness.data(ALICE).trackerOutbox ?? {}) as OutboxEntry[];
  assert.equal(queued.length, 1);
  assert.equal(queued[0]?.watchedAt, at);
  assert.equal(queued[0]?.queuedAt, at);
  assert.deepEqual(harness.scrobbles, []);
  assert.equal(harness.mutations, 1);

  const second = await api(harness.base, "/api/progress/offline", request);
  assert.equal(second.status, 200);
  assert.deepEqual(await second.json(), { results: [{ id: "play", outcome: "older" }] });
  assert.equal(watchedItemsOf(harness.data(ALICE))[watchedItemKey("movie", "tt9", 0, 0)]?.plays, 1);
  assert.equal(Object.keys(harness.data(ALICE).trackerOutbox ?? {}).length, 1);
  assert.equal(harness.mutations, 1, "the replay changed nothing and skipped the save");
});

test("POST /api/progress/offline keeps newer positions and markers but still adds an older finished play", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.linkedProviders.push("trakt");
  const newer = new Date(Date.now() - 30 * 60 * 1000).toISOString();
  const older = new Date(Date.now() - 90 * 60 * 1000).toISOString();
  harness.data(ALICE).progress = {
    "movie:tt9": { position: 500, duration: 600, title: "Heat", updatedAt: newer },
  };
  harness.data(ALICE).watchedSeries = {
    tt1: { name: "Show", season: 1, episode: 3, updatedAt: newer },
  };

  const response = await api(harness.base, "/api/progress/offline", {
    method: "POST",
    user: ALICE,
    body: { events: [
      { id: "film", kind: "progress", key: "movie:tt9", at: older, body: { key: "movie:tt9", position: 95, duration: 100, title: "Heat" } },
      { id: "episode", kind: "progress", key: "series:tt1:1:2", at: older, body: {
        key: "series:tt1:1:2", position: 120, duration: 600, title: "Second",
        series: { id: "tt1", name: "Show", season: 1, episode: 2 },
      } },
    ] },
  });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { results: [
    { id: "film", outcome: "older" },
    { id: "episode", outcome: "older" },
  ] });
  assert.equal((harness.data(ALICE).progress["movie:tt9"] as StoredProgress).position, 500);
  assert.equal(harness.data(ALICE).progress["series:tt1:1:2"], undefined);
  assert.equal((harness.data(ALICE).watchedSeries.tt1 as WatchedMarker).updatedAt, newer);
  assert.equal(watchedItemsOf(harness.data(ALICE))[watchedItemKey("movie", "tt9", 0, 0)]?.lastPlayed, older);
  assert.equal((Object.values(harness.data(ALICE).trackerOutbox ?? {})[0] as OutboxEntry).watchedAt, older);
});

test("POST /api/progress/offline deduplicates a finished play for five minutes", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.linkedProviders.push("trakt");
  const first = new Date(Date.now() - 120 * 60 * 1000);
  const close = new Date(first.getTime() + 4 * 60 * 1000);
  const later = new Date(first.getTime() + 6 * 60 * 1000);

  const response = await api(harness.base, "/api/progress/offline", {
    method: "POST",
    user: ALICE,
    body: { events: [first, close, later].map((when, index) => ({
      id: String(index),
      kind: "progress",
      key: "movie:tt9",
      at: when.toISOString(),
      body: { key: "movie:tt9", position: 95, duration: 100, title: "Heat" },
    })) },
  });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { results: [
    { id: "0", outcome: "applied" },
    { id: "1", outcome: "applied" },
    { id: "2", outcome: "applied" },
  ] });
  assert.equal(watchedItemsOf(harness.data(ALICE))[watchedItemKey("movie", "tt9", 0, 0)]?.plays, 2);
  const queued = Object.values(harness.data(ALICE).trackerOutbox ?? {}) as OutboxEntry[];
  assert.deepEqual(queued.map((entry) => entry.watchedAt), [first.toISOString(), later.toISOString()]);
});

test("POST /api/progress/offline counts plays once when an answer was lost and all of them come again", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.linkedProviders.push("trakt");
  const at = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  const request = { method: "POST", user: ALICE, body: { events: [240, 60].map((minutes) => ({
    id: String(minutes), kind: "progress", key: "movie:tt9", at: at(minutes),
    body: { key: "movie:tt9", position: 95, duration: 100, title: "Heat" },
  })) } };
  await api(harness.base, "/api/progress/offline", request);
  await api(harness.base, "/api/progress/offline", request);
  assert.equal(watchedItemsOf(harness.data(ALICE))[watchedItemKey("movie", "tt9", 0, 0)]?.plays, 2);
  assert.equal(Object.keys(harness.data(ALICE).trackerOutbox ?? {}).length, 2);
});

test("POST /api/progress/offline answers applied but stores no progress while tracking is off", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.linkedProviders.push("trakt");
  harness.data(ALICE).prefs = { trackProgress: false };
  const at = new Date(Date.now() - 60 * 60 * 1000).toISOString();

  const response = await api(harness.base, "/api/progress/offline", {
    method: "POST",
    user: ALICE,
    body: { events: [{
      id: "off", kind: "progress", key: "movie:tt9", at,
      body: { key: "movie:tt9", position: 95, duration: 100, title: "Heat" },
    }] },
  });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { results: [{ id: "off", outcome: "applied" }] });
  assert.deepEqual(harness.data(ALICE).progress, {});
  assert.deepEqual(watchedItemsOf(harness.data(ALICE)), {});
  assert.deepEqual(harness.data(ALICE).trackerOutbox ?? {}, {});
  assert.deepEqual(harness.scrobbles, []);
  assert.equal(harness.mutations, 0);
});

test("POST /api/progress/offline forgets at its event time and replays without another write", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const watchedAt = new Date(Date.now() - 120 * 60 * 1000).toISOString();
  const forgotAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  harness.data(ALICE).progress = {
    "movie:tt9": { position: 90, duration: 600, title: "Heat", updatedAt: watchedAt },
  };
  harness.data(ALICE).watched = {
    [watchedItemKey("movie", "tt9", 0, 0)]: {
      played: 1, plays: 1, lastPlayed: watchedAt, origin: "manual", updatedAt: watchedAt,
    },
  };
  const request = {
    method: "POST",
    user: ALICE,
    body: { events: [{
      id: "forget", kind: "forget", key: "movie:tt9", at: forgotAt, body: { unwatched: true },
    }] },
  };

  const first = await api(harness.base, "/api/progress/offline", request);
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { results: [{ id: "forget", outcome: "applied" }] });
  assert.deepEqual(harness.data(ALICE).progress, {});
  const row = watchedItemsOf(harness.data(ALICE))[watchedItemKey("movie", "tt9", 0, 0)];
  assert.equal(row?.played, 0);
  assert.equal(row?.updatedAt, forgotAt);
  const mutations = harness.mutations;

  const replay = await api(harness.base, "/api/progress/offline", request);
  assert.deepEqual(await replay.json(), { results: [{ id: "forget", outcome: "older" }] });
  assert.equal(harness.mutations, mutations);
});

test("POST /api/progress/offline applies watched rules at event time and refuses a hidden local title", async (t) => {
  const harness = await mount([]);
  t.after(harness.close);
  harness.linkedProviders.push("trakt");
  const at = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const hiddenId = "local:lib_00000003/Shows/Secret";
  const response = await api(harness.base, "/api/progress/offline", {
    method: "POST",
    user: ALICE,
    body: { events: [
      {
        id: "hidden", kind: "watched", key: `series:${hiddenId}`, at,
        body: { type: "series", id: hiddenId, scope: "title", watched: true, episodes: [{ season: 1, episode: 1 }] },
      },
      {
        id: "film", kind: "watched", key: "movie:tt9", at,
        body: { type: "movie", id: "tt9", scope: "title", watched: true },
      },
    ] },
  });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { results: [
    { id: "hidden", outcome: "invalid" },
    { id: "film", outcome: "applied" },
  ] });
  const row = watchedItemsOf(harness.data(ALICE))[watchedItemKey("movie", "tt9", 0, 0)];
  assert.equal(row?.lastPlayed, at);
  assert.equal(row?.updatedAt, at);
  assert.deepEqual(harness.data(ALICE).watchedTitles["movie:tt9"], { finishedAt: at });
  const queued = Object.values(harness.data(ALICE).trackerOutbox ?? {})[0] as OutboxEntry;
  assert.equal(queued.queuedAt, at);
  assert.equal(queued.watchedAt, "released");
  assert.equal(harness.mutations, 1);
});

test("POST /api/progress/offline replays watched changes without queueing another tracker entry", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.linkedProviders.push("trakt");
  const markedAt = new Date(Date.now() - 90 * 60 * 1000).toISOString();
  const unmarkedAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const request = {
    method: "POST",
    user: ALICE,
    body: { events: [
      {
        id: "unwatch", kind: "watched", key: "movie:tt8", at: unmarkedAt,
        body: { type: "movie", id: "tt8", scope: "title", watched: false },
      },
      {
        id: "watch", kind: "watched", key: "movie:tt8", at: markedAt,
        body: { type: "movie", id: "tt8", scope: "title", watched: true },
      },
    ] },
  };

  const first = await api(harness.base, "/api/progress/offline", request);
  assert.deepEqual(await first.json(), { results: [
    { id: "unwatch", outcome: "applied" },
    { id: "watch", outcome: "applied" },
  ] });
  const queued = Object.values(harness.data(ALICE).trackerOutbox ?? {}) as OutboxEntry[];
  assert.equal(queued.length, 1);
  assert.equal(queued[0]?.action, "remove");
  const outbox = structuredClone(harness.data(ALICE).trackerOutbox);
  const mutations = harness.mutations;

  const replay = await api(harness.base, "/api/progress/offline", request);
  assert.deepEqual(await replay.json(), { results: [
    { id: "unwatch", outcome: "older" },
    { id: "watch", outcome: "older" },
  ] });
  assert.deepEqual(harness.data(ALICE).trackerOutbox, outbox);
  assert.equal(Object.keys(harness.data(ALICE).trackerOutbox ?? {}).length, 1);
  assert.equal(harness.mutations, mutations);
});

test("POST /api/progress/offline clamps a future event to now and does not restore history cleared after it", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const before = Date.now();
  const future = await api(harness.base, "/api/progress/offline", {
    method: "POST",
    user: ALICE,
    body: { events: [{
      id: "future", kind: "progress", key: "movie:tt1", at: "2099-01-01T00:00:00.000Z",
      body: { key: "movie:tt1", position: 120, duration: 600, title: "Heat" },
    }] },
  });
  const after = Date.now();
  assert.equal(future.status, 200);
  const stored = harness.data(ALICE).progress["movie:tt1"] as StoredProgress;
  assert.ok(Date.parse(stored.updatedAt) >= before && Date.parse(stored.updatedAt) <= after);

  const cleared = new Date(Date.now() - 30 * 60 * 1000).toISOString();
  const old = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  harness.data(ALICE).watchHistoryClearedAt = cleared;
  const clearedResponse = await api(harness.base, "/api/progress/offline", {
    method: "POST",
    user: ALICE,
    body: { events: [{
      id: "old", kind: "progress", key: "movie:tt9", at: old,
      body: { key: "movie:tt9", position: 95, duration: 100, title: "Old" },
    }] },
  });
  assert.deepEqual(await clearedResponse.json(), { results: [{ id: "old", outcome: "older" }] });
  assert.equal(harness.data(ALICE).progress["movie:tt9"], undefined);
  assert.equal(watchedItemsOf(harness.data(ALICE))[watchedItemKey("movie", "tt9", 0, 0)], undefined);
});

test("POST /api/progress/offline reads the times by the clock of the device", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const at = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
  const send = async (now: string, when: string, position: number) => {
    const answer = await api(harness.base, "/api/progress/offline", {
      method: "POST", user: ALICE,
      body: { now, events: [{ id: "e", kind: "progress", key: "movie:tt1", at: when, body: { key: "movie:tt1", position, duration: 6000, title: "Heat" } }] },
    });
    return (await answer.json() as { results: Array<{ outcome: string }> }).results[0]!.outcome;
  };
  assert.equal(await send(at(0), at(-1), 4000), "applied");
  // Eight hours ahead: what it calls "in six hours" was two hours ago.
  assert.equal(await send(at(8), at(6), 100), "older");
  assert.equal((harness.data(ALICE).progress["movie:tt1"] as StoredProgress).position, 4000);
  assert.equal(await send(at(-8), at(-8.1), 200), "applied");
});

test("POST /api/progress/offline leaves what was finished or cleared after the event", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  const film = watchedItemKey("movie", "tt9", 0, 0);
  harness.data(ALICE).watched = { [film]: { played: 1, plays: 1, lastPlayed: ago(30), origin: "playback", updatedAt: ago(30) } };
  const say = async (event: Record<string, unknown>) => (await (await api(harness.base, "/api/progress/offline", {
    method: "POST", user: ALICE, body: { events: [{ id: "one", key: "movie:tt9", at: ago(60), ...event }] },
  })).json() as { results: Array<{ outcome: string }> }).results[0]!.outcome;

  assert.equal(await say({ kind: "forget", body: { unwatched: true } }), "older");
  assert.equal(watchedItemsOf(harness.data(ALICE))[film]?.played, 1);

  harness.data(ALICE).watched = {};
  harness.data(ALICE).watchHistoryClearedAt = ago(30);
  assert.equal(await say({ kind: "watched", body: { type: "movie", id: "tt9", scope: "title", watched: true } }), "older");
  assert.equal(watchedItemsOf(harness.data(ALICE))[film], undefined);
});

test("GET /api/watched/title reads films through aliases and series with their marker", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.data(ALICE).watched = {
    [watchedItemKey("movie", "tt0133093", 0, 0)]: {
      played: 1,
      plays: 2,
      lastPlayed: "2026-01-01T00:00:00.000Z",
      origin: "play",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    [watchedItemKey("episode", "tt1", 1, 2)]: {
      played: 1,
      plays: 1,
      origin: "play",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  };
  harness.data(ALICE).watchedFloors = {
    tt1: { season: 2, episode: 5, at: "2026-01-01T00:00:00.000Z" },
  };
  harness.data(ALICE).watchedSeries = {
    tt1: { name: "Show", season: 2, episode: 6, updatedAt: "2026-01-02T00:00:00.000Z" },
  };

  const film = await api(harness.base, "/api/watched/title/movie/tmdb:603", { user: ALICE });
  assert.deepEqual(await film.json(), {
    enabled: true,
    type: "movie",
    id: "tmdb:603",
    watched: true,
    plays: 2,
    lastPlayed: "2026-01-01T00:00:00.000Z",
    source: "row",
  });

  const series = await api(harness.base, "/api/watched/title/series/tt1", { user: ALICE });
  const body = await series.json() as { floor?: unknown; pointer?: unknown; episodes: EpisodeWatchState[] };
  assert.deepEqual(body.floor, { season: 2, episode: 5 });
  assert.deepEqual(body.pointer, { season: 2, episode: 6 });
  assert.deepEqual(body.episodes, [{
    season: 1,
    episode: 2,
    watched: true,
    plays: 1,
    source: "row",
  }]);
});

test("watched batches share the keyed read, deduplicate titles and isolate inaccessible paths", async (t) => {
  const harness = await mount([lost, granted]);
  t.after(harness.close);
  harness.data(ALICE).watchedFloors = { tt1: { season: 2, episode: 5, at: "2026-01-01T00:00:00.000Z" } };
  const film = { type: "movie", id: "tmdb:603" }, series = { type: "series", id: "tt1" };
  const batch = (titles: unknown) => api(harness.base, "/api/watched/batch", { method: "POST", user: ALICE, body: { titles } });
  const result = await batch([film, series, film, { type: "movie", id: "local:lib_00000001/Films/Heat.mkv" }]);
  assert.equal(result.status, 200);
  assert.equal(result.headers.get("cache-control"), "no-store");
  const { items } = await result.json() as { items: Array<{ state: unknown }> };
  assert.equal(items.length, 3);
  for (const [at, title] of [film, series].entries()) {
    const single = await api(harness.base, `/api/watched/title/${title.type}/${title.id}`, { user: ALICE });
    assert.deepEqual(items[at], { ...title, state: await single.json() });
  }
  assert.equal(items[2]?.state, null);
  for (const invalid of [[], [null], [{ type: "other", id: "tt1" }], [film, { type: "movie", id: "" }], Array(101).fill(film)]) {
    assert.equal((await batch(invalid)).status, 400);
  }
});

test("GET /api/watched/title rejects an unknown type", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const response = await api(harness.base, "/api/watched/title/person/tt1", { user: ALICE });
  assert.equal(response.status, 400);
  assert.equal((await response.json() as { messageKey?: string }).messageKey, "err.invalidRequest");
});

test("GET /api/title-status derives status from watched, progress, markers and stars", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const path = "/api/title-status/movie/tt1";
  assert.deepEqual(await (await api(harness.base, path, { user: ALICE })).json(), { enabled: true, status: null, explicit: false });

  harness.data(ALICE).watchlist["movie:tt1"] = {
    type: "movie", id: "tt1", name: "One", addedAt: "2026-01-01T00:00:00.000Z",
  };
  assert.deepEqual(await (await api(harness.base, path, { user: ALICE })).json(), { enabled: true, status: "planned", explicit: false });

  harness.data(ALICE).progress["movie:tt1"] = {
    position: 10, duration: 100, title: "One", updatedAt: "2026-01-02T00:00:00.000Z",
  };
  assert.deepEqual(await (await api(harness.base, path, { user: ALICE })).json(), { enabled: true, status: "watching", explicit: false });

  harness.data(ALICE).watched = {
    [watchedItemKey("movie", "tt1", 0, 0)]: {
      played: 1, plays: 1, origin: "play", updatedAt: "2026-01-03T00:00:00.000Z",
    },
  };
  assert.deepEqual(await (await api(harness.base, path, { user: ALICE })).json(), { enabled: true, status: "finished", explicit: false });

  harness.data(ALICE).watchedSeries.tt1 = {
    name: "Show", season: 1, episode: 2, updatedAt: "2026-01-04T00:00:00.000Z",
  };
  assert.deepEqual(await (await api(harness.base, "/api/title-status/series/tt1", { user: ALICE })).json(),
    { enabled: true, status: "watching", explicit: false });
});

test("PUT /api/title-status writes once, resolves aliases and lets newer activity win", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const path = "/api/title-status/movie/tmdb:603";
  const name = `  ${"N".repeat(205)}  `;

  const put = await api(harness.base, path, {
    method: "PUT", user: ALICE, body: { status: "dropped", name },
  });
  assert.equal(put.status, 200);
  assert.deepEqual(await put.json(), { enabled: true, status: "dropped", explicit: true });
  assert.equal(harness.mutations, 1);
  const stored = harness.data(ALICE).titleStatus!["movie:tt0133093"] as StoredTitleStatus;
  assert.deepEqual(harness.data(ALICE).titleStatus, {
    "movie:tt0133093": {
      status: "dropped",
      updatedAt: stored.updatedAt,
      ids: ["tt0133093", "tmdb:603"],
      name: "N".repeat(200),
    },
  });

  await api(harness.base, path, { method: "PUT", user: ALICE, body: { status: "dropped", name } });
  assert.equal(harness.mutations, 1, "repeating the same status does not write again");
  assert.deepEqual(await (await api(harness.base, "/api/title-status/movie/tt0133093", { user: ALICE })).json(),
    { enabled: true, status: "dropped", explicit: true });

  harness.data(ALICE).progress["movie:tt0133093"] = {
    position: 10, duration: 100, title: "The Matrix", updatedAt: "2999-01-01T00:00:00.000Z",
  };
  assert.deepEqual(await (await api(harness.base, path, { user: ALICE })).json(),
    { enabled: true, status: "watching", explicit: false });

  const cleared = await api(harness.base, path, { method: "PUT", user: ALICE, body: { status: null } });
  assert.deepEqual(await cleared.json(), { enabled: true, status: "watching", explicit: false });
  assert.equal("movie:tt0133093" in harness.data(ALICE).titleStatus!, false);
});

test("a rating is kept with the account under every id of the title and written only when it changes", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const rate = (rating: unknown, id = "tmdb:603", type = "movie") => api(harness.base, `/api/title-rating/${type}/${id}`, { method: "PUT", user: ALICE, body: { rating } });
  const read = async (id: string, type = "movie") => (await api(harness.base, `/api/title-rating/${type}/${id}`, { user: ALICE })).json();
  assert.deepEqual(await read("tmdb:603"), { enabled: true, rating: null });
  assert.deepEqual(await (await rate(8)).json(), { enabled: true, rating: 8 });
  await rate(8);
  assert.equal(harness.mutations, 1);
  assert.deepEqual(await read("tt0133093"), { enabled: true, rating: 8 });
  assert.deepEqual(await read("tt0133093", "series"), { enabled: true, rating: null });
  await rate(3, "tt0133093");
  assert.equal(Object.keys(harness.data(ALICE).ratings!).length, 1);
  for (const bad of [0, 11, 7.5, "8", undefined]) assert.equal((await rate(bad)).status, 400);
  assert.equal((await rate(5, "tt1", "person")).status, 400);
  assert.deepEqual(await (await rate(null)).json(), { enabled: true, rating: null });
  assert.deepEqual(harness.data(ALICE).ratings, {});
});

test("PUT /api/title-status restamps the same status once a later play overrode it", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const path = "/api/title-status/series/tt0903747";
  await api(harness.base, path, { method: "PUT", user: ALICE, body: { status: "dropped" } });
  const first = (harness.data(ALICE).titleStatus!["series:tt0903747"] as StoredTitleStatus).updatedAt;
  // Played again a moment after the mark: the series is back to watching.
  harness.data(ALICE).watchedSeries.tt0903747 = {
    name: "Show", season: 1, episode: 3, updatedAt: new Date(Date.parse(first) + 1).toISOString(),
  };
  assert.deepEqual(await (await api(harness.base, path, { user: ALICE })).json(), { enabled: true, status: "watching", explicit: false });
  await new Promise((resolve) => setTimeout(resolve, 5));

  const again = await api(harness.base, path, { method: "PUT", user: ALICE, body: { status: "dropped" } });
  assert.deepEqual(await again.json(), { enabled: true, status: "dropped", explicit: true });
  assert.equal(harness.mutations, 2, "the repeated mark is written, with a new time");
  const second = (harness.data(ALICE).titleStatus!["series:tt0903747"] as StoredTitleStatus).updatedAt;
  assert.ok(Date.parse(second) > Date.parse(first));
});

test("PUT /api/title-status removes only stored entries of the requested type", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  await api(harness.base, "/api/title-status/series/tmdb:603", {
    method: "PUT", user: ALICE, body: { status: "planned" },
  });
  const movie = await api(harness.base, "/api/title-status/movie/tmdb:603", {
    method: "PUT", user: ALICE, body: { status: "dropped" },
  });
  assert.deepEqual(await movie.json(), { enabled: true, status: "dropped", explicit: true });
  assert.equal((harness.data(ALICE).titleStatus!["series:tt0133093"] as StoredTitleStatus).status, "planned");
  assert.equal((harness.data(ALICE).titleStatus!["movie:tt0133093"] as StoredTitleStatus).status, "dropped");
});

test("title statuses refuse a new entry at the cap but still replace and remove stored entries", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const at = "2026-01-01T00:00:00.000Z";
  harness.data(ALICE).titleStatus = Object.fromEntries(Array.from({ length: 10_000 }, (_, index) => {
    const id = `tt${index}`;
    return [`movie:${id}`, { status: "planned" as const, updatedAt: at, ids: [id] }];
  }));

  const refused = await api(harness.base, "/api/title-status/movie/new", {
    method: "PUT", user: ALICE, body: { status: "dropped" },
  });
  assert.equal(refused.status, 400);
  assert.deepEqual(
    await refused.json() as { messageKey?: string; vars?: unknown },
    { error: "An account can hold at most 10000 saved titles.", messageKey: "err.watchlistLimit", vars: { n: 10_000 } },
  );
  assert.equal(Object.keys(harness.data(ALICE).titleStatus!).length, 10_000);

  (harness.data(ALICE).titleStatus as Record<string, StoredTitleStatus>)["movie:extra"] =
    { status: "planned", updatedAt: at, ids: ["extra"] };
  const replaced = await api(harness.base, "/api/title-status/movie/tt0", {
    method: "PUT", user: ALICE, body: { status: "dropped" },
  });
  assert.equal(replaced.status, 200);
  assert.equal((harness.data(ALICE).titleStatus as Record<string, StoredTitleStatus>)["movie:tt0"]!.status, "dropped");
  const removed = await api(harness.base, "/api/title-status/movie/extra", {
    method: "PUT", user: ALICE, body: { status: null },
  });
  assert.equal(removed.status, 200);
  assert.equal("movie:extra" in harness.data(ALICE).titleStatus!, false);
});

test("a finished film overrides an older dropped mark even with watch history off", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.watchHistoryEnabled = false;
  const path = "/api/title-status/movie/tt1";
  await api(harness.base, path, { method: "PUT", user: ALICE, body: { status: "dropped" } });
  (harness.data(ALICE).titleStatus!["movie:tt1"] as StoredTitleStatus).updatedAt = "2020-01-01T00:00:00.000Z";

  const finished = await api(harness.base, "/api/progress", {
    method: "POST", user: ALICE,
    body: { key: "movie:tt1", position: 100, duration: 100, title: "One", final: true },
  });
  assert.equal(finished.status, 204);
  assert.equal(typeof (harness.data(ALICE).watchedTitles["movie:tt1"] as { finishedAt?: unknown }).finishedAt, "string");
  assert.deepEqual(await (await api(harness.base, path, { user: ALICE })).json(),
    { enabled: true, status: "finished", explicit: false });
});

test("watched rows contribute their last play time to title status activity", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const moviePath = "/api/title-status/movie/tt1";
  await api(harness.base, moviePath, { method: "PUT", user: ALICE, body: { status: "dropped" } });
  (harness.data(ALICE).titleStatus!["movie:tt1"] as StoredTitleStatus).updatedAt = "2025-01-01T00:00:00.000Z";
  const watched: Record<string, unknown> = {};
  harness.data(ALICE).watched = watched;
  watched[watchedItemKey("movie", "tt1", 0, 0)] = {
    played: 1, plays: 1, lastPlayed: "2025-01-02T00:00:00.000Z", origin: "play", updatedAt: "2025-01-02T00:00:00.000Z",
  };
  assert.deepEqual(await (await api(harness.base, moviePath, { user: ALICE })).json(),
    { enabled: true, status: "finished", explicit: false });

  const seriesPath = "/api/title-status/series/tt2";
  await api(harness.base, seriesPath, { method: "PUT", user: ALICE, body: { status: "dropped" } });
  (harness.data(ALICE).titleStatus!["series:tt2"] as StoredTitleStatus).updatedAt = "2025-01-01T00:00:00.000Z";
  harness.data(ALICE).watchlist["series:tt2"] = {
    type: "series", id: "tt2", name: "Show", addedAt: "2024-01-01T00:00:00.000Z",
  };
  watched[watchedItemKey("episode", "tt2", 1, 1)] = {
    played: 1, plays: 1, lastPlayed: "2025-01-02T00:00:00.000Z", origin: "play", updatedAt: "2025-01-02T00:00:00.000Z",
  };
  assert.deepEqual(await (await api(harness.base, seriesPath, { user: ALICE })).json(),
    { enabled: true, status: "watching", explicit: false });
});

test("PUT /api/title-status decides and answers from its own transaction data", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const path = "/api/title-status/movie/tt1";
  harness.data(ALICE).titleStatus = {
    "movie:tt1": { status: "dropped", updatedAt: "2020-01-01T00:00:00.000Z", ids: ["tt1"] },
  };
  harness.beforeUpdateUnlessUnchanged = (data) => {
    data.progress["movie:tt1"] = {
      position: 20, duration: 100, title: "One", updatedAt: "2999-01-01T00:00:00.000Z",
    };
  };

  const response = await api(harness.base, path, { method: "PUT", user: ALICE, body: { status: "dropped" } });
  assert.deepEqual(await response.json(), { enabled: true, status: "watching", explicit: false });
  assert.equal(harness.mutations, 1);
  assert.notEqual((harness.data(ALICE).titleStatus!["movie:tt1"] as StoredTitleStatus).updatedAt, "2020-01-01T00:00:00.000Z");
});

test("title status rejects invalid input and leaves an unbound film without a status", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const badType = await api(harness.base, "/api/title-status/person/tt1", { user: ALICE });
  assert.equal(badType.status, 400);
  const badStatus = await api(harness.base, "/api/title-status/movie/tt1", {
    method: "PUT", user: ALICE, body: { status: "later" },
  });
  assert.equal(badStatus.status, 400);
  assert.equal((await badStatus.json() as { messageKey?: string }).messageKey, "err.invalidRequest");

  const local = `/api/title-status/movie/${encodeURIComponent("local:Films/Unbound.mkv")}`;
  assert.deepEqual(await (await api(harness.base, local, { user: ALICE })).json(), { enabled: false, status: null, explicit: false });
  assert.equal((await api(harness.base, local, {
    method: "PUT", user: ALICE, body: { status: "planned" },
  })).status, 400);
});

test("an unbound show's status follows a later play of one of its files", async (t) => {
  const harness = await mount([filmLibrary]);
  t.after(harness.close);
  const folder = "lib_00000001/Shows/Local";
  const file = `${folder}/Season 01/Local - S01E02.mp4`;
  harness.units.push({ key: folder, kind: "series", relative: "Shows/Local", sampleFiles: [file] });
  const path = `/api/title-status/series/${encodeURIComponent(`local:${folder}`)}`;

  const set = await api(harness.base, path, { method: "PUT", user: ALICE, body: { status: "dropped" } });
  assert.deepEqual(await set.json(), { enabled: true, status: "dropped", explicit: true });
  (harness.data(ALICE).titleStatus![`series:local:${folder}`] as StoredTitleStatus).updatedAt = "2020-01-01T00:00:00.000Z";

  await api(harness.base, "/api/progress", {
    method: "POST",
    user: ALICE,
    body: { key: `file:${file}`, path: file, title: "Local", position: 30, duration: 100 },
  });

  assert.deepEqual(await (await api(harness.base, path, { user: ALICE })).json(),
    { enabled: true, status: "watching", explicit: false });
});

test("a watched mark retires an older explicit status, so unmarking does not bring it back", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const path = "/api/title-status/movie/tt1";
  await api(harness.base, path, { method: "PUT", user: ALICE, body: { status: "dropped" } });
  (harness.data(ALICE).titleStatus!["movie:tt1"] as StoredTitleStatus).updatedAt = "2020-01-01T00:00:00.000Z";
  harness.data(ALICE).titleStatus!["series:tt1"] = { status: "planned", updatedAt: "2020-01-01T00:00:00.000Z", ids: ["tt1"] };

  await api(harness.base, "/api/watched", { method: "POST", user: ALICE, body: { type: "movie", id: "tt1", scope: "title", watched: true } });
  assert.deepEqual(await (await api(harness.base, path, { user: ALICE })).json(), { enabled: true, status: "finished", explicit: false });
  await api(harness.base, "/api/watched", { method: "POST", user: ALICE, body: { type: "movie", id: "tt1", scope: "title", watched: false } });

  assert.deepEqual(await (await api(harness.base, path, { user: ALICE })).json(), { enabled: true, status: null, explicit: false });
  assert.deepEqual(Object.keys(harness.data(ALICE).titleStatus!), ["series:tt1"], "only the film's own status went");

  // A status chosen after the mark stays: an unmark is not activity.
  await api(harness.base, "/api/watched", { method: "POST", user: ALICE, body: { type: "movie", id: "tt1", scope: "title", watched: true } });
  await api(harness.base, path, { method: "PUT", user: ALICE, body: { status: "dropped" } });
  await api(harness.base, "/api/watched", { method: "POST", user: ALICE, body: { type: "movie", id: "tt1", scope: "title", watched: false } });
  assert.deepEqual(await (await api(harness.base, path, { user: ALICE })).json(), { enabled: true, status: "dropped", explicit: true });
});

test("POST /api/watched marks a film both ways and answers like GET", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const marked = await api(harness.base, "/api/watched", {
    method: "POST",
    user: ALICE,
    body: { type: "movie", id: "tt9", scope: "title", watched: true },
  });
  assert.equal(marked.status, 200);
  const row = watchedItemsOf(harness.data(ALICE))[watchedItemKey("movie", "tt9", 0, 0)];
  assert.equal(row?.played, 1);
  assert.equal(row?.origin, "manual");
  assert.equal(typeof row?.lastPlayed, "string");
  assert.ok(harness.data(ALICE).watchedTitles["movie:tt9"]);
  assert.deepEqual(await marked.json(), await (await api(harness.base, "/api/watched/title/movie/tt9", { user: ALICE })).json());

  const unmarked = await api(harness.base, "/api/watched", {
    method: "POST",
    user: ALICE,
    body: { type: "movie", id: "tt9", scope: "title", watched: false },
  });
  assert.equal(unmarked.status, 200);
  const unwatched = watchedItemsOf(harness.data(ALICE))[watchedItemKey("movie", "tt9", 0, 0)];
  assert.equal(unwatched?.played, 0);
  assert.equal("lastPlayed" in (unwatched ?? {}), false);
  assert.equal("movie:tt9" in harness.data(ALICE).watchedTitles, false);
  assert.deepEqual(await unmarked.json(), await (await api(harness.base, "/api/watched/title/movie/tt9", { user: ALICE })).json());
});

test("POST /api/watched tells the media-server records which film and episodes it marked", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  t.after(useWatchMeta());
  const mark = (body: Record<string, unknown>) => api(harness.base, "/api/watched", { method: "POST", user: ALICE, body });
  await mark({ type: "movie", id: "tt0133093", scope: "title", watched: true });
  await mark({ type: "series", id: "tt1", scope: "season", season: 2, watched: false });
  assert.deepEqual(harness.notedMarks, [
    { type: "movie", ids: ["tt0133093", "tmdb:603"], episodes: [], watched: true, userId: ALICE },
    { type: "series", ids: ["tt1"], episodes: ["2:1", "2:2", "2:3"], watched: false, userId: ALICE },
  ]);
});

test("POST /api/watched marks one episode without moving the pointer", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  t.after(useWatchMeta());

  const response = await api(harness.base, "/api/watched", {
    method: "POST",
    user: ALICE,
    body: { type: "series", id: "tt1", scope: "episode", season: 2, episode: 3, watched: true },
  });

  assert.equal(response.status, 200);
  assert.equal(watchedItemsOf(harness.data(ALICE))[watchedItemKey("episode", "tt1", 2, 3)]?.played, 1);
  assert.deepEqual(harness.data(ALICE).watchedSeries, {});
  assert.equal((await response.json() as { pointer?: unknown }).pointer, undefined);
});

test("POST /api/watched marks a season and moves the pointer to its last episode", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  t.after(useWatchMeta());

  const response = await api(harness.base, "/api/watched", {
    method: "POST",
    user: ALICE,
    body: { type: "series", id: "tt1", scope: "season", season: 1, watched: true },
  });

  assert.equal(response.status, 200);
  for (const episode of [1, 2, 3]) {
    assert.equal(watchedItemsOf(harness.data(ALICE))[watchedItemKey("episode", "tt1", 1, episode)]?.played, 1);
  }
  assert.deepEqual(harness.data(ALICE).watchedSeries?.tt1, {
    name: "Show",
    poster: "show.jpg",
    season: 1,
    episode: 3,
    updatedAt: (harness.data(ALICE).watchedSeries?.tt1 as WatchedMarker).updatedAt,
  });
  assert.deepEqual((await response.json() as { pointer?: unknown }).pointer, { season: 1, episode: 3 });
});

test("POST /api/watched marks up to a regular episode and leaves specials alone", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  t.after(useWatchMeta());
  harness.data(ALICE).watchedSeries = {
    tt1: { name: "Existing", poster: "old.jpg", addonKey: "cinemeta", season: 1, episode: 1, updatedAt: "2026-01-01T00:00:00.000Z" },
  };

  const response = await api(harness.base, "/api/watched", {
    method: "POST",
    user: ALICE,
    body: { type: "series", id: "tt1", scope: "upTo", season: 2, episode: 2, watched: true },
  });

  assert.equal(response.status, 200);
  assert.equal(watchedItemsOf(harness.data(ALICE))[watchedItemKey("episode", "tt1", 0, 1)], undefined);
  assert.deepEqual(harness.data(ALICE).watchedSeries?.tt1, {
    name: "Existing",
    poster: "old.jpg",
    addonKey: "cinemeta",
    season: 2,
    episode: 2,
    updatedAt: (harness.data(ALICE).watchedSeries?.tt1 as WatchedMarker).updatedAt,
  });
});

test("POST /api/watched walks the pointer back and then removes it", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  t.after(useWatchMeta());
  harness.data(ALICE).watchedSeries = {
    tt1: { name: "Show", season: 2, episode: 3, updatedAt: "2026-01-01T00:00:00.000Z", ended: true },
  };

  assert.equal((await api(harness.base, "/api/watched", {
    method: "POST",
    user: ALICE,
    body: { type: "series", id: "tt1", scope: "episode", season: 2, episode: 1, watched: false },
  })).status, 200);
  assert.deepEqual(harness.data(ALICE).watchedSeries?.tt1, {
    name: "Show",
    season: 1,
    episode: 3,
    updatedAt: "2026-01-01T00:00:00.000Z",
  });

  assert.equal((await api(harness.base, "/api/watched", {
    method: "POST",
    user: ALICE,
    body: { type: "series", id: "tt1", scope: "episode", season: 1, episode: 1, watched: false },
  })).status, 200);
  assert.deepEqual(harness.data(ALICE).watchedSeries, {});
});

test("POST /api/watched stops a forward pointer at the first gap", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  t.after(useWatchMeta());
  harness.data(ALICE).watched = {
    [watchedItemKey("episode", "tt1", 1, 1)]: {
      played: 1,
      plays: 1,
      origin: "manual",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    [watchedItemKey("episode", "tt1", 1, 2)]: {
      played: 0,
      plays: 1,
      origin: "manual",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  };

  const response = await api(harness.base, "/api/watched", {
    method: "POST",
    user: ALICE,
    body: { type: "series", id: "tt1", scope: "season", season: 2, watched: true },
  });

  assert.equal(response.status, 200);
  const marker = harness.data(ALICE).watchedSeries?.tt1 as WatchedMarker | undefined;
  assert.deepEqual(marker && { season: marker.season, episode: marker.episode }, { season: 1, episode: 1 });
});

test("POST /api/watched marks a local series from its supplied episode list", async (t) => {
  const harness = await mount([filmLibrary]);
  t.after(harness.close);
  const id = "local:lib_00000001/Shows/Local";

  const response = await api(harness.base, "/api/watched", {
    method: "POST",
    user: ALICE,
    body: {
      type: "series", id, scope: "title", watched: true,
      episodes: [{ season: 1, episode: 2 }, { season: 1, episode: 1 }, { season: 1, episode: 2 }],
    },
  });

  assert.equal(response.status, 200);
  assert.equal(watchedItemsOf(harness.data(ALICE))[watchedItemKey("episode", id, 1, 1)]?.played, 1);
  assert.equal(watchedItemsOf(harness.data(ALICE))[watchedItemKey("episode", id, 1, 2)]?.played, 1);
  assert.equal(Object.keys(watchedItemsOf(harness.data(ALICE))).length, 2);
});

test("marking a linked season queues one released row per changed episode and a repeat queues none", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  t.after(useWatchMeta());
  harness.linkedProviders.push("trakt");
  const body = { type: "series", id: "tt1", scope: "season", season: 1, watched: true };

  const first = await api(harness.base, "/api/watched", { method: "POST", user: ALICE, body });
  assert.equal(first.status, 200);
  const queued = Object.values(harness.data(ALICE).trackerOutbox ?? {}) as OutboxEntry[];
  assert.equal(queued.length, 3);
  assert.deepEqual(queued.map((entry) => [entry.season, entry.episode]).sort(), [[1, 1], [1, 2], [1, 3]]);
  assert.ok(queued.every((entry) => entry.watchedAt === "released"));
  assert.deepEqual(harness.trackerKicks, [ALICE]);

  await api(harness.base, "/api/watched", { method: "POST", user: ALICE, body });
  assert.equal(Object.keys(harness.data(ALICE).trackerOutbox ?? {}).length, 3);
  assert.deepEqual(harness.trackerKicks, [ALICE]);
});

test("unwatching a watched film queues one Trakt history removal", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.linkedProviders.push("trakt");
  harness.data(ALICE).watched = {
    [watchedItemKey("movie", "tt9", 0, 0)]: {
      played: 1,
      plays: 2,
      origin: "play",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  };
  const before = Date.now();

  const response = await api(harness.base, "/api/watched", {
    method: "POST",
    user: ALICE,
    body: { type: "movie", id: "tt9", scope: "title", watched: false },
  });

  assert.equal(response.status, 200);
  const queued = Object.values(harness.data(ALICE).trackerOutbox ?? {}) as OutboxEntry[];
  assert.equal(queued.length, 1);
  assert.deepEqual(queued[0], {
    provider: "trakt",
    kind: "movie",
    ids: { imdb: "tt9" },
    season: 0,
    episode: 0,
    watchedAt: queued[0]!.watchedAt,
    queuedAt: queued[0]!.queuedAt,
    action: "remove",
  });
  assert.equal(queued[0]!.watchedAt, queued[0]!.queuedAt);
  assert.ok(Date.parse(queued[0]!.watchedAt) >= before);
  assert.deepEqual(harness.trackerKicks, [ALICE]);
});

test("unwatching a film that was never watched queues nothing", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.linkedProviders.push("trakt");

  const response = await api(harness.base, "/api/watched", {
    method: "POST",
    user: ALICE,
    body: { type: "movie", id: "tt9", scope: "title", watched: false },
  });

  assert.equal(response.status, 200);
  assert.deepEqual(harness.data(ALICE).trackerOutbox ?? {}, {});
  assert.deepEqual(harness.trackerKicks, []);
});

test("unwatching with tracking off writes the mark but queues nothing", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.linkedProviders.push("trakt");
  harness.data(ALICE).prefs = { trackProgress: false };
  harness.data(ALICE).watched = {
    [watchedItemKey("movie", "tt9", 0, 0)]: {
      played: 1,
      plays: 1,
      origin: "play",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  };

  const response = await api(harness.base, "/api/watched", {
    method: "POST",
    user: ALICE,
    body: { type: "movie", id: "tt9", scope: "title", watched: false },
  });

  assert.equal(response.status, 200);
  assert.equal(watchedItemsOf(harness.data(ALICE))[watchedItemKey("movie", "tt9", 0, 0)]?.played, 0);
  assert.deepEqual(harness.data(ALICE).trackerOutbox ?? {}, {});
  assert.deepEqual(harness.trackerKicks, []);
});

test("unwatching a season removes only episodes that were watched", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  t.after(useWatchMeta());
  harness.linkedProviders.push("trakt");
  harness.data(ALICE).watched = {
    [watchedItemKey("episode", "tt1", 1, 1)]: {
      played: 1,
      plays: 1,
      origin: "play",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    [watchedItemKey("episode", "tt1", 1, 2)]: {
      played: 1,
      plays: 3,
      origin: "play",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  };

  const response = await api(harness.base, "/api/watched", {
    method: "POST",
    user: ALICE,
    body: { type: "series", id: "tt1", scope: "season", season: 1, watched: false },
  });

  assert.equal(response.status, 200);
  const queued = Object.values(harness.data(ALICE).trackerOutbox ?? {}) as OutboxEntry[];
  assert.equal(queued.length, 2);
  assert.ok(queued.every((entry) => entry.action === "remove" && entry.kind === "episode"));
  assert.deepEqual(queued.map((entry) => entry.episode).sort(), [1, 2]);
  assert.deepEqual(harness.trackerKicks, [ALICE]);
});

test("a disconnect during the series metadata fetch leaves nothing queued", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  t.after(useWatchMeta());
  harness.linkedProviders.push("trakt");
  duringMetaLookup = () => { harness.linkedProviders.length = 0; };
  t.after(() => { duringMetaLookup = undefined; });

  const answer = await api(harness.base, "/api/watched", {
    method: "POST",
    user: ALICE,
    body: { type: "series", id: "tt1", scope: "season", season: 1, watched: true },
  });
  assert.equal(answer.status, 200);
  assert.equal(Object.keys(watchedItemsOf(harness.data(ALICE))).length, 3);
  assert.deepEqual(harness.data(ALICE).trackerOutbox ?? {}, {});
  assert.deepEqual(harness.trackerKicks, []);
});

test("marking with tracking off writes the mark but queues nothing", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.linkedProviders.push("trakt");
  harness.data(ALICE).prefs = { trackProgress: false };
  await api(harness.base, "/api/watched", {
    method: "POST",
    user: ALICE,
    body: { type: "movie", id: "tt9", scope: "title", watched: true },
  });
  assert.ok(watchedItemsOf(harness.data(ALICE))[watchedItemKey("movie", "tt9", 0, 0)]);
  assert.deepEqual(harness.data(ALICE).trackerOutbox ?? {}, {});
});

test("unwatched, kitsu, local-series and unlinked marks queue nothing", async (t) => {
  const harness = await mount([filmLibrary]);
  t.after(harness.close);
  harness.linkedProviders.push("trakt");

  await api(harness.base, "/api/watched", {
    method: "POST",
    user: ALICE,
    body: { type: "movie", id: "tt9", scope: "title", watched: false },
  });
  await api(harness.base, "/api/watched", {
    method: "POST",
    user: ALICE,
    body: { type: "movie", id: "kitsu:42", scope: "title", watched: true },
  });
  const local = "local:lib_00000001/Shows/Local";
  await api(harness.base, "/api/watched", {
    method: "POST",
    user: ALICE,
    body: {
      type: "series",
      id: local,
      scope: "season",
      season: 1,
      watched: true,
      episodes: [{ season: 1, episode: 1 }],
    },
  });
  harness.linkedProviders.length = 0;
  await api(harness.base, "/api/watched", {
    method: "POST",
    user: BOB,
    body: { type: "movie", id: "tt10", scope: "title", watched: true },
  });
  assert.deepEqual(harness.data(ALICE).trackerOutbox ?? {}, {});
  assert.deepEqual(harness.data(BOB).trackerOutbox ?? {}, {});
});

test("a local series resolves season folders and episode files to the unit a play records", async (t) => {
  const harness = await mount([filmLibrary]);
  t.after(harness.close);
  const folder = "lib_00000001/Shows/Local";
  const season = `${folder}/Season 01`;
  const file = `${season}/Local.S01E02.mkv`;
  const episodes = [{ season: 1, episode: 1 }, { season: 1, episode: 2 }];
  harness.units.push({ key: folder, kind: "series", relative: "Shows/Local", sampleFiles: [file] });

  const fromSeason = await api(harness.base, "/api/watched", {
    method: "POST",
    user: ALICE,
    body: { type: "series", id: `local:${season}`, scope: "title", watched: true, episodes },
  });
  assert.equal(fromSeason.status, 200);
  assert.equal((await fromSeason.json() as { id?: string }).id, `local:${season}`);

  const fromFile = await api(harness.base, "/api/watched", {
    method: "POST",
    user: ALICE,
    body: { type: "series", id: `local:${file}`, scope: "episode", season: 1, episode: 2, watched: true, episodes },
  });
  assert.equal(fromFile.status, 200);

  const id = `local:${folder}`;
  assert.equal(watchedItemsOf(harness.data(ALICE))[watchedItemKey("episode", id, 1, 1)]?.played, 1);
  assert.equal(watchedItemsOf(harness.data(ALICE))[watchedItemKey("episode", id, 1, 2)]?.played, 1);

  const read = await api(harness.base, `/api/watched/title/series/${encodeURIComponent(id)}`, { user: ALICE });
  assert.equal(read.status, 200);
  assert.deepEqual((await read.json() as { episodes: Array<{ season: number; episode: number }> }).episodes
    .map(({ season, episode }) => ({ season, episode })), [{ season: 1, episode: 1 }, { season: 1, episode: 2 }]);
});

test("a bound local series writes under the catalogue identity and ignores supplied episodes", async (t) => {
  const harness = await mount([filmLibrary]);
  t.after(harness.close);
  t.after(useWatchMeta());
  const folder = "lib_00000001/Shows/Dark";
  harness.records[folder] = { type: "series", id: "tt1", name: "Show" };
  harness.units.push({
    key: folder,
    kind: "series",
    relative: "Shows/Dark",
    sampleFiles: [`${folder}/S01/Dark.S01E01.mkv`],
  });

  const response = await api(harness.base, "/api/watched", {
    method: "POST",
    user: ALICE,
    body: {
      type: "series",
      id: `local:${folder}`,
      scope: "season",
      season: 1,
      watched: true,
      episodes: [{ season: "ignored" }],
    },
  });

  assert.equal(response.status, 200);
  for (const episode of [1, 2, 3]) {
    assert.equal(watchedItemsOf(harness.data(ALICE))[watchedItemKey("episode", "tt1", 1, episode)]?.played, 1);
  }
  assert.equal(watchedItemsOf(harness.data(ALICE))[watchedItemKey("episode", "tt1", 9, 9)], undefined);
  const read = await api(harness.base, "/api/watched/title/series/tt1", { user: ALICE });
  const body = await read.json() as { id: string; episodes: Array<{ season: number; episode: number }> };
  assert.equal(body.id, "tt1");
  assert.deepEqual(body.episodes.map(({ season, episode }) => ({ season, episode })), [
    { season: 1, episode: 1 },
    { season: 1, episode: 2 },
    { season: 1, episode: 3 },
  ]);
});

test("a bound local series keeps a new pointer under the binding's own id", async (t) => {
  const harness = await mount([filmLibrary]);
  t.after(harness.close);
  t.after(useWatchMeta());
  const folder = "lib_00000001/Shows/Matrix";
  harness.records[folder] = { type: "series", id: "tmdb:603", name: "Show" };
  harness.units.push({ key: folder, kind: "series", relative: "Shows/Matrix", sampleFiles: [`${folder}/S01E01.mkv`] });

  const response = await api(harness.base, "/api/watched", {
    method: "POST",
    user: ALICE,
    body: { type: "series", id: `local:${folder}`, scope: "season", season: 1, watched: true },
  });

  assert.equal(response.status, 200);
  assert.equal(watchedItemsOf(harness.data(ALICE))[watchedItemKey("episode", "tt0133093", 1, 1)]?.played, 1);
  // A play of the file keeps the pointer under the binding's id, so the mark must too.
  assert.deepEqual(Object.keys(harness.data(ALICE).watchedSeries ?? {}), ["tmdb:603"]);
});

test("a numbered file bound to a film has no series history of its own", async (t) => {
  const harness = await mount([filmLibrary]);
  t.after(harness.close);
  const folder = "lib_00000001/Shows/Mixed";
  const file = `${folder}/Mixed S01E02.mkv`;
  harness.records[folder] = { type: "series", id: "tt1", name: "Show" };
  harness.records[file] = { type: "movie", id: "tt2", name: "Film" };
  harness.units.push({ key: folder, kind: "series", relative: "Shows/Mixed", sampleFiles: [file] });

  const read = await api(harness.base, `/api/watched/title/series/${encodeURIComponent(`local:${file}`)}`, { user: ALICE });
  assert.deepEqual(await read.json(), { enabled: false });
  const marked = await api(harness.base, "/api/watched", {
    method: "POST",
    user: ALICE,
    body: { type: "series", id: `local:${file}`, scope: "episode", season: 1, episode: 2, watched: true, episodes: [{ season: 1, episode: 2 }] },
  });
  assert.equal(marked.status, 400);
  assert.deepEqual(watchedItemsOf(harness.data(ALICE)), {});
});

test("a file bound on its own with no covering unit marks its title as a play does", async (t) => {
  const harness = await mount([filmLibrary]);
  t.after(harness.close);
  t.after(useWatchMeta());
  const file = "lib_00000001/Loose/Show S01E02.mkv";
  harness.records[file] = { type: "series", id: "tt1", name: "Show", season: 1, episode: 2 };

  const marked = await api(harness.base, "/api/watched", {
    method: "POST",
    user: ALICE,
    body: { type: "series", id: `local:${file}`, scope: "episode", season: 1, episode: 2, watched: true },
  });

  assert.equal(marked.status, 200);
  assert.equal(watchedItemsOf(harness.data(ALICE))[watchedItemKey("episode", "tt1", 1, 2)]?.played, 1);
  assert.equal(Object.keys(watchedItemsOf(harness.data(ALICE))).some((key) => key.includes("local:")), false);
});

test("a library season list never moves the pointer past an episode marked unwatched before it", async (t) => {
  const harness = await mount([filmLibrary]);
  t.after(harness.close);
  const folder = "lib_00000001/Shows/Gaps";
  harness.units.push({ key: folder, kind: "series", relative: "Shows/Gaps", sampleFiles: [`${folder}/Gaps S01E03.mkv`] });
  const id = `local:${folder}`;
  const all = [{ season: 1, episode: 1 }, { season: 1, episode: 2 }, { season: 1, episode: 3 }];
  const unmarked = await api(harness.base, "/api/watched", {
    method: "POST",
    user: ALICE,
    body: { type: "series", id, scope: "episode", season: 1, episode: 1, watched: false, episodes: all },
  });
  assert.equal(unmarked.status, 200);

  // A detail that holds only the third file sends only it.
  const marked = await api(harness.base, "/api/watched", {
    method: "POST",
    user: ALICE,
    body: { type: "series", id, scope: "season", season: 1, watched: true, episodes: [{ season: 1, episode: 3 }] },
  });

  assert.equal(marked.status, 200);
  assert.equal(watchedItemsOf(harness.data(ALICE))[watchedItemKey("episode", id, 1, 3)]?.played, 1);
  assert.equal(harness.data(ALICE).watchedSeries?.[id], undefined);
});

test("an unbound local film has no watch history", async (t) => {
  const harness = await mount([filmLibrary]);
  t.after(harness.close);
  const id = "local:lib_00000001/Films/Loose.mkv";

  const read = await api(harness.base, `/api/watched/title/movie/${encodeURIComponent(id)}`, { user: ALICE });
  assert.deepEqual(await read.json(), { enabled: false });

  const marked = await api(harness.base, "/api/watched", {
    method: "POST",
    user: ALICE,
    body: { type: "movie", id, scope: "title", watched: true },
  });
  assert.equal(marked.status, 400);
  assert.equal((await marked.json() as { messageKey?: string }).messageKey, "err.invalidRequest");
  assert.deepEqual(watchedItemsOf(harness.data(ALICE)), {});
});

test("a local title in a library the account cannot see is not found and writes nothing", async (t) => {
  const hidden: LibraryRecord = {
    id: "lib_00000003",
    name: "Hidden",
    type: "mixed",
    root: "/media/hidden",
    enabled: true,
    order: 0,
    addedAt: "",
    writeArtwork: false,
  };
  const harness = await mount([hidden]);
  t.after(harness.close);
  const id = "local:lib_00000003/Shows/Secret";

  const read = await api(harness.base, `/api/watched/title/series/${encodeURIComponent(id)}`, { user: ALICE });
  assert.equal(read.status, 400);
  assert.equal((await read.json() as { messageKey?: string }).messageKey, "err.invalidPath");

  const marked = await api(harness.base, "/api/watched", {
    method: "POST",
    user: ALICE,
    body: { type: "series", id, scope: "title", watched: true, episodes: [{ season: 1, episode: 1 }] },
  });
  assert.equal(marked.status, 400);
  assert.equal((await marked.json() as { messageKey?: string }).messageKey, "err.invalidPath");
  assert.deepEqual(watchedItemsOf(harness.data(ALICE)), {});
  assert.equal(harness.updates, 0);
});

test("POST /api/watched rejects catalogue episode overrides and invalid requests", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  t.after(useWatchMeta());

  const invalidBodies: unknown[] = [
    { type: "movie", id: "tt9", scope: "episode", season: 0, episode: 0, watched: true },
    { type: "series", id: "tt1", scope: "episode", season: -1, episode: 1, watched: true },
    { type: "series", id: "tt1", scope: "upTo", season: 1, watched: true },
    { type: "series", id: "tt1", scope: "title", watched: "yes" },
    { type: "series", id: "tt1", scope: "title", watched: true, episodes: [] },
    { type: "series", id: "tt1", scope: "title", watched: true, episodes: Array.from({ length: 5_001 }, () => 0) },
  ];
  for (const body of invalidBodies) {
    const response = await api(harness.base, "/api/watched", { method: "POST", user: ALICE, body });
    assert.equal(response.status, 400);
    assert.equal((await response.json() as { messageKey?: string }).messageKey, "err.invalidRequest");
  }

  harness.watchHistoryEnabled = false;
  const disabled = await api(harness.base, "/api/watched", {
    method: "POST",
    user: ALICE,
    body: { type: "movie", id: "tt9", scope: "title", watched: true },
  });
  assert.equal(disabled.status, 400);
  assert.equal((await disabled.json() as { messageKey?: string }).messageKey, "err.invalidRequest");
});

test("finishing a movie known only by its TMDB id writes a durable watched title", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const response = await api(harness.base, "/api/progress", {
    method: "POST", user: ALICE,
    body: { key: "movie:tmdb:11", position: 95, duration: 100, title: "Direct" },
  });

  assert.equal(response.status, 204);
  assert.deepEqual(harness.data(ALICE).progress, {});
  assert.equal("movie:tmdb:11" in harness.data(ALICE).watchedTitles, true);
});

test("finishing a library file bound to a movie writes its watched title", async (t) => {
  const harness = await mount([filmLibrary]);
  t.after(harness.close);
  bindFilm(harness);

  const response = await api(harness.base, "/api/progress", {
    method: "POST", user: ALICE,
    body: { key: `file:${FILM_FILE}`, path: FILM_FILE, title: "Heat", position: 95, duration: 100 },
  });

  assert.equal(response.status, 204);
  assert.equal("movie:tt9" in harness.data(ALICE).watchedTitles, true);
});

test("a non-finishing movie report and a finished episode write no watched title", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  await api(harness.base, "/api/progress", {
    method: "POST", user: ALICE,
    body: { key: "movie:tt9", position: 50, duration: 100, title: "Heat" },
  });
  await api(harness.base, "/api/progress", {
    method: "POST", user: ALICE,
    body: { key: "series:tt5:1:2", position: 95, duration: 100, title: "Dark", series: { id: "tt5", name: "Dark", season: 1, episode: 2 } },
  });

  assert.deepEqual(harness.data(ALICE).watchedTitles, {});
});

test("clearing watch history also clears watched titles", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.data(ALICE).watchedTitles = { "movie:tt9": { finishedAt: "2026-01-01T00:00:00.000Z" } };

  const response = await api(harness.base, "/api/progress", { method: "DELETE", user: ALICE });
  assert.equal(response.status, 204);
  assert.deepEqual(harness.data(ALICE).watchedTitles, {});
});

test("watched titles keep the newest two thousand finishes", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.data(ALICE).watchedTitles = Object.fromEntries(Array.from({ length: 2_000 }, (_, index) => [
    `movie:tt${1_000_000 + index}`,
    { finishedAt: new Date(Date.UTC(2020, 0, 1) + index * 1_000).toISOString() },
  ]));

  await api(harness.base, "/api/progress", {
    method: "POST", user: ALICE,
    body: { key: "movie:tt9", position: 95, duration: 100, title: "Heat" },
  });

  const watched = harness.data(ALICE).watchedTitles;
  assert.equal(Object.keys(watched).length, 2_000);
  assert.equal("movie:tt9" in watched, true);
  assert.equal("movie:tt1000000" in watched, false, "the oldest finish is dropped");
});

test("periodic progress is deferred, unchanged reports are ignored, and a final report is immediate", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const report = { key: "movie:tt1", position: 120, duration: 3600, title: "Heat", path: "Films/Heat.mkv", poster: "heat.jpg" };

  await api(harness.base, "/api/progress", { method: "POST", user: ALICE, body: report });
  assert.equal(harness.deferredUpdates, 1);
  assert.equal(harness.updates, 0);
  const firstSavedAt = (harness.data(ALICE).progress["movie:tt1"] as StoredProgress).updatedAt;

  await api(harness.base, "/api/progress", { method: "POST", user: ALICE, body: { ...report, position: report.position + 0.5 } });
  assert.equal(harness.deferredUpdates, 1, "a sub-second position change writes nothing");
  assert.equal((harness.data(ALICE).progress["movie:tt1"] as StoredProgress).updatedAt, firstSavedAt);

  await api(harness.base, "/api/progress", { method: "POST", user: ALICE, body: { ...report, position: 130, final: true } });
  assert.equal(harness.updates, 1, "the last report of a playback writes immediately");
  assert.equal(harness.deferredUpdates, 1);
  assert.equal((harness.data(ALICE).progress["movie:tt1"] as StoredProgress).position, 130);
});

test("progress route write counts come from the state writer", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "personal-progress-writes-"));
  let writes = 0;
  const store = new Store(directory, path.join(directory, "downloads"), {
    writeState: async (file, data) => {
      writes += 1;
      await writeFile(file, data, { mode: 0o600 });
    },
  });
  await store.load();
  writes = 0;
  const harness = await mount([], store);
  t.after(async () => {
    await harness.close();
    await rm(directory, { recursive: true, force: true });
  });
  const report = { key: "movie:tt1", position: 120, duration: 3600, title: "Heat" };

  await api(harness.base, "/api/progress", { method: "POST", user: ALICE, body: report });
  assert.equal(writes, 0, "a periodic report is not written immediately");
  await store.flush();
  assert.equal(writes, 1);

  await api(harness.base, "/api/progress", { method: "POST", user: ALICE, body: { ...report, position: 120.5 } });
  await store.flush();
  assert.equal(writes, 1, "an unchanged position causes no state write");

  await api(harness.base, "/api/progress", { method: "POST", user: ALICE, body: { ...report, position: 121 } });
  await store.flush();
  assert.equal(writes, 2, "a changed position owes a deferred write");

  await api(harness.base, "/api/progress", { method: "POST", user: ALICE, body: { ...report, position: 122, final: true } });
  assert.equal(writes, 3, "a final report writes before answering");
});

test("an unchanged final progress report flushes a deferred position before answering", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "personal-progress-final-"));
  const store = new Store(directory, path.join(directory, "downloads"));
  await store.load();
  const harness = await mount([], store);
  t.after(async () => {
    await harness.close();
    await rm(directory, { recursive: true, force: true });
  });
  const report = { key: "movie:tt1", position: 120, duration: 3600, title: "Heat" };

  await api(harness.base, "/api/progress", { method: "POST", user: ALICE, body: report });
  await api(harness.base, "/api/progress", { method: "POST", user: ALICE, body: { ...report, final: true } });

  const saved = JSON.parse(await readFile(path.join(directory, "state.json"), "utf8")) as {
    userData?: Record<string, { progress?: Record<string, { position?: number }> }>;
  };
  assert.equal(saved.userData?.[ALICE]?.progress?.["movie:tt1"]?.position, 120);
});

test("an unchanged final progress report answers with the failure when the disk refuses it", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "personal-progress-final-fail-"));
  let fail = false;
  const store = new Store(directory, path.join(directory, "downloads"), {
    writeState: async (file, data) => {
      if (fail) throw new Error("disk unavailable");
      await writeFile(file, data, { mode: 0o600 });
    },
  });
  await store.load();
  const harness = await mount([], store);
  t.after(async () => {
    await harness.close();
    await rm(directory, { recursive: true, force: true });
  });
  const report = { key: "movie:tt1", position: 120, duration: 3600, title: "Heat" };

  await api(harness.base, "/api/progress", { method: "POST", user: ALICE, body: report });
  fail = true;
  const response = await api(harness.base, "/api/progress", { method: "POST", user: ALICE, body: { ...report, final: true } });
  assert.notEqual(response.status, 204, "a final report the disk refused is not reported as saved");
  assert.equal(response.status >= 400, true, String(response.status));
  fail = false;
});

test("two concurrent final reports never confirm a position the disk refused", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "personal-progress-final-race-"));
  // The first write is held until the second request is in, and then refused.
  let failNext = false;
  let entered!: () => void;
  const writing = new Promise<void>((resolve) => { entered = resolve; });
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  const store = new Store(directory, path.join(directory, "downloads"), {
    writeState: async (file, data) => {
      if (failNext) {
        failNext = false;
        entered();
        await released;
        throw new Error("disk unavailable");
      }
      await writeFile(file, data, { mode: 0o600 });
    },
  });
  await store.load();
  const harness = await mount([], store);
  t.after(async () => {
    await harness.close();
    await rm(directory, { recursive: true, force: true });
  });
  const report = { key: "movie:tt1", position: 120, duration: 3600, title: "Heat", final: true };

  failNext = true;
  const first = api(harness.base, "/api/progress", { method: "POST", user: ALICE, body: report });
  await writing;
  // The first position is in memory and its write is on its way: the second sees the same one.
  const second = api(harness.base, "/api/progress", { method: "POST", user: ALICE, body: report });
  await new Promise((resolve) => setTimeout(resolve, 100));
  release();
  const responses = await Promise.all([first, second]);
  const saved = JSON.parse(await readFile(path.join(directory, "state.json"), "utf8").catch(() => "{}")) as {
    userData?: Record<string, { progress?: Record<string, { position?: number }> }>;
  };
  const onDisk = saved.userData?.[ALICE]?.progress?.["movie:tt1"]?.position;
  for (const response of responses) {
    if (response.status === 204) assert.equal(onDisk, 120, "a 204 means the position is on disk");
  }
  assert.equal(responses.some((response) => response.status !== 204), true, "the refused write is reported");
});

test("an unchanged periodic progress report causes no write", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "personal-progress-periodic-"));
  let writes = 0;
  const store = new Store(directory, path.join(directory, "downloads"), {
    writeState: async (file, data) => {
      writes += 1;
      await writeFile(file, data, { mode: 0o600 });
    },
  });
  await store.load();
  const harness = await mount([], store);
  t.after(async () => {
    await harness.close();
    await rm(directory, { recursive: true, force: true });
  });
  const report = { key: "movie:tt1", position: 120, duration: 3600, title: "Heat" };

  await api(harness.base, "/api/progress", { method: "POST", user: ALICE, body: report });
  await api(harness.base, "/api/progress", { method: "POST", user: ALICE, body: report });

  assert.equal(writes, 0, "neither periodic report writes before its delay");
  assert.equal(harness.deferredUpdates, 1, "the unchanged report does not add another deferred change");
  await store.flush();
  assert.equal(writes, 1, "only the original deferred position is written");
});

const SOURCE_KEY = "t:0123456789abcdef01234567";

test("POST /api/progress keeps the source the position was played from, and every read hands it back", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const response = await api(harness.base, "/api/progress", {
    method: "POST", user: ALICE,
    body: { key: FILM_KEY, position: 120, duration: 3600, title: "Heat", stableKey: SOURCE_KEY },
  });

  assert.equal(response.status, 204);
  assert.equal((harness.data(ALICE).progress[FILM_KEY] as StoredProgress).stableKey, SOURCE_KEY);

  const read = await api(harness.base, `/api/progress/${encodeURIComponent(FILM_KEY)}`, { user: ALICE });
  assert.equal(read.status, 200);
  assert.equal(((await read.json()) as StoredProgress).stableKey, SOURCE_KEY);
  const listed = await (await api(harness.base, "/api/progress", { user: ALICE })).json() as StoredProgress[];
  assert.equal(listed[0]!.stableKey, SOURCE_KEY);
});

test("a write that names another source stops claiming the file the title used to play from", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.data(ALICE).progress = {
    [FILM_KEY]: {
      position: 60, duration: 3600, title: "Heat", path: FILM_FILE,
      stableKey: `f:${"a".repeat(24)}`, updatedAt: "2024-01-01T00:00:00.000Z",
    },
  };

  const response = await api(harness.base, "/api/progress", {
    method: "POST", user: ALICE,
    body: { key: FILM_KEY, position: 120, duration: 3600, title: "Heat", stableKey: SOURCE_KEY },
  });

  assert.equal(response.status, 204);
  const stored = harness.data(ALICE).progress[FILM_KEY] as StoredProgress;
  assert.equal(stored.stableKey, SOURCE_KEY, "the row now names the source it is played from");
  assert.equal(stored.path, undefined, "and no longer claims the library file it came from");
});

test("an online source takes a row over from a library file", async (t) => {
  const ONLINE_KEY = `o:${"b".repeat(24)}`;
  const harness = await mount();
  t.after(harness.close);
  harness.data(ALICE).progress = {
    [FILM_KEY]: {
      position: 60, duration: 3600, title: "Heat", path: FILM_FILE,
      stableKey: `f:${"a".repeat(24)}`, updatedAt: "2024-01-01T00:00:00.000Z",
    },
  };

  const response = await api(harness.base, "/api/progress", {
    method: "POST", user: ALICE,
    body: { key: FILM_KEY, position: 120, duration: 3600, title: "Heat", stableKey: ONLINE_KEY },
  });

  assert.equal(response.status, 204);
  const stored = harness.data(ALICE).progress[FILM_KEY] as StoredProgress;
  assert.equal(stored.stableKey, ONLINE_KEY, "the row now names the source it is played from");
  assert.equal(stored.path, undefined, "and no longer claims the library file it came from");
});

test("a file played without a source key names the file, never the source it was played from before", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.data(ALICE).progress = {
    [FILM_KEY]: { position: 60, duration: 3600, title: "Heat", stableKey: SOURCE_KEY, updatedAt: "2024-01-01T00:00:00.000Z" },
  };
  // A client that plays the file names it by its path alone, as a Continue card on the TV does.
  await api(harness.base, "/api/progress", {
    method: "POST", user: ALICE, body: { key: FILM_KEY, position: 120, duration: 3600, title: "Heat", path: FILM_FILE },
  });
  const stored = harness.data(ALICE).progress[FILM_KEY] as StoredProgress;
  assert.match(stored.stableKey ?? "", /^f:[0-9a-f]{24}$/, "the row names the file as its source");
  assert.notEqual(stored.stableKey, SOURCE_KEY);
  assert.ok(stored.path, "and keeps the file to return to");
});

test("a media-server version written without a source key names that version", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.data(ALICE).progress = {
    [FILM_KEY]: { position: 60, duration: 3600, title: "Heat", path: FILM_FILE, stableKey: SOURCE_KEY, updatedAt: "2024-01-01T00:00:00.000Z" },
  };
  await api(harness.base, "/api/progress", {
    method: "POST", user: ALICE,
    body: { key: FILM_KEY, position: 120, duration: 3600, title: "Heat", remote: { libraryId: "rlib_a", itemId: "1", mediaSourceId: "ms1" } },
  });
  const stored = harness.data(ALICE).progress[FILM_KEY] as StoredProgress;
  assert.match(stored.stableKey ?? "", /^m:[0-9a-f]{24}$/);
  assert.equal(stored.path, undefined, "the library file is no longer the way back");
});

test("a row that names another source than the file it holds is read without that file", async (t) => {
  const harness = await mount([filmLibrary]);
  t.after(harness.close);
  // Stored before every write named its source: the file and an addon answer disagree.
  harness.data(ALICE).progress = {
    [FILM_KEY]: { position: 60, duration: 3600, title: "Heat", path: FILM_FILE, stableKey: SOURCE_KEY, updatedAt: "2024-01-01T00:00:00.000Z" },
  };
  const listed = await (await api(harness.base, "/api/progress", { user: ALICE })).json() as StoredProgress[];
  assert.equal(listed[0]!.path, undefined);
  assert.equal(listed[0]!.stableKey, SOURCE_KEY);
  const read = await (await api(harness.base, `/api/progress/${encodeURIComponent(FILM_KEY)}`, { user: ALICE })).json() as StoredProgress;
  assert.equal(read.path, undefined);
});

test("an invalid stable key stores none and leaves the write as it was", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.data(ALICE).progress = {
    [FILM_KEY]: {
      position: 60, duration: 3600, title: "Heat", path: FILM_FILE,
      stableKey: SOURCE_KEY, updatedAt: "2024-01-01T00:00:00.000Z",
    },
  };

  await api(harness.base, "/api/progress", {
    method: "POST", user: ALICE,
    body: { key: FILM_KEY, position: 120, duration: 3600, title: "Heat", stableKey: `x:${"a".repeat(24)}` },
  });
  const kept = harness.data(ALICE).progress[FILM_KEY] as StoredProgress;
  assert.equal(kept.stableKey, SOURCE_KEY, "the source the row already named is kept");
  assert.equal(kept.path, FILM_FILE, "and the path it held stays, exactly as before");

  await api(harness.base, "/api/progress", {
    method: "POST", user: ALICE,
    body: { key: "movie:tt10", position: 120, duration: 3600, title: "Ronin", stableKey: "not-a-handle" },
  });
  const fresh = harness.data(ALICE).progress["movie:tt10"] as StoredProgress;
  assert.equal("stableKey" in fresh, false, "a malformed handle is never stored");
});

test("POST /api/progress is refused without a user, the way dataOf refuses", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const response = await api(harness.base, "/api/progress", { method: "POST", body: { key: "movie:tt1", position: 10, duration: 100 } });

  assert.equal(response.status, 401);
  assert.equal((await response.json() as { code?: string }).code, "AUTH_REQUIRED");
  assert.deepEqual(harness.data(ALICE).progress, {});
});

test("POST /api/progress is a no-op when the caller's own trackProgress is off", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.data(BOB).prefs = { trackProgress: false };

  const response = await api(harness.base, "/api/progress", {
    method: "POST", user: BOB, body: { key: "movie:tt1", position: 120, duration: 3600, title: "Heat" },
  });

  assert.equal(response.status, 204);
  assert.deepEqual(harness.data(BOB).progress, {}, "the instance keeps tracking on; the person's preference decides");
  assert.deepEqual(harness.prefsAsked, [BOB], "the flag is read through prefsOf");
});

test("DELETE /api/progress/:key removes one key and leaves the rest", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.data(ALICE).progress = {
    "movie:tt1": { position: 60, duration: 600, title: "Heat", updatedAt: "2024-01-01T00:00:00.000Z" },
    "movie:tt2": { position: 30, duration: 600, title: "Ronin", updatedAt: "2024-01-02T00:00:00.000Z" },
  };

  const response = await api(harness.base, "/api/progress/movie:tt1", { method: "DELETE", user: ALICE });

  assert.equal(response.status, 204);
  assert.deepEqual(Object.keys(harness.data(ALICE).progress), ["movie:tt2"]);
  assert.deepEqual(harness.data(BOB).progress, {});
});

test("DELETE /api/progress/:key?unwatched=1 marks a film unwatched through every alias", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.data(ALICE).progress = {
    "movie:tmdb:603": { position: 60, duration: 600, title: "The Matrix", updatedAt: "2024-01-01T00:00:00.000Z" },
  };
  harness.data(ALICE).watched = {
    [watchedItemKey("movie", "tt0133093", 0, 0)]: {
      played: 1,
      plays: 1,
      origin: "manual",
      updatedAt: "2024-01-01T00:00:00.000Z",
    },
  };
  harness.data(ALICE).watchedTitles = {
    "movie:tt0133093": { finishedAt: "2024-01-01T00:00:00.000Z" },
  };

  const response = await api(harness.base, "/api/progress/movie:tmdb:603?unwatched=1", { method: "DELETE", user: ALICE });

  assert.equal(response.status, 204);
  assert.deepEqual(harness.data(ALICE).progress, {});
  assert.equal(watchedItemsOf(harness.data(ALICE))[watchedItemKey("movie", "tt0133093", 0, 0)]?.played, 0);
  assert.deepEqual(harness.data(ALICE).watchedTitles, {});
});

test("a mark taken off with the position is taken off at the media servers too", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const film = { type: "movie", ids: ["tt0133093", "tmdb:603"], episodes: [], watched: false, userId: ALICE };
  const part = { type: "series", ids: ["tt1"], episodes: ["2:3"], watched: false, userId: ALICE };
  await api(harness.base, "/api/progress/movie:tmdb:603?unwatched=1", { method: "DELETE", user: ALICE });
  assert.deepEqual(harness.notedMarks, [film]);
  await api(harness.base, "/api/progress/forget", { method: "POST", user: ALICE, body: { keys: ["movie:tmdb:603", "series:tt1:2:3"], unwatched: true } });
  assert.deepEqual(harness.notedMarks.slice(1), [film, part]);
  await api(harness.base, "/api/progress/series:tt1:2:3", { method: "DELETE", user: ALICE });
  assert.equal(harness.notedMarks.length, 3, "a forgotten position is no mark");
});

test("DELETE /api/progress/:key?unwatched=1 marks the series episode named by the key unwatched", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.data(ALICE).progress = {
    "series:tt1:2:3": {
      position: 60,
      duration: 600,
      title: "Show · Three",
      series: { id: "tt1", name: "Show", season: 2, episode: 3 },
      updatedAt: "2024-01-01T00:00:00.000Z",
    },
  };
  harness.data(ALICE).watched = {
    [watchedItemKey("episode", "tt1", 2, 3)]: {
      played: 1,
      plays: 1,
      origin: "manual",
      updatedAt: "2024-01-01T00:00:00.000Z",
    },
  };

  const response = await api(harness.base, "/api/progress/series:tt1:2:3?unwatched=1", { method: "DELETE", user: ALICE });

  assert.equal(response.status, 204);
  assert.deepEqual(harness.data(ALICE).progress, {});
  assert.equal(watchedItemsOf(harness.data(ALICE))[watchedItemKey("episode", "tt1", 2, 3)]?.played, 0);
});

test("POST /api/progress/forget with unwatched marks each title unwatched; without it keeps the marks", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const seed = () => {
    harness.data(ALICE).progress = {
      "series:tt1:2:3": {
        position: 60,
        duration: 600,
        title: "Show · Three",
        series: { id: "tt1", name: "Show", season: 2, episode: 3 },
        updatedAt: "2024-01-01T00:00:00.000Z",
      },
    };
    harness.data(ALICE).watched = {
      [watchedItemKey("episode", "tt1", 2, 3)]: { played: 1, plays: 1, origin: "manual", updatedAt: "2024-01-01T00:00:00.000Z" },
    };
  };

  seed();
  const removal = await api(harness.base, "/api/progress/forget", { method: "POST", user: ALICE, body: { keys: ["series:tt1:2:3"] } });
  assert.equal(removal.status, 204);
  assert.deepEqual(harness.data(ALICE).progress, {});
  assert.equal(watchedItemsOf(harness.data(ALICE))[watchedItemKey("episode", "tt1", 2, 3)]?.played, 1, "a Home card removal keeps the mark");

  seed();
  const unwatched = await api(harness.base, "/api/progress/forget", {
    method: "POST", user: ALICE, body: { keys: ["series:tt1:2:3"], unwatched: true },
  });
  assert.equal(unwatched.status, 204);
  assert.deepEqual(harness.data(ALICE).progress, {});
  assert.equal(watchedItemsOf(harness.data(ALICE))[watchedItemKey("episode", "tt1", 2, 3)]?.played, 0);
});

test("DELETE /api/progress/:key?unwatched=1 marks an unbound library episode unwatched", async (t) => {
  const harness = await mount([filmLibrary]);
  t.after(harness.close);
  const folder = "lib_00000001/Shows/Local";
  const file = `${folder}/Season 01/Local - S01E03.mp4`;
  harness.units.push({ key: folder, kind: "series", relative: "Shows/Local", sampleFiles: [file] });
  harness.data(ALICE).progress = {
    [`file:${file}`]: { position: 60, duration: 600, title: "Local", path: file, updatedAt: "2024-01-01T00:00:00.000Z" },
  };
  harness.data(ALICE).watched = {
    [watchedItemKey("episode", `local:${folder}`, 1, 3)]: {
      played: 1,
      plays: 1,
      origin: "manual",
      updatedAt: "2024-01-01T00:00:00.000Z",
    },
  };

  const response = await api(harness.base, `/api/progress/${encodeURIComponent(`file:${file}`)}?unwatched=1`, {
    method: "DELETE", user: ALICE,
  });

  assert.equal(response.status, 204);
  assert.deepEqual(harness.data(ALICE).progress, {});
  assert.equal(watchedItemsOf(harness.data(ALICE))[watchedItemKey("episode", `local:${folder}`, 1, 3)]?.played, 0);
});

test("DELETE /api/progress/:key without the flag leaves watched state alone", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.data(ALICE).progress = {
    "movie:tt9": { position: 60, duration: 600, title: "Heat", updatedAt: "2024-01-01T00:00:00.000Z" },
  };

  const response = await api(harness.base, "/api/progress/movie:tt9", { method: "DELETE", user: ALICE });

  assert.equal(response.status, 204);
  assert.deepEqual(harness.data(ALICE).progress, {});
  assert.deepEqual(watchedItemsOf(harness.data(ALICE)), {});
});

test("POST /api/progress/forget removes several keys and their markers in one write", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.data(ALICE).progress = {
    "series:tt1:1:2": { position: 60, duration: 600, title: "Pilot", series: { id: "tt1", name: "Show", season: 1, episode: 2 }, updatedAt: "2024-01-01T00:00:00.000Z" },
    "file:lib_00000002/Shows/01.mkv": { position: 30, duration: 600, title: "Pilot", path: "lib_00000002/Shows/01.mkv", updatedAt: "2024-01-02T00:00:00.000Z" },
    "movie:tt9": { position: 90, duration: 600, title: "Ronin", updatedAt: "2024-01-03T00:00:00.000Z" },
  };
  harness.data(ALICE).watchedSeries = { tt1: { name: "Show", season: 1, episode: 3, updatedAt: "2024-01-04T00:00:00.000Z" } };

  const response = await api(harness.base, "/api/progress/forget", {
    method: "POST", user: ALICE,
    body: { keys: ["series:tt1:1:2", "file:lib_00000002/Shows/01.mkv"] },
  });

  assert.equal(response.status, 204);
  assert.deepEqual(Object.keys(harness.data(ALICE).progress), ["movie:tt9"], "the unrelated movie stays");
  assert.deepEqual(harness.data(ALICE).watchedSeries, {}, "the marker the forgotten show implies goes too");
  assert.equal(harness.updates, 1, "every key is forgotten inside one updateData");
  assert.deepEqual(harness.data(BOB).progress, {}, "and the write is the caller's own");
});

test("POST /api/progress/forget ignores a key that is not stored", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.data(ALICE).progress = { "movie:tt9": { position: 90, duration: 600, title: "Ronin", updatedAt: "2024-01-03T00:00:00.000Z" } };

  const response = await api(harness.base, "/api/progress/forget", { method: "POST", user: ALICE, body: { keys: ["movie:absent"] } });

  assert.equal(response.status, 204);
  assert.deepEqual(Object.keys(harness.data(ALICE).progress), ["movie:tt9"]);
});

test("POST /api/progress/forget refuses more than fifty keys and does nothing for an empty list", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const tooMany = await api(harness.base, "/api/progress/forget", {
    method: "POST", user: ALICE, body: { keys: Array.from({ length: 51 }, (_, index) => `movie:t${index}`) },
  });
  assert.equal(tooMany.status, 400);
  assert.equal((await tooMany.json() as { messageKey?: string }).messageKey, "err.invalidRequest");

  const none = await api(harness.base, "/api/progress/forget", { method: "POST", user: ALICE, body: { keys: [] } });
  assert.equal(none.status, 204);
  assert.equal(harness.updates, 0, "an empty list is a no-op, not a write");
});

const FILM_FILE = "lib_00000001/Films/Heat/Heat.mkv";
const FILM_KEY = "movie:tt9";
/** The library the bound-file tests play from; both accounts may see it. */
const filmLibrary: LibraryRecord = {
  id: "lib_00000001", name: "Films", type: "mixed", root: "/media/films",
  enabled: true, order: 0, addedAt: "", writeArtwork: false, visibleTo: [ALICE, BOB],
};

/** Binds the film's folder the way the library scan does, so a file under it is its title. */
const bindFilm = (harness: Harness): void => {
  harness.records["lib_00000001/Films/Heat"] = { type: "movie", id: "tt9", name: "Heat" };
  harness.units.push({ key: "lib_00000001/Films/Heat", kind: "movie", relative: "Films/Heat", sampleFiles: [FILM_FILE] });
};

const SHOW_FILE = "lib_00000001/Shows/Dark/S01/Dark.S01E02.mkv";
/** One show whose episode file the harness knows, so a starred episode can stand for its show. */
const bindShow = (harness: Harness): void => {
  harness.records["lib_00000001/Shows/Dark"] = { type: "series", id: "tt5", name: "Dark" };
  harness.units.push({ key: "lib_00000001/Shows/Dark", kind: "series", relative: "Shows/Dark", sampleFiles: [SHOW_FILE] });
};

const legacyFilmRow = (position: number, updatedAt: string): StoredProgress =>
  ({ position, duration: 3600, title: "Heat", path: FILM_FILE, updatedAt });

const readProgress = async (harness: Harness, key: string, user = ALICE): Promise<StoredProgress | null> =>
  (await (await api(harness.base, `/api/progress/${encodeURIComponent(key)}`, { user })).json()) as StoredProgress | null;

test("a bound file's position is stored as its title and read back under both keys", async (t) => {
  const harness = await mount([filmLibrary]);
  t.after(harness.close);
  bindFilm(harness);

  const response = await api(harness.base, "/api/progress", {
    method: "POST", user: ALICE,
    body: { key: `file:${FILM_FILE}`, path: FILM_FILE, title: "Heat", position: 120, duration: 3600 },
  });

  assert.equal(response.status, 204);
  assert.deepEqual(Object.keys(harness.data(ALICE).progress), [FILM_KEY], "one title keeps one row");
  const stored = harness.data(ALICE).progress[FILM_KEY] as StoredProgress;
  assert.equal(stored.position, 120);
  assert.equal(stored.path, FILM_FILE, "the title's row keeps the file it was played from");
  assert.equal((await readProgress(harness, `file:${FILM_FILE}`))?.position, 120, "the file key answers the title's row");
  assert.equal((await readProgress(harness, FILM_KEY))?.position, 120);
});

test("a legacy file row is read as its title, and the newest of the two answers", async (t) => {
  const harness = await mount([filmLibrary]);
  t.after(harness.close);
  bindFilm(harness);
  const fileKey = `file:${FILM_FILE}`;

  harness.data(ALICE).progress = { [fileKey]: legacyFilmRow(10, "2024-01-01T00:00:00.000Z") };
  assert.equal((await readProgress(harness, FILM_KEY))?.position, 10, "a row stored before this change is the title's too");

  harness.data(ALICE).progress[FILM_KEY] = legacyFilmRow(20, "2024-01-02T00:00:00.000Z");
  assert.equal((await readProgress(harness, FILM_KEY))?.position, 20, "the newer title row wins");

  harness.data(ALICE).progress[fileKey] = legacyFilmRow(30, "2024-01-03T00:00:00.000Z");
  assert.equal((await readProgress(harness, FILM_KEY))?.position, 30, "a newer legacy row wins too");
});

test("playing a title the catalogue way leaves no legacy file row behind", async (t) => {
  const harness = await mount([filmLibrary]);
  t.after(harness.close);
  bindFilm(harness);
  harness.data(ALICE).progress = { [`file:${FILM_FILE}`]: legacyFilmRow(10, "2024-01-01T00:00:00.000Z") };

  const response = await api(harness.base, "/api/progress", {
    method: "POST", user: ALICE, body: { key: FILM_KEY, title: "Heat", position: 40, duration: 3600 },
  });

  assert.equal(response.status, 204);
  assert.deepEqual(Object.keys(harness.data(ALICE).progress), [FILM_KEY]);
  assert.equal((harness.data(ALICE).progress[FILM_KEY] as StoredProgress).position, 40);
});

test("a file key reads and forgets a title row that names it", async (t) => {
  const harness = await mount([filmLibrary]);
  t.after(harness.close);
  const file = "lib_00000001/Shows/Dark/S01/Dark.S01E01.mkv";
  const fileKey = `file:${file}`;
  harness.records["lib_00000001/Shows/Dark"] = { type: "series", id: "tt5", name: "Dark" };
  harness.units.push({ key: "lib_00000001/Shows/Dark", kind: "series", relative: "Shows/Dark", sampleFiles: [file] });
  // A row keeps the key it was written with when the file moves to another season; only its
  // `path` says which file it came from, and that is what a read through the file key finds.
  harness.data(ALICE).progress = { "series:tt5:3:9": { position: 30, duration: 100, title: "Dark", path: file, updatedAt: "2024-01-03T00:00:00.000Z" } };

  assert.equal((await readProgress(harness, fileKey))?.position, 30, "the row that names the file answers it");

  const removed = await api(harness.base, `/api/progress/${encodeURIComponent(fileKey)}`, { method: "DELETE", user: ALICE });
  assert.equal(removed.status, 204);
  assert.deepEqual(harness.data(ALICE).progress, {}, "forgetting the file forgets the row that names it");
});

test("forgetting either key forgets the title and its legacy row", async (t) => {
  const harness = await mount([filmLibrary]);
  t.after(harness.close);
  bindFilm(harness);
  const fileKey = `file:${FILM_FILE}`;
  const both = () => ({ [fileKey]: legacyFilmRow(10, "2024-01-01T00:00:00.000Z"), [FILM_KEY]: legacyFilmRow(20, "2024-01-02T00:00:00.000Z") });

  harness.data(ALICE).progress = both();
  const removed = await api(harness.base, `/api/progress/${encodeURIComponent(fileKey)}`, { method: "DELETE", user: ALICE });
  assert.equal(removed.status, 204);
  assert.deepEqual(harness.data(ALICE).progress, {});
  assert.equal(await readProgress(harness, fileKey), null);
  assert.equal(await readProgress(harness, FILM_KEY), null);

  harness.data(ALICE).progress = both();
  const forgotten = await api(harness.base, "/api/progress/forget", { method: "POST", user: ALICE, body: { keys: [FILM_KEY] } });
  assert.equal(forgotten.status, 204);
  assert.deepEqual(harness.data(ALICE).progress, {});
  assert.equal(await readProgress(harness, fileKey), null, "the legacy row went with the title");
});

test("a bound episode file writes the show's episode row and leaves the catalogue marker", async (t) => {
  const harness = await mount([filmLibrary]);
  t.after(harness.close);
  const file = "lib_00000001/Shows/Dark/S01/Dark.S01E02.mkv";
  harness.records["lib_00000001/Shows/Dark"] = { type: "series", id: "tt5", name: "Dark" };
  harness.units.push({ key: "lib_00000001/Shows/Dark", kind: "series", relative: "Shows/Dark", sampleFiles: [file] });

  const response = await api(harness.base, "/api/progress", {
    method: "POST", user: ALICE,
    body: { key: `file:${file}`, path: file, title: "Dark · Episode Two", position: 120, duration: 2400 },
  });

  assert.equal(response.status, 204);
  assert.deepEqual(Object.keys(harness.data(ALICE).progress), ["series:tt5:1:2"]);
  assert.deepEqual((harness.data(ALICE).progress["series:tt5:1:2"] as StoredProgress).series,
    { id: "tt5", name: "Dark", season: 1, episode: 2 }, "the binding names the show");

  const finished = await api(harness.base, "/api/progress", {
    method: "POST", user: ALICE, body: { key: `file:${file}`, path: file, title: "Dark · Episode Two", position: 95, duration: 100 },
  });
  assert.equal(finished.status, 204);
  assert.deepEqual(harness.data(ALICE).progress, {}, "a finished episode keeps no row of its own");

  const catalogue = await api(harness.base, "/api/progress", {
    method: "POST", user: BOB,
    body: { key: "series:tt5:1:2", title: "Dark · Episode Two", position: 95, duration: 100, series: { id: "tt5", name: "Dark", season: 1, episode: 2 } },
  });
  assert.equal(catalogue.status, 204);
  const fromFile = harness.data(ALICE).watchedSeries?.tt5;
  const fromCatalogue = harness.data(BOB).watchedSeries?.tt5;
  assert.ok(fromFile && fromCatalogue);
  assert.deepEqual(
    { ...fromFile, updatedAt: "" },
    { ...fromCatalogue, updatedAt: "" },
    "the file's episode leaves the marker a catalogue episode leaves",
  );
});

test("a finished shuffle episode leaves the watched marker untouched", async (t) => {
  const harness = await mount([filmLibrary]);
  t.after(harness.close);
  const file = "lib_00000001/Shows/Dark/S01/Dark.S01E10.mkv";
  harness.records["lib_00000001/Shows/Dark"] = { type: "series", id: "tt5", name: "Dark" };
  harness.units.push({ key: "lib_00000001/Shows/Dark", kind: "series", relative: "Shows/Dark", sampleFiles: [file] });
  const marker = { name: "Dark", season: 1, episode: 3, updatedAt: "2024-01-04T00:00:00.000Z" };
  harness.data(ALICE).watchedSeries = { tt5: marker };

  const shuffled = await api(harness.base, "/api/progress", {
    method: "POST", user: ALICE,
    body: { key: `file:${file}`, path: file, title: "Dark · Ten", position: 95, duration: 100, shuffle: true },
  });
  assert.equal(shuffled.status, 204);
  assert.deepEqual(harness.data(ALICE).watchedSeries, { tt5: marker });

  const ordinary = await api(harness.base, "/api/progress", {
    method: "POST", user: BOB,
    body: { key: `file:${file}`, path: file, title: "Dark · Ten", position: 95, duration: 100 },
  });
  assert.equal(ordinary.status, 204);
  assert.equal((harness.data(BOB).watchedSeries?.tt5 as WatchedMarker | undefined)?.episode, 10);
});

test("an unbound file keeps its own file key", async (t) => {
  const harness = await mount([filmLibrary]);
  t.after(harness.close);
  const key = "file:lib_00000001/Films/Loose.mkv";

  assert.equal((await api(harness.base, "/api/progress", {
    method: "POST", user: ALICE, body: { key, path: "lib_00000001/Films/Loose.mkv", title: "Loose", position: 120, duration: 2400 },
  })).status, 204);

  assert.deepEqual(Object.keys(harness.data(ALICE).progress), [key]);
  assert.equal((await readProgress(harness, key))?.position, 120);
  assert.equal((await api(harness.base, `/api/progress/${encodeURIComponent(key)}`, { method: "DELETE", user: ALICE })).status, 204);
  assert.deepEqual(harness.data(ALICE).progress, {});
});

test("an unbound series remembers its last finished episode", async (t) => {
  const harness = await mount([filmLibrary]);
  t.after(harness.close);
  metaLookups = [];
  const folder = "lib_00000001/Shows/Local";
  const file = (episode: number) => `${folder}/Season 01/Local - S01E0${episode}.mp4`;
  harness.units.push({
    key: folder,
    kind: "series",
    relative: "Shows/Local",
    sampleFiles: [1, 2, 3, 4, 5].map(file),
  });
  const markerId = `local:${folder}`;

  const finished = await api(harness.base, "/api/progress", {
    method: "POST",
    user: ALICE,
    body: { key: `file:${file(3)}`, position: 95, duration: 100, poster: "local-poster.jpg" },
  });
  assert.equal(finished.status, 204);
  const marker = harness.data(ALICE).watchedSeries?.[markerId] as WatchedMarker;
  assert.equal(marker.name, "Local");
  assert.equal(marker.season, 1);
  assert.equal(marker.episode, 3);
  assert.equal(marker.poster, "local-poster.jpg");
  assert.equal(typeof marker.updatedAt, "string");
  assert.deepEqual(harness.data(ALICE).progress, {});

  const first = await readProgress(harness, `file:${file(1)}`);
  assert.deepEqual(
    { position: first?.position, duration: first?.duration, title: first?.title, path: first?.path, updatedAt: first?.updatedAt },
    { position: 1, duration: 1, title: "Local", path: file(1), updatedAt: marker.updatedAt },
  );
  assert.equal((await readProgress(harness, `file:${file(3)}`))?.position, 1);
  assert.equal(await readProgress(harness, `file:${file(4)}`), null);

  await api(harness.base, "/api/progress", {
    method: "POST", user: ALICE, body: { key: `file:${file(1)}`, position: 95, duration: 100 },
  });
  assert.equal((harness.data(ALICE).watchedSeries?.[markerId] as WatchedMarker).episode, 3, "an earlier finish does not move the marker");
  await api(harness.base, "/api/progress", {
    method: "POST", user: ALICE, body: { key: `file:${file(5)}`, position: 95, duration: 100, shuffle: true },
  });
  assert.equal((harness.data(ALICE).watchedSeries?.[markerId] as WatchedMarker).episode, 3, "a shuffle leaves the marker");
  await api(harness.base, "/api/progress", {
    method: "POST", user: ALICE, body: { key: `file:${file(2)}`, position: 40, duration: 100 },
  });
  assert.equal((harness.data(ALICE).watchedSeries?.[markerId] as WatchedMarker).episode, 3, "a mid-play report leaves the marker");

  const list = await api(harness.base, "/api/progress", { user: ALICE });
  const rows = await list.json() as Array<{ pending?: true }>;
  assert.equal(rows.some((row) => row.pending === true), false, "a local marker never becomes a pending episode row");
  assert.deepEqual(metaLookups, [], "a local marker never asks the catalogue for a next episode");
});

test("opening the next episode for a moment does not lose the show", async (t) => {
  const harness = await mount([filmLibrary]);
  t.after(harness.close);
  const report = (episode: number, position: number) => api(harness.base, "/api/progress", {
    method: "POST", user: ALICE,
    body: { key: `series:tt0000001:1:${episode}`, position, duration: 3_000, title: "Show", series: { id: "tt0000001", name: "Show", season: 1, episode } },
  });
  await report(3, 2_990);
  assert.equal((harness.data(ALICE).watchedSeries?.tt0000001 as WatchedMarker).episode, 3);
  await report(4, 5);
  assert.equal((harness.data(ALICE).watchedSeries?.tt0000001 as WatchedMarker | undefined)?.episode, 3, "the next episode is still offered");
  await report(4, 600);
  assert.equal(harness.data(ALICE).watchedSeries?.tt0000001, undefined, "a real start takes the place of the offer");
  await report(4, 5);
  assert.equal((harness.data(ALICE).progress["series:tt0000001:1:4"] as { position: number }).position, 600, "started over and left again");
});

test("a show is taken for finished only when its own listing ends", async (t) => {
  const harness = await mount([filmLibrary]);
  t.after(harness.close);
  t.after(() => { metaAnswer = null; });
  const marker = { name: "Show", season: 1, episode: 2, updatedAt: "2026-12-01T00:00:00.000Z" };
  harness.data(ALICE).watchedSeries = { tt0000001: marker };
  const kept = async () => {
    await (await api(harness.base, "/api/progress", { user: ALICE })).json();
    return !(harness.data(ALICE).watchedSeries?.tt0000001 as { ended?: true }).ended;
  };

  metaAnswer = { type: "series", id: "tt0000001", name: "Show" } as typeof metaAnswer;
  assert.equal(await kept(), true, "an answer without episodes says nothing");
  metaAnswer = { type: "series", id: "tt0000001", name: "Show", videos: [{ id: "tt0000001:0:1", season: 0, episode: 1 }] } as typeof metaAnswer;
  assert.equal(await kept(), true, "nor does one that misses the season");
  metaAnswer = { type: "series", id: "tt0000001", name: "Show", videos: [1, 2].map((episode) => ({ id: `tt0000001:1:${episode}`, season: 1, episode })) } as typeof metaAnswer;
  assert.equal(await kept(), false, "the last episode of the listing ends the show");
});

test("forgetting a position because the episode was marked seen keeps the show's pointer", async (t) => {
  const harness = await mount([filmLibrary]);
  t.after(harness.close);
  const folder = "lib_00000001/Shows/Local";
  const file = (episode: number) => `${folder}/Season 01/Local - S01E0${episode}.mp4`;
  harness.units.push({ key: folder, kind: "series", relative: "Shows/Local", sampleFiles: [1, 2, 3].map(file) });
  const markerId = `local:${folder}`;
  const marker = { name: "Local", season: 1, episode: 3, updatedAt: "2024-01-01T00:00:00.000Z" };
  harness.data(ALICE).watchedSeries = { [markerId]: marker };
  harness.data(ALICE).progress = {
    [`file:${file(2)}`]: { position: 40, duration: 100, title: "Local", updatedAt: "2024-01-02T00:00:00.000Z" },
  };

  const removed = await api(harness.base, `/api/progress/${encodeURIComponent(`file:${file(2)}`)}?seen=1`, {
    method: "DELETE", user: ALICE,
  });

  assert.equal(removed.status, 204);
  assert.deepEqual(harness.data(ALICE).progress, {});
  assert.deepEqual(harness.data(ALICE).watchedSeries?.[markerId], marker);
});

test("forgetting an unbound episode walks its local marker back or removes it", async (t) => {
  const harness = await mount([filmLibrary]);
  t.after(harness.close);
  const folder = "lib_00000001/Shows/Local";
  const file = (episode: number) => `${folder}/Season 01/Local - S01E0${episode}.mp4`;
  harness.units.push({
    key: folder,
    kind: "series",
    relative: "Shows/Local",
    sampleFiles: [1, 2, 3].map(file),
  });
  const markerId = `local:${folder}`;
  const marker = { name: "Local", season: 1, episode: 3, updatedAt: "2024-01-01T00:00:00.000Z" };
  harness.data(ALICE).watchedSeries = { [markerId]: { ...marker, ended: true } };

  const removed = await api(harness.base, `/api/progress/${encodeURIComponent(`file:${file(3)}`)}`, {
    method: "DELETE", user: ALICE,
  });
  assert.equal(removed.status, 204);
  assert.deepEqual(harness.data(ALICE).watchedSeries?.[markerId], { ...marker, episode: 2 });

  harness.data(ALICE).watchedSeries = { [markerId]: { ...marker, ended: true } };
  const forgotten = await api(harness.base, "/api/progress/forget", {
    method: "POST", user: ALICE, body: { keys: [`file:${file(3)}`] },
  });
  assert.equal(forgotten.status, 204);
  assert.deepEqual(harness.data(ALICE).watchedSeries?.[markerId], { ...marker, episode: 2 });

  await api(harness.base, "/api/progress/forget", {
    method: "POST", user: ALICE, body: { keys: [`file:${file(1)}`] },
  });
  assert.equal(harness.data(ALICE).watchedSeries?.[markerId], undefined);
});

test("a file key naming a library that is gone still reads and removes its stored row", async (t) => {
  const harness = await mount([filmLibrary]);
  t.after(harness.close);
  const file = "lib_00000009/Films/Gone.mkv";
  const key = `file:${file}`;
  harness.broken.add(file);
  harness.data(ALICE).progress = { [key]: { position: 10, duration: 100, title: "Gone", path: file, updatedAt: "2024-01-01T00:00:00.000Z" } };

  const read = await api(harness.base, `/api/progress/${encodeURIComponent(key)}`, { user: ALICE });
  assert.equal(read.status, 200, "the read is answered, not refused");
  assert.equal(await read.json(), null, "the row is hidden along with the library that owned it");

  const removed = await api(harness.base, `/api/progress/${encodeURIComponent(key)}`, { method: "DELETE", user: ALICE });
  assert.equal(removed.status, 204);
  assert.deepEqual(harness.data(ALICE).progress, {}, "the stored row is removed");
});

test("a bound file's position is written nowhere while tracking is off", async (t) => {
  const harness = await mount([filmLibrary]);
  t.after(harness.close);
  bindFilm(harness);
  harness.data(BOB).prefs = { trackProgress: false };

  const response = await api(harness.base, "/api/progress", {
    method: "POST", user: BOB, body: { key: `file:${FILM_FILE}`, path: FILM_FILE, title: "Heat", position: 120, duration: 3600 },
  });

  assert.equal(response.status, 204);
  assert.deepEqual(harness.data(BOB).progress, {}, "the person's own switch decides before the key is resolved");
});

/** One attached media server the account may see, as the store holds it. */
const attachMediaServer = (harness: Harness, allowedUsers: string[] = [ALICE]): void => {
  harness.mediaConnections.push({ id: "mconn_1", provider: "jellyfin", name: "Home", baseUrl: "http://media", enabled: true, serverId: "srv1", accountId: "acc1", secretRef: "secret1", order: 0, addedAt: "" });
  harness.remoteLibraries.push({ id: "rlib_a", connectionId: "mconn_1", remoteId: "1", name: "Films", type: "movie", enabled: true, order: 0, showOnHome: true, showInContinueWatching: true, provider: "jellyfin", allowedUsers, addedAt: "", capabilities: {} });
};
const writePosition = (harness: Harness, body: Record<string, unknown>, user = ALICE) =>
  api(harness.base, "/api/progress", { method: "POST", user, body: { position: 120, duration: 3600, title: "One", ...body } });

test("a position names the media-server version that wrote it, while its library is the viewer's", async (t) => {
  const harness = await mount([filmLibrary]);
  t.after(harness.close);
  attachMediaServer(harness);

  const response = await writePosition(harness, { key: "movie:tt1", remote: { libraryId: "rlib_a", itemId: "1", mediaSourceId: "ms1" } });

  assert.equal(response.status, 204);
  assert.deepEqual((harness.data(ALICE).progress["movie:tt1"] as StoredProgress).remote, { libraryId: "rlib_a", itemId: "1", mediaSourceId: "ms1" });

  const read = await api(harness.base, `/api/progress/${encodeURIComponent("movie:tt1")}`, { user: ALICE });
  assert.deepEqual((await read.json() as StoredProgress).remote, { libraryId: "rlib_a", itemId: "1", mediaSourceId: "ms1" });

  // A viewer who may not browse that library still reads the row, without the version it names.
  harness.data(BOB).progress = { "movie:tt1": { ...(harness.data(ALICE).progress["movie:tt1"] as StoredProgress) } };
  const other = await api(harness.base, `/api/progress/${encodeURIComponent("movie:tt1")}`, { user: BOB });
  const answer = await other.json() as StoredProgress;
  assert.equal(answer.position, 120, "the row is the viewer's own");
  assert.equal(answer.remote, undefined, "the version is not");

  // The list answers the same: the row with its version for the viewer who may see it, without it for the other.
  const listed = async (user: string) => (await (await api(harness.base, "/api/progress", { user })).json() as Array<StoredProgress & { key: string }>)
    .find((row) => row.key === "movie:tt1");
  assert.deepEqual((await listed(ALICE))?.remote, { libraryId: "rlib_a", itemId: "1", mediaSourceId: "ms1" });
  assert.equal((await listed(BOB))?.remote, undefined);
});

test("a row a media-server version wrote without a poster shows that item's picture", async (t) => {
  const harness = await mount([filmLibrary]);
  t.after(harness.close);
  attachMediaServer(harness);
  await writePosition(harness, { key: "movie:tt1", remote: { libraryId: "rlib_a", itemId: "1", mediaSourceId: "ms1" } });
  const listed = async (user: string) => (await (await api(harness.base, "/api/progress", { user })).json() as Array<StoredProgress & { key: string }>)
    .find((row) => row.key === "movie:tt1");
  assert.equal((await listed(ALICE))?.poster, "/api/remote-libraries/rlib_a/items/1/artwork/Primary?c=2");
  // A viewer who may not browse that library gets no picture of it.
  harness.data(BOB).progress = { "movie:tt1": { ...(harness.data(ALICE).progress["movie:tt1"] as StoredProgress) } };
  assert.equal((await listed(BOB))?.poster, undefined);
});

test("a malformed remote is dropped while the write still lands, and a write without one clears it", async (t) => {
  const harness = await mount([filmLibrary]);
  t.after(harness.close);
  attachMediaServer(harness);
  const stored = () => harness.data(ALICE).progress["movie:tt1"] as StoredProgress;

  await writePosition(harness, { key: "movie:tt1", remote: { libraryId: "rlib_a", itemId: "1", mediaSourceId: "ms1" } });
  assert.deepEqual(stored().remote, { libraryId: "rlib_a", itemId: "1", mediaSourceId: "ms1" });

  for (const remote of [{ libraryId: "rlib_a", itemId: "1" }, { libraryId: "rlib_a", itemId: 7, mediaSourceId: "ms1" }, { libraryId: "rlib_a", itemId: "1", mediaSourceId: "x".repeat(300) }]) {
    await writePosition(harness, { key: "movie:tt1", remote });
    assert.equal(stored().remote, undefined, `a malformed remote stores none: ${JSON.stringify(remote)}`);
    assert.equal(stored().position, 120, "and the position still lands");
  }

  await writePosition(harness, { key: "movie:tt1", remote: { libraryId: "rlib_a", itemId: "1", mediaSourceId: "ms1" } });
  await writePosition(harness, { key: "movie:tt1" });
  assert.equal(stored().remote, undefined, "the version a later write names, or does not, is what stands");
});

test("unstarring a title through the watchlist clears the library paths that stand for it", async (t) => {
  const harness = await mount([filmLibrary]);
  t.after(harness.close);
  bindFilm(harness);
  harness.data(ALICE).favorites = [FILM_FILE, "lib_00000001/Films/Heat/Copy.mkv", "lib_00000001/Films/Loose.mkv"];
  harness.data(ALICE).watchlist = { "movie:tt9": { type: "movie", id: "tt9", name: "Heat", addedAt: "2024-01-01T00:00:00.000Z" } };

  const response = await api(harness.base, "/api/watchlist", { method: "POST", user: ALICE, body: { type: "movie", id: "tt9", favorite: false } });

  assert.equal(response.status, 200);
  assert.deepEqual(harness.data(ALICE).watchlist, {});
  assert.deepEqual(harness.data(ALICE).favorites, ["lib_00000001/Films/Loose.mkv"], "every copy of the film goes, the unbound star stays");
  assert.deepEqual(harness.clearedTitles, ["movie:tt9"], "and a media-server record of the title loses its star with it");
});

test("forgetting a title also forgets the media-server position of it", async (t) => {
  const harness = await mount([filmLibrary]);
  t.after(harness.close);

  harness.data(ALICE).progress = { "movie:tt9": { position: 60, duration: 600, title: "One", updatedAt: "2024-01-01T00:00:00.000Z" } };
  assert.equal((await api(harness.base, `/api/progress/${encodeURIComponent("movie:tt9")}`, { method: "DELETE", user: ALICE })).status, 204);
  assert.deepEqual(harness.forgottenTitles, [["movie:tt9"]]);

  harness.data(ALICE).progress = { "series:tt5:1:2": { position: 30, duration: 600, title: "Show", series: { id: "tt5", name: "Show", season: 1, episode: 2 }, updatedAt: "2024-01-01T00:00:00.000Z" } };
  assert.equal((await api(harness.base, "/api/progress/forget", { method: "POST", user: ALICE, body: { keys: ["series:tt5:1:2"] } })).status, 204);
  assert.deepEqual(harness.forgottenTitles[1], ["series:tt5:1:2"]);

  // A file key stands for its title once it is bound: forgetting the file forgets the title too.
  bindFilm(harness);
  harness.data(ALICE).progress = { [`file:${FILM_FILE}`]: { position: 30, duration: 600, title: "Heat", path: FILM_FILE, updatedAt: "2024-01-01T00:00:00.000Z" } };
  assert.equal((await api(harness.base, `/api/progress/${encodeURIComponent(`file:${FILM_FILE}`)}`, { method: "DELETE", user: ALICE })).status, 204);
  assert.deepEqual(harness.forgottenTitles[2], ["movie:tt9"], "the file key resolved to its title's key");
});

test("a starred episode stands for its show in every title read", async (t) => {
  const harness = await mount([filmLibrary]);
  t.after(harness.close);
  bindShow(harness);
  harness.data(ALICE).favorites = [SHOW_FILE];
  harness.data(ALICE).watchlist = { "series:tt5": { type: "series", id: "tt5", name: "Dark", addedAt: "2024-01-01T00:00:00.000Z" } };

  const body = await (await api(harness.base, "/api/favorites", { user: ALICE })).json() as {
    items: Array<{ kind: string; title?: { type: string; id: string }; catalogId?: string }>;
  };

  assert.equal(body.items.length, 1, "the episode and the show's star are one card");
  assert.deepEqual(body.items[0]!.title, { type: "series", id: "tt5" });
  assert.equal(body.items[0]!.catalogId, "tt5");
});

test("a starred library entry is described once for its card and its progress", async (t) => {
  const harness = await mount([filmLibrary]);
  t.after(harness.close);
  const loose = "lib_00000001/Films/Loose.mkv";
  harness.data(ALICE).favorites = [FILM_FILE, loose];
  harness.data(ALICE).progress = {
    [`file:${FILM_FILE}`]: { position: 30, duration: 600, title: "Heat", path: FILM_FILE, updatedAt: "2024-01-01T00:00:00.000Z" },
  };

  const response = await api(harness.base, "/api/favorites", { user: ALICE });
  assert.equal(response.status, 200);
  assert.equal(harness.describeCalls.get(FILM_FILE), 1);
  assert.equal(harness.describeCalls.get(loose), 1);
});

test("a film starred in the library and in the catalogue is one card that names its title", async (t) => {
  const harness = await mount([filmLibrary]);
  t.after(harness.close);
  bindFilm(harness);
  harness.data(ALICE).favorites = [FILM_FILE];
  harness.data(ALICE).watchlist = { "movie:tt9": { type: "movie", id: "tt9", name: "Heat", addedAt: "2024-01-01T00:00:00.000Z" } };

  const body = await (await api(harness.base, "/api/favorites", { user: ALICE })).json() as {
    items: Array<{ kind: string; path: string; catalogId?: string; title?: { type: string; id: string } }>;
  };

  assert.equal(body.items.length, 1);
  assert.equal(body.items[0]!.kind, "library");
  assert.equal(body.items[0]!.catalogId, "tt9");
  assert.deepEqual(body.items[0]!.title, { type: "movie", id: "tt9" }, "the card opens the one title detail");
});

test("the Favourites filters read the titles, local copies and media-server stars alike", async (t) => {
  const harness = await mount([filmLibrary]);
  t.after(harness.close);
  bindFilm(harness);
  bindShow(harness);
  harness.data(ALICE).favorites = [FILM_FILE, SHOW_FILE, "lib_00000001/Films/Loose.mkv"];
  harness.data(ALICE).watchlist = { "movie:tt7": { type: "movie", id: "tt7", name: "Starred film", addedAt: "2024-01-02T00:00:00.000Z" } };
  harness.remoteCards.push(
    { kind: "remote", key: "remote:a", title: "Remote film", libraryId: "rlib_a", itemId: "1", provider: "jellyfin", libraryName: "Server", itemType: "movie", updatedAt: "2024-01-03T00:00:00.000Z" },
    { kind: "remote", key: "remote:b", title: "Remote episode", libraryId: "rlib_a", itemId: "2", provider: "jellyfin", libraryName: "Server", itemType: "episode", season: 1, episode: 1, updatedAt: "2024-01-04T00:00:00.000Z" },
  );
  type Page = { items: Array<{ kind: string; path?: string; id?: string; itemId?: string }>; total: number };
  const page = async (filter: string) => (await (await api(harness.base, `/api/favorites?filter=${filter}`, { user: ALICE })).json()) as Page;
  const labels = (body: Page) => body.items.map((item) => item.kind === "remote" ? item.itemId : item.path ?? item.id).sort();

  const movies = await page("movies");
  assert.equal(movies.total, 3, "the film, the media-server film and the catalogue star of the film's id");
  assert.deepEqual(labels(movies), ["1", "lib_00000001/Films/Heat", "tt7"]);
  const series = await page("series");
  assert.equal(series.total, 2, "the show's library copy and the media-server episode");
  assert.deepEqual(labels(series), ["2", "lib_00000001/Shows/Dark"]);
  // The names an older client still sends answer the way they always did.
  assert.deepEqual(labels(await page("library")), ["lib_00000001/Films/Heat", "lib_00000001/Films/Loose.mkv", "lib_00000001/Shows/Dark"]);
  assert.deepEqual(labels(await page("catalog")), ["tt7"]);
  assert.deepEqual(labels(await page("remote")), ["1", "2"]);
  assert.deepEqual(labels(await page("all")), ["1", "2", "lib_00000001/Films/Heat", "lib_00000001/Films/Loose.mkv", "lib_00000001/Shows/Dark", "tt7"].sort());
  assert.deepEqual(labels(await page("nonsense")), labels(await page("all")), "an unknown filter reads as all");
});

test("the Favourites page asks the media server once for all of its stars", async (t) => {
  const harness = await mount([filmLibrary]);
  t.after(harness.close);
  harness.remoteCards.push(
    { kind: "remote", key: "remote:a", title: "Remote film", libraryId: "rlib_a", itemId: "1", provider: "jellyfin", libraryName: "Server", itemType: "movie", updatedAt: "2024-01-03T00:00:00.000Z" },
    { kind: "remote", key: "remote:b", title: "Remote show", libraryId: "rlib_a", itemId: "2", provider: "jellyfin", libraryName: "Server", itemType: "series", updatedAt: "2024-01-04T00:00:00.000Z" },
  );

  const page = await (await api(harness.base, "/api/favorites?filter=movies", { user: ALICE })).json() as { items: Array<{ itemId?: string }> };

  assert.deepEqual(harness.remoteCalls, [{ filter: "favorites", skip: 0, limit: 1000 }], "one read of every card the filter may keep");
  assert.deepEqual(page.items.map((item) => item.itemId), ["1"]);
});

test("POST /api/library/favorite hands setLibraryFavorite the relative path and the wanted state", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const added = await api(harness.base, "/api/library/favorite", { method: "POST", user: ALICE, body: { path: "  Films/Heat.mkv  ", favorite: true } });
  assert.equal(added.status, 200);
  assert.deepEqual(await added.json(), { path: "Films/Heat.mkv", favorite: true });

  const removed = await api(harness.base, "/api/library/favorite", { method: "POST", user: BOB, body: { path: "Films/Heat.mkv" } });
  assert.equal(removed.status, 200);
  assert.deepEqual(await removed.json(), { path: "Films/Heat.mkv", favorite: false });

  // The account that clicked, not whoever is first in the list: a star is one person's, and
  // two different people starred and unstarred here.
  assert.deepEqual(harness.favoriteCalls, [
    { relative: "Films/Heat.mkv", wanted: true, userId: ALICE },
    { relative: "Films/Heat.mkv", wanted: false, userId: BOB },
  ]);
});

const granted: LibraryRecord = { id: "lib_00000002", name: "Shows", type: "mixed", root: "/media/shows", enabled: true, order: 1, addedAt: "", writeArtwork: false, visibleTo: [ALICE] };
const lost: LibraryRecord = { id: "lib_00000001", name: "Films", type: "mixed", root: "/media/films", enabled: true, order: 0, addedAt: "", writeArtwork: false };

test("GET /api/library/resume drops a row whose library the caller has lost and still answers", async (t) => {
  const harness = await mount([lost, granted]);
  t.after(harness.close);
  harness.data(ALICE).progress = {
    "file:lib_00000001/Films/Heat.mkv": { position: 60, duration: 600, title: "Heat", path: "lib_00000001/Films/Heat.mkv", updatedAt: "2024-01-02T00:00:00.000Z" },
    "file:lib_00000002/Shows/01.mkv": { position: 30, duration: 600, title: "Pilot", path: "lib_00000002/Shows/01.mkv", updatedAt: "2024-01-01T00:00:00.000Z" },
  };

  const response = await api(harness.base, "/api/library/resume", { user: ALICE });

  assert.equal(response.status, 200, "losing a library must not fail the whole request");
  const body = await response.json() as { items: Array<{ path: string }>; total: number };
  assert.deepEqual(body.items.map((item) => item.path), ["lib_00000002/Shows/01.mkv"], "the row from the library the caller lost is gone, the other stays");
  assert.equal(body.total, 1);
});

test("loose episodes bound on their own files form one Continue watching tile", async (t) => {
  const harness = await mount([granted]);
  t.after(harness.close);
  const first = "lib_00000002/Drop/Show.S01E01.mkv";
  const second = "lib_00000002/Drop/Show.S01E02.mkv";
  harness.units.push(
    { key: first, kind: "series", relative: "Drop/Show.S01E01.mkv", sampleFiles: [first], loose: true },
    { key: second, kind: "series", relative: "Drop/Show.S01E02.mkv", sampleFiles: [second], loose: true },
  );
  harness.records[first] = { type: "series", id: "tt-show", source: "user" };
  harness.records[second] = { type: "series", id: "tt-show", source: "user" };
  harness.data(ALICE).progress = {
    "series:tt-show:1:1": {
      position: 60, duration: 600, title: "First", path: first, updatedAt: "2026-01-01T10:00:00.000Z",
    },
    "series:tt-show:1:2": {
      position: 60, duration: 600, title: "Second", path: second, updatedAt: "2026-01-02T10:00:00.000Z",
    },
  };
  const response = await api(harness.base, "/api/library/resume", { user: ALICE });
  assert.equal(response.status, 200);
  const body = await response.json() as { items: Array<{ path: string }>; total: number };
  assert.deepEqual(body.items.map((item) => item.path), [second]);
  assert.equal(body.total, 1);
});

test("GET /api/library/favorites drops a row whose library the caller has lost", async (t) => {
  const harness = await mount([lost, granted]);
  t.after(harness.close);
  harness.data(ALICE).favorites = ["lib_00000001/Films/Heat.mkv", "lib_00000002/Shows/01.mkv"];

  const response = await api(harness.base, "/api/library/favorites", { user: ALICE });

  assert.equal(response.status, 200);
  const body = await response.json() as { items: Array<{ path: string }> };
  assert.deepEqual(body.items.map((item) => item.path), ["lib_00000002/Shows/01.mkv"]);
});

test("GET /api/library/favorites omits a library that opted out and keeps another's star", async (t) => {
  const optedOut: LibraryRecord = { id: "lib_00000003", name: "Quiet", type: "mixed", root: "/media/quiet", enabled: true, order: 2, addedAt: "", writeArtwork: false, showInFavorites: false, visibleTo: [ALICE] };
  const harness = await mount([granted, optedOut]);
  t.after(harness.close);
  harness.data(ALICE).favorites = ["lib_00000002/Shows/01.mkv", "lib_00000003/Quiet/Hidden.mkv"];

  const response = await api(harness.base, "/api/library/favorites", { user: ALICE });

  assert.equal(response.status, 200);
  const body = await response.json() as { items: Array<{ path: string }> };
  assert.deepEqual(body.items.map((item) => item.path), ["lib_00000002/Shows/01.mkv"], "the stars stay stored, the opted-out library just does not answer");
});

test("Continue watching neither shows nor asks an addon the caller may not use", async (t) => {
  addons.splice(0, addons.length,
    { key: "mine", manifestUrl: "https://mine.example/manifest.json", role: "both", enabled: true, globalSearch: true,
      addedAt: "", allowedUsers: [ALICE], manifest: { id: "mine", name: "Mine", version: "1" } } as AddonRecord,
    { key: "theirs", manifestUrl: "https://theirs.example/manifest.json", role: "both", enabled: true, globalSearch: true,
      addedAt: "", manifest: { id: "theirs", name: "Theirs", version: "1" } } as AddonRecord);
  t.after(() => { addons.splice(0, addons.length); });
  metaLookups = [];
  metaAnswer = { id: "tt1", type: "series", name: "Mine", videos: [{ season: 1, episode: 2, name: "Second" }] } as MetaItem;
  t.after(() => { metaAnswer = null; });

  const harness = await mount([granted]);
  t.after(harness.close);
  harness.data(ALICE).watchedSeries = {
    tt1: { name: "Mine", addonKey: "mine", season: 1, episode: 1, updatedAt: "2024-01-02T00:00:00.000Z" },
    tt2: { name: "Theirs", addonKey: "theirs", season: 1, episode: 1, updatedAt: "2024-01-01T00:00:00.000Z" },
  };

  const response = await api(harness.base, "/api/progress", { user: ALICE });
  assert.equal(response.status, 200);
  const body = await response.json() as Array<{ key: string }>;
  // Offering a next episode from an addon this account was never given is one thing; finding
  // out whether there is one, by asking that addon, is the leak itself.
  assert.deepEqual(metaLookups.map((entry) => entry.id), ["tt1"], "the addon the account may not use was contacted");
  assert.equal(metaLookups[0]?.viewer, ALICE, "the lookup merged every addon on the instance");
  assert.deepEqual(body.filter((row) => row.key?.startsWith("series:")).map((row) => row.key), ["series:tt1:1:2"]);
});

test("GET /api/progress drops the rows whose library the caller has lost", async (t) => {
  const harness = await mount([lost, granted]);
  t.after(harness.close);
  harness.data(ALICE).progress = {
    "file:lib_00000001/Films/Heat.mkv": { position: 60, duration: 600, title: "Heat", path: "lib_00000001/Films/Heat.mkv", updatedAt: "2024-01-02T00:00:00.000Z" },
    "file:lib_00000002/Shows/01.mkv": { position: 30, duration: 600, title: "Pilot", path: "lib_00000002/Shows/01.mkv", updatedAt: "2024-01-01T00:00:00.000Z" },
  };

  const response = await api(harness.base, "/api/progress", { user: ALICE });

  assert.equal(response.status, 200);
  const body = await response.json() as Array<{ path?: string }>;
  assert.deepEqual(body.map((row) => row.path), ["lib_00000002/Shows/01.mkv"], "the same row resume drops is dropped here too");

  const one = await api(harness.base, `/api/progress/${encodeURIComponent("file:lib_00000001/Films/Heat.mkv")}`, { user: ALICE });
  assert.equal(one.status, 200);
  assert.equal(await one.json(), null, "and one row read by key answers as if it were not stored");
});

test("POST /api/progress/batch answers the keyed read for each unique visible key", async (t) => {
  const harness = await mount([lost, granted]);
  t.after(harness.close);
  const visible = "lib_00000002/Shows/01.mkv";
  const hidden = "lib_00000001/Films/Heat.mkv";
  harness.data(ALICE).progress = {
    "movie:tt1": { position: 40, duration: 600, title: "First", updatedAt: "2026-01-02T10:00:00.000Z" },
    [`file:${visible}`]: { position: 30, duration: 600, title: "Pilot", path: visible, updatedAt: "2026-01-01T10:00:00.000Z" },
    [`file:${hidden}`]: { position: 60, duration: 600, title: "Heat", path: hidden, updatedAt: "2026-01-03T10:00:00.000Z" },
  };
  const keys = ["movie:tt1", `file:${visible}`, `file:${hidden}`, "remote:tt2", "movie:tt1"];

  const response = await api(harness.base, "/api/progress/batch", { method: "POST", user: ALICE, body: { keys } });

  assert.equal(response.status, 200);
  const body = await response.json() as { items: Array<{ key: string; progress: unknown }> };
  assert.deepEqual(body.items.map((item) => item.key), ["movie:tt1", `file:${visible}`, `file:${hidden}`, "remote:tt2"]);
  for (const item of body.items) {
    const single = await api(harness.base, `/api/progress/${encodeURIComponent(item.key)}`, { user: ALICE });
    assert.deepEqual(item.progress, await single.json(), item.key);
  }

  const refused = await api(harness.base, "/api/progress/batch", {
    method: "POST", user: ALICE, body: { keys: Array.from({ length: 101 }, (_, index) => `movie:${index}`) },
  });
  assert.equal(refused.status, 400);
  assert.equal((await refused.json() as { messageKey?: string }).messageKey, "err.invalidRequest");
});

const defaultDownloads = { sort: "order", direction: "asc", status: "", dateField: "createdAt", pageSize: 20 };
const defaultCatalog = { recentCount: 3, recent: [], hiddenAddons: [], last: null };

test("GET /api/views answers each caller with their own browsing chrome", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const patched = await api(harness.base, "/api/views", { method: "PATCH", user: ALICE, body: {
    libraries: { lib_0000000a: { sort: "size", order: "desc", favoritesOnly: true, groupSeries: false, view: "list" } },
  } });
  assert.equal(patched.status, 200);
  assert.deepEqual(await patched.json(), {
    libraries: { lib_0000000a: { sort: "size", order: "desc", favoritesOnly: true, groupSeries: false, view: "list" } },
    extras: {},
    downloads: defaultDownloads,
    catalog: defaultCatalog,
  });

  const alice = await (await api(harness.base, "/api/views", { user: ALICE })).json() as {
    libraries: Record<string, unknown>; downloads: unknown;
  };
  assert.deepEqual(alice.libraries, { lib_0000000a: { sort: "size", order: "desc", favoritesOnly: true, groupSeries: false, view: "list" } });

  const bob = await (await api(harness.base, "/api/views", { user: BOB })).json() as { libraries: unknown; downloads: unknown; catalog: unknown };
  assert.deepEqual(bob.libraries, {}, "Alice's library is not Bob's");
  assert.deepEqual(bob.downloads, defaultDownloads);
  assert.deepEqual(bob.catalog, defaultCatalog);
  assert.deepEqual(harness.data(BOB).views, undefined, "nothing is written to an account that never asked");
});

test("PATCH /api/views keeps one account's queue chrome out of another's", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const patched = await api(harness.base, "/api/views", { method: "PATCH", user: BOB, body: { downloads: { sort: "titleSort", pageSize: 50 } } });
  assert.equal(patched.status, 200);
  assert.deepEqual(await patched.json(), {
    libraries: {},
    extras: {},
    downloads: { ...defaultDownloads, sort: "titleSort", pageSize: 50 },
    catalog: defaultCatalog,
  });

  const alice = await api(harness.base, "/api/views", { user: ALICE });
  assert.deepEqual((await alice.json() as { downloads: unknown }).downloads, defaultDownloads);
});

test("/api/views is refused without a session, the way dataOf refuses", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const read = await api(harness.base, "/api/views");
  const write = await api(harness.base, "/api/views", { method: "PATCH", body: { libraries: { lib_0000000a: { sort: "size" } } } });

  assert.equal(read.status, 401);
  assert.equal(write.status, 401);
  assert.equal((await write.json() as { code?: string }).code, "AUTH_REQUIRED");
  assert.deepEqual(harness.data(ALICE).views, undefined);
});

test("PATCH /api/views stores nothing but the fields it knows", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const response = await api(harness.base, "/api/views", { method: "PATCH", user: ALICE, body: { query: "foo", from: "2026-01-01" } });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { libraries: {}, extras: {}, downloads: defaultDownloads, catalog: defaultCatalog });
  assert.deepEqual(harness.data(ALICE).views, undefined, "a no-op patch does not write the store");
});

test("PATCH /api/views keeps one account's catalog prefs out of another's", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const patched = await api(harness.base, "/api/views", {
    method: "PATCH", user: ALICE,
    body: { catalog: { hiddenAddons: ["cine"] } },
  });
  assert.equal(patched.status, 200);
  assert.deepEqual((await patched.json() as { catalog: unknown }).catalog, { ...defaultCatalog, hiddenAddons: ["cine"] });

  const bob = await (await api(harness.base, "/api/views", { user: BOB })).json() as { catalog: unknown };
  assert.deepEqual(bob.catalog, defaultCatalog);
  assert.deepEqual(harness.data(BOB).views, undefined);
});

test("an identical second catalog PATCH does not write the store", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const body = { catalog: { hiddenAddons: ["cine"] } };

  const first = await api(harness.base, "/api/views", { method: "PATCH", user: ALICE, body });
  assert.equal(first.status, 200);
  const stored = harness.data(ALICE).views;

  const second = await api(harness.base, "/api/views", { method: "PATCH", user: ALICE, body });
  assert.equal(second.status, 200);
  assert.deepEqual(await second.json(), await first.json());
  assert.equal(harness.data(ALICE).views, stored, "the stored views object is left in place");
});

test("a bad catalog PATCH answers 400 and leaves the stored views unchanged", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const saved = await api(harness.base, "/api/views", {
    method: "PATCH", user: ALICE,
    body: { catalog: { hiddenAddons: ["cine"] } },
  });
  assert.equal(saved.status, 200);
  const stored = harness.data(ALICE).views;

  const bad = await api(harness.base, "/api/views", {
    method: "PATCH", user: ALICE,
    body: { catalog: { recentCount: 4 } },
  });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json() as { messageKey?: string }).messageKey, "err.invalidRequest");
  assert.equal(harness.data(ALICE).views, stored);
  assert.deepEqual((harness.data(ALICE).views as { catalog: unknown }).catalog, { ...defaultCatalog, hiddenAddons: ["cine"] });
});

const defaultSearch = { saveHistory: true, liveSearch: true, defaultOrder: "source", recent: [] };
const searchOf = (harness: Harness, user: string) => harness.data(user).search as { recent: Array<{ query: string }> } | undefined;

test("GET /api/search/state answers the defaults when nothing is stored", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const response = await api(harness.base, "/api/search/state", { user: ALICE });

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), defaultSearch);
  assert.deepEqual(harness.data(ALICE).search, undefined, "a read prunes nothing back into the store");
});

test("POST /api/search/history records a trimmed query the account can read back", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const recorded = await api(harness.base, "/api/search/history", { method: "POST", user: ALICE, body: { query: "  Heat  " } });
  assert.equal(recorded.status, 204);

  const body = await (await api(harness.base, "/api/search/state", { user: ALICE })).json() as { recent: Array<{ query: string; usedAt: string }> };
  assert.deepEqual(body.recent.map((entry) => entry.query), ["Heat"]);
  assert.equal(typeof body.recent[0]!.usedAt, "string");
});

test("one account's search history is not another's", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  await api(harness.base, "/api/search/history", { method: "POST", user: ALICE, body: { query: "Heat" } });

  const bob = await (await api(harness.base, "/api/search/state", { user: BOB })).json() as { recent: unknown[] };
  assert.deepEqual(bob.recent, []);
  assert.deepEqual(searchOf(harness, BOB), undefined, "nothing is written to an account that never asked");
});

test("POST /api/search/history keeps at most twenty entries", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  for (let index = 0; index < 21; index += 1) {
    const response = await api(harness.base, "/api/search/history", { method: "POST", user: ALICE, body: { query: `q${index}` } });
    assert.equal(response.status, 204);
  }

  const body = await (await api(harness.base, "/api/search/state", { user: ALICE })).json() as { recent: Array<{ query: string }> };
  const queries = body.recent.map((entry) => entry.query);
  assert.equal(queries.length, 20);
  assert.equal(queries[0], "q20", "the newest is first");
  assert.ok(!queries.includes("q0"), "the oldest was evicted");
});

test("turning saving off empties recent, and a later record is a 204 no-op", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  await api(harness.base, "/api/search/history", { method: "POST", user: ALICE, body: { query: "Heat" } });

  const off = await api(harness.base, "/api/search/preferences", { method: "PATCH", user: ALICE, body: { saveHistory: false } });
  assert.equal(off.status, 200);
  assert.deepEqual(await off.json(), { ...defaultSearch, saveHistory: false });
  assert.deepEqual(searchOf(harness, ALICE)?.recent, [], "the same write deletes the list");

  const noop = await api(harness.base, "/api/search/history", { method: "POST", user: ALICE, body: { query: "Ronin" } });
  assert.equal(noop.status, 204);
  assert.deepEqual(searchOf(harness, ALICE)?.recent, [], "nothing is stored while saving is off");

  const on = await api(harness.base, "/api/search/preferences", { method: "PATCH", user: ALICE, body: { saveHistory: true } });
  assert.equal(on.status, 200);
  assert.deepEqual(await on.json(), defaultSearch, "turning it back on starts empty");
});

test("DELETE /api/search/history empties recent, keeps preferences and is idempotent", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  await api(harness.base, "/api/search/preferences", { method: "PATCH", user: ALICE, body: { liveSearch: false, defaultOrder: "titleMatch" } });
  await api(harness.base, "/api/search/history", { method: "POST", user: ALICE, body: { query: "Heat" } });

  const kept = { saveHistory: true, liveSearch: false, defaultOrder: "titleMatch", recent: [] };
  const cleared = await api(harness.base, "/api/search/history", { method: "DELETE", user: ALICE });
  assert.equal(cleared.status, 200);
  assert.deepEqual(await cleared.json(), kept);

  const again = await api(harness.base, "/api/search/history", { method: "DELETE", user: ALICE });
  assert.equal(again.status, 200);
  assert.deepEqual(await again.json(), kept, "a second clear changes nothing");
});

test("POST /api/search/history/forget drops one query and keeps the rest in order", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  for (const query of ["Heat", "Ronin", "Alien"]) {
    await api(harness.base, "/api/search/history", { method: "POST", user: ALICE, body: { query } });
  }

  const forgotten = await api(harness.base, "/api/search/history/forget", { method: "POST", user: ALICE, body: { query: "Ronin" } });
  assert.equal(forgotten.status, 200);
  assert.equal(forgotten.headers.get("cache-control"), "no-store");

  const body = await (await api(harness.base, "/api/search/state", { user: ALICE })).json() as { recent: Array<{ query: string }> };
  assert.deepEqual(body.recent.map((entry) => entry.query), ["Alien", "Heat"], "newest first, the middle entry gone");
});

test("forgetting a query as one account leaves the other account's history alone", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  await api(harness.base, "/api/search/history", { method: "POST", user: ALICE, body: { query: "Heat" } });
  await api(harness.base, "/api/search/history", { method: "POST", user: BOB, body: { query: "Ronin" } });

  const response = await api(harness.base, "/api/search/history/forget", { method: "POST", user: ALICE, body: { query: "Heat" } });
  assert.equal(response.status, 200);

  const alice = await (await api(harness.base, "/api/search/state", { user: ALICE })).json() as { recent: unknown[] };
  const bob = await (await api(harness.base, "/api/search/state", { user: BOB })).json() as { recent: Array<{ query: string }> };
  assert.deepEqual(alice.recent, []);
  assert.deepEqual(bob.recent.map((entry) => entry.query), ["Ronin"], "Bob's history is his own");
});

test("forgetting an unknown query answers 200 and changes nothing", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  await api(harness.base, "/api/search/history", { method: "POST", user: ALICE, body: { query: "Heat" } });

  const response = await api(harness.base, "/api/search/history/forget", { method: "POST", user: ALICE, body: { query: "unknown" } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const body = await response.json() as { recent: Array<{ query: string }> };
  assert.deepEqual(body.recent.map((entry) => entry.query), ["Heat"]);
  assert.deepEqual(searchOf(harness, ALICE)?.recent.map((entry) => entry.query), ["Heat"]);
});

test("bad forget bodies are refused with err.invalidRequest and store nothing", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  for (const body of [{}, { query: "Heat", extra: 1 }, { query: "   " }]) {
    const response = await api(harness.base, "/api/search/history/forget", { method: "POST", user: ALICE, body });
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.equal((await response.json() as { messageKey?: string }).messageKey, "err.invalidRequest");
  }
  assert.deepEqual(harness.data(ALICE).search, undefined, "a refused body never reaches the store");
});

test("bad search bodies are refused with err.invalidRequest and store nothing", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const cases: Array<[string, unknown]> = [
    ["/api/search/preferences", { unknown: true }],
    ["/api/search/preferences", { saveHistory: "yes" }],
    ["/api/search/preferences", []],
    ["/api/search/history", { query: "" }],
    ["/api/search/history", { query: "Heat", extra: 1 }],
    ["/api/search/history", { query: 7 }],
  ];
  for (const [path, body] of cases) {
    const response = await api(harness.base, path, { method: path.endsWith("preferences") ? "PATCH" : "POST", user: ALICE, body });
    assert.equal(response.status, 400, `${path} ${JSON.stringify(body)}`);
    assert.equal((await response.json() as { messageKey?: string }).messageKey, "err.invalidRequest");
  }
  assert.deepEqual(harness.data(ALICE).search, undefined, "a refused body never reaches the store");
});

test("/api/search routes are refused without a session, the way dataOf refuses", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const read = await api(harness.base, "/api/search/state");
  const patch = await api(harness.base, "/api/search/preferences", { method: "PATCH", body: {} });
  const record = await api(harness.base, "/api/search/history", { method: "POST", body: { query: "Heat" } });
  const clear = await api(harness.base, "/api/search/history", { method: "DELETE" });

  assert.equal(read.status, 401);
  assert.equal(patch.status, 401);
  assert.equal(record.status, 401);
  assert.equal(clear.status, 401);
  assert.deepEqual(harness.data(ALICE).search, undefined);
});

test("the generic progress map refuses the reserved remote prefix end to end", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const key = `remote:${"a".repeat(64)}`;

  const write = await api(harness.base, "/api/progress", { method: "POST", user: ALICE, body: { key, position: 5, duration: 10, title: "Remote" } });
  assert.equal(write.status, 404, "a forged remote key cannot be written");
  assert.equal(Object.keys(harness.data(ALICE).progress ?? {}).length, 0, "nothing entered the generic map");

  const read = await api(harness.base, `/api/progress/${encodeURIComponent(key)}`, { user: ALICE });
  assert.equal(read.status, 200);
  assert.equal(await read.json(), null, "an unknown remote read answers null, never foreign metadata");

  const list = await api(harness.base, "/api/progress", { user: ALICE });
  assert.equal(list.status, 200);
  assert.deepEqual(await list.json(), [], "no remote row appears in the list");

  const forget = await api(harness.base, "/api/progress/forget", { method: "POST", user: ALICE, body: { keys: [key] } });
  assert.equal(forget.status, 204);

  const remove = await api(harness.base, `/api/progress/${encodeURIComponent(key)}`, { method: "DELETE", user: ALICE });
  assert.equal(remove.status, 404, "deleting a remote key touches nothing");
});

test("offline catalogue stars reject a changed snapshot and cross-account replay", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const snapshot = await api(harness.base, "/api/favorites?offline=1", { user: ALICE });
  const { membershipRevision: revision } = await snapshot.json() as { membershipRevision: string };
  const entry = { type: "movie", id: "tt9", name: "Film", wanted: true };
  const edit = (user: typeof ALICE | typeof BOB, wanted: boolean) => api(harness.base, "/api/watchlist/offline", {
    user, method: "POST", body: { revision, edits: [{ ...entry, wanted }] },
  });
  assert.deepEqual(await (await edit(ALICE, true)).json(), { applied: true });
  assert.deepEqual(await (await edit(ALICE, false)).json(), { applied: false });
  assert.deepEqual(await (await edit(BOB, true)).json(), { applied: false });
  assert.ok(harness.data(ALICE).watchlist["movie:tt9"]);
  assert.ok(!harness.data(BOB).watchlist["movie:tt9"]);
});
