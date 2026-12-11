import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { BecauseCache, becauseCards, becauseSources, type BecauseSource } from "./because.js";
import type { FetchLike } from "./debrid.js";
import type { WatchedMarker } from "./store.js";
import { clearTmdbCache } from "./tmdb.js";

const config = { apiKey: "secret", language: "en-GB" };
const source = (id = "tt00100", type: BecauseSource["type"] = "movie"): BecauseSource => ({
  type,
  id,
  at: "2026-01-10T00:00:00.000Z",
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "content-type": "application/json" },
});

beforeEach(() => { clearTmdbCache(); });

test("becauseSources keeps the last 14 days, newest first, at most three, and only catalogue series ids", () => {
  const now = Date.parse("2026-01-15T12:00:00.000Z");
  const day = 24 * 60 * 60_000;
  const watched = {
    "movie:tt00001": { finishedAt: new Date(now - day).toISOString() },
    "movie:tt00002": { finishedAt: new Date(now - 2 * day).toISOString() },
    "movie:tt00003": { finishedAt: new Date(now - 15 * day).toISOString() },
  };
  const marker = (days: number): WatchedMarker => ({
    name: "Show",
    season: 1,
    episode: 1,
    updatedAt: new Date(now - days * day).toISOString(),
  });
  const markers = {
    tt00004: marker(3),
    tt00005: marker(4),
    "local-show": marker(0),
  };
  assert.deepEqual(becauseSources(watched, markers, now), [
    { type: "series", id: "tt00004", at: new Date(now - 3 * day).toISOString() },
    { type: "movie", id: "tt00002", at: new Date(now - 2 * day).toISOString() },
    { type: "movie", id: "tt00001", at: new Date(now - day).toISOString() },
  ].sort((left, right) => right.at.localeCompare(left.at) || left.type.localeCompare(right.type)));
  assert.equal(becauseSources(watched, markers, now).some((item) => item.id === "local-show"), false);
  assert.equal(becauseSources(watched, markers, now).some((item) => item.id === "tt00003"), false);
});

const cacheFetch = (calls: string[], options: { detailStatus?: number; externalStatus?: number; recommendations?: unknown[]; detailDelay?: Promise<void>; externalDelayMs?: number } = {}): FetchLike =>
  async (raw) => {
    const url = new URL(raw);
    calls.push(url.pathname + url.search);
    if (url.pathname.startsWith("/3/find/")) {
      const imdb = url.pathname.slice(url.pathname.lastIndexOf("/") + 1);
      return json({ movie_results: [{ id: Number(imdb.replace(/\D/g, "")) }], tv_results: [{ id: Number(imdb.replace(/\D/g, "")) }] });
    }
    if (/\/3\/(movie|tv)\/\d+$/.test(url.pathname)) {
      if (options.detailDelay) await options.detailDelay;
      return json({ title: "Dune", name: "Dune", recommendations: { results: options.recommendations ?? [] } }, options.detailStatus ?? 200);
    }
    if (url.pathname.endsWith("/external_ids")) {
      if (options.externalDelayMs) await new Promise((resolve) => setTimeout(resolve, options.externalDelayMs));
      const tmdb = Number(url.pathname.split("/").at(-2));
      if (options.externalStatus) return json({}, options.externalStatus);
      return json({ imdb_id: tmdb === 12 ? null : `tt${String(tmdb).padStart(5, "0")}` });
    }
    throw new Error(`unexpected TMDB request ${raw}`);
  };

test("BecauseCache caches a result for 24 hours", async () => {
  let clock = 1_000;
  const calls: string[] = [];
  const cache = new BecauseCache({ now: () => clock });
  const fetchImpl = cacheFetch(calls);
  await cache.get(source(), config, fetchImpl);
  const detailCalls = () => calls.filter((call) => /\/3\/movie\/\d+\?/.test(call)).length;
  assert.equal(detailCalls(), 1);
  clock += 24 * 60 * 60_000 - 1;
  await cache.get(source(), config, fetchImpl);
  assert.equal(detailCalls(), 1);
  clock += 1;
  await cache.get(source(), config, fetchImpl);
  assert.equal(detailCalls(), 2);
});

