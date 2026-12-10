import assert from "node:assert/strict";
import { test } from "node:test";
import { emptyUserData } from "./users.js";
import {
  filmWatchState,
  recordFinishedPlay,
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
