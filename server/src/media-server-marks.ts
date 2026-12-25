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
  remoteLibraryId: string;
  libraryUuid?: string;
  /** Plex gives the key of a deleted title to a new one; this tells them apart. */
  guid?: string;
  rows: Array<{ key: string; at: string }>;
}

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
/** Failures of the server or the connection, which every other mark would meet too. */
const EVERY_MARK = new Set(["timeout", "unavailable", "busy", "rate-limited", "authentication-required", "identity-changed", "secret-unavailable", "closed", "cancelled"]);

/** Signing in again gives a connection a new start. */
const heldKey = ({ id, generation }: MediaConnectionRecord): string => `${id}:${generation}`;

/** Writes the favourites, watched marks and ratings of the one account chosen for a connection to its
 *  server. What waits is kept with the account's own records, so a restart loses nothing. */
export class MediaServerMarks {
  private readonly clock: () => number;
  private readonly setTimer: (work: () => void, ms: number) => unknown;
  private readonly held = new Map<string, { failures: number; until: number }>();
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
      .catch((error: unknown) => log("WARN", "Marks for media servers could not be sent", { reason: error instanceof Error ? error.message : String(error) }))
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
    for (const key of [...this.held.keys()]) if (!chosen.some((connection) => heldKey(connection) === key)) this.held.delete(key);
    for (const connection of chosen) {
      if ((this.held.get(heldKey(connection))?.until ?? 0) <= this.clock()) await this.send(connection, connection.marksFrom!);
    }
    if (connections.length) this.schedule(Math.max(0, Math.min(RECHECK_MS, ...[...this.held.values()].map(({ until }) => until - this.clock()))));
  }

  private async send(connection: MediaConnectionRecord, userId: string): Promise<void> {
    const authority = this.deps.authorityOf(userId);
    let failure: unknown;
    let sent = 0;
    for (const mark of authority ? this.deps.unsent(userId, connection) : []) {
      if (!this.started) return;
      if (mark.rows.every(({ at }) => !(this.clock() - Date.parse(at) < KEPT_MS))) {
        log("WARN", "A mark could not be sent to its media server for a week and is dropped", { connectionId: connection.id, mark: mark.mark });
        await this.deps.settle(userId, mark.mark, mark.rows);
        continue;
      }
      try {
        await this.deps.mediaServers.sendMark(authority!, connection.id, mark);
        sent += 1;
      } catch (error) {
        // A title that is gone, or that the account no longer sees, takes no mark.
        if (!isMediaServerError(error) || error.code !== "not-found") {
          failure = error;
          if (!isMediaServerError(error) || EVERY_MARK.has(error.code) && (error.code !== "unavailable" || error.status === undefined)) break;
          continue;
        }
      }
      await this.deps.settle(userId, mark.mark, mark.rows);
    }
    if (sent) log("INFO", "Marks were sent to a media server", { connectionId: connection.id, sent });
    if (failure === undefined) { this.held.delete(heldKey(connection)); return; }
    const failures = (this.held.get(heldKey(connection))?.failures ?? 0) + 1;
    this.held.set(heldKey(connection), { failures, until: this.clock() + Math.min(FIRST_RETRY_MS * 2 ** (failures - 1), RETRY_MAX_MS) });
    log("WARN", "A media server did not take a mark", { connectionId: connection.id, failures, reason: isMediaServerError(failure) ? failure.code : failure instanceof Error ? failure.message : String(failure) });
  }
}
