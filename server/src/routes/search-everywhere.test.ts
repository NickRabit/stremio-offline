import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import express from "express";
import { messageKeyOf } from "../errors.js";
import { artworkRequests, images } from "../images.js";
import { configureSecureMode } from "../secure.js";
import type { SearchSnapshot } from "../search-contracts.js";
import { SearchError } from "../search-contracts.js";
import type { CatalogSearchManager } from "../search-catalog-session.js";
import type { SearchAuthority, SearchSessionManager } from "../search-session.js";
import { registerSearchEverywhereRoutes, searchEverywhereEnabled } from "./search-everywhere.js";

interface Harness {
  base: string;
  close(): Promise<void>;
}

const snapshot = (): SearchSnapshot => ({
  revision: 1,
  state: "partial",
  sources: [],
  clusters: [],
  unidentified: [],
  aliases: [],
  limitReached: false,
});

const mount = async (enabled = true, pictures?: { poster: string }): Promise<Harness> => {
  const app = express();
  app.use(express.json());
  app.use(artworkRequests);
  const authority: SearchAuthority = {
    userId: "usr_00000001",
    sid: "sid_00000000",
    isCurrent: () => true,
  };
  const manager = {
    start: async () => ({
      id: "ss_abc",
      snapshot: pictures
        ? { ...snapshot(), clusters: [{ key: "c1", title: "Alien", poster: pictures.poster, background: pictures.poster, sourceLabels: [], hasLocal: false, hasRemote: false, memberCount: 1, primaryMemberKey: "m1", memberKeys: ["m1"], rank: 0, score: 1, kind: "movie" }] }
        : snapshot(),
    }),
    poll: async (_authority: SearchAuthority, id: string, revision: number, signal?: AbortSignal) => {
      if (id !== "ss_abc") throw new SearchError("search-not-found", 404);
      if (revision === 9) throw new SearchError("search-restart-required", 410);
      if (signal?.aborted) return { changed: false, revision };
      return { changed: false, revision };
    },
    pageAll: () => ({ revision: 2 }),
    retry: () => ({ revision: 3 }),
    members: () => (pictures
      ? {
        clusterKey: "c1",
        members: [{ memberKey: "m1", title: "Alien", poster: pictures.poster }],
        truncated: false,
        canonical: { type: "movie" as const, id: "tt1", name: "Alien", poster: pictures.poster },
      }
      : { clusterKey: "c1", members: [], truncated: false }),
    delete: () => undefined,
  } as unknown as SearchSessionManager;
  const catalogManager = {
    start: async () => ({
      id: "cs_abc",
      snapshot: {
        revision: 1,
        state: "partial",
        items: pictures ? [{ id: "tt1", type: "movie", name: "Alien", poster: pictures.poster }] : [],
        sources: 2,
        pending: 1,
        failed: 0,
        hasMore: true,
      },
    }),
    poll: async (_authority: SearchAuthority, id: string, revision: number, signal?: AbortSignal) => {
      if (id !== "cs_abc") throw new SearchError("search-not-found", 404);
      if (signal?.aborted) return { changed: false, revision };
      if (pictures && revision === 4) {
        return {
          changed: true as const,
          snapshot: {
            revision: 5,
            state: "complete" as const,
            items: [{ id: "tt1", type: "movie", name: "Alien", poster: pictures.poster }],
            sources: 1,
            pending: 0,
            failed: 0,
            hasMore: false,
          },
        };
      }
      return { changed: false as const, revision };
    },
    page: () => ({ revision: 2 }),
    delete: () => undefined,
  } as unknown as CatalogSearchManager;
  if (enabled) {
    registerSearchEverywhereRoutes(app, {
      manager,
      catalogManager,
      authorityOf: () => authority,
      liveSearchOf: () => true,
    });
  } else {
    const absent = (_req: express.Request, res: express.Response) => {
      res.status(404).setHeader("Cache-Control", "private, no-store").end();
    };
    app.use("/api/search/everywhere", absent);
    app.use("/api/search/catalog", absent);
  }
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = typeof (error as { status?: unknown }).status === "number"
      ? (error as { status: number }).status
      : 500;
    res.status(status).json({ messageKey: messageKeyOf(error) });
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  return {
    base: `http://127.0.0.1:${port}`,
    close: async () => {
      server.close();
      await once(server, "close");
    },
  };
};

const api = (base: string, path: string, init?: RequestInit): Promise<Response> =>
  fetch(`${base}${path}`, init);

const json = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

