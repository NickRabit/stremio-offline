import { storedTvUpdate, supportsTvUpdateRequest, TV_UPDATE_REQUEST_MIN_VERSION, type TvUpdate } from "./tv-update.js";
import { createHash, randomBytes } from "node:crypto";
import type { SessionInfo } from "./auth.js";
import type { ClientAddress } from "./client-address.js";
import { AppError } from "./errors.js";
import { homeVerdict } from "./home-network.js";
import { log } from "./logger.js";
import { cleanDeviceName, deviceDescription } from "./sign-in-history.js";
import { StorageError, type AppDatabase, type Statement } from "./storage/app-database.js";
import type { UserRecord } from "./users.js";

const HOUR_MS = 3_600_000;
/** A row whose session was just re-issued under a new secret (a password change, two-step
 *  sign-in, Sign out other devices) looks dead until the device's next request moves it.
 *  Pruning waits this long so such a row keeps its name. */
const PRUNE_GRACE_MS = 2 * 24 * HOUR_MS;
const ACTIVE_MS = 5 * 60_000;
const WARNING_INTERVAL_MS = 60_000;
const UPDATE_REQUEST_TTL_MS = 24 * HOUR_MS;
const UPDATE_ACK_WINDOW_MS = 60 * 60_000;
const UPDATE_REPORT_SAVE_MS = 6 * 60 * 60_000;
const UPDATE_CLOCK_SKEW_MS = 5 * 60_000;
const UPDATE_MAX_LIFETIME_MS = UPDATE_REQUEST_TTL_MS + UPDATE_ACK_WINDOW_MS;

export type DeviceKind = "tv" | "phone" | "desktop" | "browser" | "addon" | "unknown";
export type TvUpdateRequestState = "requested" | "delivered" | "acknowledged" | "completed" | "expired";
export type TvUpdateRequestOutcome = "disabled" | "no-update" | "staged" | "failed" | "unavailable" | "invalid";

interface StoredTvUpdateRequest {
  id: string;
  userId: string;
  sid: string;
  secretTag: string;
  requestedBy: string;
  requestedAt: number;
  expiresAt: number;
  deliveredAt: number | null;
  acknowledgedAt: number | null;
  finishedAt: number | null;
  outcome: TvUpdateRequestOutcome | null;
}

export interface TvUpdateRequestView {
  id: string;
  state: TvUpdateRequestState;
  outcome: TvUpdateRequestOutcome | null;
  requestedAt: number;
  expiresAt: number;
  deliveredAt: number | null;
  acknowledgedAt: number | null;
  finishedAt: number | null;
}

/** One signed-in device. A row outlives the session id it was created for: the device key in
 *  the token survives renewal, rotation and profile switches, so the row is re-pointed instead
 *  of duplicated. Whether it still signs anybody in is decided when it is read. */
interface DeviceRow {
  tvUpdate?: TvUpdate;
  /** When the report on disk was made; later ones that said the same are only in memory. */
  updateSavedAt?: number;
  updateRequest?: StoredTvUpdateRequest;
  reportChannel?: { id: string; sequence: number };
  id: string;
  key: string;
  userId: string;
  sid: string;
  secretTag: string;
  description: string;
  reportedName: string | null;
  customName: string | null;
  address: string | null;
  firstSeen: number;
  lastSeen: number;
  expiresAt: number;
  /** The token's own ceiling, which a revocation has to outlast. */
  maxExpiresAt: number;
  /** The browser notification subscription this device saved, so signing it out stops them. */
  pushEndpoint: string | null;
}

interface StoredRow {
  tv_update: string | null;
  tv_update_request: string | null;
  id: string;
  device_key: string;
  user_id: string;
  sid: string;
  secret_tag: string;
  description: string;
  reported_name: string | null;
  custom_name: string | null;
  address: string | null;
  first_seen: number;
  last_seen: number;
  expires_at: number;
  max_expires_at: number;
  push_endpoint: string | null;
}

