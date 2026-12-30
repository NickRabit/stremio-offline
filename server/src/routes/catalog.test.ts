import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import express from "express";
import { configureClientAddresses, installedClientAddressConfig } from "../client-address.js";
import { messageKeyOf } from "../errors.js";
import { ExternalIdStore } from "../external-ids.js";
import { artworkRequests, ImageProxy, images } from "../images.js";
import type { LibraryMetaRecord, TitleUnit } from "../library-match.js";
import type { LibraryMetaStore } from "../library-meta-store.js";
import type { LibraryRecord } from "../libraries.js";
import { defaultPrefs, type Store, type StoredSourceProfile, type UserPrefs } from "../store.js";
import type { AddonOrders, AddonRecord, AddonRole, CatalogDefinition, MetaItem } from "../types.js";
import type { UserRecord } from "../users.js";
import { metadata, resetImdbTargets } from "../addons.js";
import { mediaResources } from "../media-resources.js";
import { outbound } from "../outbound.js";
import { configureSecureMode } from "../secure.js";
import { setFetchTransport } from "../security.js";
import { CatalogPageCache } from "../catalog-page-cache.js";
import { clearTitleExtrasCache } from "../title-extras.js";
import { clearTmdbCache, tmdbMeta } from "../tmdb.js";
import { clearTrailerCache } from "../trailers.js";
import { RULE_PRESETS, SOURCE_PROFILE_IDS } from "../source-profiles.js";
import { registerCatalogRoutes, type CatalogDeps } from "./catalog.js";

interface Harness {
  base: string;
  prefs: UserPrefs;
  lookups: Array<{ type: string; id: string; language?: string; artwork?: boolean }>;
  signals: AbortSignal[];
  responseCloses(): number;
  close(): Promise<void>;
}

const alice = { id: "usr_00000002", username: "alice", role: "user" } as unknown as UserRecord;
const admin = { id: "usr_00000001", username: "ada", role: "admin" } as unknown as UserRecord;

const addon = (key: string, catalogs: CatalogDefinition[], options: { role?: AddonRole; enabled?: boolean; globalSearch?: boolean; allowedUsers?: string[]; resources?: string[] } = {}): AddonRecord => ({
  key,
  manifestUrl: `https://${key}.example/manifest.json`,
  role: options.role ?? "catalog",
  enabled: options.enabled ?? true,
  globalSearch: options.globalSearch ?? true,
  ...(options.allowedUsers ? { allowedUsers: options.allowedUsers } : {}),
  addedAt: "2024-01-01T00:00:00.000Z",
  manifest: { id: key, name: `Addon ${key}`, version: "1.0.0", ...(options.resources ? { resources: options.resources } : {}), catalogs },
  downloadSettings: { movie: { subfolder: "", layout: "structured" }, series: { subfolder: "", layout: "structured" } },
});

const cinemeta = (): AddonRecord => {
  const record = addon("cinemeta", [], { role: "both", resources: ["meta"] });
  record.manifest = { ...record.manifest, id: "com.linvo.cinemeta", name: "Cinemeta" };
  return record;
};

/** The routes take everything they need from the context, so the app here is a real express
 *  instance over fake collaborators that record what they were asked to do. */
const mount = async (records: AddonRecord[] = [], meta: MetaItem | null = null, options: {
  libraries?: LibraryRecord[];
  viewer?: UserRecord | null;
  addonOrder?: Record<string, string[]>;
  addonOrders?: AddonOrders;
  personalAddonOrders?: Record<string, AddonOrders>;
  bound?: Record<string, LibraryMetaRecord>;
  access?: CatalogDeps["requireAccess"];
  localCopies?: CatalogDeps["localCopies"];
  localCopyFacts?: CatalogDeps["localCopyFacts"];
  units?: TitleUnit[];
  cachedMeta?: CatalogDeps["cachedMeta"];
  libraryTarget?: CatalogDeps["libraryTarget"];
  readSubtitleFile?: CatalogDeps["readSubtitleFile"];
  tmdbApiKey?: string;
  protectedPlayback?: boolean;
  externalIds?: ExternalIdStore;
  imageProxy?: ImageProxy;
  catalogPages?: CatalogPageCache;
  prefs?: Partial<UserPrefs>;
  profiles?: readonly StoredSourceProfile[];
  remoteLibraries?: ReturnType<Store["remoteLibraries"]>;
  mediaConnections?: ReturnType<Store["mediaConnections"]>;
  internet?: "online" | "offline";
  offeredSources?: CatalogDeps["offeredSources"];
} = {}): Promise<Harness> => {
  const viewer = options.viewer === undefined ? admin : options.viewer;
  const prefs: UserPrefs = { ...defaultPrefs(), uiLanguage: "cs" as const, ...options.prefs };
  const lookups: Harness["lookups"] = [];
  const signals: AbortSignal[] = [];
  const store = {
    addons: () => records,
    addonOrders: () => options.addonOrders,
    libraries: () => options.libraries ?? [],
    sourceProfiles: () => options.profiles ?? [],
    remoteLibraries: () => options.remoteLibraries ?? [],
    mediaConnections: () => options.mediaConnections ?? [],
    users: () => (viewer ? [viewer] : []),
    // The caller's own addon priority, which every chooser list is ordered by.
    userData: (id: string) => ({ addonOrder: options.addonOrder?.[id] ?? [], addonOrders: options.personalAddonOrders?.[id] }),
    settings: () => ({ tmdbApiKey: options.tmdbApiKey, ...(options.protectedPlayback ? { protectedPlayback: true } : {}) }),
  } as unknown as Store;
  const deps: CatalogDeps = {
    store, offeredSources: options.offeredSources,
    nestedHidden: () => false,
    needsSetup: () => false,
    currentSession: () => undefined,
    currentUser: () => viewer ?? undefined,
    currentDevice: () => undefined,
    isSecure: () => false,
    stopOwnedPlayback: async () => undefined,
    stopUserSessions: async () => undefined,
    ...(options.catalogPages ? { catalogPages: options.catalogPages } : {}),
    requireAccess: options.access ?? (() => undefined),
    stopContentAccess: async () => undefined,
    tmdbProvider: () => undefined,
    cachedMeta: options.cachedMeta ?? (async (type, id, language, _viewer, opts) => {
      lookups.push({ type, id, language, ...(opts?.artwork ? { artwork: true } : {}) });
      if (opts?.signal) signals.push(opts.signal);
      return meta;
    }),
    prefsOf: () => prefs,
    libraryTarget: options.libraryTarget ?? (async (value) => value),
    ownerOf: () => ({ userId: "usr_00000001", sid: "session-1", expiresAt: Number.MAX_SAFE_INTEGER }),
    trackMedia: () => undefined,
    libraryKey: (value) => value,
    localCopies: options.localCopies ?? (async () => []),
    ownedTitles: () => new Set(),
    localCopyFacts: options.localCopyFacts ?? (async () => new Map()),
    libraryUnits: async () => options.units ?? [],
    ownRecord: (relative, records) => (records[relative]?.id ? records[relative] : undefined),
    metaStore: { qualifiedMeta: () => options.bound ?? ({}) } as unknown as LibraryMetaStore,
    externalIds: options.externalIds ?? { ids: async () => ({}) } as unknown as ExternalIdStore,
    connectivity: { state: options.internet ?? "online" },
    subtitleDelay: () => 0,
    mediaSources: {} as unknown as CatalogDeps["mediaSources"],
    ...(options.imageProxy ? { imageProxy: options.imageProxy } : {}),
    ...(options.readSubtitleFile ? { readSubtitleFile: options.readSubtitleFile } : {}),
  };
  const app = express();
  let responseCloses = 0;
  app.use((_req, res, next) => {
    res.once("close", () => { responseCloses += 1; });
    next();
  });
  app.use(express.json());
  app.use(artworkRequests);
  registerCatalogRoutes(app, deps);
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : 400;
    res.status(status).json({ error: error instanceof Error ? error.message : String(error), messageKey: messageKeyOf(error) });
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    prefs,
    lookups,
    signals,
    responseCloses: () => responseCloses,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
};

const api = (base: string, pathname: string, init?: RequestInit) => fetch(`${base}${pathname}`, init);

const deferred = <T = void>() => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
};

test("GET /api/catalogs lists only enabled addons whose role is not source", async (t) => {
  const harness = await mount([
    addon("catalog-addon", [{ type: "movie", id: "top", name: "Top" }]),
    addon("both-addon", [{ type: "series", id: "shows" }], { role: "both" }),
    addon("off-addon", [{ type: "movie", id: "hidden" }], { enabled: false }),
    addon("source-addon", [{ type: "movie", id: "sources" }], { role: "source" }),
  ]);
  t.after(harness.close);
  const response = await api(harness.base, "/api/catalogs");
  assert.equal(response.status, 200);
  const body = await response.json() as Array<Record<string, unknown>>;
  assert.deepEqual(body, [
    { type: "movie", id: "top", name: "Top", addonKey: "catalog-addon", addonName: "Addon catalog-addon" },
    { type: "series", id: "shows", addonKey: "both-addon", addonName: "Addon both-addon" },
  ]);
});

test("GET /api/catalogs leaves out a catalogue requiring a studio extra", async (t) => {
  const harness = await mount([
    addon("catalog-addon", [
      { type: "movie", id: "top", name: "Top" },
      { type: "movie", id: "studio", name: "Studio", extra: [{ name: "studio", isRequired: true }] },
    ]),
  ]);
  t.after(harness.close);

  const response = await api(harness.base, "/api/catalogs");
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json() as Array<{ id: string }>).map((item) => item.id), ["top"]);
});

test("GET /api/searchable reports globalSearch per addon", async (t) => {
  const searchable = [{ type: "movie", id: "search", extra: [{ name: "search" }] }];
  const harness = await mount([
    addon("searching", searchable),
    addon("quiet", [{ type: "movie", id: "search", extra: [{ name: "search" }] }], { globalSearch: false }),
  ]);
  t.after(harness.close);
  const response = await api(harness.base, "/api/searchable");
  assert.equal(response.status, 200);
  const body = await response.json() as Array<{ addonKey: string; globalSearch: boolean; type: string; id: string; name: string }>;
  assert.deepEqual(body.map(({ addonKey, globalSearch }) => ({ addonKey, globalSearch })), [
    { addonKey: "searching", globalSearch: true },
    { addonKey: "quiet", globalSearch: false },
  ]);
  assert.deepEqual(body.map((item) => [item.type, item.id, item.name]), [["movie", "search", "search"], ["movie", "search", "search"]]);
});

test("GET /api/search tells the browser not to store the answer", async (t) => {
  const records = [addon("alpha", [{ type: "movie", id: "top", extra: [{ name: "search" }] }])];
  const harness = await mount(records);
  t.after(harness.close);

  await withStubbedAddons(() => json({ metas: [{ id: "tt1", type: "movie", name: "Dune" }] }), async () => {
    const response = await api(harness.base, "/api/search?query=dune");
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const body = await response.json() as { items: Array<{ id: string }> };
    assert.deepEqual(body.items.map((item) => item.id), ["tt1"]);
  });
});

test("GET /api/meta/:type/:id falls back to the caller's uiLanguage", async (t) => {
  const harness = await mount([], { id: "tt1", type: "movie", name: "Film" });
  t.after(harness.close);
  const response = await api(harness.base, "/api/meta/movie/tt1");
  assert.equal(response.status, 200);
  assert.deepEqual(harness.lookups, [{ type: "movie", id: "tt1", language: "cs", artwork: true }]);
});

test("GET /api/meta/:type/:id prefers the language named by the query", async (t) => {
  const harness = await mount([], { id: "tt1", type: "movie", name: "Film" });
  t.after(harness.close);
  const response = await api(harness.base, "/api/meta/movie/tt1?language=de");
  assert.equal(response.status, 200);
  assert.deepEqual(harness.lookups, [{ type: "movie", id: "tt1", language: "de", artwork: true }]);
});

test("GET /api/meta/:type/:id reads the artwork metadata", async (t) => {
  const harness = await mount([], { id: "tt1", type: "movie", name: "Film" });
  t.after(harness.close);
  const response = await api(harness.base, "/api/meta/movie/tt1");
  assert.equal(response.status, 200);
  assert.deepEqual(harness.lookups, [{ type: "movie", id: "tt1", language: "cs", artwork: true }], "the detail route asks for the wider artwork");
});

test("GET /api/meta/:type/:id answers 503 err.offline when offline metadata is missing", async (t) => {
  const harness = await mount([], null, { internet: "offline" });
  t.after(harness.close);
  const response = await api(harness.base, "/api/meta/movie/tt1");
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    error: "The server has no internet connection right now.",
    messageKey: "err.offline",
  });
});

test("GET /api/meta/:type/:id still answers 404 err.metaNotFound when online", async (t) => {
  const harness = await mount([], null, { internet: "online" });
  t.after(harness.close);
  const response = await api(harness.base, "/api/meta/movie/tt1");
  assert.equal(response.status, 404);
  assert.equal((await response.json() as { messageKey?: string }).messageKey, "err.metaNotFound");
});

test("an explicit gallery request keeps metadata usable without a TMDB key", async (t) => {
  const harness = await mount([], { id: "tt1", type: "movie", name: "Film", background: "https://images.example/background.jpg" });
  t.after(harness.close);
  const response = await api(harness.base, "/api/meta/movie/tt1?gallery=1");
  assert.equal(response.status, 200);
  const meta = await response.json() as MetaItem;
  assert.equal(meta.name, "Film");
  assert.deepEqual(meta.images, []);
  assert.deepEqual(harness.lookups, [{ type: "movie", id: "tt1", language: "cs", artwork: true }]);
});

