import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import express from "express";
import { messageKeyOf } from "../errors.js";
import type { HomeRow } from "../home.js";
import { homeListRowId } from "../home.js";
import { libraryPath, relativeWithin, type LibraryRecord } from "../libraries.js";
import { ListStore, type StoredList } from "../lists.js";
import type { PublicRemoteLibrary } from "../media-server-types.js";
import { ResourceError } from "../media-resources.js";
import { openAppDatabase, type AppDatabase } from "../storage/app-database.js";
import type { Store } from "../store.js";
import { emptyUserData, newUserPermissions, type UserData, type UserRecord } from "../users.js";
import { registerHomeRoutes, type HomeDeps } from "./home.js";

const ADMIN = "usr_admin";
const ALICE = "usr_alice";
const BOB = "usr_bob";
const CHILD = "usr_child";
const LIBRARY = "lib_00000001";
const REMOTE = "rlib_00000000000000000000000000000001";

const account = (over: Partial<UserRecord> & Pick<UserRecord, "id" | "username">): UserRecord => ({
  passwordHash: "unused",
  secret: `secret-${over.id}`,
  role: "user",
  createdAt: "2026-01-01T00:00:00.000Z",
  permissions: newUserPermissions(),
  permissionsVersion: 0,
  ...over,
});

const library = (over: Partial<LibraryRecord> = {}): LibraryRecord => ({
  id: LIBRARY,
  name: "Children",
  type: "mixed",
  root: "/media",
  enabled: true,
  order: 0,
  addedAt: "2026-01-01T00:00:00.000Z",
  writeArtwork: false,
  visibleTo: [CHILD],
  ...over,
});

const remoteLibrary = (over: Partial<PublicRemoteLibrary> = {}): PublicRemoteLibrary => ({
  id: REMOTE,
  connectionId: "mconn_00000000000000000000000000000001",
  remoteId: "remote-movies",
  name: "Remote movies",
  type: "movie",
  enabled: true,
  order: 0,
  showOnHome: true,
  showInContinueWatching: true,
  browseMode: "titles",
  mosaic: true,
  showInFavorites: true,
  showInSearch: true,
  capabilities: {
    rename: false,
    move: false,
    delete: false,
    identify: false,
    writeArtwork: false,
    downloadToLibrary: false,
    downloadToDevice: false,
  },
  provider: "jellyfin",
  ...over,
});

interface MatchCall {
  libraryId: string;
  type: "movie" | "series";
  titleId: string;
}

interface Harness {
  base: string;
  lists: ListStore;
  users: Map<string, UserRecord>;
  localTitles: Map<string, ReadonlyMap<string, string>>;
  userData: Map<string, UserData>;
  remoteLibraries: PublicRemoteLibrary[];
  matchCalls: MatchCall[];
  setMatching(work: (call: MatchCall) => Promise<Array<{ id: string }>>): void;
  close(): Promise<void>;
}

