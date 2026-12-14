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
  type NewListItem,
  type StoredListItem,
} from "./lists.js";
import { openAppDatabase, StorageError, type AppDatabase, type Statement } from "./storage/app-database.js";
import { MIGRATIONS } from "./storage/migrations.js";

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

const linked = (id: number) => ({
  kind: "mdblist" as const,
  id,
  url: "https://mdblist.com/lists/ada/weekend",
  syncedAt: "2026-01-01T00:00:00.000Z",
});

const newItem = (titleId: string, name = titleId): NewListItem => ({
  type: "movie",
  titleId,
  name,
  origins: { catalog: true, remote: [] },
});

const statementTable = (sql: string): string => {
  const match = /\b(?:INSERT INTO|UPDATE|DELETE FROM)\s+([a-z_]+)/i.exec(sql);
  return match?.[1] ?? "other";
};

test("migration 22 adds source and malformed JSON reads as unlinked without a rewrite", async (t) => {
  const state = await fixture(t);
  const version = await state.database.get<{ user_version: number }>("PRAGMA user_version");
  assert.equal(version?.user_version, MIGRATIONS.at(-1)!.version);
  await state.database.run("INSERT INTO lists (id, owner_user_id, name, description, sort, pinned, created_at, updated_at) VALUES (?, ?, ?, NULL, ?, 0, ?, ?)", [
    "lst_old", "owner", "Old", "manual", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z",
  ]);
  await state.database.run("UPDATE lists SET source = ? WHERE id = ?", ["{", "lst_old"]);
  const lists = new ListStore();
  lists.attachDatabase(state.database);
  await lists.load();
  assert.equal(lists.get("lst_old")?.source, undefined);
  const stored = await state.database.get<{ source: string }>("SELECT source FROM lists WHERE id = ?", ["lst_old"]);
  assert.equal(stored?.source, "{");
});

