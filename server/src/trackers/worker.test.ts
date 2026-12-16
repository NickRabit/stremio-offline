import assert from "node:assert/strict";
import test from "node:test";
import type { Store, State } from "../store.js";
import { emptyUserData, type UserData } from "../users.js";
import { LifecycleGate } from "./lifecycle-gate.js";
import { TraktError } from "./trakt-client.js";
import type { TrackerWorkerDeps } from "./worker.js";
import { TrackerWorker } from "./worker.js";
import type { OutboxEntry, TrackerLink, TrackerTokens } from "./types.js";

const USER = "usr_00000001";
const FUTURE = "2099-01-01T00:00:00.000Z";

const entry = (id: string, over: Partial<OutboxEntry> = {}): OutboxEntry => ({
  provider: "trakt",
  kind: "movie",
  ids: { imdb: id },
  season: 0,
  episode: 0,
  watchedAt: "released",
  queuedAt: "2026-01-01T00:00:00.000Z",
  ...over,
});

interface Harness {
  worker: TrackerWorker;
  store: Store;
  data: UserData;
  writes: () => number;
  stateWrites: () => Array<{ state: string; expiresAt: string }>;
  addCalls: () => Array<{ token: string; entries: readonly OutboxEntry[] }>;
  removeCalls: () => Array<{ token: string; entries: readonly OutboxEntry[] }>;
  watchlistAddCalls: () => Array<{ token: string; entries: readonly OutboxEntry[] }>;
  watchlistRemoveCalls: () => Array<{ token: string; entries: readonly OutboxEntry[] }>;
  watchlistDeliveredCalls: () => string[];
  watchlistDroppedCalls: () => Array<{
    userId: string;
    entries: readonly OutboxEntry[];
    outboxAtCall: string[];
  }>;
  replaceCalls: () => TrackerTokens[];
  refreshCalls: () => number;
  accountActive: { value: boolean };
  state: { link: TrackerLink; tokens: TrackerTokens };
}

