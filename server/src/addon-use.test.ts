import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { issueAddonInstallation, revokeAddonInstallation } from "./addon-installation.js";
import { AddonUseRegistry } from "./addon-use.js";
import { openAppDatabase, type AppDatabase, type SqlValue } from "./storage/app-database.js";
import type { UserRecord } from "./users.js";

const START = Date.UTC(2026, 11, 19, 18, 15);
const HOUR = 3_600_000;
const away = { resolved: true as const, address: "203.0.113.9" };
const home = { resolved: true as const, address: "192.168.1.20" };

const account = (over: Partial<UserRecord> = {}): UserRecord => ({
  id: "usr_00000001",
  username: "owner",
  passwordHash: "scrypt$aa$bb",
  secret: "secret-one",
  role: "user",
  createdAt: "2026-01-01T00:00:00.000Z",
  permissions: { downloadToLibrary: true, downloadToDevice: true },
  permissionsVersion: 0,
  ...over,
});

const setup = async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "addon-use-"));
  const database = await openAppDatabase({ dataDir: dir });
  const reopened: AppDatabase[] = [];
  t.after(async () => {
    for (const extra of reopened) await extra.close();
    await database.close();
    await rm(dir, { recursive: true, force: true });
  });
  const writes: string[] = [];
  const failing = { next: 0 };
  const counted: AppDatabase = {
    get info() { return database.info; },
    get state() { return database.state; },
    run: (sql: string, params?: SqlValue[]) => { writes.push(sql.trim().split(/\s+/)[0]!); return database.run(sql, params); },
    get: (sql, params) => database.get(sql, params),
    all: (sql, params) => database.all(sql, params),
    batch: (statements) => {
      for (const statement of statements) writes.push(statement.sql.trim().split(/\s+/)[0]!);
      if (failing.next > 0) {
        failing.next -= 1;
        return Promise.reject(new Error("database is locked"));
      }
      return database.batch(statements);
    },
    close: () => database.close(),
  };
  let now = START;
  const clock = { now: () => now, set: (at: number) => { now = at; } };
  const registry = new AddonUseRegistry({ now: clock.now, homeNetworks: () => ["192.168.1.0/24"] });
  await registry.attachDatabase(counted);
  /** Another start of the server on the same file. */
  const restart = async () => {
    const next = await openAppDatabase({ dataDir: dir });
    reopened.push(next);
    const fresh = new AddonUseRegistry({ now: clock.now, homeNetworks: () => ["192.168.1.0/24"] });
    await fresh.attachDatabase(next);
    return fresh;
  };
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  return { registry, writes, failing, clock, restart, settle };
};

test("an account without an addon link has no addon use", async (t) => {
  const { registry, writes } = await setup(t);
  const user = account();
  registry.note(user, away);
  assert.equal(registry.view(user), undefined);
  assert.equal(registry.lastSeen(user), undefined);
  assert.deepEqual(writes, []);
});

test("the first use is written, later uses that day stay in memory, a new day writes once more", async (t) => {
  const { registry, writes, clock, settle } = await setup(t);
  const user = account();
  issueAddonInstallation(user);
  registry.note(user, away);
  await settle();
  assert.deepEqual(writes, ["INSERT"]);
  clock.set(START + HOUR);
  registry.note(user, home);
  await settle();
  assert.deepEqual(writes, ["INSERT"], "a use later the same day writes nothing");
  assert.deepEqual(registry.view(user), {
    address: "192.168.1.20", home: true, firstSeenAt: START, lastSeenAt: START + HOUR, active: true,
  });
  clock.set(START + HOUR + 10 * 60_000);
  assert.equal(registry.view(user)!.active, false);
  clock.set(START + 24 * HOUR);
  registry.note(user, away);
  await settle();
  assert.deepEqual(writes, ["INSERT", "INSERT"]);
});

test("a restart keeps the last use that shutdown wrote, and shutdown writes nothing that did not move", async (t) => {
  const { registry, writes, clock, restart, settle } = await setup(t);
  const user = account();
  issueAddonInstallation(user);
  registry.note(user, away);
  clock.set(START + 2 * HOUR);
  registry.note(user, away);
  await settle();
  await registry.flush();
  assert.deepEqual(writes, ["INSERT", "INSERT"]);
  await registry.flush();
  assert.equal(writes.length, 2, "a second flush has nothing to write");
  const after = await restart();
  assert.equal(after.lastSeen(user), START + 2 * HOUR);
});

test("a rotated or revoked link drops its use, and pruning forgets accounts that are gone", async (t) => {
  const { registry, writes, restart, settle } = await setup(t);
  const owner = account();
  const other = account({ id: "usr_00000002", username: "other", secret: "secret-two" });
  issueAddonInstallation(owner);
  issueAddonInstallation(other);
  registry.note(owner, away);
  registry.note(other, away);
  await settle();
  issueAddonInstallation(owner);
  assert.equal(registry.view(owner), undefined, "a new link starts without the old one's use");
  revokeAddonInstallation(other);
  assert.equal(registry.lastSeen(other), undefined);
  writes.length = 0;
  await registry.prune([owner]);
  assert.deepEqual(writes, ["DELETE", "DELETE"]);
  assert.equal((await restart()).lastSeen(owner), undefined);
});

test("a write the database refused is made again at shutdown, not taken as saved", async (t) => {
  const { registry, writes, failing, clock, restart, settle } = await setup(t);
  const user = account();
  issueAddonInstallation(user);
  failing.next = 1;
  registry.note(user, away);
  await settle();
  clock.set(START + HOUR);
  registry.note(user, away);
  await settle();
  assert.deepEqual(writes, ["INSERT"], "a refused write is not retried on every request");
  await registry.flush();
  assert.deepEqual(writes, ["INSERT", "INSERT"]);
  const after = await restart();
  assert.equal(after.lastSeen(user), START + HOUR);
});

test("a disabled account, one that must change its password, or a link left behind by a new secret is not listed", async (t) => {
  const { registry } = await setup(t);
  const user = account();
  issueAddonInstallation(user);
  registry.note(user, away);
  assert.ok(registry.view(user));
  assert.equal(registry.view({ ...user, disabled: true }), undefined);
  assert.equal(registry.view({ ...user, mustChangePassword: true }), undefined);
  assert.equal(registry.view({ ...user, secret: "after-reset" }), undefined);
  registry.note({ ...user, secret: "after-reset" }, away);
  assert.equal(registry.view({ ...user, secret: "after-reset" }), undefined, "using a dead link does not revive it");
});
