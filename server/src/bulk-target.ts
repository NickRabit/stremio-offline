import { readdir } from "node:fs/promises";
import path from "node:path";
import { isPathWithin, isVideo, resolveInside } from "./library.js";
import { toPosix } from "./libraries.js";
import { episodeNumberOf } from "./library-match.js";
import { safeName, targetPath } from "./naming.js";
import type { DownloadTargetSettings } from "./types.js";

export interface BulkScope {
  scope: "season" | "series";
  season?: number;
  specials?: boolean;
}

export interface BulkEpisodeIdentity {
  season?: number;
  episode?: number;
}

export const episodeKey = (season: number, episode: number): string => `${season}:${episode}`;

export const episodesInBulkScope = <T extends BulkEpisodeIdentity>(
  episodes: readonly T[],
  scope: BulkScope,
): T[] => {
  if (scope.scope === "season") {
    return episodes.filter((entry) => entry.season === scope.season);
  }
  return episodes.filter((entry) => entry.season !== undefined
    && (entry.season >= 1 || (scope.specials === true && entry.season === 0)));
};

export const bulkEpisodeIsReleased = (value: unknown, now = Date.now()): boolean => {
  if (typeof value !== "string" || !value.trim()) return true;
  const releasedAt = Date.parse(value);
  return !Number.isFinite(releasedAt) || releasedAt <= now;
};

const missingDirectory = (error: unknown): boolean => {
  const code = (error as { code?: unknown } | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
};

const listVideoFiles = async (
  root: string,
  relative: string,
  depth: number,
  found: string[],
): Promise<void> => {
  if (depth < 1) return;
  const absolute = resolveInside(root, relative);
  if (!absolute || !isPathWithin(absolute, path.resolve(root))) {
    throw new Error("The bulk target resolved outside its library root.");
  }
  let entries;
  try {
    entries = await readdir(absolute, { withFileTypes: true });
  } catch (error) {
    if (missingDirectory(error)) return;
    throw error;
  }
  for (const entry of entries) {
    const child = path.join(relative, entry.name);
    if (entry.isFile() && isVideo(entry.name)) {
      found.push(toPosix(path.relative(path.resolve(root), resolveInside(root, child)!)));
    } else if (entry.isDirectory() && depth > 1) {
      await listVideoFiles(root, child, depth - 1, found);
    }
  }
};

/** The number has to follow the name, or "Star" would claim the episodes of "Star Trek". */
const namesEpisodeOf = (file: string, series: string): boolean =>
  file.startsWith(series) && /^[\s._-]*(?:\(?(?:19|20)\d{2}\)?[\s._-]+)?[se]?\d/i.test(file.slice(series.length));

/** Every episode of a file that holds several: "S01E01E02", "S01E01-E03", "S01E01-02". Only a
 *  hyphen makes a range. The web reads the same names in `heldEpisodes`. */
const joinedEpisodes = (file: string): Array<{ season: number; episode: number }> => {
  const found = /(?:^|[^a-z0-9])s(\d{1,2})[ ._-]*e(\d{1,3})((?:[ ._]*-[ ._]*(?:s\1[ ._]*)?e\d{1,3}|-\d{2}(?=[ ._)\]]|$)|[ ._]*e\d{1,3})+)(?!\d)/i.exec(path.posix.basename(file).replace(/\.[^.]+$/, ""));
  if (!found) return [];
  const season = Number(found[1]);
  const numbers = [Number(found[2])];
  for (const [part, digits] of found[3]!.matchAll(/[ ._]*-?[ ._]*(?:s\d{1,2}[ ._]*)?e?(\d{1,3})/gi)) {
    const [last, next] = [numbers.at(-1)!, Number(digits)];
    if (part.includes("-") && next > last) for (let between = last + 1; between < next; between += 1) numbers.push(between);
    numbers.push(next);
  }
  return numbers.map((episode) => ({ season, episode }));
};

export async function episodesInTarget(input: {
  root: string;
  settings: DownloadTargetSettings;
  seriesTitle: string;
}): Promise<Set<string>> {
  const { directory } = targetPath(
    { kind: "episode", title: input.seriesTitle, season: 1, episode: 1 },
    input.seriesTitle,
    ".mkv",
    input.settings,
  );
  const files: string[] = [];
  if (input.settings.layout === "flat") {
    await listVideoFiles(input.root, directory, 1, files);
  } else {
    const parent = path.dirname(directory);
    await listVideoFiles(input.root, parent === "." ? "" : parent, 2, files);
  }
  const prefix = input.settings.layout === "flat" ? safeName(input.seriesTitle) : undefined;
  const numbers = new Set<string>();
  for (const file of files) {
    if (prefix !== undefined && !namesEpisodeOf(path.posix.basename(file), prefix)) continue;
    const numbered = episodeNumberOf(file, undefined);
    for (const held of [...(numbered ? [numbered] : []), ...joinedEpisodes(file)]) numbers.add(episodeKey(held.season, held.episode));
  }
  return numbers;
}
