import assert from "node:assert/strict";
import test from "node:test";
import { emptyUserData } from "../users.js";
import {
  pendingWatchlistChanges,
  queueTrackerRemoval,
  queueTrackerSend,
  queueWatchlistChange,
} from "./outbox.js";
import type { OutboxEntry } from "./types.js";

const NOW = new Date("2026-01-02T03:04:05.000Z");

const episodeItem = (episode: number) => ({
  kind: "episode" as const,
  titleId: "tt1",
  aliases: ["tmdb:10"],
  season: 1,
  episode,
});

const storedEntry = (over: Partial<OutboxEntry> = {}): OutboxEntry => ({
  provider: "trakt",
  kind: "episode",
  ids: { imdb: "tt1", tmdb: 10 },
  season: 1,
  episode: 1,
  watchedAt: "released",
  queuedAt: "2026-01-01T00:00:00.000Z",
  ...over,
});

test("queueTrackerRemoval queues a removal with the mark time", () => {
  const data = emptyUserData();

  assert.equal(queueTrackerRemoval(data, ["trakt"], episodeItem(1), NOW), 1);
  assert.deepEqual(Object.values(data.trackerOutbox ?? {}) as OutboxEntry[], [{
    provider: "trakt",
    kind: "episode",
    ids: { imdb: "tt1", tmdb: 10 },
    season: 1,
    episode: 1,
    watchedAt: NOW.toISOString(),
    queuedAt: NOW.toISOString(),
    action: "remove",
  }]);
});

test("a removal replaces queued adds and removals for its item and keeps another episode", () => {
  const data = emptyUserData();
  queueTrackerSend(data, ["trakt"], episodeItem(1), "released", NOW);
  queueTrackerSend(data, ["trakt"], episodeItem(2), "released", NOW);

  assert.equal(queueTrackerRemoval(data, ["trakt"], episodeItem(1), new Date("2026-01-02T03:05:00.000Z")), 1);
  const afterFirst = Object.values(data.trackerOutbox ?? {}) as OutboxEntry[];
  assert.equal(afterFirst.filter((entry) => entry.episode === 1).length, 1);
  assert.equal(afterFirst.find((entry) => entry.episode === 1)?.action, "remove");
  assert.equal(afterFirst.find((entry) => entry.episode === 2)?.action, undefined);

  assert.equal(queueTrackerRemoval(data, ["trakt"], episodeItem(1), new Date("2026-01-02T03:06:00.000Z")), 1);
  const afterSecond = Object.values(data.trackerOutbox ?? {}) as OutboxEntry[];
  assert.equal(afterSecond.length, 2);
  assert.equal(afterSecond.filter((entry) => entry.episode === 1).length, 1);
  assert.equal(afterSecond.find((entry) => entry.episode === 1)?.action, "remove");
  assert.equal(afterSecond.find((entry) => entry.episode === 2)?.action, undefined);
});

test("an add drops a queued removal but keeps the same item's queued adds", () => {
  const data = emptyUserData();
  data.trackerOutbox = {
    queued: storedEntry(),
    removal: storedEntry({ action: "remove" }),
    other: storedEntry({ ids: { imdb: "tt2" } }),
  };

  assert.equal(queueTrackerSend(data, ["trakt"], episodeItem(1), "released", NOW), 1);
  const entries = Object.values(data.trackerOutbox ?? {}) as OutboxEntry[];
  const sameItem = entries.filter((entry) => entry.ids.imdb === "tt1");
  assert.equal(sameItem.length, 2);
  assert.ok(sameItem.every((entry) => entry.action === undefined));
  assert.equal(entries.filter((entry) => entry.ids.imdb === "tt2").length, 1);
});

test("queueing without providers or Trakt ids leaves trackerOutbox untouched", () => {
  const data = emptyUserData();
  const untouched = { keep: storedEntry({ ids: { imdb: "tt9" } }) };
  data.trackerOutbox = untouched;
  const unsupported = { kind: "movie" as const, titleId: "kitsu:42", season: 0, episode: 0 };

  assert.equal(queueTrackerSend(data, [], episodeItem(1), "released", NOW), 0);
  assert.strictEqual(data.trackerOutbox, untouched);
  assert.equal(queueTrackerRemoval(data, [], episodeItem(1), NOW), 0);
  assert.strictEqual(data.trackerOutbox, untouched);
  assert.equal(queueTrackerSend(data, ["trakt"], unsupported, "released", NOW), 0);
  assert.strictEqual(data.trackerOutbox, untouched);
  assert.equal(queueTrackerRemoval(data, ["trakt"], unsupported, NOW), 0);
  assert.strictEqual(data.trackerOutbox, untouched);
});

