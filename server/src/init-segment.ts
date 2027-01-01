import { open } from "node:fs/promises";
import { Transform } from "node:stream";

const PARENTS = new Set(["moov", "trak", "mdia", "minf", "stbl"]);
/** An init segment is a few kilobytes; anything much larger is not one. */
const LARGEST = 1024 * 1024;
/** Version, flags and the number of descriptions stand before the first one. */
const DESCRIPTIONS = 16;

/**
 * How HEVC is copied into MP4. Not under `hvc1`, the only name Safari plays: FFmpeg then leaves the
 * parameter sets out of the pictures, as that name asks, and keeps those of the start alone. A film
 * that changes them on the way decodes wrong from there on: Chrome stops with PIPELINE_ERROR_DECODE,
 * Apple's player skips pictures. Under `hev1` they stay, and `readyInit` renames the track.
 */
export const HEVC_COPY_TAG = ["-tag:v", "hev1"] as const;

interface Rename { at: number; type: string }

function renames(bytes: Buffer, from = 0, to = bytes.length): Rename[] {
  const found: Rename[] = [];
  for (let at = from; at + 8 <= to;) {
    const size = bytes.readUInt32BE(at);
    if (size < 8 || at + size > to) break;
    const type = bytes.toString("latin1", at + 4, at + 8);
    // FFmpeg 6.1 writes an empty `sdtp` box when the source marks its disposable pictures, and
    // AVPlayer then refuses the whole stream with -12848.
    if (type === "sdtp" && size === 12) found.push({ at: at + 4, type: "free" });
    else if (type === "stsd") {
      for (let entry = at + DESCRIPTIONS; entry + 8 <= at + size;) {
        const length = bytes.readUInt32BE(entry);
        if (length < 8) break;
        if (bytes.toString("latin1", entry + 4, entry + 8) === "hev1") found.push({ at: entry + 4, type: "hvc1" });
        entry += length;
      }
    } else if (PARENTS.has(type)) found.push(...renames(bytes, at + 8, at + size));
    at += size;
  }
  return found;
}

/** Makes the init segment one every player takes. Only names change, so every offset stays. */
export async function readyInit(file: string): Promise<void> {
  const handle = await open(file, "r+");
  try {
    const { size } = await handle.stat();
    if (size > LARGEST) return;
    const bytes = Buffer.alloc(size);
    const { bytesRead } = await handle.read(bytes, 0, size, 0);
    for (const { at, type } of renames(bytes.subarray(0, bytesRead))) await handle.write(type, at, "latin1");
  } finally { await handle.close(); }
}

/** The same for an MP4 that is sent while it is written: its beginning is held until the header is whole. */
export class HeaderRenamer {
  private held?: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): Buffer {
    if (!this.held) return chunk;
    this.held = Buffer.concat([this.held, chunk]);
    return this.headerEnds(this.held) || this.held.length > LARGEST ? this.rest() : Buffer.alloc(0);
  }

  /** What is still held, once nothing more comes. */
  rest(): Buffer {
    const bytes = this.held ?? Buffer.alloc(0);
    this.held = undefined;
    for (const { at, type } of renames(bytes)) bytes.write(type, at, "latin1");
    return bytes;
  }

  private headerEnds(bytes: Buffer): boolean {
    for (let at = 0; at + 8 <= bytes.length;) {
      const size = bytes.readUInt32BE(at);
      const type = bytes.toString("latin1", at + 4, at + 8);
      if (size < 8 || type === "moof" || type === "mdat" || (at === 0 && type !== "ftyp")) return true;
      if (type === "moov") return at + size <= bytes.length;
      at += size;
    }
    return false;
  }
}

/** FFmpeg reports success even when a list of samples outgrew its buffer and went out with the size zero. */
export const BROKEN_COPY = "FFmpeg wrote a part without its size.";

/** Follows the boxes of an MP4 on its way out and says when one has no size. What does not start as an MP4 is let be. */
export class BoxWatch {
  private head = Buffer.alloc(0);
  private left = 0;
  private state: "start" | "on" | "off" = "start";

  broken(chunk: Buffer): boolean {
    for (let at = 0; at < chunk.length && this.state !== "off";) {
      if (this.left > 0) {
        const passed = Math.min(this.left, chunk.length - at);
        this.left -= passed;
        at += passed;
        continue;
      }
      const wanted = this.head.length >= 8 ? 16 : 8;
      const more = chunk.subarray(at, at + wanted - this.head.length);
      this.head = Buffer.concat([this.head, more]);
      at += more.length;
      if (this.head.length < wanted) break;
      const size = this.head.readUInt32BE(0);
      if (this.state === "start") this.state = this.head.toString("latin1", 4, 8) === "ftyp" ? "on" : "off";
      if (this.state === "off") break;
      if (size === 1 && wanted === 8) continue;
      const whole = size === 1 ? Number(this.head.readBigUInt64BE(8)) : size;
      if (whole < this.head.length) return true;
      this.left = whole - this.head.length;
      this.head = Buffer.alloc(0);
    }
    return false;
  }
}

export const headerRenaming = (): Transform => {
  const header = new HeaderRenamer();
  const watch = new BoxWatch();
  return new Transform({
    transform: (chunk: Buffer, _encoding, done) => watch.broken(chunk) ? done(new Error(BROKEN_COPY)) : done(null, header.push(chunk)),
    flush: (done) => done(null, header.rest()),
  });
};
