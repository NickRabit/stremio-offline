import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import express from "express";
import type { FetchLike } from "../debrid.js";
import { messageKeyOf } from "../errors.js";
import { ListStore, type StoredList } from "../lists.js";
import { ListSync } from "../list-sync.js";
import { resetMdblistCache } from "../mdblist.js";
import type { PublicRemoteLibrary } from "../media-server-types.js";
import { roleMiddleware } from "../roles.js";
import { outbound } from "../outbound.js";
import { openAppDatabase, type AppDatabase, type Statement } from "../storage/app-database.js";
import type { Store } from "../store.js";
import type { UserRecord } from "../users.js";
import type { TmdbConfig } from "../tmdb.js";
import { registerListRoutes, type ListRouteDeps } from "./lists.js";

const owner = { id: "usr_owner", username: "Owner", role: "user", permissions: {}, permissionsVersion: 1 } as UserRecord;
const recipient = { id: "usr_recipient", username: "Recipient", role: "user", permissions: {}, permissionsVersion: 1 } as UserRecord;
const stranger = { id: "usr_stranger", username: "Stranger", role: "user", permissions: {}, permissionsVersion: 1 } as UserRecord;
const child = { id: "usr_child", username: "Child", role: "user", child: true, permissions: {}, permissionsVersion: 1 } as UserRecord;
const disabled = { id: "usr_disabled", username: "Disabled", role: "user", disabled: true, permissions: {}, permissionsVersion: 1 } as UserRecord;
const administrator = { id: "usr_admin", username: "Admin", role: "admin", permissions: {}, permissionsVersion: 1 } as UserRecord;

const remoteLibrary = (id: string, provider: "jellyfin" | "emby", enabled = true): PublicRemoteLibrary => ({
  id,
  enabled,
  provider,
} as PublicRemoteLibrary);

interface Harness {
  base: string;
  lists: ListStore;
  database?: AppDatabase;
  local: Map<string, ReadonlyMap<string, string>>;
  remote: Map<string, PublicRemoteLibrary[]>;
  homeListWrites: number;
  homeListOf(userId: string): string | undefined;
  setHomeList(userId: string, listId: string | undefined): void;
  listsRemoved(ids: string[]): Promise<void>;
  close(): Promise<void>;
}

async function mount(t: TestContext, options: {
  persistent?: boolean;
  mdblistKey?: string;
  tmdb?: TmdbConfig;
  fetchImpl?: FetchLike;
  listSync?: ListSync;
  trackerSync?: ListRouteDeps["trackerSync"];
  traktWatchlist?: ListRouteDeps["traktWatchlist"];
} = {}): Promise<Harness> {
  resetMdblistCache();
  outbound.closeAfterOutage(0);
  const persistent = options.persistent ?? true;
  const users = [owner, recipient, stranger, child, disabled, administrator];
  const accounts = new Map(users.map((user) => [user.id, { ...user }]));
  const currentUser = (req: express.Request) => accounts.get(String(req.headers["x-user"] ?? ""));
  let clock = Date.parse("2026-01-01T00:00:00.000Z");
  let nextId = 1;
  let database: AppDatabase | undefined;
  let dataDir: string | undefined;
  if (persistent) {
    dataDir = await mkdtemp(path.join(os.tmpdir(), "list-routes-"));
    database = await openAppDatabase({ dataDir });
  }
  const lists = new ListStore();
  if (database) lists.attachDatabase(database);
  await lists.load();

  const local = new Map<string, ReadonlyMap<string, string>>();
  const remote = new Map<string, PublicRemoteLibrary[]>();
  let homeListWrites = 0;
  const listsRemoved = async (ids: string[]) => {
    const removed = new Set(ids);
    const pointed = [...accounts.values()].filter((user) =>
      user.child && user.homeList !== undefined && removed.has(user.homeList));
    if (!pointed.length) return;
    homeListWrites += 1;
    for (const user of pointed) delete user.homeList;
  };
  const store = { users: () => [...accounts.values()] } as unknown as Store;
  const app = express();
  app.use(express.json({ limit: "3mb" }));
  app.use("/api", roleMiddleware({
    isOpen: () => false,
    isInternal: () => false,
    roleOf: (req) => currentUser(req)?.role,
    childOf: (req) => {
      const user = currentUser(req);
      return user ? { child: Boolean(user.child), catalogue: Boolean(user.child && user.catalogue) } : undefined;
    },
  }));
  registerListRoutes(app, {
    store,
    currentUser,
    lists,
    localTitles: (viewer) => local.get(viewer.id) ?? new Map(),
    listsRemoved,
    remoteLibraries: async (req) => remote.get(currentUser(req)?.id ?? "") ?? [],
    posterOf: (value) => value === undefined || value === null ? undefined : String(value),
    proxied: (value) => value === undefined ? undefined : `proxied:${value}`,
    mdblistKey: () => options.mdblistKey,
    tmdb: () => options.tmdb,
    fetchImpl: options.fetchImpl,
    listSync: options.listSync ?? (options.fetchImpl && options.mdblistKey
      ? new ListSync(lists, () => options.mdblistKey, options.fetchImpl!, () => clock)
      : undefined),
    trackerSync: options.trackerSync,
    traktWatchlist: options.traktWatchlist,
    now: () => new Date(clock++),
    newId: () => `lst_${(nextId++).toString(16).padStart(12, "0")}`,
  });
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : 400;
    res.status(status).json({ error: error instanceof Error ? error.message : String(error), messageKey: messageKeyOf(error) });
  });

  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    lists,
    ...(database ? { database } : {}),
    local,
    remote,
    get homeListWrites() { return homeListWrites; },
    homeListOf: (userId) => accounts.get(userId)?.homeList,
    setHomeList: (userId, listId) => {
      const user = accounts.get(userId);
      if (!user) return;
      if (listId === undefined) delete user.homeList;
      else user.homeList = listId;
    },
    listsRemoved,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await database?.close();
      if (dataDir) await rm(dataDir, { recursive: true, force: true });
    },
  };
}

