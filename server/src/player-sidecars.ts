import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, open, readFile, rm, truncate } from "node:fs/promises";
import path from "node:path";
import { finished, Transform, Writable } from "node:stream";
import { assLines, assReach, AssTooLarge, wholeLines } from "./ass-track.js";
import { log } from "./logger.js";
import { ffmpegPath, trackMedia } from "./media-tools.js";
import { dumpFonts, fontsWritten, writtenFont, type FontAttachment } from "./subtitle-fonts.js";
import { assToWebVtt } from "./subtitle-text.js";
import { completeVttBlocks, shiftVtt, vttBlockCoverage, vttCoverage } from "./vtt.js";

type Extract = (args: string[], file: string, append: boolean, signal: AbortSignal, through?: () => Transform) => Promise<unknown>;
type ReaderArgs = (start: number, styled: boolean) => Promise<string[]>;

/** Asks for the ASS track as its author wrote it, and for the fonts beside it. */
export interface StyledRead { fonts: readonly FontAttachment[] }

export interface SidecarIO {
  readFull(file: string): Promise<string>;
  readFrom(file: string, offset: number): Promise<{ bytes: Buffer; size: number }>;
  completeVttBlocks(text: string): string;
  shiftVtt(text: string, offset: number): string;
  vttCoverage(text: string): number;
  vttBlockCoverage(block: string): number;
}

export const defaultSidecarIO: SidecarIO = {
  readFull: (file) => readFile(file, "utf8"),
  async readFrom(file, offset) {
    const handle = await open(file, "r");
    try {
      const { size } = await handle.stat();
      if (offset >= size) return { bytes: Buffer.alloc(0), size };
      const buffer = Buffer.alloc(size - offset);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
      return { bytes: buffer.subarray(0, bytesRead), size };
    } finally {
      await handle.close();
    }
  },
  completeVttBlocks,
  shiftVtt,
  vttCoverage,
  vttBlockCoverage,
};

/** A resumed reader writes its own WEBVTT header, which belongs only at the top. The cut is made
 *  in bytes and only once the blank line after the header has arrived: the pipe splits wherever
 *  it likes, and decoding a piece on its own breaks a letter cut in half, as dropping a piece
 *  that holds only part of the header would cut the first cue along with the rest of it. */
export const withoutHeader = () => {
  let past = false;
  let head = Buffer.alloc(0);
  return new Transform({
    transform(chunk: Buffer, _encoding, next) {
      if (past) return next(null, chunk);
      head = Buffer.concat([head, chunk]);
      const blank = head.indexOf("\n\n");
      if (blank < 0) return next();
      past = true;
      next(null, head.subarray(blank + 2));
    },
  });
};

/** Through a pipe, not "-y file": writing a file itself FFmpeg keeps the cues in its own
 *  buffer and the sidecar stays empty until the whole film has been read, which on a
 *  remote source is minutes. A pipe is written through, so the cues land as they come.
 *  `out` is a parameter so a test can hand in an output whose writes fail. `through` stands
 *  between the two, and an error of its own ends the reader. */
