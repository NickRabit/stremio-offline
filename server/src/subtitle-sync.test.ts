import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  dialogueCues,
  isForcedLabel,
  measureSync,
  noiseDominated,
  SYNC,
  speechFrames,
  windowPlan,
  type CueSpan,
  type SyncWindow,
} from "./subtitle-sync.js";

const SAMPLE_RATE = 16_000;

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
}

function pcm(seconds: number, render: (time: number) => number): Int16Array {
  const samples = new Int16Array(Math.round(seconds * SAMPLE_RATE));
  for (let index = 0; index < samples.length; index++) {
    const value = Math.max(-1, Math.min(1, render(index / SAMPLE_RATE)));
    samples[index] = Math.round(value * 32_767);
  }
  return samples;
}

function active(intervals: CueSpan[], time: number): boolean {
  return intervals.some((interval) => time >= interval.start && time < interval.end);
}

function formantPcm(seconds: number, bursts: CueSpan[]): Int16Array {
  const result = new Float64Array(Math.round(seconds * SAMPLE_RATE));
  const fundamentals = [156, 188, 214, 142, 198];
  bursts.forEach((burst, burstIndex) => {
    const fundamental = fundamentals[burstIndex % fundamentals.length];
    const start = Math.round(burst.start * SAMPLE_RATE);
    const end = Math.round(burst.end * SAMPLE_RATE);
    let phase = burstIndex * 0.7;
    for (let index = start; index < end; index++) {
      const localTime = (index - start) / SAMPLE_RATE;
      phase += (2 * Math.PI * fundamental * (1 + 0.02 * Math.sin(2 * Math.PI * 5 * localTime))) / SAMPLE_RATE;
      let sample = 0;
      for (let harmonic = 1; harmonic <= 4; harmonic++) {
        const frequency = fundamental * harmonic;
        const envelope = 1 / (1 + ((frequency - 900) / 700) ** 2);
        sample += envelope * Math.sin(harmonic * phase);
      }
      const edge = Math.min(0.02, localTime, (end - index) / SAMPLE_RATE);
      result[index] += sample * 0.15 * (edge / 0.02);
    }
  });
  return Int16Array.from(result, (value) => Math.round(Math.max(-1, Math.min(1, value)) * 32_767));
}

function speechCount(frames: Uint8Array): number {
  let count = 0;
  for (const frame of frames) count += frame === 0 ? 0 : 1;
  return count;
}

describe("speech detector", () => {
  const bursts = [
    { start: 0.2, end: 0.8 },
    { start: 1.25, end: 1.9 },
    { start: 2.55, end: 3.35 },
    { start: 4.1, end: 4.8 },
    { start: 5.25, end: 5.85 },
  ];

  it("counts bursts over a quiet floor as speech", () => {
    // Ten seconds with a third of them voiced, as dialogue usually is.
    const frames = speechFrames(formantPcm(10, bursts), SAMPLE_RATE);
    assert.equal((frames).length, 1000);
    for (const burst of bursts) {
      assert.equal(frames[Math.floor(((burst.start + burst.end) / 2) * 100)], 1);
    }
    assert.equal(frames[105], 0);
    assert.equal(frames[220], 0);
    assert.equal(frames[370], 0);
  });

  it("ignores steady sound and silence", () => {
    const chord = pcm(10, (time) =>
      0.22 * (Math.sin(2 * Math.PI * 440 * time) + Math.sin(2 * Math.PI * 554 * time) + Math.sin(2 * Math.PI * 659 * time)),
    );
    const next = random(17);
    const white = pcm(10, () => 0.6 * (next() * 2 - 1));
    let b0 = 0;
    let b1 = 0;
    let b2 = 0;
    const nextPink = random(29);
    const pink = pcm(10, () => {
      const whiteSample = nextPink() * 2 - 1;
      b0 = 0.997_65 * b0 + 0.099_046 * whiteSample;
      b1 = 0.963 * b1 + 0.296_516 * whiteSample;
      b2 = 0.57 * b2 + 0.532_397 * whiteSample;
      return 0.25 * (b0 + b1 + b2 + whiteSample);
    });
    const silence = new Int16Array(10 * SAMPLE_RATE);
    for (const input of [chord, white, pink, silence]) {
      assert.equal(speechCount(speechFrames(input, SAMPLE_RATE)), 0);
    }
  });

  it("keeps to the louder half of a window under a score that never stops", () => {
    // Music throughout, voices on top of it for most of the window: the floor is the music, so
    // without the median nearly every frame would count.
    const voiced = [{ start: 0.5, end: 7.5 }];
    const voices = formantPcm(10, voiced);
    const music = pcm(10, (time) => 0.08 * Math.sin(2 * Math.PI * 220 * time) * (1 + 0.5 * Math.sin(2 * Math.PI * 0.7 * time)));
    const mixed = Int16Array.from(voices, (sample, index) => Math.max(-32_768, Math.min(32_767, sample + music[index]!)));
    const frames = speechFrames(mixed, SAMPLE_RATE);
    assert.ok(speechCount(frames) / frames.length <= 0.6);
    assert.equal(noiseDominated(frames), false);
  });

  it("marks a window with more than 70 percent speech as noise dominated", () => {
    assert.equal(noiseDominated(Uint8Array.from({ length: 100 }, (_, index) => (index < 90 ? 1 : 0))), true);
    assert.equal(noiseDominated(Uint8Array.from({ length: 100 }, (_, index) => (index < 70 ? 1 : 0))), false);
  });
});

