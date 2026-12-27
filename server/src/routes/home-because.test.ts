import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import express from "express";
import type { BecauseCache, BecauseResult, BecauseSource } from "../because.js";
import type { HomeRow } from "../home.js";
import { ListStore } from "../lists.js";
import { ResourceError } from "../media-resources.js";
import type { Store, UserPrefs, WatchedMarker } from "../store.js";
import type { TmdbConfig } from "../tmdb.js";
import { emptyUserData, newUserPermissions, type UserData, type UserRecord } from "../users.js";
import { watchedItemKey } from "../watch-history.js";
import { registerHomeRoutes, type HomeDeps } from "./home.js";

const ADULT = "usr_adult";
const CHILD = "usr_child";
const config: TmdbConfig = { apiKey: "secret", language: "en-GB" };

const account = (id: string, child = false): UserRecord => ({
  id,
  username: id,
  passwordHash: "unused",
  secret: `secret-${id}`,
  role: "user",
  child,
  createdAt: "2026-01-01T00:00:00.000Z",
  permissions: newUserPermissions(),
  permissionsVersion: 0,
});

interface Harness {
  base: string;
  data: Map<string, UserData>;
  cacheCalls: Array<{ source: BecauseSource; language: string }>;
  configCalls: string[];
  close(): Promise<void>;
}