test("every search route sets a private, no-store response", async () => {
  const harness = await mount();
  try {
    const responses = await Promise.all([
      api(harness.base, "/api/search/preferences"),
      api(harness.base, "/api/search/everywhere", json({
        query: "alien", kind: "all", sources: ["catalog"], slotId: "slot_12345678", generation: 1,
      })),
      api(harness.base, "/api/search/everywhere/ss_abc/poll", json({ revision: 1 })),
      api(harness.base, "/api/search/everywhere/ss_abc/page", { method: "POST" }),
      api(harness.base, "/api/search/everywhere/ss_abc/sources/s0/retry", { method: "POST" }),
      api(harness.base, "/api/search/everywhere/ss_abc/members/c1?from=0"),
      api(harness.base, "/api/search/everywhere/ss_abc", { method: "DELETE" }),
    ]);
    for (const response of responses) {
      assert.equal(response.headers.get("cache-control"), "private, no-store", response.url);
    }
    assert.equal(responses[0]!.status, 200);
    assert.deepEqual(await responses[0]!.json(), { liveSearch: true });
    assert.equal(responses[2]!.status, 200);
    assert.equal(responses[3]!.status, 202);
    assert.equal(responses[4]!.status, 202);
    assert.equal(responses[5]!.status, 200);
    assert.equal(responses[6]!.status, 204);
  } finally {
    await harness.close();
  }
});

test("the no-store header survives errors and malformed ids answer 404", async () => {
  const harness = await mount();
  try {
    const bad = "bad%21id";
    const responses = await Promise.all([
      api(harness.base, `/api/search/everywhere/${bad}/poll`, json({ revision: 0 })),
      api(harness.base, `/api/search/everywhere/${bad}/page`, { method: "POST" }),
      api(harness.base, `/api/search/everywhere/${bad}/sources/s0/retry`, { method: "POST" }),
      api(harness.base, `/api/search/everywhere/ss_abc/members/${bad}`),
      api(harness.base, `/api/search/everywhere/${bad}`, { method: "DELETE" }),
      api(harness.base, "/api/search/everywhere/ss_abc/sources/bad%21id/retry", { method: "POST" }),
      api(harness.base, "/api/search/everywhere", json({
        query: "alien", kind: "all", sources: ["catalog"], slotId: "slot_12345678", generation: 1, extra: true,
      })),
      api(harness.base, "/api/search/everywhere/ss_abc/members/c1?from=-1"),
    ]);
    for (const response of responses) {
      assert.equal(response.headers.get("cache-control"), "private, no-store", response.url);
    }
    for (const response of responses.slice(0, 6)) assert.equal(response.status, 404, response.url);
    assert.equal(responses[6]!.status, 400, "an unknown start field is refused");
    assert.equal(responses[7]!.status, 400, "a negative member offset is refused");
  } finally {
    await harness.close();
  }
});