function harness(options: {
  now?: number;
  entries?: Record<string, OutboxEntry>;
  expiresAt?: string;
  addHistory?: TrackerWorkerDeps["client"]["addHistory"];
  removeHistory?: TrackerWorkerDeps["client"]["removeHistory"];
  addWatchlist?: TrackerWorkerDeps["client"]["addWatchlist"];
  removeWatchlist?: TrackerWorkerDeps["client"]["removeWatchlist"];
  watchlistDelivered?: TrackerWorkerDeps["watchlistDelivered"];
  watchlistDropped?: TrackerWorkerDeps["watchlistDropped"];
  refresh?: TrackerWorkerDeps["client"]["refresh"];
  replaceTokens?: (tokens: TrackerTokens) => void;
  setTimer?: TrackerWorkerDeps["setTimer"];
  clock?: () => number;
} = {}): Harness {
  const data: UserData = {
    ...emptyUserData(),
    trackerOutbox: options.entries ?? { first: entry("tt1") },
  };
  const state: { link: TrackerLink; tokens: TrackerTokens } = {
    link: {
      userId: USER,
      provider: "trakt",
      serviceUserId: "trakt-user",
      serviceUserName: "ada",
      secretRef: "secret",
      expiresAt: options.expiresAt ?? FUTURE,
      state: "ok",
      linkedAt: "2026-01-01T00:00:00.000Z",
    },
    tokens: { accessToken: "access", refreshToken: "refresh", expiresAt: options.expiresAt ?? FUTURE },
  };
  let writes = 0;
  const stateWrites: Array<{ state: string; expiresAt: string }> = [];
  const addCalls: Array<{ token: string; entries: readonly OutboxEntry[] }> = [];
  const removeCalls: Array<{ token: string; entries: readonly OutboxEntry[] }> = [];
  const watchlistAddCalls: Array<{ token: string; entries: readonly OutboxEntry[] }> = [];
  const watchlistRemoveCalls: Array<{ token: string; entries: readonly OutboxEntry[] }> = [];
  const watchlistDeliveredCalls: string[] = [];
  const watchlistDroppedCalls: Array<{
    userId: string;
    entries: readonly OutboxEntry[];
    outboxAtCall: string[];
  }> = [];
  const replaceCalls: TrackerTokens[] = [];
  let refreshCalls = 0;
  const accountActive = { value: true };
  const storeState: State = {
    addons: [],
    settings: {} as State["settings"],
    defaultsInstalled: true,
    users: [{ id: USER, username: "ada", passwordHash: "", secret: "", role: "admin", createdAt: "", permissions: { downloadToLibrary: true, downloadToDevice: true }, permissionsVersion: 0 }],
    userData: { [USER]: data },
  };
  const store = {
    users: () => storeState.users ?? [],
    userData: (userId: string) => storeState.userData?.[userId] ?? emptyUserData(),
    update: async (mutate: (state: State) => unknown) => {
      const result = mutate(storeState);
      if (result !== false) writes += 1;
    },
  } as unknown as Store;
  const links = {
    link: () => ({ ...state.link }),
    tokens: async () => ({ ...state.tokens }),
    replaceTokens: async (_userId: string, _provider: "trakt", tokens: TrackerTokens) => {
      replaceCalls.push({ ...tokens });
      options.replaceTokens?.(tokens);
      state.tokens = { ...tokens };
      state.link = { ...state.link, expiresAt: tokens.expiresAt };
    },
    setState: async (_userId: string, _provider: "trakt", value: "ok" | "needs-sign-in" | "limit") => {
      state.link = { ...state.link, state: value };
      stateWrites.push({ state: value, expiresAt: state.link.expiresAt });
    },
  };
  const client = {
    addHistory: options.addHistory ?? (async (token: string, entries: readonly OutboxEntry[]) => {
      addCalls.push({ token, entries });
      return { added: entries.length, notFound: 0 };
    }),
    removeHistory: options.removeHistory ?? (async (token: string, entries: readonly OutboxEntry[]) => {
      removeCalls.push({ token, entries });
      return { removed: entries.length, notFound: 0 };
    }),
    addWatchlist: options.addWatchlist ?? (async (token: string, entries: readonly OutboxEntry[]) => {
      watchlistAddCalls.push({ token, entries });
      return { added: entries.length, notFound: 0, notFoundEntries: [] };
    }),
    removeWatchlist: options.removeWatchlist ?? (async (token: string, entries: readonly OutboxEntry[]) => {
      watchlistRemoveCalls.push({ token, entries });
      return { removed: entries.length, notFound: 0 };
    }),
    refresh: options.refresh ?? (async () => {
      refreshCalls += 1;
      return { accessToken: "new-access", refreshToken: "new-refresh", expiresAt: "2099-02-01T00:00:00.000Z" };
    }),
  };
  const worker = new TrackerWorker({
    store,
    links: links as unknown as TrackerWorkerDeps["links"],
    client: client as unknown as TrackerWorkerDeps["client"],
    gate: new LifecycleGate(),
    accountActive: () => accountActive.value,
    watchlistDelivered: (userId) => {
      watchlistDeliveredCalls.push(userId);
      options.watchlistDelivered?.(userId);
    },
    watchlistDropped: async (userId, entries) => {
      watchlistDroppedCalls.push({ userId, entries, outboxAtCall: Object.keys(data.trackerOutbox ?? {}) });
      await options.watchlistDropped?.(userId, entries);
    },
    clock: options.clock ?? (() => options.now ?? Date.parse("2026-01-02T00:00:00.000Z")),
    setTimer: options.setTimer,
  });
  return {
    worker,
    store,
    data,
    writes: () => writes,
    stateWrites: () => stateWrites,
    addCalls: () => addCalls,
    removeCalls: () => removeCalls,
    watchlistAddCalls: () => watchlistAddCalls,
    watchlistRemoveCalls: () => watchlistRemoveCalls,
    watchlistDeliveredCalls: () => watchlistDeliveredCalls,
    watchlistDroppedCalls: () => watchlistDroppedCalls,
    replaceCalls: () => replaceCalls,
    refreshCalls: () => refreshCalls,
    accountActive,
    state,
  };
}

