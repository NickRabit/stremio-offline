import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import express from "express";
import { AppError, messageKeyOf } from "../errors.js";
import type { Store } from "../store.js";
import type { UserData, UserRecord } from "../users.js";
import { watchedItemKey } from "../watch-history.js";
import { registerDeviceNextRoutes, type DeviceNextDeps } from "./device-next.js";

const video = (season: number, episode: number) => ({ id: `tt1:${season}:${episode}`, season, episode, name: `Episode ${episode}`, released: "2026-01-01T00:00:00Z" });

const mount = async (t: { after(done: () => Promise<void>): void }, options: { videos?: unknown[] | null; allowed?: boolean; data?: Partial<UserData>; list?: { items: unknown[]; local?: string[] }; favorites?: unknown[]; started?: unknown[]; partial?: boolean } = {}) => {
  const app = express();
  const user = { id: "usr_1", role: "user", permissions: { downloadToDevice: options.allowed ?? true, downloadToLibrary: false } } as unknown as UserRecord;
  const learned = new Set<string>();
  registerDeviceNextRoutes(app, {
    store: { sourceProfiles: () => [{ id: "best", revision: 7 }] } as unknown as Store,
    currentUser: () => user,
    requireAccess: () => undefined,
    proxied: (url?: string) => url && `proxied:${url}`,
    cachedMeta: async (type: string, id: string) => type === "movie" ? { id, type, name: "Film", poster: "https://art.example/film.jpg", runtime: id === "tt9" ? "1h 35min" : undefined } : options.videos === null ? null : { id: "tt1", type: "series", name: "Show", poster: "https://art.example/show.jpg", videos: options.videos ?? [video(1, 1), video(1, 2), video(1, 3), video(1, 4)] },
    dataOf: () => (options.data ?? {}) as UserData,
    localCopyForDevice: async (_type: string, id: string) => id === "tt1:1:3" ? { path: "shows/Show/S01E03.mkv", libraryId: "shows" }
      : id === "tt7" || id === "tmdb:6" ? { path: "films/Film.mkv", libraryId: "films" } : undefined,
    filmIds: (id: string) => id === "tt7" ? [id, "tmdb:7"] : id === "tmdb:9" && learned.has(id) ? ["tt9", id] : [id],
    learnTitleIdentity: async (_type: string, id: string) => { if (id === "tmdb:8") throw new Error("no answer"); learned.add(id); },
    listTitles: async (_req: express.Request, id: string) => {
      if (id !== "lst_1") throw new AppError("This list does not exist.", "err.listNotFound", 404);
      return { name: "Weekend", items: options.list?.items ?? [] };
    },
    listsOf: () => ["lst_1", "lst_gone"],
    sizeOf: async (path: string) => path.startsWith("films/") ? 3_000 : undefined,
    localTitles: () => new Map((options.list?.local ?? []).map((key) => [key, key])),
    favoriteTitles: async () => ({ items: options.favorites ?? [], partial: options.partial ?? false }),
    startedTitles: async () => ({ items: options.started ?? [], partial: options.partial ?? false }),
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

const list = async (base: string, words = "", id = "lst_1") => fetch(`${base.replace("device-next", "device-list")}/${id}${words}`);

test("GET /api/device-list says what a list wants, with the library's own copy and the newest rules", async (t) => {
  const base = await mount(t, {
    data: { watched: { [watchedItemKey("movie", "tmdb:7", 0, 0)]: { played: 0 }, [watchedItemKey("movie", "tt8", 0, 0)]: { played: 1 } } } as unknown as Partial<UserData>,
    list: { local: ["movie:tmdb:7"], items: [
      { type: "movie", id: "tt7", name: "Film", year: "1999", poster: "/film.jpg" }, { type: "movie", id: "tt8", name: "Seen" },
      { type: "movie", id: "tt9", name: "Elsewhere", year: "soon" }, { type: "series", id: "tt1", name: "Show", year: "2001–" },
    ] },
  });
  const response = await list(base, "?profile=best");
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(await response.json(), {
    name: "Weekend",
    titles: [
      { type: "movie", id: "tt7", ids: ["tt7", "tmdb:7"], title: "Film", year: 1999, poster: "/film.jpg", wanted: true, path: "films/Film.mkv" },
      { type: "movie", id: "tt8", ids: ["tt8"], title: "Seen", watched: true },
      { type: "movie", id: "tt9", ids: ["tt9"], title: "Elsewhere", wanted: true },
      { type: "series", id: "tt1", ids: ["tt1", "tmdb:1"], title: "Show", year: 2001, wanted: true },
    ],
    profile: { profileId: "best", revision: 7 },
  });
});

test("GET /api/device-list wants only the top of a long list and still names the rest", async (t) => {
  const titles = (type: string, count: number) => Array.from({ length: count }, (_, at) => ({ type, id: `tt${type}${at}`, name: `Title ${at}` }));
  const base = await mount(t, { list: { items: [...titles("movie", 60), ...titles("series", 25)] } });
  const answer = await (await list(base)).json() as { titles: Array<{ type: string; wanted?: true }>; profile?: unknown };
  assert.equal(answer.titles.length, 85);
  assert.equal(answer.titles.filter((title) => title.type === "movie" && title.wanted).length, 50);
  assert.equal(answer.titles.filter((title) => title.type === "series" && title.wanted).length, 20);
  assert.equal(answer.profile, undefined);
});

test("GET /api/device-list needs the right to save to a device and a list the account can read", async (t) => {
  assert.equal((await list(await mount(t, { allowed: false }))).status, 403);
  const gone = await fetch(`${(await mount(t)).replace("device-next", "device-list")}/lst_2`);
  assert.deepEqual([gone.status, await gone.json()], [404, { messageKey: "err.listNotFound" }]);
});

test("GET /api/device-list finds the library's copy of a film whose other id is not known yet", async (t) => {
  const answer = await (await list(await mount(t, { list: { local: ["movie:tt6"], items: [{ type: "movie", id: "tmdb:6", name: "Film" }] } }))).json() as { titles: Array<{ path?: string }> };
  assert.equal(answer.titles[0]!.path, "films/Film.mkv");
});

type Answer = { name?: string; partial?: boolean; titles: Array<{ id: string; wanted?: true; watched?: true }> };
const seen = { watched: { [watchedItemKey("movie", "tt7", 0, 0)]: { played: 1 } } } as unknown as Partial<UserData>;

test("GET /api/device-list/favorites names a title starred in two places once and says when a media server was silent", async (t) => {
  const favorites = [{ type: "movie", id: "tt7", name: "Film" }, { type: "movie", id: "tt9", name: "Other" }, { type: "movie", id: "tt9", name: "Other" }, { type: "series", id: "tt1", name: "Show" }];
  const answer = await (await list(await mount(t, { data: seen, favorites, partial: true }), "", "favorites")).json() as Answer;
  assert.deepEqual(answer.titles.map(({ id, wanted, watched }) => [id, wanted, watched]), [["tt7", undefined, true], ["tt9", true, undefined], ["tt1", true, undefined]]);
  assert.deepEqual([answer.name, answer.partial], [undefined, true]);
});

test("GET /api/device-list/favorites learns the other id before it calls two stars two titles", async (t) => {
  const favorites = [{ type: "movie", id: "tt9", name: "Film" }, { type: "movie", id: "tmdb:9", name: "Film" }, { type: "movie", id: "tmdb:8", name: "Unknown" }];
  const answer = await (await list(await mount(t, { favorites }), "", "favorites")).json() as Answer;
  assert.deepEqual(answer.titles.map(({ id }) => id), ["tt9", "tmdb:8"]);
});

test("GET /api/device-list/resume takes the five titles begun last, also a film that is watched once more", async (t) => {
  const started = [{ type: "movie", id: "tt7", name: "Film" }, ...Array.from({ length: 6 }, (_, at) => ({ type: "movie", id: `tt2${at}`, name: `Film ${at}` }))];
  const answer = await (await list(await mount(t, { data: seen, started }), "", "resume")).json() as Answer;
  assert.deepEqual(answer.titles.map(({ id }) => id), ["tt7", "tt20", "tt21", "tt22", "tt23"]);
  assert.ok(answer.titles.every(({ wanted }) => wanted));
});

test("GET /api/device-trip offers what was begun, the stars and the lists, each once, with its length and its file", async (t) => {
  const base = await mount(t, {
    data: seen, partial: true, videos: [video(1, 1), { ...video(1, 2), runtime: 50 }, video(1, 3)],
    started: [{ type: "movie", id: "tt7", name: "Begun once more", poster: "/api/img/begun" }],
    favorites: [{ type: "series", id: "tt1", name: "Show" }, { type: "movie", id: "tt9", name: "Film", year: "1999" }],
    list: { items: [{ type: "movie", id: "tt9", name: "Film", poster: "/api/img/listed" }, { type: "movie", id: "tt7", name: "Begun once more" }, { type: "movie", id: "tt5", name: "Listed" }], local: ["movie:tt7", "series:tt1"] },
  });
  const answer = await (await fetch(`${base.replace("device-next", "device-trip")}?profile=best`)).json() as {
    partial?: boolean; profile?: unknown; titles: Array<{ id: string; ids: string[]; poster?: string; minutes?: number; year?: number; path?: string; size?: number; episodes?: Array<{ episode: number; minutes?: number; path?: string }> }>;
  };
  assert.deepEqual(answer.titles.map(({ id }) => id), ["tt7", "tt1", "tt9", "tt5"]);
  assert.deepEqual([answer.partial, answer.profile], [true, { profileId: "best", revision: 7 }]);
  assert.deepEqual(answer.titles.map(({ poster }) => poster), ["/api/img/begun", "proxied:https://art.example/show.jpg", "/api/img/listed", "proxied:https://art.example/film.jpg"]);
  const [again, show, film] = answer.titles;
  assert.deepEqual([again!.path, again!.size, again!.ids], ["films/Film.mkv", 3_000, ["tt7", "tmdb:7"]]);
  assert.deepEqual([film!.minutes, film!.year, film!.path], [95, 1999, undefined]);
  assert.deepEqual(show!.episodes!.map(({ episode, minutes, path }) => [episode, minutes, path]), [[1, undefined, undefined], [2, 50, undefined], [3, undefined, "shows/Show/S01E03.mkv"]]);
});

test("GET /api/device-trip leaves out a show without a next episode and an account that may not save", async (t) => {
  const none = await mount(t, { videos: [], favorites: [{ type: "series", id: "tt1", name: "Show" }] });
  assert.deepEqual((await (await fetch(none.replace("device-next", "device-trip"))).json() as Answer).titles, []);
  const refused = await mount(t, { allowed: false });
  assert.equal((await fetch(refused.replace("device-next", "device-trip"))).status, 403);
});
