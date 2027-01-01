import { createHash, randomUUID } from "node:crypto";
import { AppError } from "../errors.js";
import { DOWNLOAD_WINDOW_TIME } from "../download-window.js";
import type { AppDatabase, Statement } from "../storage/app-database.js";
import { quietUntil } from "./quiet-hours.js";
import { ntfyTopic } from "./ntfy.js";
import {
  ADMIN_KINDS,
  ALWAYS_ON_KINDS,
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
  topic: string | null;
  endpointId?: string;
  disabledReason: string | null;
  createdAt: string;
}

export interface NtfyChannel {
  enabled: boolean;
  server: string;
  allowLan: boolean;
  token: string;
}

export interface NtfyChannelView {
  enabled: boolean;
  server: string;
  allowLan: boolean;
  tokenSet: boolean;
}

export interface PushChannel {
  enabled: boolean;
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

/** After a message goes out, later events of its kind to the same destination wait this long together. */
export const FOLD_MS = 2 * 60_000;
export const RETENTION_MS = 30 * 24 * 60 * 60_000;

const defaultNtfyChannel = (): NtfyChannel => ({
  enabled: false,
  server: "",
  allowLan: false,
  token: "",
});

const defaultPushChannel = (): PushChannel => ({ enabled: true });

export const endpointId = (endpoint: string): string =>
  createHash("sha256").update(endpoint).digest("hex").slice(0, 32);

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
  if (admin) {
    for (const kind of ALWAYS_ON_KINDS) prefs.events[kind] = true;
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

const copyDestination = (destination: DestinationView): DestinationView => ({ ...destination });

const ntfyChannelFrom = (value: unknown): NtfyChannel => {
  const channel = defaultNtfyChannel();
  if (!isObject(value)) return channel;
  if (typeof value.enabled === "boolean") channel.enabled = value.enabled;
  if (typeof value.server === "string") channel.server = value.server;
  if (typeof value.allowLan === "boolean") channel.allowLan = value.allowLan;
  if (typeof value.token === "string") channel.token = value.token;
  return channel;
};

export const serverOrigin = (server: string): string => {
  if (server === "") return "";
  try { return new URL(server).origin; } catch { return server; }
};

export class NotificationStore {
  private readonly database: AppDatabase | undefined;
  private readonly users: () => readonly NotificationRecipient[];
  private readonly now: () => number;
  private readonly timeZone: () => string;
  private readonly newId: () => string;
  private readonly storedPrefs = new Map<string, unknown>();
  private readonly destinations = new Map<string, DestinationView[]>();
  private ntfy = defaultNtfyChannel();
  private push = defaultPushChannel();
  private ntfyChain: Promise<unknown> = Promise.resolve();
  private pushChain: Promise<unknown> = Promise.resolve();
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
    this.ntfy = defaultNtfyChannel();
    this.push = defaultPushChannel();
    this.haltAt = undefined;
    if (!this.database) return;
    const [prefs, destinations, channels, halt] = await Promise.all([
      this.database.all<{ owner: string; data: string }>("SELECT owner, data FROM notification_prefs"),
      this.database.all<{
        id: string;
        owner: string;
        kind: string;
        detail: "titles" | "plain";
        topic: string | null;
        endpoint: string | null;
        disabled_reason: string | null;
        created_at: string;
      }>("SELECT id, owner, kind, detail, topic, endpoint, disabled_reason, created_at FROM notification_destinations"),
      this.database.all<{ kind: string; data: string }>("SELECT kind, data FROM notification_channels WHERE kind IN ('ntfy', 'push')"),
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
        topic: row.topic,
        ...(row.kind === "push" && row.endpoint ? { endpointId: endpointId(row.endpoint) } : {}),
        disabledReason: row.disabled_reason,
        createdAt: row.created_at,
      });
      this.destinations.set(row.owner, list);
    }
    for (const channel of channels) {
      try {
        const data: unknown = JSON.parse(channel.data);
        if (channel.kind === "ntfy") this.ntfy = ntfyChannelFrom(data);
        else if (channel.kind === "push" && isObject(data) && typeof data.enabled === "boolean") {
          this.push = { enabled: data.enabled };
        }
      } catch {
        if (channel.kind === "ntfy") this.ntfy = defaultNtfyChannel();
        else this.push = defaultPushChannel();
      }
    }
    this.haltAt = halt?.started_at;
  }

  ntfyChannel(): NtfyChannel {
    return { ...this.ntfy };
  }

  pushChannel(): PushChannel {
    return { ...this.push };
  }

  channelsView(): { ntfy: boolean; push: boolean } {
    return {
      ntfy: this.ntfy.enabled && this.ntfy.server !== "",
      push: this.push.enabled,
    };
  }

