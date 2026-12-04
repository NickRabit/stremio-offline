import assert from "node:assert/strict";
import test from "node:test";
import type { FetchLike } from "./debrid.js";
import { clearFilmSeriesCache, filmSeries } from "./film-series.js";
import { FilmSeriesNames } from "./film-series-names.js";

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

const until = async (condition: () => boolean): Promise<void> => {
  for (let attempt = 0; attempt < 1_000; attempt += 1) {
    if (condition()) return;
    await flush();
  }
  throw new Error("condition did not become true");
};

test("want deduplicates names and runs at most two lookups at once", async () => {
  let active = 0;
  let maximum = 0;
  const calls: Array<[number, string]> = [];
  const releases: Array<() => void> = [];
  const names = new FilmSeriesNames({
    lookup: async (seriesId, language) => {
      calls.push([seriesId, language]);
      active += 1;
      maximum = Math.max(maximum, active);
      await new Promise<void>((resolve) => releases.push(resolve));
      active -= 1;
      return `Series ${seriesId}`;
    },
    now: () => 0,
  });

  names.want([1, 1, 2, 3], "en");
  names.want([2, 3], "en");
  await until(() => calls.length === 2);
  assert.deepEqual(calls, [[1, "en"], [2, "en"]]);
  assert.equal(maximum, 2);

  releases.shift()!();
  await until(() => calls.length === 3);
  assert.deepEqual(calls, [[1, "en"], [2, "en"], [3, "en"]]);
  assert.equal(maximum, 2);
  while (releases.length) releases.shift()!();
  await until(() => names.get(3, "en") !== undefined);
  assert.equal(names.get(1, "en"), "Series 1");
});

test("a failed name is remembered for ten minutes", async () => {
  let now = 0;
  let calls = 0;
  const names = new FilmSeriesNames({
    lookup: async () => {
      calls += 1;
      return undefined;
    },
    now: () => now,
  });

  assert.equal(names.want([5], "en"), true, "a name being asked is on its way");
  await until(() => calls === 1);
  await flush();
  assert.equal(names.want([5], "en"), false, "a name that just failed is not coming");
  await flush();
  assert.equal(calls, 1);

  now = 10 * 60_000;
  names.want([5], "en");
  await until(() => calls === 2);
});

test("the name cache keeps the newest two thousand entries", async () => {
  const names = new FilmSeriesNames({
    lookup: async (seriesId) => `Series ${seriesId}`,
    now: () => 0,
  });

  names.want(Array.from({ length: 2_001 }, (_, index) => index + 1), "en");
  await until(() => names.get(2_001, "en") !== undefined);
  assert.equal(names.get(1, "en"), undefined);
  assert.equal(names.get(2, "en"), "Series 2");
  assert.equal(names.get(2_000, "en"), "Series 2000");
});

test("a name expires after seven days", async () => {
  let now = 0;
  const names = new FilmSeriesNames({
    lookup: async () => "Series",
    now: () => now,
  });

  names.want([9], "en");
  await until(() => names.get(9, "en") === "Series");
  now = 7 * 24 * 60 * 60_000 - 1;
  assert.equal(names.get(9, "en"), "Series");
  now += 1;
  assert.equal(names.get(9, "en"), undefined);
});

test("get reads a collection name already held by the detail cache", async () => {
  clearFilmSeriesCache();
  const fetchImpl: FetchLike = async (url) => {
    const path = new URL(url).pathname;
    return new Response(JSON.stringify(path === "/3/movie/105"
      ? { belongs_to_collection: { id: 314 } }
      : { id: 314, name: "Back to the Future Collection", parts: [] }), {
      headers: { "content-type": "application/json" },
    });
  };
  await filmSeries(105, "en", { tmdb: { apiKey: "test-key", language: "en" }, fetchImpl });
  const names = new FilmSeriesNames({
    lookup: async () => {
      throw new Error("the detail cache should answer");
    },
    now: () => Date.now(),
  });

  assert.equal(names.get(314, "en"), "Back to the Future Collection");
});
