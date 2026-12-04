import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import {
  itemAvailability,
  itemVisible,
  ListStore,
  sortItems,
  type StoredListItem,
} from "./lists.js";
import { openAppDatabase, StorageError, type AppDatabase, type Statement } from "./storage/app-database.js";

async function fixture(t: TestContext) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "lists-"));
  let database = await openAppDatabase({ dataDir });
  t.after(async () => {
    try {
      await database.close();
    } catch (error) {
      if (!(error instanceof StorageError) || error.code !== "broken") throw error;
    }
    await rm(dataDir, { recursive: true, force: true });
  });
  return {
    get database() { return database; },
    async reopen() {
      await database.close();
      database = await openAppDatabase({ dataDir });
      return database;
    },
  };
}

const item = (titleId: string, position: number, overrides: Partial<StoredListItem> = {}): StoredListItem => ({
  type: "movie",
  titleId,
  name: titleId,
  origins: { catalog: true, remote: [] },
  position,
  addedAt: "2026-01-01T00:00:00.000Z",
  ...overrides,
});

test("lists, items, order and pins survive a reopen", async (t) => {
  const state = await fixture(t);
  const first = new ListStore();
  first.attachDatabase(state.database);
  await first.load();
  await first.create("owner", { name: "Weekend", description: "Three films", sort: "manual" }, "2026-01-01T00:00:00.000Z", "lst_000000000001");
  await first.addItem("lst_000000000001", {
    type: "movie", titleId: "tt1", name: "One", year: "2020", poster: "https://example.test/one.jpg",
    origins: { catalog: true, remote: ["rlib_1"] },
  }, "2026-01-02T00:00:00.000Z");
  await first.addItem("lst_000000000001", {
    type: "series", titleId: "kitsu:123", name: "Two", origins: { catalog: false, remote: ["rlib_2"] },
  }, "2026-01-03T00:00:00.000Z");
  await first.addItem("lst_000000000001", {
    type: "movie", titleId: "tt3", name: "Three", origins: { catalog: true, remote: [] },
  }, "2026-01-04T00:00:00.000Z");
  await first.reorder("lst_000000000001", ["series:kitsu:123", "movie:tt3", "movie:tt1"], "2026-01-05T00:00:00.000Z");
  await first.setShares("lst_000000000001", ["recipient"], "2026-01-06T00:00:00.000Z");
  await first.setPinned("lst_000000000001", "owner", true);
  await first.setPinned("lst_000000000001", "recipient", true);

  const restarted = new ListStore();
  restarted.attachDatabase(await state.reopen());
  await restarted.load();

  assert.deepEqual(restarted.get("lst_000000000001"), {
    id: "lst_000000000001",
    ownerId: "owner",
    name: "Weekend",
    description: "Three films",
    sort: "manual",
    pinned: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-06T00:00:00.000Z",
  });
  assert.deepEqual(restarted.items("lst_000000000001").map(({ titleId, position, origins }) => ({ titleId, position, origins })), [
    { titleId: "kitsu:123", position: 0, origins: { catalog: false, remote: ["rlib_2"] } },
    { titleId: "tt3", position: 1, origins: { catalog: true, remote: [] } },
    { titleId: "tt1", position: 2, origins: { catalog: true, remote: ["rlib_1"] } },
  ]);
  assert.deepEqual(restarted.sharedWith("recipient"), [{
    list: restarted.get("lst_000000000001"),
    pinned: true,
  }]);
});

