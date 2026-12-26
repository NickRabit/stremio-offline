import { lstat, realpath } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { AppError } from "./errors.js";
import type { Role } from "./users.js";

/** `lib_` + 8 lowercase hex. Never derived from the path, never reused. */
export const LIBRARY_ID = /^lib_[0-9a-f]{8}$/;

export type LibraryType = "movie" | "series" | "mixed";

export interface LibraryRecord {
  id: string;
  name: string;
  type: LibraryType;
  /** Absolute path as the server sees it. Inside a granted root. */
  root: string;
  enabled: boolean;
  /** Display and pick order. */
  order: number;
  addedAt: string;
  /** The root was not writable at the last check. Never auto-removed. */
  readOnly?: boolean;
  /** May we drop poster.jpg next to the media here? Forced false when readOnly. */
  writeArtwork: boolean;
  /** Off hides the prepared artwork row and falls back to the folder picture. Absent means on. */
  mosaic?: boolean;
  /** Off keeps playback position but leaves this library out of Continue watching. Absent means on. */
  showInContinueWatching?: boolean;
  /** Off leaves this library's files off Home, in every shelf, while the stored data stays. Absent means on. */
  showOnHome?: boolean;
  /** Off hides this library's starred titles from Home Favourites and the library Favourites
   *  shelf, without deleting the stars. Absent means on. */
  showInFavorites?: boolean;
  showInSearch?: boolean;
  /** Off keeps this library out of the automatic scans, startup to watch. Absent means on. */
  autoScanMetadata?: boolean;
  /** On lets the scan identify titles by the NFO files beside them. Absent means off. */
  readNfo?: boolean;
  /** On keeps every match a person confirmed in a small NFO file beside the video. Absent means off. */
  writeNfo?: boolean;
  /** The root could not be reached at the last check. Metadata and artwork stay. */
  unreachable?: boolean;
  /** The users who may see this library. Absent or empty means administrators
   *  only: a library added later is invisible until somebody says otherwise,
   *  which is the safe direction for a list whose failure mode is disclosure. */
  visibleTo?: string[];
  /** The role an account holds in this library in place of its own, by account id. Only for the
   *  accounts in `visibleTo`; see account-roles.ts. */
  roleOverrides?: Record<string, string>;
}

/** The account a read speaks for, as much of it as a visibility check needs. Structural on
 *  purpose: this module stays free of the store and of the whole user record. */
export type Viewer = { id: string; role: Role };

/** May this account see this library? An administrator sees every library,
 *  including ones nobody has been granted. */
export const libraryVisible = (library: LibraryRecord, viewer: Viewer): boolean =>
  viewer.role === "admin" || (library.visibleTo ?? []).includes(viewer.id);

export const visibleLibraries = (libraries: LibraryRecord[], viewer: Viewer): LibraryRecord[] =>
  libraries.filter((library) => libraryVisible(library, viewer));

/** One path test a library, however many of its paths a listing asks about. */
export const oncePerLibrary = (testFor: (library: LibraryRecord) => (relative: string) => boolean) => {
  const tests = new Map<string, (relative: string) => boolean>();
  return (library: LibraryRecord, relative: string): boolean => {
    let test = tests.get(library.id);
    if (!test) tests.set(library.id, test = testFor(library));
    return test(relative);
  };
};

/** A stored key the viewer may still read. A path with no library id is the single-library
 *  pass-through; a path that names a missing library is not visible. */
export function libraryPathVisible(
  key: string,
  viewer: Viewer,
  libraries: LibraryRecord[],
): boolean {
  const parsed = parseLibraryPath(key);
  if (!parsed) return true;
  const library = libraryFor(libraries, parsed.libraryId);
  return Boolean(library) && libraryVisible(library!, viewer);
}

/** A stored key the viewer may open now: visible, enabled, and owned by a configured library. */
export function libraryPathOpen(
  key: string,
  viewer: Viewer,
  libraries: LibraryRecord[],
): boolean {
  if (!libraryPathVisible(key, viewer, libraries)) return false;
  const parsed = parseLibraryPath(key);
  if (!parsed) return true;
  return libraryFor(libraries, parsed.libraryId)?.enabled === true;
}

/** May an automatic scan look up catalogue metadata here? Only an explicit off opts out,
 *  so a record written before the switch keeps taking part. */
export const automaticMetadataEnabled = (library: LibraryRecord): boolean => library.autoScanMetadata !== false;

/** Only an explicit on reads the files somebody else's server left in the folders. */
export const readsNfo = (library: LibraryRecord | undefined): boolean => library?.readNfo === true;

