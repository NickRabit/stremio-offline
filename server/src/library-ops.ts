import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { AppError, messageKeyOf } from "./errors.js";
import { renameWithRetry } from "./fs-retry.js";
import { recoveryConflict } from "./library-recovery.js";
import { posixDir, posixJoin } from "./libraries.js";
import { log } from "./logger.js";
import { destinationOf } from "./path-reservations.js";
import { preserveDamaged, readStateFile } from "./state-file.js";

/** Who asked for the operation. A job is carried out long after the request that queued it,
 *  and two of these write to somebody's own rows -- the star and the forgotten progress --
 *  so the job has to remember whose they are rather than fall back to whoever is first in
 *  the list. */
export interface LibraryOpActor { ownerUserId?: string }

/** `remoteMove` names the media-server title the files belong to, for a job asked for there. */
export type LibraryOp = LibraryOpActor & (
  | { op: "move"; items: string[]; target: string; confirmTypeMismatch?: boolean; units?: Record<string, string>; remoteMove?: string }
  | { op: "copy"; items: string[]; target: string; confirmTypeMismatch?: boolean; units?: Record<string, string> }
  | { op: "rename"; items: string[]; names: Record<string, string>; remoteMove?: string }
  | { op: "reroot"; items: string[]; libraryId: string; from: string; to: string }
  | { op: "delete"; items: string[] }
  | { op: "favorite"; items: string[]; favorite: boolean }
  | { op: "match"; items: string[]; type: string; id: string }
  | { op: "unmatch"; items: string[] }
  | { op: "skipLookup"; items: string[]; skipLookup: boolean }
  | { op: "mosaic"; items: string[]; mosaic: boolean }
  | { op: "artwork"; items: string[] }
  | { op: "forget"; items: string[] });

export type OpsStatus = "running" | "paused" | "completed" | "failed" | "cancelled";

export interface OpsResult {
  path: string;
  ok: boolean;
  to?: string;
  error?: string;
  errorKey?: string;
  /** A move that landed while its original could not be removed: the item is in both places. */
  sourceLeft?: true;
}

/** The two refusals of a disk an owner can do something about, in words instead of a system code. */
export const diskErrorKey = (error: unknown): string | undefined => {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EACCES" || code === "EPERM" ? "err.libraryNoAccess" : code === "ENOSPC" ? "err.noSpace" : undefined;
};

export interface OpsJournal {
  /** What `record` stored for this same item before a restart, or undefined. */
  recorded: unknown;
  /** Stores `data` for the item now running and resolves once `library-ops.json` is
   *  written. Rejects if the write fails. */
  record(data: unknown): Promise<void>;
  /** Says that the item was moved but its original stayed where it was. */
  sourceLeft?(): void;
}

export interface OpsState {
  id: string;
  op: LibraryOp["op"];
  status: OpsStatus;
  total: number;
  done: number;
  failed: number;
  bytes: number;
  bytesTotal: number;
  current?: string;
  pauseReason?: "queue" | "playback" | "download" | "library";
  startedAt: string;
  finishedAt?: string;
  results: OpsResult[];
  /** Why a job whose items all went through still failed: the `finished` hook could not
   *  complete what the items set up. Cleared if a later start completes it. */
  error?: string;
  errorKey?: string;
  errorVars?: Record<string, string | number>;
}

interface StoredJob extends OpsState {
  operation: LibraryOp;
  /** What the item currently under way is halfway through, written before it touches the
   *  disk and cleared once it ends, so a crash can be finished on the next start. */
  step?: { item: string; data: unknown };
  cancelRequested?: boolean;
  /** Set at enqueue and cleared once `finished` has run, so a job that went terminal
   *  without its hook (a crash in between) is picked up again by the next `load()`. */
  notifyPending?: boolean;
}

interface StoredState { version: 1 | 2; jobs: StoredJob[] }

/** What a `finished` hook returns when the work the items did could not be completed. */
export interface FinishOutcome { error: string; errorKey?: string; vars?: Record<string, string | number> }

export interface LibraryOpsOptions {
  file: string;
  execute: (operation: LibraryOp, item: string, progress: (bytes: number, total?: number) => void, journal: OpsJournal) => Promise<{ to?: string }>;
  pause?: (operation: LibraryOp, item: string) => Promise<OpsState["pauseReason"] | undefined> | OpsState["pauseReason"] | undefined;
  /** Called once when a job reaches a terminal state, after the state is saved.
   *  A throw is logged by the caller and never fails the job. A returned outcome does: the
   *  job ends `failed` with that reason, and the hook runs again on the next start. */
  finished?: (job: OpsState, operation: LibraryOp) => Promise<FinishOutcome | void> | FinishOutcome | void;
  retryMs?: number;
}

