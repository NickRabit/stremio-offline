import { log } from "./logger.js";
import type { MediaServerAuthority, MediaServerManager } from "./media-server-manager.js";
import { isMediaServerError, type MediaConnectionRecord } from "./media-server-types.js";

export type RemoteMark = "favorite" | "watched" | "rating";

/** One mark on its way to a server. `rows` are the records it settles, with the time each was
 *  made, so a mark changed while it was being sent stays to be sent. */
export interface UnsentMark {
  mark: RemoteMark;
  /** For a rating, whether there is one. */
  on: boolean;
  rating?: number;
  itemId: string;
  /** Where the account met the title; one of them has to be shown to it. */
  libraries: Array<{ remoteId: string; uuid?: string }>;
  /** Plex gives the key of a deleted title to a new one; this tells them apart. */
  guid?: string;
  rows: Array<{ key: string; at: string }>;
}

/** What came of a mark: the server has it, the title is gone from there, the account is not shown
 *  the title now, or the server answers but refuses this very title. */
export type MarkOutcome = "sent" | "gone" | "hidden" | { refused: string };

export interface MediaServerMarksDeps {
  connections(): MediaConnectionRecord[];
  mediaServers: Pick<MediaServerManager, "sendMark">;
  unsent(userId: string, connection: MediaConnectionRecord): UnsentMark[];
  settle(userId: string, mark: RemoteMark, rows: UnsentMark["rows"]): Promise<void>;
  authorityOf(userId: string): MediaServerAuthority | undefined;
  clock?: () => number;
  setTimer?: (work: () => void, ms: number) => unknown;
}

/** Long enough for a mark taken back at once to cost one request. */
const SETTLE_MS = 2_000;
const FIRST_RETRY_MS = 60_000;
const RETRY_MAX_MS = 6 * 60 * 60_000;
/** What waits for an account or a connection that is switched off is looked at again. */
const RECHECK_MS = 15 * 60_000;
const KEPT_MS = 7 * 24 * 60 * 60_000;

interface Wait { failures: number; until: number }

const longer = (now: number, before?: Wait): Wait => {
  const failures = (before?.failures ?? 0) + 1;
  return { failures, until: now + Math.min(FIRST_RETRY_MS * 2 ** (failures - 1), RETRY_MAX_MS) };
};
const reasonOf = (error: unknown): string => isMediaServerError(error) ? error.code : error instanceof Error ? error.message : String(error);
/** A mark made again is another one. */
const markKey = ({ mark, itemId, rows }: UnsentMark): string => JSON.stringify([mark, itemId, rows.map(({ at }) => at).sort().at(-1)]);

/** Signing in again gives a connection a new start. */
const heldKey = ({ id, generation }: MediaConnectionRecord): string => `${id}:${generation}`;

/** Writes the favourites, watched marks and ratings of the one account chosen for a connection to its
 *  server. What waits is kept with the account's own records, so a restart loses nothing. */
export class MediaServerMarks {
  private readonly clock: () => number;
  private readonly setTimer: (work: () => void, ms: number) => unknown;
  private readonly held = new Map<string, Wait>();
  /** Titles a server refuses while it takes others. */
  private readonly refused = new Map<string, Map<string, Wait>>();
  private timer = 0;
  private dueAt = Infinity;
  private running: Promise<void> | undefined;
  private started = false;
  private again = false;

  constructor(private readonly deps: MediaServerMarksDeps) {
    this.clock = deps.clock ?? Date.now;
    this.setTimer = deps.setTimer ?? ((work, ms) => { setTimeout(work, ms).unref(); });
  }

  start(): void {
    this.started = true;
    this.kick();
  }

  /** Something changed. */
  kick(): void { this.schedule(SETTLE_MS); }

  async stop(): Promise<void> {
    this.started = false;
    this.timer += 1;
    await this.running;
  }

  private schedule(ms: number): void {
    const at = this.clock() + ms;
    if (!this.started || at >= this.dueAt) return;
    const timer = ++this.timer;
    this.dueAt = at;
    this.setTimer(() => {
      if (timer !== this.timer) return;
      this.dueAt = Infinity;
      void this.deliver();
    }, ms);
  }

  deliver(): Promise<void> {
    if (this.running) this.again = true;
    this.running ??= this.drain()
      .catch((error: unknown) => log("WARN", "Marks for media servers could not be sent", { reason: reasonOf(error) }))
      .finally(() => {
        this.running = undefined;
        if (this.again) this.kick();
        this.again = false;
      });
    return this.running;
  }

  private async drain(): Promise<void> {
    const connections = this.deps.connections().filter((connection) => connection.marksFrom);
    const chosen = connections.filter((connection) => connection.enabled && connection.secretRef);
    const keys = new Set(chosen.map(heldKey));
    for (const map of [this.held, this.refused]) for (const key of [...map.keys()]) if (!keys.has(key)) map.delete(key);
    try {
      for (const connection of chosen) {
        if ((this.held.get(heldKey(connection))?.until ?? 0) <= this.clock()) await this.send(connection, connection.marksFrom!);
      }
    } finally {
      const next = [...keys].flatMap((key) => {
        const held = this.held.get(key)?.until ?? 0;
        return [...(held ? [held] : []), ...[...this.refused.get(key)?.values() ?? []].map(({ until }) => Math.max(until, held))];
      });
      if (connections.length) this.schedule(Math.max(0, Math.min(RECHECK_MS, ...next.map((until) => until - this.clock()))));
    }
  }

  private async send(connection: MediaConnectionRecord, userId: string): Promise<void> {
    const key = heldKey(connection);
    const about = { connectionId: connection.id };
    const authority = this.deps.authorityOf(userId);
    const marks = authority ? this.deps.unsent(userId, connection) : [];
    const before = this.refused.get(key);
    const refused = new Map(marks.flatMap((mark) => { const wait = before?.get(markKey(mark)); return wait ? [[markKey(mark), wait] as const] : []; }));
    this.refused.set(key, refused);
    let sent = 0;
    try {
      for (const mark of marks) {
        if (!this.started) return;
        const own = markKey(mark);
        if (mark.rows.every(({ at }) => !(this.clock() - Date.parse(at) < KEPT_MS))) {
          log("WARN", "A mark could not be sent to its media server for a week and is dropped", { ...about, mark: mark.mark });
        } else if ((refused.get(own)?.until ?? 0) > this.clock()) {
          continue;
        } else {
          const outcome = await this.deps.mediaServers.sendMark(authority!, connection.id, mark);
          if (outcome === "hidden") continue;
          if (typeof outcome === "object") {
            const wait = longer(this.clock(), refused.get(own));
            refused.set(own, wait);
            log("WARN", "A media server refused a mark of one title", { ...about, mark: mark.mark, failures: wait.failures, reason: outcome.refused });
            continue;
          }
          if (outcome === "sent") sent += 1;
          else log("INFO", "A mark is dropped, its title is gone from the media server", { ...about, mark: mark.mark });
        }
        refused.delete(own);
        await this.deps.settle(userId, mark.mark, mark.rows);
      }
      this.held.delete(key);
    } catch (error) {
      const wait = longer(this.clock(), this.held.get(key));
      this.held.set(key, wait);
      log("WARN", "A media server did not take a mark", { ...about, failures: wait.failures, reason: reasonOf(error) });
    } finally {
      if (sent) log("INFO", "Marks were sent to a media server", { ...about, sent });
    }
  }
}
