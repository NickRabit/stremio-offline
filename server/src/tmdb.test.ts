import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AppError } from "./errors.js";
import { flushLog, initLogger } from "./logger.js";
import { outbound, OutboundError } from "./outbound.js";
import { clearTmdbCache, clearTmdbSearchPause, tmdbCollection, tmdbCollectionName, tmdbExternalId, tmdbExternalIdResult, tmdbFindTvdb, tmdbGallery, tmdbIdOf, tmdbImage, tmdbMeta, tmdbMovieCollection, tmdbMovieReleases, tmdbSearch, tmdbSearchPauseMs, tmdbSeasonAirDates, tmdbSeasonRatings, tmdbSeriesFacts, tmdbTitleExtras, tmdbTrailer, verifyTmdbKey, type TmdbConfig } from "./tmdb.js";
import type { FetchLike } from "./debrid.js";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const chunkedBody = (chunkBytes: number, plannedChunks: number) => {
  let pulled = 0;
  let cancelled = false;
  const chunk = new Uint8Array(chunkBytes);
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled >= plannedChunks) {
        controller.close();
        return;
      }
      pulled += 1;
      controller.enqueue(chunk);
    },
    cancel() {
      cancelled = true;
    },
  });
  return { body, pulled: () => pulled, cancelled: () => cancelled };
};

const heldBody = () => {
  let started!: () => void;
  let cancelled!: () => void;
  let activate!: () => void;
  const activated = new Promise<void>((resolve) => { activate = resolve; });
  const readStarted = new Promise<void>((resolve) => { started = resolve; });
  const bodyCancelled = new Promise<void>((resolve) => { cancelled = resolve; });
  const response = new Response(new ReadableStream<Uint8Array>({
    async pull() {
      await activated;
      started();
      return new Promise<void>(() => undefined);
    },
    cancel() {
      cancelled();
    },
  }), { headers: { "content-type": "application/json" } });
  return { response, readStarted, bodyCancelled, activate };
};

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

const config: TmdbConfig = { apiKey: "test-key", language: "cs" };

const findMovie = { movie_results: [{ id: 31410 }], tv_results: [] };
const movieDetail = {
  id: 31410,
  title: "Návrat do budoucnosti",
  original_title: "Back to the Future",
  overview: "Marty se vydává do minulosti.",
  poster_path: "/back.jpg",
  backdrop_path: "/backdrop.jpg",
  release_date: "1985-07-03",
  genres: [{ id: 12, name: "Dobrodružný" }, { id: 35, name: "Komedie" }],
};

test("a TMDB failure is marked on the outcome, an unknown title is not", async () => {
  clearTmdbCache();
  const failed = { failed: false };
  assert.equal(await tmdbMeta("movie", "tt0090257", config, async () => new Response("down", { status: 503 }), undefined, failed), null);
  assert.equal(failed.failed, true);

  clearTmdbCache();
  const thrown = { failed: false };
  assert.equal(await tmdbMeta("movie", "tt0090257", config, async () => { throw new Error("ECONNRESET"); }, undefined, thrown), null);
  assert.equal(thrown.failed, true);

  clearTmdbCache();
  const unknown = { failed: false };
  assert.equal(await tmdbMeta("movie", "tt0090257", config, async () => json({ movie_results: [], tv_results: [] }), undefined, unknown), null);
  assert.equal(unknown.failed, false);
});

test("a missing direct TMDB detail is a clean miss", async () => {
  const outcome = { failed: false };
  const missing = await tmdbMeta("movie", "tmdb:123", config, async () => new Response(null, { status: 404 }), undefined, outcome);
  assert.equal(missing, null);
  assert.equal(outcome.failed, false);
});

test("a movie by IMDb id is resolved and mapped to Czech", async () => {
  clearTmdbCache();
  const calls: string[] = [];
  const fetchImpl: FetchLike = async (url) => {
    calls.push(url);
    return url.includes("/find/") ? json(findMovie) : json(movieDetail);
  };

  const result = await tmdbMeta("movie", "tt0090257", config, fetchImpl);

  assert.equal(calls.length, 2);
  assert.match(calls[0], /\/find\/tt0090257\?/);
  assert.match(calls[0], /external_source=imdb_id/);
  assert.match(calls[0], /api_key=test-key/);
  assert.match(calls[0], /language=cs/);
  assert.match(calls[1], /\/movie\/31410\?/);
  assert.match(calls[1], /api_key=test-key/);
  assert.match(calls[1], /language=cs/);
  if (!result) throw new Error("expected metadata");
  assert.equal(result.id, "tt0090257");
  assert.equal(result.type, "movie");
  assert.equal(result.name, "Návrat do budoucnosti");
  assert.equal(result.description, "Marty se vydává do minulosti.");
  assert.equal(result.nameLanguage, "cs");
  assert.equal("poster" in result, false);
  assert.equal("background" in result, false);
  assert.equal("year" in result, false);
  assert.equal("releaseInfo" in result, false);
  assert.equal("genres" in result, false);
});

test("a prefixed catalogue id is resolved through its IMDb segment", async () => {
  clearTmdbCache();
  const calls: string[] = [];
  const fetchImpl: FetchLike = async (url) => {
    calls.push(url);
    return url.includes("/find/") ? json(findMovie) : json(movieDetail);
  };

  const result = await tmdbMeta("movie", "mpa:webshare-index:tt0090257", config, fetchImpl);

  assert.match(calls[0], /\/find\/tt0090257\?/, "the IMDb id of the last segment, not the whole id");
  if (!result) throw new Error("expected metadata");
  assert.equal(result.id, "mpa:webshare-index:tt0090257", "the id the caller asked about is the one it gets back");
  assert.equal(result.name, "Návrat do budoucnosti");
  assert.equal(result.description, "Marty se vydává do minulosti.");
});

test("an id with no IMDb segment in it stays unresolved", async () => {
  clearTmdbCache();
  const fetchImpl: FetchLike = async () => {
    throw new Error("TMDB is not asked about an id it cannot read");
  };

  assert.equal(await tmdbMeta("movie", "mpa:webshare-index:title:movie:grinch-2018", config, fetchImpl), null);
  assert.equal(await tmdbMeta("movie", "some-addon:12345", config, fetchImpl), null);
});

test("artwork on maps the poster and backdrop and nothing else", async () => {
  clearTmdbCache();
  const fetchImpl: FetchLike = async (url) =>
    url.includes("/find/") ? json(findMovie) : json(movieDetail);

  const result = await tmdbMeta("movie", "tt0090257", { ...config, artwork: true }, fetchImpl);

  if (!result) throw new Error("expected metadata");
  assert.equal(result.poster, "https://image.tmdb.org/t/p/w500/back.jpg");
  assert.equal(result.background, "https://image.tmdb.org/t/p/w1280/backdrop.jpg");
  assert.equal("genres" in result, false);
  assert.equal("year" in result, false);
});

test("an empty overview leaves the description off", async () => {
  clearTmdbCache();
  const fetchImpl: FetchLike = async (url) =>
    url.includes("/find/") ? json(findMovie) : json({ ...movieDetail, overview: "" });

  const result = await tmdbMeta("movie", "tt0090257", config, fetchImpl);

  if (!result) throw new Error("expected metadata");
  assert.equal("description" in result, false);
});

test("a tmdb id skips the imdb lookup", async () => {
  clearTmdbCache();
  const calls: string[] = [];
  const fetchImpl: FetchLike = async (url) => { calls.push(url); return json(movieDetail); };

  const result = await tmdbMeta("movie", "tmdb:31410", config, fetchImpl);

  assert.equal(calls.length, 1);
  assert.match(calls[0], /\/movie\/31410\?/);
  if (!result) throw new Error("expected metadata");
  assert.equal(result.id, "tmdb:31410");
});

test("TMDB trailers prefer official entries and ignore other video kinds", async () => {
  clearTmdbCache();
  const calls: string[] = [];
  const result = await tmdbTrailer("movie", "tmdb:31410", config, async (url) => {
    calls.push(url);
    return json({ results: [
      { key: "aaaaaaaaaaa", site: "YouTube", type: "Teaser", official: true },
      { key: "bbbbbbbbbbb", site: "Vimeo", type: "Trailer", official: true },
      { key: "ccccccccccc", site: "YouTube", type: "Trailer", iso_639_1: "cs" },
      { key: "ddddddddddd", site: "YouTube", type: "Trailer", official: true, iso_639_1: "en", name: "Official" },
    ] });
  });
  assert.match(calls[0]!, /\/movie\/31410\/videos\?/);
  assert.deepEqual(result, { youtubeId: "ddddddddddd", title: "Official" });
});

