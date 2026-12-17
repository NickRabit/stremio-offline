import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import type { FetchLike } from "./debrid.js";
import {
  attachTitleExtrasDisk,
  clearTitleExtrasCache,
  detachTitleExtrasDisk,
  flushTitleExtrasDisk,
  keyFingerprint,
  seasonRatings,
  setTitleExtrasCacheLimitForTests,
  titleExtras,
  type TitleExtrasDeps,
} from "./title-extras.js";
import { clearTmdbCache, type TmdbConfig } from "./tmdb.js";
import { resetMdblistCache } from "./mdblist.js";
import type { MetaItem } from "./types.js";

const config: TmdbConfig = { apiKey: "test-key", language: "cs" };
const SUCCESS_TTL_MS = 24 * 60 * 60_000;
const PARTIAL_TTL_MS = 30 * 60_000;
const FAILURE_TTL_MS = 10 * 60_000;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const externalId = (id: number) => json({ imdb_id: `tt${String(id).padStart(7, "0")}` });

const deps = (
  fetchImpl: FetchLike,
  overrides: Partial<TitleExtrasDeps> = {},
): TitleExtrasDeps => ({
  tmdb: config,
  fetchImpl,
  meta: async () => ({ id: "tt0111161", type: "movie", name: "Film" }),
  copies: async () => [],
  ...overrides,
});

const fresh = (t: TestContext) => {
  detachTitleExtrasDisk();
  clearTitleExtrasCache();
  clearTmdbCache();
  resetMdblistCache();
  t.after(() => {
    detachTitleExtrasDisk();
    clearTitleExtrasCache();
    clearTmdbCache();
    resetMdblistCache();
  });
};

const diskCache = async (t: TestContext) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "stremio-title-extras-"));
  t.after(async () => {
    await flushTitleExtrasDisk();
    await rm(dir, { recursive: true, force: true });
  });
  await attachTitleExtrasDisk(dir);
  return dir;
};

test("movie extras map ordered cast, bounded crew, IMDb recommendations and the regional rating", async (t) => {
  fresh(t);
  const calls: string[] = [];
  const cast = Array.from({ length: 22 }, (_, index) => ({
    id: 1000 + index,
    name: `Actor ${index}`,
    character: `Character ${index}`,
    profile_path: `/actor-${index}.jpg`,
    order: index,
  })).reverse();
  const crew = [
    { id: 2001, name: "Alice", job: "Director", profile_path: "/alice.jpg" },
    { id: 2001, name: "Alice", job: "Director" },
    { id: 2002, name: "Bob", job: "Screenplay" },
    { id: 2003, name: "Cara", job: "Writer" },
    { id: 2004, name: "Dan", job: "Teleplay" },
    { id: 2005, name: "Eve", job: "Novel" },
    { name: "Producer", job: "Producer" },
    { name: "Composer", job: "Original Music Composer" },
    { name: "Frank", job: "Director" },
    { name: "Gina", job: "Writer" },
    { name: "Hank", job: "Director" },
    { name: "Ivy", job: "Writer" },
  ];
  const recommendations = Array.from({ length: 15 }, (_, index) => ({
    id: 1000 + index,
    title: `Related ${index}`,
    release_date: `200${index % 10}-01-02`,
    poster_path: `/related-${index}.jpg`,
  }));
  const fetchImpl: FetchLike = async (raw) => {
    calls.push(raw);
    const url = new URL(raw);
    if (url.pathname === "/3/movie/31410") {
      return json({
        original_title: "Original Film",
        original_language: "en",
        overview: "Popis filmu v češtině.",
        credits: { cast, crew },
        recommendations: { results: recommendations },
        release_dates: {
          results: [
            { iso_3166_1: "CZ", release_dates: [{ certification: "12", type: 4 }, { certification: "15", type: 3 }] },
            { iso_3166_1: "US", release_dates: [{ certification: "R", type: 3 }] },
          ],
        },
      });
    }
    const id = Number(/\/movie\/(\d+)\/external_ids$/.exec(url.pathname)?.[1]);
    return externalId(id);
  };

  const result = await titleExtras("movie", "tmdb:31410", "cs", deps(fetchImpl, {
    meta: async () => ({ id: "tt0111161", type: "movie", name: "Localized Film" }),
    copies: async (_type, id) => id === "tt0001002" ? [{}] : [],
  }));

  assert.equal(calls.filter((call) => call.includes("/movie/31410?")).length, 1);
  assert.ok(calls.filter((call) => call.includes("/external_ids?")).length <= 16);
  assert.deepEqual(result.people.slice(0, 3).map((person) => person.name), ["Actor 0", "Actor 1", "Actor 2"]);
  assert.equal(result.people.filter((person) => person.role === "cast").length, 20);
  assert.equal(result.people.find((person) => person.name === "Actor 20"), undefined);
  assert.deepEqual(
    result.people.filter((person) => person.role !== "cast").map(({ name, role }) => ({ name, role })),
    [
      { name: "Alice", role: "director" },
      { name: "Bob", role: "writer" },
      { name: "Cara", role: "writer" },
      { name: "Dan", role: "writer" },
      { name: "Eve", role: "novel" },
      { name: "Frank", role: "director" },
      { name: "Gina", role: "writer" },
      { name: "Hank", role: "director" },
    ],
  );
  assert.equal(result.people[0]?.photo, "https://image.tmdb.org/t/p/w185/actor-0.jpg");
  assert.equal(result.people[0]?.id, 1000);
  assert.equal(result.people[0]?.character, "Character 0");
  assert.equal(result.people.find((person) => person.name === "Alice")?.id, 2001);
  assert.equal(result.related.length, 12);
  assert.deepEqual(result.related[0], {
    type: "movie",
    id: "tt0001000",
    name: "Related 0",
    year: "2000",
    poster: "https://image.tmdb.org/t/p/w342/related-0.jpg",
  });
  assert.equal(result.related[2]?.inLibrary, true);
  assert.equal("inLibrary" in result.related[1]!, false);
  assert.equal(result.ageRating, "15");
  assert.equal(result.ageRatingRegion, "CZ");
  assert.equal(result.originalTitle, "Original Film");
  assert.equal(result.originalLanguage, "en");
  assert.equal(result.overview, "Popis filmu v češtině.");
  assert.equal(result.source, "tmdb");
});

test("series extras put creators first and use aggregate roles and TV ratings", async (t) => {
  fresh(t);
  const fetchImpl: FetchLike = async (raw) => {
    const url = new URL(raw);
    if (url.pathname === "/3/tv/1396") {
      return json({
        original_name: "Breaking Bad",
        original_language: "en",
        created_by: [
          { id: 66633, name: "Vince Gilligan", profile_path: "/vince.jpg" },
          { id: 3001, name: "Second Creator" },
        ],
        aggregate_credits: {
          cast: [
            { id: 3003, name: "Second Actor", order: 2, roles: [{ character: "Second" }] },
            { id: 3002, name: "First Actor", order: 1, roles: [{ character: "First" }] },
          ],
          crew: [
            { id: 3004, name: "Director", jobs: [{ job: "Director" }], profile_path: "/director.jpg" },
            { id: 3005, name: "Writer", jobs: [{ job: "Writer" }, { job: "Writer" }] },
          ],
        },
        recommendations: { results: [] },
        content_ratings: {
          results: [
            { iso_3166_1: "US", rating: "TV-MA" },
            { iso_3166_1: "CZ", rating: "18" },
          ],
        },
      });
    }
    throw new Error(`Unexpected URL ${raw}`);
  };

  const result = await titleExtras("series", "tmdb:1396", "cs", deps(fetchImpl, {
    meta: async () => ({ id: "tt0903747", type: "series", name: "Perníkový táta" }),
  }));

  assert.deepEqual(result.people.slice(0, 4), [
    { id: 66633, name: "Vince Gilligan", role: "creator", photo: "https://image.tmdb.org/t/p/w185/vince.jpg" },
    { id: 3001, name: "Second Creator", role: "creator" },
    { id: 3002, name: "First Actor", role: "cast", character: "First" },
    { id: 3003, name: "Second Actor", role: "cast", character: "Second" },
  ]);
  // A series' directors and writers are those of single episodes: only its creators stand for it.
  assert.deepEqual(result.people.slice(4), []);
  assert.equal(result.ageRating, "18");
  assert.equal(result.ageRatingRegion, "CZ");
  assert.equal(result.source, "tmdb");
});

