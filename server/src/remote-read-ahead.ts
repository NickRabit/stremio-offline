/** FFmpeg opens a media-server original by jumping between the start and the end of the file --
 *  an OpenDML AVI keeps one 16-byte index entry near the start for every index chunk at the end --
 *  and every jump is a new request. One probe of such a film asked the media server 126 times.
 *  Reads are therefore taken from the media server in bounded blocks and kept for a while, so the
 *  jumps are answered from memory and the server is asked only for the blocks themselves. */

import { compatible, identityOf, merged, validated, type SourceIdentity } from "./source-identity.js";

export type OpenRange = (range: string, signal: AbortSignal) => Promise<Response>;

/** The media server refused the range itself; the route answers 416 with this content range. */
export class RangeNotSatisfiable extends Error {
  constructor(readonly contentRange: string | undefined) { super("The requested range is not satisfiable."); }
}

/** The media server answered with something that is not the bounded partial read that was asked
 *  for; the route falls back to an ordinary transfer. */
export class UnexpectedAnswer extends Error {}

/** The blocks already being read take the whole budget; the caller reads this one directly. */
export class ReadAheadFull extends Error {}

/** The block's answer came after a fresher answer showed another version of the file; its bytes
 *  are not served. The route falls back to an ordinary transfer. */
export class Superseded extends Error {}

export interface FillOptions {
  /** The requester's own abort: it stops waiting at once, and no longer claims the block. */
  signal?: AbortSignal;
  /** How long the body may send nothing before the block fails (reads nobody has asked for yet). */
  idleMs?: number;
  /** A read nobody waits on yet (the WebKit lead): its own request does not claim it, so a direct
   *  read of the same source takes the connection back even before the host answers (see yieldTo). */
  speculative?: boolean;
}

export interface ReadAheadBlock {
  readonly start: number;
  /** Exclusive end of the bytes this block will hold once its read completes. */
  end: number;
  size: number;
  /** Whether `size` can be told from an echo of the range asked for: a total that is just the
   *  end of the request plus one says nothing about the file. Only a told size is relied on. */
  sizeTold?: boolean;
  contentType: string | undefined;
  chunks: Buffer[];
  filled: number;
  done: boolean;
  failed?: unknown;
  at: number;
  wake: Set<() => void>;
  /** Who only waits to learn how the read ends (see `settled`): no reader, so no reason to keep it. */
  watchers?: Set<() => void>;
  /** Stopped for a direct read of the same source (see `yieldTo`): nothing the host did. */
  yielded?: boolean;
  /** Settles once the media server has answered the block's read; rejects when it refused it. */
  ready: Promise<void>;
  /** Stops the block's read; a block that is dropped is never read further. */
  stop: AbortController;
  /** Whether the block is still held here and its bytes still counted. */
  held: boolean;
  /** Where the host really answered from, after any redirect. */
  url: string;
  reader?: ReadableStreamDefaultReader<Uint8Array>;
  /** Who wants the block while it is still being read (see `release`). */
  users: Set<string>;
  /** Requests reading the block's bytes right now (see `yieldTo`). */
  readers?: number;
  /** Requests waiting on the block's answer or its end right now (see `yieldTo`). */
  claims?: number;
  /** What the answer itself said about the file's version (see source-identity). */
  identity?: SourceIdentity;
  /** The validators of the version the block was read under, when its own answer carried none:
   *  it leaves with that version, but nothing it said vouches for its bytes. */
  generation?: SourceIdentity;
  /** Whose request read it: a block whose version nothing vouches for serves only them. */
  owner?: string;
  /** When the source answered it (or was asked): blocks expire this long after, however often read. */
  born: number;
}

const CONTENT_RANGE = /^bytes (\d+)-(\d+)\/(\d+)$/;

export class RemoteReadAhead {
  private readonly blocks = new Map<string, ReadAheadBlock[]>();
  /** The version each source served last, and when it was established (see `observe`). */
  private readonly identities = new Map<string, { identity: SourceIdentity; seq: number; at: number }>();
  private seq = 0;
  private held = 0;