test("TMDB trailers resolve an IMDb series through the tv endpoint", async () => {
  clearTmdbCache();
  const calls: string[] = [];
  const result = await tmdbTrailer("series", "tt0903747", config, async (url) => {
    calls.push(url);
    return url.includes("/find/") ? json({ movie_results: [], tv_results: [{ id: 1396 }] })
      : json({ results: [{ key: "eeeeeeeeeee", site: "YouTube", type: "Trailer", iso_639_1: "en" }] });
  });
  assert.match(calls[1]!, /\/tv\/1396\/videos\?/);
  assert.deepEqual(result, { youtubeId: "eeeeeeeeeee" });
});

test("TMDB trailer selection falls back to the UI language, then English, then the first", async () => {
  clearTmdbCache();
  const byLanguage = async (language: string) => tmdbTrailer("movie", "tmdb:31410", { ...config, language }, async () => json({ results: [
    { key: "aaaaaaaaaaa", site: "YouTube", type: "Trailer", iso_639_1: "de" },
    { key: "bbbbbbbbbbb", site: "YouTube", type: "Trailer", iso_639_1: "en" },
    { key: "ccccccccccc", site: "YouTube", type: "Trailer", iso_639_1: "cs" },
  ] }));
  assert.deepEqual(await byLanguage("cs"), { youtubeId: "ccccccccccc" }, "the interface language wins");
  assert.deepEqual(await byLanguage("fr"), { youtubeId: "bbbbbbbbbbb" }, "English is the next best thing");
  clearTmdbCache();
  assert.deepEqual(await tmdbTrailer("movie", "tmdb:31410", config, async () => json({ results: [
    { key: "aaaaaaaaaaa", site: "YouTube", type: "Trailer" },
    { key: "bbbbbbbbbbb", site: "YouTube", type: "Trailer" },
  ] })), { youtubeId: "aaaaaaaaaaa" }, "with nothing to choose by, TMDB's order decides");
});

test("TMDB answers nothing for a video list it cannot use, a refusal, or malformed JSON", async () => {
  clearTmdbCache();
  const unusable = { results: [{ key: "aaaaaaaaaaa", site: "YouTube", type: "Clip" }, { key: "short", site: "YouTube", type: "Trailer" }] };
  assert.equal(await tmdbTrailer("movie", "tmdb:31410", config, async () => json(unusable)), null);
  assert.equal(await tmdbTrailer("movie", "tmdb:31411", config, async () => json({ error: "refused" }, 500)), null);
  assert.equal(await tmdbTrailer("movie", "tmdb:31412", config, async () => new Response("<html>", { headers: { "content-type": "application/json" } })), null);
});

test("a series is read from the tv endpoint", async () => {
  clearTmdbCache();
  const calls: string[] = [];
  const detail = {
    id: 1396, name: "Perníkový táta", original_name: "Breaking Bad", overview: "Učitel chemie.",
    first_air_date: "2008-01-20", poster_path: null, genres: [{ id: 18, name: "Drama" }],
  };
  const fetchImpl: FetchLike = async (url) => { calls.push(url); return json(detail); };

  const result = await tmdbMeta("series", "tmdb:1396", config, fetchImpl);

  assert.equal(calls.length, 1);
  assert.match(calls[0], /\/tv\/1396\?/);
  if (!result) throw new Error("expected metadata");
  assert.equal(result.name, "Perníkový táta");
  assert.equal("year" in result, false);
  assert.equal("releaseInfo" in result, false);
  assert.equal("poster" in result, false);
});

test("tmdbImage composes a URL and answers undefined without a path", () => {
  assert.equal(tmdbImage("/back.jpg", "w500"), "https://image.tmdb.org/t/p/w500/back.jpg");
  assert.equal(tmdbImage("/cast.jpg", "w185"), "https://image.tmdb.org/t/p/w185/cast.jpg");
  assert.equal(tmdbImage("/poster.jpg", "w342"), "https://image.tmdb.org/t/p/w342/poster.jpg");
  assert.equal(tmdbImage(undefined, "w1280"), undefined);
  assert.equal(tmdbImage(null, "w1280"), undefined);
  assert.equal(tmdbImage("", "w1280"), undefined);
});

test("tmdbIdOf resolves through the shared find cache", async () => {
  clearTmdbCache();
  let finds = 0;
  const fetchImpl: FetchLike = async () => {
    finds += 1;
    return json(findMovie);
  };
  assert.equal(await tmdbIdOf("movie", "tt0090257", config, fetchImpl), 31410);
  assert.equal(await tmdbIdOf("movie", "tt0090257", config, fetchImpl), 31410);
  assert.equal(finds, 1);
});

test("tmdbTitleExtras reads movie credits, recommendations and certifications in one request", async () => {
  const calls: string[] = [];
  const fetchImpl: FetchLike = async (url) => {
    calls.push(url);
    return json({
      original_title: "Back to the Future",
      original_language: "en",
      vote_average: 8.69,
      vote_count: 23_000,
      credits: {
        cast: [
          { name: "Michael J. Fox", character: "Marty McFly", profile_path: "/fox.jpg", order: 0 },
          { character: "Ignored without a name", profile_path: "/nobody.jpg", order: 1 },
        ],
        crew: [
          { name: "Robert Zemeckis", job: "Director", profile_path: "/zemeckis.jpg" },
          { name: "Robert Zemeckis", job: "Writer" },
          { name: "Bob Gale", job: "Novel" },
        ],
      },
      recommendations: {
        results: [
          { id: 105, title: "Back to the Future Part II", release_date: "1989-11-22", poster_path: "/part2.jpg" },
          { id: 106, name: "Back to the Future Part III", first_air_date: "1990-05-25" },
        ],
      },
      release_dates: {
        results: [
          { iso_3166_1: "CZ", release_dates: [
            { certification: "", type: 3 },
            { certification: "12", type: 4 },
            { certification: "15", type: 3 },
          ] },
          { iso_3166_1: "US", release_dates: [{ certification: "PG", type: 4 }] },
        ],
      },
      videos: {
        results: [
          { key: "abcDEF12345", name: "Official Trailer", type: "Trailer", site: "YouTube", official: true, iso_639_1: "en" },
          { name: "Missing key", type: "Trailer", site: "YouTube" },
          { key: "missingName", type: "Teaser", site: "YouTube" },
        ],
      },
    });
  };

  const result = await tmdbTitleExtras("movie", 31410, config, fetchImpl);

  assert.equal(calls.length, 1);
  const url = new URL(calls[0]!);
  assert.equal(url.pathname, "/3/movie/31410");
  assert.equal(url.searchParams.get("append_to_response"), "credits,recommendations,release_dates,videos");
  assert.equal(url.searchParams.get("language"), "cs");
  assert.equal(url.searchParams.get("include_video_language"), "cs,en,null");
  assert.deepEqual(result, {
    originalTitle: "Back to the Future",
    originalLanguage: "en",
    voteAverage: 8.69,
    voteCount: 23_000,
    createdBy: [],
    cast: [{
      name: "Michael J. Fox",
      character: "Marty McFly",
      profilePath: "/fox.jpg",
      order: 0,
    }],
    crew: [
      { name: "Robert Zemeckis", job: "Director", profilePath: "/zemeckis.jpg" },
      { name: "Robert Zemeckis", job: "Writer" },
      { name: "Bob Gale", job: "Novel" },
    ],
    recommendations: [
      { tmdbId: 105, name: "Back to the Future Part II", date: "1989-11-22", posterPath: "/part2.jpg" },
      { tmdbId: 106, name: "Back to the Future Part III", date: "1990-05-25" },
    ],
    videos: [
      { key: "abcDEF12345", name: "Official Trailer", type: "Trailer", site: "YouTube", official: true, language: "en" },
    ],
    certifications: { CZ: "15", US: "PG" },
    seasons: [],
  });
});

