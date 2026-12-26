import { posixBase } from "./libraries.js";
import { MediaServerError } from "./media-server-types.js";

/** One file of a film or an episode as its server sees it, with every id that may change when the
 *  file moves. The path is the server's own: it is compared here and never reaches a client or a log line. */
export interface PlacedFile {
  itemId: string;
  type: "movie" | "episode";
  path: string;
  size?: number;
  /** The version the file is, as playback names it. */
  sourceId?: string;
  /** Tells apart the episodes one file holds. */
  number?: string;
  /** Set when other episodes are in the same file: only the number then says which one it is. */
  shared?: true;
  seasonId?: string;
  seriesId?: string;
  guid?: string;
  seasonGuid?: string;
  seriesGuid?: string;
}

/** The same folder as the server names it and as the local library does; `local` is relative to
 *  it. `seen` is the part of it where files of the server were found: what lies beside may be out
 *  of its sight. */
export interface FolderPair { remote: string; local: string; seen?: string }

/** Which local library holds the files of a remote one. */
export interface FolderLink { libraryId: string; folders: FolderPair[] }

/** What helps to find a moved title: whose file it is and, for an episode that stays in its
 *  series, the series. */
export interface PlaceHint { type: "movie" | "episode"; guid?: string; seriesId?: string;
  /** Lets a server that lists a show without its episodes be asked to read the show again. */
  reread?: boolean }

/** A folder or a file a server is asked to look at. */
export interface PlaceToLook { path: string; folder: boolean }

export const REMOTE_PATH_MAX = 4096;
/** So many files have to be the same on both sides, and so many of those a server lists. */
const PROOF_FILES = 3;
const PROOF_SHARE = 0.8;
const FOLDERS_MAX = 16;

export const moveNotAllowed = () => new MediaServerError("change-not-allowed", "The media server cannot be told about moved files.");

const nfc = (value: string): string => value.normalize("NFC");
/** The root of a Windows disk without its separator. */
const DRIVE = /^[A-Za-z]:$/;
/** Only a path of another system may use a backslash as a separator; elsewhere it is a letter. */
const separatorOf = (path: string): "/" | "\\" => path.startsWith("/") || !(path.includes("\\") || DRIVE.test(path)) ? "/" : "\\";
const partsOf = (path: string): string[] => (separatorOf(path) === "/" ? path.split("/") : path.split(/[/\\]/));
const plainKey = (path: string): string => nfc(partsOf(path).join("/"));
/** A path of the server in the one form paths are compared in. Windows does not tell letter case apart. */
export const placeKey = (path: string): string => /^(?:\\\\|[A-Za-z]:)/.test(path) ? plainKey(path).toLowerCase() : plainKey(path);

/** Whether one of two places of a server lies in the other. */
export const placesMeet = (left: string, right: string): boolean =>
  under(placeKey(left), placeKey(right)) !== undefined || under(placeKey(right), placeKey(left)) !== undefined;

/** A path a server may be asked about: whole, bounded and without control characters. */
export const isServerPath = (value: unknown): value is string => typeof value === "string" && value.length <= REMOTE_PATH_MAX
  && /^(?:\/|\\\\|[A-Za-z]:[/\\])/.test(value) && !/[\u0000-\u001f\u007f]/.test(value);

/** The folder a server is to look at for a place: the place itself, or the one its file is in. */
export const folderToLook = ({ path, folder }: PlaceToLook): string => {
  if (folder) return path;
  const at = path.lastIndexOf(separatorOf(path));
  const up = path.slice(0, at);
  return at > 0 && !DRIVE.test(up) ? up : path.slice(0, at + 1);
};

const under = (path: string, folder: string): string | undefined =>
  folder === "" ? path : path === folder ? "" : path.startsWith(`${folder}/`) ? path.slice(folder.length + 1) : undefined;