test("TMDB ratings require 20 votes and round the average to one decimal", async (t) => {
  fresh(t);
  const fetchImpl: FetchLike = async (raw) => {
    const id = Number(/\/movie\/(\d+)$/.exec(new URL(raw).pathname)?.[1]);
    return json({
      vote_average: id === 23 ? 8.66 : 9.91,
      vote_count: id === 23 ? 20 : 19,
      credits: { cast: [], crew: [] },
      recommendations: { results: [] },
      release_dates: { results: [] },
    });
  };

  const sufficient = await titleExtras("movie", "tmdb:23", "cs", deps(fetchImpl));
  const insufficient = await titleExtras("movie", "tmdb:24", "cs", deps(fetchImpl));

  assert.deepEqual(sufficient.ratings, { tmdb: 8.7, tmdbVotes: 20 });
  assert.deepEqual(insufficient.ratings, {});
});

test("IMDb ratings come from the viewer meta in a one-decimal form", async (t) => {
  fresh(t);
  const cases: Array<[unknown, string | undefined]> = [
    ["9.3", "9.3"],
    [8, "8.0"],
    ["N/A", undefined],
  ];

  for (const [rating, expected] of cases) {
    const result = await titleExtras("movie", `tt-${String(rating)}`, "cs", {
      meta: async () => ({ id: "tt1", type: "movie", name: "Film", imdbRating: rating }),
      copies: async () => [],
    });
    assert.equal(result.ratings.imdb, expected);
    assert.deepEqual(result.videos, []);
  }
});

test("TMDB videos are filtered, mapped, ordered, de-duplicated and capped", async (t) => {
  fresh(t);
  const result = await titleExtras("movie", "tmdb:25", "cs", deps(async () => json({
    credits: { cast: [], crew: [] },
    recommendations: { results: [] },
    release_dates: { results: [] },
    videos: { results: [
      { key: "eeeeeeeeeee", name: "English trailer", type: "Trailer", site: "YouTube", official: true, iso_639_1: "en" },
      { key: "cccccccccc1", name: "Czech clip", type: "Clip", site: "YouTube", official: true, iso_639_1: "cs" },
      { key: "fffffffffff", name: "French featurette", type: "Featurette", site: "YouTube", official: true, iso_639_1: "fr" },
      { key: "ddddddddddd", name: "German featurette", type: "Featurette", site: "YouTube", official: true, iso_639_1: "de" },
      { key: "cccccccccc2", name: "Czech teaser trailer", type: "Trailer", site: "YouTube", official: false, iso_639_1: "cs" },
      { key: "cccccccccc3", name: "Czech teaser", type: "Teaser", site: "YouTube", official: true, iso_639_1: "cs" },
      { key: "cccccccccc4", name: "Czech trailer", type: "Trailer", site: "YouTube", official: true, iso_639_1: "cs" },
      { key: "eeeeeeeeee2", name: "English teaser", type: "Teaser", site: "YouTube", official: false, iso_639_1: "en" },
      { key: "cccccccccc6", name: "Czech extras", type: "Behind the Scenes", site: "YouTube", official: true, iso_639_1: "cs" },
      { key: "cccccccccc4", name: "Duplicate", type: "Clip", site: "YouTube", official: true, iso_639_1: "en" },
      { key: "vvvvvvvvvvv", name: "Vimeo trailer", type: "Trailer", site: "Vimeo", official: true, iso_639_1: "cs" },
      { key: "short", name: "Short key", type: "Trailer", site: "YouTube", official: true, iso_639_1: "cs" },
      { key: "uuuuuuuuuuu", name: "Unknown kind", type: "Other", site: "YouTube", official: true, iso_639_1: "cs" },
      { key: "cccccccccc7", type: "Trailer", site: "YouTube", official: true, iso_639_1: "cs" },
    ] },
  })));

  assert.equal(result.videos.length, 8);
  assert.deepEqual(result.videos.map(({ key, kind, language }) => ({ key, kind, language })), [
    { key: "cccccccccc4", kind: "trailer", language: "cs" },
    { key: "cccccccccc2", kind: "trailer", language: "cs" },
    { key: "cccccccccc1", kind: "clip", language: "cs" },
    { key: "cccccccccc3", kind: "teaser", language: "cs" },
    { key: "cccccccccc6", kind: "behindTheScenes", language: "cs" },
    { key: "eeeeeeeeeee", kind: "trailer", language: "en" },
    { key: "eeeeeeeeee2", kind: "teaser", language: "en" },
    { key: "fffffffffff", kind: "featurette", language: "fr" },
  ]);
  assert.equal(result.videos.filter((video) => video.key === "cccccccccc4").length, 1);
  assert.deepEqual(result.videos[0], {
    key: "cccccccccc4",
    name: "Czech trailer",
    kind: "trailer",
    thumbnail: "https://i.ytimg.com/vi/cccccccccc4/hqdefault.jpg",
    language: "cs",
  });
});

test("a successful empty TMDB people list falls back to addon names and the US rating", async (t) => {
  fresh(t);
  const result = await titleExtras("movie", "tmdb:10", "cs", deps(async () => json({
    credits: { cast: [], crew: [] },
    recommendations: { results: [] },
    release_dates: { results: [{ iso_3166_1: "US", release_dates: [{ certification: "PG-13", type: 3 }] }] },
  }), {
    meta: async () => ({ id: "tt1", type: "movie", name: "Film", cast: ["Addon Cast"] }),
  }));

  assert.deepEqual(result.people, [{ name: "Addon Cast", role: "cast" }]);
  assert.equal(result.ageRating, "PG-13");
  assert.equal(result.ageRatingRegion, "US");
  assert.equal(result.source, "tmdb");
});

test("related lookups are bounded, tolerate one failure, and preserve successful people and rating", async (t) => {
  fresh(t);
  const recommendations = Array.from({ length: 16 }, (_, index) => ({
    id: 2_000 + index,
    title: `Related ${index}`,
  }));
  let active = 0;
  let maximumActive = 0;
  let externalRequests = 0;
  const result = await titleExtras("movie", "tmdb:20", "cs", deps(async (raw) => {
    const url = new URL(raw);
    if (url.pathname === "/3/movie/20") {
      return json({
        credits: { cast: [{ name: "Actor", order: 0 }], crew: [] },
        recommendations: { results: recommendations },
        release_dates: { results: [{ iso_3166_1: "CZ", release_dates: [{ certification: "12", type: 3 }] }] },
      });
    }
    externalRequests += 1;
    active += 1;
    maximumActive = Math.max(maximumActive, active);
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
    active -= 1;
    const id = Number(/\/movie\/(\d+)\/external_ids$/.exec(url.pathname)?.[1]);
    return id === 2_000 ? json({}, 500) : externalId(id);
  }));

  assert.ok(externalRequests <= 16);
  assert.ok(maximumActive <= 4);
  assert.equal(result.related.length, 12);
  assert.deepEqual(result.people, [{ name: "Actor", role: "cast" }]);
  assert.equal(result.ageRating, "12");
  assert.equal(result.ageRatingRegion, "CZ");
});

