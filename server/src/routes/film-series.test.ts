import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import test from "node:test";
import express from "express";
import type { FetchLike } from "../debrid.js";
import { clearFilmSeriesCache } from "../film-series.js";
import { messageKeyOf } from "../errors.js";
import { defaultPrefs, type Store } from "../store.js";
import { MediaServerError } from "../media-server-types.js";
import { clearTmdbCache } from "../tmdb.js";
import { emptyUserData, type UserData, type UserRecord } from "../users.js";
import { registerFilmSeriesRoutes, type FilmSeriesRouteDeps } from "./film-series.js";

interface Harness {
  base: string;
  data: UserData;
  close(): Promise<void>;
}

const alice = {
  id: "usr_00000002",
  username: "alice",
  role: "user",
} as unknown as UserRecord;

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
  now?: () => number;
}): Promise<Harness> {
  const data = options.data ?? emptyUserData();
  const store = {
    settings: () => ({ tmdbApiKey: options.apiKey }),
  } as unknown as Store;
  const deps: FilmSeriesRouteDeps = {
    store,
    currentUser: () => alice,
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
    },
    imageProxy: { rewriteFilmSeries: (response) => response },
    fetchImpl: options.fetchImpl,
    ...(options.now ? { now: options.now } : {}),
  };
  const app = express();
  app.use(express.json());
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
