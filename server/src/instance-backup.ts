import { randomBytes } from "node:crypto";
import { chmod, copyFile, mkdir, readFile, readdir, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import path from "node:path";
import { AppError } from "./errors.js";
import { syncDirectory } from "./fs-retry.js";
import { log } from "./logger.js";
import type { AppDatabase } from "./storage/app-database.js";
import { backupDatabase } from "./storage/backup-database.js";

export const BACKUP_SCHEDULES = ["off", "daily", "weekly"] as const;
export type BackupSchedule = typeof BACKUP_SCHEDULES[number];
export const DEFAULT_BACKUP_SCHEDULE: BackupSchedule = "weekly";
export const BACKUPS_KEPT = 4;

const DAY_MS = 24 * 60 * 60_000;
/** A pass comes every few hours; without the slack a daily backup would slip later every day. */
const SLACK_MS = 3 * 60 * 60_000;
const EVERY: Record<Exclude<BackupSchedule, "off">, number> = { daily: DAY_MS, weekly: 7 * DAY_MS };

const DATABASE = "application.sqlite";
const MANIFEST = "backup.json";
const PARTIAL = ".partial-";
const NAME = /^\d{4}-\d{2}-\d{2}_\d{6}$/;
/** Folders of `DATA_PATH` that cannot be rebuilt. Everything else there is a cache. */
const FOLDERS = ["avatars", "library", "library-rename-intents", "media-server-secrets", "tracker-secrets"];
/** Every other file at the top is copied, so one added later is not forgotten here. */
const skipped = (name: string) => name.startsWith(DATABASE) || name.startsWith("app.log") || name.startsWith(".")
  || name.endsWith(".tmp") || name.endsWith(".bak") || name.includes(".damaged-") || name === MANIFEST;

export interface InstanceBackup { name: string; createdAt: string; bytes: number; version: string }
export interface InstanceBackupStatus {
  schedule: BackupSchedule;
  kept: number;
  folder: string;
  running: boolean;
  backups: InstanceBackup[];
  /** When the last attempt since the start failed; a later success clears it. */
  failedAt?: string;
}

export interface InstanceBackupsOptions {
  dataDir: string;
  folder: string;
  version: string;
  database: AppDatabase | undefined;
  schedule(): BackupSchedule;
  /** Writes what is still waiting in memory. */
  flush(): Promise<unknown>;
  /** Runs between two writes of the state file, so the secrets it names are the ones copied. */
  betweenStateWrites(work: () => Promise<void>): Promise<void>;
  now?: () => number;
  copyDatabase?: typeof backupDatabase;
  freeBytes?: (folder: string) => Promise<number>;
}

const pad = (value: number) => String(value).padStart(2, "0");
const nameOf = (at: Date) => `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}_${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}`;
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

async function copyTree(from: string, to: string): Promise<number> {
  const entries = await readdir(from, { withFileTypes: true }).catch((error: unknown) => {
    if (missing(error)) return undefined;
    throw error;
  });
  if (!entries?.length) return 0;
  await mkdir(to, { recursive: true, mode: 0o700 });
  let bytes = 0;
  for (const entry of entries) {
    if (entry.isDirectory()) bytes += await copyTree(path.join(from, entry.name), path.join(to, entry.name));
    else if (entry.isFile() && !entry.name.endsWith(".tmp")) bytes += await copyOne(path.join(from, entry.name), path.join(to, entry.name));
  }
  return bytes;
}

async function copyOne(from: string, to: string): Promise<number> {
  try {
    await copyFile(from, to);
  } catch (error) {
    if (missing(error)) return 0;
    throw error;
  }
  await chmod(to, 0o600);
  return (await stat(to)).size;
}

/** Copies of everything the server cannot rebuild, taken while it runs. Each one is a folder
 *  that replaces the content of `DATA_PATH`; it appears under its name only once it is whole. */
export class InstanceBackups {
  private current: Promise<InstanceBackup> | undefined;
  private failedAt: string | undefined;
  private readonly now: () => number;

  constructor(private readonly options: InstanceBackupsOptions) { this.now = options.now ?? Date.now; }

  async list(): Promise<InstanceBackup[]> {
    const names = await readdir(this.options.folder).catch((error: unknown) => {
      if (missing(error)) return [] as string[];
      throw error;
    });
    const found = await Promise.all(names.filter((name) => NAME.test(name)).map(async (name) => {
      try {
        const { createdAt, bytes, version } = JSON.parse(await readFile(path.join(this.options.folder, name, MANIFEST), "utf8")) as Record<string, unknown>;
        if (typeof createdAt !== "string" || Number.isNaN(Date.parse(createdAt))) return [];
        return [{ name, createdAt, bytes: Number(bytes) || 0, version: String(version ?? "") }];
      } catch {
        return [];
      }
    }));
    return found.flat().sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt));
  }

  async status(): Promise<InstanceBackupStatus> {
    return {
      schedule: this.options.schedule(),
      kept: BACKUPS_KEPT,
      folder: this.options.folder,
      running: this.current !== undefined,
      backups: await this.list(),
      ...(this.failedAt ? { failedAt: this.failedAt } : {}),
    };
  }

  /** The scheduled pass: takes a backup only when the newest one is old enough. */
  async runIfDue(signal?: AbortSignal): Promise<void> {
    const schedule = this.options.schedule();
    if (schedule === "off") return;
    const [newest] = await this.list();
    const age = newest ? this.now() - Date.parse(newest.createdAt) : Infinity;
    // A clock set back makes the newest backup look like one from the future.
    if (age >= 0 && age < EVERY[schedule] - SLACK_MS) return;
    await this.create(signal);
  }

  /** Takes a backup now. One already running is joined rather than doubled. */
  create(signal?: AbortSignal): Promise<InstanceBackup> {
    this.current ??= this.take(signal).then((backup) => {
      this.failedAt = undefined;
      return backup;
    }, (error: unknown) => {
      if (!signal?.aborted) this.failedAt = new Date(this.now()).toISOString();
      throw error;
    }).finally(() => { this.current = undefined; });
    return this.current;
  }

  private async take(signal?: AbortSignal): Promise<InstanceBackup> {
    const { dataDir, folder, database, version } = this.options;
    const startedAt = this.now();
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await this.sweepPartial();
    await this.requireSpace();
    const partial = path.join(folder, `${PARTIAL}${randomBytes(6).toString("hex")}`);
    await mkdir(partial, { mode: 0o700 });
    try {
      await this.options.flush();
      let bytes = 0;
      await this.options.betweenStateWrites(async () => {
        for (const entry of await readdir(dataDir, { withFileTypes: true })) {
          if (entry.isFile() && !skipped(entry.name)) bytes += await copyOne(path.join(dataDir, entry.name), path.join(partial, entry.name));
        }
        for (const name of FOLDERS) bytes += await copyTree(path.join(dataDir, name), path.join(partial, name));
      });
      signal?.throwIfAborted();
      if (database) {
        const target = path.join(partial, DATABASE);
        await (this.options.copyDatabase ?? backupDatabase)(database.info, target, signal);
        await chmod(target, 0o600);
        bytes += (await stat(target)).size;
      }
      signal?.throwIfAborted();
      const at = new Date(this.now());
      const backup: InstanceBackup = { name: nameOf(at), createdAt: at.toISOString(), bytes, version };
      await writeFile(path.join(partial, MANIFEST), JSON.stringify({
        format: "stremio-offline-instance",
        createdAt: backup.createdAt,
        version,
        ...(database ? { schemaVersion: database.info.schemaVersion } : {}),
        bytes,
      }, null, 2), { mode: 0o600 });
      await rename(partial, path.join(folder, backup.name));
      await syncDirectory(folder);
      log("INFO", "The server's data was backed up", { name: backup.name, bytes, ms: this.now() - startedAt });
      await this.prune();
      return backup;
    } catch (error) {
      await rm(partial, { recursive: true, force: true }).catch(() => undefined);
      if (!signal?.aborted) log("WARN", "The server's data could not be backed up", { reason: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }

  private async requireSpace(): Promise<void> {
    const { folder, database } = this.options;
    if (!database) return;
    const wal = await stat(`${database.info.file}-wal`).then((file) => file.size, () => 0);
    const needed = (await stat(database.info.file)).size + wal;
    const free = await (this.options.freeBytes ?? (async (at) => {
      const disk = await statfs(at);
      return disk.bavail * disk.bsize;
    }))(folder);
    // The live database must never be the one that runs out of room because of its backup.
    if (free < needed * 2) throw new AppError("There is not enough free space for a backup.", "err.backupSpace", 507);
  }

  private async sweepPartial(): Promise<void> {
    for (const name of await readdir(this.options.folder)) {
      if (name.startsWith(PARTIAL)) await rm(path.join(this.options.folder, name), { recursive: true, force: true });
    }
  }

  private async prune(): Promise<void> {
    for (const { name } of (await this.list()).slice(BACKUPS_KEPT)) {
      await rm(path.join(this.options.folder, name), { recursive: true, force: true }).catch((error: unknown) => {
        log("WARN", "An old backup could not be removed", { name, reason: error instanceof Error ? error.message : String(error) });
      });
    }
  }
}
