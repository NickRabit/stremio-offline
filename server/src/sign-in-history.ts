import { randomUUID } from "node:crypto";
import type { ClientAddress } from "./client-address.js";
import { sourceGroup } from "./sign-in-source-group.js";
import { log } from "./logger.js";
import { StorageError, type AppDatabase, type Statement } from "./storage/app-database.js";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const ATTEMPT_RETENTION_MS = 30 * DAY_MS;
const HOURLY_RETENTION_MS = 90 * DAY_MS;
const SEEN_RETENTION_MS = 30 * DAY_MS;
const SEEN_CAP = 256;
const ATTEMPT_CAP = 50_000;
const CAP_CHECK_EVERY = 256;
const WARNING_INTERVAL_MS = 60_000;
// Control and invisible formatting characters, such as a right-to-left override that would
// visually spoof the name in the administrator list.
const CONTROL_CHARACTERS = /[\p{Cc}\p{Cf}\u2028\u2029]/gu;

export const SIGN_IN_OUTCOMES = [
  "password_failed",
  "factor_required",
  "factor_failed",
  "success",
  "throttled",
  "challenge_expired",
] as const;

export type SignInOutcome = typeof SIGN_IN_OUTCOMES[number];

const REFUSAL_OUTCOMES: ReadonlySet<SignInOutcome> = new Set(["throttled", "challenge_expired"]);

export interface SignInRecordInput {
  outcome: SignInOutcome;
  address: ClientAddress;
  typedName?: string;
  userId?: string;
  userAgent?: string;
  device?: string;
  deviceName?: string;
}

export interface PreparedAttempt {
  readonly id?: string;
  readonly statements: Statement[];
  /** The attempt's own time, the one every baseline in its statements is measured from. */
  readonly at: number;
}

export interface SignInItem {
  id: string;
  at: number;
  outcome: SignInOutcome;
  source: string;
  typedName: string | null;
  account: { id: string; username: string } | null;
  device: string;
  deviceName: string | null;
  newAddress: boolean;
  newDevice: boolean;
}

export interface SignInCursor {
  at: number;
  id: string;
}

export interface SignInPageQuery {
  hours: number;
  before?: SignInCursor;
  limit?: number;
  outcome?: SignInOutcome;
  source?: string;
  usernameOf?: (userId: string) => string | undefined;
}

export interface SignInPage {
  items: SignInItem[];
  next?: string;
}

export interface SignInSummary {
  totals: Record<SignInOutcome | "unresolved", number>;
  topSources: Array<{ source: string; failures: number; lastAt: number }>;
}

interface AttemptRow {
  id: string;
  at: number;
  outcome: SignInOutcome;
  source: string;
  typed_name: string | null;
  user_id: string | null;
  device: string;
  device_name: string | null;
  new_address: number;
  new_device: number;
}

const platformOf = (userAgent: string): string => {
  if (/iPhone|iPad|iPod/i.test(userAgent)) return "iOS";
  if (/Android/i.test(userAgent)) return "Android";
  if (/Windows/i.test(userAgent)) return "Windows";
  if (/Macintosh|Mac OS X/i.test(userAgent)) return "macOS";
  if (/Linux/i.test(userAgent)) return "Linux";
  return "Unknown";
};