test("2xx removes the batch with one store write", async () => {
  const fixture = harness();
  await fixture.worker.deliverOnce(USER);
  assert.equal(fixture.addCalls().length, 1);
  assert.deepEqual(fixture.data.trackerOutbox, {});
  assert.equal(fixture.writes(), 1);
});

test("delivery sends each leading action run in queue order", async () => {
  const calls: Array<{ action: "add" | "remove"; ids: string[] }> = [];
  let now = Date.parse("2026-01-02T00:00:00.000Z");
  const fixture = harness({
    entries: {
      first: entry("tt1", { queuedAt: "2026-01-01T00:00:00.000Z" }),
      second: entry("tt2", { queuedAt: "2026-01-01T00:00:01.000Z" }),
      removal: entry("tt3", { queuedAt: "2026-01-01T00:00:02.000Z", action: "remove" }),
      third: entry("tt4", { queuedAt: "2026-01-01T00:00:03.000Z" }),
    },
    clock: () => now,
    setTimer: () => undefined,
    addHistory: async (_token, entries) => {
      calls.push({ action: "add", ids: entries.map((item) => item.ids.imdb!) });
      return { added: entries.length, notFound: 0 };
    },
    removeHistory: async (_token, entries) => {
      calls.push({ action: "remove", ids: entries.map((item) => item.ids.imdb!) });
      return { removed: entries.length, notFound: 0 };
    },
  });

  await fixture.worker.deliverOnce(USER);
  now += 1_000;
  await fixture.worker.deliverOnce(USER);
  now += 1_000;
  await fixture.worker.deliverOnce(USER);

  assert.deepEqual(calls, [
    { action: "add", ids: ["tt1", "tt2"] },
    { action: "remove", ids: ["tt3"] },
    { action: "add", ids: ["tt4"] },
  ]);
  assert.deepEqual(fixture.data.trackerOutbox, {});
});

test("delivery sends watchlist adds, history adds and watchlist removes in order", async () => {
  const calls: string[] = [];
  let now = Date.parse("2026-01-02T00:00:00.000Z");
  const fixture = harness({
    entries: {
      watchlist: entry("tt1", { queuedAt: "2026-01-01T00:00:00.000Z", action: "watchlist-add" }),
      history: entry("tt2", { queuedAt: "2026-01-01T00:00:01.000Z" }),
      removal: entry("tt3", {
        kind: "show",
        queuedAt: "2026-01-01T00:00:02.000Z",
        action: "watchlist-remove",
      }),
    },
    clock: () => now,
    setTimer: () => undefined,
    addWatchlist: async (_token, entries) => {
      calls.push(`watchlist-add:${entries.map((item) => item.ids.imdb).join(",")}`);
      return { added: entries.length, notFound: 0, notFoundEntries: [] };
    },
    addHistory: async (_token, entries) => {
      calls.push(`history-add:${entries.map((item) => item.ids.imdb).join(",")}`);
      return { added: entries.length, notFound: 0 };
    },
    removeWatchlist: async (_token, entries) => {
      calls.push(`watchlist-remove:${entries.map((item) => item.ids.imdb).join(",")}`);
      return { removed: entries.length, notFound: 0 };
    },
  });

  await fixture.worker.deliverOnce(USER);
  now += 1_000;
  await fixture.worker.deliverOnce(USER);
  now += 1_000;
  await fixture.worker.deliverOnce(USER);

  assert.deepEqual(calls, [
    "watchlist-add:tt1",
    "history-add:tt2",
    "watchlist-remove:tt3",
  ]);
  assert.deepEqual(fixture.data.trackerOutbox, {});
});

