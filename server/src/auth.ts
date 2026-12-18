import { createHash, createHmac, randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { UserRecord } from "./users.js";

const scrypt = promisify(scryptCallback) as (password: string, salt: Buffer, keylen: number) => Promise<Buffer>;

/** Valid only inside this process. FFmpeg reaches /api/proxy over loopback and has no cookie. */
export const INTERNAL_TOKEN = randomBytes(32).toString("hex");


/** The one account as `state.json` held it before there was a list of users. `migrateUsers`
 *  turns it into a record; boot throws out whatever it leaves behind. */
export interface AuthState {
  username: string; passwordHash: string; secret: string; isDefault: boolean;
  /** Revoked sessions by identifier; the value is when they would have expired anyway. */
  revoked?: Record<string, number>;
}

/** `remember` says whether the cookie outlives the browser; a rotated session keeps it. */
export interface SessionInfo {
  userId: string;
  sid: string;
  expiresAt: number;
  maxExpiresAt: number;
  remember: boolean;
  /** Which device the session lives on. It stays when the session id changes on renewal, a
   *  secret rotation or a profile switch; a token from before it was carried uses its sid. */
  device?: string;
}

const equals = (a: Buffer, b: Buffer) => a.length === b.length && timingSafeEqual(a, b);

/** Comparing through a digest keeps the time constant whatever the two lengths are. */
export const secretEquals = (a: string, b: string) =>
  equals(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());

/** A guess at a name that has no account has to cost the same scrypt round as a
 *  guess at the real one, otherwise the answer arrives sooner and says so. */
export const DECOY_HASH = `scrypt$${randomBytes(16).toString("hex")}$${randomBytes(64).toString("hex")}`;

/** The password is not stored, only its scrypt hash with a random salt. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const derived = await scrypt(password.normalize("NFKC"), salt, 64);
  return `scrypt$${salt.toString("hex")}$${derived.toString("hex")}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, saltHex, hashHex] = stored.split("$");
  if (scheme !== "scrypt" || !saltHex || !hashHex) return false;
  const derived = await scrypt(password.normalize("NFKC"), Buffer.from(saltHex, "hex"), 64);
  return equals(derived, Buffer.from(hashHex, "hex"));
}

/** A signed token with no server-side state, so a restart signs nobody out. Its own session
 *  identifier still allows revoking it before it expires on its own. */
export function createSession(
  secret: string,
  userId: string,
  expiresAt: number,
  sid = randomBytes(12).toString("base64url"),
  remember = true,
  maxExpiresAt?: number,
  device?: string,
): string {
  const payload = Buffer.from(JSON.stringify({
    u: userId,
    e: expiresAt,
    s: sid,
    r: remember ? 1 : 0,
    ...(maxExpiresAt !== undefined && maxExpiresAt > expiresAt ? { m: maxExpiresAt } : {}),
    ...(device && device !== sid ? { d: device } : {}),
  })).toString("base64url");
  return `${payload}.${createHmac("sha256", secret).update(payload).digest("base64url")}`;
}

/** Which user a token names, read before its signature can be checked: the secret that
 *  checks it belongs to that user, so the payload has to be read first. */
export function sessionUserId(token: string | undefined): string | undefined {
  const payload = token?.split(".")[0];
  if (!payload) return undefined;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString()) as { u?: unknown };
    return typeof data.u === "string" && data.u ? data.u : undefined;
  } catch { return undefined; }
}

export function readSession(secret: string, token: string | undefined): SessionInfo | undefined {
  if (!token) return undefined;
  const [payload, signature] = token.split(".");
  if (!payload || !signature) return undefined;
  const expected = createHmac("sha256", secret).update(payload).digest("base64url");
  if (!equals(Buffer.from(signature), Buffer.from(expected))) return undefined;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString()) as {
      u?: string; e?: number; s?: string; r?: number; m?: number; d?: unknown;
    };
    if (!data.u || !data.e || !data.s || data.e < Date.now()) return undefined;
    // A token from before the flag: a session that was not remembered never lived past a day.
    const remember = data.r === undefined ? data.e - Date.now() > 24 * 60 * 60 * 1000 : data.r === 1;
    return {
      userId: data.u,
      sid: data.s,
      expiresAt: data.e,
      maxExpiresAt: typeof data.m === "number" ? data.m : data.e,
      remember,
      device: typeof data.d === "string" && data.d ? data.d : data.s,
    };
  } catch { return undefined; }
}