/** Only an explicit on puts NFO files of our own into the folders. */
export const writesNfo = (library: LibraryRecord | undefined): boolean => library?.writeNfo === true;

/** A library that was removed without forgetting. Its id is kept so that adding the same
 *  folder again picks up its match history, its artwork and its favourite and resume rows
 *  instead of starting from nothing. */
export interface DepartedLibrary { id: string; root: string; removedAt: string }

export const DEPARTED_MAX = 20;
export const DEPARTED_DAYS = 30;

/** What is still worth keeping: expired entries and everything past the cap are dropped, the
 *  oldest first, so the list cannot grow with every add-and-remove. */
export function activeDeparted(departed: DepartedLibrary[], now = Date.now()): DepartedLibrary[] {
  const cutoff = now - DEPARTED_DAYS * 24 * 60 * 60_000;
  return departed.filter((entry) => Date.parse(entry.removedAt) >= cutoff).slice(-DEPARTED_MAX);
}

/** The id a re-added folder takes back: the newest departed entry for the same folder, both
 *  sides through `realpath`, so two mounts of one disk are the same library. */
export async function departedIdFor(departed: DepartedLibrary[], root: string, now = Date.now()): Promise<string | undefined> {
  return departedIdIn(departed, await rootForms(root), now);
}

/** Both spellings of a root a departed entry may have been recorded under. Resolved before a
 *  state write, so the match itself can run inside one. */
export async function rootForms(root: string): Promise<{ real: string; absolute: string }> {
  const absolute = path.resolve(root);
  return { real: await realpath(absolute).catch(() => absolute), absolute };
}

/** The synchronous half of `departedIdFor`, for a mutator that must match against the state
 *  it lands on. A root that is away when it is removed can only be recorded as it was spelled,
 *  so both forms count: the resolved one and the lexical one. */
export function departedIdIn(departed: DepartedLibrary[], forms: { real: string; absolute: string }, now = Date.now()): string | undefined {
  return [...activeDeparted(departed, now)].reverse().find((entry) => sameFile(entry.root, forms.real) || sameFile(entry.root, forms.absolute))?.id;
}

/** The part of `Settings` a default lookup needs. Kept structural so this module
 *  stays free of a store import. */
export interface DefaultLibrarySettings { defaultMovieLibrary?: string; defaultSeriesLibrary?: string }

/** A root the deployment has granted this process. Reading anything outside it is refused. */
export interface RootGrant { path: string; source: "env" | "user"; grantedAt: string }

export const newLibraryId = () => `lib_${randomBytes(4).toString("hex")}`;

const CASE_INSENSITIVE_FS = process.platform === "win32" || process.platform === "darwin";

/** What the filesystem under this build treats as one file. macOS and Windows fold case and
 *  Linux does not, which is the difference the rename guard has to respect: changing only the
 *  case of a name is a real rename there and must not be refused as "the name is taken".
 *  `caseInsensitive` is a parameter so the rule can be tested on any runner. */
export const sameFile = (left: string, right: string, caseInsensitive = CASE_INSENSITIVE_FS) =>
  left === right || (caseInsensitive && left.toLowerCase() === right.toLowerCase());

/** A path in the form this filesystem compares by. On a volume that folds case -- macOS,
 *  Windows, an SMB share -- two spellings are one directory, so a guard that compares the
 *  strings is not guarding the folder. Same parameter as `sameFile`, for the same reason:
 *  the rule has to be testable on a runner that does not fold. */
export const foldPath = (value: string, caseInsensitive = CASE_INSENSITIVE_FS) =>
  caseInsensitive ? value.toLowerCase() : value;

/** Paths crossing a module boundary use `/`; `path.sep` appears only at a syscall. */
export const toPosix = (value: string) => value.split(path.sep).join("/");
export const toFs = (value: string) => value.split("/").join(path.sep);

export const posixBase = (value: string) => value.slice(value.lastIndexOf("/") + 1);
export const posixDir = (value: string) => {
  const index = value.lastIndexOf("/");
  return index < 0 ? "" : value.slice(0, index);
};
export const posixJoin = (...parts: string[]) => parts.filter(Boolean).join("/");

/** "lib_ab12cd34/Show/01 serie/01.mkv" -> the id and "Show/01 serie/01.mkv". */
export function parseLibraryPath(value: string): { libraryId: string; relative: string } | undefined {
  const trimmed = wireKey(value);
  const slash = trimmed.indexOf("/");
  const libraryId = slash < 0 ? trimmed : trimmed.slice(0, slash);
  if (!LIBRARY_ID.test(libraryId)) return undefined;
  return { libraryId, relative: slash < 0 ? "" : trimmed.slice(slash + 1) };
}