  savePushChannel(enabled: boolean): Promise<{ enabled: boolean }> {
    const run = this.pushChain.then(async () => {
      if (this.push.enabled !== enabled && this.database) {
        await this.database.run(
          "INSERT INTO notification_channels (kind, data, updated_at) VALUES ('push', ?, ?) ON CONFLICT(kind) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at",
          [JSON.stringify({ enabled }), new Date(this.now()).toISOString()],
        );
        this.push = { enabled };
      }
      return { ...this.push };
    });
    this.pushChain = run.catch(() => undefined);
    return run;
  }

  /** A token belongs to the server it was entered for: moving to another origin drops it in the
   *  same write, unless the same patch brings a new one. A new path on the same origin keeps it.
   *  `expectedOrigin` is the origin the caller saw; a server changed since then refuses the write.
   *  Changes run one after another, each reading what the previous one stored. `stage` gives
   *  statements written in the same batch, only when the channel really changes; it sees the
   *  stored channel before and after. */
  saveNtfyChannel(
    patch: Partial<NtfyChannel>,
    options: {
      expectedOrigin?: string;
      stage?: (before: NtfyChannel, after: NtfyChannel) => Statement[];
    } = {},
  ): Promise<NtfyChannelView> {
    const run = this.ntfyChain.then(async () => {
      const current = this.ntfy;
      if (options.expectedOrigin !== undefined && serverOrigin(current.server) !== options.expectedOrigin) {
        throw new AppError(
          "The ntfy server was changed in the meantime. Check the address and enter the token again.",
          "err.ntfyServerChanged",
          409,
        );
      }
      const next = { ...current, ...patch };
      if (patch.token === undefined && current.server !== "" && serverOrigin(next.server) !== serverOrigin(current.server)) {
        next.token = "";
      }
      if (JSON.stringify(next) !== JSON.stringify(current) && this.database) {
        const write: Statement = {
          sql: "INSERT INTO notification_channels (kind, data, updated_at) VALUES ('ntfy', ?, ?) ON CONFLICT(kind) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at",
          params: [JSON.stringify(next), new Date(this.now()).toISOString()],
        };
        const alongside = options.stage?.({ ...current }, { ...next }) ?? [];
        if (alongside.length) await this.database.batch([write, ...alongside]);
        else await this.database.run(write.sql, write.params);
        this.ntfy = next;
      }
      return {
        enabled: this.ntfy.enabled,
        server: this.ntfy.server,
        allowLan: this.ntfy.allowLan,
        tokenSet: this.ntfy.token !== "",
      };
    });
    this.ntfyChain = run.catch(() => undefined);
    return run;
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
    return (this.destinations.get(userId) ?? []).map(copyDestination);
  }

  ownedDestination(owner: string, id: string): DestinationView | undefined {
    const destination = (this.destinations.get(owner) ?? []).find((candidate) => candidate.id === id);
    return destination ? copyDestination(destination) : undefined;
  }

  /** `stage` gives statements written in the same batch when an existing topic is replaced. */
  async createOrRegenerateNtfy(owner: string, stage?: () => Statement[]): Promise<DestinationView> {
    if (!this.database) throw new Error("Notification storage is unavailable.");
    const existing = (this.destinations.get(owner) ?? []).find((destination) => destination.kind === "ntfy");
    const activeBefore = (this.destinations.get(owner) ?? [])
      .some((destination) => destination.disabledReason === null);
    const topic = ntfyTopic();
    const updatedAt = new Date(this.now()).toISOString();
    let view: DestinationView;

    if (existing) {
      await this.database.batch([
        {
          sql: "UPDATE notification_destinations SET topic = ?, disabled_reason = NULL WHERE id = ? AND owner = ?",
          params: [topic, existing.id, owner],
        },
        {
          sql: "UPDATE notification_deliveries SET state = 'dropped', updated_at = ? WHERE destination = ? AND state = 'waiting'",
          params: [updatedAt, existing.id],
        },
        ...(stage?.() ?? []),
      ]);
      view = { ...existing, topic, disabledReason: null };
      const destinations = this.destinations.get(owner)!;
      destinations[destinations.indexOf(existing)] = view;
    } else {
      view = {
        id: this.newId(),
        kind: "ntfy",
        detail: this.users().some((user) => user.child) ? "plain" : "titles",
        topic,
        disabledReason: null,
        createdAt: updatedAt,
      };
      await this.database.run(
        "INSERT INTO notification_destinations (id, owner, kind, detail, topic, disabled_reason, created_at) VALUES (?, ?, 'ntfy', ?, ?, NULL, ?)",
        [view.id, owner, view.detail, topic, updatedAt],
      );
      const destinations = this.destinations.get(owner) ?? [];
      destinations.push(view);
      this.destinations.set(owner, destinations);
    }

    if (!activeBefore) await this.markReleaseWanted(owner);
    return copyDestination(view);
  }