test("closing a poll request aborts the manager wait", async () => {
  const app = express();
  app.use(express.json());
  let entered!: () => void;
  const waiting = new Promise<void>((resolve) => { entered = resolve; });
  let aborted = false;
  const manager = {
    poll: async (_authority: SearchAuthority, _id: string, revision: number, signal?: AbortSignal) => {
      entered();
      return new Promise<{ changed: false; revision: number }>((resolve) => {
        const finish = () => {
          aborted = true;
          resolve({ changed: false, revision });
        };
        if (signal?.aborted) { finish(); return; }
        signal?.addEventListener("abort", finish, { once: true });
        setTimeout(() => resolve({ changed: false, revision }), 2_000).unref?.();
      });
    },
  } as unknown as SearchSessionManager;
  registerSearchEverywhereRoutes(app, {
    manager,
    catalogManager: {
      start: async () => ({ id: "cs_abc", snapshot: {} }),
      poll: async () => ({ changed: false, revision: 0 }),
      page: () => ({ revision: 0 }),
      delete: () => undefined,
    } as unknown as CatalogSearchManager,
    authorityOf: () => ({ userId: "usr_00000001", sid: "sid_00000000", isCurrent: () => true }),
    liveSearchOf: () => true,
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  const controller = new AbortController();
  const request = api(`http://127.0.0.1:${port}`, "/api/search/everywhere/ss_abc/poll", {
    ...json({ revision: 1 }),
    signal: controller.signal,
  }).catch(() => undefined);
  try {
    await waiting;
    controller.abort();
    const deadline = Date.now() + 2_000;
    while (!aborted && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(aborted, true);
    await request;
  } finally {
    server.close();
    server.closeAllConnections();
    await once(server, "close");
  }
});

test("catalogue session routes are private and validate their start body", async () => {
  const harness = await mount();
  try {
    const body = {
      query: "alien",
      type: "movie",
      scope: { addonKey: "alpha" },
      slotId: "slot_12345678",
      generation: 1,
    };
    const responses = await Promise.all([
      api(harness.base, "/api/search/catalog", json(body)),
      api(harness.base, "/api/search/catalog/cs_abc/poll", json({ revision: 1 })),
      api(harness.base, "/api/search/catalog/cs_abc/page", { method: "POST" }),
      api(harness.base, "/api/search/catalog/cs_abc", { method: "DELETE" }),
      api(harness.base, "/api/search/catalog/bad%21id/poll", json({ revision: 0 })),
      api(harness.base, "/api/search/catalog", json({ ...body, extra: true })),
      api(harness.base, "/api/search/catalog/cs_abc/poll", json({ revision: 0, extra: true })),
    ]);
    for (const response of responses) {
      assert.equal(response.headers.get("cache-control"), "private, no-store", response.url);
    }
    assert.equal(responses[0]!.status, 200);
    assert.equal(responses[1]!.status, 200);
    assert.equal(responses[2]!.status, 202);
    assert.equal(responses[3]!.status, 204);
    assert.equal(responses[4]!.status, 404);
    assert.equal(responses[5]!.status, 400);
    assert.equal(responses[6]!.status, 400);
  } finally {
    await harness.close();
  }
});

test("catalogue session routes answer 404 when the feature is off", async () => {
  const harness = await mount(false);
  try {
    const response = await api(harness.base, "/api/search/catalog", json({
      query: "alien",
      slotId: "slot_12345678",
      generation: 1,
    }));
    assert.equal(response.status, 404);
  } finally {
    await harness.close();
  }
});

test("the feature flag is on unless it is the character 0", (t) => {
  const previous = process.env.SEARCH_EVERYWHERE_ENABLED;
  t.after(() => {
    if (previous === undefined) delete process.env.SEARCH_EVERYWHERE_ENABLED;
    else process.env.SEARCH_EVERYWHERE_ENABLED = previous;
  });
  delete process.env.SEARCH_EVERYWHERE_ENABLED;
  assert.equal(searchEverywhereEnabled(), true);
  for (const value of ["1", "", "true", "yes", "on"] as const) {
    process.env.SEARCH_EVERYWHERE_ENABLED = value;
    assert.equal(searchEverywhereEnabled(), true, value);
  }
  process.env.SEARCH_EVERYWHERE_ENABLED = "0";
  assert.equal(searchEverywhereEnabled(), false);
});

test("X-Artwork: proxied rewrites a search session's pictures while secure mode is off", async (t) => {
  const poster = "https://posters.example/alien.jpg";
  const harness = await mount(true, { poster });
  configureSecureMode(() => false);
  t.after(async () => {
    configureSecureMode(() => true);
    await harness.close();
  });
  const ask = (path: string, body: unknown, artwork?: string) => api(harness.base, path, {
    ...json(body),
    headers: { "content-type": "application/json", ...(artwork ? { "x-artwork": artwork } : {}) },
  });
  const idOf = (link: string) => link.slice("/api/image/".length);
  const catalogBody = { query: "alien", slotId: "slot_12345678", generation: 1 };
  const plain = await (await ask("/api/search/catalog", catalogBody)).text();
  assert.equal(plain.includes(poster), true);
  assert.equal(plain.includes("/api/image/"), false);
  assert.equal(await (await ask("/api/search/catalog", catalogBody)).text(), plain);
  const started = await (await ask("/api/search/catalog", catalogBody, "proxied")).json() as { snapshot: { items: Array<{ poster?: string }> } };
  assert.match(started.snapshot.items[0]?.poster ?? "", /^\/api\/image\//);
  assert.equal(images.source(idOf(started.snapshot.items[0]!.poster!)), poster);
  assert.equal(await (await ask("/api/search/catalog", catalogBody, "yes")).text(), plain);

  const polled = await (await ask("/api/search/catalog/cs_abc/poll", { revision: 4 }, "proxied")).json() as { changed: boolean; snapshot: { items: Array<{ poster?: string }> } };
  assert.equal(polled.changed, true);
  assert.match(polled.snapshot.items[0]?.poster ?? "", /^\/api\/image\//);
  const plainPoll = await (await ask("/api/search/catalog/cs_abc/poll", { revision: 4 })).text();
  assert.equal(plainPoll.includes(poster), true);
  assert.equal(plainPoll.includes("/api/image/"), false);

  const everywhere = await (await ask("/api/search/everywhere", {
    query: "alien", kind: "all", sources: ["catalog"], slotId: "slot_12345678", generation: 1,
  }, "proxied")).json() as { snapshot: { clusters: Array<{ poster?: string; background?: string }> } };
  assert.match(everywhere.snapshot.clusters[0]?.poster ?? "", /^\/api\/image\//);
  assert.match(everywhere.snapshot.clusters[0]?.background ?? "", /^\/api\/image\//);
  const plainEverywhere = await (await ask("/api/search/everywhere", {
    query: "alien", kind: "all", sources: ["catalog"], slotId: "slot_12345678", generation: 1,
  })).text();
  assert.equal(plainEverywhere.includes(poster), true);
  assert.equal(plainEverywhere.includes("/api/image/"), false);

  const plainMembers = await (await api(harness.base, "/api/search/everywhere/ss_abc/members/m1")).text();
  assert.equal(plainMembers.includes(poster), true);
  assert.equal(plainMembers.includes("/api/image/"), false);
  const members = await (await api(harness.base, "/api/search/everywhere/ss_abc/members/m1", {
    headers: { "x-artwork": "proxied" },
  })).json() as { members: Array<{ poster?: string }>; canonical?: { poster?: string } };
  assert.match(members.members[0]?.poster ?? "", /^\/api\/image\//);
  assert.match(members.canonical?.poster ?? "", /^\/api\/image\//);
  assert.equal(images.source(idOf(members.members[0]!.poster!)), poster);

  // The session was filled before secure mode came on.
  configureSecureMode(() => true);
  const secured = await (await api(harness.base, "/api/search/everywhere/ss_abc/members/m1")).text();
  assert.equal(secured.includes(poster), false);
});