test("tmdbTitleExtras reads TV aggregate roles, jobs, creators and ratings", async () => {
  const calls: string[] = [];
  const result = await tmdbTitleExtras("series", 1396, config, async (url) => {
    calls.push(url);
    return json({
      original_name: "Breaking Bad",
      original_language: "en",
      created_by: [{ name: "Vince Gilligan", profile_path: "/vince.jpg" }],
      aggregate_credits: {
        cast: [{
          name: "Bryan Cranston",
          profile_path: "/bryan.jpg",
          order: 2,
          roles: [{ character: "Walter White" }, { character: "Other role" }],
        }],
        crew: [{
          name: "Vince Gilligan",
          profile_path: "/vince.jpg",
          jobs: [{ job: "Creator" }, { job: "Director" }, { job: "Writer" }],
        }],
      },
      recommendations: { results: [{ id: 60059, name: "Better Call Saul", first_air_date: "2015-02-08" }] },
      content_ratings: {
        results: [
          { iso_3166_1: "CZ", rating: "18" },
          { iso_3166_1: "US", rating: "TV-MA" },
        ],
      },
    });
  });

  assert.equal(calls.length, 1);
  const url = new URL(calls[0]!);
  assert.equal(url.pathname, "/3/tv/1396");
  assert.equal(url.searchParams.get("append_to_response"), "aggregate_credits,recommendations,content_ratings,videos");
  assert.equal(url.searchParams.get("include_video_language"), "cs,en,null");
  assert.deepEqual(result?.createdBy, [{ name: "Vince Gilligan", profilePath: "/vince.jpg" }]);
  assert.deepEqual(result?.cast, [{
    name: "Bryan Cranston",
    character: "Walter White",
    profilePath: "/bryan.jpg",
    order: 2,
  }]);
  assert.deepEqual(result?.crew, [
    { name: "Vince Gilligan", job: "Creator", profilePath: "/vince.jpg" },
    { name: "Vince Gilligan", job: "Director", profilePath: "/vince.jpg" },
    { name: "Vince Gilligan", job: "Writer", profilePath: "/vince.jpg" },
  ]);
  assert.deepEqual(result?.recommendations, [{
    tmdbId: 60059,
    name: "Better Call Saul",
    date: "2015-02-08",
  }]);
  assert.deepEqual(result?.certifications, { CZ: "18", US: "TV-MA" });
});

test("tmdbTitleExtras answers null on refusals, malformed JSON and a transport failure", async () => {
  assert.equal(await tmdbTitleExtras("movie", 1, config, async () => json({}, 401)), null);
  assert.equal(await tmdbTitleExtras("movie", 2, config, async () => json({}, 404)), null);
  assert.equal(await tmdbTitleExtras("movie", 3, config, async () => json({}, 429)), null);
  assert.equal(await tmdbTitleExtras("movie", 4, config, async () =>
    new Response("<html>", { headers: { "content-type": "application/json" } })), null);
  assert.equal(await tmdbTitleExtras("movie", 5, config, async () => {
    throw new Error("TMDB timed out");
  }), null);
});

test("tmdbTitleExtras tolerates every appended section being absent", async () => {
  const result = await tmdbTitleExtras("movie", 6, config, async () => json({}));
  assert.deepEqual(result, {
    createdBy: [],
    cast: [],
    crew: [],
    recommendations: [],
    videos: [],
    certifications: {},
    seasons: [],
  });
});

test("an imdb id TMDB does not know answers null", async () => {
  clearTmdbCache();
  const fetchImpl: FetchLike = async () => json({ movie_results: [], tv_results: [] });
  assert.equal(await tmdbMeta("movie", "tt0000000", config, fetchImpl), null);
});

test("a repeated imdb lookup makes no second find call", async () => {
  clearTmdbCache();
  let finds = 0;
  const fetchImpl: FetchLike = async (url) => {
    if (url.includes("/find/")) { finds += 1; return json(findMovie); }
    return json(movieDetail);
  };

  await tmdbMeta("movie", "tt0090257", config, fetchImpl);
  await tmdbMeta("movie", "tt0090257", config, fetchImpl);

  assert.equal(finds, 1);
});

test("a cancelled find body is not cached as a miss and a healthy retry resolves normally", async () => {
  clearTmdbCache();
  const held = heldBody();
  const controller = new AbortController();
  let finds = 0;
  let details = 0;
  let findStarted!: () => void;
  const findStartedSignal = new Promise<void>((resolve) => { findStarted = resolve; });
  const fetchImpl: FetchLike = async (url) => {
    if (url.includes("/find/")) {
      finds += 1;
      if (finds === 1) {
        findStarted();
        return held.response;
      }
      return json(findMovie);
    }
    details += 1;
    return json(movieDetail);
  };

  const cancelled = tmdbMeta("movie", "tt0090257", config, fetchImpl, controller.signal);
  await prompt(findStartedSignal, "the TMDB find request");
  held.activate();
  await prompt(held.readStarted, "the TMDB find body read");
  controller.abort();
  await assert.rejects(cancelled, (error: unknown) => error instanceof OutboundError && error.code === "cancelled");
  await prompt(held.bodyCancelled, "the TMDB find body cancel");
  assert.equal(details, 0);

  const retried = await tmdbMeta("movie", "tt0090257", config, fetchImpl, new AbortController().signal);
  assert.equal(retried?.name, movieDetail.title);
  assert.equal(finds, 2, "the cancelled lookup left no negative id-cache entry");
  assert.equal(details, 1);

  const cached = await tmdbMeta("movie", "tt0090257", config, fetchImpl, new AbortController().signal);
  assert.equal(cached?.name, movieDetail.title);
  assert.equal(finds, 2, "the successful lookup is cached");
  assert.equal(details, 2);

  assert.equal(outbound.diagnostics().find((entry) => entry.host === "api.themoviedb.org")?.failures ?? 0, 0);
});

test("a cancelled trailer videos body aborts promptly and a healthy retry answers normally", async () => {
  clearTmdbCache();
  const held = heldBody();
  const controller = new AbortController();
  let videoRequests = 0;
  let videoStarted!: () => void;
  const videoStartedSignal = new Promise<void>((resolve) => { videoStarted = resolve; });
  const fetchImpl: FetchLike = async (url) => {
    assert.match(url, /\/movie\/31410\/videos\?/);
    videoRequests += 1;
    if (videoRequests === 1) {
      videoStarted();
      return held.response;
    }
    return json({ results: [{ key: "jjjjjjjjjjj", site: "YouTube", type: "Trailer" }] });
  };

  const cancelled = tmdbTrailer("movie", "tmdb:31410", config, fetchImpl, controller.signal);
  await prompt(videoStartedSignal, "the TMDB videos request");
  held.activate();
  await prompt(held.readStarted, "the TMDB videos body read");
  controller.abort();
  await assert.rejects(cancelled, (error: unknown) => error instanceof OutboundError && error.code === "cancelled");
  await prompt(held.bodyCancelled, "the TMDB videos body cancel");
  assert.equal(videoRequests, 1);

  assert.deepEqual(
    await tmdbTrailer("movie", "tmdb:31410", config, fetchImpl, new AbortController().signal),
    { youtubeId: "jjjjjjjjjjj" },
  );
  assert.equal(videoRequests, 2);
  assert.equal(outbound.diagnostics().find((entry) => entry.host === "api.themoviedb.org")?.failures ?? 0, 0);
});

test("a revoked key answers null instead of throwing", async () => {
  clearTmdbCache();
  const fetchImpl: FetchLike = async (url) =>
    url.includes("/find/") ? json(findMovie) : json({ status_message: "Invalid API key" }, 401);

  assert.equal(await tmdbMeta("movie", "tt0090257", config, fetchImpl), null);
});

test("verifyTmdbKey accepts a good key and rejects a refused one", async () => {
  const calls: string[] = [];
  await verifyTmdbKey("good-key", async (url) => { calls.push(url); return json({ images: {} }); });
  assert.match(calls[0], /\/configuration\?/);
  assert.match(calls[0], /api_key=good-key/);

  await assert.rejects(
    verifyTmdbKey("bad-key", async () => json({ status_message: "Invalid API key" }, 401)),
    (error: unknown) => error instanceof AppError && error.messageKey === "err.tmdbKeyRejected",
  );
});

const searchRow = (over: Record<string, unknown> = {}) => ({
  id: 31410, title: "Návrat do budoucnosti", original_title: "Back to the Future",
  release_date: "1985-07-03", poster_path: "/back.jpg", backdrop_path: "/backdrop.jpg", ...over,
});

