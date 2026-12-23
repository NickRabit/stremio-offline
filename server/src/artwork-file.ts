import type { Stats } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { isInside, type LibraryRecord } from "./libraries.js";

export interface ResolvedArtworkFile {
  path: string;
  info: Stats;
}

/** Roots resolved for the check, kept a minute: a grid asks for dozens of pictures at once. */
const realRoots = new Map<string, { real: string; at: number }>();
const realRoot = async (root: string): Promise<string | undefined> => {
  const held = realRoots.get(root);
  if (held && Date.now() - held.at < 60_000) return held.real;
  const real = await realpath(root).catch(() => undefined);
  if (real === undefined) realRoots.delete(root);
  else realRoots.set(root, { real, at: Date.now() });
  return real;
};

/** The file behind a located picture, when it really lies in a library or in the server's own
 *  artwork: a link placed among the videos must not hand out any other file of the server. */
export async function resolveArtworkFile(
  file: string,
  libraries: readonly Pick<LibraryRecord, "root">[],
  artworkRoot: string,
): Promise<ResolvedArtworkFile | undefined> {
  const [real, realRoots] = await Promise.all([
    realpath(file).catch(() => undefined),
    Promise.all([...libraries.map((library) => library.root), artworkRoot].map(realRoot)),
  ]);
  if (!real || !realRoots.some((root) => root !== undefined && isInside(real, root))) return undefined;
  const info = await stat(real).catch(() => undefined);
  return info?.isFile() ? { path: real, info } : undefined;
}
