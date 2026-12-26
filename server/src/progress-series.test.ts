import assert from "node:assert/strict";
import { test } from "node:test";
import { groupSeriesProgress, markersToAsk, seriesOf, watchedUpTo, furthestWatched } from "./progress-series.js";

test("seriesOf reads the series out of a Stremio episode key", () => {
  assert.deepEqual(seriesOf("series:tt0944947:1:5", { title: "Game of Thrones · S01E05" }), {
    id: "tt0944947", name: "Game of Thrones", season: 1, episode: 5,
  });
});

test("seriesOf keeps a namespaced series id whole", () => {
  assert.deepEqual(seriesOf("series:kitsu:12345:2:7", { title: "Show · S02E07" }), {
    id: "kitsu:12345", name: "Show", season: 2, episode: 7,
  });
});

test("seriesOf prefers the stored series over the key", () => {
  const stored = { id: "tt0944947", name: "Game of Thrones", season: 1, episode: 5 };
  assert.deepEqual(seriesOf("series:tt0944947:9:9", { title: "Game of Thrones · S09E09", series: stored }), stored);
  assert.deepEqual(seriesOf("movie:tt0111161", { title: "Anything", series: stored }), stored);
});

test("seriesOf answers nothing for a movie or a local file", () => {
  assert.equal(seriesOf("movie:tt0111161", { title: "The Shawshank Redemption" }), undefined);
  assert.equal(seriesOf("file:lib_0a1b2c3d/Show/S01E05.mkv", { title: "Show · S01E05" }), undefined);
});

test("seriesOf cuts the name at the episode separator", () => {
  assert.equal(seriesOf("series:tt0944947:1:5", { title: "Game of Thrones · S01E05" })?.name, "Game of Thrones");
  assert.equal(seriesOf("series:tt0944947:1:5", { title: "Game of Thrones" })?.name, "Game of Thrones");
  assert.equal(seriesOf("series:tt0944947:1:5", { title: "A · B · C · S01E05" })?.name, "A");
});

test("groupSeriesProgress keeps the newest episode of each series", () => {
  const rows = groupSeriesProgress([
    { key: "series:tt0944947:1:5", title: "Game of Thrones · S01E05", updatedAt: "2026-01-01T10:00:00.000Z" },
    { key: "series:tt0944947:1:6", title: "Game of Thrones · S01E06", updatedAt: "2026-01-02T10:00:00.000Z" },
    { key: "series:tt0903747:2:3", title: "Breaking Bad · S02E03", updatedAt: "2026-01-01T12:00:00.000Z" },
  ]);
  assert.deepEqual(rows.map((row) => row.key), ["series:tt0944947:1:6", "series:tt0903747:2:3"]);
  assert.deepEqual(rows[0]?.series, { id: "tt0944947", name: "Game of Thrones", season: 1, episode: 6 });
});

test("groupSeriesProgress groups by the stored series and never trusts the input order", () => {
  const stored = { id: "tt0944947", name: "Game of Thrones", season: 1, episode: 6 };
  const rows = groupSeriesProgress([
    { key: "series:tt1111111:1:1", title: "Old Show · S01E01", updatedAt: "2026-01-01T10:00:00.000Z" },
    { key: "series:tt0944947:1:6", title: "Game of Thrones · S01E06", updatedAt: "2026-01-03T10:00:00.000Z", series: stored },
    { key: "series:tt0944947:1:5", title: "Game of Thrones · S01E05", updatedAt: "2026-01-02T10:00:00.000Z", series: { ...stored, episode: 5 } },
  ]);
  assert.deepEqual(rows.map((row) => row.key), ["series:tt0944947:1:6", "series:tt1111111:1:1"]);
});

