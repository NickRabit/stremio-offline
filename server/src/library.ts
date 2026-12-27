import { createHash } from "node:crypto";
import { readdir, realpath, stat } from "node:fs/promises";
import type { Dirent } from "node:fs";
import path from "node:path";
import { foldPath, isInside, posixBase, posixDir, posixJoin, toFs } from "./libraries.js";

const VIDEO = new Set([".mkv", ".mp4", ".avi", ".m4v", ".mov", ".webm", ".ts", ".m2ts", ".wmv", ".flv", ".mpg", ".mpeg"]);

export interface LibraryFile {
  path: string; label: string; season: number | null; episode: number | null; size: number; modified: string;
}

/** The overview without files. A folder may hold thousands of items, so the list is fetched separately. */
export type LibraryKind = "movie" | "series" | "collection";

export interface LibrarySummary {
  key: string; kind: LibraryKind; title: string;
  fileCount: number; size: number; modified: string;
  /** The thumbnail address, when there is one. The client does not care whether it sits next to the video or in the data directory. */
  poster?: string;
  meta?: { type: string; id: string; name?: string; poster?: string; background?: string; description?: string; year?: string };
}

export interface LibraryEntry {
  /** The folder the item came from. Stable even after the title is renamed from metadata. */
  key: string;
  kind: LibraryKind;
  title: string;
  files: LibraryFile[];
  poster?: string;
  size: number;
  modified: string;
  meta?: { type: string; id: string; name?: string; poster?: string; background?: string; description?: string; year?: string };
}

const SEASON_PREFIX = "s(?:eason)?|serie|série|series|sezona|sezóna|řada|rada";
const SEASON_SUFFIX = "serie|série|series|season|sezona|sezóna|řada|rada";
/** The season words on their own, without the bare "s" of an S-number: "Svět" must not be
 *  read as the Roman "v" behind that "S". */
const SEASON_WORD_PREFIX = "season|serie|série|series|sezona|sezóna|řada|rada";
/** A language or note a season form may carry: "8. serie CZ", "10. serie - ENG". */
const SEASON_NOTE = "(?:\\s*[-–]?\\s*\\p{L}[^\\d]*)?";
/** Season numbers written as Roman numerals, the way an older library spells them. */
const ROMAN_SEASONS: Array<[string, number]> = [
  ["xviii", 18], ["xiii", 13], ["xvii", 17], ["xix", 19], ["xvi", 16], ["xiv", 14], ["xii", 12],
  ["vii", 7], ["iii", 3], ["xx", 20], ["xi", 11], ["xv", 15], ["iv", 4], ["ii", 2], ["ix", 9],
  ["vi", 6], ["x", 10], ["v", 5], ["i", 1],
];
const ROMAN_SEASON = ROMAN_SEASONS.map(([word]) => word).join("|");
const ROMAN_SEASON_VALUE = new Map(ROMAN_SEASONS);

const SEASON_PREFIXED = new RegExp(`^(?:${SEASON_PREFIX})[\\s._-]*(\\d{1,3})(?:[\\s._-]*(?:${SEASON_SUFFIX}))?${SEASON_NOTE}$`, "iu");
const SEASON_SUFFIXED = new RegExp(`^(\\d{1,3})[\\s._-]*(?:${SEASON_SUFFIX})${SEASON_NOTE}$`, "iu");
const SEASON_ROMAN_PREFIXED = new RegExp(`^(?:${SEASON_WORD_PREFIX})[\\s._-]*(${ROMAN_SEASON})(?:[\\s._-]*(?:${SEASON_SUFFIX}))?${SEASON_NOTE}$`, "iu");
const SEASON_ROMAN_SUFFIXED = new RegExp(`^(${ROMAN_SEASON})[\\s._-]*(?:${SEASON_SUFFIX})${SEASON_NOTE}$`, "iu");

/** A season written with a season word or an S-form: "01 serie", "Season 2", "S03",
 *  "II. série", "Season IV". A bare number is not one of these, so the show folder
 *  "Hawaii Five - 0" is not read as season zero; a Roman numeral only counts beside a
 *  season word, because a bare one is a film's title ("Rocky IV"). */
function seasonWordForm(form: string): number | null {
  const prefixed = SEASON_PREFIXED.exec(form);
  if (prefixed) return Number(prefixed[1]);
  const suffixed = SEASON_SUFFIXED.exec(form);
  if (suffixed) return Number(suffixed[1]);
  const romanPrefixed = SEASON_ROMAN_PREFIXED.exec(form);
  if (romanPrefixed) return ROMAN_SEASON_VALUE.get(romanPrefixed[1]!.toLowerCase()) ?? null;
  const romanSuffixed = SEASON_ROMAN_SUFFIXED.exec(form);
  if (romanSuffixed) return ROMAN_SEASON_VALUE.get(romanSuffixed[1]!.toLowerCase()) ?? null;
  const legacy = /(?:^|\D)s(\d{1,3})(?:\D|$)/i.exec(form);
  return legacy ? Number(legacy[1]) : null;
}

/** A season form that is only a number: "3", "12". A note is not read onto one of these,
 *  because "2 Broke Girls" and "300 Rise of an Empire" are titles, not seasons. */
function seasonBareNumber(form: string): number | null {
  const match = /^(\d{1,3})$/.exec(form);
  return match ? Number(match[1]) : null;
}

/** "01 serie", "Season 2", "S03" -- the queue writes the season folder, but hand-copied files
 *  differ. "I. SERIE" and "TRUE BLOOD - 1. serie" are the same season under another spelling:
 *  the part after the last " - " is the season form, whatever the show's name in front of it. */
export function parseSeason(folder: string): number | null {
  const name = folder.trim();
  const direct = seasonWordForm(name) ?? seasonBareNumber(name);
  if (direct != null) return direct;
  // A bare number behind the show's name is the name itself ("Hawaii Five - 0",
  // "Blade Runner - 2049"); only a season word or an S-form makes it a season.
  const dash = name.lastIndexOf(" - ");
  return dash >= 0 ? seasonWordForm(name.slice(dash + 3).trim()) : null;
}