test("GET extras composes TMDB data for the viewer and proxies every image in secure mode", async (t) => {
  clearTitleExtrasCache();
  clearTmdbCache();
  const directory = await mkdtemp(path.join(os.tmpdir(), "catalog-extras-images-"));
  const imageProxy = new ImageProxy(directory);
  await imageProxy.load();
  configureSecureMode(() => true);
  t.after(async () => {
    clearTitleExtrasCache();
    clearTmdbCache();
    configureSecureMode(() => true);
    await rm(directory, { recursive: true, force: true });
  });
  const copyLookups: Array<{ type: string; id: string; viewer: string }> = [];
  const harness = await mount([], {
    id: "tt0111161",
    type: "movie",
    name: "Vykoupení z věznice Shawshank",
    imdbRating: "9.3",
    videos: [],
  }, {
    viewer: alice,
    tmdbApiKey: "test-key",
    imageProxy,
    localCopies: async (type, id, viewer) => {
      copyLookups.push({ type, id, viewer: viewer.id });
      return id === "tt0000012" ? [{ key: "copy", libraryId: "lib", libraryName: "Films", path: "/copy", size: 1, modified: "2026-01-01T00:00:00.000Z" }] : [];
    },
  });
  t.after(harness.close);

  await withStubbedAddons((raw) => {
    const url = new URL(raw);
    if (url.pathname === "/3/find/tt0111161") {
      return json({ movie_results: [{ id: 278 }], tv_results: [] });
    }
    if (url.pathname === "/3/movie/278") {
      assert.equal(url.searchParams.get("append_to_response"), "credits,recommendations,release_dates,videos");
      assert.equal(url.searchParams.get("include_video_language"), "cs,en,null");
      return json({
        original_title: "The Shawshank Redemption",
        original_language: "en",
        vote_average: 8.71,
        vote_count: 27_000,
        credits: {
          cast: [{ name: "Tim Robbins", character: "Andy Dufresne", profile_path: "/tim.jpg", order: 0 }],
          crew: [{ name: "Frank Darabont", job: "Director", profile_path: "/frank.jpg" }],
        },
        recommendations: {
          results: [{ id: 12, title: "The Green Mile", release_date: "1999-12-10", poster_path: "/green.jpg" }],
        },
        release_dates: { results: [{ iso_3166_1: "CZ", release_dates: [{ certification: "15", type: 3 }] }] },
        videos: { results: [{
          key: "abcDEF12345",
          name: "Official Trailer",
          type: "Trailer",
          site: "YouTube",
          official: true,
          iso_639_1: "en",
        }] },
      });
    }
    if (url.pathname === "/3/movie/12/external_ids") return json({ imdb_id: "tt0000012" });
    throw new Error(`Unexpected URL ${raw}`);
  }, async () => {
    const response = await api(harness.base, "/api/meta/movie/tt0111161/extras?language=cs");
    assert.equal(response.status, 200);
    const body = await response.json() as {
      people: Array<{ name: string; role: string; character?: string; photo?: string }>;
      related: Array<{ id: string; inLibrary?: boolean; poster?: string }>;
      ratings: { imdb?: string; tmdb?: number; tmdbVotes?: number };
      videos: Array<{ key: string; name: string; kind: string; thumbnail: string; language?: string }>;
      ageRating?: string;
      ageRatingRegion?: string;
      originalTitle?: string;
      originalLanguage?: string;
      source: string;
    };
    assert.deepEqual(body.people.map(({ name, role, character }) => ({ name, role, character })), [
      { name: "Tim Robbins", role: "cast", character: "Andy Dufresne" },
      { name: "Frank Darabont", role: "director", character: undefined },
    ]);
    assert.deepEqual(body.related, [{
      type: "movie",
      id: "tt0000012",
      name: "The Green Mile",
      year: "1999",
      poster: body.related[0]?.poster,
      inLibrary: true,
    }]);
    assert.equal(body.ageRating, "15");
    assert.equal(body.ageRatingRegion, "CZ");
    assert.equal(body.originalTitle, "The Shawshank Redemption");
    assert.equal(body.originalLanguage, "en");
    assert.deepEqual(body.ratings, { imdb: "9.3", tmdb: 8.7, tmdbVotes: 27_000 });
    assert.deepEqual(body.videos, [{
      key: "abcDEF12345",
      name: "Official Trailer",
      kind: "trailer",
      thumbnail: body.videos[0]?.thumbnail,
      language: "en",
    }]);
    assert.equal(body.source, "tmdb");
    assert.match(body.people[0]?.photo ?? "", /^\/api\/image\//);
    assert.match(body.related[0]?.poster ?? "", /^\/api\/image\//);
    assert.doesNotMatch(body.people[0]?.photo ?? "", /^https?:\/\//);
    assert.doesNotMatch(body.related[0]?.poster ?? "", /^https?:\/\//);
    assert.match(body.videos[0]?.thumbnail ?? "", /^\/api\/image\//);
    assert.doesNotMatch(JSON.stringify(body), /https?:\/\//);
  });

  assert.deepEqual(harness.lookups, [{ type: "movie", id: "tt0111161", language: "cs", artwork: true }]);
  assert.deepEqual(copyLookups, [{ type: "movie", id: "tt0000012", viewer: alice.id }]);
});

test("GET series season ratings answers TMDB rows, rejects a malformed season and stays empty without a key", async (t) => {
  clearTitleExtrasCache();
  clearTmdbCache();
  t.after(() => {
    clearTitleExtrasCache();
    clearTmdbCache();
  });
  const harness = await mount([], {
    id: "tt1254207",
    type: "series",
    name: "Breaking Bad",
  }, {
    viewer: alice,
    tmdbApiKey: "test-key",
  });
  t.after(harness.close);

  await withStubbedAddons((raw) => {
    const url = new URL(raw);
    if (url.pathname === "/3/find/tt1254207") return json({ tv_results: [{ id: 1396 }] });
    if (url.pathname === "/3/tv/1396/season/1") {
      return json({ episodes: [
        { id: 11, episode_number: 1, air_date: "2026-01-01", vote_average: 8.46, vote_count: 12, name: "Pilot", overview: "Česky." },
        { id: 12, episode_number: 2, air_date: "2026-01-08", vote_average: 9.1, vote_count: 4, name: "Epizoda 2", overview: "" },
      ] });
    }
    throw new Error(`Unexpected URL ${raw}`);
  }, async () => {
    const response = await api(harness.base, "/api/meta/series/tt1254207/seasons/1/ratings?language=cs");
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      episodes: [{ episode: 1, airDate: "2026-01-01", tmdbEpisodeId: 11, rating: 8.5, votes: 12 }],
      seasonAirDates: [
        { episode: 1, airDate: "2026-01-01" },
        { episode: 2, airDate: "2026-01-08" },
      ],
      episodeNumbers: [1, 2],
      texts: [{ episode: 1, airDate: "2026-01-01", tmdbEpisodeId: 11, title: "Pilot", overview: "Česky." }],
    });
  });

  const invalid = await api(harness.base, "/api/meta/series/tt1254207/seasons/abc/ratings");
  assert.equal(invalid.status, 400);
  assert.deepEqual(await invalid.json(), {
    error: "The request was not understood.",
    messageKey: "err.invalidRequest",
  });

  const withoutKey = await mount([], { id: "tt1254207", type: "series", name: "Breaking Bad" }, { viewer: alice });
  t.after(withoutKey.close);
  const empty = await api(withoutKey.base, "/api/meta/series/tt1254207/seasons/1/ratings");
  assert.equal(empty.status, 200);
  assert.deepEqual(await empty.json(), { episodes: [], seasonAirDates: [], episodeNumbers: [], texts: [] });
});

const library = (id: string, visibleTo?: string[]): LibraryRecord => ({
  id, name: id, type: "mixed", root: `/media/${id}`, enabled: true, order: 0, addedAt: "", writeArtwork: false,
  ...(visibleTo ? { visibleTo } : {}),
});

test("a path in a library the caller may not see reads exactly like one with no binding", async (t) => {
  const bound = { "lib_00000001/Films/Heat": { type: "movie", id: "tt1", name: "Heat" } };
  const harness = await mount([], null, { libraries: [library("lib_00000001"), library("lib_00000002", [alice.id])], viewer: alice, bound });
  t.after(harness.close);

  const refused = await api(harness.base, `/api/library/links?path=${encodeURIComponent("lib_00000001/Films/Heat")}`);
  assert.equal(refused.status, 200);
  assert.deepEqual(await refused.json(), { links: [] }, "an invisible path is answered like an unbound one");

  const trailer = await api(harness.base, `/api/library/trailer?path=${encodeURIComponent("lib_00000001/Films/Heat")}`);
  assert.equal(trailer.status, 200);
  assert.deepEqual(await trailer.json(), { trailer: null });
});

test("a granted path still answers with its links", async (t) => {
  const bound = { "lib_00000002/Films/Heat": { type: "movie", id: "tt1", name: "Heat" } };
  const harness = await mount([], null, { libraries: [library("lib_00000002", [alice.id])], viewer: alice, bound });
  t.after(harness.close);

  const response = await api(harness.base, `/api/library/links?path=${encodeURIComponent("lib_00000002/Films/Heat")}`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { links: [{ site: "imdb", url: "https://www.imdb.com/title/tt1/" }] });
});

test("an administrator still reads a binding in a library nobody was granted", async (t) => {
  const bound = { "lib_00000001/Films/Heat": { type: "movie", id: "tt1", name: "Heat" } };
  const harness = await mount([], null, { libraries: [library("lib_00000001")], viewer: admin, bound });
  t.after(harness.close);

  const response = await api(harness.base, `/api/library/links?path=${encodeURIComponent("lib_00000001/Films/Heat")}`);
  assert.deepEqual(await response.json(), { links: [{ site: "imdb", url: "https://www.imdb.com/title/tt1/" }] });
});

test("the two link routes share a query and one disconnecting client leaves the other alive", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "catalog-links-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const entered = deferred();
  const answer = deferred<Response>();
  let queries = 0;
  let transport: AbortSignal | undefined;
  const externalIds = new ExternalIdStore(dir, async (_url, init) => {
    queries += 1;
    transport = init?.signal ?? undefined;
    entered.resolve();
    return answer.promise;
  });
  await externalIds.load();
  const original = externalIds.ids.bind(externalIds);
  const joined = deferred();
  let joins = 0;
  externalIds.ids = async (id, signal) => {
    const pending = original(id, signal);
    if (++joins === 2) joined.resolve();
    return pending;
  };

  const bound = { "lib_00000001/Films/Heat": { type: "movie", id: "tt1", name: "Heat" } };
  const harness = await mount([], null, {
    libraries: [library("lib_00000001")],
    bound,
    externalIds,
  });
  t.after(harness.close);
  const leaving = new AbortController();
  const first = api(harness.base, "/api/links/movie/tt1", { signal: leaving.signal })
    .catch((error: unknown) => error);
  await entered.promise;
  const second = api(harness.base, `/api/library/links?path=${encodeURIComponent("lib_00000001/Films/Heat")}`);
  await joined.promise;

  leaving.abort();
  const disconnected = await first;
  assert.ok(disconnected instanceof Error);
  assert.equal(disconnected.name, "AbortError");
  assert.equal(transport?.aborted, false, "the surviving route keeps the query alive");

  answer.resolve(new Response(JSON.stringify({ results: { bindings: [{ tmdbMovie: { value: "1" } }] } })));
  const surviving = await second;
  assert.equal(surviving.status, 200);
  assert.deepEqual(await surviving.json(), {
    links: [
      { site: "tmdb", url: "https://www.themoviedb.org/movie/1?language=cs-CZ" },
      { site: "imdb", url: "https://www.imdb.com/title/tt1/" },
    ],
  });
  assert.equal(queries, 1);
});

test("the two link routes cancel an abandoned body and a retry starts a fresh query", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "catalog-links-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    cancel() {
      cancelled = true;
    },
  });
  const entered = deferred();
  let queries = 0;
  let transport: AbortSignal | undefined;
  const externalIds = new ExternalIdStore(dir, async (_url, init) => {
    queries += 1;
    transport = init?.signal ?? undefined;
    entered.resolve();
    return queries === 1
      ? new Response(body)
      : new Response(JSON.stringify({ results: { bindings: [] } }));
  });
  await externalIds.load();
  const original = externalIds.ids.bind(externalIds);
  const joined = deferred();
  let joins = 0;
  externalIds.ids = async (id, signal) => {
    const pending = original(id, signal);
    if (++joins === 2) joined.resolve();
    return pending;
  };

  const bound = { "lib_00000001/Films/Heat": { type: "movie", id: "tt1", name: "Heat" } };
  const harness = await mount([], null, {
    libraries: [library("lib_00000001")],
    bound,
    externalIds,
  });
  t.after(harness.close);
  const closes = harness.responseCloses();
  const first = new AbortController();
  const second = new AbortController();
  const direct = api(harness.base, "/api/links/movie/tt1", { signal: first.signal })
    .catch((error: unknown) => error);
  await entered.promise;
  const viaLibrary = api(
    harness.base,
    `/api/library/links?path=${encodeURIComponent("lib_00000001/Films/Heat")}`,
    { signal: second.signal },
  ).catch((error: unknown) => error);
  await joined.promise;
  await until(() => body.locked, "the shared body starts reading");

  first.abort();
  second.abort();
  const outcomes = await Promise.all([direct, viaLibrary]);
  for (const outcome of outcomes) {
    assert.ok(outcome instanceof Error);
    assert.equal(outcome.name, "AbortError");
  }
  await until(() => harness.responseCloses() >= closes + 2, "both routes see their clients leave");
  assert.equal(transport?.aborted, true);
  await until(() => cancelled, "the abandoned body is cancelled");
  assert.equal(externalIds.cachedIds("tt1"), undefined);
  await assert.rejects(readFile(path.join(dir, "external-ids.json"), "utf8"));

  const retry = await api(harness.base, "/api/links/movie/tt1");
  assert.equal(retry.status, 200);
  assert.deepEqual(await retry.json(), { links: [{ site: "imdb", url: "https://www.imdb.com/title/tt1/" }] });
  assert.equal(queries, 2, "the retry does not join the abandoned flight");
  assert.deepEqual(externalIds.cachedIds("tt1"), {});
});

test("an addon's own id finds the site links through the IMDb id its meta carries", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "catalog-links-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const asked: string[] = [];
  const externalIds = new ExternalIdStore(dir, async (url) => {
    asked.push(decodeURIComponent(String(url)));
    return new Response(JSON.stringify({ results: { bindings: [{ csfd: { value: "72489" }, tmdbTv: { value: "456" } }] } }));
  });
  await externalIds.load();
  const harness = await mount([], null, {
    externalIds,
    cachedMeta: async (_type, id) => id === "mpa:sosac-series:141"
      ? { id, type: "series", name: "Simpsonovi", imdb_id: "tt0096697" } as MetaItem
      : null,
  });
  t.after(harness.close);

  const answer = await api(harness.base, "/api/links/series/mpa%3Asosac-series%3A141?language=cs");
  assert.equal(answer.status, 200);
  assert.deepEqual(await answer.json(), {
    links: [
      { site: "csfd", url: "https://www.csfd.cz/film/72489/" },
      { site: "tmdb", url: "https://www.themoviedb.org/tv/456?language=cs-CZ" },
      { site: "imdb", url: "https://www.imdb.com/title/tt0096697/" },
    ],
  });
  assert.ok(asked.some((url) => url.includes('"tt0096697"')), "Wikidata is asked about the meta's IMDb id");

  // A meta without an IMDb id leaves the links to what the id itself names.
  const unknown = await api(harness.base, "/api/links/series/mpa%3Asosac-series%3A999?language=cs");
  assert.deepEqual(await unknown.json(), { links: [] });
});

/** What a play that started from the library needs: the title its file is bound to, so the
 *  addons can be asked about it. Anything the caller may not see is answered like an unbound
 *  file, which is what the player reads as "no sources". */
