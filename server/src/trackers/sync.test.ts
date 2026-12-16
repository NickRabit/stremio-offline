import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { Follow } from "../follows.js";
import { ListStore } from "../lists.js";
import { openAppDatabase } from "../storage/app-database.js";
import type { State, Store } from "../store.js";
import { emptyUserData, type UserData } from "../users.js";
import { watchedItemKey, watchedItemsOf } from "../watch-history.js";
import { LifecycleGate } from "./lifecycle-gate.js";
import type { TrackerLinkStore } from "./link-store.js";
import { queueWatchlistChange } from "./outbox.js";
import { applyImported, TrackerSync } from "./sync.js";
import {
  TraktError,
  type Page,
  type TraktClient,
  type TraktHistoryEvent,
  type TraktIds,
  type TraktWatchlistItem,
  type TraktWatchedMovie,
  type TraktWatchedShow,
} from "./trakt-client.js";
import type { TrackerLink, TrackerSyncState } from "./types.js";

const USER = "usr_00000001";
const NOW = Date.parse("2026-01-10T12:00:00.000Z");
const FUTURE = "2099-01-01T00:00:00.000Z";

const movie = (over: Partial<TraktWatchedMovie> = {}): TraktWatchedMovie => ({
  plays: 1,
  lastWatchedAt: "2026-01-02T00:00:00.000Z",
  movie: { ids: { imdb: "tt1" } },
  ...over,
});

const show = (over: Partial<TraktWatchedShow> = {}): TraktWatchedShow => ({
  show: { ids: { tmdb: 20 } },
  seasons: [{
    number: 1,
    episodes: [
      { number: 1, plays: 2, lastWatchedAt: "2026-01-03T00:00:00.000Z" },
      { number: 2, plays: 1, lastWatchedAt: "2026-01-04T00:00:00.000Z" },
    ],
  }],
  ...over,
});

const follow = (over: Partial<Follow> = {}): Follow => ({
  id: "follow-1",
  ownerUserId: USER,
  type: "series",
  metaId: "tmdb:30",
  name: "Followed show",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  enabled: true,
  revision: 1,
  nextCheckAt: "2026-01-01T00:00:00.000Z",
  failures: 0,
  episodes: {},
  ...over,
});

const episodes = (last: number, season = 1): { season: number; episode: number }[] =>
  Array.from({ length: last }, (_, index) => ({ season, episode: index + 1 }));

const storedMarker = (data: UserData, id: string) => data.watchedSeries[id] as {
  name?: string;
  poster?: string;
  addonKey?: string;
  season: number;
  episode: number;
  updatedAt: string;
} | undefined;

const page = <T>(items: T[], pageCount = 1): Page<T> => ({ items, pageCount, dropped: 0 });

interface Harness {
  sync: TrackerSync;
  data: UserData;
  gate: LifecycleGate;
  client: {
    lastActivities: TraktClient["lastActivities"];
    watchedMovies: TraktClient["watchedMovies"];
    watchedShows: TraktClient["watchedShows"];
    watchlist: TraktClient["watchlist"];
    history: TraktClient["history"];
    addHistory: TraktClient["addHistory"];
    removeHistory: TraktClient["removeHistory"];
    addWatchlist: TraktClient["addWatchlist"];
    removeWatchlist: TraktClient["removeWatchlist"];
  };
  link: () => TrackerLink | undefined;
  setActive(value: boolean): void;
  writes(): number;
  linkWrites(): number;
  run(): Promise<void>;
}

function harness(options: {
  sync?: TrackerSyncState;
  data?: UserData;
  active?: boolean;
  lastActivities?: TraktClient["lastActivities"];
  watchedMovies?: TraktClient["watchedMovies"];
  watchedShows?: TraktClient["watchedShows"];
  watchlist?: TraktClient["watchlist"];
  history?: TraktClient["history"];
  lists?: ListStore;
  newListId?: () => string;
  watchlistListId?: string;
  serviceUserName?: string;
  clock?: () => number;
  follows?: (id: string) => Follow | undefined;
  episodes?: (userId: string, seriesId: string, signal: AbortSignal) => Promise<{
    name?: string;
    poster?: string;
    list: { season: number; episode: number }[];
  } | undefined>;
} = {}): Harness {
  const data = options.data ?? emptyUserData();
  let link: TrackerLink | undefined = {
    userId: USER,
    provider: "trakt",
    serviceUserId: "trakt-user",
    serviceUserName: options.serviceUserName ?? "ada",
    secretRef: "secret",
    expiresAt: FUTURE,
    state: "ok",
    linkedAt: "2026-01-01T00:00:00.000Z",
    ...(options.watchlistListId === undefined ? {} : { watchlistListId: options.watchlistListId }),
    ...(options.sync ? { sync: { ...options.sync } } : {}),
  };
  const userData: Record<string, UserData> = { [USER]: data };
  const state = {
    addons: [],
    settings: {} as State["settings"],
    defaultsInstalled: true,
    users: [{
      id: USER,
      username: "ada",
      passwordHash: "",
      secret: "",
      role: "admin",
      createdAt: "",
      permissions: { downloadToLibrary: true, downloadToDevice: true },
      permissionsVersion: 0,
    }],
    userData,
  } satisfies State;
  let active = options.active ?? true;
  let writes = 0;
  let linkWrites = 0;
  const store = {
    users: () => state.users,
    userData: (userId: string) => state.userData?.[userId] ?? emptyUserData(),
    update: async (mutate: (value: State) => unknown) => {
      const before = structuredClone(state);
      const result = mutate(state);
      if (result === false) {
        Object.assign(state, before);
        return;
      }
      writes += 1;
    },
  } as unknown as Store;
  const links = {
    link: () => link ? { ...link, ...(link.sync ? { sync: { ...link.sync } } : {}) } : undefined,
    setSync: async (_userId: string, _provider: "trakt", sync: TrackerSyncState) => {
      linkWrites += 1;
      if (link) link = { ...link, sync: { ...sync } };
    },
    setWatchlistListId: async (_userId: string, _provider: "trakt", listId: string) => {
      if (!link || link.watchlistListId !== undefined) return;
      linkWrites += 1;
      link = { ...link, watchlistListId: listId };
    },
    setState: async (_userId: string, _provider: "trakt", value: "ok" | "needs-sign-in" | "limit") => {
      if (link) link = { ...link, state: value };
    },
    tokens: async () => ({ accessToken: "access", refreshToken: "refresh", expiresAt: FUTURE }),
    replaceTokens: async () => undefined,
  } as unknown as TrackerLinkStore;
  const client = {
    lastActivities: options.lastActivities ?? (async () => ({
      moviesWatchedAt: "2026-01-03T00:00:00.000Z",
      episodesWatchedAt: "2026-01-04T00:00:00.000Z",
    })),
    watchedMovies: options.watchedMovies ?? (async () => page([])),
    watchedShows: options.watchedShows ?? (async () => page([])),
    watchlist: options.watchlist ?? (async () => page([])),
    history: options.history ?? (async () => page<TraktHistoryEvent>([])),
    addHistory: async () => {
      throw new Error("Tracker sync must never send to Trakt.");
    },
    removeHistory: async () => {
      throw new Error("Tracker sync must never send to Trakt.");
    },
    addWatchlist: async () => {
      throw new Error("Tracker sync must never send to Trakt.");
    },
    removeWatchlist: async () => {
      throw new Error("Tracker sync must never send to Trakt.");
    },
  };
  const gate = new LifecycleGate();
  let listSequence = 0;
  const sync = new TrackerSync({
    store,
    links,
    client: client as unknown as TraktClient,
    gate,
    accountActive: () => active,
    follows: {
      findByMeta: (_userId, type, id) => type === "series" ? options.follows?.(id) : undefined,
    },
    episodes: options.episodes ?? (async () => undefined),
    lists: options.lists ?? ({ persistent: false } as ListStore),
    newListId: options.newListId ?? (() => `lst_${(++listSequence).toString(16).padStart(12, "0")}`),
    clock: options.clock ?? (() => NOW),
    setTimer: (fn) => {
      queueMicrotask(fn);
      return undefined;
    },
  });
  return {
    sync,
    get data() {
      return state.userData[USER]!;
    },
    gate,
    client,
    link: () => link,
    setActive(value) { active = value; },
    writes: () => writes,
    linkWrites: () => linkWrites,
    async run() {
      sync.request(USER);
      // Real SQLite writes (the list tests) take more than a few turns when the suite is busy.
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        await new Promise<void>((resolve) => setTimeout(resolve, 1));
        if (!sync.running(USER)) return;
      }
      throw new Error("Tracker sync did not finish.");
    },
  };
}

