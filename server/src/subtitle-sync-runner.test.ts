import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { PlaybackManager } from "./playback.js";
import { SYNC, windowPlan, type CueSpan, type SyncOutcome } from "./subtitle-sync.js";
import { SubtitleSyncRunner, extractArgs, SyncBusy, SyncSuperseded, type ExtractWindow, type SyncAnswer, type SyncRequest } from "./subtitle-sync-runner.js";
import type { SubtitleSyncKey, SubtitleSyncStore } from "./subtitle-sync-store.js";

const DURATION = 10 * 60;
const FILE = "lib_00000001/movies/film.mkv";
const TIMELINE = (() => {
  let state = 17;
  const next = () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
  const intervals: CueSpan[] = [];
  let cursor = 2;
  while (cursor < DURATION - 1) {
    cursor += 0.4 + next() * 3.1;
    const end = Math.min(DURATION - 0.5, cursor + 0.45 + next() * 1.8);
    if (end - cursor >= 0.25) intervals.push({ start: cursor, end });
    cursor = end;
    const recent = intervals.slice(-32).reduce((sum, interval) => sum + interval.end - interval.start, 0);
    if ((recent / (cursor - 2)) < 0.32) {
      const extra = Math.min(2.4, 0.35 + next() * 0.8);
      intervals.push({ start: cursor, end: cursor + extra });
      cursor += extra;
    }
  }
  return intervals;
})();

const stamp = (seconds: number) => {
  const value = Math.max(0, seconds);
  return `${String(Math.floor(value / 3600)).padStart(2, "0")}:${String(Math.floor((value % 3600) / 60)).padStart(2, "0")}:${(value % 60).toFixed(3).padStart(6, "0")}`;
};

const shiftedVtt = (shift: number): string => `WEBVTT\n\n${TIMELINE
  .map((interval) => ({ start: interval.start - shift, end: interval.end - shift }))
  .filter((interval) => interval.start >= 0)
  .map((interval) => `${stamp(interval.start)} --> ${stamp(interval.end)}\nline\n`)
  .join("\n")}`;

const frames = (intervals: CueSpan[], start: number, length: number): Uint8Array => {
  const result = new Uint8Array(Math.round(length * 100));
  for (const interval of intervals) {
    const from = Math.max(interval.start, start) - start;
    const to = Math.min(interval.end, start + length) - start;
    if (to <= from) continue;
    result.fill(1, Math.max(0, Math.ceil(from * 100 - 1e-9)), Math.min(result.length, Math.ceil(to * 100 - 1e-9)));
  }
  return result;
};

const syntheticExtract: ExtractWindow = async (_url, _audioStream, start, length) => frames(TIMELINE, start, length);

class MemoryCache {
  readonly values = new Map<string, SyncOutcome>();
  readonly puts: Array<{ key: SubtitleSyncKey; outcome: SyncOutcome }> = [];

  id(key: SubtitleSyncKey): string {
    return JSON.stringify(key);
  }

  async get(key: SubtitleSyncKey): Promise<SyncOutcome | undefined> {
    return this.values.get(this.id(key));
  }

  async put(key: SubtitleSyncKey, outcome: SyncOutcome): Promise<void> {
    this.puts.push({ key, outcome });
    if (!this.values.has(this.id(key))) this.values.set(this.id(key), outcome);
  }
}

