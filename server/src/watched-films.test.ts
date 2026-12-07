import assert from "node:assert/strict";
import { test } from "node:test";
import { watchedFilmIds } from "./watched-films.js";

test("watched catalogue films come from known media-server rows only", () => {
  const row = (provider: string, id: string) => ({
    provider,
    title: { type: "movie", id },
    watched: true,
  });
  const watched = watchedFilmIds({
    watchedTitles: { "movie:tt2": {} },
    remoteMedia: {
      known: row("jellyfin", "tt3"),
      unknown: row("future", "tt4"),
    },
  });
  assert.deepEqual([...watched].sort(), ["tt2", "tt3"]);
});