test("a related film resolved by one title is reused when another title recommends it", async (t) => {
  fresh(t);
  let externalRequests = 0;
  const fetchImpl: FetchLike = async (raw) => {
    const url = new URL(raw);
    if (url.pathname === "/3/movie/100" || url.pathname === "/3/movie/101") {
      return json({
        credits: { cast: [], crew: [] },
        recommendations: { results: [{ id: 501, title: "Shared related film" }] },
        release_dates: { results: [] },
      });
    }
    externalRequests += 1;
    return externalId(501);
  };

  const first = await titleExtras("movie", "tmdb:100", "cs", deps(fetchImpl));
  const second = await titleExtras("movie", "tmdb:101", "cs", deps(fetchImpl));

  assert.equal(first.related[0]?.id, "tt0000501");
  assert.equal(second.related[0]?.id, "tt0000501");
  assert.equal(externalRequests, 1);
});

test("a partial build is retried after thirty minutes while a full success lasts a day", async (t) => {
  fresh(t);
  let now = 1_000;
  let details = 0;
  let failingLookups = 0;
  const fetchImpl: FetchLike = async (raw) => {
    const url = new URL(raw);
    if (url.pathname === "/3/movie/30" || url.pathname === "/3/movie/31") {
      details += 1;
      return url.pathname === "/3/movie/30"
        ? json({
          credits: { cast: [], crew: [] },
          recommendations: { results: [
            { id: 2_000, title: "Retried related film" },
            { id: 2_001, title: "Resolved related film" },
          ] },
          release_dates: { results: [] },
        })
        : json({ credits: { cast: [], crew: [] }, recommendations: { results: [] }, release_dates: { results: [] } });
    }
    const id = Number(/\/movie\/(\d+)\/external_ids$/.exec(url.pathname)?.[1]);
    if (id === 2_000 && failingLookups++ === 0) return json({}, 500);
    return externalId(id);
  };
  const input = deps(fetchImpl, { now: () => now });

  const partial = await titleExtras("movie", "tmdb:30", "cs", input);
  assert.deepEqual(partial.related.map((item) => item.name), ["Resolved related film"]);
  now += PARTIAL_TTL_MS - 1;
  assert.deepEqual((await titleExtras("movie", "tmdb:30", "cs", input)).related.map((item) => item.name), ["Resolved related film"]);
  assert.equal(details, 1);

  now += 1;
  const retried = await titleExtras("movie", "tmdb:30", "cs", input);
  assert.deepEqual(retried.related.map((item) => item.name), ["Retried related film", "Resolved related film"]);
  assert.equal(details, 2);

  clearTitleExtrasCache();
  now = 10_000;
  await titleExtras("movie", "tmdb:31", "cs", deps(fetchImpl, { now: () => now }));
  now += SUCCESS_TTL_MS - 1;
  await titleExtras("movie", "tmdb:31", "cs", deps(fetchImpl, { now: () => now }));
  assert.equal(details, 3, "a complete build is reused through the day");
  now += 1;
  await titleExtras("movie", "tmdb:31", "cs", deps(fetchImpl, { now: () => now }));
  assert.equal(details, 4, "a complete build is rebuilt at the day boundary");
});

test("a complete disk build survives an empty memory cache", async (t) => {
  fresh(t);
  const dir = await diskCache(t);
  let now = 1_000;
  let details = 0;
  let externalRequests = 0;
  const fetchImpl: FetchLike = async (raw) => {
    const url = new URL(raw);
    if (url.pathname === "/3/movie/40") {
      details += 1;
      return json({
        original_title: "Disk Film",
        credits: { cast: [{ name: "Disk Actor", order: 0 }], crew: [] },
        recommendations: { results: [{ id: 401, title: "Disk Related" }] },
        release_dates: { results: [] },
      });
    }
    externalRequests += 1;
    return externalId(401);
  };
  const input = () => deps(fetchImpl, {
    now: () => now,
    meta: async () => ({ id: "tt0111161", type: "movie", name: "Disk Film" }),
  });

  const built = await titleExtras("movie", "tmdb:40", "cs", input());
  clearTitleExtrasCache();
  clearTmdbCache();
  now += SUCCESS_TTL_MS - 1;
  const fromDisk = await titleExtras("movie", "tmdb:40", "cs", input());

  assert.deepEqual(fromDisk, built);
  assert.equal(details, 1);
  assert.equal(externalRequests, 1);

  now += 1;
  await titleExtras("movie", "tmdb:40", "cs", input());
  assert.equal(details, 2, "an expired file is ignored");
  clearTitleExtrasCache();
  await titleExtras("movie", "tmdb:40", "cs", input());
  assert.equal(details, 2);
});

test("concurrent empty-memory requests share one disk read", async (t) => {
  fresh(t);
  const dir = await diskCache(t);
  let details = 0;
  const fetchImpl: FetchLike = async (raw) => {
    if (new URL(raw).pathname !== "/3/movie/41") throw new Error(`Unexpected URL ${raw}`);
    details += 1;
    return json({ credits: { cast: [], crew: [] }, recommendations: { results: [] }, release_dates: { results: [] } });
  };

  await titleExtras("movie", "tmdb:41", "cs", deps(fetchImpl));
  clearTitleExtrasCache();
  const [first, second] = await Promise.all([
    titleExtras("movie", "tmdb:41", "cs", deps(fetchImpl)),
    titleExtras("movie", "tmdb:41", "cs", deps(fetchImpl)),
  ]);

  assert.deepEqual(first, second);
  assert.equal(details, 1);
});

test("a partial build writes no disk file", async (t) => {
  fresh(t);
  const dir = await diskCache(t);
  const fetchImpl: FetchLike = async (raw) => {
    const url = new URL(raw);
    if (url.pathname === "/3/movie/42") {
      return json({
        credits: { cast: [], crew: [] },
        recommendations: { results: [{ id: 4_201, title: "Failed Related" }] },
        release_dates: { results: [] },
      });
    }
    return json({}, 500);
  };

  await titleExtras("movie", "tmdb:42", "cs", deps(fetchImpl));
  assert.deepEqual(await readdir(dir), []);
});

test("the extras cache evicts its least recently used key", async (t) => {
  fresh(t);
  setTitleExtrasCacheLimitForTests(2);
  t.after(() => setTitleExtrasCacheLimitForTests(500));
  let now = 100;
  const calls: string[] = [];
  const fetchImpl: FetchLike = async (raw) => {
    const url = new URL(raw);
    calls.push(url.pathname);
    return json({ credits: { cast: [], crew: [] }, recommendations: { results: [] }, release_dates: { results: [] } });
  };
  const input = () => deps(fetchImpl, { now: () => now });

  await titleExtras("movie", "tmdb:50", "cs", input());
  now = 200;
  await titleExtras("movie", "tmdb:51", "cs", input());
  now = 250;
  await titleExtras("movie", "tmdb:50", "cs", input());
  now = 300;
  await titleExtras("movie", "tmdb:52", "cs", input());
  await titleExtras("movie", "tmdb:50", "cs", input());
  await titleExtras("movie", "tmdb:51", "cs", input());

  assert.equal(calls.filter((pathname) => pathname === "/3/movie/50").length, 1);
  assert.equal(calls.filter((pathname) => pathname === "/3/movie/51").length, 2);
});

test("a direct IMDb id starts TMDB work before metadata resolves", async (t) => {
  fresh(t);
  let releaseMeta!: (meta: MetaItem) => void;
  const meta = new Promise<MetaItem>((resolve) => { releaseMeta = resolve; });
  let fetchStarted!: () => void;
  const started = new Promise<void>((resolve) => { fetchStarted = resolve; });
  const fetchImpl: FetchLike = async (raw) => {
    const url = new URL(raw);
    if (url.pathname === "/3/find/tt0111161") {
      fetchStarted();
      return json({ movie_results: [{ id: 278 }], tv_results: [] });
    }
    if (url.pathname === "/3/movie/278") {
      return json({ credits: { cast: [], crew: [] }, recommendations: { results: [] }, release_dates: { results: [] } });
    }
    throw new Error(`Unexpected URL ${raw}`);
  };

  const result = titleExtras("movie", "tt0111161", "cs", deps(fetchImpl, { meta: () => meta }));
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      started,
      new Promise<void>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("TMDB did not start before metadata")), 5_000);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  releaseMeta({ id: "tt0111161", type: "movie", name: "Film" });
  assert.equal((await result).source, "tmdb");
});