export function libraryPath(libraryId: string, relative: string): string {
  const trimmed = normalize(relative);
  return trimmed ? `${libraryId}/${trimmed}` : libraryId;
}

/** The part of a qualified key below the library. An unqualified value comes back untouched. */
export function relativeWithin(libraryId: string, key: string): string {
  const value = normalize(key);
  if (value === libraryId) return "";
  return value.startsWith(`${libraryId}/`) ? value.slice(libraryId.length + 1) : value;
}

/** Whether progress kept for a path belongs in Continue watching. A path no library claims
 *  -- an unqualified one, or one whose library is gone -- stays; a library that turned the
 *  row off keeps its positions and drops out of the list. */
export function showsInContinueWatching(value: string, libraries: readonly Pick<LibraryRecord, "id" | "showInContinueWatching">[]): boolean {
  const owner = parseLibraryPath(value)?.libraryId;
  return !owner || libraries.find((library) => library.id === owner)?.showInContinueWatching !== false;
}

/** Whether files kept for a path belong on Home. A path no library claims -- an unqualified
 *  one, or one whose library is gone -- stays; a library that turned Home off keeps its
 *  stored rows and drops out of every shelf. */
export function showsOnHome(value: string, libraries: readonly Pick<LibraryRecord, "id" | "showOnHome">[]): boolean {
  const owner = parseLibraryPath(value)?.libraryId;
  return !owner || libraries.find((library) => library.id === owner)?.showOnHome !== false;
}

/** Whether starred titles kept for a path belong in Favourites. A path no library claims
 *  -- an unqualified one, or one whose library is gone -- stays; a library that turned the
 *  switch off keeps its stored stars and drops out of Home and the library shelf. */
export function showsInFavorites(value: string, libraries: readonly Pick<LibraryRecord, "id" | "showInFavorites">[]): boolean {
  const owner = parseLibraryPath(value)?.libraryId;
  return !owner || libraries.find((library) => library.id === owner)?.showInFavorites !== false;
}

/** The qualified key a queued download's target belongs to. A job from before libraries
 *  carries a bare path and knows no library: the sweep has no way to say whose picture it
 *  is, so it leaves it alone rather than guessing — and never asks for a library that a
 *  multi-library install cannot single out. */
export function queuedArtworkKey(job: { target: string; libraryId?: string }): string | undefined {
  if (!job.target) return undefined;
  if (parseLibraryPath(job.target)) return job.target;
  return job.libraryId ? libraryPath(job.libraryId, job.target) : undefined;
}

/** The stored flag and the latest probe both count: either one saying read-only is enough to
 *  refuse a change, because a refused write costs a retry and an attempted one may half-land. */
export const libraryReadOnly = (library: LibraryRecord, health: { readOnly?: boolean }): boolean =>
  Boolean(library.readOnly || health.readOnly);

export function assertLibraryWritable(library: LibraryRecord, health: { readOnly?: boolean }): void {
  if (libraryReadOnly(library, health)) {
    throw new AppError("This library is read-only. Nothing in it can be changed, deleted or added.", "err.libraryReadOnly", 409);
  }
}

/** The record as the latest probe sees it. A library can turn read-only or drop off after it
 *  was set up (a NAS remounted read-only), and the stored flags only record the last check, so
 *  whatever decides where a download goes reads them through this. Without a probe yet the
 *  record stays as stored. */
export function withProbedAccess(library: LibraryRecord, health: { readOnly: boolean; unreachable: boolean } | undefined): LibraryRecord {
  if (!health) return library;
  if (Boolean(library.readOnly) === health.readOnly && Boolean(library.unreachable) === health.unreachable) return library;
  return { ...library, readOnly: health.readOnly, unreachable: health.unreachable };
}

export function libraryFor(libraries: LibraryRecord[], id: string): LibraryRecord | undefined {
  return libraries.find((library) => library.id === id);
}

function usable(library: LibraryRecord) {
  return library.enabled && !library.unreachable;
}

function accepts(library: LibraryRecord, wanted: LibraryType) {
  return library.type === wanted || library.type === "mixed";
}

/** Where a download lands when the addon rule names no library: the stored default,
 *  then the first enabled library of the kind, then the first enabled `mixed`. */