test("adding the same title merges origins without changing its position or added time", async (t) => {
  const state = await fixture(t);
  let writes = 0;
  const database = new Proxy(state.database, {
    get(target, property) {
      if (property === "batch") {
        return async (statements: Statement[]) => {
          writes += 1;
          return target.batch(statements);
        };
      }
      if (property === "run") {
        return async (sql: string, params?: Parameters<AppDatabase["run"]>[1]) => {
          writes += 1;
          return target.run(sql, params);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as AppDatabase;
  const lists = new ListStore();
  lists.attachDatabase(database);
  await lists.load();
  await lists.create("owner", { name: "Merged", sort: "manual" }, "2026-01-01T00:00:00.000Z", "lst_000000000002");
  const first = await lists.addItem("lst_000000000002", {
    type: "movie", titleId: "tt1", name: "One", origins: { catalog: false, remote: ["remote-a"] },
  }, "2026-01-02T00:00:00.000Z");
  writes = 0;
  const merged = await lists.addItem("lst_000000000002", {
    type: "movie", titleId: "tt1", name: "Renamed", origins: { catalog: true, remote: ["remote-a", "remote-b"] },
  }, "2026-01-03T00:00:00.000Z");
  assert.deepEqual(merged.origins, { catalog: true, remote: ["remote-a", "remote-b"] });
  assert.equal(merged.position, first.position);
  assert.equal(merged.addedAt, first.addedAt);
  assert.equal(writes, 1);

  writes = 0;
  await lists.addItem("lst_000000000002", {
    type: "movie", titleId: "tt1", name: "Same", origins: { catalog: true, remote: ["remote-b", "remote-a"] },
  }, "2026-01-04T00:00:00.000Z");
  assert.equal(writes, 0);
});

test("pinning an already pinned list writes nothing and leaves updatedAt alone", async (t) => {
  const state = await fixture(t);
  let writes = 0;
  const database = new Proxy(state.database, {
    get(target, property) {
      if (property === "batch") {
        return async (statements: Statement[]) => {
          writes += 1;
          return target.batch(statements);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as AppDatabase;
  const lists = new ListStore();
  lists.attachDatabase(database);
  await lists.load();
  await lists.create("owner", { name: "Pinned", sort: "manual" }, "2026-01-01T00:00:00.000Z", "lst_000000000003");
  writes = 0;
  await lists.update("lst_000000000003", { name: "Pinned", description: null, sort: "manual" }, "2026-01-02T00:00:00.000Z");
  assert.equal(writes, 0);
  assert.equal(lists.get("lst_000000000003")?.updatedAt, "2026-01-01T00:00:00.000Z");
  await lists.setPinned("lst_000000000003", "owner", true);
  const before = lists.get("lst_000000000003")!;
  writes = 0;
  await lists.setPinned("lst_000000000003", "owner", true);
  assert.equal(writes, 0);
  assert.deepEqual(lists.get("lst_000000000003"), before);
});

test("setShares keeps a remaining recipient's pin and drops removed recipients", async (t) => {
  const { database } = await fixture(t);
  const lists = new ListStore();
  lists.attachDatabase(database);
  await lists.load();
  await lists.create("owner", { name: "Shared", sort: "manual" }, "2026-01-01T00:00:00.000Z", "lst_000000000004");
  await lists.setShares("lst_000000000004", ["a", "b"], "2026-01-02T00:00:00.000Z");
  await lists.setPinned("lst_000000000004", "a", true);
  await lists.setShares("lst_000000000004", ["a", "c"], "2026-01-03T00:00:00.000Z");

  assert.deepEqual(lists.shares("lst_000000000004"), [
    { userId: "a", pinned: true },
    { userId: "c", pinned: false },
  ]);
});

test("removeAccount removes owned rows and every share naming the account", async (t) => {
  const { database } = await fixture(t);
  const lists = new ListStore();
  lists.attachDatabase(database);
  await lists.load();
  await lists.create("owner", { name: "Owned", sort: "manual" }, "2026-01-01T00:00:00.000Z", "lst_000000000005");
  await lists.addItem("lst_000000000005", {
    type: "movie", titleId: "tt1", name: "One", origins: { catalog: true, remote: [] },
  }, "2026-01-02T00:00:00.000Z");
  await lists.setShares("lst_000000000005", ["friend"], "2026-01-03T00:00:00.000Z");
  await lists.create("friend", { name: "Friend's", sort: "manual" }, "2026-01-01T00:00:00.000Z", "lst_000000000006");
  await lists.setShares("lst_000000000006", ["owner"], "2026-01-03T00:00:00.000Z");

  await lists.removeAccount("owner");
  assert.equal(lists.get("lst_000000000005"), undefined);
  assert.deepEqual(await database.all("SELECT list_id FROM list_items WHERE list_id = ?", ["lst_000000000005"]), []);
  assert.deepEqual(await database.all("SELECT list_id FROM list_shares WHERE list_id = ?", ["lst_000000000005"]), []);
  assert.deepEqual(await database.all("SELECT list_id, user_id FROM list_shares WHERE user_id = ?", ["owner"]), []);
  assert.deepEqual(lists.shares("lst_000000000006"), []);

  await lists.setShares("lst_000000000006", ["recipient"], "2026-01-04T00:00:00.000Z");
  await lists.removeAccount("recipient");
  assert.deepEqual(lists.shares("lst_000000000006"), []);
  assert.ok(lists.get("lst_000000000006"));
  assert.deepEqual(await database.all("SELECT user_id FROM list_shares WHERE user_id = ?", ["recipient"]), []);
});

test("a failed database write rejects without changing memory", async (t) => {
  const { database } = await fixture(t);
  let fail = false;
  const failing = new Proxy(database, {
    get(target, property) {
      if (property === "batch") {
        return async (statements: Statement[]) => {
          if (fail) throw new Error("write failed");
          return target.batch(statements);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as AppDatabase;
  const lists = new ListStore();
  lists.attachDatabase(failing);
  await lists.load();
  await lists.create("owner", { name: "Before", sort: "manual" }, "2026-01-01T00:00:00.000Z", "lst_000000000007");
  const before = lists.get("lst_000000000007");
  fail = true;
  await assert.rejects(lists.update("lst_000000000007", { name: "After" }, "2026-01-02T00:00:00.000Z"), /write failed/);
  assert.deepEqual(lists.get("lst_000000000007"), before);
});

test("overlapping writes keep every item and give it a distinct position", async (t) => {
  const { database } = await fixture(t);
  const lists = new ListStore();
  lists.attachDatabase(database);
  await lists.load();
  await lists.create("owner", { name: "Concurrent", sort: "manual" }, "2026-01-01T00:00:00.000Z", "lst_000000000008");
  await Promise.all(Array.from({ length: 12 }, (_, index) => lists.addItem("lst_000000000008", {
    type: "movie",
    titleId: `tt${index}`,
    name: `Title ${index}`,
    origins: { catalog: true, remote: [] },
  }, `2026-01-02T00:00:${String(index).padStart(2, "0")}.000Z`)));

  const items = lists.items("lst_000000000008");
  assert.equal(items.length, 12);
  assert.deepEqual(items.map((item) => item.position), Array.from({ length: 12 }, (_, index) => index));
  assert.equal((await database.get<{ count: number }>("SELECT count(*) AS count FROM list_items WHERE list_id = ?", ["lst_000000000008"]))?.count, 12);
});

test("sortItems implements every list order", () => {
  const items = [
    item("a", 0, { name: "Zulu", year: "2020", addedAt: "2026-01-01T00:00:00.000Z" }),
    item("b", 1, { name: "alpha", year: undefined, addedAt: "2026-01-03T00:00:00.000Z" }),
    item("c", 2, { name: "Beta", year: "2024", addedAt: "2026-01-02T00:00:00.000Z" }),
  ];
  assert.deepEqual(sortItems(items, "manual").map((entry) => entry.titleId), ["a", "b", "c"]);
  assert.deepEqual(sortItems(items, "added").map((entry) => entry.titleId), ["b", "c", "a"]);
  assert.deepEqual(sortItems(items, "year").map((entry) => entry.titleId), ["c", "a", "b"]);
  assert.deepEqual(sortItems(items, "name").map((entry) => entry.titleId), ["b", "c", "a"]);
});

test("item visibility follows catalogue, local and enabled remote origins", () => {
  const catalogue = item("catalog", 0);
  const local = item("local", 1, { origins: { catalog: false, remote: [] } });
  const remote = item("remote", 2, { origins: { catalog: false, remote: ["remote-a"] } });
  const missingRemote = item("missing", 3, { origins: { catalog: false, remote: ["remote-b"] } });

  assert.equal(itemVisible(catalogue, { child: true }, new Set(), new Set()), false);
  assert.equal(itemVisible(catalogue, { child: false }, new Set(), new Set()), true);
  assert.equal(itemVisible(local, { child: true }, new Set(["movie:local"]), new Set()), true);
  assert.equal(itemVisible(remote, { child: false }, new Set(), new Set(["remote-a"])), true);
  assert.equal(itemVisible(remote, { child: false }, new Set(), new Set()), false);
  assert.equal(itemVisible(missingRemote, { child: false }, new Set(), new Set(["remote-a"])), false);
  assert.deepEqual(itemAvailability(remote, new Set(), new Map([
    ["remote-a", "emby"],
    ["remote-b", "jellyfin"],
  ])), ["emby"]);
});

