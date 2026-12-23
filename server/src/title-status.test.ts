import assert from "node:assert/strict";
import { test } from "node:test";
import {
  droppedIndex, effectiveTitleStatus, isTitleStatus, storedStatusOf, titleStatusKey,
  type StoredTitleStatus,
} from "./title-status.js";

const stored = (status: StoredTitleStatus["status"], updatedAt: string): StoredTitleStatus =>
  ({ status, updatedAt, ids: ["tt1"] });

test("title status guards and keys", () => {
  assert.equal(isTitleStatus("watching"), true);
  assert.equal(isTitleStatus("planned"), true);
  assert.equal(isTitleStatus("finished"), true);
  assert.equal(isTitleStatus("dropped"), true);
  assert.equal(isTitleStatus("later"), false);
  assert.equal(isTitleStatus(null), false);
  assert.equal(titleStatusKey("series", "tmdb:1"), "series:tmdb:1");
});

test("effective title status prefers an explicit status that is not older than activity", () => {
  const explicit = stored("planned", "2026-01-02T00:00:00.000Z");
  assert.deepEqual(effectiveTitleStatus({
    stored: explicit,
    lastActivity: "2026-01-01T00:00:00.000Z",
    filmWatched: true,
    started: true,
    starred: true,
  }), { status: "planned", explicit: true });
  assert.deepEqual(effectiveTitleStatus({
    stored: explicit,
    lastActivity: explicit.updatedAt,
    filmWatched: true,
    started: true,
    starred: true,
  }), { status: "planned", explicit: true });
});

test("effective title status derives from newer activity", () => {
  assert.deepEqual(effectiveTitleStatus({
    stored: stored("dropped", "2026-01-01T00:00:00.000Z"),
    lastActivity: "2026-01-02T00:00:00.000Z",
    filmWatched: false,
    started: true,
    starred: false,
  }), { status: "watching", explicit: false });
});

test("effective title status derives finished, watching, planned and none in that order", () => {
  const base = { filmWatched: false, started: false, starred: false };
  assert.deepEqual(effectiveTitleStatus({ ...base, filmWatched: true, started: true, starred: true }),
    { status: "finished", explicit: false });
  assert.deepEqual(effectiveTitleStatus({ ...base, started: true, starred: true }),
    { status: "watching", explicit: false });
  assert.deepEqual(effectiveTitleStatus({ ...base, starred: true }),
    { status: "planned", explicit: false });
  assert.deepEqual(effectiveTitleStatus(base), { status: null, explicit: false });
});

test("storedStatusOf reads aliases and chooses the newest duplicate", () => {
  const older: StoredTitleStatus = { status: "planned", updatedAt: "2026-01-01T00:00:00.000Z", ids: ["tmdb:1", "tt1"] };
  const newer: StoredTitleStatus = { status: "watching", updatedAt: "2026-01-02T00:00:00.000Z", ids: ["tt1"] };
  assert.equal(storedStatusOf({
    "movie:tmdb:1": older,
    "movie:tt1": newer,
  }, "movie", ["tmdb:1", "tt1"]), newer);
  assert.equal(storedStatusOf({ "movie:tt1": older }, "series", ["tt1"]), undefined);
});

test("droppedIndex covers every alias and retains the newest dropped mark", () => {
  const index = droppedIndex({
    "movie:tmdb:1": {
      status: "dropped", updatedAt: "2026-01-01T00:00:00.000Z", ids: ["tmdb:1", "tt1"],
    },
    "movie:tt1": {
      status: "dropped", updatedAt: "2026-01-02T00:00:00.000Z", ids: ["tt1"],
    },
    "series:tt2": {
      status: "watching", updatedAt: "2026-01-03T00:00:00.000Z", ids: ["tt2"],
    },
  });
  assert.deepEqual([...index], [
    ["movie:tmdb:1", "2026-01-01T00:00:00.000Z"],
    ["movie:tt1", "2026-01-02T00:00:00.000Z"],
  ]);
});