  async savePushSubscription(
    owner: string,
    input: {
      endpoint: string;
      p256dh: string;
      auth: string;
      origin: string;
      detail?: "titles" | "plain";
      previousEndpoint?: string;
    },
  ): Promise<DestinationView> {
    if (!this.database) throw new Error("Notification storage is unavailable.");
    const same = await this.database.get<DestinationRow & { createdAt: string }>(
      "SELECT id, owner, kind, detail, topic, endpoint, data, disabled_reason AS disabledReason, created_at AS createdAt FROM notification_destinations WHERE kind = 'push' AND endpoint = ?",
      [input.endpoint],
    );
    const previousEndpoint = input.previousEndpoint && input.previousEndpoint !== input.endpoint
      ? input.previousEndpoint
      : undefined;
    const previous = previousEndpoint
      ? await this.database.get<DestinationRow>(
          "SELECT id, owner, kind, detail, topic, endpoint, data, disabled_reason AS disabledReason FROM notification_destinations WHERE kind = 'push' AND endpoint = ? AND owner = ?",
          [previousEndpoint, owner],
        )
      : undefined;
    const activeBefore = (this.destinations.get(owner) ?? [])
      .some((destination) => destination.disabledReason === null);
    const detail = input.detail
      ?? previous?.detail
      ?? (same?.owner === owner ? same.detail : undefined)
      ?? (this.users().some((user) => user.child) ? "plain" : "titles");
    const updatedAt = new Date(this.now()).toISOString();
    const statements: Statement[] = [];
    if (previous) {
      statements.push({
        sql: "DELETE FROM notification_destinations WHERE id = ? AND owner = ?",
        params: [previous.id, owner],
      });
    }
    let view: DestinationView;
    if (same?.owner === owner) {
      statements.push({
        sql: "UPDATE notification_destinations SET data = ?, detail = ? WHERE id = ? AND owner = ?",
        params: [JSON.stringify({ p256dh: input.p256dh, auth: input.auth, origin: input.origin }), detail, same.id, owner],
      });
      view = {
        id: same.id,
        kind: "push",
        detail,
        topic: null,
        endpointId: endpointId(input.endpoint),
        disabledReason: same.disabledReason,
        createdAt: same.createdAt,
      };
    } else {
      if (same) {
        statements.push({
          sql: "DELETE FROM notification_destinations WHERE id = ?",
          params: [same.id],
        });
      }
      view = {
        id: this.newId(),
        kind: "push",
        detail,
        topic: null,
        endpointId: endpointId(input.endpoint),
        disabledReason: null,
        createdAt: updatedAt,
      };
      statements.push({
        sql: "INSERT INTO notification_destinations (id, owner, kind, detail, topic, endpoint, data, disabled_reason, created_at) VALUES (?, ?, 'push', ?, NULL, ?, ?, NULL, ?)",
        params: [
          view.id,
          owner,
          detail,
          input.endpoint,
          JSON.stringify({ p256dh: input.p256dh, auth: input.auth, origin: input.origin }),
          updatedAt,
        ],
      });
    }
    await this.database.batch(statements);

    for (const id of [previous?.id, same?.id].filter((value): value is string => Boolean(value))) {
      for (const [destinationOwner, destinations] of this.destinations) {
        const remaining = destinations.filter((destination) => destination.id !== id);
        if (remaining.length) this.destinations.set(destinationOwner, remaining);
        else this.destinations.delete(destinationOwner);
      }
    }
    const destinations = this.destinations.get(owner) ?? [];
    destinations.push(view);
    this.destinations.set(owner, destinations);
    if (!activeBefore) await this.markReleaseWanted(owner);
    return copyDestination(view);
  }

  async pushDestinationByEndpoint(endpoint: string): Promise<DestinationRow | undefined> {
    return await this.database?.get<DestinationRow>(
      "SELECT id, owner, kind, detail, topic, endpoint, data, disabled_reason AS disabledReason FROM notification_destinations WHERE kind = 'push' AND endpoint = ?",
      [endpoint],
    );
  }

  async removePushEndpoint(owner: string, endpoint: string): Promise<boolean> {
    if (!this.database) return false;
    // The destinations sit in memory: an endpoint that is already gone costs no query.
    const id = endpointId(endpoint);
    const row = (this.destinations.get(owner) ?? []).find((destination) => destination.kind === "push" && destination.endpointId === id);
    if (!row) return false;
    await this.deleteDestination(row.id);
    return true;
  }

