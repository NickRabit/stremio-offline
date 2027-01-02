import { readFileSync, statSync } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";

/** A converted film told in one list, from its first piece to its last, before any of it is made. A player
 *  that gets the list knows the length and moves by itself; the conversion starts wherever it asks. */
export interface WholeFilm {
  /** Where each piece starts, in the time of the film. */
  cuts: number[];
  end: number;
  /** The generation its address names. Later runs of the conversion keep that address. */
  generation: number;
  /** Where the player is to start. */
  at: number;
  header?: Buffer;
  /** The questions for a piece still waiting. The newest of them alone may move the conversion. */
  asking: Set<number>;
  turn: number;
  /** Its conversion no longer fits the header the player has. */
  broken?: boolean;
  /** How many pieces in a row could not be made. */
  failures?: number;
}

const PIECE_S = 4;
/** One piece has to come whole, so a film cut less often than this keeps the list that grows. */
const LONGEST_PIECE_S = 30;
const LAST_PIECE_S = 2.5;
/** A list of a longer one would be too large. */
const LONGEST_FILM_S = 24 * 3600;
/** How much sooner than the film says its picture may end. */
const ENDS_SOONER_S = 30;
const CLOSE_S = 0.02;
const BEGINNING = 64 * 1024;
const LARGEST_BEGINNING = 4 * 1024 * 1024;

function planned(places: Iterable<number>, duration: number): number[] | undefined {
  const cuts = [0];
  for (const place of places) if (place >= cuts.at(-1)! + PIECE_S - CLOSE_S && place <= duration - LAST_PIECE_S) cuts.push(place);
  return cuts.some((cut, n) => (cuts[n + 1] ?? duration) - cut > LONGEST_PIECE_S) ? undefined : cuts;
}

/** A copied picture can be cut only at its keyframes, a converted one anywhere before the last of them: the sound
 *  of a film may go on without a picture, and there is nothing to cut then. */
export function cutPlaces(duration: number | undefined, keyframes: number[] | undefined, copied: boolean): number[] | undefined {
  if (duration === undefined || !Number.isFinite(duration) || duration <= LAST_PIECE_S || duration > LONGEST_FILM_S) return undefined;
  if (copied) return keyframes && planned(keyframes, duration);
  const last = Math.min(duration, keyframes?.at(-1) ?? duration);
  return planned(Array.from({ length: Math.floor(last / PIECE_S) + 1 }, (_, n) => n * PIECE_S), duration);
}

export function pieceAt(cuts: readonly number[], time: number): number {
  let low = 0, high = cuts.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (cuts[middle]! <= time + CLOSE_S) low = middle; else high = middle - 1;
  }
  return low;
}

export const pieceEnd = ({ cuts, end }: Pick<WholeFilm, "cuts" | "end">, piece: number) => cuts[piece + 1] ?? end;

/** The list of the whole film, with the names FFmpeg would give its header. */
export function wholePlaylist(film: WholeFilm, address: (file: string) => string = (file) => file): string {
  const lengths = film.cuts.map((cut, piece) => pieceEnd(film, piece) - cut);
  return ["#EXTM3U", "#EXT-X-VERSION:7", `#EXT-X-TARGETDURATION:${Math.ceil(Math.max(...lengths))}`, "#EXT-X-MEDIA-SEQUENCE:0", "#EXT-X-PLAYLIST-TYPE:VOD",
    ...(film.at > 0 ? [`#EXT-X-START:TIME-OFFSET=${film.at.toFixed(3)},PRECISE=YES`] : []),
    "#EXT-X-INDEPENDENT-SEGMENTS", `#EXT-X-MAP:URI="${address("init.mp4")}"`,
    ...lengths.flatMap((length, piece) => [`#EXTINF:${length.toFixed(6)},`, address(`piece-${piece}.m4s`)]), "#EXT-X-ENDLIST", ""].join("\n");
}

interface Box { type: string; start: number; end: number }

function* boxes(bytes: Buffer, from = 0, to = bytes.length): Generator<Box> {
  for (let at = from; at + 8 <= to;) {
    const size = bytes.readUInt32BE(at);
    if (size < 8 || at + size > to) return;
    yield { type: bytes.toString("latin1", at + 4, at + 8), start: at + 8, end: at + size };
    at += size;
  }
}

const inside = (bytes: Buffer, box: Box | undefined, ...types: string[]): Box | undefined =>
  types.reduce((found: Box | undefined, type) => found && [...boxes(bytes, found.start, found.end)].find((one) => one.type === type), box);