export interface DeviceView {
  tvUpdate?: TvUpdate;
  tvUpdateRequest?: TvUpdateRequestView;
  id: string;
  name: string | null;
  customName: string | null;
  reportedName: string | null;
  description: string;
  kind: DeviceKind;
  address: string | null;
  home: boolean | null;
  firstSeenAt: number;
  lastSeenAt: number;
  active: boolean;
  playing: boolean;
  current: boolean;
  expiresAt: number;
  remembered?: boolean;
}

export interface FoundDevice {
  sid: string;
  key: string;
  expiresAt: number;
  maxExpiresAt: number;
  pushEndpoint: string | null;
}

export interface Observation {
  info: SessionInfo;
  user: UserRecord;
  /** Only the call every client makes at start creates a row and refreshes what the device
   *  says about itself. A media read carries the player's user agent, not the app's. */
  identify: boolean;
  userAgent?: string;
  /** Absent when the request carried no name header: the name the row has stays. An empty
   *  header clears it. */
  reportedName?: string | null;
  address(): ClientAddress;
}

const tagCache = new Map<string, string>();
/** Which secret a row was seen under, without keeping the secret itself. */
export function secretTag(secret: string): string {
  let tag = tagCache.get(secret);
  if (!tag) {
    if (tagCache.size > 1000) tagCache.clear();
    tag = createHash("sha256").update("device-row\0").update(secret).digest("hex").slice(0, 16);
    tagCache.set(secret, tag);
  }
  return tag;
}

export const deviceKeyOf = (info: Pick<SessionInfo, "sid" | "device">): string => info.device ?? info.sid;

/** The app for Apple TV is updated by Apple, never from here. */
const updatesFromServer = (row: DeviceRow): boolean => row.description === "Android TV app";

export function deviceKind(description: string): DeviceKind {
  if (description === "iPhone app" || description === "iPad app") return "phone";
  if (description === "Android TV app" || description === "Apple TV app") return "tv";
  if (description.startsWith("Desktop app")) return "desktop";
  if (/· (iOS|Android)$/.test(description)) return "phone";
  if (description === "Unknown") return "unknown";
  return "browser";
}

/** The header value is percent-encoded by the client, since a header carries no Czech letters. */
export function readDeviceNameHeader(value: string | undefined): string | null {
  if (!value) return null;
  try {
    return cleanDeviceName(decodeURIComponent(value));
  } catch {
    return null;
  }
}

const dayOf = (at: number) => Math.floor(at / (24 * HOUR_MS));

const updateOutcomes: readonly TvUpdateRequestOutcome[] = ["disabled", "no-update", "staged", "failed", "unavailable", "invalid"];
const updateTimestamp = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

function storedUpdateRequest(json: string | null, now: number): StoredTvUpdateRequest | undefined {
  if (!json) return;
  try {
    const value = JSON.parse(json) as Partial<StoredTvUpdateRequest>;
    if (typeof value.id !== "string" || !/^[A-Za-z0-9_-]{24}$/.test(value.id)
      || typeof value.userId !== "string" || typeof value.sid !== "string" || typeof value.secretTag !== "string"
      || typeof value.requestedBy !== "string"
      || !updateTimestamp(value.requestedAt) || !updateTimestamp(value.expiresAt)
      || value.expiresAt <= value.requestedAt
      || value.requestedAt > now + UPDATE_CLOCK_SKEW_MS
      || value.expiresAt - value.requestedAt > UPDATE_MAX_LIFETIME_MS
      || !(value.deliveredAt === null || updateTimestamp(value.deliveredAt))
      || !(value.acknowledgedAt === null || updateTimestamp(value.acknowledgedAt))
      || !(value.finishedAt === null || updateTimestamp(value.finishedAt))
      || !(value.outcome === null || updateOutcomes.includes(value.outcome as TvUpdateRequestOutcome))
      || (value.deliveredAt !== null && value.deliveredAt! < value.requestedAt)
      || (value.deliveredAt !== null && value.deliveredAt! > value.requestedAt + UPDATE_REQUEST_TTL_MS)
      || (value.acknowledgedAt !== null && (value.deliveredAt === null || value.acknowledgedAt < value.deliveredAt))
      || (value.acknowledgedAt !== null && value.acknowledgedAt > value.requestedAt + UPDATE_REQUEST_TTL_MS)
      || (value.acknowledgedAt !== null && value.acknowledgedAt > value.expiresAt)
      || (value.finishedAt !== null && (value.acknowledgedAt === null || value.finishedAt < value.acknowledgedAt))
      || (value.finishedAt !== null && value.finishedAt > value.expiresAt)
      || (value.finishedAt === null) !== (value.outcome === null)) return;
    return value as StoredTvUpdateRequest;
  } catch { /* A bad optional request must not prevent device recovery. */ }
}