async function mount(t: TestContext, options: { deadlineMs?: number; now?: () => number; listSync?: HomeDeps["listSync"] } = {}): Promise<Harness> {
  const dataDir = await mkdtemp(path.join(tmpdir(), "home-lists-"));
  const database: AppDatabase = await openAppDatabase({ dataDir });
  const lists = new ListStore();
  lists.attachDatabase(database);
  await lists.load();

  const users = new Map<string, UserRecord>([
    [ADMIN, account({ id: ADMIN, username: "admin", role: "admin" })],
    [ALICE, account({ id: ALICE, username: "alice" })],
    [BOB, account({ id: BOB, username: "bob" })],
    [CHILD, account({ id: CHILD, username: "child", child: true })],
  ]);
  const userData = new Map([...users.keys()].map((id) => [id, emptyUserData()]));
  const libraries = [library()];
  const localTitles = new Map<string, ReadonlyMap<string, string>>();
  let matchingWork: (call: MatchCall) => Promise<Array<{ id: string }>> = async () => [];
  const matchCalls: MatchCall[] = [];

  const currentUser = (req: express.Request) => users.get(String(req.headers["x-user"] ?? ""));
  const dataOf = (req: express.Request): UserData => {
    const user = currentUser(req);
    if (!user) throw new ResourceError(401, "AUTH_REQUIRED");
    return userData.get(user.id)!;
  };
  const store = {
    libraries: () => libraries,
    addons: () => [],
    addonOrders: () => undefined,
    userData: () => ({}),
    settings: () => ({}),
  } as unknown as Store;
  const app = express();
  app.use(express.json());
  let harness!: Harness;
  const deps = {
    store,
    lists,
    listSync: options.listSync,
    listLocalTitles: (viewer: { id: string }) => localTitles.get(viewer.id) ?? new Map(),
    remoteLibraries: async () => harness.remoteLibraries,
    matchingItems: async (_authority: unknown, libraryId: string, type: "movie" | "series", titleId: string) => {
      const call = { libraryId, type, titleId };
      matchCalls.push(call);
      return matchingWork(call);
    },
    nestedHidden: () => false,
    wirePath: (key: string) => {
      const parsed = key.includes("/") ? { libraryId: key.slice(0, key.indexOf("/")), relative: key.slice(key.indexOf("/") + 1) } : undefined;
      return parsed?.libraryId === LIBRARY ? relativeWithin(LIBRARY, key) : key;
    },
    libraryKey: (value: string) => libraryPath(LIBRARY, value),
    dataOf,
    prefsOf: () => ({ uiLanguage: "en" }),
    markersOf: () => ({}),
    progressOf: () => ({}),
    rights: { may: () => false },
    suggestionRows: async () => [],
    now: options.now ?? (() => Date.parse("2026-01-01T00:00:00.000Z")),
    homeLookupDeadlineMs: options.deadlineMs ?? 200,
    needsSetup: () => false,
    currentUser,
    currentSession: () => undefined,
    isSecure: () => false,
    stopOwnedPlayback: async () => undefined,
    stopUserSessions: async () => undefined,
    requireAccess: () => undefined,
    stopContentAccess: async () => undefined,
    personal: { droppedTitles: () => new Map() },
    remotePersonal: {},
    authorityOf: () => ({ actor: { id: ALICE, secret: "unused" }, assertCurrent: () => undefined }),
    completedJobs: () => [],
    newEpisodes: () => [],
    describeLibraryPath: async () => undefined,
    locateFileArtwork: async () => undefined,
    locateFolderArtworkPair: async () => ({ poster: undefined, wide: undefined }),
    thumbUrl: async () => undefined,
    scheduleFileArtwork: () => undefined,
    scheduleFolderArtwork: () => undefined,
    metaStore: { qualifiedMeta: () => ({}) },
    seen: {},
  } as unknown as HomeDeps;
  registerHomeRoutes(app, deps);
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : 400;
    res.status(status).json({ error: error instanceof Error ? error.message : String(error), messageKey: messageKeyOf(error) });
  });

  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  harness = {
    base: `http://127.0.0.1:${port}`,
    lists,
    users,
    localTitles,
    userData,
    remoteLibraries: [],
    matchCalls,
    setMatching: (work) => { matchingWork = work; },
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await database.close();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
  t.after(harness.close);
  return harness;
}

const createList = (lists: ListStore, id: string, name: string, ownerId = ADMIN): Promise<StoredList> =>
  lists.create(ownerId, { name, sort: "manual" }, "2026-01-01T00:00:00.000Z", id);

const addCatalogItem = (lists: ListStore, listId: string, id: string, name = id) =>
  lists.addItem(listId, {
    type: "movie",
    titleId: id,
    name,
    origins: { catalog: true, remote: [] },
  }, "2026-01-01T00:00:00.000Z");

const api = async (harness: Harness, user: string, pathname: string) => {
  const response = await fetch(`${harness.base}${pathname}`, { headers: { "x-user": user } });
  return { response, body: await response.json() as Record<string, unknown> };
};