describe("dialogue cues", () => {
  it("drops sound descriptions, music, letterless and long cues, and strips tags and speaker labels", () => {
    const vtt = `WEBVTT

00:00:01.000 --> 00:00:02.000
[DOOR SLAMS]

00:00:02.000 --> 00:00:03.000
(laughs)

00:00:03.000 --> 00:00:04.000
♪ la la ♪

00:00:04.000 --> 00:00:05.000
#lyrics#

00:00:05.000 --> 00:00:06.000
12345 — ...

00:00:06.000 --> 00:00:15.000
This cue is far too long

00:00:16.000 --> 00:00:17.000
<i>JOHN: Hello</i>

00:00:18.000 --> 00:00:19.000
<i>(laughs)</i>

00:00:20.000 --> 00:00:21.000
<i>Still here</i>`;
    assert.deepEqual(dialogueCues(vtt), [
      { start: 16, end: 17 },
      { start: 20, end: 21 },
    ]);
  });

  it("keeps the dialogue after a speaker label", () => {
    const vtt = `WEBVTT

00:00:01.000 --> 00:00:02.000
JOHN: Hello`;
    assert.deepEqual(dialogueCues(vtt), [{ start: 1, end: 2 }]);
  });

  it("strips escaped markup before telling music from dialogue", () => {
    const vtt = `WEBVTT

00:00:01.000 --> 00:00:02.000
&lt;i&gt;♪ la la ♪&lt;/i&gt;

00:00:03.000 --> 00:00:04.000
&lt;b&gt;Hello`;
    assert.deepEqual(dialogueCues(vtt), [{ start: 3, end: 4 }]);
  });

  it("drops a cue whose every line describes a sound, and keeps a description wrapped over two lines out too", () => {
    const vtt = `WEBVTT

00:00:01.000 --> 00:00:02.000
[DOOR SLAMS]
(THUNDER)

00:00:03.000 --> 00:00:04.000
[DOOR
SLAMS]

00:00:05.000 --> 00:00:06.000
[laughs]
Hello`;
    assert.deepEqual(dialogueCues(vtt), [{ start: 5, end: 6 }]);
  });

  it("reads only the cues the served subtitle moves", () => {
    const vtt = "WEBVTT\n\n00:00:02.000  -->  00:00:04.000\nHello\n\n00:00:05.000 --> 00:00:06.000\nThere";
    assert.deepEqual(dialogueCues(vtt), [{ start: 5, end: 6 }]);
  });

  it("merges overlapping dialogue cues", () => {
    const vtt = `WEBVTT

00:00:01.000 --> 00:00:03.000
Hello

00:00:02.500 --> 00:00:04.000
There

00:00:04.000 --> 00:00:05.000
Again`;
    assert.deepEqual(dialogueCues(vtt), [
      { start: 1, end: 4 },
      { start: 4, end: 5 },
    ]);
  });
});

describe("forced labels", () => {
  it("recognises forced labels and file names without matching unrelated words", () => {
    assert.equal(isForcedLabel("English (forced)"), true);
    assert.equal(isForcedLabel("Film.cs.forced.srt"), true);
    assert.equal(isForcedLabel("Forced"), true);
    assert.equal(isForcedLabel("Force Majeure"), false);
  });
});