function updateRequestView(request: StoredTvUpdateRequest, now: number): TvUpdateRequestView {
  const state: TvUpdateRequestState = request.finishedAt !== null ? "completed"
    : now >= request.expiresAt ? "expired"
      : request.acknowledgedAt !== null ? "acknowledged"
        : request.deliveredAt !== null ? "delivered" : "requested";
  return {
    id: request.id,
    state,
    outcome: request.outcome,
    requestedAt: request.requestedAt,
    expiresAt: request.expiresAt,
    deliveredAt: request.deliveredAt,
    acknowledgedAt: request.acknowledgedAt,
    finishedAt: request.finishedAt,
  };
}

const sameUpdate = (left: TvUpdate, right: TvUpdate): boolean => {
  const facts = (update: TvUpdate) => JSON.stringify({ ...update, reportedAt: 0, checkedAt: 0, attemptedAt: 0 });
  return facts(left) === facts(right);
};

function requestOutcome(update: TvUpdate): TvUpdateRequestOutcome | undefined {
  if (update.phase === "off") return "disabled";
  if (update.check === "unavailable") return "unavailable";
  if (update.check === "invalid") return "invalid";
  if (update.check !== "ok") return;
  if (update.phase === "failed") return "failed";
  if (update.phase === "ready" || update.phase === "confirmation" || update.phase === "installing") return "staged";
  if (update.phase === "idle") return "no-update";
}

/** Rows live in memory and in SQLite. A request reads only the map; a row is written when the
 *  session behind it changes, when its expiry moves, when the device describes itself
 *  differently, or on the first request of a new day. Without a database the list still works
 *  and is rebuilt from the devices' next start after a restart. */
export class DeviceRegistry {
  private database: AppDatabase | undefined;
  private loaded = true;
  private ready = true;
  private readonly byKey = new Map<string, DeviceRow>();
  private readonly recent = new Map<string, { at: number; address: string | null }>();
  private readonly now: () => number;
  private readonly homeNetworks: () => readonly string[];
  private lastWarningAt: number | undefined;

  constructor(deps: { now(): number; homeNetworks?(): readonly string[] }) {
    this.now = deps.now;
    this.homeNetworks = deps.homeNetworks ?? (() => []);
  }

  async attachDatabase(database: AppDatabase): Promise<void> {
    this.database = database;
    this.ready = false;
    try {
      const rows = await database.all<StoredRow>(
        "SELECT id, device_key, user_id, sid, secret_tag, description, reported_name, custom_name, address, first_seen, last_seen, expires_at, max_expires_at, push_endpoint, tv_update, tv_update_request FROM devices",
      );
      for (const row of rows) {
        this.byKey.set(row.device_key, {
          id: row.id,
          key: row.device_key,
          userId: row.user_id,
          sid: row.sid,
          secretTag: row.secret_tag,
          description: row.description,
          reportedName: row.reported_name,
          customName: row.custom_name,
          address: row.address,
          firstSeen: row.first_seen,
          lastSeen: row.last_seen,
          expiresAt: row.expires_at,
          maxExpiresAt: row.max_expires_at,
          pushEndpoint: row.push_endpoint,
          tvUpdate: storedTvUpdate(row.tv_update),
          updateRequest: storedUpdateRequest(row.tv_update_request, this.now()),
        });
      }
    } catch (error) {
      this.loaded = false;
      this.warn("Signed-in devices could not be read", error);
    } finally {
      this.ready = true;
    }
  }

  get persistent(): boolean {
    return this.database !== undefined && this.loaded;
  }

