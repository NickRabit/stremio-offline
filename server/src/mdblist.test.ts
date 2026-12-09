import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { FetchLike } from "./debrid.js";
import { messageKeyOf } from "./errors.js";
import {
  mdblistRatings,
  resetMdblistCache,
  verifyMdblistKey,
} from "./mdblist.js";
import { outbound, OutboundError } from "./outbound.js";

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

// The real outbound guard counts a 429 or a 5xx against api.mdblist.com and opens its breaker,
// as it should in production; each test starts with that host closed again.
const resetAll = () => {
  resetMdblistCache();
  outbound.closeAfterOutage(0);
};

const fresh = (t: TestContext) => {
  resetAll();
  t.after(resetAll);
};

test("MDBList parses only the supported scores", async (t) => {
  fresh(t);
  let requested = "";
  const fetchImpl: FetchLike = async (url) => {
    requested = url;
    return json({
      ratings: [
        { source: "imdb", value: 8.8 },
        { source: "tomatoes", value: 91, score: 8.2, votes: 1234 },
        { source: "metacritic", value: 82 },
        { source: "letterboxd", value: 4.26 },
        { source: "popcorn", value: "94" },
        { source: "metacriticuser", value: 150 },
        { source: "rogerebert", value: null },
      ],
    });
  };

  assert.deepEqual(await mdblistRatings("movie", { provider: "imdb", value: "tt0111161" }, "secret", { fetchImpl }), {
    imdb: 8.8,
    rottenTomatoes: 91,
    metacritic: 82,
    letterboxd: 4.3,
  });
  const url = new URL(requested);
  assert.equal(url.origin + url.pathname, "https://api.mdblist.com/imdb/movie/tt0111161");
  assert.equal(url.searchParams.get("apikey"), "secret");
});

test("MDBList ignores malformed supported values", async (t) => {
  fresh(t);
  const fetchImpl: FetchLike = async () => json({
    ratings: [
      { source: "tomatoes", value: 101 },
      { source: "metacritic", value: "82" },
      { source: "letterboxd", value: null },
      { source: "imdb", value: 11 },
      { source: "imdb", value: 0 },
    ],
  });

  assert.deepEqual(await mdblistRatings("movie", { provider: "imdb", value: "tt1" }, "secret", { fetchImpl }), {});
});

test("MDBList maps series and TMDB ids into the request path", async (t) => {
  fresh(t);
  const calls: string[] = [];
  const fetchImpl: FetchLike = async (url) => {
    calls.push(url);
    return json({ ratings: [] });
  };

  await mdblistRatings("series", { provider: "tmdb", value: "1396" }, "secret", { fetchImpl });
  const url = new URL(calls[0]!);
  assert.equal(url.pathname, "/tmdb/show/1396");
  assert.equal(url.searchParams.get("apikey"), "secret");
});

test("MDBList reuses a successful cache entry", async (t) => {
  fresh(t);
  let requests = 0;
  const fetchImpl: FetchLike = async () => {
    requests += 1;
    return json({ ratings: [{ source: "tomatoes", value: 90 }] });
  };

  const first = await mdblistRatings("movie", { provider: "imdb", value: "tt2" }, "secret", { fetchImpl });
  const second = await mdblistRatings("movie", { provider: "imdb", value: "tt2" }, "secret", { fetchImpl });
  assert.deepEqual(second, first);
  assert.equal(requests, 1);
});

test("concurrent MDBList requests share one in-flight lookup", async (t) => {
  fresh(t);
  let requests = 0;
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  const fetchImpl: FetchLike = async () => {
    requests += 1;
    await released;
    return json({ ratings: [{ source: "metacritic", value: 77 }] });
  };

  const first = mdblistRatings("movie", { provider: "imdb", value: "tt3" }, "secret", { fetchImpl });
  const second = mdblistRatings("movie", { provider: "imdb", value: "tt3" }, "secret", { fetchImpl });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(requests, 1);
  release();
  assert.deepEqual(await Promise.all([first, second]), [{ metacritic: 77 }, { metacritic: 77 }]);
});

