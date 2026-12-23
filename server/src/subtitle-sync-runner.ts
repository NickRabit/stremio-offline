import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { parseLibraryPath } from "./libraries.js";
import { ffmpegPath, killMediaChild, trackMedia } from "./media-tools.js";
import type { PlaybackManager } from "./playback.js";
import { dialogueCues, isForcedLabel, measureSync, speechFrames, SYNC, windowPlan, type SyncWindow } from "./subtitle-sync.js";
import type { SubtitleSyncKey, SubtitleSyncStore } from "./subtitle-sync-store.js";

export interface SyncRequest {
  userId: string;
  sessionId: string;
  subtitleKey: string;
  audioTrack: number;
  label?: string;
  fileName?: string;
  readVtt(signal: AbortSignal): Promise<string>;
  resolveLibraryFile(): Promise<string>;
  recheck(): void;
}

export type SyncAnswer =
  | { outcome: "shifted"; shift: number; stretch: number }
  | { outcome: "inStep" | "unsure" | "unsupported" };

export type ExtractWindow = (
  url: string,
  audioStream: number,
  start: number,
  length: number,
  signal: AbortSignal,
) => Promise<Uint8Array>;

export class SyncBusy extends Error {
  constructor() {
    super("The subtitle sync queue is busy.");
    this.name = "SyncBusy";
  }
}

export class SyncSuperseded extends Error {
  constructor() {
    super("The subtitle sync request was superseded.");
    this.name = "SyncSuperseded";
  }
}

interface Subscriber {
  signal: AbortSignal;
  deadline: number;
  resolve(answer: SyncAnswer): void;
  reject(error: unknown): void;
  onAbort(): void;
  settled: boolean;
}

interface Accepted {
  key: string;
  controller: AbortController;
  superseded: boolean;
}

interface Job {
  key: string;
  request: SyncRequest;
  cacheKey: SubtitleSyncKey;
  source: { url: string; audioTracks: Array<{ index: number }> };
  vtt: string;
  duration: number;
  frames: Array<{ start: number; length: number }>;
  controller: AbortController;
  subscribers: Set<Subscriber>;
  state: "new" | "waiting" | "running" | "aborting" | "done";
  settled: boolean;
  unsubscribeStop(): void;
}

const niceBinary = ["/usr/bin/nice", "/bin/nice"].find((candidate) => existsSync(candidate));
const EXTRACT_BACKSTOP_MS = 30 * 60_000;
const MAX_TIMER_MS = 2_147_483_647;
const sleep = 500;

/** One decode thread: `-threads` before `-i` binds the decoder, after it only the PCM writer. */
export function extractArgs(url: string, audioStream: number, start: number, length: number): string[] {
  return [
    "-nostdin", "-hide_banner", "-loglevel", "error",
    "-threads", "1",
    "-ss", start.toFixed(3), "-t", length.toFixed(3),
    "-i", url,
    "-map", `0:a:${audioStream}`,
    "-vn", "-sn", "-dn", "-ac", "1", "-ar", String(SYNC.sampleRate), "-threads", "1",
    "-f", "s16le", "pipe:1",
  ];
}

export const extractWindow: ExtractWindow = async (url, audioStream, start, length, signal) => {
  if (signal.aborted) throw new Error("Subtitle sync extraction was aborted.");
  const args = extractArgs(url, audioStream, start, length);
  const command = niceBinary ?? ffmpegPath();
  const commandArgs = niceBinary ? ["-n", "19", ffmpegPath(), ...args] : args;

  return new Promise<Uint8Array>((resolve, reject) => {
    const child = trackMedia(spawn(command, commandArgs, { stdio: ["ignore", "pipe", "pipe"] }));
    const chunks: Buffer[] = [];
    let stderr = "";
    let finished = false;

    const finish = (callback: () => void) => {
      if (finished) return;
      finished = true;
      clearTimeout(backstop);
      signal.removeEventListener("abort", abort);
      callback();
    };
    const abort = () => { killMediaChild(child); };
    const backstop = setTimeout(abort, EXTRACT_BACKSTOP_MS);
    backstop.unref();
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();

    child.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => { stderr = `${stderr}${chunk.toString()}`.slice(-2000); });
    child.once("error", (error) => finish(() => reject(error)));
    child.once("close", (code, killedBy) => {
      if (signal.aborted) {
        finish(() => reject(new Error("Subtitle sync extraction was aborted.")));
        return;
      }
      if (code !== 0) {
        finish(() => reject(new Error(`ffmpeg exited with ${code ?? killedBy}: ${stderr.slice(-200)}`)));
        return;
      }
      const bytes = Buffer.concat(chunks);
      const pcm = new Int16Array(Math.floor(bytes.length / 2));
      for (let index = 0; index < pcm.length; index++) pcm[index] = bytes.readInt16LE(index * 2);
      finish(() => resolve(speechFrames(pcm, SYNC.sampleRate)));
    });
  });
};