/** "07 - Name", "S01E07 Name", "7." -- the episode number comes first, the rest is the name. */
export function parseEpisode(filename: string): { episode: number | null; title: string } {
  const base = filename.replace(/\.[^.]+$/, "").trim();
  const tagged = /^s\d{1,3}[\s._-]*e(\d{1,4})[\s._-]*(.*)$/is.exec(base);
  if (tagged) return { episode: Number(tagged[1]), title: tagged[2].trim() || `Epizoda ${Number(tagged[1])}` };
  const numbered = /^(\d{1,4})\s*[-–.)]?\s*(.*)$/s.exec(base);
  if (numbered) {
    const episode = Number(numbered[1]);
    return { episode, title: numbered[2].trim() || `Epizoda ${episode}` };
  }
  return { episode: null, title: base };
}

const TAGGED_EPISODE = /\bs(\d{1,3})[\s._-]*e(\d{1,4})\b/i;
const CROSS_EPISODE = /\b(\d{1,2})x(\d{1,3})\b/i;
export const EXTRA_TOKENS = new Set(["trailer", "sample", "extra", "bonus", "deleted", "featurette"]);
/** "E10", "Ep. 1", "Episode 3", "díl 3" -- a separator is what tells the word from a title
 *  ("Svět pod hlavou_E10" keeps its E after the underscore). */
const WORDED_EPISODE = /(?:^|[\s._-])(?:episode|epizoda|ep|e|d[íi]l)[\s._-]*(\d{1,4})(?=$|[\s._-])/i;
/** A zero-padded number standing on its own, the way a whole show writes its episodes. */
const LOOSE_EPISODE = /(?:^|[\s._-])(\d{2,})(?=$|[\s._-])/;
const COMPACT_EPISODE = /(?:^|[\s._-])(\d{3})(?=$|[\s._-])/;
/** A four-digit token whose leading zero rules out a year: "0302" is season 3, episode 2. */
const COMPACT_FOUR_EPISODE = /(?:^|[\s._-])(0\d)(\d{2})(?=$|[\s._-])/;
/** "6-15" -- the season number again in front of the episode, as in "Sberatele kosti 6-15". */
const PAIRED_EPISODE = /(?:^|[\s._-])(\d{1,2})-(\d{1,3})(?=$|[\s._-])/;
/** "Malá Velká Británie v USA 3" -- an unpadded episode number at the end of the name. */
const TRAILING_EPISODE = /(?:^|[\s._-])(\d{1,4})$/;
const YEAR_NUMBER = /^(?:19|20)\d{2}$/;

/** The episode number a name states in the spellings a series library uses: "S01E02",
 *  "1x02", "E02", "Ep. 2", "Episode 3", "díl 3". `season` is set only when the name itself
 *  carries it; a word form such as "E02" takes the season from the folder it sits in. */
export function episodeTag(name: string): { season?: number; episode: number } | undefined {
  // Only a video's own extension is dropped: a folder named "Ep. 1" is not a file.
  const stem = isVideo(name) ? name.replace(/\.[^.]+$/, "") : name;
  const tagged = TAGGED_EPISODE.exec(stem) ?? CROSS_EPISODE.exec(stem);
  if (tagged) return { season: Number(tagged[1]), episode: Number(tagged[2]) };
  const worded = WORDED_EPISODE.exec(stem);
  return worded ? { episode: Number(worded[1]) } : undefined;
}

const TRAILING_SEASON = new RegExp(`(?<![\\p{L}\\p{N}])(?:${[
  `(?:${SEASON_PREFIX})[\\s._-]*\\d{1,3}`, `\\d{1,3}[\\s._-]*(?:${SEASON_SUFFIX})`,
  `(?:${SEASON_WORD_PREFIX})[\\s._-]*(?:${ROMAN_SEASON})`, `(?:${ROMAN_SEASON})[\\s._-]*(?:${SEASON_SUFFIX})`,
].join("|")})[\\s._-]*$`, "iu");
/** What the video of a show writes in front of its episode number, which is where a release puts
 *  the show. A number with no episode word is `loose`: the words before it may as well be the
 *  name of the episode. */
export function beforeEpisode(relative: string): { name: string; loose: boolean } | undefined {
  const stem = posixBase(relative).replace(/\.[^.]+$/, "");
  const tag = TAGGED_EPISODE.exec(stem) ?? CROSS_EPISODE.exec(stem) ?? WORDED_EPISODE.exec(stem);
  const end = tag?.index ?? looseEpisodeNumbers(stem, seasonFolderOf(relative))?.at;
  if (!end) return undefined;
  const name = stem.slice(0, end).replace(TRAILING_SEASON, "").replace(/[\s._-]+$/, "");
  return name ? { name, loose: !tag } : undefined;
}

const LEADING_EPISODE = new RegExp(`^[\\s._-]*(?:(?:(?:${SEASON_PREFIX})[\\s._-]*\\d{1,3}|\\d{1,3}[\\s._-]*(?:${SEASON_SUFFIX}))[\\s._-]+)?(?!(?:19|20)\\d{2}(?!\\d)|(?:480|576|720|1080|2160)(?!\\d))\\d{1,4}(?=$|[\\s._-])`, "iu");
/** Whether what follows the name of a show starts with the number of an episode, possibly behind
 *  its season: "- 01", ".101", "- Season 1 - 01", but not "1080p", "2018" or "WEB-DL 5.1". */
export const startsWithEpisode = (rest: string): boolean => LEADING_EPISODE.test(rest);

/** A folder named for the one episode it holds: "1x01 - Strange Love", "Show.S02E03", "Ep 5". */
function isEpisodeFolderName(name: string): boolean {
  return episodeTag(name) !== undefined;
}

/** The season the folder above a file states. An episode folder is not a season folder, so
 *  it is stepped over and the season read from the folder above it. */
function seasonFolderOf(relative: string): number | null {
  const folder = posixDir(relative);
  if (!folder) return null;
  if (!isEpisodeFolderName(posixBase(folder))) return parseSeason(posixBase(folder));
  const above = posixDir(folder);
  return above ? parseSeason(posixBase(above)) : null;
}

/** The season and episode a whole-show file name writes without a season folder or an
 *  episode word: "Moonlight - 101" (compact SEE), "Okupace-01-Duben-2015" (a padded number
 *  behind the title), "true.blood.0302" and "01-Velký plán" (leading numbers). Years are
 *  never episode numbers. `at` is where the number begins. */