test("a title search maps a movie page and keeps the original name and year", async () => {
  clearTmdbCache();
  const calls: string[] = [];
  const result = await tmdbSearch("movie", "Navrat do budoucnosti", config, async (url) => {
    calls.push(url);
    return json({ results: [searchRow(), { id: 12, title: "" }, searchRow({ id: 99, title: "Bez roku", release_date: "" })] });
  });

  assert.equal(calls.length, 1);
  assert.match(calls[0]!, /\/search\/movie\?/);
  assert.match(calls[0]!, /include_adult=false/);
  assert.match(calls[0]!, /page=1/);
  assert.match(calls[0]!, /language=cs/);
  assert.equal(result.length, 2, "a row without a name is dropped");
  assert.deepEqual(result[0], {
    id: "tmdb:31410", type: "movie", name: "Návrat do budoucnosti", originalTitle: "Back to the Future",
    releaseInfo: "1985", released: "1985-07-03", poster: "https://image.tmdb.org/t/p/w500/back.jpg",
    background: "https://image.tmdb.org/t/p/w1280/backdrop.jpg",
  });
  assert.equal("releaseInfo" in result[1]!, false, "a missing release date is not invented");
});

test("a title search reads the tv endpoint and the series name", async () => {
  clearTmdbCache();
  const calls: string[] = [];
  const result = await tmdbSearch("series", "Pernikovy tata", config, async (url) => {
    calls.push(url);
    return json({ results: [{ id: 1396, name: "Perníkový táta", original_name: "Breaking Bad", first_air_date: "2008-01-20" }] });
  });

  assert.match(calls[0]!, /\/search\/tv\?/);
  assert.deepEqual(result, [{
    id: "tmdb:1396", type: "series", name: "Perníkový táta", originalTitle: "Breaking Bad",
    releaseInfo: "2008", released: "2008-01-20",
  }]);
});

test("a series row carries its origin countries for the matcher", async () => {
  clearTmdbCache();
  const result = await tmdbSearch("series", "The Office", config, async () => json({
    results: [{ id: 2316, name: "The Office", original_name: "The Office", first_air_date: "2005-03-24", origin_country: ["US"] }],
  }));
  assert.deepEqual(result[0]?.originCountry, ["US"]);
});

test("a search row carries the vote count and the release day the matcher needs", async () => {
  clearTmdbCache();
  const result = await tmdbSearch("movie", "Navrat do budoucnosti", config, async () => json({
    results: [
      searchRow({ vote_count: 33000 }),
      searchRow({ id: 99, vote_count: "many" }),
      searchRow({ id: 98, release_date: "30.7.1985" }),
    ],
  }));

  assert.equal(result[0]!.voteCount, 33000);
  assert.equal(result[0]!.released, "1985-07-03");
  assert.equal("voteCount" in result[1]!, false, "a vote count that is not a number is not invented");
  assert.equal("released" in result[2]!, false, "a date that is not a day of the month is not invented");
});

test("a known year narrows the search the way each medium spells it", async () => {
  clearTmdbCache();
  const movieCalls: string[] = [];
  await tmdbSearch("movie", "Jackass", config, async (url) => { movieCalls.push(url); return json({ results: [] }); }, { year: 2010 });
  assert.match(movieCalls[0]!, /\/search\/movie\?/);
  assert.match(movieCalls[0]!, /year=2010/);

  const seriesCalls: string[] = [];
  await tmdbSearch("series", "Peppa Pig", config, async (url) => { seriesCalls.push(url); return json({ results: [] }); }, { year: 2004 });
  assert.match(seriesCalls[0]!, /first_air_date_year=2004/);

  const plain: string[] = [];
  await tmdbSearch("movie", "Jackass", config, async (url) => { plain.push(url); return json({ results: [] }); });
  assert.equal(/year=/.test(plain[0]!), false, "a search without a year asks without one");
});

test("a search that times out, is refused or answers rubbish is an empty list", async () => {
  clearTmdbCache();
  clearTmdbSearchPause();
  const timeout = Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
  assert.deepEqual(await tmdbSearch("movie", "Anything", config, async () => { throw timeout; }), []);
  assert.deepEqual(await tmdbSearch("movie", "Anything", config, async () => json({ results: [] }, 401)), []);
  assert.deepEqual(await tmdbSearch("movie", "Anything", config, async () => new Response("<html>", { headers: { "content-type": "application/json" } })), []);
  assert.deepEqual(await tmdbSearch("movie", "   ", config, async () => json({ results: [searchRow()] })), []);
});

test("an oversized chunked search response is cancelled before the whole body is read", async () => {
  clearTmdbCache();
  const source = chunkedBody(1024 * 1024, 64);

  assert.deepEqual(await tmdbSearch("movie", "Anything", config, async () => new Response(source.body)), []);
  assert.equal(source.cancelled(), true);
  assert.ok(source.pulled() < 20, `the response stopped after ${source.pulled()} chunks`);
});

test("a 429 with Retry-After stops asking for the next title instead of retrying each one", async () => {
  clearTmdbCache();
  clearTmdbSearchPause();
  let calls = 0;
  const fetchImpl: FetchLike = async () => {
    calls += 1;
    return new Response(JSON.stringify({ status_message: "rate limited" }), {
      status: 429, headers: { "content-type": "application/json", "retry-after": "30" },
    });
  };
  assert.deepEqual(await tmdbSearch("movie", "First", config, fetchImpl), []);
  assert.deepEqual(await tmdbSearch("movie", "Second", config, fetchImpl), []);
  assert.deepEqual(await tmdbSearch("movie", "Third", config, fetchImpl), []);
  assert.equal(calls, 1, "the wait the provider asked for is honoured, not retried per title");
  clearTmdbSearchPause();
  assert.deepEqual(await tmdbSearch("movie", "Fourth", config, async () => json({ results: [searchRow()] })).then((rows) => rows.length), 1);
});

test("a rate limit without a deadline pauses searches for ten seconds", async () => {
  clearTmdbSearchPause();
  try {
    const outcome = { failed: false, refused: false };
    assert.deepEqual(await tmdbSearch("movie", "Heat", config, async () => json({}, 429), { outcome }), []);
    assert.equal(outcome.failed, true);
    assert.ok(tmdbSearchPauseMs() > 9_000 && tmdbSearchPauseMs() <= 10_000);
  } finally { clearTmdbSearchPause(); }
});

test("the search pause also waits for the outbound guard's TMDB cooldown", async () => {
  clearTmdbSearchPause();
  outbound.closeAfterOutage(0);
  try {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      try { await outbound.run("api.themoviedb.org", async () => json({}, 503)); }
      catch { break; }
    }
    assert.equal(outbound.diagnostics().find((row) => row.host === "api.themoviedb.org")?.state, "open");
    assert.ok(tmdbSearchPauseMs() > 0, "a retry must not wake into the breaker's remaining cooldown");
  } finally {
    outbound.closeAfterOutage(0);
    clearTmdbSearchPause();
  }
});

test("a refused search is distinct from a transport or rate-limit failure", async () => {
  clearTmdbSearchPause();
  for (const status of [401, 403]) {
    const outcome: { failed: boolean; refused?: boolean } = { failed: false };
    assert.deepEqual(await tmdbSearch("movie", "Heat", config, async () => json({}, status), { outcome }), []);
    assert.equal(outcome.failed, true);
    assert.equal(outcome.refused, true);
  }

  const malformed = { failed: false };
  assert.deepEqual(await tmdbSearch("movie", "Heat", config, async () => json({}), { outcome: malformed }), []);
  assert.equal(malformed.failed, true);
});

test("an external id lookup answers the IMDb id, or nothing when there is none", async () => {
  clearTmdbCache();
  const calls: string[] = [];
  const withId = await tmdbExternalIdResult("movie", 31410, config, async (url) => {
    calls.push(url);
    return json({ id: 31410, imdb_id: "tt0090257" });
  });
  assert.match(calls[0]!, /\/movie\/31410\/external_ids\?/);
  assert.equal(new URL(calls[0]!).searchParams.has("language"), false);
  assert.deepEqual(withId, { status: "found", imdb: "tt0090257" });

  let noneRequests = 0;
  const none = async () => {
    noneRequests += 1;
    return json({ id: 1396, imdb_id: null });
  };
  assert.deepEqual(await tmdbExternalIdResult("series", 1396, config, none), { status: "none" });
  assert.deepEqual(await tmdbExternalIdResult("series", 1396, config, none), { status: "none" });
  assert.equal(noneRequests, 1);
  assert.equal(await tmdbExternalId("series", 1397, config, async () => json({ id: 1397, imdb_id: "nm0001" })), null, "a non-IMDb id is not used");
  assert.equal(await tmdbExternalId("movie", 0, config, async () => json({ imdb_id: "tt1" })), null);
  assert.equal(await tmdbExternalId("movie", 31411, config, async () => json({}, 500)), null);
});

