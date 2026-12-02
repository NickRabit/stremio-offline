import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { applyEnvPasswordReset, type EnvResetDeps } from "./env-reset.js";
import { AppError } from "./errors.js";
import { desktopRecoveryDigest, newDesktopRecoveryKey } from "./desktop-recovery.js";
import { type log } from "./logger.js";
import { SignInPolicy, SignInPolicyError } from "./sign-in-policy.js";
import { openAppDatabase, type AppDatabase } from "./storage/app-database.js";
import { defaultInstanceSettings, Store, type EnvResetOutcome, type PendingPolicyCleanup } from "./store.js";
import { emptyUserData, findUserById, newUserPermissions, twoFactorSetupRequired, type UserRecord } from "./users.js";

const USER: UserRecord = {
  id: "usr_00000001",
  username: "owner",
  passwordHash: "scrypt$aa$bb",
  secret: "account-secret",
  role: "admin",
  createdAt: "2026-01-01T00:00:00.000Z",
  permissions: newUserPermissions(),
  permissionsVersion: 0,
};

const collectLog = () => {
  const calls: Array<Parameters<typeof log>> = [];
  const logger: typeof log = (...args) => {
    calls.push(args);
  };
  return { calls, logger };
};

const collectParent = () => {
  const messages: unknown[] = [];
  return {
    messages,
    parentPort: {
      postMessage: (message: unknown) => {
        messages.push(message);
      },
    },
  };
};

const fakeStore = (result: EnvResetOutcome | Error) => {
  const calls: Array<Parameters<EnvResetDeps["store"]["resetPasswordFromEnv"]>> = [];
  const store: EnvResetDeps["store"] = {
    users: () => [],
    pendingPolicyCleanups: () => [],
    async update() {},
    async resetPasswordFromEnv(...args) {
      calls.push(args);
      if (result instanceof Error) throw result;
      return result;
    },
  };
  return { calls, store };
};

const NOW = Date.parse("2026-12-02T12:00:00.000Z");

const recoveryUser = (
  id: string,
  username: string,
  role: UserRecord["role"],
  recoveryKey?: string,
): UserRecord => ({
  ...USER,
  id,
  username,
  role,
  ...(recoveryKey ? {
    desktopRecoveryKey: {
      digest: desktopRecoveryDigest(recoveryKey),
      createdAt: "2026-01-01T00:00:00.000Z",
    },
  } : {}),
});

const count = async (database: AppDatabase, table: string, where = "", params: (string | number)[] = []) =>
  (await database.get<{ count: number }>(
    `SELECT COUNT(*) AS count FROM ${table}${where ? ` WHERE ${where}` : ""}`,
    params,
  ))?.count ?? 0;

const seedPolicyRows = (database: AppDatabase, otherUserId: string) => database.batch([
  {
    sql: "INSERT INTO sign_in_bans (id, kind, family, network, prefix, started_at, expires_at, actor, reason, removed_at, removed_by) VALUES (?, 'auto', 4, ?, 32, ?, ?, NULL, NULL, NULL, NULL)",
    params: ["ban-auto", "203.0.113.8", NOW, NOW + 86_400_000],
  },
  {
    sql: "INSERT INTO sign_in_bans (id, kind, family, network, prefix, started_at, expires_at, actor, reason, removed_at, removed_by) VALUES (?, 'manual', 4, ?, 24, ?, NULL, 'admin', 'manual', NULL, NULL)",
    params: ["ban-manual", "198.51.100.0", NOW],
  },
  { sql: "INSERT INTO sign_in_source_failures (source, at) VALUES (?, ?)", params: ["203.0.113.8", NOW] },
  {
    sql: "INSERT INTO sign_in_locks (lock_key, started_at, until) VALUES (?, ?, ?)",
    params: [`account:${USER.id}`, NOW, NOW + 900_000],
  },
  {
    sql: "INSERT INTO sign_in_locks (lock_key, started_at, until) VALUES (?, ?, ?)",
    params: [`account:${otherUserId}`, NOW, NOW + 900_000],
  },
  {
    sql: "INSERT INTO sign_in_lock_failures (lock_key, lock_source, at) VALUES (?, ?, ?)",
    params: [`account:${USER.id}`, "203.0.113.8", NOW],
  },
  {
    sql: "INSERT INTO sign_in_lock_failures (lock_key, lock_source, at) VALUES (?, ?, ?)",
    params: [`account:${otherUserId}`, "203.0.113.9", NOW],
  },
]);

