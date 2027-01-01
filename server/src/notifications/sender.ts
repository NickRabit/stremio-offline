import type { AppDatabase } from "../storage/app-database.js";
import { log } from "../logger.js";
import type { AccessDeps } from "./access.js";
import { eventAllowed } from "./access.js";
import { quietUntil } from "./quiet-hours.js";
import { renderMessage } from "./render.js";
import type { DestinationRow, NotificationStore } from "./store.js";
import {
  NOTIFICATION_KINDS,
  URGENT_KINDS,
  type NotificationKind,
} from "./types.js";

export interface OutgoingMessage {
  title: string;
  body: string;
  kind: NotificationKind;
  urgent: boolean;
  deliveryId: string;
}

export type TransportResult =
  | { ok: true }
  | { ok: false; retry: boolean; retryAfterMs?: number; gone?: "disable" | "delete"; reason: string };

export interface NotificationTransport {
  readonly wake?: boolean;
  send(destination: DestinationRow, message: OutgoingMessage): Promise<TransportResult>;
}

export interface NotificationSenderDeps {
  database: AppDatabase | undefined;
  store: NotificationStore;
  access: AccessDeps;
  language: (userId: string) => string;
  transports: Partial<Record<string, NotificationTransport>>;
  now: () => number;
  timeZone: () => string;
  restricted: () => boolean;
  intervalMs?: number;
  newId?: () => string;
}

export const RETRY_MS = [60_000, 5 * 60_000, 30 * 60_000];
export const EXPIRE_MS = 24 * 60 * 60_000;
export const HOURLY_CAP = 20;

const HOUR_MS = 60 * 60_000;
const DEFAULT_INTERVAL_MS = 15_000;
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);
const timestamp = (value: number) => new Date(value).toISOString();

const STOP_GRACE_MS = 1_000;

// An event can join a batch until its first attempt. One that came after the batch was read would
// be marked as delivered without being in the message, so the batch then waits for the next pass.
const SAME_EVENTS = " AND (SELECT COUNT(*) FROM notification_delivery_events de JOIN notification_events e ON e.id = de.event_id WHERE de.delivery_id = notification_deliveries.id) = ?";

interface DueDelivery {
  id: string;
  destination: string;
  kind: string;
  created_at: string;
  due_at: string;
  attempts: number;
}

interface DeliveryEvent {
  owner: string;
  kind: string;
  subject: string;
}

export class NotificationSender {
  private readonly deps: NotificationSenderDeps;
  private readonly intervalMs: number;
  private readonly newId: () => string;
  private timer: ReturnType<typeof setInterval> | undefined;
  private running: Promise<void> | undefined;
  private stopping = false;

  constructor(deps: NotificationSenderDeps) {
    this.deps = deps;
    this.intervalMs = deps.intervalMs ?? DEFAULT_INTERVAL_MS;
    this.newId = deps.newId ?? (() => crypto.randomUUID());
  }

  start(): void {
    if (this.timer || !this.deps.database) return;
    this.stopping = false;
    this.timer = setInterval(() => {
      void this.runOnce().catch((error) => {
        log("WARN", "Notification sender pass failed", { reason: messageOf(error) });
      });
    }, this.intervalMs);
    this.timer.unref?.();
  }