function looseEpisodeNumbers(name: string, seasonFolder: number | null): { season?: number; episode: number; at: number } | undefined {
  const compact = COMPACT_EPISODE.exec(name);
  if (compact) {
    const value = Number(compact[1]);
    if (value >= 101 && value <= 999 && value % 100 >= 1) return { season: Math.floor(value / 100), episode: value % 100, at: compact.index };
  }
  const compactFour = COMPACT_FOUR_EPISODE.exec(name);
  if (compactFour) {
    const episode = Number(compactFour[2]);
    if (episode >= 1) return { season: Number(compactFour[1]), episode, at: compactFour.index };
  }
  // Only inside the season folder it repeats: a bare "6-15" elsewhere is not a number.
  if (seasonFolder != null) {
    const pair = PAIRED_EPISODE.exec(name);
    if (pair && Number(pair[1]) === seasonFolder && Number(pair[2]) >= 1) return { season: seasonFolder, episode: Number(pair[2]), at: pair.index };
  }
  const pattern = new RegExp(LOOSE_EPISODE.source, "g");
  for (let match = pattern.exec(name); match; match = pattern.exec(name)) {
    const digits = match[1]!;
    if (YEAR_NUMBER.test(digits)) continue;
    const start = match.index + match[0].length - digits.length;
    // The token has to follow a title, or "01 - Name" would read as its own title. In a show
    // that keeps no season folder a leading number counts instead ("01-Velký plán").
    if (/[\p{L}\p{N}]/u.test(name.slice(0, start)) || (start === 0 && seasonFolder == null)) {
      return { episode: Number(digits), at: match.index };
    }
  }
  // "Malá Velká Británie v USA 3": the episode number at the end need not be padded.
  const trailing = TRAILING_EPISODE.exec(name);
  const trailingStart = trailing ? trailing.index + trailing[0].length - trailing[1]!.length : 0;
  if (trailing && /[\p{L}\p{N}]/u.test(name.slice(0, trailingStart)) && !YEAR_NUMBER.test(trailing[1]!)) {
    return { episode: Number(trailing[1]), at: trailing.index };
  }
  return undefined;
}

/** Season and episode of a video file: "S01E02", "1x02" or "E02" in its own name first,
 *  then a plain leading number inside a season folder. `loose` also reads the numbering a
 *  whole show writes with no season or episode word at all, which only a caller that knows
 *  the file belongs to a series unit may ask for. */
export function numberedEpisode(relative: string, options: { loose?: boolean } = {}): { season: number; episode: number } | undefined {
  const base = posixBase(relative);
  if (!isVideo(base)) return undefined;
  const season = seasonFolderOf(relative);
  const tag = episodeTag(base);
  if (tag) return { season: tag.season ?? season ?? 1, episode: tag.episode };
  if (options.loose) {
    const loose = looseEpisodeNumbers(base.replace(/\.[^.]+$/, ""), season);
    if (loose) return { season: loose.season ?? season ?? 1, episode: loose.episode };
  }
  const { episode } = parseEpisode(base);
  if (season != null && episode != null) return { season, episode };
  return undefined;
}

export const isVideo = (filename: string) => VIDEO.has(path.extname(filename).toLowerCase());
export const isNfo = (filename: string) => path.extname(filename).toLowerCase() === ".nfo";

/** The path must not lead outside the download directory, not even through a symlink.
 *  `relative` is a POSIX key; the separator is converted only here, at the syscall. */
export function resolveInside(root: string, relative: string): string | undefined {
  const base = path.resolve(root);
  const target = path.resolve(base, toFs(relative));
  const prefix = base.endsWith(path.sep) ? base : `${base}${path.sep}`;
  return target === base || target.startsWith(prefix) ? target : undefined;
}

/** The separator between key segments. Keys are POSIX on the wire; a native absolute
 *  path (the media guard) is compared through the same helper. */
const SEPARATORS = path.sep === "/" ? ["/"] : ["/", path.sep];

/** Rewrites the path of the item itself and of everything under it. */
export function remapPath(value: string, from: string, to: string): string {
  if (value === from) return to;
  return from && SEPARATORS.some((separator) => value.startsWith(`${from}${separator}`))
    ? to + value.slice(from.length)
    : value;
}

export function isPathWithin(value: string, parent: string): boolean {
  if (value === parent) return true;
  return Boolean(parent) && SEPARATORS.some((separator) => value.startsWith(`${parent}${separator}`));
}

/** The folder keys between an item and one of the files inside it, nearest first. Everything a
 *  title draws lives under the item's own key and under the keys of the files in it -- a season
 *  folder between the two draws a picture of its own -- so a caller clearing what a binding
 *  change made stale needs the folders nobody walks. */
export function foldersBetween(parent: string, file: string): string[] {
  const found: string[] = [];
  for (let folder = posixDir(file); folder !== "" && folder !== parent && isPathWithin(folder, parent); folder = posixDir(folder)) {
    found.push(folder);
  }
  return found;
}

/** True when `relative` is another library's root itself or holds one: deleting, moving or
 *  renaming it would take that library with it. */
export function holdsLibraryRoot(
  carveOuts: ReadonlySet<string> | undefined,
  relative: string,
  // Same parameter as `sameFile`, for the same reason: the rule is platform-dependent and
  // has to be testable on a runner that does not fold. Linux is one, so CI is one.
  // An absent answer means no probe reached the volume, and an unknown fold folds: folding
  // wrongly costs a delete the user has to do another way, not folding wrongly costs a
  // library that was inside the folder.
  caseInsensitive?: boolean,
): boolean {
  if (!carveOuts?.size) return false;
  const fold = caseInsensitive ?? true;
  // Folded, because on a case-folding volume `Archiv` and `archiv` are one directory: a
  // guard that compares the spellings would let the other one through, and a nested root
  // recorded in a different case than its parent's tree would not be seen at all.
  const folder = foldPath(relative, fold);
  for (const path of carveOuts) if (isPathWithin(foldPath(path, fold), folder)) return true;
  return false;
}

/** True when `relative` is another library's root or sits inside one. Folded like
 *  `holdsLibraryRoot`, and for the same reason: an unknown fold folds. */
