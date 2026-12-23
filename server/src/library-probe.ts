import { randomBytes } from "node:crypto";
import { access, constants, opendir, realpath, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

/** A library root that cannot be reached is normal operation once external disks are
 *  in play, so the answer is cached: the interface polls, and a sick NFS or SMB mount
 *  must not be stat-ed on every request. */
export interface LibraryHealth {
  unreachable: boolean;
  readOnly: boolean;
  /** The root with symlinks resolved, or the resolved-but-not-real path when
   *  the root cannot be reached. */
  realRoot: string;
  /** Whether *this volume* treats two spellings as one directory. */
  caseInsensitive: boolean;
}

export interface LibraryProbe {
  /** What the disk says right now for reachability; volume facts may be up to
   *  `volumeTtlMs` old. */
  probe(root: string): Promise<LibraryHealth>;
  /** The same, unless an answer younger than the TTL is already in hand. `stale` takes an
   *  older answer at once and asks the disk again behind it: a view must not wait for a
   *  sleeping NAS to spin up just to draw what it drew a minute ago. */
  cached(root: string, read?: { stale?: boolean }): Promise<LibraryHealth>;
  /** Called when an operation against the root fails on I/O: a failing write is a
   *  better signal than the next scheduled probe. */
  invalidate(root?: string): void;
}

/** The answer when the volume could not be asked: the platform's own habit is the only
 *  estimate left, and it is an estimate -- a probe that never reached the disk must not
 *  read as an answer about it. */
const PLATFORM_CASE_INSENSITIVE = process.platform === "win32" || process.platform === "darwin";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** `stat` on a dead mount can hang for the mount timeout, so every call gets a
 *  deadline of its own and the loser is left to settle unobserved. */
async function within<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  const guarded = work.catch(() => undefined);
  const timer = sleep(ms).then(() => undefined);
  return Promise.race([guarded, timer]);
}

/** The same spelling with every ASCII letter's case swapped. The probe file carries a
 *  mixed-case marker, so the flipped spelling is never the spelling that was written. */
const flipCase = (value: string) =>
  value.replace(/[a-zA-Z]/g, (character) => character === character.toLowerCase() ? character.toUpperCase() : character.toLowerCase());

/** What the two answers say: one file on one volume is the same inode on the same device.
 *  Pure, so both halves can be driven from a test on a runner whose own volume folds
 *  neither way. */
export const sameVolumeEntry = (
  own: { ino: number | bigint; dev: number | bigint } | undefined,
  flipped: { ino: number | bigint; dev: number | bigint } | undefined,
): boolean => Boolean(own && flipped && own.ino === flipped.ino && own.dev === flipped.dev);

/** One write answers both volume questions: probing by writing tells apart a read-only
 *  mount, a wrong PUID and an ACL, which the mode bits alone do not, and reading the file
 *  back under the flipped spelling tells whether this volume folds case. A successful
 *  answer is reused for `volumeTtlMs`; a failure is retried on the next reachability
 *  refresh. `undefined` is the read-only answer. */
async function probeVolume(root: string): Promise<{ caseInsensitive: boolean } | undefined> {
  const file = path.join(root, `.stremio-offline-${randomBytes(4).toString("hex")}-Probe.tmp`);
  const flipped = path.join(root, flipCase(path.basename(file)));
  try {
    await writeFile(file, "");
    // bigint: a Windows file id passes 2^53, and as numbers two files could compare equal.
    const [own, other] = await Promise.all([stat(file, { bigint: true }), stat(flipped, { bigint: true }).catch(() => undefined)]);
    await unlink(file);
    return { caseInsensitive: sameVolumeEntry(own, other) };
  } catch {
    await unlink(file).catch(() => undefined);
    return undefined;
  }
}