test("a direct IMDb id starts the MDBList lookup before metadata resolves", async (t) => {
  fresh(t);
  let releaseMeta!: (meta: MetaItem) => void;
  const meta = new Promise<MetaItem>((resolve) => { releaseMeta = resolve; });
  let fetchStarted!: () => void;
  const started = new Promise<void>((resolve) => { fetchStarted = resolve; });
  const result = titleExtras("movie", "tt4444444", "en", deps(async () => {
    fetchStarted();
    return json({ ratings: [{ source: "letterboxd", value: 3.7 }] });
  }, {
    tmdb: undefined,
    mdblist: { apiKey: "mdblist-key" },
    meta: () => meta,
  }));

  await Promise.race([
    started,
    new Promise<void>((_resolve, reject) => {
      setTimeout(() => reject(new Error("MDBList did not start before metadata")), 5_000).unref();
    }),
  ]);
  releaseMeta({ id: "tt4444444", type: "movie", name: "Film" });
  assert.equal((await result).ratings.letterboxd, 3.7);
});

test("a title the catalogue has no IMDb score for takes MDBList's, and the catalogue's own wins", async (t) => {
  fresh(t);
  const fetchImpl: FetchLike = async () => json({ ratings: [{ source: "imdb", value: 7.94 }, { source: "tomatoes", value: 80 }] });
  const missing = await titleExtras("series", "tt7654321", "en", deps(fetchImpl, {
    tmdb: undefined,
    mdblist: { apiKey: "mdblist-key" },
    meta: async () => ({ id: "tt7654321", type: "series", name: "New show" }),
  }));
  assert.equal(missing.ratings.imdb, "7.9");

  fresh(t);
  const own = await titleExtras("series", "tt7654322", "en", deps(fetchImpl, {
    tmdb: undefined,
    mdblist: { apiKey: "mdblist-key" },
    meta: async () => ({ id: "tt7654322", type: "series", name: "Show", imdbRating: "8.1" }),
  }));
  assert.equal(own.ratings.imdb, "8.1");
});

test("MDBList critic ratings join the title extras", async (t) => {
  fresh(t);
  const calls: string[] = [];
  const fetchImpl: FetchLike = async (raw) => {
    calls.push(raw);
    return json({
      ratings: [
        { source: "tomatoes", value: 91 },
        { source: "metacritic", value: 82 },
        { source: "letterboxd", value: 4.26 },
      ],
    });
  };
  const result = await titleExtras("movie", "tt1234567", "en", deps(fetchImpl, {
    tmdb: undefined,
    mdblist: { apiKey: "mdblist-key" },
    meta: async () => ({ id: "tt1234567", type: "movie", name: "Film", imdbRating: "8.5" }),
  }));

  assert.deepEqual(result.ratings, {
    imdb: "8.5",
    rottenTomatoes: 91,
    metacritic: 82,
    letterboxd: 4.3,
  });
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0]!).pathname, "/imdb/movie/tt1234567");
});

test("an MDBList failure leaves IMDb and TMDB ratings intact", async (t) => {
  fresh(t);
  const fetchImpl: FetchLike = async (raw) => {
    const url = new URL(raw);
    if (url.hostname === "api.mdblist.com") return json({ error: "down" }, 500);
    if (url.pathname === "/3/find/tt2222222") return json({ movie_results: [{ id: 222 }], tv_results: [] });
    if (url.pathname === "/3/movie/222") {
      return json({
        vote_average: 8.04,
        vote_count: 50,
        credits: { cast: [], crew: [] },
        recommendations: { results: [] },
        release_dates: { results: [] },
      });
    }
    throw new Error(`Unexpected URL ${raw}`);
  };
  const result = await titleExtras("movie", "tt2222222", "en", deps(fetchImpl, {
    mdblist: { apiKey: "mdblist-key" },
    meta: async () => ({ id: "tt2222222", type: "movie", name: "Film", imdbRating: "8.5" }),
  }));

  assert.deepEqual(result.ratings, { imdb: "8.5", tmdb: 8, tmdbVotes: 50 });
  assert.equal(result.source, "tmdb");
});

test("without MDBList deps title extras make no MDBList request", async (t) => {
  fresh(t);
  let requests = 0;
  const fetchImpl: FetchLike = async (raw) => {
    requests += 1;
    throw new Error(`No request was expected: ${raw}`);
  };
  const result = await titleExtras("movie", "tt3333333", "en", deps(fetchImpl, {
    tmdb: undefined,
    meta: async () => ({ id: "tt3333333", type: "movie", name: "Film" }),
  }));

  assert.equal(requests, 0);
  assert.equal(result.ratings.rottenTomatoes, undefined);
});

test("a TMDB id is looked up through MDBList's tmdb provider", async (t) => {
  fresh(t);
  const calls: string[] = [];
  const result = await titleExtras("movie", "tmdb:123", "en", deps(async (raw) => {
    calls.push(raw);
    return json({ ratings: [{ source: "tomatoes", value: 88 }] });
  }, {
    tmdb: undefined,
    mdblist: { apiKey: "mdblist-key" },
  }));

  assert.equal(result.ratings.rottenTomatoes, 88);
  assert.equal(new URL(calls[0]!).pathname, "/tmdb/movie/123");
});

test("a non-IMDb addon id uses the IMDb id carried by meta for MDBList", async (t) => {
  fresh(t);
  const calls: string[] = [];
  const result = await titleExtras("series", "mpa:show", "en", deps(async (raw) => {
    calls.push(raw);
    return json({ ratings: [{ source: "metacritic", value: 73 }] });
  }, {
    tmdb: undefined,
    mdblist: { apiKey: "mdblist-key" },
    meta: async () => ({ id: "mpa:show", type: "series", name: "Show", imdb_id: "tt7654321" }),
  }));

  assert.equal(result.ratings.metacritic, 73);
  assert.equal(new URL(calls[0]!).pathname, "/imdb/show/tt7654321");
});

test("without a TMDB key the addon names answer and no related titles are invented", async (t) => {
  fresh(t);
  const result = await titleExtras("movie", "tt1", "cs", {
    meta: async () => ({
      id: "tt1",
      type: "movie",
      name: "Film",
      imdbRating: "8.5",
      cast: ["First", { name: "Second" }, { nope: true }, null],
      director: "Director",
      writer: ["Writer A", { name: "Writer B" }],
    }),
    copies: async () => {
      throw new Error("there are no related titles to ask about");
    },
  });

  assert.deepEqual(result, {
    people: [
      { name: "First", role: "cast" },
      { name: "Second", role: "cast" },
      { name: "Director", role: "director" },
      { name: "Writer A", role: "writer" },
      { name: "Writer B", role: "writer" },
    ],
    related: [],
    ratings: { imdb: "8.5" },
    videos: [],
    source: "addon",
  });
});

test("an all-landscape addon related list is served without TMDB and keeps its uniform shape", async (t) => {
  fresh(t);
  const related = [
    { type: "movie", id: "mpa:test:2", key: "second", name: "Second", year: "2024", posterShape: "landscape" },
    { type: "movie", id: "mpa:test:3", key: "third", name: "Third", posterShape: "landscape" },
    { type: "movie", id: "mpa:test:4", key: "fourth", name: "Fourth", posterShape: "landscape" },
  ];
  const result = await titleExtras("movie", "mpa:test:1", "en", deps(async () => {
    throw new Error("TMDB must not be requested");
  }, {
    tmdb: undefined,
    meta: async () => ({
      id: "mpa:test:1",
      type: "movie",
      name: "First",
      offlineRelated: { addon: "related", extension: { v: 1, related } },
    }),
    claimsMeta: () => true,
  }));

  assert.deepEqual(result, {
    people: [],
    related: [
      { type: "movie", id: "mpa:test:2", name: "Second", year: "2024" },
      { type: "movie", id: "mpa:test:3", name: "Third" },
      { type: "movie", id: "mpa:test:4", name: "Fourth" },
    ],
    relatedShape: "landscape",
    ratings: {},
    videos: [],
    source: "addon",
  });
});

