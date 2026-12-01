import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { applyEnvPasswordReset, type EnvResetDeps } from "./env-reset.js";
import { AppError } from "./errors.js";
import { desktopRecoveryDigest } from "./desktop-recovery.js";
import { type log } from "./logger.js";
import { defaultInstanceSettings, Store, type EnvResetOutcome } from "./store.js";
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
    async resetPasswordFromEnv(...args) {
      calls.push(args);
      if (result instanceof Error) throw result;
      return result;
    },
  };
  return { calls, store };
};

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
