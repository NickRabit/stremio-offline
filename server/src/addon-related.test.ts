import assert from "node:assert/strict";
import test from "node:test";
import { addonRelated, addonRelatedMore, addonRows, relatedShapeOf, type AddonRelatedEntry } from "./addon-related.js";
import type { MetaItem } from "./types.js";

const withExtension = (extension: unknown): MetaItem => ({
  id: "mpa:test:1",
  type: "movie",
  name: "Source",
  offlineRelated: { addon: "related", extension },
});

test("addon related validates, trims, excludes the current title and deduplicates in source order", () => {
  const result = addonRelated(withExtension({
    v: 1,
    related: [
      { type: "movie", id: "mpa:example:r1.ab12.1", key: "same", name: "  First  ", year: "2025", posterShape: "landscape" },
      { type: "movie", id: "mpa:other", key: "same", name: "Duplicate key" },
      { type: "movie", id: "mpa:test:1", name: "Current title" },
      { type: "movie", id: "https://x", name: "URL id" },
      { type: "movie", id: "mpa:bad\u0001", name: "Control character" },
      { type: "movie", id: "mpa:year", name: "Bad year", year: "20255" },
      { type: "movie", id: "mpa:poster", name: "Bad poster", poster: "ftp://x" },
      { type: "movie", id: "mpa:shape", name: "Unknown shape", posterShape: "wide" },
      { type: "movie", id: "mpa:video", name: "Video on a movie", videoId: "mpa:episode:1" },
      { type: "movie", id: "mpa:empty", name: "   " },
      { type: "series", id: "mpa:series", videoId: "mpa:episode:1", key: "episode", name: "Series" },
      { type: "movie", id: "mpa:dup", name: "First duplicate identity" },
      { type: "movie", id: "mpa:dup", name: "Second duplicate identity" },
    ],
  }), { type: "movie", id: "mpa:test:1" });

  assert.deepEqual(result, {
    addon: "related",
    entries: [
      {
        type: "movie",
        id: "mpa:example:r1.ab12.1",
        key: "related\u0000same",
        name: "First",
        year: "2025",
        posterShape: "landscape",
      },
      {
        type: "series",
        id: "mpa:series",
        key: "related\u0000episode",
        videoId: "mpa:episode:1",
        name: "Series",
        posterShape: "poster",
      },
      { type: "movie", id: "mpa:dup", name: "First duplicate identity", posterShape: "poster" },
    ],
  });
});

test("addon related keeps at most twenty valid entries", () => {
  const related = Array.from({ length: 25 }, (_, index) => ({
    type: "movie",
    id: `mpa:test:${index + 2}`,
    name: `Title ${index}`,
  }));
  const result = addonRelated(withExtension({ v: 1, related }), { type: "movie", id: "mpa:test:1" });

  assert.equal(result?.entries.length, 20);
  assert.deepEqual(result?.entries.map((entry) => entry.id), related.slice(0, 20).map((entry) => entry.id));
});

test("addon related reads v1 and v2 and ignores unsupported versions and untouched legacy extensions", () => {
  const related = [{ type: "movie", id: "mpa:test:2", name: "Valid" }];
  const current = { type: "movie", id: "mpa:test:1" };
  assert.deepEqual(addonRelated(withExtension({ v: 2, related }), current)?.entries.map((entry) => entry.id), ["mpa:test:2"]);
  assert.equal(addonRelated(withExtension({ v: 3, related }), current), undefined);
  assert.equal(addonRelated(withExtension({ v: "1", related }), current), undefined);
  assert.equal(addonRelated({
    id: "mpa:test:1",
    type: "movie",
    name: "Source",
    stremioOffline: { v: 1, related },
  }, current), undefined);
});

test("addon relatedMore reads v1 and v2 and keeps a pinned target with sorted normalized extras", () => {
  const calls: unknown[] = [];
  for (const v of [1, 2]) {
    const result = addonRelatedMore(withExtension({
      v,
      related: [{ type: "movie", id: "mpa:test:2", name: "Valid" }],
      relatedMore: {
        type: "series",
        catalog: "example-related",
        extra: { studio: "  example-studio  ", cast: "example-cast" },
      },
    }), (...args) => {
      calls.push(args);
      return true;
    });

    assert.deepEqual(result, {
      addon: "related",
      type: "series",
      catalog: "example-related",
      extra: { cast: "example-cast", studio: "example-studio" },
    });
  }
  assert.deepEqual(calls, [
    ["related", "series", "example-related", ["cast", "studio"]],
    ["related", "series", "example-related", ["cast", "studio"]],
  ]);
});