export function withinLibraryRoot(
  carveOuts: ReadonlySet<string> | undefined,
  relative: string,
  caseInsensitive?: boolean,
): boolean {
  if (!relative || !carveOuts?.size) return false;
  const fold = caseInsensitive ?? true;
  const item = foldPath(relative, fold);
  for (const carveOut of carveOuts) if (isPathWithin(item, foldPath(carveOut, fold))) return true;
  return false;
}

/** Catalogue titles nothing in the library points at once the path is deleted.
 * What another path still holds -- a series split across two folders, say -- stays:
 * deleting one of them does not mean the title left the library. */
export function orphanedCatalogKeys(meta: Record<string, { type: string; id: string }>, relative: string): Set<string> {
  const removed = new Set<string>(); const kept = new Set<string>();
  for (const [key, value] of Object.entries(meta)) {
    if (!value.id) continue;
    (isPathWithin(key, relative) ? removed : kept).add(`${value.type}:${value.id}`);
  }
  for (const key of kept) removed.delete(key);
  return removed;
}

/** Film 2 comes before Film 10. */
const byName = new Intl.Collator("cs", { numeric: true });

/** Subfolders of one folder. The destination picker lists these: unlike browsing, a folder
 *  holding no video is still somewhere an item can be moved to, so nothing is filtered out. */
export async function listFolders(root: string, relative: string, exclude?: ReadonlySet<string>): Promise<{ path: string; name: string }[]> {
  const target = resolveInside(root, relative);
  if (!target) return [];
  let entries;
  try { entries = await readdir(target, { withFileTypes: true }); } catch { return []; }
  return entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => ({ path: posixJoin(relative, entry.name), name: entry.name }))
    .filter((entry) => !exclude?.has(entry.path))
    .sort((a, b) => byName.compare(a.name, b.name));
}

export type MoveProblem = "sameFolder" | "intoItself";

/** Where an item lands once it is moved into `folder` -- the root is the empty path.
 *  A folder cannot swallow itself, and a move that changes nothing is refused rather than
 *  silently renaming the item onto its own path. */
export function moveDestination(relative: string, folder: string): { path: string } | { error: MoveProblem } {
  const from = posixDir(relative);
  const target = folder === "." ? "" : folder;
  if (from === target) return { error: "sameFolder" };
  if (isPathWithin(target, relative)) return { error: "intoItself" };
  return { path: posixJoin(target, posixBase(relative)) };
}

export interface FoundFile { relative: string; size: number; modified: string }

/** What the held walk knows about one library, indexed for browsing: every folder that holds a
 *  video somewhere below it, with its aggregates, and every video by path. */
export interface HeldTree {
  folder(relative: string): { fileCount: number; size: number; modified: string } | undefined;
  file(relative: string): FoundFile | undefined;
}

export function heldTree(files: FoundFile[], cut: Iterable<string> = []): HeldTree {
  const folders = new Map<string, { fileCount: number; size: number; modified: string }>();
  // The walk stops eight folders below the root, while a folder read from disk counts eight
  // folders below itself. A folder with a cut-off branch beneath it has a partial aggregate,
  // so it is not answered here and the browser counts it on disk as it always did.
  const partial = new Set<string>();
  for (const folder of cut) {
    let parent = folder;
    while (parent && parent !== "." && !partial.has(parent)) {
      partial.add(parent);
      parent = path.posix.dirname(parent);
    }
  }
  const byPath = new Map<string, FoundFile>();
  for (const file of files) {
    byPath.set(file.relative, file);
    let folder = path.posix.dirname(file.relative);
    while (folder && folder !== ".") {
      const aggregate = folders.get(folder) ?? { fileCount: 0, size: 0, modified: "" };
      aggregate.fileCount += 1;
      aggregate.size += file.size;
      if (file.modified > aggregate.modified) aggregate.modified = file.modified;
      folders.set(folder, aggregate);
      folder = path.posix.dirname(folder);
    }
  }
  return {
    folder: (relative) => partial.has(relative) ? undefined : folders.get(relative),
    file: (relative) => byPath.get(relative),
  };
}

/** A ceiling for a caller that only needs an estimate. `files` counts down and `until` is a
 *  `Date.now()` deadline; either reaching zero ends the walk where it stands. */
export interface WalkBudget { files: number; until: number }

/** The pool has 16 threads; a walk leaves half of them free for requests. */
const WALK_CONCURRENCY = 8;

/** Runs at most `limit` calls at once. Only single filesystem calls take a slot, never a
 *  recursion, so a deep tree cannot fill every slot with parents waiting on children. */