test("GET /api/library/title answers the title of a bound file for an ordinary account", async (t) => {
  const bound = { "lib_00000001/Films/Heat": { type: "movie", id: "tt1", name: "Heat" } };
  const harness = await mount([], null, { libraries: [library("lib_00000001", [alice.id])], viewer: alice, bound });
  t.after(harness.close);

  const response = await api(harness.base, `/api/library/title?path=${encodeURIComponent("lib_00000001/Films/Heat")}`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(await response.json(), { type: "movie", id: "tt1", name: "Heat" });
});

test("GET /api/library/title names the episode id of a bound series file", async (t) => {
  const bound = { "lib_00000001/Shows/Show": { type: "series", id: "tt5", name: "Show" } };
  const harness = await mount([], null, { libraries: [library("lib_00000001", [alice.id])], viewer: alice, bound });
  t.after(harness.close);

  const response = await api(harness.base, `/api/library/title?path=${encodeURIComponent("lib_00000001/Shows/Show/S01/Show.S01E02.mkv")}`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { type: "series", id: "tt5", name: "Show", videoId: "tt5:1:2" });
});

test("GET /api/library/title answers an empty object for a file with no binding", async (t) => {
  const harness = await mount([], null, { libraries: [library("lib_00000001", [alice.id])], viewer: alice });
  t.after(harness.close);

  const response = await api(harness.base, `/api/library/title?path=${encodeURIComponent("lib_00000001/Films/Loose.mkv")}`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {});
});

test("GET /api/library/title answers an empty object for a library the caller may not see", async (t) => {
  const bound = { "lib_00000001/Films/Heat": { type: "movie", id: "tt1", name: "Heat" } };
  const harness = await mount([], null, {
    libraries: [library("lib_00000001"), library("lib_00000002", [alice.id])],
    viewer: alice,
    bound,
  });
  t.after(harness.close);

  const response = await api(harness.base, `/api/library/title?path=${encodeURIComponent("lib_00000001/Films/Heat")}`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {});
});

test("GET /api/library/title answers an empty object for an invalid path", async (t) => {
  const harness = await mount([], null, { libraries: [library("lib_00000001", [alice.id])], viewer: alice });
  t.after(harness.close);

  for (const path of ["", "lib_99999999/Films/Heat", "lib_00000001/../etc/passwd"]) {
    const response = await api(harness.base, `/api/library/title?path=${encodeURIComponent(path)}`);
    assert.equal(response.status, 200, path);
    assert.deepEqual(await response.json(), {}, path);
  }
});

const searchable = [{ type: "movie", id: "top", name: "Top", extra: [{ name: "search" }] }];
const grantedToAlice = (key: string, catalogs = searchable, options: Parameters<typeof addon>[2] = {}) =>
  addon(key, catalogs, { allowedUsers: [alice.id], ...options });

test("GET /api/catalogs and /api/searchable omit an addon the caller may not use", async (t) => {
  const records = [grantedToAlice("open"), addon("shut", searchable)];

  const administrator = await mount(records, null, { viewer: admin });
  t.after(administrator.close);
  const adminCatalogs = await (await api(administrator.base, "/api/catalogs")).json() as Array<{ addonKey: string }>;
  assert.deepEqual(adminCatalogs.map((item) => item.addonKey), ["open", "shut"], "an administrator sees every catalogue");

  const user = await mount(records, null, { viewer: alice });
  t.after(user.close);
  const userCatalogs = await (await api(user.base, "/api/catalogs")).json() as Array<{ addonKey: string }>;
  assert.deepEqual(userCatalogs.map((item) => item.addonKey), ["open"], "a disallowed addon's catalogue is gone");
  const userSearchable = await (await api(user.base, "/api/searchable")).json() as Array<{ addonKey: string }>;
  assert.deepEqual(userSearchable.map((item) => item.addonKey), ["open"], "and so is its search entry");
});

test("GET /api/catalog answers an addon the caller may not use as an unknown one", async (t) => {
  const harness = await mount([addon("shut", searchable)], null, { viewer: alice });
  t.after(harness.close);

  const refused = await api(harness.base, "/api/catalog?addon=shut&type=movie&id=top");
  const unknown = await api(harness.base, "/api/catalog?addon=nobody&type=movie&id=top");

  assert.equal(refused.status, unknown.status);
  assert.deepEqual(await refused.json(), await unknown.json(), "a refusal reads exactly like an unknown addon");
  assert.equal(refused.status, 400);
});

test("GET /api/catalog answers a switched-off addon as an unknown one", async (t) => {
  const harness = await mount([addon("off-addon", [{ type: "movie", id: "hidden" }], { enabled: false })]);
  t.after(harness.close);

  // The listing drops it, so nobody is offered it -- but an id somebody already has is a
  // direct request that never passes the listing, and switching an addon off has to mean
  // switching it off.
  const refused = await api(harness.base, "/api/catalog?addon=off-addon&type=movie&id=hidden");
  const unknown = await api(harness.base, "/api/catalog?addon=nobody&type=movie&id=hidden");
  assert.equal(refused.status, unknown.status);
  assert.deepEqual(await refused.json(), await unknown.json());
  assert.equal(refused.status, 400);
});

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

/** Serves the addon requests from a stub instead of the network. The test's own calls to the
 *  loopback server keep using the global fetch, because only `safeFetch` goes through the seam. */
async function withStubbedAddons(
  handler: (url: string, init: RequestInit) => Response | Promise<Response>,
  run: () => Promise<void>,
) {
  const originalFlag = process.env.ALLOW_PRIVATE_ADDONS;
  process.env.ALLOW_PRIVATE_ADDONS = "1";
  setFetchTransport(async (url, init) => handler(url.href, init));
  try { await run(); }
  finally {
    setFetchTransport();
    if (originalFlag === undefined) delete process.env.ALLOW_PRIVATE_ADDONS;
    else process.env.ALLOW_PRIVATE_ADDONS = originalFlag;
  }
}

const prompt = async <T>(promise: Promise<T>, label: string): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} did not happen promptly`)), 1_000);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

// Bounded by the same budget as `prompt`, not by a count of event-loop turns: a request crossing
// the loopback socket takes as many turns as a loaded machine needs.
const until = async (condition: () => boolean, label: string): Promise<void> => {
  const deadline = performance.now() + 1_000;
  while (!condition()) {
    if (performance.now() >= deadline) throw new Error(`${label} was not reached`);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
};

const heldAddon = () => {
  let signal: AbortSignal | undefined;
  let started!: () => void;
  let cancelled!: () => void;
  const readStarted = new Promise<void>((resolve) => { started = resolve; });
  const bodyCancelled = new Promise<void>((resolve) => { cancelled = resolve; });
  const handler = async (_url: string, init: RequestInit): Promise<Response> => {
    signal = init.signal as AbortSignal;
    return new Response(new ReadableStream<Uint8Array>({
      pull() {
        started();
        return new Promise<void>(() => undefined);
      },
      cancel() {
        cancelled();
      },
    }), { headers: { "content-type": "application/json" } });
  };
  return { handler, readStarted, bodyCancelled, signal: () => signal };
};

const heldJson = () => {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let started!: () => void;
  let cancelled!: () => void;
  let activate!: () => void;
  const activated = new Promise<void>((resolve) => { activate = resolve; });
  const readStarted = new Promise<void>((resolve) => { started = resolve; });
  const bodyCancelled = new Promise<void>((resolve) => { cancelled = resolve; });
  let wasCancelled = false;
  const response = new Response(new ReadableStream<Uint8Array>({
    start(value) { controller = value; },
    async pull() {
      await activated;
      started();
      return new Promise<void>(() => undefined);
    },
    cancel() {
      wasCancelled = true;
      cancelled();
    },
  }), { headers: { "content-type": "application/json" } });
  return {
    response,
    readStarted,
    bodyCancelled,
    cancelled: () => wasCancelled,
    activate,
    release(body: unknown) {
      controller.enqueue(new TextEncoder().encode(JSON.stringify(body)));
      controller.close();
    },
  };
};

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

const heldImage = (body: Buffer = PNG) => {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let started!: () => void;
  let cancelled!: () => void;
  const readStarted = new Promise<void>((resolve) => { started = resolve; });
  const bodyCancelled = new Promise<void>((resolve) => { cancelled = resolve; });
  let released = false;
  const stream = new ReadableStream<Uint8Array>({
    start(value) { controller = value; },
    pull() { return new Promise<void>(() => undefined); },
    cancel() { cancelled(); },
  });
  const getReader = stream.getReader.bind(stream);
  stream.getReader = ((...args: Parameters<typeof getReader>) => {
    started();
    return getReader(...args);
  }) as typeof stream.getReader;
  const response = new Response(stream, { headers: { "content-type": "image/png" } });
  return {
    response,
    readStarted,
    bodyCancelled,
    release() {
      if (released) return;
      released = true;
      controller.enqueue(body);
      controller.close();
    },
  };
};

const routeImages = async (
  t: { after(fn: () => unknown): unknown },
  responder: (url: string, init: RequestInit) => Promise<Response>,
) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stremio-catalog-images-"));
  const proxy = new ImageProxy(directory, 1024 * 1024, 0, responder);
  await proxy.load();
  t.after(async () => {
    await proxy.flush();
    await rm(directory, { recursive: true, force: true });
  });
  return { proxy, directory };
};

const cachedMetadataLookup = (
  records: AddonRecord[],
  provider?: (type: string, id: string, signal?: AbortSignal) => Promise<MetaItem | null>,
) => {
  let cached: MetaItem | null | undefined;
  const lookup: CatalogDeps["cachedMeta"] = async (type, id, language, viewer, opts) => {
    if (opts?.signal?.aborted) return null;
    if (cached) return cached;
    const value = await metadata(
      viewer ? records.filter((record) => record.enabled && record.role !== "source") : records,
      type,
      id,
      language,
      provider,
      true,
      true,
      opts?.signal,
    ).catch(() => null);
    if (opts?.signal?.aborted) return null;
    if (value) cached = value;
    return value;
  };
  return { lookup, cached: () => cached };
};

const offlineRelatedAddon = (key = "related", enabled = true): AddonRecord => {
  const record = addon(key, [{ type: "movie", id: "top" }], {
    role: "both",
    enabled,
    resources: ["catalog"],
  });
  record.manifest.resources = ["catalog", { name: "meta", types: ["movie", "series"], idPrefixes: ["mpa:"] }];
  return record;
};

test("GET extras serves an opaque title's addon related list without asking TMDB", async (t) => {
  clearTitleExtrasCache();
  t.after(clearTitleExtrasCache);
  const record = offlineRelatedAddon();
  const cached = cachedMetadataLookup([record]);
  const harness = await mount([record], null, { cachedMeta: cached.lookup });
  t.after(harness.close);
  const requested: string[] = [];

  await withStubbedAddons((raw) => {
    requested.push(raw);
    const url = new URL(raw);
    if (url.hostname === "related.example" && url.pathname.startsWith("/meta/movie/")) {
      return json({ meta: {
        id: "mpa:test:1",
        type: "movie",
        name: "Opaque title",
        description: "Description without an IMDb id",
        stremioOffline: {
          v: 1,
          related: [
            { type: "movie", id: "mpa:test:2", key: "second", name: "Second", posterShape: "landscape" },
            { type: "movie", id: "mpa:test:3", key: "third", name: "Third", posterShape: "landscape" },
            { type: "movie", id: "mpa:test:4", key: "fourth", name: "Fourth", posterShape: "landscape" },
          ],
        },
      } });
    }
    throw new Error(`Unexpected request ${raw}`);
  }, async () => {
    const response = await api(harness.base, "/api/meta/movie/mpa:test:1/extras?language=en");
    assert.equal(response.status, 200);
    const body = await response.json() as {
      related: Array<{ type: string; id: string; name: string }>;
      relatedShape?: string;
      source: string;
    };
    assert.deepEqual(body.related, [
      { type: "movie", id: "mpa:test:2", name: "Second" },
      { type: "movie", id: "mpa:test:3", name: "Third" },
      { type: "movie", id: "mpa:test:4", name: "Fourth" },
    ]);
    assert.equal(body.relatedShape, "landscape");
    assert.equal(body.source, "addon");
  });

  assert.equal(requested.length, 1);
  assert.equal(requested.some((url) => url.includes("themoviedb")), false);
});

test("GET extras proxies addon related posters in secure mode without exposing their host", async (t) => {
  clearTitleExtrasCache();
  const record = offlineRelatedAddon();
  const cached = cachedMetadataLookup([record]);
  const { proxy } = await routeImages(t, async () => {
    throw new Error("Only the image URL should be generated");
  });
  configureSecureMode(() => true);
  const harness = await mount([record], null, { cachedMeta: cached.lookup, imageProxy: proxy });
  t.after(async () => {
    clearTitleExtrasCache();
    configureSecureMode(() => true);
    await harness.close();
  });
  const poster = "https://example.test/addon-poster.jpg";

  await withStubbedAddons((raw) => {
    const url = new URL(raw);
    if (url.hostname === "related.example" && url.pathname.startsWith("/meta/movie/")) {
      return json({ meta: {
        id: "mpa:test:1",
        type: "movie",
        name: "Opaque title",
        description: "Description",
        stremioOffline: {
          v: 1,
          related: [{ type: "movie", id: "mpa:test:2", name: "Second", poster, posterShape: "landscape" }],
        },
      } });
    }
    throw new Error(`Unexpected request ${raw}`);
  }, async () => {
    const response = await api(harness.base, "/api/meta/movie/mpa:test:1/extras?language=en");
    assert.equal(response.status, 200);
    const raw = await response.text();
    const body = JSON.parse(raw) as { related: Array<{ poster?: string }>; relatedShape?: string };
    assert.match(body.related[0]?.poster ?? "", /^\/api\/image\//);
    assert.equal(body.relatedShape, "landscape");
    assert.equal(raw.includes("example.test"), false);
  });
});

test("GET extras keeps a row's more target only when its addon declares a pinned catalogue and extras", async (t) => {
  const record = offlineRelatedAddon();
  record.manifest.catalogs = [
    {
      type: "movie",
      id: "pinned",
      extra: [{ name: "studio", isRequired: true }, { name: "year" }],
    },
    {
      type: "movie",
      id: "ordinary",
      extra: [{ name: "studio" }],
    },
  ];
  const item = { type: "movie", id: "mpa:test:2", name: "Second" };
  const meta: MetaItem = {
    id: "mpa:test:1",
    type: "movie",
    name: "Source",
    offlineRelated: {
      addon: record.key,
      extension: {
        v: 2,
        rows: [
          {
            kind: "studio",
            name: "Valid",
            items: [item],
            more: { type: "movie", catalog: "pinned", extra: { studio: "example-studio" } },
          },
          {
            kind: "studio",
            name: "Unpinned",
            items: [item],
            more: { type: "movie", catalog: "ordinary", extra: { studio: "example-studio" } },
          },
          {
            kind: "studio",
            name: "Undeclared",
            items: [item],
            more: { type: "movie", catalog: "pinned", extra: { other: "x" } },
          },
        ],
      },
    },
  };
  const harness = await mount([record], null, { cachedMeta: async () => meta });
  t.after(harness.close);

  const response = await api(harness.base, "/api/meta/movie/mpa:test:1/extras?language=en");
  assert.equal(response.status, 200);
  const body = await response.json() as { rows: Array<{ name: string; more?: unknown }> };
  assert.deepEqual(body.rows.map((row) => [row.name, "more" in row]), [
    ["Valid", true],
    ["Unpinned", false],
    ["Undeclared", false],
  ]);
  assert.deepEqual(body.rows[0]?.more, {
    addon: record.key,
    type: "movie",
    catalog: "pinned",
    extra: { studio: "example-studio" },
  });
});

test("GET extras drops related titles when their supplying addon is disabled after caching the metadata", async (t) => {
  clearTitleExtrasCache();
  const record = offlineRelatedAddon();
  const cached = cachedMetadataLookup([record]);
  const harness = await mount([record], null, { cachedMeta: cached.lookup });
  t.after(async () => {
    clearTitleExtrasCache();
    await harness.close();
  });

  await withStubbedAddons((raw) => {
    const url = new URL(raw);
    if (url.hostname === "related.example" && url.pathname.startsWith("/meta/movie/")) {
      return json({ meta: {
        id: "mpa:test:1",
        type: "movie",
        name: "Opaque title",
        description: "Description",
        stremioOffline: {
          v: 1,
          related: [{ type: "movie", id: "mpa:test:2", name: "Second" }],
        },
      } });
    }
    throw new Error(`Unexpected request ${raw}`);
  }, async () => {
    const enabled = await api(harness.base, "/api/meta/movie/mpa:test:1/extras?language=en");
    assert.equal(enabled.status, 200);
    assert.deepEqual((await enabled.json() as { related: unknown[] }).related, [
      { type: "movie", id: "mpa:test:2", name: "Second" },
    ]);

    record.enabled = false;
    const disabled = await api(harness.base, "/api/meta/movie/mpa:test:1/extras?language=en");
    assert.equal(disabled.status, 200);
    assert.deepEqual((await disabled.json() as { related: unknown[] }).related, []);
    assert.ok(cached.cached(), "the route still received the previously cached metadata");
  });
});

test("metadata and catalogue answers never expose offline related fields in either secure mode", async (t) => {
  clearTitleExtrasCache();
  clearTmdbCache();
  const record = offlineRelatedAddon();
  const cached = cachedMetadataLookup([record]);
  const harness = await mount([record], null, { cachedMeta: cached.lookup });
  t.after(async () => {
    clearTitleExtrasCache();
    clearTmdbCache();
    configureSecureMode(() => true);
    await harness.close();
  });
  const extension = { v: 1, related: [{ type: "movie", id: "mpa:test:2", name: "Second" }] };

  await withStubbedAddons((raw) => {
    const url = new URL(raw);
    if (url.hostname === "related.example" && url.pathname.startsWith("/meta/movie/")) {
      return json({ meta: {
        id: "mpa:test:1",
        type: "movie",
        name: "Opaque title",
        description: "Description",
        stremioOffline: extension,
      } });
    }
    if (url.hostname === "related.example" && url.pathname === "/catalog/movie/top.json") {
      return json({ metas: [{
        id: "mpa:test:1",
        type: "movie",
        name: "Opaque title",
        stremioOffline: extension,
        offlineRelated: { addon: record.key, extension },
      }] });
    }
    throw new Error(`Unexpected request ${raw}`);
  }, async () => {
    for (const secure of [true, false]) {
      configureSecureMode(() => secure);
      const metaResponse = await api(harness.base, "/api/meta/movie/mpa:test:1");
      assert.equal(metaResponse.status, 200);
      const meta = await metaResponse.json() as MetaItem;
      assert.equal(meta.name, "Opaque title");
      assert.equal("stremioOffline" in meta, false);
      assert.equal("offlineRelated" in meta, false);

      const catalogResponse = await api(harness.base, "/api/catalog?addon=related&type=movie&id=top");
      assert.equal(catalogResponse.status, 200);
      const listing = await catalogResponse.json() as MetaItem[];
      assert.equal(listing[0]?.name, "Opaque title");
      assert.equal("stremioOffline" in listing[0]!, false);
      assert.equal("offlineRelated" in listing[0]!, false);
    }
  });
});

const disconnectCases = [
  {
    name: "catalog",
    records: [addon("catalog-hold", [{ type: "movie", id: "top" }])],
    path: "/api/catalog?addon=catalog-hold&type=movie&id=top",
    host: "catalog-hold.example",
  },
  {
    name: "search",
    records: [addon("search-hold", [{ type: "movie", id: "top", extra: [{ name: "search" }] }])],
    path: "/api/search?query=dune",
    host: "search-hold.example",
  },
  {
    name: "streams",
    records: [addon("stream-hold", [], { role: "source", resources: ["stream"] })],
    path: "/api/streams/movie/tt1",
    host: "stream-hold.example",
  },
  {
    name: "subtitles",
    records: [addon("subtitle-hold", [], { role: "both", resources: ["subtitles"] })],
    path: "/api/subtitles/movie/tt1",
    host: "subtitle-hold.example",
  },
];

for (const scenario of disconnectCases) {
  test(`GET /api/${scenario.name} cancels its outbound body when the client disconnects`, async (t) => {
    const harness = await mount(scenario.records);
    t.after(harness.close);
    const held = heldAddon();

    await withStubbedAddons(held.handler, async () => {
      const request = http.get(`${harness.base}${scenario.path}`);
      request.on("error", () => undefined);
      t.after(() => request.destroy());
      await prompt(held.readStarted, "the outbound body read");
      const signal = held.signal()!;

      request.destroy();
      await prompt(new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", () => resolve(), { once: true });
      }), "the outbound signal abort");
      await prompt(held.bodyCancelled, "the outbound body cancel");

      assert.equal(signal.aborted, true);
    });

    assert.equal(outbound.diagnostics().find((entry) => entry.host === scenario.host)?.failures ?? 0, 0);
  });
}

test("two image clients share one download and one disconnect leaves the other alive", async (t) => {
  const host = "image-route-shared.example";
  const held = heldImage();
  let requests = 0;
  let upstream: AbortSignal | undefined;
  const { proxy } = await routeImages(t, (_url, init) => {
    requests += 1;
    upstream = init.signal as AbortSignal;
    return Promise.resolve(held.response);
  });
  const fetchImage = proxy.fetch.bind(proxy);
  let joins = 0;
  proxy.fetch = async (...args) => {
    joins += 1;
    return fetchImage(...args);
  };
  const harness = await mount([], null, { imageProxy: proxy });
  t.after(harness.close);
  const id = proxy.proxied(`https://${host}/poster.png`)!.split("/").pop()!;
  const route = `/api/image/${id}?surface=home`;

  const first = http.get(`${harness.base}${route}`);
  first.on("error", () => undefined);
  t.after(() => first.destroy());
  await prompt(held.readStarted, "the shared image body read");
  assert.equal(requests, 1);

  const second = prompt(api(harness.base, route), "the surviving image response");
  await until(() => joins === 2, "the second image waiter");
  const firstClosed = new Promise<void>((resolve) => first.once("close", resolve));
  first.destroy();
  await prompt(firstClosed, "the disconnected image request");
  await prompt(new Promise<void>((resolve) => setImmediate(resolve)), "the first image waiter to leave");
  assert.equal(upstream?.aborted, false, "one image client leaving does not abort the shared download");

  held.release();
  const response = await second;
  assert.equal(response.status, 200);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), PNG);
  assert.equal(response.headers.get("cache-control"), "private, max-age=86400");
  const etag = response.headers.get("etag");
  assert.ok(etag);
  assert.equal(requests, 1);

  const notModified = await fetch(`${harness.base}${route}`, { headers: { "if-none-match": etag! } });
  assert.equal(notModified.status, 304);
  assert.equal(await notModified.text(), "");
  assert.equal(outbound.diagnostics().find((entry) => entry.host === host)?.failures ?? 0, 0);
});

