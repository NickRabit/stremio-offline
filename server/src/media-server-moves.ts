import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { AppError } from "./errors.js";
import { renameWithRetry } from "./fs-retry.js";
import { libraryPath, outerKeys, parseLibraryPath, posixBase, posixDir, posixJoin, type LibraryRecord } from "./libraries.js";
import { isPathWithin, isVideo, remapPath, type FoundFile } from "./library.js";
import { isExtraName, unitFor, type TitleUnit } from "./library-match.js";
import type { LibraryOp, OpsState } from "./library-ops.js";
import { libraryOpAsks, type LibraryRights } from "./library-rights.js";
import { log } from "./logger.js";
import type { ServerTitles } from "./media-server-delete.js";
import { providerLibraryScope, type AdminLibraryView, type MediaServerAuthority, type MediaServerManager, type RemoteChange } from "./media-server-manager.js";
import type { ProviderItem } from "./media-server-provider.js";
import type { MovedItem } from "./media-server-retention.js";
import { isMediaServerError, MediaServerError, type MediaConnectionRecord, type MediaServerKind, type RemoteLibraryRecord } from "./media-server-types.js";
import { assertUsableName } from "./naming.js";
import { destinationOf } from "./path-reservations.js";
import { localPlace, moveNotAllowed, pairFiles, placeKey, placesMeet, proveFolders, seesPlace, serverPlace, withShared, type FolderLink, type PlacedFile, type PlaceToLook } from "./remote-places.js";
import { ForbiddenError } from "./roles.js";
import { preserveDamaged, readStateFile } from "./state-file.js";

/** Plex keeps the id of a title whose new place it learns of before the old one is gone. */
const BEFORE_GONE_MS = 5_000;
/** Jellyfin and Emby gather what they were told for a minute before they look. */
const FIRST_LOOK_MS: Record<MediaServerKind, number> = { plex: 3_000, jellyfin: 62_000, emby: 62_000 };
const NEXT_LOOK_MS = 15_000;
/** Jellyfin reads a show again just after it appears, and can lose its episodes from the list. */
const SHOW_LOOK_MS = 30_000;
const LOOK_MAX_MS = 6 * 60 * 60_000;
/** From this look on the server is asked again each time, and Plex for the whole library. */
const ASK_AGAIN_FROM = 3;
/** So many looks a title with several versions waits for all of them. */
const WHOLE_TITLE_LOOKS = 6;
/** Where servers look for what belongs to a film beside the film itself. */
const EXTRA_FOLDERS = new Set(["extras", "extra", "behind the scenes", "deleted scenes", "featurettes", "interviews", "scenes", "shorts", "trailers", "clips", "samples", "sample", "other"]);
const KEPT_MS = 7 * 24 * 60 * 60_000;

export interface MovePreview {
  name: string;
  type: "movie" | "series" | "episode";
  server: string;
  library: string;
  /** What moves in the local library; the answer names it again, so nothing else can move. */
  paths: string[];
  folder: boolean;
  /** Videos in the folder that the server does not count to the title. */
  others: number;
  /** Only one file or folder can get a new name. */
  rename: boolean;
  /** The local folders the server is known to look into. */
  sees: string[];
}

/** `keys` say where the file was in the local library and where it was put. */
interface Waiting { file: PlacedFile; to: string; keys?: { from: string; to: string } }
/** A place a server is to look at again, of an item of the local library. */
const lookAt = (path: string, key: string): PlaceToLook => ({ path, folder: !isVideo(posixBase(key)) });
/** `gone` and `came` are what the server is asked to look at, which may be a folder with other
 *  titles too; `own` is only where the title itself was and is, with the same place here. */
interface Moved { at: string; asked?: true; gone: PlaceToLook[]; came: PlaceToLook[]; own: Array<{ path: string; key: string }>; waiting: Waiting[]; shows?: Array<{ id: string; libraryId: string }> }

/** One move from the moment it is queued until the server shows the title at its new place. */
interface PendingMove {
  id: string;
  userId: string;
  libraryId: string;
  connectionId: string;
  provider: MediaServerKind;
  serverId: string;
  name: string;
  type: MovePreview["type"];
  files: Array<{ file: PlacedFile; key: string }>;
  /** The links of the server's libraries when the move was asked for, by library: one taken off
   *  or changed meanwhile must not lose the title. */
  links: Record<string, FolderLink>;
  /** A rename that failed, but whose record on the disk lets the next start finish it. */
  later?: { from: string; to: string };
  moved?: Moved;
}

export interface MediaServerMovesDeps {
  file: string;
  mediaServers: Pick<MediaServerManager, "openChange" | "openServer" | "placeSample" | "setFolderLink" | "mayMoveNow" | "forgetTitles">;
  connections(): MediaConnectionRecord[];
  remoteLibraries(): RemoteLibraryRecord[];
  libraries(): ReadonlyArray<Pick<LibraryRecord, "id" | "root">>;
  rights: Pick<LibraryRights, "may" | "require">;
  localFiles(): Promise<FoundFile[]>;
  localUnits(): Promise<TitleUnit[]>;
  libraryKey(value: string): string;
  wirePath(key: string): string;
  busy(items: string[]): Promise<string | undefined>;
  enqueue(operation: LibraryOp): Promise<{ id: string }>;
  /** Whether a file or a folder is on the disk of a local library now. */
  exists(key: string): Promise<boolean>;
  /** Whether the queue still has the job of a move. */
  queued(moveId: string): boolean;
  /** Whether that job failed for now and runs again after a restart. */
  retried(moveId: string): boolean;
  /** Whether a rename between these places was left for the next start to finish. */
  renamePending(places: string[]): boolean;
  inUse(titles: ServerTitles): boolean;
  /** Puts the records of every account under the new ids. */
  carry(titles: { provider: MediaServerKind; serverId: string; items: ReadonlyMap<string, MovedItem> }): Promise<void>;
  /** After records moved, or a title is no longer waited for. */
  settled(connectionId: string): void;
  /** Whose rights the app looks at a server with when nobody asks. */
  administrator(): MediaServerAuthority | undefined;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  setTimer?: (work: () => void, ms: number) => unknown;
}