test("a TVDB id is looked up as the kind it belongs to, and a failure is not a miss", async () => {
  const calls: string[] = [];
  const both = async (url: string) => { calls.push(url); return json({ movie_results: [{ id: 7 }], tv_results: [{ id: 1396 }] }); };
  assert.deepEqual(await tmdbFindTvdb("series", "81189", config, both), { status: "found", tmdbId: 1396 });
  assert.deepEqual(await tmdbFindTvdb("movie", "81189", config, both), { status: "found", tmdbId: 7 });
  assert.equal(new URL(calls[0]!).pathname, "/3/find/81189");
  assert.equal(new URL(calls[0]!).searchParams.get("external_source"), "tvdb_id");
  assert.deepEqual(await tmdbFindTvdb("series", "1", config, async () => json({ movie_results: [{ id: 7 }], tv_results: [] })), { status: "none" });
  assert.deepEqual(await tmdbFindTvdb("series", "1", config, async () => json({}, 404)), { status: "none" });
  assert.deepEqual(await tmdbFindTvdb("series", "1", config, async () => json({}, 503)), { status: "failed" });
  assert.deepEqual(await tmdbFindTvdb("series", "1", config, async () => new Response("<html>")), { status: "failed" });
  assert.deepEqual(await tmdbFindTvdb("series", "1", config, async () => { throw new Error("offline"); }), { status: "failed" });
});

test("the year and the original title come only when they are asked for", async () => {
  clearTmdbCache();
  const detail = async () => json({ id: 31410, title: "Počátek", original_title: "Inception", release_date: "2010-07-16" });
  const plain = await tmdbMeta("movie", "tmdb:31410", config, detail);
  assert.equal(plain?.releaseInfo, undefined);
  assert.equal(plain?.originalTitle, undefined);
  clearTmdbCache();
  const identity = await tmdbMeta("movie", "tmdb:31410", { ...config, identity: true }, detail);
  assert.equal(identity?.releaseInfo, "2010");
  assert.equal(identity?.originalTitle, "Inception");
});

test("a movie runtime comes from TMDB only when the caller asks for it", async () => {
  const movie = async () => json({
    id: 31410, title: "Inception", release_date: "2010-07-16",
    runtime: 148, episode_run_time: [148],
  });
  const off = await tmdbMeta("movie", "tmdb:31410", config, movie);
  assert.equal("runtime" in (off ?? {}), false);
  const on = await tmdbMeta("movie", "tmdb:31410", { ...config, runtime: true }, movie);
  assert.equal(on?.runtime, "148 min");

  const invalid = await tmdbMeta("movie", "tmdb:31411", { ...config, runtime: true }, async () => json({
    id: 31411, title: "Heat", runtime: 0, episode_run_time: [113],
  }));
  assert.equal("runtime" in (invalid ?? {}), false, "only a positive movie runtime is used");
  const series = await tmdbMeta("series", "tmdb:1396", { ...config, runtime: true }, async () => json({
    id: 1396, name: "Breaking Bad", runtime: 47, episode_run_time: [47],
  }));
  assert.equal("runtime" in (series ?? {}), false, "a series runtime is not copied as a film runtime");
});

test("a title search that failed says so to a caller that asks", async () => {
  clearTmdbSearchPause();
  const ask = async (fetchImpl: Parameters<typeof tmdbSearch>[3]) => {
    const outcome = { failed: false };
    await tmdbSearch("movie", "Film", config, fetchImpl, { outcome });
    return outcome.failed;
  };
  assert.equal(await ask(async () => json({ results: [] })), false);
  assert.equal(await ask(async () => json({}, 500)), true);
  assert.equal(await ask(async () => { throw new Error("offline"); }), true);
  assert.equal(await ask(async () => new Response("<html>")), true);
});

test("movie collection membership distinguishes found, none, missing and failed", async () => {
  const calls: string[] = [];
  assert.deepEqual(await tmdbMovieCollection(31410, config, async (url) => {
    calls.push(url);
    return json({ belongs_to_collection: { id: 314 }, genres: [{ id: 35 }, { id: 28 }, { id: 35 }], runtime: 101 });
  }), { status: "found", collectionId: 314, facts: { genres: ["action", "comedy"], runtime: 101 } });
  assert.equal(new URL(calls[0]!).pathname, "/3/movie/31410");
  assert.equal(new URL(calls[0]!).searchParams.has("append_to_response"), false);

  assert.deepEqual(await tmdbMovieCollection(1, config, async () => json({ genres: [{ id: 18 }], runtime: 0 })), { status: "none", facts: { genres: ["drama"] } });
  assert.deepEqual(await tmdbMovieCollection(2, config, async () => json({}, 404)), { status: "none", facts: { genres: [] } });
  assert.deepEqual(await tmdbMovieCollection(3, config, async () => json({}, 503)), { status: "failed" });
  assert.deepEqual(await tmdbMovieCollection(5, config, async () => new Response("{}", {
    status: 429,
    headers: { "retry-after": "30" },
  })), { status: "failed", retryAfterMs: 30_000 });
  assert.deepEqual(await tmdbMovieCollection(6, config, async () => new Response("{}", {
    status: 429,
  })), { status: "failed", retryAfterMs: 60_000 });
  assert.deepEqual(await tmdbMovieCollection(4, config, async () => { throw new Error("offline"); }), { status: "failed" });
});

test("series facts use the first episode runtime and fall back to the last episode", async () => {
  const calls: string[] = [];
  assert.deepEqual(await tmdbSeriesFacts(700, config, async (url) => {
    calls.push(url);
    return json({
      genres: [{ id: 10765 }, { id: 35 }, { id: 28 }],
      episode_run_time: [0, 52],
      last_episode_to_air: { runtime: 50 },
    });
  }), { status: "found", facts: { genres: ["action", "comedy", "scifiFantasy"], runtime: 52 } });
  assert.equal(new URL(calls[0]!).pathname, "/3/tv/700");
  assert.equal(new URL(calls[0]!).searchParams.has("append_to_response"), false);

  assert.deepEqual(await tmdbSeriesFacts(701, config, async () => json({
    episode_run_time: [],
    last_episode_to_air: { runtime: 47 },
  })), { status: "found", facts: { genres: [], runtime: 47 } });
  assert.deepEqual(await tmdbSeriesFacts(702, config, async () => json({
    episode_run_time: [-1, 0],
    last_episode_to_air: { runtime: null },
  })), { status: "found", facts: { genres: [] } });
});

test("series facts distinguish found, missing and rate limited", async () => {
  assert.deepEqual(await tmdbSeriesFacts(703, config, async () => json({ genres: [{ id: 18 }] })), {
    status: "found",
    facts: { genres: ["drama"] },
  });
  assert.deepEqual(await tmdbSeriesFacts(704, config, async () => json({}, 404)), { status: "none" });
  assert.deepEqual(await tmdbSeriesFacts(705, config, async () => new Response("{}", {
    status: 429,
    headers: { "retry-after": "15" },
  })), { status: "failed", retryAfterMs: 15_000 });
});

test("a collection name is read without asking for its parts", async () => {
  const calls: string[] = [];
  const name = await tmdbCollectionName(314, config, async (url) => {
    calls.push(url);
    return json({ id: 314, name: "Back to the Future Collection", parts: [{ id: 105 }] });
  });
  assert.equal(name, "Back to the Future Collection");
  assert.equal(new URL(calls[0]!).pathname, "/3/collection/314");
  assert.equal(new URL(calls[0]!).searchParams.get("language"), "cs");
  assert.equal(await tmdbCollectionName(315, config, async () => json({}, 404)), undefined);

  let requests = 0;
  assert.equal(await tmdbCollectionName(314, { apiKey: "", language: "en" }, async () => {
    requests += 1;
    return json({ name: "Not requested" });
  }), undefined);
  assert.equal(requests, 0);
});

