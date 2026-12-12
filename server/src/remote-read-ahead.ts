/** FFmpeg opens a media-server original by jumping between the start and the end of the file --
 *  an OpenDML AVI keeps one 16-byte index entry near the start for every index chunk at the end --
 *  and every jump is a new request. One probe of such a film asked the media server 126 times.
 *  Reads are therefore taken from the media server in bounded blocks and kept for a while, so the
 *  jumps are answered from memory and the server is asked only for the blocks themselves. */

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
}

const CONTENT_RANGE = /^bytes (\d+)-(\d+)\/(\d+)$/;

export class RemoteReadAhead {
  private readonly blocks = new Map<string, ReadAheadBlock[]>();
  private held = 0;

  constructor(
    readonly blockBytes = 1024 * 1024,
    private readonly total = 64 * 1024 * 1024,
    private readonly ttlMs = 10 * 60_000,
    private readonly fillTimeoutMs = 30_000,
    private readonly now = () => Date.now(),
  ) {}

  /** Whether a block held here, or still being read, reaches over any byte from `from` to `to`. */
  overlaps(key: string, from: number, to: number): boolean {
    return (this.blocks.get(key) ?? []).some((block) => block.failed === undefined && block.start <= to && block.end > from && this.now() - block.at <= this.ttlMs);
  }

  /** The size of the file the blocks of `key` say they belong to, when one has been read. */
  sizeOf(key: string): number | undefined {
    // Only blocks still within their time count -- an address reused for another file after the
    // old blocks expired is not held to the old size -- and only a total that is not just an echo
    // of the range asked for. The largest one wins: a short total never shrinks the file.
    let size: number | undefined;
    for (const block of this.blocks.get(key) ?? []) {
      if (block.failed !== undefined || !block.sizeTold || block.size <= 0 || this.now() - block.at > this.ttlMs) continue;
      size = Math.max(size ?? 0, block.size);
    }
    return size;
  }

  /** The block holding `offset`, or the one still being read that will hold it. */
  find(key: string, offset: number): ReadAheadBlock | undefined {
    const list = this.blocks.get(key);
    if (!list) return undefined;
    for (const block of [...list]) {
      if (block.failed !== undefined || offset < block.start || offset >= block.end) continue;
      if (this.now() - block.at > this.ttlMs) { this.drop(key, block); continue; }
      block.at = this.now();
      return block;
    }
    return undefined;
  }

  /** Whether blocks held here, or still being read, reach over every byte from `from` to `to`
   *  inclusive: a read of those bytes needs nothing more from the host. */
  holds(key: string, from: number, to: number): boolean {
    for (let position = from; position <= to;) {
      const block = this.find(key, position);
      if (!block) return false;
      position = block.end;
    }
    return true;
  }

  /** The block holding `offset` once its answer has arrived, joining a read already under way
   *  or starting one -- from `fillFrom`, `bytes` long, when it has to start one. A caller whose
   *  `signal` aborted while it waited gets the block it joined and starts no other: that block may
   *  end before `offset`, so such a caller must check `block.end` (writeBlocks just returns). */
  async take(key: string, offset: number, open: OpenRange, fillFrom = offset, bytes = this.blockBytes, user?: string, signal?: AbortSignal): Promise<ReadAheadBlock> {
    const held = this.find(key, offset);
    // A block that would not reach `offset` starts at it instead.
    const from = fillFrom <= offset && offset < fillFrom + bytes ? fillFrom : offset;
    const block = held ?? await this.fill(key, from, open, bytes, user);
    if (held) {
      if (user !== undefined && !held.done) held.users.add(user);
      held.claims = (held.claims ?? 0) + 1;
      try { await held.ready; } finally { held.claims -= 1; }
      if (signal?.aborted) return held;
    }
    // A host that answers less than it was asked for may stop short of `offset`: the block for
    // it then starts there.
    if (offset >= block.end && offset < block.size) return this.fill(key, offset, open, bytes, user);
    return block;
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
  async fill(key: string, offset: number, open: OpenRange, bytes = this.blockBytes, user?: string): Promise<ReadAheadBlock> {
    // Nothing is asked for past the end of a file whose size is known.
    const known = this.sizeOf(key);
    if (known !== undefined && offset < known) bytes = Math.min(bytes, known - offset);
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
      claims: 1,
    };
    block.ready.catch(() => undefined);
    const list = this.blocks.get(key) ?? [];
    list.push(block);
    this.blocks.set(key, list);
    const fail = (error: unknown): never => {
      block.claims! -= 1;
      clearTimeout(timer);
      block.failed = error;
      this.drop(key, block);
      refused(error);
      throw error;
    };
    let response: Response;
    try { response = await open(`bytes=${offset}-${offset + bytes - 1}`, controller.signal); }
    catch (error) { return fail(error); }
    const cancel = () => { void response.body?.cancel().catch(() => undefined); };
    if (response.status === 416) { cancel(); return fail(new RangeNotSatisfiable(response.headers.get("content-range") ?? undefined)); }
    const range = CONTENT_RANGE.exec(response.headers.get("content-range") ?? "");
    if (response.status !== 206 || !range || Number(range[1]) !== offset || !response.body) {
      cancel();
      // A host that sends a whole file, or a part of one, that ends before this offset has said
      // the read is out of range, not that it is broken: the film keeps its blocks, and the player
      // hears 416. A file that reaches past the offset is something else, and stays unexpected.
      const length = Number(response.headers.get("content-length") ?? NaN);
      const total = response.status === 200 ? length : response.status === 206 && range ? Number(range[3]) : NaN;
      if (known !== undefined && offset >= known && Number.isFinite(total) && total <= offset) {
        return fail(new RangeNotSatisfiable(`bytes */${total}`));
      }
      return fail(new UnexpectedAnswer());
    }
    // An answer whose total only echoes the range asked for is held to the size the film's other
    // blocks told; any other total is the host's word on the file, and is taken as it is.
    const echo = Number(range[3]) === offset + bytes;
    const size = echo && known !== undefined && Number(range[3]) > known ? known : Number(range[3]);
    if (size <= offset) { cancel(); return fail(new RangeNotSatisfiable(`bytes */${size}`)); }
    // A host that answers with the rest of the file is read only as far as the block reaches; one
    // asked past the end of the file may name an end past it too, but sends only what there is.
    block.end = Math.min(Number(range[2]) + 1, offset + bytes, size);
    block.size = size;
    block.sizeTold = !echo || size === known;
    block.contentType = response.headers.get("content-type") ?? undefined;
    block.url = response.url;
    block.claims! -= 1;
    answered();
    void this.pour(key, block, response.body, controller.signal).finally(() => clearTimeout(timer));
    return block;
  }

  private async pour(key: string, block: ReadAheadBlock, body: ReadableStream<Uint8Array>, signal: AbortSignal): Promise<void> {
    const reader = body.getReader();
    block.reader = reader;
    const want = block.end - block.start;
    try {
      while (block.filled < want) {
        signal.throwIfAborted();
        const { done, value } = await reader.read();
        if (done) break;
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
      void reader.cancel().catch(() => undefined);
      this.notify(block);
      this.evict();
    }
  }

  /** Resolves once the block has every byte it was to hold (true) or has failed (false). */
  async settled(block: ReadAheadBlock): Promise<boolean> {
    block.claims = (block.claims ?? 0) + 1;
    try {
      while (!block.done && block.failed === undefined) await new Promise<void>((resolve) => { block.wake.add(resolve); });
    } finally { block.claims -= 1; }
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
    const waiting = [...block.wake];
    block.wake.clear();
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
