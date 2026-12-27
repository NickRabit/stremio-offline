import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { SaxesParser } from "saxes";
import { isInside, posixBase, posixDir } from "./libraries.js";
import type { LibraryCandidate } from "./library-candidates.js";
import {
  AUTO_ACCEPT_MIN_SCORE, candidateTitles, isExtraName, lookupAnswer, normalizeTitle, scoreHit, titleSimilarity, unitFor, yearFromMeta,
  type TitleKind, type TitleUnit,
} from "./library-match.js";
import { parseMediaName, parseMediaPath, partSignature, type ParsedMedia } from "./library-parse.js";
import { beforeEpisode, startsWithEpisode, isPathWithin, isVideo } from "./library.js";
import type { TmdbExternalIdResult, TmdbFindResult } from "./tmdb.js";
import type { MetaItem } from "./types.js";

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_FILES = 20;
const MAX_ELEMENTS = 100_000;
const MAX_DEPTH = 64;
const MAX_TITLE = 300;
/** A title has one name and one original name. Every one more is a search somebody pays for. */
const MAX_TITLES = 4;
const MAX_GUIDE = 4_000;
const READ_TIMEOUT_MS = 5_000;
const MAX_NAME_SEARCHES = 4;
/** How close a stated title has to come to a name of the record. */
const TITLE_AGREES = 0.8;

export type NfoProvider = "imdb" | "tmdb" | "tvdb";
export type NfoIds = Partial<Record<NfoProvider, string>>;
/** `otherYears` are the years the file states besides `year`. */
export interface NfoFacts { ids: NfoIds; titles: string[]; year?: number; otherYears?: number[] }

/** `unusable` is a file that was read and says nothing; `unread` is one the disk did not hand
 *  over, which says nothing about the file and is asked again by a later run. */
export type NfoReading =
  | { status: "read"; file: string; facts: NfoFacts }
  | { status: "unusable" | "contradiction" | "unread"; file: string };

// ---- Which files belong to a unit

export const stemOf = (file: string) => posixBase(file).replace(/\.[^.]+$/, "");
export const foldName = (name: string) => name.normalize("NFC").toLowerCase();

/** Adds the NFO files the walk passed to the units they belong to, so nothing later has to
 *  list a folder again. A unit without one stays exactly as it was. */
export function withNfoFiles(units: TitleUnit[], paths: Iterable<string>, limit = MAX_FILES): TitleUnit[] {
  const folders = new Map<string, Map<string, string[]>>();
  for (const file of paths) {
    const folder = posixDir(file);
    const names = folders.get(folder) ?? new Map<string, string[]>();
    folders.set(folder, names);
    const name = foldName(posixBase(file));
    // A disk that tells case apart can hold two of one name, and they may disagree.
    names.set(name, [...names.get(name) ?? [], file]);
  }
  if (!folders.size) return units;
  const find = (folder: string, name: string) => folders.get(folder)?.get(foldName(name)) ?? [];
  return units.map((unit) => {
    const nfoFiles = nfoFilesOf(unit, find).slice(0, limit);
    return nfoFiles.length ? { ...unit, nfoFiles } : unit;
  });
}

function nfoFilesOf(unit: TitleUnit, find: (folder: string, name: string) => string[]): string[] {
  const byFolder = !isVideo(posixBase(unit.key));
  if (unit.kind === "series") return byFolder ? find(unit.key, "tvshow.nfo") : [];
  const videos = unit.sampleFiles.filter((file) => !isExtraName(posixBase(file)));
  const found = new Set<string>();
  const add = (files: string[]) => { for (const file of files) found.add(file); };
  for (const video of videos) {
    const name = `${stemOf(video)}.nfo`;
    // Beside other films even a "movie.mkv" cannot claim the file that is named for a folder.
    if (byFolder || foldName(name) !== "movie.nfo") add(find(posixDir(video), name));
  }
  if (byFolder) for (const folder of new Set([unit.key, ...videos.map(posixDir)])) add(find(folder, "movie.nfo"));
  return [...found];
}