test("watchlist changes replace an earlier change for the same title", () => {
  const data = emptyUserData();
  const item = { type: "series" as const, titleId: "tmdb:20" };

  assert.equal(queueWatchlistChange(data, ["trakt"], item, "watchlist-add", NOW), 1);
  assert.deepEqual(Object.values(data.trackerOutbox ?? {}) as OutboxEntry[], [{
    provider: "trakt",
    kind: "show",
    ids: { tmdb: 20 },
    season: 0,
    episode: 0,
    watchedAt: NOW.toISOString(),
    queuedAt: NOW.toISOString(),
    action: "watchlist-add",
  }]);

  const later = new Date("2026-01-02T03:05:00.000Z");
  assert.equal(queueWatchlistChange(data, ["trakt"], item, "watchlist-add", later), 1);
  assert.equal(queueWatchlistChange(data, ["trakt"], item, "watchlist-remove", later), 1);
  const entries = Object.values(data.trackerOutbox ?? {}) as OutboxEntry[];
  assert.equal(entries.length, 1);
  assert.equal(entries[0]?.action, "watchlist-remove");
});

test("history and watchlist queueing leave each other's entries alone", () => {
  const data = emptyUserData();
  data.trackerOutbox = {
    historyAdd: storedEntry({ kind: "movie", season: 0, episode: 0 }),
    historyRemove: storedEntry({ kind: "movie", season: 0, episode: 0, action: "remove" }),
    watchlistAdd: storedEntry({
      kind: "movie",
      season: 0,
      episode: 0,
      action: "watchlist-add",
    }),
  };
  const movie = { kind: "movie" as const, titleId: "tt1", aliases: ["tmdb:10"], season: 0, episode: 0 };

  queueTrackerSend(data, ["trakt"], movie, "released", NOW);
  let entries = Object.values(data.trackerOutbox ?? {}) as OutboxEntry[];
  assert.equal(entries.filter((entry) => entry.action === "remove").length, 0);
  assert.equal(entries.filter((entry) => entry.action === "watchlist-add").length, 1);
  assert.equal(entries.filter((entry) => entry.action === undefined).length, 2);

  queueTrackerRemoval(data, ["trakt"], movie, NOW);
  entries = Object.values(data.trackerOutbox ?? {}) as OutboxEntry[];
  assert.equal(entries.filter((entry) => entry.action === "watchlist-add").length, 1);
  assert.equal(entries.filter((entry) => entry.action === "remove").length, 1);
  assert.equal(entries.filter((entry) => entry.action === undefined).length, 0);

  queueWatchlistChange(data, ["trakt"], { type: "movie", titleId: "tt1", aliases: ["tmdb:10"] }, "watchlist-remove", NOW);
  entries = Object.values(data.trackerOutbox ?? {}) as OutboxEntry[];
  assert.equal(entries.filter((entry) => entry.action === "watchlist-add").length, 0);
  assert.equal(entries.filter((entry) => entry.action === "watchlist-remove").length, 1);
  assert.equal(entries.filter((entry) => entry.action === "remove").length, 1);
});

test("a watchlist change without a Trakt id adds nothing and does not assign the outbox", () => {
  const data = emptyUserData();
  assert.equal(queueWatchlistChange(data, ["trakt"], { type: "movie", titleId: "local:heat" }, "watchlist-add", NOW), 0);
  assert.equal(Object.hasOwn(data, "trackerOutbox"), false);
});

test("pending watchlist changes use the canonical id and the newest entry", () => {
  const data = emptyUserData();
  data.trackerOutbox = {
    history: storedEntry({ action: undefined }),
    tmdb: storedEntry({
      kind: "show",
      season: 0,
      episode: 0,
      ids: { tmdb: 20 },
      action: "watchlist-add",
    }),
    old: storedEntry({
      kind: "movie",
      season: 0,
      episode: 0,
      ids: { imdb: "tt1" },
      queuedAt: "2026-01-01T00:00:00.000Z",
      action: "watchlist-add",
    }),
    latest: storedEntry({
      kind: "movie",
      season: 0,
      episode: 0,
      ids: { imdb: "tt1" },
      queuedAt: "2026-01-02T00:00:00.000Z",
      action: "watchlist-remove",
    }),
  };

  const pending = pendingWatchlistChanges(data, "trakt");
  assert.equal(pending.get("movie:tt1"), "watchlist-remove");
  assert.equal(pending.get("series:tmdb:20"), "watchlist-add");
  assert.equal(pending.has("episode:tt1"), false);
});