test("a TMDB collection keeps movie parts with valid ids and dates", async () => {
  const calls: string[] = [];
  const result = await tmdbCollection(314, config, async (url) => {
    calls.push(url);
    return json({
      id: 314,
      name: "Back to the Future Collection",
      poster_path: "/collection.jpg",
      backdrop_path: "/backdrop.jpg",
      parts: [
        { id: 105, media_type: "movie", title: "Back to the Future", release_date: "1985-07-03", poster_path: "/one.jpg" },
        { id: 165, media_type: "movie", name: "Part II", release_date: "1989-1-1" },
        { id: 196, media_type: "tv", title: "Not a movie", release_date: "1990-05-25" },
        { id: 0, media_type: "movie", title: "No id" },
        { id: 240, media_type: "movie", title: "Part III", release_date: "1990-05-25" },
      ],
    });
  });

  assert.equal(new URL(calls[0]!).searchParams.get("language"), "cs");
  assert.deepEqual(result, {
    status: "found",
    collection: {
      id: 314,
      name: "Back to the Future Collection",
      posterPath: "/collection.jpg",
      backdropPath: "/backdrop.jpg",
      parts: [
        { tmdbId: 105, name: "Back to the Future", releaseDate: "1985-07-03", posterPath: "/one.jpg" },
        { tmdbId: 165, name: "Part II" },
        { tmdbId: 240, name: "Part III", releaseDate: "1990-05-25" },
      ],
    },
  });
  assert.deepEqual(await tmdbCollection(315, config, async () => json({}, 404)), { status: "missing" });
  assert.deepEqual(await tmdbCollection(316, config, async () => json({}, 500)), { status: "failed" });
});

test("a find pair answers an external id lookup without a request", async () => {
  clearTmdbCache();
  let externalRequests = 0;
  const fetchImpl: FetchLike = async (url) => {
    if (url.includes("/find/")) return json(findMovie);
    externalRequests += 1;
    return json({ imdb_id: "tt0090257" });
  };

  assert.equal(await tmdbIdOf("movie", "tt0090257", config, fetchImpl), 31410);
  assert.deepEqual(await tmdbExternalIdResult("movie", 31410, config, fetchImpl), { status: "found", imdb: "tt0090257" });
  assert.equal(externalRequests, 0);
});

test("an external id pair answers a find lookup without a request", async () => {
  clearTmdbCache();
  let findRequests = 0;
  const fetchImpl: FetchLike = async (url) => {
    if (url.includes("/find/")) {
      findRequests += 1;
      return json(findMovie);
    }
    return json({ imdb_id: "tt0090257" });
  };

  assert.deepEqual(await tmdbExternalIdResult("movie", 31410, config, fetchImpl), { status: "found", imdb: "tt0090257" });
  assert.equal(await tmdbIdOf("movie", "tt0090257", config, fetchImpl), 31410);
  assert.equal(findRequests, 0);
});

test("failed external id lookups are not remembered", async () => {
  clearTmdbCache();
  let httpRequests = 0;
  const refused: FetchLike = async () => {
    httpRequests += 1;
    return httpRequests === 1 ? json({}, 500) : json({ imdb_id: "tt0090257" });
  };
  assert.deepEqual(await tmdbExternalIdResult("movie", 31410, config, refused), { status: "failed" });
  assert.deepEqual(await tmdbExternalIdResult("movie", 31410, config, refused), { status: "found", imdb: "tt0090257" });
  assert.equal(httpRequests, 2);

  clearTmdbCache();
  let timeoutRequests = 0;
  const timeout: FetchLike = async () => {
    timeoutRequests += 1;
    if (timeoutRequests === 1) throw new Error("TMDB timed out");
    return json({ imdb_id: "tt0090257" });
  };
  assert.deepEqual(await tmdbExternalIdResult("movie", 31410, config, timeout), { status: "failed" });
  assert.deepEqual(await tmdbExternalIdResult("movie", 31410, config, timeout), { status: "found", imdb: "tt0090257" });
  assert.equal(timeoutRequests, 2);
});

test("a gallery request is bounded, deduplicated and prefers the interface language", async () => {
  clearTmdbCache();
  const posters = Array.from({ length: 12 }, (_, index) => ({ file_path: `/p${index}.jpg`, iso_639_1: index === 0 ? "cs" : "en", vote_average: 12 - index }));
  posters.push({ file_path: "/p0.jpg", iso_639_1: "en", vote_average: 1 });
  const backdrops = Array.from({ length: 9 }, (_, index) => ({ file_path: `/b${index}.jpg`, iso_639_1: "xx", vote_average: 9 - index }));
  const logos = Array.from({ length: 6 }, (_, index) => ({ file_path: `/l${index}.jpg`, iso_639_1: "en" }));
  const calls: string[] = [];
  const result = await tmdbGallery("movie", "tt0090257", config, async (url) => {
    calls.push(url);
    return url.includes("/find/") ? json(findMovie) : json({ posters, backdrops, logos });
  });

  assert.match(calls[1]!, /\/movie\/31410\/images\?/);
  assert.match(calls[1]!, /include_image_language=cs%2Cen%2Cnull|include_image_language=cs,en,null/);
  assert.ok(result.length <= 18, "the gallery is bounded");
  assert.equal(result[0]!.url, "https://image.tmdb.org/t/p/w500/p0.jpg", "the interface language is offered first");
  assert.equal(result.filter((picture) => picture.kind === "poster").length, 8);
  assert.equal(result.filter((picture) => picture.kind === "background").length, 6);
  assert.equal(result.filter((picture) => picture.kind === "logo").length, 4);
  assert.equal(new Set(result.map((picture) => picture.url)).size, result.length, "one picture appears once");
  assert.equal(result.some((picture) => picture.url.endsWith("/p0.jpg") && picture.kind === "poster"), true);
});

test("a gallery request that fails leaves the title without a gallery rather than without a match", async () => {
  clearTmdbCache();
  assert.deepEqual(await tmdbGallery("movie", "tmdb:31410", config, async () => json({}, 500)), []);
  assert.deepEqual(await tmdbGallery("series", "tmdb:1396", config, async () => { throw new Error("offline"); }), []);
});

test("a cancelled gallery find body is not cached as a miss and a healthy retry resolves normally", async () => {
  clearTmdbCache();
  const held = heldBody();
  const controller = new AbortController();
  let finds = 0;
  let images = 0;
  let findStarted!: () => void;
  const findStartedSignal = new Promise<void>((resolve) => { findStarted = resolve; });
  const fetchImpl: FetchLike = async (url) => {
    if (url.includes("/find/")) {
      finds += 1;
      if (finds === 1) {
        findStarted();
        return held.response;
      }
      return json(findMovie);
    }
    images += 1;
    return json({ posters: [{ file_path: "/poster.jpg", iso_639_1: "cs" }] });
  };

  const cancelled = tmdbGallery("movie", "tt0090257", config, fetchImpl, controller.signal);
  await prompt(findStartedSignal, "the gallery TMDB find request");
  held.activate();
  await prompt(held.readStarted, "the gallery TMDB find body read");
  controller.abort();
  await assert.rejects(cancelled, (error: unknown) => error instanceof OutboundError && error.code === "cancelled");
  await prompt(held.bodyCancelled, "the gallery TMDB find body cancel");
  assert.equal(images, 0);

  const retried = await tmdbGallery("movie", "tt0090257", config, fetchImpl, new AbortController().signal);
  assert.equal(retried.length, 1);
  assert.equal(finds, 2, "the cancelled find left no negative id-cache entry");
  assert.equal(images, 1);

  assert.equal(outbound.diagnostics().find((entry) => entry.host === "api.themoviedb.org")?.failures ?? 0, 0);
});

test("a cancelled gallery images body aborts promptly and a healthy retry answers normally", async () => {
  clearTmdbCache();
  const held = heldBody();
  const controller = new AbortController();
  let imageRequests = 0;
  let imageStarted!: () => void;
  const imageStartedSignal = new Promise<void>((resolve) => { imageStarted = resolve; });
  const fetchImpl: FetchLike = async (url) => {
    assert.match(url, /\/movie\/31410\/images\?/);
    imageRequests += 1;
    if (imageRequests === 1) {
      imageStarted();
      return held.response;
    }
    return json({ posters: [{ file_path: "/retried.jpg", iso_639_1: "en" }] });
  };

  const cancelled = tmdbGallery("movie", "tmdb:31410", config, fetchImpl, controller.signal);
  await prompt(imageStartedSignal, "the gallery TMDB images request");
  held.activate();
  await prompt(held.readStarted, "the gallery TMDB images body read");
  controller.abort();
  await assert.rejects(cancelled, (error: unknown) => error instanceof OutboundError && error.code === "cancelled");
  await prompt(held.bodyCancelled, "the gallery TMDB images body cancel");

  const retried = await tmdbGallery("movie", "tmdb:31410", config, fetchImpl, new AbortController().signal);
  assert.equal(retried[0]?.url, "https://image.tmdb.org/t/p/w500/retried.jpg");
  assert.equal(imageRequests, 2);
  assert.equal(outbound.diagnostics().find((entry) => entry.host === "api.themoviedb.org")?.failures ?? 0, 0);
});

