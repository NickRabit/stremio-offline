import assert from "node:assert/strict";
import { test } from "node:test";
import { readCommand, readPlay, readReply, readState } from "./messages.js";

const invalid = { messageKey: "err.invalidRequest", status: 400 };
const play = (over: object) => ({ commandId: "command-1", title: { kind: "title", type: "series", id: "tt1", season: 1, episode: 2 }, ...over });
const state = (over: object = {}) => ({
  playId: "play-0001", phase: "playing", title: "Heat", position: 1, duration: 2, speed: 1, audio: [], subtitles: [], ...over,
});

test("a play names a title and nothing else gets through", () => {
  assert.deepEqual(readPlay(play({ url: "https://media.example/x", position: 12.5, subtitle: null, replace: true, title: { kind: "file", path: "a.mkv", url: "x" } })), {
    commandId: "command-1", title: { kind: "file", path: "a.mkv" }, position: 12.5, subtitle: null, replace: true,
  });
});

test("a malformed play is refused", () => {
  for (const body of [
    null, [], play({ commandId: "short" }), play({ title: { kind: "stream", url: "x" } }),
    play({ title: { kind: "title", type: "series", id: "tt1", season: 1 } }),
    play({ title: { kind: "title", type: "channel", id: "tt1" } }),
    play({ title: { kind: "remote", libraryId: "../x", itemId: "1" } }),
    play({ position: -1 }), play({ position: "12" }), play({ position: Number.NaN }),
    play({ title: { kind: "file", path: "a\0b" } }),
  ]) assert.throws(() => readPlay(body), invalid);
});

test("each remote command carries only its own value", () => {
  const head = { commandId: "command-1", playId: "play-0001" };
  assert.deepEqual(readCommand({ ...head, action: "pause", position: 4 }), { ...head, action: "pause" });
  assert.deepEqual(readCommand({ ...head, action: "subtitle", track: null }), { ...head, action: "subtitle", track: null });
  assert.deepEqual(readCommand({ ...head, action: "source", source: "k1" }), { ...head, action: "source", source: "k1" });
  assert.throws(() => readCommand({ ...head, action: "source" }));
  assert.throws(() => readCommand({ ...head, action: "audio", track: 1 }), invalid);
  assert.throws(() => readCommand({ ...head, action: "seek" }), invalid);
  assert.throws(() => readCommand({ ...head, action: "reboot" }), invalid);
  assert.throws(() => readCommand({ commandId: "command-1", action: "pause" }), invalid);
});

test("a state is bounded, and a poster is an ordinary image address", () => {
  assert.equal(readState(null), null);
  assert.equal(readState(state({ title: "x".repeat(500) }))?.title.length, 300);
  assert.equal(readState(state({ audio: Array.from({ length: 300 }, (_, index) => ({ id: String(index), label: "a" })) }))?.audio.length, 100);
  assert.equal(readState(state({ poster: "/api/image/abc" }))?.poster, "/api/image/abc");
  assert.throws(() => readState(state({ poster: "javascript:alert(1)" })), invalid);
  assert.throws(() => readState(state({ poster: "//host.example/x.png" })), invalid);
  assert.throws(() => readState(state({ phase: "idle" })), invalid);
  assert.deepEqual(readState(state({ moving: true, source: "k1", sources: [{ id: "k1", label: "Film 1080p", url: "x" }, { id: "k2", label: "b", detail: "Films" }] })), {
    ...state(), moving: true, source: "k1", sources: [{ id: "k1", label: "Film 1080p" }, { id: "k2", label: "b", detail: "Films" }],
  });
  assert.throws(() => readReply({ id: "command-1", result: "maybe", state: null }), invalid);
});
