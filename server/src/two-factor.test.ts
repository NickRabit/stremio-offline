import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { AppError, messageKeyOf } from "./errors.js";
import { Store } from "./store.js";
import { hashRecoveryCode, TOTP_STEP_SECONDS, totpAt } from "./totp.js";
import {
  matchFactor, MIGRATED_APP_ID, newAppId, normalizeTwoFactor, parseAppName, spendFactor,
} from "./two-factor.js";
import type { TwoFactorApp, TwoFactorRecord, UserRecord } from "./users.js";

const SECRET_A = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
const SECRET_C = "KRSXG5DSN5UXG5DSN5UXG5DSN5UXG5DS";

const app = (id: string, secret: string, lastStep = -1): TwoFactorApp => ({
  id,
  name: "",
  secret,
  addedAt: "2026-01-01T00:00:00.000Z",
  lastStep,
});

const record = (apps: TwoFactorApp[], recovery: string[] = []): TwoFactorRecord => ({
  enabledAt: "2026-01-01T00:00:00.000Z",
  apps,
  recovery,
});

const stepWithDifferentCode = (): number => {
  let step = 1000;
  while (totpAt(SECRET_A, step) === totpAt(SECRET_C, step)) step += 1;
  return step;
};

const nowForStep = (step: number) => step * TOTP_STEP_SECONDS * 1000;

test("an ambiguous TOTP code is refused without changing either replay guard", () => {
  const step = stepWithDifferentCode();
  const codeA = totpAt(SECRET_A, step);
  assert.notEqual(totpAt(SECRET_C, step), codeA);
  const live = record([app("tfa_00000001", SECRET_A), app("tfa_00000002", SECRET_A), app("tfa_00000003", SECRET_C)]);

  assert.equal(matchFactor(live, { code: codeA }, nowForStep(step)), undefined);
  assert.equal(matchFactor(live, { code: codeA }, nowForStep(step)), undefined);
  assert.deepEqual(live.apps.map((entry) => entry.lastStep), [-1, -1, -1]);

  const spentA = record([app("tfa_00000001", SECRET_A, step), app("tfa_00000002", SECRET_A), app("tfa_00000003", SECRET_C)]);
  assert.equal(matchFactor(spentA, { code: codeA }, nowForStep(step)), undefined);
  assert.deepEqual(spentA.apps.map((entry) => entry.lastStep), [step, -1, -1]);

  const codeC = totpAt(SECRET_C, step);
  const matched = matchFactor(live, { code: codeC }, nowForStep(step));
  assert.deepEqual(matched, { kind: "app", appId: "tfa_00000003", step });
  const spent = spendFactor(live, matched!, { code: codeC }, nowForStep(step));
  assert.deepEqual(spent.apps.map((entry) => entry.lastStep), [-1, -1, step]);
  assert.equal(spent.apps[0]!.lastUsedAt, undefined);
  assert.equal(spent.apps[1]!.lastUsedAt, undefined);
  assert.equal(spent.apps[2]!.lastUsedAt, new Date(nowForStep(step)).toISOString());
  assert.deepEqual(live.apps.map((entry) => entry.lastStep), [-1, -1, -1], "spending is pure");
});

test("a code that two neighbouring steps of one app share is refused, and the next one signs in", () => {
  const step = 473_597;
  const code = totpAt(SECRET_A, step);
  assert.equal(totpAt(SECRET_A, step + 1), code);

  const spent = record([app("tfa_00000001", SECRET_A, step)]);
  assert.equal(matchFactor(spent, { code }, nowForStep(step + 1)), undefined, "the digits were already used once");
  assert.equal(matchFactor(record([app("tfa_00000001", SECRET_A)]), { code }, nowForStep(step + 1)), undefined);
  assert.deepEqual(matchFactor(spent, { code: totpAt(SECRET_A, step + 2) }, nowForStep(step + 2)),
    { kind: "app", appId: "tfa_00000001", step: step + 2 });
});