  /** `keep` is the endpoint of the browser that asked to sign the others out. */
  async removePushDestinations(owner: string, keep?: string): Promise<void> {
    if (!this.database) return;
    const kept = keep ? endpointId(keep) : undefined;
    const removed = (destination: DestinationView) => destination.kind === "push" && destination.endpointId !== kept;
    // Nothing to forget means nothing written: a sign-out must not touch the disk for nothing.
    if (!(this.destinations.get(owner) ?? []).some(removed)) return;
    await this.database.run(
      keep
        ? "DELETE FROM notification_destinations WHERE owner = ? AND kind = 'push' AND (endpoint IS NULL OR endpoint != ?)"
        : "DELETE FROM notification_destinations WHERE owner = ? AND kind = 'push'",
      keep ? [owner, keep] : [owner],
    );
    const remaining = (this.destinations.get(owner) ?? []).filter((destination) => !removed(destination));
    if (remaining.length) this.destinations.set(owner, remaining);
    else this.destinations.delete(owner);
  }

  async setDestinationDetail(
    owner: string,
    id: string,
    detail: "titles" | "plain",
  ): Promise<DestinationView | undefined> {
    const existing = this.ownedDestination(owner, id);
    if (!existing || !this.database) return undefined;
    if (existing.detail === detail) return existing;
    const changed = await this.database.run(
      "UPDATE notification_destinations SET detail = ? WHERE id = ? AND owner = ?",
      [detail, id, owner],
    );
    if (changed.changes === 0) return undefined;
    const destinations = this.destinations.get(owner)!;
    const index = destinations.findIndex((destination) => destination.id === id)!;
    const view = { ...existing, detail };
    destinations[index] = view;
    return copyDestination(view);
  }

  /** `stage` gives statements written in the same batch as the deletion; it is passed the
   *  destination being deleted so it can leave that one out. */
  async removeDestination(
    owner: string,
    id: string,
    stage?: (deleted: ReadonlySet<string>) => Statement[],
  ): Promise<void> {
    if (!this.ownedDestination(owner, id)) return;
    await this.deleteDestination(id, stage?.(new Set([id])) ?? []);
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

  async deleteDestination(id: string, alongside: Statement[] = []): Promise<void> {
    if (!this.database) return;
    if (alongside.length) {
      await this.database.batch([
        { sql: "DELETE FROM notification_destinations WHERE id = ?", params: [id] },
        ...alongside,
      ]);
    } else {
      await this.database.run("DELETE FROM notification_destinations WHERE id = ?", [id]);
    }
    for (const [owner, destinations] of this.destinations) {
      const remaining = destinations.filter((destination) => destination.id !== id);
      if (remaining.length) this.destinations.set(owner, remaining);
      else this.destinations.delete(owner);
    }
  }

  stage(
    events: readonly NotificationEventInput[],
    options: { skipDestinations?: ReadonlySet<string> } = {},
  ): Statement[] {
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
      const active = (this.destinations.get(recipient.id) ?? []).filter((destination) =>
        destination.disabledReason === null && !options.skipDestinations?.has(destination.id));
      if (!active.length) continue;

      const now = this.now();
      const urgent = URGENT_KINDS.has(event.kind);
      const due = urgent ? now : Math.max(now, quietUntil(now, prefs.quiet, this.timeZone()) ?? 0);
      const createdAt = new Date(now).toISOString();
      const dueAt = new Date(due).toISOString();
      // The cap keeps a clock that was set back from holding messages until the old time returns.
      const foldCap = new Date(urgent ? now : now + FOLD_MS).toISOString();
      statements.push({
        sql: "INSERT INTO notification_events (id, owner, kind, subject, dedupe_key, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(owner, dedupe_key) DO NOTHING",
        params: [this.newId(), recipient.id, event.kind, JSON.stringify(event.subject), event.dedupeKey, createdAt],
      });
      for (const destination of active) {
        statements.push({
          sql: "INSERT INTO notification_deliveries (id, destination, kind, created_at, due_at, attempts, state, updated_at) SELECT ?, ?, ?, ?, MAX(?, COALESCE(MIN(?, (SELECT strftime('%Y-%m-%dT%H:%M:%fZ', MAX(COALESCE(dispatched_at, updated_at)), ?) FROM notification_deliveries WHERE destination = ? AND kind = ? AND attempts > 0)), '')), 0, 'waiting', ? WHERE NOT EXISTS (SELECT 1 FROM notification_deliveries WHERE destination = ? AND kind = ? AND state = 'waiting' AND attempts = 0)",
          params: [
            this.newId(), destination.id, event.kind, createdAt,
            dueAt, foldCap, `+${FOLD_MS / 1000} seconds`, destination.id, event.kind,
            createdAt, destination.id, event.kind,
          ],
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