function limiter(limit: number) {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(call: () => Promise<T>): Promise<T> => {
    if (active >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
    active += 1;
    try { return await call(); }
    finally { active -= 1; waiting.shift()?.(); }
  };
}

/** Every video under root, same walk `scanLibrary` uses. Depth cap 8, skip dotfiles.
 *  `exclude` holds library-relative folders another library owns: they are never entered.
 *  `budget` bounds a walk over a tree nobody has vouched for yet (§6's add preview). */
export async function listVideos(root: string, relative = "", depth = 0, exclude?: ReadonlySet<string>, budget?: WalkBudget): Promise<FoundFile[]> {
  if (!budget) return walkVideos(root, relative, depth, exclude, limiter(WALK_CONCURRENCY));
  // The structure is the user's own: downloads/series/Show/01 serie/episode.mkv and deeper.
  if (depth > 8) return [];
  if (budget.files <= 0 || Date.now() > budget.until) return [];
  let entries;
  try { entries = await readdir(path.join(root, toFs(relative)), { withFileTypes: true }); }
  catch { return []; }
  const found: FoundFile[] = [];
  for (const entry of entries) {
    if (budget.files <= 0 || Date.now() > budget.until) break;
    if (entry.name.startsWith(".")) continue;
    const next = posixJoin(relative, entry.name);
    if (entry.isDirectory()) {
      if (exclude?.has(next)) continue;
      found.push(...await listVideos(root, next, depth + 1, exclude, budget));
      continue;
    }
    if (!entry.isFile() || !isVideo(entry.name)) continue;
    budget.files -= 1;
    try {
      const info = await stat(path.join(root, toFs(next)));
      found.push({ relative: next, size: info.size, modified: info.mtime.toISOString() });
    } catch { /* the file disappeared meanwhile */ }
  }
  return found;
}

export interface CheckedWalk { files: FoundFile[]; complete: boolean }

/** The same walk as `listVideos`, reporting whether the whole tree could be read. A
 *  directory that could not be listed -- whatever the reason -- leaves `complete` false, so
 *  a caller that decides from absence knows the answer is not the whole library. A video
 *  gone between the listing and its stat is a normal race and simply absent. */
export async function listVideosChecked(root: string, exclude?: ReadonlySet<string>): Promise<CheckedWalk> {
  const report = { complete: true };
  const files = await walkVideos(root, "", 0, exclude, limiter(WALK_CONCURRENCY), report);
  return { files, complete: report.complete };
}

/** `nfo` lists the `.nfo` files passed on the way. They are kept apart from the videos: nothing
 *  that lists, counts or groups titles may see them. */
export interface LibraryWalk { files: FoundFile[]; cut: string[]; nfo: string[]; complete: boolean }

/** The same walk as `listVideos`, naming the folders the depth cap left unread, so an index
 *  built from it can tell a complete folder from one with a branch cut off. */
export async function walkLibrary(root: string, exclude?: ReadonlySet<string>): Promise<LibraryWalk> {
  const report = { complete: true, cut: [] as string[], nfo: [] as string[] };
  const files = await walkVideos(root, "", 0, exclude, limiter(WALK_CONCURRENCY), report);
  return { files, cut: report.cut, nfo: report.nfo.sort(), complete: report.complete };
}

/** The unbounded walk, several calls in flight, answering in the order a sequential one would. */
async function walkVideos(root: string, relative: string, depth: number, exclude: ReadonlySet<string> | undefined, slot: ReturnType<typeof limiter>, report?: { complete: boolean; cut?: string[]; nfo?: string[] }): Promise<FoundFile[]> {
  if (depth > 8) { report?.cut?.push(relative); return []; }
  let entries;
  try { entries = await slot(() => readdir(path.join(root, toFs(relative)), { withFileTypes: true })); }
  catch { if (report) report.complete = false; return []; }
  const parts = entries.map(async (entry): Promise<FoundFile[]> => {
    if (entry.name.startsWith(".")) return [];
    const next = posixJoin(relative, entry.name);
    if (entry.isDirectory()) return exclude?.has(next) ? [] : walkVideos(root, next, depth + 1, exclude, slot, report);
    if (report?.nfo && isNfo(entry.name) && (entry.isFile() || entry.isSymbolicLink())) report.nfo.push(next);
    if (!entry.isFile() || !isVideo(entry.name)) return [];
    try {
      const info = await slot(() => stat(path.join(root, toFs(next))));
      return [{ relative: next, size: info.size, modified: info.mtime.toISOString() }];
    } catch (error) {
      if (report && (error as NodeJS.ErrnoException).code !== "ENOENT") report.complete = false;
      return []; /* the file disappeared meanwhile */
    }
  });
  return (await Promise.all(parts)).flat();
}

/** A cheap stamp of the whole tree. The automatic scan compares it before doing anything,
 *  so an unchanged library asks the catalogues nothing. `nfo` is given for a library that reads
 *  NFO files: a new one is news even when no video changed. */
export function libraryFingerprint(files: FoundFile[], nfo?: string[]): string {
  let size = 0;
  let newest = "";
  for (const file of files) {
    size += file.size;
    if (file.modified > newest) newest = file.modified;
  }
  const videos = `${files.length}:${size}:${newest}`;
  return nfo ? `${videos}:${createHash("sha1").update(nfo.join("\n")).digest("hex")}` : videos;
}

/** One folder is one title. Several files in it are versions or episodes of the same thing, not separate items. */
export function buildLibrary(files: FoundFile[]): LibraryEntry[] {
  const groups = new Map<string, FoundFile[]>();
  for (const file of files) {
    const parts = file.relative.split("/");
    // A file sitting in the root has no folder and stands for itself.
    const key = parts.length === 1 ? file.relative : parts[0];
    (groups.get(key) ?? groups.set(key, []).get(key)!).push(file);
  }

  const entries: LibraryEntry[] = [...groups.entries()].map(([key, group]) => {
    const inSeason = group.some((file) => file.relative.split("/").length >= 3);
    const items: LibraryFile[] = group.map((file) => {
      const parts = file.relative.split("/");
      const filename = parts[parts.length - 1];
      const season = parts.length >= 3 ? parseSeason(parts[parts.length - 2]) : null;
      const { episode, title } = parseEpisode(filename);
      return {
        path: file.relative,
        label: inSeason ? title : filename.replace(/\.[^.]+$/, ""),
        season, episode, size: file.size, modified: file.modified,
      };
    }).sort((a, b) => (a.season ?? 0) - (b.season ?? 0) || (a.episode ?? 0) - (b.episode ?? 0) || byName.compare(a.label, b.label));

    return {
      key,
      // One film, a series with seasons, or a folder with a pile of files to browse.
      kind: inSeason ? "series" : items.length > 1 ? "collection" : "movie",
      title: key.replace(/\.[^.]+$/, ""),
      files: items,
      size: items.reduce((sum, item) => sum + item.size, 0),
      modified: items.map((item) => item.modified).sort().at(-1) ?? "",
    };
  });

  return entries.sort((a, b) => b.modified.localeCompare(a.modified));
}

export async function scanLibrary(root: string, exclude?: ReadonlySet<string>): Promise<LibraryEntry[]> {
  return buildLibrary(await listVideos(root, "", 0, exclude));
}

export const summarize = ({ files, ...entry }: LibraryEntry): LibrarySummary => ({ ...entry, fileCount: files.length });

/** The item's folder relative to the download root. A file in the root has no folder of its own. */
export const entryDirectory = (entry: { key: string; files: { path: string }[] }) =>
  entry.files[0]?.path.includes("/") ? entry.key : "";

/** A slice of one item's files, optionally filtered by name. */
export function pageFiles(entry: LibraryEntry, query: string, skip: number, limit: number) {
  const needle = query.trim().toLowerCase();
  const matching = needle ? entry.files.filter((file) => file.label.toLowerCase().includes(needle)) : entry.files;
  return { files: matching.slice(skip, skip + limit), total: matching.length };
}

export type LibrarySort = "name" | "added" | "size" | "random";

/** A random order has to stay the same across pages, or items would repeat.
 *  The client therefore sends a seed and the order derives from it rather than being truly random. */
const seededKey = (value: string, seed: string) => {
  let hash = 2166136261;
  for (const char of `${seed}:${value}`) { hash ^= char.charCodeAt(0); hash = Math.imul(hash, 16777619); }
  return hash >>> 0;
};

export function sortFiles<T extends { label: string; size: number; modified: string; path: string; season?: number | null; episode?: number | null }>(
  files: T[], sort: LibrarySort, descending: boolean, seed = "",
): T[] {
  const list = [...files];
  const dir = descending ? -1 : 1;
  if (sort === "random") return list.sort((a, b) => seededKey(a.path, seed) - seededKey(b.path, seed));
  list.sort((a, b) => {
    if (sort === "added") return (a.modified.localeCompare(b.modified)) * dir;
    if (sort === "size") return (a.size - b.size) * dir;
    // The default order keeps episodes of a series together, otherwise it sorts by name.
    return ((a.season ?? 0) - (b.season ?? 0) || (a.episode ?? 0) - (b.episode ?? 0) || byName.compare(a.label, b.label)) * dir;
  });
  return list;
}

/** Describes one path as a list item. Used for the virtual favourites folder, whose items
 *  come from all over the tree. `videosInside` answers a folder's videos from a walk the
 *  caller already holds instead of walking the folder again. */
const REAL_ROOT_TTL_MS = 60_000;
const realRoots = new Map<string, { at: number; real: Promise<string> }>();

/** Home rows describe dozens of keys per library; on a NAS each realpath of the root is a round trip. */
function realRootOf(root: string): Promise<string> {
  const cached = realRoots.get(root);
  if (cached && Date.now() - cached.at < REAL_ROOT_TTL_MS) return cached.real;
  const real = realpath(root);
  realRoots.set(root, { at: Date.now(), real });
  real.catch(() => realRoots.delete(root));
  return real;
}

export async function describePath(
  root: string,
  relative: string,
  exclude?: ReadonlySet<string>,
  videosInside?: () => Promise<FoundFile[]>,
  aggregate?: () => Promise<{ fileCount: number; size: number; modified: string } | undefined>,
): Promise<BrowseItem | undefined> {
  if (exclude?.has(relative)) return undefined;
  const target = resolveInside(root, relative);
  if (!target) return undefined;
  // The key may come from a request; a symlink inside the library must not describe what lies outside it.
  const [real, realRoot] = await Promise.all([realpath(target), realRootOf(root)]).catch(() => []);
  if (!real || !realRoot || !isInside(real, realRoot)) return undefined;
  const info = await stat(real).catch(() => undefined);
  if (!info) return undefined;
  const name = posixBase(relative);
  if (info.isDirectory()) {
    const held = aggregate ? await aggregate() : undefined;
    if (held) return {
      kind: "folder", path: relative, name,
      fileCount: held.fileCount, size: held.size, modified: held.modified,
    };
    const inside = videosInside ? await videosInside() : await listVideos(root, relative, 0, exclude);
    if (!inside.length) return undefined;
    return {
      kind: "folder", path: relative, name, fileCount: inside.length,
      size: inside.reduce((sum, file) => sum + file.size, 0),
      modified: inside.map((file) => file.modified).sort().at(-1) ?? info.mtime.toISOString(),
    };
  }
  if (!isVideo(name)) return undefined;
  const numbers = numberedEpisode(relative);
  // A leading number is an episode only where the path says so: "12 let v řetězech" is a film.
  const stem = name.replace(/\.[^.]+$/, "");
  const label = numbers ? parseEpisode(name).title || stem : stem;
  return {
    kind: "file", path: relative, label,
    season: numbers?.season ?? null, episode: numbers?.episode ?? null,
    size: info.size, modified: info.mtime.toISOString(),
  };
}

export type LibraryMatch = "unmatched" | "matched" | "suggested" | "rejected";
export interface BrowseFolder { path: string; name: string; fileCount: number; size: number; modified: string }
export type BrowseMeta = { year?: string; description?: string; catalogName?: string; match?: LibraryMatch; skipLookup?: boolean };
export type BrowseItem =
  | ({ kind: "folder"; favorite?: boolean } & BrowseFolder & BrowseMeta)
  | ({ kind: "file"; favorite?: boolean } & LibraryFile & BrowseMeta)
  | {
    kind: "series"; path: string; seriesId: number; label: string; size: number; modified: string;
    /** The parts' paths, in the order the view's sort gives them. */
    parts: string[];
    /** Distinct films in the group (copies of one film count once). */
    filmCount: number;
  };
/** One sorted list. Two arrays would split that order back into groups when rendered. */
export interface BrowseResult { path: string; items: BrowseItem[]; total: number }

export interface SeriesGrouping {
  /** The film an entry stands for, or undefined when it is not one film in a known series. */
  filmOf(path: string): { tmdbId: number; seriesId: number } | undefined;
  /** Open one group: keep only this series' entries, ungrouped. */
  only?: number;
}

/** Whether any video sits under this folder. Stops at the first one, unlike listVideos. */
export async function hasVideo(root: string, relative: string, exclude?: ReadonlySet<string>, depth = 0): Promise<boolean> {
  if (depth > 8) return false;
  let entries;
  try { entries = await readdir(path.join(root, toFs(relative)), { withFileTypes: true }); }
  catch { return false; }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    if (entry.isDirectory()) {
      const next = posixJoin(relative, entry.name);
      if (exclude?.has(next)) continue;
      if (await hasVideo(root, next, exclude, depth + 1)) return true;
      continue;
    }
    if (entry.isFile() && isVideo(entry.name)) return true;
  }
  return false;
}

