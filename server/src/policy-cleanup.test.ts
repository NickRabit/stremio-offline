import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { applyPendingPolicyCleanups } from "./policy-cleanup.js";
import { SignInPolicy, SignInPolicyError } from "./sign-in-policy.js";
import { openAppDatabase, type AppDatabase } from "./storage/app-database.js";
import { Store, type PendingPolicyCleanup } from "./store.js";

const NOW = Date.parse("2026-12-02T12:00:00.000Z");

interface Fixture {
  store: Store;
  database: AppDatabase;
  policy: SignInPolicy;
}

async function fixture(t: TestContext): Promise<Fixture> {
  const directory = await mkdtemp(path.join(tmpdir(), "policy-cleanup-"));
  const database = await openAppDatabase({ dataDir: directory });
  const store = new Store(directory, directory);
  store.attachDatabase(database);
  await store.load();
  const policy = new SignInPolicy({ now: () => NOW });
  policy.attachDatabase(database);
  await policy.exclusive(async () => undefined);
  t.after(async () => {
    await database.close();
    await rm(directory, { recursive: true, force: true });
  });
  return { store, database, policy };
}

const marker = (id: string, scope: PendingPolicyCleanup["scope"]): PendingPolicyCleanup => ({
  id,
  scope,
  at: new Date(NOW).toISOString(),
});

const collectLog = () => {
  const calls: Array<[string, string, unknown?]> = [];
  return {
    calls,
    log: ((level: string, message: string, detail?: unknown) => {
      calls.push([level, message, detail]);
    }) as Parameters<typeof applyPendingPolicyCleanups>[0]["log"],
  };
};

test("pending cleanups apply in order, log their scopes, and remove only the handled markers", async (t) => {
  const { store, database, policy } = await fixture(t);
  await database.batch([
    {
      sql: "INSERT INTO sign_in_locks (lock_key, started_at, until) VALUES (?, ?, ?)",
      params: ["account:usr_00000001", NOW, NOW + 60_000],
    },
    {
      sql: "INSERT INTO sign_in_locks (lock_key, started_at, until) VALUES (?, ?, ?)",
      params: ["account:usr_00000002", NOW, NOW + 60_000],
    },
  ]);
  const first = marker("cleanup-all", { kind: "all" });
  const second = marker("cleanup-account", { kind: "account", id: "usr_00000003" });
  await store.update((state) => { state.pendingPolicyCleanups = [first, second]; });
  const logs = collectLog();

  assert.equal(await applyPendingPolicyCleanups({ store, policy, log: logs.log }), 2);
  assert.deepEqual(logs.calls, [
    ["WARN", "Sign-in bans and locks were cleared after account recovery", { scope: "all" }],
    ["WARN", "Sign-in bans and locks were cleared after account recovery", { scope: "account" }],
  ]);
  assert.deepEqual(store.pendingPolicyCleanups(), []);
  assert.deepEqual(await policy.listLocks(), []);
});

test("a cleanup that already ran is removed without logging or touching newer state", async (t) => {
  const { store, database, policy } = await fixture(t);
  const pending = marker("cleanup-recorded", { kind: "all" });
  await store.update((state) => { state.pendingPolicyCleanups = [pending]; });
  await policy.clear(pending.id, pending.scope);
  await database.run(
    "INSERT INTO sign_in_bans (id, kind, family, network, prefix, started_at, expires_at, actor, reason, removed_at, removed_by) VALUES (?, 'manual', 4, ?, 24, ?, NULL, 'admin', 'newer', NULL, NULL)",
    ["ban-newer", "198.51.100.0", NOW + 1],
  );
  const logs = collectLog();

  assert.equal(await applyPendingPolicyCleanups({ store, policy, log: logs.log }), 1);
  assert.deepEqual(logs.calls, []);
  assert.deepEqual(store.pendingPolicyCleanups(), []);
  assert.equal((await policy.listBans()).some(({ id }) => id === "ban-newer"), true);
});

test("no cleanup write happens when there are no markers", async (t) => {
  const { store, policy } = await fixture(t);
  let writes = 0;
  const update = store.update.bind(store);
  store.update = async (mutator) => {
    writes += 1;
    return update(mutator);
  };

  assert.equal(await applyPendingPolicyCleanups({ store, policy, log: collectLog().log }), 0);
  assert.equal(writes, 0);
});

test("a failure keeps every marker until all clear operations have succeeded", async (t) => {
  const { store, database, policy } = await fixture(t);
  await database.run(
    "INSERT INTO sign_in_locks (lock_key, started_at, until) VALUES (?, ?, ?)",
    ["account:usr_00000001", NOW, NOW + 60_000],
  );
  const first = marker("cleanup-first", { kind: "account", id: "usr_00000001" });
  const second = marker("cleanup-second", { kind: "all" });
  await store.update((state) => { state.pendingPolicyCleanups = [first, second]; });
  const clear = policy.clear.bind(policy);
  let calls = 0;
  policy.clear = async (id, scope) => {
    calls += 1;
    if (calls === 2) throw new SignInPolicyError("The sign-in policy operation failed.");
    return clear(id, scope);
  };

  await assert.rejects(
    applyPendingPolicyCleanups({ store, policy, log: collectLog().log }),
    SignInPolicyError,
  );
  assert.deepEqual(store.pendingPolicyCleanups(), [first, second]);
});