interface HeaderTrack { id: number; video: boolean; scale: number; /** What the decoder is told. */ decoder?: Buffer; /** Where the edit list says what is skipped. */ edit?: { at: number; long: boolean } }

function* headerTracks(header: Buffer): Generator<HeaderTrack> {
  const film = [...boxes(header)].find(({ type }) => type === "moov");
  for (const track of film ? boxes(header, film.start, film.end) : []) {
    if (track.type !== "trak") continue;
    const names = inside(header, track, "tkhd"), clock = inside(header, track, "mdia", "mdhd"), handler = inside(header, track, "mdia", "hdlr"), told = inside(header, track, "mdia", "minf", "stbl", "stsd"), edit = inside(header, track, "edts", "elst");
    if (!names || !clock || !handler) continue;
    const long = edit !== undefined && header[edit.start] === 1;
    yield {
      id: header.readUInt32BE(names.start + (header[names.start] === 1 ? 20 : 12)),
      video: header.toString("latin1", handler.start + 8, handler.start + 12) === "vide",
      scale: header.readUInt32BE(clock.start + (header[clock.start] === 1 ? 20 : 12)),
      ...(told ? { decoder: header.subarray(told.start, told.end) } : {}),
      ...(edit ? { edit: { at: edit.start + (long ? 16 : 12), long } } : {}),
    };
  }
}

const skippedBy = (header: Buffer, { edit }: HeaderTrack) => !edit ? 0 : Math.max(0, edit.long ? Number(header.readBigInt64BE(edit.at)) : header.readInt32BE(edit.at));

/** Each track of the first fragment: its number and where its time is written. */
function* fragments(piece: Buffer): Generator<{ id: number; time: Box; run?: Box }> {
  const part = [...boxes(piece)].find(({ type }) => type === "moof");
  for (const track of part ? boxes(piece, part.start, part.end) : []) {
    const head = track.type === "traf" ? inside(piece, track, "tfhd") : undefined, time = head && inside(piece, track, "tfdt");
    if (head && time) yield { id: piece.readUInt32BE(head.start + 4), time, run: inside(piece, track, "trun") };
  }
}

/** The film time of the first picture of a piece FFmpeg wrote. A seek lands on the keyframe before the one
 *  asked for as often as on it, so the piece itself has to say. */
export function firstPicture(header: Buffer, piece: Buffer): number | undefined {
  const video = [...headerTracks(header)].find((track) => track.video);
  const mine = video && [...fragments(piece)].find(({ id }) => id === video.id);
  if (!mine?.run || !video?.scale) return undefined;
  const { time, run } = mine;
  const { first, shown: place } = runFields(piece, run);
  const shown = place === undefined ? 0 : piece.readInt32BE(first + place);
  return (decodedAt(piece, time) + shown - skippedBy(header, video)) / video.scale;
}

/** How much later each track has to be written for a player that has the header of another run. Where a run starts
 *  decides how much its header skips before the first picture. Nothing when the two differ in anything else. */
export type HeaderShift = Map<number, number>;
export function headerShift(served: Buffer, own: Buffer): HeaderShift | undefined {
  const shift: HeaderShift = new Map();
  if (served.equals(own)) return shift;
  // Not byte by byte: FFmpeg also writes wider numbers once a run starts late enough.
  const mine = [...headerTracks(served)], others = [...headerTracks(own)];
  if (!mine.length || mine.length !== others.length) return undefined;
  for (const [n, track] of mine.entries()) {
    const other = others[n]!;
    if (track.id !== other.id || track.video !== other.video || track.scale !== other.scale || !track.decoder || !other.decoder?.equals(track.decoder)) return undefined;
    const later = skippedBy(served, track) - skippedBy(own, other);
    if (later) shift.set(track.id, later);
  }
  return shift;
}

/** Writes the times of a piece for that header. The boxes that hold them are at its beginning. */
export function shiftPiece(beginning: Buffer, shift: HeaderShift): void {
  for (const { id, time, run } of fragments(beginning)) {
    const later = shift.get(id);
    if (!later) continue;
    const moved = decodedAt(beginning, time) + later;
    if (beginning[time.start] === 1) beginning.writeBigUInt64BE(BigInt(Math.max(0, moved)), time.start + 4);
    else beginning.writeUInt32BE(Math.max(0, moved), time.start + 4);
    // Nothing is decoded before the film starts, so there the pictures are shown that much sooner instead.
    if (moved < 0 && run) showSooner(beginning, run, -moved);
  }
}