/** Forgotten sessions would otherwise pile up in the list without end. */
export function pruneRevoked(revoked: Record<string, number> = {}, now = Date.now()): Record<string, number> {
  return Object.fromEntries(Object.entries(revoked).filter(([, expiresAt]) => expiresAt > now));
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  for (const part of (header ?? "").split(";")) {
    const index = part.indexOf("=");
    if (index < 1) continue;
    const name = part.slice(0, index).trim();
    if (name) result[name] = decodeURIComponent(part.slice(index + 1).trim());
  }
  return result;
}

/** Fallback credentials for a forgotten password. They do not replace the stored password; they stand beside it. */
export function envCredentials(): { username: string; password: string } | undefined {
  const username = process.env.ADMIN_USERNAME;
  const password = process.env.ADMIN_PASSWORD;
  return username && password ? { username, password } : undefined;
}

export const SESSION_COOKIE = "stremio_offline_session";
export const DEVICE_COOKIE = "stremio_offline_device";
export const DEFAULT_SESSION_DAYS = 30;
/** Stored as 0; this is the longest lifetime browsers keep. */
export const UNLIMITED_SESSION_DAYS = 400;
export const SESSION_DAY_CHOICES = [0, 1, 7, 30, 90, 365] as const;

const DAY_MS = 24 * 60 * 60 * 1000;

export function isSessionDays(value: unknown): value is number {
  return SESSION_DAY_CHOICES.includes(value as typeof SESSION_DAY_CHOICES[number]);
}

/** Resolved days for an account: absent → 30, 0 → 400. */
export function sessionLifetimeMs(user: Pick<UserRecord, "sessionDays">): number {
  const days = user.sessionDays === undefined
    ? DEFAULT_SESSION_DAYS
    : user.sessionDays === 0
      ? UNLIMITED_SESSION_DAYS
      : user.sessionDays;
  return days * DAY_MS;
}

/** Returns the fresh expiry when a remembered session should be renewed or shortened. */
export function renewedExpiry(info: SessionInfo, lifetimeMs: number, now: number): number | undefined {
  if (!info.remember) return undefined;
  const remaining = info.expiresAt - now;
  return remaining < lifetimeMs - Math.min(lifetimeMs / 2, DAY_MS) || remaining > lifetimeMs + 60_000
    ? now + lifetimeMs
    : undefined;
}

export function revocationExpiry(
  info: Pick<SessionInfo, "expiresAt" | "maxExpiresAt">,
  lifetimeMs: number,
  now: number,
): number {
  return Math.max(info.expiresAt, info.maxExpiresAt, now + lifetimeMs);
}

