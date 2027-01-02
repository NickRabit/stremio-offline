import type { RangeReader } from "./mp4-layout.js";

/** Where a copied picture can be cut, read from the index a film carries. Nothing of the picture itself is read. */

const HEAD_BYTES = 128 * 1024;
const INDEX_LIMIT = 48 * 1024 * 1024;

const ID = {
  ebml: 0x1a45dfa3, segment: 0x18538067, seekHead: 0x114d9b74, seek: 0x4dbb, seekId: 0x53ab, seekPosition: 0x53ac,
  info: 0x1549a966, timestampScale: 0x2ad7b1, tracks: 0x1654ae6b, track: 0xae, trackNumber: 0xd7, trackType: 0x83,
  cues: 0x1c53bb6b, cuePoint: 0xbb, cueTime: 0xb3, cuePositions: 0xb7, cueTrack: 0xf7, cluster: 0x1f43b675,
} as const;

interface Element { id: number; start: number; end: number; whole: boolean }

/** The elements of EBML between two places. An unknown length reaches to the end. */
function* elements(bytes: Buffer, from: number, until = bytes.length): Generator<Element> {
  const to = Math.min(until, bytes.length);
  let at = from;
  while (at + 2 <= to) {
    const idLength = Math.clz32(bytes[at]!) - 23;
    if (idLength > 4 || at + idLength >= to) return;
    const id = bytes.readUIntBE(at, idLength);
    at += idLength;
    const sizeLength = Math.clz32(bytes[at]!) - 23;
    if (sizeLength > 8 || at + sizeLength > to) return;
    let size = BigInt(bytes[at]! & (0xff >> sizeLength));
    for (let n = 1; n < sizeLength; n += 1) size = size * 256n + BigInt(bytes[at + n]!);
    at += sizeLength;
    const unknown = size === (1n << BigInt(7 * sizeLength)) - 1n;
    const end = unknown ? Number.POSITIVE_INFINITY : at + Number(size);
    yield { id, start: at, end, whole: end <= to };
    at = end;
  }
}

const number = (bytes: Buffer, { start, end, whole }: Element) => {
  if (!whole || end - start > 8) throw new RangeError("The element is not a number of the index.");
  let value = 0;
  for (let at = start; at < end; at += 1) value = value * 256 + bytes[at]!;
  return value;
};

async function matroska(read: RangeReader, head: Buffer): Promise<number[] | undefined> {
  const segment = [...elements(head, 0)].find(({ id }) => id === ID.segment);
  if (!segment) return undefined;
  let scale = 1_000_000, video: number | undefined, cues: Element | undefined, cuesAt: number | undefined;
  const heads: number[] = [];
  const look = (bytes: Buffer, element: Element) => {
    for (const seek of elements(bytes, element.start, element.end)) {
      if (seek.id !== ID.seek || !seek.whole) continue;
      const parts = [...elements(bytes, seek.start, seek.end)];
      const names = parts.find(({ id }) => id === ID.seekId), place = parts.find(({ id }) => id === ID.seekPosition);
      if (!names || !place) continue;
      if (number(bytes, names) === ID.cues) cuesAt = segment.start + number(bytes, place);
      if (number(bytes, names) === ID.seekHead) heads.push(segment.start + number(bytes, place));
    }
  };
  for (const element of elements(head, segment.start)) {
    if (!element.whole) break;
    if (element.id === ID.seekHead) look(head, element);
    if (element.id === ID.cues) cues = element;
    if (element.id === ID.info) for (const one of elements(head, element.start, element.end)) if (one.id === ID.timestampScale) scale = number(head, one);
    if (element.id === ID.tracks) for (const track of elements(head, element.start, element.end)) {
      const parts = track.id === ID.track ? [...elements(head, track.start, track.end)] : [];
      const type = parts.find(({ id }) => id === ID.trackType), named = parts.find(({ id }) => id === ID.trackNumber);
      if (type && named && number(head, type) === 1) video ??= number(head, named);
    }
  }
  if (video === undefined) return undefined;
  for (const place of cuesAt === undefined ? heads.slice(0, 2) : []) {
    const bytes = await read(place, 4096).then((found) => found && Buffer.from(found));
    const more = bytes && [...elements(bytes, 0)][0];
    if (bytes && more?.id === ID.seekHead && more.whole) look(bytes, more);
  }
  let bytes = head;
  if (!cues && cuesAt !== undefined) {
    const start = await read(cuesAt, 16);
    const found = start && [...elements(Buffer.from(start), 0)][0];
    if (!found || found.id !== ID.cues || !(found.end - found.start <= INDEX_LIMIT)) return undefined;
    const whole = await read(cuesAt, found.end);
    if (!whole || whole.length < found.end) return undefined;
    bytes = Buffer.from(whole);
    cues = { ...found, whole: true };
  }
  if (!cues) return undefined;
  const times: number[] = [];
  for (const point of elements(bytes, cues.start, cues.end)) {
    if (point.id !== ID.cuePoint) continue;
    const parts = [...elements(bytes, point.start, point.end)];
    const time = parts.find(({ id }) => id === ID.cueTime);
    const mine = parts.some((part) => part.id === ID.cuePositions
      && [...elements(bytes, part.start, part.end)].some((one) => one.id === ID.cueTrack && number(bytes, one) === video));
    if (time && mine) times.push(number(bytes, time) * scale / 1e9);
  }
  return times;
}

interface Box { type: string; start: number; end: number }