async function persistentLists(t: TestContext): Promise<ListStore> {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "tracker-sync-lists-"));
  const database = await openAppDatabase({ dataDir });
  const lists = new ListStore();
  lists.attachDatabase(database);
  await lists.load();
  t.after(async () => {
    await database.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  return lists;
}

const listedMovie = (
  listedAt: string,
  title: string,
  ids: TraktIds,
  year?: number,
): TraktWatchlistItem => ({
  listedAt,
  movie: { title, ...(year === undefined ? {} : { year }), ids },
});

const listedShow = (listedAt: string, title: string, ids: TraktIds): TraktWatchlistItem => ({
  listedAt,
  show: { title, ids },
});

test("a full run imports a film and every watched episode and stores the cursor", async () => {
  let fullLists = 0;
  const fixture = harness({
    watchedMovies: async () => {
      fullLists += 1;
      return page([movie({ plays: 3 })]);
    },
    watchedShows: async () => {
      fullLists += 1;
      return page([show()]);
    },
  });
  await fixture.run();

  assert.deepEqual(watchedItemsOf(fixture.data)[watchedItemKey("movie", "tt1", 0, 0)], {
    played: 1,
    plays: 3,
    lastPlayed: "2026-01-02T00:00:00.000Z",
    origin: "import:trakt",
    updatedAt: new Date(NOW).toISOString(),
  });
  assert.deepEqual(watchedItemsOf(fixture.data)[watchedItemKey("episode", "tmdb:20", 1, 1)], {
    played: 1,
    plays: 2,
    lastPlayed: "2026-01-03T00:00:00.000Z",
    origin: "import:trakt",
    updatedAt: new Date(NOW).toISOString(),
  });
  assert.equal(watchedItemsOf(fixture.data)[watchedItemKey("episode", "tmdb:20", 1, 2)]?.plays, 1);
  assert.deepEqual(fixture.link()?.sync, {
    at: new Date(NOW).toISOString(),
    moviesWatchedAt: "2026-01-03T00:00:00.000Z",
    episodesWatchedAt: "2026-01-04T00:00:00.000Z",
    imported: 3,
    skipped: 0,
  });
  assert.equal(fullLists, 2);
  assert.deepEqual(fixture.data.trackerOutbox ?? {}, {}, "an import never queues a send back to Trakt");

  await fixture.run();
  assert.equal(fullLists, 2, "the stored cursor selects the incremental run");
});

test("an imported run moves an existing alias pointer and keeps its name", async () => {
  const data = emptyUserData();
  data.watchedSeries = {
    "tmdb:20": {
      name: "Existing show",
      poster: "existing.jpg",
      addonKey: "cinemeta",
      season: 1,
      episode: 2,
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  };
  const fixture = harness({
    data,
    watchedShows: async () => page([show({
      show: { ids: { imdb: "tt20", tmdb: 20 } },
      seasons: [{
        number: 1,
        episodes: [3, 4, 5].map((number) => ({
          number,
          plays: 1,
          lastWatchedAt: `2026-01-0${number}T00:00:00.000Z`,
        })),
      }],
    })]),
    episodes: async () => ({ name: "Metadata show", poster: "metadata.jpg", list: episodes(5) }),
  });

  await fixture.run();

  assert.deepEqual(fixture.data.watchedSeries?.["tmdb:20"], {
    name: "Existing show",
    poster: "existing.jpg",
    addonKey: "cinemeta",
    season: 1,
    episode: 5,
    updatedAt: new Date(NOW).toISOString(),
  });
  assert.equal(fixture.data.watchedSeries?.tt20, undefined);
});

test("a followed show gets a new pointer named from the follow", async () => {
  const fixture = harness({
    follows: (id) => id === "tmdb:30" ? follow({ poster: "follow.jpg", addonKey: "follow-addon" }) : undefined,
    watchedShows: async () => page([show({
      show: { ids: { tmdb: 30 } },
      seasons: [{ number: 1, episodes: [
        { number: 1, plays: 1, lastWatchedAt: "2026-01-08T00:00:00.000Z" },
        { number: 2, plays: 1, lastWatchedAt: "2026-01-09T00:00:00.000Z" },
      ] }],
    })]),
    episodes: async () => ({ name: "Metadata show", poster: "metadata.jpg", list: episodes(2) }),
  });

  await fixture.run();

  assert.deepEqual(fixture.data.watchedSeries?.["tmdb:30"], {
    name: "Followed show",
    poster: "follow.jpg",
    addonKey: "follow-addon",
    season: 1,
    episode: 2,
    updatedAt: new Date(NOW).toISOString(),
  });
});

test("only shows viewed within 30 days or otherwise cared about get a new pointer", async () => {
  const fixture = harness({
    watchedShows: async () => page([
      show({
        show: { ids: { tmdb: 20 } },
        seasons: [{ number: 1, episodes: [
          { number: 1, plays: 1, lastWatchedAt: "2025-12-31T12:00:00.000Z" },
        ] }],
      }),
      show({
        show: { ids: { tmdb: 21 } },
        seasons: [{ number: 1, episodes: [
          { number: 1, plays: 1, lastWatchedAt: "2025-12-01T12:00:00.000Z" },
        ] }],
      }),
    ]),
    episodes: async (_userId, seriesId) => ({
      name: seriesId === "tmdb:20" ? "Recent show" : "Old show",
      poster: `${seriesId}.jpg`,
      list: episodes(1),
    }),
  });

  await fixture.run();

  assert.equal(storedMarker(fixture.data, "tmdb:20")?.name, "Recent show");
  assert.equal(fixture.data.watchedSeries?.["tmdb:21"], undefined);
});

test("a gap leaves the pointer before the missing episode", async () => {
  const data = emptyUserData();
  data.watchedSeries = {
    "tmdb:20": { name: "Show", season: 1, episode: 2, updatedAt: "2026-01-01T00:00:00.000Z" },
  };
  const fixture = harness({
    data,
    watchedShows: async () => page([show({
      seasons: [{ number: 1, episodes: [
        { number: 4, plays: 1, lastWatchedAt: "2026-01-09T00:00:00.000Z" },
      ] }],
    })]),
    episodes: async () => ({ name: "Metadata show", list: episodes(4) }),
  });

  await fixture.run();

  assert.equal(storedMarker(fixture.data, "tmdb:20")?.episode, 2);
});

test("an explicit unwatched row stops the pointer before it", async () => {
  const data = emptyUserData();
  data.watchedSeries = {
    "tmdb:20": { name: "Show", season: 1, episode: 2, updatedAt: "2026-01-01T00:00:00.000Z" },
  };
  data.watched = {
    [watchedItemKey("episode", "tmdb:20", 1, 4)]: {
      played: 0,
      plays: 1,
      origin: "manual",
      updatedAt: "2026-01-09T00:00:00.000Z",
    },
  };
  const fixture = harness({
    data,
    watchedShows: async () => page([show({
      seasons: [{ number: 1, episodes: [
        { number: 3, plays: 1, lastWatchedAt: "2026-01-03T00:00:00.000Z" },
        { number: 5, plays: 1, lastWatchedAt: "2026-01-08T00:00:00.000Z" },
      ] }],
    })]),
    episodes: async () => ({ name: "Metadata show", list: episodes(5) }),
  });

  await fixture.run();

  assert.equal(storedMarker(fixture.data, "tmdb:20")?.episode, 3);
});

test("the 60-pointer bound blocks a new pointer but still permits an existing move", async () => {
  const data = emptyUserData();
  data.watchedSeries = {
    "tmdb:20": { name: "Existing", season: 1, episode: 1, updatedAt: "2026-01-01T00:00:00.000Z" },
    ...Object.fromEntries(Array.from({ length: 59 }, (_, index) => [
      `other:${index}`,
      { name: `Other ${index}`, season: 1, episode: 1, updatedAt: "2026-01-02T00:00:00.000Z" },
    ])),
  };
  const fixture = harness({
    data,
    watchedShows: async () => page([
      show({
        show: { ids: { tmdb: 20 } },
        seasons: [{ number: 1, episodes: [
          { number: 2, plays: 1, lastWatchedAt: "2026-01-09T00:00:00.000Z" },
        ] }],
      }),
      show({
        show: { ids: { tmdb: 30 } },
        seasons: [{ number: 1, episodes: [
          { number: 1, plays: 1, lastWatchedAt: "2026-01-08T00:00:00.000Z" },
        ] }],
      }),
    ]),
    episodes: async () => ({ name: "Metadata show", list: episodes(2) }),
  });

  await fixture.run();

  assert.equal(storedMarker(fixture.data, "tmdb:20")?.episode, 2);
  assert.equal(fixture.data.watchedSeries?.["tmdb:30"], undefined);
  assert.equal(Object.keys(fixture.data.watchedSeries ?? {}).length, 60);
});

test("a metadata failure leaves that pointer alone, moves others, and still stores sync", async () => {
  const data = emptyUserData();
  data.watchedSeries = {
    "tmdb:20": { name: "Fails", season: 1, episode: 1, updatedAt: "2026-01-01T00:00:00.000Z" },
    "tmdb:30": { name: "Moves", season: 1, episode: 1, updatedAt: "2026-01-01T00:00:00.000Z" },
  };
  const fixture = harness({
    data,
    watchedShows: async () => page([
      show({
        show: { ids: { tmdb: 20 } },
        seasons: [{ number: 1, episodes: [
          { number: 2, plays: 1, lastWatchedAt: "2026-01-09T00:00:00.000Z" },
        ] }],
      }),
      show({
        show: { ids: { tmdb: 30 } },
        seasons: [{ number: 1, episodes: [
          { number: 2, plays: 1, lastWatchedAt: "2026-01-08T00:00:00.000Z" },
        ] }],
      }),
    ]),
    episodes: async (_userId, seriesId) => {
      if (seriesId === "tmdb:20") throw new Error("metadata unavailable");
      return { name: "Metadata show", list: episodes(2) };
    },
  });

  await fixture.run();

  assert.equal(storedMarker(fixture.data, "tmdb:20")?.episode, 1);
  assert.equal(storedMarker(fixture.data, "tmdb:30")?.episode, 2);
  assert.ok(fixture.link()?.sync);
});

test("a disconnect during metadata reads writes no pointer", async () => {
  const data = emptyUserData();
  data.watchedSeries = {
    "tmdb:20": { name: "Show", season: 1, episode: 1, updatedAt: "2026-01-01T00:00:00.000Z" },
  };
  let fixture!: Harness;
  fixture = harness({
    data,
    watchedShows: async () => page([show({
      seasons: [{ number: 1, episodes: [
        { number: 2, plays: 1, lastWatchedAt: "2026-01-09T00:00:00.000Z" },
      ] }],
    })]),
    episodes: async () => {
      await fixture.gate.cancel(USER);
      return { name: "Metadata show", list: episodes(2) };
    },
  });

  await fixture.run();

  assert.equal(storedMarker(data, "tmdb:20")?.episode, 1);
  assert.equal(fixture.link()?.sync, undefined);
});

test("an import of an early episode never moves the pointer backwards", async () => {
  const data = emptyUserData();
  data.watchedSeries = {
    "tmdb:20": { name: "Show", season: 2, episode: 3, updatedAt: "2026-01-01T00:00:00.000Z" },
  };
  const fixture = harness({
    data,
    watchedShows: async () => page([show({
      seasons: [{ number: 1, episodes: [
        { number: 1, plays: 1, lastWatchedAt: "2026-01-09T00:00:00.000Z" },
      ] }],
    })]),
    episodes: async () => ({
      name: "Metadata show",
      list: [{ season: 1, episode: 1 }, { season: 2, episode: 3 }, { season: 2, episode: 4 }],
    }),
  });

  await fixture.run();

  assert.deepEqual(fixture.data.watchedSeries?.["tmdb:20"], {
    name: "Show",
    season: 2,
    episode: 3,
    updatedAt: "2026-01-01T00:00:00.000Z",
  });
});

test("a watched row is only raised, origin is kept, and an equal row is not written", async () => {
  const data = emptyUserData();
  data.watched = {
    [watchedItemKey("movie", "tt1", 0, 0)]: {
      played: 1,
      plays: 2,
      lastPlayed: "2026-01-02T00:00:00.000Z",
      origin: "manual",
      updatedAt: "2026-01-02T00:00:00.000Z",
    },
  };
  const fixture = harness({
    data,
    watchedMovies: async () => page([movie({ plays: 1, lastWatchedAt: "2026-01-01T00:00:00.000Z" })]),
  });
  await fixture.run();
  assert.deepEqual(watchedItemsOf(fixture.data)[watchedItemKey("movie", "tt1", 0, 0)], {
    played: 1,
    plays: 2,
    lastPlayed: "2026-01-02T00:00:00.000Z",
    origin: "manual",
    updatedAt: "2026-01-02T00:00:00.000Z",
  });
  assert.equal(fixture.writes(), 0);

  const raised = applyImported(data, [{
    kind: "movie",
    ids: { imdb: "tt1" },
    season: 0,
    episode: 0,
    plays: 4,
    lastWatchedAt: "2026-01-05T00:00:00.000Z",
  }], "trakt", new Date(NOW));
  assert.deepEqual(raised, { written: 1, skipped: 0 });
  assert.equal(watchedItemsOf(data)[watchedItemKey("movie", "tt1", 0, 0)]?.origin, "manual");
  assert.equal(watchedItemsOf(data)[watchedItemKey("movie", "tt1", 0, 0)]?.plays, 4);
  assert.equal(watchedItemsOf(data)[watchedItemKey("movie", "tt1", 0, 0)]?.lastPlayed, "2026-01-05T00:00:00.000Z");
});

test("unwatched marks newer than Trakt win and older ones become watched", async () => {
  const data = emptyUserData();
  data.watched = {
    [watchedItemKey("movie", "tt1", 0, 0)]: {
      played: 0,
      plays: 0,
      origin: "manual",
      updatedAt: "2026-01-05T00:00:00.000Z",
    },
    [watchedItemKey("movie", "tt2", 0, 0)]: {
      played: 0,
      plays: 0,
      origin: "manual",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  };
  const fixture = harness({
    data,
    watchedMovies: async () => page([
      movie(),
      movie({ movie: { ids: { imdb: "tt2" } }, plays: 2 }),
    ]),
  });
  await fixture.run();
  assert.equal(watchedItemsOf(fixture.data)[watchedItemKey("movie", "tt1", 0, 0)]?.played, 0);
  assert.equal(watchedItemsOf(fixture.data)[watchedItemKey("movie", "tt2", 0, 0)]?.played, 1);
  assert.equal(watchedItemsOf(fixture.data)[watchedItemKey("movie", "tt2", 0, 0)]?.plays, 2);
});

test("a Trakt view newer than an unwatch here drops the removal still queued for it", async () => {
  const data = emptyUserData();
  data.watched = {
    [watchedItemKey("movie", "tt1", 0, 0)]: { played: 0, plays: 0, origin: "manual", updatedAt: "2026-01-05T00:00:00.000Z" },
    [watchedItemKey("movie", "tt2", 0, 0)]: { played: 0, plays: 0, origin: "manual", updatedAt: "2026-01-01T00:00:00.000Z" },
  };
  const removal = (imdb: string) => ({
    provider: "trakt" as const, kind: "movie" as const, ids: { imdb }, season: 0, episode: 0,
    watchedAt: "2026-01-01T00:00:00.000Z", queuedAt: "2026-01-01T00:00:00.000Z", action: "remove" as const,
  });
  data.trackerOutbox = { older: removal("tt1"), revived: removal("tt2") };
  const fixture = harness({
    data,
    watchedMovies: async () => page([
      movie(),
      movie({ movie: { ids: { imdb: "tt2" } }, plays: 2 }),
    ]),
  });
  await fixture.run();
  assert.deepEqual(Object.keys(fixture.data.trackerOutbox ?? {}), ["older"]);
});

test("a newer imported view reuses the local row under a removal alias and drops that removal", () => {
  const data = emptyUserData();
  const localKey = watchedItemKey("movie", "tt1", 0, 0);
  data.watched = {
    [localKey]: { played: 0, plays: 0, origin: "manual", updatedAt: "2026-01-05T00:00:00.000Z" },
  };
  data.trackerOutbox = {
    removal: {
      provider: "trakt",
      kind: "movie",
      ids: { imdb: "tt1", tmdb: 10 },
      season: 0,
      episode: 0,
      watchedAt: "2026-01-01T00:00:00.000Z",
      queuedAt: "2026-01-01T00:00:00.000Z",
      action: "remove",
    },
  };

  const result = applyImported(data, [{
    kind: "movie",
    ids: { tmdb: 10 },
    season: 0,
    episode: 0,
    plays: 2,
    lastWatchedAt: "2026-01-06T00:00:00.000Z",
  }], "trakt", new Date(NOW));

  assert.deepEqual(result, { written: 1, skipped: 0 });
  assert.deepEqual(Object.keys(watchedItemsOf(data)), [localKey]);
  assert.equal(watchedItemsOf(data)[localKey]?.played, 1);
  assert.equal(watchedItemsOf(data)[localKey]?.plays, 2);
  assert.deepEqual(data.trackerOutbox, {});
});

test("history cleared here ignores views at or before the clear time", async () => {
  const data = emptyUserData();
  data.watchHistoryClearedAt = "2026-01-03T00:00:00.000Z";
  const fixture = harness({
    data,
    watchedMovies: async () => page([
      movie({ lastWatchedAt: "2026-01-03T00:00:00.000Z" }),
      movie({ movie: { ids: { imdb: "tt2" } }, lastWatchedAt: "2026-01-04T00:00:00.000Z" }),
    ]),
  });
  await fixture.run();
  assert.equal(watchedItemsOf(fixture.data)[watchedItemKey("movie", "tt1", 0, 0)], undefined);
  assert.ok(watchedItemsOf(fixture.data)[watchedItemKey("movie", "tt2", 0, 0)]);
});

test("an item with no usable id and one with no time are counted as skipped", async () => {
  const fixture = harness({
    watchedMovies: async () => page([
      movie({ movie: { ids: {} } }),
      movie({ lastWatchedAt: undefined }),
    ]),
  });
  await fixture.run();
  assert.equal(fixture.link()?.sync?.skipped, 2);
  assert.deepEqual(watchedItemsOf(fixture.data), {});
});

test("an existing alias row is updated in place", async () => {
  const data = emptyUserData();
  data.watched = {
    [watchedItemKey("movie", "tmdb:10", 0, 0)]: {
      played: 0,
      plays: 0,
      origin: "manual",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  };
  const fixture = harness({
    data,
    watchedMovies: async () => page([movie({ movie: { ids: { imdb: "tt1", tmdb: 10 } }, plays: 2 })]),
  });
  await fixture.run();
  assert.equal(watchedItemsOf(fixture.data)[watchedItemKey("movie", "tt1", 0, 0)], undefined);
  assert.equal(watchedItemsOf(fixture.data)[watchedItemKey("movie", "tmdb:10", 0, 0)]?.played, 1);
});

test("an unchanged cursor performs no data write and a changed part reads history from the stored cursor", async () => {
  const starts: string[] = [];
  let episodes = "2026-01-04T00:00:00.000Z";
  const fixture = harness({
    sync: {
      at: "2026-01-09T12:00:00.000Z",
      moviesWatchedAt: "2026-01-03T00:00:00.000Z",
      episodesWatchedAt: episodes,
      imported: 1,
      skipped: 0,
    },
    lastActivities: async () => ({
      moviesWatchedAt: "2026-01-03T00:00:00.000Z",
      episodesWatchedAt: episodes,
    }),
    history: async (_token, kind, startAt) => {
      starts.push(`${kind}:${startAt}`);
      return page<TraktHistoryEvent>([{
        watchedAt: "2026-01-11T00:00:00.000Z",
        show: { ids: { tmdb: 20 } },
        episode: { season: 2, number: 3 },
      }]);
    },
  });
  await fixture.run();
  assert.deepEqual(starts, []);
  assert.equal(fixture.writes(), 0);
  assert.equal(fixture.linkWrites(), 0);
  assert.equal(fixture.sync.lastCompletedAt(USER), new Date(NOW).toISOString());

  episodes = "2026-01-10T00:00:00.000Z";
  await fixture.run();
  assert.deepEqual(starts, ["episodes:2026-01-03T23:59:00.000Z"]);
  assert.equal(watchedItemsOf(fixture.data)[watchedItemKey("episode", "tmdb:20", 2, 3)]?.plays, 1);
});

test("a disconnect between pages stops before the next page and does not store sync", async () => {
  let firstPageWritten!: () => void;
  const wroteFirst = new Promise<void>((resolve) => { firstPageWritten = resolve; });
  let pageCalls = 0;
  const data = emptyUserData();
  const state = { addons: [], settings: {} as State["settings"], defaultsInstalled: true, users: [], userData: { [USER]: data } } satisfies State;
  let storeWrites = 0;
  let writesAtCancel = 0;
  const store = {
    users: () => state.users,
    userData: () => data,
    update: async (mutate: (value: State) => unknown) => {
      const result = mutate(state);
      if (result !== false) {
        storeWrites += 1;
        firstPageWritten();
      }
    },
  } as unknown as Store;
  let link: TrackerLink | undefined = {
    userId: USER,
    provider: "trakt",
    serviceUserId: "trakt-user",
    serviceUserName: "ada",
    secretRef: "secret",
    expiresAt: FUTURE,
    state: "ok",
    linkedAt: "2026-01-01T00:00:00.000Z",
  };
  const links = {
    link: () => link ? { ...link } : undefined,
    setSync: async (_userId: string, _provider: "trakt", sync: TrackerSyncState) => {
      if (link) link = { ...link, sync };
    },
    setState: async () => undefined,
    tokens: async () => ({ accessToken: "access", refreshToken: "refresh", expiresAt: FUTURE }),
    replaceTokens: async () => undefined,
  } as unknown as TrackerLinkStore;
  const client = {
    lastActivities: async () => ({}),
    watchedMovies: async (_token: string, pageNumber: number) => {
      pageCalls += 1;
      return page([movie({ movie: { ids: { imdb: `tt${pageNumber}` } } })], 2);
    },
    watchedShows: async () => page([]),
    history: async () => page<TraktHistoryEvent>([]),
  } as unknown as TraktClient;
  const gate = new LifecycleGate();
  const sync = new TrackerSync({
    store,
    links,
    client,
    gate,
    accountActive: () => true,
    follows: { findByMeta: () => undefined },
    episodes: async () => undefined,
    lists: { persistent: false } as ListStore,
    newListId: () => "lst_unused",
    clock: () => NOW,
    setTimer: (fn) => { queueMicrotask(fn); return undefined; },
  });
  sync.request(USER);
  await wroteFirst;
  writesAtCancel = storeWrites;
  await gate.cancel(USER);
  for (let turn = 0; turn < 20; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(pageCalls, 1);
  assert.equal(storeWrites, writesAtCancel);
  assert.equal(link.sync, undefined);
});

test("401 marks needs-sign-in and stops", async () => {
  const fixture = harness({
    lastActivities: async () => { throw new TraktError(401, "unauthorized"); },
  });
  await fixture.run();
  assert.equal(fixture.link()?.state, "needs-sign-in");
  assert.equal(fixture.link()?.sync, undefined);
});

test("429 waits and retries the same page", async () => {
  let calls = 0;
  const fixture = harness({
    watchedMovies: async (_token, pageNumber) => {
      calls += 1;
      if (calls === 1) throw new TraktError(429, "rate", 250);
      assert.equal(pageNumber, 1);
      return page([movie()]);
    },
  });
  await fixture.run();
  assert.equal(calls, 2);
  assert.ok(watchedItemsOf(fixture.data)[watchedItemKey("movie", "tt1", 0, 0)]);
});

test("an inactive account is never read", async () => {
  let calls = 0;
  const fixture = harness({
    active: false,
    lastActivities: async () => {
      calls += 1;
      return {};
    },
  });
  await fixture.run();
  assert.equal(calls, 0);
});

test("two views of one title in one page keep the newer time and count one row", () => {
  const data = emptyUserData();
  const view = (lastWatchedAt: string) => ({
    kind: "movie" as const,
    ids: { imdb: "tt7" },
    season: 0,
    episode: 0,
    plays: 1,
    lastWatchedAt,
  });
  const result = applyImported(data, [view("2026-01-10T00:00:00.000Z"), view("2026-01-09T00:00:00.000Z")], "trakt", new Date(NOW));
  assert.equal(result.written, 1);
  assert.equal(watchedItemsOf(data)[watchedItemKey("movie", "tt7", 0, 0)]?.lastPlayed, "2026-01-10T00:00:00.000Z");
});

test("a new pointer for a followed show is keyed by the id it was followed under", async () => {
  const fixture = harness({
    follows: (id) => id === "tmdb:30" ? follow() : undefined,
    watchedShows: async () => page([show({
      show: { ids: { imdb: "tt30", tmdb: 30 } },
      seasons: [{ number: 1, episodes: [{ number: 1, plays: 1, lastWatchedAt: "2026-01-08T00:00:00.000Z" }] }],
    })]),
    episodes: async () => ({ name: "Metadata show", list: episodes(2) }),
  });

  await fixture.run();

  assert.equal(storedMarker(fixture.data, "tmdb:30")?.episode, 1);
  assert.equal(fixture.data.watchedSeries?.["tt30"], undefined);
});

test("a run cut short during metadata reads moves the pointer on the next run", async () => {
  const data = emptyUserData();
  data.watchedSeries = {
    "tmdb:20": { name: "Show", season: 1, episode: 1, updatedAt: "2026-01-01T00:00:00.000Z" },
  };
  let cancelOnce = true;
  let fixture!: Harness;
  fixture = harness({
    data,
    watchedShows: async () => page([show({
      seasons: [{ number: 1, episodes: [
        { number: 2, plays: 1, lastWatchedAt: "2026-01-09T00:00:00.000Z" },
      ] }],
    })]),
    episodes: async () => {
      if (cancelOnce) {
        cancelOnce = false;
        await fixture.gate.cancel(USER);
      }
      return { name: "Metadata show", list: episodes(2) };
    },
  });

  await fixture.run();
  assert.equal(storedMarker(fixture.data, "tmdb:20")?.episode, 1);
  await fixture.run();
  assert.equal(storedMarker(fixture.data, "tmdb:20")?.episode, 2);
});

test("a pointer on a special is never moved onto a regular episode", async () => {
  const data = emptyUserData();
  data.watchedSeries = {
    "tmdb:20": { name: "Show", season: 0, episode: 1, updatedAt: "2026-01-01T00:00:00.000Z" },
  };
  const fixture = harness({
    data,
    watchedShows: async () => page([show({
      seasons: [{ number: 1, episodes: [
        { number: 1, plays: 1, lastWatchedAt: "2026-01-08T00:00:00.000Z" },
        { number: 2, plays: 1, lastWatchedAt: "2026-01-09T00:00:00.000Z" },
      ] }],
    })]),
    episodes: async () => ({ name: "Metadata show", list: episodes(2) }),
  });

  await fixture.run();

  assert.deepEqual(storedMarker(fixture.data, "tmdb:20"), { name: "Show", season: 0, episode: 1, updatedAt: "2026-01-01T00:00:00.000Z" });
});

test("an eligible pointer older than 100 recent shows still moves", async () => {
  const data = emptyUserData();
  data.watchedSeries = {
    "tmdb:20": { name: "Show", season: 1, episode: 1, updatedAt: "2025-01-01T00:00:00.000Z" },
  };
  const recent = Array.from({ length: 100 }, (_, index) => show({
    show: { ids: { tmdb: 1000 + index } },
    seasons: [{ number: 1, episodes: [{ number: 1, plays: 1, lastWatchedAt: "2026-01-08T00:00:00.000Z" }] }],
  }));
  const fixture = harness({
    data,
    watchedShows: async () => page([...recent, show({
      seasons: [{ number: 1, episodes: [
        { number: 1, plays: 1, lastWatchedAt: "2025-01-01T00:00:00.000Z" },
        { number: 2, plays: 1, lastWatchedAt: "2025-01-02T00:00:00.000Z" },
      ] }],
    })]),
    episodes: async () => ({ name: "Metadata show", list: episodes(2) }),
  });

  await fixture.run();

  assert.equal(storedMarker(fixture.data, "tmdb:20")?.episode, 2);
});

test("the stored sync time is when the run began, so a view during a long run is read next time", async () => {
  let now = NOW;
  const fixture = harness({
    clock: () => now,
    lastActivities: async () => {
      now += 10 * 60_000;
      return { moviesWatchedAt: "2026-01-03T00:00:00.000Z" };
    },
  });
  await fixture.run();
  assert.equal(fixture.link()?.sync?.at, new Date(NOW).toISOString());
});

test("a request while a run is still finishing runs again when it ends", async () => {
  let release!: () => void;
  let reads = 0;
  const fixture = harness({
    lastActivities: async () => {
      reads += 1;
      if (reads === 1) await new Promise<void>((resolve) => { release = resolve; });
      return { moviesWatchedAt: "2026-01-03T00:00:00.000Z" };
    },
  });
  fixture.sync.request(USER);
  for (let turn = 0; turn < 10 && reads === 0; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve));
  fixture.sync.request(USER);
  release();
  for (let turn = 0; turn < 100 && reads < 2; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(reads, 2);
});

test("the first watchlist sync creates one pinned list with Trakt items newest first", async (t) => {
  const lists = await persistentLists(t);
  const reads: string[] = [];
  const fixture = harness({
    lists,
    newListId: () => "lst_trakt_watchlist",
    serviceUserName: "Ada Lovelace",
    lastActivities: async () => ({ watchlistAt: "2026-01-10T00:00:00.000Z" }),
    watchlist: async (_token, kind, pageNumber) => {
      reads.push(`${kind}:${pageNumber}`);
      if (kind === "movies") {
        return page([
          listedMovie("2026-01-02T00:00:00.000Z", "Old film", { imdb: "tt1" }, 2020),
          listedMovie("2026-01-05T00:00:00.000Z", "New film", { imdb: "tt3" }, 2024),
        ]);
      }
      return page([
        listedShow("2026-01-01T00:00:00.000Z", "Older series", { imdb: "tt30", tmdb: 30 }),
        listedShow("2026-01-04T00:00:00.000Z", "Newer series", { tmdb: 20 }),
      ]);
    },
  });

  await fixture.run();

  assert.deepEqual(reads, ["movies:1", "shows:1"]);
  const owned = lists.ownedBy(USER);
  assert.equal(owned.length, 1);
  const list = owned[0]!;
  assert.equal(list.id, "lst_trakt_watchlist");
  assert.equal(list.name, "Trakt watchlist");
  assert.equal(list.sort, "manual");
  assert.equal(list.pinned, true);
  assert.deepEqual(list.source, {
    kind: "trakt",
    id: 1,
    url: "https://trakt.tv/users/Ada%20Lovelace/watchlist",
    syncedAt: new Date(NOW).toISOString(),
    skipped: 0,
    truncated: false,
  });
  assert.deepEqual(lists.items(list.id).map(({ type, titleId, name, year, position, origins }) => ({
    type, titleId, name, year, position, origins,
  })), [
    { type: "movie", titleId: "tt3", name: "New film", year: "2024", position: 0, origins: { catalog: true, remote: [] } },
    { type: "series", titleId: "tmdb:20", name: "Newer series", year: undefined, position: 1, origins: { catalog: true, remote: [] } },
    { type: "movie", titleId: "tt1", name: "Old film", year: "2020", position: 2, origins: { catalog: true, remote: [] } },
    { type: "series", titleId: "tt30", name: "Older series", year: undefined, position: 3, origins: { catalog: true, remote: [] } },
  ]);
  assert.equal(fixture.link()?.watchlistListId, list.id);
  assert.equal(fixture.link()?.sync?.watchlistAt, "2026-01-10T00:00:00.000Z");
  assert.equal(JSON.stringify(list).includes("trakt-user"), false);
  assert.equal(JSON.stringify(list).includes("accessToken"), false);
});

test("an unchanged watchlist marker reads no watchlist page and writes nothing", async (t) => {
  const lists = await persistentLists(t);
  const watchlistAt = "2026-01-10T00:00:00.000Z";
  const list = await lists.create(USER, { name: "Trakt watchlist", sort: "manual" }, "2026-01-01T00:00:00.000Z", "lst_watchlist_same", {
    source: {
      kind: "trakt",
      id: 1,
      url: "https://trakt.tv/users/ada/watchlist",
      syncedAt: "2026-01-01T00:00:00.000Z",
    },
    items: [{ type: "movie", titleId: "tt1", name: "One", origins: { catalog: true, remote: [] } }],
  });
  const before = structuredClone(list);
  let reads = 0;
  const fixture = harness({
    lists,
    watchlistListId: list.id,
    sync: {
      at: "2026-01-09T12:00:00.000Z",
      moviesWatchedAt: "2026-01-03T00:00:00.000Z",
      episodesWatchedAt: "2026-01-04T00:00:00.000Z",
      watchlistAt,
      imported: 0,
      skipped: 0,
    },
    lastActivities: async () => ({
      moviesWatchedAt: "2026-01-03T00:00:00.000Z",
      episodesWatchedAt: "2026-01-04T00:00:00.000Z",
      watchlistAt,
    }),
    watchlist: async () => {
      reads += 1;
      return page([]);
    },
  });

  await fixture.run();

  assert.equal(reads, 0);
  assert.equal(fixture.writes(), 0);
  assert.equal(fixture.linkWrites(), 0);
  assert.deepEqual(lists.get(list.id), before);
  assert.deepEqual(lists.items(list.id).map((item) => item.titleId), ["tt1"]);
});

test("a changed watchlist marker commits additions and removals to the same list", async (t) => {
  const lists = await persistentLists(t);
  const list = await lists.create(USER, { name: "Trakt watchlist", sort: "manual" }, "2026-01-01T00:00:00.000Z", "lst_watchlist_changed", {
    source: {
      kind: "trakt",
      id: 1,
      url: "https://trakt.tv/users/ada/watchlist",
      syncedAt: "2026-01-01T00:00:00.000Z",
    },
    items: [
      { type: "movie", titleId: "ttold", name: "Old", origins: { catalog: true, remote: [] } },
      { type: "movie", titleId: "ttkeep", name: "Keep", origins: { catalog: true, remote: [] } },
    ],
  });
  const fixture = harness({
    lists,
    watchlistListId: list.id,
    sync: {
      at: "2026-01-09T12:00:00.000Z",
      moviesWatchedAt: "2026-01-03T00:00:00.000Z",
      episodesWatchedAt: "2026-01-04T00:00:00.000Z",
      watchlistAt: "2026-01-09T00:00:00.000Z",
      imported: 0,
      skipped: 0,
    },
    lastActivities: async () => ({
      moviesWatchedAt: "2026-01-03T00:00:00.000Z",
      episodesWatchedAt: "2026-01-04T00:00:00.000Z",
      watchlistAt: "2026-01-10T00:00:00.000Z",
    }),
    watchlist: async (_token, kind) => kind === "movies"
      ? page([
        listedMovie("2026-01-08T00:00:00.000Z", "Keep", { imdb: "tt3" }),
        listedMovie("2026-01-09T00:00:00.000Z", "New", { imdb: "tt2" }),
      ])
      : page([]),
  });

  await fixture.run();

  assert.equal(lists.ownedBy(USER).length, 1);
  assert.deepEqual(lists.items(list.id).map(({ titleId, position }) => ({ titleId, position })), [
    { titleId: "tt2", position: 0 },
    { titleId: "tt3", position: 1 },
  ]);
  const updated = lists.get(list.id)!;
  assert.equal(updated.source?.kind, "trakt");
  assert.equal(updated.source?.syncedAt, new Date(NOW).toISOString());
  assert.equal(updated.source?.skipped, 0);
  assert.equal(updated.source?.truncated, false);
  assert.equal(fixture.link()?.sync?.watchlistAt, "2026-01-10T00:00:00.000Z");
});

test("a watchlist sync keeps a queued add and drops a queued remove", async (t) => {
  const lists = await persistentLists(t);
  const list = await lists.create(USER, { name: "Trakt watchlist", sort: "manual" }, "2026-01-01T00:00:00.000Z", "lst_watchlist_pending", {
    source: {
      kind: "trakt",
      id: 1,
      url: "https://trakt.tv/users/ada/watchlist",
      syncedAt: "2026-01-01T00:00:00.000Z",
    },
    items: [
      { type: "movie", titleId: "tt1", name: "Added here", origins: { catalog: true, remote: [] } },
      { type: "movie", titleId: "tt2", name: "Removed here", origins: { catalog: true, remote: [] } },
    ],
  });
  const data = emptyUserData();
  queueWatchlistChange(data, ["trakt"], { type: "movie", titleId: "tt1" }, "watchlist-add", new Date(NOW));
  queueWatchlistChange(data, ["trakt"], { type: "movie", titleId: "tt2" }, "watchlist-remove", new Date(NOW));
  const fixture = harness({
    data,
    lists,
    watchlistListId: list.id,
    sync: {
      at: "2026-01-09T12:00:00.000Z",
      moviesWatchedAt: "2026-01-03T00:00:00.000Z",
      episodesWatchedAt: "2026-01-04T00:00:00.000Z",
      watchlistAt: "2026-01-09T00:00:00.000Z",
      imported: 0,
      skipped: 0,
    },
    lastActivities: async () => ({
      moviesWatchedAt: "2026-01-03T00:00:00.000Z",
      episodesWatchedAt: "2026-01-04T00:00:00.000Z",
      watchlistAt: "2026-01-10T00:00:00.000Z",
    }),
    watchlist: async (_token, kind) => kind === "movies"
      ? page([
        listedMovie("2026-01-08T00:00:00.000Z", "Removed here", { imdb: "tt2" }),
        listedMovie("2026-01-07T00:00:00.000Z", "Kept", { imdb: "tt3" }),
      ])
      : page([]),
  });

  await fixture.run();

  assert.deepEqual(lists.items(list.id).map((item) => item.titleId), ["tt3", "tt1"]);
  assert.equal(Object.keys(data.trackerOutbox ?? {}).length, 2);
});

test("an empty Trakt watchlist keeps a queued add whose local row uses a shared alias", async (t) => {
  const lists = await persistentLists(t);
  const list = await lists.create(USER, { name: "Trakt watchlist", sort: "manual" }, "2026-01-01T00:00:00.000Z", "lst_watchlist_local_add", {
    source: { kind: "trakt", id: 1, url: "https://trakt.tv/users/ada/watchlist" },
    items: [{
      type: "movie",
      titleId: "tmdb:603",
      name: "The Matrix",
      origins: { catalog: true, remote: [] },
    }],
  });
  const data = emptyUserData();
  queueWatchlistChange(data, ["trakt"], {
    type: "movie",
    titleId: "tt0133093",
    aliases: ["tmdb:603"],
  }, "watchlist-add", new Date(NOW));
  const fixture = harness({
    data,
    lists,
    watchlistListId: list.id,
    lastActivities: async () => ({ watchlistAt: "2026-01-10T00:00:00.000Z" }),
    watchlist: async () => page([]),
  });

  await fixture.run();

  assert.deepEqual(lists.items(list.id).map((item) => item.titleId), ["tmdb:603"]);
});

test("a queued removal drops a fetched Trakt movie that shares only its TMDB id", async (t) => {
  const lists = await persistentLists(t);
  const list = await lists.create(USER, { name: "Trakt watchlist", sort: "manual" }, "2026-01-01T00:00:00.000Z", "lst_watchlist_shared_remove", {
    source: { kind: "trakt", id: 1, url: "https://trakt.tv/users/ada/watchlist" },
    items: [{
      type: "movie",
      titleId: "tt0133093",
      name: "The Matrix",
      origins: { catalog: true, remote: [] },
    }],
  });
  const data = emptyUserData();
  queueWatchlistChange(data, ["trakt"], {
    type: "movie",
    titleId: "tt0133093",
    aliases: ["tmdb:603"],
  }, "watchlist-remove", new Date(NOW));
  const fixture = harness({
    data,
    lists,
    watchlistListId: list.id,
    lastActivities: async () => ({ watchlistAt: "2026-01-10T00:00:00.000Z" }),
    watchlist: async (_token, kind) => kind === "movies"
      ? page([listedMovie("2026-01-09T00:00:00.000Z", "The Matrix", { tmdb: 603 })])
      : page([]),
  });

  await fixture.run();

  assert.deepEqual(lists.items(list.id), []);
});

test("a TMDB-only queued add does not duplicate a fetched Trakt movie with both ids", async (t) => {
  const lists = await persistentLists(t);
  const list = await lists.create(USER, { name: "Trakt watchlist", sort: "manual" }, "2026-01-01T00:00:00.000Z", "lst_watchlist_shared_add", {
    source: { kind: "trakt", id: 1, url: "https://trakt.tv/users/ada/watchlist" },
    items: [{
      type: "movie",
      titleId: "tmdb:603",
      name: "The Matrix",
      origins: { catalog: true, remote: [] },
    }],
  });
  const data = emptyUserData();
  queueWatchlistChange(data, ["trakt"], {
    type: "movie",
    titleId: "tmdb:603",
  }, "watchlist-add", new Date(NOW));
  const fixture = harness({
    data,
    lists,
    watchlistListId: list.id,
    lastActivities: async () => ({ watchlistAt: "2026-01-10T00:00:00.000Z" }),
    watchlist: async (_token, kind) => kind === "movies"
      ? page([listedMovie("2026-01-09T00:00:00.000Z", "The Matrix", { imdb: "tt0133093", tmdb: 603 })])
      : page([]),
  });

  await fixture.run();

  assert.deepEqual(lists.items(list.id).map((item) => item.titleId), ["tt0133093"]);
});

test("a deleted or unlinked Trakt list is never recreated or written", async (t) => {
  const lists = await persistentLists(t);
  const oldSync: TrackerSyncState = {
    at: "2026-01-09T12:00:00.000Z",
    moviesWatchedAt: "2026-01-03T00:00:00.000Z",
    episodesWatchedAt: "2026-01-04T00:00:00.000Z",
    watchlistAt: "2026-01-09T00:00:00.000Z",
    imported: 0,
    skipped: 0,
  };
  const changedActivities: TraktClient["lastActivities"] = async () => ({
    moviesWatchedAt: "2026-01-03T00:00:00.000Z",
    episodesWatchedAt: "2026-01-04T00:00:00.000Z",
    watchlistAt: "2026-01-10T00:00:00.000Z",
  });

  const deleted = await lists.create(USER, { name: "Trakt watchlist", sort: "manual" }, "2026-01-01T00:00:00.000Z", "lst_watchlist_deleted", {
    source: { kind: "trakt", id: 1, url: "https://trakt.tv/users/ada/watchlist" },
    items: [{ type: "movie", titleId: "tt1", name: "One", origins: { catalog: true, remote: [] } }],
  });
  await lists.remove(deleted.id);
  let deletedReads = 0;
  const deletedFixture = harness({
    lists,
    watchlistListId: deleted.id,
    sync: oldSync,
    lastActivities: changedActivities,
    watchlist: async () => {
      deletedReads += 1;
      return page([]);
    },
  });
  await deletedFixture.run();
  assert.equal(deletedReads, 0);
  assert.equal(lists.get(deleted.id), undefined);
  assert.equal(deletedFixture.link()?.watchlistListId, deleted.id);

  const unlinked = await lists.create(USER, { name: "Trakt watchlist", sort: "manual" }, "2026-01-01T00:00:00.000Z", "lst_watchlist_unlinked", {
    source: { kind: "trakt", id: 1, url: "https://trakt.tv/users/ada/watchlist" },
    items: [{ type: "movie", titleId: "ttkeep", name: "Keep", origins: { catalog: true, remote: [] } }],
  });
  await lists.setSource(unlinked.id, undefined);
  const before = structuredClone(lists.get(unlinked.id));
  let unlinkedReads = 0;
  const unlinkedFixture = harness({
    lists,
    watchlistListId: unlinked.id,
    sync: oldSync,
    lastActivities: changedActivities,
    watchlist: async () => {
      unlinkedReads += 1;
      return page([]);
    },
  });
  await unlinkedFixture.run();

  assert.equal(unlinkedReads, 0);
  assert.deepEqual(lists.get(unlinked.id), before);
  assert.equal(lists.get(unlinked.id)?.source, undefined);
  assert.deepEqual(lists.items(unlinked.id).map((item) => item.titleId), ["ttkeep"]);
});

test("a disconnect during the watchlist read writes no list", async (t) => {
  const lists = await persistentLists(t);
  let entered!: () => void;
  const reading = new Promise<void>((resolve) => { entered = resolve; });
  let aborted = false;
  const fixture = harness({
    lists,
    lastActivities: async () => ({ watchlistAt: "2026-01-10T00:00:00.000Z" }),
    watchlist: async (_token, _kind, _page, signal) => {
      entered();
      await new Promise<void>((_resolve, reject) => {
        const stop = () => {
          aborted = true;
          reject(signal?.reason ?? new Error("aborted"));
        };
        if (signal?.aborted) stop();
        else signal?.addEventListener("abort", stop, { once: true });
      });
      return page([]);
    },
  });

  fixture.sync.request(USER);
  await reading;
  fixture.setActive(false);
  await fixture.gate.cancel(USER);
  for (let turn = 0; turn < 20; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve));

  assert.equal(aborted, true);
  assert.equal(lists.ownedBy(USER).length, 0);
  assert.equal(fixture.link()?.watchlistListId, undefined);
  assert.equal(fixture.link()?.sync, undefined);
});

test("a failed watchlist read stores no cursor and leaves the list as it was", async (t) => {
  const lists = await persistentLists(t);
  const list = await lists.create(USER, { name: "Trakt watchlist", sort: "manual" }, "2026-01-01T00:00:00.000Z", "lst_watchlist_failed", {
    source: { kind: "trakt", id: 1, url: "https://trakt.tv/users/ada/watchlist", syncedAt: "2026-01-01T00:00:00.000Z" },
    items: [{ type: "movie", titleId: "ttold", name: "Old", origins: { catalog: true, remote: [] } }],
  });
  const beforeList = structuredClone(lists.get(list.id));
  const beforeItems = structuredClone(lists.items(list.id));
  const beforeSync: TrackerSyncState = {
    at: "2026-01-09T12:00:00.000Z",
    moviesWatchedAt: "2026-01-03T00:00:00.000Z",
    episodesWatchedAt: "2026-01-04T00:00:00.000Z",
    watchlistAt: "2026-01-09T00:00:00.000Z",
    imported: 0,
    skipped: 0,
  };
  let reads = 0;
  const fixture = harness({
    lists,
    watchlistListId: list.id,
    sync: beforeSync,
    lastActivities: async () => ({
      moviesWatchedAt: "2026-01-03T00:00:00.000Z",
      episodesWatchedAt: "2026-01-04T00:00:00.000Z",
      watchlistAt: "2026-01-10T00:00:00.000Z",
    }),
    watchlist: async () => {
      reads += 1;
      throw new TraktError(503, "server");
    },
  });

  await fixture.run();

  assert.equal(reads, 1);
  assert.equal(fixture.linkWrites(), 0);
  assert.deepEqual(fixture.link()?.sync, beforeSync);
  assert.deepEqual(lists.get(list.id), beforeList);
  assert.deepEqual(lists.items(list.id), beforeItems);
});

test("a Trakt list the link never recorded is taken over, not created a second time", async (t) => {
  const lists = await persistentLists(t);
  await lists.create(USER, { name: "Trakt watchlist", sort: "manual" }, "2026-01-01T00:00:00.000Z", "lst_orphan", {
    source: { kind: "trakt", id: 1, url: "https://trakt.tv/users/ada/watchlist" },
  });
  const fixture = harness({
    lists,
    newListId: () => "lst_second",
    lastActivities: async () => ({ watchlistAt: "2026-01-10T00:00:00.000Z" }),
    watchlist: async (_token, kind) => page(kind === "movies"
      ? [listedMovie("2026-01-05T00:00:00.000Z", "New film", { imdb: "tt3" }, 2024)]
      : []),
  });

  await fixture.run();

  assert.deepEqual(lists.ownedBy(USER).map((list) => list.id), ["lst_orphan"]);
  assert.deepEqual(lists.items("lst_orphan").map((item) => item.titleId), ["tt3"]);
  assert.equal(fixture.link()?.watchlistListId, "lst_orphan");
  assert.equal(lists.items("lst_orphan")[0]?.poster, "https://images.metahub.space/poster/small/tt3/img");
  assert.equal(lists.get("lst_orphan")?.pinned, true);
});
