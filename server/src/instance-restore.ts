import { constants } from "node:fs";
import { chmod, copyFile, lstat, mkdir, readFile, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { AppError, messageKeyOf } from "./errors.js";
import { syncDirectory } from "./fs-retry.js";
import { DATABASE_FILE, freeBytesAt, sha256Of, STATE_FILE, type BackupManifest, type InstanceBackup, type InstanceBackups } from "./instance-backup.js";
import { log } from "./logger.js";
import { MEDIA_SERVER_KEY_NAME, MEDIA_SERVER_SECRETS_DIRECTORY, TRACKER_SECRETS_DIRECTORY } from "./prepare-media-key.js";
import { returningAccounts, sharesAccounts } from "./restore-accounts.js";
import { planRestore, readRestoreResult, replaceable, restored, restorePaths, syncFile, type RestoreResult } from "./restore-swap.js";
import { checkDatabase } from "./storage/check-database.js";
import type { State } from "./store.js";

export type RestoreStep = "checking" | "saving" | "preparing" | "restarting";

/** What the person is told before they confirm. */
export interface RestorePreview extends InstanceBackup {
  /** A backup of another installation brings its own accounts. */
  sameServer: boolean;
  /** Accounts deleted since, which come back switched off. */
  returning: string[];
  /** Accounts made since, which stay without their history. */
  newer: string[];
  /** Who can manage the server afterwards; only for a backup of another server. */
  administrators: string[];
  /** The key in place does not open the sign-ins to media servers and Trakt. */
  signInsLost: boolean;
}

export interface RestoreStatus {
  restore?: { name: string; step: RestoreStep };
  restoreFailed?: { name: string; error: string; messageKey?: string; vars?: AppError["vars"] };
  lastRestore?: RestoreResult;
}

export interface InstanceRestoresOptions {
  dataDir: string;
  backups: InstanceBackups;
  version: string;
  databaseSchema: number;
  stateSchema: number;
  /** Where the running server reads the key from; may be outside the data folder. */
  keyFile: string;
  users(): NonNullable<State["users"]>;
  /** A change in a library is under way or waits for the next start. */
  libraryBusy(): boolean;
  /** Places notifications may go to today. */
  destinations(): Promise<string[]>;
  /** Shuts the server down so that the next start finds the plan. */
  restart(): void;
  freeBytes?: (folder: string) => Promise<number>;
}

/** How long a finished check waits for somebody to ask. */
const UNASKED_MS = 30_000;

interface Checked { backup: InstanceBackup; folder: string; manifest: BackupManifest; files: string[]; preview: RestorePreview }

const damaged = (detail: string) => {
  log("WARN", "A backup cannot be restored", { reason: detail });
  return new AppError("The backup is damaged or incomplete.", "err.backupDamaged", 422);
};
const newer = () => new AppError("This backup was made by a newer version of the application. Update the application first.", "err.backupNewer", 409);
const noRoom = () => new AppError("There is not enough free space to restore the backup safely.", "err.restoreSpace", 507);
const libraryBusy = () => new AppError("A change in the library has not finished yet.", "err.restoreLibraryBusy", 409);

/** Whether `version` is newer than `than`; what does not look like a version is not. */
export function isNewerVersion(version: string, than: string): boolean {
  const parts = (value: string) => /^(\d+)\.(\d+)\.(\d+)/.exec(value)?.slice(1).map(Number);
  const [left, right] = [parts(version), parts(than)];
  if (!left || !right) return false;
  const at = left.findIndex((part, index) => part !== right[index]);
  return at !== -1 && left[at]! > right[at]!;
}

/** Every file of a backup, by its place with forward slashes. Links are nobody's backup. */
async function filesIn(folder: string, prefix = ""): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(path.join(folder, prefix), { withFileTypes: true })) {
    const name = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) found.push(...await filesIn(folder, name));
    else if (entry.isFile()) found.push(name);
  }
  return found;
}

const sameBytes = async (left: string, right: string) => {
  const [one, other] = await Promise.all([left, right].map((file) => readFile(file).catch(() => undefined)));
  return Boolean(one && other && one.equals(other));
};

/** Puts one of the server's own backups in place of its data: everything up to the restart. What
 *  the next start does with it is in restore-swap.ts. */
export class InstanceRestores {
  private running: { name: string; step: RestoreStep } | undefined;
  private failed: RestoreStatus["restoreFailed"];
  private readonly checks = new Map<string, Promise<RestorePreview>>();
  private lastResult: Promise<RestoreResult | undefined> | undefined;

  constructor(private readonly options: InstanceRestoresOptions) {}

