import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import express from "express";
import { HOME_ROW_LIMIT, homeFilterRowId, type HomeFilterRow, type HomeRow } from "../home.js";
import { libraryPath, relativeWithin, type LibraryRecord } from "../libraries.js";
import type { LibraryMetaRecord } from "../library-match.js";
import { ListStore } from "../lists.js";
import { ResourceError } from "../media-resources.js";
import type { Store } from "../store.js";
import { TitleFactsStore } from "../title-facts.js";
import { emptyUserData, newUserPermissions, type UserData, type UserRecord } from "../users.js";
import { registerHomeRoutes, type HomeDeps } from "./home.js";

const ALICE = "usr_alice";
const CHILD = "usr_child";
const LIBRARY = "lib_00000001";
const OTHER_LIBRARY = "lib_00000002";

const account = (id: string, child = false): UserRecord => ({
  id,
  username: id,
  passwordHash: "",
  secret: `secret-${id}`,
  role: "user",
  createdAt: "2026-01-01T00:00:00.000Z",
  permissions: newUserPermissions(),
  permissionsVersion: 0,
  ...(child ? { child: true } : {}),
});

const library = (id: string, over: Partial<LibraryRecord> = {}): LibraryRecord => ({
  id,
  name: id === LIBRARY ? "Films" : "Series",
  type: id === LIBRARY ? "movie" : "series",
  root: `/${id}`,
  enabled: true,
  order: id === LIBRARY ? 0 : 1,
  addedAt: "2026-01-01T00:00:00.000Z",
  writeArtwork: false,
  visibleTo: [ALICE],
  ...over,
});

interface Harness {
  base: string;
  libraries: LibraryRecord[];
  records: Record<string, LibraryMetaRecord>;
  users: Map<string, UserRecord>;
  data: Map<string, UserData>;
  facts: TitleFactsStore;
  tmdb: Map<string, number>;
  tmdbKey: boolean;
  missing: Set<string>;
  close(): Promise<void>;
}