test("MDBList caches a 404 for 24 hours", async (t) => {
  fresh(t);
  let now = 1_000;
  let requests = 0;
  const fetchImpl: FetchLike = async () => {
    requests += 1;
    return json({}, 404);
  };
  const input = { fetchImpl, now: () => now };

  assert.deepEqual(await mdblistRatings("movie", { provider: "imdb", value: "tt4" }, "secret", input), {});
  now += 24 * 60 * 60_000 - 1;
  assert.deepEqual(await mdblistRatings("movie", { provider: "imdb", value: "tt4" }, "secret", input), {});
  assert.equal(requests, 1);
  now += 1;
  assert.deepEqual(await mdblistRatings("movie", { provider: "imdb", value: "tt4" }, "secret", input), {});
  assert.equal(requests, 2);
});

test("MDBList caches a 500 for ten minutes", async (t) => {
  fresh(t);
  let now = 1_000;
  let requests = 0;
  const fetchImpl: FetchLike = async () => {
    requests += 1;
    return json({ error: "down" }, 500);
  };
  const input = { fetchImpl, now: () => now };

  await mdblistRatings("movie", { provider: "imdb", value: "tt5" }, "secret", input);
  now += 10 * 60_000 - 1;
  await mdblistRatings("movie", { provider: "imdb", value: "tt5" }, "secret", input);
  assert.equal(requests, 1);
  now += 1;
  await mdblistRatings("movie", { provider: "imdb", value: "tt5" }, "secret", input);
  assert.equal(requests, 2);
});

test("a 429 pauses every MDBList lookup until Retry-After", async (t) => {
  fresh(t);
  let now = 1_000;
  const calls: string[] = [];
  const fetchImpl: FetchLike = async (url) => {
    calls.push(url);
    return calls.length === 1
      ? json({ error: "slow down" }, 429, { "retry-after": "120" })
      : json({ ratings: [{ source: "letterboxd", value: 3.8 }] });
  };
  const input = { fetchImpl, now: () => now };

  assert.deepEqual(await mdblistRatings("movie", { provider: "imdb", value: "tt6" }, "secret", input), {});
  now += 119_000;
  assert.deepEqual(await mdblistRatings("movie", { provider: "imdb", value: "tt7" }, "secret", input), {});
  assert.equal(calls.length, 1);
  now += 2_000;
  // The outbound guard opened its own breaker on the same Retry-After, on the real clock.
  outbound.closeAfterOutage(0);
  assert.deepEqual(await mdblistRatings("movie", { provider: "imdb", value: "tt7" }, "secret", input), { letterboxd: 3.8 });
  assert.equal(calls.length, 2);
});

test("a 429 with an HTTP-date Retry-After pauses until that date", async (t) => {
  fresh(t);
  let now = Date.parse("2026-12-08T12:00:00Z");
  const calls: string[] = [];
  const fetchImpl: FetchLike = async (url) => {
    calls.push(url);
    return calls.length === 1
      ? json({ error: "slow down" }, 429, { "retry-after": new Date(now + 2 * 60 * 60_000).toUTCString() })
      : json({ ratings: [{ source: "letterboxd", value: 3.8 }] });
  };
  const input = { fetchImpl, now: () => now };

  assert.deepEqual(await mdblistRatings("movie", { provider: "imdb", value: "tt6" }, "secret", input), {});
  now += 61 * 60_000;
  outbound.closeAfterOutage(0);
  assert.deepEqual(await mdblistRatings("movie", { provider: "imdb", value: "tt7" }, "secret", input), {});
  assert.equal(calls.length, 1);
  now += 60 * 60_000;
  outbound.closeAfterOutage(0);
  assert.deepEqual(await mdblistRatings("movie", { provider: "imdb", value: "tt7" }, "secret", input), { letterboxd: 3.8 });
  assert.equal(calls.length, 2);
});

test("a different MDBList key is a different cache entry", async (t) => {
  fresh(t);
  let requests = 0;
  const fetchImpl: FetchLike = async () => {
    requests += 1;
    return json({ ratings: [] });
  };

  await mdblistRatings("movie", { provider: "imdb", value: "tt8" }, "first", { fetchImpl });
  await mdblistRatings("movie", { provider: "imdb", value: "tt8" }, "second", { fetchImpl });
  assert.equal(requests, 2);
});

