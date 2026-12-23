import { createHash, randomUUID } from "node:crypto";
import type { ClientAddress } from "./client-address.js";
import { canonicalAddress } from "./client-address.js";
import {
  formatAddressRange,
  hostRange,
  isPrivateAddress,
  lockSource,
  parseAddressRange,
  rangeContains,
  rangesOverlap,
  type AddressRange,
} from "./address-range.js";
import { AppError } from "./errors.js";
import { log } from "./logger.js";
import { StorageError, type AppDatabase, type Statement } from "./storage/app-database.js";
import { normalizeUsername } from "./users.js";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const LOCK_MS = 15 * 60_000;
const ROLLING_MS = HOUR_MS;
const RETENTION_MS = 90 * DAY_MS;
const SOURCE_LIMIT = 20;
const LOCK_LIMIT = 30;
const LOCK_SOURCE_LIMIT = 3;
const BURST_WINDOW_MS = 10 * 60_000;
const BURST_COOLDOWN_MS = HOUR_MS;
const RULE_LIMIT = 1_000;
const ALLOW_LIMIT = 256;
const PRUNE_WARNING_INTERVAL_MS = 60_000;
const CONTROL_CHARACTERS = /[\p{Cc}\p{Cf}\u2028\u2029]/gu;
const ACTIVE_BAN = "removed_at IS NULL AND (expires_at IS NULL OR expires_at > ?)";

export type LockKey = { kind: "account"; id: string } | { kind: "name"; name: string };
export type BanVerdict =
  | { banned: false }
  | { banned: true; permanent: true }
  | { banned: true; permanent: false; retryAfterSeconds: number };
export type Crossing =
  | { kind: "ban"; banId: string; address: string; until: number; escalated: boolean }
  | { kind: "burst"; eventId: string; source: string }
  | { kind: "lock"; lockKey: string; until: number };
export type BanDuration = "hour" | "day" | "week" | "permanent";

export interface BanRule {
  id: string;
  kind: "auto" | "manual";
  range: string;
  startedAt: number;
  expiresAt: number | null;
  actor: string | null;
  reason: string | null;
}

export interface AllowEntry {
  id: string;
  range: string;
  createdAt: number;
  actor: string | null;
  seeded: boolean;
}

export interface Actor {
  id: string;
  address: ClientAddress;
}

export class SignInPolicyError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = "SignInPolicyError";
  }
}

export class SignInPolicyRuleError extends AppError {}

export interface PolicyView {
  sourceBan(address: ClientAddress): Promise<BanVerdict>;
  isLocked(key: LockKey): Promise<boolean>;
  recordFailure(input: {
    address: ClientAddress;
    key: LockKey;
  }, extra?: (crossings: Crossing[]) => Statement[] | Promise<Statement[]>): Promise<Crossing[]>;
  issuanceExists(id: string): Promise<boolean>;
  isNewAddress(userId: string, address: string, since: number): Promise<boolean>;
  commit(statements: Statement[]): Promise<void>;
}

interface BanRow {
  id: string;
  kind: "auto" | "manual";
  family: 4 | 6;
  network: string;
  prefix: number;
  started_at: number;
  expires_at: number | null;
  actor: string | null;
  reason: string | null;
}

interface AllowRow {
  id: string;
  family: 4 | 6;
  network: string;
  prefix: number;
  created_at: number;
  actor: string | null;
}

interface CountRow {
  count: number;
}

interface LockCountRow {
  count: number;
  distinctSources: number;
  currentSource: number;
}

const rangeOf = (row: Pick<BanRow | AllowRow, "family" | "network" | "prefix">): AddressRange =>
  ({ family: row.family, network: row.network, prefix: row.prefix });

const banOf = (row: BanRow): BanRule => ({
  id: row.id,
  kind: row.kind,
  range: formatAddressRange(rangeOf(row)),
  startedAt: row.started_at,
  expiresAt: row.expires_at,
  actor: row.actor,
  reason: row.reason,
});

const allowOf = (row: AllowRow): AllowEntry => ({
  id: row.id,
  range: formatAddressRange(rangeOf(row)),
  createdAt: row.created_at,
  actor: row.actor,
  seeded: row.id.startsWith("seed-"),
});

const ruleError = (messageKey: string, message: string, status: number): SignInPolicyRuleError =>
  new SignInPolicyRuleError(message, messageKey, status);

