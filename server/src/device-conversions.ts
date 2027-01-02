import type { ChildProcess } from "node:child_process";
import type { Writable } from "node:stream";
import type { DeviceConversionLimiter } from "./device-copy.js";
import { BoxWatch, BROKEN_COPY, HeaderRenamer } from "./init-segment.js";
import { log } from "./logger.js";

/** What went out last. A device that lost its connection asks for a little less than was sent. */
const TAIL = 32 * 1024 * 1024;
const PADDING = Buffer.alloc(256 * 1024);
const FREE_HEAD = 8;

export interface ConversionStart {
  /** The same arguments must give the same bytes, since a later request goes on in the middle. */
  spawn(): ChildProcess;
  /** The length promised to the device. The end of the file is filled up to it. */
  total: number;
  /** Silence after which the source is given up; none for a file at hand. */
  sourceStallMs?: number;
  clientStallMs: number;
  /** The permission the bytes are sent under is gone. */
  expired(): boolean;
  /** The process ended, whatever the reason. */
  released(): void;
  /** The copy came out longer than promised, so the next one needs a longer promise. */
  outgrown(): void;
  /** FFmpeg wrote what no player reads on, and would do so again. */
  broken(): void;
}

interface Reader {
  out: Writable;
  at: number;
  done(): void;
  fail(reason: string): void;
}

/** One FFmpeg whose output outlives the connection that asked for it, for a while. */
class Conversion {
  private tail: Buffer[] = [];
  private tailStart = 0;
  private position = 0;
  private reader?: Reader;
  private target = 0;
  private error = "";
  private lastOutputAt = Date.now();
  private over = false;
  private filling = false;
  private idleSince?: number;
  private readonly header = new HeaderRenamer();
  private readonly boxes = new BoxWatch();
  private readonly watch: NodeJS.Timeout;
  private readonly child: ChildProcess;

  constructor(readonly start: ConversionStart, private readonly keepMs: number,
    private readonly crowded: () => boolean, private readonly closed: () => void) {
    this.child = start.spawn();
    this.child.stderr?.on("data", (chunk) => { this.error = `${this.error}${String(chunk)}`.slice(-2000); });
    this.child.stdout?.on("data", (chunk: Buffer) => {
      this.lastOutputAt = Date.now();
      if (!this.over && this.boxes.broken(chunk)) {
        this.start.broken();
        return this.fail(BROKEN_COPY);
      }
      this.take(this.header.push(chunk));
    });
    this.child.once("error", () => this.fail(this.error || "FFmpeg could not be started."));
    this.child.once("close", (code) => {
      if (this.over || this.filling) return;
      if (code !== 0) return this.fail(this.error || `FFmpeg exited with code ${code}.`);
      this.take(this.header.rest());
      if (!this.over) this.fill();
    });
    this.watch = setInterval(() => this.look(), 1000);
    this.watch.unref();
  }

  /** Waits for a device that may come back. */
  get idle(): boolean { return !this.reader && !this.over; }

  reaches(at: number): boolean { return !this.over && at >= this.tailStart; }

  attach(reader: Reader): void {
    const before = this.reader;
    this.reader = undefined;
    before?.out.destroy();
    this.reader = reader;
    this.target = reader.at;
    this.idleSince = undefined;
    this.lastOutputAt = Date.now();
    reader.out.once("close", () => { if (this.reader === reader) this.leave(); });
    reader.out.on("drain", () => { if (this.reader === reader) this.go(); });
    let at = this.tailStart;
    let room = true;
    for (const chunk of this.tail) {
      const from = Math.max(0, reader.at - at);
      if (from < chunk.length) room = reader.out.write(chunk.subarray(from));
      at += chunk.length;
    }
    if (room) this.go();
  }

  stop(): void {
    if (this.over) return;
    this.over = true;
    clearInterval(this.watch);
    this.tail = [];
    if (this.child.exitCode === null && !this.child.killed) this.child.kill("SIGKILL");
    this.closed();
    this.start.released();
    const reader = this.reader;
    this.reader = undefined;
    reader?.out.destroy();
  }

  private go(): void {
    this.lastOutputAt = Date.now();
    if (this.filling) this.pad(); else this.child.stdout?.resume();
  }

  private leave(): void {
    this.reader = undefined;
    if (this.start.expired() || this.crowded()) return this.stop();
    if (this.position >= this.target) this.rest();
  }