const setup = async (t: TestContext, options: {
  extract?: ExtractWindow;
  store?: MemoryCache;
  deadlineMs?: number;
  library?: boolean;
  duration?: number;
  starting?: () => boolean;
} = {}) => {
  const directory = await mkdtemp(path.join(tmpdir(), "subtitle-sync-runner-"));
  const target = path.join(directory, "film.mkv");
  await writeFile(target, "");
  t.after(() => rm(directory, { recursive: true, force: true }));
  const cache = options.store ?? new MemoryCache();
  const stops = new Map<string, Set<() => void>>();
  const playback = {
    syncSource: (id: string) => id.startsWith("gone") ? undefined : {
      url: "http://internal.invalid/media/session",
      library: options.library ?? true,
      libraryKey: FILE,
      duration: options.duration ?? DURATION,
      audioTracks: [{ index: 0, codec: "aac" }],
    },
    conversionStarting: options.starting ?? (() => false),
    onStopped: (id: string, listener: () => void) => {
      const listeners = stops.get(id) ?? new Set<() => void>();
      listeners.add(listener);
      stops.set(id, listeners);
      return () => {
        listeners.delete(listener);
        if (!listeners.size) stops.delete(id);
      };
    },
  } as unknown as Pick<PlaybackManager, "syncSource" | "conversionStarting" | "onStopped">;
  const runner = new SubtitleSyncRunner({
    playback,
    store: cache as unknown as SubtitleSyncStore,
    extract: options.extract ?? syntheticExtract,
    ...(options.deadlineMs === undefined ? {} : { deadlineMs: options.deadlineMs }),
  });
  const request = (over: Partial<SyncRequest> = {}): SyncRequest => ({
    userId: "usr_00000001",
    sessionId: "session-a",
    subtitleKey: "sub-a",
    audioTrack: 0,
    readVtt: async () => shiftedVtt(3.5),
    resolveLibraryFile: async () => target,
    recheck: () => undefined,
    ...over,
  });
  return { runner, request, cache, target, stop: (id: string) => { for (const listener of stops.get(id) ?? []) listener(); } };
};

const heldExtract = () => {
  let started!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => { started = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let calls = 0;
  const signals: AbortSignal[] = [];
  const extract: ExtractWindow = async (_url, _audioStream, start, length, signal) => {
    calls += 1;
    signals.push(signal);
    if (calls === 1) {
      started();
      await Promise.race([
        gate,
        new Promise<void>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          if (signal.aborted) reject(new Error("aborted"));
        }),
      ]);
    }
    return frames(TIMELINE, start, length);
  };
  return { extract, entered, release, signals, calls: () => calls };
};

/** Waits for the state itself: a request reads, hashes and looks in the cache before it is queued,
 *  and a busy machine takes any time for that. */
const until = async (reached: () => boolean) => {
  while (!reached()) await new Promise((resolve) => setImmediate(resolve));
};

const queue = (runner: SubtitleSyncRunner) => runner as unknown as {
  running?: { subscribers: Set<unknown> };
  waiting?: object;
};
const joined = (runner: SubtitleSyncRunner, subscribers: number) =>
  until(() => queue(runner).running?.subscribers.size === subscribers);
const queued = (runner: SubtitleSyncRunner) => until(() => queue(runner).waiting !== undefined);

test("a library source is measured once, cached, and served from the cache without extraction", async (t) => {
  let extracts = 0;
  const harness = await setup(t, {
    extract: async (...args) => {
      extracts += 1;
      return syntheticExtract(...args);
    },
  });
  const first = await harness.runner.run(harness.request(), new AbortController().signal);
  assert.equal(first.outcome, "shifted");
  if (first.outcome !== "shifted") return;
  assert.ok(Math.abs(first.shift - 3.5) <= 0.05);
  assert.equal(harness.cache.puts.length, 1);

  const cached = await harness.runner.run(harness.request(), new AbortController().signal);
  assert.deepEqual(cached, first);
  assert.equal(extracts, SYNC.windowCount);
});

test("non-library sources and forced labels are unsupported without reading audio or VTT", async (t) => {
  let reads = 0;
  let extracts = 0;
  const nonLibrary = await setup(t, {
    library: false,
    extract: async (...args) => { extracts += 1; return syntheticExtract(...args); },
  });
  const nonLibraryRequest = nonLibrary.request({ readVtt: async () => { reads += 1; return shiftedVtt(3.5); } });
  assert.deepEqual(await nonLibrary.runner.run(nonLibraryRequest, new AbortController().signal), { outcome: "unsupported" });

  const forced = await setup(t, { extract: async (...args) => { extracts += 1; return syntheticExtract(...args); } });
  const forcedRequest = forced.request({ label: "English (forced)", readVtt: async () => { reads += 1; return shiftedVtt(3.5); } });
  assert.deepEqual(await forced.runner.run(forcedRequest, new AbortController().signal), { outcome: "unsupported" });
  assert.equal(reads, 0);
  assert.equal(extracts, 0);
});

