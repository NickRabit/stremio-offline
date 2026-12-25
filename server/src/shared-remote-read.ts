/** Safari reads a progressive film in pieces. It drops its request after a few megabytes and asks
 *  again from about where it stopped, every second or two, and at a seek it sends one or two
 *  64 KiB probes beside the main read. Proxied, every piece was a new request to a host that is
 *  slow to its first byte and counts connections, while Chrome kept one request open. Here one
 *  read of the source serves them all: a request that starts inside what the read still holds, or
 *  a little ahead of it, is answered from it, and the read outlives a request that leaves for a
 *  few seconds. A request anywhere else gets a read of its own, and the reads nobody follows any
 *  more are closed first, so a seek never competes with the place it left. */

import { compatible, lateGeneration, merged, type SourceIdentity } from "./source-identity.js";

/** The read could not be shared: the source answered with something other than the part of the
 *  file that was asked for, or the request that opened it went away first. */
export class SharedReadUnusable extends Error {
  constructor() { super("The source read cannot be shared."); }
}

/** The next byte waits on another reader that has stopped taking its own (see `SharedRead.read`). */
export class SharedReadHeld extends Error {
  constructor() { super("Another reader holds the shared source read back."); }
}

/** The source turned a pick-up away because it is still busy with another connection. */
export class SourceBusy extends Error {
  constructor() { super("The source is busy with another connection."); }
}

export interface SharedReadAnswer {
  /** The whole file's length. */
  size: number;
  /** False when `size` may only echo the end of a bounded range asked for: the read then ends at
   *  `end`, but nothing says the file does, so it answers nothing past it. */
  sizeTold?: boolean;
  /** The total the source answered with when it only echoed the range asked for and `size` is the
   *  size known before: a pick-up of the same bounded range echoes it again. */
  echoedTotal?: number;
  /** The last byte the source will hand over on this read. */
  end: number;
  contentType: string | undefined;
  /** Which version of the file the source answered with (see source-identity). */
  identity?: SourceIdentity;
  /** The validators of the version it was read under, when its answer carried none: it leaves with
   *  that version, and what continues it must be of it (see source-identity `inherited`). */
  generation?: SourceIdentity;
}

/** What an answer for this read says of the file, with a total that echoes the read's range read
 *  as the size known (see `echoedTotal`). */
export const asAnswered = (answer: SharedReadAnswer, identity: SourceIdentity): SourceIdentity =>
  answer.echoedTotal !== undefined && identity.size === answer.echoedTotal ? { ...identity, size: answer.size } : identity;

/** Every validator the read is held to: its own, and those of the version it was read under. */
export const versionOf = (answer: SharedReadAnswer): SourceIdentity => merged(answer.identity, answer.generation);

/** Kept bytes handed to one request (see SharedRemoteReads.pinned): views of the read's own
 *  chunks, counted against the budget for kept starts until `release` -- the read may close
 *  meanwhile, and the views keep its bytes alive. */
export interface KeptStart { parts: Buffer[]; length: number; end: number; answer: SharedReadAnswer; release: () => void }

/** The largest piece handed to a request at once: a reader inside a long kept start would
 *  otherwise get it as one copy. */
const MAX_PIECE = 1024 * 1024;
const SHARED_PIECE = 128 * 1024;

/** Counts the breaks of one transfer that come close together. A host may drop a connection every
 *  few minutes for the whole length of a film; each is a new hiccup as long as bytes came in
 *  between, and only a host that keeps breaking runs out of pick-ups. */
export const breakCounter = () => {
  let count = 0;
  let at = 0;
  let reached = -1;
  return (position: number): number => {
    const now = Date.now();
    if (now - at > 30_000 && position > reached) count = 0;
    at = now;
    reached = position;
    return ++count;
  };
};

/** Asks the source again from `from` after the transfer broke off, or -- `resumed` -- once a
 *  read that let go of its source while nobody followed it is wanted again. */
export type ReopenSource = (from: number, signal: AbortSignal, resumed?: boolean) => Promise<AsyncIterable<Uint8Array>>;

/** Where a request stands in the read, and the last byte it wants (the end of the file unless given). */
export interface SharedReader { position: number; until?: number; movedAt?: number }

