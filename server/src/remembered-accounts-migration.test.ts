import assert from "node:assert/strict";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { SessionInfo } from "./auth.js";
import { forgetEntry } from "./device-accounts.js";
import { DeviceRegistry, secretTag } from "./devices.js";
import {
  consumeLegacySeed, LEGACY_SEED_MS, migrateRememberedAccounts,
} from "./remembered-accounts-migration.js";
import { defaultInstanceSettings, Store } from "./store.js";
import { emptyUserData, newUserPermissions, type UserRecord } from "./users.js";

const NOW = Date.parse("2026-12-17T12:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;

const account = (id: string, over: Partial<UserRecord> = {}): UserRecord => ({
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

const session = (user: UserRecord, key: string, sid: string, remember = true): SessionInfo => ({
  userId: user.id,
  sid,
  expiresAt: NOW + 10 * DAY,
  maxExpiresAt: NOW + 10 * DAY,
  remember,
  device: key,
});

const harness = async (t: TestContext, users: UserRecord[]) => {
  const dir = await mkdtemp(path.join(tmpdir(), "remembered-accounts-migration-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, "state.json"), JSON.stringify({
    schemaVersion: 3,
    addons: [],
    settings: defaultInstanceSettings(),
    defaultsInstalled: true,
    users,
    userData: Object.fromEntries(users.map((user) => [user.id, emptyUserData()])),
    libraries: [],
  }));
  const store = new Store(dir, dir);
  await store.load();
  const devices = new DeviceRegistry({ now: () => NOW, homeNetworks: () => store.settings().homeNetworks ?? [] });
  const observe = (user: UserRecord, key: string, sid: string) => devices.observe({
    info: session(user, key, sid),
    user,
    identify: true,
    userAgent: "okhttp/5.5.1",
    address: () => ({ resolved: true, address: "192.168.1.20" }),
  });
  return { dir, store, devices, observe };
};

test("migration seeds old switcher households once and never writes again", async (t) => {
  const owner = account("owner", { switcher: true });
  const spouse = account("spouse", { switcher: true, unlock: "pin", pinHash: "hash" });
  const child = account("child", { switcher: true, child: true, unlock: "password" });
  const open = account("open", { switcher: true, unlock: "none" });
  const outsider = account("outsider");
  const pending = account("pending", { switcher: true, mustChangePassword: true });
  const h = await harness(t, [owner, spouse, child, open, outsider, pending]);
  h.observe(owner, "owner-tv", "owner-sid");
  h.observe(spouse, "spouse-tv", "spouse-sid");
  h.observe(child, "child-tv", "child-sid");
  h.observe(outsider, "outsider-tv", "outsider-sid");

  await migrateRememberedAccounts(h.store, h.devices, NOW);
  assert.deepEqual(h.store.legacySeeds(), {
    "owner-tv": {
      activeUserId: owner.id,
      userIds: [spouse.id, child.id, open.id],
      until: NOW + LEGACY_SEED_MS,
    },
    "spouse-tv": {
      activeUserId: spouse.id,
      userIds: [owner.id, child.id, open.id],
      until: NOW + LEGACY_SEED_MS,
    },
    "child-tv": {
      activeUserId: child.id,
      userIds: [owner.id, spouse.id],
      until: NOW + LEGACY_SEED_MS,
    },
  });
  assert.equal(h.store.deviceAccountsMigratedAt(), new Date(NOW).toISOString());

  const file = path.join(h.dir, "state.json");
  const before = await stat(file, { bigint: true });
  await new Promise((resolve) => setTimeout(resolve, 10));
  await migrateRememberedAccounts(h.store, h.devices, NOW + DAY);
  const after = await stat(file, { bigint: true });
  assert.equal(after.mtimeNs, before.mtimeNs, "the second boot does not rewrite state.json");
  assert.equal(h.store.deviceAccountsMigratedAt(), new Date(NOW).toISOString());
});

test("consuming a remembered seed creates the child latch and legacy entries once", async (t) => {
  const child = account("child", { child: true });
  const adult = account("adult", { unlock: "pin", pinHash: "hash" });
  const disabled = account("disabled", { disabled: true });
  const h = await harness(t, [child, adult, disabled]);
  await h.store.update((state) => {
    state.legacySeeds = {
      "child-tv": {
        activeUserId: child.id,
        userIds: [adult.id, disabled.id, "missing"],
        until: NOW + LEGACY_SEED_MS,
      },
    };
  });
  const input = session(child, "child-tv", "child-sid");
  assert.equal(await consumeLegacySeed(h.store, input, child, "Android TV app", NOW), true);
  const record = h.store.deviceAccounts()["child-tv"]!;
  assert.equal(record.description, "Android TV app");
  assert.equal(record.active?.sid, "child-sid");
  assert.equal(record.active?.remember, true);
  assert.equal(record.childLatch, true);
  assert.equal(record.credential, undefined);
  assert.equal(record.entries[child.id]?.legacy, undefined);
  assert.deepEqual(record.entries[adult.id], {
    secretTag: secretTag(adult.secret),
    expiresAt: NOW + LEGACY_SEED_MS,
    addedAt: NOW,
    legacy: true,
  });
  assert.equal(record.entries[disabled.id], undefined);
  assert.equal(record.entries.missing, undefined);
  assert.equal(h.store.legacySeeds()["child-tv"], undefined);

  await h.store.update((state) => {
    forgetEntry(state, "child-tv", adult.id, NOW);
  });
  assert.equal(await consumeLegacySeed(h.store, input, child, "Android TV app", NOW), false);
  assert.equal(h.store.deviceAccounts()["child-tv"]?.entries[adult.id], undefined);
});

test("a one-off session keeps its slot and child latch without any entries", async (t) => {
  const owner = account("owner", { child: true });
  const other = account("other");
  const h = await harness(t, [owner, other]);
  await h.store.update((state) => {
    state.legacySeeds = {
      "one-off-tv": { activeUserId: owner.id, userIds: [other.id], until: NOW + LEGACY_SEED_MS },
    };
  });
  assert.equal(
    await consumeLegacySeed(h.store, session(owner, "one-off-tv", "one-off-sid", false), owner, "Android TV app", NOW),
    true,
  );
  const record = h.store.deviceAccounts()["one-off-tv"]!;
  assert.equal(record.active?.remember, false);
  assert.equal(record.childLatch, true);
  assert.equal(record.entries[owner.id], undefined);
  assert.equal(record.entries[other.id], undefined);
});

test("a mismatched or expired seed is deleted without creating a device record", async (t) => {
  const owner = account("owner");
  const other = account("other");
  for (const kind of ["mismatch", "expired"] as const) {
    const h = await harness(t, [owner, other]);
    const key = `${kind}-tv`;
    await h.store.update((state) => {
      state.legacySeeds = {
        [key]: {
          activeUserId: kind === "mismatch" ? other.id : owner.id,
          userIds: [other.id],
          until: kind === "expired" ? NOW : NOW + LEGACY_SEED_MS,
        },
      };
    });
    assert.equal(await consumeLegacySeed(h.store, session(owner, key, `${key}-sid`), owner, "Android TV app", NOW), true);
    assert.equal(h.store.legacySeeds()[key], undefined, kind);
    assert.equal(h.store.deviceAccounts()[key], undefined, kind);
  }
});