  constructor(
    readonly blockBytes = 1024 * 1024,
    private readonly total = 64 * 1024 * 1024,
    private readonly ttlMs = 10 * 60_000,
    private readonly fillTimeoutMs = 30_000,
    private readonly now = () => Date.now(),
  ) {}

  /** Whether a block held here, or still being read, reaches over any byte from `from` to `to` --
   *  one `user` may be served from (see `find`). */
  overlaps(key: string, from: number, to: number, user?: string): boolean {
    return (this.blocks.get(key) ?? []).some((block) => block.failed === undefined && block.start <= to && block.end > from
      && this.now() - block.born <= this.ttlMs && (user === undefined || this.servesTo(block, user)));
  }

  /** The size of the file the blocks of `key` say they belong to, when one has been read. */
  sizeOf(key: string): number | undefined {
    // Only blocks still within their time count -- an address reused for another file after the
    // old blocks expired is not held to the old size -- and only a total that is not just an echo
    // of the range asked for. The largest one wins: a short total never shrinks the file. The size
    // a shared read or an ordinary transfer was told counts too (see observe).
    let size: number | undefined = this.identityOf(key)?.size;
    for (const block of this.blocks.get(key) ?? []) {
      if (block.failed !== undefined || !block.sizeTold || block.size <= 0 || this.now() - block.born > this.ttlMs) continue;
      size = Math.max(size ?? 0, block.size);
    }
    return size;
  }

  /** The block holding `offset`, or the one still being read that will hold it. With `user`, only
   *  a block that user may be served: one whose version a validator vouches for, or its own. */
  find(key: string, offset: number, user?: string): ReadAheadBlock | undefined {
    const list = this.blocks.get(key);
    if (!list) return undefined;
    for (const block of [...list]) {
      if (block.failed !== undefined || offset < block.start || offset >= block.end) continue;
      // Expiry counts from the answer: reading a block again never makes old bytes last longer.
      if (this.now() - block.born > this.ttlMs) { this.drop(key, block); continue; }
      if (user !== undefined && !this.servesTo(block, user)) continue;
      block.at = this.now();
      return block;
    }
    return undefined;
  }

  /** Whether blocks held here, or still being read, reach over every byte from `from` to `to`
   *  inclusive: a read of those bytes needs nothing more from the host. */
  holds(key: string, from: number, to: number, user?: string): boolean {
    for (let position = from; position <= to;) {
      const block = this.find(key, position, user);
      if (!block) return false;
      position = block.end;
    }
    return true;
  }

  /** The version the source of `key` served last, while it is fresh. */
  identityOf(key: string): SourceIdentity | undefined {
    const known = this.identities.get(key);
    if (!known) return undefined;
    if (this.now() - known.at > this.ttlMs) { this.identities.delete(key); return undefined; }
    return known.identity;
  }

  /** A fresh answer of the source of `key` says which version it serves now. Blocks of any other
   *  version are dropped: their bytes must not reach a player that reads the new one. Returns false
   *  when the answer showed another version than the one known. */
  observe(key: string, identity: SourceIdentity): boolean {
    const known = this.identities.get(key);
    const fresh = known && this.now() - known.at <= this.ttlMs ? known : undefined;
    if (fresh && compatible(fresh.identity, identity)) {
      // What the record learns -- the first ETag after only the size, say -- is a change too: an
      // answer asked before it that contradicts it is late (see superseded).
      const learns = (Object.keys(identity) as (keyof SourceIdentity)[]).some((name) => identity[name] !== undefined && fresh.identity[name] === undefined);
      fresh.identity = merged(fresh.identity, identity);
      fresh.at = this.now();
      if (learns) fresh.seq = this.seq += 1;
      return true;
    }
    this.seq += 1;
    this.identities.set(key, { identity, seq: this.seq, at: this.now() });
    if (this.identities.size > 4096) this.identities.delete(this.identities.keys().next().value!);
    // A read still waiting for its answer is judged when it comes (see Superseded).
    for (const block of [...(this.blocks.get(key) ?? [])]) {
      if (block.identity && !compatible(merged(block.identity, block.generation), identity)) this.drop(key, block);
    }
    return !fresh;
  }