  /** Waits for the message on its way, not for the rest of the pass, and not for long: a shutdown
   *  has a few seconds in all, and what was not sent waits in the database for the next start. */
  async stop(graceMs = STOP_GRACE_MS): Promise<void> {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    if (!this.running) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      this.running.catch(() => undefined),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, graceMs); }),
    ]);
    clearTimeout(timer);
  }

  async recover(): Promise<void> {
    const database = this.deps.database;
    if (!database) return;
    const now = timestamp(this.deps.now());
    await database.batch([
      {
        sql: "UPDATE notification_deliveries SET state = 'waiting', due_at = ?, updated_at = ? WHERE state = 'dispatching' AND attempts < ?",
        params: [now, now, 1 + RETRY_MS.length],
      },
      {
        sql: "UPDATE notification_deliveries SET state = 'dropped', updated_at = ? WHERE state = 'dispatching' AND attempts >= ?",
        params: [now, 1 + RETRY_MS.length],
      },
    ]);
  }

  runOnce(): Promise<void> {
    if (this.running) return this.running;
    const running = this.run().then(
      () => {
        if (this.running === running) this.running = undefined;
      },
      (error) => {
        if (this.running === running) this.running = undefined;
        throw error;
      },
    );
    this.running = running;
    return running;
  }

  private async run(): Promise<void> {
    const database = this.deps.database;
    if (!database || this.deps.restricted()) return;

    const now = this.deps.now();
    const expired = await database.run(
      "UPDATE notification_deliveries SET state = 'dropped', updated_at = ? WHERE state IN ('waiting', 'dispatching', 'awaiting_collection') AND created_at < ?",
      [timestamp(now), timestamp(now - EXPIRE_MS)],
    );
    if (expired.changes > 0) {
      log("INFO", "Expired notification deliveries", { count: expired.changes });
    }

    const deliveries = await database.all<DueDelivery>(
      "SELECT id, destination, kind, created_at, due_at, attempts FROM notification_deliveries WHERE state = 'waiting' AND due_at <= ? ORDER BY due_at LIMIT 50",
      [timestamp(now)],
    );
    for (const delivery of deliveries) {
      if (this.stopping) return;
      try {
        await this.deliver(database, delivery);
      } catch (error) {
        log("WARN", "Notification delivery failed", {
          delivery: delivery.id,
          reason: messageOf(error),
        });
      }
    }
  }

  private async deliver(database: AppDatabase, delivery: DueDelivery): Promise<void> {
    const row = await this.deps.store.destinationRow(delivery.destination);
    if (!row || row.disabledReason !== null) {
      await this.drop(database, delivery.id);
      return;
    }
    const transport = this.deps.transports[row.kind];
    if (!transport) return;

    const rows = await database.all<DeliveryEvent>(
      "SELECT e.owner, e.kind, e.subject FROM notification_delivery_events de JOIN notification_events e ON e.id = de.event_id WHERE de.delivery_id = ? ORDER BY e.created_at",
      [delivery.id],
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
      if (!isObject(subject)) continue;
      if (eventAllowed(event.owner, event.kind as NotificationKind, subject, this.deps.access)) {
        subjects.push(subject);
      }
    }
    if (subjects.length === 0) {
      await this.drop(database, delivery.id, rows.length);
      return;
    }

    const kind = delivery.kind as NotificationKind;
    const urgent = URGENT_KINDS.has(kind);
    if (!urgent) {
      const until = quietUntil(
        this.deps.now(),
        this.deps.access.prefsFor(row.owner).quiet,
        this.deps.timeZone(),
      );
      if (until !== undefined) {
        await this.reschedule(database, delivery.id, until);
        return;
      }
    }

    if (!urgent) {
      const now = this.deps.now();
      const usage = await database.get<{ n: number; first: string | null }>(
        "SELECT COUNT(*) AS n, MIN(dispatched_at) AS first FROM notification_deliveries WHERE destination = ? AND dispatched_at >= ?",
        [row.id, timestamp(now - HOUR_MS)],
      );
      if ((usage?.n ?? 0) >= HOURLY_CAP && usage?.first) {
        await this.reschedule(database, delivery.id, Date.parse(usage.first) + HOUR_MS);
        return;
      }
    }

    const attemptId = this.newId();
    const attemptedAt = this.deps.now();
    const claimed = await database.run(
      `UPDATE notification_deliveries SET attempts = attempts + 1, attempt_id = ?, updated_at = ?${transport.wake ? ", state = 'dispatching'" : ""} WHERE id = ? AND state = 'waiting'${SAME_EVENTS}`,
      [attemptId, timestamp(attemptedAt), delivery.id, rows.length],
    );
    if (claimed.changes === 0) return;
    const attempts = delivery.attempts + 1;

    const rendered = transport.wake
      ? { title: "", body: "" }
      : renderMessage(kind, subjects, row.detail, this.deps.language(row.owner));
    const message = { ...rendered, kind, urgent, deliveryId: delivery.id };
    let result: TransportResult;
    try {
      result = await transport.send(row, message);
    } catch (error) {
      result = { ok: false, retry: true, reason: messageOf(error) };
    }

    if (result.ok) {
      if (transport.wake) {
        await database.run(
          "UPDATE notification_deliveries SET state = 'awaiting_collection', dispatched_at = ?, updated_at = ? WHERE id = ? AND attempt_id = ? AND state = 'dispatching'",
          [timestamp(this.deps.now()), timestamp(this.deps.now()), delivery.id, attemptId],
        );
        return;
      }
      await database.run(
        "UPDATE notification_deliveries SET state = 'sent', dispatched_at = ?, updated_at = ? WHERE id = ? AND attempt_id = ?",
        [timestamp(this.deps.now()), timestamp(this.deps.now()), delivery.id, attemptId],
      );
      return;
    }
    if (result.gone === "disable") {
      await this.deps.store.disableDestination(row.id, result.reason);
      return;
    }
    if (result.gone === "delete") {
      await this.deps.store.deleteDestination(row.id);
      return;
    }
    if (result.retry && attempts < 1 + RETRY_MS.length) {
      const retryAfter = Number.isFinite(result.retryAfterMs) ? result.retryAfterMs! : 0;
      const guard = transport.wake ? " AND state = 'dispatching'" : "";
      const state = transport.wake ? ", state = 'waiting'" : "";
      await database.run(
        `UPDATE notification_deliveries SET due_at = ?, updated_at = ?${state} WHERE id = ? AND attempt_id = ?${guard}`,
        [timestamp(this.deps.now() + Math.max(RETRY_MS[attempts - 1]!, retryAfter)), timestamp(this.deps.now()), delivery.id, attemptId],
      );
      return;
    }
    const guard = transport.wake ? " AND state = 'dispatching'" : "";
    await database.run(
      `UPDATE notification_deliveries SET state = 'dropped', updated_at = ? WHERE id = ? AND attempt_id = ?${guard}`,
      [timestamp(this.deps.now()), delivery.id, attemptId],
    );
    log("WARN", "Notification delivery dropped", {
      delivery: delivery.id,
      destination: row.id,
      kind: delivery.kind,
      reason: result.reason,
    });
  }

  private async drop(database: AppDatabase, id: string, events?: number): Promise<void> {
    await database.run(
      `UPDATE notification_deliveries SET state = 'dropped', updated_at = ? WHERE id = ? AND state = 'waiting'${events === undefined ? "" : SAME_EVENTS}`,
      [timestamp(this.deps.now()), id, ...(events === undefined ? [] : [events])],
    );
  }

  private async reschedule(database: AppDatabase, id: string, dueAt: number): Promise<void> {
    await database.run(
      "UPDATE notification_deliveries SET due_at = ?, updated_at = ? WHERE id = ? AND state = 'waiting'",
      [timestamp(dueAt), timestamp(this.deps.now()), id],
    );
  }
}
