import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import express from "express";
import { messageKeyOf } from "../errors.js";
import type { Store } from "../store.js";
import type { UserData, UserRecord } from "../users.js";
import { watchedItemKey } from "../watch-history.js";
import { registerDeviceNextRoutes, type DeviceNextDeps } from "./device-next.js";

const video = (season: number, episode: number) => ({ id: `tt1:${season}:${episode}`, season, episode, name: `Episode ${episode}`, released: "2026-01-01T00:00:00Z" });

const mount = async (t: { after(done: () => Promise<void>): void }, options: { videos?: unknown[] | null; allowed?: boolean; data?: Partial<UserData> } = {}) => {
  const app = express();
  const user = { id: "usr_1", role: "user", permissions: { downloadToDevice: options.allowed ?? true, downloadToLibrary: false } } as unknown as UserRecord;
  registerDeviceNextRoutes(app, {
    store: { sourceProfiles: () => [{ id: "best", revision: 7 }] } as unknown as Store,
    currentUser: () => user,
    requireAccess: () => undefined,
    cachedMeta: async () => options.videos === null ? null : { id: "tt1", type: "series", name: "Show", videos: options.videos ?? [video(1, 1), video(1, 2), video(1, 3), video(1, 4)] },
    dataOf: () => (options.data ?? {}) as UserData,
    localCopyForDevice: async (_type: string, id: string) => id === "tt1:1:3" ? { path: "shows/Show/S01E03.mkv", libraryId: "shows" } : undefined,
    prefsOf: () => ({ uiLanguage: "en" }),
    seriesIds: (id: string) => [id, "tmdb:1"],
  } as unknown as DeviceNextDeps);
  app.use(((error, _req, res, _next) => { res.status(error.status ?? 500).json({ messageKey: messageKeyOf(error) }); }) as express.ErrorRequestHandler);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { server.close(); });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/device-next`;
};

test("GET /api/device-next answers what comes next, with the library's own copy and the newest rules", async (t) => {
  const base = await mount(t, { data: { watchedSeries: { "tmdb:1": { name: "Show", season: 1, episode: 1, updatedAt: "2026-12-01T00:00:00Z" } }, watched: { [watchedItemKey("episode", "tmdb:1", 1, 1)]: { played: 1 } } } as unknown as Partial<UserData> });
  const response = await fetch(`${base}/tt1?count=2&profile=best`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    next: [
      { season: 1, episode: 2, videoId: "tt1:1:2", title: "Episode 2" },
      { season: 1, episode: 3, videoId: "tt1:1:3", title: "Episode 3", path: "shows/Show/S01E03.mkv" },
    ],
    watched: [{ season: 1, episode: 1 }],
    ids: ["tt1", "tmdb:1"],
    profile: { profileId: "best", revision: 7 },
  });
  assert.equal((await (await fetch(`${base}/tt1?count=2&profile=gone`)).json() as { profile?: unknown }).profile, undefined);
});

test("GET /api/device-next calls nothing watched because a later episode was opened", async (t) => {
  const progress = { "series:tt1:1:3": { title: "Show", position: 60, duration: 3000, updatedAt: "2026-12-28T10:00:00Z", series: { id: "tt1", season: 1, episode: 3 } } };
  const base = await mount(t, { data: { progress } as unknown as Partial<UserData> });
  const answer = await (await fetch(`${base}/tt1?count=1`)).json() as { next: Array<{ episode: number }>; watched: unknown[] };
  assert.deepEqual(answer.next.map((row) => row.episode), [3]);
  assert.deepEqual(answer.watched, []);
});

test("GET /api/device-next calls nothing watched before an episode that was finished out of turn", async (t) => {
  const data = {
    watchedSeries: { tt1: { name: "Show", season: 1, episode: 3, updatedAt: "2026-12-28T10:00:00Z" } },
    watched: { [watchedItemKey("episode", "tt1", 1, 3)]: { played: 1 } },
  };
  const answer = await (await fetch(`${await mount(t, { data: data as unknown as Partial<UserData> })}/tt1?count=3`)).json() as { next: Array<{ episode: number }>; watched: unknown[] };
  assert.deepEqual(answer.next.map((row) => row.episode), [4]);
  assert.deepEqual(answer.watched, [{ season: 1, episode: 3 }]);
});

test("GET /api/device-next needs the right to save to a device and a sensible count", async (t) => {
  const refused = await fetch(`${await mount(t, { allowed: false })}/tt1?count=3`);
  assert.equal(refused.status, 403);
  const base = await mount(t);
  for (const count of ["", "0", "41", "x"]) assert.equal((await fetch(`${base}/tt1?count=${count}`)).status, 400);
});

test("GET /api/device-next refuses to decide from a listing that did not come", async (t) => {
  for (const videos of [null, []]) assert.equal((await fetch(`${await mount(t, { videos })}/tt1?count=3`)).status, 404);
});