interface Plan { item: ProviderItem; type: MovePreview["type"]; files: PendingMove["files"]; items: string[]; folder: boolean; others: number; units?: Record<string, string> }

const nfc = (value: string) => value.normalize("NFC");
const differs = () => new AppError("The linked library does not hold the files of this title. Link the libraries again.", "err.remoteMoveFiles", 409);
const unclear = () => new AppError("In the linked library these files do not make one title. Move them there.", "err.remoteMoveUnclear", 409);
const changed = () => new AppError("The title or its files changed. Open the title again.", "err.remoteMoveChanged", 409);
export const waiting = () => new AppError("The server does not show this title at its new place yet.", "err.remoteMoveWaiting", 409);
const placeHeld = () => new AppError("Another title has just left that place and the server does not know yet.", "err.remoteMovePlaceHeld", 409);
const inUseError = () => new AppError("The title is being played or copied. Try again when it ends.", "err.remoteDeleteInUse", 409);
const plain = (value: unknown): Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
const reasonOf = (error: unknown): string => isMediaServerError(error) ? error.code : error instanceof Error ? error.name : "unknown";
const unique = <T>(values: readonly T[]): T[] => [...new Set(values)];

/** Moving and renaming titles of a media server whose files are in a local library too. The local
 *  library does the work; the server is then asked to look, and what every account has of the title
 *  follows it to its new id. */
export class MediaServerMoves {
  private moves: PendingMove[] = [];
  private readonly looks = new Map<string, { count: number; at: number; seen: Map<string, string> }>();
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly setTimer: (work: () => void, ms: number) => unknown;
  private saveTail: Promise<void> = Promise.resolve();
  private stored = "";
  private unreadable = false;
  private started = false;
  private timer = 0;
  private dueAt = Infinity;
  private running: Promise<void> | undefined;
  private wake: (() => void) | undefined;