test("a multi-megabyte gallery response remains within the TMDB JSON limit", async () => {
  clearTmdbCache();
  const result = await tmdbGallery(
    "movie",
    "tmdb:31410",
    config,
    async () => json({
      posters: [{ file_path: "/large.jpg", iso_639_1: "en" }],
      padding: "x".repeat(3 * 1024 * 1024),
    }),
    new AbortController().signal,
  );

  assert.equal(result[0]?.url, "https://image.tmdb.org/t/p/w500/large.jpg");
});

test("TMDB season air dates are read per episode and cached for the next check", async () => {
  clearTmdbCache();
  const calls: string[] = [];
  const fetchImpl: FetchLike = async (url) => {
    calls.push(url);
    if (url.includes("/find/")) return json({ movie_results: [], tv_results: [{ id: 1396 }] });
    return json({ episodes: [
      { episode_number: 1, air_date: "2026-09-01" },
      { episode_number: 2, air_date: "" },
      { episode_number: "3", air_date: "2026-09-15" },
    ] });
  };

  const dates = await tmdbSeasonAirDates("tt0903747", [3], config, fetchImpl);
  assert.equal(dates.get("3:1"), "2026-09-01");
  assert.equal(dates.get("3:2"), null, "an episode TMDB carries without a date is present and null");
  assert.equal(dates.has("3:3"), false, "a row that is not a whole episode number is dropped");
  assert.match(calls[1]!, /\/tv\/1396\/season\/3\?/);

  const before = calls.length;
  const again = await tmdbSeasonAirDates("tt0903747", [3], config, fetchImpl);
  assert.equal(calls.length, before, "a season read minutes apart is served from the cache");
  assert.equal(again.get("3:1"), "2026-09-01");
});

test("a season TMDB cannot answer is simply absent", async () => {
  clearTmdbCache();
  const dates = await tmdbSeasonAirDates("tmdb:1396", [2, 5], config, async (url) =>
    url.includes("/season/2") ? json({}, 500) : json({ episodes: [{ episode_number: 1, air_date: "2000-01-01" }] }));
  assert.equal(dates.has("2:1"), false, "a failed season contributes nothing");
  assert.equal(dates.get("5:1"), "2000-01-01", "the season that answered is still read");
});

test("tmdbSeasonRatings filters unrated rows, enforces five votes and rejects out-of-range averages", async () => {
  clearTmdbCache();
  const result = await tmdbSeasonRatings("tmdb:1396", 3, config, async () => json({ episodes: [
    { id: 15, episode_number: 5, air_date: "2026-02-30", vote_average: 7.2, vote_count: 6 },
    { id: 12, episode_number: 2, air_date: "2026-01-02", vote_average: 9.1, vote_count: 4 },
    { episode_number: 3, air_date: "2026-01-03", vote_average: 9.3, vote_count: 10 },
    { id: 11, episode_number: 1, air_date: "2026-01-01", vote_average: 8.46, vote_count: 12 },
    { id: 14, episode_number: 4, air_date: "", vote_average: 7.8, vote_count: 8 },
    { id: 16, episode_number: 6, air_date: "2026-01-06", vote_average: 7.44, vote_count: 5 },
    { id: 17, episode_number: 7, air_date: "2026-01-07", vote_average: 10.1, vote_count: 12 },
  ] }));

  assert.deepEqual(result.episodes, [
    { episode: 1, airDate: "2026-01-01", tmdbEpisodeId: 11, rating: 8.5, votes: 12 },
    { episode: 4, airDate: null, tmdbEpisodeId: 14, rating: 7.8, votes: 8 },
    { episode: 5, airDate: null, tmdbEpisodeId: 15, rating: 7.2, votes: 6 },
    { episode: 6, airDate: "2026-01-06", tmdbEpisodeId: 16, rating: 7.4, votes: 5 },
  ]);
  assert.deepEqual(result.seasonAirDates, [
    { episode: 1, airDate: "2026-01-01" },
    { episode: 2, airDate: "2026-01-02" },
    { episode: 3, airDate: "2026-01-03" },
    { episode: 6, airDate: "2026-01-06" },
    { episode: 7, airDate: "2026-01-07" },
  ]);
  assert.deepEqual(result.episodeNumbers, [1, 2, 3, 4, 5, 6, 7], "every listed episode, rated or not, dated or not");
});

test("tmdbSeasonRatings passes the asked language's episode names and overviews, not TMDB's numbered stand-ins", async () => {
  clearTmdbCache();
  const asked: string[] = [];
  const reply = (language: string) => async (url: string) => {
    asked.push(url);
    return json({ episodes: language === "cs" ? [
      { id: 11, episode_number: 1, air_date: "2025-03-30", name: "Ten, kdo neutekl", overview: "  Harry řeší krizi.  " },
      { id: 12, episode_number: 2, air_date: "2025-04-06", name: "Epizoda 2", overview: "" },
      { id: 13, episode_number: 3, air_date: "2025-04-13", name: "Epizoda 7", overview: "" },
      { id: 14, episode_number: 4, air_date: "2025-04-20", name: "4. epizoda", overview: "" },
      { id: 15, episode_number: 5, air_date: "2025-04-27", name: "9. četa", overview: "" },
      { id: 16, episode_number: 6, air_date: "2025-05-04", name: "6 Minutes", overview: "" },
    ] : [{ id: 11, episode_number: 1, air_date: "2025-03-30", name: "Stick or Twist", overview: "Harry fixes a crisis." }] });
  };
  const czech = await tmdbSeasonRatings("tmdb:247718", 1, { ...config, language: "cs" }, reply("cs"));
  assert.deepEqual(czech.texts, [
    { episode: 1, airDate: "2025-03-30", tmdbEpisodeId: 11, title: "Ten, kdo neutekl", overview: "Harry řeší krizi." },
    // A real name that only happens to end in a number other than its own stays.
    { episode: 3, airDate: "2025-04-13", tmdbEpisodeId: 13, title: "Epizoda 7" },
    { episode: 5, airDate: "2025-04-27", tmdbEpisodeId: 15, title: "9. četa" },
    // A real name that starts with its own number is no stand-in unless the word is "episode".
    { episode: 6, airDate: "2025-05-04", tmdbEpisodeId: 16, title: "6 Minutes" },
  ]);
  // Another language is another read, never the cached Czech rows.
  const english = await tmdbSeasonRatings("tmdb:247718", 1, { ...config, language: "en" }, reply("en"));
  assert.equal(english.texts[0]?.title, "Stick or Twist");
  assert.equal(asked.length, 2);
});

test("tmdbSeasonRatings includes a rated special from season zero", async () => {
  clearTmdbCache();
  const result = await tmdbSeasonRatings("tmdb:1396", 0, config, async (url) => {
    assert.match(url, /\/tv\/1396\/season\/0\?/);
    return json({ episodes: [{ id: 1, episode_number: 1, air_date: "2026-01-01", vote_average: 8.2, vote_count: 9 }] });
  });
  assert.deepEqual(result.episodes, [
    { episode: 1, airDate: "2026-01-01", tmdbEpisodeId: 1, rating: 8.2, votes: 9 },
  ]);
});

test("season ratings and air dates share one cached season request in either order", async () => {
  const seasonResponse = () => json({
    episodes: [{ id: 11, episode_number: 1, air_date: "2026-01-01", vote_average: 8.4, vote_count: 12 }],
  });

  clearTmdbCache();
  let ratingsFirstRequests = 0;
  await tmdbSeasonRatings("tmdb:1396", 3, config, async () => {
    ratingsFirstRequests += 1;
    return seasonResponse();
  });
  await tmdbSeasonAirDates("tmdb:1396", [3], config, async () => {
    ratingsFirstRequests += 1;
    return seasonResponse();
  });
  assert.equal(ratingsFirstRequests, 1);

  clearTmdbCache();
  let datesFirstRequests = 0;
  await tmdbSeasonAirDates("tmdb:1396", [3], config, async () => {
    datesFirstRequests += 1;
    return seasonResponse();
  });
  await tmdbSeasonRatings("tmdb:1396", 3, config, async () => {
    datesFirstRequests += 1;
    return seasonResponse();
  });
  assert.equal(datesFirstRequests, 1);
});