test("successful watchlist deliveries notify sync, while history deliveries do not", async () => {
  for (const action of ["watchlist-add", "watchlist-remove"] as const) {
    const fixture = harness({
      entries: { item: entry("tt1", { kind: "movie", action }) },
    });
    await fixture.worker.deliverOnce(USER);
    assert.deepEqual(fixture.watchlistDeliveredCalls(), [USER]);
  }

  const history = harness();
  await history.worker.deliverOnce(USER);
  assert.deepEqual(history.watchlistDeliveredCalls(), []);
});

test("401 on a removal marks needs-sign-in and keeps the rows", async () => {
  let calls = 0;
  const fixture = harness({
    entries: { first: entry("tt1", { action: "remove" }) },
    setTimer: () => undefined,
    removeHistory: async () => {
      calls += 1;
      throw new TraktError(401, "unauthorized");
    },
  });

  await fixture.worker.deliverOnce(USER);
  await fixture.worker.deliverOnce(USER);

  assert.equal(fixture.state.link.state, "needs-sign-in");
  assert.ok(fixture.data.trackerOutbox?.first);
  assert.equal(calls, 1);
  assert.equal(fixture.addCalls().length, 0);
  assert.equal(fixture.writes(), 0);
});

test("a server failure retries without writing", async () => {
  const fixture = harness({
    addHistory: async () => { throw new TraktError(503, "server"); },
  });
  await fixture.worker.deliverOnce(USER);
  assert.equal(fixture.writes(), 0);
  assert.ok(fixture.data.trackerOutbox?.first);
});

test("401 moves the link to needs-sign-in, keeps rows and stops further calls", async () => {
  let calls = 0;
  const fixture = harness({
    addHistory: async () => { calls += 1; throw new TraktError(401, "unauthorized"); },
  });
  await fixture.worker.deliverOnce(USER);
  await fixture.worker.deliverOnce(USER);
  assert.equal(fixture.state.link.state, "needs-sign-in");
  assert.ok(fixture.data.trackerOutbox?.first);
  assert.equal(calls, 1);
});

test("429 schedules Retry-After and 420 marks the account limit", async () => {
  const waits: number[] = [];
  const rate = harness({
    addHistory: async () => { throw new TraktError(429, "rate", 7000); },
    setTimer: (_fn, ms) => { waits.push(ms); return undefined; },
  });
  await rate.worker.deliverOnce(USER);
  assert.deepEqual(waits, [7000]);

  let limitCalls = 0;
  let now = Date.parse("2026-01-02T00:00:00.000Z");
  const limit = harness({
    clock: () => now,
    addHistory: async () => { limitCalls += 1; throw new TraktError(420, "limit"); },
    setTimer: () => undefined,
  });
  await limit.worker.deliverOnce(USER);
  assert.equal(limit.state.link.state, "limit");
  assert.ok(limit.data.trackerOutbox?.first);
  now += 5_000;
  limit.worker.kick(USER);
  await limit.worker.deliverOnce(USER);
  assert.equal(limitCalls, 1);
});

test("a removal replaced by an add while the tokens are read is not sent", async () => {
  const removals: number[] = [];
  let fixture!: Harness;
  fixture = harness({
    entries: { unwatch: entry("tt1", { action: "remove" }) },
    setTimer: () => undefined,
    removeHistory: async (_token, entries) => { removals.push(entries.length); return { removed: entries.length, notFound: 0 }; },
  });
  const tokens = fixture.state.tokens;
  const links = (fixture.worker as unknown as { deps: { links: { tokens: () => Promise<unknown> } } }).deps.links;
  let reads = 0;
  // The second read is the one between the snapshot and the call; the first refreshes the link.
  links.tokens = async () => {
    reads += 1;
    if (reads === 2) fixture.data.trackerOutbox = { again: entry("tt1", { queuedAt: "2026-01-01T00:00:01.000Z" }) };
    return { ...tokens };
  };
  await fixture.worker.deliverOnce(USER);
  assert.deepEqual(removals, []);
  assert.ok(fixture.data.trackerOutbox?.again);
});