/** One entry of the list as returned by browseDirectory: a folder with its aggregates, a file
 *  with its size and date, or both halves carrying only what an order by name needs. */
interface MixedItem {
  path: string; label: string; size: number; modified: string;
  season?: number | null; episode?: number | null; folder?: BrowseFolder; file?: LibraryFile;
  series?: { seriesId: number; parts: MixedItem[]; filmCount: number };
}

/** `held` is the walk the listing was drawn from: the next walk may know of a change deeper in the
 *  folder, which leaves the folder's own date alone. */
interface BrowseCacheEntry { held?: WeakRef<HeldTree>; complete: boolean; mtimeMs?: number; signature: string; builtAt: number; mixed: MixedItem[] }

const BROWSE_CACHE_MS = 20_000;
const BROWSE_CACHE_MAX = 64;
const browseCache = new Map<string, BrowseCacheEntry>();

/** Pages 2..N of a folder should not repeat the walk page 1 already did. Entries are
 *  dropped when the folder's own mtime, its entry list or the walk behind it moves, and in any
 *  case after `BROWSE_CACHE_MS`. */
export function clearBrowseCache(): void {
  browseCache.clear();
}

const browseCacheKey = (root: string, relative: string, query: string, exclude?: ReadonlySet<string>) =>
  `${root}\u0000${relative}\u0000${query}\u0000${exclude?.size ? [...exclude].sort().join("\u0001") : ""}`;