export interface SharedReadLimits {
  /** Bytes kept behind the slowest reader: what a dropped request had in flight is asked for again. */
  tail: number;
  /** Bytes read ahead of the slowest reader before the source is left waiting. */
  ahead: number;
  /** How far past what has arrived a request may start and still wait for this read. */
  joinAhead: number;
  /** How long a read nobody follows is kept for the next request. */
  idleMs: number;
  /** Reads held at once, across every film. */
  maxReads: number;
  /** How long the source may send nothing, while it is not held back, before a new request
   *  stops waiting on this read and goes to the source on its own. */
  staleMs: number;
  /** How long the source may send nothing before the transfer is dropped and asked again. */
  silentMs: number;
  /** How long the slowest reader must have taken nothing before another one gives up on it: a
   *  player whose buffer is full pauses for a second or two and then reads on. */
  stillMs?: number;
  /** How long a read that gave its connection up for another request keeps asking a busy source. */
  busyMs?: number;
  /** Bytes kept from where a WebKit player's read began, however far its readers move on:
   *  Safari reads ahead at network speed while it still asks for the 64 KiB blocks around where
   *  it landed. Other players' reads keep nothing (see SharedReadOptions). */
  pin: number;
  /** Kept bytes out to requests at once (see KeptStart); past it, a request asks the source. */
  keptOut?: number;
}

export const SHARED_READ_LIMITS: SharedReadLimits = {
  tail: 4 * 1024 * 1024,
  ahead: 8 * 1024 * 1024,
  joinAhead: 1024 * 1024,
  idleMs: 5_000,
  maxReads: 4,
  staleMs: 2_000,
  silentMs: 10_000,
  pin: 12 * 1024 * 1024,
  keptOut: 24 * 1024 * 1024,
  stillMs: 3_000,
  busyMs: 60_000,
};

export interface SharedReadOptions {
  /** Bytes kept from where the read begins; the limits' `pin` unless given. */
  pin?: number;
  /** The last byte the source is asked for; the end of the file unless given. */
  end?: number;
}

export class SharedRead {
  readonly controller = new AbortController();
  readonly ready: Promise<SharedReadAnswer>;
  readonly readers = new Set<SharedReader>();
  answer: SharedReadAnswer | undefined;
  /** First byte still held. */
  base: number;
  /** One past the last byte that has arrived. */
  filled: number;
  failed: unknown;
  closed = false;
  /** A fresher answer showed another version of the file: the read serves the requests it has, and
   *  no new one. */
  retired = false;
  /** The read let go of its source for a new read of the same film, and asks again from where it
   *  stopped once a request wants more than it holds: a host that counts connections would
   *  otherwise refuse the new one while this sits waiting for a reader that may never come. */
  suspended = false;
  private source: { destroy?: (error?: Error) => void } | undefined;
  /** Counts the times the read let go, so a resume that a newer one overtook drops what it got. */
  private suspensions = 0;
  /** It let go for a request that is being served right now, not for one that had gone. */
  private gaveWay = false;
  private resuming = false;
  /** Stops a request to the source still waiting for its answer when the read lets go. */
  private asking: AbortController | undefined;
  private chunks: Buffer[] = [];
  /** The first `pin` bytes of the read, from `start` through `headEnd`. */
  private head: Buffer[] = [];
  private headEnd: number;
  /** When the last reader left, for choosing which idle read gives up its slot. */
  idleSince = 0;
  private lastPosition: number;
  private lastArrival = Date.now();
  private waiting = new Set<() => void>();
  private idle: ReturnType<typeof setTimeout> | undefined;
  private settle!: { resolve: (answer: SharedReadAnswer) => void; reject: (error: unknown) => void };

  constructor(
    readonly key: string, readonly start: number, private readonly limits: SharedReadLimits, private readonly released: (read: SharedRead) => void,
    private readonly pin = limits.pin, private readonly plannedEnd?: number,
  ) {
    this.base = start;
    this.filled = start;
    this.headEnd = start;
    this.lastPosition = start;
    this.ready = new Promise((resolve, reject) => { this.settle = { resolve, reject }; });
    this.ready.catch(() => undefined);
  }