test("a full Trakt watchlist drops the watchlist add without marking the app link limited", async () => {
  const fixture = harness({
    entries: { full: entry("tt1", { kind: "movie", action: "watchlist-add" }) },
    addWatchlist: async () => { throw new TraktError(420, "limit"); },
  });
  await fixture.worker.deliverOnce(USER);
  assert.equal(fixture.state.link.state, "ok");
  assert.deepEqual(fixture.data.trackerOutbox, {});
  assert.equal(fixture.worker.couldNotSend(USER), 1);
});

for (const [code, kind] of [[409, "rejected"], [420, "limit"]] as const) {
  test(`a ${kind} watchlist add reports the dropped entries after removing them`, async () => {
    const fixture = harness({
      entries: { full: entry("tt1", { kind: "movie", action: "watchlist-add" }) },
      addWatchlist: async () => { throw new TraktError(code, kind); },
    });

    await fixture.worker.deliverOnce(USER);

    assert.equal(fixture.watchlistDroppedCalls().length, 1);
    assert.equal(fixture.watchlistDroppedCalls()[0]!.userId, USER);
    assert.deepEqual(fixture.watchlistDroppedCalls()[0]!.entries.map((item) => item.ids), [{ imdb: "tt1" }]);
    assert.deepEqual(fixture.watchlistDroppedCalls()[0]!.outboxAtCall, []);
  });
}

test("a successful watchlist add does not report a dropped title", async () => {
  const fixture = harness({
    entries: { added: entry("tt1", { kind: "movie", action: "watchlist-add" }) },
  });

  await fixture.worker.deliverOnce(USER);

  assert.equal(fixture.watchlistAddCalls().length, 1);
  assert.deepEqual(fixture.watchlistDroppedCalls(), []);
});

test("a successful watchlist add reports only the entries Trakt did not find", async () => {
  const fixture = harness({
    entries: {
      added: entry("tt1", { kind: "movie", queuedAt: "2026-01-01T00:00:00.000Z", action: "watchlist-add" }),
      missing: entry("tt2", { kind: "movie", queuedAt: "2026-01-01T00:00:01.000Z", action: "watchlist-add" }),
    },
    addWatchlist: async (_token, entries) => ({
      added: 1,
      notFound: 1,
      notFoundEntries: [entries.find((item) => item.ids.imdb === "tt2")!],
    }),
  });

  await fixture.worker.deliverOnce(USER);

  assert.equal(fixture.watchlistDroppedCalls().length, 1);
  assert.deepEqual(fixture.watchlistDroppedCalls()[0]!.entries.map((item) => item.ids), [{ imdb: "tt2" }]);
  assert.deepEqual(fixture.watchlistDroppedCalls()[0]!.outboxAtCall, []);
});

test("400 drops the batch and counts it", async () => {
  const fixture = harness({
    addHistory: async () => { throw new TraktError(400, "rejected"); },
  });
  await fixture.worker.deliverOnce(USER);
  assert.deepEqual(fixture.data.trackerOutbox, {});
  assert.equal(fixture.worker.couldNotSend(USER), 1);
  assert.equal(fixture.writes(), 1);
});

test("an outbox row older than seven days is dropped and counted before a send", async () => {
  let calls = 0;
  const fixture = harness({
    now: Date.parse("2026-01-10T00:00:00.000Z"),
    entries: { old: entry("tt1", { queuedAt: "2026-01-02T00:00:00.000Z" }) },
    addHistory: async () => { calls += 1; return { added: 0, notFound: 0 }; },
  });
  await fixture.worker.deliverOnce(USER);
  assert.deepEqual(fixture.data.trackerOutbox, {});
  assert.equal(fixture.worker.couldNotSend(USER), 1);
  assert.equal(calls, 0);
});