async function mount(t: TestContext, options: { libraries?: LibraryRecord[]; now?: number } = {}): Promise<Harness> {
  const libraries = options.libraries ?? [library(LIBRARY)];
  const users = new Map<string, UserRecord>([[ALICE, account(ALICE)], [CHILD, account(CHILD, true)]]);
  const data = new Map([...users.keys()].map((id) => [id, emptyUserData()]));
  const records: Record<string, LibraryMetaRecord> = {};
  const facts = new TitleFactsStore();
  const tmdb = new Map<string, number>();
  const lists = new ListStore();
  const app = express();
  app.use(express.json());

  const currentUser = (req: express.Request) => users.get(String(req.headers["x-user"] ?? ""));
  const dataOf = (req: express.Request): UserData => {
    const user = currentUser(req);
    if (!user) throw new ResourceError(401, "AUTH_REQUIRED");
    return data.get(user.id)!;
  };
  let harness!: Harness;
  const deps = {
    store: {
      libraries: () => libraries,
      addons: () => [],
      addonOrders: () => undefined,
      userData: () => ({}),
      settings: () => ({ tmdbApiKey: harness.tmdbKey ? "key" : "" }),
    } as unknown as Store,
    lists,
    listLocalTitles: () => new Map(),
    remoteLibraries: async () => [],
    matchingItems: async () => [],
    nestedHidden: () => false,
    wirePath: (key: string) => {
      const parsed = key.includes("/") ? { libraryId: key.slice(0, key.indexOf("/")), relative: key.slice(key.indexOf("/") + 1) } : undefined;
      return parsed && libraries.some((library) => library.id === parsed.libraryId) ? relativeWithin(parsed.libraryId, key) : key;
    },
    libraryKey: (value: string) => libraryPath(String(value.slice(0, value.indexOf("/"))), value),
    dataOf,
    prefsOf: (req: express.Request) => dataOf(req).prefs,
    markersOf: (value: UserData) => value.watchedSeries as Record<string, { name: string; season: number; episode: number; updatedAt: string }>,
    progressOf: (value: UserData) => value.progress,
    rights: { may: () => false },
    suggestionRows: async () => [],
    now: () => options.now ?? Date.parse("2026-01-15T12:00:00.000Z"),
    homeLookupDeadlineMs: 10,
    needsSetup: () => false,
    currentUser,
    currentSession: () => undefined,
    isSecure: () => false,
    stopOwnedPlayback: async () => undefined,
    stopUserSessions: async () => undefined,
    requireAccess: () => undefined,
    stopContentAccess: async () => undefined,
    personal: {
      pathVisible: () => true,
      titleArtwork: async () => ({}),
      droppedTitles: () => new Map(),
    },
    remotePersonal: { assertCardsCurrent: () => undefined },
    authorityOf: () => ({ actor: { id: ALICE, secret: "unused" }, assertCurrent: () => undefined }),
    completedJobs: () => [],
    newEpisodes: () => [],
    describeLibraryPath: async (key: string) => {
      if (harness.missing.has(key)) return undefined;
      const relative = key.slice(key.indexOf("/") + 1);
      return { kind: "file", path: relative, label: records[key]?.name ?? relative, season: null, episode: null, size: 0, modified: "" };
    },
    locateFileArtwork: async () => undefined,
    locateFolderArtworkPair: async () => ({ poster: undefined, wide: undefined }),
    thumbUrl: async () => undefined,
    scheduleFileArtwork: () => undefined,
    scheduleFolderArtwork: () => undefined,
    metaStore: { qualifiedMeta: () => records },
    facts,
    tmdbOf: (kind: "movie" | "series", imdb: string) => tmdb.get(`${kind}:${imdb}`),
    hasTmdbKey: () => harness.tmdbKey,
    seen: {
      recent: async () => [],
      observe: () => undefined,
    },
  } as unknown as HomeDeps;
  registerHomeRoutes(app, deps);
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : 400;
    res.status(status).json({ error: error instanceof Error ? error.message : String(error) });
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  harness = {
    base: `http://127.0.0.1:${port}`,
    libraries,
    records,
    users,
    data,
    facts,
    tmdb,
    tmdbKey: true,
    missing: new Set<string>(),
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  t.after(harness.close);
  return harness;
}

const filter = (over: Partial<HomeFilterRow> = {}): HomeFilterRow => ({
  id: "filter01",
  name: "Filtered",
  type: "movie",
  libraries: [],
  genres: [],
  watched: "any",
  sort: "added",
  ...over,
});

const setFilter = (harness: Harness, value: HomeFilterRow, over: { order?: string[]; hidden?: string[] } = {}) => {
  harness.data.get(ALICE)!.prefs.homeLayout = {
    order: over.order ?? [homeFilterRowId(value.id)],
    hidden: over.hidden ?? [],
    feeds: [],
    filters: [value],
  };
};

const row = async (harness: Harness, value: HomeFilterRow, query = "") => {
  const response = await fetch(`${harness.base}/api/home?rows=${encodeURIComponent(homeFilterRowId(value.id))}${query}`, {
    headers: { "x-user": ALICE },
  });
  assert.equal(response.status, 200);
  const body = await response.json() as { rows: Record<string, HomeRow> };
  return body.rows[homeFilterRowId(value.id)]!;
};

const labels = (answer: HomeRow): string[] =>
  answer.items.map((item) => item.kind === "tonight" ? item.label : "");

const recordKey = (libraryId: string, name: string) => `${libraryId}/${name}.mkv`;

test("a filtered row limits libraries and keeps one card per title identity", async (t) => {
  const harness = await mount(t, { libraries: [library(LIBRARY), library(OTHER_LIBRARY)] });
  harness.records[recordKey(LIBRARY, "A First")] = { type: "movie", id: "tt1", name: "A First" };
  harness.records[recordKey(OTHER_LIBRARY, "A Second")] = { type: "movie", id: "tt1", name: "A Second" };
  harness.records[recordKey(OTHER_LIBRARY, "Only Other")] = { type: "movie", id: "tt2", name: "Only Other" };
  const selected = filter({ libraries: [LIBRARY] });
  setFilter(harness, selected);

  assert.deepEqual(labels(await row(harness, selected)), ["A First"]);
  selected.libraries = [];
  assert.deepEqual(labels(await row(harness, selected)), ["A First", "Only Other"]);
});

test("genre and movie length conditions use cached facts and omit facts-less titles only when set", async (t) => {
  const harness = await mount(t);
  harness.records[recordKey(LIBRARY, "Comedy")] = { type: "movie", id: "tt1", name: "Comedy" };
  harness.records[recordKey(LIBRARY, "Action")] = { type: "movie", id: "tt2", name: "Action" };
  harness.records[recordKey(LIBRARY, "Unknown")] = { type: "movie", id: "tt3", name: "Unknown" };
  harness.tmdb.set("movie:tt1", 11);
  harness.tmdb.set("movie:tt2", 12);
  await harness.facts.record("movie", 11, { genres: ["comedy"], runtime: 90 }, 1);
  await harness.facts.record("movie", 12, { genres: ["action"], runtime: 130 }, 1);
  const selected = filter();
  setFilter(harness, selected);

  assert.deepEqual(labels(await row(harness, selected)), ["Action", "Comedy", "Unknown"]);
  selected.genres = ["comedy"];
  assert.deepEqual(labels(await row(harness, selected)), ["Comedy"]);
  selected.genres = [];
  selected.maxMinutes = 100;
  assert.deepEqual(labels(await row(harness, selected)), ["Comedy"]);
});

test("genre and length conditions read facts of a title identified directly by its TMDB id", async (t) => {
  const harness = await mount(t);
  harness.records[recordKey(LIBRARY, "Direct")] = { type: "movie", id: "tmdb:11", name: "Direct" };
  harness.records[recordKey(LIBRARY, "Other")] = { type: "movie", id: "tmdb:12", name: "Other" };
  await harness.facts.record("movie", 11, { genres: ["comedy"], runtime: 90 }, 1);
  await harness.facts.record("movie", 12, { genres: ["action"], runtime: 130 }, 1);
  const selected = filter({ genres: ["comedy"] });
  setFilter(harness, selected);

  assert.deepEqual(labels(await row(harness, selected)), ["Direct"]);
  selected.genres = [];
  selected.maxMinutes = 100;
  assert.deepEqual(labels(await row(harness, selected)), ["Direct"]);
});

test("a missing first copy of a title falls back to the next copy that exists", async (t) => {
  const harness = await mount(t);
  harness.records[recordKey(LIBRARY, "A Missing")] = { type: "movie", id: "tt1", name: "A Missing" };
  harness.records[recordKey(LIBRARY, "B Present")] = { type: "movie", id: "tt1", name: "B Present" };
  harness.missing.add(recordKey(LIBRARY, "A Missing"));
  const selected = filter();
  setFilter(harness, selected);

  assert.deepEqual(labels(await row(harness, selected)), ["B Present"]);
  selected.sort = "random";
  assert.deepEqual(labels(await row(harness, selected)), ["B Present"]);
  selected.sort = "year";
  assert.deepEqual(labels(await row(harness, selected)), ["B Present"]);
});

test("a finished film known only by its TMDB id counts as watched", async (t) => {
  const harness = await mount(t);
  harness.records[recordKey(LIBRARY, "Direct")] = { type: "movie", id: "tmdb:11", name: "Direct" };
  harness.records[recordKey(LIBRARY, "Remote")] = { type: "movie", id: "tmdb:12", name: "Remote" };
  harness.records[recordKey(LIBRARY, "Fresh")] = { type: "movie", id: "tmdb:13", name: "Fresh" };
  const user = harness.data.get(ALICE)!;
  user.watchedTitles = { "movie:tmdb:11": { finishedAt: "2026-01-01T00:00:00.000Z" } };
  user.remoteMedia = { remote: { title: { type: "movie", id: "tmdb:12" }, watched: true } };
  const selected = filter({ watched: "unseen" });
  setFilter(harness, selected);

  assert.deepEqual(labels(await row(harness, selected)), ["Fresh"]);
  selected.watched = "seen";
  assert.deepEqual(labels(await row(harness, selected)).sort(), ["Direct", "Remote"]);
});

test("watched filters include local, Jellyfin and progress state", async (t) => {
  const harness = await mount(t);
  for (const [id, name] of [["tt1", "Local"], ["tt2", "Jellyfin"], ["tt3", "Progress"], ["tt5", "Unseen"]] as const) {
    harness.records[recordKey(LIBRARY, name)] = { type: "movie", id, name };
  }
  const user = harness.data.get(ALICE)!;
  user.watchedTitles = { "movie:tt1": { name: "Local" } };
  user.remoteMedia = { remote: { title: { type: "movie", id: "tt2" }, watched: true } };
  user.progress = { "movie:tt3": { position: 10, duration: 100, title: "Progress", updatedAt: "2026-01-01T00:00:00.000Z" } };
  const selected = filter();
  setFilter(harness, selected);

  selected.watched = "any";
  assert.deepEqual(labels(await row(harness, selected)).sort(), ["Jellyfin", "Local", "Progress", "Unseen"]);
  selected.watched = "seen";
  assert.deepEqual(labels(await row(harness, selected)).sort(), ["Jellyfin", "Local", "Progress"]);
  selected.watched = "unseen";
  assert.deepEqual(labels(await row(harness, selected)), ["Unseen"]);
});

test("series watched filters use a finished marker", async (t) => {
  const harness = await mount(t);
  harness.records[recordKey(LIBRARY, "Marked")] = { type: "series", id: "tt1", name: "Marked" };
  harness.records[recordKey(LIBRARY, "Unmarked")] = { type: "series", id: "tt2", name: "Unmarked" };
  harness.data.get(ALICE)!.watchedSeries = {
    tt1: { name: "Marked", season: 1, episode: 1, updatedAt: "2026-01-01T00:00:00.000Z" },
  };
  const selected = filter({ type: "series", watched: "seen" });
  setFilter(harness, selected);

  assert.deepEqual(labels(await row(harness, selected)), ["Marked"]);
  selected.watched = "unseen";
  assert.deepEqual(labels(await row(harness, selected)), ["Unmarked"]);
});

test("the year range excludes missing and out-of-range years", async (t) => {
  const harness = await mount(t);
  harness.records[recordKey(LIBRARY, "Old")] = { type: "movie", id: "tt1", name: "Old", year: "1999" };
  harness.records[recordKey(LIBRARY, "In")] = { type: "movie", id: "tt2", name: "In", year: "2005" };
  harness.records[recordKey(LIBRARY, "Missing")] = { type: "movie", id: "tt3", name: "Missing" };
  const selected = filter({ yearFrom: 2000, yearTo: 2010 });
  setFilter(harness, selected);

  assert.deepEqual(labels(await row(harness, selected)), ["In"]);
});

test("added and year orders are deterministic, with missing values last", async (t) => {
  const harness = await mount(t);
  harness.records[recordKey(LIBRARY, "A Older")] = { type: "movie", id: "tt1", name: "A Older", year: "2010", matchedAt: "2020-01-01T00:00:00.000Z" };
  harness.records[recordKey(LIBRARY, "B Newer")] = { type: "movie", id: "tt2", name: "B Newer", year: "2020", matchedAt: "2022-01-01T00:00:00.000Z" };
  harness.records[recordKey(LIBRARY, "C Missing")] = { type: "movie", id: "tt3", name: "C Missing" };
  const selected = filter({ sort: "added" });
  setFilter(harness, selected);

  assert.deepEqual(labels(await row(harness, selected)), ["B Newer", "A Older", "C Missing"]);
  selected.sort = "year";
  assert.deepEqual(labels(await row(harness, selected)), ["B Newer", "A Older", "C Missing"]);
});

test("random order is stable for the day and changes with shuffle", async (t) => {
  const harness = await mount(t);
  for (let index = 0; index < 8; index += 1) {
    harness.records[recordKey(LIBRARY, `Title ${index}`)] = { type: "movie", id: `tt${index + 1}`, name: `Title ${index}` };
  }
  const selected = filter({ sort: "random" });
  setFilter(harness, selected);
  const first = labels(await row(harness, selected));
  const again = labels(await row(harness, selected));
  const shuffled = labels(await row(harness, selected, "&shuffle=1"));

  assert.deepEqual(again, first);
  assert.notDeepEqual(shuffled, first);
});

test("a filtered row draws twenty cards and reports more", async (t) => {
  const harness = await mount(t);
  for (let index = 0; index < HOME_ROW_LIMIT + 5; index += 1) {
    harness.records[recordKey(LIBRARY, `Title ${String(index).padStart(2, "0")}`)] = {
      type: "movie",
      id: `tt${index + 1}`,
      name: `Title ${index}`,
    };
  }
  const selected = filter();
  setFilter(harness, selected);
  const answer = await row(harness, selected);

  assert.equal(answer.items.length, HOME_ROW_LIMIT);
  assert.equal(answer.hasMore, true);
});

test("the order, layout and filter options expose a configured filter", async (t) => {
  const harness = await mount(t, {
    libraries: [
      library(LIBRARY, { type: "movie" }),
      library(OTHER_LIBRARY, { enabled: false }),
      library("lib_00000003", { unreachable: true }),
      library("lib_00000004", { showOnHome: false }),
      library("lib_00000005", { visibleTo: [CHILD] }),
    ],
  });
  harness.records[recordKey(LIBRARY, "Comedy")] = { type: "movie", id: "tt1", name: "Comedy" };
  harness.tmdb.set("movie:tt1", 11);
  await harness.facts.record("movie", 11, { genres: ["comedy"], runtime: 90 }, 1);
  const selected = filter({ name: "Comedy night", genres: ["comedy"] });
  setFilter(harness, selected, {
    order: [homeFilterRowId(selected.id), "resume", "favorites", "tonight", "because", "episodes", "completed", "recent"],
  });

  const home = await (await fetch(`${harness.base}/api/home`, { headers: { "x-user": ALICE } })).json() as {
    order: Array<{ id: string; title?: string }>;
    rows: Record<string, HomeRow>;
  };
  assert.deepEqual(home.order[0], { id: homeFilterRowId(selected.id), title: "Comedy night" });
  assert.deepEqual(labels(home.rows[homeFilterRowId(selected.id)]!), ["Comedy"]);

  const layout = await (await fetch(`${harness.base}/api/home/layout`, { headers: { "x-user": ALICE } })).json() as {
    rows: Array<{ id: string; kind: string; label: string }>;
    layout: { filters?: HomeFilterRow[] };
    filterOptions: { tmdb: boolean; libraries: Array<{ id: string; name: string; type?: string }> };
  };
  const layoutRow = layout.rows.find((entry) => entry.id === homeFilterRowId(selected.id));
  assert.deepEqual(layoutRow && [layoutRow.kind, layoutRow.label], ["filter", "Comedy night"]);
  assert.deepEqual(layout.layout.filters, [selected]);
  assert.deepEqual(layout.filterOptions, {
    tmdb: true,
    libraries: [{ id: LIBRARY, name: "Films", type: "movie" }],
  });
  harness.tmdbKey = false;
  const withoutKey = await (await fetch(`${harness.base}/api/home/layout`, { headers: { "x-user": ALICE } })).json() as {
    filterOptions: { tmdb: boolean };
  };
  assert.equal(withoutKey.filterOptions.tmdb, false);
});

test("a child gets no filtered rows", async (t) => {
  const harness = await mount(t);
  harness.records[recordKey(LIBRARY, "Comedy")] = { type: "movie", id: "tt1", name: "Comedy" };
  const selected = filter();
  setFilter(harness, selected);

  const home = await (await fetch(`${harness.base}/api/home?rows=${encodeURIComponent(homeFilterRowId(selected.id))}`, {
    headers: { "x-user": CHILD },
  })).json() as { order: Array<{ id: string }>; rows: Record<string, HomeRow> };
  assert.equal(home.order.some((entry) => entry.id === homeFilterRowId(selected.id)), false);
  assert.equal(homeFilterRowId(selected.id) in home.rows, false);

  const layout = await (await fetch(`${harness.base}/api/home/layout`, { headers: { "x-user": CHILD } })).json() as {
    rows: Array<{ id: string; kind?: string }>;
    layout: { filters?: HomeFilterRow[] };
  };
  assert.equal(layout.rows.some((entry) => entry.kind === "filter"), false);
  assert.deepEqual(layout.layout.filters, []);
});