  /** Whether a request for `offset` through `end` (or on) can be answered from this read. */
  covers(offset: number, end?: number, current?: SourceIdentity): boolean {
    if (this.closed || this.failed !== undefined || this.retired) return false;
    if (this.answer && !compatible(versionOf(this.answer), current)) return false;
    // A read that stops before the request does cannot answer it: it would wait, and then find it
    // has to go to the source anyway. Before the source answers, judged on what it was asked for.
    const wanted = end ?? Number.POSITIVE_INFINITY;
    if (this.answer) {
      if (offset > this.answer.end) return false;
      if (wanted > this.answer.end && (this.answer.end < this.answer.size - 1 || this.answer.sizeTold === false)) return false;
    } else if (this.plannedEnd !== undefined && wanted > this.plannedEnd) return false;
    // A request whose bytes are all here needs nothing more from the source.
    const resident = end !== undefined && end < this.filled && this.holds(offset) && (offset >= this.base || end < this.headEnd);
    const complete = this.answer !== undefined && this.filled > this.answer.end;
    // A source that has stopped sending, though nobody holds it back, is no place to wait.
    if (!resident && !complete && !this.suspended && this.answer && this.filled - this.floor() < this.limits.ahead && Date.now() - this.lastArrival > this.limits.staleMs) return false;
    if (offset > this.filled + this.limits.joinAhead) return false;
    if (offset >= this.base) return true;
    // Inside the kept blocks, but past them the bytes are gone: only a request that ends inside
    // them, or a read that is still whole from there on, can be answered.
    return offset >= this.start && offset < this.headEnd && ((end !== undefined && end < this.headEnd) || this.base <= this.headEnd);
  }

  /** The kept bytes from `offset` to where they end, when the bytes after them are gone: what a
   *  request starting there can be handed at once while the rest is asked for from the source
   *  (see SharedRemoteReads.pinned). Copied now, so a read that closes meanwhile takes nothing
   *  with it. */
  pinnedFrom(offset: number): { parts: Buffer[]; length: number; end: number; answer: SharedReadAnswer } | undefined {
    if (!this.answer || this.closed || this.failed !== undefined || this.retired) return undefined;
    if (offset < this.start || offset >= this.headEnd || this.base <= this.headEnd) return undefined;
    // Views, not a copy: the kept chunks are never changed, only let go of.
    const parts = this.parts(this.head, this.start, offset, this.headEnd);
    const length = parts.reduce((sum, part) => sum + part.length, 0);
    if (length !== this.headEnd - offset) return undefined;
    return { parts, length, end: this.headEnd, answer: this.answer };
  }

  /** Whether the byte at `offset` is still here, or is still to come. */
  holds(offset: number): boolean {
    return offset >= this.base || (offset >= this.start && offset < this.headEnd);
  }

  /** Whether every byte from `offset` through `end` is here already. */
  has(offset: number, end?: number): boolean {
    const last = end ?? this.answer?.end;
    return last !== undefined && last < this.filled && this.holds(offset) && (offset >= this.base || last < this.headEnd);
  }

  attach(position: number, until?: number): SharedReader {
    if (this.idle) { clearTimeout(this.idle); this.idle = undefined; }
    const reader: SharedReader = { position, until, movedAt: Date.now() };
    this.readers.add(reader);
    // A source held back for a reader that has gone may move on now that this one sets the floor.
    this.notify();
    return reader;
  }

  detach(reader: SharedReader): void {
    if (!this.readers.delete(reader)) return;
    if (!this.readers.size) {
      this.lastPosition = reader.position;
      this.idleSince = Date.now();
      if (this.failed !== undefined) this.close();
      else if (!this.closed) {
        this.idle = setTimeout(() => this.close(), this.limits.idleMs);
        this.idle.unref?.();
      }
    }
    this.notify();
  }

  /** Whether the source waits for the slowest reader to move on. */
  get heldBack(): boolean {
    return this.readers.size > 0 && this.answer !== undefined && this.filled <= this.answer.end && this.filled - this.floor() > this.limits.ahead;
  }

  /** Lets go of the source while nobody follows the read, or while a reader that has stopped
   *  holds it back; what it holds stays. */
  suspend(): boolean {
    if (this.closed || (this.readers.size && !this.heldBack) || !this.answer || this.filled > this.answer.end) return false;
    this.gaveWay = this.readers.size > 0;
    if (this.suspended && !this.resuming) return false;
    this.suspended = true;
    this.suspensions += 1;
    this.asking?.abort();
    // Without an error: a body nobody iterates yet would raise it unheard.
    this.source?.destroy?.();
    this.notify();
    return true;
  }