async function mount(options: {
  watched?: string[];
  cache?: Pick<BecauseCache, "get">;
  config?: (language: string) => TmdbConfig | undefined;
  deadlineMs?: number;
} = {}): Promise<Harness> {
  const users = new Map<string, UserRecord>([
    [ADULT, account(ADULT)],
    [CHILD, account(CHILD, true)],
  ]);
  const data = new Map<string, UserData>([
    [ADULT, emptyUserData()],
    [CHILD, emptyUserData()],
  ]);
  if (options.watched) {
    data.get(ADULT)!.watchedTitles = Object.fromEntries(options.watched.map((id, index) => [
      `movie:${id}`,
      { finishedAt: new Date(Date.parse("2026-01-15T12:00:00.000Z") - index * 60_000).toISOString() },
    ]));
  }
  const currentUser = (req: express.Request) => users.get(String(req.headers["x-user"] ?? ""));
  const prefsOf = (): UserPrefs => ({ uiLanguage: "en-GB" }) as unknown as UserPrefs;
  const dataOf = (req: express.Request): UserData => {
    const user = currentUser(req);
    if (!user) throw new ResourceError(401, "AUTH_REQUIRED");
    return data.get(user.id)!;
  };
  const cacheCalls: Harness["cacheCalls"] = [];
  const configCalls: string[] = [];
  const fallbackCache = {
    get: async (source: BecauseSource, _config: TmdbConfig): Promise<BecauseResult | null> => ({
      sourceName: `Source ${source.id}`,
      items: [],
    }),
  };
  const cache = options.cache ?? fallbackCache;
  const app = express();
  const deps = {
    store: { libraries: () => [], addons: () => [], addonOrders: () => undefined, userData: () => ({}), settings: () => ({}) } as unknown as Store,
    currentUser,
    currentSession: () => undefined,
    needsSetup: () => false,
    isSecure: () => false,
    stopOwnedPlayback: async () => undefined,
    stopUserSessions: async () => undefined,
    requireAccess: () => undefined,
    stopContentAccess: async () => undefined,
    lists: new ListStore(),
    listLocalTitles: () => new Map(),
    remoteLibraries: async () => [],
    matchingItems: async () => [],
    personal: { droppedTitles: () => new Map() },
    remotePersonal: {},
    authorityOf: () => ({ actor: { id: ADULT, secret: "unused" }, assertCurrent: () => undefined }),
    nestedHidden: () => false,
    completedJobs: () => [],
    newEpisodes: () => [],
    describeLibraryPath: async () => undefined,
    libraryKey: (value: string) => value,
    libraryUnits: async () => [],
    locateFileArtwork: async () => undefined,
    locateFolderArtworkPair: async () => ({ poster: undefined, wide: undefined }),
    thumbUrl: async () => undefined,
    scheduleFileArtwork: () => undefined,
    scheduleFolderArtwork: () => undefined,
    wirePath: (value: string) => value,
    prefsOf,
    dataOf,
    markersOf: (value: UserData) => value.watchedSeries as Record<string, WatchedMarker>,
    progressOf: (value: UserData) => value.progress as Record<string, never>,
    metaStore: { qualifiedMeta: () => ({}) },
    seen: {},
    rights: { may: () => false },
    suggestionRows: async () => [],
    now: () => Date.parse("2026-01-15T12:00:00.000Z"),
    becauseDeadlineMs: options.deadlineMs,
    because: {
      cache: {
        get: async (source: BecauseSource, current: TmdbConfig) => {
          cacheCalls.push({ source, language: current.language });
          return (cache as Pick<BecauseCache, "get">).get(source, current);
        },
      } as BecauseCache,
      config: (language: string) => {
        configCalls.push(language);
        return (options.config ?? (() => config))(language);
      },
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
  return {
    base: `http://127.0.0.1:${port}`,
    data,
    cacheCalls,
    configCalls,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const get = async (harness: Harness, path: string, user = ADULT) =>
  fetch(`${harness.base}${path}`, { headers: { "x-user": user } });

test("because rotates over the viewer's three newest sources and titles each answer", async (t) => {
  const ids = ["tt00103", "tt00102", "tt00101"];
  const harness = await mount({ watched: ids });
  t.after(harness.close);
  const titles: string[] = [];
  for (let index = 0; index < 3; index += 1) {
    const body = await (await get(harness, "/api/home?rows=because")).json() as { rows: Record<string, HomeRow> };
    titles.push(body.rows.because!.title!);
  }
  assert.deepEqual(titles, ["Source tt00103", "Source tt00102", "Source tt00101"]);
  assert.deepEqual(harness.cacheCalls.map((call) => call.source.id), ids);
  assert.deepEqual(new Set(harness.cacheCalls.map((call) => call.language)), new Set(["en-GB"]));
});

test("a bare Home request does not build because", async (t) => {
  const harness = await mount({ watched: ["tt00100"] });
  t.after(harness.close);
  const body = await (await get(harness, "/api/home")).json() as { rows: Record<string, unknown> };
  assert.equal("because" in body.rows, false);
  assert.equal(harness.cacheCalls.length, 0);
});

test("a TMDB failure leaves because empty without affecting another row", async (t) => {
  const harness = await mount({
    watched: ["tt00100"],
    cache: { get: async () => null },
  });
  t.after(harness.close);
  const before = Date.now();
  const response = await get(harness, "/api/home?rows=because,completed");
  const body = await response.json() as { rows: Record<string, HomeRow> };
  assert.equal(response.status, 200);
  assert.deepEqual(body.rows.because, { status: "ok", items: [], hasMore: false });
  assert.equal(body.rows.completed?.status, "ok");
  assert.equal(Date.now() - before < 1_000, true);
});

test("a build past the because deadline answers partial, then the next request uses the cache", async (t) => {
  let release: ((value: BecauseResult) => void) | undefined;
  let pending: Promise<BecauseResult> | undefined;
  const result = { sourceName: "Dune", items: [] };
  const harness = await mount({
    watched: ["tt00100"],
    deadlineMs: 20,
    cache: {
      get: () => pending ??= new Promise<BecauseResult>((resolve) => { release = resolve; }),
    },
  });
  t.after(harness.close);
  const first = await (await get(harness, "/api/home?rows=because")).json() as { rows: Record<string, HomeRow> };
  assert.deepEqual(first.rows.because, { status: "ok", items: [], hasMore: false, partial: true });
  release!(result);
  const second = await (await get(harness, "/api/home?rows=because")).json() as { rows: Record<string, HomeRow> };
  assert.equal(second.rows.because?.title, "Dune");
  assert.equal(second.rows.because?.partial, undefined);
});

test("a child gets no because row and no layout entry", async (t) => {
  const harness = await mount({ watched: ["tt00100"] });
  t.after(harness.close);
  const home = await (await get(harness, "/api/home?rows=because", CHILD)).json() as {
    order: Array<{ id: string }>;
    rows: Record<string, unknown>;
  };
  assert.equal("because" in home.rows, false);
  assert.equal(home.order.some((entry) => entry.id === "because"), false);
  const layout = await (await get(harness, "/api/home/layout", CHILD)).json() as { rows: Array<{ id: string }> };
  assert.equal(layout.rows.some((row) => row.id === "because"), false);
});

test("without a TMDB key because is empty and the cache is not asked", async (t) => {
  const harness = await mount({ watched: ["tt00100"], config: () => undefined });
  t.after(harness.close);
  const body = await (await get(harness, "/api/home?rows=because")).json() as { rows: Record<string, HomeRow> };
  assert.deepEqual(body.rows.because, { status: "ok", items: [], hasMore: false });
  assert.equal(harness.cacheCalls.length, 0);
  assert.deepEqual(harness.configCalls, ["en-GB"]);
});

test("an adult's Home layout lists because with its row label", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const layout = await (await get(harness, "/api/home/layout")).json() as {
    rows: Array<{ id: string; kind: string; label: string; shown: boolean }>;
  };
  assert.deepEqual(layout.rows.find((row) => row.id === "because") && {
    kind: layout.rows.find((row) => row.id === "because")!.kind,
    label: layout.rows.find((row) => row.id === "because")!.label,
    shown: layout.rows.find((row) => row.id === "because")!.shown,
  }, { kind: "builtin", label: "home.becauseRow", shown: true });
});

test("an account stored without watchedTitles gets an empty because row, not an error", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  // JSON storage of an account made before watchedTitles existed has no such map.
  delete (harness.data.get(ADULT) as Partial<UserData>).watchedTitles;
  const body = await (await get(harness, "/api/home?rows=because")).json() as { rows: Record<string, HomeRow> };
  assert.deepEqual(body.rows.because, { status: "ok", items: [], hasMore: false });
});

test("a film marked watched only on a Jellyfin or Emby copy is not recommended", async (t) => {
  const harness = await mount({
    watched: ["tt00100"],
    cache: {
      get: async () => ({
        sourceName: "Dune",
        items: [
          { type: "movie", id: "tt00201", name: "Seen on Jellyfin" },
          { type: "movie", id: "tt00202", name: "Unseen" },
        ],
      }),
    },
  });
  t.after(harness.close);
  harness.data.get(ADULT)!.remoteMedia = {
    "jellyfin:lib:item-1": { title: { type: "movie", id: "tt00201" }, watched: true },
    "jellyfin:lib:item-2": { title: { type: "movie", id: "tt00202" }, watched: false },
  };
  const body = await (await get(harness, "/api/home?rows=because")).json() as { rows: Record<string, HomeRow> };
  assert.deepEqual(body.rows.because?.items.map((item) => (item as { id: string }).id), ["tt00202"]);
});

test("a floor or a watched episode keeps a series out of Because you watched", async (t) => {
  const harness = await mount({
    watched: ["tt00100"],
    cache: {
      get: async () => ({
        sourceName: "Dune",
        items: [
          { type: "series", id: "tt00201", name: "Floor" },
          { type: "series", id: "tt00202", name: "Episode" },
        ],
      }),
    },
  });
  t.after(harness.close);
  const data = harness.data.get(ADULT)!;
  data.watchedFloors = { tt00201: { season: 1, episode: 2, at: "2026-01-01T00:00:00.000Z" } };
  data.watched = {
    [watchedItemKey("episode", "tt00202", 1, 1)]: {
      played: 1,
      plays: 1,
      origin: "manual",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  };

  const body = await (await get(harness, "/api/home?rows=because")).json() as { rows: Record<string, HomeRow> };
  assert.deepEqual(body.rows.because?.items, []);
});
