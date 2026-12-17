import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import type { SessionInfo } from "./auth.js";
import { secretTag } from "./devices.js";
import {
  accountCount, childMayLeave, childPolicy, deviceCookieValue, effectiveUnlockFor, ensureRecord,
  enterActive, entryState, EXPIRED_LISTING_MS, forgetEntry, handOff, hashDeviceSecret, leaveActive,
  listedEntries, matchCredential, MAX_PENDING_CREDENTIALS, newDeviceSecret, observedExpiry,
  parseDeviceCookie, PENDING_CREDENTIAL_MS, pruneRecord, type ActiveSlot, type DeviceEntry,
  type DeviceRecord,
} from "./device-accounts.js";
import type { State } from "./store.js";
import { newUserPermissions, type UserRecord } from "./users.js";

const user = (id: string, over: Partial<UserRecord> = {}): UserRecord => ({
  id,
  username: id,
  passwordHash: "scrypt$aa$bb",
  secret: `secret-${id}`,
  role: "user",
  createdAt: "2026-01-01T00:00:00.000Z",
  permissions: newUserPermissions(),
  permissionsVersion: 0,
  ...over,
});

const state = (users: UserRecord[]): State => ({
  addons: [],
  settings: {} as State["settings"],
  defaultsInstalled: false,
  users,
});

const entry = (owner: UserRecord, expiresAt: number, over: Partial<DeviceEntry> = {}): DeviceEntry => ({
  secretTag: secretTag(owner.secret),
  expiresAt,
  addedAt: 1_000,
  ...over,
});

const record = (over: Partial<DeviceRecord> = {}): DeviceRecord => ({
  description: "Test device",
  entries: {},
  ...over,
});

const session = (userId: string, sid: string, expiresAt: number, device: string): SessionInfo => ({
  userId,
  sid,
  expiresAt,
  maxExpiresAt: expiresAt,
  remember: true,
  device,
});