test("one measurement runs, one waits, and a third distinct request is busy", async (t) => {
  const held = heldExtract();
  const harness = await setup(t, { extract: held.extract });
  const first = harness.runner.run(harness.request({ sessionId: "session-a" }), new AbortController().signal);
  await held.entered;
  const second = harness.runner.run(harness.request({ sessionId: "session-b", subtitleKey: "sub-b" }), new AbortController().signal);
  await queued(harness.runner);
  await assert.rejects(
    harness.runner.run(harness.request({ sessionId: "session-c", subtitleKey: "sub-c" }), new AbortController().signal),
    SyncBusy,
  );
  held.release();
  await Promise.all([first, second]);
});

test("a duplicate joins the running measurement and survives one subscriber leaving", async (t) => {
  const held = heldExtract();
  const harness = await setup(t, { extract: held.extract });
  const left = new AbortController();
  const right = new AbortController();
  const first = harness.runner.run(harness.request(), left.signal);
  await held.entered;
  const second = harness.runner.run(harness.request(), right.signal);
  await joined(harness.runner, 2);
  left.abort();
  assert.deepEqual(await first, { outcome: "unsure" });
  assert.equal(held.signals[0]!.aborted, false);
  held.release();
  const answer = await second;
  assert.equal(answer.outcome, "shifted");
  assert.equal(held.calls(), SYNC.windowCount);
});

test("a different subtitle for the same session supersedes every old subscriber and aborts extraction", async (t) => {
  const held = heldExtract();
  const harness = await setup(t, { extract: held.extract });
  const oldOne = harness.runner.run(harness.request({ subtitleKey: "old" }), new AbortController().signal);
  const oldOneRejected = assert.rejects(oldOne, SyncSuperseded);
  await held.entered;
  const oldTwo = harness.runner.run(harness.request({ subtitleKey: "old" }), new AbortController().signal);
  await joined(harness.runner, 2);
  const oldTwoRejected = assert.rejects(oldTwo, SyncSuperseded);
  const replacement = harness.runner.run(harness.request({ subtitleKey: "new" }), new AbortController().signal);
  await oldOneRejected;
  await oldTwoRejected;
  assert.equal(held.signals[0]!.aborted, true);
  assert.equal((await replacement).outcome, "shifted");
});

test("a stopped playback session aborts its measurement", async (t) => {
  const held = heldExtract();
  const harness = await setup(t, { extract: held.extract });
  const pending = harness.runner.run(harness.request(), new AbortController().signal);
  await held.entered;
  harness.stop("session-a");
  assert.deepEqual(await pending, { outcome: "unsure" });
  assert.equal(held.signals[0]!.aborted, true);
});

test("a request deadline returns unsure without caching", async (t) => {
  const held = heldExtract();
  const harness = await setup(t, { extract: held.extract, deadlineMs: 30 });
  assert.deepEqual(await harness.runner.run(harness.request(), new AbortController().signal), { outcome: "unsure" });
  assert.equal(harness.cache.puts.length, 0);
});

test("a failing re-check after extraction propagates without caching", async (t) => {
  const harness = await setup(t);
  let checks = 0;
  const request = harness.request({
    recheck: () => {
      checks += 1;
      if (checks === 2) throw new Error("grant revoked");
    },
  });
  await assert.rejects(harness.runner.run(request, new AbortController().signal), /grant revoked/);
  assert.equal(harness.cache.puts.length, 0);
});

test("a grant revoked while the measurement runs refuses right before the write", async (t) => {
  const harness = await setup(t);
  let checks = 0;
  const request = harness.request({
    recheck: () => {
      checks += 1;
      // The first two checks pass (after the queue, after extraction); the one before the write fails.
      if (checks === 3) throw new Error("grant revoked");
    },
  });
  await assert.rejects(harness.runner.run(request, new AbortController().signal), /grant revoked/);
  assert.equal(harness.cache.puts.length, 0);
});

test("the runner waits while another conversion is still starting", async (t) => {
  let starting = true;
  let asked = 0;
  let extracts = 0;
  const harness = await setup(t, {
    starting: () => { asked += 1; return starting; },
    extract: async (...args) => { extracts += 1; return syntheticExtract(...args); },
  });
  const pending = harness.runner.run(harness.request(), new AbortController().signal);
  await until(() => asked > 0);
  assert.equal(extracts, 0);
  starting = false;
  const answer = await pending;
  assert.equal(answer.outcome, "shifted");
  assert.equal(extracts, SYNC.windowCount);
});