const home = async (harness: Harness, user: string, row: string) =>
  await api(harness, user, `/api/home?rows=${encodeURIComponent(row)}`) as {
    response: Response;
    body: { order: Array<{ id: string; title?: string }>; rows: Partial<Record<string, HomeRow>> };
  };

type ListCardView = {
  id: string;
  local?: { path: string; itemKind: "file" | "folder"; libraryId: string };
  remote?: { provider: "jellyfin" | "emby"; libraryId: string; itemId: string; itemType: "movie" | "series" };
};

const listCards = (row: HomeRow | undefined) => row?.items as unknown as ListCardView[];

test("pinned own lists become named rows and unpinning removes them everywhere", async (t) => {
  const harness = await mount(t);
  const list = await createList(harness.lists, "lst_aaaaaaaaaaaa", "Family films", ALICE);
  await addCatalogItem(harness.lists, list.id, "tt1", "Heat");
  await harness.lists.setPinned(list.id, ALICE, true);
  const rowId = homeListRowId(list.id);

  const first = await home(harness, ALICE, rowId);
  assert.equal(first.response.status, 200);
  assert.equal(first.body.order.some((entry) => entry.id === rowId && entry.title === "Family films"), true);
  assert.deepEqual(Object.keys(first.body.rows), [rowId]);
  assert.equal(first.body.rows[rowId]?.items[0]?.kind, "list-title");
  assert.equal(first.body.rows[rowId]?.items[0]?.key, `${rowId}:movie:tt1`);

  const layoutBefore = await api(harness, ALICE, "/api/home/layout");
  const listed = (layoutBefore.body.rows as Array<{ id: string; kind: string; label: string }>)
    .find((entry) => entry.id === rowId);
  assert.deepEqual(listed && { kind: listed.kind, label: listed.label }, { kind: "list", label: "Family films" });

  await harness.lists.setPinned(list.id, ALICE, false);
  const second = await home(harness, ALICE, rowId);
  assert.equal(second.body.order.some((entry) => entry.id === rowId), false);
  assert.equal(second.body.rows[rowId], undefined);
  const layoutAfter = await api(harness, ALICE, "/api/home/layout");
  assert.equal((layoutAfter.body.rows as Array<{ id: string }>).some((entry) => entry.id === rowId), false);
});

test("a pinned linked list draws stored items at once and schedules its due sync", async (t) => {
  const scheduled: string[] = [];
  const harness = await mount(t, {
    listSync: {
      scheduleIfDue: (list: StoredList) => { scheduled.push(list.id); },
      syncNow: async () => { throw new Error("must not wait for a sync"); },
    } as unknown as HomeDeps["listSync"],
  });
  const list = await harness.lists.create("usr_alice", { name: "MDBList", sort: "manual" }, "2020-01-01T00:00:00.000Z", "lst_linked_home", {
    source: {
      kind: "mdblist",
      id: 4,
      url: "https://mdblist.com/lists/ada/weekend",
      syncedAt: "2020-01-01T00:00:00.000Z",
    },
    items: [{
      type: "movie", titleId: "tt1", name: "Heat", origins: { catalog: true, remote: [] },
    }],
  });
  await harness.lists.setPinned(list.id, ALICE, true);
  const answer = await home(harness, ALICE, homeListRowId(list.id));
  assert.equal(listCards(answer.body.rows[homeListRowId(list.id)])[0]?.id, "tt1");
  assert.deepEqual(scheduled, [list.id]);
});

test("a child's Home list never schedules a linked sync", async (t) => {
  const scheduled: string[] = [];
  const harness = await mount(t, {
    listSync: {
      scheduleIfDue: (list: StoredList) => { scheduled.push(list.id); },
      syncNow: async () => { throw new Error("unused"); },
    } as unknown as HomeDeps["listSync"],
  });
  harness.users.get(CHILD)!.homeList = "lst_child_linked";
  await harness.lists.create(ADMIN, { name: "Child", sort: "manual" }, "2020-01-01T00:00:00.000Z", "lst_child_linked", {
    source: {
      kind: "mdblist",
      id: 8,
      url: "https://mdblist.com/lists/ada/child",
      syncedAt: "2020-01-01T00:00:00.000Z",
    },
  });
  await home(harness, CHILD, homeListRowId("lst_child_linked"));
  assert.deepEqual(scheduled, []);
});