export function deviceDescription(userAgent: string | undefined): string {
  const raw = userAgent ?? "";
  if (raw.includes("StremioOfflinePhone/")) return "iPhone app";
  if (raw.includes("StremioOfflinePad/")) return "iPad app";
  if (raw.includes("StremioOfflineMac/") || raw.includes("StremioOfflineMacServer/")) return "Mac app";
  const value = raw.slice(0, 512);
  if (/^okhttp\//i.test(value)) return "Android TV app";
  if (/^StremioOfflineAppleTV\//.test(value)) return "Apple TV app";
  if (/Electron\//i.test(value)) {
    const platform = platformOf(value);
    return platform === "Unknown" ? "Desktop app" : `Desktop app · ${platform}`;
  }
  const platform = platformOf(value);
  if (platform === "Unknown") return "Unknown";
  if (/\b(?:Edg|EdgA|EdgiOS)\//i.test(value)) return `Edge · ${platform}`;
  // iOS builds name themselves CriOS and FxiOS and also carry Safari/, so they must win first.
  if (/\b(?:Firefox|FxiOS)\//i.test(value)) return `Firefox · ${platform}`;
  if (/\b(?:Chrome|CriOS)\//i.test(value)) return `Chrome · ${platform}`;
  if (/Safari\//i.test(value)) return `Safari · ${platform}`;
  return "Unknown";
}

export const encodeSignInCursor = (cursor: SignInCursor): string =>
  Buffer.from(JSON.stringify([cursor.at, cursor.id]), "utf8").toString("base64url");

export function decodeSignInCursor(value: string): SignInCursor | undefined {
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as unknown;
    if (
      !Array.isArray(parsed)
      || parsed.length !== 2
      || !Number.isSafeInteger(parsed[0])
      || (parsed[0] as number) < 0
      || typeof parsed[1] !== "string"
      || !parsed[1]
      || parsed[1].length > 128
    ) return undefined;
    const cursor = { at: parsed[0] as number, id: parsed[1] };
    return encodeSignInCursor(cursor) === value ? cursor : undefined;
  } catch {
    return undefined;
  }
}

const cleanTypedName = (value: string | undefined): string | null => {
  if (value === undefined) return null;
  const cleaned = value.replace(CONTROL_CHARACTERS, "").trim().slice(0, 64);
  return cleaned || null;
};

export function cleanDeviceName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value.replace(CONTROL_CHARACTERS, "").replace(/\s+/gu, " ").trim();
  return cleaned ? Array.from(cleaned).slice(0, 40).join("") : null;
}

export class SignInHistory {
  private database: AppDatabase | undefined;
  private readonly now: () => number;
  private readonly newId: () => string;
  private lastWriteWarningAt: number | undefined;
  private readonly attemptCap: number;
  private readonly capCheckEvery: number;
  private writesSinceCap = 0;
  private capping: Promise<void> | undefined;

  constructor(deps: { now(): number; newId?(): string; attemptCap?: number; capCheckEvery?: number }) {
    this.now = deps.now;
    this.newId = deps.newId ?? randomUUID;
    this.attemptCap = deps.attemptCap ?? ATTEMPT_CAP;
    this.capCheckEvery = deps.capCheckEvery ?? CAP_CHECK_EVERY;
  }

  attachDatabase(database: AppDatabase): void {
    this.database = database;
    void this.prune().catch((error: unknown) => {
      if (error instanceof StorageError && error.code === "closed") return;
      log("WARN", "Sign-in history maintenance failed", {
        reason: error instanceof Error ? error.message : String(error),
      });
    });
  }

  get available(): boolean {
    return this.database !== undefined;
  }

  prepare(input: SignInRecordInput, options: { id?: string; at?: number } = {}): PreparedAttempt {
    const at = options.at ?? this.now();
    const hour = Math.floor(at / HOUR_MS);
    const count = (outcome: SignInOutcome | "unresolved"): Statement => ({
      sql: "INSERT INTO sign_in_hourly (hour, outcome, count) VALUES (?, ?, 1) ON CONFLICT(hour, outcome) DO UPDATE SET count = count + 1",
      params: [hour, outcome],
    });
    // An unknown client is only counted, whatever the outcome. Refusals are counted too,
    // never stored one by one: a client hammering a throttle must not write a row per
    // request or push real failures out of the bounded history.
    if (!input.address.resolved) {
      return { statements: [count("unresolved")], at };
    }
    if (REFUSAL_OUTCOMES.has(input.outcome)) {
      return { statements: [count(input.outcome)], at };
    }

    const id = options.id ?? this.newId();
    const source = input.address.address;
    const device = input.device ?? deviceDescription(input.userAgent);
    const tracked = input.outcome === "success" && input.userId !== undefined;
    const userId = input.userId ?? null;
    const recentSince = at - SEEN_RETENTION_MS;
    // Judged inside the same transaction as the upserts below, so two concurrent sign-ins
    // see each other's observations instead of both comparing against the same old state.
    const isNew = (kind: "address" | "device") =>
      `CASE WHEN ? AND EXISTS (SELECT 1 FROM sign_in_seen WHERE user_id = ? AND kind = '${kind}' AND last_seen >= ?)`
      + ` AND NOT EXISTS (SELECT 1 FROM sign_in_seen WHERE user_id = ? AND kind = '${kind}' AND value = ? AND last_seen >= ?) THEN 1 ELSE 0 END`;
    const statements: Statement[] = [
      {
        sql: `INSERT INTO sign_in_attempts (id, at, outcome, source, source_group, typed_name, user_id, device, device_name, new_address, new_device) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ${isNew("address")}, ${isNew("device")})`,
        params: [
          id, at, input.outcome, source, sourceGroup(source), cleanTypedName(input.typedName), userId, device,
          cleanDeviceName(input.deviceName),
          tracked ? 1 : 0, userId, recentSince, userId, source, recentSince,
          tracked ? 1 : 0, userId, recentSince, userId, device, recentSince,
        ],
      },
      count(input.outcome),
    ];
    if (tracked) {
      for (const [kind, value] of [["address", source], ["device", device]] as const) {
        statements.push(
          {
            sql: "INSERT INTO sign_in_seen (user_id, kind, value, first_seen, last_seen) VALUES (?, ?, ?, ?, ?) ON CONFLICT(user_id, kind, value) DO UPDATE SET last_seen = MAX(last_seen, excluded.last_seen)",
            params: [userId, kind, value, at, at],
          },
          {
            sql: "DELETE FROM sign_in_seen WHERE user_id = ? AND kind = ? AND (last_seen, value) NOT IN (SELECT last_seen, value FROM sign_in_seen WHERE user_id = ? AND kind = ? ORDER BY last_seen DESC, value DESC LIMIT ?)",
            params: [userId, kind, userId, kind, SEEN_CAP],
          },
        );
      }
    }
    return { id, statements, at };
  }

  commitWith(_prepared: PreparedAttempt): void {
    this.writesSinceCap += 1;
    if (this.writesSinceCap < this.capCheckEvery) return;
    this.writesSinceCap = 0;
    void this.enforceCap().catch((error: unknown) => this.warnMaintenance(error));
  }

  async record(input: SignInRecordInput): Promise<string | undefined> {
    const database = this.database;
    if (!database) return undefined;

    let recordedId: string | undefined;
    try {
      const prepared = this.prepare(input);
      await database.batch(prepared.statements);
      recordedId = prepared.id;
      this.commitWith(prepared);
      await this.capping;
      return recordedId;
    } catch (error) {
      if (recordedId) this.warnMaintenance(error);
      else this.warnWrite(error);
      return recordedId;
    }
  }

  async page(query: SignInPageQuery): Promise<SignInPage> {
    const database = this.database;
    if (!database) return { items: [] };

    const limit = query.limit ?? 50;
    const to = this.now();
    const clauses = ["at >= ?", "at <= ?"];
    const params: Array<string | number> = [to - query.hours * HOUR_MS, to];
    if (query.outcome) {
      clauses.push("outcome = ?");
      params.push(query.outcome);
    }
    if (query.source) {
      clauses.push("source = ?");
      params.push(query.source);
    }
    if (query.before) {
      clauses.push("(at < ? OR (at = ? AND id < ?))");
      params.push(query.before.at, query.before.at, query.before.id);
    }
    params.push(limit + 1);

    const rows = await database.all<AttemptRow>(
      `SELECT id, at, outcome, source, typed_name, user_id, device, device_name, new_address, new_device
       FROM sign_in_attempts
       WHERE ${clauses.join(" AND ")}
       ORDER BY at DESC, id DESC
       LIMIT ?`,
      params,
    );
    const more = rows.length > limit;
    const visible = more ? rows.slice(0, limit) : rows;
    const items = visible.map((row): SignInItem => {
      const username = row.user_id ? query.usernameOf?.(row.user_id) : undefined;
      return {
        id: row.id,
        at: row.at,
        outcome: row.outcome,
        source: row.source,
        typedName: row.typed_name,
        account: row.user_id && username ? { id: row.user_id, username } : null,
        device: row.device,
        deviceName: row.device_name,
        newAddress: row.new_address === 1,
        newDevice: row.new_device === 1,
      };
    });
    const last = visible.at(-1);
    return {
      items,
      ...(more && last ? { next: encodeSignInCursor({ at: last.at, id: last.id }) } : {}),
    };
  }

  async summary(query: { from: number; to: number }): Promise<SignInSummary> {
    const totals = Object.fromEntries([...SIGN_IN_OUTCOMES, "unresolved"].map((outcome) => [outcome, 0])) as SignInSummary["totals"];
    const database = this.database;
    if (!database) return { totals, topSources: [] };

    const firstHour = Math.floor(query.from / HOUR_MS);
    const lastHour = Math.floor(query.to / HOUR_MS);
    const [hourly, topSources] = await Promise.all([
      database.all<{ outcome: SignInOutcome | "unresolved"; count: number }>(
        "SELECT outcome, SUM(count) AS count FROM sign_in_hourly WHERE hour >= ? AND hour <= ? GROUP BY outcome",
        [firstHour, lastHour],
      ),
      database.all<{ source: string; failures: number; lastAt: number }>(
        `SELECT source, COUNT(*) AS failures, MAX(at) AS lastAt
         FROM sign_in_attempts
         WHERE at >= ? AND at <= ? AND outcome IN ('password_failed', 'factor_failed')
         GROUP BY source
         ORDER BY failures DESC, lastAt DESC
         LIMIT 10`,
        [query.from, query.to],
      ),
    ]);
    for (const row of hourly) totals[row.outcome] = row.count;
    return { totals, topSources };
  }

  /** Brings the detail rows back under the cap by trimming the noisiest source group first, so
   *  a flood erases its own rows rather than everybody else's. Runs every `capCheckEvery`
   *  writes as well as in maintenance; deletes nothing while under the cap. */
  enforceCap(): Promise<void> {
    this.capping ??= this.trim().finally(() => { this.capping = undefined; });
    return this.capping;
  }

  private warnMaintenance(error: unknown): void {
    this.warn("Sign-in history maintenance failed", error);
  }

  private warnWrite(error: unknown): void {
    this.warn("Sign-in history write failed", error);
  }

  private warn(message: string, error: unknown): void {
    const now = this.now();
    if (this.lastWriteWarningAt !== undefined && now - this.lastWriteWarningAt < WARNING_INTERVAL_MS) return;
    this.lastWriteWarningAt = now;
    log("WARN", message, {
      reason: error instanceof Error ? error.message : String(error),
    });
  }

  private async trim(): Promise<void> {
    const database = this.database;
    if (!database) return;
    const total = await database.get<{ count: number }>("SELECT COUNT(*) AS count FROM sign_in_attempts");
    let excess = (total?.count ?? 0) - this.attemptCap;
    while (excess > 0) {
      const noisiest = await database.get<{ source_group: string; count: number }>(
        "SELECT source_group, COUNT(*) AS count FROM sign_in_attempts GROUP BY source_group ORDER BY count DESC, MAX(at) DESC LIMIT 1",
      );
      if (!noisiest) return;
      const take = Math.min(excess, noisiest.count);
      await database.run(
        "DELETE FROM sign_in_attempts WHERE id IN (SELECT id FROM sign_in_attempts WHERE source_group = ? ORDER BY at ASC, id ASC LIMIT ?)",
        [noisiest.source_group, take],
      );
      excess -= take;
    }
  }

  async prune(): Promise<void> {
    const database = this.database;
    if (!database) return;
    const now = this.now();
    await database.run("DELETE FROM sign_in_attempts WHERE at < ?", [now - ATTEMPT_RETENTION_MS]);
    await this.enforceCap();
    await database.run("DELETE FROM sign_in_hourly WHERE hour < ?", [Math.floor((now - HOURLY_RETENTION_MS) / HOUR_MS)]);
    await database.run("DELETE FROM sign_in_seen WHERE last_seen < ?", [now - SEEN_RETENTION_MS]);
  }
}
