import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { ClientAddress } from "./client-address.js";
import { signInGuard } from "./sign-in-guard.js";
import { SignInHistory, type SignInRecordInput } from "./sign-in-history.js";
import { SignInPolicy, SignInPolicyError, type LockKey } from "./sign-in-policy.js";
import { openAppDatabase, StorageError, type AppDatabase, type Statement } from "./storage/app-database.js";
import type { Store } from "./store.js";

const address: ClientAddress = { resolved: true, address: "203.0.113.5" };
const key: LockKey = { kind: "account", id: "usr_00000001" };
const failure: SignInRecordInput = {
  outcome: "password_failed",
  address,
  typedName: "owner",
  userId: key.id,
};
const success: SignInRecordInput = {
  outcome: "success",
  address,
  userId: key.id,
};

test("without a policy every sign-in write delegates to history.record", async () => {
  const records: SignInRecordInput[] = [];
  const history = {
    record: async (record: SignInRecordInput) => {
      records.push(record);
      return `event-${records.length}`;
    },
  } as unknown as SignInHistory;
  const guard = signInGuard({
    signInHistory: history,
    store: { users: () => [] } as unknown as Store,
  });

  assert.deepEqual(await guard.sourceBan(address), { banned: false });
  await guard.refusal(failure);
  const result = await guard.run(async (gate) => {
    assert.equal(await gate.isLocked(key), false);
    assert.equal(await gate.failure(failure, key), "event-2");
    assert.equal(await gate.record(success), "event-3");
  });

  assert.equal(result, undefined);
  assert.deepEqual(records, [failure, failure, success]);
});

test("with a policy failure writes policy and history rows in one batch and strict failures propagate", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "sign-in-guard-"));
  const raw = await openAppDatabase({ dataDir: dir });
  const batches: Statement[][] = [];
  let failSuccess = false;
  const database = new Proxy(raw, {
    get(target, property) {
      if (property === "batch") {
        return (statements: Statement[]) => {
          if (failSuccess && statements.some((statement) => statement.sql.includes("INTO sign_in_attempts") && statement.params?.[2] === "success")) {
            return Promise.reject(new StorageError("sql", "injected success failure"));
          }
          batches.push(statements);
          return target.batch(statements);
        };
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const now = Date.parse("2026-11-30T12:00:00.000Z");
  const history = new SignInHistory({ now: () => now });
  const policy = new SignInPolicy({ now: () => now });
  history.attachDatabase(database);
  policy.attachDatabase(database);
  await policy.exclusive(async () => undefined);
  batches.length = 0;
  t.after(async () => {
    await raw.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const guard = signInGuard({
    signInHistory: history,
    signInPolicy: policy,
    store: { users: () => [] } as unknown as Store,
  });

  const event = await guard.run((gate) => gate.failure(failure, key));
  assert.ok(event);
  assert.equal(batches.length, 1);
  assert.equal(batches[0]?.filter((statement) => statement.sql.includes("INTO sign_in_attempts")).length, 1);
  assert.equal(batches[0]?.filter((statement) => statement.sql.includes("INTO sign_in_source_failures")).length, 1);
  assert.deepEqual(
    await raw.get("SELECT 1 AS found FROM sign_in_lock_failures WHERE lock_key = 'account:usr_00000001'"),
    { found: 1 },
  );

  batches.length = 0;
  await guard.run((gate) => gate.record(success));
  assert.equal(batches.length, 1);
  assert.ok(batches[0]?.some((statement) => statement.sql.includes("INTO sign_in_attempts") && statement.params?.[2] === "success"));

  failSuccess = true;
  await assert.rejects(
    guard.run((gate) => gate.record(success)),
    (error: unknown) => error instanceof SignInPolicyError,
  );

  const unavailable = new SignInPolicy({ now: () => now });
  await unavailable.exclusive((view) => view.commit([{ sql: "SELECT 1" }]));
});
