import assert from "node:assert/strict";
import { test } from "node:test";
import { deviceNext } from "./device-next.js";

const NOW = Date.parse("2026-12-28T12:00:00Z");
const video = (season: number, episode: number, released = "2026-01-01T00:00:00Z") =>
  ({ id: `tt1:${season}:${episode}`, season, episode, name: `Episode ${episode}`, released });
const show = [video(0, 1), video(1, 1), video(1, 2), video(1, 3), video(2, 1), video(2, 2), video(2, 3, "2027-01-05T00:00:00Z")];
const codes = (rows: ReadonlyArray<{ season: number; episode: number }> | undefined) => rows?.map((row) => `${row.season}x${row.episode}`);

test("a show nobody started is kept from its first episode, without the specials", () => {
  const kept = deviceNext(show, undefined, { episodes: [] }, 3, NOW);
  assert.deepEqual(codes(kept?.next), ["1x1", "1x2", "1x3"]);
  assert.deepEqual(kept?.watched, []);
  assert.deepEqual(kept?.next[0], { season: 1, episode: 1, videoId: "tt1:1:1", title: "Episode 1" });
});

test("the episodes after the watched place are kept, over the end of a season", () => {
  const kept = deviceNext(show, { season: 1, episode: 2 }, { floor: { season: 1, episode: 2 }, episodes: [] }, 3, NOW);
  assert.deepEqual(codes(kept?.next), ["1x3", "2x1", "2x2"]);
  assert.deepEqual(codes(kept?.watched), ["1x1", "1x2"]);
});

test("an episode that has not come out yet is not asked for", () => {
  assert.deepEqual(codes(deviceNext(show, { season: 2, episode: 1 }, { episodes: [] }, 3, NOW)?.next), ["2x2"]);
  assert.deepEqual(codes(deviceNext(show, { season: 2, episode: 2 }, { episodes: [] }, 3, NOW)?.next), []);
});

test("an episode marked by hand counts over the place", () => {
  const marks = { floor: { season: 1, episode: 2 }, episodes: [{ season: 2, episode: 1, watched: true }, { season: 1, episode: 1, watched: false }] };
  const kept = deviceNext(show, { season: 1, episode: 2 }, marks, 3, NOW);
  assert.deepEqual(codes(kept?.next), ["1x3", "2x2"]);
  assert.deepEqual(codes(kept?.watched), ["1x2", "2x1"]);
});

test("opening or finishing a later episode moves the place but makes nothing before it watched", () => {
  const opened = deviceNext(show, { season: 2, episode: 1 }, { floor: { season: 1, episode: 1 }, episodes: [] }, 3, NOW);
  assert.deepEqual(codes(opened?.next), ["2x2"]);
  assert.deepEqual(codes(opened?.watched), ["1x1"]);
  const finished = deviceNext(show, { season: 1, episode: 3 }, { episodes: [{ season: 1, episode: 3, watched: true }] }, 3, NOW);
  assert.deepEqual(codes(finished?.next), ["2x1", "2x2"]);
  assert.deepEqual(codes(finished?.watched), ["1x3"]);
});

test("a listing without episodes decides nothing", () => {
  assert.equal(deviceNext([], { season: 1, episode: 2 }, { episodes: [] }, 3, NOW), undefined);
  assert.equal(deviceNext([video(0, 1)], undefined, { episodes: [] }, 3, NOW), undefined);
});

test("a show marked as unwatched starts again although it was seen before", () => {
  const state = { floor: { season: 1, episode: 2 }, episodes: [{ season: 1, episode: 1, watched: false }, { season: 1, episode: 2, watched: false }] };
  assert.deepEqual(codes(deviceNext(show, undefined, state, 3, NOW)?.next), ["1x1", "1x2", "1x3"]);
  assert.deepEqual(codes(deviceNext(show, undefined, { floor: { season: 1, episode: 2 }, episodes: [] }, 3, NOW)?.next), ["1x3", "2x1", "2x2"]);
});