  get active(): boolean { return this.running !== undefined; }
  get restoring(): string | undefined { return this.running?.name; }

  async status(): Promise<RestoreStatus> {
    this.lastResult ??= readRestoreResult(this.options.dataDir);
    const lastRestore = await this.lastResult;
    return {
      ...(this.running ? { restore: { ...this.running } } : {}),
      ...(this.failed ? { restoreFailed: this.failed } : {}),
      ...(lastRestore ? { lastRestore } : {}),
    };
  }

  async check(name: string): Promise<RestorePreview> { return (await this.examine(name)).preview; }

  /** The answer when it comes in time, nothing when the check still runs. It then goes on, and the
   *  next question waits for the same one: a proxy gives up on an answer that takes minutes. */
  async checkWithin(name: string, ms: number): Promise<RestorePreview | undefined> {
    let running = this.checks.get(name);
    if (!running) {
      const check = running = this.check(name);
      this.checks.set(name, check);
      const forget = () => { setTimeout(() => { if (this.checks.get(name) === check) this.checks.delete(name); }, UNASKED_MS).unref(); };
      check.then(forget, forget);
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      const preview = await Promise.race([running, new Promise<undefined>((resolve) => { timer = setTimeout(resolve, ms, undefined); })]);
      if (preview) this.checks.delete(name);
      return preview;
    } catch (error) {
      this.checks.delete(name);
      throw error;
    } finally { clearTimeout(timer); }
  }

  private async examine(name: string): Promise<Checked> {
    const { backups, version, databaseSchema, stateSchema } = this.options;
    const found = await backups.find(name);
    if (!found) throw new AppError("The backup is not there any more.", "err.backupGone", 404);
    const { backup, folder, manifest } = found;
    if (isNewerVersion(backup.version, version) || Number(manifest.schemaVersion ?? 0) > databaseSchema) throw newer();

    const files = await filesIn(folder);
    const there = new Set(files);
    for (const [file, { bytes, sha256 }] of Object.entries(manifest.files ?? {})) {
      if (!there.has(file)) throw damaged(`${file} is missing`);
      const target = path.join(folder, file);
      if ((await stat(target)).size !== bytes || await sha256Of(target) !== sha256) throw damaged(`${file} has changed`);
    }
    if (!there.has(STATE_FILE)) throw damaged(`${STATE_FILE} is missing`);
    if (manifest.schemaVersion !== undefined && !there.has(DATABASE_FILE)) throw damaged(`${DATABASE_FILE} is missing`);
    if (there.has(DATABASE_FILE)) {
      const { schemaVersion } = await checkDatabase(path.join(folder, DATABASE_FILE)).catch((error: unknown) => { throw damaged(error instanceof Error ? error.message : String(error)); });
      if (schemaVersion > databaseSchema) throw newer();
    }
    let state: State;
    try {
      state = JSON.parse(await readFile(path.join(folder, STATE_FILE), "utf8")) as State;
    } catch {
      throw damaged(`${STATE_FILE} cannot be read`);
    }
    if (typeof state !== "object" || state === null || Array.isArray(state)) throw damaged(`${STATE_FILE} holds no state`);
    if (Number(state.schemaVersion ?? 0) > stateSchema) throw newer();
    if (!Array.isArray(state.users)) throw damaged(`${STATE_FILE} holds no accounts`);

    const today = { users: this.options.users() };
    const sameServer = sharesAccounts(today, state);
    const administrators = sameServer ? [] : state.users.filter((user) => user.role === "admin" && !user.disabled).map(({ username }) => username);
    if (!sameServer && !administrators.length) throw new AppError("The backup has no administrator who could sign in.", "err.restoreNoAdmin", 409);
    const held = new Set(state.users.map(({ id }) => id));
    // A file the list does not know was not there when the backup was made.
    const listed = files.filter((file) => (manifest.files ? Object.hasOwn(manifest.files, file) : true) && restored(file.split("/")[0]!));
    return {
      backup, folder, manifest, files: listed,
      preview: {
        ...backup,
        sameServer,
        returning: sameServer ? returningAccounts(today, state).map(({ username }) => username) : [],
        newer: sameServer ? today.users.filter(({ id }) => !held.has(id)).map(({ username }) => username) : [],
        administrators,
        signInsLost: await this.signInsLost(folder, listed, sameServer),
      },
    };
  }

