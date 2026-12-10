import assert from "node:assert/strict";
import { test } from "node:test";
import { watchedItemKey } from "./watch-history.js";
import { watchedFilmIds } from "./watched-films.js";

test("watched catalogue films merge legacy, media-server and explicit rows", () => {
  const row = (provider: string, id: string) => ({
    provider,
    title: { type: "movie", id },
    watched: true,
  });
  const watchedItem = (played: 0 | 1) => ({
    played,
    plays: 1,
    origin: "manual" as const,
    updatedAt: "2026-01-01T00:00:00.000Z",
  });
  const watched = watchedFilmIds({
    watchedTitles: { "movie:tt2": {} },
    remoteMedia: {
      known: row("jellyfin", "tt3"),
      unknown: row("future", "tt4"),
    },
    watched: {
      [watchedItemKey("movie", "tt4", 0, 0)]: watchedItem(1),
      [watchedItemKey("movie", "tt2", 0, 0)]: watchedItem(0),
      [watchedItemKey("movie", "tmdb:5", 0, 0)]: watchedItem(0),
    },
  });
  assert.deepEqual([...watched].sort(), ["tt3", "tt4"]);
});

test("a film marked unwatched under one id is not kept by a media-server flag under its alias", () => {
  const watched = watchedFilmIds({
    watchedTitles: {},
    remoteMedia: { copy: { provider: "jellyfin", title: { type: "movie", id: "tmdb:5" }, watched: true } },
    watched: {
      [watchedItemKey("movie", "tt5", 0, 0)]: { played: 0, plays: 1, origin: "manual", updatedAt: "2026-01-01T00:00:00.000Z" },
    },
  }, (id) => id === "tt5" ? ["tmdb:5"] : []);
  assert.deepEqual([...watched], []);
});