export function sessionCookie(token: string, remember: boolean, secure: boolean, maxAgeSeconds?: number): string {
  const parts = [`${SESSION_COOKIE}=${token}`, "Path=/", "HttpOnly", "SameSite=Lax"];
  if (maxAgeSeconds !== undefined) parts.push(`Max-Age=${maxAgeSeconds}`);
  else if (remember) parts.push(`Max-Age=${DEFAULT_SESSION_DAYS * 24 * 60 * 60}`);
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function deviceCookie(value: string, secure: boolean): string {
  return `${DEVICE_COOKIE}=${value}; Path=/api; HttpOnly; SameSite=Strict; Max-Age=34560000${secure ? "; Secure" : ""}`;
}

export const clearedDeviceCookie = (): string => `${DEVICE_COOKIE}=; Path=/api; Max-Age=0`;

/** A fresh token for the same sign-in after the account's secret rotated: the same expiry, and
 *  a cookie that outlives the browser only if the one it replaces did. */
export function rotatedSessionCookie(secret: string, info: SessionInfo, secure: boolean): string {
  return rotateSession(secret, info, secure).cookie;
}

/** The cookie that carries a session over to a new secret or account, and the session id it
 *  gets: the device keeps its key, so its row in the device list can follow it at once. */
export function rotateSession(
  secret: string,
  info: SessionInfo,
  secure: boolean,
  sid = randomBytes(12).toString("base64url"),
): { cookie: string; sid: string } {
  const token = createSession(secret, info.userId, info.expiresAt, sid, info.remember, info.maxExpiresAt, info.device ?? info.sid);
  const seconds = Math.max(1, Math.floor((info.expiresAt - Date.now()) / 1000));
  return { cookie: sessionCookie(token, info.remember, secure, info.remember ? seconds : undefined), sid };
}

export const clearedCookie = () => `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;

interface LoginFailure {
  count: number;
  until: number;
  at: number;
}

interface ReservedLoginFailure {
  key: string;
  entry: LoginFailure;
  before: number;
  after: number;
}

export interface LoginReservation {
  admitted: true;
  entries: ReservedLoginFailure[];
}

export type LoginAttempt = LoginReservation | { admitted: false; retryAfterMs: number };

/**
 * Sign-in and account verification have no other cost to an attacker, so repeated
 * failures buy time. Six failures start a one-second pause, each further failure doubles
 * it up to one minute, records expire after fifteen quiet minutes, and at most 5,000 keys
 * are retained. A reservation counts before the expensive check; a successful check can
 * release only its own reservations without clearing failures recorded for other keys.
 */
export class LoginThrottle {
  private failures = new Map<string, LoginFailure>();

  constructor(private now = Date.now, private freeAttempts = 5, private lockMs = 1000,
    private maxLockMs = 60_000, private forgetMs = 15 * 60_000, private maxKeys = 5000) {}

  private prune() {
    for (const [key, entry] of this.failures) if (entry.at + this.forgetMs <= this.now()) this.failures.delete(key);
    while (this.failures.size > this.maxKeys) this.failures.delete(this.failures.keys().next().value!);
  }

  private waitFor(key: string): number {
    return Math.max(0, (this.failures.get(key)?.until ?? 0) - this.now());
  }

  /** Milliseconds the caller has to wait, or 0 when the attempt may proceed. */
  retryAfterMs(key: string): number {
    this.prune();
    return this.waitFor(key);
  }

  private count(key: string): ReservedLoginFailure {
    const entry = this.failures.get(key) ?? { count: 0, until: 0, at: this.now() };
    const before = entry.until;
    entry.count += 1;
    entry.at = this.now();
    const over = entry.count - this.freeAttempts;
    entry.until = over > 0 ? this.now() + Math.min(this.maxLockMs, this.lockMs * 2 ** (over - 1)) : 0;
    this.failures.set(key, entry);
    return { key, entry, before, after: entry.until };
  }

  /** Counts every key synchronously, or returns the wait without changing any count. */
  reserve(keys: readonly string[]): LoginAttempt {
    this.prune();
    let retryAfterMs = 0;
    for (const key of new Set(keys)) retryAfterMs = Math.max(retryAfterMs, this.waitFor(key));
    if (retryAfterMs > 0) return { admitted: false, retryAfterMs };
    return { admitted: true, entries: [...new Set(keys)].map((key) => this.count(key)) };
  }

  /** Gives back a reservation whose secret was right, leaving older failures in place. */
  release(reservation: LoginReservation) {
    for (const { key, entry, before, after } of reservation.entries) {
      const current = this.failures.get(key);
      if (current !== entry) continue;
      current.count -= 1;
      if (current.count <= 0) {
        this.failures.delete(key);
        continue;
      }
      if (current.until === after) current.until = before;
    }
  }

  fail(key: string) {
    this.prune();
    this.count(key);
  }

  succeed(target: string | LoginReservation) {
    const keys = typeof target === "string" ? [target] : target.entries.map(({ key }) => key);
    for (const key of keys) this.failures.delete(key);
  }
}