  /** Hands the source's answer over; the read keeps pouring it in until it is closed. */
  feed(body: AsyncIterable<Uint8Array>, answer: SharedReadAnswer, reopen: ReopenSource, resumes: number): void {
    if (this.closed) return;
    this.answer = answer;
    this.settle.resolve(answer);
    void this.pour(body, reopen, resumes);
  }

  /** The read will not be fed: whoever waits on it goes to the source on its own. */
  refuse(error: unknown = new SharedReadUnusable()): void {
    if (this.answer) return;
    this.settle.reject(error);
    this.close();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.idle) { clearTimeout(this.idle); this.idle = undefined; }
    if (!this.answer) this.settle.reject(new SharedReadUnusable());
    this.controller.abort();
    this.chunks = [];
    this.head = [];
    this.headEnd = this.start;
    this.base = this.filled;
    this.released(this);
    this.notify();
  }

  /** Small pieces while requests share the read: how often a slow player takes one is what tells
   *  it from a player that has stopped (see `stillMs`). */
  private piece(): number {
    return this.readers.size > 1 ? SHARED_PIECE : MAX_PIECE;
  }

  private advance(reader: SharedReader, bytes: number): void {
    reader.position += bytes;
    reader.movedAt = Date.now();
    this.notify();
  }

  /** When the slowest reader last took anything. */
  private stoodSince(): number {
    const lowest = this.floor();
    let since = 0;
    for (const reader of this.readers) if (reader.position === lowest) since = Math.max(since, reader.movedAt ?? 0);
    return since;
  }

  /** The bytes from the reader's position through `last`, as they arrive. With `heldMs`, a reader
   *  kept waiting that long by another one gets SharedReadHeld: Kodi leaves its first read open and
   *  unread while it waits for a second one further on, and neither would ever move. */
  async *read(reader: SharedReader, last: number, heldMs?: number): AsyncGenerator<Buffer> {
    let heldSince: number | undefined;
    while (reader.position <= last) {
      // The request went away while it waited; detach() woke it to say so.
      if (!this.readers.has(reader)) return;
      if (this.closed) throw new Error("The shared source read was closed.");
      if (reader.position < this.base) {
        if (reader.position < this.start || reader.position >= this.headEnd) throw new Error("The shared source read moved past this reader.");
        const piece = this.cut(this.head, this.start, reader.position, Math.min(this.headEnd, last + 1, reader.position + this.piece()));
        this.advance(reader, piece.length);
        heldSince = undefined;
        yield piece;
        continue;
      }
      if (reader.position < this.filled) {
        const piece = this.slice(reader.position, Math.min(this.filled, last + 1, reader.position + this.piece()));
        this.advance(reader, piece.length);
        heldSince = undefined;
        yield piece;
        continue;
      }
      if (this.failed !== undefined) throw this.failed;
      if (heldMs === undefined || !this.heldBack) {
        heldSince = undefined;
        await new Promise<void>((resolve) => { this.waiting.add(resolve); });
        continue;
      }
      heldSince ??= Date.now();
      const left = Math.max(heldSince + heldMs, this.stoodSince() + (this.limits.stillMs ?? 0)) - Date.now();
      if (left <= 0) throw new SharedReadHeld();
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => { this.waiting.delete(done); resolve(); }, left);
        const done = () => { clearTimeout(timer); resolve(); };
        this.waiting.add(done);
      });
    }
  }

  get held(): number { return this.filled - this.base + (this.base > this.start ? Math.min(this.headEnd, this.base) - this.start : 0); }

  private async pour(body: AsyncIterable<Uint8Array>, reopen: ReopenSource, resumes: number): Promise<void> {
    const end = this.answer!.end;
    let source = body;
    let silent: ReturnType<typeof setTimeout> | undefined;
    const quiet = () => { if (silent) { clearTimeout(silent); silent = undefined; } };
    // A transfer that stops sending mid-body would otherwise hold its readers until the
    // HTTP client's own body timeout, minutes later; dropping it hands it to the resume below.
    const watch = () => {
      quiet();
      const current = source as { destroy?: (error?: Error) => void };
      this.source = current;
      if (typeof current.destroy !== "function") return;
      silent = setTimeout(() => current.destroy!(new Error("The source stopped sending.")), this.limits.silentMs);
      silent.unref?.();
    };
    try {
      await this.pourFrom(() => source, (next) => { source = next; }, watch, quiet, end, reopen, resumes);
    } finally {
      quiet();
    }
  }

  private async pourFrom(
    current: () => AsyncIterable<Uint8Array>, replace: (next: AsyncIterable<Uint8Array>) => void,
    watch: () => void, quiet: () => void, end: number, reopen: ReopenSource, resumes: number,
  ): Promise<void> {
    const broken = breakCounter();
    let busySince = 0;
    let busyWait = 0;
    for (;;) {
      try {
        watch();
        for await (const chunk of current()) {
          quiet();
          this.lastArrival = Date.now();
          if (this.closed) return;
          // Let go of while a resume was under way: leaving the loop ends this transfer too.
          if (this.suspended) throw new Error("The shared read let go of its source.");
          const piece = Buffer.from(chunk.buffer, chunk.byteOffset, Math.min(chunk.byteLength, end + 1 - this.filled));
          if (piece.length) {
            const headRoom = this.start + this.pin - this.headEnd;
            if (headRoom > 0 && this.headEnd === this.filled) {
              // A copy: a view would keep the whole of the source's chunk alive after it is trimmed.
              const kept = Buffer.from(piece.subarray(0, headRoom));
              this.head.push(kept);
              this.headEnd += kept.length;
            }
            this.chunks.push(piece);
            this.filled += piece.length;
            this.trim();
            this.notify();
          }
          if (this.filled > end) return;
          while (!this.closed && !this.suspended && this.filled - this.floor() > this.limits.ahead) {
            await new Promise<void>((resolve) => { this.waiting.add(resolve); });
          }
          if (this.closed) return;
          this.lastArrival = Date.now();
          watch();
        }
        if (this.closed) return;
        throw new Error("The source ended the transfer early.");
      } catch (error) {
        if (this.closed) return;
        if (this.suspended) {
          quiet();
          // Asked again only once a request wants more than is here.
          while (!this.closed && (!this.wanted() || this.heldBack)) {
            busySince = 0;
            busyWait = 0;
            await new Promise<void>((resolve) => { this.waiting.add(resolve); });
          }
          if (this.closed) return;
          const mark = this.suspensions;
          let next: AsyncIterable<Uint8Array>;
          this.resuming = true;
          const asking = new AbortController();
          this.asking = asking;
          try { next = await reopen(this.filled, AbortSignal.any([this.controller.signal, asking.signal]), true); }
          catch (refused) {
            if (this.closed) return;
            // Let go of again before the source answered: back to waiting, not a failure.
            if (this.suspensions !== mark) continue;
            // The request it gave way to may still hold the source's only connection.
            if (this.gaveWay && refused instanceof SourceBusy) {
              busySince ||= Date.now();
              busyWait = Math.min(busyWait * 2 || 250, 5_000);
              if (Date.now() + busyWait - busySince <= (this.limits.busyMs ?? 0)) {
                await this.pause(busyWait);
                continue;
              }
            }
            this.fail(refused);
            return;
          }
          finally { this.resuming = false; this.asking = undefined; }
          busySince = 0;
          busyWait = 0;
          // Let go of again while it waited for the source, or nobody wants it any more.
          if (this.closed || this.suspensions !== mark || !this.wanted()) {
            (next as { destroy?: (error?: Error) => void }).destroy?.();
            if (this.closed) return;
            continue;
          }
          replace(next);
          this.suspended = false;
          this.lastArrival = Date.now();
          continue;
        }
        if (broken(this.filled) > resumes) return this.fail(error);
        quiet();
        const mark = this.suspensions;
        const asking = new AbortController();
        this.asking = asking;
        try { replace(await reopen(this.filled, AbortSignal.any([this.controller.signal, asking.signal]))); }
        catch (refused) {
          if (this.closed) return;
          if (this.suspensions !== mark) continue;
          this.fail(refused);
          return;
        }
        finally { this.asking = undefined; }
      }
    }
  }

  /** Waits `ms`, or until the read closes. */
  private pause(ms: number): Promise<void> {
    const { signal } = this.controller;
    return new Promise((resolve) => {
      const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
      const timer = setTimeout(done, ms);
      timer.unref?.();
      signal.addEventListener("abort", done);
    });
  }

  /** Whether a request following the read wants bytes that have not arrived. */
  private wanted(): boolean {
    for (const reader of this.readers) if ((reader.until ?? Number.POSITIVE_INFINITY) >= this.filled) return true;
    return false;
  }

  private fail(error: unknown): void {
    // It keeps its slot until its last reader has gone: the bytes it holds are still memory.
    this.failed = error;
    this.notify();
    if (!this.readers.size) this.close();
  }

  private floor(): number {
    if (!this.readers.size) return this.lastPosition;
    let lowest = Number.POSITIVE_INFINITY;
    for (const reader of this.readers) lowest = Math.min(lowest, reader.position);
    return lowest;
  }

  private trim(): void {
    const keepFrom = this.floor() - this.limits.tail;
    while (this.chunks.length && this.base + this.chunks[0]!.length <= keepFrom) {
      this.base += this.chunks[0]!.length;
      this.chunks.shift();
    }
  }

  private slice(from: number, until: number): Buffer {
    return this.cut(this.chunks, this.base, from, until);
  }

  private cut(chunks: Buffer[], first: number, from: number, until: number): Buffer {
    const parts = this.parts(chunks, first, from, until);
    return parts.length === 1 ? parts[0]! : Buffer.concat(parts);
  }

  private parts(chunks: Buffer[], first: number, from: number, until: number): Buffer[] {
    const parts: Buffer[] = [];
    let offset = first;
    for (const chunk of chunks) {
      const chunkEnd = offset + chunk.length;
      if (chunkEnd > from && offset < until) parts.push(chunk.subarray(Math.max(0, from - offset), Math.min(chunk.length, until - offset)));
      offset = chunkEnd;
      if (offset >= until) break;
    }
    return parts;
  }

  private notify(): void {
    const waiting = [...this.waiting];
    this.waiting.clear();
    for (const resolve of waiting) resolve();
  }
}