/** Where a file of the server is in the linked local library, relative to it. */
export function localPlace(link: FolderLink, path: string): string | undefined {
  const key = plainKey(path);
  for (const { remote, local } of [...link.folders].sort((left, right) => right.remote.length - left.remote.length)) {
    const rest = under(key, plainKey(remote).replace(/\/$/, ""))?.replace(/^\//, "");
    if (rest) return local ? `${local}/${rest}` : rest;
  }
  return undefined;
}

/** What the server calls a place of the linked local library. */
export function serverPlace(link: FolderLink, relative: string): string | undefined {
  // One folder of the server may be linked with a part of what another one is: the closest counts.
  for (const { remote, local } of [...link.folders].sort((left, right) => right.local.length - left.local.length)) {
    const rest = under(nfc(relative), nfc(local));
    if (rest === undefined) continue;
    const separator = separatorOf(remote);
    return rest === "" ? DRIVE.test(remote) ? `${remote}${separator}` : remote : [remote.endsWith(separator) ? remote.slice(0, -1) : remote, ...rest.split("/")].join(separator);
  }
  return undefined;
}

/** The deepest folder that holds every one of the files. */
const folderOfAll = (files: readonly string[]): string => files.map((file) => file.split("/").slice(0, -1)).reduce((shared, parts) => {
  const differs = shared.findIndex((part, index) => parts[index] !== part);
  return differs < 0 ? shared : shared.slice(0, differs);
}).join("/");

/** Whether the server is known to look into that folder of the local library. */
export const seesPlace = (link: FolderLink, folder: string): boolean =>
  link.folders.some(({ local, seen }) => under(nfc(folder), nfc(seen ?? local)) !== undefined);

/** Works out which folders of the server are folders of the local library, from files with the same
 *  path below them and the same size. Undefined when too few agree to be sure, "unclear" when a
 *  second folder holds copies of the same files and nothing tells the two apart. */
export function proveFolders(remote: ReadonlyArray<Pick<PlacedFile, "path" | "size">>, local: ReadonlyArray<{ relative: string; size: number }>): FolderPair[] | "unclear" | undefined {
  const byName = new Map<string, Array<{ relative: string; size: number }>>();
  const sizes = new Map<string, number>();
  for (const file of local) {
    const relative = nfc(file.relative);
    sizes.set(relative, file.size);
    const name = posixBase(relative);
    byName.set(name, [...byName.get(name) ?? [], { relative, size: file.size }]);
  }
  const listed = [...new Map(remote.flatMap((file) => file.size ? [[plainKey(file.path), file as { path: string; size: number }] as const] : [])).entries()];
  const matches = listed.flatMap(([key, { path, size }]) => (byName.get(posixBase(key)) ?? []).flatMap((candidate) => {
    if (candidate.size !== size) return [];
    const there = key.split("/");
    const here = candidate.relative.split("/");
    let shared = 0;
    while (shared < here.length && shared < there.length - 1 && here.at(-1 - shared) === there.at(-1 - shared)) shared += 1;
    return [{ key, path, here, relative: candidate.relative, shared }];
  })).sort((left, right) => right.shared - left.shared);
  // Of several copies of a file, the two whose paths agree the furthest are the same one.
  const [remoteAt, localAt] = [new Map<string, number>(), new Map<string, number>()];
  const votes = new Map<string, FolderPair>();
  const counts = new Map<string, number>();
  for (const { key, path, here, relative, shared } of matches) {
    if ((remoteAt.get(key) ?? 0) > shared || (localAt.get(relative) ?? 0) > shared) continue;
    remoteAt.set(key, shared);
    localAt.set(relative, shared);
    const parts = partsOf(path);
    const folder = parts.slice(0, parts.length - shared).join(separatorOf(path)) || separatorOf(path);
    const pair = { remote: folder, local: here.slice(0, here.length - shared).join("/") };
    const id = `${plainKey(pair.remote)}\u0000${pair.local}`;
    votes.set(id, pair);
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const copies = new Set(matches.map(({ key }) => key).filter((key) => !remoteAt.has(key)));
  const known = listed.filter(([key]) => !copies.has(key));

  const proved: FolderPair[] = [];
  const explained = new Set<string>();
  const candidates = [...counts].sort((left, right) => right[1] - left[1]).map(([id]) => votes.get(id)!);
  /** The files a pair says something about, and where those it is right about are here. */
  const explain = (pair: FolderPair, files: typeof known) => {
    const inside = files.flatMap(([key, { path, size }]) => {
      const place = localPlace({ libraryId: "", folders: [pair] }, path);
      return place === undefined ? [] : [{ key, place, agrees: sizes.get(place) === size && !explained.has(place) }];
    });
    return { inside: inside.length, agreed: new Map(inside.flatMap(({ key, place, agrees }) => agrees ? [[key, place] as const] : [])) };
  };
  // Folders beside each other may go by other names here, so each counts only for the files that no
  // pair explains yet, and one refused for the files of another is tried again after that one.
  for (let open = known, before = -1; proved.length > before && proved.length < FOLDERS_MAX;) {
    before = proved.length;
    for (const pair of candidates) {
      if (proved.includes(pair) || proved.length === FOLDERS_MAX) continue;
      const { inside, agreed } = explain(pair, open);
      if (agreed.size < PROOF_FILES || agreed.size < inside * PROOF_SHARE) continue;
      const places = new Set(agreed.values());
      for (const rival of candidates) {
        if (rival === pair || proved.includes(rival) || counts.get(`${plainKey(rival.remote)}\u0000${rival.local}`)! < PROOF_FILES) continue;
        const other = [...explain(rival, open).agreed];
        // The same files of the server lie here twice, and it may read either folder.
        const twiceHere = other.filter(([key, place]) => agreed.has(key) && agreed.get(key) !== place).length;
        if (twiceHere >= PROOF_FILES && other.length > agreed.size - PROOF_FILES) return "unclear";
        // Two folders of the server hold what is here once. Only a sample of them is known, so a
        // small one is a copy of a part, and one of a like size may be the right one.
        const twiceThere = other.filter(([key, place]) => !agreed.has(key) && places.has(place)).length;
        if (twiceThere >= PROOF_FILES && other.length * 2 > agreed.size) return "unclear";
      }
      proved.push(pair);
      pair.seen = folderOfAll([...places]);
      for (const place of places) explained.add(place);
      open = open.filter(([key]) => !agreed.has(key));
    }
  }
  return proved.length ? proved : undefined;
}

/** Marks the files that several episodes share. */
export function withShared<T extends { file: PlacedFile }>(files: readonly T[]): T[] {
  const owners = new Map<string, Set<string>>();
  for (const { file } of files) owners.set(placeKey(file.path), (owners.get(placeKey(file.path)) ?? new Set()).add(file.itemId));
  return files.map((entry) => owners.get(placeKey(entry.file.path))!.size > 1 ? { ...entry, file: { ...entry.file, shared: true } } : entry);
}

/** Which new file each old one became, by where it was moved to. A file with several episodes gives
 *  each its own; one of another size is what lay there before. */
export function pairFiles(files: readonly PlacedFile[], found: readonly PlacedFile[], placeAfter: (path: string) => string | undefined): Array<{ from: PlacedFile; to: PlacedFile }> {
  const byPath = new Map<string, PlacedFile[]>();
  for (const file of found) byPath.set(placeKey(file.path), [...byPath.get(placeKey(file.path)) ?? [], file]);
  return files.flatMap((from) => {
    const after = placeAfter(from.path);
    const rows = after === undefined ? [] : byPath.get(placeKey(after)) ?? [];
    const to = rows.find((row) => row.number === from.number) ?? (rows.length === 1 && !from.shared ? rows[0] : undefined);
    return to && to.type === from.type && (to.size === undefined || from.size === undefined || to.size === from.size) ? [{ from, to }] : [];
  });
}

/** Reads pages spread over a whole list, the first one always. */
export async function spreadSample<T>(pages: number, size: number, read: (start: number) => Promise<{ rows: T[]; total: number }>): Promise<T[]> {
  const first = await read(0);
  const step = Math.max(size, Math.ceil((first.total - size) / Math.max(1, pages - 1)));
  const starts = Array.from({ length: pages - 1 }, (_, index) => (index + 1) * step).filter((start) => start < first.total);
  const found = [...first.rows];
  for (const start of starts) found.push(...(await read(start)).rows);
  return found;
}