test("concurrent cold season loads share one request", async (t) => {
  clearTmdbCache();
  t.after(clearTmdbCache);
  let requests = 0;
  let started!: () => void;
  let release!: (response: Response) => void;
  const entered = new Promise<void>((resolve) => { started = resolve; });
  const held = new Promise<Response>((resolve) => { release = resolve; });
  const fetchImpl: FetchLike = async () => {
    requests += 1;
    started();
    return await held;
  };

  const ratings = tmdbSeasonRatings("tmdb:1396", 3, config, fetchImpl);
  await prompt(entered, "the held season request");
  const dates = tmdbSeasonAirDates("tmdb:1396", [3], config, fetchImpl);
  for (let attempt = 0; attempt < 5; attempt += 1) await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(requests, 1, "the second caller joins the in-flight season load");

  release(json({
    episodes: [{ id: 11, episode_number: 1, air_date: "2026-01-01", vote_average: 8.4, vote_count: 12 }],
  }));
  const [seasonRatings, seasonDates] = await Promise.all([ratings, dates]);
  assert.equal(seasonRatings.episodes[0]?.rating, 8.4);
  assert.equal(seasonDates.get("3:1"), "2026-01-01");
  assert.equal(requests, 1);
});

test("malformed season bodies are not cached and invalid rows do not hide valid siblings", async (t) => {
  clearTmdbCache();
  t.after(clearTmdbCache);
  const bodies: unknown[] = [null, {}, { episodes: {} }];
  let requests = 0;
  for (const body of bodies) {
    const result = await tmdbSeasonRatings("tmdb:1396", 3, config, async () => {
      requests += 1;
      return json(body);
    });
    assert.deepEqual(result, { episodes: [], seasonAirDates: [], episodeNumbers: [], texts: [] });
  }
  assert.equal(requests, 3, "each malformed answer is retried");

  const tolerant = await tmdbSeasonRatings("tmdb:1396", 3, config, async () => json({
    episodes: [null, { id: 11, episode_number: 1, air_date: "2026-01-01", vote_average: 8.4, vote_count: 12 }],
  }));
  assert.deepEqual(tolerant.episodes, [
    { episode: 1, airDate: "2026-01-01", tmdbEpisodeId: 11, rating: 8.4, votes: 12 },
  ]);
});

test("tmdbSeasonRatings answers empty for an unknown title or an unreadable season", async () => {
  clearTmdbCache();
  const empty = { episodes: [], seasonAirDates: [], episodeNumbers: [], texts: [] };
  assert.deepEqual(await tmdbSeasonRatings("tt0000000", 1, config, async () => json({ movie_results: [], tv_results: [] })), empty);
  assert.deepEqual(await tmdbSeasonRatings("tmdb:1397", 1, config, async () => json({}, 500)), empty);
});

test("tmdbTitleExtras maps sorted series seasons and gives movies none", async () => {
  const series = await tmdbTitleExtras("series", 1396, config, async () => json({
    seasons: [
      { season_number: 2, poster_path: "/season-2.jpg", episode_count: 13 },
      { season_number: 0, poster_path: null, episode_count: 1 },
      { poster_path: "/ignored.jpg" },
      { season_number: 1, poster_path: "/season-1.jpg", episode_count: 7 },
    ],
  }));
  assert.deepEqual(series?.seasons, [
    { season: 0, episodeCount: 1 },
    { season: 1, posterPath: "/season-1.jpg", episodeCount: 7 },
    { season: 2, posterPath: "/season-2.jpg", episodeCount: 13 },
  ]);

  const movie = await tmdbTitleExtras("movie", 1, config, async () => json({
    seasons: [{ season_number: 1, poster_path: "/ignored.jpg", episode_count: 7 }],
  }));
  assert.deepEqual(movie?.seasons, []);
});

test("tmdbTitleExtras skips invalid season entries without losing the rest of the extras", async () => {
  const series = await tmdbTitleExtras("series", 1396, config, async () => json({
    original_name: "Breaking Bad",
    recommendations: { results: [] },
    seasons: [
      null,
      { season_number: 1, poster_path: "/season-1.jpg", episode_count: 7 },
      [],
    ],
  }));
  assert.equal(series?.originalTitle, "Breaking Bad");
  assert.deepEqual(series?.seasons, [
    { season: 1, posterPath: "/season-1.jpg", episodeCount: 7 },
  ]);

  const objectInsteadOfArray = await tmdbTitleExtras("series", 1397, config, async () => json({
    original_name: "Better Call Saul",
    seasons: {},
  }));
  assert.equal(objectInsteadOfArray?.originalTitle, "Better Call Saul");
  assert.deepEqual(objectInsteadOfArray?.seasons, []);
});

test("neither the log nor the answered metadata carries the API key", async () => {
  clearTmdbCache();
  clearTmdbSearchPause();
  const directory = await mkdtemp(path.join(os.tmpdir(), "stremio-tmdb-"));
  const previous = process.env.LOG_STDOUT;
  process.env.LOG_STDOUT = "0";
  try {
    await initLogger(directory);
    const refused: FetchLike = async (url) => { throw new Error(`Request failed: ${String(url)}`); };
    assert.deepEqual(await tmdbSearch("movie", "Anything", { apiKey: "secret-key-42", language: "cs" }, refused), []);
    assert.deepEqual(await tmdbSearch("movie", "Anything", { apiKey: "secret-key-42", language: "cs" }, async () =>
      new Response("secret-key-42", { headers: { "content-type": "application/json" } })), []);
    assert.equal(await tmdbExternalId("movie", 1, { apiKey: "secret-key-42", language: "cs" }, refused), null);
    const meta = await tmdbMeta("movie", "tmdb:1", { apiKey: "secret-key-42", language: "cs" }, refused);
    assert.equal(meta, null);
    const extras = await tmdbTitleExtras("movie", 1, { apiKey: "secret-key-42", language: "cs" }, refused);
    assert.equal(extras, null);
    await flushLog();
    const { readFile } = await import("node:fs/promises");
    const text = await readFile(path.join(directory, "app.log"), "utf8").catch(() => "");
    assert.equal(text.includes("secret-key-42"), false);
    assert.equal(JSON.stringify(meta).includes("secret-key-42"), false);
  } finally {
    if (previous === undefined) delete process.env.LOG_STDOUT; else process.env.LOG_STDOUT = previous;
    await rm(directory, { recursive: true, force: true });
  }
});

test("a film's earliest release of each kind is read across countries and cached", async () => {
  clearTmdbCache();
  const calls: string[] = [];
  const fetchImpl: FetchLike = async (url) => {
    calls.push(url);
    if (url.includes("/find/")) return json(findMovie);
    return json({ results: [
      { iso_3166_1: "US", release_dates: [{ type: 3, release_date: "2026-07-18T00:00:00.000Z" }, { type: 4, release_date: "2026-09-12T00:00:00.000Z" }] },
      { iso_3166_1: "CZ", release_dates: [{ type: 3, release_date: "2026-07-10T00:00:00.000Z" }, { type: 4, release_date: "2026-09-20T00:00:00.000Z" }, { type: 5, release_date: "2026-10-30T00:00:00.000Z" }] },
    ] });
  };
  const releases = await tmdbMovieReleases("tt0088763", config, fetchImpl);
  assert.deepEqual(releases, { theatrical: "2026-07-10", digital: "2026-09-12", physical: "2026-10-30" });
  assert.match(calls[1]!, /\/movie\/31410\/release_dates\?/);
  const before = calls.length;
  await tmdbMovieReleases("tt0088763", config, fetchImpl);
  assert.equal(calls.length, before, "served from the cache");
});

test("a film TMDB cannot answer has no release dates", async () => {
  clearTmdbCache();
  const fetchImpl: FetchLike = async (url) => url.includes("/find/") ? json(findMovie) : json({}, 500);
  assert.equal(await tmdbMovieReleases("tt0088763", config, fetchImpl), null);
});
