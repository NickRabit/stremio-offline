import type { AppDatabase } from "../storage/app-database.js";
import { eventAllowed, type AccessDeps } from "./access.js";
import { quietUntil } from "./quiet-hours.js";
import { renderMessage, textFor } from "./render.js";
import { EXPIRE_MS } from "./sender.js";
import type { DestinationRow, NotificationStore } from "./store.js";
import { NOTIFICATION_KINDS, URGENT_KINDS, type NotificationKind } from "./types.js";

export interface CollectedMessage {
  id: string;
  title: string;
  body: string;
  open: "home" | "following" | "downloads";
}

export interface PushCollectorDeps {
  database: AppDatabase | undefined;
  store: NotificationStore;
  access: AccessDeps;
  language: (userId: string) => string;
  now: () => number;
  timeZone: () => string;
  restricted: () => boolean;
}

interface Candidate {
  id: string;
  kind: string;
  created_at: string;
}

interface DeliveryEvent {
  owner: string;
  kind: string;
  subject: string;
}

const TEST_TTL_MS = 60_000;
export const COLLECT_LIMIT = 5;
const timestamp = (value: number) => new Date(value).toISOString();
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const openFor = (kind: NotificationKind, detail: DestinationRow["detail"]): CollectedMessage["open"] => {
  if (detail === "plain") return "home";
  if (kind.startsWith("episode.") || kind === "follow.attention") return "following";
  if (kind.startsWith("download.") || kind.startsWith("queue.")) return "downloads";
  return "home";
};

export class PushCollector {
  private readonly deps: PushCollectorDeps;
  private readonly tests = new Map<string, number>();
  private chain: Promise<unknown> = Promise.resolve();

  constructor(deps: PushCollectorDeps) {
    this.deps = deps;
  }

  collect(destination: DestinationRow): Promise<CollectedMessage | null> {
    const run = this.chain.then(() => this.collectOne(destination));
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** Everything waiting for this browser, oldest first, at most `limit` batches. A wake that found
   *  nothing to collect (another profile on screen, an expired cookie, a failed fetch) leaves its
   *  batch behind, and the next wake must catch up rather than stay one message behind. */
  async collectAll(destination: DestinationRow, limit = COLLECT_LIMIT): Promise<CollectedMessage[]> {
    const messages: CollectedMessage[] = [];
    while (messages.length < limit) {
      const message = await this.collect(destination);
      if (!message) break;
      messages.push(message);
    }
    return messages;
  }

  queueTest(destinationId: string): void {
    this.tests.set(destinationId, this.deps.now() + TEST_TTL_MS);
  }

  private async collectOne(destination: DestinationRow): Promise<CollectedMessage | null> {
    const database = this.deps.database;
    if (!database || this.deps.restricted()) return null;

    const testAt = this.tests.get(destination.id);
    if (testAt !== undefined) {
      this.tests.delete(destination.id);
      if (testAt >= this.deps.now()) {
        return {
          id: `test-${crypto.randomUUID()}`,
          title: "Stremio Offline",
          body: textFor("notify.test", this.deps.language(destination.owner)),
          open: "home",
        };
      }
    }

    const now = this.deps.now();
    const candidates = await database.all<Candidate>(
      "SELECT id, kind, created_at FROM notification_deliveries WHERE destination = ? AND state IN ('dispatching', 'awaiting_collection') AND created_at >= ? ORDER BY created_at, id",
      [destination.id, timestamp(now - EXPIRE_MS)],
    );
    for (const candidate of candidates) {
      if (!NOTIFICATION_KINDS.includes(candidate.kind as NotificationKind)) {
        await this.drop(database, candidate.id, now);
        continue;
      }
      const kind = candidate.kind as NotificationKind;
      const rows = await database.all<DeliveryEvent>(
        "SELECT e.owner, e.kind, e.subject FROM notification_delivery_events de JOIN notification_events e ON e.id = de.event_id WHERE de.delivery_id = ? ORDER BY e.created_at",
        [candidate.id],
      );
      const subjects: Record<string, unknown>[] = [];
      for (const event of rows) {
        if (!NOTIFICATION_KINDS.includes(event.kind as NotificationKind)) continue;
        let subject: unknown;
        try {
          subject = JSON.parse(event.subject);
        } catch {
          continue;
        }
        if (isObject(subject) && eventAllowed(
          event.owner,
          event.kind as NotificationKind,
          subject,
          this.deps.access,
        )) {
          subjects.push(subject);
        }
      }
      if (subjects.length === 0) {
        await this.drop(database, candidate.id, now);
        continue;
      }

      if (!URGENT_KINDS.has(kind)) {
        const until = quietUntil(
          now,
          this.deps.access.prefsFor(destination.owner).quiet,
          this.deps.timeZone(),
        );
        if (until !== undefined) {
          await database.run(
            "UPDATE notification_deliveries SET state = 'waiting', due_at = ?, updated_at = ? WHERE id = ? AND state IN ('dispatching', 'awaiting_collection')",
            [timestamp(until), timestamp(now), candidate.id],
          );
          continue;
        }
      }

      const rendered = renderMessage(
        kind,
        subjects,
        destination.detail,
        this.deps.language(destination.owner),
      );
      const changed = await database.run(
        "UPDATE notification_deliveries SET state = 'sent', dispatched_at = COALESCE(dispatched_at, ?), updated_at = ? WHERE id = ? AND state IN ('dispatching', 'awaiting_collection')",
        [timestamp(now), timestamp(now), candidate.id],
      );
      if (changed.changes === 1) {
        return {
          id: candidate.id,
          title: rendered.title,
          body: rendered.body,
          open: openFor(kind, destination.detail),
        };
      }
    }
    return null;
  }

  private async drop(database: AppDatabase, id: string, now: number): Promise<void> {
    await database.run(
      "UPDATE notification_deliveries SET state = 'dropped', updated_at = ? WHERE id = ? AND state IN ('dispatching', 'awaiting_collection')",
      [timestamp(now), id],
    );
  }
}