interface RecoveryFixture {
  directory: string;
  store: Store;
  database: AppDatabase;
  policy: SignInPolicy;
}

async function recoveryFixture(t: TestContext, users: UserRecord[]): Promise<RecoveryFixture> {
  const directory = await mkdtemp(path.join(tmpdir(), "env-reset-policy-"));
  const database = await openAppDatabase({ dataDir: directory });
  const store = new Store(directory, directory);
  store.attachDatabase(database);
  await store.load();
  await store.update((state) => { state.users = users; });
  const policy = new SignInPolicy({ now: () => NOW });
  policy.attachDatabase(database);
  await policy.exclusive(async () => undefined);
  t.after(async () => {
    await database.close();
    await rm(directory, { recursive: true, force: true });
  });
  return { directory, store, database, policy };
}

const desktopRecoveryEnv = (username: string, recoveryKey: string) => ({
  ADMIN_PASSWORD_RESET: "recovered-long-password",
  ADMIN_USERNAME: username,
  DESKTOP_ACCOUNT_RECOVERY: "1",
  DESKTOP_LOCAL_BACKEND: "1",
  DESKTOP_RECOVERY_KEY: recoveryKey,
});

test("environment resets log each outcome with the required message", async () => {
  const reset = fakeStore({ outcome: "reset", user: USER, hadTwoFactor: true });
  const resetLog = collectLog();
  const resetParent = collectParent();
  await applyEnvPasswordReset({
    store: reset.store,
    env: { ADMIN_PASSWORD_RESET: "new-secret", ADMIN_USERNAME: "owner" },
    log: resetLog.logger,
    parentPort: resetParent.parentPort,
  });
  assert.deepEqual(resetLog.calls, [
    ["WARN", "The account password was reset from the environment", { username: "owner" }],
    ["WARN", "Two-factor sign-in was turned off from the environment", { username: "owner" }],
  ]);
  assert.deepEqual(resetParent.messages, []);

  const unknown = fakeStore({ outcome: "unknown-account" });
  const unknownLog = collectLog();
  await applyEnvPasswordReset({
    store: unknown.store,
    env: { ADMIN_PASSWORD_RESET: "new-secret", ADMIN_USERNAME: "missing" },
    log: unknownLog.logger,
    parentPort: null,
  });
  assert.deepEqual(unknownLog.calls, [
    ["WARN", "ADMIN_PASSWORD_RESET names no account", { username: "missing" }],
  ]);

  const applied = fakeStore({ outcome: "already-applied", user: USER });
  const appliedLog = collectLog();
  await applyEnvPasswordReset({
    store: applied.store,
    env: { ADMIN_PASSWORD_RESET: "old-secret", ADMIN_USERNAME: "owner" },
    log: appliedLog.logger,
    parentPort: null,
  });
  assert.deepEqual(appliedLog.calls, [
    ["INFO", "ADMIN_PASSWORD_RESET was already applied; set a different value to reset again", { username: "owner" }],
  ]);
});

