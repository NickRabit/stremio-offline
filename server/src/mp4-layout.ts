/** Reads `length` bytes at `start`, or null when the source would not answer that range exactly. */
export type RangeReader = (start: number, length: number) => Promise<Uint8Array | null>;

/**
 * - `split`: the index comes first and the media follows as many separate top-level `mdat`
 *   boxes. Legal, but Chromium never opens such a file over HTTP: it requests byte ranges
 *   forever, reaches no metadata and reports no error. A copy into a stream plays at once.
 * - `ordinary`: anything else seen clearly (one media box, index at the end, fragments).
 * - `unknown`: the source did not answer, or the header made no sense.
 */
export type Mp4Layout = "split" | "ordinary" | "unknown";

/** Media boxes in a row after the index that mark a file as split. */
export const SPLIT_MEDIA_BOXES = 4;
const HEADER = 16;
/** Boxes that may sit between the index and the media without changing what the file is. */
const PADDING = new Set(["free", "skip", "wide", "uuid", "udta", "meta", "pdin"]);

interface Box { type: string; size: number; }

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
  return { type, size };
}

/** Padding and empty boxes looked past on top of the media boxes themselves. */
const SPARE_READS = 6;

/**
 * The top-level layout of an MP4, from box headers alone: a handful of 16-byte range reads,
 * never the media itself. At most `SPLIT_MEDIA_BOXES + 3 + SPARE_READS` reads.
 */
export async function mp4Layout(read: RangeReader, fileSize?: number): Promise<Mp4Layout> {
  let offset = 0;
  let sawIndex = false;
  let media = 0;
  let structural = 0;
  let spare = 0;
  while (structural < SPLIT_MEDIA_BOXES + 3) {
    if (fileSize !== undefined && offset >= fileSize) break;
    const bytes = await read(offset, HEADER);
    if (!bytes) return "unknown";
    const box = boxAt(bytes, 0, fileSize === undefined ? undefined : fileSize - offset);
    if (!box) return "unknown";
    // A box with a header and nothing in it tells nothing about the layout.
    const empty = box.size <= (new DataView(bytes.buffer, bytes.byteOffset).getUint32(0) === 1 ? 16 : 8);
    const padding = PADDING.has(box.type) || (box.type === "mdat" && empty);
    if (padding) {
      spare += 1;
      if (spare > SPARE_READS) break;
    } else {
      structural += 1;
      if (box.type === "moof") return "ordinary";
      if (box.type === "mdat") {
        // Media before the index: the index is at the end, and the browser reads it from there.
        if (!sawIndex) return "ordinary";
        media += 1;
        if (media >= SPLIT_MEDIA_BOXES) return "split";
      } else if (box.type === "moov") {
        sawIndex = true;
      } else if (box.type !== "ftyp" && sawIndex && media > 0) {
        return "ordinary";
      }
    }
    offset += box.size;
  }
  return media > 1 ? "unknown" : "ordinary";
}
