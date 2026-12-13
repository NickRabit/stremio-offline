import assert from "node:assert/strict";
import test from "node:test";
import type { State, Store } from "../store.js";
import { emptyUserData, type UserData } from "../users.js";
import { watchedItemKey, watchedItemsOf } from "../watch-history.js";
import { LifecycleGate } from "./lifecycle-gate.js";
import type { TrackerLinkStore } from "./link-store.js";
import { applyImported, TrackerSync } from "./sync.js";
import {
  TraktError,
  type Page,
  type TraktClient,
  type TraktHistoryEvent,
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

const page = <T>(items: T[], pageCount = 1): Page<T> => ({ items, pageCount, dropped: 0 });

interface Harness {
  sync: TrackerSync;
  data: UserData;
  gate: LifecycleGate;
  client: {
    lastActivities: TraktClient["lastActivities"];
    watchedMovies: TraktClient["watchedMovies"];
    watchedShows: TraktClient["watchedShows"];
    history: TraktClient["history"];
    addHistory: TraktClient["addHistory"];
  };
  link: () => TrackerLink | undefined;
  setActive(value: boolean): void;
  writes(): number;
  run(): Promise<void>;
}

function harness(options: {
  sync?: TrackerSyncState;
  data?: UserData;
  active?: boolean;
  lastActivities?: TraktClient["lastActivities"];
  watchedMovies?: TraktClient["watchedMovies"];
  watchedShows?: TraktClient["watchedShows"];
  history?: TraktClient["history"];
} = {}): Harness {
  const data = options.data ?? emptyUserData();
  let link: TrackerLink | undefined = {
    userId: USER,
    provider: "trakt",
    serviceUserId: "trakt-user",
    serviceUserName: "ada",
    secretRef: "secret",
    expiresAt: FUTURE,
    state: "ok",
    linkedAt: "2026-01-01T00:00:00.000Z",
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
      if (link) link = { ...link, sync: { ...sync } };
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
    history: options.history ?? (async () => page<TraktHistoryEvent>([])),
    addHistory: async () => {
      throw new Error("Tracker sync must never send to Trakt.");
    },
  };
  const gate = new LifecycleGate();
  const sync = new TrackerSync({
    store,
    links,
    client: client as unknown as TraktClient,
    gate,
    accountActive: () => active,
    clock: () => NOW,
    setTimer: (fn) => {
      queueMicrotask(fn);
      return undefined;
    },
  });
  return {
    sync,
    data,
    gate,
    client,
    link: () => link,
    setActive(value) { active = value; },
    writes: () => writes,
    async run() {
      sync.request(USER);
      for (let turn = 0; turn < 100; turn += 1) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (!sync.running(USER)) return;
      }
      throw new Error("Tracker sync did not finish.");
    },
  };
}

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