const keyText = (key: LockKey): string => {
  if (key.kind === "account") return `account:${key.id}`;
  const digest = createHash("sha256").update(normalizeUsername(key.name)).digest("hex");
  return `name:${digest}`;
};

// Rows are inserted in time order, so the row id orders them too. The cut-off is the id of the
// (cap+1)-th newest row, found by walking the primary key from the end: it counts rows, not ids,
// so gaps left by ban, lock and unlock deletes never drop a row while the table is under the cap.
const capStatement = (table: string, cap: number): Statement => ({
  sql: `DELETE FROM ${table} WHERE id <= (SELECT id FROM ${table} ORDER BY id DESC LIMIT 1 OFFSET ?)`,
  params: [cap],
});

const pruneFailures = (table: string, since: number): Statement => ({
  sql: `DELETE FROM ${table} WHERE at <= ?`,
  params: [since],
});

export class SignInPolicy {
  private database: AppDatabase | undefined;
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly trusted: () => readonly string[];
  private readonly failureCap: number;
  private queue: Promise<void> = Promise.resolve();
  private lastWarningAt: number | undefined;

  constructor(deps: {
    now(): number;
    newId?(): string;
    trusted?(): readonly string[];
    failureCap?: number;
  }) {
    this.now = deps.now;
    this.newId = deps.newId ?? randomUUID;
    this.trusted = deps.trusted ?? (() => []);
    this.failureCap = deps.failureCap ?? 20_000;
  }

  attachDatabase(database: AppDatabase): void {
    this.database = database;
    void this.prune().catch((error: unknown) => {
      if (error instanceof SignInPolicyError && error.cause instanceof StorageError && error.cause.code === "closed") return;
      this.warnMaintenance(error);
    });
  }

  get available(): boolean {
    return this.database !== undefined;
  }

