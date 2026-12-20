import { describe, expect, it } from "vitest";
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

  it("counts formant-like bursts as speech", () => {
    const frames = speechFrames(formantPcm(6, bursts), SAMPLE_RATE);
    expect(frames).toHaveLength(600);
    for (const burst of bursts) {
      expect(frames[Math.floor(((burst.start + burst.end) / 2) * 100)]).toBe(1);
    }
    expect(frames[105]).toBe(0);
    expect(frames[220]).toBe(0);
    expect(frames[370]).toBe(0);
  });

  it("rejects a pure tone, a held chord, white and pink noise, and silence", () => {
    const tone = pcm(6, (time) => (active(bursts, time) ? 0.7 * Math.sin(2 * Math.PI * 1_000 * time) : 0));
    const chord = pcm(6, (time) =>
      0.22 * (Math.sin(2 * Math.PI * 440 * time) + Math.sin(2 * Math.PI * 554 * time) + Math.sin(2 * Math.PI * 659 * time)),
    );
    const next = random(17);
    const white = pcm(6, (time) => (active(bursts, time) ? 0.6 * (next() * 2 - 1) : 0));
    let b0 = 0;
    let b1 = 0;
    let b2 = 0;
    const nextPink = random(29);
    const pink = pcm(6, (time) => {
      const whiteSample = nextPink() * 2 - 1;
      b0 = 0.997_65 * b0 + 0.099_046 * whiteSample;
      b1 = 0.963 * b1 + 0.296_516 * whiteSample;
      b2 = 0.57 * b2 + 0.532_397 * whiteSample;
      return active(bursts, time) ? 0.25 * (b0 + b1 + b2 + whiteSample) : 0;
    });
    const bandNoiseRandom = random(53);
    const components = Array.from({ length: 128 }, () => ({
      frequency: 300 + bandNoiseRandom() * 3_100,
      phase: bandNoiseRandom() * 2 * Math.PI,
    }));
    const bandNoise = pcm(6, (time) => {
      if (!active(bursts, time)) return 0;
      let sample = 0;
      for (const component of components) {
        sample += Math.sin(2 * Math.PI * component.frequency * time + component.phase);
      }
      return (sample * 0.35) / Math.sqrt(components.length);
    });
    const silence = new Int16Array(6 * SAMPLE_RATE);

    for (const input of [tone, chord, white, pink, bandNoise, silence]) {
      expect(speechCount(speechFrames(input, SAMPLE_RATE))).toBe(0);
    }
  });

  it("marks a window with more than 70 percent speech as noise dominated", () => {
    expect(noiseDominated(Uint8Array.from({ length: 100 }, (_, index) => (index < 90 ? 1 : 0)))).toBe(true);
    expect(noiseDominated(Uint8Array.from({ length: 100 }, (_, index) => (index < 70 ? 1 : 0)))).toBe(false);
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
    expect(dialogueCues(vtt)).toEqual([
      { start: 16, end: 17 },
      { start: 20, end: 21 },
    ]);
  });

  it("keeps the dialogue after a speaker label", () => {
    const vtt = `WEBVTT

00:00:01.000 --> 00:00:02.000
JOHN: Hello`;
    expect(dialogueCues(vtt)).toEqual([{ start: 1, end: 2 }]);
  });

  it("merges overlapping dialogue cues", () => {
    const vtt = `WEBVTT

00:00:01.000 --> 00:00:03.000
Hello

00:00:02.500 --> 00:00:04.000
There

00:00:04.000 --> 00:00:05.000
Again`;
    expect(dialogueCues(vtt)).toEqual([
      { start: 1, end: 4 },
      { start: 4, end: 5 },
    ]);
  });
});

describe("forced labels", () => {
  it("recognises forced labels and file names without matching unrelated words", () => {
    expect(isForcedLabel("English (forced)")).toBe(true);
    expect(isForcedLabel("Film.cs.forced.srt")).toBe(true);
    expect(isForcedLabel("Forced")).toBe(true);
    expect(isForcedLabel("Force Majeure")).toBe(false);
  });
});