  observe(input: Observation): void {
    if (!this.ready) return;
    const { info, user } = input;
    const key = deviceKeyOf(info);
    const now = this.now();
    const row = this.byKey.get(key);
    if (!row && !input.identify) return;
    const resolved = input.address();
    const address = resolved.resolved ? resolved.address : null;
    this.recent.set(key, { at: now, address });
    if (!row) {
      const created: DeviceRow = {
        id: randomBytes(9).toString("base64url"),
        key,
        userId: info.userId,
        sid: info.sid,
        secretTag: secretTag(user.secret),
        description: deviceDescription(input.userAgent),
        reportedName: input.reportedName ?? null,
        customName: null,
        address,
        firstSeen: now,
        lastSeen: now,
        expiresAt: info.expiresAt,
        maxExpiresAt: info.maxExpiresAt,
        pushEndpoint: null,
      };
      this.byKey.set(key, created);
      this.write(created);
      return;
    }
    const tag = secretTag(user.secret);
    const same = row.userId === info.userId && row.sid === info.sid && row.secretTag === tag;
    // One session can still send an older cookie beside its renewed one: the row keeps the
    // latest expiry it has seen, so a sign-out revokes long enough and the two do not take
    // turns writing.
    const expiresAt = same ? Math.max(row.expiresAt, info.expiresAt) : info.expiresAt;
    const maxExpiresAt = same ? Math.max(row.maxExpiresAt, info.maxExpiresAt) : info.maxExpiresAt;
    let changed = !same
      || expiresAt - row.expiresAt > HOUR_MS
      || maxExpiresAt - row.maxExpiresAt > HOUR_MS
      || dayOf(row.lastSeen) !== dayOf(now);
    if (input.identify) {
      const description = deviceDescription(input.userAgent);
      if (description !== "Unknown" && description !== row.description) {
        row.description = description;
        if (!updatesFromServer(row)) delete row.updateRequest;
        changed = true;
      }
      if (input.reportedName !== undefined && input.reportedName !== row.reportedName) {
        row.reportedName = input.reportedName;
        changed = true;
      }
    }
    if (!changed) return;
    if (!same) {
      delete row.reportChannel;
      delete row.updateRequest;
    }
    if (row.userId !== info.userId) {
      delete row.tvUpdate;
      delete row.updateRequest;
      // A profile switch hands the device to another account: a name one account gave it and
      // the other account's notifications stay behind.
      row.customName = null;
      row.pushEndpoint = null;
    }
    row.userId = info.userId;
    row.sid = info.sid;
    row.secretTag = tag;
    row.expiresAt = expiresAt;
    row.maxExpiresAt = maxExpiresAt;
    row.lastSeen = now;
    row.address = address;
    this.write(row);
  }

  /** The asking device was handed a cookie for a new secret or another account: its row
   *  follows at once, so a device that goes quiet afterwards is not pruned as signed out. */
  adopt(key: string, next: { userId: string; sid: string; secret: string; expiresAt: number; maxExpiresAt: number }): void {
    const row = this.byKey.get(key);
    if (!row) return;
    const tag = secretTag(next.secret);
    if (row.userId === next.userId && row.sid === next.sid && row.secretTag === tag) return;
    delete row.reportChannel;
    delete row.updateRequest;
    if (row.userId !== next.userId) {
      delete row.tvUpdate;
      row.customName = null;
      row.pushEndpoint = null;
    }
    row.userId = next.userId;
    row.sid = next.sid;
    row.secretTag = tag;
    row.expiresAt = next.expiresAt;
    row.maxExpiresAt = next.maxExpiresAt;
    this.write(row);
  }

  private valid(row: DeviceRow, users: readonly UserRecord[], now: number): UserRecord | undefined {
    const user = users.find((candidate) => candidate.id === row.userId);
    return user && this.validFor(row, user, now) ? user : undefined;
  }

  private validFor(row: DeviceRow, user: UserRecord, now: number): boolean {
    if (user.disabled) return false;
    if (secretTag(user.secret) !== row.secretTag) return false;
    if (user.revoked?.[row.sid]) return false;
    return row.expiresAt > now;
  }

