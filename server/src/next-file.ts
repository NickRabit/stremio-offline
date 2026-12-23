import path from "node:path";
import { readdir } from "node:fs/promises";
import { parseLibraryPath, posixDir } from "./libraries.js";
import { isVideo } from "./library.js";

const byName = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true, sensitivity: "base" }) || a.localeCompare(b, "en");

async function videoFiles(folder: string): Promise<string[]> {
  return (await readdir(folder, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && !entry.name.startsWith(".") && isVideo(entry.name))
    .map((entry) => entry.name)
    .sort(byName);
}

export async function nextVideoFile(file: string, direction: -1 | 1 = 1): Promise<string | undefined> {
  const files = await videoFiles(path.dirname(file));
  const index = files.indexOf(path.basename(file));
  return index >= 0 && index + direction >= 0 && index + direction < files.length ? files[index + direction] : undefined;
}

const SEASON_WORDS = "season|series|s[eé]rie|staffel|saison|temporada|stagione|sez[oó]na|sezon|seizoen|kausi";
const SEASON_FOLDER = new RegExp(
  `^(?:(?:${SEASON_WORDS})[\\s._-]*0*(\\d{1,3})|s0*(\\d{1,3})|0*(\\d{1,3})\\.?[\\s._-]*(?:${SEASON_WORDS}))(?:[\\s._-]*[([].*)?$`,
  "iu",
);

/** "Season 02", "S2", "Série 2", "2. série", "02 serie" -> 2; anything else -> undefined. */
export function seasonOfFolder(name: string): number | undefined {
  const match = SEASON_FOLDER.exec(name.trim());
  const value = match?.[1] ?? match?.[2] ?? match?.[3];
  return value === undefined ? undefined : Number(value);
}

/**
 * The first (or, going back, the last) video of the nearest season folder beside the one [file]
 * sits in, for a show kept one folder per season. Specials (season 0) are never stepped into or
 * out of. [accept] may turn a candidate down -- a folder the viewer may not see -- and the search
 * moves on to the season after it.
 */
export async function adjacentSeasonVideo(
  file: string,
  direction: -1 | 1 = 1,
  accept: (folder: string, name: string) => Promise<boolean> = async () => true,
): Promise<{ folder: string; name: string } | undefined> {
  const folder = path.dirname(file);
  const current = seasonOfFolder(path.basename(folder));
  if (!current) return undefined;
  const parent = path.dirname(folder);
  const seasons = (await readdir(parent, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .flatMap((entry) => {
      const season = seasonOfFolder(entry.name);
      return season && (direction > 0 ? season > current : season < current) ? [{ name: entry.name, season }] : [];
    })
    .sort((a, b) => direction * (a.season - b.season) || byName(a.name, b.name));
  for (const season of seasons) {
    const files = await videoFiles(path.join(parent, season.name)).catch(() => []);
    const name = direction > 0 ? files[0] : files.at(-1);
    if (name && await accept(season.name, name)) return { folder: season.name, name };
  }
  return undefined;
}

/** The file before or after a library file, as a library path. [target] resolves one for the
 *  viewer and refuses what that viewer may not see. */
export async function adjacentFile(
  relative: string,
  target: (value: string) => Promise<string>,
  direction: -1 | 1 = 1,
): Promise<{ path: string; title: string } | undefined> {
  const shown = (name: string) => name.replace(/\.[^.]+$/, "");
  const file = await target(relative);
  const next = await nextVideoFile(file, direction);
  if (next) return { path: path.posix.join(posixDir(relative), next), title: shown(next) };
  // A show kept one folder per season goes on in the next season's folder. The season folder
  // must lie inside the library: a library rooted at "Season 1" has no siblings of its own.
  const show = posixDir(posixDir(relative));
  if (!posixDir(parseLibraryPath(relative)?.relative ?? "")) return undefined;
  const found = await adjacentSeasonVideo(file, direction, async (folder, name) =>
    Boolean(await target(path.posix.join(show, folder, name)).catch(() => undefined)));
  return found && { path: path.posix.join(show, found.folder, found.name), title: shown(found.name) };
}