test("a collision introduced between match and spend is refused", () => {
  const step = stepWithDifferentCode();
  const codeC = totpAt(SECRET_C, step);
  const matched = matchFactor(record([app("tfa_00000001", SECRET_A), app("tfa_00000003", SECRET_C)]),
    { code: codeC }, nowForStep(step));
  assert.ok(matched);
  const changed = record([
    app("tfa_00000001", SECRET_A),
    app("tfa_00000003", SECRET_C),
    app("tfa_00000004", SECRET_C),
  ]);
  assert.throws(() => spendFactor(changed, matched, { code: codeC }, nowForStep(step)),
    (error: unknown) => error instanceof AppError && messageKeyOf(error) === "err.badCode");
});

test("spendFactor refuses stale, removed, changed and consumed factors", () => {
  const step = stepWithDifferentCode();
  const codeC = totpAt(SECRET_C, step);
  const original = record([app("tfa_00000003", SECRET_C)]);
  const matched = matchFactor(original, { code: codeC }, nowForStep(step))!;
  const once = spendFactor(original, matched, { code: codeC }, nowForStep(step));
  assert.throws(() => spendFactor(once, matched, { code: codeC }, nowForStep(step)), (error: unknown) =>
    error instanceof AppError && error.status === 400 && messageKeyOf(error) === "err.badCode");
  assert.throws(() => spendFactor(record([]), matched, { code: codeC }, nowForStep(step)));
  assert.throws(() => spendFactor(record([app("tfa_00000003", SECRET_A)]), matched, { code: codeC }, nowForStep(step)));
  assert.throws(() => spendFactor(once, matched, { code: codeC }, nowForStep(step), 401), (error: unknown) =>
    error instanceof AppError && error.status === 401);

  const recoveryCode = "ABCDE-FGHJK";
  const recovery = record([], [hashRecoveryCode(recoveryCode)]);
  const recoveryMatch = matchFactor(recovery, { recoveryCode }, nowForStep(step))!;
  const spentRecovery = spendFactor(recovery, recoveryMatch, { recoveryCode }, nowForStep(step));
  assert.deepEqual(spentRecovery.recovery, []);
  assert.throws(() => spendFactor(spentRecovery, recoveryMatch, { recoveryCode }, nowForStep(step)));
});

test("legacy records normalize to the reserved migrated app without changing new records", () => {
  const recovery = ["a".repeat(64)];
  const legacy = {
    secret: SECRET_A,
    enabledAt: "2026-02-03T04:05:06.000Z",
    lastStep: 42,
    recovery,
  };
  assert.deepEqual(normalizeTwoFactor(legacy), {
    enabledAt: legacy.enabledAt,
    recovery,
    apps: [{
      id: MIGRATED_APP_ID,
      name: "",
      secret: SECRET_A,
      addedAt: legacy.enabledAt,
      lastStep: 42,
    }],
  });
  const current = record([app("tfa_12345678", SECRET_A)]);
  assert.equal(normalizeTwoFactor(current), current);
  assert.equal(normalizeTwoFactor(null), undefined);
  const damaged = normalizeTwoFactor({ enabledAt: "2026-01-01T00:00:00.000Z", recovery: ["hash"] });
  assert.deepEqual(damaged, { enabledAt: "2026-01-01T00:00:00.000Z", apps: [], recovery: ["hash"] },
    "a damaged record stays on, so the password alone never signs in");
  const healthy = app("tfa_12345678", SECRET_A, 7);
  const mixed = normalizeTwoFactor({
    enabledAt: "2026-01-01T00:00:00.000Z",
    apps: [healthy, { ...app("tfa_87654321", SECRET_C), secret: "not base32!" }, { id: "tfa_11111111" }, "junk"],
    recovery: ["hash", 5],
  });
  assert.deepEqual(mixed, { enabledAt: "2026-01-01T00:00:00.000Z", apps: [healthy], recovery: ["hash"] },
    "damaged entries are dropped one by one and the healthy app is kept");
  const step = stepWithDifferentCode();
  assert.deepEqual(matchFactor(mixed!, { code: totpAt(SECRET_A, step) }, nowForStep(step)),
    { kind: "app", appId: "tfa_12345678", step }, "the healthy app still signs in");
  assert.deepEqual(normalizeTwoFactor({ enabledAt: "2026-01-01T00:00:00.000Z", apps: [healthy] }),
    { enabledAt: "2026-01-01T00:00:00.000Z", apps: [healthy], recovery: [] }, "missing recovery codes read as none");
  assert.deepEqual(normalizeTwoFactor({ secret: "not base32!", enabledAt: "2026-01-01T00:00:00.000Z", lastStep: 1, recovery: [] }),
    { enabledAt: "2026-01-01T00:00:00.000Z", apps: [], recovery: [] }, "a legacy record with a broken secret stays on");
  for (const value of ["corrupt", 1, true, []]) {
    assert.deepEqual(normalizeTwoFactor(value), { enabledAt: "", apps: [], recovery: [] },
      `a non-object record ${JSON.stringify(value)} stays on`);
  }
});