  private async signInsLost(folder: string, files: string[], sameServer: boolean): Promise<boolean> {
    const { dataDir, keyFile } = this.options;
    if (!files.some((file) => file.startsWith(`${MEDIA_SERVER_SECRETS_DIRECTORY}/`) || file.startsWith(`${TRACKER_SECRETS_DIRECTORY}/`))) return false;
    if (files.includes(MEDIA_SERVER_KEY_NAME)) {
      return path.resolve(keyFile) !== path.resolve(dataDir, MEDIA_SERVER_KEY_NAME) && !await sameBytes(keyFile, path.join(folder, MEDIA_SERVER_KEY_NAME));
    }
    return !sameServer || !await stat(keyFile).then((info) => info.isFile(), () => false);
  }

  /** Everything that can be refused at once is; the rest runs on and is told by `status`. */
  async start(name: string): Promise<void> {
    if (this.running) throw new AppError("Another restore is already running.", "err.restoreRunning", 409);
    this.running = { name, step: "checking" };
    this.failed = undefined;
    try {
      if (this.options.libraryBusy()) throw libraryBusy();
      if (!await this.options.backups.find(name)) throw new AppError("The backup is not there any more.", "err.backupGone", 404);
    } catch (error) {
      this.running = undefined;
      throw error;
    }
    void this.run(name).catch((error: unknown) => {
      const reason = error instanceof Error ? error.message : String(error);
      const messageKey = messageKeyOf(error);
      log("ERROR", "The backup could not be restored, nothing was changed", { name, reason });
      this.failed = { name, error: reason, ...(messageKey ? { messageKey } : {}), ...(error instanceof AppError && error.vars ? { vars: error.vars } : {}) };
      this.running = undefined;
    });
  }

  private async run(name: string): Promise<void> {
    const { dataDir, backups } = this.options;
    const checked = await this.examine(name);
    await this.requireSwappable(checked.files);
    await this.requireRoom(checked.backup.bytes);
    this.running = { name, step: "saving" };
    const safety = await backups.createSafetyCopy();
    this.running = { name, step: "preparing" };
    const at = restorePaths(dataDir);
    try {
      const files = await this.stage(checked);
      if (this.options.libraryBusy()) throw libraryBusy();
      const { createdAt, version } = checked.backup;
      await planRestore(dataDir, { backup: { name, createdAt, version }, safetyCopy: safety.name, files });
    } catch (error) {
      await rm(at.incoming, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
    this.running = { name, step: "restarting" };
    log("INFO", "Restarting into a backup", { name, safetyCopy: safety.name });
    this.options.restart();
  }

  /** The swap is made of renames, and neither a link nor a mount can be renamed for what it holds. */
  private async requireSwappable(files: string[]): Promise<void> {
    const { dataDir } = this.options;
    const { dev } = await stat(dataDir);
    for (const name of await replaceable(dataDir, files.map((file) => file.split("/")[0]!))) {
      const info = await lstat(path.join(dataDir, name)).catch(() => undefined);
      if (info && (info.isSymbolicLink() || info.dev !== dev)) {
        throw new AppError(`${name} is a link or a mount of its own, so this server has to be restored by hand.`, "err.restoreLayout", 409, { name });
      }
    }
  }

  private async requireRoom(bytes: number): Promise<void> {
    const { dataDir, backups } = this.options;
    const free = this.options.freeBytes ?? freeBytesAt;
    const { folder } = await backups.status();
    const place = await stat(folder);
    const shared = place.dev === (await stat(dataDir)).dev;
    if (await free(dataDir) < 2 * (bytes + (shared ? await backups.currentBytes() : 0))) throw noRoom();
  }

  private async stage({ folder, manifest, files, preview }: Checked): Promise<Record<string, number>> {
    const at = restorePaths(this.options.dataDir);
    // Without a plan the rest of the folder is waste, and stays so if this is interrupted.
    for (const leftover of [at.plan, at.incoming, at.previous, at.rejected, at.failedStart]) await rm(leftover, { recursive: true, force: true });
    await mkdir(at.incoming, { recursive: true, mode: 0o700 });
    const folders = new Set([at.folder, at.incoming]);
    const staged: Record<string, number> = {};
    for (const file of files) {
      const [source, target] = [path.join(folder, file), path.join(at.incoming, file)];
      await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      folders.add(path.dirname(target));
      await copyFile(source, target, constants.COPYFILE_FICLONE);
      await chmod(target, 0o600);
      if (await sha256Of(target) !== (manifest.files?.[file]?.sha256 ?? await sha256Of(source))) throw damaged(`${file} could not be copied`);
      if (file === DATABASE_FILE && preview.sameServer) await checkDatabase(target, await this.options.destinations());
      await syncFile(target);
      staged[file] = (await stat(target)).size;
    }
    for (const directory of folders) await syncDirectory(directory);
    return staged;
  }
}