test("MDBList key verification accepts 200 and refuses 401", async () => {
  let requested = "";
  await verifyMdblistKey("good", async (url) => {
    requested = url;
    return json({ username: "someone" });
  });
  const url = new URL(requested);
  assert.equal(url.pathname, "/user");
  assert.equal(url.searchParams.get("apikey"), "good");

  await assert.rejects(
    verifyMdblistKey("bad", async () => json({ error: "unauthorized" }, 401)),
    (error: unknown) => messageKeyOf(error) === "err.mdblistKeyRejected"
      && error instanceof Error
      && error.message === "MDBList refused the API key.",
  );
});

test("aborting the caller signal rejects an MDBList lookup", async (t) => {
  fresh(t);
  const controller = new AbortController();
  const pending = mdblistRatings("movie", { provider: "imdb", value: "tt9" }, "secret", {
    signal: controller.signal,
    fetchImpl: async (_url, init) => {
      await new Promise<void>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
      return json({ ratings: [] });
    },
  });
  controller.abort();
  await assert.rejects(pending, (error: unknown) => error instanceof OutboundError && error.code === "cancelled");
});

test("an MDBList lookup that never answers ends at its deadline", async (t) => {
  fresh(t);
  // Ignores its signal, like a DNS lookup or a queue wait the fetch init never reaches.
  const fetchImpl: FetchLike = () => new Promise<Response>(() => undefined);
  // AbortSignal.timeout does not hold the event loop open; a running server always does.
  const alive = setInterval(() => undefined, 1_000);
  t.after(() => clearInterval(alive));
  const started = Date.now();
  assert.deepEqual(await mdblistRatings("movie", { provider: "imdb", value: "tt9" }, "secret", { fetchImpl }), {});
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 4_500 && elapsed < 7_000, `ended after ${elapsed} ms`);
});

test("MDBList builds each site's link from its path and refuses any other shape", async (t) => {
  fresh(t);
  const answer = (rows: unknown[]) => { const fetchImpl: FetchLike = async () => json({ ratings: rows }); return { fetchImpl }; };
  // The shapes MDBList answered for One Battle After Another and Breaking Bad.
  assert.deepEqual(await mdblistRatings("movie", { provider: "imdb", value: "tt30144839" }, "secret", answer([
    { source: "tomatoes", value: 94, url: "/m/one_battle_after_another", fresh: 1 },
    { source: "metacritic", value: 95, url: "/one-battle-after-another" },
    { source: "letterboxd", value: 4.1, url: "/film/one-battle-after-another/" },
  ])), {
    rottenTomatoes: 94, metacritic: 95, letterboxd: 4.1,
    links: {
      rottenTomatoes: "https://www.rottentomatoes.com/m/one_battle_after_another",
      metacritic: "https://www.metacritic.com/movie/one-battle-after-another/",
      letterboxd: "https://letterboxd.com/film/one-battle-after-another/",
    },
  });
  assert.deepEqual(await mdblistRatings("series", { provider: "imdb", value: "tt0903747" }, "secret", answer([
    { source: "tomatoes", value: 96, url: "/tv/breaking_bad" },
    { source: "metacritic", value: 87, url: "/breaking-bad" },
  ])), {
    rottenTomatoes: 96, metacritic: 87,
    links: { rottenTomatoes: "https://www.rottentomatoes.com/tv/breaking_bad", metacritic: "https://www.metacritic.com/tv/breaking-bad/" },
  });
  // A full address, another host, a path that climbs or carries a query is no link; the score stays.
  assert.deepEqual(await mdblistRatings("movie", { provider: "imdb", value: "tt1" }, "secret", answer([
    { source: "tomatoes", value: 50, url: "https://evil.example/m/x" },
    { source: "metacritic", value: 60, url: "/../evil" },
    { source: "letterboxd", value: 3, url: "/film/x?go=evil" },
  ])), { rottenTomatoes: 50, metacritic: 60, letterboxd: 3 });
});
