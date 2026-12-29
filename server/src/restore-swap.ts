import { writeFileSync } from "node:fs";
import { copyFile, lstat, mkdir, open, readFile, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { renameWithRetry, syncDirectory } from "./fs-retry.js";
import { DATABASE_FILE, MANIFEST_FILE, OTHER_FOLDERS, skippedByBackup, STATE_FILE, STATE_FOLDERS } from "./instance-backup.js";
import { log } from "./logger.js";
import { MEDIA_SERVER_KEY_NAME } from "./prepare-media-key.js";
import { withAccountsOfToday } from "./restore-accounts.js";
import type { State } from "./store.js";

const FOLDER = ".restore";
const PLAN = "plan.json";
const RESULT = "result.json";
const FAILED_START = "failed-start";
const VERSION = 1;
/** Starts that ended without a word -- a power cut, a killed container -- before the data is blamed. */
const SILENT_STARTS = 3;

/** They describe files on the disk, which do not go back with the data. */
const KEPT = new Set(["library-ops.json", "library-rename-intents", "remote-moves.json"]);
/** Only of use to the server that wrote them. */
const DROPPED = new Set(["library-scan.json", "playback-handover.json", "device-tickets.json"]);

type Phase = "ready" | "out" | "in" | "started" | "undo-out" | "undo-in" | "done";
export type RestoreOutcome = "restored" | "rolledBack" | "notStarted";

export interface RestoreSource { name: string; createdAt: string; version: string }

export interface RestorePlan {
  version: typeof VERSION;
  phase: Phase;
  backup: RestoreSource;
  safetyCopy: string;
  /** Every staged file, relative to `incoming`, with its size. */
  files: Record<string, number>;
  out?: string[];
  in?: string[];
  undo?: string[];
  starts?: number;
  outcome?: RestoreOutcome;
  reason?: string;
  at?: string;
}

export interface RestoreResult { backup: RestoreSource; safetyCopy: string; at: string; outcome: RestoreOutcome; reason?: string }

/** A start that runs on restored data nobody has confirmed yet. */
export interface UnconfirmedRestore {
  /** Every store has loaded: the previous data may go. The server must not run on when this
   *  fails, or a later start could take back what was done in the meantime. */
  confirm(): Promise<void>;
  /** Why the process is about to end, for whoever reads the result. */
  failed(error: unknown): void;
}

/** What touches the disk, so a test can stop at any of it. */
export interface SwapIo {
  move(from: string, to: string): Promise<void>;
  write(file: string, text: string): Promise<void>;
  remove(target: string): Promise<void>;
}

const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const reasonOf = (error: unknown) => error instanceof Error ? error.message : String(error);
const present = (target: string) => lstat(target).then(() => true, (error: unknown) => { if (missing(error)) return false; throw error; });
const names = (folder: string) => readdir(folder).catch((error: unknown) => { if (missing(error)) return [] as string[]; throw error; });

export async function syncFile(file: string): Promise<void> {
  const handle = await open(file, process.platform === "win32" ? "r+" : "r");
  try { await handle.sync(); } finally { await handle.close(); }
}

/** Whole or not at all, and on the disk before it returns. */
async function writeWhole(file: string, text: string): Promise<void> {
  const temporary = `${file}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    const handle = await open(temporary, "wx", 0o600);
    try { await handle.writeFile(text); await handle.sync(); } finally { await handle.close(); }
    await renameWithRetry(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
  await syncDirectory(path.dirname(file));
}

const disk: SwapIo = {
  move: (from, to) => renameWithRetry(from, to),
  write: writeWhole,
  remove: (target) => rm(target, { recursive: true, force: true }),
};

export const restorePaths = (dataDir: string) => {
  const folder = path.join(dataDir, FOLDER);
  const inside = (name: string) => path.join(folder, name);
  return { folder, incoming: inside("incoming"), previous: inside("previous"), rejected: inside("rejected"), plan: inside(PLAN), result: inside(RESULT), failedStart: inside(FAILED_START) };
};

/** Whether a restore brings this item of a backup back. */
export const restored = (name: string) => name !== MANIFEST_FILE && !KEPT.has(name) && !DROPPED.has(name)
  && (name === DATABASE_FILE || STATE_FOLDERS.includes(name) || OTHER_FOLDERS.includes(name) || !skippedByBackup(name));

/** What a restore takes out of the data folder, by name. The key stays when the backup has none:
 *  it may be the only thing that opens the sign-ins the backup holds. */
export async function replaceable(dataDir: string, incoming: readonly string[]): Promise<string[]> {
  const companions = ["-wal", "-shm", "-journal"].map((suffix) => `${DATABASE_FILE}${suffix}`);
  const found: string[] = [];
  for (const entry of await readdir(dataDir, { withFileTypes: true })) {
    const { name } = entry;
    if (KEPT.has(name) || (name === MEDIA_SERVER_KEY_NAME && !incoming.includes(name))) continue;
    if (companions.includes(name) || DROPPED.has(name)) found.push(name);
    else if (entry.isDirectory() ? STATE_FOLDERS.includes(name) || OTHER_FOLDERS.includes(name) : restored(name)) found.push(name);
    else if (entry.isSymbolicLink() && (STATE_FOLDERS.includes(name) || OTHER_FOLDERS.includes(name))) found.push(name);
  }
  return found;
}

/** Results a full disk refused, by data folder: this process can still tell them. */
const unwritten = new Map<string, RestoreResult>();

export async function readRestoreResult(dataDir: string): Promise<RestoreResult | undefined> {
  const held = unwritten.get(dataDir);
  if (held) return held;
  try {
    const result = JSON.parse(await readFile(restorePaths(dataDir).result, "utf8")) as RestoreResult;
    return typeof result.outcome === "string" && typeof result.at === "string" && typeof result.backup?.name === "string" ? result : undefined;
  } catch {
    return undefined;
  }
}

/** Records that the next start is to swap the staged files in. */
export async function planRestore(dataDir: string, plan: Pick<RestorePlan, "backup" | "safetyCopy" | "files">, io: SwapIo = disk): Promise<void> {
  await io.write(restorePaths(dataDir).plan, JSON.stringify({ version: VERSION, phase: "ready", ...plan } satisfies RestorePlan));
}

class Swap {
  private readonly at;
  constructor(private readonly dataDir: string, private plan: RestorePlan, private readonly io: SwapIo) { this.at = restorePaths(dataDir); }

  private async save(change: Partial<RestorePlan> & { phase: Phase }): Promise<void> {
    const next = { ...this.plan, ...change };
    await this.io.write(this.at.plan, JSON.stringify(next));
    this.plan = next;
  }

  /** Moves what has not been moved yet; what a phase lists is never on both sides. */
  private async moveAll(list: readonly string[], from: string, to: string): Promise<void> {
    await mkdir(to, { recursive: true, mode: 0o700 });
    for (const name of list) {
      if (await present(path.join(from, name))) await this.io.move(path.join(from, name), path.join(to, name));
    }
    if (await present(from)) await syncDirectory(from);
    await syncDirectory(to);
  }

  /** Goes on from wherever the last process stopped. True: running on the restored data. */
  async advance(): Promise<boolean> {
    for (;;) {
      const { phase } = this.plan;
      if (phase === "done") { await this.finish(); return false; }
      if (phase === "ready") await this.begin();
      else if (phase === "out" || phase === "in") {
        try {
          await (phase === "out" ? this.takeOut() : this.putIn());
        } catch (error) {
          log("ERROR", "The backup could not be put in place, the previous data returns", { backup: this.plan.backup.name, reason: reasonOf(error) });
          await this.undo(reasonOf(error));
        }
      } else if (phase === "started") {
        const failure = await readFile(this.at.failedStart, "utf8").catch(() => undefined);
        const starts = this.plan.starts ?? 0;
        if (failure === undefined && starts < SILENT_STARTS) {
          await this.save({ phase, starts: starts + 1 });
          return true;
        }
        const reason = failure || "The server did not finish starting.";
        log("ERROR", "The server did not start with the restored backup, the previous data returns", { backup: this.plan.backup.name, reason });
        await this.undo(reason);
      } else if (phase === "undo-out") {
        await this.moveAll(this.plan.undo ?? [], this.dataDir, this.at.rejected);
        await this.save({ phase: "undo-in" });
      } else {
        await this.moveAll(this.plan.out ?? [], this.at.previous, this.dataDir);
        await this.save({ phase: "done", outcome: "rolledBack", at: new Date().toISOString() });
      }
    }
  }

  private async begin(): Promise<void> {
    for (const [name, size] of Object.entries(this.plan.files)) {
      const held = await stat(path.join(this.at.incoming, name)).then((info) => info.size, () => undefined);
      if (held === size) continue;
      await this.save({ phase: "done", outcome: "notStarted", reason: `${name} is missing from the prepared copy.`, at: new Date().toISOString() });
      return;
    }
    await this.save({ phase: "out", out: await replaceable(this.dataDir, await names(this.at.incoming)) });
  }

  private async takeOut(): Promise<void> {
    await this.moveAll(this.plan.out ?? [], this.dataDir, this.at.previous);
    await this.keepAccounts();
    // An interrupted write leaves a temporary file here, which is no part of the backup.
    await this.save({ phase: "in", in: (await names(this.at.incoming)).filter(restored) });
  }

  private async putIn(): Promise<void> {
    await this.moveAll(this.plan.in ?? [], this.at.incoming, this.dataDir);
    await this.save({ phase: "started", starts: 0 });
  }

  /** Read from the files the last process left, so a sign-out a second before the restart counts. */
  private async keepAccounts(): Promise<void> {
    const read = async (folder: string) => JSON.parse(await readFile(path.join(folder, STATE_FILE), "utf8")) as State;
    if (!await present(path.join(this.at.previous, STATE_FILE))) return;
    const today = await read(this.at.previous);
    const merged = withAccountsOfToday(today, await read(this.at.incoming));
    const pictures = path.join(this.at.previous, "avatars");
    const target = path.join(this.at.incoming, "avatars");
    const wanted = new Set((merged.users ?? []).map(({ id }) => id));
    for (const name of await names(pictures)) {
      if (!wanted.has(name.split(".")[0]!) || !(await stat(path.join(pictures, name))).isFile()) continue;
      await mkdir(target, { recursive: true, mode: 0o700 });
      // A picture without a version is overwritten in place, and the account that shows it is today's.
      await copyFile(path.join(pictures, name), path.join(target, name));
    }
    await this.io.write(path.join(this.at.incoming, STATE_FILE), JSON.stringify(merged, null, 2));
  }

  /** Until the first file goes in, the data folder holds only what has not left it yet. */
  private async undo(reason: string): Promise<void> {
    if (this.plan.phase === "out") return this.save({ phase: "undo-in", reason });
    for (const name of this.plan.out ?? []) {
      if (!await present(path.join(this.at.previous, name))) throw new Error(`${name} of the previous data is missing from ${this.at.previous}, so it cannot be put back.`);
    }
    await this.save({ phase: "undo-out", reason, undo: await replaceable(this.dataDir, this.plan.in ?? []) });
  }

  async confirm(): Promise<void> {
    await this.save({ phase: "done", outcome: "restored", at: new Date().toISOString() });
    await this.finish();
  }

  /** The data is settled by now, so what cannot be tidied up waits for the next start. The plan
   *  goes last: with it gone, what remains in the folder is known to be waste. */
  private async finish(): Promise<void> {
    const { backup, safetyCopy, outcome = "notStarted", reason, at = new Date().toISOString() } = this.plan;
    const result: RestoreResult = { backup, safetyCopy, at, outcome, ...(reason ? { reason } : {}) };
    unwritten.set(this.dataDir, result);
    try {
      await this.io.write(this.at.result, JSON.stringify(result));
      unwritten.delete(this.dataDir);
      for (const name of await names(this.at.folder)) {
        if (name !== PLAN && name !== RESULT) await this.io.remove(path.join(this.at.folder, name));
      }
      await this.io.remove(this.at.plan);
    } catch (error) {
      log("WARN", "What a restore left behind could not be removed", { reason: reasonOf(error) });
    }
    log(outcome === "restored" ? "INFO" : "ERROR", outcome === "restored" ? "The server runs on the restored backup" : "The backup was not restored, the server keeps its data",
      { backup: backup.name, safetyCopy, reason });
  }
}

/** Finishes, or takes back, a restore the last process planned. Runs before anything opens a file
 *  of the data folder. Answers with the restore this start still has to confirm. */
export async function applyPendingRestore(dataDir: string, io: SwapIo = disk): Promise<UnconfirmedRestore | undefined> {
  const at = restorePaths(dataDir);
  let raw: string;
  try {
    raw = await readFile(at.plan, "utf8");
  } catch (error) {
    if (!missing(error)) throw error;
    await io.remove(at.incoming).catch((failure: unknown) => log("WARN", "What a restore left behind could not be removed", { reason: reasonOf(failure) }));
    return undefined;
  }
  let plan: RestorePlan;
  try {
    plan = JSON.parse(raw) as RestorePlan;
    if (plan.version !== VERSION || typeof plan.phase !== "string" || typeof plan.backup?.name !== "string") throw new Error("Unknown plan.");
  } catch {
    throw new Error(`${at.plan} cannot be read, so the server does not know which half of a restore it is in. See docs/backup.md, "When a restore gets stuck".`);
  }
  const swap = new Swap(dataDir, plan, io);
  if (!await swap.advance()) return undefined;

  let open = true;
  let last: string | undefined;
  const remember = (error: unknown) => { last = reasonOf(error); };
  const onExit = (code: number) => {
    if (!open || code === 0) return;
    try { writeFileSync(at.failedStart, last ?? `The process ended with code ${code}.`, { mode: 0o600 }); } catch { /* Counted as a silent start. */ }
  };
  process.on("uncaughtExceptionMonitor", remember);
  process.on("exit", onExit);
  return {
    failed: remember,
    confirm: async () => {
      await swap.confirm();
      open = false;
      process.off("uncaughtExceptionMonitor", remember);
      process.off("exit", onExit);
    },
  };
}
