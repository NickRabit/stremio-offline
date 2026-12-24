import assert from "node:assert/strict";
import test from "node:test";
import type { FetchLike } from "./debrid.js";
import { FilmSeriesMembers } from "./film-series-members.js";
import { clearFilmSeriesCache, composeFilmSeries, filmSeries } from "./film-series.js";
import { clearTmdbCache } from "./tmdb.js";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const source = {
  id: 314,
  name: "Back to the Future Collection",
  posterPath: "/collection.jpg",
  backdropPath: "/backdrop.jpg",
  parts: [
    { tmdbId: 3, name: "Undated" },
    { tmdbId: 2, name: "Same day later name", releaseDate: "2026-12-04" },
    { tmdbId: 1, name: "Same day first name", releaseDate: "2026-12-04" },
    { tmdbId: 4, name: "Future", releaseDate: "2026-12-05" },
  ],
};

test("film series parts are ordered by release date and undated last", () => {
  const now = new Date(2026, 11, 4, 12, 0, 0).getTime();
  const result = composeFilmSeries(source, {
    currentTmdbId: 2,
    now,
    owned: new Set(),
    remoteAvailable: new Map(),
    availabilityUnknown: new Set(),
    watched: () => false,
  });

  assert.deepEqual(result.parts.map((part) => part.name), [
    "Same day first name",
    "Same day later name",
    "Future",
    "Undated",
  ]);
  assert.deepEqual(result.parts.map((part) => part.released), [true, true, false, false]);
  assert.equal(result.parts[1]?.current, true);
  assert.equal(result.backdrop, "https://image.tmdb.org/t/p/w1280/backdrop.jpg");
});

test("only a released part confirmed absent and not on its way may be offered for download", () => {
  const part = (tmdbId: number, extra: object = {}) => ({ tmdbId, id: `tt000000${tmdbId}`, name: `Part ${tmdbId}`, releaseDate: "2020-01-01", ...extra });
  const result = composeFilmSeries({
    id: 1,
    name: "Collection",
    parts: [
      part(1),
      part(2),
      part(3),
      part(4),
      part(5, { releaseDate: "2027-01-01" }),
      part(6, { id: undefined }),
      part(7, { id: undefined, idUnknown: true }),
      part(8),
      part(9, { id: undefined, idUnknown: true }),
    ],
  }, {
    currentTmdbId: 1,
    now: Date.UTC(2026, 11, 4, 12),
    owned: new Set(["movie:2", "movie:9"]),
    remoteAvailable: new Map([[3, ["jellyfin"]]]),
    availabilityUnknown: new Set([4]),
    watched: () => false,
    downloads: new Map([["tt0000008", "downloading"]]),
  });
  assert.deepEqual(result.parts.map((entry) => [entry.tmdbId, entry.downloadable ?? false, entry.availabilityUnknown ?? false, entry.download]), [
    [1, true, false, undefined],
    [2, false, false, undefined],
    [3, false, false, undefined],
    [4, false, true, undefined],
    [6, false, false, undefined],
    // A failed id lookup may hide a copy bound by the IMDb id, so it is not called missing.
    [7, false, true, undefined],
    [8, false, false, "downloading"],
    [9, false, false, undefined],
    [5, false, false, undefined],
  ]);
  assert.equal(result.partial, true);
});

test("concurrent film series requests share the membership and collection reads", async () => {
  clearFilmSeriesCache();
  clearTmdbCache();
  let movieCalls = 0;
  let collectionCalls = 0;
  let externalCalls = 0;
  const fetchImpl: FetchLike = async (url) => {
    if (new URL(url).pathname === "/3/movie/105") {
      movieCalls += 1;
      return json({ belongs_to_collection: { id: 314 } });
    }
    if (url.includes("/collection/314")) {
      collectionCalls += 1;
      return json({
        id: 314,
        name: "Collection",
        parts: [
          { id: 105, media_type: "movie", title: "One", release_date: "1985-07-03" },
          { id: 165, media_type: "movie", title: "Two", release_date: "1989-11-22" },
        ],
      });
    }
    externalCalls += 1;
    return json({ imdb_id: url.includes("/movie/105/") ? "tt0088763" : "tt0096874" });
  };
  const deps = { tmdb: { apiKey: "test-key", language: "en" }, fetchImpl };
  const [first, second] = await Promise.all([filmSeries(105, "en", deps), filmSeries(105, "en", deps)]);

  assert.equal(first.status, "found");
  assert.equal(second.status, "found");
  assert.equal(movieCalls, 1);
  assert.equal(collectionCalls, 1);
  assert.equal(externalCalls, 2);
});