export class SharedRemoteReads {
  private readonly reads = new Map<string, SharedRead[]>();
  private emptied: Array<() => void> = [];
  /** Kept bytes out to requests right now (see KeptStart). */
  private keptOut = 0;

  constructor(readonly limits: SharedReadLimits = SHARED_READ_LIMITS) {}

  /** Whether a read of `key` could answer a request for `offset` through `end`. */
  covers(key: string, offset: number, end?: number, current?: SourceIdentity): boolean {
    return (this.reads.get(key) ?? []).some((read) => read.covers(offset, end, current));
  }

  /** The source of `key` was first seen with a validator: reads from before it, with none of
   *  their own, leave with that version (see source-identity `inherited`). */
  stamp(key: string, known: SourceIdentity): void {
    for (const read of this.reads.get(key) ?? []) {
      if (read.answer) read.answer.generation = lateGeneration(read.answer.identity, read.answer.generation, known) ?? read.answer.generation;
    }
  }

  /** A fresh answer for `key` showed `identity`: reads of another version take no new request,
   *  and those nobody follows close. Returns how many it retired. */
  retire(key: string, identity: SourceIdentity): number {
    let retired = 0;
    for (const read of [...(this.reads.get(key) ?? [])]) {
      if (read.retired || !read.answer || compatible(versionOf(read.answer), identity)) continue;
      read.retired = true;
      retired += 1;
      if (!read.readers.size) read.close();
    }
    return retired;
  }