test("SVG images carry a sandbox policy on every successful answer", async (t) => {
  const svg = Buffer.from("<svg xmlns=\"http://www.w3.org/2000/svg\"/>");
  const { proxy } = await routeImages(t, async (url) =>
    new Response(url.endsWith(".svg") ? svg : PNG, {
      headers: { "content-type": url.endsWith(".svg") ? "image/svg+xml" : "image/png" },
    }));
  const harness = await mount([], null, { imageProxy: proxy });
  t.after(harness.close);
  const svgRoute = `/api/image/${proxy.proxied("https://art.example/picture.svg")!.split("/").pop()}`;
  const pngRoute = `/api/image/${proxy.proxied("https://art.example/picture.png")!.split("/").pop()}`;
  const policy = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

  const svgResponse = await api(harness.base, svgRoute);
  assert.equal(svgResponse.status, 200);
  assert.equal(svgResponse.headers.get("content-security-policy"), policy);
  const etag = svgResponse.headers.get("etag")!;

  const head = await api(harness.base, svgRoute, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-security-policy"), policy);

  const notModified = await api(harness.base, svgRoute, { headers: { "if-none-match": etag } });
  assert.equal(notModified.status, 304);
  assert.equal(notModified.headers.get("content-security-policy"), policy);

  const png = await api(harness.base, pngRoute);
  assert.equal(png.status, 200);
  assert.equal(png.headers.get("content-security-policy"), null);
});

test("the last image client disconnect cancels its body and a retry caches afresh", async (t) => {
  const host = "image-route-cancel.example";
  const held = heldImage();
  let requests = 0;
  let upstream: AbortSignal | undefined;
  const { proxy, directory } = await routeImages(t, (_url, init) => {
    requests += 1;
    if (requests === 1) {
      upstream = init.signal as AbortSignal;
      return Promise.resolve(held.response);
    }
    return Promise.resolve(new Response(PNG, { headers: { "content-type": "image/png" } }));
  });
  const harness = await mount([], null, { imageProxy: proxy });
  t.after(harness.close);
  const id = proxy.proxied(`https://${host}/poster.png`)!.split("/").pop()!;
  const route = `/api/image/${id}`;

  const request = http.get(`${harness.base}${route}`);
  request.on("error", () => undefined);
  t.after(() => request.destroy());
  await prompt(held.readStarted, "the held image body read");
  const signal = upstream!;
  const closed = new Promise<void>((resolve) => request.once("close", resolve));
  request.destroy();
  await prompt(new Promise<void>((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  }), "the image upstream abort");
  await prompt(held.bodyCancelled, "the image body cancellation");
  await prompt(closed, "the disconnected image request");

  assert.equal(await proxy.readCached(id), undefined);
  assert.equal(proxy.inMemory(id), false);
  assert.equal(proxy.takeFetched(id), false);
  assert.deepEqual((await readdir(directory)).filter((name) => name.startsWith(`${id}.`)), []);
  await until(() => !outbound.diagnostics().some((entry) => entry.host === host && entry.active > 0), "the released image host slot");

  const retried = await prompt(api(harness.base, route), "the retried image response");
  assert.equal(retried.status, 200);
  assert.deepEqual(Buffer.from(await retried.arrayBuffer()), PNG);
  assert.equal(requests, 2, "the retry starts a fresh upstream request");
  assert.deepEqual((await readdir(directory)).filter((name) => name.startsWith(`${id}.`)), [`${id}.png`]);
  assert.equal(outbound.diagnostics().find((entry) => entry.host === host)?.failures ?? 0, 0);
});

test("a no-gallery metadata disconnect cancels the addon body and does not cache or fall through", async (t) => {
  resetImdbTargets();
  const records = [
    addon("metadata-first", [], { role: "both", resources: ["meta"] }),
    addon("metadata-next", [], { role: "both", resources: ["meta"] }),
  ];
  const cached = cachedMetadataLookup(records);
  const harness = await mount(records, null, { cachedMeta: cached.lookup });
  t.after(harness.close);
  const held = heldJson();
  let requestStarted!: () => void;
  let transportSignal: AbortSignal | undefined;
  const requestStartedSignal = new Promise<void>((resolve) => { requestStarted = resolve; });
  let firstRequests = 0;
  let nextRequests = 0;

  await withStubbedAddons((url, init) => {
    const host = new URL(url).hostname;
    if (host === "metadata-first.example") {
      firstRequests += 1;
      if (firstRequests === 1) {
        transportSignal = init.signal as AbortSignal;
        requestStarted();
        return held.response;
      }
      return json({ meta: { id: "tt-meta", type: "movie", name: "Retried", description: "Answer", background: "https://img.example/background.jpg" } });
    }
    if (host === "metadata-next.example") nextRequests += 1;
    throw new Error(`Unexpected addon host ${host}`);
  }, async () => {
    const closes = harness.responseCloses();
    const request = http.get(`${harness.base}/api/meta/movie/tt-meta`);
    request.on("error", () => undefined);
    t.after(() => request.destroy());

    await prompt(requestStartedSignal, "the metadata request");
    held.activate();
    await prompt(held.readStarted, "the metadata body read");
    const signal = transportSignal!;
    request.destroy();
    await prompt(new Promise<void>((resolve) => {
      if (signal.aborted) resolve();
      else signal.addEventListener("abort", () => resolve(), { once: true });
    }), "the metadata signal abort");
    await prompt(held.bodyCancelled, "the metadata body cancel");
    await until(() => harness.responseCloses() === closes + 1, "the disconnected metadata response");

    assert.equal(nextRequests, 0, "cancellation does not fall through to the next addon");
    assert.equal(cached.cached(), undefined, "a cancelled answer is not cached");

    const retried = await prompt(api(harness.base, "/api/meta/movie/tt-meta"), "the retried metadata response");
    assert.equal(retried.status, 200);
    assert.equal((await retried.json() as MetaItem).name, "Retried");
    assert.equal(firstRequests, 2);
    assert.equal(nextRequests, 0);

    const cachedResponse = await prompt(api(harness.base, "/api/meta/movie/tt-meta"), "the cached metadata response");
    assert.equal(cachedResponse.status, 200);
    assert.equal(firstRequests, 2, "the successful retry is served from cache next time");
  });

  assert.equal(outbound.diagnostics().find((entry) => entry.host === "metadata-first.example")?.failures ?? 0, 0);
});

test("a no-gallery TMDB find disconnect leaves no id cache entry and stops addon fallback", async (t) => {
  clearTmdbCache();
  t.after(clearTmdbCache);
  const records = [addon("tmdb-fallback", [], { role: "both", resources: ["meta"] })];
  const config = { apiKey: "test-key", language: "cs", artwork: true };
  let providerSignal: AbortSignal | undefined;
  const lookupSignals: Array<AbortSignal | undefined> = [];
  const cached = cachedMetadataLookup(records, (type, id, signal) => {
    providerSignal = signal;
    return tmdbMeta(type, id, config, undefined, signal);
  });
  const harness = await mount(records, null, {
    cachedMeta: (type, id, language, viewer, opts) => {
      lookupSignals.push(opts?.signal);
      return cached.lookup(type, id, language, viewer, opts);
    },
  });
  t.after(harness.close);
  const held = heldJson();
  let findRequests = 0;
  let detailRequests = 0;
  let fallbackRequests = 0;
  let transportSignal: AbortSignal | undefined;
  let findStarted!: () => void;
  const findStartedSignal = new Promise<void>((resolve) => { findStarted = resolve; });
  const findMovie = { movie_results: [{ id: 31410 }], tv_results: [] };
  const detail = {
    id: 31410,
    title: "Retried through TMDB",
    overview: "Answer",
    backdrop_path: "/backdrop.jpg",
  };

  await withStubbedAddons((url, init) => {
    const parsed = new URL(url);
    if (parsed.hostname === "tmdb-fallback.example") {
      fallbackRequests += 1;
      return json({ meta: { id: "tt0090257", type: "movie", name: "Fallback", description: "Fallback answer" } });
    }
    if (parsed.pathname.includes("/find/")) {
      findRequests += 1;
      if (findRequests === 1) {
        transportSignal = init.signal as AbortSignal;
        assert.equal(transportSignal.aborted, false);
        findStarted();
        return held.response;
      }
      return json(findMovie);
    }
    if (parsed.pathname.endsWith("/movie/31410")) {
      detailRequests += 1;
      return json(detail);
    }
    throw new Error(`Unexpected TMDB URL ${url}`);
  }, async () => {
    const closes = harness.responseCloses();
    const target = new URL(harness.base);
    const socket = net.connect(Number(target.port), target.hostname, () => {
      socket.write(`GET /api/meta/movie/tt0090257 HTTP/1.1\r\nHost: ${target.host}\r\nConnection: close\r\n\r\n`);
    });
    socket.on("error", () => undefined);
    t.after(() => socket.destroy());

    await prompt(findStartedSignal, "the TMDB find request");
    held.activate();
    await prompt(held.readStarted, "the TMDB find body read");
    const lookupSignal = lookupSignals[0];
    assert.deepEqual(lookupSignals, [lookupSignal], "one metadata lookup owns this request");
    assert.ok(lookupSignal, "the metadata lookup received the route signal");
    assert.equal(providerSignal, lookupSignal);
    socket.destroy();
    await prompt(new Promise<void>((resolve) => {
      if (lookupSignal?.aborted) resolve();
      else lookupSignal?.addEventListener("abort", () => resolve(), { once: true });
    }), "the metadata lookup signal abort");
    await prompt(new Promise<void>((resolve) => {
      if (providerSignal?.aborted) resolve();
      else providerSignal?.addEventListener("abort", () => resolve(), { once: true });
    }), "the metadata provider signal abort");
    await prompt(new Promise<void>((resolve) => {
      if (transportSignal?.aborted) resolve();
      else transportSignal?.addEventListener("abort", () => resolve(), { once: true });
    }), "the TMDB outbound signal abort");
    await prompt(held.bodyCancelled, "the TMDB find body cancel");
    await until(() => harness.responseCloses() === closes + 1, "the disconnected TMDB response");
    assert.equal(fallbackRequests, 0);
    assert.equal(cached.cached(), undefined);

    const retried = await prompt(api(harness.base, "/api/meta/movie/tt0090257"), "the retried TMDB response");
    assert.equal(retried.status, 200);
    const retriedBody = await retried.json() as MetaItem;
    assert.equal(retriedBody.name, "Retried through TMDB");
    assert.ok(retriedBody.background);
    assert.equal(findRequests, 2, "the cancelled /find was not cached as a miss");
    assert.equal(detailRequests, 1);
    assert.equal(fallbackRequests, 1, "an ordinary successful lookup still fills from its addon");

    const cachedResponse = await prompt(api(harness.base, "/api/meta/movie/tt0090257"), "the cached TMDB response");
    assert.equal(cachedResponse.status, 200);
    assert.equal(findRequests, 2);
    assert.equal(detailRequests, 1, "the successful metadata answer is cached");
    assert.equal(fallbackRequests, 1);
  });

  assert.equal(outbound.diagnostics().find((entry) => entry.host === "api.themoviedb.org")?.failures ?? 0, 0);
});

test("GET /api/trailer cancels a held Cinemeta body, retries, and serves the retry from cache", async (t) => {
  clearTrailerCache();
  clearTmdbCache();
  t.after(() => {
    clearTrailerCache();
    clearTmdbCache();
  });
  const harness = await mount([cinemeta()], null, { tmdbApiKey: "test-key" });
  t.after(harness.close);
  const held = heldJson();
  let cinemetaRequests = 0;
  let tmdbRequests = 0;
  let transportSignal: AbortSignal | undefined;
  let requestStarted!: () => void;
  const requestStartedSignal = new Promise<void>((resolve) => { requestStarted = resolve; });

  await withStubbedAddons((url, init) => {
    const parsed = new URL(url);
    if (parsed.hostname === "cinemeta.example") {
      cinemetaRequests += 1;
      if (cinemetaRequests === 1) {
        transportSignal = init.signal as AbortSignal;
        requestStarted();
        return held.response;
      }
      return json({ meta: { trailers: [{ source: "hhhhhhhhhhh", type: "Trailer" }] } });
    }
    tmdbRequests += 1;
    throw new Error(`TMDB must not follow a cancelled Cinemeta lookup: ${url}`);
  }, async () => {
    const closes = harness.responseCloses();
    const request = http.get(`${harness.base}/api/trailer/movie/tt1`);
    request.on("error", () => undefined);
    t.after(() => request.destroy());

    await prompt(requestStartedSignal, "the Cinemeta trailer request");
    held.activate();
    await prompt(held.readStarted, "the Cinemeta trailer body read");
    request.destroy();
    await prompt(new Promise<void>((resolve) => {
      if (transportSignal?.aborted) resolve();
      else transportSignal?.addEventListener("abort", () => resolve(), { once: true });
    }), "the Cinemeta trailer signal abort");
    await prompt(held.bodyCancelled, "the Cinemeta trailer body cancel");
    await until(() => harness.responseCloses() === closes + 1, "the disconnected trailer response");

    assert.equal(tmdbRequests, 0);

    const retried = await prompt(api(harness.base, "/api/trailer/movie/tt1"), "the retried trailer response");
    assert.equal(retried.status, 200);
    assert.deepEqual(await retried.json(), { trailer: { youtubeId: "hhhhhhhhhhh", provider: "cinemeta" } });
    assert.equal(cinemetaRequests, 2, "the cancelled trailer was not cached");

    const cached = await prompt(api(harness.base, "/api/trailer/movie/tt1"), "the cached trailer response");
    assert.equal(cached.status, 200);
    assert.deepEqual(await cached.json(), { trailer: { youtubeId: "hhhhhhhhhhh", provider: "cinemeta" } });
    assert.equal(cinemetaRequests, 2, "the successful retry is served from the trailer cache");
    assert.equal(tmdbRequests, 0);
  });

  assert.equal(outbound.diagnostics().find((entry) => entry.host === "cinemeta.example")?.failures ?? 0, 0);
});

test("GET /api/library/trailer cancels a held TMDB find, retries, and serves the retry from cache", async (t) => {
  clearTrailerCache();
  clearTmdbCache();
  t.after(() => {
    clearTrailerCache();
    clearTmdbCache();
  });
  const path = "lib_00000001/Films/Heat";
  const bound = { [path]: { type: "movie", id: "tt0090257", name: "Heat" } };
  const harness = await mount([], null, {
    libraries: [library("lib_00000001")],
    bound,
    tmdbApiKey: "test-key",
  });
  t.after(harness.close);
  const held = heldJson();
  let findRequests = 0;
  let videoRequests = 0;
  let transportSignal: AbortSignal | undefined;
  let findStarted!: () => void;
  const findStartedSignal = new Promise<void>((resolve) => { findStarted = resolve; });

  await withStubbedAddons((url, init) => {
    const parsed = new URL(url);
    if (parsed.pathname.includes("/find/")) {
      findRequests += 1;
      if (findRequests === 1) {
        transportSignal = init.signal as AbortSignal;
        findStarted();
        return held.response;
      }
      return json({ movie_results: [{ id: 31410 }], tv_results: [] });
    }
    if (parsed.pathname.endsWith("/movie/31410/videos")) {
      videoRequests += 1;
      return json({ results: [{ key: "iiiiiiiiiii", site: "YouTube", type: "Trailer" }] });
    }
    throw new Error(`Unexpected TMDB URL ${url}`);
  }, async () => {
    const closes = harness.responseCloses();
    const request = http.get(`${harness.base}/api/library/trailer?path=${encodeURIComponent(path)}`);
    request.on("error", () => undefined);
    t.after(() => request.destroy());

    await prompt(findStartedSignal, "the TMDB trailer find request");
    held.activate();
    await prompt(held.readStarted, "the TMDB trailer find body read");
    request.destroy();
    await prompt(new Promise<void>((resolve) => {
      if (transportSignal?.aborted) resolve();
      else transportSignal?.addEventListener("abort", () => resolve(), { once: true });
    }), "the TMDB trailer find signal abort");
    await prompt(held.bodyCancelled, "the TMDB trailer find body cancel");
    await until(() => harness.responseCloses() === closes + 1, "the disconnected library trailer response");

    assert.equal(videoRequests, 0);

    const retried = await prompt(api(harness.base, `/api/library/trailer?path=${encodeURIComponent(path)}`), "the retried library trailer");
    assert.equal(retried.status, 200);
    assert.deepEqual(await retried.json(), { trailer: { youtubeId: "iiiiiiiiiii", provider: "tmdb" } });
    assert.equal(findRequests, 2, "the cancelled find left no TMDB id-cache entry");
    assert.equal(videoRequests, 1);

    const cached = await prompt(api(harness.base, `/api/library/trailer?path=${encodeURIComponent(path)}`), "the cached library trailer");
    assert.equal(cached.status, 200);
    assert.deepEqual(await cached.json(), { trailer: { youtubeId: "iiiiiiiiiii", provider: "tmdb" } });
    assert.equal(findRequests, 2, "the trailer cache serves the retried answer");
    assert.equal(videoRequests, 1);
  });

  assert.equal(outbound.diagnostics().find((entry) => entry.host === "api.themoviedb.org")?.failures ?? 0, 0);
});

test("a gallery client disconnect does not cancel a shared gallery waiter", async (t) => {
  const harness = await mount([], { id: "tt0090257", type: "movie", name: "Gallery" }, { tmdbApiKey: "test-key" });
  t.after(harness.close);
  const held = heldJson();
  let findRequests = 0;
  let imageRequests = 0;
  let findStarted!: () => void;
  const findStartedSignal = new Promise<void>((resolve) => { findStarted = resolve; });

  await withStubbedAddons((url) => {
    const parsed = new URL(url);
    if (parsed.pathname.includes("/find/")) {
      findRequests += 1;
      findStarted();
      return held.response;
    }
    if (parsed.pathname.endsWith("/movie/31410/images")) {
      imageRequests += 1;
      return json({ posters: [{ file_path: "/poster.jpg", iso_639_1: "en" }], backdrops: [], logos: [] });
    }
    throw new Error(`Unexpected TMDB URL ${url}`);
  }, async () => {
    const first = http.get(`${harness.base}/api/meta/movie/tt0090257?gallery=1`);
    first.on("error", () => undefined);
    t.after(() => first.destroy());
    await prompt(findStartedSignal, "the shared gallery find request");
    held.activate();
    await prompt(held.readStarted, "the shared gallery body read");

    const second = api(harness.base, "/api/meta/movie/tt0090257?gallery=1");
    await until(() => harness.lookups.length === 2, "the second gallery waiter");
    assert.equal(harness.signals.length, 2, "each gallery request owns a disconnect signal");
    assert.notEqual(harness.signals[0], harness.signals[1]);
    const firstClosed = new Promise<void>((resolve) => first.once("close", resolve));
    first.destroy();
    await prompt(firstClosed, "the disconnected gallery request");
    await prompt(new Promise<void>((resolve) => {
      if (harness.signals[0]?.aborted) resolve();
      else harness.signals[0]?.addEventListener("abort", () => resolve(), { once: true });
    }), "the first gallery route signal abort");
    await new Promise<void>((resolve) => setImmediate(resolve));

    assert.equal(harness.signals[1]?.aborted, false, "the remaining gallery route is still live");
    assert.equal(held.cancelled(), false, "one waiter leaving does not abort the shared gallery");
    held.release({ movie_results: [{ id: 31410 }], tv_results: [] });
    const response = await prompt(second, "the surviving gallery response");
    assert.equal(response.status, 200);
    const body = await response.json() as MetaItem & { images?: unknown[] };
    assert.equal(body.images?.length, 1);
    assert.equal(findRequests, 1);
    assert.equal(imageRequests, 1);
  });

  assert.equal(outbound.diagnostics().find((entry) => entry.host === "api.themoviedb.org")?.failures ?? 0, 0);
});

test("all gallery clients leaving during TMDB find cancel its body, cache nothing, and a retry succeeds", async (t) => {
  clearTmdbCache();
  t.after(clearTmdbCache);
  const harness = await mount([], { id: "tt5310001", type: "movie", name: "Gallery find retry" }, { tmdbApiKey: "test-key" });
  t.after(harness.close);
  const held = heldJson();
  let findRequests = 0;
  let imageRequests = 0;
  let transportSignal: AbortSignal | undefined;
  let findStarted!: () => void;
  const findStartedSignal = new Promise<void>((resolve) => { findStarted = resolve; });

  await withStubbedAddons((url, init) => {
    const parsed = new URL(url);
    if (parsed.pathname.includes("/find/")) {
      findRequests += 1;
      if (findRequests === 1) {
        transportSignal = init.signal as AbortSignal;
        findStarted();
        return held.response;
      }
      return json({ movie_results: [{ id: 31410 }], tv_results: [] });
    }
    if (parsed.pathname.endsWith("/movie/31410/images")) {
      imageRequests += 1;
      return json({ posters: [{ file_path: "/retried.jpg", iso_639_1: "en" }], backdrops: [], logos: [] });
    }
    throw new Error(`Unexpected TMDB URL ${url}`);
  }, async () => {
    const closes = harness.responseCloses();
    const first = http.get(`${harness.base}/api/meta/movie/tt5310001?gallery=1`);
    first.on("error", () => undefined);
    t.after(() => first.destroy());
    await prompt(findStartedSignal, "the gallery find request");
    held.activate();
    await prompt(held.readStarted, "the gallery find body read");

    const second = http.get(`${harness.base}/api/meta/movie/tt5310001?gallery=1`);
    second.on("error", () => undefined);
    t.after(() => second.destroy());
    await until(() => harness.lookups.length === 2, "the second gallery waiter");
    assert.equal(harness.signals.length, 2);
    assert.notEqual(transportSignal, harness.signals[0]);
    assert.notEqual(transportSignal, harness.signals[1]);

    first.destroy();
    await prompt(new Promise<void>((resolve) => {
      if (harness.signals[0]?.aborted) resolve();
      else harness.signals[0]?.addEventListener("abort", () => resolve(), { once: true });
    }), "the first gallery route signal abort");
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(transportSignal?.aborted, false, "the remaining gallery waiter keeps TMDB find alive");
    assert.equal(held.cancelled(), false);

    second.destroy();
    await prompt(new Promise<void>((resolve) => {
      if (harness.signals[1]?.aborted) resolve();
      else harness.signals[1]?.addEventListener("abort", () => resolve(), { once: true });
    }), "the last gallery route signal abort");
    await prompt(new Promise<void>((resolve) => {
      if (transportSignal?.aborted) resolve();
      else transportSignal?.addEventListener("abort", () => resolve(), { once: true });
    }), "the abandoned TMDB find signal abort");
    await prompt(held.bodyCancelled, "the abandoned TMDB find body cancel");
    await until(() => harness.responseCloses() >= closes + 2, "both disconnected gallery responses");

    const retried = await prompt(api(harness.base, "/api/meta/movie/tt5310001?gallery=1"), "the retried gallery response");
    assert.equal(retried.status, 200);
    const body = await retried.json() as MetaItem & { images?: unknown[] };
    assert.equal(body.images?.length, 1);
    assert.equal(findRequests, 2, "the cancelled find was not cached as a miss");
    assert.equal(imageRequests, 1);

    const cached = await prompt(api(harness.base, "/api/meta/movie/tt5310001?gallery=1"), "the cached gallery response");
    assert.equal(cached.status, 200);
    assert.equal((await cached.json() as MetaItem & { images?: unknown[] }).images?.length, 1);
    assert.equal(findRequests, 2, "the successful retry is cached");
    assert.equal(imageRequests, 1);
  });

  assert.equal(outbound.diagnostics().find((entry) => entry.host === "api.themoviedb.org")?.failures ?? 0, 0);
});

test("all gallery clients leaving during TMDB images cancel its body, cache nothing, and a retry succeeds", async (t) => {
  clearTmdbCache();
  t.after(clearTmdbCache);
  const harness = await mount([], { id: "tmdb:5310002", type: "movie", name: "Gallery images retry" }, { tmdbApiKey: "test-key" });
  t.after(harness.close);
  const held = heldJson();
  let imageRequests = 0;
  let transportSignal: AbortSignal | undefined;
  let imageStarted!: () => void;
  const imageStartedSignal = new Promise<void>((resolve) => { imageStarted = resolve; });

  await withStubbedAddons((url, init) => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith("/movie/5310002/images")) {
      imageRequests += 1;
      if (imageRequests === 1) {
        transportSignal = init.signal as AbortSignal;
        imageStarted();
        return held.response;
      }
      return json({ posters: [{ file_path: "/retried.jpg", iso_639_1: "en" }], backdrops: [], logos: [] });
    }
    throw new Error(`Unexpected TMDB URL ${url}`);
  }, async () => {
    const closes = harness.responseCloses();
    const first = http.get(`${harness.base}/api/meta/movie/tmdb%3A5310002?gallery=1`);
    first.on("error", () => undefined);
    t.after(() => first.destroy());
    await prompt(imageStartedSignal, "the gallery images request");
    held.activate();
    await prompt(held.readStarted, "the gallery images body read");

    const second = http.get(`${harness.base}/api/meta/movie/tmdb%3A5310002?gallery=1`);
    second.on("error", () => undefined);
    t.after(() => second.destroy());
    await until(() => harness.lookups.length === 2, "the second gallery waiter");
    assert.equal(harness.signals.length, 2);
    assert.notEqual(transportSignal, harness.signals[0]);
    assert.notEqual(transportSignal, harness.signals[1]);

    first.destroy();
    await prompt(new Promise<void>((resolve) => {
      if (harness.signals[0]?.aborted) resolve();
      else harness.signals[0]?.addEventListener("abort", () => resolve(), { once: true });
    }), "the first gallery route signal abort");
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(transportSignal?.aborted, false, "the remaining gallery waiter keeps TMDB images alive");
    assert.equal(held.cancelled(), false);

    second.destroy();
    await prompt(new Promise<void>((resolve) => {
      if (harness.signals[1]?.aborted) resolve();
      else harness.signals[1]?.addEventListener("abort", () => resolve(), { once: true });
    }), "the last gallery route signal abort");
    await prompt(new Promise<void>((resolve) => {
      if (transportSignal?.aborted) resolve();
      else transportSignal?.addEventListener("abort", () => resolve(), { once: true });
    }), "the abandoned TMDB images signal abort");
    await prompt(held.bodyCancelled, "the abandoned TMDB images body cancel");
    await until(() => harness.responseCloses() >= closes + 2, "both disconnected gallery responses");

    const retried = await prompt(api(harness.base, "/api/meta/movie/tmdb%3A5310002?gallery=1"), "the retried gallery response");
    assert.equal(retried.status, 200);
    const body = await retried.json() as MetaItem & { images?: unknown[] };
    assert.equal(body.images?.length, 1);
    assert.equal(imageRequests, 2, "the cancelled images body was not cached as an empty gallery");

    const cached = await prompt(api(harness.base, "/api/meta/movie/tmdb%3A5310002?gallery=1"), "the cached gallery response");
    assert.equal(cached.status, 200);
    assert.equal((await cached.json() as MetaItem & { images?: unknown[] }).images?.length, 1);
    assert.equal(imageRequests, 2, "the successful retry is cached");
  });

  assert.equal(outbound.diagnostics().find((entry) => entry.host === "api.themoviedb.org")?.failures ?? 0, 0);
});

