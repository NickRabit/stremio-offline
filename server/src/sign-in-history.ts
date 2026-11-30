import { randomUUID } from "node:crypto";
import type { ClientAddress } from "./client-address.js";
import { log } from "./logger.js";
import { StorageError, type AppDatabase, type Statement } from "./storage/app-database.js";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const ATTEMPT_RETENTION_MS = 30 * DAY_MS;
const HOURLY_RETENTION_MS = 90 * DAY_MS;
const SEEN_RETENTION_MS = 30 * DAY_MS;
const SEEN_CAP = 256;
const ATTEMPT_CAP = 50_000;
const WARNING_INTERVAL_MS = 60_000;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/g;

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
}

export interface SignInItem {
  id: string;
  at: number;
  outcome: SignInOutcome;
  source: string;
  typedName: string | null;
  account: { id: string; username: string } | null;
  device: string;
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
  new_address: number;
  new_device: number;
}

interface SeenRow {
  value: string;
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
  const value = (userAgent ?? "").slice(0, 512);
  if (/^okhttp\//i.test(value)) return "Android TV app";
  if (/Electron\//i.test(value)) {
    const platform = platformOf(value);
    return platform === "Unknown" ? "Desktop app" : `Desktop app · ${platform}`;
  }
  const platform = platformOf(value);
  if (platform === "Unknown") return "Unknown";
  if (/\b(?:Edg|EdgA|EdgiOS)\//i.test(value)) return `Edge · ${platform}`;
  if (/Firefox\//i.test(value)) return `Firefox · ${platform}`;
  if (/Chrome\//i.test(value)) return `Chrome · ${platform}`;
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
    return { at: parsed[0] as number, id: parsed[1] };
  } catch {
    return undefined;
  }
}

const cleanTypedName = (value: string | undefined): string | null => {
  if (value === undefined) return null;
  const cleaned = value.replace(CONTROL_CHARACTERS, "").trim().slice(0, 64);
  return cleaned || null;
};

export class SignInHistory {
  private database: AppDatabase | undefined;
  private readonly now: () => number;
  private readonly newId: () => string;
  private lastWriteWarningAt: number | undefined;

  constructor(deps: { now(): number; newId?(): string }) {
    this.now = deps.now;
    this.newId = deps.newId ?? randomUUID;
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

  async record(input: SignInRecordInput): Promise<string | undefined> {
    const database = this.database;
    if (!database) return undefined;

    try {
      const at = this.now();
      const hour = Math.floor(at / HOUR_MS);
      const id = this.newId();
      let newAddress = false;
      let newDevice = false;
      // Refusals are counted, never stored one by one: a client hammering a throttle must not
      // write a row per request or push real failures out of the bounded history.
      const aggregateOnly = REFUSAL_OUTCOMES.has(input.outcome);
      const source = input.address.resolved && !aggregateOnly ? input.address.address : undefined;
      const device = deviceDescription(input.userAgent);
      const seenStatements: Statement[] = [];

      if (source) {
        if (input.outcome === "success" && input.userId) {
          const recentSince = at - SEEN_RETENTION_MS;
          const [addresses, devices] = await Promise.all([
            database.all<SeenRow>(
              "SELECT value FROM sign_in_seen WHERE user_id = ? AND kind = 'address' AND last_seen >= ?",
              [input.userId, recentSince],
            ),
            database.all<SeenRow>(
              "SELECT value FROM sign_in_seen WHERE user_id = ? AND kind = 'device' AND last_seen >= ?",
              [input.userId, recentSince],
            ),
          ]);
          newAddress = addresses.length > 0 && !addresses.some((row) => row.value === source);
          newDevice = devices.length > 0 && !devices.some((row) => row.value === device);
          seenStatements.push(
            {
              sql: "INSERT INTO sign_in_seen (user_id, kind, value, first_seen, last_seen) VALUES (?, 'address', ?, ?, ?) ON CONFLICT(user_id, kind, value) DO UPDATE SET last_seen = excluded.last_seen",
              params: [input.userId, source, at, at],
            },
            {
              sql: "INSERT INTO sign_in_seen (user_id, kind, value, first_seen, last_seen) VALUES (?, 'device', ?, ?, ?) ON CONFLICT(user_id, kind, value) DO UPDATE SET last_seen = excluded.last_seen",
              params: [input.userId, device, at, at],
            },
            {
              sql: "DELETE FROM sign_in_seen WHERE user_id = ? AND kind = ? AND (last_seen, value) NOT IN (SELECT last_seen, value FROM sign_in_seen WHERE user_id = ? AND kind = ? ORDER BY last_seen DESC, value DESC LIMIT ?)",
              params: [input.userId, "address", input.userId, "address", SEEN_CAP],
            },
            {
              sql: "DELETE FROM sign_in_seen WHERE user_id = ? AND kind = ? AND (last_seen, value) NOT IN (SELECT last_seen, value FROM sign_in_seen WHERE user_id = ? AND kind = ? ORDER BY last_seen DESC, value DESC LIMIT ?)",
              params: [input.userId, "device", input.userId, "device", SEEN_CAP],
            },
          );
        }
      }

      const statements: Statement[] = source ? [
        {
          sql: "INSERT INTO sign_in_attempts (id, at, outcome, source, typed_name, user_id, device, new_address, new_device) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
          params: [
            id,
            at,
            input.outcome,
            source,
            cleanTypedName(input.typedName),
            input.userId ?? null,
            device,
            newAddress ? 1 : 0,
            newDevice ? 1 : 0,
          ],
        },
        {
          sql: "INSERT INTO sign_in_hourly (hour, outcome, count) VALUES (?, ?, 1) ON CONFLICT(hour, outcome) DO UPDATE SET count = count + 1",
          params: [hour, input.outcome],
        },
        ...seenStatements,
      ] : [{
        sql: "INSERT INTO sign_in_hourly (hour, outcome, count) VALUES (?, ?, 1) ON CONFLICT(hour, outcome) DO UPDATE SET count = count + 1",
        params: [hour, aggregateOnly ? input.outcome : "unresolved"],
      }];

      await database.batch(statements);
      return source ? id : undefined;
    } catch (error) {
      const now = this.now();
      if (this.lastWriteWarningAt === undefined || now - this.lastWriteWarningAt >= WARNING_INTERVAL_MS) {
        this.lastWriteWarningAt = now;
        log("WARN", "Sign-in history write failed", {
          reason: error instanceof Error ? error.message : String(error),
        });
      }
      return undefined;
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
      `SELECT id, at, outcome, source, typed_name, user_id, device, new_address, new_device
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

  async prune(): Promise<void> {
    const database = this.database;
    if (!database) return;
    const now = this.now();
    await database.run("DELETE FROM sign_in_attempts WHERE at < ?", [now - ATTEMPT_RETENTION_MS]);
    const remaining = await database.get<{ count: number }>("SELECT COUNT(*) AS count FROM sign_in_attempts");
    const excess = Math.max(0, (remaining?.count ?? 0) - ATTEMPT_CAP);
    if (excess > 0) {
      await database.run(
        "DELETE FROM sign_in_attempts WHERE id IN (SELECT id FROM sign_in_attempts ORDER BY at ASC, id ASC LIMIT ?)",
        [excess],
      );
    }
    await database.run("DELETE FROM sign_in_hourly WHERE hour < ?", [Math.floor((now - HOURLY_RETENTION_MS) / HOUR_MS)]);
    await database.run("DELETE FROM sign_in_seen WHERE last_seen < ?", [now - SEEN_RETENTION_MS]);
  }
}