test("FFmpeg decodes each window on one thread, set as an input option", () => {
  const args = extractArgs("http://127.0.0.1:1/media", 2, 60, 300);
  const input = args.indexOf("-i");
  const threads = args.indexOf("-threads");
  assert.ok(threads >= 0 && threads < input, args.join(" "));
  assert.equal(args[threads + 1], "1");
  assert.deepEqual(args.slice(args.indexOf("-map"), args.indexOf("-map") + 2), ["-map", "0:a:2"]);
});

test("an older choice still reading its subtitle cannot supersede the newer one", async (t) => {
  const held = heldExtract();
  const harness = await setup(t, { extract: held.extract });
  let releaseOld!: () => void;
  const oldRead = new Promise<void>((resolve) => { releaseOld = resolve; });
  const older = harness.runner.run(harness.request({
    subtitleKey: "old",
    readVtt: async () => { await oldRead; return shiftedVtt(3.5); },
  }), new AbortController().signal);
  const olderRejected = assert.rejects(older, SyncSuperseded);
  const newer = harness.runner.run(harness.request({ subtitleKey: "new" }), new AbortController().signal);
  await held.entered;
  releaseOld();
  await olderRejected;
  held.release();
  assert.equal((await newer).outcome, "shifted");
});

test("the deadline and a stopped session also end the preparation", async (t) => {
  const harness = await setup(t, { deadlineMs: 15 });
  const never = new Promise<string>(() => {});
  const late = harness.runner.run(harness.request({ resolveLibraryFile: () => never }), new AbortController().signal);
  const settled = await Promise.race([late, new Promise((resolve) => setTimeout(() => resolve("pending"), 200))]);
  assert.deepEqual(settled, { outcome: "unsure" });

  const stopped = await setup(t);
  let looking = false;
  const pending = stopped.runner.run(stopped.request({
    resolveLibraryFile: () => { looking = true; return never; },
  }), new AbortController().signal);
  await until(() => looking);
  stopped.stop("session-a");
  const answer = await Promise.race([pending, new Promise((resolve) => setTimeout(() => resolve("pending"), 200))]);
  assert.deepEqual(answer, { outcome: "unsure" });
});

test("a newer choice answered from the cache still stops the session's older measurement", async (t) => {
  const held = heldExtract();
  const harness = await setup(t, { extract: held.extract });
  const cached = harness.request({ subtitleKey: "cached", readVtt: async () => "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\ncached\n" });
  harness.cache.values.set(harness.cache.id({
    userId: "usr_00000001",
    subtitleHash: createHash("sha256").update("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\ncached\n").digest("hex"),
    sourceKey: createHash("sha256").update(["lib_00000001", "movies/film.mkv", 0, (await stat(harness.target)).mtimeMs].join("\0")).digest("hex"),
    audioStream: 0,
  }), { outcome: "inStep" });
  const older = harness.runner.run(harness.request({ subtitleKey: "old" }), new AbortController().signal);
  const olderRejected = assert.rejects(older, SyncSuperseded);
  await held.entered;
  assert.deepEqual(await harness.runner.run(cached, new AbortController().signal), { outcome: "inStep" });
  await olderRejected;
  assert.equal(held.signals[0]!.aborted, true);
  assert.equal(harness.cache.puts.length, 0);
});

test("with the queue full, a session's new choice still stops its own old measurement", async (t) => {
  const held = heldExtract();
  const harness = await setup(t, { extract: held.extract });
  const own = harness.runner.run(harness.request({ sessionId: "session-a", subtitleKey: "old" }), new AbortController().signal);
  const ownRejected = assert.rejects(own, SyncSuperseded);
  await held.entered;
  const other = harness.runner.run(harness.request({ sessionId: "session-b", subtitleKey: "b" }), new AbortController().signal);
  await queued(harness.runner);
  const replacement = harness.runner.run(harness.request({ sessionId: "session-a", subtitleKey: "new" }), new AbortController().signal);
  await ownRejected;
  assert.equal(held.signals[0]!.aborted, true);
  // The other session keeps its turn, and the freed place lets the new choice wait behind it.
  assert.equal((await other).outcome, "shifted");
  assert.equal((await replacement).outcome, "shifted");
});
