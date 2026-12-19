import assert from "node:assert/strict";
import { test } from "node:test";
import { emptyUserData, type UserData } from "./users.js";
import {
  contiguousWatchedEnd,
  filmWatchState,
  isEpisodeWatched,
  isFilmWatched,
  markItem,
  recordFinishedPlay,
  remoteWatchedTitles,
  seriesWatchState,
  watchedItemKey,
  watchedItemsOf,
  type WatchedItem,
} from "./watch-history.js";

const FIRST = new Date("2026-01-01T12:00:00.000Z");
const hourLater = () => new Date(FIRST.getTime() + 60 * 60 * 1000);
const fourHoursLater = () => new Date(FIRST.getTime() + 4 * 60 * 60 * 1000);

test("recordFinishedPlay counts one play per playback gap and replaces an unwatched row", () => {
  const data = emptyUserData();
  const film = { kind: "movie" as const, titleId: "tt1", season: 0, episode: 0 };
  assert.equal(recordFinishedPlay(data, film, FIRST), true);
  assert.deepEqual(data.watched?.[watchedItemKey("movie", "tt1", 0, 0)], {
    played: 1,
    plays: 1,
    lastPlayed: FIRST.toISOString(),
    origin: "play",
    updatedAt: FIRST.toISOString(),
  });
  const first = structuredClone(data);
  assert.equal(recordFinishedPlay(data, film, hourLater()), false);
  assert.deepEqual(data, first);
  assert.equal(recordFinishedPlay(data, film, fourHoursLater()), true);
  assert.equal(watchedItemsOf(data)[watchedItemKey("movie", "tt1", 0, 0)]?.plays, 2);

  const episode = { kind: "episode" as const, titleId: "tt2", season: 1, episode: 2 };
  data.watched = {
    ...data.watched,
    [watchedItemKey("episode", "tt2", 1, 2)]: {
      played: 0,
      plays: 4,
      origin: "manual",
      updatedAt: FIRST.toISOString(),
    },
  };
  assert.equal(recordFinishedPlay(data, episode, fourHoursLater()), true);
  assert.equal(watchedItemsOf(data)[watchedItemKey("episode", "tt2", 1, 2)]?.played, 1);
  assert.equal(watchedItemsOf(data)[watchedItemKey("episode", "tt2", 1, 2)]?.plays, 5);
});

test("contiguousWatchedEnd starts after the marker or at the first regular episode", () => {
  const data = emptyUserData();
  const list = [
    { season: 1, episode: 1 },
    { season: 1, episode: 2 },
    { season: 1, episode: 3 },
    { season: 2, episode: 1 },
  ];
  for (const entry of list.slice(0, 3)) {
    data.watched = {
      ...data.watched,
      [watchedItemKey("episode", "tt1", entry.season, entry.episode)]: {
        played: 1,
        plays: 1,
        origin: "manual",
        updatedAt: FIRST.toISOString(),
      },
    };
  }

  assert.deepEqual(contiguousWatchedEnd(data, ["tt1"], list, undefined), { season: 1, episode: 3 });
  assert.deepEqual(contiguousWatchedEnd(data, ["tt1"], list, { season: 1, episode: 1 }), { season: 1, episode: 3 });
  assert.equal(contiguousWatchedEnd(data, ["tt1"], list, { season: 1, episode: 3 }), undefined);
});

test("contiguousWatchedEnd stops at a gap and at an explicit unwatched row", () => {
  const data = emptyUserData();
  const list = [
    { season: 1, episode: 1 },
    { season: 1, episode: 2 },
    { season: 1, episode: 3 },
    { season: 1, episode: 4 },
    { season: 1, episode: 5 },
  ];
  const row = (episode: number, played: 0 | 1): WatchedItem => ({
    played,
    plays: 1,
    ...(played ? { lastPlayed: FIRST.toISOString() } : {}),
    origin: "manual",
    updatedAt: FIRST.toISOString(),
  });
  data.watched = {
    [watchedItemKey("episode", "tt1", 1, 1)]: row(1, 1),
    [watchedItemKey("episode", "tt1", 1, 2)]: row(2, 1),
    [watchedItemKey("episode", "tt1", 1, 4)]: row(4, 1),
  };

  assert.deepEqual(contiguousWatchedEnd(data, ["tt1"], list, undefined), { season: 1, episode: 2 });
  assert.equal(contiguousWatchedEnd(data, ["tt1"], list, { season: 1, episode: 2 }), undefined);

  data.watched = {
    ...data.watched,
    [watchedItemKey("episode", "tt1", 1, 3)]: row(3, 1),
    [watchedItemKey("episode", "tt1", 1, 4)]: row(4, 0),
  };
  assert.deepEqual(contiguousWatchedEnd(data, ["tt1"], list, { season: 1, episode: 2 }), { season: 1, episode: 3 });
});

