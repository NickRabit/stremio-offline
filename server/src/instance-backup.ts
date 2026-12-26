import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, copyFile, mkdir, readFile, readdir, realpath, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { AppError } from "./errors.js";
import { syncDirectory } from "./fs-retry.js";
import { log } from "./logger.js";
import type { AppDatabase } from "./storage/app-database.js";
import { backupDatabase } from "./storage/backup-database.js";

export const BACKUP_SCHEDULES = ["off", "daily", "weekly"] as const;
export type BackupSchedule = typeof BACKUP_SCHEDULES[number];
export const DEFAULT_BACKUP_SCHEDULE: BackupSchedule = "weekly";
export const BACKUPS_KEPT = 4;
/** Copies taken before a restore, on top of the ordinary ones. */
export const SAFETY_COPIES_KEPT = 2;

const DAY_MS = 24 * 60 * 60_000;
/** A pass comes every few hours; without the slack a daily backup would slip later every day. */
const SLACK_MS = 3 * 60 * 60_000;
const EVERY: Record<Exclude<BackupSchedule, "off">, number> = { daily: DAY_MS, weekly: 7 * DAY_MS };

const STOP_WAIT_MS = 3_000;
export const DATABASE_FILE = "application.sqlite";
export const MANIFEST_FILE = "backup.json";
export const STATE_FILE = "state.json";
const PARTIAL = ".partial-";
const PARTIAL_NAME = /^\.partial-[0-9a-f]{12}$/;
const UPLOAD = ".upload-";
const UPLOAD_NAME = /^\.upload-[0-9a-f]{12}$/;
const FORMAT = "stremio-offline-instance";
const NAME = /^\d{4}-\d{2}-\d{2}_\d{6}$/;
/** Folders of `DATA_PATH` that cannot be rebuilt; the others there are caches. These are read
 *  together with the state file, which names the secrets and the libraries in them. */
export const STATE_FOLDERS: readonly string[] = ["library-rename-intents", "media-server-secrets", "tracker-secrets"];
export const OTHER_FOLDERS: readonly string[] = ["avatars", "library"];
/** Every other file at the top is copied, so one added later is not forgotten here. */
export const skippedByBackup = (name: string) => name.startsWith(DATABASE_FILE) || name.startsWith("app.log") || name.startsWith(".")
  || name.endsWith(".tmp") || name.endsWith(".bak") || name.includes(".damaged-") || name === MANIFEST_FILE;

/** What a backup says about each of its files; its paths use forward slashes everywhere. */
export type BackupFiles = Record<string, { bytes: number; sha256: string }>;
export interface InstanceBackup {
  name: string;
  createdAt: string;
  bytes: number;
  version: string;
  /** Taken by a restore, of the data it was about to replace. */
  beforeRestore?: true;
  /** Came back as a file, from this server or another one. */
  uploaded?: true;
}
/** What only the checks before a restore need to know. */
export interface BackupManifest { schemaVersion?: number; files?: BackupFiles }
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
  /** A scheduled pass could not back the server up. Called for every failed pass. */
  onScheduledFailure?(): Promise<void>;
  /** A backup succeeded, or the scheduled pass found a recent one in place. */
  onHealthy?(): Promise<void>;
  /** The backup being restored: it is not pruned meanwhile, and the schedule waits. */
  restoring?(): string | undefined;
  now?: () => number;
  copyDatabase?: typeof backupDatabase;
  freeBytes?: (folder: string) => Promise<number>;
}

export async function freeBytesAt(folder: string): Promise<number> {
  const disk = await statfs(folder);
  return disk.bavail * disk.bsize;
}

const pad = (value: number) => String(value).padStart(2, "0");
const nameOf = (at: Date) => `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}_${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}`;
const reasonOf = (error: unknown) => error instanceof Error ? error.message : String(error);
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

/** On Windows the way to another drive is an absolute path, not one that starts with dots. */
const contains = (parent: string, child: string) => {
  const way = path.relative(parent, child);
  return way !== ".." && !way.startsWith(`..${path.sep}`) && !path.isAbsolute(way);
};

async function sizeOf(folder: string): Promise<number> {
  let bytes = 0;
  for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
    const file = path.join(folder, entry.name);
    if (entry.isDirectory()) bytes += await sizeOf(file);
    else if (entry.isFile()) bytes += await stat(file).then((info) => info.size, () => 0);
  }
  return bytes;
}