  constructor(private readonly deps: MediaServerMovesDeps) {
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref(); }));
    this.setTimer = deps.setTimer ?? ((work, ms) => { setTimeout(work, ms).unref(); });
  }

  async load(): Promise<void> {
    const state = await readStateFile(this.deps.file);
    if (state.kind === "absent") return;
    if (state.kind === "unreadable") {
      this.unreadable = true;
      log("ERROR", "The list of moved media-server titles could not be read, it is left as it is", { reason: reasonOf(state.error) });
      return;
    }
    try {
      const { version, moves } = JSON.parse(state.raw) as { version?: unknown; moves?: unknown };
      if (version !== 1 || !Array.isArray(moves)) throw new Error("shape");
      this.moves = (moves as PendingMove[]).filter((move) => typeof move?.id === "string" && Array.isArray(move.files));
      // Written before the title's own places were kept: those the server was asked about stand in.
      for (const { moved } of this.moves) if (moved) moved.own ??= [...moved.gone, ...moved.came].map(({ path: place }) => ({ path: place, key: "" }));
      this.stored = state.raw;
    } catch {
      const kept = await preserveDamaged(this.deps.file, state.raw);
      log("ERROR", "The list of moved media-server titles was damaged, it was copied aside and starts empty", { file: path.basename(kept) });
    }
  }

  /** Starts to follow the moves up. Call it once the queue has loaded its jobs. */
  async start(): Promise<void> {
    const kept = this.moves.filter((move) => move.moved || this.deps.queued(move.id) || (move.later && this.deps.renamePending([move.later.from, move.later.to])));
    if (kept.length < this.moves.length) { this.moves = kept; await this.save(); }
    this.started = true;
    this.schedule();
  }

  async stop(): Promise<void> {
    this.started = false;
    this.timer += 1;
    this.wake?.();
    await this.running;
    await this.saveTail.catch(() => undefined);
  }

  /** Links a remote library with the local one that holds the same files, or takes the link off. */
  async link(authority: MediaServerAuthority, id: unknown, body: unknown, signal?: AbortSignal): Promise<AdminLibraryView> {
    const { libraryId } = plain(body);
    if (libraryId === null) return this.deps.mediaServers.setFolderLink(authority, id, undefined);
    if (typeof libraryId !== "string") throw new MediaServerError("invalid-input", "The library to link with is malformed.");
    const [remote, files] = await Promise.all([this.deps.mediaServers.placeSample(authority, id, signal), this.deps.localFiles()]);
    const local = files.flatMap(({ relative, size }) => {
      const parsed = parseLibraryPath(relative);
      return parsed?.libraryId === libraryId ? [{ relative: parsed.relative, size }] : [];
    });
    const folders = proveFolders(remote, local);
    if (folders === "unclear") throw new AppError("Another folder holds copies of the same files, so it is not clear which of the two is meant.", "err.remoteLinkUnclear", 409);
    if (!folders) throw new AppError("The two libraries do not hold the same files.", "err.remoteLinkMismatch", 409);
    return this.deps.mediaServers.setFolderLink(authority, id, { libraryId, folders });
  }

  async preview(authority: MediaServerAuthority, libraryId: unknown, itemId: unknown, signal?: AbortSignal): Promise<MovePreview> {
    const change = await this.open(authority, libraryId, itemId, signal);
    const plan = await this.plan(change);
    const local = this.deps.libraries();
    const sees = this.deps.remoteLibraries().flatMap(({ connectionId, folderLink }) => {
      if (connectionId !== change.connection.id || !folderLink) return [];
      const folders = folderLink.folders.map((folder) => libraryPath(folderLink.libraryId, folder.seen ?? folder.local));
      const nested = local.map(({ id }) => libraryPath(id, "")).filter((root) => outerKeys(local, root).some((key) => folders.some((folder) => isPathWithin(key, folder))));
      return [...folders, ...nested].filter((key) => this.deps.rights.may(change.user.id, "manageFiles", parseLibraryPath(key)!.libraryId)).map((key) => this.deps.wirePath(key));
    });
    return {
      name: plan.item.name, type: plan.type, server: change.connection.name, library: change.library.name,
      paths: plan.items.map((key) => this.deps.wirePath(key)), folder: plan.folder, others: plan.others, rename: plan.items.length === 1, sees: unique(sees),
    };
  }

  async move(authority: MediaServerAuthority, libraryId: unknown, itemId: unknown, body: unknown, signal?: AbortSignal): Promise<{ id: string }> {
    const { paths, target, confirmTypeMismatch } = plain(body);
    if (typeof target !== "string") throw new MediaServerError("invalid-input", "The target folder is malformed.");
    return this.queue(authority, libraryId, itemId, paths, signal, ({ items, units }) => {
      const folder = this.deps.libraryKey(target.trim());
      if (items.every((item) => posixDir(item) === folder)) throw new AppError("The item is already in that folder.", "err.sameFolder");
      return { op: "move", items, target: folder, ...(confirmTypeMismatch === true ? { confirmTypeMismatch: true } : {}), ...(units ? { units } : {}) };
    });
  }

  async rename(authority: MediaServerAuthority, libraryId: unknown, itemId: unknown, body: unknown, signal?: AbortSignal): Promise<{ id: string }> {
    const { paths, name } = plain(body);
    if (typeof name !== "string") throw new MediaServerError("invalid-input", "The new name is malformed.");
    return this.queue(authority, libraryId, itemId, paths, signal, ({ items, folder }) => {
      const [item] = items;
      if (item === undefined || items.length > 1) throw unclear();
      const extension = folder ? "" : path.extname(item);
      const typed = name.trim();
      const stem = extension && typed.toLowerCase().endsWith(extension.toLowerCase()) ? typed.slice(0, -extension.length) : typed;
      const wanted = `${assertUsableName(stem)}${extension}`;
      if (nfc(wanted) === nfc(posixBase(item))) throw new AppError("The item already has that name.", "err.remoteMoveSameName");
      return { op: "rename", items, names: { [item]: wanted } };
    });
  }

  /** Whether a title still waits to be found at its new place, so nothing may be sent to its old id. */
  holds({ provider, serverId, itemIds }: ServerTitles): boolean {
    return this.moves.some((move) => move.provider === provider && move.serverId === serverId && idsOf(move).some((id) => itemIds.has(id)));
  }

  /** Whether the job has to wait because the title is played or copied from the server. */
  waits(moveId: string): boolean {
    const move = this.moves.find(({ id }) => id === moveId);
    return move !== undefined && this.deps.inUse(titlesOf(move));
  }

  /** Reads the right on the server's side again, right before the files are touched. */
  assertMayRun(moveId: string): void {
    const move = this.moves.find(({ id }) => id === moveId);
    if (!move) throw changed();
    if (!this.deps.mediaServers.mayMoveNow(move.userId, move.libraryId)) throw new ForbiddenError();
  }

  /** Notes where the files of a finished job are now, and starts to ask the server. */
  async finished(job: OpsState, operation: LibraryOp): Promise<void> {
    if (operation.op !== "move" && operation.op !== "rename") return;
    // The hook runs again at the next start, which may be able to read what was moved.
    if (this.unreadable && operation.remoteMove !== undefined) throw new Error("the list of moved titles could not be read");
    const move = this.moves.find(({ id }) => id === operation.remoteMove);
    if (!move || move.moved) return;
    // The rest of the files moves after a restart; the server hears of all of them at once.
    if (job.results.length < operation.items.length && this.deps.retried(move.id)) return;
    const places: Array<{ from: string; to: string }> = [];
    for (const result of job.results) {
      const from = this.deps.libraryKey(result.path);
      const to = result.to === undefined ? destination(operation, result.path) : this.deps.libraryKey(result.to);
      // An item can fail after its files are at the new place, on writing about them.
      if (to === undefined || (!result.ok && (await this.deps.exists(from) || !await this.deps.exists(to)))) {
        if (to !== undefined && operation.op === "rename" && this.deps.renamePending([from, to])) move.later = { from, to };
        continue;
      }
      places.push({ from, to });
    }
    if (!this.landed(move, places)) {
      if (this.deps.retried(move.id)) return;
      if (!move.later) this.drop(move);
    }
    await this.save();
    this.schedule();
  }

  /** Notes where the files of a title were and are. False when no server can hear of it. */
  private landed(move: PendingMove, places: ReadonlyArray<{ from: string; to: string }>): boolean {
    const moved: Moved = { at: new Date(this.now()).toISOString(), gone: [], came: [], own: [], waiting: [] };
    for (const { from, to } of places) {
      const [old, next] = [this.serverPlaces(move, from)[0]?.path, this.serverPlaces(move, to)[0]?.path];
      if (old !== undefined) {
        moved.gone.push(lookAt(old, from));
        moved.own.push({ path: old, key: from });
      }
      if (next === undefined) continue;
      moved.came.push(lookAt(next, from));
      moved.own.push({ path: next, key: to });
      for (const { file, key } of move.files) {
        if (!isPathWithin(key, from)) continue;
        const put = remapPath(key, from, to);
        const after = this.serverPlaces(move, put)[0]?.path;
        if (after !== undefined) moved.waiting.push({ file, to: after, keys: { from: key, to: put } });
      }
    }
    if (!moved.gone.length && !moved.came.length) return false;
    move.moved = moved;
    move.files = [];
    delete move.later;
    return true;
  }

  /** Something of a local library is at another place now, whoever moved it: a title the server has
   *  not shown yet may have gone along, and is looked for there from now on. Never fails: the files
   *  have moved, and the rest of what follows them must not stop here. */
  async relocated(from: string, to: string): Promise<void> {
    try {
      await this.goAlong(from, to);
    } catch (error) {
      log("WARN", "The new place of a moved media-server title could not be noted", { reason: reasonOf(error) });
    }
  }

  private async goAlong(from: string, to: string): Promise<void> {
    let touched = false;
    for (const move of this.moves) {
      const { moved } = move;
      if (!moved) {
        if (move.later?.from === from && move.later.to === to) touched = this.landed(move, [{ from, to }]) || touched;
        continue;
      }
      const along = new Map<Waiting, string>();
      const vacated: PlaceToLook[] = [];
      for (const entry of moved.waiting) {
        if (!entry.keys) continue;
        if (isPathWithin(entry.keys.to, from)) along.set(entry, remapPath(entry.keys.to, from, to));
        // A scan of the disk knows only where the file was before this app moved it.
        else if (isPathWithin(entry.keys.from, from)) {
          const put = remapPath(entry.keys.from, from, to);
          if (await this.deps.exists(entry.keys.to) || !await this.deps.exists(put)) continue;
          along.set(entry, put);
          vacated.push(holding(moved.came, entry.to));
        }
      }
      if (!along.size) continue;
      touched = true;
      const unseen = new Set<Waiting>();
      for (const [entry, put] of along) {
        const after = this.serverPlaces(move, put)[0]?.path;
        if (after === undefined) unseen.add(entry);
        else Object.assign(entry, { to: after, keys: { from: entry.keys!.from, to: put } });
      }
      moved.waiting = moved.waiting.filter((entry) => !unseen.has(entry));
      const [old, next] = [this.serverPlaces(move, from)[0]?.path, this.serverPlaces(move, to)[0]?.path];
      const left = [...(old === undefined ? [] : [lookAt(old, from)]), ...vacated];
      const reached = next === undefined ? [] : [lookAt(next, from)];
      moved.gone = distinct([...moved.gone, ...left]).filter((place) => !reached.some(({ path: there }) => placeKey(there) === placeKey(place.path)));
      moved.came = distinct([...moved.came.filter((place) => !left.some((gone) => within(place.path, gone.path))), ...reached]);
      const own = moved.own.filter(({ key }) => isPathWithin(key, from)).map(({ key }) => remapPath(key, from, to));
      if (moved.own.some(({ key }) => key !== from && isPathWithin(from, key))) own.push(to);
      for (const key of unique(own)) {
        const place = this.serverPlaces(move, key)[0]?.path;
        if (place !== undefined && !moved.own.some((known) => known.key === key && known.path === place)) moved.own.push({ path: place, key });
      }
      moved.at = new Date(this.now()).toISOString();
      delete moved.asked;
      this.looks.delete(move.id);
    }
    if (!touched) return;
    this.schedule();
    await this.save();
  }

  private drop(move: PendingMove): void {
    this.moves = this.moves.filter((other) => other !== move);
    this.looks.delete(move.id);
  }

  /** What the server calls a place of a local library, with the libraries that may show it: first
   *  the one that is known to look there. */
  private serverPlaces(move: PendingMove, key: string): Array<{ library: RemoteLibraryRecord; path: string }> {
    const places = [key, ...outerKeys(this.deps.libraries(), key)].flatMap((name) => parseLibraryPath(name) ?? []);
    return this.deps.remoteLibraries().flatMap((library) => {
      const link = linkOf(move, library);
      const place = link && places.find(({ libraryId }) => libraryId === link.libraryId);
      const there = place && serverPlace(link!, place.relative);
      return there === undefined ? [] : [{ library, path: there, rank: (seesPlace(link!, posixDir(place!.relative)) ? 2 : 0) + (library.id === move.libraryId ? 1 : 0) }];
    }).sort((left, right) => right.rank - left.rank);
  }

  private async open(authority: MediaServerAuthority, libraryId: unknown, itemId: unknown, signal?: AbortSignal): Promise<RemoteChange> {
    const change = await this.deps.mediaServers.openChange(authority, "manageFiles", libraryId, itemId, signal);
    if (!this.deps.mediaServers.mayMoveNow(change.user.id, change.library.id) || !change.provider.lookAgain || !change.provider.findPlaced) throw moveNotAllowed();
    if (this.holds({ provider: change.connection.provider, serverId: change.connection.serverId, itemIds: new Set([change.itemId]) })) throw waiting();
    return change;
  }

  private async plan(change: RemoteChange): Promise<Plan> {
    const { provider, token, connection, library, itemId, signal } = change;
    const link = library.folderLink;
    const read = provider.placement;
    if (!link || !read) throw moveNotAllowed();
    const { item, files } = await change.read(() => read.call(provider, token, connection.accountId, itemId, signal));
    if (item.type !== "movie" && item.type !== "series" && item.type !== "episode") throw moveNotAllowed();
    const [found, units] = await Promise.all([this.deps.localFiles(), this.deps.localUnits()]);
    const local = new Map(found.map((file) => [nfc(file.relative), file]));
    const placed = files.map((file) => {
      const relative = localPlace(link, file.path);
      const here = relative === undefined ? undefined : local.get(nfc(libraryPath(link.libraryId, relative)));
      if (!here || (file.size !== undefined && file.size !== here.size)) throw differs();
      return { file, key: here.relative };
    });
    const keys = unique(placed.map(({ key }) => key));
    if (!keys.length) throw differs();
    const plan = { item, type: item.type, files: placed };
    if (item.type === "episode") return { ...plan, items: keys, folder: false, others: 0 };
    if (item.type === "movie") {
      const folder = folderWithExtras(keys, found.map(({ relative }) => relative));
      if (folder) return { ...plan, items: [folder.key], folder: true, others: folder.others };
    }
    const unit = unitFor(keys[0]!, units);
    if (!unit || unit.kind !== item.type || keys.some((key) => unitFor(key, units)?.key !== unit.key)) throw unclear();
    if (isVideo(posixBase(unit.key))) {
      if (item.type === "series") throw unclear();
      const items = unique([...keys, ...unit.sampleFiles]);
      return { ...plan, items, folder: false, others: 0, units: Object.fromEntries(items.filter((key) => posixDir(key) === posixDir(unit.key)).map((key) => [key, unit.key])) };
    }
    if (!parseLibraryPath(unit.key)?.relative) throw unclear();
    const own = new Set(keys);
    const others = found.filter(({ relative }) => isPathWithin(relative, unit.key) && !own.has(relative));
    // The server may show another file of the folder as a title of its own, whose records move too.
    const besides = new Map(others.flatMap(({ relative }) => {
      const inner = relative.slice(unit.key.length + 1).split("/");
      const there = inner.some((part, index) => index < inner.length - 1 && EXTRA_FOLDERS.has(part.toLowerCase())) || isExtraName(inner.at(-1)!)
        ? undefined : serverPlace(link, parseLibraryPath(relative)!.relative);
      return there === undefined ? [] : [[placeKey(there), { there, relative }] as const];
    }));
    if (besides.size) {
      const others = await change.read(() => provider.findPlaced!(token, connection.accountId, providerLibraryScope(library),
        [...besides.values()].map(({ there }) => there), { type: item.type === "series" ? "episode" : "movie" }, signal));
      for (const file of others) placed.push({ file, key: besides.get(placeKey(file.path))!.relative });
    }
    return { ...plan, items: [unit.key], folder: true, others: others.length };
  }

  private async queue(
    authority: MediaServerAuthority, libraryId: unknown, itemId: unknown, paths: unknown, signal: AbortSignal | undefined,
    build: (plan: Plan) => Extract<LibraryOp, { op: "move" | "rename" }>,
  ): Promise<{ id: string }> {
    if (this.unreadable) throw new AppError("The list of moved titles could not be read.", "err.libraryOpsUnreadable", 503);
    const change = await this.open(authority, libraryId, itemId, signal);
    const { connection, library, user } = change;
    const plan = await this.plan(change);
    if (!Array.isArray(paths) || JSON.stringify(paths) !== JSON.stringify(plan.items.map((key) => this.deps.wirePath(key)))) throw changed();
    const operation = build(plan);
    const stillMay = await this.deps.rights.require(user, operation.items.flatMap((item) => libraryOpAsks(operation, item) ?? []));
    if (await this.deps.busy(operation.items)) throw new AppError("The item is busy with another library operation.", "err.pathBusy", 409);
    const move: PendingMove = {
      id: randomUUID(), userId: user.id, libraryId: library.id, connectionId: connection.id, provider: connection.provider, serverId: connection.serverId,
      name: plan.item.name, type: plan.type, files: withShared(plan.files),
      links: Object.fromEntries(this.deps.remoteLibraries().flatMap(({ id, connectionId, folderLink }) => connectionId === connection.id && folderLink ? [[id, folderLink]] : [])),
    };
    const titles = titlesOf(move);
    if (this.holds(titles)) throw waiting();
    if (this.deps.inUse(titles)) throw inUseError();
    if (this.placeHeld(move, operation)) throw placeHeld();
    stillMay();
    change.stillMay();
    this.moves.push(move);
    try {
      await this.save();
      const job = await this.deps.enqueue({ ...operation, ownerUserId: user.id, remoteMove: move.id });
      log("INFO", "A media-server title is being moved in its linked library", { actor: user.username, connectionId: connection.id, libraryId: library.id, op: operation.op, items: operation.items.length });
      return { id: job.id };
    } catch (error) {
      this.drop(move);
      await this.save().catch(() => undefined);
      throw error;
    }
  }

  /** Whether the files would come to where the server still shows another title that left or is about to. It
   *  could take one for the other, and some servers number titles by their place. */
  private placeHeld(move: PendingMove, operation: LibraryOp): boolean {
    const places = operation.op === "move" || operation.op === "rename"
      ? operation.items.flatMap((item) => this.serverPlaces(move, destination(operation, item) ?? "").map(({ path: place }) => place)) : [];
    return this.moves.some((other) => other.provider === move.provider && other.serverId === move.serverId
      && (other.moved ? other.moved.waiting.length ? other.moved.gone.map(({ path: place }) => place) : [] : other.files.map(({ file }) => file.path))
        .some((left) => places.some((place) => placesMeet(left, place))));
  }

  private schedule(): void {
    const next = Math.min(...this.moves.flatMap((move) => move.moved ? [this.lookOf(move).at] : []));
    if (!this.started || !Number.isFinite(next) || next >= this.dueAt) return;
    const timer = ++this.timer;
    this.dueAt = next;
    this.setTimer(() => {
      if (timer !== this.timer) return;
      this.dueAt = Infinity;
      void this.followUp();
    }, Math.max(0, next - this.now()));
  }

  private lookOf(move: PendingMove) {
    let look = this.looks.get(move.id);
    if (!look) this.looks.set(move.id, look = { count: 0, at: this.now() + (move.moved?.asked ? FIRST_LOOK_MS[move.provider] : 0), seen: new Map() });
    return look;
  }

  /** Asks and looks for every title whose time has come. */
  followUp(): Promise<void> {
    this.running ??= this.followAll()
      .catch((error: unknown) => log("WARN", "Moved media-server titles could not be followed up", { reason: reasonOf(error) }))
      .finally(() => { this.running = undefined; this.schedule(); });
    return this.running;
  }

  private async followAll(): Promise<void> {
    for (const move of [...this.moves]) {
      if (!this.started) return;
      if (!move.moved || this.lookOf(move).at > this.now()) continue;
      await this.follow(move, move.moved);
    }
  }

  private async follow(move: PendingMove, moved: Moved): Promise<void> {
    const about = { connectionId: move.connectionId, libraryId: move.libraryId, title: move.name };
    const look = this.lookOf(move);
    const connection = this.deps.connections().find(({ id }) => id === move.connectionId);
    const expired = !(this.now() - Date.parse(moved.at) < KEPT_MS);
    if (!connection || connection.serverId !== move.serverId || expired) {
      if (expired) log("WARN", "The media server did not show a moved title for a week, its records stay where they were", about);
      this.drop(move);
      await this.save();
      this.deps.settled(move.connectionId);
      return;
    }
    try {
      const administrator = this.deps.administrator();
      if (!administrator) throw new MediaServerError("unavailable", "No administrator can look at the server.");
      const { provider, token, read } = await this.deps.mediaServers.openServer(administrator, connection.id);
      if (moved.asked && !moved.waiting.length && moved.shows) {
        for (const show of moved.shows) {
          const library = this.deps.remoteLibraries().find(({ id }) => id === show.libraryId);
          if (!library || !provider.refreshItem || !provider.placement) continue;
          try {
            const { files } = await read(() => provider.placement!(token, connection.accountId, show.id));
            if (files.length) continue;
            await read(() => provider.refreshItem!(token, show.id));
            log("INFO", "A moved series had no episodes on the media server, which was asked to read it again", about);
          } catch (error) {
            log("WARN", "A media server could not be asked to read a moved series again", { ...about, reason: reasonOf(error) });
          }
        }
        this.drop(move);
        await this.save();
        this.deps.settled(move.connectionId);
        return;
      }
      if (moved.asked) await this.noticePutBack(moved, look);
      // Replaced when the files move on meanwhile: what this look finds is then out of date.
      const { came } = moved;
      const again = look.count >= ASK_AGAIN_FROM;
      if (!moved.asked || again) {
        const whole = again;
        await read(() => provider.lookAgain!(token, moved.came, { gone: false, whole }));
        if (!this.started) return;
        if (move.provider === "plex" && moved.came.length) {
          await Promise.race([this.sleep(BEFORE_GONE_MS), new Promise<void>((resolve) => { this.wake = resolve; })]);
          if (!this.started) return;
        }
        await read(() => provider.lookAgain!(token, moved.gone, { gone: true, whole }));
      }
      if (moved.came !== came) return;
      if (!moved.asked) {
        moved.asked = true;
        await this.save();
        look.at = this.now() + FIRST_LOOK_MS[move.provider];
        if (moved.waiting.length) return;
      } else {
        provider.forgetTitles?.();
        const items = new Map<string, MovedItem>();
        let unsure = false;
        let open = moved.waiting;
        const carried = new Map<Waiting, { at: string; file: PlacedFile }>();
        const wanted = new Map<string, { library: RemoteLibraryRecord; waiting: Waiting[] }>();
        for (const entry of moved.waiting) {
          for (const library of this.librariesOf(move, entry.to)) {
            const group = wanted.get(library.id) ?? { library, waiting: [] };
            group.waiting.push(entry);
            wanted.set(library.id, group);
          }
        }
        for (const { library, waiting: all } of wanted.values()) {
          const waiting = all.filter((entry) => open.includes(entry));
          if (!waiting.length) continue;
          const { file } = waiting[0]!;
          const guid = file.type === "movie" ? file.guid : file.seriesGuid;
          const hint = { type: file.type, reread: true, ...(guid === undefined ? {} : { guid }), ...(move.type !== "episode" || file.seriesId === undefined ? {} : { seriesId: file.seriesId }) };
          const found = await read(() => provider.findPlaced!(token, connection.accountId, providerLibraryScope(library), unique(waiting.map(({ to }) => to)), hint));
          const places = new Map(waiting.map(({ file: { path: from }, to }) => [from, to]));
          const pairs = pairFiles(waiting.map((entry) => entry.file), found, (from) => places.get(from));
          const taken = this.sure(move, look, waiting, pairs);
          const strange = new Set<string>();
          if (move.type === "series") for (const { from, to } of taken) {
            if (to.seriesId === undefined || to.seriesId === from.seriesId || strange.has(to.seriesId) || (from.seriesGuid !== undefined && from.seriesGuid === to.seriesGuid)) continue;
            // Files that came into the folder of another series belong to that one now.
            const { files } = await read(() => provider.placement!(token, connection.accountId, to.seriesId!));
            if (files.some((file) => !moved.own.some((place) => within(file.path, place.path)))) strange.add(to.seriesId);
          }
          note(items, move, library, taken, strange);
          if (move.type === "series" && move.provider !== "plex") for (const id of unique(taken.flatMap(({ to }) => to.seriesId ?? []))) {
            if (!moved.shows?.some((show) => show.id === id)) (moved.shows ??= []).push({ id, libraryId: library.id });
          }
          unsure ||= move.provider === "plex" && taken.length < pairs.length && look.count < WHOLE_TITLE_LOOKS;
          const became = new Map(taken.map(({ from, to }) => [from, to]));
          for (const entry of open) {
            const now = became.get(entry.file);
            if (now) carried.set(entry, { at: entry.to, file: carriedFile(entry.file, now, strange) });
          }
          open = open.filter((entry) => !carried.has(entry));
        }
        if (moved.came !== came) return;
        if (items.size) {
          await this.deps.carry({ provider: move.provider, serverId: move.serverId, items });
          this.deps.mediaServers.forgetTitles(move.connectionId, new Set(items.keys()));
          // Files that moved on while the records were written are awaited further, under the ids just given.
          moved.waiting = moved.waiting.filter((entry) => {
            const now = carried.get(entry);
            if (now && now.at !== entry.to) entry.file = now.file;
            return !now || now.at !== entry.to;
          });
          await this.save();
        }
        look.count += 1;
        look.at = this.now() + (unsure ? FIRST_LOOK_MS.plex : Math.min(NEXT_LOOK_MS * 2 ** (look.count - 1), LOOK_MAX_MS));
      }
      if (moved.waiting.length) return;
      if (moved.shows) look.at = this.now() + SHOW_LOOK_MS;
      else this.drop(move);
      await this.save();
      this.deps.settled(move.connectionId);
      log("INFO", "The media server shows a moved title at its new place", about);
    } catch (error) {
      look.count += 1;
      look.at = this.now() + Math.min(NEXT_LOOK_MS * 2 ** (look.count - 1), LOOK_MAX_MS);
      log("WARN", "A media server could not be asked about a moved title", { ...about, looks: look.count, reason: reasonOf(error) });
    }
  }

  /** Files put back where they were are looked for there: at the other place they never appear. */
  private async noticePutBack(moved: Moved, look: { count: number }): Promise<void> {
    const back: Waiting[] = [];
    for (const entry of moved.waiting) {
      if (entry.keys && !await this.deps.exists(entry.keys.to) && await this.deps.exists(entry.keys.from)) back.push(entry);
    }
    if (!back.length) return;
    // By the folder that was moved where there is one: a series may have thousands of files.
    const left = back.map(({ to }) => holding(moved.came, to));
    const returned = back.map(({ file }) => holding(moved.gone, file.path));
    moved.gone = distinct([...moved.gone, ...left]);
    moved.came = distinct([...moved.came, ...returned]);
    for (const entry of back) {
      entry.to = entry.file.path;
      entry.keys = { from: entry.keys!.from, to: entry.keys!.from };
    }
    delete moved.asked;
    look.count = 0;
  }

  private librariesOf(move: PendingMove, place: string): RemoteLibraryRecord[] {
    const key = placeKey(place);
    return this.deps.remoteLibraries().flatMap((library) => {
      const link = linkOf(move, library);
      const relative = link && localPlace(link, place);
      return relative === undefined || !key ? [] : [{ library, rank: (seesPlace(link!, posixDir(relative)) ? 2 : 0) + (library.id === move.libraryId ? 1 : 0) }];
    }).sort((left, right) => right.rank - left.rank).map(({ library }) => library);
  }

  /** Which of the found files can be relied on. Plex may show a new title first and join it with
   *  the old one a moment later, so an unknown one has to be the same twice; and a title waits for
   *  all its versions for a while. */
  private sure(move: PendingMove, look: { count: number; seen: Map<string, string> }, waiting: readonly Waiting[], pairs: ReturnType<typeof pairFiles>): ReturnType<typeof pairFiles> {
    const steady = move.provider !== "plex" ? pairs : pairs.filter(({ from, to }) =>
      (from.guid !== undefined && from.guid === to.guid) || look.seen.get(`${from.itemId}\u0000${from.path}`) === to.itemId);
    for (const { from, to } of pairs) look.seen.set(`${from.itemId}\u0000${from.path}`, to.itemId);
    if (look.count >= WHOLE_TITLE_LOOKS) return steady;
    const found = new Set(steady.map(({ from }) => from));
    const short = new Set(waiting.filter(({ file }) => !found.has(file)).map(({ file }) => file.itemId));
    return steady.filter(({ from }) => !short.has(from.itemId));
  }

  private save(): Promise<void> {
    if (this.unreadable) return Promise.resolve();
    const serialized = JSON.stringify({ version: 1, moves: this.moves });
    if (serialized === this.stored || (!this.moves.length && !this.stored)) return this.saveTail;
    this.stored = serialized;
    const write = async () => {
      await mkdir(path.dirname(this.deps.file), { recursive: true });
      const temporary = `${this.deps.file}.tmp`;
      await writeFile(temporary, serialized, { mode: 0o600 });
      await renameWithRetry(temporary, this.deps.file);
    };
    this.saveTail = this.saveTail.catch(() => undefined).then(write).catch((error: unknown) => { this.stored = ""; throw error; });
    return this.saveTail;
  }
}