  private rest(): void {
    this.idleSince ??= Date.now();
    this.child.stdout?.pause();
  }

  private take(chunk: Buffer): void {
    if (this.over || !chunk.length) return;
    if (this.position + chunk.length > this.start.total - FREE_HEAD) {
      this.start.outgrown();
      return this.fail("The copy is longer than was promised.");
    }
    this.send(chunk);
  }

  private send(chunk: Buffer): boolean {
    const at = this.position;
    this.position += chunk.length;
    this.tail.push(chunk);
    while (this.position - this.tailStart - this.tail[0]!.length >= TAIL) this.tailStart += this.tail.shift()!.length;
    if (!this.reader) {
      if (this.filling || this.position >= this.target) this.rest();
      return false;
    }
    if (this.position <= this.target) return true;
    const room = this.reader.out.write(at < this.target ? chunk.subarray(this.target - at) : chunk);
    if (!room) this.child.stdout?.pause();
    return room;
  }

  /** An MP4 box that players skip and the phone cuts off again. */
  private fill(): void {
    this.filling = true;
    const rest = this.start.total - this.position;
    const wide = rest > 0xffffffff;
    const head = Buffer.alloc(wide ? 16 : 8);
    head.writeUInt32BE(wide ? 1 : rest, 0);
    head.write("free", 4, "latin1");
    if (wide) head.writeBigUInt64BE(BigInt(rest), 8);
    if (this.send(head)) this.pad();
  }

  private pad(): void {
    while (!this.over && this.position < this.start.total) {
      if (!this.send(PADDING.subarray(0, Math.min(PADDING.length, this.start.total - this.position)))) return;
    }
    const reader = this.reader;
    if (this.over || !reader || reader.out.writableEnded) return;
    reader.out.once("finish", () => {
      reader.done();
      if (this.reader === reader) this.reader = undefined;
      this.stop();
    });
    reader.out.end();
  }

  private fail(reason: string): void {
    if (this.over) return;
    const reader = this.reader;
    this.reader = undefined;
    this.stop();
    log("WARN", "Converting a film for a device failed", { reason: reason.slice(-400) });
    reader?.fail(reason);
  }

  private look(): void {
    if (this.start.expired()) return this.stop();
    if (this.idleSince !== undefined) {
      if (Date.now() - this.idleSince >= this.keepMs) this.stop();
      return;
    }
    const quiet = Date.now() - this.lastOutputAt;
    if (this.reader?.out.writableNeedDrain) {
      if (quiet >= this.start.clientStallMs) this.fail("The device stopped taking the file.");
    } else if (this.start.sourceStallMs !== undefined && !this.filling && quiet >= this.start.sourceStallMs) {
      this.fail("The source went silent.");
    }
  }
}

/** Keeps a conversion for a device that lost its connection, and starts it over to the same place when it is gone. */
export class DeviceConversions {
  private readonly running = new Map<string, Conversion>();

  constructor(private readonly slots: DeviceConversionLimiter, private readonly keepMs = 3 * 60_000) {}

  /** Whether bytes from `at` on can go out without another conversion. */
  holds(key: string, at: number): boolean { return this.running.get(key)?.reaches(at) === true; }

  /** Ends what is made under a name, for a source nobody can tell from another one. */
  drop(key: string): void { this.running.get(key)?.stop(); }

  async slot(signal: AbortSignal): Promise<() => void> {
    if (this.slots.full) [...this.running.values()].find((conversion) => conversion.idle)?.stop();
    return this.slots.acquire(signal);
  }

  send(key: string, reader: Reader, start?: ConversionStart): void {
    // Closed while the turn was waited for: nobody would ever say that the device left.
    if (reader.out.destroyed) return void start?.released();
    let conversion = this.running.get(key);
    // Another request of the same device may have started it meanwhile.
    if (start && conversion?.reaches(reader.at)) start.released();
    else if (start) {
      conversion?.stop();
      const made: Conversion = new Conversion(start, this.keepMs, () => this.slots.waited, () => {
        if (this.running.get(key) === made) this.running.delete(key);
      });
      conversion = made;
      this.running.set(key, made);
    }
    if (!conversion) return reader.fail("The conversion is gone.");
    conversion.attach(reader);
  }
}
