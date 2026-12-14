import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { FetchLike } from "./debrid.js";
import { ListStore, type StoredList } from "./lists.js";
import { ListSync } from "./list-sync.js";
import { noteMdblistQuota, pauseMdblist, resetMdblistCache } from "./mdblist.js";
import { openAppDatabase, type AppDatabase } from "./storage/app-database.js";
import { outbound } from "./outbound.js";

const NOW = Date.parse("2026-12-08T12:00:00.000Z");
const listJson = (movies: unknown[] = []) => new Response(JSON.stringify({
  movies,
  shows: [],
  pagination: { total: movies.length, has_more: false },
}), { headers: { "content-type": "application/json" } });

async function fixture(t: TestContext) {
  resetMdblistCache();
  outbound.closeAfterOutage(0);
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "list-sync-"));
  const database: AppDatabase = await openAppDatabase({ dataDir });
  const store = new ListStore();
  store.attachDatabase(database);
  await store.load();
  t.after(async () => {
    await database.close();
    await rm(dataDir, { recursive: true, force: true });
    resetMdblistCache();
    outbound.closeAfterOutage(0);
  });
  return { store };
}

const source = (id: number, syncedAt = "2020-01-01T00:00:00.000Z") => ({
  kind: "mdblist" as const,
  id,
  url: `https://mdblist.com/lists/ada/list-${id}`,
  syncedAt,
});

const linked = async (store: ListStore, id: string, listId: number): Promise<StoredList> =>
  store.create("owner", { name: id, sort: "manual" }, "2020-01-01T00:00:00.000Z", id, {
    source: source(listId),
    items: [{
      type: "movie", titleId: "tt1", name: "One", origins: { catalog: true, remote: [] },
    }],
  });

const waitFor = async (check: () => boolean, timeout = 2_000) => {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeout) throw new Error("condition did not become true");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

test("ListSync runs at most two syncs and queues each list once", async (t) => {
  const { store } = await fixture(t);
  for (let index = 0; index < 5; index += 1) await linked(store, `lst_${index}`, index + 1);
  let active = 0;
  let maxActive = 0;
  let calls = 0;
  const releases: Array<() => void> = [];
  const fetchImpl: FetchLike = async () => {
    calls += 1;
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise<void>((resolve) => releases.push(resolve));
    active -= 1;
    return listJson();
  };
  const sync = new ListSync(store, () => "secret", fetchImpl, () => NOW);
  const first = store.get("lst_0")!;
  sync.scheduleIfDue(first);
  sync.scheduleIfDue(first);
  for (let index = 1; index < 5; index += 1) sync.scheduleIfDue(store.get(`lst_${index}`)!);
  await waitFor(() => active === 2);
  assert.equal(calls, 2);
  // Each fetch is let go as it arrives; the queue may stand empty a moment before the next
  // queued list reaches its fetch.
  for (let released = 0; released < 5; released += 1) {
    await waitFor(() => releases.length > 0);
    releases.shift()!();
  }
  assert.equal(calls, 5);
  assert.equal(maxActive, 2);
});