const linkOf = (move: PendingMove, library: RemoteLibraryRecord): FolderLink | undefined =>
  library.connectionId === move.connectionId ? move.links?.[library.id] : undefined;
/** The folder among these that holds the file, or the file itself. */
const holding = (places: readonly PlaceToLook[], file: string): PlaceToLook => places.find((place) => place.folder && within(file, place.path)) ?? { path: file, folder: false };
const distinct = (places: readonly PlaceToLook[]): PlaceToLook[] => [...new Map(places.map((place) => [placeKey(place.path), place])).values()];
const within = (file: string, folder: string): boolean => `${placeKey(file)}/`.startsWith(`${placeKey(folder)}/`);
/** Where the job of a move puts an item. */
const destination = (operation: LibraryOp, item: string): string | undefined => operation.op === "move" ? destinationOf(operation.target, item)
  : operation.op === "rename" && operation.names[item] !== undefined ? posixJoin(posixDir(item), operation.names[item]) : undefined;

const filesOf = (move: PendingMove): PlacedFile[] => move.moved ? move.moved.waiting.map(({ file }) => file) : move.files.map(({ file }) => file);
/** The folder of a film whose only other videos are its extras. The local library splits such a
 *  folder into files, and moving the film alone would leave its extras behind. */
function folderWithExtras(own: readonly string[], all: readonly string[]): { key: string; others: number } | undefined {
  const key = posixDir(own[0]!);
  if (!parseLibraryPath(key)?.relative || own.some((file) => posixDir(file) !== key)) return undefined;
  const mine = new Set(own);
  const others = all.filter((file) => isPathWithin(file, key) && !mine.has(file)).map((file) => file.slice(key.length + 1).split("/"));
  const nested = others.filter((parts) => parts.length > 1);
  if (!nested.length || nested.some(([folder]) => !EXTRA_FOLDERS.has(folder!.toLowerCase()))) return undefined;
  return others.every((parts) => parts.length > 1 || isExtraName(parts[0]!)) ? { key, others: others.length } : undefined;
}