test("forced recovery requires both desktop variables and carries the key", async () => {
  for (const env of [
    { ADMIN_PASSWORD_RESET: "new-secret", ADMIN_USERNAME: "owner", DESKTOP_ACCOUNT_RECOVERY: "1", DESKTOP_RECOVERY_KEY: "key-1" },
    { ADMIN_PASSWORD_RESET: "new-secret", ADMIN_USERNAME: "owner", DESKTOP_LOCAL_BACKEND: "1", DESKTOP_RECOVERY_KEY: "key-1" },
    {
      ADMIN_PASSWORD_RESET: "new-secret",
      ADMIN_USERNAME: "owner",
      DESKTOP_ACCOUNT_RECOVERY: "1",
      DESKTOP_LOCAL_BACKEND: "1",
      DESKTOP_RECOVERY_KEY: "key-1",
    },
  ]) {
    const fake = fakeStore({ outcome: "reset", user: USER, hadTwoFactor: false });
    const logger = collectLog();
    const parent = collectParent();
    await applyEnvPasswordReset({ store: fake.store, env, log: logger.logger, parentPort: parent.parentPort });
    if (env.DESKTOP_ACCOUNT_RECOVERY === "1" && env.DESKTOP_LOCAL_BACKEND !== "1") {
      assert.equal(fake.calls.length, 0);
      continue;
    }
    assert.equal(fake.calls[0]?.[2]?.force, env.DESKTOP_LOCAL_BACKEND === "1" && env.DESKTOP_ACCOUNT_RECOVERY === "1");
    assert.equal(fake.calls[0]?.[2]?.recoveryKey, fake.calls[0]?.[2]?.force ? "key-1" : undefined);
    assert.equal(parent.messages.length, fake.calls[0]?.[2]?.force ? 1 : 0);
  }
});

test("forced recovery posts one parent message for every store outcome", async () => {
  const env = {
    ADMIN_PASSWORD_RESET: "new-secret",
    ADMIN_USERNAME: "owner",
    DESKTOP_ACCOUNT_RECOVERY: "1",
    DESKTOP_LOCAL_BACKEND: "1",
    DESKTOP_RECOVERY_KEY: "key-1",
  };
  const cases: Array<{ result: EnvResetOutcome | Error; expected: unknown }> = [
    {
      result: { outcome: "reset", user: USER, hadTwoFactor: false },
      expected: { type: "account-recovery", outcome: "recovered", username: "owner" },
    },
    {
      result: { outcome: "unknown-account" },
      expected: { type: "account-recovery", outcome: "unknown-account" },
    },
    {
      result: { outcome: "already-applied", user: USER },
      expected: { type: "account-recovery", outcome: "recovery-failed" },
    },
    {
      result: new Error("disk full"),
      expected: { type: "account-recovery", outcome: "recovery-failed" },
    },
  ];

  for (const entry of cases) {
    const fake = fakeStore(entry.result);
    const logger = collectLog();
    const parent = collectParent();
    await applyEnvPasswordReset({ store: fake.store, env, log: logger.logger, parentPort: parent.parentPort });
    assert.deepEqual(parent.messages, [entry.expected]);
    if (entry.result instanceof Error) {
      assert.deepEqual(logger.calls.at(-1), [
        "ERROR",
        "Account recovery failed",
        { username: "owner", error: entry.result },
      ]);
    }
  }
});

test("a non-forced store error propagates and no parent message is posted", async () => {
  const failure = new Error("disk full");
  const fake = fakeStore(failure);
  const parent = collectParent();
  const logger = collectLog();
  await assert.rejects(applyEnvPasswordReset({
    store: fake.store,
    env: { ADMIN_PASSWORD_RESET: "new-secret", ADMIN_USERNAME: "owner" },
    log: logger.logger,
    parentPort: parent.parentPort,
  }), failure);
  assert.deepEqual(parent.messages, []);
});

