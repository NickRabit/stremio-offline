import { randomUUID } from "node:crypto";
import { DOWNLOAD_WINDOW_TIME } from "../download-window.js";
import type { AppDatabase, Statement } from "../storage/app-database.js";
import { quietUntil } from "./quiet-hours.js";
import {
  ADMIN_KINDS,
  NOTIFICATION_KINDS,
  URGENT_KINDS,
  defaultPrefs,
  type NotificationKind,
  type NotificationPrefs,
  type NotificationRecipient,
  type QuietHours,
} from "./types.js";

export interface NotificationStoreDeps {
  database: AppDatabase | undefined;
  users: () => readonly NotificationRecipient[];
  now: () => number;
  timeZone: () => string;
  newId?: () => string;
}

export interface NotificationEventInput {
  kind: NotificationKind;
  recipient: string;
  dedupeKey: string;
  subject: Record<string, unknown>;
}

export interface DestinationView {
  id: string;
  kind: string;
  detail: "titles" | "plain";
  disabledReason: string | null;
  createdAt: string;
}

export interface DestinationRow {
  id: string;
  owner: string;
  kind: string;
  detail: "titles" | "plain";
  topic: string | null;
  endpoint: string | null;
  data: string | null;
  disabledReason: string | null;
}

export const FOLD_MS = 2 * 60_000;
export const RETENTION_MS = 30 * 24 * 60 * 60_000;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const quietHours = (value: unknown): QuietHours | null => {
  if (!isObject(value)) return null;
  const { from, to } = value;
  return typeof from === "string"
    && typeof to === "string"
    && DOWNLOAD_WINDOW_TIME.test(from)
    && DOWNLOAD_WINDOW_TIME.test(to)
    && from !== to
    ? { from, to }
    : null;
};

const normalizedPrefs = (value: unknown, admin: boolean): NotificationPrefs => {
  const prefs = defaultPrefs(admin);
  if (!isObject(value)) return prefs;
  if (isObject(value.events)) {
    for (const kind of NOTIFICATION_KINDS) {
      if (ADMIN_KINDS.has(kind) && !admin) continue;
      const enabled = value.events[kind];
      if (typeof enabled === "boolean") prefs.events[kind] = enabled;
    }
  }
  prefs.allAccounts = admin && value.allAccounts === true;
  prefs.quiet = quietHours(value.quiet);
  return prefs;
};

const copyPrefs = (prefs: NotificationPrefs): NotificationPrefs => ({
  events: { ...prefs.events },
  allAccounts: prefs.allAccounts,
  quiet: prefs.quiet ? { ...prefs.quiet } : null,
});

export class NotificationStore {
  private readonly database: AppDatabase | undefined;
  private readonly users: () => readonly NotificationRecipient[];
  private readonly now: () => number;
  private readonly timeZone: () => string;
  private readonly newId: () => string;
  private readonly storedPrefs = new Map<string, unknown>();
  private readonly destinations = new Map<string, DestinationView[]>();
  private haltAt: string | undefined;

  constructor(deps: NotificationStoreDeps) {
    this.database = deps.database;
    this.users = deps.users;
    this.now = deps.now;
    this.timeZone = deps.timeZone;
    this.newId = deps.newId ?? randomUUID;
  }

  get available(): boolean {
    return this.database !== undefined;
  }

  async load(): Promise<void> {
    this.storedPrefs.clear();
    this.destinations.clear();
    this.haltAt = undefined;
    if (!this.database) return;
    const [prefs, destinations, halt] = await Promise.all([
      this.database.all<{ owner: string; data: string }>("SELECT owner, data FROM notification_prefs"),
      this.database.all<{
        id: string;
        owner: string;
        kind: string;
        detail: "titles" | "plain";
        disabled_reason: string | null;
        created_at: string;
      }>("SELECT id, owner, kind, detail, disabled_reason, created_at FROM notification_destinations"),
      this.database.get<{ started_at: string }>("SELECT started_at FROM notification_halt WHERE id = 1"),
    ]);
    for (const row of prefs) {
      try {
        this.storedPrefs.set(row.owner, JSON.parse(row.data));
      } catch {
        this.storedPrefs.set(row.owner, undefined);
      }
    }
    for (const row of destinations) {
      const list = this.destinations.get(row.owner) ?? [];
      list.push({
        id: row.id,
        kind: row.kind,
        detail: row.detail,
        disabledReason: row.disabled_reason,
        createdAt: row.created_at,
      });
      this.destinations.set(row.owner, list);
    }
    this.haltAt = halt?.started_at;
  }