export function createLibraryProbe(opts: {
  timeoutMs?: number;
  ttlMs?: number;
  volumeTtlMs?: number;
  now?: () => number;
  /** Proves the root can be listed; replaced in tests by a mount that never answers. */
  list?: (absolute: string) => Promise<boolean>;
} = {}): LibraryProbe {
  const timeoutMs = opts.timeoutMs ?? 2_000;
  const ttlMs = opts.ttlMs ?? 30_000;
  const volumeTtlMs = opts.volumeTtlMs ?? 60 * 60_000;
  const now = opts.now ?? Date.now;
  /** `turn` is the order the questions were put in: a slow answer never replaces a later one. */
  const cache = new Map<string, { at: number; turn: number; value: LibraryHealth }>();
  let turns = 0;
  // Keyed by the resolved path and checked against the directory's device and inode: a
  // different directory or mount swapped in at the same path is a different volume, and
  // must not inherit the facts of the one it replaced.
  const volumeCache = new Map<string, {
    at: number;
    dev: bigint;
    ino: bigint;
    value: Pick<LibraryHealth, "readOnly" | "caseInsensitive">;
  }>();
  const realRoots = new Map<string, string>();
  const previouslyUnreachable = new Set<string>();
  const list = opts.list ?? (async (absolute: string) => {
    await access(absolute, constants.X_OK);
    await (await opendir(absolute)).close();
    return true;
  });
  const inflight = new Map<string, { generation: string; promise: Promise<LibraryHealth> }>();
  // Per root, so invalidating one library does not discard the probes of the others.
  let everyRoot = 0;
  const rootGenerations = new Map<string, number>();
  const generationOf = (absolute: string) => `${everyRoot}:${rootGenerations.get(absolute) ?? 0}`;

  // A call a dead mount never answers holds a thread until it does, so whoever asks next waits for
  // the same one. Only for as long as the cache would hold an answer: the disk that comes back at
  // the same path is not kept out by a question put to the one it replaced.
  const asked = new Map<string, { at: number; work: Promise<unknown> }>();
  const shared = <T>(question: string, ask: () => Promise<T>): Promise<T> => {
    const running = asked.get(question);
    if (running && now() - running.at < ttlMs) return running.work as Promise<T>;
    const work = ask();
    const entry = { at: now(), work };
    asked.set(question, entry);
    const settled = () => { if (asked.get(question) === entry) asked.delete(question); };
    work.then(settled, settled);
    return work;
  };

  const askDisk = async (absolute: string, generationAtStart: string): Promise<LibraryHealth> => {
    // As bigints: Windows file ids pass 2^53, and a rounded id could match another directory.
    const info = await within(shared(`stat ${absolute}`, () => stat(absolute, { bigint: true })), timeoutMs);
    // A folder this process may not list still answers `stat`; taken as reachable it would read as
    // a library that lost everything it held. It is opened because Windows answers `access` for any
    // folder that exists.
    const listed = info?.isDirectory() && await within(shared(`list ${absolute} ${info.dev}:${info.ino}`, () => list(absolute)), timeoutMs);
    if (!info || !listed) {
      if (generationAtStart === generationOf(absolute)) previouslyUnreachable.add(absolute);
      // `realpath` would hang on the mount that made a stat fail, so only a folder that answered
      // one is asked where it really is: another library may hold it and has to keep out of it.
      const real = info && await within(shared(`realpath ${absolute}`, () => realpath(absolute)), timeoutMs);
      // Unreachable is unanswered too, and an unanswered fold folds -- the same rule the
      // write probe below uses. The platform constant is a fact about the process, not about
      // a disk nobody could reach.
      return { unreachable: true, readOnly: false, realRoot: real || absolute, caseInsensitive: true };
    }
    // Bounded like every other call: a half-dead mount hangs on a resolve as readily as on a stat.
    const real = await within(realpath(absolute), timeoutMs) ?? absolute;
    const held = volumeCache.get(real);
    const cacheIsCurrent = generationAtStart === generationOf(absolute);
    const recovered = cacheIsCurrent && previouslyUnreachable.delete(absolute);
    const sameDirectory = held?.dev === info.dev && held?.ino === info.ino;
    let volume = cacheIsCurrent && !recovered && held && sameDirectory && now() - held.at < volumeTtlMs
      ? held.value
      : undefined;
    if (!volume) {
      if (cacheIsCurrent) volumeCache.delete(real);
      const probed = await within(probeVolume(real), timeoutMs);
      if (probed) {
        volume = { readOnly: false, caseInsensitive: probed.caseInsensitive };
        if (generationAtStart === generationOf(absolute)) volumeCache.set(real, { at: now(), dev: info.dev, ino: info.ino, value: volume });
      }
    }
    if (generationAtStart === generationOf(absolute)) realRoots.set(absolute, real);
    return {
      unreachable: false,
      readOnly: volume?.readOnly ?? true,
      realRoot: real,
      // A volume that could not be asked -- refused, failed or out of time -- is unknown, and
      // an unknown fold folds. Falling back to the platform here answered a question about the
      // disk with a fact about the process, which is the mistake this probe exists to undo.
      caseInsensitive: volume?.caseInsensitive ?? true,
    };
  };

  // Whatever the disk said last is what `cached` answers next, whoever asked.
  const probe = async (root: string): Promise<LibraryHealth> => {
    const absolute = path.resolve(root);
    const generationAtStart = generationOf(absolute);
    const turn = ++turns;
    const value = await askDisk(absolute, generationAtStart);
    if (generationAtStart === generationOf(absolute) && (cache.get(absolute)?.turn ?? 0) < turn) cache.set(absolute, { at: now(), turn, value });
    return value;
  };

  const cached = async (root: string, read: { stale?: boolean } = {}): Promise<LibraryHealth> => {
    const absolute = path.resolve(root);
    const hit = cache.get(absolute);
    if (hit && now() - hit.at < ttlMs) return hit.value;
    const generationAtStart = generationOf(absolute);
    let running = inflight.get(absolute);
    if (running?.generation !== generationAtStart) running = undefined;
    if (!running) {
      const promise = probe(absolute)
        .finally(() => {
          if (inflight.get(absolute)?.promise === promise) inflight.delete(absolute);
        });
      running = { generation: generationAtStart, promise };
      inflight.set(absolute, running);
    }
    if (hit && read.stale) {
      running.promise.catch(() => undefined);
      return hit.value;
    }
    return running.promise;
  };

  return {
    probe,
    cached,
    invalidate: (root) => {
      if (root === undefined) {
        everyRoot += 1;
        cache.clear();
        volumeCache.clear();
        realRoots.clear();
        previouslyUnreachable.clear();
        inflight.clear();
        asked.clear();
        return;
      }
      const absolute = path.resolve(root);
      rootGenerations.set(absolute, (rootGenerations.get(absolute) ?? 0) + 1);
      cache.delete(absolute);
      const real = realRoots.get(absolute);
      if (real) volumeCache.delete(real);
      realRoots.delete(absolute);
      previouslyUnreachable.delete(absolute);
      inflight.delete(absolute);
      for (const question of asked.keys()) {
        if (question === `stat ${absolute}` || question.startsWith(`list ${absolute} `)) asked.delete(question);
      }
    },
  };
}
