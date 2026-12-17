import assert from "node:assert/strict";
import test from "node:test";
import type { Track } from "./probe.js";
import { preferredSubtitleTrack } from "./subtitle-choice.js";

const track = (index: number, language?: string, forced = false): Track => ({
  index, codec: "subrip", language, ...(forced ? { forced: true } : {}),
});

test("an embedded full track in the first language wins first", () => {
  const tracks = [track(1, "cs", true), track(2, "cs"), track(3, "en")];
  assert.equal(preferredSubtitleTrack(tracks, {
    preferred: "cs", second: "en", addonLanguages: ["cs", "en"],
  }), 2);
});

test("an addon in the first language leaves the server without an embedded track", () => {
  const tracks = [track(1, "cs", true), track(2, "en")];
  assert.equal(preferredSubtitleTrack(tracks, {
    preferred: "cs", second: "en", addonLanguages: ["cs"],
  }), null);
});

test("an embedded full track in the second language comes before an addon in it", () => {
  const tracks = [track(1, "cs", true), track(2, "en")];
  assert.equal(preferredSubtitleTrack(tracks, {
    preferred: "cs", second: "en", addonLanguages: ["en"],
  }), 2);
});

test("an addon in the second language leaves the server without an embedded track", () => {
  const tracks = [track(1, "cs", true)];
  assert.equal(preferredSubtitleTrack(tracks, {
    preferred: "cs", second: "en", addonLanguages: ["en"],
  }), null);
});

test("forced embedded tracks follow the first language and then the second", () => {
  const withFirst = [track(1, "en", true), track(2, "cs", true)];
  assert.equal(preferredSubtitleTrack(withFirst, { preferred: "cs", second: "en" }), 2);
  assert.equal(preferredSubtitleTrack([track(1, "en", true)], { preferred: "cs", second: "en" }), 1);
});

test("nothing is chosen when no step finds a track", () => {
  assert.equal(preferredSubtitleTrack([track(1, "fr"), track(2, "de")], {
    preferred: "cs", second: "en", addonLanguages: ["pl"],
  }), null);
});

test("understood audio chooses only a forced track in the first language", () => {
  const tracks = [track(1, "cs"), track(2, "cs", true), track(3, "en", true)];
  assert.equal(preferredSubtitleTrack(tracks, {
    preferred: "cs", second: "en", spoken: "cs", understood: "cs", addonLanguages: ["cs", "en"],
  }), 2);
  assert.equal(preferredSubtitleTrack([track(1, "cs"), track(2, "en", true)], {
    preferred: "cs", second: "en", spoken: "cs", understood: "cs", addonLanguages: ["cs"],
  }), null);
});

test("none and the first language give the viewer no second language", () => {
  const tracks = [track(1, "en"), track(2, "en", true)];
  assert.equal(preferredSubtitleTrack(tracks, { preferred: "cs", second: "none" }), null);
  assert.equal(preferredSubtitleTrack(tracks, { preferred: "cs", second: "cs" }), null);
});

test("an embedded full track in the second language beats a forced track in the first", () => {
  const tracks = [track(1, "cs", true), track(2, "en")];
  assert.equal(preferredSubtitleTrack(tracks, { preferred: "cs", second: "en" }), 2);
});

test("an addon in the first language beats an embedded full track in the second", () => {
  const tracks = [track(1, "en")];
  assert.equal(preferredSubtitleTrack(tracks, {
    preferred: "cs", second: "en", addonLanguages: ["cs"],
  }), null);
});

test("without addon languages the embedded second language is chosen", () => {
  assert.equal(preferredSubtitleTrack([track(1, "en")], { preferred: "cs", second: "en" }), 1);
});