function abortableDelay(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const done = (continued: boolean) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve(continued);
    };
    const onAbort = () => done(false);
    const timer = setTimeout(() => done(true), ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export class SubtitleSyncRunner {
  private readonly playback: Pick<PlaybackManager, "syncSource" | "conversionStarting" | "onStopped">;
  private readonly store: SubtitleSyncStore;
  private readonly now: () => number;
  private readonly extract: ExtractWindow;
  private readonly deadlineMs: number;
  private readonly jobs = new Map<string, Job>();
  private readonly bySession = new Map<string, Job>();
  private running: Job | undefined;
  private waiting: Job | undefined;
  /** Requests still reading, hashing or waiting on the cache, per playback session. */
  private readonly accepted = new Map<string, Set<Accepted>>();

  constructor(deps: {
    playback: Pick<PlaybackManager, "syncSource" | "conversionStarting" | "onStopped">;
    store: SubtitleSyncStore;
    now?: () => number;
    extract?: ExtractWindow;
    deadlineMs?: number;
  }) {
    this.playback = deps.playback;
    this.store = deps.store;
    this.now = deps.now ?? Date.now;
    this.extract = deps.extract ?? extractWindow;
    this.deadlineMs = deps.deadlineMs ?? 90_000;
  }

  async run(request: SyncRequest, signal: AbortSignal): Promise<SyncAnswer> {
    if (signal.aborted) return { outcome: "unsure" };
    const controller = new AbortController();
    const entry: Accepted = { key: joinKey(request), controller, superseded: false };
    // Taken before the first await: the newest choice in a session is the one that counts, however
    // the reads of an older one interleave with it, and the measurement it no longer wants stops.
    this.accept(request.sessionId, entry);
    const onAbort = () => controller.abort();
    signal.addEventListener("abort", onAbort, { once: true });
    const unsubscribeStop = this.playback.onStopped(request.sessionId, onAbort);
    const deadline = this.now() + this.deadlineMs;
    const timer = setTimeout(onAbort, Math.min(MAX_TIMER_MS, Math.max(0, deadline - this.now())));
    timer.unref();
    // A file lookup or a read that cannot be cancelled must not hold the caller past the deadline.
    const stopped = new Promise<SyncAnswer>((resolve) => {
      controller.signal.addEventListener("abort", () => resolve({ outcome: "unsure" }), { once: true });
    });
    const work = this.runWithDeadline(request, controller.signal, deadline);
    work.catch(() => undefined);

    try {
      const answer = await Promise.race([work, stopped]);
      if (entry.superseded) throw new SyncSuperseded();
      return answer;
    } catch (error) {
      if (entry.superseded) throw new SyncSuperseded();
      if (controller.signal.aborted) return { outcome: "unsure" };
      throw error;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      unsubscribeStop();
      this.release(request.sessionId, entry);
    }
  }

  private accept(sessionId: string, entry: Accepted): void {
    const entries = this.accepted.get(sessionId) ?? new Set<Accepted>();
    for (const other of entries) {
      if (other.key === entry.key) continue;
      other.superseded = true;
      other.controller.abort();
      entries.delete(other);
    }
    entries.add(entry);
    this.accepted.set(sessionId, entries);
    const job = this.bySession.get(sessionId);
    if (job && job.key !== entry.key) this.supersede(job);
  }

  private release(sessionId: string, entry: Accepted): void {
    const entries = this.accepted.get(sessionId);
    if (!entries) return;
    entries.delete(entry);
    if (!entries.size) this.accepted.delete(sessionId);
  }

  private async runWithDeadline(request: SyncRequest, signal: AbortSignal, deadline: number): Promise<SyncAnswer> {
    const source = this.playback.syncSource(request.sessionId);
    if (!source?.library || !source.libraryKey) return { outcome: "unsupported" };
    const track = source.audioTracks[request.audioTrack];
    if (!track) return { outcome: "unsupported" };
    if (isForcedLabel(request.label) || isForcedLabel(request.fileName)) return { outcome: "unsupported" };

    const frames = windowPlan(source.duration);
    if (frames === "unsupported") return { outcome: "unsupported" };

    const parsed = parseLibraryPath(source.libraryKey);
    if (!parsed) return { outcome: "unsupported" };
    const target = await request.resolveLibraryFile();
    if (signal.aborted) return { outcome: "unsure" };
    const vtt = await request.readVtt(signal);
    if (signal.aborted) return { outcome: "unsure" };
    const file = await stat(target);
    if (signal.aborted) return { outcome: "unsure" };

    const cacheKey: SubtitleSyncKey = {
      userId: request.userId,
      subtitleHash: sha256(vtt),
      sourceKey: sha256([parsed.libraryId, parsed.relative, file.size, file.mtimeMs].join("\0")),
      audioStream: track.index,
    };
    const cached = await this.store.get(cacheKey);
    if (signal.aborted) return { outcome: "unsure" };
    if (cached) {
      if (this.now() >= deadline) return { outcome: "unsure" };
      request.recheck();
      return cached;
    }
    if (frames === "unsure") {
      request.recheck();
      if (signal.aborted || this.now() >= deadline) return { outcome: "unsure" };
      await this.store.put(cacheKey, { outcome: "unsure" });
      request.recheck();
      return { outcome: "unsure" };
    }
    if (this.now() >= deadline) return { outcome: "unsure" };

    return this.enqueue({
      key: joinKey(request),
      request,
      cacheKey,
      source: { url: source.url, audioTracks: source.audioTracks },
      vtt,
      duration: source.duration!,
      frames,
      controller: new AbortController(),
      subscribers: new Set(),
      state: "new",
      settled: false,
      unsubscribeStop: () => {},
    }, signal, deadline);
  }

  private enqueue(job: Job, signal: AbortSignal, deadline: number): Promise<SyncAnswer> {
    if (signal.aborted) return Promise.resolve({ outcome: "unsure" });
    const existing = this.jobs.get(job.key);
    if (existing) return this.subscribe(existing, signal, deadline);

    // Another selection's job of this session was superseded when this request was accepted.
    const sessionJob = this.bySession.get(job.request.sessionId);
    if (sessionJob) this.supersede(sessionJob);

    const answer = new Promise<SyncAnswer>((resolve, reject) => {
      const subscriber: Subscriber = {
        signal,
        deadline,
        resolve,
        reject,
        onAbort: () => {},
        settled: false,
      };
      subscriber.onAbort = () => {
        if (subscriber.settled) return;
        subscriber.settled = true;
        signal.removeEventListener("abort", subscriber.onAbort);
        job.subscribers.delete(subscriber);
        resolve({ outcome: "unsure" });
        if (job.subscribers.size === 0) this.cancelEmpty(job);
      };
      job.subscribers.add(subscriber);
      signal.addEventListener("abort", subscriber.onAbort, { once: true });
      if (signal.aborted) subscriber.onAbort();
    });
    if (job.subscribers.size === 0) return answer;

    this.jobs.set(job.key, job);
    this.bySession.set(job.request.sessionId, job);
    job.unsubscribeStop = this.playback.onStopped(job.request.sessionId, () => {
      this.abortJob(job);
    });
    if (!this.running) {
      job.state = "running";
      this.running = job;
      void this.execute(job);
    } else if (!this.waiting) {
      job.state = "waiting";
      this.waiting = job;
    } else {
      this.removeJob(job);
      this.settle(job, new SyncBusy());
    }
    return answer;
  }

  private subscribe(job: Job, signal: AbortSignal, deadline: number): Promise<SyncAnswer> {
    if (signal.aborted) return Promise.resolve({ outcome: "unsure" });
    return new Promise<SyncAnswer>((resolve, reject) => {
      const subscriber: Subscriber = {
        signal,
        deadline,
        resolve,
        reject,
        onAbort: () => {},
        settled: false,
      };
      subscriber.onAbort = () => {
        if (subscriber.settled) return;
        subscriber.settled = true;
        signal.removeEventListener("abort", subscriber.onAbort);
        job.subscribers.delete(subscriber);
        resolve({ outcome: "unsure" });
        if (job.subscribers.size === 0) this.cancelEmpty(job);
      };
      job.subscribers.add(subscriber);
      signal.addEventListener("abort", subscriber.onAbort, { once: true });
      if (signal.aborted) subscriber.onAbort();
    });
  }

  private async execute(job: Job): Promise<void> {
    const { request, controller } = job;
    try {
      while (this.playback.conversionStarting()) {
        if (!await abortableDelay(sleep, controller.signal)) return;
      }
      if (controller.signal.aborted) return;
      request.recheck();
      if (controller.signal.aborted) return;

      const windows: SyncWindow[] = [];
      for (const window of job.frames) {
        const frames = await this.extract(job.source.url, job.cacheKey.audioStream, window.start, window.length, controller.signal);
        if (controller.signal.aborted) return;
        windows.push({ start: window.start, frames });
      }
      request.recheck();
      if (controller.signal.aborted) return;

      const outcome = measureSync(windows, dialogueCues(job.vtt), job.duration);
      this.expireSubscribers(job);
      if (controller.signal.aborted || job.subscribers.size === 0) return;
      request.recheck();
      if (controller.signal.aborted) return;
      await this.store.put(job.cacheKey, outcome);
      if (controller.signal.aborted) return;
      request.recheck();
      this.resolve(job, outcome);
    } catch (error) {
      if (controller.signal.aborted) {
        this.resolve(job, { outcome: "unsure" });
      } else {
        this.settle(job, error instanceof Error ? error : new Error(String(error)));
      }
    } finally {
      this.removeJob(job);
      if (this.running === job) {
        this.running = undefined;
        const next = this.waiting;
        this.waiting = undefined;
        if (next && next.state === "waiting" && next.subscribers.size > 0) {
          next.state = "running";
          this.running = next;
          void this.execute(next);
        }
      }
    }
  }

  private supersede(job: Job): void {
    const running = job.state === "running";
    job.controller.abort();
    if (job.state === "waiting" && this.waiting === job) this.waiting = undefined;
    this.removeJob(job);
    this.settle(job, new SyncSuperseded());
    if (running) job.state = "aborting";
  }

  private abortJob(job: Job): void {
    if (job.settled || job.state === "done") return;
    const running = job.state === "running";
    job.controller.abort();
    if (this.waiting === job) this.waiting = undefined;
    this.removeJob(job);
    this.settle(job, { outcome: "unsure" });
    if (running) job.state = "aborting";
  }

  private cancelEmpty(job: Job): void {
    if (job.state === "done" || job.state === "aborting") return;
    const running = job.state === "running";
    job.controller.abort();
    if (this.waiting === job) this.waiting = undefined;
    this.removeJob(job);
    job.settled = true;
    job.unsubscribeStop();
    job.unsubscribeStop = () => {};
    job.state = running ? "aborting" : "done";
  }

  private resolve(job: Job, answer: SyncAnswer): void {
    this.settle(job, answer);
  }

  private settle(job: Job, result: SyncAnswer | Error): void {
    if (job.settled) return;
    job.settled = true;
    job.state = "done";
    job.unsubscribeStop();
    for (const subscriber of job.subscribers) {
      if (subscriber.settled) continue;
      subscriber.settled = true;
      subscriber.signal.removeEventListener("abort", subscriber.onAbort);
      if (result instanceof Error) subscriber.reject(result);
      else subscriber.resolve(result);
    }
    job.subscribers.clear();
  }

  private removeJob(job: Job): void {
    if (this.jobs.get(job.key) === job) this.jobs.delete(job.key);
    if (this.bySession.get(job.request.sessionId) === job) this.bySession.delete(job.request.sessionId);
  }

  private expireSubscribers(job: Job): void {
    const now = this.now();
    for (const subscriber of [...job.subscribers]) {
      if (now >= subscriber.deadline) subscriber.onAbort();
    }
  }
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function joinKey(request: SyncRequest): string {
  return `${request.sessionId}\0${request.subtitleKey}\0${request.audioTrack}`;
}