  haltStartedAt(): string | undefined {
    return this.haltAt;
  }

  setHaltStartedAt(value: string | undefined): void {
    this.haltAt = value;
  }

  prefsFor(userId: string): NotificationPrefs {
    const admin = this.users().find((user) => user.id === userId)?.role === "admin";
    return normalizedPrefs(this.storedPrefs.get(userId), admin);
  }

  releaseSince(userId: string): string | undefined {
    const stored = this.storedPrefs.get(userId);
    return isObject(stored) && typeof stored.releaseSince === "string" ? stored.releaseSince : undefined;
  }

  async savePrefs(userId: string, next: NotificationPrefs): Promise<NotificationPrefs> {
    const admin = this.users().find((user) => user.id === userId)?.role === "admin";
    const normalized = normalizedPrefs(next, admin);
    const stored = this.storedPrefs.get(userId);
    const storedEvents = isObject(stored) && isObject(stored.events) ? stored.events : undefined;
    const storedReleaseWanted = this.storedPrefs.has(userId)
      ? storedEvents?.["episode.released"] !== false
      : false;
    const releaseWanted = normalized.events["episode.released"];
    const releaseSince = this.releaseSince(userId);
    const startsReleases = releaseWanted && !storedReleaseWanted;
    if (JSON.stringify(normalized) === JSON.stringify(this.prefsFor(userId)) && !startsReleases) return normalized;
    if (!this.database) return normalized;
    const data = {
      ...normalized,
      ...(releaseSince || startsReleases ? { releaseSince: startsReleases ? new Date(this.now()).toISOString() : releaseSince } : {}),
    };
    await this.database.run(
      "INSERT INTO notification_prefs (owner, data, updated_at) VALUES (?, ?, ?) ON CONFLICT(owner) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at",
      [userId, JSON.stringify(data), new Date(this.now()).toISOString()],
    );
    this.storedPrefs.set(userId, data);
    return copyPrefs(normalized);
  }

  /** Called on the transition to having an active destination: announcements start now. */
  async markReleaseWanted(userId: string): Promise<void> {
    const since = new Date(this.now()).toISOString();
    if (!this.database || this.releaseSince(userId) === since) return;
    const data = { ...this.prefsFor(userId), releaseSince: since };
    await this.database.run(
      "INSERT INTO notification_prefs (owner, data, updated_at) VALUES (?, ?, ?) ON CONFLICT(owner) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at",
      [userId, JSON.stringify(data), new Date(this.now()).toISOString()],
    );
    this.storedPrefs.set(userId, data);
  }

  destinationsFor(userId: string): DestinationView[] {
    return (this.destinations.get(userId) ?? []).map((destination) => ({ ...destination }));
  }

  async destinationRow(id: string): Promise<DestinationRow | undefined> {
    return await this.database?.get<DestinationRow>(
      "SELECT id, owner, kind, detail, topic, endpoint, data, disabled_reason AS disabledReason FROM notification_destinations WHERE id = ?",
      [id],
    );
  }

  async disableDestination(id: string, reason: string): Promise<void> {
    if (!this.database) return;
    const updatedAt = new Date(this.now()).toISOString();
    await this.database.batch([
      {
        sql: "UPDATE notification_destinations SET disabled_reason = ? WHERE id = ?",
        params: [reason, id],
      },
      {
        sql: "UPDATE notification_deliveries SET state = 'dropped', updated_at = ? WHERE destination = ? AND state IN ('waiting', 'dispatching')",
        params: [updatedAt, id],
      },
    ]);
    for (const destinations of this.destinations.values()) {
      const index = destinations.findIndex((destination) => destination.id === id);
      if (index >= 0) destinations[index] = { ...destinations[index]!, disabledReason: reason };
    }
  }

