import { createHash } from "node:crypto";
import type { ServerResponse } from "node:http";

/** Reads `length` bytes at `start`, or null when the source would not answer that range exactly. */
export type RangeReader = (start: number, length: number) => Promise<Uint8Array | null>;

/**
 * - `split`: the index comes first and the media follows as many separate top-level `mdat`
 *   boxes. Legal, but FFmpeg's MP4 reader -- Chromium's too -- walks every top-level box when it
 *   opens a seekable file: hundreds of range requests, or the whole file read through, before
 *   the first frame. Chromium never gets there and reports no error.
 * - `ordinary`: anything else seen clearly (one media box, index at the end, fragments).
 * - `unknown`: the source did not answer, or the header made no sense.
 */
export type Mp4Layout = "split" | "ordinary" | "unknown";

/** Media boxes in a row after the index that mark a file as split. */
export const SPLIT_MEDIA_BOXES = 4;
const HEADER = 16;
/** Boxes that may sit between the index and the media without changing what the file is. */
const PADDING = new Set(["free", "skip", "wide", "uuid", "udta", "meta", "pdin"]);

interface Box { type: string; size: number; large: boolean; }

/** What a look at the top-level boxes found: the layout, and where the media starts. */
export interface Mp4Scan {
  layout: Mp4Layout;
  /** The first non-empty media box after the index, when the layout is `split`. */
  firstMedia?: { offset: number; large: boolean; header: Uint8Array };
}

function boxAt(bytes: Uint8Array, offset: number, fileSize?: number): Box | null {
  if (bytes.length < offset + 8) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset + offset);
  const small = view.getUint32(0);
  const type = String.fromCharCode(bytes[offset + 4]!, bytes[offset + 5]!, bytes[offset + 6]!, bytes[offset + 7]!);
  if (!/^[\x20-\x7e]{4}$/.test(type)) return null;
  let size: number;
  if (small === 1) {
    if (bytes.length < offset + 16) return null;
    size = Number(view.getBigUint64(8));
    if (size < 16) return null;
  } else if (small === 0) {
    // The box runs to the end of the file.
    if (fileSize === undefined) return null;
    size = fileSize;
  } else {
    if (small < 8) return null;
    size = small;
  }
  if (!Number.isSafeInteger(size)) return null;
  return { type, size, large: small === 1 };
}

/** Padding and empty boxes looked past on top of the media boxes themselves. */
const SPARE_READS = 6;

/**
 * The top-level layout of an MP4, from box headers alone: a handful of 16-byte range reads,
 * never the media itself. At most `SPLIT_MEDIA_BOXES + 3 + SPARE_READS` reads.
 */
export async function mp4Scan(read: RangeReader, fileSize?: number): Promise<Mp4Scan> {
  let offset = 0;
  let sawIndex = false;
  let media = 0;
  let structural = 0;
  let spare = 0;
  let firstMedia: Mp4Scan["firstMedia"];
  while (structural < SPLIT_MEDIA_BOXES + 3) {
    if (fileSize !== undefined && offset >= fileSize) break;
    const bytes = await read(offset, HEADER);
    if (!bytes) return { layout: "unknown" };
    const box = boxAt(bytes, 0, fileSize === undefined ? undefined : fileSize - offset);
    if (!box) return { layout: "unknown" };
    // A box with a header and nothing in it tells nothing about the layout.
    const empty = box.size <= (box.large ? 16 : 8);
    const padding = PADDING.has(box.type) || (box.type === "mdat" && empty);
    if (padding) {
      spare += 1;
      if (spare > SPARE_READS) break;
    } else {
      structural += 1;
      if (box.type === "moof") return { layout: "ordinary" };
      if (box.type === "mdat") {
        // Media before the index: the index is at the end, and the browser reads it from there.
        if (!sawIndex) return { layout: "ordinary" };
        firstMedia ??= { offset, large: box.large, header: bytes.slice(0, 16) };
        media += 1;
        if (media >= SPLIT_MEDIA_BOXES) return { layout: "split", firstMedia };
      } else if (box.type === "moov") {
        sawIndex = true;
      } else if (box.type !== "ftyp" && sawIndex && media > 0) {
        return { layout: "ordinary" };
      }
    }
    offset += box.size;
  }
  return { layout: media > 1 ? "unknown" : "ordinary" };
}

export async function mp4Layout(read: RangeReader, fileSize?: number): Promise<Mp4Layout> {
  return (await mp4Scan(read, fileSize)).layout;
}

/**
 * Bytes served in place of the file's own: the size of the first media box, grown to reach the
 * end of the file. The other media boxes' headers become bytes inside it that nobody reads --
 * every sample is found by its absolute position in the index -- so the file reads as an
 * ordinary one, opened with one request and played at once, as a local player does.
 */
export interface Mp4Patch {
  offset: number;
  original: Buffer;
  bytes: Buffer;
  /** The patch holds only for a file of exactly this size. */
  fileSize: number;
}

