import assert from "node:assert/strict";
import test from "node:test";
import type { FetchLike } from "../debrid.js";
import { TraktClient, TraktError } from "./trakt-client.js";
import type { OutboxEntry } from "./types.js";

const client = (fetch: FetchLike, clientId: () => string | undefined = () => "client-id") =>
  new TraktClient({ clientId, fetch, userAgent: "stremio-offline/test" });

const json = (value: unknown, status = 200): Response =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

const pageJson = (value: unknown, pageCount = 1): Response =>
  new Response(JSON.stringify(value), {
    status: 200,
    headers: {
      "content-type": "application/json",
      "x-pagination-page-count": String(pageCount),
    },
  });

const entry = (over: Partial<OutboxEntry> = {}): OutboxEntry => ({
  provider: "trakt",
  kind: "movie",
  ids: { imdb: "tt1" },
  season: 0,
  episode: 0,
  watchedAt: "released",
  queuedAt: "2026-01-01T00:00:00.000Z",
  ...over,
});

test("OAuth calls use auth.trakt.tv and API calls use api.trakt.tv with public headers only", async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl: FetchLike = async (url, init = {}) => {
    calls.push({ url, init });
    if (url.endsWith("/oauth/device/code")) {
      return json({ device_code: "device", user_code: "user", verification_url: "https://trakt.tv/activate", expires_in: 600, interval: 5 });
    }
    if (url.endsWith("/oauth/device/token")) {
      return json({ access_token: "access", refresh_token: "refresh", expires_in: 3600 });
    }
    if (url.endsWith("/oauth/token")) return json({ access_token: "next", refresh_token: "next-refresh", expires_in: 7200 });
    if (url.endsWith("/oauth/revoke")) return new Response(null, { status: 204 });
    if (url.endsWith("/users/me")) return json({ username: "ada", ids: { slug: "ada" } });
    return json({ added: { movies: 1, episodes: 0 }, not_found: {} });
  };
  const trakt = client(fetchImpl);
  await trakt.deviceCode();
  await trakt.deviceToken("device");
  await trakt.refresh("refresh");
  await trakt.revoke("access");
  await trakt.me("access");
  await trakt.addHistory("access", [entry()]);

  assert.deepEqual(calls.map(({ url }) => new URL(url).host), [
    "auth.trakt.tv",
    "auth.trakt.tv",
    "auth.trakt.tv",
    "auth.trakt.tv",
    "api.trakt.tv",
    "api.trakt.tv",
  ]);
  for (const { init } of calls) {
    const headers = init.headers as Record<string, string>;
    assert.equal(headers["content-type"], "application/json");
    assert.equal(headers["trakt-api-version"], "2");
    assert.equal(headers["trakt-api-key"], "client-id");
    assert.equal(headers["user-agent"], "stremio-offline/test");
    assert.equal(JSON.stringify(init.body ?? "").includes("client_secret"), false);
  }
});

test("device token maps pending, slow-down, denied, expired and success", async () => {
  const answers = new Map<number, Response>([
    [400, new Response("pending", { status: 400 })],
    [429, new Response("slow", { status: 429 })],
    [418, new Response("denied", { status: 418 })],
    [410, new Response("expired", { status: 410 })],
    [200, json({ access_token: "access", refresh_token: "refresh", expires_in: 60 })],
  ]);
  for (const status of [400, 429, 418, 410, 200]) {
    const trakt = client(async () => answers.get(status)!);
    const answer = await trakt.deviceToken("device");
    assert.equal(answer.status, status === 200 ? "ok" : {
      400: "pending",
      429: "slow-down",
      418: "denied",
      410: "expired",
    }[status]);
  }
});

test("refresh rejects invalid_grant as unauthorized", async () => {
  const trakt = client(async () => json({ error: "invalid_grant" }, 400));
  await assert.rejects(trakt.refresh("refresh"), (error: unknown) =>
    error instanceof TraktError && error.status === 400 && error.code === "unauthorized");
});

test("status mapping distinguishes every delivery failure", async () => {
  const cases: Array<[number, Response | Error, string, number?]> = [
    [401, new Response("", { status: 401 }), "unauthorized"],
    [420, new Response("", { status: 420 }), "limit"],
    [429, new Response("", { status: 429, headers: { "retry-after": "7" } }), "rate", 7000],
    [403, new Response("<html>blocked</html>", { status: 403 }), "refused"],
    [403, json({ error: "forbidden" }, 403), "rejected"],
    [400, new Response("", { status: 400 }), "rejected"],
    [503, new Response("", { status: 503 }), "server"],
    [0, new Error("offline"), "network"],
  ];
  for (const [status, answer, code, retryAfterMs] of cases) {
    const trakt = client(async () => {
      if (answer instanceof Error) throw answer;
      return answer;
    });
    await assert.rejects(trakt.addHistory("access", [entry()]), (error: unknown) =>
      error instanceof TraktError && error.status === status && error.code === code
      && error.retryAfterMs === retryAfterMs);
  }
});