test("addon relatedMore is attached only to a pinned claimed related list on v1 and v2", async (t) => {
  fresh(t);
  const related = [{ type: "movie", id: "mpa:test:2", name: "Second" }];
  const relatedMore = {
    type: "movie",
    catalog: "example-related",
    extra: { related: "example-title" },
  };
  const run = async (v: number, pinned: boolean, claimsMeta?: () => boolean) => titleExtras(
    "movie",
    "mpa:test:1",
    "en",
    deps(async () => {
      throw new Error("TMDB must not be requested");
    }, {
      tmdb: undefined,
      meta: async () => ({
        id: "mpa:test:1",
        type: "movie",
        name: "First",
        offlineRelated: { addon: "related", extension: { v, related, relatedMore } },
      }),
      ...(claimsMeta ? { claimsMeta } : {}),
      pinnedCatalogue: () => pinned,
    }),
  );

  for (const v of [1, 2]) {
    const result = await run(v, true, () => true);
    assert.deepEqual(result.relatedMore, {
      addon: "related",
      type: "movie",
      catalog: "example-related",
      extra: { related: "example-title" },
    });
  }
  assert.equal("relatedMore" in await run(1, false, () => true), false);
  assert.equal("relatedMore" in await run(1, true), false);
});

test("addon relatedMore is absent when related falls back to TMDB or every addon entry is dropped", async (t) => {
  fresh(t);
  const fetchImpl: FetchLike = async (raw) => {
    const url = new URL(raw);
    if (url.pathname === "/3/movie/10") {
      return json({
        credits: { cast: [], crew: [] },
        recommendations: { results: [{ id: 20, title: "TMDB related", release_date: "2020-01-01" }] },
        release_dates: { results: [] },
      });
    }
    if (url.pathname === "/3/movie/20/external_ids") return externalId(20);
    throw new Error(`Unexpected URL ${raw}`);
  };
  const run = (related: unknown[], claimsMeta: () => boolean) => titleExtras("movie", "tmdb:10", "cs", deps(fetchImpl, {
    meta: async () => ({
      id: "tmdb:10",
      type: "movie",
      name: "Source",
      offlineRelated: {
        addon: "related",
        extension: {
          v: 1,
          related,
          relatedMore: {
            type: "movie",
            catalog: "example-related",
            extra: { related: "example-title" },
          },
        },
      },
    }),
    claimsMeta,
    pinnedCatalogue: () => true,
  }));

  const cases = [
    await run([], () => true),
    await run([{ type: "movie", id: "mpa:test:2", name: "Unclaimed" }], () => false),
  ];
  for (const result of cases) {
    assert.deepEqual(result.related, [{
      type: "movie",
      id: "tt0000020",
      name: "TMDB related",
      year: "2020",
    }]);
    assert.equal("relatedMore" in result, false);
  }
});

test("addon rows carry their mapped items, library state, shape and pinned more target", async (t) => {
  fresh(t);
  const result = await titleExtras("movie", "mpa:test:1", "en", deps(async () => {
    throw new Error("TMDB must not be requested");
  }, {
    tmdb: undefined,
    meta: async () => ({
      id: "mpa:test:1",
      type: "movie",
      name: "First",
      offlineRelated: {
        addon: "related",
        extension: {
          v: 2,
          rows: [{
            kind: "studio",
            name: "Example Studio",
            items: [
              { type: "movie", id: "mpa:test:2", name: "Second", year: "2024", posterShape: "landscape" },
              { type: "movie", id: "mpa:test:3", name: "Third", posterShape: "landscape" },
            ],
            more: { type: "movie", catalog: "example-studio", extra: { studio: "example-studio" } },
          }],
        },
      },
    }),
    claimsMeta: () => true,
    pinnedCatalogue: () => true,
    copies: async (_type, id) => id === "mpa:test:2" ? [{}] : [],
  }));

  assert.deepEqual(result.rows, [{
    kind: "studio",
    name: "Example Studio",
    items: [
      { type: "movie", id: "mpa:test:2", name: "Second", year: "2024", inLibrary: true },
      { type: "movie", id: "mpa:test:3", name: "Third" },
    ],
    shape: "landscape",
    more: {
      addon: "related",
      type: "movie",
      catalog: "example-studio",
      extra: { studio: "example-studio" },
    },
  }]);
});

test("addon row items are filtered by claimsMeta like related entries", async (t) => {
  fresh(t);
  const result = await titleExtras("movie", "mpa:test:1", "en", deps(async () => {
    throw new Error("TMDB must not be requested");
  }, {
    tmdb: undefined,
    meta: async () => ({
      id: "mpa:test:1",
      type: "movie",
      name: "First",
      offlineRelated: {
        addon: "related",
        extension: {
          v: 2,
          rows: [
            {
              kind: "studio",
              name: "Claimed",
              items: [
                { type: "movie", id: "mpa:test:2", name: "Allowed" },
                { type: "movie", id: "mpa:test:3", name: "Unclaimed" },
              ],
            },
            {
              kind: "studio",
              name: "Empty",
              items: [{ type: "movie", id: "mpa:test:4", name: "Unclaimed" }],
            },
          ],
        },
      },
    }),
    claimsMeta: (_addon, _type, id) => id === "mpa:test:2",
  }));

  assert.deepEqual(result.rows?.map((row) => ({
    name: row.name,
    items: row.items.map((item) => item.id),
  })), [{ name: "Claimed", items: ["mpa:test:2"] }]);
});

test("addon rows are absent when claimsMeta is absent", async (t) => {
  fresh(t);
  const result = await titleExtras("movie", "mpa:test:1", "en", deps(async () => {
    throw new Error("TMDB must not be requested");
  }, {
    tmdb: undefined,
    meta: async () => ({
      id: "mpa:test:1",
      type: "movie",
      name: "First",
      offlineRelated: {
        addon: "related",
        extension: {
          v: 2,
          rows: [{ kind: "studio", name: "Example Studio", items: [{ type: "movie", id: "mpa:test:2", name: "Second" }] }],
        },
      },
    }),
  }));

  assert.equal("rows" in result, false);
});

test("addon rows leave TMDB related titles unchanged", async (t) => {
  fresh(t);
  const fetchImpl: FetchLike = async (raw) => {
    const url = new URL(raw);
    if (url.pathname === "/3/movie/10") {
      return json({
        credits: { cast: [], crew: [] },
        recommendations: { results: [{ id: 20, title: "TMDB related", release_date: "2020-01-01", poster_path: "/related-20.jpg" }] },
        release_dates: { results: [] },
      });
    }
    if (url.pathname === "/3/movie/20/external_ids") return externalId(20);
    throw new Error(`Unexpected URL ${raw}`);
  };
  const result = await titleExtras("movie", "tmdb:10", "cs", deps(fetchImpl, {
    meta: async () => ({
      id: "tmdb:10",
      type: "movie",
      name: "Source",
      offlineRelated: {
        addon: "related",
        extension: {
          v: 2,
          rows: [{ kind: "studio", name: "Example Studio", items: [{ type: "movie", id: "mpa:test:2", name: "Row title" }] }],
        },
      },
    }),
    claimsMeta: () => true,
  }));

  assert.deepEqual(result.related, [{
    type: "movie",
    id: "tt0000020",
    name: "TMDB related",
    year: "2020",
    poster: "https://image.tmdb.org/t/p/w342/related-20.jpg",
  }]);
  assert.deepEqual(result.rows?.[0]?.items, [{ type: "movie", id: "mpa:test:2", name: "Row title" }]);
});