/** The files of a folder in memory: reading them takes a moment even when writing the copy to
 *  a slow disk does not, and the state file waits only for the reading. */
async function readFiles(folder: string, keep: (name: string) => boolean): Promise<Array<{ name: string; data: Buffer }>> {
  const entries = await readdir(folder, { withFileTypes: true }).catch((error: unknown) => {
    if (missing(error)) return [];
    throw error;
  });
  const files: Array<{ name: string; data: Buffer }> = [];
  for (const entry of entries) {
    if (!entry.isFile() || !keep(entry.name)) continue;
    const data = await readFile(path.join(folder, entry.name)).catch((error: unknown) => {
      if (missing(error) && entry.name !== STATE_FILE) return undefined;
      throw error;
    });
    if (data) files.push({ name: entry.name, data });
  }
  return files;
}

export async function sha256Of(file: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(createReadStream(file, { highWaterMark: 1 << 20 }), hash, { signal });
  return hash.digest("hex");
}

/** Every file of a backup, by its place with forward slashes. Links are nobody's backup. */
export async function filesIn(folder: string, prefix = ""): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(path.join(folder, prefix), { withFileTypes: true })) {
    const name = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) found.push(...await filesIn(folder, name));
    else if (entry.isFile()) found.push(name);
  }
  return found;
}

/** Copies a folder and notes each file under its place in the backup. */
async function copyTree(from: string, to: string, name: string, files: BackupFiles, signal: AbortSignal): Promise<void> {
  const entries = await readdir(from, { withFileTypes: true }).catch((error: unknown) => {
    if (missing(error)) return undefined;
    throw error;
  });
  if (!entries?.length) return;
  await mkdir(to, { recursive: true, mode: 0o700 });
  for (const entry of entries) {
    signal.throwIfAborted();
    const [source, target, place] = [path.join(from, entry.name), path.join(to, entry.name), `${name}/${entry.name}`];
    if (entry.isDirectory()) await copyTree(source, target, place, files, signal);
    else if (entry.isFile() && !entry.name.endsWith(".tmp")) {
      try {
        await copyFile(source, target);
      } catch (error) {
        if (missing(error)) continue;
        throw error;
      }
      await chmod(target, 0o600);
      files[place] = { bytes: (await stat(target)).size, sha256: await sha256Of(target, signal) };
    }
  }
}

/** Copies of everything the server cannot rebuild, taken while it runs. Each one is a folder
 *  that replaces the content of `DATA_PATH`; it appears under its name only once it is whole. */
export class InstanceBackups {
  private current: Promise<InstanceBackup> | undefined;
  /** The unfinished folder of an upload under way. */
  private adopting: string | undefined;
  private failedAt: string | undefined;
  /** `failedAt` only means that the folder could not be read, so reading it again clears it. */
  private unreadable = false;
  private readonly stopping = new AbortController();
  private readonly now: () => number;

  constructor(private readonly options: InstanceBackupsOptions) { this.now = options.now ?? Date.now; }