const publicJob = ({ operation: _operation, step: _step, cancelRequested: _cancelRequested, notifyPending: _notifyPending, ...job }: StoredJob): OpsState => structuredClone(job);

const isTerminal = (status: OpsStatus) => status === "completed" || status === "failed" || status === "cancelled";

const stopsBatch = (key?: string) => key === "err.libraryRecoveryConflict" || key === "err.libraryMetadataWrite" || key === "err.libraryArtworkWrite";

export class LibraryOps {
  private jobs: StoredJob[] = [];
  private pumping = false;
  private saveTail = Promise.resolve();
  private wakeTimer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  private pumped: Promise<void> = Promise.resolve();
  private notified = new Set<string>();
  /** Jobs whose `finished` hook is under way. They read as still running, so nobody hears
   *  "done" before the hook has had its say. */
  private finishing = new Set<string>();
  /** The serialized content last read or successfully written. */
  private stored?: string;
  /** Set when the state file could not be read or was written by a newer version: work is
   *  refused rather than overwriting a file the owner may still be able to fix. */
  private unreadable = false;

  constructor(private readonly options: LibraryOpsOptions) {}

  async load() {
    const state = await readStateFile(this.options.file);
    if (state.kind === "unreadable") {
      this.unreadable = true;
      log("ERROR", "The library operations file could not be read, it is left as it is", { file: this.options.file, reason: state.error instanceof Error ? state.error.message : String(state.error) });
      return;
    }
    let saved: unknown = undefined;
    let stored: string | undefined;
    if (state.kind === "read") {
      try { saved = JSON.parse(state.raw); } catch { saved = undefined; }
      const object = saved !== null && typeof saved === "object" && !Array.isArray(saved);
      const version = object ? (saved as { version?: unknown }).version : undefined;
      if (object && typeof version === "number" && version > 2) {
        this.unreadable = true;
        log("ERROR", "The library operations file was written by a newer version, it is left as it is", { file: this.options.file, version });
        return;
      }
      const shaped = object && (version === 1 || version === 2) && Array.isArray((saved as { jobs?: unknown }).jobs);
      if (shaped) stored = state.raw;
      if (!shaped) {
        try {
          const preserved = await preserveDamaged(this.options.file, state.raw);
          log("ERROR", "The library operations file was damaged, it was copied aside and starts empty", { file: path.basename(preserved) });
        } catch (error) {
          this.unreadable = true;
          log("ERROR", "The library operations file could not be read, it is left as it is", { file: this.options.file, reason: error instanceof Error ? error.message : String(error) });
          return;
        }
        saved = undefined;
      }
    }
    if (saved && Array.isArray((saved as StoredState).jobs)) {
      this.jobs = (saved as StoredState).jobs.filter((job) => Array.isArray(job.operation?.items) && typeof job.id === "string")
        .map((job) => job.status === "running" || (job.status === "paused" && job.pauseReason !== "queue")
        ? { ...job, status: "paused", pauseReason: "queue", current: undefined }
        : job);
    }
    for (const job of this.jobs) {
      if (!this.retriedAtStart(job)) continue;
      job.results.pop();
      job.failed -= 1;
      job.status = "paused";
      job.pauseReason = "queue";
      job.finishedAt = undefined;
      job.error = undefined;
      job.errorKey = undefined;
      job.notifyPending = true;
    }
    this.stored = stored;
    await this.save();
    // A job that ended while the process was going down still carries the flag: its hook
    // never ran, and a terminal job never reaches the pump again. Run it before the pump.
    for (const job of this.jobs) {
      if (job.notifyPending && isTerminal(job.status)) await this.finish(job);
    }
    this.pump();
  }

  /** Whether the last item failed only on writing about it, so the next start finishes the job. */
  private retriedAtStart(job: StoredJob): boolean {
    const last = job.results.at(-1);
    const retryStorageWrite = job.errorKey === "err.libraryArtworkWrite" ||
      (job.operation.op === "move" && job.errorKey === "err.libraryMetadataWrite");
    return job.status === "failed" && retryStorageWrite && job.step !== undefined
      && last?.path === job.step.item && last.errorKey === job.errorKey
      && job.operation.items[job.done + job.failed - 1] === job.step.item;
  }