/** NTFS moves a folder's mtime lazily, so there a file written into it can leave the previous
 *  listing looking fresh, and the names the folder holds become part of the key. Elsewhere the
 *  mtime is reliable and a cached page costs no directory read. */
const LAZY_FOLDER_MTIME = process.platform === "win32";
const browseSignature = (entries: Dirent[]) =>
  createHash("sha1").update(entries.map((entry) => entry.name).sort().join("\u0000")).digest("base64");

function readBrowseCache(key: string, mtimeMs: number | undefined, signature: string, held: HeldTree | undefined): BrowseCacheEntry | undefined {
  const entry = browseCache.get(key);
  if (!entry) return undefined;
  if (Date.now() - entry.builtAt > BROWSE_CACHE_MS || entry.mtimeMs !== mtimeMs || entry.signature !== signature || entry.held?.deref() !== held) {
    browseCache.delete(key);
    return undefined;
  }
  return entry;
}

function writeBrowseCache(key: string, entry: BrowseCacheEntry): void {
  browseCache.delete(key);
  browseCache.set(key, entry);
  while (browseCache.size > BROWSE_CACHE_MAX) browseCache.delete(browseCache.keys().next().value!);
}

/** The folder's own entries as one unsorted list. `cheap` skips every aggregate a sort by
 *  name does not read, and leaves `size` and `modified` for the page that actually shows them.
 *  A filter looks through every folder beneath this one, as deep as `hasVideo` looks. */
async function readMixed(root: string, relative: string, entries: Dirent[], needle: string,
  exclude: ReadonlySet<string> | undefined, cheap: boolean, looseEpisodes: boolean, held: HeldTree | undefined, depth = 0): Promise<MixedItem[]> {
  const folders: BrowseFolder[] = [];
  const files: LibraryFile[] = [];
  const deeper: MixedItem[] = [];

  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const childRelative = posixJoin(relative, entry.name);
    if (exclude?.has(childRelative)) continue;
    if (entry.isDirectory()) {
      if (needle && depth < 8) {
        const inner = await readdir(path.join(root, toFs(childRelative)), { withFileTypes: true }).catch(() => [] as Dirent[]);
        deeper.push(...await readMixed(root, childRelative, inner, needle, exclude, cheap, looseEpisodes, held, depth + 1));
      }
      if (needle && !entry.name.toLowerCase().includes(needle)) continue;
      if (cheap) {
        // A folder the walk does not know (new, deeper than it goes, spelled otherwise) is asked on disk.
        if (!held?.folder(childRelative) && !await hasVideo(root, childRelative, exclude)) continue;
        folders.push({ path: childRelative, name: entry.name, fileCount: 0, size: 0, modified: "" });
        continue;
      }
      const aggregate = held?.folder(childRelative);
      if (aggregate) {
        folders.push({ path: childRelative, name: entry.name, ...aggregate });
        continue;
      }
      const inside = await listVideos(root, childRelative, 0, exclude);
      if (!inside.length) continue;
      folders.push({
        path: childRelative, name: entry.name, fileCount: inside.length,
        size: inside.reduce((sum, f) => sum + f.size, 0),
        modified: inside.map((f) => f.modified).sort().at(-1) ?? "",
      });
      continue;
    }
    if (!entry.isFile() || !isVideo(entry.name)) continue;
    const label = entry.name.replace(/\.[^.]+$/, "");
    if (needle && !label.toLowerCase().includes(needle)) continue;
    // Only the files of a series are numbered the way a whole show writes; a film's own number
    // is its own, and reading "Room 237" as season 2 episode 37 would be nonsense.
    const numbers = numberedEpisode(childRelative, { loose: looseEpisodes });
    if (cheap) {
      files.push({
        path: childRelative, label,
        season: numbers?.season ?? null, episode: numbers?.episode ?? null,
        size: 0, modified: "",
      });
      continue;
    }
    const found = held?.file(childRelative);
    if (found) {
      files.push({
        path: childRelative, label,
        season: numbers?.season ?? null, episode: numbers?.episode ?? null,
        size: found.size, modified: found.modified,
      });
      continue;
    }
    try {
      const info = await stat(path.join(root, toFs(childRelative)));
      files.push({
        path: childRelative, label,
        season: numbers?.season ?? null, episode: numbers?.episode ?? null,
        size: info.size, modified: info.mtime.toISOString(),
      });
    } catch { /* it disappeared in the meantime */ }
  }

  return [
    ...folders.map((folder) => ({ path: folder.path, label: folder.name, size: folder.size, modified: folder.modified, folder })),
    ...files.map((file) => ({ path: file.path, label: file.label, size: file.size, modified: file.modified, season: file.season, episode: file.episode, file })),
    ...deeper,
  ];
}

/** The contents of one folder: its subfolders and videos. It does not descend, since that is what
 *  opening a folder is for, except under a filter, which finds a match anywhere beneath it. */