test("addHistory groups episodes by show and season and omits absent ids", async () => {
  let body: Record<string, any> | undefined;
  const trakt = client(async (_url, init) => {
    body = JSON.parse(String(init?.body));
    return json({ added: { movies: 1, episodes: 2 }, not_found: { shows: [{}] } });
  });
  const result = await trakt.addHistory("access", [
    entry({ kind: "movie", ids: { tmdb: 10 }, watchedAt: "released" }),
    entry({ kind: "episode", ids: { imdb: "tt2", tmdb: 20 }, season: 1, episode: 1, watchedAt: "2026-01-02T00:00:00.000Z" }),
    entry({ kind: "episode", ids: { imdb: "tt2", tmdb: 20 }, season: 1, episode: 2 }),
    entry({ kind: "episode", ids: { imdb: "tt2", tmdb: 20 }, season: 2, episode: 1 }),
  ]);
  assert.deepEqual(result, { added: 3, notFound: 1 });
  assert.deepEqual(body, {
    movies: [{ ids: { tmdb: 10 }, watched_at: "released" }],
    shows: [{
      ids: { imdb: "tt2", tmdb: 20 },
      seasons: [
        { number: 1, episodes: [
          { number: 1, watched_at: "2026-01-02T00:00:00.000Z" },
          { number: 2, watched_at: "released" },
        ] },
        { number: 2, episodes: [{ number: 1, watched_at: "released" }] },
      ],
    }],
  });
});

test("removeHistory groups episodes by show and season without watched_at", async () => {
  let url = "";
  let body: Record<string, any> | undefined;
  const trakt = client(async (requestUrl, init) => {
    url = requestUrl;
    body = JSON.parse(String(init?.body));
    return json({ deleted: { movies: 1, episodes: 3 }, not_found: { shows: [{}] } });
  });

  const result = await trakt.removeHistory("access", [
    entry({ kind: "movie", ids: { tmdb: 10 }, watchedAt: "2026-01-03T00:00:00.000Z" }),
    entry({ kind: "episode", ids: { imdb: "tt2", tmdb: 20 }, season: 1, episode: 1, watchedAt: "2026-01-04T00:00:00.000Z" }),
    entry({ kind: "episode", ids: { imdb: "tt2", tmdb: 20 }, season: 1, episode: 2 }),
    entry({ kind: "episode", ids: { imdb: "tt2", tmdb: 20 }, season: 2, episode: 1 }),
  ]);

  assert.equal(new URL(url).pathname, "/sync/history/remove");
  assert.deepEqual(result, { removed: 4, notFound: 1 });
  assert.deepEqual(body, {
    movies: [{ ids: { tmdb: 10 } }],
    shows: [{
      ids: { imdb: "tt2", tmdb: 20 },
      seasons: [
        { number: 1, episodes: [{ number: 1 }, { number: 2 }] },
        { number: 2, episodes: [{ number: 1 }] },
      ],
    }],
  });
  assert.equal(JSON.stringify(body).includes("watched_at"), false);
});