  list(userId: string, users: readonly UserRecord[], context: { currentKey?: string; playing: ReadonlySet<string> }): DeviceView[] {
    const now = this.now();
    const homeNetworks = this.homeNetworks();
    const views: DeviceView[] = [];
    for (const row of this.byKey.values()) {
      if (row.userId !== userId || !this.valid(row, users, now)) continue;
      const recent = this.recent.get(row.key);
      // A request whose address could not be read leaves it unknown, not the last one seen.
      const address = recent ? recent.address : row.address;
      const verdict = homeVerdict(address ?? undefined, homeNetworks);
      const lastSeen = Math.max(recent?.at ?? 0, row.lastSeen);
      views.push({
        id: row.id,
        name: row.customName ?? row.reportedName,
        customName: row.customName,
        reportedName: row.reportedName,
        description: row.description,
        kind: deviceKind(row.description),
        address,
        home: verdict === "unknown" ? null : verdict === "home",
        firstSeenAt: row.firstSeen,
        lastSeenAt: lastSeen,
        active: now - lastSeen < ACTIVE_MS,
        playing: context.playing.has(row.sid),
        ...(row.tvUpdate && updatesFromServer(row) ? { tvUpdate: row.tvUpdate } : {}),
        ...(row.updateRequest && updatesFromServer(row)
          ? { tvUpdateRequest: updateRequestView(row.updateRequest, now) } : {}),
        current: row.key === context.currentKey,
        expiresAt: row.expiresAt,
      });
    }
    return views.sort((a, b) => Number(b.current) - Number(a.current) || b.lastSeenAt - a.lastSeenAt);
  }

  private reportingRow(info: SessionInfo, user: UserRecord): DeviceRow | undefined {
    const row = this.byKey.get(deviceKeyOf(info));
    if (row && row.userId === user.id && row.sid === info.sid && deviceKind(row.description) === "tv"
      && this.validFor(row, user, this.now())) return row;
  }

  /** The public id of the television this session belongs to; nothing for any other device. */
  televisionId(info: SessionInfo, user: UserRecord): string | undefined {
    return this.reportingRow(info, user)?.id;
  }

  openReportChannel(info: SessionInfo, user: UserRecord): string | undefined {
    const row = this.reportingRow(info, user);
    if (!row || !updatesFromServer(row)) return;
    row.reportChannel = { id: randomBytes(18).toString("base64url"), sequence: 0 };
    return row.reportChannel.id;
  }

  canReportUpdate(info: SessionInfo, user: UserRecord): boolean {
    const row = this.reportingRow(info, user);
    return row !== undefined && updatesFromServer(row);
  }

  /** A command handoff is not viewer activity, but the name it carries is still the device's. */
  describeCurrent(info: SessionInfo, user: UserRecord, details: { userAgent?: string; reportedName?: string | null }): void {
    const row = this.reportingRow(info, user);
    if (!row) return;
    let changed = false;
    if (details.userAgent !== undefined) {
      const description = deviceDescription(details.userAgent);
      if (description !== "Unknown" && description !== row.description) {
        row.description = description;
        if (!updatesFromServer(row)) delete row.updateRequest;
        changed = true;
      }
    }
    if (details.reportedName !== undefined && details.reportedName !== row.reportedName) {
      row.reportedName = details.reportedName;
      changed = true;
    }
    if (changed) this.write(row);
  }