test("a usable addon related list replaces TMDB while empty, invalid or unclaimed lists fall back", async (t) => {
  fresh(t);
  const fetchImpl: FetchLike = async (raw) => {
    const url = new URL(raw);
    if (url.pathname === "/3/movie/10") {
      return json({
        credits: { cast: [], crew: [] },
        recommendations: { results: [{ id: 20, title: "TMDB related", release_date: "2020-01-01", poster_path: "/related-20.jpg" }] },
        release_dates: { results: [] },
      });
    }
    if (/^\/3\/movie\/20\/external_ids$/.test(url.pathname)) return externalId(20);
    throw new Error(`Unexpected URL ${raw}`);
  };
  const extension = (related: unknown) => ({ id: "tmdb:10", type: "movie", name: "Source", offlineRelated: { addon: "related", extension: { v: 1, related } } });
  const run = (meta: MetaItem, claimsMeta = () => true) => titleExtras("movie", "tmdb:10", "cs", deps(fetchImpl, {
    meta: async () => meta,
    claimsMeta,
  }));

  const replacement = await run(extension([
    { type: "series", id: "mpa:test:2", key: "hidden-key", videoId: "mpa:episode:1", name: "Addon related", posterShape: "landscape" },
  ]));
  assert.deepEqual(replacement.related, [{ type: "series", id: "mpa:test:2", name: "Addon related" }]);
  assert.equal(replacement.relatedShape, "landscape");
  assert.equal(replacement.source, "tmdb");
  assert.equal("key" in replacement.related[0]!, false);
  assert.equal("videoId" in replacement.related[0]!, false);
  assert.equal("posterShape" in replacement.related[0]!, false);

  for (const fallback of [
    await run(extension([])),
    await run(extension([{ type: "movie", id: "https://invalid", name: "Invalid" }])),
    await run(extension([{ type: "movie", id: "mpa:test:2", name: "Unclaimed" }]), () => false),
    await run({
      id: "tmdb:10",
      type: "movie",
      name: "Source",
      stremioOffline: { v: 1, related: [{ type: "movie", id: "mpa:test:2", name: "Legacy" }] },
    }),
  ]) {
    assert.deepEqual(fallback.related, [{
      type: "movie",
      id: "tt0000020",
      name: "TMDB related",
      year: "2020",
      poster: "https://image.tmdb.org/t/p/w342/related-20.jpg",
    }]);
    assert.equal("relatedShape" in fallback, false);
  }
});

test("one shared addon metadata answer marks inLibrary separately for each viewer", async (t) => {
  fresh(t);
  const meta: MetaItem = {
    id: "mpa:test:1",
    type: "movie",
    name: "Source",
    offlineRelated: {
      addon: "related",
      extension: { v: 1, related: [{ type: "movie", id: "mpa:test:2", name: "Related" }] },
    },
  };
  const run = (hasCopy: boolean, lookups: string[]) => titleExtras("movie", "mpa:test:1", "en", deps(async () => {
    throw new Error("TMDB must not be requested");
  }, {
    tmdb: undefined,
    meta: async () => meta,
    claimsMeta: () => true,
    copies: async (type, id) => {
      lookups.push(`${type}:${id}`);
      return hasCopy ? [{}] : [];
    },
  }));

  const firstLookups: string[] = [];
  const secondLookups: string[] = [];
  const withCopy = await run(true, firstLookups);
  const withoutCopy = await run(false, secondLookups);

  assert.equal(withCopy.related[0]?.inLibrary, true);
  assert.equal(withoutCopy.related[0]?.inLibrary, undefined);
  assert.notEqual(withCopy.related[0], withoutCopy.related[0]);
  assert.deepEqual(firstLookups, ["movie:mpa:test:2"]);
  assert.deepEqual(secondLookups, ["movie:mpa:test:2"]);
});

test("a TMDB failure answers addon data and is not requested again for ten minutes", async (t) => {
  fresh(t);
  let requests = 0;
  let now = 1_000;
  const fetchImpl: FetchLike = async () => {
    requests += 1;
    return json({ error: "refused" }, 401);
  };
  const input = deps(fetchImpl, {
    now: () => now,
    meta: async () => ({ id: "tt1", type: "movie", name: "Film", cast: ["Addon Actor"] }),
  });

  const failed = await titleExtras("movie", "tmdb:77", "cs", input);
  assert.equal(failed.source, "addon");
  assert.deepEqual(failed.people, [{ name: "Addon Actor", role: "cast" }]);
  assert.equal(requests, 1);

  now += FAILURE_TTL_MS - 1;
  assert.equal((await titleExtras("movie", "tmdb:77", "cs", input)).source, "addon");
  assert.equal(requests, 1, "the failure is reused inside ten minutes");

  now += 1;
  await titleExtras("movie", "tmdb:77", "cs", input);
  assert.equal(requests, 2, "ten minutes later TMDB is asked again");
});

test("the TMDB cache is isolated by API key and skipped entirely without a key", async (t) => {
  fresh(t);
  let requests = 0;
  const fetchImpl: FetchLike = async (raw) => {
    requests += 1;
    const url = new URL(raw);
    if (url.searchParams.get("api_key") === "invalid-key") return json({}, 401);
    return json({
      original_title: "Film",
      original_language: "en",
      credits: { cast: [{ name: "Actor", order: 0 }], crew: [] },
      recommendations: { results: [] },
      release_dates: { results: [] },
    });
  };
  const input = (apiKey?: string) => deps(fetchImpl, {
    ...(apiKey ? { tmdb: { apiKey, language: "cs" } } : { tmdb: undefined }),
    now: () => 1_000,
  });

  assert.equal((await titleExtras("movie", "tmdb:21", "cs", input("invalid-key"))).source, "addon");
  assert.equal(requests, 1);
  const valid = await titleExtras("movie", "tmdb:21", "cs", input("valid-key"));
  assert.equal(valid.source, "tmdb");
  assert.equal(requests, 2);
  const withoutKey = await titleExtras("movie", "tmdb:21", "cs", input());
  assert.equal(withoutKey.source, "addon");
  assert.equal(requests, 2);
});

test("concurrent extras requests share one pending TMDB build", async (t) => {
  fresh(t);
  let detailRequests = 0;
  let started!: () => void;
  const startedSignal = new Promise<void>((resolve) => { started = resolve; });
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  const fetchImpl: FetchLike = async (raw) => {
    if (new URL(raw).pathname === "/3/movie/22") {
      detailRequests += 1;
      started();
      await released;
      return json({
        credits: { cast: [], crew: [] },
        recommendations: { results: [] },
        release_dates: { results: [] },
      });
    }
    throw new Error(`Unexpected URL ${raw}`);
  };

  const first = titleExtras("movie", "tmdb:22", "cs", deps(fetchImpl, {
    meta: async () => ({ id: "tt1", type: "movie", name: "First" }),
  }));
  await startedSignal;
  const second = titleExtras("movie", "tmdb:22", "cs", deps(fetchImpl, {
    meta: async () => ({ id: "tt1", type: "movie", name: "Second" }),
  }));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(detailRequests, 1);
  release();
  const results = await Promise.all([first, second]);
  assert.deepEqual(results.map((result) => result.source), ["tmdb", "tmdb"]);
  assert.equal(detailRequests, 1);
});

test("one viewer leaving does not cancel the shared build another viewer still waits for", async (t) => {
  fresh(t);
  let detailRequests = 0;
  let started!: () => void;
  const startedSignal = new Promise<void>((resolve) => { started = resolve; });
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  const fetchImpl: FetchLike = async (raw) => {
    if (new URL(raw).pathname === "/3/movie/23") {
      detailRequests += 1;
      started();
      await released;
      return json({ credits: { cast: [], crew: [] }, recommendations: { results: [] }, release_dates: { results: [] } });
    }
    throw new Error(`Unexpected URL ${raw}`);
  };
  const leaving = new AbortController();
  const first = titleExtras("movie", "tmdb:23", "cs", deps(fetchImpl, {
    meta: async () => ({ id: "tt1", type: "movie", name: "First" }),
    signal: leaving.signal,
  }));
  await startedSignal;
  const second = titleExtras("movie", "tmdb:23", "cs", deps(fetchImpl, {
    meta: async () => ({ id: "tt1", type: "movie", name: "Second" }),
  }));
  await new Promise<void>((resolve) => setImmediate(resolve));
  leaving.abort();
  await assert.rejects(first);
  release();
  assert.equal((await second).source, "tmdb");
  assert.equal(detailRequests, 1);
});