export const extractInto = (out: Writable, args: string[], append: boolean, signal: AbortSignal, through = append ? withoutHeader : undefined): Promise<void> => new Promise<void>((resolve, reject) => {
  let tracked: ChildProcess | undefined;
  // A write error must take the child with it: rejecting alone would leave FFmpeg reading the
  // source, blocked on its stdout pipe, until the 30-minute backstop.
  out.once("error", (error) => { tracked?.kill("SIGKILL"); reject(error); });
  out.once("open", () => {
    const child = trackMedia(spawn(ffmpegPath(), args, { stdio: ["ignore", "pipe", "pipe"] }));
    tracked = child;
    const filter = through?.();
    let refused: Error | undefined;
    filter?.once("error", (error) => { refused = error; child.kill("SIGKILL"); out.end(); });
    const cues = filter ? child.stdout.pipe(filter) : child.stdout;
    cues.pipe(out);
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-2000); });
    const kill = () => child.kill("SIGKILL");
    // A backstop against an FFmpeg that hung; the reader is normally ended by the abort.
    const backstop = setTimeout(kill, 30 * 60_000);
    signal.addEventListener("abort", kill, { once: true });
    // A stop that arrived while the output file was opening has already fired its one abort,
    // and the listener above would never see it, leaving FFmpeg reading the source.
    if (signal.aborted) kill();
    child.once("error", (error) => { clearTimeout(backstop); out.end(); reject(error); });
    child.once("close", (code, killedBy) => {
      clearTimeout(backstop);
      signal.removeEventListener("abort", kill);
      if (!child.stdout.readableEnded) out.end();
      // Read is not written yet: until the last piece is in the file, whoever reads it would take
      // an unfinished file for the whole track.
      finished(out, { readable: false }, (error) => {
        if (error ?? refused) reject(error ?? refused);
        else if (signal.aborted || code === 0) resolve();
        else reject(new Error(`ffmpeg exited with ${code ?? killedBy}: ${stderr.slice(-200)}`));
      });
    });
  });
});

const extract: Extract = (args, file, append, signal, through) => extractInto(createWriteStream(file, append ? { flags: "a" } : {}), args, append, signal, through);

/** Cues only have to reach a little past the playhead to be worth attaching: on a slow
 *  source reading a couple of minutes ahead takes longer than the viewer's next seek, and
 *  the player reads the track again as the reader gets further. */
export const SIDECAR_LEAD_S = 5;
/** A paused reader picks up again while the cues are still this far ahead of the picture. */
export const SIDECAR_RESUME_LEAD_S = 120;
/** How long a reader keeps away from a source that just refused it, and the ceiling for that
 *  wait. The hosts behind these films answer a handful of connections and then stop answering
 *  at all, so a reader that failed must not come straight back for another one. */
export const SIDECAR_RETRY_MS = 5_000;
export const SIDECAR_RETRY_MAX_MS = 60_000;
/** And this far before the reader lets go of the source: a seek needs a connection of
 *  its own, and the hosts behind these films rarely give out a second one. */
export const SIDECAR_AHEAD_S = 900;
/** How far before its last event a resumed ASS reader starts. Several events often share one
 *  start, and the burst that stopped may have written only some of them. */
const STYLED_OVERLAP_S = 1;

interface Reach { start: number; end: number }
/** WebVTT cues are measured by their end alone. */
const upTo = (end: number): Reach => ({ start: end, end });

interface Job {
  revision: string; track: number; start: number; file: string;
  directory: string; args: ReaderArgs; styled?: StyledRead;
  controller: AbortController; done: Promise<void>;
  running: boolean; started: boolean; complete: boolean; served: boolean;
  /** Consecutive failed bursts, and when the next one may be started. */
  failures: number; waitUntil: number;
  /** How far the track has been read, which is what the reader is steered by. */
  coverage: number;
  /** How far the complete cues written so far reach. The same but for an ASS track. */
  reach: number;
  observedBytes: number;
  pending: Buffer;
  observation: Promise<void>;
  /** Moves each time a burst rewrites the file from scratch, so a read of the previous file
   *  cannot leave its coverage behind. */
  fileGeneration: number;
}

export type SidecarReadState =
  | { state: "ready"; text: string; complete: boolean; coverage: number }
  | { state: "not-ready" }
  | { state: "retired" };

export type SidecarReadinessState =
  | { state: "ready"; complete: boolean; coverage: number }
  | { state: "not-ready" }
  | { state: "retired" };

export class PlayerSidecars {
  private jobs = new Map<string, Job>();
  private released = new Set<string>();
  /** Where a session's fonts are, one folder for all its readers; undefined after a reader that
   *  had to write them failed. */
  private fontFolders = new Map<string, string | undefined>();
  /** The tracks of a session that turned out too large to be styled. */
  private tooLarge = new Map<string, Set<number>>();
  constructor(
    private run: Extract = extract,
    private failed: (id: string, error: unknown) => void = () => {},
    private io: SidecarIO = defaultSidecarIO,
  ) {}