test("scrobble starts and pauses films and episodes with clamped rounded progress", async () => {
  const calls: Array<{ path: string; init: RequestInit }> = [];
  const trakt = client(async (url, init = {}) => {
    calls.push({ path: new URL(url).pathname, init });
    return new Response(null, { status: 201 });
  });
  const movie = {
    kind: "movie" as const,
    ids: { imdb: "tt0133093", tmdb: 603 },
    season: 0,
    episode: 0,
    title: "The Matrix",
    year: 1999,
  };
  const episode = {
    kind: "episode" as const,
    ids: { imdb: "tt1", tmdb: 20 },
    season: 2,
    episode: 3,
    title: "Pilot",
    year: 2020,
  };

  await trakt.scrobble("access", "start", movie, 12.345);
  await trakt.scrobble("access", "pause", movie, 120);
  await trakt.scrobble("access", "start", episode, -5);
  await trakt.scrobble("access", "pause", episode, 42.345);

  assert.deepEqual(calls.map(({ path }) => path), [
    "/scrobble/start",
    "/scrobble/pause",
    "/scrobble/start",
    "/scrobble/pause",
  ]);
  assert.deepEqual(calls.map(({ init }) => JSON.parse(String(init.body))), [
    {
      movie: { ids: { imdb: "tt0133093", tmdb: 603 }, title: "The Matrix", year: 1999 },
      progress: 12.35,
    },
    {
      movie: { ids: { imdb: "tt0133093", tmdb: 603 }, title: "The Matrix", year: 1999 },
      progress: 100,
    },
    {
      show: { ids: { imdb: "tt1", tmdb: 20 } },
      episode: { season: 2, number: 3 },
      progress: 0,
    },
    {
      show: { ids: { imdb: "tt1", tmdb: 20 } },
      episode: { season: 2, number: 3 },
      progress: 42.35,
    },
  ]);
  for (const { init } of calls) {
    assert.equal(init.method, "POST");
    const headers = init.headers as Record<string, string>;
    assert.equal(headers.authorization, "Bearer access");
  }
});

test("watchlist add and remove post movies and shows to their own endpoints", async () => {
  const calls: Array<{ url: URL; init: RequestInit }> = [];
  const trakt = client(async (url, init = {}) => {
    calls.push({ url: new URL(url), init });
    return new URL(url).pathname.endsWith("/remove")
      ? json({ deleted: { movies: 1, shows: 1 }, not_found: { movies: [{}], shows: [] } })
      : json({ added: { movies: 1, shows: 1 }, not_found: { movies: [{}], shows: [] } });
  });
  const entries = [
    entry({
      kind: "movie",
      ids: { tmdb: 10 },
      season: 0,
      episode: 0,
      action: "watchlist-add",
    }),
    entry({
      kind: "show",
      ids: { imdb: "tt2", tmdb: 20 },
      season: 0,
      episode: 0,
      action: "watchlist-add",
    }),
  ];

  assert.deepEqual(await trakt.addWatchlist("access", entries), {
    added: 2,
    notFound: 1,
    notFoundEntries: [],
  });
  assert.deepEqual(await trakt.removeWatchlist("access", entries), { removed: 2, notFound: 1 });

  assert.deepEqual(calls.map(({ url }) => url.pathname), ["/sync/watchlist", "/sync/watchlist/remove"]);
  for (const { init } of calls) {
    assert.equal(init.method, "POST");
    assert.deepEqual(JSON.parse(String(init.body)), {
      movies: [{ ids: { tmdb: 10 } }],
      shows: [{ ids: { imdb: "tt2", tmdb: 20 } }],
    });
    assert.equal(String(init.body).includes("watched_at"), false);
  }
});

test("addWatchlist maps not_found ids back to the matching batch entries", async () => {
  const trakt = client(async () => json({
    added: { movies: 1, shows: 0 },
    not_found: {
      movies: [{ ids: { tmdb: 603 } }],
      shows: [{ ids: { imdb: "tt2" } }],
    },
  }));
  const entries = [
    entry({ kind: "movie", ids: { imdb: "tt0133093", tmdb: 603 }, action: "watchlist-add" }),
    entry({ kind: "movie", ids: { imdb: "tt4" }, action: "watchlist-add" }),
    entry({ kind: "show", ids: { imdb: "tt2", tmdb: 20 }, action: "watchlist-add" }),
  ];

  const result = await trakt.addWatchlist("access", entries);

  assert.equal(result.notFound, 2);
  assert.deepEqual(result.notFoundEntries, [entries[0], entries[2]]);
});

test("addWatchlist drops no entries when not_found has an unknown shape", async () => {
  const trakt = client(async () => json({
    added: { movies: 1 },
    not_found: { movies: "unexpected" },
  }));
  const entries = [entry({ kind: "movie", action: "watchlist-add" })];

  const result = await trakt.addWatchlist("access", entries);

  assert.equal(result.notFound, 0);
  assert.deepEqual(result.notFoundEntries, []);
});