test("newAppId avoids the reserved and in-use identifiers", () => {
  const apps = [app(MIGRATED_APP_ID, SECRET_A), app("tfa_12345678", SECRET_C)];
  for (let count = 0; count < 100; count += 1) {
    const id = newAppId(apps);
    assert.match(id, /^tfa_[0-9a-f]{8}$/);
    assert.notEqual(id, MIGRATED_APP_ID);
    assert.equal(apps.some((entry) => entry.id === id), false);
  }
});

test("application names are trimmed, bounded and control-character free", () => {
  assert.equal(parseAppName("  Phone  ", { optional: false }), "Phone");
  assert.equal(parseAppName(undefined, { optional: true }), "");
  assert.equal(parseAppName("   ", { optional: true }), "");
  for (const value of ["x".repeat(41), "Phone\u0000", "Phone\u0085", 7, undefined, ""]) {
    assert.throws(() => parseAppName(value, { optional: false }), (error: unknown) =>
      error instanceof AppError && error.status === 400 && messageKeyOf(error) === "err.invalidRequest");
  }
});

test("Store.load normalizes a legacy factor in memory and writes the app shape only on update", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "two-factor-migration-"));
  try {
    const file = path.join(directory, "state.json");
    const user = {
      id: "usr_00000001",
      username: "owner",
      passwordHash: "scrypt$aa$bb",
      secret: "account-secret",
      role: "user",
      createdAt: "2026-01-01T00:00:00.000Z",
      permissions: { downloadToLibrary: true, downloadToDevice: true },
      permissionsVersion: 0,
      twoFactor: {
        secret: SECRET_A,
        enabledAt: "2026-02-03T04:05:06.000Z",
        lastStep: 42,
        recovery: ["a".repeat(64), "b".repeat(64)],
      },
    };
    const seed = new Store(directory, directory);
    await seed.load();
    await seed.update((state) => {
      state.users = [user as unknown as UserRecord];
    });
    const written = await readFile(file, "utf8");

    const first = new Store(directory, directory);
    const second = new Store(directory, directory);
    await first.load();
    await second.load();
    for (const loaded of [first, second]) {
      const factor = loaded.users()[0]!.twoFactor!;
      assert.equal(factor.apps.length, 1);
      assert.equal(factor.apps[0]!.id, MIGRATED_APP_ID);
      assert.equal(factor.apps[0]!.name, "");
      assert.equal(factor.apps[0]!.secret, SECRET_A);
      assert.equal(factor.apps[0]!.lastStep, 42);
      assert.deepEqual(factor.recovery, ["a".repeat(64), "b".repeat(64)]);
    }
    assert.equal(await readFile(file, "utf8"), written, "loading the legacy shape does not write it");

    await first.update(() => {});
    const reloaded = new Store(directory, directory);
    await reloaded.load();
    const factor = reloaded.users()[0]!.twoFactor!;
    assert.equal(factor.apps[0]!.id, MIGRATED_APP_ID);
    const disk = JSON.parse(await readFile(file, "utf8")) as {
      users: Array<{ twoFactor: { apps: Array<{ id: string; secret: string; lastStep: number }> } }>;
    };
    assert.equal(disk.users[0]!.twoFactor.apps[0]!.id, MIGRATED_APP_ID);
    assert.equal(disk.users[0]!.twoFactor.apps[0]!.secret, SECRET_A);
    assert.equal(disk.users[0]!.twoFactor.apps[0]!.lastStep, 42);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