  /** One reader per track: a seek usually lands inside what this one has already written,
   *  and only a position it cannot serve -- another track, a jump back before its start, or
   *  one so far ahead that it would have to read the film to get there -- needs another. */
  ensure(id: string, directory: string, track: number, offset: number, args: ReaderArgs, styled?: StyledRead) {
    this.place(id, directory, track, offset, args, styled);
  }

  /** Moves the reader for an explicit player seek and answers the revision that owns the result. */
  reposition(id: string, directory: string, track: number, position: number, args: ReaderArgs, styled?: StyledRead) {
    return this.place(id, directory, track, position, args, styled);
  }

  private place(id: string, directory: string, track: number, offset: number, args: ReaderArgs, asked?: StyledRead) {
    const styled = this.tooLarge.get(id)?.has(track) ? undefined : asked;
    this.released.delete(id);
    const current = this.jobs.get(id);
    // A reader started at this very position is the right one even before it has written a cue:
    // without this, every repeated call replaced a reader that was only just getting going, and
    // each replacement is another connection to a source that counts them.
    // Within a second of where it began is the same position: the offset arrives rounded through
    // one path and exact through another, and a hair of difference must not cost a connection.
    const sameStart = current !== undefined && Math.abs(offset - current.start) < 1;
    if (current && current.track === track && (sameStart || (offset >= current.start && offset <= current.coverage))) {
      this.keepAhead(current, id, offset);
      return current.revision;
    }
    const previous = current;
    previous?.controller.abort();
    const revision = randomUUID();
    const start = Math.max(0, offset);
    // A replacement that never launched still stands for the reader it was waiting on: the next
    // seek must wait for that one too, or two readers hold the source at once.
    const letGo = previous
      ? previous.done.then(() => rm(previous.file, { force: true })).catch(() => undefined)
      : Promise.resolve();
    const job: Job = {
      revision, track, start, file: path.join(directory, `sidecar-${revision}.${styled ? "ass" : "vtt"}`),
      directory, args, styled, controller: new AbortController(), done: letGo,
      running: false, started: false, complete: false, served: false, coverage: -Infinity, reach: -Infinity, failures: 0, waitUntil: 0,
      observedBytes: 0, pending: Buffer.alloc(0), observation: Promise.resolve(), fileGeneration: 0,
    };
    this.jobs.set(id, job);
    void (async () => {
      await letGo;
      if (this.jobs.get(id) !== job) return;
      this.launch(id, job, start, false);
    })();
    return revision;
  }

  private launch(id: string, job: Job, from: number, append: boolean, why: "new" | "catching up" | "again" = append ? "catching up" : "new") {
    // This burst's own signal: a pause gives the job a fresh one for the next burst, and
    // reading the job's current signal here would make a paused reader look finished.
    const { signal } = job.controller;
    // A read that was already on its way must not start a reader for a session that has since
    // been closed: its FFmpeg would outlive the media it reads and hammer a revoked source.
    // And one burst at a time: two callers that both found the job before it had started would
    // otherwise run two FFmpegs over the same file, truncating what the other has written.
    if (job.running || signal.aborted || this.jobs.get(id) !== job || this.released.has(id)) return;
    job.running = true;
    job.started = true;
    if (!append) this.forgetFile(job);
    log("INFO", "Reading embedded subtitles", { id, track: job.track, from: Math.round(from), why });
    const startedAt = Date.now();
    job.done = (async () => {
      try {
        await mkdir(job.directory, { recursive: true });
        if (!job.styled) await this.readPlain(job, from, append, signal);
        else if (await this.readStyled(id, job, job.styled, from, append, signal) === "too large") {
          await this.leaveStyling(id, job);
          await this.readPlain(job, job.start, false, signal);
        }
        if (!signal.aborted) {
          job.failures = 0;
          job.complete = true;
          job.coverage = Infinity;
          job.reach = Infinity;
          log("INFO", "Embedded subtitles read to the end", { id, track: job.track, seconds: Math.round((Date.now() - startedAt) / 1000) });
        }
      } catch (error) {
        if (!signal.aborted) {
          job.failures += 1;
          const wait = Math.min(SIDECAR_RETRY_MS * job.failures, SIDECAR_RETRY_MAX_MS);
          job.waitUntil = Date.now() + wait;
          this.failed(id, error);
          log("INFO", "Leaving the source alone before reading subtitles again", { id, track: job.track, failures: job.failures, seconds: Math.round(wait / 1000) });
        }
      } finally {
        job.running = false;
        if (!job.complete) log("DEBUG", "The subtitle reader stopped", { id, track: job.track, ended: signal.aborted ? "it was told to" : "the reader ended by itself", coverage: Math.round(job.coverage) });
      }
    })();
  }

