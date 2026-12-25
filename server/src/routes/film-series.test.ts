import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import { artworkRequests, ImageProxy } from "../images.js";
import type { FetchLike } from "../debrid.js";
import type { PendingAdmissionOutcome, PendingAdmissionRequest } from "../downloads.js";
import { clearFilmSeriesCache } from "../film-series.js";
import { messageKeyOf } from "../errors.js";
import type { LibraryRecord } from "../libraries.js";
import { defaultDownloadSettings } from "../naming.js";
import { RULE_PRESETS, SOURCE_PROFILE_IDS } from "../source-profiles.js";
import { defaultPrefs, type Store } from "../store.js";
import { MediaServerError } from "../media-server-types.js";
import { configureSecureMode } from "../secure.js";
import { clearTmdbCache } from "../tmdb.js";
import { emptyUserData, type UserData, type UserRecord } from "../users.js";
import { registerFilmSeriesRoutes, type FilmSeriesRouteDeps } from "./film-series.js";

interface Harness {
  base: string;
  data: UserData;
  batches: PendingAdmissionRequest[][];
  setViewer(viewer: UserRecord): void;
  close(): Promise<void>;
}

const alice = {
  id: "usr_00000002",
  username: "alice",
  role: "user",
  permissions: { downloadToLibrary: true, downloadToDevice: true },
} as unknown as UserRecord;
const denied = { ...alice, permissions: { downloadToLibrary: false, downloadToDevice: true } } as UserRecord;
const child = { ...alice, child: true } as UserRecord;

const films = {
  id: "lib_films", name: "Films", type: "movie", root: "/films", enabled: true, order: 0,
  addedAt: "2026-01-01T00:00:00.000Z", writeArtwork: true, visibleTo: [alice.id],
} as unknown as LibraryRecord;
const balanced = RULE_PRESETS.find((preset) => preset.id === SOURCE_PROFILE_IDS.balanced)!;
const byRules = { profile: { profileId: balanced.id, revision: 1 } };

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const clear = () => {
  clearFilmSeriesCache();
  clearTmdbCache();
};

