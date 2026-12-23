import assert from "node:assert/strict";
import test from "node:test";
import { completeVttBlocks, shiftVtt, transformVtt, vttCoverage } from "./vtt.js";

const cues = "WEBVTT\n\n00:10:00.000 --> 00:10:02.000\nfirst\n\n01:00:00.000 --> 01:00:04.500\nsecond\n";

test("cues move to the generation the player is actually playing", () => {
  const shifted = shiftVtt(cues, 3000);
  assert.match(shifted, /00:10:00\.000 --> 00:10:04\.500\nsecond/);
  assert.doesNotMatch(shifted, /first/);
});

test("a cue still on screen at the seek point survives with a clamped start", () => {
  assert.match(shiftVtt("WEBVTT\n\n00:49:58.000 --> 00:50:05.000\nspoken\n", 3000), /00:00:00\.000 --> 00:00:05\.000/);
});

test("the minute:second form FFmpeg writes is read as well as the hour form", () => {
  assert.equal(vttCoverage("WEBVTT\n\n44:50.418 --> 44:52.418\nline\n"), 2692.418);
  assert.equal(vttCoverage("WEBVTT\n\n01:00:00.000 --> 01:00:04.500\nline\n"), 3604.5);
  assert.equal(vttCoverage("WEBVTT\n\nno cues here\n"), -Infinity);
});

test("a half-written cue is not handed out while FFmpeg is still writing", () => {
  const growing = "WEBVTT\n\n00:10:00.000 --> 00:10:02.000\nwritten\n\n00:11:00.000 --> ";
  assert.equal(completeVttBlocks(growing), "WEBVTT\n\n00:10:00.000 --> 00:10:02.000\nwritten");
  assert.equal(completeVttBlocks("WEBVTT\n\n00:10:00.000 --> 00:10:02.000\nwritten\n\n"), "WEBVTT\n\n00:10:00.000 --> 00:10:02.000\nwritten\n\n");
});

test("a file saved with Windows line endings is shifted cue by cue", () => {
  const shifted = shiftVtt("WEBVTT\r\n\r\n00:10:05.000 --> 00:10:07.000\r\nfirst\r\n\r\n00:10:20.000 --> 00:10:22.000\r\nsecond\r\n", 600);
  assert.match(shifted, /00:00:05\.000 --> 00:00:07\.000\nfirst/);
  assert.match(shifted, /00:00:20\.000 --> 00:00:22\.000\nsecond/);
});

test("transformVtt applies offset, delay, sync and stretch to both cue ends", () => {
  const stamp = (seconds: number) => {
    const value = Math.max(0, seconds);
    return `${String(Math.floor(value / 3600)).padStart(2, "0")}:${String(Math.floor((value % 3600) / 60)).padStart(2, "0")}:${(value % 60).toFixed(3).padStart(6, "0")}`;
  };
  const source = "WEBVTT\n\n00:10:00.000 --> 00:10:02.500\nline\n";
  for (const offset of [0, 30]) {
    for (const delay of [-4, 0, 2.5]) {
      for (const sync of [-7, 0, 3.5]) {
        for (const stretch of [0.95, 1, 1.05]) {
          const start = 600 * stretch + sync + delay - offset;
          const end = 602.5 * stretch + sync + delay - offset;
          const transformed = transformVtt(source, { offset, delay, sync, stretch });
          if (end <= 0) assert.equal(transformed, "");
          else assert.match(transformed, new RegExp(`${stamp(start)} --> ${stamp(end)}`));
        }
      }
    }
  }
});

test("transformVtt drops a cue ending at zero and shiftVtt keeps its offset-only result", () => {
  const source = "WEBVTT\n\n00:00:05.000 --> 00:00:06.000\nline\n";
  assert.equal(transformVtt(source, { offset: 6 }), "WEBVTT");
  assert.equal(shiftVtt(source, 6), "WEBVTT");
  assert.equal(shiftVtt(source, 2), transformVtt(source, { offset: 2 }));
});

test("transformVtt never writes a cue whose rounded end is at its start", () => {
  const source = "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nfirst\n\n00:00:03.000 --> 00:00:04.000\nsecond\n";
  const transformed = transformVtt(source, { sync: -0.9999 });
  assert.doesNotMatch(transformed, /00:00:00\.000 --> 00:00:00\.000/);
  assert.match(transformed, /00:00:02\.000 --> 00:00:03\.000\nsecond/);
});

test("offset and delay alone are written exactly as before automatic timing", () => {
  // The pre-0.7.287 shift, verbatim: one shift of offset minus delay, no rounding.
  const stamp = (value: number) => { const total = Math.max(0, value); return `${String(Math.floor(total / 3600)).padStart(2, "0")}:${String(Math.floor((total % 3600) / 60)).padStart(2, "0")}:${(total % 60).toFixed(3).padStart(6, "0")}`; };
  const before = (start: number, end: number, shift: number) => `${stamp(start - shift)} --> ${stamp(end - shift)}`;
  const source = "WEBVTT\n\n00:00:02.000 --> 00:00:04.000\nline\n";
  for (const [offset, delay] of [[0.0005, 0], [0, -0.0005], [0.3, 0.1], [1.0004, 0.7]]) {
    assert.ok(transformVtt(source, { offset, delay }).includes(before(2, 4, offset - delay)), `${offset} ${delay}`);
  }
  assert.match(transformVtt(source, { offset: 0.0005 }), /00:00:02\.000 --> 00:00:03\.999/);
});
