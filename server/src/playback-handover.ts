import { readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ResourceSnapshot } from "./media-resources.js";

const FILE = "playback-handover.json";
const VERSION = 1;
/** A deploy is back within seconds; a snapshot older than this is a server that was down, and
 *  what it names has been chosen again or given up. */
export const HANDOVER_MAX_AGE_MS = 5 * 60_000;

interface HandoverFile { version: number; savedAt: number; rows: ResourceSnapshot[] }

/**
 * Writes what the players running at shutdown had listed, so a restart does not take their
 * source ids away. Nothing is written when nobody plays: a deploy then touches no disk. The file
 * holds addon addresses, like the addon settings beside it, so it is private to the owner and
 * deleted on the next start.
 */
export async function saveHandover(dataDir: string, rows: readonly ResourceSnapshot[], now: number): Promise<boolean> {
  if (!rows.length) return false;
  const file = path.join(dataDir, FILE);
  const temp = `${file}.tmp`;
  const body: HandoverFile = { version: VERSION, savedAt: now, rows: [...rows] };
  try {
    await writeFile(temp, JSON.stringify(body), { mode: 0o600 });
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
  return true;
}

/** Reads and deletes the snapshot. A missing, unreadable, foreign or stale one answers nothing. */
export async function takeHandover(dataDir: string, now: number): Promise<ResourceSnapshot[]> {
  const file = path.join(dataDir, FILE);
  // A write cut short by the end of the process leaves its temp copy, with the same addresses.
  // Both copies go whatever happens to the read: a file that cannot be read must not stay behind.
  await rm(`${file}.tmp`, { force: true }).catch(() => undefined);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch {
    await rm(file, { force: true }).catch(() => undefined);
    return [];
  }
  await rm(file, { force: true });
  try {
    const parsed = JSON.parse(text) as Partial<HandoverFile>;
    if (parsed.version !== VERSION || typeof parsed.savedAt !== "number" || !Array.isArray(parsed.rows)) return [];
    if (parsed.savedAt > now || now - parsed.savedAt > HANDOVER_MAX_AGE_MS) return [];
    return parsed.rows.filter((row) => row && typeof row.id === "string" && typeof row.key === "string"
      && typeof row.bytes === "number" && typeof row.expiresAt === "number"
      && (row.scope === "source" || row.scope === "subtitle")
      && row.owner && typeof row.owner.userId === "string" && typeof row.owner.sid === "string"
      && typeof row.owner.expiresAt === "number" && row.stream && typeof row.stream === "object");
  } catch {
    return [];
  }
}