  reportUpdate(info: SessionInfo, user: UserRecord, id: string, sequence: number, update: TvUpdate): boolean {
    const row = this.reportingRow(info, user);
    if (!row || !row.reportChannel || row.reportChannel.id !== id ||
      !Number.isSafeInteger(sequence) || sequence <= row.reportChannel.sequence) return false;
    row.reportChannel.sequence = sequence;
    const { requestId, ...snapshot } = update;
    const before = row.tvUpdate;
    row.updateSavedAt ??= before?.reportedAt;
    row.tvUpdate = snapshot;
    const request = row.updateRequest;
    const requestBefore = JSON.stringify(request);
    const now = this.now();
    if (requestId && request?.id === requestId && request.deliveredAt !== null
      && request.expiresAt > now && request.finishedAt === null) {
      if (request.acknowledgedAt === null) {
        request.acknowledgedAt = now;
        request.expiresAt = now + UPDATE_ACK_WINDOW_MS;
      }
      const outcome = requestOutcome(update);
      if (outcome) {
        request.finishedAt = now;
        request.outcome = outcome;
      }
    }
    // An open TV checks every half hour. The list reads memory, so a report that only moves its times
    // reaches the disk just often enough not to look stale after a restart.
    if (!before || JSON.stringify(request) !== requestBefore || !sameUpdate(before, snapshot)
      || snapshot.reportedAt - row.updateSavedAt! >= UPDATE_REPORT_SAVE_MS) {
      row.updateSavedAt = snapshot.reportedAt;
      // A write that failed is made up for by the next report, however little that one changes.
      void this.save(row).catch((error: unknown) => {
        row.updateSavedAt = 0;
        this.warn("A TV update report could not be saved", error);
      });
    }
    return true;
  }

  async requestUpdate(
    userId: string,
    id: string,
    users: readonly UserRecord[],
    requestedBy: string,
  ): Promise<{ request: TvUpdateRequestView; created: boolean } | undefined> {
    const now = this.now();
    const row = [...this.byKey.values()].find((candidate) =>
      candidate.id === id && candidate.userId === userId && updatesFromServer(candidate)
      && this.valid(candidate, users, now));
    if (!row) return;
    if (row.tvUpdate && !supportsTvUpdateRequest(row.tvUpdate.installed)) {
      throw new AppError(
        `This TV reports ${row.tvUpdate.installed}. Remote updates require ${TV_UPDATE_REQUEST_MIN_VERSION} or newer. Update the TV app first.`,
        "err.tvUpdateUnsupported",
        409,
        { version: row.tvUpdate.installed, required: TV_UPDATE_REQUEST_MIN_VERSION },
      );
    }
    const current = row.updateRequest;
    if (current && current.finishedAt === null && now < current.expiresAt) {
      return { request: updateRequestView(current, now), created: false };
    }
    const next: StoredTvUpdateRequest = {
      id: randomBytes(18).toString("base64url"),
      userId: row.userId,
      sid: row.sid,
      secretTag: row.secretTag,
      requestedBy,
      requestedAt: now,
      expiresAt: now + UPDATE_REQUEST_TTL_MS,
      deliveredAt: null,
      acknowledgedAt: null,
      finishedAt: null,
      outcome: null,
    };
    row.updateRequest = next;
    try {
      await this.save(row);
    } catch (error) {
      if (row.updateRequest === next) row.updateRequest = current;
      throw error;
    }
    return { request: updateRequestView(next, now), created: true };
  }

  async claimUpdateRequest(info: SessionInfo, user: UserRecord): Promise<TvUpdateRequestView | undefined> {
    const row = this.reportingRow(info, user);
    const request = row?.updateRequest;
    const now = this.now();
    if (!row || !request || request.userId !== info.userId || request.sid !== info.sid
      || request.secretTag !== row.secretTag || request.finishedAt !== null
      || request.acknowledgedAt !== null || now >= request.expiresAt) return;
    if (request.deliveredAt === null) {
      request.deliveredAt = now;
      try {
        await this.save(row);
      } catch (error) {
        request.deliveredAt = null;
        this.warn("A TV update request could not be delivered", error);
        return;
      }
    }
    return updateRequestView(request, now);
  }

  nameOf(key: string): string | undefined {
    const row = this.byKey.get(key);
    return row?.customName ?? row?.reportedName ?? undefined;
  }

  /** The name somebody gave the device, or what kind of device it is. */
  labelOf(key: string): string | undefined {
    return this.nameOf(key) ?? this.byKey.get(key)?.description;
  }

  has(key: string): boolean {
    return this.byKey.has(key);
  }

  validRows(users: readonly UserRecord[]): Array<{ key: string; userId: string; sid: string; expiresAt: number }> {
    const now = this.now();
    const rows: Array<{ key: string; userId: string; sid: string; expiresAt: number }> = [];
    for (const row of this.byKey.values()) {
      if (this.valid(row, users, now)) {
        rows.push({ key: row.key, userId: row.userId, sid: row.sid, expiresAt: row.expiresAt });
      }
    }
    return rows;
  }