const call = async (
  harness: Harness,
  user: UserRecord | undefined,
  method: string,
  route: string,
  body?: unknown,
): Promise<{ status: number; body: unknown }> => {
  const response = await fetch(`${harness.base}${route}`, {
    method,
    headers: {
      ...(user ? { "x-user": user.id } : {}),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text ? JSON.parse(text) as unknown : undefined,
  };
};

const summary = (value: unknown) => value as {
  id: string;
  name: string;
  count: number;
  posters: string[];
  pinned: boolean;
  own: boolean;
  editable: boolean;
  shares?: Array<{ id: string; name: string }>;
};

const detail = (value: unknown) => value as {
  list: ReturnType<typeof summary>;
  items: Array<{ id: string; poster?: string; available: string[] }>;
  total: number;
};

const createList = (lists: ListStore, id: string, name = "List", ownerId = owner.id): Promise<StoredList> =>
  lists.create(ownerId, { name, sort: "manual" }, "2026-01-01T00:00:00.000Z", id);

test("list access is denied like a missing list and recipients may only read and pin", async (t) => {
  const harness = await mount(t);
  t.after(() => harness.close());
  const list = await createList(harness.lists, "lst_aaaaaaaaaaaa");
  await harness.lists.setShares(list.id, [recipient.id], "2026-01-02T00:00:00.000Z");
  const missing = "lst_ffffffffffff";

  const ownerRoutes: Array<[string, string, unknown?]> = [
    ["PATCH", `/api/lists/${list.id}`, {}],
    ["DELETE", `/api/lists/${list.id}`],
    ["POST", `/api/lists/${list.id}/items`, { type: "movie", id: "tt1", origin: { kind: "catalog" } }],
    ["DELETE", `/api/lists/${list.id}/items/movie/tt1`],
    ["PUT", `/api/lists/${list.id}/order`, { keys: [] }],
  ];
  for (const [method, route, body] of ownerRoutes) {
    assert.equal((await call(harness, recipient, method, route, body)).status, 403, `${method} ${route}`);
    const absent = await call(harness, owner, method, route.replace(list.id, missing), body);
    const hidden = await call(harness, stranger, method, route, body);
    assert.deepEqual(hidden, absent, `${method} ${route} leaks a stranger's answer`);
    const disabledHidden = await call(harness, disabled, method, route, body);
    assert.deepEqual(disabledHidden, absent, `${method} ${route} leaks a disabled recipient's answer`);
  }

  assert.equal((await call(harness, recipient, "GET", `/api/lists/${list.id}`)).status, 200);
  const strangerDetail = await call(harness, stranger, "GET", `/api/lists/${list.id}`);
  assert.deepEqual(strangerDetail, await call(harness, owner, "GET", `/api/lists/${missing}`));
  assert.equal((await call(harness, disabled, "GET", `/api/lists/${list.id}`)).status, 404);
  assert.equal((await call(harness, recipient, "PUT", `/api/lists/${list.id}/pin`, { pinned: true })).status, 200);
  assert.equal((await call(harness, stranger, "PUT", `/api/lists/${list.id}/pin`, { pinned: true })).status, 404);

  const childRequests: Array<[string, string, unknown?]> = [
    ["GET", "/api/lists"],
    ["POST", "/api/lists", { name: "No" }],
    ["GET", "/api/lists/containing?type=movie&id=tt1"],
    ["GET", `/api/lists/${list.id}`],
    ["PATCH", `/api/lists/${list.id}`, {}],
    ["DELETE", `/api/lists/${list.id}`],
    ["POST", `/api/lists/${list.id}/items`, { type: "movie", id: "tt1", origin: { kind: "catalog" } }],
    ["DELETE", `/api/lists/${list.id}/items/movie/tt1`],
    ["PUT", `/api/lists/${list.id}/order`, { keys: [] }],
    ["PUT", `/api/lists/${list.id}/pin`, { pinned: true }],
    ["GET", "/api/share-targets"],
  ];
  for (const [method, route, body] of childRequests) {
    const answer = await call(harness, child, method, route, body);
    assert.equal(answer.status, 403, `${method} ${route}`);
    assert.equal((answer.body as { messageKey?: string }).messageKey, "err.notAllowed");
  }
});

test("only the owner is given a picture whose address names a file of their library", async (t) => {
  const harness = await mount(t);
  t.after(() => harness.close());
  const list = await createList(harness.lists, "lst_eeeeeeeeeeee");
  await harness.lists.setShares(list.id, [recipient.id], "2026-01-02T00:00:00.000Z");
  const file = "/api/library/thumb?path=lib_private%2FAlien.mkv&v=1";
  for (const [titleId, poster] of [["ttfile", file], ["ttweb", "https://pictures.test/a.jpg"]] as const) {
    await harness.lists.addItem(list.id, { type: "movie", titleId, name: titleId, poster, origins: { catalog: true, remote: [] } }, "2026-01-02T00:00:00.000Z");
  }
  const own = detail((await call(harness, owner, "GET", `/api/lists/${list.id}`)).body);
  assert.deepEqual(own.items.map((item) => item.poster), [`proxied:${file}`, "proxied:https://pictures.test/a.jpg"]);
  const shared = await call(harness, recipient, "GET", `/api/lists/${list.id}`);
  const all = await call(harness, recipient, "GET", "/api/lists");
  assert.deepEqual(detail(shared.body).items.map((item) => item.poster), [undefined, "proxied:https://pictures.test/a.jpg"]);
  assert.doesNotMatch(JSON.stringify([shared.body, all.body]), /lib_private/);
});

test("remote and local visibility control items, totals, counts, posters and availability", async (t) => {
  const harness = await mount(t);
  t.after(() => harness.close());
  harness.remote.set(owner.id, [
    remoteLibrary("remote-emby", "emby"),
    remoteLibrary("remote-jellyfin", "jellyfin"),
  ]);
  harness.local.set(owner.id, new Map([["movie:ttlocal", "lib_local"]]));
  const list = await createList(harness.lists, "lst_bbbbbbbbbbbb");
  await harness.lists.setShares(list.id, [recipient.id], "2026-01-02T00:00:00.000Z");
  await harness.lists.addItem(list.id, {
    type: "movie", titleId: "ttcat", name: "Catalogue", poster: "cat.jpg", origins: { catalog: true, remote: [] },
  }, "2026-01-02T00:00:00.000Z");
  await harness.lists.addItem(list.id, {
    type: "movie", titleId: "ttlocal", name: "Local", poster: "local.jpg", origins: { catalog: false, remote: [] },
  }, "2026-01-03T00:00:00.000Z");
  await harness.lists.addItem(list.id, {
    type: "movie", titleId: "ttremote", name: "Remote", poster: "remote.jpg",
    origins: { catalog: false, remote: ["remote-jellyfin"] },
  }, "2026-01-04T00:00:00.000Z");
  await harness.lists.addItem(list.id, {
    type: "movie", titleId: "ttboth", name: "Both", poster: "both.jpg",
    origins: { catalog: true, remote: ["remote-emby", "remote-jellyfin"] },
  }, "2026-01-05T00:00:00.000Z");

  const ownerDetail = detail((await call(harness, owner, "GET", `/api/lists/${list.id}`)).body);
  assert.equal(ownerDetail.total, 4);
  assert.deepEqual(ownerDetail.list.posters, ["proxied:cat.jpg", "proxied:local.jpg", "proxied:remote.jpg", "proxied:both.jpg"]);
  assert.deepEqual(ownerDetail.items.find((item) => item.id === "ttboth")?.available, ["jellyfin", "emby"]);
  const ownerLists = (await call(harness, owner, "GET", "/api/lists")).body as { lists: ReturnType<typeof summary>[] };
  assert.equal(ownerLists.lists[0]?.count, 4);

  const recipientDetail = detail((await call(harness, recipient, "GET", `/api/lists/${list.id}`)).body);
  assert.equal(recipientDetail.total, 2);
  assert.equal(recipientDetail.list.count, 2);
  assert.deepEqual(recipientDetail.list.posters, ["proxied:cat.jpg", "proxied:both.jpg"]);
  assert.deepEqual(recipientDetail.items.map((item) => item.id), ["ttcat", "ttboth"]);
  const recipientLists = (await call(harness, recipient, "GET", "/api/lists")).body as { lists: ReturnType<typeof summary>[] };
  assert.equal(recipientLists.lists[0]?.count, 2);
  assert.deepEqual(recipientLists.lists[0]?.posters, ["proxied:cat.jpg", "proxied:both.jpg"]);

  harness.local.set(recipient.id, new Map([["movie:ttlocal", "lib_local"]]));
  const withLocal = detail((await call(harness, recipient, "GET", `/api/lists/${list.id}`)).body);
  assert.equal(withLocal.total, 3);
  assert.deepEqual(withLocal.items.map((item) => item.id), ["ttcat", "ttlocal", "ttboth"]);

  const addedRemote = await call(harness, owner, "POST", `/api/lists/${list.id}/items`, {
    type: "movie", id: "ttadded", name: "Added remote", origin: { kind: "remote", libraryId: "remote-jellyfin" },
  });
  assert.equal(addedRemote.status, 201);
  assert.deepEqual((addedRemote.body as { available: string[] }).available, ["jellyfin"]);
  const mergedRemote = await call(harness, owner, "POST", `/api/lists/${list.id}/items`, {
    type: "movie", id: "ttadded", name: "Added remote", origin: { kind: "remote", libraryId: "remote-emby" },
  });
  assert.equal(mergedRemote.status, 200);
  assert.deepEqual((mergedRemote.body as { available: string[] }).available, ["jellyfin", "emby"]);
  assert.equal(detail((await call(harness, recipient, "GET", `/api/lists/${list.id}`)).body).total, 3);

  // Added from a library copy: a reader without a copy of its own never sees it.
  const addedLocal = await call(harness, owner, "POST", `/api/lists/${list.id}/items`, {
    type: "movie", id: "ttownercopy", name: "Owner's copy", origin: { kind: "local" },
  });
  assert.equal(addedLocal.status, 201);
  assert.equal(detail((await call(harness, recipient, "GET", `/api/lists/${list.id}`)).body).total, 3);
  harness.local.set(recipient.id, new Map([["movie:ttlocal", "lib_local"], ["movie:ttownercopy", "lib_local/copy.mkv"]]));
  assert.equal(detail((await call(harness, recipient, "GET", `/api/lists/${list.id}`)).body).total, 4);
});

test("list summaries, containing and sorting follow each viewer's own data", async (t) => {
  const harness = await mount(t);
  t.after(() => harness.close());
  const first = await createList(harness.lists, "lst_cccccccccccc", "Zulu");
  const second = await createList(harness.lists, "lst_dddddddddddd", "Alpha");
  const ownRecipient = await createList(harness.lists, "lst_eeeeeeeeeeee", "Mine", recipient.id);
  await harness.lists.addItem(first.id, {
    type: "movie", titleId: "tt1", name: "One", origins: { catalog: true, remote: [] },
  }, "2026-01-02T00:00:00.000Z");
  await harness.lists.addItem(ownRecipient.id, {
    type: "movie", titleId: "tt1", name: "One", origins: { catalog: true, remote: [] },
  }, "2026-01-02T00:00:00.000Z");
  await harness.lists.setShares(first.id, [recipient.id], "2026-01-03T00:00:00.000Z");

  const ownerLists = (await call(harness, owner, "GET", "/api/lists")).body as { lists: ReturnType<typeof summary>[] };
  assert.deepEqual(ownerLists.lists.map((list) => list.name), ["Zulu", "Alpha"]);
  assert.deepEqual(ownerLists.lists[0]?.shares, [{ id: recipient.id, name: recipient.username }]);
  assert.deepEqual((await call(harness, owner, "GET", `/api/lists/containing?type=movie&id=tt1`)).body, { lists: [first.id] });
  assert.deepEqual((await call(harness, recipient, "GET", `/api/lists/containing?type=movie&id=tt1`)).body, { lists: [ownRecipient.id] });

  const recipientLists = (await call(harness, recipient, "GET", "/api/lists")).body as { lists: ReturnType<typeof summary>[] };
  assert.deepEqual(recipientLists.lists.map((list) => [list.name, list.own]), [["Mine", true], ["Zulu", false]]);
  assert.equal(second.id !== first.id, true);
});

test("pagination pages visible items after the list sort", async (t) => {
  const harness = await mount(t);
  t.after(() => harness.close());
  const list = await createList(harness.lists, "lst_111111111111");
  for (const [index, name] of ["D", "C", "B", "A"].entries()) {
    await harness.lists.addItem(list.id, {
      type: "movie", titleId: `tt${index}`, name, origins: { catalog: true, remote: [] },
    }, `2026-01-0${index + 2}T00:00:00.000Z`);
  }
  const answer = await call(harness, owner, "GET", `/api/lists/${list.id}?offset=1&limit=2`);
  assert.equal(answer.status, 200);
  assert.deepEqual(detail(answer.body).items.map((item) => item.id), ["tt1", "tt2"]);
  assert.equal(detail(answer.body).total, 4);
});

test("validation, item limits and invalid shares use the catalogue keys", async (t) => {
  const harness = await mount(t);
  t.after(() => harness.close());
  const list = await createList(harness.lists, "lst_222222222222");
  const invalid = async (route: string, body: unknown) => {
    const answer = await call(harness, owner, "POST", route, body);
    return (answer.body as { messageKey?: string }).messageKey;
  };
  assert.equal(await invalid("/api/lists", { name: "x".repeat(101) }), "err.listName");
  assert.equal(await invalid("/api/lists", { name: "x", description: "x".repeat(1001) }), "err.listDescription");
  assert.equal(await invalid("/api/lists", { name: "x", sort: "random" }), "err.listSort");
  assert.equal(await invalid(`/api/lists/${list.id}/items`, {
    type: "movie", origin: { kind: "catalog" },
  }), "err.missingTitleId");
  assert.equal(await invalid(`/api/lists/${list.id}/items`, {
    type: "show", id: "tt1", origin: { kind: "catalog" },
  }), "err.listItemType");
  assert.equal(await invalid(`/api/lists/${list.id}/items`, {
    type: "movie", id: "tt1", origin: { kind: "remote", libraryId: "missing" },
  }), "err.listItemOrigin");

  for (const target of [owner.id, child.id, disabled.id, "usr_missing"]) {
    const answer = await call(harness, owner, "PATCH", `/api/lists/${list.id}`, { shares: [target] });
    assert.equal((answer.body as { messageKey?: string }).messageKey, "err.listShareTarget");
  }
  assert.equal((await call(harness, owner, "PATCH", `/api/lists/${list.id}`, { shares: [recipient.id] })).status, 200);
  assert.deepEqual((await call(harness, owner, "GET", "/api/share-targets")).body, {
    accounts: [
      { id: administrator.id, name: administrator.username },
      { id: recipient.id, name: recipient.username },
      { id: stranger.id, name: stranger.username },
    ],
  });

  await harness.lists.addItem(list.id, {
    type: "movie", titleId: "tt1", name: "One", origins: { catalog: true, remote: [] },
  }, "2026-01-02T00:00:00.000Z");
  await harness.lists.addItem(list.id, {
    type: "movie", titleId: "tt2", name: "Two", origins: { catalog: true, remote: [] },
  }, "2026-01-03T00:00:00.000Z");
  for (const keys of [["movie:tt1"], ["movie:tt1", "movie:tt2", "movie:tt3"], ["movie:tt1", "movie:tt1"]]) {
    const answer = await call(harness, owner, "PUT", `/api/lists/${list.id}/order`, { keys });
    assert.equal((answer.body as { messageKey?: string }).messageKey, "err.listOrder");
  }
  const colonItem = await call(harness, owner, "POST", `/api/lists/${list.id}/items`, {
    type: "series", id: "kitsu:123", origin: { kind: "catalog" },
  });
  assert.equal(colonItem.status, 201);
  assert.equal((await call(harness, owner, "DELETE", `/api/lists/${list.id}/items/series/kitsu:123`)).status, 204);
});

test("the two-hundredth list and one-thousandth item may be written, the next may not", async (t) => {
  const harness = await mount(t);
  t.after(() => harness.close());
  const database = harness.database!;
  const listRows: Statement[] = [];
  for (let index = 0; index < 199; index += 1) {
    listRows.push({
      sql: "INSERT INTO lists (id, owner_user_id, name, description, sort, pinned, created_at, updated_at) VALUES (?, ?, ?, NULL, 'manual', 0, ?, ?)",
      params: [`lst_seed${String(index).padStart(8, "0")}`, owner.id, `Seed ${index}`, "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z"],
    });
  }
  await database.batch(listRows);
  await harness.lists.load();
  assert.equal((await call(harness, owner, "POST", "/api/lists", { name: "Last allowed" })).status, 201);
  const overLists = await call(harness, owner, "POST", "/api/lists", { name: "Too many" });
  assert.equal(overLists.status, 400);
  assert.equal((overLists.body as { messageKey?: string }).messageKey, "err.listLimit");

  const itemList = await createList(harness.lists, "lst_333333333333");
  const itemRows: Statement[] = [];
  for (let index = 0; index < 1000; index += 1) {
    itemRows.push({
      sql: "INSERT INTO list_items (list_id, type, title_id, name, year, poster, origins, position, added_at) VALUES (?, 'movie', ?, ?, NULL, NULL, ?, ?, ?)",
      params: [itemList.id, `tt${index}`, `Title ${index}`, JSON.stringify({ catalog: true, remote: [] }), index, "2026-01-01T00:00:00.000Z"],
    });
  }
  await database.batch(itemRows);
  await harness.lists.load();
  const overItems = await call(harness, owner, "POST", `/api/lists/${itemList.id}/items`, {
    type: "movie", id: "tt-over", origin: { kind: "catalog" },
  });
  assert.equal(overItems.status, 400);
  assert.equal((overItems.body as { messageKey?: string }).messageKey, "err.listItemLimit");
});

test("deleting a list removes it and deleting its owner removes every shared copy", async (t) => {
  const harness = await mount(t);
  t.after(() => harness.close());
  const removedByRoute = await createList(harness.lists, "lst_444444444444");
  assert.equal((await call(harness, owner, "DELETE", `/api/lists/${removedByRoute.id}`)).status, 204);
  assert.equal((await call(harness, owner, "GET", `/api/lists/${removedByRoute.id}`)).status, 404);

  const removedWithOwner = await createList(harness.lists, "lst_555555555555");
  await harness.lists.setShares(removedWithOwner.id, [recipient.id], "2026-01-02T00:00:00.000Z");
  await harness.lists.removeAccount(owner.id);
  assert.equal((await call(harness, recipient, "GET", `/api/lists/${removedWithOwner.id}`)).status, 404);
});

test("administrators act on their own lists and read shared lists without owning them", async (t) => {
  const harness = await mount(t);
  t.after(() => harness.close());
  const ownerList = await createList(harness.lists, "lst_666666666666");
  await harness.lists.setShares(ownerList.id, [administrator.id], "2026-01-02T00:00:00.000Z");
  assert.equal((await call(harness, administrator, "GET", `/api/lists/${ownerList.id}`)).status, 200);
  assert.equal((await call(harness, administrator, "PATCH", `/api/lists/${ownerList.id}`, { name: "No" })).status, 403);
  const created = await call(harness, administrator, "POST", "/api/lists", { name: "Admin list" });
  assert.equal(created.status, 201);
  assert.equal((await call(harness, administrator, "PATCH", `/api/lists/${summary(created.body).id}`, { name: "Renamed" })).status, 200);
});

test("deleting a list clears children that named it and leaves untouched children alone", async (t) => {
  const harness = await mount(t);
  t.after(() => harness.close());
  const pointed = await createList(harness.lists, "lst_888888888888");
  const unrelated = await createList(harness.lists, "lst_999999999999");
  harness.setHomeList(child.id, pointed.id);
  harness.setHomeList(recipient.id, unrelated.id);

  assert.equal((await call(harness, owner, "DELETE", `/api/lists/${pointed.id}`)).status, 204);
  assert.equal(harness.homeListOf(child.id), undefined);
  assert.equal(harness.homeListOf(recipient.id), unrelated.id);
  assert.equal(harness.homeListWrites, 1);

  assert.equal((await call(harness, owner, "DELETE", `/api/lists/${unrelated.id}`)).status, 204);
  assert.equal(harness.homeListOf(recipient.id), unrelated.id, "a non-child keeps the stored value");
  assert.equal(harness.homeListWrites, 1, "nothing is written when no child pointed at the list");
});

test("removing an owner account clears the child Home list after the list store succeeds", async (t) => {
  const harness = await mount(t);
  t.after(() => harness.close());
  const list = await createList(harness.lists, "lst_aaaaaaaaaaab");
  harness.setHomeList(child.id, list.id);

  const owned = harness.lists.ownedBy(owner.id).map((entry) => entry.id);
  await harness.lists.removeAccount(owner.id);
  await harness.listsRemoved(owned);

  assert.equal(harness.homeListOf(child.id), undefined);
  assert.equal(harness.homeListWrites, 1);
});

test("without a database reads are empty and every write is unavailable", async (t) => {
  const harness = await mount(t, { persistent: false });
  t.after(() => harness.close());
  assert.deepEqual((await call(harness, owner, "GET", "/api/lists")).body, {
    lists: [], available: false, mdblist: false, tmdb: false,
  });
  assert.equal((await call(harness, owner, "GET", "/api/lists/lst_777777777777")).status, 404);
  assert.deepEqual((await call(harness, owner, "GET", "/api/lists/containing?type=movie&id=tt1")).body, { lists: [] });

  const writes: Array<[string, string, unknown?]> = [
    ["POST", "/api/lists", { name: "No" }],
    ["PATCH", "/api/lists/lst_777777777777", {}],
    ["DELETE", "/api/lists/lst_777777777777"],
    ["POST", "/api/lists/lst_777777777777/items", { type: "movie", id: "tt1", origin: { kind: "catalog" } }],
    ["DELETE", "/api/lists/lst_777777777777/items/movie/tt1"],
    ["PUT", "/api/lists/lst_777777777777/order", { keys: [] }],
    ["PUT", "/api/lists/lst_777777777777/pin", { pinned: true }],
  ];
  for (const [method, route, body] of writes) {
    const answer = await call(harness, owner, method, route, body);
    assert.equal(answer.status, 503, `${method} ${route}`);
    assert.equal((answer.body as { messageKey?: string }).messageKey, "err.listsUnavailable");
  }
});

const mdblistFetch = (opts: {
  infoStatus?: number;
  itemsStatus?: number;
  movies?: unknown[];
  search?: unknown[];
  onRequest?: (url: URL) => void;
  gate?: Promise<void>;
} = {}): FetchLike => async (raw) => {
  const url = new URL(raw);
  opts.onRequest?.(url);
  await opts.gate;
  const info = {
    id: 12,
    user_name: "ada",
    name: "Weekend",
    slug: "weekend",
    description: "Three films",
    mediatype: "movie",
    items: 2,
  };
  const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
  if (url.pathname === "/lists/search") return response(opts.search ?? [info]);
  if (url.pathname === "/lists/12" || url.pathname === "/lists/ada/weekend") {
    return response(opts.infoStatus ? { error: "no" } : [info], opts.infoStatus);
  }
  if (url.pathname === "/lists/12/items") {
    return response(opts.itemsStatus ? { error: "no" } : {
      movies: opts.movies ?? [
        { imdb_id: "tt0000001", title: "One", rank: 0 },
        { imdb_id: "bad", title: "Skipped", rank: 1 },
      ],
      shows: [],
      pagination: { total: 2, has_more: false },
    }, opts.itemsStatus);
  }
  return response({}, 404);
};

test("MDBList link and copy create the requested list and report fetched items", async (t) => {
  const calls: string[] = [];
  const harness = await mount(t, {
    mdblistKey: "secret",
    fetchImpl: mdblistFetch({ onRequest: (url) => calls.push(url.pathname) }),
  });
  t.after(() => harness.close());
  const linked = await call(harness, owner, "POST", "/api/lists", {
    source: { kind: "mdblist", id: 12, mode: "link" },
  });
  assert.equal(linked.status, 201);
  const linkedBody = linked.body as ReturnType<typeof summary> & {
    source?: { kind: string; url: string };
    fetched: { skipped: number; truncated: boolean };
  };
  assert.equal(linkedBody.name, "Weekend");
  assert.equal(linkedBody.source?.kind, "mdblist");
  assert.equal(linkedBody.source?.url, "https://mdblist.com/lists/ada/weekend");
  assert.deepEqual(linkedBody.fetched, { skipped: 1, truncated: false });
  assert.deepEqual(harness.lists.items(linkedBody.id).map((item) => item.titleId), ["tt0000001"]);

  const copied = await call(harness, owner, "POST", "/api/lists", {
    source: { kind: "mdblist", id: 12, mode: "copy" },
  });
  assert.equal(copied.status, 201);
  assert.equal((copied.body as { source?: unknown }).source, undefined);
  assert.equal(calls.filter((pathname) => pathname === "/lists/12/items").length, 2);
});

test("a failed MDBList create inserts nothing and maps every kind", async (t) => {
  const cases: Array<[number | undefined, string]> = [
    [404, "err.mdblistListNotFound"],
    [429, "err.mdblistQuota"],
    [500, "err.mdblistUnavailable"],
  ];
  for (const [status, key] of cases) {
    const harness = await mount(t, {
      mdblistKey: "secret",
      fetchImpl: mdblistFetch({ infoStatus: status }),
    });
    const answer = await call(harness, owner, "POST", "/api/lists", {
      source: { kind: "mdblist", id: 12, mode: "link" },
    });
    assert.equal((answer.body as { messageKey?: string }).messageKey, key);
    assert.equal(harness.lists.ownedBy(owner.id).length, 0);
    await harness.close();
  }
  const noKey = await mount(t);
  t.after(() => noKey.close());
  const answer = await call(noKey, owner, "POST", "/api/lists", {
    source: { kind: "mdblist", id: 12, mode: "link" },
  });
  assert.equal((answer.body as { messageKey?: string }).messageKey, "err.mdblistNoKey");
  assert.equal(noKey.lists.ownedBy(owner.id).length, 0);
});

test("linked item edits are refused until unlink keeps the titles", async (t) => {
  const harness = await mount(t);
  t.after(() => harness.close());
  const list = await harness.lists.create(owner.id, { name: "Linked", sort: "manual" }, "2026-01-01T00:00:00.000Z", "lst_linked_edit", {
    source: { kind: "mdblist", id: 4, url: "https://mdblist.com/lists/ada/weekend" },
    items: [{ type: "movie", titleId: "tt1", name: "One", origins: { catalog: true, remote: [] } }],
  });
  const routes: Array<[string, string, unknown?]> = [
    ["POST", `/api/lists/${list.id}/items`, { type: "movie", id: "tt2", origin: { kind: "catalog" } }],
    ["DELETE", `/api/lists/${list.id}/items/movie/tt1`],
    ["PUT", `/api/lists/${list.id}/order`, { keys: ["movie:tt1"] }],
  ];
  for (const [method, route, body] of routes) {
    const answer = await call(harness, owner, method, route, body);
    assert.equal((answer.body as { messageKey?: string }).messageKey, "err.listLinked");
    assert.equal(answer.status, 409);
  }
  const unlinked = await call(harness, owner, "PATCH", `/api/lists/${list.id}`, { source: null });
  assert.equal(unlinked.status, 200);
  assert.equal((unlinked.body as { source?: unknown }).source, undefined);
  assert.deepEqual(harness.lists.items(list.id).map((item) => item.titleId), ["tt1"]);
  assert.equal((await call(harness, owner, "POST", `/api/lists/${list.id}/items`, {
    type: "movie", id: "tt2", name: "Two", origin: { kind: "catalog" },
  })).status, 201);

  // Unlinking again changes nothing, so it must not write the list row.
  let sourceWrites = 0;
  const setSource = harness.lists.setSource.bind(harness.lists);
  harness.lists.setSource = async (...args) => { sourceWrites += 1; return setSource(...args); };
  assert.equal((await call(harness, owner, "PATCH", `/api/lists/${list.id}`, { source: null })).status, 200);
  assert.equal(sourceWrites, 0);
});

test("the linked Trakt watchlist edits and queues titles without changing other lists", async (t) => {
  const queued: Array<{
    userId: string;
    item: { type: "movie" | "series"; titleId: string };
    action: "watchlist-add" | "watchlist-remove";
  }> = [];
  let linkedId: string | undefined;
  const harness = await mount(t, {
    traktWatchlist: {
      listId: (userId) => userId === owner.id ? linkedId : undefined,
      queue: async (userId, item, action) => {
        queued.push({ userId, item, action });
        return true;
      },
    },
  });
  t.after(() => harness.close());
  const linked = await harness.lists.create(
    owner.id,
    { name: "Trakt watchlist", sort: "manual" },
    "2026-01-01T00:00:00.000Z",
    "lst_aaaaaaaaaa01",
    {
      source: { kind: "trakt", id: 1, url: "https://trakt.tv/users/ada/watchlist" },
      items: [{ type: "movie", titleId: "tt1", name: "One", origins: { catalog: true, remote: [] } }],
    },
  );
  linkedId = linked.id;
  const otherTrakt = await harness.lists.create(
    owner.id,
    { name: "Other Trakt list", sort: "manual" },
    "2026-01-01T00:00:00.000Z",
    "lst_aaaaaaaaaa02",
    { source: { kind: "trakt", id: 1, url: "https://trakt.tv/users/ada/other" } },
  );
  const mdblist = await harness.lists.create(
    owner.id,
    { name: "MDBList", sort: "manual" },
    "2026-01-01T00:00:00.000Z",
    "lst_aaaaaaaaaa03",
    { source: { kind: "mdblist", id: 4, url: "https://mdblist.com/lists/ada/weekend" } },
  );

  const add = await call(harness, owner, "POST", `/api/lists/${linked.id}/items`, {
    type: "series", id: "tmdb:42", name: "Series", origin: { kind: "catalog" },
  });
  assert.equal(add.status, 201);
  assert.equal((await call(harness, owner, "POST", `/api/lists/${linked.id}/items`, {
    type: "series", id: "tmdb:42", name: "Series", origin: { kind: "catalog" },
  })).status, 200);
  assert.equal(queued.length, 1);
  assert.deepEqual(harness.lists.items(linked.id).map((item) => item.titleId), ["tt1", "tmdb:42"]);

  const beforeUnsupported = harness.lists.items(linked.id).map((item) => item.titleId);
  const unsupported = await call(harness, owner, "POST", `/api/lists/${linked.id}/items`, {
    type: "movie", id: "local:heat", name: "Heat", origin: { kind: "local" },
  });
  assert.equal(unsupported.status, 400);
  assert.equal((unsupported.body as { messageKey?: string }).messageKey, "err.traktWatchlistUnsupported");
  assert.deepEqual(harness.lists.items(linked.id).map((item) => item.titleId), beforeUnsupported);
  assert.equal(queued.length, 1);

  assert.equal((await call(harness, owner, "DELETE", `/api/lists/${linked.id}/items/series/tmdb:42`)).status, 204);
  assert.equal((await call(harness, owner, "DELETE", `/api/lists/${linked.id}/items/series/tmdb:42`)).status, 204);
  assert.equal(queued.length, 2);
  assert.deepEqual(queued, [
    { userId: owner.id, item: { type: "series", titleId: "tmdb:42" }, action: "watchlist-add" },
    { userId: owner.id, item: { type: "series", titleId: "tmdb:42" }, action: "watchlist-remove" },
  ]);

  for (const [method, route, body] of [
    ["POST", `/api/lists/${otherTrakt.id}/items`, { type: "movie", id: "tt2", origin: { kind: "catalog" } }],
    ["DELETE", `/api/lists/${otherTrakt.id}/items/movie/tt1`, undefined],
    ["POST", `/api/lists/${mdblist.id}/items`, { type: "movie", id: "tt2", origin: { kind: "catalog" } }],
  ] as Array<[string, string, unknown]>) {
    const answer = await call(harness, owner, method, route, body);
    assert.equal(answer.status, 409, `${method} ${route}`);
    assert.equal((answer.body as { messageKey?: string }).messageKey, "err.listLinked");
  }
  assert.equal(queued.length, 2);
  assert.equal(harness.lists.items(otherTrakt.id).length, 0);
  assert.equal(harness.lists.items(mdblist.id).length, 0);
});

test("list summaries expose which own lists may edit titles", async (t) => {
  let linkedId: string | undefined;
  const harness = await mount(t, {
    traktWatchlist: {
      listId: (userId) => userId === owner.id ? linkedId : undefined,
      queue: async () => true,
    },
  });
  t.after(() => harness.close());
  const ordinary = await createList(harness.lists, "lst_bbbbbbbbbb01", "Ordinary");
  const linked = await harness.lists.create(
    owner.id,
    { name: "Trakt watchlist", sort: "manual" },
    "2026-01-01T00:00:00.000Z",
    "lst_bbbbbbbbbb02",
    { source: { kind: "trakt", id: 1, url: "https://trakt.tv/users/ada/watchlist" } },
  );
  linkedId = linked.id;
  const otherTrakt = await harness.lists.create(
    owner.id,
    { name: "Unlinked", sort: "manual" },
    "2026-01-01T00:00:00.000Z",
    "lst_bbbbbbbbbb03",
    { source: { kind: "trakt", id: 1, url: "https://trakt.tv/users/ada/other" } },
  );
  const mdblist = await harness.lists.create(
    owner.id,
    { name: "MDBList", sort: "manual" },
    "2026-01-01T00:00:00.000Z",
    "lst_bbbbbbbbbb04",
    { source: { kind: "mdblist", id: 4, url: "https://mdblist.com/lists/ada/weekend" } },
  );
  await harness.lists.setShares(ordinary.id, [recipient.id], "2026-01-02T00:00:00.000Z");

  const ownerLists = (await call(harness, owner, "GET", "/api/lists")).body as { lists: ReturnType<typeof summary>[] };
  const byId = new Map(ownerLists.lists.map((list) => [list.id, list.editable]));
  assert.equal(byId.get(ordinary.id), true);
  assert.equal(byId.get(linked.id), true);
  assert.equal(byId.get(otherTrakt.id), false);
  assert.equal(byId.get(mdblist.id), false);
  assert.equal(detail((await call(harness, owner, "GET", `/api/lists/${linked.id}`)).body).list.editable, true);
  const recipientLists = (await call(harness, recipient, "GET", "/api/lists")).body as { lists: ReturnType<typeof summary>[] };
  assert.equal(recipientLists.lists.find((list) => list.id === ordinary.id)?.editable, false);
});

test("a Trakt list reports its source, refuses edits and refreshes through TrackerSync", async (t) => {
  let trackerRequests = 0;
  let mdblistRequests = 0;
  const harness = await mount(t, {
    mdblistKey: "secret",
    fetchImpl: mdblistFetch({ onRequest: () => { mdblistRequests += 1; } }),
    trackerSync: {
      request: (userId) => {
        assert.equal(userId, owner.id);
        trackerRequests += 1;
      },
    },
  });
  t.after(() => harness.close());
  const trakt = await harness.lists.create(owner.id, { name: "Trakt watchlist", sort: "manual" }, "2026-01-01T00:00:00.000Z", "lst_trakt_watchlist", {
    source: {
      kind: "trakt",
      id: 1,
      url: "https://trakt.tv/users/ada/watchlist",
      syncedAt: "2026-01-01T00:00:00.000Z",
      skipped: 1,
      truncated: false,
    },
    items: [{ type: "movie", titleId: "tt1", name: "One", origins: { catalog: true, remote: [] } }],
  });

  const detailAnswer = await call(harness, owner, "GET", `/api/lists/${trakt.id}`);
  assert.equal(detailAnswer.status, 200);
  assert.deepEqual((detailAnswer.body as {
    list: { source?: unknown };
  }).list.source, {
    kind: "trakt",
    url: "https://trakt.tv/users/ada/watchlist",
    syncedAt: "2026-01-01T00:00:00.000Z",
    skipped: 1,
    truncated: false,
  });
  assert.equal(mdblistRequests, 0);

  const edit = await call(harness, owner, "POST", `/api/lists/${trakt.id}/items`, {
    type: "movie", id: "tt2", name: "Two", origin: { kind: "catalog" },
  });
  assert.equal(edit.status, 409);
  assert.equal((edit.body as { messageKey?: string }).messageKey, "err.listLinked");
  assert.deepEqual(harness.lists.items(trakt.id).map((item) => item.titleId), ["tt1"]);

  for (let index = 0; index < 30; index += 1) {
    const refreshed = await call(harness, owner, "POST", `/api/lists/${trakt.id}/sync`);
    assert.equal(refreshed.status, 200);
    assert.equal((refreshed.body as { source?: { kind?: string } }).source?.kind, "trakt");
  }
  assert.equal(trackerRequests, 30);
  assert.equal(mdblistRequests, 0);

  const mdblist = await harness.lists.create(owner.id, { name: "MDBList", sort: "manual" }, "2026-01-01T00:00:00.000Z", "lst_mdblist", {
    source: {
      kind: "mdblist",
      id: 12,
      url: "https://mdblist.com/lists/ada/weekend",
      syncedAt: "2026-01-01T00:00:00.000Z",
    },
  });
  const mdblistRefresh = await call(harness, owner, "POST", `/api/lists/${mdblist.id}/sync`);
  assert.equal(mdblistRefresh.status, 200);
  assert.ok(mdblistRequests > 0);
});

test("manual sync succeeds, records failure and refuses readers or unlinked lists", async (t) => {
  const harness = await mount(t, { mdblistKey: "secret", fetchImpl: mdblistFetch() });
  t.after(() => harness.close());
  const list = await harness.lists.create(owner.id, { name: "Linked", sort: "manual" }, "2026-01-01T00:00:00.000Z", "lst_sync_route", {
    source: { kind: "mdblist", id: 12, url: "https://mdblist.com/lists/ada/weekend", syncedAt: "2026-01-01T00:00:00.000Z" },
    items: [{ type: "movie", titleId: "ttold", name: "Old", origins: { catalog: true, remote: [] } }],
  });
  await harness.lists.setShares(list.id, [recipient.id], "2026-01-02T00:00:00.000Z");
  assert.equal((await call(harness, recipient, "POST", `/api/lists/${list.id}/sync`)).status, 403);
  const synced = await call(harness, owner, "POST", `/api/lists/${list.id}/sync`);
  assert.equal(synced.status, 200);
  assert.equal((synced.body as { source?: { error?: string } }).source?.error, undefined);
  assert.deepEqual(harness.lists.items(list.id).map((item) => item.titleId), ["tt0000001"]);

  const failing = await mount(t, {
    mdblistKey: "secret",
    fetchImpl: mdblistFetch({ itemsStatus: 500 }),
  });
  t.after(() => failing.close());
  const failed = await failing.lists.create(owner.id, { name: "Linked", sort: "manual" }, "2026-01-01T00:00:00.000Z", "lst_sync_fail", {
    source: { kind: "mdblist", id: 12, url: "https://mdblist.com/lists/ada/weekend" },
    items: [{ type: "movie", titleId: "ttkeep", name: "Keep", origins: { catalog: true, remote: [] } }],
  });
  const failure = await call(failing, owner, "POST", `/api/lists/${failed.id}/sync`);
  assert.equal((failure.body as { source?: { error?: string } }).source?.error, "unavailable");
  assert.deepEqual(failing.lists.items(failed.id).map((item) => item.titleId), ["ttkeep"]);
  const plain = await createList(failing.lists, "lst_not_linked");
  assert.equal((await call(failing, owner, "POST", `/api/lists/${plain.id}/sync`)).status, 409);
});

test("MDBList search caches a repeat and enforces the per-account hourly limit", async (t) => {
  let requests = 0;
  const harness = await mount(t, {
    mdblistKey: "secret",
    fetchImpl: mdblistFetch({
      search: [],
      onRequest: () => { requests += 1; },
    }),
  });
  t.after(() => harness.close());
  await call(harness, owner, "GET", "/api/mdblist/lists/search?q=Heat");
  await call(harness, owner, "GET", "/api/mdblist/lists/search?q= heat ");
  assert.equal(requests, 1);
  for (let index = 0; index < 29; index += 1) {
    assert.equal((await call(harness, owner, "GET", `/api/mdblist/lists/search?q=query-${index}`)).status, 200);
  }
  const refused = await call(harness, owner, "GET", "/api/mdblist/lists/search?q=one-more");
  assert.equal(refused.status, 429);
  assert.equal((refused.body as { messageKey?: string }).messageKey, "err.mdblistQuota");
});

test("list reads schedule one stale linked sync and do not schedule a fresh one", async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let requests = 0;
  const harness = await mount(t, {
    mdblistKey: "secret",
    fetchImpl: mdblistFetch({ gate, onRequest: () => { requests += 1; } }),
  });
  t.after(() => harness.close());
  const stale = await harness.lists.create(owner.id, { name: "Stale", sort: "manual" }, "2020-01-01T00:00:00.000Z", "lst_stale", {
    source: { kind: "mdblist", id: 12, url: "https://mdblist.com/lists/ada/weekend", syncedAt: "2020-01-01T00:00:00.000Z" },
  });
  await call(harness, owner, "GET", "/api/lists");
  await call(harness, owner, "GET", "/api/lists");
  const started = Date.now();
  while (requests === 0 && Date.now() - started < 2_000) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(requests, 1);
  release();
  await new Promise((resolve) => setTimeout(resolve, 20));
  requests = 0;
  await harness.lists.setSource(stale.id, {
    ...stale.source!,
    syncedAt: "2099-01-01T00:00:00.000Z",
  });
  await call(harness, owner, "GET", "/api/lists");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(requests, 0);
});

test("without an MDBList key search is refused and list availability flags are false", async (t) => {
  const harness = await mount(t);
  t.after(() => harness.close());
  const search = await call(harness, owner, "GET", "/api/mdblist/lists/search?q=heat");
  assert.equal(search.status, 409);
  assert.equal((search.body as { messageKey?: string }).messageKey, "err.mdblistNoKey");
  assert.deepEqual((await call(harness, owner, "GET", "/api/lists")).body, {
    lists: [], available: true, mdblist: false, tmdb: false,
  });
});

test("Letterboxd import needs TMDB and uses the matching result", async (t) => {
  const noKey = await mount(t);
  t.after(() => noKey.close());
  const text = "Date,Name,Year,Letterboxd URI\n2026-01-01,Heat,1995,https://letterboxd.com/film/heat/";
  const refused = await call(noKey, owner, "POST", "/api/lists/import", { text, name: "Weekend" });
  assert.equal(refused.status, 409);
  assert.equal((refused.body as { messageKey?: string }).messageKey, "err.listImportNeedsTmdb");

  const tmdb: TmdbConfig = { apiKey: "secret", language: "en" };
  const fake: FetchLike = async (raw) => {
    const url = new URL(raw);
    const response = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    if (url.pathname.startsWith("/3/search/movie")) {
      return response({ results: [{ id: 2, title: "Heat", release_date: "1995-01-01" }] });
    }
    return response({ imdb_id: "tt0113277" });
  };
  const harness = await mount(t, { tmdb, fetchImpl: fake });
  t.after(() => harness.close());
  const imported = await call(harness, owner, "POST", "/api/lists/import", { text, name: "Weekend" });
  assert.equal(imported.status, 201);
  const body = imported.body as { list: ReturnType<typeof summary>; added: number };
  assert.equal(body.added, 1);
  assert.deepEqual(harness.lists.items(body.list.id).map((item) => item.titleId), ["tt0113277"]);
});

test("a nameless import into a new list is refused before any title lookup", async (t) => {
  const tmdb: TmdbConfig = { apiKey: "secret", language: "en" };
  let lookups = 0;
  const harness = await mount(t, {
    tmdb,
    fetchImpl: async () => {
      lookups += 1;
      return new Response(JSON.stringify({ results: [] }), { headers: { "content-type": "application/json" } });
    },
  });
  t.after(() => harness.close());
  const text = "Date,Name,Year,Letterboxd URI\n2026-01-01,Heat,1995,https://letterboxd.com/film/heat/";
  const answer = await call(harness, owner, "POST", "/api/lists/import", { text });
  assert.equal(answer.status, 400);
  assert.equal((answer.body as { messageKey?: string }).messageKey, "err.listName");
  assert.equal(lookups, 0);
});

test("import counts duplicates and titles that do not fit an existing list", async (t) => {
  const harness = await mount(t);
  t.after(() => harness.close());
  const list = await createList(harness.lists, "lst_import_full");
  const filler = Array.from({ length: 999 }, (_, index) => ({
    type: "movie" as const,
    titleId: `tt${String(index + 1000).padStart(7, "0")}`,
    name: `Filler ${index}`,
    origins: { catalog: true, remote: [] },
  }));
  await harness.lists.addItems(list.id, filler, "2026-01-01T00:00:00.000Z");
  const existing = filler[0]!.titleId;
  const text = [
    "Position,Const,Title,Year,Title Type",
    `1,${existing},Duplicate,2020,Movie`,
    "2,tt9000001,New one,2020,Movie",
    "3,tt9000002,New two,2020,Movie",
  ].join("\n");
  const answer = await call(harness, owner, "POST", "/api/lists/import", { text, listId: list.id });
  const body = answer.body as { added: number; duplicates: number; overLimit: number };
  assert.deepEqual({ added: body.added, duplicates: body.duplicates, overLimit: body.overLimit }, {
    added: 1, duplicates: 1, overLimit: 1,
  });
  assert.equal(harness.lists.items(list.id).length, 1000);
});

test("import answers every unmatched Letterboxd row and samples fifty", async (t) => {
  const tmdb: TmdbConfig = { apiKey: "secret", language: "en" };
  const harness = await mount(t, {
    tmdb,
    fetchImpl: async () => new Response(JSON.stringify({ results: [] }), {
      headers: { "content-type": "application/json" },
    }),
  });
  t.after(() => harness.close());
  const rows = Array.from({ length: 60 }, (_, index) => `2026-01-01,Missing ${index},,https://letterboxd.com/film/missing-${index}/`);
  const text = ["Date,Name,Year,Letterboxd URI", ...rows].join("\n");
  const answer = await call(harness, owner, "POST", "/api/lists/import", { text, name: "Missing" });
  assert.equal(answer.status, 201);
  const body = answer.body as { unmatchedCount: number; unmatched: unknown[]; added: number };
  assert.equal(body.unmatchedCount, 60);
  assert.equal(body.unmatched.length, 50);
  assert.equal(body.added, 0);
});

test("IMDb import, limits and target access use the list import answer", async (t) => {
  const harness = await mount(t);
  t.after(() => harness.close());
  const text = "Position,Const,Title,Year,Title Type\n1,tt0000001,One,2020,Movie\n2,tt0000001,One again,2020,Movie\n3,bad,Bad,2020,Movie\n";
  const imported = await call(harness, owner, "POST", "/api/lists/import", { text, name: "Imported" });
  assert.equal(imported.status, 201);
  const body = imported.body as {
    list: ReturnType<typeof summary>; added: number; duplicates: number; skipped: number; overLimit: number; unmatchedCount: number;
  };
  assert.equal(body.added, 1);
  assert.equal(body.duplicates, 1);
  assert.equal(body.skipped, 1);
  assert.equal(body.unmatchedCount, 0);
  assert.equal((await call(harness, owner, "POST", "/api/lists/import", { text: "Name,Year\nHeat,1995" })).status, 400);
  const tooLarge = await call(harness, owner, "POST", "/api/lists/import", { text: "x".repeat(2 * 1024 * 1024 + 1), name: "Large" });
  assert.equal((tooLarge.body as { messageKey?: string }).messageKey, "err.listImportTooLarge");
});

test("an import refuses a linked target and follows owner visibility", async (t) => {
  const harness = await mount(t);
  t.after(() => harness.close());
  const linked = await harness.lists.create(owner.id, { name: "Linked", sort: "manual" }, "2026-01-01T00:00:00.000Z", "lst_import_linked", {
    source: { kind: "mdblist", id: 1, url: "https://mdblist.com/lists/ada/list" },
  });
  const shared = await createList(harness.lists, "lst_import_shared", "Shared");
  await harness.lists.setShares(shared.id, [recipient.id], "2026-01-02T00:00:00.000Z");
  const invisible = await createList(harness.lists, "lst_import_hidden", "Hidden", stranger.id);
  const text = "Position,Const,Title,Year,Title Type\n1,tt0000001,One,2020,Movie";
  assert.equal((await call(harness, owner, "POST", "/api/lists/import", { text, listId: linked.id })).status, 409);
  assert.equal((await call(harness, recipient, "POST", "/api/lists/import", { text, listId: shared.id })).status, 403);
  assert.equal((await call(harness, recipient, "POST", "/api/lists/import", { text, listId: invisible.id })).status, 404);
});

test("new child-reachable list routes stay refused for a child", async (t) => {
  const harness = await mount(t);
  t.after(() => harness.close());
  const text = "Position,Const,Title,Year,Title Type\n1,tt0000001,One,2020,Movie";
  for (const [method, route, body] of [
    ["GET", "/api/mdblist/lists/search?q=heat"],
    ["GET", "/api/mdblist/lists/resolve?url=12"],
    ["POST", "/api/lists/import", { text }],
    ["POST", "/api/lists/lst_123/sync"],
  ] as const) {
    const answer = await call(harness, child, method, route, body);
    assert.equal(answer.status, 403);
    assert.equal((answer.body as { messageKey?: string }).messageKey, "err.notAllowed");
  }
});

test("offline edits are atomic, serialized against other devices and limited to the list owner", async (t) => {
  const harness = await mount(t);
  t.after(() => harness.close());
  const list = await createList(harness.lists, "lst_bbbbbbbbbb01", "Offline");
  const url = "/api/lists/" + list.id;
  const snapshot = await call(harness, owner, "GET", url + "?offline=1");
  const revision = (snapshot.body as { membershipRevision: string }).membershipRevision;
  const edit = { type: "movie", id: "tt9", name: "Film", wanted: true };
  const batch = { revision, edits: [edit, { ...edit, id: "tt8" }] };
  assert.equal((await call(harness, owner, "POST", url + "/offline", { revision, edits: [edit, edit] })).status, 400);
  assert.notEqual((await call(harness, recipient, "POST", url + "/offline", batch)).status, 200);
  const replies = await Promise.all([1, 2].map(() => call(harness, owner, "POST", url + "/offline", batch)));
  assert.deepEqual(replies.map((r) => (r.body as { applied: boolean }).applied).sort(), [false, true]);
  assert.equal(harness.lists.items(list.id).length, 2);
  assert.deepEqual((await call(harness, owner, "POST", url + "/offline",
    { revision, edits: [{ ...edit, wanted: false }] })).body, { applied: false });
  assert.equal(harness.lists.items(list.id).length, 2);
});
