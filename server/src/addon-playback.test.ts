import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import type express from "express";
import { AddonPlaybacks } from "./addon-playback.js";

const info = { meta: { source: "library" as const, provider: "knihovna", title: "film.mkv", kind: "other" as const }, userId: "usr_1" };
const response = () => new EventEmitter() as unknown as express.Response & EventEmitter;

test("a TV viewing counts once, stays running between Range requests, and is new after a long pause", () => {
  let now = 1_000_000;
  const forgotten: string[] = [];
  const playbacks = new AddonPlaybacks((id) => forgotten.push(id), () => now);

  assert.equal(playbacks.begin("addon-a", info), true);
  const first = response();
  playbacks.attach("addon-a", first);
  now += 10 * 60_000;
  assert.equal(playbacks.begin("addon-a", info), false, "a Range request of a running film is the same viewing");
  assert.equal(playbacks.active()[0]!.idleSeconds, 0);

  first.emit("close");
  now += 30_000;
  assert.equal(playbacks.active().length, 1, "a short gap between requests still reads as playing");
  now += 60_000;
  assert.equal(playbacks.active().length, 0);
  assert.equal(playbacks.begin("addon-a", info), false, "resuming within the replay gap is not a new viewing");

  now += 31 * 60_000;
  assert.equal(playbacks.begin("addon-a", info), true, "coming back much later is a new viewing");
  assert.deepEqual(forgotten, ["addon-a"]);
});