test("shared pinning follows readability without writing the layout", async (t) => {
  const harness = await mount(t);
  const list = await createList(harness.lists, "lst_bbbbbbbbbbbb", "Shared", BOB);
  await addCatalogItem(harness.lists, list.id, "tt2");
  await harness.lists.setShares(list.id, [ALICE], "2026-01-02T00:00:00.000Z");
  await harness.lists.setPinned(list.id, ALICE, true);
  const rowId = homeListRowId(list.id);

  assert.equal((await home(harness, ALICE, rowId)).body.order.some((entry) => entry.id === rowId), true);
  const layout = JSON.stringify(harness.userData.get(ALICE)!.prefs.homeLayout);
  await harness.lists.setShares(list.id, [], "2026-01-03T00:00:00.000Z");
  assert.equal((await home(harness, ALICE, rowId)).body.order.some((entry) => entry.id === rowId), false);
  assert.equal(JSON.stringify(harness.userData.get(ALICE)!.prefs.homeLayout), layout);

  await harness.lists.setShares(list.id, [ALICE], "2026-01-04T00:00:00.000Z");
  await harness.lists.setPinned(list.id, ALICE, true);
  harness.users.get(ALICE)!.child = true;
  assert.equal((await home(harness, ALICE, rowId)).body.order.some((entry) => entry.id === rowId), false);
  assert.equal(JSON.stringify(harness.userData.get(ALICE)!.prefs.homeLayout), layout);
});

test("a shared list's row keeps the owner's library picture to the owner", async (t) => {
  const harness = await mount(t);
  const list = await createList(harness.lists, "lst_cccccccccccc", "Shared", BOB);
  await harness.lists.addItem(list.id, {
    type: "movie", titleId: "tt3", name: "Alien", poster: "/api/library/thumb?path=lib_private%2FAlien.mkv&v=1",
    origins: { catalog: true, remote: [] },
  }, "2026-01-01T00:00:00.000Z");
  await harness.lists.setShares(list.id, [ALICE], "2026-01-02T00:00:00.000Z");
  const rowId = homeListRowId(list.id);
  for (const user of [ALICE, BOB]) await harness.lists.setPinned(list.id, user, true);
  const [shared, own] = [await home(harness, ALICE, rowId), await home(harness, BOB, rowId)];
  assert.equal(listCards(shared.body.rows[rowId])[0]?.id, "tt3");
  assert.doesNotMatch(JSON.stringify(shared.body), /lib_private/);
  assert.match(JSON.stringify(own.body), /lib_private/);
});

test("hidden list rows are not built and a named request returns only that row", async (t) => {
  const harness = await mount(t);
  const list = await createList(harness.lists, "lst_cccccccccccc", "Hidden", ALICE);
  await addCatalogItem(harness.lists, list.id, "tt3");
  await harness.lists.setPinned(list.id, ALICE, true);
  const rowId = homeListRowId(list.id);

  const all = await home(harness, ALICE, rowId);
  assert.deepEqual(Object.keys(all.body.rows), [rowId]);

  harness.userData.get(ALICE)!.prefs = { homeLayout: { order: [], hidden: [rowId], feeds: [] } };
  const hidden = await home(harness, ALICE, rowId);
  assert.equal(hidden.body.rows[rowId], undefined);
  const layout = await api(harness, ALICE, "/api/home/layout");
  const entry = (layout.body.rows as Array<{ id: string; shown: boolean }>).find((row) => row.id === rowId);
  assert.equal(entry?.shown, false);
});