  /** The burst writes the file from scratch: what was observed of the old one no longer holds. */
  private forgetFile(job: Job) {
    job.fileGeneration += 1;
    job.coverage = -Infinity;
    job.reach = -Infinity;
    job.observedBytes = 0;
    job.pending = Buffer.alloc(0);
  }

  private async readPlain(job: Job, from: number, append: boolean, signal: AbortSignal) {
    const input = await job.args(from, false);
    if (!signal.aborted) await this.run([...input, "-f", "webvtt", "pipe:1"], job.file, append, signal);
  }

  /** The same reader goes on with plain text, and so does every later one of this track. */
  private async leaveStyling(id: string, job: Job) {
    log("INFO", "The ASS track is too large to be styled, reading it as plain text", { id, track: job.track });
    this.tooLarge.set(id, (this.tooLarge.get(id) ?? new Set()).add(job.track));
    const styledFile = job.file;
    job.styled = undefined;
    job.file = path.join(job.directory, `sidecar-${job.revision}.vtt`);
    this.forgetFile(job);
    await rm(styledFile, { force: true }).catch(() => undefined);
  }

  private async readStyled(id: string, job: Job, styled: StyledRead, from: number, append: boolean, signal: AbortSignal): Promise<"read" | "too large"> {
    const overlapped = append ? Math.max(job.start, from - STYLED_OVERLAP_S) : from;
    const written = append ? await this.cutToWholeLines(job) : undefined;
    const fonts = await this.fontOptions(id, job.directory, styled.fonts);
    const input = await job.args(overlapped, true);
    if (signal.aborted) return "read";
    try {
      await this.run([...fonts, ...input, "-f", "ass", "-ignore_readorder", "1", "pipe:1"], job.file, append, signal, () => assLines(written));
      return "read";
    } catch (error) {
      if (error instanceof AssTooLarge && !signal.aborted) return "too large";
      // FFmpeg that cannot write a font ends without a single subtitle; the next one goes without.
      if (fonts.length && !signal.aborted && !(await this.fontsReady(id, styled.fonts))) this.fontFolders.set(id, undefined);
      throw error;
    }
  }

  /** A burst that was stopped can end inside a line, and the next one would continue it. */
  private async cutToWholeLines(job: Job): Promise<Buffer> {
    const bytes = await readFile(job.file).catch(() => Buffer.alloc(0));
    const whole = wholeLines(bytes);
    if (whole.length < bytes.length) await truncate(job.file, whole.length);
    job.fileGeneration += 1;
    job.observedBytes = whole.length;
    job.pending = Buffer.alloc(0);
    return whole;
  }

  /** FFmpeg refuses to write over an attachment and then ends without subtitles, so fonts are
   *  asked for once, and into a new folder when a burst was stopped before it had them all. */
  private async fontOptions(id: string, directory: string, fonts: readonly FontAttachment[]): Promise<string[]> {
    if (!fonts.length || (this.fontFolders.has(id) && this.fontFolders.get(id) === undefined)) return [];
    if (await this.fontsReady(id, fonts)) return [];
    const unfinished = this.fontFolders.get(id);
    if (unfinished) await rm(unfinished, { recursive: true, force: true }).catch(() => undefined);
    const folder = path.join(directory, `fonts-${randomUUID()}`);
    await mkdir(folder, { recursive: true });
    this.fontFolders.set(id, folder);
    return dumpFonts(folder, fonts);
  }