test("two concurrent deliveries refresh once and persist the new pair before sending", async () => {
  const order: string[] = [];
  const fixture = harness({
    expiresAt: "2026-01-02T12:00:00.000Z",
    refresh: async () => {
      order.push("refresh");
      return { accessToken: "new-access", refreshToken: "new-refresh", expiresAt: "2099-02-01T00:00:00.000Z" };
    },
    replaceTokens: () => { order.push("replace"); },
    addHistory: async (token) => {
      order.push(`send:${token}`);
      return { added: 1, notFound: 0 };
    },
  });
  await Promise.all([fixture.worker.deliverOnce(USER), fixture.worker.deliverOnce(USER)]);
  assert.equal(order.filter((entry) => entry === "refresh").length, 1);
  assert.equal(fixture.replaceCalls().length, 1);
  assert.deepEqual(order, ["refresh", "replace", "send:new-access"]);
});

test("invalid_grant during refresh marks the link needs-sign-in", async () => {
  const fixture = harness({
    expiresAt: "2026-01-02T12:00:00.000Z",
    refresh: async () => { throw new TraktError(400, "unauthorized"); },
  });
  await fixture.worker.deliverOnce(USER);
  assert.equal(fixture.state.link.state, "needs-sign-in");
  assert.ok(fixture.data.trackerOutbox?.first);
});

test("an account becoming inactive during a request prevents the write", async () => {
  let release!: () => void;
  let entered!: () => void;
  const inFlight = new Promise<void>((resolve) => { entered = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const fixture = harness({
    addHistory: async () => { entered(); await gate; return { added: 1, notFound: 0 }; },
  });
  const delivery = fixture.worker.deliverOnce(USER);
  await inFlight;
  fixture.accountActive.value = false;
  release();
  await delivery;
  assert.ok(fixture.data.trackerOutbox?.first);
  assert.equal(fixture.writes(), 0);
});

test("stop aborts and awaits an in-flight send", async () => {
  let aborted = false;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const fixture = harness({
    addHistory: async (_token, _entries, signal) => {
      entered();
      await new Promise<void>((_resolve, reject) => {
        signal?.addEventListener("abort", () => {
          aborted = true;
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        }, { once: true });
      });
      return { added: 1, notFound: 0 };
    },
  });
  const delivery = fixture.worker.deliverOnce(USER);
  await started;
  await fixture.worker.stop();
  assert.equal(aborted, true);
  await delivery;
  assert.ok(fixture.data.trackerOutbox?.first);
  assert.equal(fixture.writes(), 0);
});

test("a send that succeeds clears the limit state and schedules the next batch", async () => {
  const entries: Record<string, OutboxEntry> = {};
  for (let index = 0; index < 101; index += 1) entries[`e${String(index).padStart(3, "0")}`] = entry(`tt${index + 1}`);
  const delays: number[] = [];
  const state = harness({ entries, setTimer: (_fn, ms) => { delays.push(ms); return 0; } });
  state.state.link = { ...state.state.link, state: "limit" };
  await state.worker.deliverOnce(USER);
  assert.equal(state.addCalls().length, 1);
  assert.equal(state.addCalls()[0]!.entries.length, 100);
  assert.equal(state.state.link.state, "ok");
  assert.equal(Object.keys(state.data.trackerOutbox ?? {}).length, 1);
  assert.ok(delays.some((ms) => ms <= 1000), "the remaining row is sent after the one-second gap, not a minute later");
});

test("titles Trakt reports as not found leave the queue and count as not sent", async () => {
  const fixture = harness({ addHistory: async (_token, entries) => ({ added: entries.length - 1, notFound: 1 }) });
  await fixture.worker.deliverOnce(USER);
  assert.deepEqual(fixture.data.trackerOutbox, {});
  assert.equal(fixture.worker.couldNotSend(USER), 1);
});