test("groupSeriesProgress leaves movies and local files alone", () => {
  const movie = { key: "movie:tt0111161", title: "The Shawshank Redemption", updatedAt: "2026-01-02T10:00:00.000Z" };
  const file = { key: "file:lib_0a1b2c3d/Show/S01E05.mkv", title: "Show · S01E05", updatedAt: "2026-01-01T10:00:00.000Z" };
  const rows = groupSeriesProgress([
    { key: "series:tt0944947:1:5", title: "Game of Thrones · S01E05", updatedAt: "2026-01-01T12:00:00.000Z" },
    file,
    movie,
  ]);
  assert.deepEqual(rows.map((row) => row.key), [movie.key, "series:tt0944947:1:5", file.key]);
  assert.deepEqual(rows[0], movie);
  assert.deepEqual(rows[2], file);
});

test("watchedUpTo counts everything before the episode being watched", () => {
  const row = (updatedAt: string, series?: { id: string; name: string; season: number; episode: number }) => ({ title: "Show", updatedAt, ...(series ? { series } : {}) });
  const progress = {
    "series:tt1:3:5": row("2026-12-02T00:00:00.000Z"),
    "series:tt1:1:2": row("2026-12-01T00:00:00.000Z"),
    "series:tt1:0:1": row("2026-12-03T00:00:00.000Z"),
    "series:tt2:4:1": row("2026-12-04T00:00:00.000Z"),
    "movie:tt3": row("2026-12-05T00:00:00.000Z"),
  };
  assert.deepEqual(watchedUpTo({ progress }, "tt1"), { season: 3, episode: 4 }, "the newest regular episode decides");
  assert.deepEqual(watchedUpTo({ progress }, "tt2"), { season: 4, episode: 0 }, "a season's first episode leaves the season before");
  assert.equal(watchedUpTo({ progress }, "tt4"), undefined);
  const marker = { season: 3, episode: 6, updatedAt: "2026-12-06T00:00:00.000Z" };
  assert.deepEqual(watchedUpTo({ progress, watchedSeries: { tt1: marker } }, "tt1"), marker, "a finished episode is told by its marker");
  assert.deepEqual(watchedUpTo({ progress, watchedSeries: { tt1: { ...marker, season: 2 } } }, "tt1"), { season: 3, episode: 4, updatedAt: progress["series:tt1:3:5"].updatedAt }, "unless a tracker left it behind");
});

test("shows that ran out are asked again in turn, and never crowd out the running ones", () => {
  const marker = (index: number, ended: boolean): [string, { updatedAt: string; ended?: true }] =>
    [`tt${index}`, { updatedAt: new Date(index * 1000).toISOString(), ...(ended ? { ended: true as const } : {}) }];
  const running = Array.from({ length: 25 }, (_, index) => marker(index, false));
  const ended = Array.from({ length: 10 }, (_, index) => marker(100 + index, true));
  const seen = new Set<string>();
  for (let hour = 0; hour < 10; hour += 1) {
    const asked = markersToAsk([...running, ...ended], 20, hour * 3_600_000);
    assert.equal(new Set(asked.map(([id]) => id)).size, 20);
    assert.equal(asked.filter(([, value]) => !value.ended).length, 16);
    for (const [id, value] of asked) if (value.ended) seen.add(id);
  }
  assert.equal(seen.size, 10);
  assert.equal(markersToAsk(ended, 20, 0).length, 10);
});

test("furthestWatched takes the furthest of a title's ids", () => {
  const marks: Record<string, { season: number; episode: number }> = { tt1: { season: 1, episode: 9 }, "tmdb:1": { season: 2, episode: 1 } };
  assert.deepEqual(furthestWatched(["tt1", "tmdb:1", "none"], (id) => marks[id]), { season: 2, episode: 1 });
  assert.equal(furthestWatched(["none"], (id) => marks[id]), undefined);

  // Watched again under the other id: the time watched episodes are deleted after starts anew.
  const old = "2026-01-01T00:00:00.000Z"; const again = "2026-02-01T00:00:00.000Z";
  const times = (season: number) => furthestWatched(["tt1", "tmdb:1"], (id) => id === "tt1" ? { season: 5, episode: 1, updatedAt: old } : { season, episode: 1, updatedAt: again });
  assert.deepEqual(times(5), { season: 5, episode: 1, updatedAt: again });
  assert.deepEqual(times(1), { season: 5, episode: 1, updatedAt: again });
});