export function mp4Patch(scan: Mp4Scan, fileSize: number | undefined): Mp4Patch | undefined {
  if (scan.layout !== "split" || !scan.firstMedia || fileSize === undefined) return undefined;
  const { offset, large, header } = scan.firstMedia;
  const span = fileSize - offset;
  if (large) {
    const original = Buffer.from(header.subarray(8, 16));
    const bytes = Buffer.alloc(8);
    bytes.writeBigUInt64BE(BigInt(span));
    return { offset: offset + 8, original, bytes, fileSize };
  }
  if (span > 0xffff_ffff) return undefined;
  const original = Buffer.from(header.subarray(0, 4));
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(span);
  return { offset, original, bytes, fileSize };
}

/**
 * A chunk served at `position` with the patch applied where they overlap. The chunk is copied,
 * never changed in place: it may be a block other readers share. Bytes that are not the ones
 * the patch was made for -- the file changed under the same address -- are left alone.
 */
export function patchChunk(chunk: Buffer, position: number, patch: Mp4Patch): Buffer {
  const from = Math.max(position, patch.offset);
  const to = Math.min(position + chunk.length, patch.offset + patch.bytes.length);
  if (from >= to) return chunk;
  const here = chunk.subarray(from - position, to - position);
  if (!here.equals(patch.original.subarray(from - patch.offset, to - patch.offset))) return chunk;
  const out = Buffer.from(chunk);
  patch.bytes.copy(out, from - position, from - patch.offset, to - patch.offset);
  return out;
}

/** The key a source is known by: its address and the headers it is asked with. */
export const mp4SourceKey = (stream: { url?: string; behaviorHints?: { proxyHeaders?: { request?: Record<string, string> } } }) => {
  // The proxy keeps a source with empty headers where playback has none: the same request.
  const headers = Object.entries(stream.behaviorHints?.proxyHeaders?.request ?? {}).sort(([a], [b]) => a.localeCompare(b));
  return createHash("sha256").update(JSON.stringify([stream.url, headers])).digest("hex");
};

/** Patches for split files, by source. Kept while the source may still be played. */
export class Mp4Patches {
  private patches = new Map<string, Mp4Patch>();
  constructor(private readonly limit = 500) {}
  get(key: string) { return this.patches.get(key); }
  set(key: string, patch: Mp4Patch | undefined) {
    this.patches.delete(key);
    if (!patch) return;
    if (this.patches.size >= this.limit) this.patches.delete(this.patches.keys().next().value!);
    this.patches.set(key, patch);
  }
}

export const mp4Patches = new Mp4Patches();

/**
 * Applies a patch to everything a response sends, whichever way it is written. The response
 * must be a 200 or a 206 of a file of the patch's size; anything else is sent as it is.
 */
export function patchResponse(res: ServerResponse, patch: Mp4Patch) {
  let position: number | null | undefined;
  // Headers handed to writeHead itself are not among those getHeader sees.
  const given: Record<string, unknown> = {};
  const header = (name: string) => res.getHeader(name) ?? given[name];
  const start = () => {
    if (position !== undefined) return position;
    const range = /^bytes (\d+)-\d+\/(\d+)$/.exec(String(header("content-range") ?? ""));
    if (res.statusCode === 206 && range && Number(range[2]) === patch.fileSize) position = Number(range[1]);
    else if (res.statusCode === 200 && Number(header("content-length")) === patch.fileSize) position = 0;
    else position = null;
    return position;
  };
  const writeHead = res.writeHead.bind(res) as (...args: unknown[]) => ServerResponse;
  res.writeHead = ((...args: unknown[]) => {
    const headers = args.find((arg, index) => index > 0 && arg && typeof arg === "object");
    if (Array.isArray(headers)) for (let index = 0; index + 1 < headers.length; index += 2) given[String(headers[index]).toLowerCase()] = headers[index + 1];
    else if (headers) for (const [name, value] of Object.entries(headers)) given[name.toLowerCase()] = value;
    return writeHead(...args);
  }) as ServerResponse["writeHead"];
  const patched = (chunk: unknown): unknown => {
    const at = start();
    if (at === null || chunk == null || typeof chunk === "string" || !(chunk instanceof Uint8Array)) return chunk;
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    position = at + bytes.length;
    return patchChunk(bytes, at, patch);
  };
  const write = res.write.bind(res) as (...args: unknown[]) => boolean;
  const end = res.end.bind(res) as (...args: unknown[]) => ServerResponse;
  res.write = ((chunk: unknown, ...rest: unknown[]) => write(patched(chunk), ...rest)) as ServerResponse["write"];
  res.end = ((chunk?: unknown, ...rest: unknown[]) =>
    typeof chunk === "function" || chunk === undefined ? end(chunk, ...rest) : end(patched(chunk), ...rest)) as ServerResponse["end"];
}