const decodedAt = (bytes: Buffer, time: Box) => bytes[time.start] === 1 ? Number(BigInt.asIntN(64, bytes.readBigUInt64BE(time.start + 4))) : bytes.readUInt32BE(time.start + 4);

/** The number and places of the optional fields of a `trun`. */
function runFields(bytes: Buffer, run: Box) {
  const flags = bytes.readUInt32BE(run.start) & 0xffffff, field = (flag: number) => flags & flag ? 4 : 0;
  return {
    count: bytes.readUInt32BE(run.start + 4), first: run.start + 8 + field(0x1) + field(0x4),
    size: field(0x100) + field(0x200) + field(0x400) + field(0x800), shown: flags & 0x800 ? field(0x100) + field(0x200) + field(0x400) : undefined,
  };
}

function showSooner(bytes: Buffer, run: Box, by: number): void {
  const { count, first, size, shown } = runFields(bytes, run);
  if (shown === undefined) return;
  bytes[run.start] = 1;
  for (let at = first + shown, n = 0; n < count && at + 4 <= run.end; n += 1, at += size) bytes.writeInt32BE(bytes.readInt32BE(at) - by, at);
}

/** One piece as it is sent: its files behind one another, in the time of the header the player has. */
export async function* pieceBytes(files: readonly FileHandle[], shift: HeaderShift, highWaterMark: number): AsyncGenerator<Buffer> {
  for (const file of files) {
    let sent = 0;
    if (shift.size) {
      const beginning = await beginningOf(file);
      shiftPiece(beginning, shift);
      sent = beginning.length;
      yield beginning;
    }
    yield* file.createReadStream({ start: sent, highWaterMark, autoClose: false }) as AsyncIterable<Buffer>;
  }
}

async function beginningOf(file: FileHandle): Promise<Buffer> {
  const read = async (length: number) => { const bytes = Buffer.alloc(length); return bytes.subarray(0, (await file.read(bytes, 0, length, 0)).bytesRead); };
  for (let length = BEGINNING; ; length *= 4) {
    const bytes = await read(length);
    if (bytes.length < length || length >= LARGEST_BEGINNING || [...boxes(bytes)].some(({ type }) => type === "moof")) return bytes;
  }
}

export interface RunParts { start: number; end: number; ended: boolean; parts: Array<{ file: string; start: number }> }

/** What one run of the conversion has written so far, in the time of the film. */
export function runReader(directory: string): () => RunParts | undefined {
  const list = path.join(directory, "index-0.m3u8");
  let seen = "", start: number | undefined, made: RunParts | undefined;
  return () => {
    try {
      const { mtimeMs, size } = statSync(list);
      if (seen === `${mtimeMs}:${size}`) return made;
      const playlist = readFileSync(list, "utf8");
      const parts: RunParts["parts"] = [];
      let at = 0;
      for (const [, length, file] of playlist.matchAll(/^#EXTINF:(\d+(?:\.\d+)?),\s*\n([\w-]+\.m4s)/gm)) {
        parts.push({ file: path.join(directory, file!), start: at });
        at += Number(length);
      }
      if (!parts.length) return undefined;
      start ??= firstPicture(readFileSync(path.join(directory, "init.mp4")), readFileSync(parts[0]!.file));
      if (start === undefined) return undefined;
      for (const part of parts) part.start += start;
      made = { start, end: start + at, ended: playlist.includes("#EXT-X-ENDLIST"), parts };
      seen = `${mtimeMs}:${size}`;
    } catch { /* Not written yet, or already deleted. */ }
    return made;
  };
}

/** The files that make one piece; "later" when the run has yet to come to it, "never" when it does not go there. */
export function pieceFiles(film: Pick<WholeFilm, "cuts" | "end">, piece: number, run: RunParts | undefined): string[] | "later" | "never" {
  if (!run) return "later";
  const from = film.cuts[piece]! - CLOSE_S, to = piece + 1 < film.cuts.length ? film.cuts[piece + 1]! - CLOSE_S : Number.POSITIVE_INFINITY;
  // A converted picture starts with the first frame after the place asked for.
  if (run.start > from + 2 * CLOSE_S + 0.1) return "never";
  if (run.end < to) {
    if (!run.ended) return "later";
    // A source that died half way leaves a run that ended too.
    if (run.end < film.end - ENDS_SOONER_S) return "never";
  }
  const files = run.parts.filter(({ start }) => start >= from && start < to).map(({ file }) => file);
  return files.length ? files : "never";
}