  async deleteDestination(id: string): Promise<void> {
    if (!this.database) return;
    await this.database.run("DELETE FROM notification_destinations WHERE id = ?", [id]);
    for (const [owner, destinations] of this.destinations) {
      const remaining = destinations.filter((destination) => destination.id !== id);
      if (remaining.length) this.destinations.set(owner, remaining);
      else this.destinations.delete(owner);
    }
  }

  stage(events: readonly NotificationEventInput[]): Statement[] {
    if (!this.database) return [];
    const users = this.users();
    const statements: Statement[] = [];
    for (const event of events) {
      const recipient = users.find((user) => user.id === event.recipient);
      if (!recipient || recipient.child || recipient.disabled) continue;
      const admin = recipient.role === "admin";
      if (ADMIN_KINDS.has(event.kind) && !admin) continue;
      const prefs = this.prefsFor(recipient.id);
      if (!prefs.events[event.kind]) continue;
      const active = (this.destinations.get(recipient.id) ?? []).filter((destination) => destination.disabledReason === null);
      if (!active.length) continue;

      const now = this.now();
      const due = URGENT_KINDS.has(event.kind)
        ? now
        : Math.max(now + FOLD_MS, quietUntil(now, prefs.quiet, this.timeZone()) ?? 0);
      const createdAt = new Date(now).toISOString();
      const dueAt = new Date(due).toISOString();
      statements.push({
        sql: "INSERT INTO notification_events (id, owner, kind, subject, dedupe_key, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(owner, dedupe_key) DO NOTHING",
        params: [this.newId(), recipient.id, event.kind, JSON.stringify(event.subject), event.dedupeKey, createdAt],
      });
      for (const destination of active) {
        statements.push({
          sql: "INSERT INTO notification_deliveries (id, destination, kind, created_at, due_at, attempts, state, updated_at) SELECT ?, ?, ?, ?, ?, 0, 'waiting', ? WHERE NOT EXISTS (SELECT 1 FROM notification_deliveries WHERE destination = ? AND kind = ? AND state = 'waiting' AND attempts = 0)",
          params: [this.newId(), destination.id, event.kind, createdAt, dueAt, createdAt, destination.id, event.kind],
        });
        statements.push({
          sql: "INSERT OR IGNORE INTO notification_delivery_events (delivery_id, event_id) SELECT d.id, e.id FROM notification_deliveries d, notification_events e WHERE d.destination = ? AND d.kind = ? AND d.state = 'waiting' AND d.attempts = 0 AND e.owner = ? AND e.dedupe_key = ? AND NOT EXISTS (SELECT 1 FROM notification_delivery_events x JOIN notification_deliveries y ON y.id = x.delivery_id WHERE x.event_id = e.id AND y.destination = d.destination)",
          params: [destination.id, event.kind, recipient.id, event.dedupeKey],
        });
      }
    }
    return statements;
  }

  async deleteAccount(userId: string): Promise<void> {
    if (!this.database) return;
    await this.database.batch([
      { sql: "DELETE FROM notification_destinations WHERE owner = ?", params: [userId] },
      { sql: "DELETE FROM notification_events WHERE owner = ?", params: [userId] },
      { sql: "DELETE FROM notification_prefs WHERE owner = ?", params: [userId] },
    ]);
    this.storedPrefs.delete(userId);
    this.destinations.delete(userId);
  }

  async prune(): Promise<void> {
    if (!this.database) return;
    const cutoff = new Date(this.now() - RETENTION_MS).toISOString();
    await this.database.batch([
      {
        sql: "DELETE FROM notification_deliveries WHERE state IN ('sent','dropped') AND updated_at < ?",
        params: [cutoff],
      },
      {
        sql: "DELETE FROM notification_events WHERE created_at < ? AND id NOT IN (SELECT event_id FROM notification_delivery_events)",
        params: [cutoff],
      },
    ]);
  }
}
