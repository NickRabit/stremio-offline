import path from "node:path";
import { libraryAccess, mayInLibrary, type LibraryRight, type RoleRecord } from "./account-roles.js";
import { AppError, messageKeyOf } from "./errors.js";
import { diskErrorKey, type LibraryOp } from "./library-ops.js";
import {
  carveOuts, isInside, libraryFor, libraryVisible, placed, posixDir, posixJoin, realTarget, resolveLibraryPath, toPosix,
  type LibraryRecord,
} from "./libraries.js";
import { withinLibraryRoot } from "./library.js";
import { log } from "./logger.js";
import { destinationOf } from "./path-reservations.js";
import { ForbiddenError } from "./roles.js";
import type { UserRecord } from "./users.js";

/** The account a change is made for. `secret` is the one its request signed in with; a queued job
 *  outlives a password change and carries none. */
export interface RightActor { id: string; secret?: string }

export interface PathAsk {
  /** `see` is enough for a file that is only read, such as the source of a copy. */
  right: LibraryRight | "see";
  path: string;
  /** What an invisible place answers: the same as one that is not there. */
  missing?: () => AppError;
}

/** What a file operation needs from whoever asked for it: the check it repeats right before its
 *  first change, and the account for its log line. The server's own work passes neither. */
export interface LibraryChange { stillMay?: () => void; by?: Record<string, string> }

export interface LibraryRights {
  /** For lists and views: whether the account has the right in that library. */
  may(userId: string | undefined, right: LibraryRight, libraryId: string): boolean;
  /** Resolves the paths and answers the check itself, to be called with no wait between it and
   *  the change. It reads the accounts, roles and libraries as they are at that moment. */
  prepare(actor: RightActor | undefined, asks: readonly PathAsk[]): Promise<() => void>;
  /** `prepare`, already asked once: refuses before anything about the path is looked up. */
  require(actor: RightActor | undefined, asks: readonly PathAsk[]): Promise<() => void>;
}

export interface LibraryRightsDeps {
  libraries(): LibraryRecord[];
  users(): UserRecord[];
  roles(): RoleRecord[];
  /** The folder a library really sits on, as its last probe resolved it. */
  realRootOf(library: LibraryRecord): string;
  /** Whether the volume folds case; unknown counts as yes. */
  caseInsensitive(library: LibraryRecord): boolean | undefined;
}

const pathMissing = () => new AppError("The file or folder does not exist.", "err.pathMissing", 404);
export const targetMissing = () => new AppError("The destination folder does not exist.", "err.targetMissing", 404);
export const nameTaken = () => new AppError("A file with that name already exists.", "err.nameTaken");

/** A path as the libraries see it: the library it was addressed through, and where in it the
 *  entry is, as written and with every link on the way resolved. */
interface Place { libraryId: string; relatives: string[] }

export function createLibraryRights(deps: LibraryRightsDeps): LibraryRights {
  const nfc = (value: string) => value.normalize("NFC");

  const placeOf = async (value: string): Promise<Place | undefined> => {
    const resolved = await resolveLibraryPath(deps.libraries(), value);
    if (!resolved) return undefined;
    const relatives = new Set([nfc(resolved.relative)]);
    const [{ place }, root] = await Promise.all([placed(resolved), realTarget(resolved.library.root).then(nfc)]);
    if (isInside(place, root)) relatives.add(toPosix(path.relative(root, place)));
    return { libraryId: resolved.library.id, relatives: [...relatives] };
  };

  /** The library the path was addressed through and the innermost one that holds it. All of them
   *  have to agree, so a path through an outer library or a link is no way around the inner one. */
  const holders = (place: Place): LibraryRecord[] => {
    const libraries = deps.libraries();
    const library = libraryFor(libraries, place.libraryId);
    if (!library) return [];
    const found = new Set([library]);
    const nested = libraries.filter((other) => other.id !== library.id).flatMap((other) => [
      ...carveOuts([other], library),
      ...carveOuts([{ id: other.id, root: deps.realRootOf(other) }], { id: library.id, root: deps.realRootOf(library) }),
    ].map((relative) => ({ other, relative: nfc(relative) })));
    if (!nested.length) return [library];
    const folds = deps.caseInsensitive(library);
    for (const relative of place.relatives) {
      const innermost = nested
        .filter((entry) => withinLibraryRoot(new Set([entry.relative]), relative, folds))
        .sort((left, right) => right.relative.length - left.relative.length)[0];
      if (innermost) found.add(innermost.other);
    }
    return [...found];
  };

  const allowed = (user: UserRecord, right: LibraryRight, library: LibraryRecord): boolean =>
    mayInLibrary(user, right, libraryAccess(library, user.id, libraryVisible(library, user)), deps.roles());

  const prepare: LibraryRights["prepare"] = async (actor, asks) => {
    const places = await Promise.all(asks.map(async (ask) => ({ ask, place: await placeOf(ask.path) })));
    return () => {
      const user = actor && deps.users().find((candidate) => candidate.id === actor.id);
      if (!user || user.disabled || user.mustChangePassword || (actor.secret !== undefined && user.secret !== actor.secret)) throw new ForbiddenError();
      // A path that does not resolve is left to the operation, which names what is wrong with it.
      if (user.role === "admin") return;
      if (user.child) throw new ForbiddenError();
      for (const { ask, place } of places) {
        const missing = ask.missing ?? pathMissing;
        const libraries = place ? holders(place) : [];
        if (!libraries.length) throw missing();
        for (const library of libraries) {
          if (!library.enabled || !libraryVisible(library, user)) throw missing();
          if (ask.right !== "see" && !allowed(user, ask.right, library)) throw new ForbiddenError();
        }
      }
    };
  };

  return {
    may(userId, right, libraryId) {
      const user = deps.users().find((candidate) => candidate.id === userId);
      const library = libraryFor(deps.libraries(), libraryId);
      return Boolean(user && library && allowed(user, right, library));
    },
    prepare,
    async require(actor, asks) {
      const stillMay = await prepare(actor, asks);
      stillMay();
      return stillMay;
    },
  };
}

/** What one item of a queued operation takes, or nothing for an operation that stays with
 *  administrators. */
export function libraryOpAsks(operation: LibraryOp, item: string): PathAsk[] | undefined {
  switch (operation.op) {
    case "delete": return [{ right: "manageFiles", path: item }];
    case "rename": return [{ right: "manageFiles", path: item }, { right: "manageFiles", path: posixJoin(posixDir(item), operation.names[item]!), missing: nameTaken }];
    case "move":
    case "copy": return [
      { right: operation.op === "copy" ? "see" : "manageFiles", path: item },
      { right: "manageFiles", path: destinationOf(operation.target, item), missing: targetMissing },
    ];
    case "match":
    case "unmatch":
    case "skipLookup":
    case "mosaic":
    case "artwork": return [{ right: "editMetadata", path: item }];
    case "favorite":
    case "forget":
    case "reroot": return undefined;
  }
}

/** The account as the log lines of a library change name it. */
export const changedBy = (user: Pick<UserRecord, "id" | "username"> | undefined): Record<string, string> =>
  user ? { actor: user.username, actorId: user.id } : {};

/** A failure of the disk names a path on the host, which only an administrator may read. */
export const withoutHostPath = (error: unknown): unknown => {
  if (messageKeyOf(error) !== undefined || typeof (error as { status?: unknown })?.status === "number") return error;
  log("ERROR", "A library change failed", { reason: error instanceof Error ? error.message : String(error) });
  return new AppError("The change in the library failed.", diskErrorKey(error) ?? "err.libraryChangeFailed", 500);
};
