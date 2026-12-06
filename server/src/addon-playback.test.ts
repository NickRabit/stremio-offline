import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import type express from "express";
import { AddonPlaybacks, type AddonPlaybackInfo } from "./addon-playback.js";

const info: AddonPlaybackInfo = {
  meta: { source: "library", provider: "knihovna", title: "film.mkv", kind: "other" },
  userId: "usr_1",
};

/** Just enough of a response for the registry: it writes, ends, closes and has a status. */
const response = (statusCode = 206) => {
  const res = new EventEmitter() as EventEmitter & { statusCode: number; write: (chunk?: unknown) => boolean; end: (chunk?: unknown) => unknown };
  res.statusCode = statusCode;
  res.write = () => true;
  res.end = () => res;
  return res as unknown as express.Response & EventEmitter;
};

test("a TV viewing starts with its first media bytes, merges Range requests, and is new after a long pause", () => {
  let now = 1_000_000;
  const started: string[] = [];
  const forgotten: string[] = [];
  const playbacks = new AddonPlaybacks({
    onStart: (entry) => started.push(entry.meta.title),
    onForget: (key) => forgotten.push(key),
    now: () => now,
  });

  playbacks.prepare("ticket-secret", info);
  const head = response(200);
  playbacks.attach("ticket-secret", head);
  head.end();
  head.emit("close");
  assert.deepEqual(started, [], "a HEAD sends no body and is no viewing");
  assert.deepEqual(playbacks.active(), []);

  const failed = response(404);
  playbacks.attach("ticket-secret", failed);
  failed.end("Not found.");
  failed.emit("close");
  assert.deepEqual(started, [], "an error answer is no viewing");

  const first = response();
  playbacks.attach("ticket-secret", first);
  first.write(Buffer.from("0123"));
  assert.deepEqual(started, ["film.mkv"]);
  const [row] = playbacks.active();
  assert.ok(row && !row.id.includes("ticket-secret"), "the statistics id is not the ticket");
  assert.equal(row.key, "ticket-secret");

  now += 10 * 60_000;
  playbacks.prepare("ticket-secret", info);
  const second = response();
  playbacks.attach("ticket-secret", second);
  second.end(Buffer.from("4567"));
  assert.deepEqual(started, ["film.mkv"], "a Range request of a running film is the same viewing");

  first.emit("close");
  second.emit("close");
  now += 30_000;
  assert.equal(playbacks.active().length, 1, "a short gap between requests still reads as playing");
  now += 60_000;
  assert.equal(playbacks.active().length, 0);

  now += 31 * 60_000;
  playbacks.prepare("ticket-secret", info);
  const later = response();
  playbacks.attach("ticket-secret", later);
  later.write("x");
  assert.deepEqual(started, ["film.mkv", "film.mkv"], "coming back much later is a new viewing");
  assert.deepEqual(forgotten, ["ticket-secret"]);
});