describe("window plan", () => {
  it("places eight 45-second windows inside the middle of a two-hour film", () => {
    const duration = 2 * 60 * 60;
    const plan = windowPlan(duration);
    expect(Array.isArray(plan)).toBe(true);
    if (!Array.isArray(plan)) return;
    expect(plan).toHaveLength(SYNC.windowCount);
    for (const [index, window] of plan.entries()) {
      expect(window.length).toBe(SYNC.windowSeconds);
      expect(window.start).toBeGreaterThanOrEqual(duration * 0.08);
      expect(window.start + window.length).toBeLessThanOrEqual(duration * 0.88);
      if (index > 0) expect(plan[index - 1].start + plan[index - 1].length).toBeLessThanOrEqual(window.start);
    }
  });

  it("spreads a ten-minute film's windows over its middle 80 percent without overlap", () => {
    const duration = 10 * 60;
    const plan = windowPlan(duration);
    expect(Array.isArray(plan)).toBe(true);
    if (!Array.isArray(plan)) return;
    expect(plan).toHaveLength(SYNC.windowCount);
    for (const [index, window] of plan.entries()) {
      expect(window.length).toBe(SYNC.windowSeconds);
      expect(window.start).toBeGreaterThanOrEqual(duration * 0.1);
      expect(window.start + window.length).toBeLessThanOrEqual(duration * 0.9);
      if (index > 0) expect(plan[index - 1].start + plan[index - 1].length).toBeLessThanOrEqual(window.start);
    }
  });

  it("shortens short-title windows when needed to tile the middle without overlap", () => {
    const duration = 5 * 60;
    const plan = windowPlan(duration);
    expect(Array.isArray(plan)).toBe(true);
    if (!Array.isArray(plan)) return;
    expect(plan).toHaveLength(SYNC.windowCount);
    expect(plan[0]).toEqual({ start: duration * 0.1, length: duration / 10 });
    for (let index = 1; index < plan.length; index++) {
      expect(plan[index - 1].start + plan[index - 1].length).toBeCloseTo(plan[index].start, 10);
    }
    expect(plan.at(-1)!.start + plan.at(-1)!.length).toBeCloseTo(duration * 0.9, 10);
  });

  it("reports short or unknown durations", () => {
    expect(windowPlan(3 * 60)).toBe("unsure");
    expect(windowPlan(undefined)).toBe("unsupported");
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
  for (const shift of [3.5, -7.3, 42]) {
    it(`recovers a ${shift} second correction`, () => {
      const result = measureSync(syncWindows(FILM_SECONDS, SPEECH), inverseTransform(SPEECH, 1, shift), FILM_SECONDS);
      expect(result.outcome).toBe("shifted");
      if (result.outcome !== "shifted") return;
      expect(result.stretch).toBe(1);
      expect(Math.abs(result.shift - shift)).toBeLessThanOrEqual(0.05);
    });
  }

  it("reports identical cues as in step", () => {
    expect(measureSync(syncWindows(FILM_SECONDS, SPEECH), SPEECH, FILM_SECONDS)).toEqual({ outcome: "inStep" });
  });

  it("recovers a stretch and residual shift", () => {
    const stretch = 25 / 23.976;
    const result = measureSync(
      syncWindows(FILM_SECONDS, SPEECH),
      inverseTransform(SPEECH, stretch, 2),
      FILM_SECONDS,
    );
    expect(result.outcome).toBe("shifted");
    if (result.outcome !== "shifted") return;
    expect(result.stretch).toBe(stretch);
    expect(Math.abs(result.shift - 2)).toBeLessThanOrEqual(0.05);
  });

  it("refuses agreement that exists only in the first half", () => {
    const different = timeline(FILM_SECONDS, 73);
    const audio = syncWindows(FILM_SECONDS, SPEECH, new Map([
      [4, different],
      [5, different],
      [6, different],
      [7, different],
    ]));
    expect(measureSync(audio, SPEECH, FILM_SECONDS)).toEqual({ outcome: "unsure" });
  });

  it("refuses two consecutive middle windows from a different timeline", () => {
    const different = shifted(SPEECH, 20);
    const audio = syncWindows(FILM_SECONDS, SPEECH, new Map([[3, different], [4, different]]));
    expect(measureSync(audio, SPEECH, FILM_SECONDS)).toEqual({ outcome: "unsure" });
  });

  it("refuses a periodic cue pattern with ambiguous peaks", () => {
    const periodic: CueSpan[] = [];
    for (let start = 1; start + 0.9 < FILM_SECONDS; start += 3) {
      periodic.push({ start, end: start + 0.9 });
    }
    expect(measureSync(syncWindows(FILM_SECONDS, periodic), periodic, FILM_SECONDS)).toEqual({ outcome: "unsure" });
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
    expect(measureSync(audio, sparseCues, FILM_SECONDS)).toEqual({ outcome: "unsure" });
  });

  it("recovers the shift when two non-consecutive windows are outliers", () => {
    const different = shifted(SPEECH, 20);
    const audio = syncWindows(FILM_SECONDS, SPEECH, new Map([[1, different], [6, different]]));
    const result = measureSync(audio, inverseTransform(SPEECH, 1, 3.5), FILM_SECONDS);
    expect(result.outcome).toBe("shifted");
    if (result.outcome !== "shifted") return;
    expect(result.stretch).toBe(1);
    expect(Math.abs(result.shift - 3.5)).toBeLessThanOrEqual(0.05);
  });

  it("measures eight windows across five stretches in under 400 ms", () => {
    const windows = syncWindows(FILM_SECONDS, SPEECH);
    const cues = inverseTransform(SPEECH, 25 / 23.976, 2);
    const started = performance.now();
    const result = measureSync(windows, cues, FILM_SECONDS);
    const elapsed = performance.now() - started;
    console.info(`measureSync speed test: ${elapsed.toFixed(1)} ms`);
    expect(result.outcome).toBe("shifted");
    expect(elapsed).toBeLessThan(400);
  });
});
