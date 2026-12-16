import assert from "node:assert/strict";
import test from "node:test";
import { addonRelated, relatedShapeOf, type AddonRelatedEntry } from "./addon-related.js";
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

test("addon related ignores unsupported versions and untouched legacy extensions", () => {
  const related = [{ type: "movie", id: "mpa:test:2", name: "Valid" }];
  const current = { type: "movie", id: "mpa:test:1" };
  assert.equal(addonRelated(withExtension({ v: 2, related }), current), undefined);
  assert.equal(addonRelated(withExtension({ v: "1", related }), current), undefined);
  assert.equal(addonRelated({
    id: "mpa:test:1",
    type: "movie",
    name: "Source",
    stremioOffline: { v: 1, related },
  }, current), undefined);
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