  /** Where the record of versions stands: an answer to a request asked after this mark that shows
   *  a version another answer replaced since (see `superseded`) is late, and is not served. */
  mark(): number { return this.seq; }

  /** Whether an answer asked for at `mark` shows a version that a fresher answer has replaced. */
  superseded(key: string, mark: number, identity: SourceIdentity): boolean {
    const known = this.identities.get(key);
    return !!known && known.seq > mark && this.now() - known.at <= this.ttlMs && !compatible(known.identity, identity);
  }

  /** Drops `block` if it is still being read and nobody else reads, waits for or claims it: the
   *  request that started it has turned to the source another way. */
  abandon(key: string, block: ReadAheadBlock): void {
    if (block.done || block.failed !== undefined || !block.held || (block.readers ?? 0) > 0 || (block.claims ?? 0) > 0 || block.wake.size > 0) return;
    this.drop(key, block);
  }

  private servesTo(block: ReadAheadBlock, user: string): boolean {
    return block.owner === undefined || block.owner === user || validated(block.identity);
  }

  /** The block holding `offset` once its answer has arrived, joining a read already under way
   *  or starting one -- from `fillFrom`, `bytes` long, when it has to start one. A caller whose
   *  `signal` aborted while it waited gets the block it joined and starts no other: that block may
   *  end before `offset`, so such a caller must check `block.end` (writeBlocks just returns). */
  async take(key: string, offset: number, open: OpenRange, fillFrom = offset, bytes = this.blockBytes, user?: string, signal?: AbortSignal): Promise<ReadAheadBlock> {
    const held = this.find(key, offset, user);
    // A block that would not reach `offset` starts at it instead.
    const from = fillFrom <= offset && offset < fillFrom + bytes ? fillFrom : offset;
    const block = held ?? await this.fill(key, from, open, bytes, user, { signal });
    if (held) {
      if (user !== undefined && !held.done) held.users.add(user);
      await this.claim(held, signal);
    }
    if (signal?.aborted) return block;
    // A host that answers less than it was asked for may stop short of `offset`: the block for
    // it then starts there.
    if (offset >= block.end && offset < block.size) return this.fill(key, offset, open, bytes, user, { signal });
    return block;
  }

  /** Waits for the block's answer while claiming it; a requester that leaves stops waiting and
   *  claiming at once, though the read itself goes on for whoever else wants it. */
  private async claim(block: ReadAheadBlock, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return;
    block.claims = (block.claims ?? 0) + 1;
    let onAbort: (() => void) | undefined;
    try {
      await Promise.race([
        block.ready.catch(() => undefined),
        new Promise<void>((resolve) => { onAbort = resolve; signal?.addEventListener("abort", onAbort, { once: true }); }),
      ]);
    } finally {
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      block.claims -= 1;
    }
    if (!signal?.aborted) await block.ready;
  }

  /** `user` no longer wants anything: a block still being read that nobody else wants is
   *  dropped, and its read stopped. What has arrived in full stays. */
  release(user: string): void {
    for (const [key, list] of [...this.blocks]) {
      for (const block of [...list]) {
        if (block.users.delete(user) && !block.done && !block.users.size) this.drop(key, block);
      }
    }
  }