test("a disconnected subtitle target lookup is not cached and a later request retries", async (t) => {
  resetImdbTargets();
  const id = "mpa:route-cancel:needs-imdb";
  const prefixed = addon("subtitle-retry", [], { role: "both", resources: ["subtitles"] });
  prefixed.manifest.resources = [{ name: "subtitles", types: ["movie"], idPrefixes: ["tt"] }];
  const records = [
    addon("subtitle-meta-first", [], { role: "both", resources: ["meta"] }),
    addon("subtitle-meta-next", [], { role: "both", resources: ["meta"] }),
    prefixed,
  ];
  const harness = await mount(records);
  t.after(harness.close);
  const held = heldAddon();
  const calls: string[] = [];
  let firstMetadataRequests = 0;

  await withStubbedAddons((url, init) => {
    const host = new URL(url).hostname;
    calls.push(host);
    if (host === "subtitle-meta-first.example") {
      firstMetadataRequests += 1;
      if (firstMetadataRequests === 1) return held.handler(url, init);
      return json({ meta: { id, type: "movie", name: "Retried", imdb_id: "tt7654321" } });
    }
    if (host === "subtitle-meta-next.example") return json({ meta: { id, type: "movie", name: "Wrong target" } });
    if (host === "subtitle-retry.example") {
      return json({ subtitles: [{ url: "https://cdn.example/retried.srt", lang: "cs" }] });
    }
    throw new Error(`Unexpected addon host ${host}`);
  }, async () => {
    const closes = harness.responseCloses();
    const request = http.get(`${harness.base}/api/subtitles/movie/${encodeURIComponent(id)}`);
    request.on("error", () => undefined);
    t.after(() => request.destroy());

    await prompt(held.readStarted, "the target metadata body read");
    const signal = held.signal()!;
    request.destroy();
    await prompt(new Promise<void>((resolve) => {
      if (signal.aborted) resolve();
      else signal.addEventListener("abort", () => resolve(), { once: true });
    }), "the target metadata signal abort");
    await prompt(held.bodyCancelled, "the target metadata body cancel");
    await until(() => harness.responseCloses() === closes + 1, "the disconnected response close");
    await new Promise<void>((resolve) => setImmediate(resolve));

    assert.equal(calls.includes("subtitle-meta-next.example"), false, "a cancelled lookup does not try the next metadata addon");

    const response = await api(harness.base, `/api/subtitles/movie/${encodeURIComponent(id)}`);
    assert.equal(response.status, 200);
    const body = await response.json() as Array<{ addonName: string }>;
    assert.deepEqual(body.map((item) => item.addonName), ["Addon subtitle-retry"]);
    assert.equal(firstMetadataRequests, 2, "the healthy request retries the aborted target lookup");
    assert.equal(calls.includes("subtitle-meta-next.example"), false, "the healthy request finds the first target");

    const cached = await api(harness.base, `/api/subtitles/movie/${encodeURIComponent(id)}`);
    assert.equal(cached.status, 200);
    assert.equal(firstMetadataRequests, 2, "the successful target is cached for the next request");
  });

  assert.equal(outbound.diagnostics().find((entry) => entry.host === "subtitle-meta-first.example")?.failures ?? 0, 0);
});

test("a healthy addon request still answers and its ordinary response close does not abort", async (t) => {
  const records = [
    addon("catalog-ok", [{ type: "movie", id: "top" }]),
    addon("search-ok", [{ type: "movie", id: "top", extra: [{ name: "search" }] }]),
    addon("stream-ok", [], { role: "source", resources: ["stream"] }),
    addon("subtitle-ok", [], { role: "both", resources: ["subtitles"] }),
  ];
  const harness = await mount(records);
  t.after(harness.close);
  const signals = new Map<string, AbortSignal>();

  await withStubbedAddons((url, init) => {
    const parsed = new URL(url);
    signals.set(parsed.hostname, init.signal as AbortSignal);
    if (parsed.hostname === "catalog-ok.example") return json({ metas: [{ id: "tt1", type: "movie", name: "Catalogue" }] });
    if (parsed.hostname === "search-ok.example") return json({ metas: [{ id: "tt2", type: "movie", name: "Search" }] });
    if (parsed.hostname === "subtitle-ok.example") return json({ subtitles: [{ url: "https://cdn.example/subtitle.srt", lang: "cs" }] });
    return json({ streams: [{ url: "https://cdn.example/movie.mp4", name: "Healthy source" }] });
  }, async () => {
    const catalogResponse = await api(harness.base, "/api/catalog?addon=catalog-ok&type=movie&id=top");
    assert.equal(catalogResponse.status, 200);
    assert.deepEqual((await catalogResponse.json() as Array<{ name: string }>).map((item) => item.name), ["Catalogue"]);

    const searchResponse = await api(harness.base, "/api/search?query=dune");
    assert.equal(searchResponse.status, 200);
    assert.deepEqual((await searchResponse.json() as { items: Array<{ name: string }> }).items.map((item) => item.name), ["Search"]);

    const streamsResponse = await api(harness.base, "/api/streams/movie/tt1");
    assert.equal(streamsResponse.status, 200);
    const streams = await streamsResponse.json() as Array<{ addonKey: string; name: string }>;
    assert.deepEqual(streams.map((item) => [item.addonKey, item.name]), [["stream-ok", "Healthy source"]]);

    const subtitlesResponse = await api(harness.base, "/api/subtitles/movie/tt3");
    assert.equal(subtitlesResponse.status, 200);
    const subtitles = await subtitlesResponse.json() as Array<{ addonName: string }>;
    assert.deepEqual(subtitles.map((item) => item.addonName), ["Addon subtitle-ok"]);
  });

  await until(() => harness.responseCloses() === 4, "all four successful response closes");
  assert.deepEqual([...signals.keys()].sort(), ["catalog-ok.example", "search-ok.example", "stream-ok.example", "subtitle-ok.example"]);
  for (const signal of signals.values()) assert.equal(signal.aborted, false);
});

test("GET /api/streams/:type/:id tells an addon that failed from one that found nothing", async (t) => {
  const harness = await mount([
    addon("stream-down", [], { role: "source", resources: ["stream"] }),
    addon("stream-empty", [], { role: "source", resources: ["stream"] }),
  ]);
  t.after(harness.close);
  await withStubbedAddons((url) => new URL(url).hostname === "stream-down.example" ? new Response("no", { status: 500 }) : json({ streams: [] }), async () => {
    const ask = async (query: string) => {
      const answer = await api(harness.base, `/api/streams/movie/tt1${query}`);
      return [answer.status, await answer.json(), answer.headers.get("x-source-failed")];
    };
    assert.deepEqual(await ask("?addon=stream-down"), [200, [], "1"]);
    assert.deepEqual(await ask("?addon=stream-empty"), [200, [], null]);
    assert.deepEqual(await ask(""), [200, [], null]);
  });
});

test("GET /api/streams/:type/:id leaves out sources whose host gives out no files, and says so when none is left", async (t) => {
  const harness = await mount([
    addon("stream-lost", [], { role: "source", resources: ["stream"] }),
    addon("stream-fine", [], { role: "source", resources: ["stream"] }),
  ], null, { offeredSources: (streams) => streams.filter((stream) => !stream.url?.includes("lost")) });
  t.after(harness.close);
  await withStubbedAddons((url) => json({ streams: [{ name: "One", url: `https://${new URL(url).hostname}/film.mkv` }] }), async () => {
    const ask = async (query: string) => {
      const answer = await api(harness.base, `/api/streams/movie/tt1${query}`);
      return [(await answer.json() as Array<{ addonKey: string }>).map((item) => item.addonKey), answer.headers.get("x-source-failed")];
    };
    assert.deepEqual(await ask(""), [["stream-fine"], null]);
    assert.deepEqual(await ask("?addon=stream-lost"), [[], "1"]);
    assert.deepEqual(await ask("?addon=stream-fine"), [["stream-fine"], null]);
  });
});

test("GET /api/streams/:type/:id names an online source's handle only while such films may be played", async (t) => {
  const handle = { version: 1, kind: "online-drm", provider: "demo", assetId: "one", sourceId: "film", drm: ["widevine", "fairplay"] };
  for (const protectedPlayback of [false, true]) {
    const harness = await mount([addon("online", [], { role: "source", resources: ["stream"] })], null, { protectedPlayback });
    t.after(harness.close);
    await withStubbedAddons(() => json({ streams: [{ name: "Demo", title: "Online", onlineSource: handle }] }), async () => {
      const [listed] = await (await api(harness.base, "/api/streams/movie/tt1")).json() as Array<Record<string, unknown>>;
      assert.equal(listed?.playable, false);
      assert.equal(listed?.onlineOnly, true);
      assert.deepEqual(listed?.online, protectedPlayback ? handle : undefined);
    });
  }
});

test("GET /api/streams/:type/:id says what an online source lists about its picture", async (t) => {
  const handle = { version: 1, kind: "online-drm", provider: "demo", assetId: "one", sourceId: "film", drm: ["widevine"] };
  const harness = await mount([addon("online", [], { role: "source", resources: ["stream"] })], null, { protectedPlayback: true });
  t.after(harness.close);
  const listed = [
    { name: "Demo", title: "1080p · HEVC · 5 Mb/s\n🔊 CZ", onlineSource: handle },
    { name: "Demo", title: "Online", onlineSource: { ...handle, assetId: "two" } },
  ];
  await withStubbedAddons(() => json({ streams: listed }), async () => {
    const [known, plain] = await (await api(harness.base, "/api/streams/movie/tt1")).json() as Array<Record<string, unknown>>;
    assert.deepEqual(known?.videoFacts, { heightPixels: 1080, codec: "hevc" });
    assert.equal(known?.playable, false, "still nothing to download");
    assert.equal(plain && "videoFacts" in plain, false);
  });
});

test("GET /api/streams/:type/:id returns no source from an addon the caller may not use", async (t) => {
  const records = [
    addon("open", [], { role: "source", allowedUsers: [alice.id], resources: ["stream"] }),
    addon("shut", [], { role: "source", resources: ["stream"] }),
  ];
  const user = await mount(records, null, { viewer: alice });
  t.after(user.close);
  const administrator = await mount(records, null, { viewer: admin });
  t.after(administrator.close);

  await withStubbedAddons((url) => json({ streams: [{ url: `https://cdn.example/${new URL(url).host}/movie.mp4`, name: new URL(url).host }] }), async () => {
    const refused = await (await api(user.base, "/api/streams/movie/tt1")).json() as Array<{ addonKey: string }>;
    assert.deepEqual(refused.map((item) => item.addonKey), ["open"], "the disallowed addon contributes nothing");

    const all = await (await api(administrator.base, "/api/streams/movie/tt1")).json() as Array<{ addonKey: string }>;
    assert.deepEqual(all.map((item) => item.addonKey).sort(), ["open", "shut"], "an administrator still reaches both");
  });
});

test("stream listings report x-network from the resolved client address", async (t) => {
  const previous = installedClientAddressConfig();
  configureClientAddresses({ trusted: ["127.0.0.1/32"], header: "x-forwarded-for" });
  t.after(() => configureClientAddresses(previous));
  const records = [addon("network-source", [], { role: "source", resources: ["stream"] })];
  const remote = await mount(records);
  t.after(remote.close);
  const local = await mount();
  t.after(local.close);

  await withStubbedAddons(() => json({ streams: [{ url: "https://cdn.example/movie.mp4", name: "Source" }] }), async () => {
    const home = await api(remote.base, "/api/streams/movie/tt1", {
      headers: { "x-forwarded-for": "192.168.1.20" },
    });
    assert.equal(home.status, 200);
    assert.equal(home.headers.get("x-network"), "home");
    await home.json();

    const away = await api(remote.base, "/api/streams/movie/tt1", {
      headers: { "x-forwarded-for": "203.0.113.20" },
    });
    assert.equal(away.status, 200);
    assert.equal(away.headers.get("x-network"), "away");
    await away.json();
  });

  const homeLocal = await api(local.base, "/api/local-streams/movie/tt0113277", {
    headers: { "x-forwarded-for": "192.168.1.20" },
  });
  assert.equal(homeLocal.status, 200);
  assert.equal(homeLocal.headers.get("x-network"), "home");
  assert.deepEqual(await homeLocal.json(), []);

  const awayLocal = await api(local.base, "/api/local-streams/movie/tt0113277", {
    headers: { "x-forwarded-for": "203.0.113.20" },
  });
  assert.equal(awayLocal.status, 200);
  assert.equal(awayLocal.headers.get("x-network"), "away");
  assert.deepEqual(await awayLocal.json(), []);
});

test("stream source routes resolve an addon id to IMDb without replacing the direct addon", async (t) => {
  resetImdbTargets();
  const meta = addon("title-meta", [], { role: "both", resources: ["meta"] });
  const own = addon("own-source", [], { role: "source", resources: ["stream"] });
  own.manifest.resources = [{ name: "stream", types: ["movie"], idPrefixes: ["mpa:"] }];
  const imdbOnly = addon("imdb-source", [], { role: "source", resources: ["stream"] });
  imdbOnly.manifest.resources = [{ name: "stream", types: ["movie"], idPrefixes: ["tt"] }];
  const harness = await mount([meta, own, imdbOnly]);
  t.after(harness.close);
  const id = "mpa:sosac:35da1549e221b6b74237";
  const paths: string[] = [];

  await withStubbedAddons((url) => {
    const parsed = new URL(url);
    const path = decodeURIComponent(parsed.pathname);
    paths.push(`${parsed.hostname}${path}`);
    if (parsed.hostname === "title-meta.example") {
      return json({ meta: { id, type: "movie", name: "Harry Potter", imdb_id: "tt0241527" } });
    }
    return json({ streams: [{ url: `https://cdn.example/${parsed.hostname}.mp4`, name: parsed.hostname }] });
  }, async () => {
    const sources = await (await api(harness.base, `/api/stream-sources/movie/${encodeURIComponent(id)}`)).json() as Array<{ key: string }>;
    assert.deepEqual(sources.map((source) => source.key), ["own-source", "imdb-source"]);

    const imdb = await (await api(harness.base, `/api/streams/movie/${encodeURIComponent(id)}?addon=imdb-source`)).json() as Array<{ name: string }>;
    assert.deepEqual(imdb.map((stream) => stream.name), ["imdb-source.example"]);
    const direct = await (await api(harness.base, `/api/streams/movie/${encodeURIComponent(id)}?addon=own-source`)).json() as Array<{ name: string }>;
    assert.deepEqual(direct.map((stream) => stream.name), ["own-source.example"]);
  });

  assert.deepEqual(paths, [
    "title-meta.example/meta/movie/mpa:sosac:35da1549e221b6b74237.json",
    "imdb-source.example/stream/movie/tt0241527.json",
    "own-source.example/stream/movie/mpa:sosac:35da1549e221b6b74237.json",
  ]);
});

const storedRulePresets = (): StoredSourceProfile[] => RULE_PRESETS.map((preset) => ({
  id: preset.id,
  revision: 1,
  template: preset.template,
  nameKey: preset.nameKey,
  parameters: preset.rules,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
}));

test("GET /api/streams attaches a verdict for every admitting rules profile", async (t) => {
  const records = [addon("rule-source", [], { role: "source", resources: ["stream"] })];
  const harness = await mount(records, null, { profiles: storedRulePresets() });
  t.after(harness.close);

  await withStubbedAddons(
    () => json({ streams: [{ url: "https://cdn.example/movie-1080p.mp4", name: "Czech 1080p" }] }),
    async () => {
      const listed = await (await api(harness.base, "/api/streams/movie/tt1")).json() as Array<{
        rules?: Record<string, { profileId: string; status: string; reasons: string[]; rank: number[] }>;
      }>;
      const rules = listed[0]!.rules!;
      assert.deepEqual(Object.keys(rules).sort(), RULE_PRESETS.map((preset) => preset.id).sort());
      assert.equal(rules[SOURCE_PROFILE_IDS.balanced]!.status, "meets");
      assert.equal(rules[SOURCE_PROFILE_IDS.smaller]!.status, "breaks");
      assert.deepEqual(rules[SOURCE_PROFILE_IDS.balanced]!.reasons, []);
      assert.ok(rules[SOURCE_PROFILE_IDS.balanced]!.rank.length > 1);
    },
  );
});