function* boxes(bytes: Buffer, from: number, to: number): Generator<Box> {
  let at = from;
  while (at + 8 <= to) {
    let size = bytes.readUInt32BE(at), header = 8;
    if (size === 1 && at + 16 <= to) { size = Number(bytes.readBigUInt64BE(at + 8)); header = 16; }
    if (size === 0) size = to - at;
    if (size < header || at + size > to) return;
    yield { type: bytes.toString("latin1", at + 4, at + 8), start: at + header, end: at + size };
    at += size;
  }
}

async function movie(read: RangeReader, head: Buffer, fileSize?: number): Promise<Buffer | undefined> {
  let at = 0;
  for (let n = 0; n < 12; n += 1) {
    if (fileSize !== undefined && at >= fileSize) return undefined;
    const found = at + 16 <= head.length ? head.subarray(at, at + 16) : await read(at, 16);
    if (!found || found.length < 16) return undefined;
    const top = Buffer.from(found);
    const small = top.readUInt32BE(0), size = small === 1 ? Number(top.readBigUInt64BE(8)) : small;
    const type = top.toString("latin1", 4, 8);
    if (type === "moof" || size < 8) return undefined;
    if (type === "moov") {
      if (size > INDEX_LIMIT) return undefined;
      const whole = at + size <= head.length ? head.subarray(at, at + size) : await read(at, size);
      return whole && whole.length >= size ? Buffer.from(whole.subarray(0, size)) : undefined;
    }
    at += size;
  }
  return undefined;
}

function movieKeyframes(moov: Buffer): number[] | undefined {
  const inside = (box: Box | undefined, type: string, skip = 0) => box && [...boxes(moov, box.start + skip, box.end)].find((one) => one.type === type);
  const root = [...boxes(moov, 0, moov.length)][0];
  if (!root) return undefined;
  const movieHead = inside(root, "mvhd");
  const movieScale = movieHead && moov.readUInt32BE(movieHead.start + (moov[movieHead.start] === 1 ? 20 : 12));
  for (const track of boxes(moov, root.start, root.end)) {
    const media = track.type === "trak" ? inside(track, "mdia") : undefined;
    const handler = inside(media, "hdlr"), header = inside(media, "mdhd");
    if (!handler || !header || moov.toString("latin1", handler.start + 8, handler.start + 12) !== "vide") continue;
    const scale = moov.readUInt32BE(header.start + (moov[header.start] === 1 ? 20 : 12));
    const table = inside(inside(media, "minf"), "stbl");
    const lengths = inside(table, "stts"), sync = inside(table, "stss"), shifts = inside(table, "ctts");
    if (!scale || !lengths || !sync) return undefined;
    // An edit list moves the whole track: a wait before it, then the place in the media it begins with.
    let shift = 0;
    const edits = inside(inside(track, "edts"), "elst");
    if (edits) {
      const long = moov[edits.start] === 1, count = moov.readUInt32BE(edits.start + 4);
      for (let n = 0, at = edits.start + 8; n < count; n += 1, at += long ? 20 : 12) {
        const length = long ? Number(moov.readBigUInt64BE(at)) : moov.readUInt32BE(at);
        const begins = long ? Number(moov.readBigInt64BE(at + 8)) : moov.readInt32BE(at + 4);
        if (begins < 0) { shift += movieScale ? length / movieScale : 0; continue; }
        shift -= begins / scale;
        break;
      }
    }
    const walk = (box: Box) => {
      const count = moov.readUInt32BE(box.start + 4);
      let entry = 0, first = 0, before = 0;
      const signed = moov[box.start] === 1;
      return (sample: number) => {
        for (; entry < count; entry += 1) {
          const at = box.start + 8 + entry * 8, run = moov.readUInt32BE(at);
          const value = signed ? moov.readInt32BE(at + 4) : moov.readUInt32BE(at + 4);
          if (sample < first + run) return { value, sum: before + (sample - first) * value };
          first += run;
          before += run * value;
        }
        return { value: 0, sum: before };
      };
    };
    const decoded = walk(lengths), shown = shifts && walk(shifts);
    const times: number[] = [];
    for (let n = 0, count = moov.readUInt32BE(sync.start + 4); n < count; n += 1) {
      const sample = moov.readUInt32BE(sync.start + 8 + n * 4) - 1;
      times.push((decoded(sample).sum + (shown?.(sample).value ?? 0)) / scale + shift);
    }
    return times;
  }
  return undefined;
}

/** The times of the keyframes of a Matroska or MP4 film, in order; nothing when the film does not say. */
export async function keyframes(read: RangeReader, fileSize: () => number | undefined = () => undefined): Promise<number[] | undefined> {
  const first = await read(0, HEAD_BYTES);
  if (!first || first.length < 64) return undefined;
  const head = Buffer.from(first);
  try {
    let times: number[] | undefined;
    if (head.readUInt32BE(0) === ID.ebml) times = await matroska(read, head);
    else if (/^(ftyp|moov|free|skip|wide|mdat)$/.test(head.toString("latin1", 4, 8))) {
      const moov = await movie(read, head, fileSize());
      times = moov && movieKeyframes(moov);
    }
    const sorted = times?.filter((time) => Number.isFinite(time) && time > -1).map((time) => Math.max(0, time)).sort((a, b) => a - b);
    return sorted && sorted.length > 1 ? sorted : undefined;
  } catch (error) {
    // An index that points outside of itself.
    if (error instanceof RangeError) return undefined;
    throw error;
  }
}
