import { createHash, randomBytes } from "node:crypto";
import { pruneRevoked, revocationExpiry, secretEquals, sessionLifetimeMs, type SessionInfo } from "./auth.js";
import { deviceKeyOf, secretTag } from "./devices.js";
import type { State } from "./store.js";
import { effectiveUnlock, findUserById, type UserRecord } from "./users.js";

export const DEVICE_ACCOUNT_LIMIT = 10;
export const EXPIRED_LISTING_MS = 30 * 24 * 60 * 60 * 1000;
export const PENDING_CREDENTIAL_MS = 10 * 60 * 1000;
export const MAX_PENDING_CREDENTIALS = 3;

export interface DeviceEntry {
  secretTag: string;
  expiresAt: number;
  addedAt: number;
  legacy?: true;
}

export interface ActiveSlot {
  userId: string;
  sid: string;
  expiresAt: number;
  remember: boolean;
}

export interface DeviceRecord {
  credential?: string;
  pending?: { hash: string; until: number }[];
  active?: ActiveSlot;
  childLatch?: true;
  description: string;
  entries: Record<string, DeviceEntry>;
}

export type DeviceAccounts = Record<string, DeviceRecord>;

export const hashDeviceSecret = (secret: string): string =>
  createHash("sha256").update(secret).digest("hex");

export const newDeviceSecret = (): string => randomBytes(32).toString("base64url");

export const deviceCookieValue = (key: string, secret: string): string => `${key}.${secret}`;

export function parseDeviceCookie(value: string | undefined): { key: string; secret: string } | undefined {
  if (!value) return undefined;
  const separator = value.lastIndexOf(".");
  if (separator <= 0 || separator === value.length - 1) return undefined;
  return { key: value.slice(0, separator), secret: value.slice(separator + 1) };
}

export function matchCredential(record: DeviceRecord, secret: string, now: number): "current" | "pending" | undefined {
  const hash = hashDeviceSecret(secret);
  if (record.credential && secretEquals(record.credential, hash)) return "current";
  if (record.pending?.some((entry) => entry.until > now && secretEquals(entry.hash, hash))) return "pending";
  return undefined;
}

export const observedExpiry = (slot: ActiveSlot, registryExpiresAt: number | undefined): number =>
  Math.max(slot.expiresAt, registryExpiresAt ?? 0);

export function entryState(
  entry: DeviceEntry,
  user: UserRecord | undefined,
  now: number,
): "usable" | "expired" | "gone" {
  if (!user || user.disabled || user.mustChangePassword
    || entry.secretTag !== secretTag(user.secret)
    || now > entry.expiresAt + EXPIRED_LISTING_MS) {
    return "gone";
  }
  return now >= entry.expiresAt ? "expired" : "usable";
}

export const childPolicy = (record: DeviceRecord | undefined, activeUser: UserRecord | undefined): boolean =>
  Boolean(record?.childLatch) || Boolean(activeUser?.child);

export function effectiveUnlockFor(
  entry: DeviceEntry,
  user: UserRecord,
  now: number,
): "none" | "pin" | "password" {
  return entry.legacy || now >= entry.expiresAt ? "password" : effectiveUnlock(user);
}

export interface ListedEntry {
  user: UserRecord;
  entry: DeviceEntry;
  state: "usable" | "expired";
  unlock: "none" | "pin" | "password";
}

export function listedEntries(
  record: DeviceRecord,
  users: readonly UserRecord[],
  now: number,
  policyChild: boolean,
  activeUserId?: string,
): ListedEntry[] {
  const listed: ListedEntry[] = [];
  for (const [userId, entry] of Object.entries(record.entries)) {
    const user = users.find((candidate) => candidate.id === userId);
    const state = entryState(entry, user, now);
    if (!user || state === "gone") continue;
    const unlock = effectiveUnlockFor(entry, user, now);
    if (policyChild
      && !(user.id === activeUserId && user.child)
      && (user.child || (unlock !== "pin" && unlock !== "password"))) {
      continue;
    }
    listed.push({ user, entry, state, unlock });
  }
  return listed;
}