test("a child's Home list contains only titles available in granted libraries", async (t) => {
  const harness = await mount(t);
  harness.remoteLibraries = [remoteLibrary()];
  harness.localTitles.set(CHILD, new Map([["movie:ttlocal", `${LIBRARY}/Films/Heat.mkv`]]));
  harness.setMatching(async ({ titleId }) => titleId === "ttremote" ? [{ id: "remote-item" }] : []);
  harness.users.get(CHILD)!.homeList = "lst_dddddddddddd";
  const list = await createList(harness.lists, "lst_dddddddddddd", "Tonight", ADMIN);
  await harness.lists.addItem(list.id, {
    type: "movie", titleId: "ttlocal", name: "Local", poster: "local.jpg", origins: { catalog: false, remote: [] },
  }, "2026-01-01T00:00:00.000Z");
  await harness.lists.addItem(list.id, {
    type: "movie", titleId: "ttremote", name: "Remote", origins: { catalog: false, remote: [REMOTE] },
  }, "2026-01-01T00:00:00.000Z");
  await addCatalogItem(harness.lists, list.id, "ttcatalog", "Catalogue only");
  await harness.lists.addItem(list.id, {
    type: "movie", titleId: "ttowner", name: "Owner only", origins: { catalog: false, remote: [] },
  }, "2026-01-01T00:00:00.000Z");
  const rowId = homeListRowId(list.id);

  const answer = await home(harness, CHILD, rowId);
  assert.deepEqual(answer.body.order.map((entry) => entry.id), ["resume", "favorites", "recent", rowId]);
  const cards = listCards(answer.body.rows[rowId]);
  assert.deepEqual(cards.map((card) => card.id), ["ttlocal", "ttremote"]);
  assert.deepEqual(cards[0]?.local, {
    path: "Films/Heat.mkv", itemKind: "file", libraryId: LIBRARY,
  });
  assert.deepEqual(cards[1]?.remote, {
    provider: "jellyfin", libraryId: REMOTE, itemId: "remote-item", itemType: "movie",
  });
  assert.equal(cards.length, 2, "an owner-only title never reaches the count");

  const empty = await createList(harness.lists, "lst_eeeeeeeeeeee", "Empty", ADMIN);
  harness.users.get(CHILD)!.homeList = empty.id;
  const absent = await home(harness, CHILD, homeListRowId(empty.id));
  assert.deepEqual(absent.body.order.map((entry) => entry.id), ["resume", "favorites", "recent"]);
  assert.deepEqual(absent.body.rows, {});
});

test("a child's list keeps its order when the library alone would fill the row", async (t) => {
  const harness = await mount(t);
  harness.remoteLibraries = [remoteLibrary()];
  const own = Array.from({ length: 24 }, (_, index) => `ttlocal${index}`);
  harness.localTitles.set(CHILD, new Map(own.map((id) => [`movie:${id}`, `${LIBRARY}/Films/Heat.mkv`])));
  harness.setMatching(async () => [{ id: "remote-item" }]);
  harness.users.get(CHILD)!.homeList = "lst_dddddddddddd";
  const list = await createList(harness.lists, "lst_dddddddddddd", "Tonight", ADMIN);
  await harness.lists.addItem(list.id, {
    type: "movie", titleId: "ttremote", name: "First", origins: { catalog: false, remote: [REMOTE] },
  }, "2026-01-01T00:00:00.000Z");
  for (const id of own) {
    await harness.lists.addItem(list.id, { type: "movie", titleId: id, name: id, origins: { catalog: false, remote: [] } }, "2026-01-01T00:00:00.000Z");
  }
  const rowId = homeListRowId(list.id);
  assert.equal(listCards((await home(harness, CHILD, rowId)).body.rows[rowId])[0]?.id, "ttremote");
});