export function defaultLibrary(libraries: LibraryRecord[], settings: DefaultLibrarySettings, kind: "movie" | "episode"): LibraryRecord | undefined {
  const wanted: LibraryType = kind === "movie" ? "movie" : "series";
  const available = libraries.filter(usable).sort((a, b) => a.order - b.order);
  const preferred = available.find((library) => library.id === (kind === "movie" ? settings.defaultMovieLibrary : settings.defaultSeriesLibrary));
  if (preferred && accepts(preferred, wanted)) return preferred;
  return available.find((library) => library.type === wanted) ?? available.find((library) => library.type === "mixed");
}

/** Roots of other libraries that sit inside this one. The parent never walks or prunes them.
 *  Compared as folders, not as configured spellings: the guard hands in the root the probe
 *  resolved, so a child reached through a symlink is the folder it points at. Comparing the
 *  spelling instead misses a child that sits in this tree under another name. */
export function carveOuts(
  libraries: readonly Pick<LibraryRecord, "id" | "root">[],
  library: Pick<LibraryRecord, "id" | "root">,
): string[] {
  const root = path.resolve(library.root);
  return libraries
    .filter((other) => other.id !== library.id)
    .map((other) => ({ other, relative: toPosix(path.relative(root, path.resolve(other.root))) }))
    .filter(({ relative }) => relative !== "" && relative !== ".." && !relative.startsWith("../") && !path.isAbsolute(relative))
    .map(({ relative }) => relative);
}

/** What the libraries around the one of this key call the same place. The key itself names the
 *  innermost library; a server that reads an outer folder sees the inner one too. */
export function outerKeys(libraries: readonly Pick<LibraryRecord, "id" | "root">[], key: string): string[] {
  const place = parseLibraryPath(key);
  const inner = place && libraries.find(({ id }) => id === place.libraryId);
  if (!inner) return [];
  return libraries.flatMap((outer) => carveOuts([inner], outer).map((relative) => libraryPath(outer.id, posixJoin(relative, place.relative))));
}

export interface ResolvedPath {
  library: LibraryRecord;
  /** Library-relative POSIX path, `""` for the root. */
  relative: string;
  /** Qualified path: the library id, then `relative`. */
  key: string;
  absolute: string;
}

/** A resolved path with `place`: where the entry sits on disk, every link on the way to it
 *  resolved and the part that does not exist yet kept on the end. Two libraries, one with its
 *  root typed through a link, reach one file under two spellings, and only this one is shared.
 *  The entry's own name is kept, not followed: a rename, move or delete acts on a link itself,
 *  in the folder it sits in. Only a root is followed, since there the link is the library.
 *  `via` names, the same way, every link inside the library the path passes through: moving
 *  `Alias` while something works on `Alias/Heat.mkv` pulls the path from under that work. */
export type PlacedPath = ResolvedPath & { place: string; via: string[] };

/** Where one entry sits: its folder with links resolved, its own name kept. */
const entryPlace = async (absolute: string): Promise<string> =>
  path.join(await realTarget(path.dirname(absolute)), path.basename(absolute)).normalize("NFC");

/** Adds `place` and `via`. Done only where holds are compared, not on every resolution: it
 *  walks the disk. */
export async function placed(resolved: ResolvedPath): Promise<PlacedPath> {
  if (!resolved.relative) return { ...resolved, place: (await realTarget(resolved.absolute)).normalize("NFC"), via: [] };
  const root = path.resolve(resolved.library.root);
  const via: string[] = [];
  for (let folder = path.dirname(resolved.absolute); folder !== root && isInside(folder, root); folder = path.dirname(folder)) {
    const info = await lstat(folder).catch(() => undefined);
    if (info?.isSymbolicLink()) via.push(await entryPlace(folder));
  }
  return { ...resolved, place: await entryPlace(resolved.absolute), via };
}

/** Resolve, guard and return the absolute filesystem path behind a wire path.
 *  An unqualified value is the single-library pass-through: it is accepted only
 *  while exactly one library is configured, so today's installs keep today's
 *  wire format. Refuses an unknown or disabled library, a dot segment, traversal
 *  out of the root, and a symlink that leaves the root. */