/** Which files a remembered search has seen, by name alone. It survives a renamed folder. */
export function nfoSignature(unit: TitleUnit): string | undefined {
  if (!unit.nfoFiles?.length) return undefined;
  const names = unit.nfoFiles
    .map((file) => (isPathWithin(file, unit.key) ? file.slice(unit.key.length + 1) : posixBase(file)))
    .sort();
  return createHash("sha1").update(names.join("\n")).digest("hex").slice(0, 16);
}

/** Whether a picture for this key would land beside a title that has an NFO file. A folder holds
 *  one also when the file belongs to another title that lies right there. */
export function besideNfo(key: string, units: TitleUnit[]): boolean {
  return Boolean(unitFor(key, units)?.nfoFiles?.length) || units.some((other) => other.nfoFiles?.some((file) => posixDir(file) === key));
}

// ---- Reading and parsing one file

export interface NfoLocation {
  absolute: string;
  root: string;
  /** Roots of other libraries inside this one. */
  excluded: string[];
}

/** The file did not have to answer this way: a missing, refused or foreign file is a fact, and
 *  only the rest is a disk that failed. */
const SETTLED_ERRORS = new Set(["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP", "EISDIR", "ENXIO"]);

async function readRegular(location: NfoLocation): Promise<Buffer | undefined> {
  const real = await realpath(location.absolute);
  if (!isInside(real, await realpath(location.root))) return undefined;
  for (const other of location.excluded) {
    if (isInside(real, await realpath(other).catch(() => path.resolve(other)))) return undefined;
  }
  const handle = await open(real, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_BYTES) return undefined;
    // The path is resolved again: what was checked above has to be what was opened.
    if (await realpath(location.absolute) !== real) return undefined;
    const now = await stat(real);
    if (now.dev !== info.dev || now.ino !== info.ino) return undefined;
    const buffer = Buffer.alloc(MAX_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, Math.min(256 * 1024, buffer.length - length), length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    return length > MAX_BYTES ? undefined : buffer.subarray(0, length);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export interface NfoReaderOpts {
  locate: (key: string) => NfoLocation | undefined;
  timeoutMs?: number;
  /** Replaced by a test to make a disk hang. */
  readFile?: (location: NfoLocation) => Promise<Buffer | undefined>;
}

export class NfoReader {
  /** A read that outlived its deadline still holds a thread of the pool everything else uses. */
  private hanging = false;

  constructor(private readonly opts: NfoReaderOpts) {}

  async read(unit: TitleUnit): Promise<NfoReading> {
    const files = unit.nfoFiles ?? [];
    const file = files[0] ?? "";
    if (this.hanging) return { status: "unread", file };
    let expired = false;
    const readFile = this.opts.readFile ?? readRegular;
    const work = (async (): Promise<NfoReading> => {
      const found: Array<{ file: string; facts: NfoFacts }> = [];
      for (const key of files) {
        if (expired) break;
        const location = this.opts.locate(key);
        if (!location) continue;
        let data: Buffer | undefined;
        try { data = await readFile(location); }
        catch (error) {
          if (SETTLED_ERRORS.has((error as NodeJS.ErrnoException).code ?? "")) continue;
          return { status: "unread", file: key };
        }
        const facts = data && parseNfo(data, unit.kind);
        if (facts) found.push({ file: key, facts });
      }
      if (!found.length) return { status: "unusable", file };
      const facts = combine(found.map((entry) => entry.facts));
      return facts ? { status: "read", file: found[0]!.file, facts } : { status: "contradiction", file: found[0]!.file };
    })();
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<NfoReading>((resolve) => {
      timer = setTimeout(() => {
        expired = true;
        this.hanging = true;
        void work.finally(() => { this.hanging = false; });
        resolve({ status: "unread", file });
      }, this.opts.timeoutMs ?? READ_TIMEOUT_MS);
    });
    try { return await Promise.race([work, deadline]); }
    finally { clearTimeout(timer); }
  }
}

/** Two files of one unit, or nothing when they are about two different titles. */
function combine(all: NfoFacts[]): NfoFacts | undefined {
  const result: NfoFacts = { ...all[0]!, ids: { ...all[0]!.ids }, titles: [...all[0]!.titles] };
  for (const next of all.slice(1)) {
    const shared = (Object.keys(next.ids) as NfoProvider[]).filter((provider) => result.ids[provider]);
    if (shared.some((provider) => result.ids[provider] !== next.ids[provider])) return undefined;
    if (!shared.length) {
      if (result.year && next.year && Math.abs(result.year - next.year) > 1) return undefined;
      if (result.titles.length && next.titles.length
        && !next.titles.some((title) => result.titles.some((known) => titleSimilarity(title, known) >= TITLE_AGREES))) return undefined;
    }
    result.ids = { ...next.ids, ...result.ids };
    result.titles = [...new Set([...result.titles, ...next.titles])];
    if (result.titles.length > MAX_TITLES) return undefined;
    Object.assign(result, statedYears([...yearsOf(result), ...yearsOf(next)]));
  }
  return result;
}

const yearsOf = (facts: NfoFacts) => [...(facts.year ? [facts.year] : []), ...facts.otherYears ?? []];
const statedYears = ([year, ...rest]: number[]): Pick<NfoFacts, "year" | "otherYears"> => {
  const others = [...new Set(rest)].filter((other) => other !== year);
  return { ...(year ? { year } : {}), ...(others.length ? { otherYears: others } : {}) };
};

function decode(data: Buffer): string {
  const decoded = (label: string, bytes: Buffer, fatal = false) => new TextDecoder(label, { fatal }).decode(bytes);
  if (data[0] === 0xff && data[1] === 0xfe) return decoded("utf-16le", data);
  if (data[0] === 0xfe && data[1] === 0xff) return decoded("utf-16be", data);
  const bom = data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf;
  const declared = bom ? undefined : /^\s*<\?xml[^>]*\sencoding\s*=\s*["']([\w.:-]+)["']/i.exec(data.toString("latin1", 0, 200))?.[1];
  for (const label of [declared, "utf-8"]) {
    // A UTF-16 declaration this function could read as single bytes is not true.
    if (!label || /^utf-?16/i.test(label)) continue;
    try { return decoded(label, data, true); } catch { /* the next guess */ }
  }
  return decoded("windows-1252", data);
}

const STOP = Symbol("root closed");
const ID_FORMAT: Record<NfoProvider, RegExp> = { imdb: /^tt\d{7,10}$/, tmdb: /^[1-9]\d{0,9}$/, tvdb: /^[1-9]\d{0,9}$/ };
const ID_ELEMENTS: Record<string, NfoProvider> = { imdbid: "imdb", imdb_id: "imdb", tmdbid: "tmdb", tvdbid: "tvdb" };
const YEAR_ELEMENTS = new Set(["year", "premiered"]);
const TITLE_ELEMENTS = new Set(["title", "originaltitle"]);

/** What an NFO file says about the identity of its title, or nothing when it is not one of
 *  this kind or not well formed. Only direct children of the root count: every actor carries
 *  an id of its own. */
export function parseNfo(data: Buffer, kind: TitleKind): NfoFacts | undefined {
  const wantedRoot = kind === "series" ? "tvshow" : "movie";
  const ids = new Map<NfoProvider, Set<string>>();
  const titles: string[] = [];
  let bareId = "";
  let guide = "";
  const years: number[] = [];
  let premiered: number | undefined;
  let depth = 0;
  let elements = 0;
  let child: { name: string; provider?: NfoProvider; text: string } | undefined;

  const claim = (provider: NfoProvider, value: string) => {
    if (!ID_FORMAT[provider].test(value)) return;
    ids.set(provider, (ids.get(provider) ?? new Set()).add(value));
  };
  const finish = ({ name, provider, text }: NonNullable<typeof child>) => {
    const value = text.trim();
    if (!value) return;
    if (provider) claim(provider, value);
    else if (name === "id") { if (/^tt/.test(value)) claim("imdb", value); else bareId ||= value; }
    else if (name === "episodeguide") guide = value;
    else if (TITLE_ELEMENTS.has(name)) { 
      if (value.length > MAX_TITLE || titles.includes(value)) return;
      if (titles.length === MAX_TITLES) throw new Error("The NFO file names too many titles.");
      titles.push(value);
    }
    else {
      const stated = /^(18|19|20)\d{2}(?!\d)/.exec(value);
      if (!stated) return;
      if (name === "year") years.push(Number(stated[0])); else premiered ??= Number(stated[0]);
    }
  };
  const append = (text: string) => {
    if (!child || child.text.length > MAX_GUIDE) return;
    if (depth === 2 || child.name === "episodeguide") child.text += text.slice(0, MAX_GUIDE);
  };

  const parser = new SaxesParser();
  parser.on("error", (error) => { throw error; });
  parser.on("opentag", (tag) => {
    depth += 1;
    elements += 1;
    if (depth > MAX_DEPTH || elements > MAX_ELEMENTS) throw new Error("The NFO file is too complex.");
    const name = tag.name.toLowerCase();
    if (depth === 1 && name !== wantedRoot) throw new Error("The NFO file is about something else.");
    const attributes = Object.entries(tag.attributes as Record<string, string>);
    if (depth > 2) {
      if (child?.name === "episodeguide") append(` ${attributes.map(([, value]) => value).join(" ")} `);
      return;
    }
    if (depth !== 2) return;
    const type = name === "uniqueid" ? attributes.find(([key]) => key.toLowerCase() === "type")?.[1].trim().toLowerCase() : undefined;
    const provider = type ? (["imdb", "tmdb", "tvdb"] as const).find((known) => known === type) : ID_ELEMENTS[name];
    const read = provider || name === "id" || name === "episodeguide" || TITLE_ELEMENTS.has(name) || YEAR_ELEMENTS.has(name);
    child = read ? { name, provider, text: "" } : undefined;
  });
  parser.on("text", append);
  parser.on("cdata", append);
  parser.on("closetag", () => {
    if (depth === 2 && child) { finish(child); child = undefined; }
    depth -= 1;
    // Kodi allows a bare link after the root, which is not XML any more.
    if (depth === 0) throw STOP;
  });

  try {
    parser.write(decode(data).replace(/^\uFEFF/, "")).close();
    return undefined;
  } catch (error) {
    if (error !== STOP) return undefined;
  }

  // The scrapers of old wrote the TVDB id of a show as a bare number. The guide address next to
  // it is what says whose number it is.
  const guided = kind === "series" ? guideTvdbIds(guide) : new Set<string>();
  if (guided.size === 1 && guided.has(bareId)) claim("tvdb", bareId);

  const facts: NfoFacts = { ids: {}, titles, ...statedYears(years.length || !premiered ? years : [premiered]) };
  for (const [provider, values] of ids) if (values.size === 1) facts.ids[provider] = [...values][0]!;
  return Object.keys(facts.ids).length || facts.titles.length || facts.year ? facts : undefined;
}

/** The TVDB ids an episode guide names: as a property, or in an address of that site. */
function guideTvdbIds(guide: string): Set<string> {
  const found = new Set<string>();
  for (const [, id] of guide.matchAll(/\btvdb(?:id)?["']?\s*[:=]\s*["']?(\d+)(?![\w-])/gi)) found.add(id!);
  for (const [address] of guide.matchAll(/thetvdb\.com[^\s{]*(?:\{[^}]*\})?/gi)) {
    for (const [, id] of address.matchAll(/(?:\/series\/|[?&](?:series)?id=|"id"\s*:\s*"?)(\d+)(?![\w-])/gi)) found.add(id!);
  }
  return found;
}

// ---- From an id to a record

export interface NfoCatalogue {
  /** The title behind an id with its year and original name, marking a provider that failed. */
  metadata(kind: TitleKind, id: string, outcome: { failed: boolean }): Promise<MetaItem | null>;
  /** Absent without a TMDB key. */
  tmdb?: {
    imdbOf(kind: TitleKind, tmdbId: number): Promise<TmdbExternalIdResult>;
    tmdbOf(kind: TitleKind, imdb: string): Promise<number | null>;
    fromTvdb(kind: TitleKind, tvdbId: string): Promise<TmdbFindResult>;
  };
  /** The id as an installed addon spells it, when one declares the prefix. */
  prefixed(provider: "tmdb" | "tvdb", id: string): string | undefined;
}

/** Whether the other id of the file is this title's too. `unverified` is one nobody could check. */
export type NfoPair = "same" | "other" | "unverified";

/** An answer that never came is not the answer "there is none". */
export type NfoResolution =
  | { status: "found"; item: MetaItem; by: NfoProvider; pair?: NfoPair }
  | { status: "absent" }
  | { status: "failed"; by: NfoProvider };

export async function resolveNfoIds(kind: TitleKind, ids: NfoIds, catalogue: NfoCatalogue): Promise<NfoResolution> {
  const { tmdb } = catalogue;
  const read = async (id: string): Promise<MetaItem | "absent" | "failed"> => {
    const outcome = { failed: false };
    const answer = lookupAnswer(await catalogue.metadata(kind, id, outcome), kind, id);
    if (answer?.name) return { ...answer, id, type: kind };
    return !answer && outcome.failed ? "failed" : "absent";
  };
  const byImdb = async (imdb: string) => {
    const item = await read(imdb);
    if (typeof item === "string") return item;
    const tmdbId = await tmdb?.tmdbOf(kind, imdb).catch(() => null);
    return tmdbId ? { ...item, tmdbId: `tmdb:${tmdbId}` } : item;
  };
  const byTmdb = async (id: string) => {
    if (!tmdb) {
      const spelled = catalogue.prefixed("tmdb", id);
      return spelled ? read(spelled) : "absent" as const;
    }
    const own = `tmdb:${id}`;
    const external = await tmdb.imdbOf(kind, Number(id));
    if (external.status === "found") {
      const item = await read(external.imdb);
      return typeof item === "string" ? item : { ...item, tmdbId: own };
    }
    // TMDB answers an unknown title the way it answers a failure here; the title itself tells.
    const item = await read(own);
    if (typeof item === "string") return item;
    return external.status === "failed" ? "failed" as const : { ...item, tmdbId: own };
  };
  const byTvdb = async (id: string) => {
    if (!tmdb) {
      const spelled = catalogue.prefixed("tvdb", id);
      return spelled ? read(spelled) : "absent" as const;
    }
    const found = await tmdb.fromTvdb(kind, id);
    if (found.status === "found") return byTmdb(String(found.tmdbId));
    return found.status === "failed" ? "failed" as const : "absent" as const;
  };
  for (const [by, resolve] of [["imdb", byImdb], ["tmdb", byTmdb], ["tvdb", byTvdb]] as const) {
    const id = ids[by];
    if (!id) continue;
    const item = await resolve(id);
    if (item === "failed") return { status: "failed", by };
    if (item === "absent") continue;
    if (!ids.imdb || !ids.tmdb) return { status: "found", item, by };
    const pair = await pairOf(item, { imdb: ids.imdb, tmdb: ids.tmdb });
    return pair === "failed" ? { status: "failed", by: "tmdb" } : { status: "found", item, by, pair };
  }
  return { status: "absent" };

  async function pairOf(item: MetaItem, both: { imdb: string; tmdb: string }): Promise<NfoPair | "failed"> {
    if (/^tt/.test(item.id) && item.id !== both.imdb) return "other";
    if (typeof item.tmdbId === "string") {
      if (item.tmdbId !== `tmdb:${both.tmdb}`) return "other";
      return item.id === both.imdb ? "same" : "unverified";
    }
    if (!tmdb) return "unverified";
    const other = await tmdb.imdbOf(kind, Number(both.tmdb));
    if (other.status === "found") return other.imdb === both.imdb ? "same" : "other";
    // Only a title that is not there at all explains why its other id did not come.
    if (other.status === "failed" && await read(`tmdb:${both.tmdb}`) !== "absent") return "failed";
    return "unverified";
  }
}

// ---- Whether to believe it

export type NfoVerdict = "agrees" | "disagrees" | "unanswered";
/** The trusted title search. `failed` says that an empty answer is not one. */
export type NfoSearch = (parsed: ParsedMedia) => Promise<{ found: LibraryCandidate[]; failed: boolean }>;

const isSameTitle = (candidate: MetaItem, record: MetaItem) =>
  candidate.id === record.id || candidate.id === record.tmdbId;
const asParsed = (title: string, year?: number): ParsedMedia => ({ title, query: title, ...(year ? { year } : {}) });
const yearsApart = (left: number | undefined, right: number | undefined) => left != null && right != null && Math.abs(left - right) > 1;

/** Whether everything the file states fits the record its id leads to. A file copied from
 *  another title and half edited does not. */
export async function judgeFacts(facts: NfoFacts, record: MetaItem, kind: TitleKind, search: NfoSearch, pair?: NfoPair): Promise<NfoVerdict> {
  const years = yearsOf(facts);
  if (years.some((year) => yearsApart(year, yearFromMeta(record)) || years.some((other) => yearsApart(year, other)))) return "disagrees";
  if (pair === "other") return "disagrees";
  // An id nobody could check needs the title to speak for the other one.
  if (!facts.titles.length) return pair === "unverified" ? "disagrees" : "agrees";
  // Numbers are compared before any likeness: they say the same in every language.
  const parts = (titles: string[]) => new Set(titles.map((title) => partSignature(title, true)).filter(Boolean));
  const stated = parts(facts.titles);
  const known = parts(candidateTitles(record));
  if (stated.size > 1 || (known.size && [...stated].some((part) => !known.has(part)))) return "disagrees";
  const close = facts.titles.map((title) => ({ title, hit: scoreHit(asParsed(title, facts.year), record, kind) }))
    .filter(({ hit }) => hit.titleSimilarity >= TITLE_AGREES);
  // Another number is another film. A name that leaves the number out may just be the original
  // one, as long as the other name fits.
  if (close.some(({ title, hit }) => hit.partConflict && partSignature(title, true))) return "disagrees";
  if (close.some(({ hit }) => !hit.partConflict && !hit.sideMatch)) return "agrees";
  if (close.some(({ hit }) => hit.partConflict)) return "disagrees";
  // The title may be in a language the record does not carry. The provider knows the others.
  let failed = false;
  for (const title of facts.titles) {
    const answer = await search(asParsed(title, facts.year));
    if (answer.found[0] && isSameTitle(answer.found[0].item, record)) return "agrees";
    failed ||= answer.failed;
  }
  return failed ? "unanswered" : "disagrees";
}

/** Names that say a video is a video. */
const GENERIC_NAME = /^(?:movie|film|video|title|disc|dvd|bluray|feature|main movie|main feature|untitled|sample)(?: \d+)*$/;

/** A title without the number that says which part it is, so "Film" and "Film 3" read as one name. */
const withoutPart = (title: string) =>
  normalizeTitle(title).replace(/(?<=.)(?: (?:part|vol|volume|chapter|teil|partie|parte|cast|dil|diel))? (?:\d{1,2}|[ivx]+)$/, "");

/** What the episodes write before their number. Where nothing says it is an episode number, only
 *  words that most of those files share are the show's; the rest are names of episodes. A number
 *  there may also belong to the show ("Station 19 - 01"): when one of its `titles` says so, the
 *  number of an episode still follows, and most of the files have it. */
function showNames(videos: string[], titles: string[]): string[] {
  const written = videos.flatMap((file) => {
    const entry = beforeEpisode(file);
    return entry ? [{ ...entry, file, words: `${normalizeTitle(entry.name)} ` }] : [];
  });
  const loose = written.filter((entry) => entry.loose);
  const most = (count: number) => count * 2 > loose.length;
  const names = new Set(written.filter((entry) => !entry.loose).map((entry) => entry.name));
  for (const title of titles) {
    const known = `${normalizeTitle(title)} `;
    if (!/\d/.test(known)) continue;
    const carries = ({ file, words }: { file: string; words: string }) => {
      const whole = `${normalizeTitle(stemOf(file))} `;
      return known.startsWith(words) && whole.startsWith(known) && startsWithEpisode(whole.slice(known.length).trim());
    };
    if (most(loose.filter(carries).length)) return [...names.add(title)];
  }
  const counts = new Map<string, number>();
  for (const { words } of loose) counts.set(words, (counts.get(words) ?? 0) + 1);
  for (const { name, words } of loose) if (most(counts.get(words)!)) names.add(name);
  return [...names];
}

/** What the folder and its videos call the title, each name on its own. */
function namesOf(unit: TitleUnit, titles: string[]): { folder?: ParsedMedia; videos: ParsedMedia[] } {
  const videos = unit.sampleFiles.filter((file) => !isExtraName(posixBase(file)));
  const own = unit.kind === "series"
    ? showNames(videos, titles).map((name) => parseMediaName(name))
    : videos.map((file) => parseMediaName(stemOf(file)));
  const seen = new Set<string>();
  const videoNames = own.filter((name) => {
    const key = `${normalizeTitle(name.title)}|${partSignature(name.title, true)}|${name.year ?? ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { ...(isVideo(posixBase(unit.key)) ? {} : { folder: parseMediaPath(posixBase(unit.key)) }), videos: videoNames };
}

/** Whether the names of the folder and its videos speak against the record. They are the only
 *  evidence an NFO file copied from another film cannot bring along. An unreadable name says
 *  nothing, so it never disagrees. */
export async function judgeNames(unit: TitleUnit, facts: NfoFacts, record: MetaItem, search: NfoSearch): Promise<NfoVerdict> {
  const year = yearFromMeta(record) ?? facts.year;
  const titles = candidateTitles(record);
  const { folder, videos } = namesOf(unit, titles);
  const names = [...(folder ? [folder] : []), ...videos];
  for (const { providerHints } of names) {
    for (const provider of ["imdb", "tmdb", "tvdb"] as const) {
      if (providerHints?.[provider] && facts.ids[provider] && providerHints[provider] !== facts.ids[provider]) return "disagrees";
    }
  }
  const agreeing = new Set<ParsedMedia>();
  const resembling = new Set<ParsedMedia>();
  for (const name of names) {
    // "Blade Runner 2049" is not a film of 2049.
    const inTitle = titles.some((title) => normalizeTitle(title).split(" ").includes(String(name.year)));
    if (!inTitle && yearsApart(name.year, year)) return "disagrees";
    if (!normalizeTitle(name.title)) continue;
    const hit = scoreHit(name, record, unit.kind);
    if (hit.titleSimilarity < TITLE_AGREES
      && !(hit.partConflict && titles.some((title) => titleSimilarity(withoutPart(name.title), withoutPart(title)) >= TITLE_AGREES))) continue;
    resembling.add(name);
    const part = partSignature(name.title, true);
    if (!hit.partConflict || (!part && name.year != null && name.year === year)) agreeing.add(name);
    else if (part) return "disagrees";
  }
  // A video that names another part is not excused by its folder; a folder without a number is
  // by its video.
  if (videos.some((name) => resembling.has(name) && !agreeing.has(name))) return "disagrees";
  if (folder && resembling.has(folder) && !agreeing.has(folder) && !videos.some((name) => agreeing.has(name))) return "disagrees";
  // A video is named after one film, a folder may be named after a shelf: a video that fits
  // settles the folder, a folder that fits does not settle the video.
  const asked = [...videos, ...(folder && !videos.some((name) => agreeing.has(name)) ? [folder] : [])].filter((name) => {
    const title = normalizeTitle(name.title);
    return !resembling.has(name) && title && !GENERIC_NAME.test(title);
  });
  // More names than anybody would search for are not one title's.
  if (asked.length > MAX_NAME_SEARCHES) return "disagrees";
  let failed = false;
  for (const name of asked) {
    const answer = await search(name);
    // Half an answer may lack the very title that would fit.
    if (answer.failed) { failed = true; continue; }
    const named = answer.found
      .map((candidate) => scoreHit(name, candidate.item, unit.kind))
      .filter((hit) => hit.autoEligible && !hit.sideMatch && hit.score >= AUTO_ACCEPT_MIN_SCORE && hit.titleSimilarity >= 0.9);
    if (named.length && !named.some((hit) => isSameTitle(hit.item, record))) return "disagrees";
  }
  return failed ? "unanswered" : "agrees";
}

/** Ids written in the names of a film's own videos, which `parseUnit` leaves out. */
export function videoHints(unit: TitleUnit): { hints?: ParsedMedia["providerHints"]; conflicting: boolean } {
  if (unit.kind !== "movie") return { conflicting: false };
  const hints: NonNullable<ParsedMedia["providerHints"]> = {};
  for (const file of unit.sampleFiles) {
    if (isExtraName(posixBase(file))) continue;
    for (const [provider, id] of Object.entries(parseMediaName(stemOf(file)).providerHints ?? {}) as Array<[NfoProvider, string]>) {
      if (hints[provider] && hints[provider] !== id) return { conflicting: true };
      hints[provider] = id;
    }
  }
  return { ...(Object.keys(hints).length ? { hints } : {}), conflicting: false };
}

