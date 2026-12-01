import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { SignInHistory } from "./sign-in-history.js";
import { reconcilePendingSignIns } from "./sign-in-issuance.js";
import { SignInPolicy } from "./sign-in-policy.js";
import { openAppDatabase, type AppDatabase } from "./storage/app-database.js";
import { Store, type PendingSignIn } from "./store.js";
import type { UserRecord } from "./users.js";

const NOW = Date.parse("2026-11-30T12:34:56.000Z");
const SOURCE = "203.0.113.40";

interface Fixture {
  store: Store;
  database: AppDatabase;
  history: SignInHistory;
  policy: SignInPolicy;
}

const user = (disabled = false): UserRecord => ({
  id: "usr_00000001",
  username: "owner",
  passwordHash: "unused",
  secret: "signing-secret",
  role: "admin",
  ...(disabled ? { disabled: true } : {}),
  createdAt: "2026-01-01T00:00:00.000Z",
  permissions: { downloadToLibrary: true, downloadToDevice: true },
  permissionsVersion: 0,
});

const marker = (overrides: Partial<PendingSignIn> = {}): PendingSignIn => ({
  id: "issuance-1",
  userId: "usr_00000001",
  at: NOW - 10_000,
  source: SOURCE,
  device: "Firefox · Linux",
  ...overrides,
});

async function fixture(
  t: TestContext,
  options: { disabled?: boolean; policyAvailable?: boolean } = {},
): Promise<Fixture> {
  const dir = await mkdtemp(path.join(tmpdir(), "sign-in-issuance-"));
  const store = new Store(dir, dir);
  await store.load();
  await store.update((state) => { state.users = [user(options.disabled)]; });
  const database = await openAppDatabase({ dataDir: dir });
  const history = new SignInHistory({ now: () => NOW });
  const policy = new SignInPolicy({ now: () => NOW });
  if (options.policyAvailable !== false) {
    history.attachDatabase(database);
    policy.attachDatabase(database);
    await policy.exclusive(async () => undefined);
  }
  t.after(async () => {
    await database.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { store, database, history, policy };
}

const count = async (database: AppDatabase, table: string): Promise<number> =>
  (await database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table}`))?.count ?? 0;

test("reconcile completes a pending success once with the marker's id, time and device", async (t) => {
  const { store, database, history, policy } = await fixture(t);
  const pending = marker();
  await store.update((state) => { state.pendingSignIns = [pending]; });

  assert.deepEqual(await reconcilePendingSignIns({ store, history, policy, now: () => NOW }), {
    completed: 1,
    dropped: 0,
  });
  assert.deepEqual(
    await database.get("SELECT id, at, outcome, source, user_id, device FROM sign_in_attempts"),
    {
      id: pending.id,
      at: pending.at,
      outcome: "success",
      source: SOURCE,
      user_id: pending.userId,
      device: pending.device,
    },
  );
  assert.deepEqual(
    await database.get("SELECT id, completed_at FROM sign_in_issuances"),
    { id: pending.id, completed_at: pending.at },
  );
  assert.deepEqual(store.pendingSignIns(), []);

  assert.deepEqual(await reconcilePendingSignIns({ store, history, policy, now: () => NOW }), {
    completed: 0,
    dropped: 0,
  });
  assert.equal(await count(database, "sign_in_attempts"), 1);
  assert.equal(await count(database, "sign_in_issuances"), 1);
});

test("an existing completion row removes the marker without writing history again", async (t) => {
  const { store, database, history, policy } = await fixture(t);
  const pending = marker();
  await store.update((state) => { state.pendingSignIns = [pending]; });
  await database.run(
    "INSERT INTO sign_in_issuances (id, completed_at) VALUES (?, ?)",
    [pending.id, pending.at],
  );

  assert.deepEqual(await reconcilePendingSignIns({ store, history, policy, now: () => NOW }), {
    completed: 1,
    dropped: 0,
  });
  assert.equal(await count(database, "sign_in_attempts"), 0);
  assert.equal(await count(database, "sign_in_issuances"), 1);
  assert.deepEqual(store.pendingSignIns(), []);
});

for (const invalid of ["disabled", "locked", "banned"] as const) {
  test(`reconcile drops a marker for a ${invalid} account or source`, async (t) => {
    const { store, database, history, policy } = await fixture(t, { disabled: invalid === "disabled" });
    const pending = marker();
    await store.update((state) => { state.pendingSignIns = [pending]; });
    if (invalid === "locked") {
      await database.run(
        "INSERT INTO sign_in_locks (lock_key, started_at, until) VALUES (?, ?, ?)",
        [`account:${pending.userId}`, NOW, NOW + 60_000],
      );
    }
    if (invalid === "banned") {
      await policy.addBan({
        range: `${SOURCE}/32`,
        duration: "hour",
        reason: "test",
        actor: { id: "admin", address: { resolved: true, address: "198.51.100.1" } },
      });
    }

    assert.deepEqual(await reconcilePendingSignIns({ store, history, policy, now: () => NOW }), {
      completed: 0,
      dropped: 1,
    });
    assert.equal(await count(database, "sign_in_attempts"), 0);
    assert.equal(await count(database, "sign_in_issuances"), 0);
    assert.deepEqual(store.pendingSignIns(), []);
  });
}

test("an unavailable policy leaves pending markers untouched", async (t) => {
  const { store, history, policy } = await fixture(t, { policyAvailable: false });
  const pending = marker();
  await store.update((state) => { state.pendingSignIns = [pending]; });

  assert.deepEqual(await reconcilePendingSignIns({ store, history, policy, now: () => NOW }), {
    completed: 0,
    dropped: 0,
  });
  assert.deepEqual(store.pendingSignIns(), [pending]);
});

test("a marker older than the detail retention is dropped, not completed", async (t) => {
  const { store, database, history, policy } = await fixture(t);
  await store.update((state) => { state.pendingSignIns = [marker({ at: NOW - 31 * 24 * 3_600_000 })]; });
  assert.deepEqual(await reconcilePendingSignIns({ store, history, policy, now: () => NOW }), { completed: 0, dropped: 1 });
  assert.equal(await count(database, "sign_in_attempts"), 0);
  assert.deepEqual(store.pendingSignIns(), []);
});

test("reconciling an older marker never moves a newer last-seen time back", async (t) => {
  const { store, database, history, policy } = await fixture(t);
  await history.record({
    outcome: "success",
    address: { resolved: true, address: SOURCE },
    userId: "usr_00000001",
    userAgent: "Mozilla/5.0 (X11; Linux x86_64; rv:120.0) Gecko/20100101 Firefox/120.0",
  });
  await store.update((state) => { state.pendingSignIns = [marker({ at: NOW - 5 * 24 * 3_600_000 })]; });
  await reconcilePendingSignIns({ store, history, policy, now: () => NOW });
  const rows = await database.all<{ last_seen: number }>("SELECT last_seen FROM sign_in_seen WHERE user_id = 'usr_00000001'");
  assert.ok(rows.length > 0);
  assert.ok(rows.every((row) => row.last_seen === NOW));
});