  private async fontsReady(id: string, fonts: readonly FontAttachment[]): Promise<boolean> {
    const folder = this.fontFolders.get(id);
    return folder !== undefined && await fontsWritten(folder, fonts);
  }

  /** One of the fonts written for a session, by its place in the list its reader was given. */
  async font(id: string, index: number): Promise<{ file: string; size: number } | undefined> {
    const font = this.jobs.get(id)?.styled?.fonts[index];
    const folder = this.fontFolders.get(id);
    return font && folder ? writtenFont(folder, font) : undefined;
  }

  /** The reader runs in bursts: it fills the cues a quarter of an hour ahead and then
   *  releases the source, so a seek or a track switch has a connection to open. */
  private keepAhead(job: Job, id: string, offset: number) {
    // A job that has not started is already on its way: it waits for the reader it replaced to
    // let go of the source. Starting it here would defeat that wait and could double the read.
    if (!job.started || this.released.has(id) || job.complete || Date.now() < job.waitUntil) return;
    if (job.running && job.coverage >= offset + SIDECAR_AHEAD_S) { void this.pause(job); return; }
    if (!job.running && job.coverage < offset + SIDECAR_RESUME_LEAD_S) {
      const from = Number.isFinite(job.coverage) ? Math.max(job.start, job.coverage) : job.start;
      this.launch(id, job, from, Number.isFinite(job.coverage), Number.isFinite(job.coverage) ? "catching up" : "again");
    }
  }

  /** Stops the FFmpeg but keeps the cues it found, so reading can pick up where it left off. */
  private async pause(job: Job) {
    const stopping = job.controller;
    stopping.abort();
    await job.done;
    if (job.controller === stopping) job.controller = new AbortController();
  }

  revision(id: string) { return this.jobs.get(id)?.revision; }

  private advance(job: Job, reach: Reach) {
    job.coverage = Math.max(job.coverage, reach.start);
    job.reach = Math.max(job.reach, reach.end);
  }

  /** Answers whether the file could be read; a missing or half-created one is not published yet. */
  private observe(job: Job): Promise<boolean> {
    const observing = job.observation.then(async () => {
      const generation = job.fileGeneration;
      try {
        let appended = await this.io.readFrom(job.file, job.observedBytes);
        if (generation !== job.fileGeneration) return true;
        if (appended.size < job.observedBytes) {
          job.observedBytes = 0;
          job.pending = Buffer.alloc(0);
          job.coverage = -Infinity;
          job.reach = -Infinity;
          appended = await this.io.readFrom(job.file, 0);
        }
        if (generation !== job.fileGeneration) return true;
        if (!appended.bytes.length) return true;
        job.observedBytes += appended.bytes.length;
        const buffered = Buffer.concat([job.pending, appended.bytes]);
        if (job.styled) {
          const lines = wholeLines(buffered);
          this.advance(job, assReach(lines.toString("utf8")));
          job.pending = Buffer.from(buffered.subarray(lines.length));
          return true;
        }
        let consumed = 0;
        for (;;) {
          const at = buffered.indexOf("\n\n", consumed);
          if (at < 0) break;
          this.advance(job, upTo(this.io.vttBlockCoverage(buffered.subarray(consumed, at).toString("utf8"))));
          consumed = at + 2;
        }
        job.pending = Buffer.from(buffered.subarray(consumed));
        return true;
      } catch {
        // A missing or half-created file is simply not published yet.
        return false;
      }
    });
    job.observation = observing.then(() => undefined, () => undefined);
    return observing;
  }

  async readiness(id: string, revision: string | undefined, offset: number, position: number | null = offset): Promise<SidecarReadinessState> {
    const job = this.jobs.get(id);
    if (!job) return { state: "not-ready" };
    if (revision !== undefined && job.revision !== revision) return { state: "retired" };
    // As the full read: a file that could not be read moves nothing, and a complete one needs no reader.
    const observed = job.complete ? false : await this.observe(job);
    if (observed && !job.complete && position !== null) this.keepAhead(job, id, position);
    if (job.complete) return { state: "ready", complete: true, coverage: Infinity };
    if (job.reach < offset + SIDECAR_LEAD_S) {
      log("DEBUG", "Embedded subtitles are still behind the picture", { id, wanted: Math.round(offset + SIDECAR_LEAD_S), reached: Math.round(job.reach) });
      return { state: "not-ready" };
    }
    return { state: "ready", complete: false, coverage: job.coverage };
  }