export function accountCount(record: DeviceRecord, now: number, users: readonly UserRecord[]): number {
  let count = 0;
  for (const [userId, entry] of Object.entries(record.entries)) {
    if (entryState(entry, users.find((candidate) => candidate.id === userId), now) !== "gone") count += 1;
  }
  if (record.active && !record.active.remember && !Object.prototype.hasOwnProperty.call(record.entries, record.active.userId)) {
    count += 1;
  }
  return count;
}

export function leaveActive(
  state: State,
  key: string,
  now: number,
  registryExpiresAt?: number,
  presented?: SessionInfo,
): string[] {
  const record = state.deviceAccounts?.[key];
  const revoked: string[] = [];
  const active = record?.active;
  if (active) {
    const user = findUserById(state.users ?? [], active.userId);
    const expiry = observedExpiry(active, registryExpiresAt);
    if (user) {
      const maxExpiresAt = presented?.sid === active.sid ? Math.max(expiry, presented.maxExpiresAt) : expiry;
      const ledger = {
        ...pruneRevoked(user.revoked, now),
        [active.sid]: revocationExpiry(
          { expiresAt: expiry, maxExpiresAt },
          sessionLifetimeMs(user),
          now,
        ),
      };
      state.users = (state.users ?? []).map((candidate) => candidate.id === active.userId
        ? { ...candidate, revoked: ledger }
        : candidate);
      revoked.push(active.sid);
    }
    if (!active.remember) {
      delete record.entries[active.userId];
    } else if (record.entries[active.userId]) {
      record.entries[active.userId] = {
        ...record.entries[active.userId]!,
        expiresAt: presented?.sid === active.sid ? presented.expiresAt : expiry,
      };
    }
    delete record.active;
  }
  if (presented && presented.expiresAt > now && presented.sid !== active?.sid && deviceKeyOf(presented) === key) {
    const user = findUserById(state.users ?? [], presented.userId);
    if (user) {
      const ledger = {
        ...pruneRevoked(user.revoked, now),
        [presented.sid]: revocationExpiry(presented, sessionLifetimeMs(user), now),
      };
      state.users = (state.users ?? []).map((candidate) => candidate.id === presented.userId
        ? { ...candidate, revoked: ledger }
        : candidate);
      revoked.push(presented.sid);
    }
  }
  return [...new Set(revoked)];
}

export function enterActive(
  state: State,
  key: string,
  user: UserRecord,
  slot: ActiveSlot,
  opts: { renewEntry: boolean; proof: boolean },
  now = Date.now(),
): void {
  const record = state.deviceAccounts?.[key] ?? ensureRecord(state, key, "Unknown");
  record.active = slot;
  if (slot.remember && opts.renewEntry) {
    const existing = record.entries[user.id];
    record.entries[user.id] = {
      secretTag: secretTag(user.secret),
      expiresAt: slot.expiresAt,
      addedAt: existing?.addedAt ?? now,
    };
  }
  if (user.child) record.childLatch = true;
  else if (opts.proof) delete record.childLatch;
}

export function forgetEntry(state: State, key: string, userId: string, now: number): void {
  const record = state.deviceAccounts?.[key];
  if (record) delete record.entries[userId];
  pruneRecord(state, key, now);
}

export function pruneRecord(state: State, key: string, now: number): void {
  const record = state.deviceAccounts?.[key];
  if (!record) return;
  const users = state.users ?? [];
  for (const [userId, entry] of Object.entries(record.entries)) {
    // The active account's entry is not renewed while its session slides, so its own expiry says
    // nothing yet; it is settled when the device leaves the account.
    if (userId === record.active?.userId) continue;
    if (entryState(entry, findUserById(users, userId), now) === "gone") delete record.entries[userId];
  }
  if (record.pending) {
    const pending = record.pending.filter((entry) => entry.until > now);
    if (pending.length) record.pending = pending;
    else delete record.pending;
  }
  if (!Object.keys(record.entries).length && !record.active) delete state.deviceAccounts?.[key];
}

export function ensureRecord(state: State, key: string, description: string): DeviceRecord {
  state.deviceAccounts ??= {};
  state.deviceAccounts[key] ??= { description, entries: {} };
  return state.deviceAccounts[key]!;
}