export async function browseDirectory(root: string, relative: string, query = "", skip = 0, limit = 60,
  sort: LibrarySort = "name", descending = false, seed = "", onlyPaths?: ReadonlySet<string>,
  exclude?: ReadonlySet<string>, looseEpisodes = false, held?: HeldTree, grouping?: SeriesGrouping): Promise<BrowseResult> {
  const target = resolveInside(root, relative);
  if (!target) return { path: relative, items: [], total: 0 };
  let entries: Dirent[] | undefined;
  if (LAZY_FOLDER_MTIME) {
    try { entries = await readdir(target, { withFileTypes: true }); } catch { return { path: relative, items: [], total: 0 }; }
  }
  const info = await stat(target).catch(() => undefined);
  // Ordering by date or size needs every aggregate, so those sorts walk the whole folder and
  // rely on the cache instead. A name and a random order read only the label and the path, so
  // they can leave the walk to the page that is actually returned.
  const cheap = sort === "name" || sort === "random";
  const key = `${browseCacheKey(root, relative, query, exclude)}\u0000${looseEpisodes ? "series" : ""}\u0000${held ? "held" : "disk"}`;
  const signature = entries ? browseSignature(entries) : "";
  const cached = readBrowseCache(key, info?.mtimeMs, signature, held);

  let mixed: MixedItem[];
  let complete: boolean;
  if (cached && (cheap || cached.complete)) {
    mixed = cached.mixed;
    complete = cached.complete;
  } else {
    if (!entries) {
      try { entries = await readdir(target, { withFileTypes: true }); } catch { return { path: relative, items: [], total: 0 }; }
    }
    mixed = await readMixed(root, relative, entries, query.trim().toLowerCase(), exclude, cheap, looseEpisodes, held);
    complete = !cheap;
    writeBrowseCache(key, { ...(held ? { held: new WeakRef(held) } : {}), complete, mtimeMs: info?.mtimeMs, signature, builtAt: Date.now(), mixed });
  }

  // The filter has to run before paging. Otherwise a favourite on the second page would
  // never be seen and the total would be wrong.
  const eligible = mixed.filter((item) => !onlyPaths || onlyPaths.has(item.path));
  const folders = new Set(eligible.filter((item) => item.folder).map((item) => item.path));
  const distinct = query.trim() ? eligible.filter((item) => {
    let parent = path.posix.dirname(item.path);
    while (parent && parent !== ".") {
      if (folders.has(parent)) return false;
      parent = path.posix.dirname(parent);
    }
    return true;
  }) : eligible;
  // Only a grouped view resolves each entry's film; an ordinary browse pays nothing for it.
  const films = grouping ? new Map(distinct.map((item) => [item.path, grouping.filmOf(item.path)] as const)) : new Map<string, undefined>();
  let listed: MixedItem[];
  if (grouping?.only !== undefined) {
    listed = distinct.filter((item) => films.get(item.path)?.seriesId === grouping.only);
  } else if (grouping) {
    const buckets = new Map<number, MixedItem[]>();
    for (const item of distinct) {
      const seriesId = films.get(item.path)?.seriesId;
      if (seriesId === undefined) continue;
      const bucket = buckets.get(seriesId);
      if (bucket) bucket.push(item);
      else buckets.set(seriesId, [item]);
    }
    const groupingIds = new Set<number>();
    const bucketFilms = new Map<number, Set<number>>();
    for (const [seriesId, bucket] of buckets) {
      const tmdbIds = new Set(bucket.map((item) => films.get(item.path)!.tmdbId));
      if (tmdbIds.size >= 2) {
        groupingIds.add(seriesId);
        bucketFilms.set(seriesId, tmdbIds);
      }
    }
    const emitted = new Set<number>();
    listed = [];
    for (const item of distinct) {
      const seriesId = films.get(item.path)?.seriesId;
      if (seriesId === undefined || !groupingIds.has(seriesId)) {
        listed.push(item);
        continue;
      }
      if (emitted.has(seriesId)) continue;
      emitted.add(seriesId);
      const parts = sortFiles(buckets.get(seriesId)!, sort, descending, seed);
      const labels = parts.map((part) => part.label).sort((left, right) => byName.compare(left, right));
      listed.push({
        path: `series:${seriesId}`,
        // The series name is not stored here, and browsing must not ask TMDB for it.
        label: labels[0] ?? "",
        size: parts.reduce((sum, part) => sum + part.size, 0),
        modified: parts.reduce((newest, part) => part.modified > newest ? part.modified : newest, ""),
        series: { seriesId, parts, filmCount: bucketFilms.get(seriesId)!.size },
      });
    }
  } else {
    listed = distinct;
  }
  const ordered = sortFiles(listed, sort, descending, seed);
  const page = ordered.slice(skip, skip + limit);

  // A cheap listing (name or random order) leaves sizes and dates to the rows actually sent;
  // a group fills its parts the same way, so its size and date do not depend on the sort.
  const filled = async (item: MixedItem): Promise<Exclude<BrowseItem, { kind: "series" }>> => {
    if (item.folder) {
      if (complete) return { kind: "folder", ...item.folder };
      const aggregate = held?.folder(item.folder.path);
      if (aggregate) return { kind: "folder", ...item.folder, ...aggregate };
      const inside = await listVideos(root, item.folder.path, 0, exclude);
      return {
        kind: "folder", ...item.folder,
        fileCount: inside.length,
        size: inside.reduce((sum, f) => sum + f.size, 0),
        modified: inside.map((f) => f.modified).sort().at(-1) ?? "",
      };
    }
    const file = item.file!;
    if (complete) return { kind: "file", ...file };
    const found = held?.file(file.path);
    if (found) return { kind: "file", ...file, size: found.size, modified: found.modified };
    const fileInfo = await stat(path.join(root, toFs(file.path))).catch(() => undefined);
    return {
      kind: "file", ...file,
      size: fileInfo?.size ?? file.size,
      modified: fileInfo?.mtime.toISOString() ?? file.modified,
    };
  };

  const items: BrowseItem[] = [];
  for (const item of page) {
    if (item.series) {
      const parts = complete ? undefined : await Promise.all(item.series.parts.map(filled));
      items.push({
        kind: "series",
        path: item.path,
        seriesId: item.series.seriesId,
        label: item.label,
        size: parts ? parts.reduce((sum, part) => sum + part.size, 0) : item.size,
        modified: parts ? parts.reduce((newest, part) => part.modified > newest ? part.modified : newest, "") : item.modified,
        parts: item.series.parts.map((part) => part.path),
        filmCount: item.series.filmCount,
      });
      continue;
    }
    items.push(await filled(item));
  }
  return { path: relative, items, total: ordered.length };
}