test("an adult list title only a media server holds names the libraries it stands on", async (t) => {
  const harness = await mount(t);
  harness.remoteLibraries = [remoteLibrary()];
  harness.localTitles.set(ALICE, new Map([["movie:ttlocal", `${LIBRARY}/Films/Heat.mkv`]]));
  const list = await createList(harness.lists, "lst_ffffffffffff", "Mine", ALICE);
  await harness.lists.addItem(list.id, {
    type: "movie", titleId: "ttremote", name: "Remote", origins: { catalog: false, remote: [REMOTE] },
  }, "2026-01-01T00:00:00.000Z");
  await harness.lists.addItem(list.id, {
    type: "movie", titleId: "ttlocal", name: "Local", origins: { catalog: false, remote: [REMOTE] },
  }, "2026-01-01T00:00:00.000Z");
  await addCatalogItem(harness.lists, list.id, "ttcatalog", "Catalogue");
  await harness.lists.setPinned(list.id, ALICE, true);
  const rowId = homeListRowId(list.id);

  const cards = (await home(harness, ALICE, rowId)).body.rows[rowId]?.items as unknown as Array<{ id: string; remoteOrigins?: string[] }>;
  assert.deepEqual(cards.map((card) => [card.id, card.remoteOrigins]), [
    ["ttremote", [REMOTE]],
    ["ttlocal", undefined],
    ["ttcatalog", undefined],
  ]);
});

test("a failed remote lookup drops one card and successful answers are cached", async (t) => {
  const harness = await mount(t);
  harness.remoteLibraries = [remoteLibrary()];
  harness.users.get(CHILD)!.homeList = "lst_ffffffffffff";
  const list = await createList(harness.lists, "lst_ffffffffffff", "Remote", ADMIN);
  for (const [id, name] of [["ttok", "Matched"], ["ttfail", "Failing"]] as const) {
    await harness.lists.addItem(list.id, {
      type: "movie", titleId: id, name, origins: { catalog: false, remote: [REMOTE] },
    }, "2026-01-01T00:00:00.000Z");
  }
  harness.setMatching(async ({ titleId }) => {
    if (titleId === "ttfail") throw new Error("lookup failed");
    return titleId === "ttok" ? [{ id: "ok-item" }] : [];
  });
  const rowId = homeListRowId(list.id);

  const first = await home(harness, CHILD, rowId);
  assert.deepEqual(listCards(first.body.rows[rowId]).map((card) => card.id), ["ttok"]);
  assert.deepEqual(harness.matchCalls.map((call) => call.titleId).sort(), ["ttfail", "ttok"]);

  const second = await home(harness, CHILD, rowId);
  assert.deepEqual(listCards(second.body.rows[rowId]).map((card) => card.id), ["ttok"]);
  assert.deepEqual(harness.matchCalls.map((call) => call.titleId).sort(), ["ttfail", "ttfail", "ttok"]);
});

test("a child's Home list is built only by the request that asks for it", async (t) => {
  const harness = await mount(t);
  harness.remoteLibraries = [remoteLibrary()];
  let lookups = 0;
  harness.setMatching(async () => { lookups += 1; return [{ id: "remote-item" }]; });
  harness.users.get(CHILD)!.homeList = "lst_gggggggggggg";
  const list = await createList(harness.lists, "lst_gggggggggggg", "Remote", ADMIN);
  await harness.lists.addItem(list.id, {
    type: "movie", titleId: "ttremote", name: "Remote", origins: { catalog: false, remote: [REMOTE] },
  }, "2026-01-01T00:00:00.000Z");
  const rowId = homeListRowId(list.id);

  // Continue watching must not wait for the list's media-server lookups.
  const resume = await home(harness, CHILD, "resume");
  assert.equal(lookups, 0);
  assert.deepEqual(resume.body.order.map((entry) => entry.id), ["resume", "favorites", "recent", rowId]);
  assert.deepEqual(Object.keys(resume.body.rows), ["resume"]);

  const asked = await home(harness, CHILD, rowId);
  assert.equal(lookups, 1);
  assert.deepEqual(listCards(asked.body.rows[rowId]).map((card) => card.id), ["ttremote"]);
});