test("BecauseCache remembers a failed build for 10 minutes", async () => {
  let clock = 1_000;
  const calls: string[] = [];
  const cache = new BecauseCache({ now: () => clock });
  const fetchImpl = cacheFetch(calls, { detailStatus: 500 });
  assert.equal(await cache.get(source("tt00101"), config, fetchImpl), null);
  assert.equal(await cache.get(source("tt00101"), config, fetchImpl), null);
  const detailCalls = () => calls.filter((call) => call.startsWith("/3/movie/")).length;
  assert.equal(detailCalls(), 1);
  clock += 10 * 60_000;
  assert.equal(await cache.get(source("tt00101"), config, fetchImpl), null);
  assert.equal(detailCalls(), 2);
});

test("BecauseCache shares one in-flight build", async () => {
  const calls: string[] = [];
  let release: (() => void) | undefined;
  const detailDelay = new Promise<void>((resolve) => { release = resolve; });
  const cache = new BecauseCache();
  const fetchImpl = cacheFetch(calls, { detailDelay });
  const first = cache.get(source("tt00102"), config, fetchImpl);
  const second = cache.get(source("tt00102"), config, fetchImpl);
  await new Promise((resolve) => setTimeout(resolve, 0));
  release!();
  const results = await Promise.all([first, second]);
  assert.equal(results[0], results[1]);
  assert.equal(calls.filter((call) => call.startsWith("/3/movie/")).length, 1);
});

test("BecauseCache remembers an external-id failure as a failed build", async () => {
  const calls: string[] = [];
  const cache = new BecauseCache();
  const fetchImpl = cacheFetch(calls, {
    externalStatus: 500,
    recommendations: [{ id: 10, title: "Film", release_date: "2025-03-04" }],
  });
  assert.equal(await cache.get(source("tt00106"), config, fetchImpl), null);
  assert.equal(await cache.get(source("tt00106"), config, fetchImpl), null);
  assert.equal(calls.filter((call) => /^\/3\/movie\/\d+\?/.test(call)).length, 1);
});

test("one failed IMDb lookup drops that card only, and the short list is kept as briefly as a failure", async () => {
  let clock = 1_000;
  const calls: string[] = [];
  const fetchImpl: FetchLike = async (raw) => {
    const url = new URL(raw);
    calls.push(url.pathname);
    if (url.pathname.startsWith("/3/find/")) return json({ movie_results: [{ id: 100 }] });
    if (url.pathname === "/3/movie/100") {
      return json({ title: "Source", recommendations: { results: [
        { id: 11, title: "Lost", release_date: "2024-01-01" },
        { id: 12, title: "Kept", release_date: "2023-01-01" },
      ] } });
    }
    if (url.pathname === "/3/movie/11/external_ids") return json({}, 500);
    if (url.pathname === "/3/movie/12/external_ids") return json({ imdb_id: "tt0000012" });
    return json({}, 404);
  };
  const cache = new BecauseCache({ now: () => clock });
  const first = await cache.get(source("tt00107"), config, fetchImpl);
  assert.deepEqual(first?.items.map((item) => item.name), ["Kept"]);
  clock += 5 * 60_000;
  await cache.get(source("tt00107"), config, fetchImpl);
  assert.equal(calls.filter((call) => call === "/3/movie/100").length, 1, "served from the cache inside ten minutes");
  clock += 6 * 60_000;
  await cache.get(source("tt00107"), config, fetchImpl);
  assert.equal(calls.filter((call) => call === "/3/movie/100").length, 2, "rebuilt after ten minutes, not 24 hours");
});

test("BecauseCache evicts the oldest entry past its limit", async () => {
  let clock = 1_000;
  const calls: string[] = [];
  const cache = new BecauseCache({ now: () => clock, limit: 2 });
  const fetchImpl = cacheFetch(calls);
  await cache.get(source("tt00103"), config, fetchImpl);
  clock += 1;
  await cache.get(source("tt00104"), config, fetchImpl);
  clock += 1;
  await cache.get(source("tt00105"), config, fetchImpl);
  await cache.get(source("tt00103"), config, fetchImpl);
  const details = calls.filter((call) => call.startsWith("/3/movie/"));
  assert.equal(details.filter((call) => call.startsWith("/3/movie/103?") || call.startsWith("/3/movie/103")).length, 2);
});