  /** `original` asks for the ASS text itself, with the source's own times; an ASS track is
   *  otherwise turned into WebVTT here, so both forms always say the same. */
  async readState(id: string, revision: string | undefined, offset: number, delay = 0, position: number | null = offset, original = false): Promise<SidecarReadState> {
    const job = this.jobs.get(id);
    if (!job || (original && !job.styled)) return { state: "not-ready" };
    if (revision !== undefined && job.revision !== revision) return { state: "retired" };
    // Taken before the file is read. A reader that finishes while this read is in flight
    // rewrites the file, and a file caught mid-rewrite is empty: read afterwards, that
    // becomes an empty track the player is told is the whole of it and never asks for again.
    const complete = job.complete;
    const generation = job.fileGeneration;
    let raw: string;
    try { raw = await this.io.readFull(job.file); } catch { return { state: "not-ready" }; }
    const text = complete ? raw : job.styled ? raw.slice(0, raw.lastIndexOf("\n") + 1) : this.io.completeVttBlocks(raw);
    const reach = complete ? upTo(Infinity) : job.styled ? assReach(text) : upTo(this.io.vttCoverage(text));
    if (!complete) {
      // The file only grows within one generation, so a slow read that started before a probe
      // saw newer blocks must not pull the coverage back; a read of a rewritten file is stale.
      if (generation === job.fileGeneration) this.advance(job, reach);
      if (position !== null) this.keepAhead(job, id, position);
      if (reach.end < offset + SIDECAR_LEAD_S) {
        // The one line that says why a film is playing without subtitles.
        log("DEBUG", "Embedded subtitles are still behind the picture", { id, wanted: Math.round(offset + SIDECAR_LEAD_S), reached: Math.round(reach.end) });
        return { state: "not-ready" };
      }
    }
    if (!job.served) {
      job.served = true;
      const first = job.styled ? undefined : text.split(/\n\n+/).find((block) => block.includes("-->"))?.split("\n")[0];
      log("INFO", "Embedded subtitles reached the player", { id, track: job.track, complete, from: Math.round(offset), delay, first });
    }
    // The delay is the viewer's own correction: a positive one holds the cues back.
    if (original) return { state: "ready", text, complete, coverage: reach.start };
    const plain = job.styled ? assToWebVtt(text) : text;
    const shift = offset - delay;
    const shifted = shift !== 0 ? this.io.shiftVtt(plain, shift) : plain;
    return { state: "ready", text: shifted, complete, coverage: reach.start };
  }

  /** The cues are written with source timestamps, so they are shifted to the playing
   *  generation here rather than extracted again for every position. */
  async read(id: string, revision: string | undefined, offset: number, delay = 0, position: number | null = offset): Promise<{ text: string; complete: boolean; coverage: number } | undefined> {
    const result = await this.readState(id, revision, offset, delay, position);
    return result.state === "ready" ? result : undefined;
  }

  /** Lets go of the source without losing the cues, for a conversion that needs to open it. */
  async release(id: string) {
    this.released.add(id);
    const job = this.jobs.get(id);
    if (job?.running) await this.pause(job);
  }

  /** `closing` when the whole session ends; its fonts outlive a track switched off and on. */
  async stop(id: string, closing = false) {
    this.released.delete(id);
    const job = this.jobs.get(id);
    if (job) {
      this.jobs.delete(id);
      job.controller.abort();
      await job.done;
      await rm(job.file, { force: true }).catch(() => undefined);
    }
    // Only now: a reader that was just starting has written its folder down.
    if (closing && !this.jobs.has(id)) {
      this.fontFolders.delete(id);
      this.tooLarge.delete(id);
    }
  }
}
