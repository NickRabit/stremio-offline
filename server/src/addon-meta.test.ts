import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { AddonRecord } from "./types.js";

process.env.LOG_STDOUT = "0";
process.env.ALLOW_PRIVATE_ADDONS = "1";

const { addonMetadata, catalog, searchAll } = await import("./addons.js");
const { HomeCatalogCache } = await import("./home-catalogs.js");
const { initLogger } = await import("./logger.js");
const { defaultDownloadSettings } = await import("./naming.js");
const { setFetchTransport } = await import("./security.js");

await initLogger(await mkdtemp(path.join(os.tmpdir(), "stremio-addon-meta-")));

const addon = (host: string): AddonRecord => ({
  key: host,
  manifestUrl: `https://${host}/manifest.json`,
  role: "both",
  enabled: true,
  globalSearch: true,
  addedAt: "2026-01-01T00:00:00.000Z",
  downloadSettings: defaultDownloadSettings(),
  manifest: {
    id: host, name: host, version: "1", resources: ["meta", "catalog"], types: ["movie", "series"],
    catalogs: [{ type: "movie", id: "all", extra: [{ name: "search" }] }],
  },
});

async function answering<T>(body: unknown, run: () => Promise<T>): Promise<T> {
  setFetchTransport(async () => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } }));
  try { return await run(); } finally { setFetchTransport(); }
}

const good = { id: "tt1", type: "movie", name: "Good", poster: "https://img.example/1.jpg", genres: ["Drama"] };

test("one malformed title does not change the others in a catalogue, nor reach a client malformed", async () => {
  const wrong = { a: 1 };
  const metas = [
    good,
    { id: "tt2", type: "movie", name: wrong, poster: wrong, background: 7, logo: [], description: wrong, releaseInfo: wrong },
    { id: "tt3", type: wrong, name: null, genres: [wrong, "Comedy", null], sources: wrong },
    { id: wrong, type: "movie", name: "No id" },
    null, "text", 7, [good],
  ];
  const expected = [
    good,
    { id: "tt2", type: "movie", name: "tt2" },
    { id: "tt3", type: "movie", name: "tt3", genres: ["Comedy"] },
    good, good, good, good, good,
  ];
  assert.deepEqual(await answering({ metas }, () => catalog(addon("a.example"), "movie", "all")), expected);
  const found = await answering({ metas }, () => searchAll([addon("b.example")], "x", undefined));
  assert.deepEqual(found.items.map(({ id, name, poster }) => ({ id, name, poster })), [
    { id: "tt1", name: "Good", poster: good.poster },
    { id: "tt2", name: "tt2", poster: undefined },
    { id: "tt3", name: "tt3", poster: undefined },
  ]);
});

test("a picture address a client could not even parse is left out", async () => {
  const poster = async (value: unknown) =>
    (await answering({ metas: [{ ...good, poster: value }] }, () => catalog(addon("c.example"), "movie", "all")))[0]!.poster;
  for (const value of ["//[", "http://[", " http://[", "http://h:99999/p.jpg", "ftp://h/p.jpg", "javascript:alert(1)", "/api/settings", "", 7]) {
    assert.equal(await poster(value), undefined, String(value));
  }
  assert.equal(await poster("//img.example/p.jpg"), "https://img.example/p.jpg");
  assert.equal(await poster(" HTTPS://img.example/a b.jpg "), "HTTPS://img.example/a b.jpg");
  assert.equal(await poster("data:image/png;base64,AAAA"), "data:image/png;base64,AAAA");
});