  /** Starts one bounded read at `offset` and resolves once the media server has answered with
   *  the partial content asked for. The block is registered before that answer, so a reader
   *  arriving meanwhile joins it rather than asking again. The body keeps arriving into the
   *  block after that; the read belongs to the block, not to any one listener, so a reader that
   *  leaves does not cut it. */
  async fill(key: string, offset: number, open: OpenRange, bytes = this.blockBytes, user?: string, options: FillOptions = {}): Promise<ReadAheadBlock> {
    const { signal, idleMs, speculative } = options;
    // A requester that has already left starts nothing.
    if (signal?.aborted) throw signal.reason ?? new Error("The request went away.");
    // Nothing is asked for past the end of a file whose size is known.
    const knownBefore = this.sizeOf(key);
    if (knownBefore !== undefined && offset < knownBefore) bytes = Math.min(bytes, knownBefore - offset);
    const startedAt = this.seq;
    // A read under way is counted at its full size: it cannot be evicted before it ends.
    const reserve = this.pending() + bytes;
    this.evict(reserve);
    if (this.held + reserve > this.total) throw new ReadAheadFull();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.fillTimeoutMs);
    timer.unref?.();
    let answered!: () => void;
    let refused!: (error: unknown) => void;
    const block: ReadAheadBlock = {
      start: offset, end: offset + bytes, size: 0, contentType: undefined,
      chunks: [], filled: 0, done: false, at: this.now(), wake: new Set(),
      ready: new Promise<void>((resolve, reject) => { answered = resolve; refused = reject; }),
      stop: controller, held: true, url: "", users: new Set(user === undefined ? [] : [user]),
      // Its own request claims it until the answer has come: the read of it follows at once.
      claims: speculative ? 0 : 1, owner: user, born: this.now(),
    };
    block.ready.catch(() => undefined);
    const list = this.blocks.get(key) ?? [];
    list.push(block);
    this.blocks.set(key, list);
    // The claim of the request that started the read ends once, at its answer, its failure or the
    // moment that request leaves -- whichever comes first.
    let claimed = !speculative;
    const unclaim = () => {
      if (!claimed) return;
      claimed = false;
      block.claims! -= 1;
      signal?.removeEventListener("abort", unclaim);
    };
    const fail = (error: unknown): never => {
      unclaim();
      clearTimeout(timer);
      block.failed = error;
      this.drop(key, block);
      refused(error);
      throw error;
    };
    const asked = (async (): Promise<ReadAheadBlock> => {
      let response: Response;
      try { response = await open(`bytes=${offset}-${offset + bytes - 1}`, controller.signal); }
      catch (error) { return fail(error); }
      return this.answered(key, block, response, offset, bytes, startedAt, knownBefore, fail, unclaim, controller.signal, timer, answered, idleMs);
    })();
    if (!signal) return asked;
    if (signal.aborted) { unclaim(); asked.catch(() => undefined); return block; }
    signal.addEventListener("abort", unclaim, { once: true });
    // A requester that leaves before the answer is handed the block as it stands, and goes. The
    // listener goes with the answer: a requester that reads on for an hour must not keep the block.
    let gone = () => {};
    const left = new Promise<ReadAheadBlock>((resolve) => { gone = () => resolve(block); });
    signal.addEventListener("abort", gone, { once: true });
    return Promise.race([asked, left])
      .finally(() => { signal.removeEventListener("abort", gone); asked.catch(() => undefined); });
  }

  private answered(
    key: string, block: ReadAheadBlock, response: Response, offset: number, bytes: number, startedAt: number, knownBefore: number | undefined,
    fail: (error: unknown) => never, unclaim: () => void, signal: AbortSignal, timer: ReturnType<typeof setTimeout>, answered: () => void, idleMs?: number,
  ): ReadAheadBlock {
    const cancel = () => { void response.body?.cancel().catch(() => undefined); };
    if (response.status === 416) { cancel(); return fail(new RangeNotSatisfiable(response.headers.get("content-range") ?? undefined)); }
    const range = CONTENT_RANGE.exec(response.headers.get("content-range") ?? "");
    const total = range ? Number(range[3]) : NaN;
    const valid = !!range && [range[1], range[2], range[3]].every((n) => Number.isSafeInteger(Number(n))) && Number(range[1]) <= Number(range[2]);
    if (response.status !== 206 || !range || !valid || Number(range[1]) !== offset || !response.body) {
      cancel();
      // A host that sends a whole file, or a part of one, that ends before this offset has said
      // the read is out of range, not that it is broken: the film keeps its blocks, and the player
      // hears 416. A file that reaches past the offset is something else, and stays unexpected.
      const length = Number(response.headers.get("content-length") ?? NaN);
      const told = response.status === 200 ? length : response.status === 206 && range ? total : NaN;
      if (knownBefore !== undefined && offset >= knownBefore && Number.isFinite(told) && told <= offset) {
        return fail(new RangeNotSatisfiable(`bytes */${told}`));
      }
      return fail(new UnexpectedAnswer());
    }
    const validators = identityOf(response, 1);
    delete validators.size;
    // A total that is just the end of the request plus one says nothing about the file.
    const echo = total === offset + bytes;
    const told: SourceIdentity = echo ? validators : { ...validators, size: total };
    // A fresher answer has shown another version since this read was asked for: this one is late.
    const fresh = this.identities.get(key);
    const current = fresh && this.now() - fresh.at <= this.ttlMs ? fresh : undefined;
    if (this.superseded(key, startedAt, told)) {
      cancel();
      return fail(new Superseded());
    }
    // The size the film's other blocks told counts only while nothing says this answer is of
    // another version.
    const known = !current || compatible(current.identity, told) ? this.sizeOf(key) ?? knownBefore : undefined;
    // An echo is held to the size the film's other blocks told, whichever way they differ.
    const size = echo && known !== undefined ? known : total;
    if (size <= offset) { cancel(); return fail(new RangeNotSatisfiable(`bytes */${size}`)); }
    // A host that answers with the rest of the file is read only as far as the block reaches; one
    // asked past the end of the file may name an end past it too, but sends only what there is.
    block.end = Math.min(Number(range[2]) + 1, offset + bytes, size);
    block.size = size;
    block.sizeTold = !echo || size === known;
    block.identity = block.sizeTold ? { ...validators, size } : validators;
    // A block that says nothing against the version the source serves is taken as that version for
    // leaving with it, never for vouching: a block with no validator between two versions must not
    // bridge them, nor be served to another playback as if it had one.
    const generation = current && compatible(current.identity, told) ? current.identity : {};
    block.generation = {};
    if (validators.etag === undefined && generation.etag !== undefined) block.generation.etag = generation.etag;
    if (validators.lastModified === undefined && generation.lastModified !== undefined) block.generation.lastModified = generation.lastModified;
    block.contentType = response.headers.get("content-type") ?? undefined;
    block.url = response.url;
    block.born = this.now();
    // The newest answer says which version the source serves: blocks of any other go.
    this.observe(key, block.identity);
    unclaim();
    answered();
    void this.pour(key, block, response.body, signal, idleMs).finally(() => clearTimeout(timer));
    return block;
  }

  private async pour(key: string, block: ReadAheadBlock, body: ReadableStream<Uint8Array>, signal: AbortSignal, idleMs?: number): Promise<void> {
    const reader = body.getReader();
    block.reader = reader;
    const want = block.end - block.start;
    // A read nobody has asked for yet may not stall: whoever waits on it would wait for the fill's
    // whole timeout. Only bytes that arrive count as life.
    let idle: ReturnType<typeof setTimeout> | undefined;
    const quiet = () => {
      if (idleMs === undefined) return;
      if (idle) clearTimeout(idle);
      idle = setTimeout(() => { void reader.cancel(new Error("The source stopped sending.")).catch(() => undefined); }, idleMs);
      idle.unref?.();
    };
    try {
      quiet();
      while (block.filled < want) {
        signal.throwIfAborted();
        const { done, value } = await reader.read();
        if (done) break;
        if (value.length) quiet();
        const piece = Buffer.from(value.subarray(0, want - block.filled));
        if (!block.held) throw new Error("The block was dropped.");
        block.chunks.push(piece);
        block.filled += piece.length;
        this.held += piece.length;
        this.notify(block);
      }
      if (block.filled < want) throw new Error("The media server ended the read early.");
      block.done = true;
    } catch (error) {
      block.failed = error;
      this.drop(key, block);
    } finally {
      if (idle) clearTimeout(idle);
      void reader.cancel().catch(() => undefined);
      this.notify(block);
      this.evict();
    }
  }

  /** Resolves once the block has every byte it was to hold (true) or has failed (false). Waiting
   *  here does not keep the block: one nobody reads is still given up for a direct read (see yieldTo). */
  async settled(block: ReadAheadBlock): Promise<boolean> {
    while (!block.done && block.failed === undefined) {
      await new Promise<void>((resolve) => { (block.watchers ??= new Set()).add(resolve); });
    }
    return block.done;
  }

  /** The block's bytes from `from` up to `until` (exclusive), as they arrive. A reader whose
   *  `signal` aborts stops waiting at once, so it no longer counts as one (see yieldTo). */
  async *read(block: ReadAheadBlock, from: number, until: number, signal?: AbortSignal): AsyncGenerator<Buffer> {
    let position = from;
    const stop = Math.min(until, block.end);
    block.readers = (block.readers ?? 0) + 1;
    try {
      while (position < stop) {
        const available = block.start + block.filled;
        if (position < available) {
          const piece = this.slice(block, position - block.start, Math.min(stop, available) - block.start);
          position += piece.length;
          yield piece;
          continue;
        }
        if (block.failed !== undefined) throw block.failed;
        if (block.done) return;
        if (!block.held) throw new Error("The block was dropped before it was read.");
        if (signal?.aborted) return;
        await new Promise<void>((resolve) => {
          const wake = () => { block.wake.delete(wake); signal?.removeEventListener("abort", wake); resolve(); };
          block.wake.add(wake);
          signal?.addEventListener("abort", wake, { once: true });
        });
        if (signal?.aborted) return;
      }
    } finally {
      block.readers -= 1;
    }
  }

  /** Stops the blocks of `key` still being read that nobody reads or waits for: a host that
   *  allows one connection gets it back for a request that goes to it directly. */
  yieldTo(key: string): void {
    for (const block of [...(this.blocks.get(key) ?? [])]) {
      if (block.done || block.failed !== undefined || !block.held || (block.readers ?? 0) > 0 || (block.claims ?? 0) > 0 || block.wake.size > 0) continue;
      block.yielded = true;
      this.drop(key, block);
    }
  }

  /** Drops what one source holds; `key` also covers the child reads named `key:…`. */
  forget(key: string): void {
    for (const [held, list] of [...this.blocks]) {
      if (held !== key && !held.startsWith(`${key}:`)) continue;
      for (const block of [...list]) this.drop(held, block);
    }
  }

  get size(): number { return this.held; }

  private slice(block: ReadAheadBlock, from: number, until: number): Buffer {
    const parts: Buffer[] = [];
    let offset = 0;
    for (const chunk of block.chunks) {
      const chunkEnd = offset + chunk.length;
      if (chunkEnd > from && offset < until) parts.push(chunk.subarray(Math.max(0, from - offset), Math.min(chunk.length, until - offset)));
      offset = chunkEnd;
      if (offset >= until) break;
    }
    return parts.length === 1 ? parts[0]! : Buffer.concat(parts);
  }

  private notify(block: ReadAheadBlock): void {
    const waiting = [...block.wake, ...block.watchers ?? []];
    block.wake.clear();
    block.watchers?.clear();
    for (const resolve of waiting) resolve();
  }

  private drop(key: string, block: ReadAheadBlock): void {
    const list = this.blocks.get(key);
    const index = list?.indexOf(block) ?? -1;
    if (index >= 0) {
      list!.splice(index, 1);
      if (!list!.length) this.blocks.delete(key);
    }
    if (!block.held) return;
    block.held = false;
    this.held -= block.filled;
    if (block.done) return;
    // A host may ignore the abort; the read is cancelled and its waiting readers told directly.
    block.stop.abort();
    void block.reader?.cancel().catch(() => undefined);
    this.notify(block);
  }

  /** The bytes of the blocks still being read. */
  private pending(): number {
    let bytes = 0;
    for (const list of this.blocks.values()) for (const block of list) if (!block.done) bytes += block.end - block.start;
    return bytes;
  }

  /** Expired blocks go first, then the least recently read finished ones until the budget
   *  holds; a block still being read is never cut. */
  private evict(reserve = 0): void {
    for (const [key, list] of [...this.blocks]) {
      for (const block of [...list]) if (block.done && this.now() - block.at > this.ttlMs) this.drop(key, block);
    }
    while (this.held + reserve > this.total) {
      let oldest: { key: string; block: ReadAheadBlock } | undefined;
      for (const [key, list] of this.blocks) {
        for (const block of list) if (block.done && (!oldest || block.at < oldest.block.at)) oldest = { key, block };
      }
      if (!oldest) return;
      this.drop(oldest.key, oldest.block);
    }
  }
}