  holdsArtwork(libraryId: string): boolean {
    if (this.unreadable) return true;
    return this.jobs.some(({ operation, step }) => {
      if (!step || (operation.op !== "move" && operation.op !== "copy")) return false;
      const data = step.data as { from?: unknown; to?: unknown } | null;
      return [data?.from, data?.to].some(key => typeof key !== "string" || key.startsWith(libraryId + "/"));
    });
  }

  /** Every job, or only those one account asked for. An error's text can name a path on the host,
   *  so an account that asks for its own gets the message key in its place. */
  snapshot(ownerUserId?: string) {
    const jobs = ownerUserId === undefined ? this.jobs : this.jobs.filter((job) => job.operation.ownerUserId === ownerUserId);
    const view = (job: StoredJob): OpsState => {
      const shown = publicJob(job);
      if (ownerUserId === undefined) return shown;
      const hidden = <T extends { error?: string; errorKey?: string }>(entry: T): T => entry.error === undefined ? entry
        : { ...entry, error: "The change in the library failed.", errorKey: entry.errorKey ?? "err.libraryChangeFailed" };
      // The values of a sentence name folders of the host; without them the sentence is no use.
      const { errorVars, ...plain } = shown;
      return { ...hidden(errorVars ? { ...plain, errorKey: "err.libraryChangeFailed" } : plain), results: shown.results.map(hidden) };
    };
    return {
      jobs: jobs.map((job) => this.finishing.has(job.id)
        ? { ...view(job), status: "running" as const, finishedAt: undefined }
        : view(job)),
    };
  }

  /** Whether this job was asked for by that account. */
  ownedBy(id: string, userId: string): boolean {
    return this.jobs.some((job) => job.id === id && job.operation.ownerUserId === userId);
  }

  /** Every item a job that has not finished still covers, in the wire form the request used.
   *  A running job's whole item list counts, not only the item under way: the ones behind it
   *  are about to be touched and a second operation on them would race the queue rather than
   *  wait for it. A `reroot` job names its library instead: those items are relative to the
   *  folder the library is leaving, which is not a path on the wire. */
  activeItems(): string[] {
    return this.activeJobs()
      // A move or copy also covers the names it is writing in its destination: a request that
      // renamed or deleted that folder meanwhile would act under the transfer.
      .flatMap((job) => {
        const operation = job.operation;
        if (operation.op === "reroot") return [operation.libraryId];
        if (operation.op === "move" || operation.op === "copy") return [...operation.items, ...operation.items.map((item) => destinationOf(operation.target, item))];
        if (operation.op === "rename") return [...operation.items, ...operation.items.map((item) => posixJoin(posixDir(item), operation.names[item]!))];
        return operation.items;
      });
  }

  /** Whether a job of that media-server title still runs, or has not reported its end yet. When
   *  the jobs could not be read, nobody knows, so nothing may be forgotten. */
  holdsRemoteMove(id: string): boolean {
    return this.unreadable || this.jobs.some(({ operation, status, notifyPending }) => (operation.op === "move" || operation.op === "rename")
      && operation.remoteMove === id && (!isTerminal(status) || notifyPending === true)) || this.retriesRemoteMove(id);
  }

  /** Whether a job of that title failed and the next start tries it again. */
  retriesRemoteMove(id: string): boolean {
    return this.jobs.some((job) => (job.operation.op === "move" || job.operation.op === "rename") && job.operation.remoteMove === id && this.retriedAtStart(job));
  }

  /** The folders a `reroot` job that has not finished moves between, as absolute paths: the root
   *  it leaves and the one it writes into, which may sit inside another library. */
  activeRoots(): string[] {
    return this.activeJobs().flatMap((job) => job.operation.op === "reroot" ? [job.operation.from, job.operation.to] : []);
  }

  /** Jobs still running or paused, and terminal ones whose `finished` hook is still at work: a
   *  re-root's hook switches the library's root, and until it has the store still names the
   *  old one while the content is already in the new one. */
  private activeJobs(): StoredJob[] {
    return this.jobs.filter((job) => job.status === "running" || job.status === "paused" || this.finishing.has(job.id));
  }

  /** Jobs whose items all ran but whose `finished` hook reported it could not complete them,
   *  waiting for the next start to try again. */
  unfinished(): Array<{ operation: LibraryOp; error: string; errorKey?: string }> {
    return this.jobs
      .filter((job) => job.notifyPending && job.status === "failed" && job.error !== undefined)
      .map((job) => ({ operation: structuredClone(job.operation), error: job.error!, errorKey: job.errorKey }));
  }