  /** The row of one account by its public id, if it still signs that account in. */
  find(userId: string, id: string, users: readonly UserRecord[]): FoundDevice | undefined {
    const now = this.now();
    for (const row of this.byKey.values()) {
      if (row.id === id && row.userId === userId && this.valid(row, users, now)) {
        return { sid: row.sid, key: row.key, expiresAt: row.expiresAt, maxExpiresAt: row.maxExpiresAt, pushEndpoint: row.pushEndpoint };
      }
    }
    return undefined;
  }

  /** Signed-in devices per account, counted in one pass for the whole user list. */
  counts(users: readonly UserRecord[]): Map<string, number> {
    const now = this.now();
    const counts = new Map<string, number>();
    const byId = new Map(users.map((user) => [user.id, user]));
    for (const row of this.byKey.values()) {
      const user = byId.get(row.userId);
      if (user && this.validFor(row, user, now)) counts.set(row.userId, (counts.get(row.userId) ?? 0) + 1);
    }
    return counts;
  }

  /** When each account last used any of its signed-in devices. */
  lastUse(users: readonly UserRecord[]): Map<string, number> {
    const now = this.now();
    const last = new Map<string, number>();
    const byId = new Map(users.map((user) => [user.id, user]));
    for (const row of this.byKey.values()) {
      const user = byId.get(row.userId);
      if (!user || !this.validFor(row, user, now)) continue;
      const seen = Math.max(this.recent.get(row.key)?.at ?? 0, row.lastSeen);
      if (seen > (last.get(row.userId) ?? 0)) last.set(row.userId, seen);
    }
    return last;
  }

  /** Writes the last-used times held only in memory, so a restart does not move them back. */
  async flush(): Promise<void> {
    if (!this.database) return;
    const changed: DeviceRow[] = [];
    for (const row of this.byKey.values()) {
      const recent = this.recent.get(row.key);
      if (!recent || recent.at <= row.lastSeen) continue;
      row.lastSeen = recent.at;
      row.address = recent.address;
      changed.push(row);
    }
    await Promise.all(changed.map((row) => this.save(row)));
  }

  /** Remembers which notification subscription belongs to a device. Written only when it
   *  changes; another row holding the same subscription lets go of it. */
  linkPush(key: string, endpoint: string): void {
    const row = this.byKey.get(key);
    if (!row || row.pushEndpoint === endpoint) return;
    for (const other of this.byKey.values()) {
      if (other !== row && other.pushEndpoint === endpoint) {
        other.pushEndpoint = null;
        this.write(other);
      }
    }
    row.pushEndpoint = endpoint;
    this.write(row);
  }

  /** Saved before it answers: a name the owner typed must not vanish at the next restart
   *  with nobody told. */
  async rename(userId: string, id: string, name: string | null, users: readonly UserRecord[]): Promise<boolean> {
    const found = this.find(userId, id, users);
    if (!found) return false;
    const row = this.byKey.get(found.key)!;
    if (row.customName === name) return true;
    const before = row.customName;
    row.customName = name;
    try {
      await this.save(row);
    } catch (error) {
      // Only this rename is undone: a later one that already landed stays.
      if (row.customName === name) row.customName = before;
      throw error;
    }
    return true;
  }

  /** The longest a session has been seen to live, whichever of its cookies asks: what its
   *  revocation has to outlast. */
  widest<T extends Pick<SessionInfo, "sid" | "expiresAt" | "maxExpiresAt">>(key: string, info: T): T {
    const row = this.byKey.get(key);
    if (!row || row.sid !== info.sid) return info;
    return { ...info, expiresAt: Math.max(info.expiresAt, row.expiresAt), maxExpiresAt: Math.max(info.maxExpiresAt, row.maxExpiresAt) };
  }

  expiryOf(key: string, sid: string): number | undefined {
    const row = this.byKey.get(key);
    return row?.sid === sid ? row.expiresAt : undefined;
  }

