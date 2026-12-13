import assert from "node:assert/strict";
import test from "node:test";
import type { FetchLike } from "../debrid.js";
import { TraktClient, TraktError } from "./trakt-client.js";
import type { OutboxEntry } from "./types.js";

const client = (fetch: FetchLike, clientId: () => string | undefined = () => "client-id") =>
  new TraktClient({ clientId, fetch, userAgent: "stremio-offline/test" });

const json = (value: unknown, status = 200): Response =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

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
  ]) {
    await assert.rejects(work(), (error: unknown) =>
      error instanceof TraktError && error.status === 0 && error.code === "rejected");
  }
  assert.equal(calls, 0);
});