test("a manual refresh goes ahead of queued background syncs", async (t) => {
  const { store } = await fixture(t);
  for (let index = 0; index < 5; index += 1) await linked(store, `lst_${index}`, index + 1);
  const order: string[] = [];
  const releases: Array<() => void> = [];
  const fetchImpl: FetchLike = async (raw) => {
    order.push(new URL(raw).pathname);
    await new Promise<void>((resolve) => releases.push(resolve));
    return listJson();
  };
  const sync = new ListSync(store, () => "secret", fetchImpl, () => NOW);
  for (let index = 0; index < 4; index += 1) sync.scheduleIfDue(store.get(`lst_${index}`)!);
  await waitFor(() => releases.length === 2);
  const manual = sync.syncNow("lst_4", new AbortController().signal);
  releases.shift()!();
  await waitFor(() => releases.length === 2);
  assert.equal(order[2], "/lists/5/items");
  while (releases.length || order.length < 5) {
    if (releases.length) releases.shift()!();
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await manual;
});

test("ListSync drops lazy work beyond the 20-entry queue", async (t) => {
  const { store } = await fixture(t);
  for (let index = 0; index < 23; index += 1) await linked(store, `lst_${index}`, index + 1);
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const sync = new ListSync(store, () => "secret", async () => {
    calls += 1;
    await gate;
    return listJson();
  }, () => NOW);
  for (let index = 0; index < 23; index += 1) sync.scheduleIfDue(store.get(`lst_${index}`)!);
  await waitFor(() => calls === 2);
  release();
  await waitFor(() => calls === 22);
  assert.equal(calls, 22);
});

test("syncNow joins a running sync", async (t) => {
  const { store } = await fixture(t);
  await linked(store, "lst_join", 1);
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const sync = new ListSync(store, () => "secret", async () => {
    calls += 1;
    await gate;
    return listJson();
  }, () => NOW);
  const signal = new AbortController().signal;
  const first = sync.syncNow("lst_join", signal);
  const second = sync.syncNow("lst_join", signal);
  await waitFor(() => calls === 1);
  release();
  await Promise.all([first, second]);
  assert.equal(calls, 1);
});

test("due scheduling ignores recent failures, the shared pause and a low quota", async (t) => {
  const { store } = await fixture(t);
  await linked(store, "lst_recent", 1);
  await store.commitSync("lst_recent", 1, { ok: false, error: "unavailable" }, "2026-12-08T06:00:01.000Z");
  let calls = 0;
  const sync = new ListSync(store, () => "secret", async () => {
    calls += 1;
    return listJson();
  }, () => NOW);
  sync.scheduleIfDue(store.get("lst_recent")!);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(calls, 0);

  await store.commitSync("lst_recent", 1, { ok: false, error: "unavailable" }, "2020-01-01T00:00:00.000Z");
  pauseMdblist("86400", Date.now());
  sync.scheduleIfDue(store.get("lst_recent")!);
  resetMdblistCache();
  noteMdblistQuota(new Headers({ "x-ratelimit-remaining": "20" }), Date.now());
  sync.scheduleIfDue(store.get("lst_recent")!);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(calls, 0);
});

test("unlinking during a fetch keeps the stored items", async (t) => {
  const { store } = await fixture(t);
  await linked(store, "lst_unlink", 1);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const sync = new ListSync(store, () => "secret", async () => {
    await gate;
    return listJson([{ imdb_id: "tt2", title: "Two", rank: 0 }]);
  }, () => NOW);
  const pending = sync.syncNow("lst_unlink", new AbortController().signal);
  await store.setSource("lst_unlink", undefined);
  release();
  await pending;
  assert.equal(store.get("lst_unlink")?.source, undefined);
  assert.deepEqual(store.items("lst_unlink").map((item) => item.titleId), ["tt1"]);
});

test("a scheduled sync without a key records noKey and keeps the items", async (t) => {
  const { store } = await fixture(t);
  await linked(store, "lst_no_key", 1);
  let calls = 0;
  const sync = new ListSync(store, () => undefined, async () => {
    calls += 1;
    return listJson();
  }, () => NOW);
  sync.scheduleIfDue(store.get("lst_no_key")!);
  await waitFor(() => store.get("lst_no_key")?.source?.error === "noKey");
  assert.equal(calls, 0);
  assert.deepEqual(store.items("lst_no_key").map((item) => item.titleId), ["tt1"]);
});

test("ListSync ignores Trakt lists without calling MDBList", async (t) => {
  const { store } = await fixture(t);
  const list = await store.create("owner", { name: "Trakt watchlist", sort: "manual" }, "2020-01-01T00:00:00.000Z", "lst_trakt", {
    source: {
      kind: "trakt",
      id: 1,
      url: "https://trakt.tv/users/ada/watchlist",
    },
    items: [{
      type: "movie", titleId: "tt1", name: "One", origins: { catalog: true, remote: [] },
    }],
  });
  let calls = 0;
  const sync = new ListSync(store, () => "secret", async () => {
    calls += 1;
    return listJson();
  }, () => NOW);

  sync.scheduleIfDue(list);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const current = await sync.syncNow(list.id, new AbortController().signal);

  assert.equal(calls, 0);
  assert.equal(current.source?.kind, "trakt");
  assert.deepEqual(store.items(list.id).map((item) => item.titleId), ["tt1"]);
});