test("read methods paginate, use API auth headers and drop malformed entries", async () => {
  const calls: Array<{ url: URL; init: RequestInit }> = [];
  const trakt = client(async (url, init = {}) => {
    calls.push({ url: new URL(url), init });
    if (url.endsWith("/sync/last_activities")) {
      return json({
        movies: { watched_at: "2026-01-03T00:00:00.000Z" },
        episodes: { watched_at: "2026-01-02T00:00:00.000Z" },
      });
    }
    if (url.includes("/sync/watched/movies")) {
      return pageJson([
        { plays: 2, last_watched_at: "2026-01-01T00:00:00.000Z", movie: { ids: { imdb: "tt1", tmdb: 10 } } },
        { plays: 0, movie: { ids: { imdb: "tt2" } } },
      ], 3);
    }
    if (url.includes("/sync/watched/shows")) {
      return pageJson([{
        show: { ids: { tmdb: 20 } },
        seasons: [{
          number: 1,
          episodes: [
            { number: 2, plays: 1, last_watched_at: "2026-01-02T00:00:00.000Z" },
            { number: "three", plays: 1 },
          ],
        }],
      }, { seasons: "bad" }], 2);
    }
    return pageJson([
      { watched_at: "2026-01-02T00:00:00.000Z", movie: { ids: { tmdb: 10 } } },
      { watched_at: "bad", movie: {} },
    ]);
  });

  assert.deepEqual(await trakt.lastActivities("access"), {
    moviesWatchedAt: "2026-01-03T00:00:00.000Z",
    episodesWatchedAt: "2026-01-02T00:00:00.000Z",
  });
  const movies = await trakt.watchedMovies("access", 2);
  const shows = await trakt.watchedShows("access", 3);
  const history = await trakt.history("access", "movies", "2026-01-01T00:00:00.000Z", 4);

  assert.equal(movies.pageCount, 3);
  assert.equal(movies.dropped, 1);
  assert.deepEqual(movies.items[0], {
    plays: 2,
    lastWatchedAt: "2026-01-01T00:00:00.000Z",
    movie: { ids: { imdb: "tt1", tmdb: 10 } },
  });
  assert.equal(shows.pageCount, 2);
  assert.equal(shows.dropped, 2);
  assert.deepEqual(shows.items[0]?.seasons[0]?.episodes, [{
    number: 2,
    plays: 1,
    lastWatchedAt: "2026-01-02T00:00:00.000Z",
  }]);
  assert.equal(history.pageCount, 1);
  assert.equal(history.dropped, 1);
  assert.deepEqual(history.items, [{
    watchedAt: "2026-01-02T00:00:00.000Z",
    movie: { ids: { tmdb: 10 } },
  }]);

  assert.equal(calls[0]!.url.pathname, "/sync/last_activities");
  assert.equal(calls[1]!.url.searchParams.get("page"), "2");
  assert.equal(calls[1]!.url.searchParams.get("limit"), "250");
  assert.equal(calls[2]!.url.searchParams.get("page"), "3");
  assert.equal(calls[2]!.url.searchParams.get("limit"), "250");
  assert.equal(calls[3]!.url.pathname, "/sync/history/movies");
  assert.equal(calls[3]!.url.searchParams.get("start_at"), "2026-01-01T00:00:00.000Z");
  assert.equal(calls[3]!.url.searchParams.get("page"), "4");
  assert.equal(calls[3]!.url.searchParams.get("limit"), "250");
  for (const { init } of calls) {
    const headers = init.headers as Record<string, string>;
    assert.equal(headers.authorization, "Bearer access");
    assert.equal(headers["trakt-api-version"], "2");
    assert.equal(headers["trakt-api-key"], "client-id");
    assert.equal(headers["user-agent"], "stremio-offline/test");
  }
});

test("lastActivities reads watchlist.updated_at and falls back to the later watchlisted_at", async () => {
  let activities: unknown = {
    watchlist: { updated_at: "2026-02-03T00:00:00.000Z" },
    movies: { watchlisted_at: "2026-02-01T00:00:00.000Z" },
    shows: { watchlisted_at: "2026-02-02T00:00:00.000Z" },
  };
  const trakt = client(async () => json(activities));

  assert.deepEqual(await trakt.lastActivities("access"), {
    watchlistAt: "2026-02-03T00:00:00.000Z",
  });

  activities = {
    movies: { watchlisted_at: "2026-02-01T00:00:00.000Z" },
    shows: { watchlisted_at: "2026-02-04T00:00:00.000Z" },
  };
  assert.deepEqual(await trakt.lastActivities("access"), {
    watchlistAt: "2026-02-04T00:00:00.000Z",
  });
});