test("a stored Trakt source loads and an unknown source kind is rejected", async (t) => {
  const state = await fixture(t);
  const traktSource = {
    kind: "trakt",
    id: 1,
    url: "https://trakt.tv/users/ada/watchlist",
    syncedAt: "2026-01-01T00:00:00.000Z",
  };
  for (const [id, source] of [
    ["lst_trakt_source", traktSource],
    ["lst_unknown_source", { kind: "other", id: 1, url: "https://example.test/list" }],
  ] as const) {
    await state.database.run(
      "INSERT INTO lists (id, owner_user_id, name, description, sort, pinned, created_at, updated_at, source) VALUES (?, ?, ?, NULL, ?, 0, ?, ?, ?)",
      [id, "owner", id, "manual", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", JSON.stringify(source)],
    );
  }
  const lists = new ListStore();
  lists.attachDatabase(state.database);
  await lists.load();

  assert.deepEqual(lists.get("lst_trakt_source")?.source, traktSource);
  assert.equal(lists.get("lst_unknown_source")?.source, undefined);
});

test("update carries a linked source into the in-memory list", async (t) => {
  const { database } = await fixture(t);
  const lists = new ListStore();
  lists.attachDatabase(database);
  await lists.load();
  await lists.create("owner", { name: "Linked", sort: "manual" }, "2026-01-01T00:00:00.000Z", "lst_link_update", {
    source: linked(7),
  });
  const updated = await lists.update("lst_link_update", { name: "Renamed" }, "2026-01-02T00:00:00.000Z");
  assert.equal(updated.source?.id, 7);
  assert.equal(lists.get("lst_link_update")?.source?.id, 7);
});

test("create writes a list, source and items in one transaction", async (t) => {
  const state = await fixture(t);
  let batches = 0;
  const database = new Proxy(state.database, {
    get(target, property) {
      if (property === "batch") return async (statements: Statement[]) => { batches += 1; return target.batch(statements); };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as AppDatabase;
  const lists = new ListStore();
  lists.attachDatabase(database);
  await lists.load();
  const created = await lists.create("owner", { name: "Linked", sort: "manual" }, "2026-01-01T00:00:00.000Z", "lst_create_sync", {
    source: linked(9),
    items: [newItem("tt1"), newItem("tt2")],
  });
  assert.equal(created.source?.id, 9);
  assert.equal(batches, 1);
  assert.deepEqual(lists.items(created.id).map((item) => [item.titleId, item.position]), [["tt1", 0], ["tt2", 1]]);
});

test("commitSync writes one lists row for an unchanged set and only changed item rows otherwise", async (t) => {
  const state = await fixture(t);
  const counts = new Map<string, number>();
  const database = new Proxy(state.database, {
    get(target, property) {
      if (property === "batch") {
        return async (statements: Statement[]) => {
          for (const statement of statements) {
            const table = statementTable(statement.sql);
            counts.set(table, (counts.get(table) ?? 0) + 1);
          }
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
  await lists.create("owner", { name: "Linked", sort: "manual" }, "2026-01-01T00:00:00.000Z", "lst_commit", {
    source: linked(5),
    items: [
      { ...newItem("tt1", "One"), poster: "https://old/one.jpg" },
      newItem("tt2", "Two"),
    ],
  });
  counts.clear();
  await lists.commitSync("lst_commit", 5, {
    ok: true,
    items: [
      { ...newItem("tt1", "One"), poster: "https://old/one.jpg" },
      newItem("tt2", "Two"),
    ],
    skipped: 0,
    truncated: false,
  }, "2026-01-02T00:00:00.000Z");
  assert.deepEqual(Object.fromEntries(counts), { lists: 1 });

  counts.clear();
  const before = lists.items("lst_commit")[0]!;
  await lists.commitSync("lst_commit", 5, {
    ok: true,
    items: [
      { ...newItem("tt1", "One"), poster: "https://new/one.jpg" },
      newItem("tt3", "Three"),
    ],
    skipped: 1,
    truncated: true,
  }, "2026-01-03T00:00:00.000Z");
  assert.deepEqual(Object.fromEntries(counts), { list_items: 3, lists: 1 });
  assert.equal(lists.items("lst_commit")[0]!.addedAt, before.addedAt);
  assert.equal(lists.get("lst_commit")?.source?.truncated, true);
});

test("commitSync failure and stale source targets write nothing to items", async (t) => {
  const state = await fixture(t);
  const counts = new Map<string, number>();
  const database = new Proxy(state.database, {
    get(target, property) {
      if (property === "batch") {
        return async (statements: Statement[]) => {
          for (const statement of statements) {
            const table = statementTable(statement.sql);
            counts.set(table, (counts.get(table) ?? 0) + 1);
          }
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
  await lists.create("owner", { name: "Linked", sort: "manual" }, "2026-01-01T00:00:00.000Z", "lst_fail", {
    source: linked(3),
    items: [newItem("tt1")],
  });
  counts.clear();
  await lists.commitSync("lst_fail", 3, { ok: false, error: "quota" }, "2026-01-02T00:00:00.000Z");
  assert.deepEqual(Object.fromEntries(counts), { lists: 1 });
  assert.equal(lists.get("lst_fail")?.source?.error, "quota");

  counts.clear();
  assert.deepEqual(await lists.commitSync("lst_fail", 99, {
    ok: true, items: [newItem("tt2")], skipped: 0, truncated: false,
  }, "2026-01-03T00:00:00.000Z"), { committed: false, added: 0, removed: 0, changed: 0 });
  assert.deepEqual(Object.fromEntries(counts), {});
  assert.deepEqual(lists.items("lst_fail").map((item) => item.titleId), ["tt1"]);
  await lists.remove("lst_fail");
  assert.equal((await lists.commitSync("lst_fail", 3, {
    ok: true, items: [newItem("tt2")], skipped: 0, truncated: false,
  }, "2026-01-04T00:00:00.000Z")).committed, false);
});

test("addItems appends in order, skips present keys and stops at 1000", async (t) => {
  const { database } = await fixture(t);
  const lists = new ListStore();
  lists.attachDatabase(database);
  await lists.load();
  await lists.create("owner", { name: "Import", sort: "manual" }, "2026-01-01T00:00:00.000Z", "lst_add_many");
  await lists.addItem("lst_add_many", { ...newItem("tt1"), origins: { catalog: true, remote: [] } }, "2026-01-01T00:00:00.000Z");
  const added = await lists.addItems("lst_add_many", [
    newItem("tt1"),
    newItem("tt2"),
    ...Array.from({ length: 1000 }, (_, index) => newItem(`ttx${index}`)),
  ], "2026-01-02T00:00:00.000Z");
  assert.equal(added, 999);
  assert.equal(lists.items("lst_add_many").length, 1000);
  assert.deepEqual(lists.items("lst_add_many").slice(0, 2).map((item) => item.titleId), ["tt1", "tt2"]);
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