test("GET /api/streams passes cached title language into playback verdicts", async (t) => {
  const records = [addon("rule-source", [], { role: "source", resources: ["stream"] })];
  const metadataLookups: Array<{ type: string; id: string }> = [];
  const harness = await mount(records, null, {
    profiles: storedRulePresets(),
    prefs: { audioLanguage: "cs" },
    cachedMeta: async (type, id) => {
      metadataLookups.push({ type, id });
      return { id, type, name: "Czech title", language: "Czech" };
    },
  });
  t.after(harness.close);

  await withStubbedAddons(
    () => json({ streams: [{
      url: "https://cdn.example/movie-1080p.mp4",
      name: "Provider 1080p release",
      behaviorHints: { bingeGroup: "Provider||1080p|" },
    }] }),
    async () => {
      const listed = await (await api(harness.base, "/api/streams/movie/tt1")).json() as Array<{
        rules?: Record<string, { status: string; reasons: string[] }>;
      }>;
      const verdict = listed[0]?.rules?.[SOURCE_PROFILE_IDS.myLanguage];
      assert.equal(verdict?.status, "meets");
      assert.deepEqual(verdict?.reasons, []);
    },
  );
  assert.deepEqual(metadataLookups, [{ type: "movie", id: "tt1" }]);
});

test("GET /api/streams exposes one videoFacts object for every rules profile", async (t) => {
  const records = [addon("rule-source", [], { role: "source", resources: ["stream"] })];
  const harness = await mount(records, null, { profiles: storedRulePresets() });
  t.after(harness.close);

  await withStubbedAddons(
    () => json({ streams: [{ url: "https://cdn.example/movie-2160p-hevc-dv.mp4", name: "2160p HEVC DV" }] }),
    async () => {
      const listed = await (await api(harness.base, "/api/streams/movie/tt1")).json() as Array<{
        videoFacts?: { heightPixels?: number; codec?: string; range?: string };
        rules?: Record<string, { profileId: string }>;
      }>;
      assert.deepEqual(listed[0]!.videoFacts, {
        heightPixels: 2160,
        codec: "hevc",
        range: "dolbyVision",
      });
      assert.deepEqual(Object.keys(listed[0]!.rules ?? {}).sort(), RULE_PRESETS.map((preset) => preset.id).sort());
    },
  );
});

test("GET /api/streams omits videoFacts for an untagged source beside a tagged one", async (t) => {
  const records = [addon("rule-source", [], { role: "source", resources: ["stream"] })];
  const harness = await mount(records, null, { profiles: storedRulePresets() });
  t.after(harness.close);

  await withStubbedAddons(
    () => json({ streams: [
      { url: "https://cdn.example/movie-2160p-hevc-dv.mp4", name: "2160p HEVC DV" },
      { url: "https://cdn.example/movie.mp4", name: "Czech" },
    ] }),
    async () => {
      const listed = await (await api(harness.base, "/api/streams/movie/tt1")).json() as Array<{
        videoFacts?: { heightPixels?: number; codec?: string; range?: string };
      }>;
      assert.deepEqual(listed[0]!.videoFacts, {
        heightPixels: 2160,
        codec: "hevc",
        range: "dolbyVision",
      });
      assert.equal("videoFacts" in listed[1]!, false);
    },
  );
});

test("a server with no admitting rules profile omits rules", async (t) => {
  const records = [addon("rule-source", [], { role: "source", resources: ["stream"] })];
  const harness = await mount(records, null, {
    profiles: [],
    prefs: { defaultRulesProfileId: "deleted-rules-profile" },
  });
  t.after(harness.close);

  await withStubbedAddons(
    () => json({ streams: [{ url: "https://cdn.example/movie-1080p.mp4", name: "Czech 1080p" }] }),
    async () => {
      const listed = await (await api(harness.base, "/api/streams/movie/tt1")).json() as Array<Record<string, unknown>>;
      assert.equal("rules" in listed[0]!, false);
    },
  );
});

const localCopy = (overrides: Partial<Awaited<ReturnType<CatalogDeps["localCopies"]>>[number]> = {}) => ({
  key: "lib_00000001/Heat (1995)/Heat 1995 1080p.mkv",
  libraryId: "lib_00000001",
  libraryName: "Films",
  path: "Heat (1995)/Heat 1995 1080p.mkv",
  size: 1234,
  modified: "2026-01-01T00:00:00.000Z",
  ...overrides,
});

test("GET /api/local-streams keeps a long dotted file name instead of redacting it", async (t) => {
  const harness = await mount([], null, {
    localCopies: async () => [localCopy({ key: "lib_00000001/Heat.1995.1080p/Heat.1995.1080p.BluRay.mkv", path: "Heat.1995.1080p/Heat.1995.1080p.BluRay.mkv" })],
  });
  t.after(harness.close);
  const body = await (await api(harness.base, "/api/local-streams/movie/tt0113277")).json() as Array<{ behaviorHints: { filename?: string } }>;
  assert.equal(body[0]!.behaviorHints.filename, "Heat.1995.1080p.BluRay.mkv");
});

test("GET /api/local-streams mints one library entry per copy", async (t) => {
  const asked: Array<{ type: string; id: string }> = [];
  const harness = await mount([], null, {
    localCopies: async (type, id) => { asked.push({ type, id }); return [localCopy()]; },
  });
  t.after(harness.close);

  const response = await api(harness.base, "/api/local-streams/movie/tt0113277");
  assert.equal(response.status, 200);
  assert.match(response.headers.get("cache-control") ?? "", /no-store/);
  assert.deepEqual(asked, [{ type: "movie", id: "tt0113277" }]);
  const body = await response.json() as Array<Record<string, unknown>>;
  assert.equal(body.length, 1);
  const entry = body[0]!;
  assert.equal(entry.kind, "library");
  assert.equal(entry.playable, true);
  assert.equal(entry.localPath, "Heat (1995)/Heat 1995 1080p.mkv");
  assert.equal(entry.libraryId, "lib_00000001");
  assert.equal(entry.libraryName, "Films");
  assert.equal((entry.behaviorHints as { videoSize?: number; filename?: string }).videoSize, 1234);
  assert.equal((entry.behaviorHints as { videoSize?: number; filename?: string }).filename, "Heat 1995 1080p.mkv");
  assert.equal(typeof entry.sourceId, "string");
  assert.ok(entry.sourceId);
});

test("GET /api/local-streams retries an addon-specific id under its resolved IMDb id", async (t) => {
  resetImdbTargets();
  const id = "mpa:sosac:35da1549e221b6b74237";
  const asked: Array<{ type: string; id: string }> = [];
  const harness = await mount([
    addon("local-title-meta", [], { role: "both", resources: ["meta"] }),
  ], null, {
    localCopies: async (type, catalogId) => {
      asked.push({ type, id: catalogId });
      return catalogId === "tt0113277" ? [localCopy()] : [];
    },
  });
  t.after(harness.close);

  await withStubbedAddons((url) => {
    if (new URL(url).hostname === "local-title-meta.example") {
      return json({ meta: { id, type: "movie", name: "Heat", imdb_id: "tt0113277" } });
    }
    throw new Error(`Unexpected addon URL ${url}`);
  }, async () => {
    const response = await api(harness.base, `/api/local-streams/movie/${encodeURIComponent(id)}`);
    assert.equal(response.status, 200);
    assert.equal((await response.json() as unknown[]).length, 1);
  });

  assert.deepEqual(asked, [
    { type: "movie", id },
    { type: "movie", id: "tt0113277" },
  ]);
});

test("GET /api/local-streams attaches a verdict for every admitting rules profile", async (t) => {
  const harness = await mount([], null, {
    libraries: [library("lib_00000001")],
    profiles: storedRulePresets(),
    localCopies: async () => [localCopy({
      key: "lib_00000001/Heat (1995)/Heat 1995 HEVC DV.mkv",
      path: "Heat (1995)/Heat 1995 HEVC DV.mkv",
    })],
  });
  t.after(harness.close);

  const listed = await (await api(harness.base, "/api/local-streams/movie/tt0113277")).json() as Array<{
    videoFacts?: { codec?: string; range?: string };
    rules?: Record<string, { profileId: string; status: string; rank: number[] }>;
  }>;
  assert.deepEqual(listed[0]!.videoFacts, { codec: "hevc", range: "dolbyVision" });
  const rules = listed[0]!.rules!;
  assert.deepEqual(Object.keys(rules).sort(), RULE_PRESETS.map((preset) => preset.id).sort());
  assert.equal(rules[SOURCE_PROFILE_IDS.balanced]!.status, "unverified");
  assert.ok(rules[SOURCE_PROFILE_IDS.balanced]!.rank.length > 1);
});

test("the local listing re-checks every library it is about to name", async (t) => {
  const asked: Array<string | undefined> = [];
  const harness = await mount([], null, {
    localCopies: async () => [
      localCopy(),
      localCopy({ key: "lib_00000002/Ronin (1998)/Ronin.mkv", libraryId: "lib_00000002", libraryName: "More" }),
      localCopy({ key: "lib_00000001/Heat (1995)/Heat.1995.720p.mkv", size: 800 }),
    ],
    access: (_req, need) => { asked.push(need?.libraryId); },
  });
  t.after(harness.close);

  const response = await api(harness.base, "/api/local-streams/movie/tt0113277");
  assert.equal(response.status, 200);
  assert.deepEqual(asked, ["lib_00000001", "lib_00000002"], "each library once, whatever the copies say");
});

test("a library the caller may no longer open refuses the listing", async (t) => {
  const harness = await mount([], null, {
    localCopies: async () => [localCopy(), localCopy({ libraryId: "lib_00000002", key: "lib_00000002/Heat (1995)/Heat.1995.1080p.mkv" })],
    access: (_req, need) => {
      if (need?.libraryId === "lib_00000002") throw Object.assign(new Error("gone"), { status: 404 });
    },
  });
  t.after(harness.close);

  const response = await api(harness.base, "/api/local-streams/movie/tt0113277");
  assert.equal(response.status, 404, "the answer is refused, not handed over without the library");
  assert.ok(!Array.isArray(await response.json()));
});

test("GET /api/local-streams describes a copy by what is inside the file, not only its name", async (t) => {
  const plain = "lib_00000001/Shaun/Shaun - S06E07 - Squirrelled Away.mp4";
  const asked: string[][] = [];
  const harness = await mount([], null, {
    localCopies: async () => [localCopy({ key: plain, path: "Shaun/Shaun - S06E07 - Squirrelled Away.mp4" }), localCopy()],
    localCopyFacts: async (copies) => {
      asked.push(copies.map((copy) => copy.key));
      return new Map([[plain, {
        info: {
          container: "mov,mp4",
          video: { codec: "h264", width: 1920, height: 1080 },
          audio: { codec: "aac", channels: 2 },
          audioTracks: [{ index: 0, codec: "aac", language: "cs", channels: 2 }, { index: 1, codec: "aac", language: "en", channels: 2 }],
          subtitleTracks: [{ index: 0, codec: "mov_text", language: "en" }],
        },
        subtitleSidecars: ["cs"],
      }]]);
    },
  });
  t.after(harness.close);
  const body = await (await api(harness.base, "/api/local-streams/movie/tt0113277")).json() as Array<Record<string, unknown>>;
  assert.deepEqual(asked, [[plain, localCopy().key]]);
  assert.deepEqual(body[0]!.videoFacts, { heightPixels: 1080, codec: "h264" }, "the name says nothing of the picture");
  assert.deepEqual(body[0]!.audioLanguages, ["cs", "en"]);
  assert.equal(body[0]!.audioLanguagesGuessed, undefined, "read from the file, not guessed");
  assert.deepEqual(body[0]!.subtitleLanguages, ["en", "cs"]);
  assert.deepEqual(body[0]!.audioFacts, { codec: "aac", channels: 2 });
  // A copy not read yet answers as it always did.
  assert.equal(body[1]!.audioFacts, undefined);
  assert.equal(body[1]!.audioLanguages, undefined);
  assert.equal(body[1]!.subtitleLanguages, undefined);
});

test("GET /api/local-streams answers an empty listing when nothing is bound", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const response = await api(harness.base, "/api/local-streams/movie/tt0113277");
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), []);
});

test("GET /api/local-streams needs a session", async (t) => {
  const harness = await mount([], null, { viewer: null });
  t.after(harness.close);
  assert.equal((await api(harness.base, "/api/local-streams/movie/tt0113277")).status, 401);
});

test("a subtitle remembers which addon it came from", async (t) => {
  const records = [addon("subs", [], { role: "source", allowedUsers: [alice.id], resources: ["subtitles"] })];
  const harness = await mount(records, null, { viewer: alice });
  t.after(harness.close);

  await withStubbedAddons((url) => json({ subtitles: [{ url: `https://cdn.example/${new URL(url).host}/sub.srt`, lang: "cs" }] }), async () => {
    const listed = await (await api(harness.base, "/api/subtitles/movie/tt1")).json() as Array<{ subtitleId: string }>;
    assert.equal(listed.length, 1);
    // Without the key the record names no content at all, so the sweep that runs when an
    // addon is removed or taken away cannot recognise it, and the subtitle goes on being
    // served from an addon the account may no longer use.
    const resource = mediaResources.get(listed[0].subtitleId, "session-1", "subtitle");
    assert.equal(resource.stream.addonKey, "subs");
  });
});

test("the subtitle listing re-checks each addon it is about to name", async (t) => {
  // A grant withdrawn while the addon was still answering has to reach the listing, the way
  // it reaches the stream listing: otherwise the language, the addon's name and an issued id
  // are handed over for a source the account no longer has.
  const records = [addon("subs", [], { role: "source", allowedUsers: [alice.id], resources: ["subtitles"] })];
  const asked: Array<string | undefined> = [];
  const harness = await mount(records, null, {
    viewer: alice,
    access: (_req, need) => {
      asked.push(need?.addonKey);
      if (need?.addonKey === "subs") throw Object.assign(new Error("gone"), { status: 404 });
    },
  });
  t.after(harness.close);

  await withStubbedAddons((url) => json({ subtitles: [{ url: `https://cdn.example/${new URL(url).host}/sub.srt`, lang: "cs" }] }), async () => {
    const response = await api(harness.base, "/api/subtitles/movie/tt1");
    assert.equal(response.status, 404, "the listing is refused, not answered without the addon");
    assert.deepEqual(asked, ["subs"], "the re-check names the addon, so it reaches the grant at all");
  });
});

const subtitleOwner = { userId: "usr_00000001", sid: "session-1", expiresAt: Number.MAX_SAFE_INTEGER };
const externalSubtitle = (url: string) => mediaResources.add({ url, addonKey: "subs" }, subtitleOwner, "subtitle");

const heldMediaText = () => {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let started!: () => void;
  let cancelled!: () => void;
  let pulled = false;
  const readStarted = new Promise<void>((resolve) => { started = resolve; });
  const bodyCancelled = new Promise<void>((resolve) => { cancelled = resolve; });
  const response = new Response(new ReadableStream<Uint8Array>({
    start(value) { controller = value; },
    pull() {
      if (!pulled) {
        pulled = true;
        started();
      }
      return new Promise<void>(() => undefined);
    },
    cancel() { cancelled(); },
  }, { highWaterMark: 0 }), { headers: { "content-type": "application/x-subrip" } });
  return {
    response,
    readStarted,
    bodyCancelled,
    release(text: string) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  };
};

test("an external subtitle holds its host slot through the body and preserves the VTT response headers", async (t) => {
  const host = "subtitle-held-body.example";
  const subtitleId = externalSubtitle(`https://${host}/subtitle.srt`);
  t.after(() => mediaResources.remove(subtitleId));
  const harness = await mount();
  t.after(harness.close);
  const held = heldMediaText();

  await withStubbedAddons(() => held.response, async () => {
    const pending = api(harness.base, `/api/subtitle/${subtitleId}`);
    await prompt(held.readStarted, "the subtitle body read");
    assert.equal(outbound.diagnostics().find((entry) => entry.host === host)?.active, 1, "the body read holds the subtitle host slot");

    held.release("1\n00:00:01,000 --> 00:00:02,000\nHello\n");
    const response = await prompt(pending, "the subtitle response");
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.match(response.headers.get("content-type") ?? "", /^text\/vtt/);
    const text = await response.text();
    assert.match(text, /^WEBVTT\n\n/);
    assert.match(text, /00:00:01\.000 --> 00:00:02\.000/);
    assert.equal(text.includes("00:00:01,000"), false);
  });

  await until(() => !outbound.diagnostics().some((entry) => entry.host === host), "the released host slot");
});

test("a client disconnect before subtitle headers is cancelled without failing the host", async (t) => {
  const host = "subtitle-before-headers.example";
  const subtitleId = externalSubtitle(`https://${host}/subtitle.srt`);
  t.after(() => mediaResources.remove(subtitleId));
  const harness = await mount();
  t.after(harness.close);
  let started!: () => void;
  let aborted!: () => void;
  const requestStarted = new Promise<void>((resolve) => { started = resolve; });
  const signalAborted = new Promise<void>((resolve) => { aborted = resolve; });

  await withStubbedAddons((_url, init) => new Promise<Response>((_resolve, reject) => {
    const signal = init.signal as AbortSignal;
    started();
    signal.addEventListener("abort", () => {
      aborted();
      reject(signal.reason);
    }, { once: true });
  }), async () => {
    const request = http.get(`${harness.base}/api/subtitle/${subtitleId}`);
    request.on("error", () => undefined);
    t.after(() => request.destroy());
    const closed = new Promise<void>((resolve) => request.once("close", resolve));
    await prompt(requestStarted, "the subtitle request");
    request.destroy();
    await prompt(signalAborted, "the subtitle request abort");
    await prompt(closed, "the disconnected subtitle request");
    await until(() => !outbound.diagnostics().some((entry) => entry.host === host), "the cancelled subtitle slot");
  });

  assert.equal(outbound.diagnostics().find((entry) => entry.host === host)?.failures ?? 0, 0);
});

test("a client disconnect while an external subtitle body is held cancels it without failing the host", async (t) => {
  const host = "subtitle-during-body.example";
  const subtitleId = externalSubtitle(`https://${host}/subtitle.srt`);
  t.after(() => mediaResources.remove(subtitleId));
  const harness = await mount();
  t.after(harness.close);
  const held = heldMediaText();

  await withStubbedAddons(() => held.response, async () => {
    const request = http.get(`${harness.base}/api/subtitle/${subtitleId}`);
    request.on("error", () => undefined);
    t.after(() => request.destroy());
    const closed = new Promise<void>((resolve) => request.once("close", resolve));
    await prompt(held.readStarted, "the held subtitle body");
    assert.equal(outbound.diagnostics().find((entry) => entry.host === host)?.active, 1, "the body read holds the subtitle host slot");
    request.destroy();
    await prompt(held.bodyCancelled, "the held subtitle body cancellation");
    await prompt(closed, "the disconnected subtitle request");
    await until(() => !outbound.diagnostics().some((entry) => entry.host === host), "the cancelled held slot");
  });

  assert.equal(outbound.diagnostics().find((entry) => entry.host === host)?.failures ?? 0, 0);
});