test("addon relatedMore rejects unpinned and invalid targets", () => {
  const target = {
    type: "movie",
    catalog: "example-related",
    extra: { related: "example-title" },
  };
  const run = (
    more: unknown,
    pinned = (_addon: string, _type: string, _catalog: string, _names: string[]) => true,
  ) => addonRelatedMore(withExtension({ v: 1, related: [], relatedMore: more }), pinned);

  assert.equal(run(target, () => false), undefined);
  assert.equal(run({ ...target, type: "collection" }), undefined);
  assert.equal(run({ ...target, catalog: "https://example.test/catalog" }), undefined);
  assert.equal(run({ ...target, extra: { related: "one", cast: "two", genre: "three" } }), undefined);
  assert.equal(run({ ...target, extra: { related: "bad\u0000title" } }), undefined);
  assert.equal(addonRelatedMore(withExtension({ v: 3, related: [], relatedMore: target }), () => true), undefined);
});

test("relatedShapeOf only names a uniform landscape or square row", () => {
  const entry = (posterShape: AddonRelatedEntry["posterShape"]): AddonRelatedEntry => ({
    type: "movie",
    id: `mpa:${posterShape}`,
    name: posterShape,
    posterShape,
  });

  assert.equal(relatedShapeOf([entry("landscape"), entry("landscape")]), "landscape");
  assert.equal(relatedShapeOf([entry("square"), entry("square")]), "square");
  assert.equal(relatedShapeOf([entry("landscape"), entry("square")]), undefined);
  assert.equal(relatedShapeOf([entry("poster"), entry("poster")]), undefined);
  assert.equal(relatedShapeOf([]), undefined);
});

test("addon related drops posters the image proxy would not rewrite and ids with any control character", () => {
  const posters = [
    "https:example.test/poster.jpg",
    "https:/example.test/poster.jpg",
    "http:\\\\example.test\\poster.jpg",
    " https://example.test/poster.jpg",
    "\thttps://example.test/poster.jpg",
    "https://example.test/po ster.jpg",
  ];
  const result = addonRelated(withExtension({ v: 1, related: [
    ...posters.map((poster, index) => ({ type: "movie", id: `mpa:poster:${index}`, name: "Poster", poster })),
    { type: "movie", id: "mpa:a\u0085b", name: "C1 control" },
    { type: "movie", id: "mpa:a\u2028b", name: "Line separator" },
    { type: "movie", id: "mpa:kept", name: "Kept", poster: "https://example.test/poster.jpg" },
  ] }), { type: "movie", id: "mpa:test:1" });
  assert.deepEqual(result?.entries.map((entry) => [entry.id, entry.poster]), [
    ["mpa:kept", "https://example.test/poster.jpg"],
  ]);
});

test("addon rows keep a valid studio row with checked items and a pinned more target", () => {
  const calls: unknown[] = [];
  const result = addonRows(withExtension({
    v: 2,
    rows: [{
      kind: "studio",
      name: "  Example Studio  ",
      items: [
        { type: "movie", id: "mpa:example:one", name: "First", posterShape: "landscape" },
        { type: "movie", id: "mpa:example:one", name: "Duplicate" },
        { type: "movie", id: "mpa:test:1", name: "Current title" },
      ],
      more: {
        type: "movie",
        catalog: "example-studio",
        extra: { studio: "  example-studio  " },
      },
    }],
  }), { type: "movie", id: "mpa:test:1" }, (...args) => {
    calls.push(args);
    return true;
  });

  assert.deepEqual(result, {
    addon: "related",
    rows: [{
      kind: "studio",
      name: "Example Studio",
      items: [{
        type: "movie",
        id: "mpa:example:one",
        name: "First",
        posterShape: "landscape",
      }],
      more: {
        type: "movie",
        catalog: "example-studio",
        extra: { studio: "example-studio" },
      },
    }],
  });
  assert.deepEqual(calls, [["related", "movie", "example-studio", ["studio"]]]);
});