test("a viewer joining right after the only one left gets a fresh build, not its cancellation", async (t) => {
  fresh(t);
  let detailRequests = 0;
  let started!: () => void;
  const startedSignal = new Promise<void>((resolve) => { started = resolve; });
  const fetchImpl: FetchLike = async (raw, init) => {
    if (new URL(raw).pathname === "/3/movie/25") {
      detailRequests += 1;
      started();
      if (detailRequests === 1) {
        await new Promise<void>((resolve) => init?.signal?.addEventListener("abort", () => resolve(), { once: true }));
        throw new Error("aborted");
      }
      return json({ credits: { cast: [], crew: [] }, recommendations: { results: [] }, release_dates: { results: [] } });
    }
    throw new Error(`Unexpected URL ${raw}`);
  };
  const leaving = new AbortController();
  const first = titleExtras("movie", "tmdb:25", "cs", deps(fetchImpl, { signal: leaving.signal }));
  first.catch(() => undefined);
  await startedSignal;
  leaving.abort();
  assert.equal((await titleExtras("movie", "tmdb:25", "cs", deps(fetchImpl))).source, "tmdb");
  await assert.rejects(first);
  assert.equal(detailRequests, 2);
});

test("an abandoned build that finishes late does not overwrite the newer answer", async (t) => {
  fresh(t);
  let detailRequests = 0;
  let idRequests = 0;
  let started!: () => void;
  const startedSignal = new Promise<void>((resolve) => { started = resolve; });
  let releaseOld!: () => void;
  const oldGate = new Promise<void>((resolve) => { releaseOld = resolve; });
  const fetchImpl: FetchLike = async (raw) => {
    const url = new URL(raw);
    if (url.pathname === "/3/movie/26") {
      detailRequests += 1;
      return json({
        overview: detailRequests === 1 ? "old" : "new",
        credits: { cast: [], crew: [] },
        recommendations: { results: [{ id: 99, title: "Related", release_date: "2020-01-01" }] },
        release_dates: { results: [] },
      });
    }
    if (url.pathname === "/3/movie/99/external_ids") {
      idRequests += 1;
      if (idRequests === 1) {
        started();
        await oldGate;
        throw new Error("network down");
      }
      return json({ imdb_id: "tt0000099" });
    }
    throw new Error(`Unexpected URL ${raw}`);
  };
  const leaving = new AbortController();
  const first = titleExtras("movie", "tmdb:26", "cs", deps(fetchImpl, { signal: leaving.signal }));
  first.catch(() => undefined);
  await startedSignal;
  leaving.abort();
  assert.equal((await titleExtras("movie", "tmdb:26", "cs", deps(fetchImpl))).overview, "new");
  releaseOld();
  await assert.rejects(first);
  for (let turn = 0; turn < 10; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal((await titleExtras("movie", "tmdb:26", "cs", deps(fetchImpl))).overview, "new");
  assert.equal(detailRequests, 2);
});

test("a build its only viewer left caches no failure", async (t) => {
  fresh(t);
  let detailRequests = 0;
  let started!: () => void;
  const startedSignal = new Promise<void>((resolve) => { started = resolve; });
  const fetchImpl: FetchLike = async (raw, init) => {
    if (new URL(raw).pathname === "/3/movie/24") {
      detailRequests += 1;
      started();
      if (detailRequests === 1) {
        await new Promise<void>((resolve) => init?.signal?.addEventListener("abort", () => resolve(), { once: true }));
        throw new Error("aborted");
      }
      return json({ credits: { cast: [], crew: [] }, recommendations: { results: [] }, release_dates: { results: [] } });
    }
    throw new Error(`Unexpected URL ${raw}`);
  };
  const leaving = new AbortController();
  const first = titleExtras("movie", "tmdb:24", "cs", deps(fetchImpl, { signal: leaving.signal }));
  await startedSignal;
  leaving.abort();
  await assert.rejects(first);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal((await titleExtras("movie", "tmdb:24", "cs", deps(fetchImpl))).source, "tmdb");
  assert.equal(detailRequests, 2);
});

test("a successful TMDB part is shared across viewers while library membership is per viewer", async (t) => {
  fresh(t);
  let detailRequests = 0;
  let externalRequests = 0;
  let now = 5_000;
  const fetchImpl: FetchLike = async (raw) => {
    const url = new URL(raw);
    if (url.pathname === "/3/movie/88") {
      detailRequests += 1;
      return json({
        original_title: "Shared Film",
        original_language: "en",
        credits: { cast: [{ name: "Actor", order: 0 }], crew: [] },
        recommendations: { results: [{ id: 501, title: "Related", release_date: "2020-01-01" }] },
        release_dates: { results: [] },
      });
    }
    externalRequests += 1;
    return externalId(501);
  };
  const first = deps(fetchImpl, {
    now: () => now,
    meta: async () => ({ id: "tt1", type: "movie", name: "First viewer meta", imdbRating: "9.3" }),
    copies: async () => [{}],
  });
  const second = deps(fetchImpl, {
    now: () => now,
    meta: async () => ({ id: "tt1", type: "movie", name: "Second viewer meta", imdbRating: 8 }),
    copies: async () => [],
  });

  const withCopy = await titleExtras("movie", "tmdb:88", "cs", first);
  now += SUCCESS_TTL_MS - 1;
  const withoutCopy = await titleExtras("movie", "tmdb:88", "cs", second);

  assert.equal(detailRequests, 1);
  assert.equal(externalRequests, 1);
  assert.equal(withCopy.related[0]?.inLibrary, true);
  assert.equal(withoutCopy.related[0]?.inLibrary, undefined);
  assert.notEqual(withoutCopy.related[0], withCopy.related[0], "viewer membership is composed into new objects");
  assert.deepEqual(withoutCopy.people, withCopy.people);
  assert.equal(withCopy.ratings.imdb, "9.3");
  assert.equal(withoutCopy.ratings.imdb, "8.0", "the viewer's own metadata supplies IMDb");
  assert.notEqual(withoutCopy, withCopy, "the viewer-dependent answer is composed afresh");
});

test("originalTitle and originalLanguage come through whenever TMDB knows them", async (t) => {
  fresh(t);
  const result = await titleExtras("movie", "tmdb:9", "cs", deps(async () => json({
    original_title: "The Same Film",
    original_language: "en",
    credits: { cast: [], crew: [] },
    recommendations: { results: [] },
    release_dates: { results: [] },
  }), {
    meta: async () => ({ id: "tt1", type: "movie", name: "  the SAME film  " }),
  }));

  assert.equal(result.originalTitle, "The Same Film");
  assert.equal(result.originalLanguage, "en");
});

test("nextEpisode picks the earliest valid future episode from out-of-order metadata without TMDB", async (t) => {
  fresh(t);
  const current = Date.parse("2026-10-31T12:00:00Z");
  const result = await titleExtras("series", "tt1", "cs", {
    now: () => current,
    meta: async () => ({
      id: "tt1",
      type: "series",
      name: "Show",
      videos: [
        { season: 0, episode: 1, name: "Special", released: "2026-11-01T00:00:00Z" },
        { season: 1, episode: 1, title: "Past", released: "2026-10-01T00:00:00Z" },
        { season: 1, episode: 2, released: "not a date" },
        { season: 1, episode: 3, name: "Later", released: "2026-12-01T00:00:00Z" },
        { season: "2", number: "1", title: "Soonest", released: "2026-11-02T00:00:00Z" },
      ],
    }),
    copies: async () => [],
  });

  assert.deepEqual(result.nextEpisode, {
    season: 2,
    episode: 1,
    name: "Soonest",
    released: "2026-11-02T00:00:00Z",
  });
});

test("unknown title types answer an empty addon result", async (t) => {
  fresh(t);
  const meta: MetaItem = { id: "x", type: "channel", name: "Channel" };
  const result = await titleExtras("channel", "x", "cs", {
    meta: async () => meta,
    copies: async () => [],
  });
  assert.deepEqual(result, { people: [], related: [], ratings: {}, videos: [], source: "addon" });
});

test("an addon id without IMDb finds TMDB through the meta's imdb_id", async (t) => {
  fresh(t);
  const calls: string[] = [];
  const fetchImpl: FetchLike = async (raw) => {
    const url = new URL(raw);
    calls.push(url.pathname);
    if (url.pathname === "/3/find/tt0241527") return json({ movie_results: [{ id: 671 }] });
    if (url.pathname === "/3/movie/671") {
      return json({ credits: { cast: [{ name: "Daniel Radcliffe", character: "Harry", order: 0 }], crew: [] }, recommendations: { results: [] }, release_dates: { results: [] } });
    }
    return json({}, 404);
  };
  const extras = await titleExtras("movie", "mpa:sosac:35da1549e221b6b74237", "cs", deps(fetchImpl, {
    meta: async () => ({ id: "mpa:sosac:35da1549e221b6b74237", type: "movie", name: "Harry Potter a Kámen mudrců", imdb_id: "tt0241527" }),
  }));
  assert.equal(extras.source, "tmdb");
  assert.equal(extras.people[0]?.name, "Daniel Radcliffe");
  assert.ok(calls.includes("/3/find/tt0241527"));
});

test("series extras carry w342 season posters and omit seasons when TMDB lists none", async (t) => {
  fresh(t);
  const fetchImpl: FetchLike = async (raw) => {
    const id = Number(/\/tv\/(\d+)$/.exec(new URL(raw).pathname)?.[1]);
    return json({
      recommendations: { results: [] },
      ...(id === 1396 ? {
        seasons: [
          { season_number: 2, poster_path: "/season-2.jpg", episode_count: 13 },
          { season_number: 1, poster_path: "/season-1.jpg", episode_count: 7 },
        ],
      } : {}),
    });
  };
  const withSeasons = await titleExtras("series", "tmdb:1396", "cs", deps(fetchImpl));
  assert.deepEqual(withSeasons.seasons, [
    { season: 1, poster: "https://image.tmdb.org/t/p/w342/season-1.jpg", episodes: 7 },
    { season: 2, poster: "https://image.tmdb.org/t/p/w342/season-2.jpg", episodes: 13 },
  ]);

  const withoutSeasons = await titleExtras("series", "tmdb:1397", "cs", deps(fetchImpl));
  assert.equal("seasons" in withoutSeasons, false);
});

test("a disk entry written without seasons is still served without a TMDB request", async (t) => {
  fresh(t);
  const dir = await diskCache(t);
  const key = `series:tmdb:60:cs:${keyFingerprint(config.apiKey)}`;
  const name = `${createHash("sha256").update(key).digest("hex").slice(0, 32)}.json`;
  const file = path.join(dir, name);
  await writeFile(file, JSON.stringify({
    version: 2,
    key,
    at: 1_000,
    value: {
      people: [{ id: 7, name: "Stored person", role: "cast" }],
      related: [],
      videos: [],
    },
  }));
  const original = await readFile(file, "utf8");
  const originalMtime = (await stat(file)).mtimeMs;

  let requests = 0;
  const result = await titleExtras("series", "tmdb:60", "cs", deps(async () => {
    requests += 1;
    throw new Error("the disk entry should answer");
  }, { now: () => 1_000 }));

  assert.deepEqual(result.people, [{ id: 7, name: "Stored person", role: "cast" }]);
  assert.equal("seasons" in result, false);
  assert.equal(requests, 0);
  await flushTitleExtrasDisk();
  assert.equal(await readFile(file, "utf8"), original);
  assert.equal((await stat(file)).mtimeMs, originalMtime);
});

test("seasonRatings needs TMDB and resolves an addon id through the meta IMDb id", async (t) => {
  fresh(t);
  let metaCalls = 0;
  const empty = { episodes: [], seasonAirDates: [], episodeNumbers: [], texts: [] };
  assert.deepEqual(await seasonRatings("mpa:x", 1, {
    meta: async () => {
      metaCalls += 1;
      return { id: "mpa:x", type: "series", name: "Show" };
    },
  }), empty);
  assert.equal(metaCalls, 0);

  const calls: string[] = [];
  const result = await seasonRatings("mpa:x", 1, {
    tmdb: config,
    meta: async () => ({ id: "mpa:x", type: "series", name: "Show", imdb_id: "tt1254207" }),
    fetchImpl: async (raw) => {
      const url = new URL(raw);
      calls.push(url.pathname);
      if (url.pathname === "/3/find/tt1254207") return json({ tv_results: [{ id: 1396 }] });
      if (url.pathname === "/3/tv/1396/season/1") {
        return json({ episodes: [{ id: 11, episode_number: 1, air_date: "2026-01-01", vote_average: 8.4, vote_count: 12 }] });
      }
      throw new Error(`Unexpected URL ${raw}`);
    },
  });
  assert.deepEqual(result.episodes, [
    { episode: 1, airDate: "2026-01-01", tmdbEpisodeId: 11, rating: 8.4, votes: 12 },
  ]);
  assert.ok(calls.includes("/3/find/tt1254207"));
});

test("a disk file with malformed entries is a miss, not a failure", async (t) => {
  fresh(t);
  const dir = await diskCache(t);
  const key = `movie:tmdb:41:cs:${keyFingerprint(config.apiKey)}`;
  const name = `${createHash("sha256").update(key).digest("hex").slice(0, 32)}.json`;
  await writeFile(path.join(dir, name), JSON.stringify({
    version: 1, key, at: 1_000, value: { people: [], related: [null], videos: [] },
  }));
  let details = 0;
  const result = await titleExtras("movie", "tmdb:41", "cs", deps(async () => {
    details += 1;
    return json({ credits: { cast: [], crew: [] }, recommendations: { results: [] }, release_dates: { results: [] } });
  }, { now: () => 1_000 }));
  assert.equal(details, 1, "the broken file is rebuilt from TMDB");
  assert.deepEqual(result.related, []);
});

test("a version-1 disk entry is ignored and rebuilt", async (t) => {
  fresh(t);
  const dir = await diskCache(t);
  const key = `movie:tmdb:43:cs:${keyFingerprint(config.apiKey)}`;
  const name = `${createHash("sha256").update(key).digest("hex").slice(0, 32)}.json`;
  await writeFile(path.join(dir, name), JSON.stringify({
    version: 1,
    key,
    at: 1_000,
    value: {
      people: [{ id: 7, name: "Old person", role: "cast" }],
      related: [],
      videos: [],
    },
  }));
  let details = 0;
  const result = await titleExtras("movie", "tmdb:43", "cs", deps(async () => {
    details += 1;
    return json({
      credits: { cast: [{ id: 8, name: "Fresh person", order: 0 }], crew: [] },
      recommendations: { results: [] },
      release_dates: { results: [] },
    });
  }, { now: () => 1_000 }));
  assert.equal(details, 1);
  assert.deepEqual(result.people, [{ id: 8, name: "Fresh person", role: "cast" }]);
});

test("a request cancelled before it joins leaves no unobserved rejection", async (t) => {
  fresh(t);
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(titleExtras("movie", "tt0111161", "cs", deps(async () => json({}), { signal: controller.signal })));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(unhandled, []);
});