  async flush() { await this.saveTail; }

  async enqueue(operation: LibraryOp) {
    if (this.unreadable) throw new AppError("The library operations file could not be read.", "err.libraryOpsUnreadable", 503);
    const now = new Date().toISOString();
    const job: StoredJob = {
      id: randomUUID(), operation, op: operation.op, status: "paused", pauseReason: "queue",
      total: operation.items.length, done: 0, failed: 0, bytes: 0, bytesTotal: 0,
      startedAt: now, results: [], notifyPending: true,
    };
    this.jobs.push(job);
    await this.save();
    this.pump();
    return publicJob(job);
  }

  async cancel(id: string) {
    const job = this.jobs.find((candidate) => candidate.id === id);
    if (!job || job.status === "completed" || job.status === "failed" || job.status === "cancelled") return false;
    // Both branches ask for the item to stop. The running branch leaves the item that is
    // already under way to finish; the paused branch ends the job outright, and the flag
    // is what tells `run`, still awaiting the pause hook, not to start anything.
    job.cancelRequested = true;
    if (job.status === "running") {
      await this.save();
    } else {
      job.status = "cancelled";
      job.pauseReason = undefined;
      job.finishedAt = new Date().toISOString();
      await this.finish(job);
    }
    return true;
  }

  private pump() {
    if (this.pumping || this.stopped) return;
    this.pumping = true;
    this.pumped = this.run().finally(() => { this.pumping = false; });
    void this.pumped.catch(() => undefined);
  }

  /** Resolves once nothing is in flight: the pump has stopped walking items and every write
   *  it asked for is on disk. `flush()` only waits for the writes, which is what shutdown
   *  wants; this waits for the work, which is what a caller taking the directory away
   *  afterwards needs. */
  async settled() {
    await this.pumped.catch(() => undefined);
    await this.saveTail.catch(() => undefined);
  }

  /** Stops the queue for good: a paused job no longer wakes up and nothing new is walked.
   *  `settled()` afterwards covers what was already under way. A paused job re-checks its
   *  blocker on a timer, so without this a wake can land after `settled()` and write into a
   *  directory that is being removed. */
  stop() {
    this.stopped = true;
    clearTimeout(this.wakeTimer);
    this.wakeTimer = undefined;
  }

  private async run() {
    while (true) {
      const job = this.jobs.find((candidate) => candidate.status === "paused" && candidate.pauseReason === "queue");
      if (!job) return;
      const item = job.operation.items[job.done + job.failed];
      if (!item) {
        job.status = job.failed === job.total ? "failed" : "completed";
        job.pauseReason = undefined;
        job.finishedAt = new Date().toISOString();
        await this.finish(job);
        continue;
      }
      const reason = await this.options.pause?.(job.operation, item);
      // The hook is slow on purpose and a `cancel` landing inside it has already ended the
      // job: `finish` ran, so the item is dropped without touching the status or the hook.
      if (isTerminal(job.status)) continue;
      if (reason) {
        job.pauseReason = reason;
        await this.save();
        this.wakeTimer = setTimeout(() => {
          if (job.status === "paused") job.pauseReason = "queue";
          this.pump();
        }, this.options.retryMs ?? 1_000);
        this.wakeTimer.unref();
        return;
      }
      job.status = "running";
      job.pauseReason = undefined;
      job.current = item;
      // The journal is per item: `recorded` is what a run before the crash wrote for this
      // same item, and `record` persists what this run is about to do before it touches
      // the disk. Both hang off the item the pump is walking, not off the job.
      let sourceLeft = false;
      const journal: OpsJournal = {
        sourceLeft: () => { sourceLeft = true; },
        recorded: job.step?.item === item ? job.step.data : undefined,
        record: async (data) => {
          job.step = { item, data };
          await this.save();
        },
      };
      const baseBytes = job.bytes;
      const baseTotal = job.bytesTotal;
      await this.save();
      // A `cancel` landing while that write was in flight has asked for the item to stop and
      // it has not started yet, so it never reaches the executor. `finish` has not run for
      // this job, so this is the call that reports it.
      if (job.cancelRequested) {
        job.current = undefined;
        job.step = undefined;
        job.status = "cancelled";
        job.finishedAt = new Date().toISOString();
        await this.finish(job);
        continue;
      }
      try {
        if (job.step !== undefined && (job.step?.item !== item || job.step.data == null)) {
          throw recoveryConflict();
        }
        const result = await this.options.execute(job.operation, item, (bytes, total = bytes) => {
          job.bytes = baseBytes + Math.max(0, bytes);
          job.bytesTotal = Math.max(baseTotal, baseBytes + Math.max(0, total));
        }, journal);
        job.done += 1;
        job.results.push({ path: item, ok: true, ...result, ...(sourceLeft ? { sourceLeft: true as const } : {}) });
      } catch (error) {
        job.failed += 1;
        const reason = error instanceof Error ? error.message : String(error);
        const errorKey = messageKeyOf(error) ?? diskErrorKey(error);
        job.results.push({ path: item, ok: false, error: reason, errorKey });
        if (stopsBatch(errorKey)) {
          // Keep the disputed step for inspection, and leave the rest of this batch alone.
          job.status = "failed";
          job.current = undefined;
          job.finishedAt = new Date().toISOString();
          job.error = reason;
          job.errorKey = errorKey;
          await this.finish(job);
          continue;
        }
      }
      job.current = undefined;
      job.step = undefined;
      if (job.cancelRequested) {
        job.status = "cancelled";
        job.finishedAt = new Date().toISOString();
        await this.finish(job);
      } else if (job.done + job.failed >= job.total) {
        job.status = job.failed === job.total ? "failed" : "completed";
        job.finishedAt = new Date().toISOString();
        await this.finish(job);
      } else {
        job.status = "paused";
        job.pauseReason = "queue";
        await this.save();
      }
    }
  }