test("an operator reset leaves a required administrator on the setup gate", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "env-reset-lockout-"));
  try {
    const admin: UserRecord = {
      ...USER,
      mustChangePassword: true,
      desktopRecoveryKey: {
        digest: desktopRecoveryDigest("ABCD-EFGH-JKMN-PQRS-TVWX-YZ01-2345-6789"),
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      twoFactor: {
        enabledAt: "2026-01-01T00:00:00.000Z",
        apps: [{
          id: "tfa_00000001",
          name: "",
          secret: "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP",
          addedAt: "2026-01-01T00:00:00.000Z",
          lastStep: 1,
        }],
        recovery: ["a".repeat(64)],
      },
    };
    await writeFile(path.join(directory, "state.json"), JSON.stringify({
      schemaVersion: 3,
      addons: [],
      settings: { ...defaultInstanceSettings(), requireAdminTwoFactor: true },
      defaultsInstalled: true,
      users: [admin],
      userData: { [admin.id]: emptyUserData() },
      libraries: [],
    }));
    const store = new Store(directory, directory);
    await store.load();
    await applyEnvPasswordReset({
      store,
      env: { ADMIN_PASSWORD_RESET: "recovered-secret", ADMIN_USERNAME: admin.username },
      log: collectLog().logger,
      parentPort: null,
    });

    const recovered = findUserById(store.users(), admin.id)!;
    assert.equal(recovered.twoFactor, undefined);
    assert.equal(recovered.desktopRecoveryKey, undefined);
    assert.equal(recovered.mustChangePassword, false);
    assert.equal(twoFactorSetupRequired(recovered, store.settings()), true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a reset password the policy refuses changes nothing and is logged as an error naming the rule", async () => {
  const refused = fakeStore(new AppError("Administrator passwords need at least 12 characters.", "auth.adminPasswordLength"));
  const refusedLog = collectLog();
  await applyEnvPasswordReset({
    store: refused.store,
    env: { ADMIN_PASSWORD_RESET: "short-pass", ADMIN_USERNAME: "owner" },
    log: refusedLog.logger,
    parentPort: null,
  });
  assert.deepEqual(refusedLog.calls, [
    ["ERROR", "ADMIN_PASSWORD_RESET was refused; choose a password that meets the rule and restart", {
      username: "owner", reason: "Administrator passwords need at least 12 characters.", rule: "auth.adminPasswordLength",
    }],
  ]);
});

test("an operator reset clears installation-wide sign-in policy but keeps the allow-list", async (t) => {
  const ordinary = recoveryUser("usr_00000001", "owner", "user");
  const other = recoveryUser("usr_00000002", "guest", "user");
  const { store, database, policy } = await recoveryFixture(t, [ordinary, other]);
  await seedPolicyRows(database, other.id);
  const allowList = await policy.listExceptions();

  await applyEnvPasswordReset({
    store,
    env: { ADMIN_PASSWORD_RESET: "operator-long-password", ADMIN_USERNAME: ordinary.username },
    log: collectLog().logger,
    parentPort: null,
    policy,
  });

  assert.deepEqual(await policy.listBans(), []);
  assert.deepEqual(await policy.listLocks(), []);
  assert.equal(await count(database, "sign_in_source_failures"), 0);
  assert.equal(await count(database, "sign_in_lock_failures"), 0);
  assert.deepEqual(await policy.listExceptions(), allowList);
  assert.deepEqual(store.pendingPolicyCleanups(), []);
});

test("forced administrator recovery clears policy before reporting completion", async (t) => {
  const recoveryKey = newDesktopRecoveryKey();
  const admin = recoveryUser("usr_00000001", "owner", "admin", recoveryKey);
  const other = recoveryUser("usr_00000002", "guest", "user");
  const { store, database, policy } = await recoveryFixture(t, [admin, other]);
  await seedPolicyRows(database, other.id);
  const events: string[] = [];
  const clear = policy.clear.bind(policy);
  policy.clear = async (...args) => {
    events.push("clear-start");
    const applied = await clear(...args);
    events.push("clear-resolved");
    return applied;
  };
  const parent = collectParent();
  parent.parentPort.postMessage = (message: unknown) => {
    events.push("post-message");
    parent.messages.push(message);
  };

  await applyEnvPasswordReset({
    store,
    env: desktopRecoveryEnv(admin.username, recoveryKey),
    log: collectLog().logger,
    parentPort: parent.parentPort,
    policy,
  });

  assert.deepEqual(events, ["clear-start", "clear-resolved", "post-message"]);
  assert.deepEqual(parent.messages, [
    { type: "account-recovery", outcome: "recovered", username: admin.username },
  ]);
  assert.deepEqual(await policy.listBans(), []);
  assert.deepEqual(await policy.listLocks(), []);
  assert.deepEqual(store.pendingPolicyCleanups(), []);
});

test("forced ordinary-account recovery clears only that account's lock and lock failures", async (t) => {
  const recoveryKey = newDesktopRecoveryKey();
  const ordinary = recoveryUser("usr_00000001", "owner", "user", recoveryKey);
  const other = recoveryUser("usr_00000002", "guest", "user");
  const { store, database, policy } = await recoveryFixture(t, [ordinary, other]);
  await seedPolicyRows(database, other.id);
  const parent = collectParent();

  await applyEnvPasswordReset({
    store,
    env: desktopRecoveryEnv(ordinary.username, recoveryKey),
    log: collectLog().logger,
    parentPort: parent.parentPort,
    policy,
  });

  assert.deepEqual(await policy.sourceBan({ resolved: true, address: "203.0.113.8" }), {
    banned: true,
    permanent: false,
    retryAfterSeconds: 86_400,
  });
  assert.equal(await policy.isLocked({ kind: "account", id: ordinary.id }), false);
  assert.equal(await policy.isLocked({ kind: "account", id: other.id }), true);
  assert.equal(await count(database, "sign_in_source_failures", "source = ?", ["203.0.113.8"]), 1);
  assert.equal(await count(database, "sign_in_lock_failures", "lock_key = ?", [`account:${ordinary.id}`]), 0);
  assert.equal(await count(database, "sign_in_lock_failures", "lock_key = ?", [`account:${other.id}`]), 1);
  assert.deepEqual(parent.messages, [
    { type: "account-recovery", outcome: "recovered", username: ordinary.username },
  ]);
});

test("the same operator reset on a second boot is already applied and leaves new policy alone", async (t) => {
  const ordinary = recoveryUser("usr_00000001", "owner", "user");
  const { directory, store, database } = await recoveryFixture(t, [ordinary]);
  const env = { ADMIN_PASSWORD_RESET: "operator-long-password", ADMIN_USERNAME: ordinary.username };
  await applyEnvPasswordReset({ store, env, log: collectLog().logger, parentPort: null });
  await database.run(
    "INSERT INTO sign_in_bans (id, kind, family, network, prefix, started_at, expires_at, actor, reason, removed_at, removed_by) VALUES (?, 'manual', 4, ?, 24, ?, NULL, 'admin', 'later', NULL, NULL)",
    ["ban-after-first-boot", "198.51.100.0", NOW],
  );

  const reopened = new Store(directory, directory);
  reopened.attachDatabase(database);
  await reopened.load();
  const policy = new SignInPolicy({ now: () => NOW });
  policy.attachDatabase(database);
  await policy.exclusive(async () => undefined);
  const logs = collectLog();
  await applyEnvPasswordReset({ store: reopened, env, log: logs.logger, parentPort: null, policy });

  assert.equal((await policy.listBans()).some(({ id }) => id === "ban-after-first-boot"), true);
  assert.deepEqual(reopened.pendingPolicyCleanups(), []);
  assert.equal(logs.calls.some(([level, message]) =>
    level === "INFO" && message === "ADMIN_PASSWORD_RESET was already applied; set a different value to reset again"), true);
});

test("an interrupted cleanup resumes on boot, and an already-recorded cleanup does not clear newer policy", async (t) => {
  const ordinary = recoveryUser("usr_00000001", "owner", "user");
  const other = recoveryUser("usr_00000002", "guest", "user");
  const { store, database, policy } = await recoveryFixture(t, [ordinary, other]);
  await seedPolicyRows(database, other.id);
  const firstMarker: PendingPolicyCleanup = {
    id: "cleanup-interrupted",
    scope: { kind: "all" },
    at: new Date(NOW).toISOString(),
  };
  await store.update((state) => { state.pendingPolicyCleanups = [firstMarker]; });

  await applyEnvPasswordReset({
    store,
    env: {},
    log: collectLog().logger,
    parentPort: null,
    policy,
  });

  assert.deepEqual(await policy.listBans(), []);
  assert.deepEqual(await policy.listLocks(), []);
  assert.deepEqual(store.pendingPolicyCleanups(), []);

  const secondMarker: PendingPolicyCleanup = {
    id: "cleanup-already-recorded",
    scope: { kind: "all" },
    at: new Date(NOW + 1).toISOString(),
  };
  await store.update((state) => { state.pendingPolicyCleanups = [secondMarker]; });
  await policy.clear(secondMarker.id, secondMarker.scope);
  await database.run(
    "INSERT INTO sign_in_bans (id, kind, family, network, prefix, started_at, expires_at, actor, reason, removed_at, removed_by) VALUES (?, 'manual', 4, ?, 24, ?, NULL, 'admin', 'newer', NULL, NULL)",
    ["ban-newer-than-cleanup", "198.51.100.0", NOW + 2],
  );

  await applyEnvPasswordReset({
    store,
    env: {},
    log: collectLog().logger,
    parentPort: null,
    policy,
  });

  assert.equal((await policy.listBans()).some(({ id }) => id === "ban-newer-than-cleanup"), true);
  assert.deepEqual(store.pendingPolicyCleanups(), []);
});

test("a cleanup failure after the new password is saved asks for a restart, not a failed recovery", async (t) => {
  const recoveryKey = newDesktopRecoveryKey();
  const admin = recoveryUser("usr_00000001", "owner", "admin", recoveryKey);
  const { directory, store, policy } = await recoveryFixture(t, [admin]);
  policy.clear = async () => {
    throw new SignInPolicyError("The sign-in policy operation failed.");
  };
  const parent = collectParent();

  await assert.rejects(applyEnvPasswordReset({
    store,
    env: desktopRecoveryEnv(admin.username, recoveryKey),
    log: collectLog().logger,
    parentPort: parent.parentPort,
    policy,
  }), SignInPolicyError);

  const saved = JSON.parse(await readFile(path.join(directory, "state.json"), "utf8")) as {
    pendingPolicyCleanups?: PendingPolicyCleanup[];
  };
  assert.equal(saved.pendingPolicyCleanups?.length, 1);
  assert.equal(saved.pendingPolicyCleanups?.[0]?.scope.kind, "all");
  // The key is spent and the password changed, so "failed" would send the user back to a dead key.
  assert.deepEqual(parent.messages, [{ type: "account-recovery", outcome: "restart-required", username: admin.username }]);
});

test("JSON-only recovery writes no policy cleanup marker", async () => {
  for (const withUnavailablePolicy of [false, true]) {
    const directory = await mkdtemp(path.join(tmpdir(), "env-reset-json-policy-"));
    try {
      const ordinary = recoveryUser("usr_00000001", "owner", "user");
      await writeFile(path.join(directory, "state.json"), JSON.stringify({
        schemaVersion: 3,
        addons: [],
        settings: defaultInstanceSettings(),
        defaultsInstalled: true,
        users: [ordinary],
        userData: { [ordinary.id]: emptyUserData() },
        libraries: [],
      }));
      const store = new Store(directory, directory);
      await store.load();
      const policy = withUnavailablePolicy ? new SignInPolicy({ now: () => NOW }) : undefined;

      await applyEnvPasswordReset({
        store,
        env: { ADMIN_PASSWORD_RESET: "operator-long-password", ADMIN_USERNAME: ordinary.username },
        log: collectLog().logger,
        parentPort: null,
        policy,
      });

      const saved = JSON.parse(await readFile(path.join(directory, "state.json"), "utf8")) as Record<string, unknown>;
      assert.equal("pendingPolicyCleanups" in saved, false);
      assert.deepEqual(store.pendingPolicyCleanups(), []);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
});

test("a refused forced recovery writes no marker and clears nothing", async (t) => {
  const recoveryKey = newDesktopRecoveryKey();
  const ordinary = recoveryUser("usr_00000001", "owner", "user", recoveryKey);
  const other = recoveryUser("usr_00000002", "guest", "user");
  const { store, database, policy } = await recoveryFixture(t, [ordinary, other]);
  await seedPolicyRows(database, other.id);
  const parent = collectParent();

  await applyEnvPasswordReset({
    store,
    env: desktopRecoveryEnv(ordinary.username, newDesktopRecoveryKey()),
    log: collectLog().logger,
    parentPort: parent.parentPort,
    policy,
  });

  assert.deepEqual(store.pendingPolicyCleanups(), []);
  assert.equal((await policy.listBans()).length, 2);
  assert.equal(await policy.isLocked({ kind: "account", id: ordinary.id }), true);
  assert.equal(await policy.isLocked({ kind: "account", id: other.id }), true);
  assert.deepEqual(parent.messages, [{ type: "account-recovery", outcome: "recovery-failed" }]);
});