  /** The kept bytes a request for `offset` through `end` (or on) can start with, from the newest
   *  read of `key` whose kept start holds `offset` but whose bytes after it are gone: no read can
   *  answer the request whole (see `SharedRead.covers`), but these need not wait for the source. */
  pinned(key: string, offset: number, end?: number, current?: SourceIdentity): KeptStart | undefined {
    for (const read of [...(this.reads.get(key) ?? [])].reverse()) {
      const kept = read.pinnedFrom(offset);
      if (!kept) continue;
      if (!compatible(versionOf(kept.answer), current)) continue;
      // A request that ends inside the kept bytes is answered by the read itself.
      if (end !== undefined && end < kept.end) continue;
      if (kept.end > kept.answer.end || kept.end >= kept.answer.size) continue;
      // Nor past where a read ends whose total may only echo it (see SharedReadAnswer.sizeTold).
      if (kept.answer.sizeTold === false && (end === undefined || end > kept.answer.end)) continue;
      // Slow requests holding kept starts of reads that have closed could hold many of them.
      if (this.keptOut + kept.length > (this.limits.keptOut ?? Number.POSITIVE_INFINITY)) return undefined;
      this.keptOut += kept.length;
      let released = false;
      // The release holds only the count: a listener keeping it must not keep the bytes too.
      const { length } = kept;
      return { ...kept, release: () => { if (!released) { released = true; this.keptOut -= length; } } };
    }
    return undefined;
  }