test("an oversized external subtitle is cancelled at the media text limit and accounted as a failure", async (t) => {
  const host = "subtitle-too-large.example";
  const subtitleId = externalSubtitle(`https://${host}/subtitle.srt`);
  t.after(() => mediaResources.remove(subtitleId));
  const harness = await mount();
  t.after(harness.close);
  let cancel!: () => void;
  const bodyCancelled = new Promise<void>((resolve) => { cancel = resolve; });

  await withStubbedAddons(() => new Response(new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new Uint8Array(2 * 1024 * 1024 + 1)); },
    cancel() { cancel(); },
  }), { headers: { "content-type": "application/x-subrip" } }), async () => {
    const response = await prompt(api(harness.base, `/api/subtitle/${subtitleId}`), "the oversized subtitle response");
    assert.equal(response.status, 400);
    assert.equal((await response.text()).includes("WEBVTT"), false);
    await prompt(bodyCancelled, "the oversized subtitle body cancellation");
  });

  assert.equal(outbound.diagnostics().find((entry) => entry.host === host)?.failures, 1);
});

const ASS = "[Script Info]\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,{\\pos(1,1)}Žluť\n";

test("a styled subtitle and its plain form cost the addon one download, for an account that wants them", async (t) => {
  const styledId = externalSubtitle("https://subtitle-styled.example/one.ass");
  const plainId = externalSubtitle("https://subtitle-styled.example/two.srt");
  t.after(() => { mediaResources.remove(styledId); mediaResources.remove(plainId); });
  const harness = await mount();
  t.after(harness.close);
  let downloads = 0;
  const addon = (url: string) => {
    downloads += 1;
    return new Response(url.endsWith(".ass") ? ASS : "1\n00:00:01,000 --> 00:00:02,000\nplain\n");
  };
  await withStubbedAddons(addon, async () => {
    await api(harness.base, `/api/subtitle/${styledId}`);
    await api(harness.base, `/api/subtitle/${styledId}`);
    assert.equal(downloads, 2, "nothing is held for an account without the setting");
    assert.equal((await api(harness.base, `/api/subtitle/${styledId}?format=ass`)).status, 406);
    assert.equal(downloads, 2, "nor is it given the original");

    downloads = 0;
    harness.prefs.styledSubtitles = true;
    const [plain, original] = await Promise.all([
      api(harness.base, `/api/subtitle/${styledId}?offset=1`),
      api(harness.base, `/api/subtitle/${styledId}?format=ass&offset=1`),
    ]);
    assert.equal(await plain.text(), "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nŽluť\n");
    assert.equal(original.headers.get("content-type"), "text/x-ssa; charset=utf-8");
    assert.equal(await original.text(), ASS);
    assert.equal(downloads, 1);

    assert.equal((await api(harness.base, `/api/subtitle/${plainId}?format=ass`)).status, 406);
    assert.match(await (await api(harness.base, `/api/subtitle/${plainId}`)).text(), /plain/);
    assert.equal(downloads, 2);
  });
});

test("the original of a styled subtitle spells its records the way the renderer reads them", async (t) => {
  const id = externalSubtitle("https://subtitle-spelling.example/one.ass");
  t.after(() => mediaResources.remove(id));
  const harness = await mount();
  t.after(harness.close);
  harness.prefs.styledSubtitles = true;
  await withStubbedAddons(() => new Response(ASS.replace("Format:", " FORMAT:").replace("Dialogue:", "\tdialogue:")), async () => {
    assert.equal(await (await api(harness.base, `/api/subtitle/${id}?format=ass`)).text(), ASS);
  });
});

test("a truncated external subtitle body is accounted as a host failure", async (t) => {
  const host = "subtitle-truncated.example";
  const subtitleId = externalSubtitle(`https://${host}/subtitle.srt`);
  t.after(() => mediaResources.remove(subtitleId));
  const harness = await mount();
  t.after(harness.close);

  await withStubbedAddons(() => new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("WEBVTT\n\n"));
      controller.error(new TypeError("terminated"));
    },
  })), async () => {
    const response = await prompt(api(harness.base, `/api/subtitle/${subtitleId}`), "the truncated subtitle response");
    assert.equal(response.status, 400);
    assert.equal((await response.text()).includes("WEBVTT"), false);
  });

  assert.equal(outbound.diagnostics().find((entry) => entry.host === host)?.failures, 1);
});

test("an external subtitle re-checks addon access after the held body", async (t) => {
  const host = "subtitle-revoked.example";
  const subtitleId = externalSubtitle(`https://${host}/subtitle.srt`);
  t.after(() => mediaResources.remove(subtitleId));
  let allowed = true;
  let accessChecks = 0;
  const harness = await mount([], null, {
    access: () => {
      accessChecks += 1;
      if (!allowed) throw Object.assign(new Error("revoked"), { status: 404 });
    },
  });
  t.after(harness.close);
  const held = heldMediaText();

  await withStubbedAddons(() => held.response, async () => {
    const pending = api(harness.base, `/api/subtitle/${subtitleId}`);
    await prompt(held.readStarted, "the subtitle body before revocation");
    assert.equal(outbound.diagnostics().find((entry) => entry.host === host)?.active, 1, "the body read holds the subtitle host slot");
    allowed = false;
    held.release("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nsecret subtitle\n");
    const response = await prompt(pending, "the revoked subtitle response");
    assert.equal(response.status, 404);
    assert.equal((await response.text()).includes("secret subtitle"), false);
  });

  assert.equal(accessChecks, 2);
});

test("an external subtitle re-checks its resource after the held body", async (t) => {
  const host = "subtitle-resource-revoked.example";
  const subtitleId = externalSubtitle(`https://${host}/subtitle.srt`);
  t.after(() => mediaResources.remove(subtitleId));
  const harness = await mount();
  t.after(harness.close);
  const held = heldMediaText();

  await withStubbedAddons(() => held.response, async () => {
    const pending = api(harness.base, `/api/subtitle/${subtitleId}`);
    await prompt(held.readStarted, "the subtitle body before resource removal");
    assert.equal(outbound.diagnostics().find((entry) => entry.host === host)?.active, 1, "the body read holds the subtitle host slot");
    mediaResources.remove(subtitleId);
    held.release("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nsecret subtitle\n");
    const response = await prompt(pending, "the removed subtitle response");
    assert.equal(response.status, 404);
    assert.equal((await response.text()).includes("secret subtitle"), false);
  });
});

test("GET /api/streams re-checks addon access after title metadata before minting", async (t) => {
  const records = [addon("stream-held", [], { role: "source", resources: ["stream"] })];
  let allowed = true;
  let accessChecks = 0;
  const titleMeta = deferred<MetaItem | null>();
  const metaAwaited = deferred();
  const observeMetaAwait = (promise: Promise<MetaItem | null>): Promise<MetaItem | null> => ({
    then(resolve: (value: MetaItem | null) => void, reject: (reason?: unknown) => void) {
      metaAwaited.resolve();
      return promise.then(resolve, reject);
    },
    catch(reject: (reason?: unknown) => unknown) {
      return observeMetaAwait(promise.then(undefined, reject as (reason: unknown) => MetaItem | null));
    },
  }) as unknown as Promise<MetaItem | null>;
  const heldMeta = observeMetaAwait(titleMeta.promise);
  const harness = await mount(records, null, {
    profiles: storedRulePresets(),
    access: (_req, need) => {
      accessChecks += 1;
      if (!allowed) throw Object.assign(new Error("revoked"), { status: 404 });
      assert.equal(need?.addonKey, "stream-held");
    },
    cachedMeta: () => heldMeta,
  });
  t.after(harness.close);
  const held = heldJson();

  await withStubbedAddons(() => held.response, async () => {
    const pending = api(harness.base, "/api/streams/movie/tt1");
    held.activate();
    await prompt(held.readStarted, "the stream body before metadata");
    held.release({ streams: [{ url: "https://cdn.example/secret.mp4", name: "Secret source" }] });
    await prompt(metaAwaited.promise, "the metadata await");
    allowed = false;
    titleMeta.resolve({ id: "tt1", type: "movie", name: "Held title" });
    const response = await prompt(pending, "the revoked stream response");
    assert.equal(response.status, 404);
    assert.equal((await response.text()).includes("sourceId"), false);
  });

  assert.equal(accessChecks, 1);
});

test("a file subtitle re-checks its library after the held target", async (t) => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "catalog-subtitle-recheck-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const file = path.join(folder, "secret.srt");
  await writeFile(file, "1\n00:00:01,000 --> 00:00:02,000\nsecret subtitle\n");
  const subtitleId = mediaResources.add({ url: "file://lib_00000001/secret.srt" }, subtitleOwner, "subtitle");
  t.after(() => mediaResources.remove(subtitleId));
  const target = deferred<string>();
  const entered = deferred();
  let allowed = true;
  const asked: Array<string | undefined> = [];
  const harness = await mount([], null, {
    access: (_req, need) => {
      asked.push(need?.libraryId);
      if (!allowed) throw Object.assign(new Error("revoked"), { status: 404 });
    },
    libraryTarget: async () => {
      entered.resolve();
      return target.promise;
    },
  });
  t.after(harness.close);

  const pending = api(harness.base, `/api/subtitle/${subtitleId}`);
  await prompt(entered.promise, "the held subtitle target");
  allowed = false;
  target.resolve(file);
  const response = await prompt(pending, "the revoked file subtitle response");
  assert.equal(response.status, 404);
  assert.equal((await response.text()).includes("secret subtitle"), false);
  assert.deepEqual(asked, [undefined, "lib_00000001"]);
});

test("a file subtitle re-checks its library after the file read itself", async (t) => {
  const subtitleId = mediaResources.add({ url: "file://lib_00000001/secret.srt" }, subtitleOwner, "subtitle");
  t.after(() => mediaResources.remove(subtitleId));
  let allowed = true;
  const entered = deferred();
  const bytes = deferred<Buffer>();
  const harness = await mount([], null, {
    access: () => { if (!allowed) throw Object.assign(new Error("revoked"), { status: 404 }); },
    readSubtitleFile: async () => { entered.resolve(); return bytes.promise; },
  });
  t.after(harness.close);

  const pending = api(harness.base, `/api/subtitle/${subtitleId}`);
  await entered.promise;
  allowed = false;
  bytes.resolve(Buffer.from("1\n00:00:01,000 --> 00:00:02,000\nsecret subtitle\n"));
  const response = await prompt(pending, "the subtitle revoked during its read");
  assert.equal(response.status, 404);
  assert.equal((await response.text()).includes("secret subtitle"), false);
});

test("a file subtitle re-checks its resource after the held target", async (t) => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "catalog-subtitle-resource-recheck-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const file = path.join(folder, "secret.srt");
  await writeFile(file, "1\n00:00:01,000 --> 00:00:02,000\nsecret subtitle\n");
  const subtitleId = mediaResources.add({ url: "file://lib_00000001/secret.srt" }, subtitleOwner, "subtitle");
  const target = deferred<string>();
  const entered = deferred();
  const harness = await mount([], null, {
    libraryTarget: async () => {
      entered.resolve();
      return target.promise;
    },
  });
  t.after(harness.close);

  const pending = api(harness.base, `/api/subtitle/${subtitleId}`);
  await prompt(entered.promise, "the held subtitle target");
  mediaResources.remove(subtitleId);
  target.resolve(file);
  const response = await prompt(pending, "the removed file subtitle response");
  assert.equal(response.status, 404);
  assert.equal((await response.text()).includes("secret subtitle"), false);
});

test("GET /api/stream-sources re-checks each addon after the held lookup", async (t) => {
  resetImdbTargets();
  t.after(resetImdbTargets);
  const meta = addon("title-held", [], { role: "both", resources: ["meta"] });
  const source = addon("source-held", [], { role: "source", resources: ["stream"] });
  source.manifest.resources = [{ name: "stream", types: ["movie"], idPrefixes: ["tt"] }];
  let allowed = true;
  const asked: Array<string | undefined> = [];
  const harness = await mount([meta, source], null, {
    access: (_req, need) => {
      asked.push(need?.addonKey);
      if (!allowed) throw Object.assign(new Error("revoked"), { status: 404 });
    },
  });
  t.after(harness.close);
  const held = heldJson();

  await withStubbedAddons(() => held.response, async () => {
    const pending = api(harness.base, `/api/stream-sources/movie/${encodeURIComponent("mpa:held")}`);
    held.activate();
    await prompt(held.readStarted, "the stream target body");
    allowed = false;
    held.release({ meta: { id: "mpa:held", type: "movie", name: "Held", imdb_id: "tt1099999" } });
    const response = await prompt(pending, "the revoked stream source response");
    assert.equal(response.status, 404);
    assert.equal((await response.text()).includes("source-held"), false);
  });

  assert.deepEqual(asked, ["source-held"]);
});

test("GET /api/catalog re-checks its addon after the held listing", async (t) => {
  const records = [addon("catalog-held", [{ type: "movie", id: "top" }])];
  let allowed = true;
  const asked: Array<string | undefined> = [];
  const harness = await mount(records, null, {
    access: (_req, need) => {
      asked.push(need?.addonKey);
      if (!allowed) throw Object.assign(new Error("revoked"), { status: 404 });
    },
  });
  t.after(harness.close);
  const held = heldJson();

  await withStubbedAddons(() => held.response, async () => {
    const pending = api(harness.base, "/api/catalog?addon=catalog-held&type=movie&id=top");
    held.activate();
    await prompt(held.readStarted, "the catalogue body");
    allowed = false;
    held.release({ metas: [{ id: "tt1", type: "movie", name: "Secret catalogue item" }] });
    const response = await prompt(pending, "the revoked catalogue response");
    assert.equal(response.status, 404);
    assert.equal((await response.text()).includes("Secret catalogue item"), false);
  });

  assert.deepEqual(asked, ["catalog-held"]);
});

test("GET /api/search re-checks every addon named by the held results", async (t) => {
  const records = [addon("search-held", [{ type: "movie", id: "top", extra: [{ name: "search" }] }])];
  let allowed = true;
  const asked: Array<string | undefined> = [];
  const harness = await mount(records, null, {
    access: (_req, need) => {
      asked.push(need?.addonKey);
      if (!allowed) throw Object.assign(new Error("revoked"), { status: 404 });
    },
  });
  t.after(harness.close);
  const held = heldJson();

  await withStubbedAddons(() => held.response, async () => {
    const pending = api(harness.base, "/api/search?query=held");
    held.activate();
    await prompt(held.readStarted, "the search body");
    allowed = false;
    held.release({ metas: [{ id: "tt1", type: "movie", name: "Secret search item" }] });
    const response = await prompt(pending, "the revoked search response");
    assert.equal(response.status, 404);
    assert.equal((await response.text()).includes("Secret search item"), false);
  });

  assert.deepEqual(asked, ["search-held"]);
});

test("GET /api/search still checks an addon switched off while it was answering", async (t) => {
  const records = [addon("search-switched", [{ type: "movie", id: "top", extra: [{ name: "search" }] }])];
  const asked: Array<string | undefined> = [];
  const harness = await mount(records, null, {
    access: (_req, need) => {
      asked.push(need?.addonKey);
      if (need?.addonKey === "search-switched" && records[0]!.enabled === false) {
        throw Object.assign(new Error("switched off"), { status: 404 });
      }
    },
  });
  t.after(harness.close);
  const held = heldJson();

  // The settings route switches an addon off by changing the record the request already holds;
  // here that happens at the moment the search reaches the addon.
  await withStubbedAddons(() => { records[0]!.enabled = false; return held.response; }, async () => {
    const pending = api(harness.base, "/api/search?query=held");
    held.activate();
    await prompt(held.readStarted, "the search body");
    held.release({ metas: [{ id: "tt1", type: "movie", name: "Switched-off item" }] });
    const response = await prompt(pending, "the switched-off search response");
    assert.equal(response.status, 404);
    assert.equal((await response.text()).includes("Switched-off item"), false);
  });

  assert.deepEqual(asked, ["search-switched"]);
});

test("GET /api/meta re-checks the session after held metadata", async (t) => {
  let allowed = true;
  let accessChecks = 0;
  const metadataAnswer = deferred<MetaItem | null>();
  const entered = deferred();
  const harness = await mount([], null, {
    access: () => {
      accessChecks += 1;
      if (!allowed) throw Object.assign(new Error("revoked"), { status: 404 });
    },
    cachedMeta: async () => {
      entered.resolve();
      return metadataAnswer.promise;
    },
  });
  t.after(harness.close);

  const pending = api(harness.base, "/api/meta/movie/tt1");
  await prompt(entered.promise, "the held metadata lookup");
  allowed = false;
  metadataAnswer.resolve({ id: "tt1", type: "movie", name: "Secret metadata" });
  const response = await prompt(pending, "the revoked metadata response");
  assert.equal(response.status, 404);
  assert.equal((await response.text()).includes("Secret metadata"), false);
  assert.equal(accessChecks, 1);
});

test("GET /api/meta/:type/:id/extras re-checks the session after held metadata", async (t) => {
  clearTitleExtrasCache();
  t.after(clearTitleExtrasCache);
  let allowed = true;
  let accessChecks = 0;
  const metadataAnswer = deferred<MetaItem | null>();
  const entered = deferred();
  const harness = await mount([], null, {
    access: () => {
      accessChecks += 1;
      if (!allowed) throw Object.assign(new Error("revoked"), { status: 404 });
    },
    cachedMeta: async () => {
      entered.resolve();
      return metadataAnswer.promise;
    },
  });
  t.after(harness.close);

  const pending = api(harness.base, "/api/meta/movie/mpa:held/extras");
  await prompt(entered.promise, "the held extras metadata lookup");
  allowed = false;
  metadataAnswer.resolve({ id: "mpa:held", type: "movie", name: "Secret extras", cast: ["Secret person"] });
  const response = await prompt(pending, "the revoked extras response");
  assert.equal(response.status, 404);
  assert.equal((await response.text()).includes("Secret person"), false);
  assert.equal(accessChecks, 1);
});