describe("window plan", () => {
  it("places four five-minute windows inside the middle of a two-hour film", () => {
    const duration = 2 * 60 * 60;
    const plan = windowPlan(duration);
    assert.equal(Array.isArray(plan), true);
    if (!Array.isArray(plan)) return;
    assert.equal((plan).length, SYNC.windowCount);
    for (const [index, window] of plan.entries()) {
      assert.equal(window.length, SYNC.windowSeconds);
      assert.ok(window.start >= duration * 0.08);
      assert.ok(window.start + window.length <= duration * 0.88);
      if (index > 0) assert.ok(plan[index - 1].start + plan[index - 1].length <= window.start);
    }
  });

  it("tiles a half-hour episode's usable part when five-minute windows would overlap", () => {
    const duration = 25 * 60;
    const plan = windowPlan(duration);
    assert.ok(Array.isArray(plan));
    if (!Array.isArray(plan)) return;
    const usable = duration * (0.88 - 0.08);
    assert.equal(plan.length, SYNC.windowCount);
    assert.deepEqual(plan[0], { start: duration * 0.08, length: usable / SYNC.windowCount });
    for (let index = 1; index < plan.length; index++) {
      assert.ok(Math.abs(plan[index - 1].start + plan[index - 1].length - plan[index].start) < 1e-9);
    }
  });

  it("tiles a short title's middle 80 percent", () => {
    const duration = 10 * 60;
    const plan = windowPlan(duration);
    assert.ok(Array.isArray(plan));
    if (!Array.isArray(plan)) return;
    assert.deepEqual(plan[0], { start: duration * 0.1, length: (duration * 0.8) / SYNC.windowCount });
    assert.ok(Math.abs(plan.at(-1)!.start + plan.at(-1)!.length - duration * 0.9) < 1e-9);
  });

  it("reports short or unknown durations", () => {
    assert.equal(windowPlan(3 * 60), "unsure");
    assert.equal(windowPlan(undefined), "unsupported");
  });
});

function timeline(duration: number, seed: number, density = 0.32): CueSpan[] {
  const next = random(seed);
  const intervals: CueSpan[] = [];
  let cursor = 2;
  while (cursor < duration - 1) {
    cursor += 0.4 + next() * 3.1;
    const length = 0.45 + next() * 1.8;
    const end = Math.min(duration - 0.5, cursor + length);
    if (end - cursor >= 0.25) intervals.push({ start: cursor, end });
    cursor = end;

    const speechTime = intervals.slice(-32).reduce((sum, interval) => sum + interval.end - interval.start, 0);
    const elapsed = cursor - 2;
    if (elapsed > 0 && speechTime / elapsed < density) {
      const extra = Math.min(2.4, 0.35 + next() * 0.8);
      intervals.push({ start: cursor, end: cursor + extra });
      cursor += extra;
    }
  }
  return intervals;
}

function shifted(intervals: CueSpan[], seconds: number): CueSpan[] {
  return intervals.map((interval) => ({ start: interval.start + seconds, end: interval.end + seconds }));
}

function inverseTransform(intervals: CueSpan[], stretch: number, shift: number): CueSpan[] {
  return intervals.map((interval) => ({
    start: (interval.start - shift) / stretch,
    end: (interval.end - shift) / stretch,
  }));
}

function framesFor(intervals: CueSpan[], window: { start: number; length: number }): Uint8Array {
  const frames = new Uint8Array(Math.round(window.length / SYNC.frameSeconds));
  for (const interval of intervals) {
    const start = Math.max(interval.start, window.start) - window.start;
    const end = Math.min(interval.end, window.start + window.length) - window.start;
    if (end <= start) continue;
    const first = Math.max(0, Math.ceil(start / SYNC.frameSeconds - 1e-9));
    const last = Math.min(frames.length, Math.ceil(end / SYNC.frameSeconds - 1e-9));
    frames.fill(1, first, last);
  }
  return frames;
}

function syncWindows(
  duration: number,
  audio: CueSpan[],
  overrides: Map<number, CueSpan[]> = new Map(),
): SyncWindow[] {
  const plan = windowPlan(duration);
  if (!Array.isArray(plan)) throw new Error("duration must produce a plan");
  return plan.map((window, index) => ({
    start: window.start,
    frames: framesFor(overrides.get(index) ?? audio, window),
  }));
}

const FILM_SECONDS = 110 * 60;
const SPEECH = timeline(FILM_SECONDS, 41);