  /** A job that will never run another item: the state is saved first, then whoever asked
   *  hears about it -- once per job, and a hook that throws is reported instead of being
   *  allowed to stop the pump. The flag only comes off once the hook is through, so a
   *  crash between the two saves is repaired by `load()`. */
  private async finish(job: StoredJob) {
    if (this.notified.has(job.id)) {
      await this.save();
      return;
    }
    // Marked before the save, in the same turn the job turned terminal: a re-root's roots and a
    // transfer's items stay covered without a gap until the hook is through.
    this.notified.add(job.id);
    this.finishing.add(job.id);
    try {
      await this.save();
    } catch (error) {
      this.notified.delete(job.id);
      this.finishing.delete(job.id);
      throw error;
    }
    let outcome: FinishOutcome | void;
    try {
      outcome = await this.options.finished?.(publicJob(job), job.operation);
    } catch (error) {
      log("WARN", "A finished library operation hook threw", {
        job: job.id, op: job.operation.op, reason: error instanceof Error ? error.message : String(error),
      });
      this.finishing.delete(job.id);
      return;
    }
    if (outcome) {
      // The flag stays on: the hook gets another go on the next start, once whatever stood
      // in its way may have moved.
      job.status = "failed";
      job.error = outcome.error;
      job.errorKey = outcome.errorKey;
      job.errorVars = outcome.vars;
      await this.save();
      this.finishing.delete(job.id);
      return;
    }
    const itemFailure = job.results.at(-1);
    if (itemFailure && !itemFailure.ok && stopsBatch(itemFailure.errorKey)) {
      job.status = "failed";
      job.error = itemFailure.error;
      job.errorKey = itemFailure.errorKey;
      job.errorVars = undefined;
    } else if (job.error !== undefined && !stopsBatch(job.errorKey)) {
      job.error = undefined;
      job.errorKey = undefined;
      job.errorVars = undefined;
      job.status = job.cancelRequested ? "cancelled" : job.failed === job.total ? "failed" : "completed";
    }
    job.notifyPending = false;
    await this.save();
    this.finishing.delete(job.id);
  }

  private save() {
    if (this.unreadable) return Promise.resolve();
    const active = this.jobs.filter((job) => job.status === "running" || job.status === "paused");
    // A job still waiting on its hook is kept past the cut, or the next start would never retry it.
    const ended = this.jobs.filter((job) => job.status !== "running" && job.status !== "paused");
    const finished = ended.filter((job, index) => job.step || job.notifyPending || index >= ended.length - 20);
    const state: StoredState = { version: 2, jobs: [...active, ...finished].sort((a, b) => a.startedAt.localeCompare(b.startedAt)) };
    const serialized = JSON.stringify(state, null, 2);
    if (serialized === this.stored) return Promise.resolve();
    this.saveTail = this.saveTail.catch(() => undefined).then(async () => {
      await mkdir(path.dirname(this.options.file), { recursive: true });
      const temporary = `${this.options.file}.tmp`;
      await writeFile(temporary, serialized, { mode: 0o600 });
      await renameWithRetry(temporary, this.options.file);
      this.stored = serialized;
    });
    return this.saveTail;
  }
}