  /** Kept bytes out to requests right now. */
  get keptOutBytes(): number { return this.keptOut; }

  /** A read of `key` that can answer a request starting at `offset`, with that request attached. */
  join(key: string, offset: number, end?: number, current?: SourceIdentity): { read: SharedRead; reader: SharedReader } | undefined {
    const covering = (this.reads.get(key) ?? []).filter((read) => read.covers(offset, end, current));
    const read = covering.find((candidate) => candidate.has(offset, end)) ?? covering.find((candidate) => !candidate.heldBack) ?? covering[0];
    if (!read) return undefined;
    // The others nobody follows let go first: this one may have to ask the source again.
    this.letGo(key, read);
    return { read, reader: read.attach(offset, end) };
  }

  /** Every read of `key` nobody follows, but `keep`, lets go of its source: a request is about to
   *  ask the source for something else (see `SharedRead.suspended`). */
  letGo(key: string, keep?: SharedRead): number {
    let letGone = 0;
    for (const read of this.reads.get(key) ?? []) {
      if (read === keep || read.readers.size) continue;
      if (read.suspend()) letGone += 1;
    }
    return letGone;
  }

  /** `letGo` for every read of one source; `key` also covers the reads named `key:…`. */
  letGoAll(key: string): number {
    let letGone = 0;
    for (const held of [...this.reads.keys()]) if (held === key || held.startsWith(`${key}:`)) letGone += this.letGo(held);
    return letGone;
  }

  /** A new read of `key` from `offset`, with the request that opens it attached at `readerAt`
   *  (where it asked to start; the read may begin a little earlier), or nothing when every slot
   *  is taken by a read somebody still follows. */
  open(key: string, offset: number, readerAt = offset, options: SharedReadOptions = {}): { read: SharedRead; reader: SharedReader } | undefined {
    // A read of the same film nobody follows lets go of its source first (see `suspended`).
    this.letGo(key);
    // A read nobody follows keeps its bytes for a moment -- Safari reads the start of a film
    // twice, and comes back to where it was -- and gives up its slot, the longest idle first,
    // only when a new read needs one. It reads at most `ahead` past where it was left, so it
    // does not compete with the new one for long.
    if (this.count >= this.limits.maxReads) {
      const idle = [...this.reads.values()].flat().filter((read) => !read.readers.size).sort((a, b) => a.idleSince - b.idleSince);
      for (const read of idle) { if (this.count < this.limits.maxReads) break; read.close(); }
    }
    if (this.count >= this.limits.maxReads) return undefined;
    const read = new SharedRead(key, offset, this.limits, (done) => this.release(done), options.pin ?? this.limits.pin, options.end);
    const list = this.reads.get(key) ?? [];
    list.push(read);
    this.reads.set(key, list);
    return { read, reader: read.attach(Math.max(offset, readerAt), options.end) };
  }

  /** Closes the reads of one source; `key` also covers the reads named `key:…`. */
  forget(key: string): void {
    for (const [held, list] of [...this.reads]) {
      if (held !== key && !held.startsWith(`${key}:`)) continue;
      for (const read of [...list]) read.close();
    }
  }

  /** Resolves once no read is held any more. */
  whenEmpty(): Promise<void> {
    if (!this.count) return Promise.resolve();
    return new Promise((resolve) => { this.emptied.push(resolve); });
  }

  get count(): number {
    let count = 0;
    for (const list of this.reads.values()) count += list.length;
    return count;
  }

  get held(): number {
    let bytes = 0;
    for (const list of this.reads.values()) for (const read of list) bytes += read.held;
    return bytes;
  }

  private release(read: SharedRead): void {
    const list = this.reads.get(read.key);
    const index = list?.indexOf(read) ?? -1;
    if (index < 0) return;
    list!.splice(index, 1);
    if (!list!.length) this.reads.delete(read.key);
    if (!this.count) for (const resolve of this.emptied.splice(0)) resolve();
  }
}