async function mount(options: {
  apiKey?: string;
  fetchImpl: FetchLike;
  data?: UserData;
  localBindings?: Array<{ tmdbId: number; grantedTo: string[] }>;
  visible?: FilmSeriesRouteDeps["remote"]["visibleLibraries"];
  matching?: FilmSeriesRouteDeps["remote"]["matchingItems"];
  movieIds?: FilmSeriesRouteDeps["remote"]["movieIds"];
  unaskable?: boolean;
  now?: () => number;
  viewer?: UserRecord;
  imageProxy?: FilmSeriesRouteDeps["imageProxy"];
  /** Read again on every call, so a test can let a film reach the queue meanwhile. */
  active?: () => Map<string, "queued" | "downloading" | "landed">;
  outcomeOf?: (request: PendingAdmissionRequest) => "queued" | "alreadyQueued" | "presentLocally" | "unresolved";
  cachedMeta?: FilmSeriesRouteDeps["cachedMeta"];
}): Promise<Harness> {
  const data = options.data ?? emptyUserData();
  const held = { viewer: options.viewer ?? alice };
  const batches: PendingAdmissionRequest[][] = [];
  const store = {
    settings: () => ({ tmdbApiKey: options.apiKey }),
    addons: () => [{ key: "source-addon", enabled: true, role: "source", allowedUsers: [alice.id], manifest: { id: "source-addon", name: "Source", resources: [{ name: "stream" }] }, downloadSettings: defaultDownloadSettings() }],
    libraries: () => [films],
    users: () => [held.viewer],
    mediaConnections: () => [],
    remoteLibraries: () => [],
    prefs: () => ({ ...defaultPrefs(), uiLanguage: "en", audioLanguage: "en", subtitleLanguage: "en" }),
    userData: () => data,
    sourceProfiles: () => [{ id: balanced.id, revision: 1, template: balanced.template, nameKey: balanced.nameKey, parameters: balanced.rules, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" }],
  } as unknown as Store;
  const deps: FilmSeriesRouteDeps = {
    store,
    currentUser: () => held.viewer,
    queue: {
      activeFilms: () => options.active?.() ?? new Map(),
      admitPendingBatch: async (requests) => {
        batches.push(requests);
        return requests.map((request) => {
          const outcome = options.outcomeOf?.(request) ?? "queued";
          return (outcome === "queued" ? { outcome, job: { id: "job-1" } } : { outcome }) as PendingAdmissionOutcome;
        });
      },
    },
    posterOf: (value) => value ? String(value) : undefined,
    nestedHidden: () => false,
    defaultDownloadLibrary: () => films,
    cachedMeta: options.cachedMeta ?? (async () => null),
    requireAccess: () => undefined,
    prefsOf: () => defaultPrefs(),
    dataOf: () => data,
    ownedTitles: (viewer) => new Set((options.localBindings ?? [])
      .filter((binding) => binding.grantedTo.includes(viewer.id))
      .map((binding) => `movie:${binding.tmdbId}`)),
    authorityOf: () => ({ actor: { id: alice.id, secret: "secret" }, assertCurrent: () => undefined }),
    remote: {
      visibleLibraries: options.visible ?? (async () => []),
      matchingItems: options.matching ?? (async () => []),
      movieIds: options.movieIds ?? (async () => undefined),
      hasUnaskableFilms: () => options.unaskable ?? false,
    },
    imageProxy: options.imageProxy ?? { rewriteFilmSeries: (response) => response },
    fetchImpl: options.fetchImpl,
    ...(options.now ? { now: options.now } : {}),
  };
  const app = express();
  app.use(express.json());
  app.use(artworkRequests);
  registerFilmSeriesRoutes(app, deps);
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : 400;
    res.status(status).json({ error: error instanceof Error ? error.message : String(error), messageKey: messageKeyOf(error) });
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    data,
    batches,
    setViewer: (viewer) => { held.viewer = viewer; },
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const seriesFetch: FetchLike = async (url) => {
  if (url.includes("/find/")) return json({ movie_results: [{ id: 105 }], tv_results: [] });
  if (url.includes("/movie/105")) return json({ belongs_to_collection: { id: 314 } });
  if (url.includes("/collection/314")) {
    return json({
      id: 314,
      name: "Back to the Future Collection",
      poster_path: "/collection.jpg",
      backdrop_path: "/backdrop.jpg",
      parts: [
        { id: 105, media_type: "movie", title: "Back to the Future", release_date: "1985-07-03", poster_path: "/one.jpg" },
        { id: 165, media_type: "movie", title: "Part II", release_date: "1989-11-22", poster_path: "/two.jpg" },
        { id: 196, media_type: "movie", title: "Part III", release_date: "1990-05-25", poster_path: "/three.jpg" },
      ],
    });
  }
  if (url.includes("/external_ids")) {
    const id = /\/movie\/(\d+)\/external_ids/.exec(url)?.[1];
    const imdb = { "105": "tt0088763", "165": "tt0096874", "196": "tt0099088" }[id ?? ""];
    return json({ imdb_id: imdb });
  }
  return json({}, 404);
};

type SeriesBody = {
  series: null | {
    name: string;
    partial?: true;
    parts: Array<{
      tmdbId: number;
      id?: string;
      available: string[];
      availabilityUnknown?: true;
      watched: boolean;
    }>;
  };
};

test("an adult gets series parts with local and remote availability and watched state", async (t) => {
  clear();
  t.after(clear);
  const data = emptyUserData();
  data.watchedTitles = { "movie:tt0088763": { finishedAt: "2026-01-01T00:00:00.000Z" } };
  data.remoteMedia = {
    record: { title: { type: "movie", id: "tt0096874" }, watched: true },
  };
  const harness = await mount({
    apiKey: "test-key",
    fetchImpl: seriesFetch,
    data,
    localBindings: [
      { tmdbId: 105, grantedTo: [alice.id] },
      { tmdbId: 165, grantedTo: ["usr_other"] },
    ],
    visible: async () => [{
      id: "rlib_jellyfin", connectionId: "conn", remoteId: "1", name: "Films", type: "movie",
      enabled: true, order: 0, showOnHome: true, showInContinueWatching: true,
      browseMode: "titles", mosaic: true, showInFavorites: true, showInSearch: true,
      capabilities: { rename: false, move: false, delete: false, identify: false, writeArtwork: false, downloadToLibrary: false, downloadToDevice: false },
      provider: "jellyfin",
    }],
    matching: async (_authority, _libraryId, _type, catalogId) => catalogId === "tt0096874" ? [{}] : [],
  });
  t.after(harness.close);

  const response = await fetch(`${harness.base}/api/meta/movie/tt0088763/film-series`);
  assert.equal(response.status, 200);
  const body = await response.json() as SeriesBody;
  assert.equal(body.series?.name, "Back to the Future Collection");
  assert.deepEqual(body.series?.parts.map((part) => ({
    id: part.id,
    available: part.available,
    watched: part.watched,
  })), [
    { id: "tt0088763", available: ["local"], watched: true },
    { id: "tt0096874", available: ["jellyfin"], watched: true },
    { id: "tt0099088", available: [], watched: false },
  ]);
});

test("a remote library failure marks the part unknown while the route still succeeds", async (t) => {
  clear();
  t.after(clear);
  // An account whose stored data predates watched films has no `watchedTitles` at all.
  const data = emptyUserData() as Partial<UserData>;
  delete data.watchedTitles;
  const harness = await mount({
    apiKey: "test-key",
    fetchImpl: seriesFetch,
    data: data as UserData,
    visible: async () => [{
      id: "rlib_emby", connectionId: "conn", remoteId: "1", name: "Films", type: "mixed",
      enabled: true, order: 0, showOnHome: true, showInContinueWatching: true,
      browseMode: "folders", mosaic: true, showInFavorites: true, showInSearch: true,
      capabilities: { rename: false, move: false, delete: false, identify: false, writeArtwork: false, downloadToLibrary: false, downloadToDevice: false },
      provider: "emby",
    }],
    matching: async (_authority, _libraryId, _type, catalogId) => {
      if (catalogId === "tt0099088") throw new Error("the library is offline");
      return catalogId === "tt0096874" ? [{}] : [];
    },
  });
  t.after(harness.close);

  const response = await fetch(`${harness.base}/api/meta/movie/tt0088763/film-series`);
  assert.equal(response.status, 200);
  const body = await response.json() as SeriesBody;
  assert.equal(body.series?.partial, true);
  const third = body.series?.parts.find((part) => part.id === "tt0099088");
  assert.equal(third?.availabilityUnknown, true);
});

test("a part is found by its TMDB id when its IMDb id is missing or not on the server", async (t) => {
  clear();
  t.after(clear);
  // Part II's IMDb lookup fails; Part III has an IMDb id the server's item does not carry.
  const fetchImpl: FetchLike = async (url) => {
    if (url.includes("/movie/165/external_ids")) return json({}, 503);
    return seriesFetch(url);
  };
  const asked: string[] = [];
  const harness = await mount({
    apiKey: "test-key",
    fetchImpl,
    visible: async () => [{
      id: "rlib_emby", connectionId: "conn", remoteId: "1", name: "Films", type: "movie",
      enabled: true, order: 0, showOnHome: true, showInContinueWatching: true,
      browseMode: "titles", mosaic: true, showInFavorites: true, showInSearch: true,
      capabilities: { rename: false, move: false, delete: false, identify: false, writeArtwork: false, downloadToLibrary: false, downloadToDevice: false },
      provider: "emby",
    }],
    // The remote items carry only TMDB ids.
    matching: async (_authority, _libraryId, _type, catalogId) => {
      asked.push(catalogId);
      return catalogId === "tmdb:165" || catalogId === "tmdb:196" ? [{}] : [];
    },
  });
  t.after(harness.close);

  const response = await fetch(`${harness.base}/api/meta/movie/tt0088763/film-series`);
  assert.equal(response.status, 200);
  const body = await response.json() as SeriesBody;
  assert.deepEqual(body.series?.parts.map((part) => ({ id: part.id, available: part.available })), [
    { id: "tt0088763", available: [] },
    { id: undefined, available: ["emby"] },
    { id: "tt0099088", available: ["emby"] },
  ]);
  assert.ok(!asked.includes("undefined"), "a part without an IMDb id is never asked by a blank id");
  assert.equal(asked.filter((id) => id === "tt0099088").length, 1, "the IMDb id is asked first");
});

test("a media server that fails is asked once per opening and not again for a minute", async (t) => {
  clear();
  t.after(clear);
  let clock = Date.UTC(2026, 11, 4, 12);
  let calls = 0;
  const harness = await mount({
    apiKey: "test-key",
    fetchImpl: seriesFetch,
    now: () => clock,
    visible: async () => [{
      id: "rlib_down", connectionId: "conn", remoteId: "1", name: "Films", type: "movie",
      enabled: true, order: 0, showOnHome: true, showInContinueWatching: true,
      browseMode: "titles", mosaic: true, showInFavorites: true, showInSearch: true,
      capabilities: { rename: false, move: false, delete: false, identify: false, writeArtwork: false, downloadToLibrary: false, downloadToDevice: false },
      provider: "jellyfin",
    }],
    matching: async () => {
      calls += 1;
      throw new Error("connection refused");
    },
  });
  t.after(harness.close);
  const open = async () => {
    const body = await (await fetch(`${harness.base}/api/meta/movie/tt0088763/film-series`)).json() as SeriesBody;
    assert.deepEqual(body.series?.parts.map((part) => part.availabilityUnknown), [true, true, true]);
  };

  await open();
  // Two workers may both be in flight when the first failure lands; never one per part.
  assert.ok(calls <= 2, `asked ${calls} times for three parts`);
  const afterFirst = calls;
  clock += 59_000;
  await open();
  assert.equal(calls, afterFirst, "a server that failed a moment ago is not asked again");
  clock += 2_000;
  await open();
  assert.ok(calls > afterFirst, "after a minute the server is asked again");
});

test("one film the media server cannot read does not pause the rest of its library", async (t) => {
  clear();
  t.after(clear);
  const harness = await mount({
    apiKey: "test-key",
    fetchImpl: seriesFetch,
    visible: async () => [{
      id: "rlib_one_gone", connectionId: "conn", remoteId: "1", name: "Films", type: "movie",
      enabled: true, order: 0, showOnHome: true, showInContinueWatching: true,
      browseMode: "titles", mosaic: true, showInFavorites: true, showInSearch: true,
      capabilities: { rename: false, move: false, delete: false, identify: false, writeArtwork: false, downloadToLibrary: false, downloadToDevice: false },
      provider: "jellyfin",
    }],
    matching: async (_authority, _libraryId, _type, catalogId) => {
      // The first film was deleted between the search and its detail; the server itself is fine.
      if (catalogId === "tt0088763" || catalogId === "tmdb:105") throw new MediaServerError("not-found", "gone");
      // The second film answers after the failure, so the third is taken up only once it landed.
      if (catalogId === "tt0096874") await new Promise((resolve) => setTimeout(resolve, 20));
      return [{}];
    },
  });
  t.after(harness.close);

  const body = await (await fetch(`${harness.base}/api/meta/movie/tt0088763/film-series`)).json() as SeriesBody;
  assert.deepEqual(body.series?.parts.map((part) => ({ id: part.id, available: part.available, unknown: part.availabilityUnknown })), [
    { id: "tt0088763", available: [], unknown: true },
    { id: "tt0096874", available: ["jellyfin"], unknown: undefined },
    { id: "tt0099088", available: ["jellyfin"], unknown: undefined },
  ]);
});

test("a missing key, a series and a film without a collection answer series null", async (t) => {
  clear();
  t.after(clear);
  const noKey = await mount({ fetchImpl: seriesFetch });
  t.after(noKey.close);
  assert.deepEqual(await (await fetch(`${noKey.base}/api/meta/movie/tt0088763/film-series`)).json(), { series: null });

  const noCollection: FetchLike = async (url) => {
    if (url.includes("/find/")) return json({ movie_results: [{ id: 7 }], tv_results: [] });
    if (url.includes("/movie/7")) return json({});
    return json({}, 404);
  };
  const harness = await mount({ apiKey: "test-key", fetchImpl: noCollection });
  t.after(harness.close);
  assert.deepEqual(await (await fetch(`${harness.base}/api/meta/series/tt1/film-series`)).json(), { series: null });
  assert.deepEqual(await (await fetch(`${harness.base}/api/meta/movie/tt2/film-series`)).json(), { series: null });
});

const post = (base: string, body: unknown) => fetch(`${base}/api/downloads/film-series`, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});
const answerOf = async (response: Response) => {
  const text = await response.text();
  assert.equal(response.status, 201, text);
  return JSON.parse(text) as { added: number; skipped: number; results: Array<{ tmdbId: number; outcome: string }> };
};

test("the confirmed missing films are queued by the rules in one write, named as their own detail names them", async (t) => {
  clear();
  t.after(clear);
  const harness = await mount({
    apiKey: "test-key",
    fetchImpl: seriesFetch,
    localBindings: [{ tmdbId: 105, grantedTo: [alice.id] }],
    cachedMeta: async (_type, id) => id === "tt0096874"
      ? { id, type: "movie", name: "Back to the Future Part II", releaseInfo: "1989", poster: "https://art.example/two.jpg", background: "https://art.example/two-wide.jpg", language: "English" }
      : null,
  });
  t.after(harness.close);

  const answer = await answerOf(await post(harness.base, { id: "tt0088763", parts: [165, 196, 165], selection: byRules }));
  assert.deepEqual(answer, { added: 2, skipped: 0, results: [{ tmdbId: 165, outcome: "queued" }, { tmdbId: 196, outcome: "queued" }] });
  assert.equal(harness.batches.length, 1);
  const [second, third] = harness.batches[0]!;
  assert.deepEqual(second?.media, {
    kind: "movie", title: "Back to the Future Part II", id: "tt0096874", metaType: "movie",
    poster: "https://art.example/two.jpg", background: "https://art.example/two-wide.jpg", year: 1989,
  });
  assert.equal(second?.source.type, "movie");
  assert.equal(second?.source.videoId, "tt0096874");
  assert.deepEqual(second?.source.selection?.addonKeys, ["source-addon"]);
  assert.ok(second?.sourceAdmissionInput);
  // Without catalogue metadata the series' own facts name the film.
  assert.equal(third?.media?.title, "Part III");
  assert.equal(third?.media?.year, 1990);
});

test("a film that is owned, unknown, unreleased, without an id, queued or not in the series is never queued", async (t) => {
  clear();
  t.after(clear);
  const parts = [105, 201, 202, 203, 204, 205];
  const fetchImpl: FetchLike = async (url) => {
    if (url.includes("/collection/314")) {
      return json({
        id: 314,
        name: "Collection",
        parts: parts.map((id) => ({ id, media_type: "movie", title: `Film ${id}`, release_date: id === 202 ? "2999-01-01" : "2000-01-01" })),
      });
    }
    const id = Number(/\/movie\/(\d+)\/external_ids/.exec(url)?.[1]);
    if (id) return json({ imdb_id: id === 203 ? null : `tt9000${id}` });
    return seriesFetch(url);
  };
  const harness = await mount({
    apiKey: "test-key",
    fetchImpl,
    localBindings: [{ tmdbId: 105, grantedTo: [alice.id] }],
    active: () => new Map([["tt9000204", "queued"]]),
    visible: async () => [{
      id: "rlib_films", connectionId: "conn", remoteId: "1", name: "Films", type: "movie",
      enabled: true, order: 0, showOnHome: true, showInContinueWatching: true,
      browseMode: "titles", mosaic: true, showInFavorites: true, showInSearch: true,
      capabilities: { rename: false, move: false, delete: false, identify: false, writeArtwork: false, downloadToLibrary: false, downloadToDevice: false },
      provider: "jellyfin",
    }],
    matching: async (_authority, _libraryId, _type, catalogId) => {
      if (catalogId === "tt9000201" || catalogId === "tmdb:201") throw new MediaServerError("not-found", "gone");
      return [];
    },
  });
  t.after(harness.close);

  const answer = await answerOf(await post(harness.base, { id: "tt0088763", parts: [...parts, 999], selection: byRules }));
  assert.deepEqual(answer.results, [
    { tmdbId: 105, outcome: "presentLocally" },
    { tmdbId: 201, outcome: "unknown" },
    { tmdbId: 202, outcome: "unreleased" },
    { tmdbId: 203, outcome: "unidentified" },
    { tmdbId: 204, outcome: "alreadyQueued" },
    { tmdbId: 205, outcome: "queued" },
    { tmdbId: 999, outcome: "invalid" },
  ]);
  assert.deepEqual(harness.batches.map((batch) => batch.map((request) => request.source.videoId)), [["tt9000205"]]);
});

test("a film queued while the request ran is not queued twice", async (t) => {
  clear();
  t.after(clear);
  const active = new Map<string, "queued" | "downloading">();
  const harness = await mount({
    apiKey: "test-key",
    fetchImpl: seriesFetch,
    active: () => active,
    cachedMeta: async (_type, id) => { if (id === "tt0096874") active.set(id, "queued"); return null; },
    outcomeOf: (request) => request.source.videoId === "tt0099088" ? "unresolved" : "queued",
  });
  t.after(harness.close);
  const answer = await answerOf(await post(harness.base, { id: "tt0088763", parts: [165, 196], selection: byRules }));
  assert.deepEqual(answer, { added: 0, skipped: 2, results: [{ tmdbId: 165, outcome: "alreadyQueued" }, { tmdbId: 196, outcome: "unresolved" }] });
});

test("an account that may not download, a child and a right withdrawn meanwhile queue nothing", async (t) => {
  clear();
  t.after(clear);
  const holder: { harness?: Harness } = {};
  const harness = await mount({
    apiKey: "test-key",
    fetchImpl: seriesFetch,
    cachedMeta: async () => { holder.harness?.setViewer(denied); return null; },
  });
  holder.harness = harness;
  t.after(harness.close);
  const body = { id: "tt0088763", parts: [165], selection: byRules };
  for (const viewer of [denied, child, alice]) {
    harness.setViewer(viewer);
    assert.equal((await post(harness.base, body)).status, 403);
  }
  assert.deepEqual(harness.batches, []);
});

test("a film series download needs rules and a list of films, and says when the series cannot be read", async (t) => {
  clear();
  t.after(clear);
  const harness = await mount({ apiKey: "test-key", fetchImpl: async () => json({}, 503) });
  t.after(harness.close);
  const refusal = async (body: unknown) => {
    const response = await post(harness.base, body);
    return [response.status, (await response.json() as { messageKey?: string }).messageKey];
  };
  assert.deepEqual(await refusal({ id: "tt0088763", parts: [], selection: byRules }), [400, "err.invalidRequest"]);
  assert.deepEqual(await refusal({ id: "tt0088763", parts: ["165"], selection: byRules }), [400, "err.invalidRequest"]);
  assert.deepEqual(await refusal({ id: "tt0088763", parts: [165], selection: { addonKeys: ["source-addon"] } }), [400, "err.invalidSourceProfileReference"]);
  assert.deepEqual(await refusal({ id: "tt0088763", parts: [165], selection: byRules }), [503, "err.filmSeriesUnavailable"]);
  assert.deepEqual(harness.batches, []);
});

const jellyfin: FilmSeriesRouteDeps["remote"]["visibleLibraries"] = async () => [{
  id: "rlib_films", connectionId: "conn", remoteId: "1", name: "Films", type: "movie",
  enabled: true, order: 0, showOnHome: true, showInContinueWatching: true,
  browseMode: "titles", mosaic: true, showInFavorites: true, showInSearch: true,
  capabilities: { rename: false, move: false, delete: false, identify: false, writeArtwork: false, downloadToLibrary: false, downloadToDevice: false },
  provider: "jellyfin",
}];
type DownloadParts = Array<{ tmdbId: number; available: string[]; availabilityUnknown?: true; downloadable?: true; download?: string }>;
const partsOf = async (base: string) =>
  ((await (await fetch(`${base}/api/meta/movie/tt0088763/film-series`)).json()) as { series: { parts: DownloadParts } }).series.parts;

test("a Jellyfin library is asked for all its film ids, because an empty match proves nothing there", async (t) => {
  clear();
  t.after(clear);
  let reads = 0;
  const harness = await mount({
    apiKey: "test-key",
    fetchImpl: seriesFetch,
    visible: jellyfin,
    movieIds: async () => { reads += 1; return new Set(["imdb:tt0088763", "tmdb:165"]); },
  });
  t.after(harness.close);
  const parts = await partsOf(harness.base);
  assert.deepEqual(parts.map((part) => [part.tmdbId, part.available, part.downloadable]), [
    [105, ["jellyfin"], undefined],
    [165, ["jellyfin"], undefined],
    [196, [], true],
  ]);
  assert.equal(reads, 1, "one read of the library serves every part");
  await partsOf(harness.base);
  assert.equal(reads, 1, "and the next opening");
});

test("a film added to a media server since the detail was opened is not queued", async (t) => {
  clear();
  t.after(clear);
  for (const kind of ["ids", "match", "plex"] as const) {
    let added = false;
    const harness = await mount({
      apiKey: "test-key",
      fetchImpl: seriesFetch,
      visible: async (...args) => (await jellyfin(...args)).map((library) => ({ ...library, provider: kind === "plex" ? "plex" : "jellyfin" })),
      ...(kind === "plex"
        // Plex answers from its warm index unless it is given a name.
        ? { matching: async (_authority, _library, _type, id, _signal, name) => added && name && id === "tt0096874" ? [{}] : [] }
        : kind === "ids"
        ? { movieIds: async () => new Set(added ? ["imdb:tt0096874"] : []) }
        : { matching: async (_authority, _library, _type, id) => added && id === "tt0096874" ? [{}] : [] }),
    });
    t.after(harness.close);
    assert.equal((await partsOf(harness.base))[1]!.downloadable, true);
    added = true;
    const answer = await answerOf(await post(harness.base, { id: "tt0088763", parts: [165, 196], selection: byRules }));
    assert.deepEqual(answer.results, [{ tmdbId: 165, outcome: "presentLocally" }, { tmdbId: 196, outcome: "queued" }], kind);
  }
});

test("a granted media-server library that cannot be asked leaves nothing to offer", async (t) => {
  clear();
  t.after(clear);
  const harness = await mount({ apiKey: "test-key", fetchImpl: seriesFetch, unaskable: true });
  t.after(harness.close);
  const parts = await partsOf(harness.base);
  assert.deepEqual(parts.map((part) => [part.availabilityUnknown, part.downloadable]), [[true, undefined], [true, undefined], [true, undefined]]);
});

test("a film whose file has just landed counts as in the library", async (t) => {
  clear();
  t.after(clear);
  const harness = await mount({ apiKey: "test-key", fetchImpl: seriesFetch, active: () => new Map([["tt0096874", "landed"]]) });
  t.after(harness.close);
  const part = (await partsOf(harness.base))[1]!;
  assert.deepEqual([part.available, part.download, part.downloadable], [["local"], undefined, undefined]);
  const answer = await answerOf(await post(harness.base, { id: "tt0088763", parts: [165], selection: byRules }));
  assert.deepEqual(answer.results, [{ tmdbId: 165, outcome: "presentLocally" }]);
});

test("X-Artwork: proxied rewrites a film series poster while secure mode is off", async (t) => {
  clear();
  const directory = await mkdtemp(path.join(os.tmpdir(), "stremio-film-art-"));
  const proxy = new ImageProxy(directory);
  configureSecureMode(() => false);
  t.after(async () => {
    configureSecureMode(() => true);
    clear();
    await rm(directory, { recursive: true, force: true });
  });
  const harness = await mount({ apiKey: "test-key", fetchImpl: seriesFetch, imageProxy: proxy });
  t.after(harness.close);
  const ask = (artwork?: string) => fetch(`${harness.base}/api/meta/movie/tt0088763/film-series`, {
    headers: artwork ? { "x-artwork": artwork } : {},
  });
  const first = await (await ask()).text();
  assert.equal(first.includes("https://image.tmdb.org/"), true);
  assert.equal(first.includes("/api/image/"), false);
  assert.equal(await (await ask()).text(), first);
  const body = await (await ask("proxied")).json() as { series: { poster?: string; backdrop?: string; parts: Array<{ poster?: string }> } };
  for (const link of [body.series.poster, body.series.backdrop, ...body.series.parts.map((part) => part.poster)]) {
    assert.match(link ?? "", /^\/api\/image\//);
    assert.match(proxy.source(link!.slice("/api/image/".length)) ?? "", /^https:\/\/image\.tmdb\.org\//);
  }
  assert.equal(await (await ask("token")).text(), first);
  assert.equal(await (await ask()).text(), first);
});