test("device secrets hash deterministically and are random base64url bytes", () => {
  assert.equal(hashDeviceSecret("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  assert.equal(hashDeviceSecret("abc"), hashDeviceSecret("abc"));
  assert.notEqual(hashDeviceSecret("abc"), hashDeviceSecret("abcd"));
  const first = newDeviceSecret();
  const second = newDeviceSecret();
  assert.notEqual(first, second);
  assert.match(first, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(Buffer.from(first, "base64url").length, 32);
  assert.equal(MAX_PENDING_CREDENTIALS, 3);
  assert.equal(PENDING_CREDENTIAL_MS, 10 * 60_000);
});

test("device cookies split on the last dot and reject incomplete values", () => {
  assert.equal(deviceCookieValue("key", "secret"), "key.secret");
  assert.deepEqual(parseDeviceCookie("key.secret"), { key: "key", secret: "secret" });
  assert.deepEqual(parseDeviceCookie("key.with.dots.secret"), { key: "key.with.dots", secret: "secret" });
  assert.equal(parseDeviceCookie(undefined), undefined);
  assert.equal(parseDeviceCookie(""), undefined);
  assert.equal(parseDeviceCookie(".secret"), undefined);
  assert.equal(parseDeviceCookie("key."), undefined);
  assert.equal(parseDeviceCookie("key"), undefined);
});

test("a credential matches its current hash or an unexpired pending hash", (t) => {
  const now = 10_000;
  t.mock.timers.enable({ apis: ["Date"], now });
  const current = newDeviceSecret();
  const pending = newDeviceSecret();
  const expired = newDeviceSecret();
  const device = record({
    credential: hashDeviceSecret(current),
    pending: [
      { hash: hashDeviceSecret(pending), until: now + 1 },
      { hash: hashDeviceSecret(expired), until: now },
    ],
  });
  assert.equal(matchCredential(device, current, now), "current");
  assert.equal(matchCredential(device, pending, now), "pending");
  assert.equal(matchCredential(device, expired, now), undefined);
  assert.equal(matchCredential(device, "wrong", now), undefined);

  device.credential = hashDeviceSecret(pending);
  device.pending = [];
  assert.equal(matchCredential(device, pending, now), "current");
  assert.equal(matchCredential(device, current, now), undefined);
});

test("observed expiry uses the larger of the slot and registry values", () => {
  const slot: ActiveSlot = { userId: "a", sid: "sid", expiresAt: 100, remember: true };
  assert.equal(observedExpiry(slot, undefined), 100);
  assert.equal(observedExpiry(slot, 150), 150);
  assert.equal(observedExpiry(slot, 50), 100);
});

test("entry state freezes at each expiry and listing boundary", () => {
  const owner = user("a");
  const value = entry(owner, 1_000);
  assert.equal(entryState(value, owner, 999), "usable");
  assert.equal(entryState(value, owner, 1_000), "expired");
  assert.equal(entryState(value, owner, 1_000 + EXPIRED_LISTING_MS), "expired");
  assert.equal(entryState(value, owner, 1_001 + EXPIRED_LISTING_MS), "gone");
  assert.equal(entryState(value, undefined, 999), "gone");
  assert.equal(entryState(value, { ...owner, disabled: true }, 999), "gone");
  assert.equal(entryState(value, { ...owner, mustChangePassword: true }, 999), "gone");
  assert.equal(entryState({ ...value, secretTag: "old" }, owner, 999), "gone");
});

test("child policy follows the latch or the active child", () => {
  const child = user("child", { child: true });
  const adult = user("adult");
  assert.equal(childPolicy(undefined, undefined), false);
  assert.equal(childPolicy(record(), adult), false);
  assert.equal(childPolicy(record({ childLatch: true }), adult), true);
  assert.equal(childPolicy(record(), child), true);
});

test("a child may leave only while its observed account set is the active child alone", () => {
  const child = user("child", { child: true });
  const other = user("other");
  const now = 10_000;
  const device = record({
    active: { userId: child.id, sid: "child-slot", expiresAt: now - 100, remember: true },
    entries: {
      [child.id]: entry(child, now - EXPIRED_LISTING_MS - 1),
    },
  });
  const expiryOf = (sid: string) => sid === "child-slot" ? now + 2_000 : undefined;
  assert.equal(childMayLeave(device, [child], now, expiryOf), true,
    "the registry expiry refreshes the stale active entry in the observed view");

  device.entries[other.id] = entry(other, now + 1_000);
  assert.equal(childMayLeave(device, [child, other], now, expiryOf), false);

  delete device.entries[other.id];
  delete device.entries[child.id];
  device.active = { ...device.active!, remember: false };
  assert.equal(childMayLeave(device, [child], now, expiryOf), true, "a one-off slot counts as the child alone");

  device.active = { userId: other.id, sid: "adult-slot", expiresAt: now + 1_000, remember: false };
  assert.equal(childMayLeave(device, [child, other], now, () => undefined), false);
});

test("effective unlock is password for expired and legacy entries", () => {
  const ordinary = user("ordinary");
  const admin = user("admin", { role: "admin" });
  const live = entry(ordinary, 2_000, { addedAt: 1 });
  assert.equal(effectiveUnlockFor(entry(ordinary, 2_000), ordinary, 1_000), "none");
  assert.equal(effectiveUnlockFor(entry(admin, 2_000), admin, 1_000), "password");
  assert.equal(effectiveUnlockFor(entry({ ...ordinary, unlock: "pin", pinHash: "hash" }, 2_000), { ...ordinary, unlock: "pin", pinHash: "hash" }, 1_000), "pin");
  assert.equal(effectiveUnlockFor({ ...live, expiresAt: 1_000 }, ordinary, 1_000), "password");
  assert.equal(effectiveUnlockFor({ ...live, legacy: true }, { ...ordinary, unlock: "pin", pinHash: "hash" }, 1_000), "password");
});

test("listed entries preserve insertion order and apply the child filter", () => {
  const child = user("child", { child: true });
  const sibling = user("sibling", { child: true, unlock: "password" });
  const open = user("open", { unlock: "none" });
  const pin = user("pin", { unlock: "pin", pinHash: "hash" });
  const password = user("password", { unlock: "password" });
  const gone = user("gone", { disabled: true });
  const users = [child, sibling, open, pin, password, gone];
  const now = 1_000;
  const device = record({
    entries: {
      pin: entry(pin, now + 1_000),
      gone: entry(gone, now + 1_000),
      child: entry(child, now),
      sibling: entry(sibling, now + 1_000),
      open: entry(open, now + 1_000, { legacy: true }),
      password: entry(password, now + 1_000),
    },
  });

  assert.deepEqual(
    listedEntries(device, users, now, false).map(({ user: owner, state }) => [owner.id, state]),
    [["pin", "usable"], ["child", "expired"], ["sibling", "usable"], ["open", "usable"], ["password", "usable"]],
  );
  assert.deepEqual(
    listedEntries(device, users, now, true, "child").map(({ user: owner, unlock }) => [owner.id, unlock]),
    [["pin", "pin"], ["child", "password"], ["open", "password"], ["password", "password"]],
  );
  assert.equal(listedEntries(device, users, now, false).find(({ user: owner }) => owner.id === "open")?.unlock, "password");
});

test("account count includes expired entries and an unmaterialized one-off slot", () => {
  const active = user("active");
  const other = user("other");
  const gone = user("gone", { disabled: true });
  const now = 1_000;
  const device = record({
    entries: {
      other: entry(other, now),
      gone: entry(gone, now + 1_000),
    },
  });
  assert.equal(accountCount(device, now, [active, other, gone]), 1);
  device.active = { userId: active.id, sid: "sid", expiresAt: now, remember: false };
  assert.equal(accountCount(device, now, [active, other, gone]), 2);
  device.entries[active.id] = entry(active, now + 10_000);
  assert.equal(accountCount(device, now, [active, other, gone]), 2);
  device.active.remember = true;
  delete device.entries[active.id];
  assert.equal(accountCount(device, now, [active, other, gone]), 1);
});

test("leaving a remembered slot freezes the presented expiry and revokes both sessions", () => {
  const active = user("active");
  const other = user("other");
  const now = 10_000;
  const slot: ActiveSlot = { userId: active.id, sid: "slot-sid", expiresAt: now + 1_000, remember: true };
  const device = record({
    active: slot,
    entries: { active: entry(active, now + 500, { addedAt: 123 }) },
  });
  const stateValue = state([active, other]);
  stateValue.deviceAccounts = { key: device };
  const presented = session(active.id, "presented-sid", now + 5_000, "key");

  const revoked = leaveActive(stateValue, "key", now, now + 2_000, presented);
  assert.deepEqual(revoked, ["slot-sid", "presented-sid"]);
  assert.equal(device.active, undefined);
  assert.equal(device.entries.active?.expiresAt, now + 2_000);
  assert.equal(device.entries.active?.addedAt, 123);
  const updated = stateValue.users?.find((candidate) => candidate.id === active.id);
  assert.ok(updated?.revoked?.["slot-sid"]);
  assert.ok(updated?.revoked?.["presented-sid"]);

  const presentedSlot = session(active.id, "slot-sid", now + 7_000, "key");
  device.active = { ...slot, sid: "slot-sid" };
  device.entries.active = entry(active, now + 500, { addedAt: 123 });
  assert.deepEqual(leaveActive(stateValue, "key", now, now + 2_000, presentedSlot), ["slot-sid"]);
  assert.equal(device.entries.active?.expiresAt, now + 7_000);
});

test("leaving a one-off slot deletes only its entry and otherwise keeps the observed expiry", () => {
  const active = user("active");
  const other = user("other");
  const now = 10_000;
  const stateValue = state([active, other]);
  const device = record({
    active: { userId: active.id, sid: "one-off", expiresAt: now + 1_000, remember: false },
    entries: {
      active: entry(active, now + 3_000),
      other: entry(other, now + 3_000),
    },
  });
  stateValue.deviceAccounts = { key: device };
  assert.deepEqual(leaveActive(stateValue, "key", now, now + 4_000), ["one-off"]);
  assert.equal(device.entries.active, undefined);
  assert.ok(device.entries.other);
  assert.equal(device.active, undefined);

  device.active = { userId: other.id, sid: "remembered", expiresAt: now + 1_000, remember: true };
  assert.deepEqual(leaveActive(stateValue, "key", now, now + 8_000), ["remembered"]);
  assert.equal(device.entries.other?.expiresAt, now + 8_000);
});

test("entering an account writes the slot, renews entries and controls the child latch", () => {
  const child = user("child", { child: true });
  const adult = user("adult", { unlock: "pin", pinHash: "hash" });
  const now = 10_000;
  const stateValue = state([child, adult]);
  const slot: ActiveSlot = { userId: adult.id, sid: "new", expiresAt: now + 50_000, remember: true };
  const device = ensureRecord(stateValue, "key", "Living room");
  device.entries[adult.id] = entry(adult, now + 100, { addedAt: 777, legacy: true });

  enterActive(stateValue, "key", adult, slot, { renewEntry: true, proof: true }, now);
  assert.deepEqual(device.active, slot);
  assert.deepEqual(device.entries[adult.id], {
    secretTag: secretTag(adult.secret),
    expiresAt: slot.expiresAt,
    addedAt: 777,
  });
  assert.equal("legacy" in device.entries[adult.id]!, false);
  assert.equal(device.childLatch, undefined);

  enterActive(stateValue, "key", child, { ...slot, userId: child.id }, { renewEntry: false, proof: false }, now);
  assert.equal(device.childLatch, true);
  assert.equal(device.entries[child.id], undefined);
  enterActive(stateValue, "key", adult, slot, { renewEntry: false, proof: false }, now);
  assert.equal(device.childLatch, true, "entering without proof leaves the latch");
  enterActive(stateValue, "key", adult, slot, { renewEntry: false, proof: true }, now);
  assert.equal(device.childLatch, undefined);
});

test("forgetting an entry prunes the record when nothing remains", () => {
  const first = user("first");
  const second = user("second");
  const now = 10_000;
  const stateValue = state([first, second]);
  stateValue.deviceAccounts = {
    key: record({ entries: { first: entry(first, now + 1_000), second: entry(second, now + 1_000) } }),
  };
  forgetEntry(stateValue, "key", first.id, now);
  assert.ok(stateValue.deviceAccounts?.key);
  assert.equal(stateValue.deviceAccounts?.key?.entries.first, undefined);
  forgetEntry(stateValue, "key", second.id, now);
  assert.equal(stateValue.deviceAccounts?.key, undefined);
});

test("pruning drops gone entries and expired pending hashes but keeps listed entries", () => {
  const usable = user("usable");
  const expired = user("expired");
  const disabled = user("disabled", { disabled: true });
  const now = 10_000;
  const device = record({
    entries: {
      usable: entry(usable, now + 1_000),
      expired: entry(expired, now),
      disabled: entry(disabled, now + 1_000),
    },
    pending: [
      { hash: "expired", until: now },
      { hash: "live", until: now + 1 },
    ],
  });
  const stateValue = state([usable, expired, disabled]);
  stateValue.deviceAccounts = { key: device };
  pruneRecord(stateValue, "key", now);
  assert.deepEqual(Object.keys(device.entries).sort(), ["expired", "usable"]);
  assert.deepEqual(device.pending, [{ hash: "live", until: now + 1 }]);

  delete device.entries.usable;
  delete device.entries.expired;
  pruneRecord(stateValue, "key", now);
  assert.equal(stateValue.deviceAccounts?.key, undefined);
});

test("ensureRecord creates once and returns the stored record", () => {
  const stateValue = state([]);
  const first = ensureRecord(stateValue, "key", "Bedroom");
  const second = ensureRecord(stateValue, "key", "Other");
  assert.equal(first, second);
  assert.equal(first.description, "Bedroom");
  assert.deepEqual(first.entries, {});
});

test("pruning keeps the active account's entry even when its own expiry has long passed", () => {
  const active = user("active");
  const now = 100 * 24 * 60 * 60 * 1000;
  const device = record({
    active: { userId: active.id, sid: "sid", expiresAt: now - 60 * 24 * 60 * 60 * 1000, remember: true },
    entries: { active: entry(active, now - 60 * 24 * 60 * 60 * 1000) },
  });
  const stateValue = state([active]);
  stateValue.deviceAccounts = { key: device };
  pruneRecord(stateValue, "key", now);
  assert.ok(stateValue.deviceAccounts?.key?.entries.active);
});

test("handOff treats a gone leftover entry as absent when checking the device limit", () => {
  const others = Array.from({ length: 10 }, (_, index) => user(`other-${index}`));
  const target = user("target");
  const now = 10_000;
  const device = record({
    entries: {
      ...Object.fromEntries(others.map((owner) => [owner.id, entry(owner, now + 1_000)])),
      [target.id]: entry(target, now - EXPIRED_LISTING_MS - 1),
    },
  });
  const stateValue = state([...others, target]);
  stateValue.deviceAccounts = { key: device };
  assert.throws(
    () => handOff(stateValue, {
      key: "key",
      user: target,
      sid: "new-sid",
      expiresAt: now + 10_000,
      remember: true,
      description: "Test device",
      proof: true,
    }, now),
    (error: unknown) => (error as { messageKey?: string; status?: number }).messageKey === "err.tooManyAccounts"
      && (error as { status?: number }).status === 409,
  );

  device.entries[target.id] = entry(target, now - 1);
  assert.deepEqual(
    handOff(stateValue, {
      key: "key",
      user: target,
      sid: "new-sid",
      expiresAt: now + 10_000,
      remember: true,
      description: "Test device",
      proof: true,
    }, now),
    { revoked: [] },
  );
  assert.equal(device.entries[target.id]?.expiresAt, now + 10_000);
});