test("contiguousWatchedEnd ignores specials", () => {
  const data = emptyUserData();
  const list = [
    { season: 0, episode: 1 },
    { season: 1, episode: 1 },
    { season: 0, episode: 2 },
    { season: 1, episode: 2 },
  ];
  for (const entry of list) {
    data.watched = {
      ...data.watched,
      [watchedItemKey("episode", "tt1", entry.season, entry.episode)]: {
        played: 1,
        plays: 1,
        origin: "manual",
        updatedAt: FIRST.toISOString(),
      },
    };
  }

  assert.deepEqual(contiguousWatchedEnd(data, ["tt1"], list, undefined), { season: 1, episode: 2 });
  assert.deepEqual(contiguousWatchedEnd(data, ["tt1"], list, { season: 0, episode: 1 }), { season: 1, episode: 2 });
});

test("filmWatchState prefers an explicit row, then a remote flag", () => {
  const data = emptyUserData();
  const row: WatchedItem = {
    played: 1,
    plays: 3,
    lastPlayed: "2026-01-01T00:00:00.000Z",
    origin: "play",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  data.watched = {
    [watchedItemKey("movie", "tt1", 0, 0)]: row,
    [watchedItemKey("movie", "tmdb:2", 0, 0)]: {
      played: 0,
      plays: 1,
      origin: "manual",
      updatedAt: row.updatedAt,
    },
  };
  data.remoteMedia = {
    remote: {
      provider: "jellyfin",
      watched: true,
      title: { type: "movie", id: "tt2" },
    },
  };

  assert.deepEqual(filmWatchState(data, ["tt1", "tmdb:1"]), {
    watched: true,
    plays: 3,
    lastPlayed: "2026-01-01T00:00:00.000Z",
    source: "row",
  });
  assert.deepEqual(filmWatchState(data, ["tt2", "tmdb:2"]), { watched: false, plays: 1, source: "row" });
  assert.deepEqual(filmWatchState(data, ["tt2"]), { watched: true, plays: 0, source: "remote" });
});

test("seriesWatchState merges rows and remote episodes, sorts specials last and keeps floors separate", () => {
  const data = emptyUserData();
  data.watched = {
    [watchedItemKey("episode", "tt1", 2, 1)]: {
      played: 0,
      plays: 2,
      origin: "manual",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    [watchedItemKey("episode", "tmdb:1", 1, 1)]: {
      played: 1,
      plays: 1,
      lastPlayed: "2026-01-02T00:00:00.000Z",
      origin: "play",
      updatedAt: "2026-01-02T00:00:00.000Z",
    },
    [watchedItemKey("episode", "tt1", 0, 1)]: {
      played: 1,
      plays: 1,
      origin: "manual",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  };
  data.remoteMedia = {
    remote: {
      provider: "plex",
      watched: true,
      title: { type: "series", id: "tt1" },
      series: { season: 1, episode: 2 },
    },
  };
  data.watchedFloors = {
    "tmdb:1": { season: 2, episode: 5, at: "2026-01-01T00:00:00.000Z" },
    tt1: { season: 3, episode: 1, at: "2026-01-02T00:00:00.000Z" },
  };

  assert.deepEqual(seriesWatchState(data, ["tt1", "tmdb:1"]), {
    floor: { season: 3, episode: 1 },
    episodes: [
      {
        season: 1,
        episode: 1,
        watched: true,
        plays: 1,
        lastPlayed: "2026-01-02T00:00:00.000Z",
        source: "row",
      },
      { season: 1, episode: 2, watched: true, plays: 0, source: "remote" },
      { season: 2, episode: 1, watched: false, plays: 2, source: "row" },
      { season: 0, episode: 1, watched: true, plays: 1, source: "row" },
    ],
  });
  assert.equal(seriesWatchState(data, ["tmdb:1", "tt1"]).floor?.season, 2);
});

test("markItem writes both directions, cleans aliases and avoids needless writes", () => {
  const data = emptyUserData();
  const ids = ["tt1", "tmdb:1"];
  data.watched = {
    [watchedItemKey("episode", "tmdb:1", 1, 2)]: {
      played: 0,
      plays: 4,
      origin: "manual",
      updatedAt: "2025-01-01T00:00:00.000Z",
    },
  };

  assert.equal(markItem(data, "episode", ids, 1, 2, true, FIRST), true);
  assert.deepEqual(watchedItemsOf(data)[watchedItemKey("episode", "tt1", 1, 2)], {
    played: 1,
    plays: 4,
    lastPlayed: FIRST.toISOString(),
    origin: "manual",
    updatedAt: FIRST.toISOString(),
  });
  assert.equal(watchedItemsOf(data)[watchedItemKey("episode", "tmdb:1", 1, 2)], undefined);

  const watched = structuredClone(data);
  assert.equal(markItem(data, "episode", ids, 1, 2, true, hourLater()), false);
  assert.deepEqual(data, watched);

  assert.equal(markItem(data, "episode", ids, 1, 2, false, hourLater()), true);
  assert.deepEqual(watchedItemsOf(data)[watchedItemKey("episode", "tt1", 1, 2)], {
    played: 0,
    plays: 4,
    origin: "manual",
    updatedAt: hourLater().toISOString(),
  });
  // Marking it unwatched again rewrites nothing.
  const unwatched = structuredClone(data);
  assert.equal(markItem(data, "episode", ids, 1, 2, false, new Date(hourLater().getTime() + 60_000)), false);
  assert.deepEqual(data, unwatched);

  const untouched = emptyUserData();
  assert.equal(markItem(untouched, "movie", ["tt2"], 0, 0, false, FIRST), false);
  assert.deepEqual(untouched.watched, undefined);
});

test("the episode reading rule prefers rows and remote flags to either kind of floor", () => {
  const data = emptyUserData();
  data.watchedFloors = {
    tt1: { season: 2, episode: 3, at: "2025-01-01T00:00:00.000Z" },
    "tmdb:1": { season: 2, episode: 5, at: "2025-01-01T00:00:00.000Z" },
  };
  data.watched = {
    [watchedItemKey("episode", "tt1", 2, 2)]: {
      played: 0,
      plays: 1,
      origin: "manual",
      updatedAt: "2025-01-01T00:00:00.000Z",
    },
    [watchedItemKey("episode", "tt1", 1, 1)]: {
      played: 1,
      plays: 1,
      origin: "manual",
      updatedAt: "2025-01-01T00:00:00.000Z",
    },
  };
  data.remoteMedia = {
    remote: {
      provider: "plex",
      watched: true,
      title: { type: "series", id: "tt1" },
      series: { season: 1, episode: 2 },
    },
  };

  assert.equal(isEpisodeWatched(data, ["tt1", "tmdb:1"], 2, 2), false, "an explicit row beats the floor");
  assert.equal(isEpisodeWatched(data, ["tt1", "tmdb:1"], 1, 2), true, "a remote flag beats the floor");
  assert.equal(isEpisodeWatched(data, ["tt1", "tmdb:1"], 2, 1), true, "a regular floor covers it");
  assert.equal(isEpisodeWatched(data, ["tt1", "tmdb:1"], 0, 1), false, "a regular floor does not cover a special");

  data.watchedFloors = { tt1: { season: 0, episode: 2, at: "2025-01-01T00:00:00.000Z" } };
  assert.equal(isEpisodeWatched(data, ["tt1"], 0, 1), true, "a season-0 floor covers a special");
  assert.equal(isFilmWatched(data, ["tt1"]), false);
});

test("the remote watched index answers films the way the per-film scan does", () => {
  const data = {
    remoteMedia: {
      a: { provider: "jellyfin", watched: true, title: { type: "movie", id: "tt1" } },
      b: { provider: "plex", watched: false, title: { type: "movie", id: "tt2" } },
      c: { provider: "other", watched: true, title: { type: "movie", id: "tt3" } },
      d: { watched: true, title: { type: "series", id: "tt4" } },
    },
  } as unknown as UserData;
  const index = remoteWatchedTitles(data);
  for (const id of ["tt1", "tt2", "tt3", "tt4"]) {
    assert.deepEqual(filmWatchState(data, [id], index), filmWatchState(data, [id]), id);
  }
  assert.equal(filmWatchState(data, ["tt1"], index).source, "remote");
});