export async function resolveLibraryPath(libraries: LibraryRecord[], value: string): Promise<ResolvedPath | undefined> {
  const parsed = parseLibraryPath(value);
  let library: LibraryRecord | undefined;
  let relative: string;
  if (parsed) {
    library = libraryFor(libraries, parsed.libraryId);
    relative = parsed.relative;
  } else {
    if (libraries.length !== 1) return undefined;
    // A Windows filesystem path is not a wire path. A leading "/" stays what it always was, a
    // relative key with a slash in front.
    if (/^[A-Za-z]:|^[\\/]{2}/.test(value)) return undefined;
    [library] = libraries;
    relative = normalize(value);
  }
  if (!library || !library.enabled) return undefined;
  if (relative.split("/").some((segment) => segment === "." || segment === "..")) return undefined;
  // No filesystem name holds a NUL byte, and Node throws on one instead of answering "absent":
  // let it through and a visible path errors where a hidden or missing one is refused.
  if (relative.includes("\0")) return undefined;

  const root = path.resolve(library.root);
  const absolute = path.resolve(root, toFs(relative));
  if (!isInside(absolute, root)) return undefined;
  const [real, realRoot] = await Promise.all([realAncestor(absolute), realAncestor(root)]);
  if (!real || !realRoot) return undefined;
  if (!isInside(real, realRoot)) return undefined;
  return { library, relative, key: libraryPath(library.id, relative), absolute };
}

/** Whether any of these `file://` urls names a library file under `root`. The urls come
 *  from playing sessions and carry a qualified key, never a filesystem path, so they are
 *  resolved the way the media route resolves them rather than parsed as file urls --
 *  `fileURLToPath` reads the library id as a host and throws on every one of them. */
export async function playingUnder(libraries: LibraryRecord[], urls: readonly (string | undefined)[], root: string): Promise<boolean> {
  const keys = urls.filter((url): url is string => !!url?.startsWith("file://")).map((url) => url.slice(7));
  const targets = await Promise.all(keys.map((key) => resolveLibraryPath(libraries, key).catch(() => undefined)));
  return targets.some((target) => target && isInside(target.absolute, root));
}

/** Whether a running download writes into `root`. */
export async function downloadingUnder(libraries: LibraryRecord[], jobs: ReadonlyArray<{ target?: string; status: string }>, root: string): Promise<boolean> {
  const writing = jobs.filter((job) => job.target && (job.status === "checking" || job.status === "downloading"));
  const targets = await Promise.all(writing.map((job) => resolveLibraryPath(libraries, job.target!).catch(() => undefined)));
  return targets.some((target) => target && isInside(target.absolute, root));
}

export function isLibraryId(value: string): boolean {
  return LIBRARY_ID.test(normalize(value));
}

/** Strip the separators that carry no meaning on the wire. */
function normalize(value: string): string {
  // Repeated separators are collapsed, not just trimmed. `path.resolve` collapses them on
  // the way to the syscall, so a spelling that survives here reaches the same directory
  // under a name no string comparison recognises -- and the carve-out guard and the
  // listing's exclusion are both string comparisons.
  return toPosix(value).split("/").filter(Boolean).join("/");
}

/** The same on the wire, where the separator is always `/`: a backslash is an ordinary
 *  character, so a key spelled with one does not name a library. */
function wireKey(value: string): string {
  // Most keys are already clean; the thumbnail sweep asks for thousands of them.
  if (!value.includes("//") && !value.startsWith("/") && !value.endsWith("/")) return value;
  return value.split("/").filter(Boolean).join("/");
}

/** The deepest existing ancestor of `target`, resolved. A path that does not exist yet
 *  is still guarded, through the directory it would be created in. */
export async function realAncestor(target: string): Promise<string | undefined> {
  let current = target;
  for (;;) {
    try { return await realpath(current); }
    catch {
      const parent = path.dirname(current);
      if (parent === current) return undefined;
      current = parent;
    }
  }
}

/** A path resolved as far as it exists, with the part that does not exist yet kept on the
 *  end. `realAncestor` answers only the existing part, which is the wrong thing to compare
 *  a sibling against: on macOS `/tmp` is a symlink, so a resolved source and an unresolved
 *  destination never match, and a folder that is not there yet has no realpath of its own. */
export async function realTarget(target: string): Promise<string> {
  const absolute = path.resolve(target);
  const tail: string[] = [];
  let current = absolute;
  for (;;) {
    const resolved = await realpath(current).catch(() => undefined);
    if (resolved) return tail.length ? path.join(resolved, ...tail.reverse()) : resolved;
    const parent = path.dirname(current);
    if (parent === current) return absolute;
    tail.push(path.basename(current));
    current = parent;
  }
}

/** Containment on absolute native paths. `path.relative` handles a drive letter and a
 *  UNC root without a colon split. */
export function isInside(value: string, parent: string): boolean {
  const relative = path.relative(parent, value);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}