test("recommendation detail uses append_to_response and language, maps IMDb ids, skips a missing id, and stops at 20", async () => {
  const calls: string[] = [];
  let active = 0;
  let maximum = 0;
  const items = Array.from({ length: 24 }, (_, index) => ({ id: index + 10, title: `Film ${index + 10}`, release_date: "2025-03-04", poster_path: `/p${index}.jpg` }));
  const fetchImpl: FetchLike = async (raw) => {
    const url = new URL(raw);
    calls.push(raw);
    if (url.pathname.startsWith("/3/find/")) return json({ movie_results: [{ id: 100 }] });
    if (url.pathname === "/3/movie/100") {
      return json({ title: "Dune", recommendations: { results: [{ id: 99, title: "No IMDb" }, ...items] } });
    }
    if (url.pathname.endsWith("/external_ids")) {
      active += 1;
      maximum = Math.max(maximum, active);
      await new Promise((resolve) => setTimeout(resolve, 2));
      active -= 1;
      const id = Number(url.pathname.split("/").at(-2));
      return json({ imdb_id: id === 99 ? null : `tt${String(id).padStart(5, "0")}` });
    }
    throw new Error(`unexpected ${raw}`);
  };

  const cache = new BecauseCache();
  const result = await cache.get(source(), config, fetchImpl);
  assert.equal(result?.sourceName, "Dune");
  assert.equal(result?.items.length, 20);
  const externalCalls = calls.filter((call) => call.includes("/external_ids")).length;
  assert.equal(externalCalls >= 21 && externalCalls <= 24, true);
  assert.equal(maximum <= 4, true);
  const detail = new URL(calls.find((call) => new URL(call).pathname === "/3/movie/100")!);
  assert.equal(detail.searchParams.get("append_to_response"), "recommendations");
  assert.equal(detail.searchParams.get("language"), "en-GB");
  assert.deepEqual(result?.items[0], {
    type: "movie",
    id: "tt00010",
    name: "Film 10",
    year: "2025",
    poster: "https://image.tmdb.org/t/p/w342/p0.jpg",
  });
});

test("becauseCards drops excluded titles and puts local copies first without reordering each group", () => {
  const cards = becauseCards({
    sourceName: "Dune",
    items: [
      { type: "movie", id: "tt00001", name: "Source" },
      { type: "movie", id: "tt00002", name: "Finished" },
      { type: "movie", id: "tt00003", name: "In progress" },
      { type: "series", id: "tt00004", name: "Started show" },
      { type: "series", id: "tt00005", name: "Finished show" },
      { type: "movie", id: "tt00006", name: "Local one" },
      { type: "movie", id: "tt00007", name: "Remote one" },
      { type: "series", id: "tt00008", name: "Local show" },
    ],
  }, source("tt00001"), {
    watched: new Set(["movie:tt00002"]),
    series: new Set(["tt00005"]),
    progress: new Set(["movie:tt00003", "series:tt00004:1:1"]),
  }, new Map([
    ["movie:tt00006", "Films/One.mkv"],
    ["series:tt00008", "Shows/Eight"],
  ]), 20);
  assert.deepEqual(cards.map((item) => item.id), ["tt00006", "tt00008", "tt00007"]);
  assert.deepEqual(cards.map((item) => item.available), [["local"], ["local"], []]);
});

test("becauseSources counts hand marks and leaves out a film marked unwatched", () => {
  const now = Date.parse("2026-01-15T12:00:00.000Z");
  const day = 24 * 60 * 60_000;
  const at = (days: number) => new Date(now - days * day).toISOString();
  const item = (played: 0 | 1, days: number) => ({
    played,
    plays: played,
    ...(played ? { lastPlayed: at(days) } : {}),
    origin: "manual" as const,
    updatedAt: at(days),
  });
  const watched = { "movie:tt00010": { finishedAt: at(1) } };
  const items = {
    [JSON.stringify(["movie", "tt00020", 0, 0])]: item(1, 2),
    [JSON.stringify(["episode", "tt00030", 1, 4])]: item(1, 3),
    [JSON.stringify(["episode", "tt00030", 1, 2])]: item(1, 5),
    [JSON.stringify(["movie", "tt00010", 0, 0])]: item(0, 0),
    [JSON.stringify(["episode", "local-show", 1, 1])]: item(1, 0),
  };

  assert.deepEqual(becauseSources(watched, {}, now, items), [
    { type: "movie", id: "tt00020", at: at(2) },
    { type: "series", id: "tt00030", at: at(3) },
  ]);
});