test("addon rows drop unknown kinds and invalid names", () => {
  const item = { type: "movie", id: "mpa:example:one", name: "One" };
  const result = addonRows(withExtension({
    v: 2,
    rows: [
      { kind: "genre", name: "Unknown kind", items: [item] },
      { kind: "studio", name: "Bad\u0000name", items: [item] },
      { kind: "studio", name: "   ", items: [item] },
      { kind: "studio", name: "x".repeat(201), items: [item] },
      { kind: "studio", name: "Example Studio", items: [item] },
    ],
  }), { type: "movie", id: "mpa:test:1" }, () => false);

  assert.deepEqual(result?.rows.map((row) => row.name), ["Example Studio"]);
});

test("addon rows use the related entry checks inside a row", () => {
  const result = addonRows(withExtension({
    v: 2,
    rows: [{
      kind: "cast",
      name: "Example Cast",
      items: [
        { type: "movie", id: "mpa:example:bad-poster", name: "Bad poster", poster: "ftp://example/poster.jpg" },
        { type: "movie", id: "mpa:example:good", name: "Good", poster: "https://example.test/poster.jpg" },
      ],
    }],
  }), { type: "movie", id: "mpa:test:1" }, () => false);

  assert.deepEqual(result?.rows[0]?.items.map((entry) => entry.id), ["mpa:example:good"]);
});

test("addon rows drop an undeclared or unpinned more target but keep the row on its items", () => {
  const item = { type: "movie", id: "mpa:example:one", name: "One" };
  const declared = new Map([
    ["movie:declared", ["studio"]],
    ["movie:ordinary", ["studio"]],
  ]);
  const pinned = new Set(["movie:declared"]);
  const result = addonRows(withExtension({
    v: 2,
    rows: [
      {
        kind: "studio",
        name: "Undeclared",
        items: [item],
        more: { type: "movie", catalog: "declared", extra: { cast: "mpa:example:cast" } },
      },
      {
        kind: "studio",
        name: "Not pinned",
        items: [item],
        more: { type: "movie", catalog: "ordinary", extra: { studio: "example-studio" } },
      },
    ],
  }), { type: "movie", id: "mpa:test:1" },
  (_addon, type, catalog, names) => {
    const key = `${type}:${catalog}`;
    return pinned.has(key) && names.every((name) => declared.get(key)?.includes(name) === true);
  });

  assert.deepEqual(result?.rows.map((row) => [row.name, row.items.length, "more" in row]), [
    ["Undeclared", 1, false],
    ["Not pinned", 1, false],
  ]);
});

test("addon rows drop a row whose only more target is invalid", () => {
  const result = addonRows(withExtension({
    v: 2,
    rows: [{
      kind: "collection",
      name: "Only more",
      more: { type: "movie", catalog: "example-collection", extra: {} },
    }],
  }), { type: "movie", id: "mpa:test:1" }, () => true);

  assert.equal(result, undefined);
});

test("addon rows keep at most three surviving rows in the addon's order", () => {
  const rows = Array.from({ length: 5 }, (_, index) => ({
    kind: "studio",
    name: `Studio ${index}`,
    items: [{ type: "movie", id: `mpa:example:${index}`, name: `Title ${index}` }],
  }));
  const result = addonRows(withExtension({ v: 2, rows }), { type: "movie", id: "mpa:test:1" }, () => false);

  assert.deepEqual(result?.rows.map((row) => row.name), ["Studio 0", "Studio 1", "Studio 2"]);
});

test("addon rows reject more extras with three entries or a bad name", () => {
  let pinnedCalls = 0;
  const item = { type: "movie", id: "mpa:example:one", name: "One" };
  const result = addonRows(withExtension({
    v: 2,
    rows: [
      {
        kind: "studio",
        name: "Three entries",
        items: [item],
        more: { type: "movie", catalog: "example", extra: { studio: "one", cast: "two", genre: "three" } },
      },
      {
        kind: "studio",
        name: "Bad name",
        items: [item],
        more: { type: "movie", catalog: "example", extra: { Studio: "one" } },
      },
    ],
  }), { type: "movie", id: "mpa:test:1" }, () => {
    pinnedCalls += 1;
    return true;
  });

  assert.deepEqual(result?.rows.map((row) => [row.name, "more" in row]), [
    ["Three entries", false],
    ["Bad name", false],
  ]);
  assert.equal(pinnedCalls, 0);
});

test("addon rows do not read rows from a v1 answer", () => {
  const result = addonRows(withExtension({
    v: 1,
    rows: [{ kind: "studio", name: "Example Studio", items: [{ type: "movie", id: "mpa:example:one", name: "One" }] }],
  }), { type: "movie", id: "mpa:test:1" }, () => true);

  assert.equal(result, undefined);
});
