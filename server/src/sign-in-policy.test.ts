import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { ClientAddress } from "./client-address.js";
import {
  SignInPolicy,
  SignInPolicyError,
  SignInPolicyRuleError,
  type Actor,
  type BanDuration,
  type Crossing,
} from "./sign-in-policy.js";
import { openAppDatabase, StorageError, type AppDatabase, type Statement } from "./storage/app-database.js";

const NOW = Date.parse("2026-11-30T12:34:56.000Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const address = (value: string): ClientAddress => ({ resolved: true, address: value });
const unresolved: ClientAddress = { resolved: false, peer: "proxy" };
const actor = (value = "203.0.113.1"): Actor => ({ id: "admin", address: address(value) });

interface Fixture {
  database: AppDatabase;
  policy: SignInPolicy;
  now: { value: number };
  batches: { value: number };
  rejectNextSourceBatch: { value: boolean };
}

async function fixture(
  t: TestContext,
  options: { trusted?: readonly string[]; failureCap?: number } = {},
): Promise<Fixture> {
  const dir = mkdtempSync(path.join(tmpdir(), "sign-in-policy-"));
  const raw = await openAppDatabase({ dataDir: dir });
  const batches = { value: 0 };
  const rejectNextSourceBatch = { value: false };
  const database = new Proxy(raw, {
    get(target, property) {
      if (property === "batch") {
        return (statements: Statement[]) => {
          batches.value += 1;
          if (rejectNextSourceBatch.value && statements.some((statement) => statement.sql.startsWith("INSERT INTO sign_in_source_failures"))) {
            rejectNextSourceBatch.value = false;
            return Promise.reject(new StorageError("sql", "injected batch failure"));
          }
          return target.batch(statements);
        };
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const now = { value: NOW };
  let sequence = 0;
  const policy = new SignInPolicy({
    now: () => now.value,
    newId: () => `pol_${String(++sequence).padStart(8, "0")}`,
    trusted: options.trusted ? () => options.trusted! : undefined,
    failureCap: options.failureCap,
  });
  policy.attachDatabase(database);
  t.after(async () => {
    await raw.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { database: raw, policy, now, batches, rejectNextSourceBatch };
}

const fail = (policy: SignInPolicy, source: string, key = "account") =>
  policy.recordFailure({ address: address(source), key: { kind: "account", id: key } });

const count = async (database: AppDatabase, sql: string, params: Parameters<AppDatabase["get"]>[1] = []) =>
  (await database.get<{ count: number }>(sql, params))?.count ?? 0;

const ruleRejects = (policy: SignInPolicy, run: () => Promise<unknown>, messageKey: string) =>
  assert.rejects(run, (error: unknown) => {
    assert.ok(error instanceof SignInPolicyRuleError);
    assert.equal(error.messageKey, messageKey);
    return true;
  });

test("source bans count a rolling hour, expire, and escalate within thirty days", async (t) => {
  const { database, policy, now } = await fixture(t);
  let burst: Crossing | undefined;
  for (let index = 0; index < 19; index += 1) {
    const crossings = await fail(policy, "203.0.113.5");
    if (index === 9) [burst] = crossings;
    else assert.deepEqual(crossings, []);
  }
  assert.equal(burst?.kind, "burst");
  assert.deepEqual(await policy.sourceBan(address("203.0.113.5")), { banned: false });

  const crossing = await fail(policy, "203.0.113.5");
  assert.equal(crossing.length, 1);
  assert.equal(crossing[0]?.kind, "ban");
  assert.equal(crossing[0]?.kind === "ban" && crossing[0].escalated, false);
  assert.deepEqual(await policy.sourceBan(address("203.0.113.5")), {
    banned: true,
    permanent: false,
    retryAfterSeconds: 86_400,
  });
  assert.equal(await count(database, "SELECT COUNT(*) AS count FROM sign_in_source_failures"), 0);

  now.value += DAY;
  assert.deepEqual(await policy.sourceBan(address("203.0.113.5")), { banned: false });
  now.value += 31 * DAY;
  for (let index = 0; index < 20; index += 1) await fail(policy, "203.0.113.5");
  assert.equal((await policy.listBans()).find((ban) => ban.kind === "auto")?.expiresAt, now.value + DAY);

  now.value += DAY;
  let escalated: Crossing | undefined;
  for (let index = 0; index < 20; index += 1) {
    const crossings = await fail(policy, "203.0.113.5");
    if (crossings.length) escalated = crossings[0];
  }
  assert.equal(escalated?.kind === "ban" && escalated.escalated, true);
  assert.equal(escalated?.kind === "ban" && escalated.until, now.value + 7 * DAY);
});

test("source failures spread over more than an hour never reach the ban threshold", async (t) => {
  const { policy, now } = await fixture(t);
  // Exactly one hour old is already outside the window.
  now.value = NOW - HOUR;
  for (let index = 0; index < 19; index += 1) await fail(policy, "203.0.113.6");
  now.value = NOW;
  assert.deepEqual(await fail(policy, "203.0.113.6"), []);
  assert.deepEqual(await policy.sourceBan(address("203.0.113.6")), { banned: false });
});

test("attempts during a source ban write no source row and do not extend it", async (t) => {
  const { database, policy, now } = await fixture(t);
  for (let index = 0; index < 20; index += 1) await fail(policy, "203.0.113.7");
  const before = await database.get<{ expires_at: number }>("SELECT expires_at FROM sign_in_bans WHERE network = '203.0.113.7'");
  now.value += MINUTE;
  assert.deepEqual(await fail(policy, "203.0.113.7"), []);
  assert.equal(await count(database, "SELECT COUNT(*) AS count FROM sign_in_source_failures WHERE source = '203.0.113.7'"), 0);
  assert.deepEqual(
    await database.get<{ expires_at: number }>("SELECT expires_at FROM sign_in_bans WHERE network = '203.0.113.7'"),
    before,
  );
});

test("removing an automatic ban also clears its source window", async (t) => {
  const { database, policy } = await fixture(t);
  for (let index = 0; index < 20; index += 1) await fail(policy, "203.0.113.8");
  const ban = (await policy.listBans()).find((entry) => entry.kind === "auto")!;
  // A row that survived the ban (written before it, by an older build) must not count after unban.
  await database.run("INSERT INTO sign_in_source_failures (source, at) VALUES ('203.0.113.8', ?)", [NOW]);
  assert.ok(await policy.removeBan(ban.id, "admin"));
  assert.equal(await count(database, "SELECT COUNT(*) AS count FROM sign_in_source_failures WHERE source = '203.0.113.8'"), 0);
  for (let index = 0; index < 19; index += 1) await fail(policy, "203.0.113.8");
  assert.deepEqual(await policy.sourceBan(address("203.0.113.8")), { banned: false });
});

test("private, allow-listed and unresolved clients never write source failures", async (t) => {
  const { database, policy } = await fixture(t);
  await policy.addException({ range: "198.51.100.0/24", actor: actor() });
  await fail(policy, "192.168.1.10");
  await fail(policy, "fe80::1");
  await fail(policy, "198.51.100.8");
  await policy.recordFailure({ address: unresolved, key: { kind: "account", id: "unresolved" } });
  assert.equal(await count(database, "SELECT COUNT(*) AS count FROM sign_in_source_failures"), 0);
});

test("account locks need thirty failures from three IPv4 or IPv6 /64 sources", async (t) => {
  const { policy, now } = await fixture(t);
  for (let index = 0; index < 15; index += 1) await fail(policy, "203.0.113.10", "two");
  for (let index = 0; index < 15; index += 1) await fail(policy, "203.0.113.11", "two");
  assert.equal(await policy.isLocked({ kind: "account", id: "two" }), false);

  for (let index = 0; index < 10; index += 1) await fail(policy, "203.0.113.12", "three");
  for (let index = 0; index < 10; index += 1) await fail(policy, "203.0.113.13", "three");
  for (let index = 0; index < 9; index += 1) await fail(policy, "203.0.113.14", "three");
  const crossings = await fail(policy, "203.0.113.14", "three");
  assert.deepEqual(crossings.map((crossing) => crossing.kind), ["burst", "lock"]);
  assert.equal(await policy.isLocked({ kind: "account", id: "three" }), true);
  now.value += 15 * MINUTE;
  assert.equal(await policy.isLocked({ kind: "account", id: "three" }), false);

  // Three hosts of one /64 plus one IPv4 are two sources, not four: thirty failures, no lock.
  for (let index = 0; index < 10; index += 1) await fail(policy, "2001:db8:1:2::1", "v6");
  for (let index = 0; index < 10; index += 1) await fail(policy, "2001:db8:1:2::2", "v6");
  for (let index = 0; index < 5; index += 1) await fail(policy, "2001:db8:1:2::3", "v6");
  for (let index = 0; index < 5; index += 1) await fail(policy, "203.0.113.20", "v6");
  assert.equal(await policy.isLocked({ kind: "account", id: "v6" }), false);
});

test("a locked key records no lock failures and starts a fresh window after expiry", async (t) => {
  const { database, policy, now } = await fixture(t);
  for (let index = 0; index < 10; index += 1) await fail(policy, "203.0.113.20", "during");
  for (let index = 0; index < 10; index += 1) await fail(policy, "203.0.113.21", "during");
  for (let index = 0; index < 10; index += 1) await fail(policy, "203.0.113.22", "during");
  const lock = await database.get<{ until: number }>("SELECT until FROM sign_in_locks WHERE lock_key = 'account:during'");
  assert.ok(lock);
  assert.equal(await count(database, "SELECT COUNT(*) AS count FROM sign_in_lock_failures WHERE lock_key = 'account:during'"), 0);
  now.value += MINUTE;
  await fail(policy, "203.0.113.23", "during");
  assert.equal(await count(database, "SELECT COUNT(*) AS count FROM sign_in_lock_failures WHERE lock_key = 'account:during'"), 0);
  assert.deepEqual(await database.get("SELECT until FROM sign_in_locks WHERE lock_key = 'account:during'"), lock);

  now.value += 14 * MINUTE;
  await fail(policy, "203.0.113.24", "during");
  assert.equal(await count(database, "SELECT COUNT(*) AS count FROM sign_in_lock_failures WHERE lock_key = 'account:during'"), 1);
});

test("account and name locks are independent and a name is stored only as a digest", async (t) => {
  const { database, policy } = await fixture(t);
  for (let index = 0; index < 10; index += 1) await fail(policy, "203.0.113.30", "mixed");
  for (let index = 0; index < 10; index += 1) await fail(policy, "203.0.113.31", "mixed");
  for (let index = 0; index < 10; index += 1) await fail(policy, "203.0.113.32", "mixed");
  assert.equal(await policy.isLocked({ kind: "account", id: "mixed" }), true);
  assert.equal(await policy.isLocked({ kind: "name", name: " Alice " }), false);

  for (let index = 0; index < 10; index += 1) {
    await policy.recordFailure({ address: address("203.0.113.33"), key: { kind: "name", name: " Alice " } });
  }
  for (let index = 0; index < 10; index += 1) {
    await policy.recordFailure({ address: address("203.0.113.34"), key: { kind: "name", name: " Alice " } });
  }
  for (let index = 0; index < 10; index += 1) {
    await policy.recordFailure({ address: address("203.0.113.35"), key: { kind: "name", name: " Alice " } });
  }
  assert.equal(await policy.isLocked({ kind: "name", name: "alice" }), true);
  assert.equal(
    await count(database, "SELECT COUNT(*) AS count FROM sign_in_lock_failures WHERE lock_key LIKE '%Alice%'"),
    0,
  );
  assert.equal(
    await count(database, "SELECT COUNT(*) AS count FROM sign_in_locks WHERE lock_key LIKE '%Alice%'"),
    0,
  );
});

test("verdicts prefer permanent bans, then the latest expiry, independent of creation order", async (t) => {
  const { database, policy, now } = await fixture(t);
  await policy.addBan({ range: "203.0.113.5/32", duration: "hour", reason: "short", actor: actor("10.0.0.1") });
  await policy.addBan({ range: "203.0.113.0/24", duration: "week", reason: "week", actor: actor("10.0.0.1") });
  await database.run(
    "INSERT INTO sign_in_bans (id, kind, family, network, prefix, started_at, expires_at) VALUES ('auto', 'auto', 4, '203.0.113.5', 32, ?, ?)",
    [now.value - 1, now.value + DAY],
  );
  assert.deepEqual(await policy.sourceBan(address("203.0.113.5")), {
    banned: true,
    permanent: false,
    retryAfterSeconds: 7 * 24 * 60 * 60,
  });

  const permanent = await policy.addBan({ range: "203.0.0.0/16", duration: "permanent", reason: "forever", actor: actor("10.0.0.1") });
  assert.deepEqual(await policy.sourceBan(address("203.0.113.5")), { banned: true, permanent: true });
  const result = await policy.removeBan(permanent.id, "admin");
  assert.deepEqual(result?.removed, permanent);
  assert.deepEqual(await policy.sourceBan(address("203.0.113.5")), {
    banned: true,
    permanent: false,
    retryAfterSeconds: 7 * 24 * 60 * 60,
  });

  const week = (await policy.listBans()).find((ban) => ban.range === "203.0.113.0/24")!;
  await policy.removeBan(week.id, "admin");
  await policy.addBan({ range: "203.0.113.0/24", duration: "week", reason: "again", actor: actor("10.0.0.1") });
  await policy.addBan({ range: "203.0.113.5/32", duration: "hour", reason: "again", actor: actor("10.0.0.1") });
  assert.deepEqual(await policy.sourceBan(address("203.0.113.5")), {
    banned: true,
    permanent: false,
    retryAfterSeconds: 7 * 24 * 60 * 60,
  });

  await database.run(
    "INSERT INTO sign_in_allow (id, family, network, prefix, created_at, actor) VALUES ('direct-allow', 4, '203.0.113.0', 28, ?, 'admin')",
    [now.value],
  );
  assert.deepEqual(await policy.sourceBan(address("203.0.113.5")), { banned: false });
});

test("manual rules validate self, trusted proxies, exceptions, reasons and active limits", async (t) => {
  const { database, policy } = await fixture(t, { trusted: ["198.51.100.0/24"] });
  for (const range of ["not-a-range", "10.0.0.0/0"]) {
    await ruleRejects(policy, () => policy.addBan({ range, duration: "hour", reason: "bad", actor: actor() }), "err.signInRuleInvalidRange");
  }
  await ruleRejects(
    policy,
    () => policy.addBan({ range: "203.0.113.0/24", duration: "hour", reason: "self", actor: actor("203.0.113.5") }),
    "err.signInRuleCoversSelf",
  );
  await ruleRejects(
    policy,
    () => policy.addBan({ range: "198.51.100.0/24", duration: "hour", reason: "proxy", actor: actor() }),
    "err.signInRuleCoversProxy",
  );
  await ruleRejects(
    policy,
    () => policy.addBan({ range: "10.0.0.0/8", duration: "hour", reason: "allow", actor: actor() }),
    "err.signInRuleCoversException",
  );
  await ruleRejects(
    policy,
    () => policy.addBan({ range: "203.0.114.0/24", duration: "hour", reason: "actor", actor: { id: "admin", address: unresolved } }),
    "err.signInRuleUnresolvedAddress",
  );
  await ruleRejects(
    policy,
    () => policy.addBan({ range: "203.0.114.0/24", duration: "hour", reason: "\u0000 ", actor: actor() }),
    "err.signInRuleInvalidReason",
  );

  const conflict = await policy.addBan({
    range: "198.51.101.0/24",
    duration: "hour",
    reason: "conflict",
    actor: actor(),
  });
  assert.ok(conflict);
  await ruleRejects(
    policy,
    () => policy.addException({ range: "198.51.101.128/25", actor: actor() }),
    "err.signInRuleConflictsBan",
  );

  await database.run(
    `WITH RECURSIVE sequence(value) AS (
       SELECT 1 UNION ALL SELECT value + 1 FROM sequence WHERE value < 1000
     )
     INSERT INTO sign_in_bans (id, kind, family, network, prefix, started_at, expires_at, actor, reason)
     SELECT printf('manual-%04d', value), 'manual', 4, '203.0.114.0', 24, ?, NULL, 'admin', 'full' FROM sequence`,
    [NOW],
  );
  await ruleRejects(
    policy,
    () => policy.addBan({ range: "203.0.115.0/24", duration: "hour", reason: "limit", actor: actor() }),
    "err.signInRuleLimit",
  );
});

test("manual reason cleanup is bounded, and allow-list additions follow the same range rules", async (t) => {
  const { policy } = await fixture(t);
  const ban = await policy.addBan({
    range: "203.0.116.0/24",
    duration: "day" as BanDuration,
    reason: "\u0000 Delete\t me  ",
    actor: actor(),
  });
  assert.equal(ban.reason, "Delete me");
  await ruleRejects(
    policy,
    () => policy.addException({ range: "::/0", actor: actor() }),
    "err.signInRuleInvalidRange",
  );
  const exception = await policy.addException({ range: "198.51.100.7/24", actor: actor() });
  assert.equal(exception.range, "198.51.100.0/24");
  assert.deepEqual(await policy.addException({ range: "198.51.100.200/24", actor: actor() }), exception);
  assert.equal(await policy.removeException(exception.id, "admin"), true);
  assert.equal(await policy.removeException(exception.id, "admin"), false);
});

test("a failed ban batch is atomic and successful extra statements share its batch", async (t) => {
  const { database, policy, batches, rejectNextSourceBatch } = await fixture(t);
  await database.run("CREATE TABLE atomic_extra (id TEXT PRIMARY KEY)");
  for (let index = 0; index < 19; index += 1) await fail(policy, "203.0.113.40");
  let observed: Crossing[] = [];
  const extra = (crossings: Crossing[]): Statement[] => {
    observed = crossings;
    return [{ sql: "INSERT INTO atomic_extra (id) VALUES (?)", params: [crossings[0]?.kind ?? "none"] }];
  };

  rejectNextSourceBatch.value = true;
  await assert.rejects(
    policy.recordFailure({ address: address("203.0.113.40"), key: { kind: "account", id: "account" } }, extra),
    SignInPolicyError,
  );
  assert.equal(observed.length, 1);
  assert.equal(await count(database, "SELECT COUNT(*) AS count FROM sign_in_bans WHERE kind = 'auto'"), 0);
  assert.equal(await count(database, "SELECT COUNT(*) AS count FROM atomic_extra"), 0);

  const before = batches.value;
  const crossings = await policy.recordFailure(
    { address: address("203.0.113.40"), key: { kind: "account", id: "account" } },
    extra,
  );
  assert.equal(crossings.length, 1);
  assert.equal(batches.value, before + 1);
  assert.equal(await count(database, "SELECT COUNT(*) AS count FROM sign_in_bans WHERE kind = 'auto'"), 1);
  assert.equal(await count(database, "SELECT COUNT(*) AS count FROM atomic_extra"), 1);
});

test("exclusive serializes crossings and a rejected run does not block the queue", async (t) => {
  const { database, policy } = await fixture(t);
  for (let index = 0; index < 19; index += 1) await fail(policy, "203.0.113.41");
  const results = await Promise.all([
    fail(policy, "203.0.113.41"),
    fail(policy, "203.0.113.41"),
  ]);
  assert.equal(results.flat().filter((crossing) => crossing.kind === "ban").length, 1);
  assert.equal(await count(database, "SELECT COUNT(*) AS count FROM sign_in_bans WHERE kind = 'auto'"), 1);
  // A caller's own error reaches it unchanged; only storage failures become SignInPolicyError.
  const own = new Error("stop");
  await assert.rejects(policy.exclusive(async () => { throw own; }), (error) => error === own);
  assert.deepEqual(await policy.sourceBan(address("203.0.113.41")), {
    banned: true,
    permanent: false,
    retryAfterSeconds: DAY / 1_000,
  });
});

test("clear is idempotent in scope and leaves unrelated state untouched", async (t) => {
  const { database, policy, now } = await fixture(t);
  await policy.addBan({ range: "203.0.117.0/24", duration: "day", reason: "source", actor: actor() });
  for (let index = 0; index < 10; index += 1) await fail(policy, "203.0.113.50", "one");
  for (let index = 0; index < 10; index += 1) await fail(policy, "203.0.113.51", "one");
  for (let index = 0; index < 10; index += 1) await fail(policy, "203.0.113.52", "one");
  for (let index = 0; index < 10; index += 1) await fail(policy, "203.0.113.53", "two");
  for (let index = 0; index < 10; index += 1) await fail(policy, "203.0.113.54", "two");
  for (let index = 0; index < 10; index += 1) await fail(policy, "203.0.113.55", "two");

  assert.equal(await policy.clear("clean-account", { kind: "account", id: "one" }), true);
  assert.equal(await policy.isLocked({ kind: "account", id: "one" }), false);
  assert.equal(await policy.isLocked({ kind: "account", id: "two" }), true);
  assert.ok((await policy.listBans()).some((ban) => ban.range === "203.0.117.0/24"));
  assert.ok(await count(database, "SELECT COUNT(*) AS count FROM sign_in_source_failures") > 0);

  assert.equal(await policy.clear("clean-all", { kind: "all" }), true);
  assert.deepEqual(await policy.listBans(), []);
  assert.deepEqual(await policy.listLocks(), []);
  assert.equal(await count(database, "SELECT COUNT(*) AS count FROM sign_in_source_failures"), 0);
  assert.equal(await count(database, "SELECT COUNT(*) AS count FROM sign_in_lock_failures"), 0);

  const later = await policy.addBan({ range: "203.0.118.0/24", duration: "hour", reason: "later", actor: actor() });
  assert.equal(await policy.clear("clean-all", { kind: "all" }), false);
  assert.ok((await policy.listBans()).some((ban) => ban.id === later.id));
  now.value += 1;
});

test("the failure cap keeps the newest rows per table without deleting locks", async (t) => {
  const { database, policy } = await fixture(t, { failureCap: 5 });
  for (let index = 0; index < 8; index += 1) await fail(policy, "203.0.113.60");
  assert.equal(await count(database, "SELECT COUNT(*) AS count FROM sign_in_source_failures"), 5);
  assert.equal(await count(database, "SELECT COUNT(*) AS count FROM sign_in_lock_failures"), 5);
  await database.run(
    "INSERT INTO sign_in_locks (lock_key, started_at, until) VALUES ('account:kept', ?, ?)",
    [NOW, NOW + HOUR],
  );
  await policy.recordFailure({ address: address("203.0.113.60"), key: { kind: "account", id: "kept" } });
  assert.ok(await database.get("SELECT 1 FROM sign_in_locks WHERE lock_key = 'account:kept'"));
});

test("a detached policy is a no-op for decisions but not for admin changes", async () => {
  const policy = new SignInPolicy({ now: () => NOW });
  let extraCalled = false;
  assert.deepEqual(await policy.sourceBan(address("203.0.113.70")), { banned: false });
  assert.equal(await policy.isLocked({ kind: "account", id: "none" }), false);
  assert.deepEqual(
    await policy.recordFailure(
      { address: address("203.0.113.70"), key: { kind: "account", id: "none" } },
      () => { extraCalled = true; return []; },
    ),
    [],
  );
  assert.equal(extraCalled, false);
  await assert.rejects(
    policy.addBan({ range: "203.0.119.0/24", duration: "hour", reason: "none", actor: actor() }),
    SignInPolicyError,
  );
});

test("prune removes aged state and keeps active permanent bans and cleanup records", async (t) => {
  const { database, policy, now } = await fixture(t);
  await database.batch([
    { sql: "INSERT INTO sign_in_source_failures (source, at) VALUES ('old-source', ?)", params: [NOW - HOUR - 1] },
    { sql: "INSERT INTO sign_in_source_failures (source, at) VALUES ('new-source', ?)", params: [NOW] },
    { sql: "INSERT INTO sign_in_lock_failures (lock_key, lock_source, at) VALUES ('old', 'old', ?)", params: [NOW - HOUR - 1] },
    { sql: "INSERT INTO sign_in_lock_failures (lock_key, lock_source, at) VALUES ('new', 'new', ?)", params: [NOW] },
    { sql: "INSERT INTO sign_in_bursts (id, source, at) VALUES ('old-burst', 'old', ?)", params: [NOW - 91 * DAY] },
    { sql: "INSERT INTO sign_in_bursts (id, source, at) VALUES ('new-burst', 'new', ?)", params: [NOW] },
    { sql: "INSERT INTO sign_in_locks (lock_key, started_at, until) VALUES ('expired', ?, ?)", params: [NOW - HOUR, NOW] },
    { sql: "INSERT INTO sign_in_locks (lock_key, started_at, until) VALUES ('active', ?, ?)", params: [NOW, NOW + HOUR] },
    {
      sql: "INSERT INTO sign_in_bans (id, kind, family, network, prefix, started_at, expires_at, removed_at) VALUES ('old-ban', 'manual', 4, '203.0.1.0', 24, ?, ?, NULL)",
      params: [NOW - 100 * DAY, NOW - 91 * DAY],
    },
    {
      sql: "INSERT INTO sign_in_bans (id, kind, family, network, prefix, started_at, expires_at, removed_at) VALUES ('permanent', 'manual', 4, '203.0.2.0', 24, ?, NULL, NULL)",
      params: [NOW - 100 * DAY],
    },
    {
      sql: "INSERT INTO sign_in_policy_actions (id, at, actor, action, target, detail) VALUES ('old-action', ?, 'admin', 'ban_add', 'x', NULL)",
      params: [NOW - 91 * DAY],
    },
    {
      sql: "INSERT INTO sign_in_policy_actions (id, at, actor, action, target, detail) VALUES ('new-action', ?, 'admin', 'ban_add', 'x', NULL)",
      params: [NOW],
    },
    { sql: "INSERT INTO sign_in_policy_cleanups (id, scope, at) VALUES ('kept', 'all', ?)", params: [NOW - 100 * DAY] },
    { sql: "INSERT INTO sign_in_issuances (id, completed_at) VALUES ('old-issuance', ?)", params: [NOW - 91 * DAY] },
    { sql: "INSERT INTO sign_in_issuances (id, completed_at) VALUES ('pending-issuance', ?)", params: [NOW - 91 * DAY] },
    { sql: "INSERT INTO sign_in_issuances (id, completed_at) VALUES ('new-issuance', ?)", params: [NOW] },
  ]);
  now.value = NOW;
  await policy.prune(() => ["pending-issuance"]);
  assert.deepEqual(await database.all("SELECT source FROM sign_in_source_failures"), [{ source: "new-source" }]);
  assert.deepEqual(await database.all("SELECT lock_key FROM sign_in_lock_failures"), [{ lock_key: "new" }]);
  assert.deepEqual(await database.all("SELECT id FROM sign_in_bursts"), [{ id: "new-burst" }]);
  assert.deepEqual(await database.all("SELECT lock_key FROM sign_in_locks"), [{ lock_key: "active" }]);
  assert.deepEqual(await database.all("SELECT id FROM sign_in_bans"), [{ id: "permanent" }]);
  assert.deepEqual(await database.all("SELECT id FROM sign_in_policy_actions"), [{ id: "new-action" }]);
  assert.deepEqual(await database.all("SELECT id FROM sign_in_policy_cleanups"), [{ id: "kept" }]);
  assert.deepEqual(await database.all("SELECT id FROM sign_in_issuances ORDER BY id"), [{ id: "new-issuance" }, { id: "pending-issuance" }]);
});

test("unresolved failures count towards a lock but never as a distinct source", async (t) => {
  const { policy } = await fixture(t);
  const unresolved: ClientAddress = { resolved: false, peer: "203.0.113.250" };
  for (let index = 0; index < 10; index += 1) await fail(policy, "203.0.113.30", "mixed");
  for (let index = 0; index < 10; index += 1) await fail(policy, "203.0.113.31", "mixed");
  for (let index = 0; index < 10; index += 1) {
    await policy.recordFailure({ address: unresolved, key: { kind: "account", id: "mixed" } });
  }
  // Thirty failures, two known sources: no lock.
  assert.equal(await policy.isLocked({ kind: "account", id: "mixed" }), false);
  // A third real source crosses it; the unresolved failures still count towards the total.
  const crossings = await fail(policy, "203.0.113.32", "mixed");
  assert.equal(crossings[0]?.kind, "lock");
});

test("the cap counts rows, so gaps in ids never drop a failure under the cap", async (t) => {
  const { database, policy } = await fixture(t, { failureCap: 5 });
  for (const id of [1, 4, 5, 6]) {
    await database.run(
      "INSERT INTO sign_in_lock_failures (id, lock_key, lock_source, at) VALUES (?, 'account:gaps', '203.0.113.70', ?)",
      [id, NOW],
    );
  }
  await fail(policy, "203.0.113.70", "gaps");
  assert.equal(await count(database, "SELECT COUNT(*) AS count FROM sign_in_lock_failures WHERE lock_key = 'account:gaps'"), 5);
});

test("stored and automatic bans never apply to an address trusted as a proxy now", async (t) => {
  const trusted: string[] = [];
  const { database, policy } = await fixture(t, { trusted });
  await database.run(
    "INSERT INTO sign_in_bans (id, kind, family, network, prefix, started_at, expires_at) VALUES ('old', 'manual', 4, '203.0.113.0', 24, ?, NULL)",
    [NOW],
  );
  assert.deepEqual(await policy.sourceBan(address("203.0.113.80")), { banned: true, permanent: true });
  // The operator trusts the proxy after the rule was stored.
  trusted.push("203.0.113.80/32");
  assert.deepEqual(await policy.sourceBan(address("203.0.113.80")), { banned: false });
  assert.deepEqual(await policy.sourceBan(address("203.0.113.81")), { banned: true, permanent: true });
  for (let index = 0; index < 20; index += 1) await fail(policy, "203.0.113.80", "proxy");
  assert.equal(await count(database, "SELECT COUNT(*) AS count FROM sign_in_source_failures WHERE source = '203.0.113.80'"), 0);
  assert.equal(await count(database, "SELECT COUNT(*) AS count FROM sign_in_bans WHERE kind = 'auto'"), 0);
});