  async exclusive<T>(run: (view: PolicyView) => Promise<T>): Promise<T> {
    const previous = this.queue;
    let release!: () => void;
    this.queue = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      const database = this.database;
      return await run(database ? this.view(database) : this.unavailableView());
    } catch (error) {
      // Only a storage failure means the policy could not be read or written. Anything else is
      // the caller's own error (a route running its issuance inside this section) and passes
      // through untouched.
      if (error instanceof StorageError) throw new SignInPolicyError("The sign-in policy operation failed.", error);
      throw error;
    } finally {
      release();
    }
  }

  sourceBan(address: ClientAddress): Promise<BanVerdict> {
    return this.exclusive((view) => view.sourceBan(address));
  }

  isLocked(key: LockKey): Promise<boolean> {
    return this.exclusive((view) => view.isLocked(key));
  }

  recordFailure(input: {
    address: ClientAddress;
    key: LockKey;
  }, extra?: (crossings: Crossing[]) => Statement[] | Promise<Statement[]>): Promise<Crossing[]> {
    return this.exclusive((view) => view.recordFailure(input, extra));
  }

  addBan(input: {
    range: string;
    duration: BanDuration;
    reason: string;
    actor: Actor;
  }): Promise<BanRule> {
    return this.exclusive(async () => {
      const database = this.requireDatabase();
      const range = this.validatedRange(input.range);
      this.validateActorAddress(input.actor);
      const actorAddress = input.actor.address.resolved ? input.actor.address.address : "";
      if (rangeContains(range, actorAddress)) {
        throw ruleError("err.signInRuleCoversSelf", "A ban rule cannot cover the address making the request.", 409);
      }
      if (this.overlapsTrusted(range)) {
        throw ruleError("err.signInRuleCoversProxy", "A ban rule cannot cover a trusted proxy address.", 409);
      }
      const allowances = await this.allowRows(database);
      if (allowances.some((entry) => rangesOverlap(range, rangeOf(entry)))) {
        throw ruleError("err.signInRuleCoversException", "A ban rule cannot cover an allow-list entry.", 409);
      }
      const activeManual = await database.get<CountRow>(
        `SELECT COUNT(*) AS count FROM sign_in_bans WHERE kind = 'manual' AND ${ACTIVE_BAN}`,
        [this.now()],
      );
      if ((activeManual?.count ?? 0) >= RULE_LIMIT) {
        throw ruleError("err.signInRuleLimit", "The manual ban limit has been reached.", 409);
      }
      const reason = this.validatedReason(input.reason);
      const startedAt = this.now();
      const id = this.newId();
      const expiresAt = input.duration === "permanent"
        ? null
        : startedAt + (input.duration === "hour" ? HOUR_MS : input.duration === "day" ? DAY_MS : 7 * DAY_MS);
      const rangeText = formatAddressRange(range);
      await database.batch([
        {
          sql: "INSERT INTO sign_in_bans (id, kind, family, network, prefix, started_at, expires_at, actor, reason, removed_at, removed_by) VALUES (?, 'manual', ?, ?, ?, ?, ?, ?, ?, NULL, NULL)",
          params: [id, range.family, range.network, range.prefix, startedAt, expiresAt, input.actor.id, reason],
        },
        this.actionStatement("ban_add", input.actor.id, rangeText, JSON.stringify({ duration: input.duration, reason }), startedAt),
      ]);
      return {
        id,
        kind: "manual",
        range: rangeText,
        startedAt,
        expiresAt,
        actor: input.actor.id,
        reason,
      };
    });
  }

  removeBan(id: string, actorId: string): Promise<{ removed: BanRule; overlapping: BanRule[] } | undefined> {
    return this.exclusive(async () => {
      const database = this.requireDatabase();
      const now = this.now();
      const removedRow = await database.get<BanRow>(
        `SELECT id, kind, family, network, prefix, started_at, expires_at, actor, reason
         FROM sign_in_bans WHERE id = ? AND ${ACTIVE_BAN}`,
        [id, now],
      );
      if (!removedRow) return undefined;
      const activeRows = await database.all<BanRow>(
        `SELECT id, kind, family, network, prefix, started_at, expires_at, actor, reason
         FROM sign_in_bans WHERE id <> ? AND ${ACTIVE_BAN}`,
        [id, now],
      );
      const removedRange = rangeOf(removedRow);
      const overlapping = activeRows
        .filter((row) => rangesOverlap(removedRange, rangeOf(row)))
        .map(banOf);
      const statements: Statement[] = [
        {
          sql: "UPDATE sign_in_bans SET removed_at = ?, removed_by = ? WHERE id = ?",
          params: [now, actorId, id],
        },
      ];
      if (removedRow.kind === "auto") {
        statements.push({
          sql: "DELETE FROM sign_in_source_failures WHERE source = ?",
          params: [removedRow.network],
        });
      }
      statements.push(this.actionStatement("ban_remove", actorId, formatAddressRange(removedRange), null, now));
      await database.batch(statements);
      return { removed: banOf(removedRow), overlapping };
    });
  }

  listBans(): Promise<BanRule[]> {
    return this.exclusive(async () => {
      const rows = await this.requireDatabase().all<BanRow>(
        `SELECT id, kind, family, network, prefix, started_at, expires_at, actor, reason
         FROM sign_in_bans WHERE ${ACTIVE_BAN}
         ORDER BY started_at DESC, id DESC`,
        [this.now()],
      );
      return rows.map(banOf);
    });
  }

  addException(input: { range: string; actor: Actor }): Promise<AllowEntry> {
    return this.exclusive(async () => {
      const database = this.requireDatabase();
      const range = this.validatedRange(input.range);
      const known = await database.get<AllowRow>(
        "SELECT id, family, network, prefix, created_at, actor FROM sign_in_allow WHERE family = ? AND network = ? AND prefix = ?",
        [range.family, range.network, range.prefix],
      );
      if (known) return allowOf(known);
      const count = await database.get<CountRow>("SELECT COUNT(*) AS count FROM sign_in_allow");
      if ((count?.count ?? 0) >= ALLOW_LIMIT) {
        throw ruleError("err.signInRuleLimit", "The allow-list limit has been reached.", 409);
      }
      const activeManual = await database.all<BanRow>(
        `SELECT id, kind, family, network, prefix, started_at, expires_at, actor, reason
         FROM sign_in_bans WHERE kind = 'manual' AND ${ACTIVE_BAN}`,
        [this.now()],
      );
      if (activeManual.some((row) => rangesOverlap(range, rangeOf(row)))) {
        throw ruleError("err.signInRuleConflictsBan", "The entry overlaps an active manual ban.", 409);
      }
      const id = this.newId();
      const createdAt = this.now();
      const rangeText = formatAddressRange(range);
      await database.batch([
        {
          sql: "INSERT INTO sign_in_allow (id, family, network, prefix, created_at, actor) VALUES (?, ?, ?, ?, ?, ?)",
          params: [id, range.family, range.network, range.prefix, createdAt, input.actor.id],
        },
        this.actionStatement("allow_add", input.actor.id, rangeText, null, createdAt),
      ]);
      return { id, range: rangeText, createdAt, actor: input.actor.id, seeded: false };
    });
  }

  removeException(id: string, actorId: string): Promise<boolean> {
    return this.exclusive(async () => {
      const database = this.requireDatabase();
      const entry = await database.get<{ id: string }>("SELECT id FROM sign_in_allow WHERE id = ?", [id]);
      if (!entry) return false;
      await database.batch([
        { sql: "DELETE FROM sign_in_allow WHERE id = ?", params: [id] },
        this.actionStatement("allow_remove", actorId, id, null, this.now()),
      ]);
      return true;
    });
  }

  listExceptions(): Promise<AllowEntry[]> {
    return this.exclusive(async () => {
      const rows = await this.requireDatabase().all<AllowRow>(
        "SELECT id, family, network, prefix, created_at, actor FROM sign_in_allow ORDER BY created_at ASC, id ASC",
      );
      return rows.map(allowOf);
    });
  }

  unlock(userId: string, actorId: string): Promise<boolean> {
    return this.exclusive(async () => {
      const database = this.requireDatabase();
      const lockKey = `account:${userId}`;
      const now = this.now();
      const lock = await database.get<{ until: number }>(
        "SELECT until FROM sign_in_locks WHERE lock_key = ? AND until > ?",
        [lockKey, now],
      );
      if (!lock) return false;
      await database.batch([
        { sql: "DELETE FROM sign_in_locks WHERE lock_key = ?", params: [lockKey] },
        { sql: "DELETE FROM sign_in_lock_failures WHERE lock_key = ?", params: [lockKey] },
        this.actionStatement("unlock", actorId, lockKey, null, now),
      ]);
      return true;
    });
  }

  listLocks(): Promise<Array<{ userId: string; until: number }>> {
    return this.exclusive(async () => {
      const rows = await this.requireDatabase().all<{ lock_key: string; until: number }>(
        "SELECT lock_key, until FROM sign_in_locks WHERE lock_key LIKE 'account:%' AND until > ? ORDER BY until ASC, lock_key ASC",
        [this.now()],
      );
      return rows.map((row) => ({ userId: row.lock_key.slice("account:".length), until: row.until }));
    });
  }

  clear(cleanupId: string, scope: { kind: "all" } | { kind: "account"; id: string }): Promise<boolean> {
    return this.exclusive(async () => {
      const database = this.requireDatabase();
      const existing = await database.get("SELECT id FROM sign_in_policy_cleanups WHERE id = ?", [cleanupId]);
      if (existing) return false;
      const now = this.now();
      const target = scope.kind === "all" ? "all" : `account:${scope.id}`;
      const statements: Statement[] = [
        {
          sql: "INSERT INTO sign_in_policy_cleanups (id, scope, at) VALUES (?, ?, ?)",
          params: [cleanupId, target, now],
        },
        this.actionStatement("cleanup", "recovery", target, null, now),
      ];
      if (scope.kind === "all") {
        statements.push(
          {
            sql: "UPDATE sign_in_bans SET removed_at = ?, removed_by = 'recovery' WHERE removed_at IS NULL AND (expires_at IS NULL OR expires_at > ?)",
            params: [now, now],
          },
          { sql: "DELETE FROM sign_in_locks" },
          { sql: "DELETE FROM sign_in_source_failures" },
          { sql: "DELETE FROM sign_in_burst_failures" },
          { sql: "DELETE FROM sign_in_lock_failures" },
        );
      } else {
        const lockKey = `account:${scope.id}`;
        statements.push(
          { sql: "DELETE FROM sign_in_locks WHERE lock_key = ?", params: [lockKey] },
          { sql: "DELETE FROM sign_in_lock_failures WHERE lock_key = ?", params: [lockKey] },
        );
      }
      await database.batch(statements);
      return true;
    });
  }

  prune(pendingIssuances?: () => readonly string[]): Promise<void> {
    return this.exclusive(async () => {
      const database = this.database;
      if (!database) return;
      const now = this.now();
      await database.batch([
        pruneFailures("sign_in_burst_failures", now - BURST_WINDOW_MS),
        pruneFailures("sign_in_source_failures", now - HOUR_MS),
        pruneFailures("sign_in_lock_failures", now - HOUR_MS),
        { sql: "DELETE FROM sign_in_locks WHERE until <= ?", params: [now] },
        {
          sql: `DELETE FROM sign_in_bans
                WHERE (removed_at IS NOT NULL AND removed_at <= ?)
                   OR (removed_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ?)`,
          params: [now - RETENTION_MS, now - RETENTION_MS],
        },
        pruneFailures("sign_in_bursts", now - RETENTION_MS),
        { sql: "DELETE FROM sign_in_policy_actions WHERE at <= ?", params: [now - RETENTION_MS] },
        ...(pendingIssuances === undefined ? [] : [{
          sql: "DELETE FROM sign_in_issuances WHERE completed_at <= ? AND id NOT IN (SELECT value FROM json_each(?))",
          params: [now - RETENTION_MS, JSON.stringify(pendingIssuances())],
        }]),
      ]);
    });
  }

  private view(database: AppDatabase): PolicyView {
    return {
      sourceBan: (address) => this.sourceBanWith(database, address),
      isLocked: (key) => this.isLockedWith(database, key),
      recordFailure: (input, extra) => this.recordFailureWith(database, input, extra),
      issuanceExists: async (id) => (await database.get(
        "SELECT 1 AS found FROM sign_in_issuances WHERE id = ?",
        [id],
      )) !== undefined,
      isNewAddress: async (userId, address, since) => (await database.get(
        `SELECT CASE WHEN
           EXISTS (SELECT 1 FROM sign_in_seen WHERE user_id = ? AND kind = 'address' AND last_seen >= ?)
           AND NOT EXISTS (SELECT 1 FROM sign_in_seen WHERE user_id = ? AND kind = 'address' AND value = ? AND last_seen >= ?)
         THEN 1 ELSE 0 END AS is_new`,
        [userId, since, userId, address, since],
      ))?.is_new === 1,
      commit: async (statements) => { await database.batch(statements); },
    };
  }

  private unavailableView(): PolicyView {
    return {
      sourceBan: async () => ({ banned: false }),
      isLocked: async () => false,
      recordFailure: async () => [],
      issuanceExists: async () => false,
      isNewAddress: async () => false,
      commit: async () => undefined,
    };
  }

  private async sourceBanWith(database: AppDatabase, address: ClientAddress): Promise<BanVerdict> {
    if (!address.resolved) return { banned: false };
    const canonical = canonicalAddress(address.address);
    if (!canonical) return { banned: false };
    // Checked against the trusted ranges in force now, not the ones when a rule was stored: an
    // operator who later trusts a proxy must not find it banned by an older rule.
    if (this.isTrusted(canonical)) return { banned: false };
    const now = this.now();
    const allowances = await this.allowRows(database);
    if (allowances.some((entry) => rangeContains(rangeOf(entry), canonical))) return { banned: false };
    // Two queries so each one is answered from the (kind, network) index; an OR here made SQLite
    // walk every expired automatic ban kept for the escalation window.
    const columns = "id, kind, family, network, prefix, started_at, expires_at, actor, reason";
    const automatic = await database.all<BanRow>(
      `SELECT ${columns} FROM sign_in_bans WHERE kind = 'auto' AND network = ? AND ${ACTIVE_BAN}`,
      [canonical, now],
    );
    const manual = await database.all<BanRow>(
      `SELECT ${columns} FROM sign_in_bans WHERE kind = 'manual' AND ${ACTIVE_BAN}`,
      [now],
    );
    const matching = [...automatic, ...manual.filter((row) => rangeContains(rangeOf(row), canonical))];
    return this.verdictOf(matching, now);
  }

  private async isLockedWith(database: AppDatabase, key: LockKey): Promise<boolean> {
    const row = await database.get(
      "SELECT 1 AS locked FROM sign_in_locks WHERE lock_key = ? AND until > ?",
      [keyText(key), this.now()],
    );
    return row !== undefined;
  }

  private async recordFailureWith(
    database: AppDatabase,
    input: { address: ClientAddress; key: LockKey },
    extra?: (crossings: Crossing[]) => Statement[] | Promise<Statement[]>,
  ): Promise<Crossing[]> {
    const now = this.now();
    const since = now - ROLLING_MS;
    const source = input.address.resolved ? canonicalAddress(input.address.address) : undefined;
    const lockKey = keyText(input.key);
    const locked = await this.isLockedWith(database, input.key);

    let sourceAllowed = false;
    let sourceBanned = false;
    if (source) {
      const allowances = await this.allowRows(database);
      sourceAllowed = allowances.some((entry) => rangeContains(rangeOf(entry), source));
      sourceBanned = (await this.sourceBanWith(database, { resolved: true, address: source })).banned;
    }
    const storeSource = Boolean(source) && !sourceAllowed && !sourceBanned && !isPrivateAddress(source!) && !this.isTrusted(source!);
    const sourceText = source ?? "";
    const sourceCount = storeSource
      ? await database.get<CountRow>(
        "SELECT COUNT(*) AS count FROM sign_in_source_failures WHERE source = ? AND at > ?",
        [sourceText, since],
      )
      : undefined;
    const burstCount = source
      ? await database.get<CountRow>(
        "SELECT COUNT(*) AS count FROM sign_in_burst_failures WHERE source = ? AND at > ?",
        [sourceText, now - BURST_WINDOW_MS],
      )
      : undefined;
    const atBurstThreshold = source !== undefined && (burstCount?.count ?? 0) + 1 === 10;
    const burstBlocked = atBurstThreshold
      ? (await database.get(
        "SELECT 1 AS found FROM sign_in_bursts WHERE source = ? AND at > ? LIMIT 1",
        [sourceText, now - BURST_COOLDOWN_MS],
      )) !== undefined
      : false;
    const burstCrossing: Crossing | undefined = atBurstThreshold
      && !burstBlocked
      ? { kind: "burst", eventId: this.newId(), source: sourceText }
      : undefined;
    const previouslyBanned = storeSource && (sourceCount?.count ?? 0) + 1 >= SOURCE_LIMIT
      ? (await database.get(
        "SELECT 1 AS found FROM sign_in_bans WHERE kind = 'auto' AND network = ? AND started_at >= ? LIMIT 1",
        [sourceText, now - 30 * DAY_MS],
      )) !== undefined
      : false;
    const sourceCrossing: Crossing | undefined = storeSource && (sourceCount?.count ?? 0) + 1 >= SOURCE_LIMIT
      ? this.sourceCrossing(previouslyBanned, sourceText, now)
      : undefined;

    // An unresolved client still counts towards the thirty failures but is no source at all:
    // NULL is left out of COUNT(DISTINCT), so it can never be the third distinct source.
    const lockSourceText = source ? lockSource(source) : null;
    const lockCount = !locked
      ? await database.get<LockCountRow>(
        `SELECT COUNT(*) AS count, COUNT(DISTINCT lock_source) AS distinctSources,
                MAX(CASE WHEN lock_source = ? THEN 1 ELSE 0 END) AS currentSource
         FROM sign_in_lock_failures WHERE lock_key = ? AND at > ?`,
        [lockSourceText, lockKey, since],
      )
      : undefined;
    const addsSource = lockSourceText !== null && lockCount?.currentSource !== 1;
    const newDistinct = (lockCount?.distinctSources ?? 0) + (addsSource ? 1 : 0);
    const lockUntil = now + LOCK_MS;
    const lockCrossing = !locked
      && (lockCount?.count ?? 0) + 1 >= LOCK_LIMIT
      && newDistinct >= LOCK_SOURCE_LIMIT;
    const crossings: Crossing[] = [];
    if (sourceCrossing) crossings.push(sourceCrossing);
    if (burstCrossing) crossings.push(burstCrossing);
    if (lockCrossing) crossings.push({ kind: "lock", lockKey, until: lockUntil });

    const statements: Statement[] = [];
    if (source) {
      statements.push({ sql: "INSERT INTO sign_in_burst_failures (source, at) VALUES (?, ?)", params: [source, now] });
      if (burstCrossing?.kind === "burst") {
        statements.push({
          sql: "INSERT INTO sign_in_bursts (id, source, at) VALUES (?, ?, ?)",
          params: [burstCrossing.eventId, sourceText, now],
        });
      }
    }
    if (storeSource) {
      statements.push({ sql: "INSERT INTO sign_in_source_failures (source, at) VALUES (?, ?)", params: [sourceText, now] });
      if (sourceCrossing?.kind === "ban") {
        statements.push(
          {
            sql: "INSERT INTO sign_in_bans (id, kind, family, network, prefix, started_at, expires_at, actor, reason, removed_at, removed_by) VALUES (?, 'auto', ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL)",
            params: [
              sourceCrossing.banId,
              hostRange(sourceText).family,
              sourceText,
              hostRange(sourceText).prefix,
              now,
              sourceCrossing.until,
            ],
          },
          { sql: "DELETE FROM sign_in_source_failures WHERE source = ?", params: [sourceText] },
        );
      }
    }
    if (!locked) {
      statements.push({
        sql: "INSERT INTO sign_in_lock_failures (lock_key, lock_source, at) VALUES (?, ?, ?)",
        params: [lockKey, lockSourceText, now],
      });
      if (lockCrossing) {
        statements.push(
          {
            sql: "INSERT INTO sign_in_locks (lock_key, started_at, until) VALUES (?, ?, ?) ON CONFLICT(lock_key) DO UPDATE SET started_at = excluded.started_at, until = excluded.until",
            params: [lockKey, now, lockUntil],
          },
          { sql: "DELETE FROM sign_in_lock_failures WHERE lock_key = ?", params: [lockKey] },
        );
      }
    }
    statements.push(
      pruneFailures("sign_in_burst_failures", now - BURST_WINDOW_MS),
      capStatement("sign_in_burst_failures", this.failureCap),
      pruneFailures("sign_in_source_failures", since),
      capStatement("sign_in_source_failures", this.failureCap),
      pruneFailures("sign_in_lock_failures", since),
      capStatement("sign_in_lock_failures", this.failureCap),
      ...(await extra?.(crossings) ?? []),
    );
    await database.batch(statements);
    return crossings;
  }

  private sourceCrossing(escalated: boolean, address: string, now: number): Crossing {
    const until = now + (escalated ? 7 * DAY_MS : DAY_MS);
    return { kind: "ban", banId: this.newId(), address, until, escalated };
  }

  private verdictOf(bans: BanRow[], now: number): BanVerdict {
    if (bans.length === 0) return { banned: false };
    if (bans.some((row) => row.expires_at === null)) return { banned: true, permanent: true };
    const until = Math.max(...bans.map((row) => row.expires_at!));
    return { banned: true, permanent: false, retryAfterSeconds: Math.ceil((until - now) / 1_000) };
  }

  private allowRows(database: AppDatabase): Promise<AllowRow[]> {
    return database.all<AllowRow>("SELECT id, family, network, prefix, created_at, actor FROM sign_in_allow");
  }

  private validatedRange(text: string): AddressRange {
    const range = parseAddressRange(text);
    if (!range) throw ruleError("err.signInRuleInvalidRange", "The range is not a valid address or CIDR.", 400);
    return range;
  }

  private validateActorAddress(actor: Actor): void {
    if (!actor.address.resolved || !canonicalAddress(actor.address.address)) {
      throw ruleError("err.signInRuleUnresolvedAddress", "The administrator's address is unresolved.", 409);
    }
  }

  private isTrusted(address: string): boolean {
    return this.overlapsTrusted(hostRange(address));
  }

  private overlapsTrusted(range: AddressRange): boolean {
    return this.trusted().some((text) => {
      const trusted = parseAddressRange(text);
      return trusted !== undefined && rangesOverlap(range, trusted);
    });
  }

  private validatedReason(value: string): string {
    const reason = value.replace(CONTROL_CHARACTERS, "").trim();
    if (!reason || reason.length > 200) {
      throw ruleError("err.signInRuleInvalidReason", "The reason must contain 1 to 200 characters.", 400);
    }
    return reason;
  }

  private requireDatabase(): AppDatabase {
    if (!this.database) throw new SignInPolicyError("The sign-in policy database is unavailable.", new Error("unavailable"));
    return this.database;
  }

  private actionStatement(
    action: "ban_add" | "ban_remove" | "allow_add" | "allow_remove" | "unlock" | "cleanup",
    actor: string,
    target: string,
    detail: string | null,
    at: number,
  ): Statement {
    return {
      sql: "INSERT INTO sign_in_policy_actions (id, at, actor, action, target, detail) VALUES (?, ?, ?, ?, ?, ?)",
      params: [this.newId(), at, actor, action, target, detail],
    };
  }

  private warnMaintenance(error: unknown): void {
    const now = this.now();
    if (this.lastWarningAt !== undefined && now - this.lastWarningAt < PRUNE_WARNING_INTERVAL_MS) return;
    this.lastWarningAt = now;
    log("WARN", "Sign-in policy maintenance failed", {
      reason: error instanceof Error ? error.message : String(error),
    });
  }
}