  async list(): Promise<InstanceBackup[]> {
    const names = await readdir(this.options.folder).catch((error: unknown) => {
      if (missing(error)) return [] as string[];
      throw error;
    });
    const found = await Promise.all(names.filter((name) => NAME.test(name)).map(async (name) => {
      try {
        const { format, createdAt, bytes, version, beforeRestore, uploaded } = JSON.parse(await readFile(path.join(this.options.folder, name, MANIFEST_FILE), "utf8")) as Record<string, unknown>;
        // Somebody else's dated folder is neither offered nor pruned.
        if (format !== FORMAT || typeof createdAt !== "string" || Number.isNaN(Date.parse(createdAt))) return [];
        return [{ name, createdAt, bytes: Number(bytes) || 0, version: String(version ?? ""), ...(beforeRestore === true ? { beforeRestore: true as const } : {}), ...(uploaded === true ? { uploaded: true as const } : {}) }];
      } catch {
        return [];
      }
    }));
    return found.flat().sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt));
  }

  /** One backup of the list with its folder and what it says about itself. */
  async find(name: string): Promise<{ backup: InstanceBackup; folder: string; manifest: BackupManifest } | undefined> {
    const backup = NAME.test(name) ? (await this.list()).find((candidate) => candidate.name === name) : undefined;
    if (!backup) return undefined;
    const folder = path.join(this.options.folder, name);
    return { backup, folder, manifest: JSON.parse(await readFile(path.join(folder, MANIFEST_FILE), "utf8")) as BackupManifest };
  }

  private async listNow(): Promise<InstanceBackup[]> {
    try {
      const backups = await this.list();
      if (this.unreadable) this.settle();
      return backups;
    } catch (error) {
      if (!this.failedAt) {
        this.failedAt = new Date(this.now()).toISOString();
        this.unreadable = true;
      }
      throw error;
    }
  }

  private settle(failedAt?: string): void {
    this.failedAt = failedAt;
    this.unreadable = false;
  }

  private async tell(hook: (() => Promise<void>) | undefined): Promise<void> {
    try {
      await hook?.();
    } catch (error) {
      log("WARN", "The state of the backups could not be announced", { reason: reasonOf(error) });
    }
  }

  /** Ends a backup in progress, so shutting down never waits for a slow disk. */
  async stop(): Promise<void> {
    this.stopping.abort(new Error("The server is shutting down."));
    // A write to a disk that stopped answering cannot be called back; the next start sweeps it.
    await Promise.race([
      this.current?.catch(() => undefined),
      new Promise((resolve) => { setTimeout(resolve, STOP_WAIT_MS).unref(); }),
    ]);
  }

  async status(): Promise<InstanceBackupStatus> {
    // The schedule has to stay changeable when the folder itself cannot be read.
    const backups = await this.listNow().catch((error: unknown) => {
      log("WARN", "The backup folder could not be read", { reason: reasonOf(error) });
      return [];
    });
    return {
      schedule: this.options.schedule(),
      kept: BACKUPS_KEPT,
      folder: this.options.folder,
      running: this.current !== undefined,
      backups,
      ...(this.failedAt ? { failedAt: this.failedAt } : {}),
    };
  }

  /** The scheduled pass: takes a backup only when the newest one is old enough. */
  async runIfDue(signal?: AbortSignal): Promise<void> {
    const schedule = this.options.schedule();
    if (schedule === "off" || this.options.restoring?.()) return;
    // A clock set back leaves backups from the future; they say nothing about the last one.
    try {
      const newest = (await this.listNow()).find((backup) => !backup.beforeRestore && !backup.uploaded && !this.fromFuture(backup));
      if (newest && this.now() - Date.parse(newest.createdAt) < EVERY[schedule] - SLACK_MS) {
        await this.tell(this.options.onHealthy);
        return;
      }
      await this.create(signal);
    } catch (error) {
      if (!signal?.aborted && !this.stopping.signal.aborted) await this.tell(this.options.onScheduledFailure);
      throw error;
    }
  }

  /** Takes a backup now. One already running is joined rather than doubled. */
  create(signal?: AbortSignal): Promise<InstanceBackup> {
    const either = AbortSignal.any([this.stopping.signal, ...(signal ? [signal] : [])]);
    this.current ??= this.take(either).then(async (backup) => {
      this.settle();
      await this.tell(this.options.onHealthy);
      return backup;
    }, (error: unknown) => {
      if (!either.aborted) {
        this.settle(new Date(this.now()).toISOString());
        log("WARN", "The server's data could not be backed up", { reason: reasonOf(error) });
      }
      throw error;
    }).finally(() => { this.current = undefined; });
    return this.current;
  }

  /** A copy of the data a restore is about to replace. */
  async createSafetyCopy(): Promise<InstanceBackup> {
    // One already running began before this was asked for, so it is not the last state.
    while (this.current) await this.current.catch(() => undefined);
    this.current = this.take(this.stopping.signal, true).finally(() => { this.current = undefined; });
    return this.current;
  }

  /** Puts a backup from outside among the others: `fill` unpacks it and says what it wrote, and it
   *  appears only when it is whole. It takes the place of the last one that came this way. */
  async adopt(fill: (folder: string) => Promise<BackupFiles>): Promise<InstanceBackup> {
    const refuseDuringRestore = () => {
      if (this.options.restoring?.()) throw new AppError("A backup is being restored.", "err.restoreRunning", 409);
    };
    refuseDuringRestore();
    if (this.adopting) throw new AppError("Another backup is being uploaded.", "err.backupUploading", 409);
    const { folder } = this.options;
    this.adopting = `${UPLOAD}${randomBytes(6).toString("hex")}`;
    const unfinished = path.join(folder, this.adopting);
    try {
      await mkdir(unfinished, { recursive: true, mode: 0o700 });
      await this.sweepUploads();
      const files = await fill(unfinished);
      const manifest = await this.readForeign(unfinished, files);
      refuseDuringRestore();
      const others = await this.list();
      if (others.some((backup) => backup.createdAt === manifest.createdAt && backup.version === manifest.version)) {
        throw new AppError("This backup is in the list already.", "err.backupPresent", 409);
      }
      await writeFile(path.join(unfinished, MANIFEST_FILE), JSON.stringify(manifest, null, 2), { mode: 0o600 });
      const name = await this.freeName(Date.parse(manifest.createdAt));
      await rename(unfinished, path.join(folder, name));
      await syncDirectory(folder);
      for (const other of others) {
        if (other.uploaded && other.name !== this.options.restoring?.()) await this.discard(other.name);
      }
      log("INFO", "A backup was uploaded", { name });
      return { name, createdAt: manifest.createdAt, bytes: manifest.bytes, version: manifest.version, uploaded: true };
    } catch (error) {
      await rm(unfinished, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    } finally {
      this.adopting = undefined;
    }
  }

  /** The manifest of a backup from outside, held against what was really unpacked. */
  private async readForeign(folder: string, files: BackupFiles) {
    const damaged = () => new AppError("The backup is damaged or incomplete.", "err.backupDamaged", 422);
    let manifest: Record<string, unknown> | null;
    try { manifest = JSON.parse(await readFile(path.join(folder, MANIFEST_FILE), "utf8")) as typeof manifest; } catch { throw damaged(); }
    if (manifest?.format !== FORMAT || typeof manifest.createdAt !== "string") throw damaged();
    const at = new Date(manifest.createdAt);
    if (Number.isNaN(at.getTime()) || !NAME.test(nameOf(at))) throw damaged();
    if (manifest.files !== undefined) {
      if (typeof manifest.files !== "object" || manifest.files === null) throw damaged();
      for (const [name, listed] of Object.entries(manifest.files as Record<string, Partial<BackupFiles[string]> | null>)) {
        const found = Object.hasOwn(files, name) ? files[name] : undefined;
        if (!found || found.bytes !== listed?.bytes || found.sha256 !== listed.sha256) throw damaged();
      }
    }
    const bytes = Object.entries(files).reduce((sum, [name, file]) => name === MANIFEST_FILE ? sum : sum + file.bytes, 0);
    const { beforeRestore: _before, ...rest } = manifest;
    return { ...rest, createdAt: manifest.createdAt, version: String(manifest.version ?? ""), bytes, uploaded: true };
  }

  /** The folder name says the second, and two copies can end in the same one. */
  private async freeName(at: number): Promise<string> {
    for (let second = 0; ; second += 1) {
      const name = nameOf(new Date(at + second * 1000));
      if (!await stat(path.join(this.options.folder, name)).then(() => true, () => false)) return name;
    }
  }

  private async take(signal: AbortSignal, beforeRestore = false): Promise<InstanceBackup> {
    const { dataDir, folder, database, version } = this.options;
    const startedAt = this.now();
    signal.throwIfAborted();
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const real = await realpath(folder);
    for (const name of [...STATE_FOLDERS, ...OTHER_FOLDERS]) {
      const source = await realpath(path.join(dataDir, name)).catch(() => undefined);
      if (source && contains(source, real)) throw new Error(`The backup folder must not be inside ${name}.`);
    }
    await this.sweepPartial();
    await this.requireSpace();
    const partial = path.join(folder, `${PARTIAL}${randomBytes(6).toString("hex")}`);
    await mkdir(partial, { mode: 0o700 });
    const giveUp = new AbortController();
    let copying: Promise<void> | undefined;
    try {
      await this.options.flush();
      const files: Array<{ name: string; data: Buffer }> = [];
      const target = path.join(partial, DATABASE_FILE);
      // The database's moment is fixed and the state file read while neither can change.
      await this.options.betweenStateWrites(async () => {
        if (database) {
          await new Promise<void>((resolve, reject) => {
            copying = (this.options.copyDatabase ?? backupDatabase)(database.info, target, { signal: AbortSignal.any([signal, giveUp.signal]), onSnapshot: resolve });
            copying.then(resolve, reject);
          });
        }
        files.push(...await readFiles(dataDir, (name) => !skippedByBackup(name)));
        for (const name of STATE_FOLDERS) {
          for (const file of await readFiles(path.join(dataDir, name), (entry) => !entry.endsWith(".tmp"))) files.push({ name: path.join(name, file.name), data: file.data });
        }
      });
      if (!files.some(({ name }) => name === STATE_FILE)) throw new Error(`${STATE_FILE} is missing.`);
      const written: BackupFiles = {};
      for (const { name, data } of files) {
        signal.throwIfAborted();
        await mkdir(path.dirname(path.join(partial, name)), { recursive: true, mode: 0o700 });
        await writeFile(path.join(partial, name), data, { mode: 0o600 });
        written[name.split(path.sep).join("/")] = { bytes: data.length, sha256: createHash("sha256").update(data).digest("hex") };
      }
      for (const name of OTHER_FOLDERS) await copyTree(path.join(dataDir, name), path.join(partial, name), name, written, signal);
      if (copying) {
        await copying;
        await chmod(target, 0o600);
        written[DATABASE_FILE] = { bytes: (await stat(target)).size, sha256: await sha256Of(target, signal) };
      }
      signal.throwIfAborted();
      const bytes = Object.values(written).reduce((sum, file) => sum + file.bytes, 0);
      const at = this.now();
      const backup: InstanceBackup = { name: await this.freeName(at), createdAt: new Date(at).toISOString(), bytes, version, ...(beforeRestore ? { beforeRestore: true } : {}) };
      await writeFile(path.join(partial, MANIFEST_FILE), JSON.stringify({
        format: FORMAT,
        createdAt: backup.createdAt,
        version,
        ...(database ? { schemaVersion: database.info.schemaVersion } : {}),
        bytes,
        ...(beforeRestore ? { beforeRestore: true } : {}),
        files: written,
      }, null, 2), { mode: 0o600 });
      signal.throwIfAborted();
      await rename(partial, path.join(folder, backup.name));
      await syncDirectory(folder);
      log("INFO", "The server's data was backed up", { name: backup.name, bytes, ms: this.now() - startedAt });
      await this.prune();
      return backup;
    } catch (error) {
      giveUp.abort();
      await copying?.catch(() => undefined);
      await rm(partial, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }

  /** What a copy of the current data takes. */
  async currentBytes(): Promise<number> {
    const { dataDir, database } = this.options;
    const sizes = [...STATE_FOLDERS, ...OTHER_FOLDERS].map((name) => sizeOf(path.join(dataDir, name)));
    let needed = (await Promise.all(sizes)).reduce((sum, size) => sum + size, 0);
    for (const entry of await readdir(dataDir, { withFileTypes: true })) {
      if (entry.isFile() && !skippedByBackup(entry.name)) needed += await stat(path.join(dataDir, entry.name)).then((file) => file.size, () => 0);
    }
    if (database) needed += (await stat(database.info.file)).size + await stat(`${database.info.file}-wal`).then((file) => file.size, () => 0);
    return needed;
  }

  private async requireSpace(): Promise<void> {
    const { folder } = this.options;
    const needed = await this.currentBytes();
    const free = await (this.options.freeBytes ?? freeBytesAt)(folder);
    // The live database must never be the one that runs out of room because of its backup.
    if (free < needed * 2) throw new AppError("There is not enough free space for a backup.", "err.backupSpace", 507);
  }

  private async sweepPartial(): Promise<void> {
    for (const name of await readdir(this.options.folder)) {
      if (PARTIAL_NAME.test(name)) await rm(path.join(this.options.folder, name), { recursive: true, force: true });
    }
    await this.sweepUploads();
  }

  private async sweepUploads(): Promise<void> {
    for (const name of await readdir(this.options.folder)) {
      if (UPLOAD_NAME.test(name) && name !== this.adopting) await this.discard(name);
    }
  }

  private async discard(name: string): Promise<void> {
    await rm(path.join(this.options.folder, name), { recursive: true, force: true }).catch((error: unknown) => {
      log("WARN", "An old backup could not be removed", { name, reason: reasonOf(error) });
    });
  }

  private fromFuture(backup: InstanceBackup): boolean { return Date.parse(backup.createdAt) > this.now(); }

  private async prune(): Promise<void> {
    const all = await this.list();
    const surplus = (backups: InstanceBackup[], kept: number) =>
      [...backups.filter((backup) => !this.fromFuture(backup)), ...backups.filter((backup) => this.fromFuture(backup))].slice(kept);
    for (const { name } of [
      ...surplus(all.filter((backup) => !backup.beforeRestore && !backup.uploaded), BACKUPS_KEPT),
      ...surplus(all.filter((backup) => backup.beforeRestore), SAFETY_COPIES_KEPT),
    ]) {
      if (name === this.options.restoring?.()) continue;
      await this.discard(name);
    }
  }
}