  /** A subscription the browser removed from this account belongs to no device of it any more. */
  unlinkPush(userId: string, endpoint: string): void {
    for (const row of this.byKey.values()) {
      if (row.userId !== userId || row.pushEndpoint !== endpoint) continue;
      row.pushEndpoint = null;
      this.write(row);
    }
  }

  forget(key: string): void {
    const row = this.byKey.get(key);
    if (!row) return;
    this.byKey.delete(key);
    this.recent.delete(key);
    this.remove([row.id]);
  }

  /** Every row of an account, except the device that asked, once its other sessions ended. */
  forgetAccount(userId: string, keep?: string | ReadonlySet<string>): void {
    const ids: string[] = [];
    for (const [key, row] of this.byKey) {
      if (row.userId !== userId || (typeof keep === "string" ? key === keep : keep?.has(key))) continue;
      this.byKey.delete(key);
      this.recent.delete(key);
      ids.push(row.id);
    }
    this.remove(ids);
  }

  /** Drops the rows that no longer sign anybody in: expired, revoked, a secret rotated, an
   *  account gone. Run with the other maintenance, never on a request. */
  async prune(users: readonly UserRecord[]): Promise<void> {
    const now = this.now();
    const ids: string[] = [];
    const byId = new Map(users.map((user) => [user.id, user]));
    for (const [key, row] of this.byKey) {
      const user = byId.get(row.userId);
      if (user && this.validFor(row, user, now)) continue;
      const seen = Math.max(this.recent.get(key)?.at ?? 0, row.lastSeen);
      if (user && !user.disabled && row.expiresAt > now && now - seen < PRUNE_GRACE_MS) continue;
      this.byKey.delete(key);
      this.recent.delete(key);
      ids.push(row.id);
    }
    for (const key of this.recent.keys()) if (!this.byKey.has(key)) this.recent.delete(key);
    await this.removeNow(ids);
  }

  private write(row: DeviceRow): void {
    void this.save(row).catch((error: unknown) => this.warn("A signed-in device could not be saved", error));
  }

  private async save(row: DeviceRow): Promise<void> {
    const database = this.database;
    if (!database) return;
    await database.run(
      `INSERT INTO devices (id, device_key, user_id, sid, secret_tag, description, reported_name, custom_name, address, first_seen, last_seen, expires_at, max_expires_at, push_endpoint, tv_update, tv_update_request)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(device_key) DO UPDATE SET id = excluded.id, user_id = excluded.user_id, sid = excluded.sid,
         secret_tag = excluded.secret_tag, description = excluded.description, reported_name = excluded.reported_name,
         custom_name = excluded.custom_name, address = excluded.address, first_seen = excluded.first_seen,
         last_seen = excluded.last_seen, expires_at = excluded.expires_at, max_expires_at = excluded.max_expires_at,
         push_endpoint = excluded.push_endpoint, tv_update = excluded.tv_update,
         tv_update_request = excluded.tv_update_request`,
      [row.id, row.key, row.userId, row.sid, row.secretTag, row.description, row.reportedName, row.customName,
        row.address, row.firstSeen, row.lastSeen, row.expiresAt, row.maxExpiresAt, row.pushEndpoint,
        row.tvUpdate ? JSON.stringify(row.tvUpdate) : null,
        row.updateRequest ? JSON.stringify(row.updateRequest) : null],
    );
  }

  private remove(ids: string[]): void {
    void this.removeNow(ids).catch((error: unknown) => this.warn("Signed-in devices could not be removed", error));
  }

  private async removeNow(ids: string[]): Promise<void> {
    const database = this.database;
    if (!database || !ids.length) return;
    const statements: Statement[] = ids.map((id) => ({ sql: "DELETE FROM devices WHERE id = ?", params: [id] }));
    await database.batch(statements);
  }

  private warn(message: string, error: unknown): void {
    if (error instanceof StorageError && error.code === "closed") return;
    const now = this.now();
    if (this.lastWarningAt !== undefined && now - this.lastWarningAt < WARNING_INTERVAL_MS) return;
    this.lastWarningAt = now;
    log("WARN", message, { reason: error instanceof Error ? error.message : String(error) });
  }
}
