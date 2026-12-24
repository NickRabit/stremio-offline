import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readFile, realpath, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { isInside } from "./libraries.js";
import type { TitleKind } from "./library-match.js";
import type { NfoLocation } from "./library-nfo.js";

/** What one of our own NFO files says: a title a person confirmed, by one id. */
export interface OwnNfo { kind: TitleKind; provider: "imdb" | "tmdb"; id: string }

/** Ours are a few lines. Anything longer is somebody else's and is not even opened. */
const MAX_OWN_BYTES = 1024;
const ROOTS = { movie: "movie", series: "tvshow" } as const;
const FORMAT = /^<\?xml version="1\.0" encoding="UTF-8"\?>\n<!-- Stremio Offline 1; check [0-9a-f]{12}\. [^\n]*-->\n<(movie|tvshow)>\n {2}<uniqueid type="(imdb|tmdb)" default="true">(tt\d{7,10}|[1-9]\d{0,9})<\/uniqueid>\n<\/\1>\n$/;

const text = ({ kind, provider, id }: OwnNfo, check: string) => [
  '<?xml version="1.0" encoding="UTF-8"?>',
  `<!-- Stremio Offline 1; check ${check}. An edited file is left alone. -->`,
  `<${ROOTS[kind]}>`,
  `  <uniqueid type="${provider}" default="true">${id}</uniqueid>`,
  `</${ROOTS[kind]}>`,
  "",
].join("\n");

export const renderOwnNfo = (own: OwnNfo): string =>
  text(own, createHash("sha256").update(text(own, "")).digest("hex").slice(0, 12));

/** What a file says when it is ours, byte for byte. One changed character makes it somebody
 *  else's, so a correction made by hand is never written over. */
export function parseOwnNfo(data: Buffer): OwnNfo | undefined {
  const [, root, provider, id] = FORMAT.exec(data.toString("latin1")) ?? [];
  if (!root || !provider || !id) return undefined;
  const own: OwnNfo = { kind: root === "movie" ? "movie" : "series", provider: provider as OwnNfo["provider"], id };
  return data.equals(Buffer.from(renderOwnNfo(own))) ? own : undefined;
}

/** The id a match is stored under, or nothing for a provider the file cannot name. */
export function ownIdOf(kind: TitleKind, id: string): OwnNfo | undefined {
  if (/^tt\d{7,10}$/.test(id)) return { kind, provider: "imdb", id };
  const tmdb = /^tmdb:([1-9]\d{0,9})$/.exec(id)?.[1];
  return tmdb ? { kind, provider: "tmdb", id: tmdb } : undefined;
}

/** Where the file really is, or nothing when its folder leads out of the library or into one
 *  nested in it. The file itself is not followed: a link in its place is never ours. */
async function placeOf(location: NfoLocation): Promise<string | undefined> {
  const folder = await realpath(path.dirname(location.absolute));
  if (!isInside(folder, await realpath(location.root))) return undefined;
  for (const other of location.excluded) {
    if (isInside(folder, await realpath(other).catch(() => path.resolve(other)))) return undefined;
  }
  return path.join(folder, path.basename(location.absolute));
}

type Identity = { dev: bigint; ino: bigint };
const same = (left: Identity, right: Identity) => left.dev === right.dev && left.ino === right.ino;

async function readPlaced(file: string): Promise<{ own: OwnNfo; at: Identity } | undefined> {
  const info = await lstat(file, { bigint: true });
  if (!info.isFile() || info.size > MAX_OWN_BYTES) return undefined;
  const handle = await open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
  try {
    if (!same(await handle.stat({ bigint: true }), info)) return undefined;
    const own = parseOwnNfo(await handle.readFile());
    // An editor may have put another file under the name, or saved into this one, while it was read.
    const now = await lstat(file, { bigint: true });
    if (!same(now, info) || now.mtimeNs !== info.mtimeNs || now.size !== info.size) return undefined;
    return own && { own, at: { dev: info.dev, ino: info.ino } };
  } finally { await handle.close().catch(() => undefined); }
}

/** What our file at this place says; nothing when it is missing, linked or not ours. */
export async function readOwnNfo(location: NfoLocation): Promise<OwnNfo | undefined> {
  const file = await placeOf(location);
  if (!file) return undefined;
  return (await readPlaced(file).catch(unlessMissing))?.own;
}

const unlessMissing = (error: unknown): undefined => {
  if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
  throw error;
};

/** Writes a file nobody has yet. What a failed write leaves is taken back, unless the name leads
 *  to another file by then or somebody wrote into this one. */
async function create(file: string, content: string): Promise<Identity> {
  const handle = await open(file, "wx");
  let made: Identity | undefined;
  try {
    made = await handle.stat({ bigint: true });
    await handle.writeFile(content);
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => undefined);
    const left = await readFile(file, "utf8").catch(() => undefined);
    if (made && left !== undefined && content.startsWith(left)) await discard(file, made);
    throw error;
  }
  await handle.close();
  return made;
}

const isStill = async (file: string, made: Identity) => {
  const now = await lstat(file, { bigint: true }).catch(() => undefined);
  return now !== undefined && same(made, now);
};

const discard = async (file: string, made: Identity) => {
  if (await isStill(file, made)) await unlink(file).catch(() => undefined);
};

/** Makes our file say this. A missing one is created and never replaces anything; one of ours
 *  is swapped for a whole new file. False when it already says it or is not ours. */
export async function writeOwnNfo(location: NfoLocation, wanted: OwnNfo): Promise<boolean> {
  const file = await placeOf(location);
  if (!file) return false;
  const content = renderOwnNfo(wanted);
  const there = await lstat(file).catch(unlessMissing);
  if (!there) {
    await create(file, content);
    return true;
  }
  const standing = await readPlaced(file);
  if (!standing || renderOwnNfo(standing.own) === content) return false;
  const staged = `${file}.${randomBytes(8).toString("hex")}.part`;
  const made = await create(staged, content);
  try {
    // Looked at again at the last moment: somebody may have edited it while the new one was written.
    const now = await readPlaced(file).catch(unlessMissing);
    if (!now || !same(now.at, standing.at) || !await isStill(staged, made)) {
      await discard(staged, made);
      return false;
    }
    // Once, without the usual retries on Windows: whoever holds the file may be saving a change.
    await rename(staged, file);
    return true;
  } catch (error) {
    await discard(staged, made);
    throw error;
  }
}

/** Removes the file when it is ours. */
export async function removeOwnNfo(location: NfoLocation): Promise<boolean> {
  const file = await placeOf(location).catch(unlessMissing);
  if (!file || !await readPlaced(file).catch(unlessMissing)) return false;
  await unlink(file).catch(unlessMissing);
  return true;
}