test("a subtitle beside a library file is shifted to the playing position like an addon's", async (t) => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "local-subtitle-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const vtt = path.join(folder, "Film.cs.vtt");
  const srt = path.join(folder, "Film.srt");
  // Saved on Windows, the way subtitles found beside a film usually are.
  await writeFile(vtt, "WEBVTT\r\n\r\n00:10:05.000 --> 00:10:07.000\r\nfirst\r\n\r\n00:10:20.000 --> 00:10:22.000\r\nsecond\r\n");
  await writeFile(srt, "1\r\n00:10:05,000 --> 00:10:07,000\r\nfirst\r\n");
  const vttId = mediaResources.add({ url: `file://${vtt}` }, subtitleOwner, "subtitle");
  const srtId = mediaResources.add({ url: `file://${srt}` }, subtitleOwner, "subtitle");
  t.after(() => { mediaResources.remove(vttId); mediaResources.remove(srtId); });
  const harness = await mount();
  t.after(harness.close);

  // A conversion restarted at 10:00 plays from zero, so a cue at 10:05 belongs at 0:05.
  const fromVtt = await (await api(harness.base, `/api/subtitle/${vttId}?offset=600`)).text();
  assert.match(fromVtt, /00:00:05\.000 --> 00:00:07\.000/);
  assert.match(fromVtt, /00:00:20\.000 --> 00:00:22\.000/);
  const fromSrt = await (await api(harness.base, `/api/subtitle/${srtId}?offset=600`)).text();
  assert.match(fromSrt, /00:00:05\.000 --> 00:00:07\.000/);
});

test("an ASS subtitle from an addon or beside a file is served as cues", async (t) => {
  const ass = "[Script Info]\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:10:05.00,0:10:07.00,Default,,0,0,0,,{\\pos(1,1)}sign\n";
  const folder = await mkdtemp(path.join(os.tmpdir(), "local-ass-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  await writeFile(path.join(folder, "Film.ass"), ass);
  const localId = mediaResources.add({ url: `file://${path.join(folder, "Film.ass")}` }, subtitleOwner, "subtitle");
  const addonId = externalSubtitle("https://subtitle-ass.example/movie.srt");
  t.after(() => { mediaResources.remove(localId); mediaResources.remove(addonId); });
  const harness = await mount();
  t.after(harness.close);

  const expected = "WEBVTT\n\n00:00:05.000 --> 00:00:07.000\nsign\n";
  assert.equal(await (await api(harness.base, `/api/subtitle/${localId}?offset=600`)).text(), expected);
  await withStubbedAddons(() => new Response(ass), async () => {
    assert.equal(await (await api(harness.base, `/api/subtitle/${addonId}?offset=600`)).text(), expected);
  });
});

test("a library subtitle over the size limit is refused, not read into memory", async (t) => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "large-subtitle-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const file = path.join(folder, "Film.ass");
  await writeFile(file, Buffer.alloc(2 * 1024 * 1024 + 1, 0x20));
  const subtitleId = mediaResources.add({ url: `file://${file}` }, subtitleOwner, "subtitle");
  t.after(() => mediaResources.remove(subtitleId));
  const harness = await mount();
  t.after(harness.close);
  assert.equal((await api(harness.base, `/api/subtitle/${subtitleId}`)).ok, false);
});

test("a library subtitle applies sync and stretch while invalid values leave the bytes unchanged", async (t) => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "subtitle-sync-serving-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const file = path.join(folder, "Film.vtt");
  const original = Buffer.from("WEBVTT\r\n\r\n00:10:00.000 --> 00:10:02.000\r\nfirst\r\n");
  await writeFile(file, original);
  const subtitleId = mediaResources.add({ url: `file://${file}` }, subtitleOwner, "subtitle");
  t.after(() => mediaResources.remove(subtitleId));
  const harness = await mount();
  t.after(harness.close);

  const plain = Buffer.from(await (await api(harness.base, `/api/subtitle/${subtitleId}`)).arrayBuffer());
  assert.equal(plain.equals(original), true);
  const invalid = Buffer.from(await (await api(harness.base, `/api/subtitle/${subtitleId}?sync=91&stretch=1.5`)).arrayBuffer());
  assert.equal(invalid.equals(original), true);
  const corrected = await (await api(harness.base, `/api/subtitle/${subtitleId}?sync=60&stretch=1.05`)).text();
  assert.match(corrected, /00:11:30\.000 --> 00:11:32\.100/);
});

test("an addon subtitle applies sync and stretch", async (t) => {
  const subtitleId = externalSubtitle(`https://subtitle-transform.example/movie.srt`);
  t.after(() => mediaResources.remove(subtitleId));
  const harness = await mount();
  t.after(harness.close);

  await withStubbedAddons(() => new Response("100\r\n00:01:40,000 --> 00:01:42,000\r\ntext\r\n"), async () => {
    const text = await (await api(harness.base, `/api/subtitle/${subtitleId}?sync=-5&stretch=0.95`)).text();
    assert.match(text, /00:01:30\.000 --> 00:01:31\.900/);
  });
});

test("a subtitle that is not UTF-8 is read in the code page of the language it is shown under", async (t) => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "legacy-subtitle-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const srt = path.join(folder, "Film.srt");
  // "Žluťoučký kůň" as a Czech subtitle saved on Windows holds it.
  await writeFile(srt, Buffer.concat([Buffer.from("1\r\n00:00:01,000 --> 00:00:02,000\r\n"), Buffer.from([0x8e, 0x6c, 0x75, 0x9d, 0x6f, 0x75, 0xe8, 0x6b, 0xfd, 0x20, 0x6b, 0xf9, 0xf2]), Buffer.from("\r\n")]));
  const subtitleId = mediaResources.add({ url: `file://${srt}` }, subtitleOwner, "subtitle");
  t.after(() => mediaResources.remove(subtitleId));
  const harness = await mount();
  t.after(harness.close);

  const text = await (await api(harness.base, `/api/subtitle/${subtitleId}?lang=cze`)).text();
  assert.match(text, /00:00:01\.000 --> 00:00:02\.000\nŽluťoučký kůň\n/);
});

test("the sources a person picks from follow the priority they set, not the instance's", async (t) => {
  const records = [
    addon("first", [], { role: "source", allowedUsers: [alice.id], resources: ["stream"] }),
    addon("second", [], { role: "source", allowedUsers: [alice.id], resources: ["stream"] }),
  ];
  // The instance lists `first` before `second`; Alice has said she wants the other way round.
  // Priority is the one setting an ordinary account owns, so a list that ignores it -- and
  // this is the list a source is actually chosen from -- makes that setting a lie.
  const hers = await mount(records, null, { viewer: alice, addonOrder: { [alice.id]: ["second", "first"] } });
  t.after(hers.close);
  const instance = await mount(records, null, { viewer: admin });
  t.after(instance.close);

  await withStubbedAddons((url) => json({ streams: [{ url: `https://cdn.example/${new URL(url).host}/movie.mp4` }] }), async () => {
    const mine = await (await api(hers.base, "/api/streams/movie/tt1")).json() as Array<{ addonKey: string }>;
    assert.deepEqual(mine.map((item) => item.addonKey), ["second", "first"]);

    // The administrator's arrows edit the instance order, so that is the one they read back.
    const theirs = await (await api(instance.base, "/api/streams/movie/tt1")).json() as Array<{ addonKey: string }>;
    assert.deepEqual(theirs.map((item) => item.addonKey), ["first", "second"]);
  });
});

test("an administrator's own stored order is not applied to what they are shown", async (t) => {
  const records = [
    addon("first", [], { role: "source", resources: ["stream"] }),
    addon("second", [], { role: "source", resources: ["stream"] }),
  ];
  // An order kept from before a promotion stays stored and is simply not applied: the arrows
  // an administrator sees edit the instance order, and reading back a personal overlay would
  // make those arrows appear to do something they do not.
  const harness = await mount(records, null, { viewer: admin, addonOrder: { [admin.id]: ["second", "first"] } });
  t.after(harness.close);

  await withStubbedAddons((url) => json({ streams: [{ url: `https://cdn.example/${new URL(url).host}/movie.mp4` }] }), async () => {
    const items = await (await api(harness.base, "/api/streams/movie/tt1")).json() as Array<{ addonKey: string }>;
    assert.deepEqual(items.map((item) => item.addonKey), ["first", "second"]);
  });
});

test("catalogs, search and streams each use their own effective order", async (t) => {
  const records = [
    addon("source-first", [], { role: "source", allowedUsers: [alice.id], resources: ["stream"] }),
    addon("source-second", [], { role: "source", allowedUsers: [alice.id], resources: ["stream"] }),
    addon("catalog-first", [{ type: "movie", id: "top", extra: [{ name: "search" }] }], { allowedUsers: [alice.id] }),
    addon("catalog-second", [{ type: "movie", id: "top", extra: [{ name: "search" }] }], { allowedUsers: [alice.id] }),
  ];
  const harness = await mount(records, null, {
    viewer: alice,
    addonOrder: { [alice.id]: ["source-second", "source-first"] },
    addonOrders: {
      catalogs: ["catalog-second", "catalog-first"],
      search: ["catalog-first", "catalog-second"],
    },
  });
  t.after(harness.close);

  const catalogs = await (await api(harness.base, "/api/catalogs")).json() as Array<{ addonKey: string }>;
  assert.deepEqual(catalogs.map((catalog) => catalog.addonKey), ["catalog-second", "catalog-first"]);

  const searchable = await (await api(harness.base, "/api/searchable")).json() as Array<{ addonKey: string }>;
  assert.deepEqual(searchable.map((catalog) => catalog.addonKey), ["catalog-first", "catalog-second"]);

  await withStubbedAddons((url) => json({ streams: [{ url: `https://cdn.example/${new URL(url).host}/movie.mp4` }] }), async () => {
    const sources = await (await api(harness.base, "/api/stream-sources/movie/tt1")).json() as Array<{ key: string }>;
    assert.deepEqual(sources.map((source) => source.key), ["source-second", "source-first"]);
  });
});

test("GET /api/catalog answers a page it already fetched from memory, but never a search or a failure", async (t) => {
  const records = [addon("pages", [{ type: "movie", id: "top", extra: [{ name: "skip" }, { name: "search" }] }])];
  const harness = await mount(records);
  t.after(harness.close);
  const asked: string[] = [];
  let failNext = false;
  let empty = false;
  await withStubbedAddons((raw) => {
    asked.push(new URL(raw).pathname);
    if (failNext) { failNext = false; return new Response("down", { status: 503 }); }
    if (empty) return json({ metas: [] });
    return json({ metas: [{ id: "tt1", type: "movie", name: "Dune" }] });
  }, async () => {
    const page = async (query: string) => api(harness.base, `/api/catalog?addon=pages&type=movie&id=top${query}`);
    assert.equal((await page("")).status, 200);
    assert.equal((await page("&skip=100")).status, 200);
    const back = await page("");
    assert.equal(back.status, 200);
    assert.deepEqual((await back.json() as Array<{ id: string }>).map((item) => item.id), ["tt1"]);
    assert.equal(asked.length, 2, "paging back to the first page asks the addon nothing");

    await page("&search=dune");
    await page("&search=dune");
    assert.equal(asked.length, 4, "a search is asked every time");

    failNext = true;
    assert.notEqual((await page("&skip=200")).status, 200);
    assert.equal((await page("&skip=200")).status, 200, "a failure is not remembered");
    assert.equal(asked.length, 6);

    empty = true;
    await page("&skip=300");
    empty = false;
    await page("&skip=300");
    assert.equal(asked.length, 8, "an empty page is asked again");
  });
});

test("GET /api/catalog does not keep a page it could not read through", async (t) => {
  const records = [addon("pages", [{ type: "movie", id: "top" }])];
  const harness = await mount(records);
  t.after(harness.close);
  let broken = true;
  await withStubbedAddons(() => {
    if (broken) { broken = false; return json({ metas: [null] }); }
    return json({ metas: [{ id: "tt1", type: "movie", name: "Dune" }] });
  }, async () => {
    const first = await api(harness.base, "/api/catalog?addon=pages&type=movie&id=top");
    assert.notEqual(first.status, 200, "a malformed answer fails");
    const second = await api(harness.base, "/api/catalog?addon=pages&type=movie&id=top");
    assert.equal(second.status, 200, "the next request asks the addon again and gets the good page");
    assert.deepEqual((await second.json() as Array<{ id: string }>).map((item) => item.id), ["tt1"]);
  });
});

test("GET /api/catalog still checks access when the page comes from memory", async (t) => {
  const records = [addon("private", [{ type: "movie", id: "top" }], { allowedUsers: [] })];
  // One cache for both, as in the server: the administrator's page is in memory when the user asks.
  const catalogPages = new CatalogPageCache();
  const admin = await mount(records, null, { catalogPages });
  t.after(admin.close);
  await withStubbedAddons(() => json({ metas: [{ id: "tt1", type: "movie", name: "Dune" }] }), async () => {
    assert.equal((await api(admin.base, "/api/catalog?addon=private&type=movie&id=top")).status, 200);
  });
  assert.equal(catalogPages.size, 1);
  const user = await mount(records, null, { viewer: alice, catalogPages });
  t.after(user.close);
  const refused = await api(user.base, "/api/catalog?addon=private&type=movie&id=top");
  assert.equal(refused.status, 400, "a user the addon is not shared with is refused, cached page or not");
});

test("GET /api/catalog forwards a dotted named extra to the fake addon", async (t) => {
  const records = [addon("named-forward", [{
    type: "movie",
    id: "example-studio",
    extra: [{ name: "studio", isRequired: true }],
  }])];
  const harness = await mount(records);
  t.after(harness.close);
  const requested: string[] = [];

  await withStubbedAddons((raw) => {
    requested.push(new URL(raw).pathname);
    return json({ metas: [] });
  }, async () => {
    const response = await api(harness.base, "/api/catalog?addon=named-forward&type=movie&id=example-studio&extra.studio=a");
    assert.equal(response.status, 200);
  });

  assert.deepEqual(requested, ["/catalog/movie/example-studio/studio=a.json"]);
});

test("GET /api/catalog caches different named extra values apart", async (t) => {
  const records = [addon("named-pages", [{
    type: "movie",
    id: "example-studio",
    extra: [{ name: "studio", isRequired: true }],
  }])];
  const harness = await mount(records);
  t.after(harness.close);
  const requested: string[] = [];

  await withStubbedAddons((raw) => {
    const url = new URL(raw);
    requested.push(url.pathname);
    const value = url.pathname.endsWith("/studio=a.json") ? "a" : "b";
    return json({ metas: [{ id: `mpa:example:${value}`, type: "movie", name: value.toUpperCase() }] });
  }, async () => {
    const page = async (value: string) => {
      const response = await api(harness.base, `/api/catalog?addon=named-pages&type=movie&id=example-studio&extra.studio=${value}`);
      assert.equal(response.status, 200);
      return (await response.json() as Array<{ name: string }>)[0]?.name;
    };

    assert.equal(await page("a"), "A");
    assert.equal(await page("b"), "B");
    assert.equal(await page("a"), "A");
  });

  assert.deepEqual(requested, [
    "/catalog/movie/example-studio/studio=a.json",
    "/catalog/movie/example-studio/studio=b.json",
  ]);
});

test("GET /api/catalog rejects undeclared, missing pinned and excess named extras without asking the addon", async (t) => {
  const records = [addon("named-invalid", [
    {
      type: "movie",
      id: "pinned",
      extra: [{ name: "studio", isRequired: true }],
    },
    {
      type: "movie",
      id: "many",
      extra: [{ name: "studio" }, { name: "country" }, { name: "year" }],
    },
  ])];
  const harness = await mount(records);
  t.after(harness.close);
  let requests = 0;

  await withStubbedAddons(() => {
    requests += 1;
    return json({ metas: [] });
  }, async () => {
    for (const pathname of [
      "/api/catalog?addon=named-invalid&type=movie&id=many&extra.unknown=a",
      "/api/catalog?addon=named-invalid&type=movie&id=pinned",
      "/api/catalog?addon=named-invalid&type=movie&id=many&extra.studio=a&extra.country=b&extra.year=2020",
    ]) {
      assert.equal((await api(harness.base, pathname)).status, 400, pathname);
    }
  });

  assert.equal(requests, 0);
});

test("X-Artwork: proxied rewrites catalogue, meta and extras pictures while secure mode is off", async (t) => {
  clearTitleExtrasCache();
  const poster = "https://posters.example/film.jpg";
  const related = "https://posters.example/related.jpg";
  const record = offlineRelatedAddon("art");
  const listed = await mount([record]);
  const described = await mount([record], null, { cachedMeta: async () => ({ id: "tt1", type: "movie", name: "Film", poster }) });
  const extrasHarness = await mount([record], null, { cachedMeta: cachedMetadataLookup([record]).lookup });
  configureSecureMode(() => false);
  t.after(async () => {
    configureSecureMode(() => true);
    clearTitleExtrasCache();
    await listed.close();
    await described.close();
    await extrasHarness.close();
  });
  const ask = (base: string, path: string, artwork?: string) => api(base, path, { headers: artwork ? { "x-artwork": artwork } : {} });
  const idOf = (link: string) => link.slice("/api/image/".length);

  await withStubbedAddons((raw) => {
    const url = new URL(raw);
    if (url.hostname === "art.example" && url.pathname === "/catalog/movie/top.json") {
      return json({ metas: [{ id: "tt1", type: "movie", name: "Film", poster }] });
    }
    if (url.hostname === "art.example" && url.pathname.startsWith("/meta/movie/")) {
      return json({ meta: {
        id: "mpa:test:1", type: "movie", name: "Opaque",
        stremioOffline: { v: 1, related: [{ type: "movie", id: "mpa:test:2", name: "Second", poster: related }] },
      } });
    }
    throw new Error(`Unexpected request ${raw}`);
  }, async () => {
    const plain = await ask(listed.base, "/api/catalog?addon=art&type=movie&id=top");
    const plainText = await plain.text();
    assert.equal(plain.status, 200);
    assert.equal(plainText.includes(poster), true);
    assert.equal(plainText.includes("/api/image/"), false);
    assert.equal(await (await ask(listed.base, "/api/catalog?addon=art&type=movie&id=top")).text(), plainText);
    const proxied = await (await ask(listed.base, "/api/catalog?addon=art&type=movie&id=top", "proxied")).json() as Array<{ poster?: string }>;
    assert.match(proxied[0]?.poster ?? "", /^\/api\/image\//);
    assert.equal(images.source(idOf(proxied[0]!.poster!)), poster);
    assert.equal(await (await ask(listed.base, "/api/catalog?addon=art&type=movie&id=top", "yes")).text(), plainText);
    assert.equal(await (await ask(listed.base, "/api/catalog?addon=art&type=movie&id=top")).text(), plainText);

    const metaPath = "/api/meta/movie/tt1";
    const plainMeta = await (await ask(described.base, metaPath)).text();
    assert.equal(plainMeta.includes(poster), true);
    const meta = await (await ask(described.base, metaPath, "proxied")).json() as { poster?: string };
    assert.match(meta.poster ?? "", /^\/api\/image\//);
    assert.equal(images.source(idOf(meta.poster!)), poster);
    assert.equal(await (await ask(described.base, metaPath)).text(), plainMeta);

    const extrasPath = "/api/meta/movie/mpa:test:1/extras?language=en";
    const plainExtras = await (await ask(extrasHarness.base, extrasPath)).text();
    assert.equal(plainExtras.includes(related), true);
    const extras = await (await ask(extrasHarness.base, extrasPath, "proxied")).json() as { related: Array<{ poster?: string }> };
    assert.match(extras.related[0]?.poster ?? "", /^\/api\/image\//);
    assert.equal(images.source(idOf(extras.related[0]!.poster!)), related);
    assert.equal(await (await ask(extrasHarness.base, extrasPath)).text(), plainExtras);
  });
});
