import type { FetchLike } from "./debrid.js";
import { AppError } from "./errors.js";
import type { ListStore, StoredList } from "./lists.js";
import { log } from "./logger.js";
import { MdblistError, mdblistListItems } from "./mdblist-lists.js";
import { mdblistPaused, mdblistQuotaLow } from "./mdblist.js";

const DUE_MS = 12 * 60 * 60_000;
const WAIT_MS = 30_000;
const MAX_RUNNING = 2;
const MAX_QUEUE = 20;

interface WaitingSlot {
  start(): void;
}

const listNotFound = () => new AppError("This list does not exist.", "err.listNotFound", 404);

export class ListSync {
  private readonly flights = new Map<string, Promise<StoredList>>();
  private readonly queue: WaitingSlot[] = [];
  private readonly manualWaiters: WaitingSlot[] = [];
  private running = 0;

  constructor(
    private readonly store: ListStore,
    private readonly apiKey: () => string | undefined,
    private readonly fetchImpl: FetchLike,
    private readonly now: () => number = Date.now,
  ) {}

  private due(list: StoredList): boolean {
    if (!list.source || list.source.kind !== "mdblist") return false;
    const latest = [list.source.syncedAt, list.source.errorAt]
      .map((value) => value === undefined ? Number.NaN : Date.parse(value))
      .filter((value) => Number.isFinite(value));
    return !latest.length || Math.max(...latest) < this.now() - DUE_MS;
  }

  scheduleIfDue(list: StoredList): void {
    if (!this.due(list) || mdblistPaused() || mdblistQuotaLow() || this.flights.has(list.id)) return;
    if (this.running >= MAX_RUNNING && this.queue.length >= MAX_QUEUE) return;
    const flight = this.enqueue(list.id, this.queue.length >= MAX_QUEUE ? this.manualWaiters : undefined);
    void flight.catch((error: unknown) => {
      log("WARN", "MDBList list sync failed", {
        listId: list.id,
        reason: error instanceof Error ? error.message : String(error),
      });
    });
  }

  async syncNow(listId: string, signal: AbortSignal): Promise<StoredList> {
    let flight = this.flights.get(listId);
    if (!flight) flight = this.enqueue(listId, this.manualWaiters);
    return this.bounded(flight, listId, signal);
  }

  private enqueue(listId: string, overflow?: WaitingSlot[]): Promise<StoredList> {
    const existing = this.flights.get(listId);
    if (existing) return existing;
    let start!: () => void;
    const gate = new Promise<void>((resolve) => { start = resolve; });
    const waiter: WaitingSlot = { start };
    const flight = gate
      .then(() => this.run(listId))
      .finally(() => {
        this.flights.delete(listId);
        this.running -= 1;
        this.drain();
      });
    this.flights.set(listId, flight);
    if (this.running < MAX_RUNNING) {
      this.running += 1;
      start();
    } else if (overflow === this.manualWaiters || this.queue.length >= MAX_QUEUE) {
      overflow?.push(waiter);
    } else {
      this.queue.push(waiter);
    }
    return flight;
  }

  private drain(): void {
    while (this.running < MAX_RUNNING) {
      // Someone is waiting on a manual refresh; background syncs can wait their turn.
      const waiter = this.manualWaiters.shift() ?? this.queue.shift();
      if (!waiter) return;
      this.running += 1;
      waiter.start();
    }
  }

  private async bounded(flight: Promise<StoredList>, listId: string, signal: AbortSignal): Promise<StoredList> {
    if (signal.aborted) throw signal.reason;
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    const deadline = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), WAIT_MS);
      timer.unref?.();
    });
    const cancelled = new Promise<"cancelled">((resolve) => {
      onAbort = () => resolve("cancelled");
      signal.addEventListener("abort", onAbort, { once: true });
    });
    const outcome = await Promise.race([
      flight.then((list) => ({ list })),
      deadline,
      cancelled,
    ]);
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener("abort", onAbort);
    if (outcome === "cancelled") throw signal.reason;
    if (outcome === "timeout") {
      const current = this.store.get(listId);
      if (!current) throw listNotFound();
      return current;
    }
    return outcome.list;
  }

  private async run(listId: string): Promise<StoredList> {
    const list = this.store.get(listId);
    if (!list?.source) return list ?? Promise.reject(listNotFound());
    if (list.source.kind !== "mdblist") return list;
    const expected = list.source.id;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), WAIT_MS);
    timer.unref?.();
    try {
      const key = this.apiKey()?.trim();
      if (!key) {
        await this.store.commitSync(listId, expected, { ok: false, error: "noKey" }, new Date(this.now()).toISOString());
      } else {
        try {
          const result = await mdblistListItems(expected, key, {
            fetchImpl: this.fetchImpl,
            signal: controller.signal,
          });
          await this.store.commitSync(listId, expected, {
            ok: true,
            items: result.items.map((item) => ({
              ...item,
              origins: { catalog: true, remote: [] },
            })),
            skipped: result.skipped,
            truncated: result.truncated,
          }, new Date(this.now()).toISOString());
        } catch (error) {
          const kind = error instanceof MdblistError ? error.kind : "unavailable";
          await this.store.commitSync(listId, expected, { ok: false, error: kind }, new Date(this.now()).toISOString());
          log("WARN", "MDBList list sync failed", { listId, reason: kind });
        }
      }
      const current = this.store.get(listId);
      if (!current) throw listNotFound();
      return current;
    } finally {
      clearTimeout(timer);
    }
  }
}