test("opening a series records membership once, while a cache hit records nothing", async () => {
  clearFilmSeriesCache();
  clearTmdbCache();
  let now = 50_000;
  let movieCalls = 0;
  const fetchImpl: FetchLike = async (url) => {
    if (new URL(url).pathname === "/3/movie/107") {
      movieCalls += 1;
      return json({ belongs_to_collection: { id: 317 } });
    }
    return json({ id: 317, name: "Collection", parts: [] });
  };
  const members = new FilmSeriesMembers();
  const deps = {
    tmdb: { apiKey: "test-key", language: "en" },
    fetchImpl,
    now: () => now,
    members,
  };

  assert.equal((await filmSeries(107, "en", deps)).status, "found");
  assert.deepEqual(members.get(107), { seriesId: 317, checkedAt: 50_000 });
  now += 60_000;
  assert.equal((await filmSeries(107, "en", deps)).status, "found");

  assert.equal(movieCalls, 1);
  assert.deepEqual(members.get(107), { seriesId: 317, checkedAt: 50_000 });
});

test("a slow membership write does not hold back the series answer", async () => {
  clearFilmSeriesCache();
  clearTmdbCache();
  const fetchImpl: FetchLike = async (url) =>
    new URL(url).pathname === "/3/movie/108"
      ? json({ belongs_to_collection: { id: 318 } })
      : json({ id: 318, name: "Collection", parts: [] });
  const recorded: number[] = [];
  const members = {
    record: (tmdbMovieId: number) => {
      recorded.push(tmdbMovieId);
      return new Promise<void>(() => undefined);
    },
  } as unknown as FilmSeriesMembers;

  const answer = await filmSeries(108, "en", { tmdb: { apiKey: "test-key", language: "en" }, fetchImpl, members });

  assert.equal(answer.status, "found");
  assert.deepEqual(recorded, [108]);
});

test("a film series TMDB failure is remembered for ten minutes and retried after", async () => {
  clearFilmSeriesCache();
  clearTmdbCache();
  let now = new Date(2026, 11, 4, 12, 0, 0).getTime();
  let movieCalls = 0;
  let collectionCalls = 0;
  const fetchImpl: FetchLike = async (url) => {
    if (new URL(url).pathname === "/3/movie/105") {
      movieCalls += 1;
      return movieCalls === 1 ? json({}, 503) : json({ belongs_to_collection: { id: 314 } });
    }
    collectionCalls += 1;
    return json({ id: 314, name: "Collection", parts: [] });
  };
  const deps = { tmdb: { apiKey: "test-key", language: "en" }, fetchImpl, now: () => now };

  assert.deepEqual(await filmSeries(105, "en", deps), { status: "failed" });
  now += 9 * 60_000;
  assert.deepEqual(await filmSeries(105, "en", deps), { status: "failed" });
  assert.equal(movieCalls, 1, "the failure is reused inside its TTL");
  now += 2 * 60_000;
  assert.equal((await filmSeries(105, "en", deps)).status, "found");
  assert.equal(movieCalls, 2, "the expired failure is asked again");
  assert.equal(collectionCalls, 1);
});

test("a film series whose part ids could not all be looked up is asked again after ten minutes", async () => {
  clearFilmSeriesCache();
  clearTmdbCache();
  let now = new Date(2026, 11, 4, 12, 0, 0).getTime();
  let collectionCalls = 0;
  let externalCalls = 0;
  const fetchImpl: FetchLike = async (url) => {
    const path = new URL(url).pathname;
    if (path === "/3/movie/106") return json({ belongs_to_collection: { id: 315 } });
    if (path === "/3/collection/315") {
      collectionCalls += 1;
      return json({ id: 315, name: "Collection", parts: [{ id: 9106, title: "Part", media_type: "movie", release_date: "2001-01-01" }] });
    }
    if (path === "/3/movie/9106/external_ids") {
      externalCalls += 1;
      return externalCalls === 1 ? json({}, 503) : json({ imdb_id: "tt9106000" });
    }
    return json({}, 404);
  };
  const deps = { tmdb: { apiKey: "test-key", language: "en" }, fetchImpl, now: () => now };

  const first = await filmSeries(106, "en", deps);
  assert.equal(first.status, "found");
  assert.equal(first.status === "found" ? first.series.parts[0]?.id : "x", undefined);
  now += 11 * 60_000;
  const second = await filmSeries(106, "en", deps);
  assert.equal(collectionCalls, 2, "an incomplete series is not kept for a week");
  assert.equal(second.status === "found" ? second.series.parts[0]?.id : undefined, "tt9106000");
});