/** A file whose records are under its new ids now. A series they did not go to keeps its old ones. */
const carriedFile = (from: PlacedFile, to: PlacedFile, strange: ReadonlySet<string>): PlacedFile => {
  const { seasonId, seriesId, seasonGuid, seriesGuid } = to.seriesId !== undefined && strange.has(to.seriesId) ? from : to;
  return { ...from, ...to, path: from.path, seasonId, seriesId, seasonGuid, seriesGuid };
};

const idsOf = (move: PendingMove): string[] => filesOf(move).flatMap((file) =>
  [file.itemId, ...(move.type === "series" ? [file.seasonId, file.seriesId].filter((id) => id !== undefined) : [])]);
const titlesOf = (move: PendingMove): ServerTitles => ({ provider: move.provider, serverId: move.serverId, itemIds: new Set(idsOf(move)) });

/** Adds what moved items became, the season and the series of a whole moved series too. */
function note(items: Map<string, MovedItem>, move: PendingMove, library: RemoteLibraryRecord, pairs: ReturnType<typeof pairFiles>, strange: ReadonlySet<string>): void {
  const shared = { remoteLibraryId: library.remoteId, ...(library.remoteUuid === undefined ? {} : { libraryUuid: library.remoteUuid }) };
  const add = (from: string | undefined, id: string | undefined, guid?: string, seriesId?: string): MovedItem | undefined => {
    if (from === undefined || id === undefined) return undefined;
    const known = items.get(from);
    if (known) return known;
    const item: MovedItem = { ...shared, id, ...(guid === undefined ? {} : { guid }), ...(seriesId === undefined ? {} : { seriesId }), sources: new Map() };
    items.set(from, item);
    return item;
  };
  for (const { from, to } of pairs) {
    const item = add(from.itemId, to.itemId, to.guid, to.seriesId);
    if (item?.id === to.itemId && from.sourceId !== undefined && to.sourceId !== undefined) (item.sources as Map<string, string>).set(from.sourceId, to.sourceId);
    if (move.type !== "series" || (to.seriesId !== undefined && strange.has(to.seriesId))) continue;
    add(from.seasonId, to.seasonId, to.seasonGuid, to.seriesId);
    add(from.seriesId, to.seriesId, to.seriesGuid, to.seriesId);
  }
}
