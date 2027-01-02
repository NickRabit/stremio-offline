import { readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { normalizeLanguage } from "./language.js";
import { log } from "./logger.js";
import { transformVtt } from "./vtt.js";
import { pieceEnd, wholePlaylist, type WholeFilm } from "./whole-film.js";

/** Subtitles written into the stream itself, for a player that takes them from nowhere else. Apple's
 *  player on a television is one: the page that would draw them is not there. Every subtitle gets a
 *  list of its own beside the picture's, cut at the same places. */

/** The codecs FFmpeg turns into text; the others are pictures. */
const TEXT_CODECS = new Set(["subrip", "srt", "ass", "ssa", "mov_text", "webvtt", "text"]);
/** The cues of a file are written this much later. Those before the wanted place would otherwise be
 *  negative, and FFmpeg then moves the whole file by an amount it says nowhere. */
const SHIFT_S = 1000;
const OFFERS_LIMIT = 60;
const LABEL_LIMIT = 120;
const NEWEST_WAIT_MS = 400;
/** How long a piece waits for subtitles that are still being read, and when they are tried again after a failure. */
const PATIENCE_MS = 5000;
const AGAIN_MS = 30_000;
const MASTER = "texts.m3u8";

export interface TextOffer {
  /** What the client calls it. */
  id: string;
  label: string;
  language?: string;
  /** Its number among the subtitles of the file. */
  embedded?: number;
  /** Reads one that lies beside the film, as WebVTT. */
  load?: () => Promise<string>;
  sync: number;
  stretch: number;
}

export interface StreamTexts {
  offers: TextOffer[];
  /** The one shown from the start. */
  wanted: string | null;
  /** Seconds all of them come later than written. */
  delay: number;
  /** FFmpeg could not write those of the file. */
  withoutEmbedded?: boolean;
  /** How many runs in a row they broke; one failure may have been the source's. */
  broke?: number;
  /** Those beside the film, once read. */
  loaded: Map<string, Promise<Cue[]>>;
}

export interface Cue { start: number; end: number; settings: string; text: string }

const within = (value: unknown, low: number, high: number, otherwise: number) =>
  typeof value === "number" && Number.isFinite(value) && value >= low && value <= high ? value : otherwise;

/** One line that is safe between the quotes of a playlist. */
const plain = (value: unknown): string =>
  typeof value === "string" ? value.replace(/["\p{Cc}\p{Cf}]/gu, " ").replace(/\{\$/g, "$").replace(/\s+/g, " ").trim().slice(0, LABEL_LIMIT) : "";

/** What a client asks for. `beside` answers how to read a subtitle of an addon, or nothing when it is gone. */
export function streamTexts(raw: unknown, beside: (subtitleId: string, language?: string) => (() => Promise<string>) | undefined): StreamTexts | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const asked = raw as Record<string, unknown>;
  const offers: TextOffer[] = [];
  const labels = new Set<string>();
  for (const item of Array.isArray(asked.list) ? asked.list.slice(0, OFFERS_LIMIT) : []) {
    if (typeof item !== "object" || item === null) continue;
    const one = item as Record<string, unknown>;
    if (typeof one.id !== "string" || !/^[a-z0-9:._-]{1,64}$/i.test(one.id) || offers.some((offer) => offer.id === one.id)) continue;
    const language = typeof one.language === "string" ? normalizeLanguage(one.language) : undefined;
    const embedded = typeof one.embedded === "number" && Number.isInteger(one.embedded) && one.embedded >= 0 ? one.embedded : undefined;
    const load = embedded === undefined && typeof one.subtitleId === "string" ? beside(one.subtitleId, language) : undefined;
    if (embedded === undefined && !load) continue;
    // The player tells two subtitles apart by their names alone.
    const name = plain(one.label) || language || "?";
    let label = name;
    for (let n = 2; labels.has(label); n += 1) label = `${name} (${n})`;
    labels.add(label);
    offers.push({ id: one.id, label, language, embedded, load, sync: within(one.sync, -90, 90, 0), stretch: within(one.stretch, 0.95, 1.05, 1) });
  }
  if (!offers.length) return undefined;
  const wanted = offers.find((offer) => offer.id === asked.wanted)?.id ?? null;
  return { offers, wanted, delay: within(asked.delay, -600, 600, 0), loaded: new Map() };
}

/** Leaves out what the file turned out not to have as text. */
export function offeredFrom(texts: StreamTexts | undefined, tracks: ReadonlyArray<{ index: number; codec?: string }>): StreamTexts | undefined {
  if (!texts) return undefined;
  const readable = new Set(tracks.filter((track) => TEXT_CODECS.has(track.codec ?? "")).map((track) => track.index));
  const offers = texts.offers.filter((offer) => offer.embedded === undefined || readable.has(offer.embedded));
  if (!offers.length) return undefined;
  return { ...texts, offers, wanted: offers.some((offer) => offer.id === texts.wanted) ? texts.wanted : null };
}

/** Those the stream really has. */
export const shownTexts = (texts: StreamTexts) => texts.offers.filter((offer) => offer.embedded === undefined || !texts.withoutEmbedded);

const cuesFile = (directory: string, track: number) => path.join(directory, `cues-${track}.vtt`);

/** More outputs of the run that writes the picture: the source is read once, and a piece of the picture
 *  is never listed before the lines spoken in it have been read. */
export const textOutputs = (texts: StreamTexts | undefined, directory: string): string[] =>
  !texts || texts.withoutEmbedded ? [] : texts.offers.flatMap(({ embedded }) => embedded === undefined ? [] : [
    "-map", `0:s:${embedded}`, "-c:s", "webvtt", "-output_ts_offset", String(SHIFT_S), "-flush_packets", "1",
    "-f", "webvtt", cuesFile(directory, embedded),
  ]);

/** The address of the list that names the subtitles, in place of the one that does not. */
export const textMasterUrl = (url: string) => url.replace(/\/master\.m3u8$/, `/${MASTER}`);

const TIMING = /^((?:\d{2,}:)?\d{2}:\d{2}\.\d{3}) --> ((?:\d{2,}:)?\d{2}:\d{2}\.\d{3})[ \t]*(.*)$/m;
const seconds = (stamp: string) => stamp.split(":").reduce((sum, part) => sum * 60 + Number(part), 0);
const stamp = (value: number) => {
  const millis = Math.max(0, Math.round(value * 1000));
  const pad = (number: number, width = 2) => String(number).padStart(width, "0");
  return `${pad(Math.floor(millis / 3_600_000))}:${pad(Math.floor(millis / 60_000) % 60)}:${pad(Math.floor(millis / 1000) % 60)}.${pad(millis % 1000, 3)}`;
};

export function parseCues(text: string): Cue[] {
  const cues: Cue[] = [];
  for (const block of text.replace(/\r\n?/g, "\n").split(/\n\n+/)) {
    const match = TIMING.exec(block);
    if (!match) continue;
    const start = seconds(match[1]!), end = seconds(match[2]!);
    const spoken = block.slice(match.index + match[0].length).trim();
    if (spoken && end > start) cues.push({ start, end, settings: match[3]!.trim(), text: spoken });
  }
  return cues;
}

interface Piece { start: number; end: number }

/** The pieces of the picture listed so far, and whether that is all of them. */
export function pieces(playlist: string): { list: Piece[]; ended: boolean } {
  const list: Piece[] = [];
  let at = 0;
  for (const [, length] of playlist.matchAll(/^#EXTINF:(\d+(?:\.\d+)?)/gm)) {
    list.push({ start: at, end: at + Number(length) });
    at += Number(length);
  }
  return { list, ended: /^#EXT-X-ENDLIST/m.test(playlist) };
}

/** Adds what whoever reads the stream needs in an address. */
type Address = (file: string) => string;
const itself: Address = (file) => file;

/** How much of the picture is made. FFmpeg reports the least advanced output, here the subtitles, which can have
 *  nothing to say for half the film. Read at once, for the end of a run cannot wait for it. */
export function pictureMeter(directory: string): () => { end: number; target: number } | undefined {
  const file = path.join(directory, "index-0.m3u8");
  let seen = "", made: { end: number; target: number } | undefined;
  return () => {
    try {
      const { mtimeMs, size } = statSync(file);
      if (seen !== `${mtimeMs}:${size}`) {
        const playlist = readFileSync(file, "utf8");
        made = { end: pieces(playlist).list.at(-1)?.end ?? 0, target: Number(/^#EXT-X-TARGETDURATION:(\d+)/m.exec(playlist)?.[1] ?? 2) };
        seen = `${mtimeMs}:${size}`;
      }
    } catch { /* Not written yet, or already deleted. */ }
    return made;
  };
}

/** The picture's list with the pieces of one subtitle in place of its own. */
export function textPlaylist(playlist: string, track: number, address: Address = itself): string {
  let piece = 0;
  return playlist.split(/\r?\n/)
    .filter((line) => !/^#EXT-X-(MAP|INDEPENDENT-SEGMENTS)/.test(line))
    .map((line) => line && !line.startsWith("#") ? address(`text-${track}-${piece++}.vtt`) : line)
    .join("\n");
}

/** A line that lasts over several pieces is in every one of them, always the same. The stream starts at zero. */
export function textPiece(cues: readonly Cue[], piece: Piece): string {
  const shown = cues.filter((cue) => cue.start < piece.end && cue.end > piece.start && cue.end > 0);
  return ["WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:0,LOCAL:00:00:00.000",
    ...shown.map((cue) => `${stamp(cue.start)} --> ${stamp(cue.end)}${cue.settings ? ` ${cue.settings}` : ""}\n${cue.text}`)].join("\n\n") + "\n\n";
}

/** Apple's player refuses an HDR picture this list does not announce, or announces without its size and frame rate.
 *  Announced, it refuses it on a screen without HDR, and the client then opens the list of the picture alone. */
export interface Hdr { range: "PQ" | "HLG"; width: number; height: number; frameRate: number }

/** The names of the picture and the sound a list gives (RFC 6381), read from the header of the stream; nothing when unsure. */
export function codecsOf(init: Buffer): string | undefined {
  const at = init.indexOf("hvcC");
  const box = at < 0 ? undefined : init.subarray(at + 4, at + 17);
  if (!box || box.length < 13 || !init.includes("hvc1")) return undefined;
  let reversed = 0;
  for (let bit = 0, flags = box.readUInt32BE(2); bit < 32; bit += 1) reversed = reversed * 2 + ((flags >>> bit) & 1);
  const constraints = [...box.subarray(6, 12)];
  while (constraints.at(-1) === 0) constraints.pop();
  const picture = ["hvc1", `${["", "A", "B", "C"][box[1]! >> 6]}${box[1]! & 31}`, reversed.toString(16).toUpperCase(),
    `${box[1]! & 32 ? "H" : "L"}${box[12]}`, ...constraints.map((byte) => byte.toString(16).toUpperCase())].join(".");
  const sound = init.includes("dec3") ? "ec-3" : init.includes("dac3") ? "ac-3" : init.includes("mp4a") ? "mp4a.40.2" : undefined;
  return sound && `${picture},${sound}`;
}

export function textMaster(texts: StreamTexts, hdr?: Hdr, address: Address = itself, codecs?: string, bitrate = 0): string {
  const lines = ["#EXTM3U", "#EXT-X-VERSION:7", "#EXT-X-INDEPENDENT-SEGMENTS"];
  texts.offers.forEach((offer, track) => {
    if (!shownTexts(texts).includes(offer)) return;
    const first = offer.id === texts.wanted ? "YES" : "NO";
    lines.push(`#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="texts",NAME="${offer.label}"${offer.language ? `,LANGUAGE="${offer.language}"` : ""},DEFAULT=${first},AUTOSELECT=${first},FORCED=NO,URI="${address(`text-${track}.m3u8`)}"`);
  });
  const named = lines.length > 3 ? ',SUBTITLES="texts"' : "";
  return `${[...lines, `#EXT-X-STREAM-INF:BANDWIDTH=${Math.max(8_000_000, Math.round(bitrate * 1.5))}${hdr ? `,RESOLUTION=${hdr.width}x${hdr.height},FRAME-RATE=${hdr.frameRate.toFixed(3)}${codecs ? `,CODECS="${codecs}"` : ""},VIDEO-RANGE=${hdr.range}` : ""}${named}`, address("index-0.m3u8")].join("\n")}\n`;
}

/** Where one run of the conversion lies in the film. */
export interface TextPlace { directory: string; offset: number; streamStart: number; /** Of the whole file, in bits a second. */ bitrate?: number }

/** Those beside the film are read once. After a failure the film goes on without them, and they are tried again later. */
function beside(texts: StreamTexts, offer: TextOffer): Promise<Cue[]> {
  const known = texts.loaded.get(offer.id);
  if (known) return known;
  const loading = offer.load!()
    .then((text) => parseCues(transformVtt(text, { delay: texts.delay, sync: offer.sync, stretch: offer.stretch })))
    .catch((error: unknown) => {
      log("WARN", "Subtitles for the stream could not be read", { subtitle: offer.id, error });
      setTimeout(() => texts.loaded.delete(offer.id), AGAIN_MS).unref();
      return [];
    });
  texts.loaded.set(offer.id, loading);
  return loading;
}

/** The cues of one subtitle in the time of the stream. */
async function cuesOf(texts: StreamTexts, track: number, place: TextPlace, wait: (ms: number) => Promise<unknown>): Promise<Cue[]> {
  const offer = texts.offers[track]!;
  if (offer.embedded !== undefined) {
    const written = await readFile(cuesFile(place.directory, offer.embedded), "utf8").catch(() => "");
    const move = place.offset - SHIFT_S + texts.delay - place.streamStart;
    return parseCues(written).map((cue) => ({ ...cue, start: cue.start + move, end: cue.end + move }));
  }
  // The picture waits for its subtitles on the television, so a slow addon leaves out the first lines instead.
  return (await Promise.race([beside(texts, offer), wait(PATIENCE_MS).then(() => [])])).map((cue) => ({ ...cue, start: cue.start - place.streamStart, end: cue.end - place.streamStart }));
}

const TEXT_NAME = /^text-(\d{1,3})(?:-(\d{1,6})\.vtt|\.m3u8)$/;

export type TextFile = { type: "playlist" | "text"; body: string };

/** The same for a film told as a whole, whose list and lines are in its own time. `written` waits for the run that
 *  reads a piece and says where, or nothing when it does not come to it. */
export async function wholeTextFile(name: string, texts: StreamTexts, film: WholeFilm, address: Address, written: (piece: number) => Promise<string | undefined>, wait: (ms: number) => Promise<unknown> = sleep): Promise<TextFile | { type: "missing" } | undefined> {
  const match = TEXT_NAME.exec(name);
  if (!match) return undefined;
  const track = Number(match[1]), offer = texts.offers[track];
  if (!offer) return { type: "missing" };
  if (match[2] === undefined) {
    if (offer.load) void beside(texts, offer);
    return { type: "playlist", body: textPlaylist(wholePlaylist(film), track, address) };
  }
  const piece = Number(match[2]), start = film.cuts[piece];
  if (start === undefined) return { type: "missing" };
  const directory = offer.embedded === undefined ? "" : await written(piece);
  if (directory === undefined) return { type: "missing" };
  return { type: "text", body: textPiece(await cuesOf(texts, track, { directory, offset: 0, streamStart: 0 }, wait), { start, end: pieceEnd(film, piece) }) };
}

/** One file of the subtitles, by its name; nothing when the name means none of them. */
export async function textFile(name: string, texts: StreamTexts, place: TextPlace, hdr: Hdr | undefined, address: Address = itself, wait: (ms: number) => Promise<unknown> = sleep): Promise<TextFile | undefined> {
  if (name === MASTER) {
    const init = hdr && await readFile(path.join(place.directory, "init.mp4")).catch(() => undefined);
    return { type: "playlist", body: textMaster(texts, hdr, address, init && codecsOf(init), place.bitrate) };
  }
  const match = TEXT_NAME.exec(name);
  const track = match ? Number(match[1]) : -1;
  if (!match || !texts.offers[track]) return undefined;
  const listed = () => readFile(path.join(place.directory, "index-0.m3u8"), "utf8").catch(() => undefined);
  const playlist = await listed();
  if (playlist === undefined) return undefined;
  if (match[2] === undefined && texts.offers[track].load) void beside(texts, texts.offers[track]);
  if (match[2] === undefined) return { type: "playlist", body: textPlaylist(playlist, track, address) };
  const { list, ended } = pieces(playlist);
  const piece = list[Number(match[2])];
  if (!piece) return undefined;
  // The newest piece of the picture can be there a moment before its last line is on the disk.
  if (!ended && Number(match[2]) === list.length - 1) await wait(NEWEST_WAIT_MS);
  return { type: "text", body: textPiece(await cuesOf(texts, track, place, wait), piece) };
}
