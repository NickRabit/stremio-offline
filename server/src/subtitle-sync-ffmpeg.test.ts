import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { ffmpegPath } from "./media-tools.js";
import { dialogueCues, measureSync, windowPlan, type CueSpan, type SyncWindow } from "./subtitle-sync.js";
import { extractWindow } from "./subtitle-sync-runner.js";

const run = promisify(execFile);
const hasFfmpeg = await run(ffmpegPath(), ["-version"]).then(() => true, () => false);

const stamp = (seconds: number) => {
  const value = Math.max(0, seconds);
  return `${String(Math.floor(value / 3600)).padStart(2, "0")}:${String(Math.floor((value % 3600) / 60)).padStart(2, "0")}:${(value % 60).toFixed(3).padStart(6, "0")}`;
};

// An irregular timeline: a fixture with a fixed period would match itself at every multiple of
// the period, and the search would rightly refuse it as ambiguous.
const bursts: CueSpan[] = (() => {
  let state = 7;
  const next = () => { state = (state * 1_664_525 + 1_013_904_223) >>> 0; return state / 2 ** 32; };
  const spans: CueSpan[] = [];
  for (let time = 2 + next() * 3; time < 595; ) {
    const length = 0.5 + next() * 2;
    spans.push({ start: time, end: Math.min(598, time + length) });
    time += length + 0.4 + next() * 4;
  }
  return spans;
})();

/** Voiced bursts: four harmonics of a wavering fundamental under a formant envelope, the shape the
 *  detector is built to call speech, written as a 16 kHz mono WAV for FFmpeg to read back. */
const speechWav = (seconds: number): Buffer => {
  const rate = 16_000;
  const samples = new Int16Array(seconds * rate);
  bursts.forEach((burst, index) => {
    const fundamental = [156, 188, 214, 142, 198][index % 5]!;
    const start = Math.round(burst.start * rate);
    const end = Math.round(burst.end * rate);
    let phase = 0;
    for (let at = start; at < end; at++) {
      const local = (at - start) / rate;
      phase += (2 * Math.PI * fundamental * (1 + 0.02 * Math.sin(2 * Math.PI * 5 * local))) / rate;
      let value = 0;
      for (let harmonic = 1; harmonic <= 4; harmonic++) {
        value += Math.sin(harmonic * phase) / (1 + ((fundamental * harmonic - 900) / 700) ** 2);
      }
      const edge = Math.min(0.02, local, (end - at) / rate) / 0.02;
      samples[at] = Math.round(Math.max(-1, Math.min(1, value * 0.15 * edge)) * 32_767);
    }
  });
  const header = Buffer.alloc(44);
  header.write("RIFF", 0); header.writeUInt32LE(36 + samples.byteLength, 4); header.write("WAVE", 8);
  header.write("fmt ", 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24); header.writeUInt32LE(rate * 2, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
  header.write("data", 36); header.writeUInt32LE(samples.byteLength, 40);
  return Buffer.concat([header, Buffer.from(samples.buffer)]);
};

const vtt = (shift: number): string => `WEBVTT\n\n${bursts
  .map((cue) => `${stamp(cue.start - shift)} --> ${stamp(cue.end - shift)}\nspoken\n`).join("\n")}`;

test("real FFmpeg extraction recovers a shifted subtitle and an aligned one", {
  timeout: 20_000,
  skip: hasFfmpeg ? false : "FFmpeg is not available",
}, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "subtitle-sync-ffmpeg-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const wav = path.join(directory, "speech.wav");
  const started = performance.now();
  await writeFile(wav, speechWav(600));

  const plan = windowPlan(600);
  assert.ok(Array.isArray(plan));
  if (!Array.isArray(plan)) return;
  const windows: SyncWindow[] = [];
  for (const window of plan) {
    windows.push({
      start: window.start,
      frames: await extractWindow(wav, 0, window.start, window.length, AbortSignal.timeout(10_000)),
    });
  }

  const aligned = measureSync(windows, dialogueCues(vtt(0)), 600);
  assert.deepEqual(aligned, { outcome: "inStep" });

  const shifted = measureSync(windows, dialogueCues(vtt(3.5)), 600);
  assert.equal(shifted.outcome, "shifted");
  if (shifted.outcome === "shifted") {
    assert.equal(shifted.stretch, 1);
    // Within 0.1 s: the edges of a loudness detector move with how a sentence fades in and out,
    // and on real titles the answer landed 0.03-0.08 s from the truth. A viewer notices from 0.2 s.
    assert.ok(Math.abs(shifted.shift - 3.5) <= 0.1);
  }

  const elapsed = performance.now() - started;
  console.info(`subtitle sync FFmpeg integration: ${elapsed.toFixed(1)} ms`);
  assert.ok(elapsed < 10_000);
});