test("watchlist parses films and shows and counts entries without a title or usable id as dropped", async () => {
  const calls: Array<{ url: URL; init: RequestInit }> = [];
  const trakt = client(async (url, init = {}) => {
    calls.push({ url: new URL(url), init });
    if (url.includes("/sync/watchlist/movies")) {
      return pageJson([
        {
          listed_at: "2026-02-03T00:00:00.000Z",
          movie: { title: "Film", year: 2024, ids: { imdb: "tt123", tmdb: 10 } },
        },
        {
          listed_at: "2026-02-02T00:00:00.000Z",
          movie: { ids: { imdb: "tt456" } },
        },
        {
          listed_at: "2026-02-01T00:00:00.000Z",
          movie: { title: "No usable id", ids: { imdb: "bad", tmdb: 0 } },
        },
      ], 2);
    }
    return pageJson([{
      listed_at: "2026-02-04T00:00:00.000Z",
      show: { title: "Series", ids: { tmdb: 20 } },
    }]);
  });

  const movies = await trakt.watchlist("access", "movies", 2);
  const shows = await trakt.watchlist("access", "shows", 3);

  assert.equal(movies.pageCount, 2);
  assert.equal(movies.dropped, 2);
  assert.deepEqual(movies.items, [{
    listedAt: "2026-02-03T00:00:00.000Z",
    movie: { title: "Film", year: 2024, ids: { imdb: "tt123", tmdb: 10 } },
  }]);
  assert.equal(shows.dropped, 0);
  assert.deepEqual(shows.items, [{
    listedAt: "2026-02-04T00:00:00.000Z",
    show: { title: "Series", ids: { tmdb: 20 } },
  }]);

  assert.equal(calls[0]!.url.pathname, "/sync/watchlist/movies");
  assert.equal(calls[0]!.url.searchParams.get("page"), "2");
  assert.equal(calls[0]!.url.searchParams.get("limit"), "250");
  assert.equal(calls[1]!.url.pathname, "/sync/watchlist/shows");
  assert.equal(calls[1]!.url.searchParams.get("page"), "3");
  assert.equal(calls[1]!.url.searchParams.get("limit"), "250");
  for (const { init } of calls) {
    const headers = init.headers as Record<string, string>;
    assert.equal(headers.authorization, "Bearer access");
    assert.equal(headers["trakt-api-version"], "2");
    assert.equal(headers["trakt-api-key"], "client-id");
    assert.equal(headers["user-agent"], "stremio-offline/test");
  }
});

test("read methods reject a non-array page and map delivery failures", async () => {
  await assert.rejects(client(async () => json({ not: "items" })).watchedMovies("access", 1),
    (error: unknown) => error instanceof TraktError && error.status === 200 && error.code === "server");

  for (const [status, code, retryAfterMs] of [
    [401, "unauthorized", undefined],
    [420, "limit", undefined],
    [429, "rate", 7000],
  ] as const) {
    const answer = new Response("", {
      status,
      headers: status === 429 ? { "retry-after": "7" } : undefined,
    });
    await assert.rejects(client(async () => answer).history(
      "access",
      "episodes",
      "2026-01-01T00:00:00.000Z",
      1,
    ), (error: unknown) =>
      error instanceof TraktError && error.status === status && error.code === code
      && error.retryAfterMs === retryAfterMs);
  }
});

test("every method rejects without a client id before calling fetch", async () => {
  let calls = 0;
  const trakt = client(async () => { calls += 1; return json({}); }, () => undefined);
  for (const work of [
    () => trakt.deviceCode(),
    () => trakt.deviceToken("device"),
    () => trakt.refresh("refresh"),
    () => trakt.revoke("access"),
    () => trakt.me("access"),
    () => trakt.addHistory("access", [entry()]),
    () => trakt.lastActivities("access"),
    () => trakt.watchedMovies("access", 1),
    () => trakt.watchedShows("access", 1),
    () => trakt.watchlist("access", "movies", 1),
    () => trakt.history("access", "movies", "2026-01-01T00:00:00.000Z", 1),
  ]) {
    await assert.rejects(work(), (error: unknown) =>
      error instanceof TraktError && error.status === 0 && error.code === "rejected");
  }
  assert.equal(calls, 0);
});

test("a page with no page count is complete only when it comes back short", async () => {
  const film = { plays: 1, last_watched_at: "2026-01-01T00:00:00.000Z", movie: { ids: { imdb: "tt1", tmdb: 10 } } };
  let size = 250;
  const trakt = client(async () => json(Array.from({ length: size }, () => film)));
  assert.ok((await trakt.watchedMovies("access", 1)).pageCount > 1);
  size = 3;
  assert.equal((await trakt.watchedMovies("access", 2)).pageCount, 1);
});