describe("sync measurement", () => {
  it("does not let silent windows vouch for a timing at the edge of the search", () => {
    const silent = new Map([[0, []], [1, []], [2, []]]);
    const result = measureSync(syncWindows(FILM_SECONDS, SPEECH, silent), inverseTransform(SPEECH, 1, -90), FILM_SECONDS);
    assert.deepEqual(result, { outcome: "unsure" });
  });

  for (const shift of [3.5, -7.3, 42]) {
    it(`recovers a ${shift} second correction`, () => {
      const result = measureSync(syncWindows(FILM_SECONDS, SPEECH), inverseTransform(SPEECH, 1, shift), FILM_SECONDS);
      assert.equal(result.outcome, "shifted");
      if (result.outcome !== "shifted") return;
      assert.equal(result.stretch, 1);
      assert.ok(Math.abs(result.shift - shift) <= 0.05);
    });
  }

  it("reports identical cues as in step", () => {
    assert.deepEqual(measureSync(syncWindows(FILM_SECONDS, SPEECH), SPEECH, FILM_SECONDS), { outcome: "inStep" });
  });

  it("recovers a stretch and residual shift", () => {
    const stretch = 25 / 23.976;
    const result = measureSync(
      syncWindows(FILM_SECONDS, SPEECH),
      inverseTransform(SPEECH, stretch, 2),
      FILM_SECONDS,
    );
    assert.equal(result.outcome, "shifted");
    if (result.outcome !== "shifted") return;
    assert.equal(result.stretch, stretch);
    assert.ok(Math.abs(result.shift - 2) <= 0.05);
  });

  it("refuses when part of the film follows another timeline", () => {
    // A different cut: the last window's subtitles sit 20 s away from the rest.
    const audio = syncWindows(FILM_SECONDS, SPEECH, new Map([[3, shifted(SPEECH, 20)]]));
    assert.deepEqual(measureSync(audio, SPEECH, FILM_SECONDS), { outcome: "unsure" });
  });

  it("refuses an answer that only one window supports", () => {
    // Three windows hear nothing related to the subtitles: speckle without any timeline in it.
    const next = random(91);
    const audio = syncWindows(FILM_SECONDS, SPEECH).map((window, index) => index === 0 ? window : {
      start: window.start,
      frames: Uint8Array.from(window.frames, () => (next() < 0.3 ? 1 : 0)),
    });
    assert.deepEqual(measureSync(audio, inverseTransform(SPEECH, 1, 3.5), FILM_SECONDS), { outcome: "unsure" });
  });

  it("refuses subtitles of another title", () => {
    assert.deepEqual(measureSync(syncWindows(FILM_SECONDS, SPEECH), timeline(FILM_SECONDS, 73), FILM_SECONDS), { outcome: "unsure" });
  });

  it("refuses a periodic cue pattern with ambiguous peaks", () => {
    const periodic: CueSpan[] = [];
    for (let start = 1; start + 0.9 < FILM_SECONDS; start += 3) {
      periodic.push({ start, end: start + 0.9 });
    }
    assert.deepEqual(measureSync(syncWindows(FILM_SECONDS, periodic), periodic, FILM_SECONDS), { outcome: "unsure" });
  });

  it("refuses a sparse two-percent track", () => {
    const plan = windowPlan(FILM_SECONDS);
    if (!Array.isArray(plan)) throw new Error("duration must produce a plan");
    const next = random(101);
    const sparseCues: CueSpan[] = [];
    const audio: SyncWindow[] = [];
    for (const window of plan) {
      const first = window.start + 3 + next() * 8;
      const second = window.start + 22 + next() * 9;
      const cues = [
        { start: first, end: first + 0.45 },
        { start: second, end: second + 0.45 },
      ];
      sparseCues.push(...cues);
      audio.push({ start: window.start, frames: framesFor(cues, window) });
    }
    assert.deepEqual(measureSync(audio, sparseCues, FILM_SECONDS), { outcome: "unsure" });
  });

  it("recovers the shift when one window is all noise", () => {
    const audio = syncWindows(FILM_SECONDS, SPEECH);
    audio[2] = { start: audio[2]!.start, frames: new Uint8Array(audio[2]!.frames.length).fill(1) };
    const result = measureSync(audio, inverseTransform(SPEECH, 1, 3.5), FILM_SECONDS);
    assert.equal(result.outcome, "shifted");
    if (result.outcome !== "shifted") return;
    assert.equal(result.stretch, 1);
    assert.ok(Math.abs(result.shift - 3.5) <= 0.05);
  });

  it("measures four windows across five stretches in under 400 ms", () => {
    const windows = syncWindows(FILM_SECONDS, SPEECH);
    const cues = inverseTransform(SPEECH, 25 / 23.976, 2);
    // Coverage instrumentation slows this loop about tenfold, so its run gets a looser budget;
    // the 400 ms the design states is held in every plain test run.
    const budget = process.env.NODE_V8_COVERAGE ? 4000 : 400;
    // A machine busy with the other suites may stall one run, so the best of three counts.
    let elapsed = Infinity;
    for (let run = 0; run < 3 && elapsed >= budget; run += 1) {
      const started = performance.now();
      const result = measureSync(windows, cues, FILM_SECONDS);
      elapsed = Math.min(elapsed, performance.now() - started);
      assert.equal(result.outcome, "shifted");
    }
    console.info(`measureSync speed test: ${elapsed.toFixed(1)} ms`);
    assert.ok(elapsed < budget, `measureSync took ${elapsed.toFixed(1)} ms, budget ${budget} ms`);
  });
});