test("an unreadable title does not move the pages after it", async () => {
  // Many addons turn `skip` into the number of a page, so an offset one short asks for the same page again.
  const all = Array.from({ length: 300 }, (_, index) => index === 40 ? { type: "movie", name: "No id" }
    : index === 41 ? null : { id: `tt${index}`, type: "movie", name: `Film ${index}` });
  setFetchTransport(async (url) => {
    const page = Math.floor(Number(/skip=(\d+)/.exec(decodeURIComponent(String(url)))?.[1] ?? 0) / 100);
    return new Response(JSON.stringify({ metas: all.slice(page * 100, page * 100 + 100) }), { headers: { "content-type": "application/json" } });
  });
  try {
    const seen = new Set<string>();
    for (let skip = 0, page; (page = await catalog(addon("i.example"), "movie", "all", undefined, skip)).length; skip += page.length) {
      for (const meta of page) seen.add(meta.id);
    }
    assert.equal(seen.size, 298);

    const found = new Set<string>();
    let cursor: string | undefined;
    let pages = 0;
    for (let more = true; more; pages += 1) {
      const result = await searchAll([addon("j.example")], "x", undefined, cursor);
      for (const item of result.items) found.add(item.id);
      ({ cursor, hasMore: more } = result);
    }
    assert.deepEqual([found.size, pages], [298, 4]);
  } finally { setFetchTransport(); }
});

test("the repeat that keeps the place is not drawn on Home", async () => {
  const record = addon("k.example");
  const target = { addon: record, definition: record.manifest.catalogs![0]! };
  const items = await answering({ metas: [good, null, { ...good, id: "tt2" }] }, () => new HomeCatalogCache().load(target));
  assert.deepEqual(items.map((item) => item.id), ["tt1", "tt2"]);
});

test("a run time is minutes a client can show, or nothing", async () => {
  const runtime = async (value: unknown) =>
    (await answering({ meta: { ...good, runtime: value } }, () => addonMetadata(addon("l.example"), "movie", "tt1")))!.runtime;
  assert.deepEqual([await runtime(0), await runtime(-1), await runtime(90.5), await runtime("1h 25min")], [undefined, undefined, "91 min", "1h 25min"]);
});

test("a catalogue answer without a list of titles is an empty catalogue", async () => {
  for (const body of [null, {}, { metas: null }, { metas: { id: "tt1" } }, []]) {
    assert.deepEqual(await answering(body, () => catalog(addon("d.example"), "movie", "all")), [], JSON.stringify(body));
  }
});

test("a catalogue answer in which no title is readable fails instead of ending the catalogue", async () => {
  const metas = [null, { name: "No id" }];
  await assert.rejects(answering({ metas }, () => catalog(addon("g.example"), "movie", "all")), { messageKey: "err.addonNotJson" });
  const outcome = { failed: false };
  const found = await answering({ metas }, () => searchAll([addon("h.example")], "x", undefined, undefined, undefined, false, { outcome }));
  assert.deepEqual([found.items, outcome.failed], [[], true]);
});

test("a detail keeps what is usable of its fields and episodes", async () => {
  const meta = {
    ...good, type: "series", name: 1917, year: 1999, releaseInfo: 2001, runtime: 90, imdbRating: "7.1", genres: "Drama",
    description: { a: 1 }, cast: ["Somebody"], links: [{ name: "x" }],
    videos: [
      { id: "tt1:1:1", title: { a: 1 }, name: "Pilot", season: "1", episode: 1, thumbnail: "http://[", released: "2001-01-01" },
      { id: "tt1:1:2", title: "Second", season: 1.5, episode: 1_700_000_000_000 },
      null,
    ],
  };
  assert.deepEqual(await answering({ meta }, () => addonMetadata(addon("e.example"), "series", "tt1")), {
    ...good, type: "series", name: "1917", year: 1999, releaseInfo: "2001", runtime: "90 min", imdbRating: "7.1", genres: ["Drama"],
    cast: ["Somebody"], links: [{ name: "x" }],
    videos: [
      { id: "tt1:1:1", name: "Pilot", season: 1, episode: 1, released: "2001-01-01" },
      { id: "tt1:1:2", title: "Second" },
    ],
  });
  assert.equal(await answering({ meta: ["tt1"] }, () => addonMetadata(addon("f.example"), "series", "tt1")), null);
});
