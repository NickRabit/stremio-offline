import { addonInstallationActive, addonInstallationSid } from "./addon-installation.js";
import type { ClientAddress } from "./client-address.js";
import { homeVerdict } from "./home-network.js";
import { log } from "./logger.js";
import { StorageError, type AppDatabase, type Statement } from "./storage/app-database.js";
import type { UserRecord } from "./users.js";

const DAY_MS = 24 * 3_600_000;
const ACTIVE_MS = 5 * 60_000;
const WARNING_INTERVAL_MS = 60_000;

const dayOf = (at: number) => Math.floor(at / DAY_MS);

/** The link that answers now: none for a disabled account, one that must change its password,
 *  or a link left behind by a new account secret. */
const liveSid = (user: UserRecord): string | undefined =>
  user.disabled || user.mustChangePassword || !addonInstallationActive(user) ? undefined : addonInstallationSid(user);

/** When an account's Stremio addon link was last used, kept per link: a rotated or revoked link
 *  starts over. */
interface UseRow {
  sid: string;
  address: string | null;
  firstSeen: number;
  lastSeen: number;
  /** The last use SQLite has acknowledged; a failed write leaves it, so shutdown tries again. */
  stored: number;
  /** When a write was last started, so a day's first use writes once even while it fails. */
  attempted: number;
}

interface StoredRow {
  user_id: string;
  sid: string;
  address: string | null;
  first_seen: number;
  last_seen: number;
}

export interface AddonUseView {
  address: string | null;
  home: boolean | null;
  firstSeenAt: number;
  lastSeenAt: number;
  active: boolean;
}

/** The addon link signs no device in, so the device list never sees it. Its use is held in
 *  memory and written when the link is first used, on the first use of a new day and at
 *  shutdown. */
export class AddonUseRegistry {
  private database: AppDatabase | undefined;
  private readonly rows = new Map<string, UseRow>();
  private readonly now: () => number;
  private readonly homeNetworks: () => readonly string[];
  private lastWarningAt: number | undefined;

  constructor(deps: { now(): number; homeNetworks?(): readonly string[] }) {
    this.now = deps.now;
    this.homeNetworks = deps.homeNetworks ?? (() => []);
  }

  async attachDatabase(database: AppDatabase): Promise<void> {
    this.database = database;
    try {
      const rows = await database.all<StoredRow>("SELECT user_id, sid, address, first_seen, last_seen FROM addon_use");
      for (const row of rows) {
        this.rows.set(row.user_id, {
          sid: row.sid, address: row.address, firstSeen: row.first_seen, lastSeen: row.last_seen,
          stored: row.last_seen, attempted: row.last_seen,
        });
      }
    } catch (error) {
      this.warn("Addon use could not be read", error);
    }
  }

  /** `sid` is the link a media ticket was issued for: a ticket outliving its link is no use of
   *  the link that replaced it. */
  note(user: UserRecord, client: ClientAddress, sid = liveSid(user)): void {
    if (!sid || sid !== liveSid(user)) return;
    const now = this.now();
    const address = client.resolved ? client.address : null;
    const row = this.rows.get(user.id);
    if (!row || row.sid !== sid) {
      const created: UseRow = { sid, address, firstSeen: now, lastSeen: now, stored: 0, attempted: now };
      this.rows.set(user.id, created);
      this.write(user.id, created);
      return;
    }
    row.lastSeen = now;
    row.address = address;
    if (dayOf(row.attempted) === dayOf(now)) return;
    row.attempted = now;
    this.write(user.id, row);
  }

  private current(user: UserRecord): UseRow | undefined {
    const row = this.rows.get(user.id);
    const sid = liveSid(user);
    return row && sid && row.sid === sid ? row : undefined;
  }

  lastSeen(user: UserRecord): number | undefined {
    return this.current(user)?.lastSeen;
  }

  view(user: UserRecord): AddonUseView | undefined {
    const row = this.current(user);
    if (!row) return undefined;
    const verdict = homeVerdict(row.address ?? undefined, this.homeNetworks());
    return {
      address: row.address,
      home: verdict === "unknown" ? null : verdict === "home",
      firstSeenAt: row.firstSeen,
      lastSeenAt: row.lastSeen,
      active: this.now() - row.lastSeen < ACTIVE_MS,
    };
  }

  /** Writes the uses since the last write, so a restart does not move them back. */
  async flush(): Promise<void> {
    const database = this.database;
    if (!database) return;
    const statements: Statement[] = [];
    const written: Array<[UseRow, number]> = [];
    for (const [userId, row] of this.rows) {
      if (row.lastSeen === row.stored) continue;
      statements.push(this.upsert(userId, row));
      written.push([row, row.lastSeen]);
    }
    if (!statements.length) return;
    await database.batch(statements);
    for (const [row, at] of written) row.stored = Math.max(row.stored, at);
  }

  /** Drops the rows of accounts gone and of links rotated or revoked since. */
  async prune(users: readonly UserRecord[]): Promise<void> {
    const byId = new Map(users.map((user) => [user.id, user]));
    const gone: string[] = [];
    for (const [userId, row] of this.rows) {
      const user = byId.get(userId);
      if (user && addonInstallationSid(user) === row.sid) continue;
      this.rows.delete(userId);
      gone.push(userId);
    }
    const database = this.database;
    if (!database || !gone.length) return;
    await database.batch(gone.map((userId) => ({ sql: "DELETE FROM addon_use WHERE user_id = ?", params: [userId] })));
  }

  private upsert(userId: string, row: UseRow): Statement {
    return {
      sql: `INSERT INTO addon_use (user_id, sid, address, first_seen, last_seen) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET sid = excluded.sid, address = excluded.address,
          first_seen = excluded.first_seen, last_seen = excluded.last_seen`,
      params: [userId, row.sid, row.address, row.firstSeen, row.lastSeen],
    };
  }

  private write(userId: string, row: UseRow): void {
    const database = this.database;
    if (!database) return;
    const at = row.lastSeen;
    void database.batch([this.upsert(userId, row)])
      .then(() => { row.stored = Math.max(row.stored, at); })
      .catch((error: unknown) => this.warn("Addon use could not be saved", error));
  }

  private warn(message: string, error: unknown): void {
    if (error instanceof StorageError && error.code === "closed") return;
    const now = this.now();
    if (this.lastWarningAt !== undefined && now - this.lastWarningAt < WARNING_INTERVAL_MS) return;
    this.lastWarningAt = now;
    log("WARN", message, { reason: error instanceof Error ? error.message : String(error) });
  }
}
